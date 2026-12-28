//! The bundled AI service reads the same manifest. User skills cannot extend this API.
use crate::spec::{Call, TestCase};
use serde::Deserialize;
use serde_json::Value;
use std::{collections::HashMap, sync::OnceLock};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Api {
    type_keys: HashMap<String, String>,
    commands: HashMap<String, Command>,
    assertions: HashMap<String, HashMap<String, Value>>,
    assertion_aliases: HashMap<String, String>,
}

// Use the same tokenization for preflight and dispatch. Keep literal runs intact,
// including Unicode, and distinguish them from named keyboard actions.
pub(crate) fn type_keys(mut text: &str) -> Result<Value, String> {
    if text.is_empty() {
        return Err("type 不能输入空字符串，清空请使用 clear".into());
    }
    let mut keys = Vec::new();
    while let Some((literal, rest)) = text.split_once('{') {
        if !literal.is_empty() {
            keys.push(Value::from(literal));
        }
        let (token, tail) = rest.split_once('}').ok_or("type 特殊键缺少结束符 }，输入左花括号用 {{}")?;
        let key = api().type_keys.get(&token.to_ascii_lowercase())
            .ok_or_else(|| format!("type 不支持特殊键 {{{token}}}"))?;
        keys.push(serde_json::json!({"key": key}));
        text = tail;
    }
    if !text.is_empty() {
        keys.push(Value::from(text));
    }
    Ok(Value::Array(keys))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Command {
    args: Vec<String>,
    min: Option<usize>,
    design_min: Option<usize>,
    from: Option<String>,
    yields: String,
    #[serde(default)]
    options: Vec<String>,
    values: Option<Vec<String>>,
    browsers: Option<Vec<String>>,
}

fn api() -> &'static Api {
    static API: OnceLock<Api> = OnceLock::new();
    API.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../.agents/skills/runner-api/references/api.json"
        ))
        .expect("invalid runner-api manifest")
    })
}

fn command(method: &str) -> Result<&'static Command, String> {
    api()
        .commands
        .get(method)
        .ok_or_else(|| format!("不支持的命令 {method}"))
}

pub(crate) fn check_arity(method: &str, count: usize, design: bool) -> Result<(), String> {
    let rule = command(method)?;
    let max = rule.args.len();
    let min = if design {
        rule.design_min.or(rule.min)
    } else {
        rule.min
    };
    if !(min.unwrap_or(max)..=max).contains(&count) {
        return Err(format!(
            "{method} 的参数数量不正确，需要 {method}({})",
            rule.args.join(", ")
        ));
    }
    Ok(())
}

pub(crate) fn check_options(method: &str, value: &Value) -> Result<(), String> {
    let rule = command(method)?;
    for (key, val) in value.as_object().ok_or("命令选项必须是静态对象")? {
        if !rule.options.contains(key) {
            return Err(format!("{method} 不支持选项 {key}"));
        }
        match key.as_str() {
            "force" if val.is_boolean() => (),
            "timeout" if val.is_u64() => (),
            _ => return Err(format!("{method} 的 {key} 选项值无效")),
        }
    }
    Ok(())
}

pub(crate) fn assertion_name(name: &str) -> &str {
    api()
        .assertion_aliases
        .get(name)
        .map(String::as_str)
        .unwrap_or(name)
}

pub(crate) fn yields_attribute(args: &[String]) -> bool {
    matches!(args, [name, _] if matches!(name.as_str(), "have.attr" | "not.have.attr"))
}

fn assertion(subject: &str, args: &[String]) -> Result<(), String> {
    let name = assertion_name(&args[0]);
    let count = (args.len() - 1) as u64;
    let arity = api()
        .assertions
        .get(subject)
        .and_then(|list| list.get(name))
        .ok_or_else(|| format!("{subject} 不支持断言 {name}"))?;
    if arity != count
        && !arity
            .as_array()
            .is_some_and(|sizes| sizes.iter().any(|n| n == count))
    {
        return Err(format!("{name} 需要 {arity} 个断言参数"));
    }
    match name {
        "have.attr" | "not.have.attr" if args[1].trim().is_empty() => {
            return Err("属性名不能为空".into())
        }
        "eq" | "not.eq" if subject == "number" && args[1].parse::<i64>().is_err() => {
            return Err("期望数量必须是整数".into())
        }
        "have.property" if subject == "cookie" && args[1] != "value" => {
            return Err("cookie 仅支持 have.property, value, 期望值".into())
        }
        "have.length" if args[1].parse::<i64>().map_or(true, |n| n < 0) => {
            return Err("have.length 需要非负整数".into())
        }
        "be.lessThan" | "be.greaterThan" if args[1].parse::<i64>().is_err() => {
            return Err(format!("{name} 需要整数"))
        }
        "match" => {
            regex::Regex::new(&args[1]).map_err(|e| format!("match 正则无效：{e}"))?;
        }
        _ => (),
    }
    Ok(())
}

fn check_response(raw: &str) -> Result<(), String> {
    let response: Value = serde_json::from_str(raw).map_err(|_| "intercept 需要静态响应对象")?;
    let fields = response.as_object().ok_or("intercept 需要静态响应对象")?;
    if !fields.contains_key("body")
        || fields.iter().any(|(key, value)| match key.as_str() {
            "statusCode" => !value.as_u64().is_some_and(|n| (100..=599).contains(&n)),
            "body" => false,
            "delay" => !value.is_u64(),
            _ => true,
        })
    {
        return Err(
            "intercept 需要 body，另仅支持 statusCode (100..599) 与 delay (非负整数)".into(),
        );
    }
    Ok(())
}

fn next_subject(
    subject: &'static str,
    call: &Call,
    proposal: bool,
) -> Result<&'static str, String> {
    let args = &call.args;
    let method = call.method.as_str();
    // Internal steps lowered from legacy callbacks are never public cy commands.
    if !proposal {
        match method {
            "readStorage" | "latestHits" => return Ok("text"),
            "clearSession" | "writeStorage" => return Ok("none"),
            _ => (),
        }
    }
    let rule = command(method)?;
    if let Some(required) = &rule.from {
        if !required.split('|').any(|kind| kind == subject) {
            return Err(format!("{method} 需要 {required}，当前为 {subject}"));
        }
    }
    if let Some(values) = &rule.values {
        if args.first().is_some_and(|v| !values.contains(v)) {
            return Err(format!("{method} 仅支持 {}", values.join(", ")));
        }
    }
    if let Some(browsers) = rule.browsers.as_ref().filter(|_| proposal) {
        return Err(format!(
            "{method} 不是通用能力，仅支持 {}",
            browsers.join(", ")
        ));
    }
    match method {
        "should" | "and" => {
            assertion(subject, args)?;
            let name = assertion_name(&args[0]);
            if (subject == "status" || (subject == "networkBody" && matches!(name, "have.length" | "be.lessThan" | "be.greaterThan")))
                && !call.expected_scalar.as_ref().is_some_and(Value::is_i64) {
                return Err(format!("{subject} 的 {name} 需要整数，不能用字符串"));
            }
            if (subject == "networkText" || (subject == "networkBody" && matches!(name, "include" | "contain" | "not.include" | "not.contain")))
                && call.expected_scalar.is_some() {
                return Err(format!("{subject} 的 {name} 需要字符串"));
            }
            if yields_attribute(args) {
                return Ok(if args[0] == "have.attr" { "text" } else { "undefined" });
            }
        }
        "contains" if !matches!(subject, "none" | "element") => {
            return Err(format!("contains 需要 element 或从 cy 开始，当前为 {subject}"));
        }
        "contains" if args.len() == 2 && args[0].trim().is_empty() => {
            return Err("contains 需要非空 CSS 选择器".into());
        }
        "get" | "find" | "filter" | "not" | "children" | "closest" | "siblings" | "parent" | "parents"
        | "parentsUntil" | "next" | "nextAll" | "nextUntil" | "prev" | "prevAll" | "prevUntil"
            if args.iter().any(|arg| arg.trim().is_empty() || arg.starts_with('\u{2}')) => {
            return Err(format!("{method} 需要非空 CSS 选择器"));
        }
        "get" if args[0].starts_with('@') => return Ok("hits"),
        "wait" if args[0].starts_with('@') => return Ok("exchange"),
        "wait" if call.timeout_ms.is_some() => return Err("wait 的 timeout 只支持 @别名".into()),
        "wait" if !args[0].parse::<u64>().is_ok_and(|n| n <= 10000) => {
            return Err("wait 需要 @别名或 0..10000 毫秒".into())
        }
        "eq" if args[0].parse::<i64>().is_err() => return Err("eq 需要整数索引".into()),
        "go" if !matches!(args[0].as_str(), "back" | "forward")
            && args[0].parse::<i64>().unwrap_or(0) == 0 =>
        {
            return Err("go 需要 back、forward 或非零整数".into())
        }
        "invoke" => match (args[0].as_str(), args.len()) {
            ("text" | "val", 1) => (),
            ("attr", 2) if !args[1].trim().is_empty() => (),
            ("val", 2) => return Ok("element"),
            _ => return Err("仅支持 invoke('text')、invoke('val')、invoke('val', value) 与 invoke('attr', name)".into()),
        },
        "type" => {
            type_keys(&args[0])?;
        }
        "its" if subject == "element" && args[0] != "length" => return Err("元素仅支持 its('length')".into()),
        "its" if subject == "exchange" => {
            return match args[0].as_str() {
                "request.url" | "request.method" => Ok("networkText"),
                "response.statusCode" => Ok("status"),
                path if ["request.body", "response.body"].iter().any(|root| path == *root ||
                    path.strip_prefix(root).and_then(|p| p.strip_prefix('.')).is_some_and(|tail|
                        tail.split('.').all(|key| !key.is_empty() && !key.contains(['[', ']'])))) => Ok("networkBody"),
                _ => Err("exchange 不支持此属性路径".into()),
            };
        }
        "intercept" => {
            if args[0].is_empty() || !args[0].bytes().all(|b| b.is_ascii_alphabetic() || b == b'-')
                || args[1].trim().is_empty() || args[1].trim_matches('*').contains('*') {
                return Err("intercept 需要 HTTP 方法与 URL，通配符仅限首尾".into());
            }
            if let Some(raw) = args.get(2).filter(|_| proposal) { check_response(raw)?; }
        }
        _ => (),
    }
    Ok(if rule.yields == "same" {
        subject
    } else {
        &rule.yields
    })
}

pub(crate) fn check_case(test: &TestCase, proposal: bool) -> Result<(), String> {
    let mut aliases = std::collections::HashSet::new();
    for phase in [
        &test.before,
        &test.before_each,
        &test.commands,
        &test.after_each,
        &test.after,
    ] {
        for chain in phase {
            let mut subject = "none";
            for call in chain {
                if proposal {
                    match call.method.as_str() {
                        "as" => {
                            let alias = &call.args[0];
                            if alias.is_empty() || alias.starts_with('@') || alias.ends_with(".all")
                            {
                                return Err(format!(
                                    "{}：as 需要不带 @ 和 .all 的拦截别名",
                                    test.title()
                                ));
                            }
                            aliases.insert(alias.as_str());
                        }
                        "get" | "wait" if call.args[0].starts_with('@') => {
                            let alias = &call.args[0][1..];
                            let name = if call.method == "get" {
                                alias.strip_suffix(".all").unwrap_or(alias)
                            } else {
                                alias
                            };
                            if !aliases.contains(name) {
                                return Err(format!(
                                    "{}：未注册拦截别名 @{name}，请在本例或 beforeEach 中先声明",
                                    test.title()
                                ));
                            }
                        }
                        _ => (),
                    }
                }
                subject = next_subject(subject, call, proposal)
                    .map_err(|e| format!("{}：{}", test.title(), e))?;
            }
        }
    }
    if !test
        .commands
        .iter()
        .flatten()
        .any(|call| !proposal || matches!(call.method.as_str(), "should" | "and"))
    {
        return Err(format!(
            "{}：{}",
            test.title(),
            if proposal {
                "用例需要明确断言"
            } else {
                "没有可执行命令"
            }
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::{describe_spec, spec::parse_run, validate_spec};
    use serde_json::Value;

    fn spec(body: &str) -> String {
        format!("it('API',()=>{{{body}}})")
    }

    #[test]
    fn published_examples_and_static_hooks_are_executable() {
        let manifest: Value = serde_json::from_str(include_str!(
            "../../.agents/skills/runner-api/references/api.json"
        ))
        .unwrap();
        for example in manifest["examples"].as_array().unwrap() {
            let source = spec(example.as_str().unwrap());
            validate_spec(&source).unwrap();
            parse_run(&source).unwrap();
        }
        let source = r#"
            const options = { 'timeout': 250, force:false }
            beforeEach(()=>{cy.intercept('POST','/save',{body:{ok:true}}).as('save')})
            it('first',()=>{cy.get('button').click(options);cy.wait('@save').should('have.property','id')})
            it('second',()=>{cy.get('@save.all').should('have.length',0);cy.get('label').invoke('text').should('contain.text','name')})
        "#;
        assert_eq!(validate_spec(source).unwrap(), ["first", "second"]);
        let tests = parse_run(source).unwrap();
        let click = &tests[0].commands[0][1];
        assert_eq!(click.timeout_ms, Some(250));
        assert!(!click.force);
    }

    #[test]
    fn invalid_variants_do_not_pass_preflight() {
        for (body, reason) in [
            ("cy.visit('/')", "明确断言"),
            ("cy.click().should('exist')", "element"),
            (
                "cy.get('a').should('have.attr','href').click()",
                "element",
            ),
            ("cy.get('a').should('exist','extra')", "断言参数"),
            ("cy.get('a').should('contain.text')", "断言参数"),
            ("cy.get('a').invoke('attr').should('eq','')", "invoke"),
            ("cy.get('').should('not.exist')", "CSS"),
            ("cy.get('a').should('not.have.attr','href').click()", "element"),
            ("cy.get('a').invoke('attr','href').contains('detail')", "element"),
            ("cy.get('a').invoke('val').should('have.value','x')", "text"),
            ("cy.get('a').its('length').should('eq','many')", "整数"),
            ("cy.get('a').its('length').should('include','2')", "number"),
            ("cy.get('a').parentsUntil('main','')", "CSS"),
            ("cy.get('a').invoke('val').click()", "element"),
            ("cy.get('a').its('length').children()", "element"),
            ("cy.get('a').its('href')", "length"),
            ("cy.get('a').closest()", "closest"),
            ("cy.get('a').not('')", "CSS"),
            ("cy.get('a').prev('x','y')", "prev"),
            ("cy.get('a').invoke('text').click()", "element"),
            ("cy.get('a').trigger('paste')", "trigger"),
            ("cy.get('a').click({multiple:true})", "multiple"),
            ("cy.get('a',{force:false})", "force"),
            ("cy.get('a',{timeout:-1})", "timeout"),
            ("cy.get('input').type('')", "clear"),
            ("cy.get('input').type('x{esc}{tab}')", "{tab}"),
            ("cy.get('input').type('x{enter')", "结束符"),
            ("cy.get('input').type('x',{force:true})", "force"),
            ("cy.location('pathname').should('be.visible')", "page"),
            (
                "cy.getCookie('id').should('have.property','secure',true)",
                "cookie",
            ),
            ("cy.intercept('GET','/a').as('a');cy.wait('@a').its('length')", "属性路径"),
            ("cy.intercept('GET','/a').as('a');cy.wait('@a').its('request.body..id')", "属性路径"),
            ("cy.intercept('GET','/a').as('a');cy.wait('@a').its('response.statusCode').should('eq','200')", "整数"),
            ("cy.intercept('GET','/a').as('a');cy.wait('@a').its('request.url').should('be.visible')", "networkText"),
            ("cy.wait(10,{timeout:20})", "只支持"),
            ("cy.wait('@missing').should('include','test')", "未注册"),
            ("cy.intercept('GET','/items',{body:[],headers:{}})", "body"),
            (
                "cy.viewport(800,600);cy.get('body').should('exist')",
                "通用能力",
            ),
        ] {
            let error = validate_spec(&spec(body)).unwrap_err();
            assert!(error.contains(reason), "{body}: {error}");
        }
    }

    #[test]
    fn history_is_not_proof_of_executability() {
        for body in [
            "cy.intercept('GET','/api').as('api');cy.wait('@api').its('response.headers')",
            "cy.task('log')",
            "const ignored=cy.task('log')",
            "cy.window()",
            "cy.on('load',()=>{})",
            "cy.get('h1').then(x=>x.click())",
        ] {
            let source = spec(&format!("{body};cy.get('h1').should('exist')"));
            describe_spec(&source).unwrap();
            assert!(parse_run(&source).is_err(), "{source}");
            assert!(validate_spec(&source).is_err(), "{source}");
        }
        let legacy =
            spec("cy.window().then((win)=>{expect(win.location.pathname).to.eq('/home')})");
        assert_eq!(
            parse_run(&legacy).unwrap()[0].commands[0][1].method,
            "should"
        );
        assert!(validate_spec(&legacy).is_err());
        assert!(validate_spec(
            "beforeEach(()=>{cy.task('setup')});it('case',()=>{cy.title().should('eq','x')})"
        )
        .is_err());
    }
}

//! The bundled AI service reads the same manifest. User skills cannot extend this API.
use crate::spec::{Call, CallbackField, CallbackRead, TestCase};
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

pub(crate) fn check_response(raw: &str) -> Result<(), String> {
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

fn property_type(subject: &str, path: &str) -> Result<&'static str, String> {
    if path.split('.').any(|key| key.is_empty() || key.contains(['[', ']'])) {
        return Err(format!("{subject} 不支持此属性路径"));
    }
    match (subject, path) {
        ("element", "length") => Ok("number"),
        ("element", _) => Err("元素仅支持 its('length')".into()),
        ("exchange", "request.url" | "request.method") => Ok("networkText"),
        ("exchange", "response.statusCode") => Ok("status"),
        ("exchange", "request.body" | "response.body") => Ok("networkBody"),
        ("exchange", p) if p.starts_with("request.body.") || p.starts_with("response.body.") => Ok("networkBody"),
        ("json" | "networkBody", _) => Ok("json"),
        _ => Err(format!("{subject} 不支持此属性路径")),
    }
}

fn dom_kind(field: CallbackField, check: &Call) -> Result<&'static str, String> {
    let op = assertion_name(&check.args[0]);
    if let Some((_, other)) = check.expected_dom.as_deref() {
        use CallbackField::*;
        let scalar = |field| match field {
            Length | TextLength => Some("number"),
            Present | Displayed | Boolean => Some("boolean"),
            Text | TrimmedText | NormalizedText => Some("text"),
            _ => None,
        };
        return if matches!(op, "eq" | "not.eq") && check.args.len() == 2
            && scalar(field).is_some() && scalar(field) == scalar(*other) {
            Ok("checked")
        } else {
            Err("跨元素比较需要同类型的数量、布尔值或文本和 eq / not.eq".into())
        };
    }
    match field {
        CallbackField::Elements => Ok("element"),
        CallbackField::Length | CallbackField::TextLength => {
            if !check.expected_scalar.as_ref().is_some_and(Value::is_i64) {
                return Err("数量断言需要整数".into());
            }
            Ok("number")
        }
        CallbackField::Displayed | CallbackField::Present | CallbackField::Boolean => {
            if !matches!(op, "eq" | "not.eq")
                || !check
                    .expected_scalar
                    .as_ref()
                    .is_some_and(Value::is_boolean)
            {
                return Err("display 判断需要布尔值等式断言".into());
            }
            Ok("json")
        }
        CallbackField::Node | CallbackField::NullableNode => {
            if check.args.len() != 1
                || !matches!(
                    (field, op),
                    (CallbackField::Node, "be.undefined" | "not.be.undefined")
                        | (CallbackField::NullableNode, "be.null" | "not.be.null")
                )
            {
                return Err("节点只支持对应的 null 或 undefined 判断".into());
            }
            Ok("checked")
        }
        CallbackField::Rows | CallbackField::Strings => {
            if check.args.len() != 2 {
                return Err("集合断言需要一个参数".into());
            }
            match op {
                "have.length" if check.expected_scalar.as_ref().is_some_and(Value::is_u64) => {
                    Ok("checked")
                }
                "deep.equal" | "have.members"
                    if field == CallbackField::Strings
                        && check.expected_scalar.as_ref().is_some_and(Value::is_array) =>
                {
                    Ok("checked")
                }
                "include" | "not.include"
                    if field == CallbackField::Strings && check.expected_scalar.is_none() =>
                {
                    Ok("checked")
                }
                _ => Err("集合需要长度、成员或数组相等断言".into()),
            }
        }
        CallbackField::Attribute
        | CallbackField::Html
        | CallbackField::Value
        | CallbackField::Display => {
            if check.expected_scalar.is_some()
                || !matches!(
                    op,
                    "eq" | "not.eq"
                        | "be.undefined"
                        | "exist"
                        | "not.exist"
                        | "include"
                        | "not.include"
                        | "contain"
                        | "not.contain"
                        | "be.empty"
                        | "not.be.empty"
                )
            {
                return Err("属性需要字符串或存在性断言".into());
            }
            Ok("text")
        }
        CallbackField::NodeArray | CallbackField::NodeList | CallbackField::ValueOrNull | CallbackField::ValueOrEmpty => {
            Err("不能直接断言此类型".into())
        }
        CallbackField::Text | CallbackField::TrimmedText | CallbackField::NormalizedText => {
            if check.expected_scalar.is_some() {
                return Err("文本断言请使用字符串期望值".into());
            }
            if !matches!(
                op,
                "eq" | "not.eq"
                    | "contain"
                    | "include"
                    | "not.contain"
                    | "not.include"
                    | "be.empty"
                    | "not.be.empty"
                    | "match"
            ) {
                return Err("元素 text() 不支持此断言".into());
            }
            Ok("text")
        }
    }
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
            "ignorePageException" if args.len()<=1 && subject == "none" => return Ok("none"),
            "initState" if args.len()==2 && subject=="none" => return Ok("none"),
            "task" if matches!(call.task_input.as_deref(), Some(crate::spec::TaskInput::Static(_) | crate::spec::TaskInput::Prepared)) => {
                if subject != "none" {return Err("task 需要从 cy 开始".into());}
                return Ok("json");
            }
            "then" if matches!(call.task_input.as_deref(), Some(crate::spec::TaskInput::Plan(_))) => {
                let Some(crate::spec::TaskInput::Plan(program)) = call.task_input.as_deref() else { unreachable!() };
                let required = match program["kind"].as_str() { Some("domTask") => "element", Some("dataTask") => "json", Some("pageTask") => "page", Some("cookieTask") => "cookie", Some("windowTask" | "countTask") => "none", _ => return Err("V5 不支持此回调对象".into()) };
                if required != "none" && subject != required && !(required == "json" && matches!(subject,"text"|"number"|"boolean"|"undefined")) { return Err(format!("V5 then 需要 {required}，当前为 {subject}")); }
                if crate::spec::plan_returns_value(program) { return Ok("json"); }
                return Ok(subject);
            }
            "routeCheck" | "then" if call.task_input.is_some() => {
                use crate::spec::TaskInput;
                let inputs = match call.task_input.as_deref().unwrap() {
                    TaskInput::Batch { inputs, .. } => inputs.as_slice(),
                    input => std::slice::from_ref(input),
                };
                let document = matches!(call.task_input.as_deref(), Some(TaskInput::Batch { document: true, .. }));
                let required = match inputs.first() {
                    _ if document => "none",
                    Some(TaskInput::CookiePresent { .. }) => "cookie",
                    Some(TaskInput::Page { .. }) => "page",
                    Some(TaskInput::Data { .. }) => "json",
                    Some(TaskInput::Dom(_)) => "element",
                    None => "element",
                    _ => "none",
                };
                if subject != required && (required != "none" || document) { return Err(format!("then 需要 {required}，当前为 {subject}")); }
                for (read, check) in &call.checks {
                    if matches!(read, CallbackRead::Counter(_) | CallbackRead::Snapshot(_)) && matches!(assertion_name(&check.args[0]), "be.gte" | "be.lte") {
                        if check.args.len()!=2 || !check.expected_scalar.as_ref().is_some_and(Value::is_i64){return Err("内部快照数值比较需要整数".into())}
                        continue;
                    }
                    if required == "json" { next_subject("json", check, false)?; continue; }
                    if let CallbackRead::Dom { field, .. } = read {
                        if (!document && required != "element") || *field == CallbackField::Elements {return Err("元素任务断言需要文本、数量或 display 判断".into());}
                        if matches!((field, check.args[0].as_str()),
                            (CallbackField::Length, "be.lte" | "be.gte") |
                            (CallbackField::Text | CallbackField::TrimmedText | CallbackField::NormalizedText, "have.length.above")) {
                            if check.args.len() != 2 || !check.expected_scalar.as_ref().is_some_and(Value::is_i64) {
                                return Err("长度比较需要一个整数".into());
                            }
                            continue;
                        }
                        let kind=dom_kind(*field,check)?;
                        if kind!="checked" {next_subject(kind, check, false)?;}
                        continue;
                    }
                    if matches!(read, CallbackRead::Snapshot(crate::spec::SnapshotRead::DocumentCount(_))) {
                        next_subject(dom_kind(CallbackField::Length, check)?, check, false)?;
                        continue;
                    }
                    if matches!(read, CallbackRead::Snapshot(crate::spec::SnapshotRead::Request { map:true,.. })) {
                        dom_kind(CallbackField::Strings,check)?;
                        if !matches!(check.args[0].as_str(),"deep.equal"|"have.members"|"have.length") { return Err("请求映射只支持数组比较或长度".into()); }
                        continue;
                    }
                    if let CallbackRead::Snapshot(source) = read {
                        if source.request_slot().is_some() {
                            match assertion_name(&check.args[0]) {
                                "deep.equal" | "have.members" if check.args.len() == 2 && check.expected_scalar.as_ref().is_some_and(Value::is_array) => (),
                                "include" | "not.include" | "contain" | "not.contain" if check.args.len() == 2 && source.array_result() => (),
                                _ => { next_subject("json", check, false)?; }
                            }
                            continue;
                        }
                    }
                    if matches!(read, CallbackRead::Snapshot(_)) {
                        next_subject("json", check, false)?;
                        continue;
                    }
                    if let (Some(crate::spec::TaskInput::Route { name, flag, .. }), CallbackRead::Counter(path)) = (inputs.iter().find(|input| input.covers(read)), read) {
                        if name == path {
                            if *flag {
                                if !check.expected_scalar.as_ref().is_some_and(Value::is_boolean) || !matches!(assertion_name(&check.args[0]), "eq" | "not.eq") {
                                    return Err("拦截标志需要布尔值等式断言".into());
                                }
                                next_subject("json", check, false)?;
                            } else {
                                if !check.expected_scalar.as_ref().is_some_and(Value::is_i64) { return Err("拦截计数需要整数".into()); }
                                next_subject("number", check, false)?;
                            }
                            continue;
                        }
                    }
                    if check.expected_scalar.is_some() { return Err("location 断言需要字符串".into()); }
                    next_subject("page", check, false)?;
                }
                return Ok(subject);
            }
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
    if !call.checks.is_empty() {
        let callback = command("then")?;
        if !callback.from.as_deref().is_some_and(|kinds| kinds.split('|').any(|s| s == subject)) {
            return Err(format!("{subject} 不支持断言回调"));
        }
        let mut attribute = None;
        for (read, check) in &call.checks {
            let kind = match read {
                CallbackRead::Path(path) if path.is_empty() => subject,
                CallbackRead::Path(path) => property_type(subject, path)?,
                CallbackRead::Counter(_) | CallbackRead::Snapshot(_) => return Err("动态读取只能用于独立 then".into()),
                CallbackRead::Dom { field, .. } if subject == "element" => dom_kind(*field, check)?,
                CallbackRead::Dom { .. } => return Err("find/first/text 回调方法只支持元素集合".into()),
            };
            if kind == "checked" { continue; }
            if kind == "exchange" { return Err("请在 expect 中指定 request 或 response 字段".into()); }
            if kind == "number" && !check.expected_scalar.as_ref().is_some_and(Value::is_i64) {
                return Err("数量断言需要整数".into());
            }
            if matches!(kind, "text" | "page") && check.expected_scalar.is_some() {
                return Err("文本断言请使用字符串期望值".into());
            }
            next_subject(kind, check, proposal)?;
            if matches!(check.args[0].as_str(), "have.attr" | "not.have.attr") &&
                attribute.replace(&check.args[1]).is_some_and(|prior| prior != &check.args[1]) {
                return Err("一次回调只能检查一个属性名".into());
            }
        }
        return Ok(subject);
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
            if (subject == "status" || (matches!(subject, "networkBody" | "json") && matches!(name, "have.length" | "be.lessThan" | "be.greaterThan")))
                && !call.expected_scalar.as_ref().is_some_and(Value::is_i64) {
                return Err(format!("{subject} 的 {name} 需要整数，不能用字符串"));
            }
            if (subject == "networkText" || (matches!(subject, "networkBody" | "json") && matches!(name, "include" | "contain" | "not.include" | "not.contain")))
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
        "fixture" => crate::fixture::validate(&args[0])?,
        "getCookie" | "setCookie" | "clearCookie" if args[0].is_empty() || !args[0].bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b)) => {
            return Err(format!("{method} 需要合法的 Cookie 名称"));
        }
        "type" => {
            type_keys(&args[0])?;
        }
        "its" => return property_type(subject, &args[0]),
        "as" if subject == "route" => return Ok("none"),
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
    let mut aliases = HashMap::new();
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
                if call.chain_start { subject = "none"; }
                match call.method.as_str() {
                    "as" => {
                        let alias = call.args[0].as_str();
                        if alias.trim().is_empty() || alias.starts_with('@') || alias.ends_with(".all") {
                            return Err(format!("{}：as 需要不带 @ 和 .all 的别名", test.title()));
                        }
                        if aliases.insert(alias, subject).is_some_and(|prev| (prev == "route") != (subject == "route")) {
                            return Err(format!("{}：普通别名与拦截别名重名 @{alias}", test.title()));
                        }
                    }
                    "get" | "wait" if call.args[0].starts_with('@') => {
                        let alias = &call.args[0][1..];
                        let name = alias.strip_suffix(".all").unwrap_or(alias);
                        let Some(&kind) = aliases.get(name) else {
                            return Err(format!("{}：未注册别名 @{name}，请在本例或 beforeEach 中先声明", test.title()));
                        };
                        if (call.method == "wait" && alias != name) || (kind != "route" && (call.method == "wait" || alias != name)) {
                            return Err(format!("{}：wait 只能等待拦截别名，.all 只能用于 get 拦截记录", test.title()));
                        }
                        if kind != "route" {
                            subject = kind;
                            continue;
                        }
                    }
                    _ => (),
                }
                subject = next_subject(subject, call, proposal)
                    .map_err(|e| format!("{}：{}", test.title(), call.at_line(e)))?;
            }
        }
    }
    if !test
        .commands
        .iter()
        .flatten()
        .any(|call| !proposal || !call.checks.is_empty() || matches!(call.method.as_str(), "should" | "and"))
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
    fn aliases_and_callbacks_reject_partial_execution() {
        for body in [
            "cy.wrap(1).as('n');cy.wait('@n')",
            "cy.wrap(1).as('n');cy.get('@n.all')",
            "cy.wrap(1).as('n');cy.get('@n').click()",
            "cy.wrap(1).as('n');cy.intercept('GET','/items').as('n')",
            "cy.wrap(undefined)",
            "cy.wrap({id:undefined})",
            "cy.get('h1').invoke('text').then(t=>{expect(t).to.eq('a');cy.get('x')})",
            "cy.wrap({id:1}).then(v=>{expect(v.id).to.eq(1);cy.get('button').click()})",
            "cy.wrap(1).should(v=>{expect(v).to.eq(1);v++})",
            "cy.wrap(1).should(v=>{expect(v).to.eq(1);expect(other).to.eq(2)})",
            "cy.wrap(1).then(v=>{})",
            "cy.wrap(1).then(v=>{return v})",
            "cy.wrap(1).should(v=>{expect(v).to.eq(v)})",
            "cy.wrap({id:1}).then(v=>{const id=v.id; expect(id).to.eq(id)})",
            "cy.wrap({id:1}).then(v=>{const id=other; expect(id).to.eq(1)})",
            "cy.wrap({id:1}).then(v=>{const id=v.id; const id=v; expect(id).to.eq(1)})",
            "cy.wrap({id:1}).then(v=>{const id=v.id; id=2; expect(id).to.eq(1)})",
            "cy.wrap({id:1}).then(v=>{const unused=v.missing.deep; expect(v.id).to.eq(1)})",
            "cy.wrap({id:1}).then(v=>{const id=v.id expect(id).to.eq(1)})",
            "cy.wrap({id:1}).then(v=>{const id=v.id; expect(id).to.eq(1); cy.task('log')})",
            "cy.wrap({id:1}).then(v=>{expect(v.find('x').length).to.eq(1)})",
            "cy.get('main').then(el=>{expect(el.find(dynamic).length).to.eq(0)})",
            "cy.get('main').then(el=>{expect(el.find('button').click()).to.exist})",
            "cy.get('main').then(el=>{expect(el.find('p').text()).to.eq(1)})",
            "cy.get('a').should(el=>{expect(el).to.have.attr('id');expect(el).to.have.attr('href')})",
            "cy.intercept('GET','/items').as('items');cy.wait('@items').then(r=>{expect(r.request.url).to.include('items');expect(r.response.headers).to.exist})",
        ] {
            let source = spec(&format!("{body};cy.title().should('eq','OK')"));
            assert!(validate_spec(&source).is_err(), "{body}");
            assert!(parse_run(&source).is_err(), "{body}");
        }
        for body in [
            "const id=42;cy.wrap({id:1}).then(v=>{const id=v.id; expect(id).to.eq(1)})",
            "const v='outer';cy.wrap('inner').then(v=>{expect(v).to.eq(`${v}`)})",
        ] {
            assert!(validate_spec(&spec(body)).is_err(), "{body}");
            assert!(parse_run(&spec(body)).is_err(), "{body}");
        }
        let source = "it('first',()=>{cy.wrap(1).as('v').should('eq',1)});it('second',()=>{cy.get('@v').should('eq',1)})";
        assert!(validate_spec(source).unwrap_err().contains("未注册"));
        assert!(parse_run(source).unwrap_err().contains("未注册"));
    }

    #[test]
    fn tasks_require_explicit_host_and_complete_callbacks() {
        use crate::spec::parse_with_tasks;
        let clear = parse_with_tasks(&spec("cy.window().then((win) => { win.sessionStorage.clear(); })")).unwrap();
        assert_eq!(clear[0].commands[0][0].method, "clearSessionStorage");
        for code in ["cy.task('log', 'private')", "cy.window().then(w=>cy.task('log','url='+w.location.pathname))",
            "cy.getCookie('theme').then(c=>{cy.task('log','found='+(c !== null))})"] {
            let src = spec(code);
            assert!(parse_run(&src).is_err());
            assert!(validate_spec(&src).is_err());
            let parsed = parse_with_tasks(&src).unwrap();
            assert!(!parsed[0].commands[0].last().unwrap().label().contains("private"));
        }
        for code in ["cy.task('')", "cy.task('log',undefined)", "cy.task('log',null,{timeout:-1})", "cy.task('log',false,{log:false})",
            "cy.task('log',foo())", "cy.get('a').task('log')", "cy.task('log').click()", "cy.on('x',()=>false)",
            "cy.window().then(w=>{cy.task('log','url='+w.location.pathname);return 1})",
            "cy.window().then(w=>{cy.task('log','url='+w.location.pathname);cy.task('log','again='+w.unknown)})",
            "cy.window().then(w=>{expect(w.location.pathname).to.eq('/');unknown()})",
            "cy.window().then(w=>{other.sessionStorage.clear()})",
            "cy.window().then(w=>{w.sessionStorage.clear();unknown()})",
            "cy.title().should(t=>{cy.task('log',t);expect(t).to.eq('ok')})",
            "cy.intercept('GET','/items',(r)=>{count++;r.reply({body:1})})"] {
            assert!(parse_with_tasks(&spec(code)).is_err(), "{code}");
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

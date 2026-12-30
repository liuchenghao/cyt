//! V5's bounded expression and local-control grammar. Only the serialized plan
//! reaches the evaluator; source text and arbitrary property calls never do.
use super::*;
use serde_json::json;

#[derive(Clone)]
struct Scope {
    names: HashMap<String, bool>,
    depth: usize,
    helpers: usize,
    locals: std::collections::HashSet<String>,
    route: bool,
}

pub(super) fn returns_value(program:&Value)->bool {
    fn statements(body:&Value)->bool {
        body.as_array().is_some_and(|items|items.iter().any(|s| {
            s["op"]=="return" || matches!(s["op"].as_str(),Some("if"|"while"|"block")) && ["body","yes","no"].iter().any(|key|statements(&s[key]))
        }))
    }
    statements(&program["body"])
}

impl Cursor<'_> {
    pub(super) fn plan_callback_arg(&mut self, env: &Env) -> Result<PlanCallback, String> {
        self.skip_ws();
        let mut params = vec![];
        if self.eat('(') {
            self.skip_ws();
            if !self.eat(')') {
                loop {
                    params.push(self.plan_name()?);
                    if params.len() > 3 {
                        return Err(self.err("回调最多 3 个参数"));
                    }
                    self.skip_ws();
                    if self.eat(')') {
                        break;
                    }
                    self.expect(',')?;
                    if params.len() > 3 {
                        return Err(self.err("回调最多 3 个参数"));
                    }
                }
            }
        } else {
            params.push(self.plan_name()?)
        }
        self.plan_tokens(&["=>"])?;
        let (start, end) = self.capture_balanced('{', '}')?;
        Ok(PlanCallback {
            params,
            start,
            end,
            static_values: env.static_values.clone(),
            captures: env.route_vars.keys().cloned().collect(),
        })
    }

    fn plan_separator(&mut self) -> Result<(), String> {
        let end = self.i;
        self.skip_ws();
        if self.i == self.end
            || self.eat(';')
            || self.peek() == Some('}')
            || self.src[end..self.i].contains('\n')
        {
            Ok(())
        } else {
            Err(self.err("回调语句之间需要换行或分号"))
        }
    }
    fn plan_tokens(&mut self, tokens: &[&str]) -> Result<(), String> {
        for token in tokens {
            self.skip_ws();
            self.expect_str(token)?;
        }
        Ok(())
    }
    fn plan_name(&mut self) -> Result<String, String> {
        self.skip_ws();
        self.read_ident()
            .filter(|s| {
                !callback::invalid_name(s)
                    && !matches!(
                        s.as_str(),
                        "__proto__" | "constructor" | "prototype"
                    )
            })
            .ok_or_else(|| self.err("需要受限计划中的变量或字段名"))
    }
    fn plan_lambda(&mut self, env: &Env, scope: &Scope) -> Result<Option<Value>, String> {
        let mut p = self.clone();
        p.skip_ws();
        let mut params = vec![];
        if p.eat('(') {
            p.skip_ws();
            if !p.eat(')') {
                loop {
                    params.push(p.plan_name()?);
                    if params.len() > 3 {
                        return Err(p.err("回调最多三个参数"));
                    }
                    p.skip_ws();
                    if p.eat(')') {
                        break;
                    }
                    p.expect(',')?;
                    if params.len() > 3 {
                        return Err(p.err("回调最多三个参数"));
                    }
                }
            }
        } else if let Some(n) = p.read_ident() {
            params.push(n)
        } else {
            return Ok(None);
        }
        p.skip_ws();
        if !p.rest().starts_with("=>") {
            return Ok(None);
        }
        p.i += 2;
        let mut child = scope.clone();
        child.depth += 1;
        if child.depth > 32 {
            return Err(p.err("纯回调嵌套超过 32 层"));
        }
        for n in &params {
            if callback::invalid_name(n) || child.names.contains_key(n) {
                return Err(p.err("回调参数不能重复或遮蔽声明"));
            }
            child.names.insert(n.clone(), false);
        }
        p.skip_ws();
        let body = if p.eat('{') {
            p.plan_body(env, &mut child, true, false, false)?
        } else {
            vec![json!({"op":"return","value":p.plan_expr(env,&child,0)?})]
        };
        validate_pure_plan(&serde_json::json!(body)).map_err(|e|p.err(&e))?;
        *self = p;
        Ok(Some(json!({"op":"lambda","params":params,"body":body})))
    }
    fn plan_atom(&mut self, env: &Env, scope: &Scope) -> Result<Value, String> {
        self.skip_ws();
        if scope.depth > 32 {
            return Err(self.err("执行计划嵌套超过 32 层"));
        }
        if self.rest().starts_with(r"/^\d{4}-/") {
            self.i += r"/^\d{4}-/".len();
            return Ok(json!({"op":"yearPrefix"}));
        }
        if self.at_string() {
            return Ok(json!({"op":"lit","value":self.parse_static_string(env)?}));
        }
        // Probe arrows without consuming ordinary grouped expressions.
        if self.peek() == Some('(') || self.peek().is_some_and(|c| is_ident_char(c)) {
            let mut probe = self.clone();
            let mut syntax = self.clone();
            let arrow = if syntax.peek()==Some('(') { syntax.looks_like_arrow() } else {
                syntax.read_ident(); syntax.skip_ws(); syntax.rest().starts_with("=>")
            };
            if arrow {
                let lambda = probe.plan_lambda(env,scope)?.ok_or_else(||self.err("箭头回调无效"))?;
                *self=probe; return Ok(lambda);
            }
        }
        if self.eat('(') {
            let v = self.plan_expr(env, scope, 0)?;
            self.plan_tokens(&[")"])?;
            return Ok(v);
        }
        if self.eat('[') {
            let mut a = vec![];
            loop {
                self.skip_ws();
                if self.eat(']') {
                    break;
                }
                if self.rest().starts_with("...") { self.i += 3; a.push(json!({"op":"spread","value":self.plan_expr(env,scope,0)?})); }
                else { a.push(self.plan_expr(env, scope, 0)?); }
                if a.len() > 1000 {
                    return Err(self.err("数组最多 1000 项"));
                }
                self.skip_ws();
                if self.eat(']') {
                    break;
                }
                self.expect(',')?;
                if a.len() > 1000 {
                    return Err(self.err("数组最多 1000 项"));
                }
            }
            return Ok(json!({"op":"array","items":a}));
        }
        if self.eat('{') {
            let mut fields = vec![];
            let mut keys = std::collections::HashSet::new();
            loop {
                self.skip_ws();
                if self.eat('}') {
                    break;
                }
                let key = if self.at_string() {
                    self.parse_quoted_static()?
                } else {
                    self.plan_name()?
                };
                if matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                    || !keys.insert(key.clone())
                {
                    return Err(self.err("对象字段重复或不安全"));
                }
                self.skip_ws();
                let value = if self.eat(':') {
                    self.plan_expr(env, scope, 0)?
                } else {
                    self.plan_var(env, scope, &key)?
                };
                fields.push(json!([key, value]));
                self.skip_ws();
                if self.eat('}') {
                    break;
                }
                self.expect(',')?;
                if fields.len() >= 32 {
                    return Err(self.err("对象最多 32 个字段"));
                }
            }
            return Ok(json!({"op":"object","fields":fields}));
        }
        if self.peek().is_some_and(|c| c.is_ascii_digit()) {
            let n = self
                .parse_number()?
                .parse::<i64>()
                .ok()
                .filter(|n| n.unsigned_abs() <= 9_007_199_254_740_991)
                .ok_or_else(|| self.err("计划数值必须为安全整数"))?;
            return Ok(json!({"op":"lit","value":n}));
        }
        for name in ["true", "false", "null", "undefined"] {
            if self.eat_ident(name) {
                return Ok(if name == "undefined" {
                    json!({"op":"undefined"})
                } else {
                    json!({"op":"lit","value":serde_json::from_str::<Value>(name).unwrap()})
                });
            }
        }
        if self.eat_ident("new") {
            self.plan_tokens(&["Event", "("])?;
            let args=self.plan_args(env,scope)?;
            if args.len()!=2 || args[0]["op"]!="lit" || !matches!(args[0]["value"].as_str(),Some("input"|"change"))
                || args[1]!=json!({"op":"object","fields":[["bubbles",{"op":"lit","value":true}]]}) {
                return Err(self.err("只支持 input/change 的 bubbles Event"));
            }
            return Ok(json!({"op":"event","name":args[0]["value"]}));
        }
        let name = self.plan_name()?;
        if name=="document" && !taken_plan(env,&name) {return Ok(json!({"op":"document"}))}
        if scope.names.contains_key(&name) {
            return Ok(json!({"op":"var","name":name}));
        }
        if matches!(
            name.as_str(),
            "String" | "Number" | "Boolean" | "JSON" | "Array" | "Math" | "parseInt"
        ) && !taken_plan(env, &name)
        {
            return Ok(json!({"op":"builtin","name":name}));
        }
        if matches!(name.as_str(),"String"|"Number"|"Boolean"|"JSON"|"Array"|"Math"|"parseInt") && taken_plan(env,&name) {
            return Err(self.err(&format!("{name} 不能被遮蔽")));
        }
        if let Some(f) = env.factories.get(&name) {
            let mut fields = vec![];
            for (key, val) in &f.fields {
                let v = match val {
                    FactoryValue::Param(n) => json!({"op":"var","name":n}),
                    FactoryValue::Quoted(s) => json!({"op":"lit","value":s}),
                    FactoryValue::Literal(s) => {
                        json!({"op":"lit","value":serde_json::from_str::<Value>(s).map_err(|_|self.err("工厂静态值无效"))?})
                    }
                };
                fields.push(json!([key, v]));
            }
            let obj = json!({"op":"object","fields":fields});
            let result = if f.array {
                json!({"op":"array","items":[obj]})
            } else {
                obj
            };
            return Ok(
                json!({"op":"lambda","params":f.params,"defaults":f.defaults,"body":[{"op":"return","value":result}]}),
            );
        }
        if let Some(f) = env.functions.get(&name) {
            if scope.helpers >= 6 {
                return Err(self.err("纯辅助函数嵌套超过 6 层"));
            }
            let mut child = Scope {
                names: HashMap::new(),
                depth: scope.depth + 1,
                helpers: scope.helpers + 1,
                locals: Default::default(),
                route: false,
            };
            let mut params = vec![];
            for p in &f.params {
                if p.default.is_some()
                    || callback::invalid_name(&p.name)
                    || child.names.insert(p.name.clone(), false).is_some()
                {
                    return Err(self.err("纯辅助函数参数无效"));
                }
                params.push(p.name.clone())
            }
            let mut body = Cursor {
                src: self.src,
                i: f.start,
                end: f.end,
            };
            let mut lexical = env.clone();
            lexical.static_values = f.static_values.clone();
            let statements = body.plan_body(&lexical, &mut child, false, false, false)?;
            validate_pure_plan(&json!(statements)).map_err(|e|self.err(&e))?;
            return Ok(json!({"op":"lambda","params":params,"body":statements}));
        }
        self.plan_var(env, scope, &name)
    }
    fn plan_var(&self, env: &Env, scope: &Scope, name: &str) -> Result<Value, String> {
        if scope.names.contains_key(name) {
            Ok(json!({"op":"var","name":name}))
        } else if let Some(v) = env.static_values.get(name) {
            Ok(json!({"op":"lit","value":v}))
        } else {
            Err(self.err(&format!("执行计划不能读取外部动态变量 {name}")))
        }
    }
    fn plan_expr(&mut self, env: &Env, scope: &Scope, minimum: u8) -> Result<Value, String> {
        let mut child = scope.clone();
        child.depth += 1;
        if child.depth > 32 {
            return Err(self.err("表达式嵌套超过 32 层"));
        }
        self.skip_ws();
        let mut value = if self.eat_ident("typeof") {
            json!({"op":"typeof","value":self.plan_expr(env,&child,9)?})
        } else if self.eat('!') {
            json!({"op":"unary","name":"!","value":self.plan_expr(env,&child,9)?})
        } else if self.eat('-') {
            json!({"op":"unary","name":"-","value":self.plan_expr(env,&child,9)?})
        } else {
            self.plan_atom(env, &child)?
        };
        let mut operations = 0;
        loop {
            operations += 1;
            if operations > 65 {
                return Err(self.err("每条表达式最多 64 步读取或运算"));
            }
            let end = self.i;
            self.skip_ws();
            if self.rest().starts_with("++") || self.rest().starts_with("+=") {self.i=end;break;}
            if self.eat('.') {
                let key = self.plan_name()?;
                let after_key = self.i;
                self.skip_ws();
                if self.eat('(') {
                    if !matches!(
                        key.as_str(),
                        "getItem" | "setItem" | "removeItem" | "clear" | "parse" | "startsWith" | "add" | "sort" | "__rsaEncrypt"
                            | "shift" | "click" | "dispatchEvent" | "handleSizeChange" | "reply" | "from"
                            | "stringify"
                            | "floor"
                            | "ceil"
                            | "min"
                            | "max"
                            | "find"
                            | "filter"
                            | "map"
                            | "some"
                            | "every"
                            | "includes"
                            | "indexOf"
                            | "slice"
                            | "join"
                            | "trim"
                            | "replace"
                            | "findIndex"
                            | "querySelector"
                            | "querySelectorAll"
                            | "getAttribute"
                            | "hasClass"
                            | "attr"
                            | "text"
                            | "html"
                            | "val"
                            | "css"
                            | "first"
                            | "last"
                            | "eq"
                            | "each"
                            | "forEach"
                            | "push"
                            | "test"
                    ) {
                        return Err(self.err(&format!("V5 不支持方法 {key}")));
                    }
                    let args = self.plan_args(env, scope)?;
                    let valid = match key.as_str() {
                        "from" => (1..=2).contains(&args.len()),
                        "min" | "max" => !args.is_empty(),
                        "slice" => (1..=2).contains(&args.len()),
                        "replace" | "setItem" => args.len() == 2,
                        "clear" | "shift" | "click" | "sort" => args.is_empty(),
                        "text" | "html" | "val" | "first" | "last" | "trim" => args.is_empty(),
                        _ => args.len() == 1,
                    };
                    if !valid {
                        return Err(self.err("V5 方法参数数量不匹配"));
                    }
                    if matches!(
                        key.as_str(),
                        "querySelector"
                            | "querySelectorAll"
                            | "getAttribute"
                            | "attr"
                            | "hasClass"
                            | "css"
                    ) && !((args[0]["op"] == "lit" && args[0]["value"].is_string())
                        || args[0]["op"] == "var")
                    {
                        return Err(self.err("V5 DOM 查询只支持静态文本参数"));
                    }
                    if key == "css" && args[0]["value"] != "display" {
                        return Err(self.err("V5 css 只读取 display"));
                    }
                    if key == "stringify" && args.len() != 1 {
                        return Err(self.err("JSON.stringify 只接受一个参数"));
                    }

                    if key == "push" && !scope.route
                        && (value["op"] != "var"
                            || !value["name"]
                                .as_str()
                                .is_some_and(|n| scope.locals.contains(n)))
                    {
                        return Err(self.err("只能 push 本回调声明的局部数组"));
                    }
                    value = json!({"op":"method","target":value,"name":key,"args":args});
                } else {
                    self.i = after_key;
                    value = json!({"op":"member","target":value,"key":{"op":"lit","value":key}})
                }
                continue;
            }
            if self.eat('[') {
                let key = self.plan_expr(env, &child, 0)?;
                self.plan_tokens(&["]"])?;
                value = json!({"op":"member","target":value,"key":key});
                continue;
            }
            if self.eat('(') {
                let args = self.plan_args(env, scope)?;
                value = json!({"op":"call","target":value,"args":args});
                continue;
            }
            if minimum == 0 && self.eat('?') {
                let yes = self.plan_expr(env, &child, 0)?;
                self.plan_tokens(&[":"])?;
                let no = self.plan_expr(env, &child, 0)?;
                value = json!({"op":"conditional","test":value,"yes":yes,"no":no});
                continue;
            }
            let found = [
                ("||", 1),
                ("&&", 2),
                ("===", 3),
                ("!==", 3),
                ("!=", 3),
                ("==", 3),
                (">=", 4),
                ("<=", 4),
                (">", 4),
                ("<", 4),
                ("+", 5),
                ("-", 5),
                ("*", 6),
                ("/", 6),
                ("%", 6),
            ]
            .into_iter()
            .find(|(op, _)| self.rest().starts_with(op));
            if let Some((op, precedence)) = found {
                if precedence < minimum {
                    self.i = end;
                    break;
                }
                self.i += op.len();
                let rhs = self.plan_expr(env, &child, precedence + 1)?;
                value = json!({"op":"binary","name":op,"left":value,"right":rhs});
                continue;
            }
            self.i = end;
            break;
        }
        Ok(value)
    }
    fn plan_args(&mut self, env: &Env, scope: &Scope) -> Result<Vec<Value>, String> {
        let mut args = vec![];
        loop {
            self.skip_ws();
            if self.eat(')') {
                break;
            }
            if self.rest().starts_with(r"/\s+/g") {
                self.i += 6;
                args.push(json!({"op":"lit","value":{"$regex":"space"}}))
            } else {
                if self.rest().starts_with("...") {self.i+=3;args.push(json!({"op":"spread","value":self.plan_expr(env,scope,0)?}))}
                else {args.push(self.plan_expr(env, scope, 0)?)}
            }
            self.skip_ws();
            if self.eat(')') {
                break;
            }
            self.expect(',')?;
            if args.len() >= 32 {
                return Err(self.err("最多 32 个参数"));
            }
        }
        Ok(args)
    }
    fn plan_statement(
        &mut self,
        env: &Env,
        scope: &mut Scope,
        top: bool,
        tasks: bool,
    ) -> Result<Value, String> {
        self.skip_ws();
        let line = self.line();
        if self.eat_ident("if") {
            self.plan_tokens(&["("])?;
            let test = self.plan_expr(env, scope, 0)?;
            self.plan_tokens(&[")"])?;
            let yes = self.plan_branch(env, scope, top)?;
            let no = if self.eat_ident("else") {
                self.plan_branch(env, scope, top)?
            } else {
                vec![]
            };
            return Ok(json!({"op":"if","test":test,"yes":yes,"no":no,"line":line}));
        }
        if self.eat_ident("while") {
            self.plan_tokens(&["("])?;
            let test=self.plan_expr(env,scope,0)?;
            if test["op"]=="lit" {return Err(self.err("while 需要读取受限状态，不能使用常量循环"));}
            self.plan_tokens(&[")"])?;
            let body=self.plan_branch(env,scope,top)?;
            return Ok(json!({"op":"while","test":test,"body":body,"line":line}));
        }
        let mutable = if self.eat_ident("let") {
            Some(true)
        } else if self.eat_ident("const") {
            Some(false)
        } else {
            None
        };
        if let Some(mutable) = mutable {
            let name = self.plan_name()?;
            if scope.names.contains_key(&name)
                || taken_plan(env, &name)
                || matches!(
                    name.as_str(),
                    "String" | "Number" | "Boolean" | "Array" | "Math" | "JSON"
                )
            {
                return Err(self.err("计划局部变量不能重名或遮蔽外部声明"));
            }
            self.plan_tokens(&["="])?;
            self.skip_ws();
            // Arrow closures may refer to themselves; invocation remains budgeted.
            let mut arrow = self.clone();
            let recursive = if arrow.peek() == Some('(') { arrow.looks_like_arrow() } else {
                arrow.read_ident(); arrow.skip_ws(); arrow.rest().starts_with("=>")
            };
            if recursive { scope.names.insert(name.clone(), mutable); }
            let value = self.plan_expr(env, scope, 0)?;
            scope.names.insert(name.clone(), mutable);
            if value["op"] == "array" {
                scope.locals.insert(name.clone());
            }
            self.plan_separator()?;
            return Ok(
                json!({"op":"declare","name":name,"value":value,"mutable":mutable,"line":line}),
            );
        }
        if self.eat_ident("return") {
            let at = self.i;
            self.skip_ws();
            let newline = self.src[at..self.i].contains(['\n', '\r', '\u{2028}', '\u{2029}']);
            if newline { self.i = at; }
            let value = if newline || matches!(self.peek(),Some('}'|';')) || self.i == self.end {
                json!({"op":"undefined"})
            } else {
                self.plan_expr(env, scope, 0)?
            };
            self.plan_separator()?;
            return Ok(json!({"op":"return","value":value,"line":line}));
        }
        if self.eat_ident("expect") {
            if !top {
                return Err(self.err("each 和纯函数中不能断言"));
            }
            self.plan_tokens(&["("])?;
            let value = self.plan_expr(env, scope, 0)?;
            self.skip_ws();
            let message = if self.eat(',') { Some(self.plan_expr(env, scope, 0)?) } else { None };
            self.plan_tokens(&[")", ".", "to", "."])?;
            let mut name = self.read_ident().ok_or_else(|| self.err("缺少断言名"))?;
            while self.eat('.') {
                name.push('.');
                name.push_str(&self.read_ident().ok_or_else(|| self.err("缺少断言名"))?)
            }
            let mut args = vec![];
            let assertion_end = self.i;
            self.skip_ws();
            if self.eat('(') {
                args = self.plan_args(env, scope)?;
            } else {
                self.i = assertion_end;
            }
            if !matches!(
                name.as_str(),
                "eq" | "equal"
                    | "not.eq"
                    | "not.equal"
                    | "deep.equal"
                    | "have.members"
                    | "have.length"
                    | "have.length.above"
                    | "include"
                    | "contain"
                    | "not.include"
                    | "not.contain"
                    | "be.gt"
                    | "be.greaterThan"
                    | "be.lessThan"
                    | "be.gte"
                    | "be.lt"
                    | "be.lte"
                    | "be.null"
                    | "not.be.null"
                    | "be.undefined"
                    | "not.be.undefined"
                    | "be.true"
                    | "be.false"
                    | "exist"
                    | "not.exist"
            ) || args.len()
                != if matches!(
                    name.as_str(),
                    "be.null"
                        | "not.be.null"
                        | "be.undefined"
                        | "not.be.undefined"
                        | "be.true"
                        | "be.false"
                        | "exist"
                        | "not.exist"
                ) {
                    0
                } else {
                    1
                }
            {
                return Err(self.err("V5 计划不支持此断言或参数数量"));
            }
            self.plan_separator()?;
            return Ok(json!({"op":"expect","name":name,"value":value,"args":args,"message":message,"line":line}));
        }
        if tasks && self.eat_ident("cy") {
            if !top {
                return Err(self.err("条件分支或遍历中不能排队任务"));
            }
            self.plan_tokens(&["."])?;
            let command = self.read_ident().ok_or_else(||self.err("需要排队命令"))?;
            if !matches!(command.as_str(),"task"|"setCookie") {return Err(self.err("执行计划仅排入 task 或 setCookie"));}
            self.plan_tokens(&["("])?;
            let name = self.parse_quoted_static()?;
            if name.trim().is_empty() || name.len() > 256 || name.chars().any(char::is_control) {
                return Err(self.err("task 名称无效"));
            }
            self.plan_tokens(&[","])?;
            let arg = self.plan_expr(env, scope, 0)?;
            self.skip_ws();
            let mut timeout = None;
            if self.eat(',') {
                let opts = self.parse_js_value(env)?;
                timeout = Some(
                    opts.get("timeout")
                        .and_then(Value::as_u64)
                        .filter(|n| {
                            *n <= u32::MAX as u64 && opts.as_object().is_some_and(|m| m.len() == 1)
                        })
                        .ok_or_else(|| self.err("任务只支持 timeout 选项"))?,
                )
            }
            self.plan_tokens(&[")"])?;
            self.plan_separator()?;
            if command == "setCookie" && timeout.is_some() {return Err(self.err("动态 Cookie 不支持选项"));}
            return Ok(json!({"op":if command=="task"{"task"}else{"cookie"},"name":name,"value":arg,"timeout":timeout,"line":line}));
        }
        let mut callback = self.clone();
        if let Some((name, decl)) = callback
            .read_ident()
            .and_then(|name| env.plan_callbacks.get(&name).map(|cb| (name, cb)))
        {
            if !top || !tasks || scope.helpers >= 6 {
                return Err(self.err("辅助回调只能在顶层展开，最多 6 层"));
            }
            callback.plan_tokens(&["("])?;
            let args = callback.plan_args(env, scope)?;
            callback.plan_separator()?;
            let mut child = Scope {
                names: env
                    .route_vars
                    .iter()
                    .filter(|(n, v)| v.bound.get() && decl.captures.contains(*n))
                    .map(|(n, _)| (n.clone(), false))
                    .collect(),
                depth: scope.depth + 1,
                helpers: scope.helpers + 1,
                locals: Default::default(),
                route: false,
            };
            let mut statements = vec![];
            // Evaluate every argument once, including ignored extra arguments.
            for (i, arg) in args.iter().enumerate() {
                statements.push(
                    json!({"op":"declare","name":format!("#arg{i}"),"value":arg,"mutable":false}),
                );
            }
            for (i, param) in decl.params.iter().enumerate() {
                if decl.params.iter().filter(|p| *p == param).count() != 1 {
                    return Err(self.err("辅助回调参数不能重名"));
                }
                child.names.insert(param.clone(), false);
                child.locals.remove(param);
                statements.push(json!({"op":"declare","name":param,"value":if i<args.len(){json!({"op":"var","name":format!("#arg{i}")})}else{json!({"op":"undefined"})},"mutable":false}));
            }
            let mut body = Cursor {
                src: self.src,
                i: decl.start,
                end: decl.end,
            };
            let mut lexical = env.clone();
            lexical.static_values = decl.static_values.clone();
            statements.extend(body.plan_body(&lexical, &mut child, false, true, true)?);
            *self = callback;
            return Ok(json!({"op":"block","name":name,"body":statements}));
        }
        let expr = self.plan_expr(env, scope, 0)?;
        let expr_end = self.i;
        if !top && !scope.route && expr["op"]=="method" && matches!(expr["name"].as_str(),Some("click"|"dispatchEvent"|"handleSizeChange"|"setItem"|"removeItem"|"clear"|"__rsaEncrypt")) {return Err(self.err("纯辅助函数和遍历不能执行页面副作用"));}
        self.skip_ws();
        let addition = self.rest().starts_with("+=") || self.rest().starts_with("++");
        let postfix = self.rest().starts_with("++");
        if addition {self.i+=2;}
        if addition || self.eat('=') {
            if expr["op"]=="member" && !addition {
                let value=self.plan_expr(env,scope,0)?;
                self.plan_separator()?;
                if !scope.route && !matches!(expr["key"]["value"].as_str(),Some("value"|"timer")) {return Err(self.err("仅允许输入节点 value 或 Vue timer 写入"));}
                return Ok(json!({"op":"write","target":expr["target"],"key":expr["key"],"value":value,"line":line}));
            }
            let name = expr
                .get("name")
                .and_then(Value::as_str)
                .filter(|_| expr["op"] == "var")
                .ok_or_else(|| self.err("只允许赋值本回调的 let 变量"))?;
            if scope.names.get(name) != Some(&true) {
                return Err(self.err("只能赋值本回调声明的 let"));
            }
            let value = if postfix {json!({"op":"lit","value":1})} else {self.plan_expr(env,scope,0)?};
            let value = if addition {json!({"op":"binary","name":"+","left":expr,"right":value})} else {value};
            scope.locals.remove(name);
            self.plan_separator()?;
            return Ok(json!({"op":"assign","name":name,"value":value,"line":line}));
        }
        self.i = expr_end;
        // Expression statements are local array writes or bounded collection traversal.
        if !(expr["op"] == "call" && expr["target"]["op"]=="var") && (expr["op"] != "method"
            || !matches!(expr["name"].as_str(), Some("reply" | "add" | "each" | "forEach" | "push" | "click" | "dispatchEvent" | "handleSizeChange" | "setItem" | "removeItem" | "clear")))
        {
            return Err(self.err("V5 只允许局部赋值和受限集合遍历"));
        }
        self.plan_separator()?;
        Ok(json!({"op":"expr","value":expr,"line":line}))
    }
    fn plan_branch(&mut self, env: &Env, scope: &Scope, top: bool) -> Result<Vec<Value>, String> {
        self.skip_ws();
        let mut child = scope.clone();
        child.depth += 1;
        if child.depth > 32 {
            return Err(self.err("条件嵌套超过 32 层"));
        }
        if self.eat('{') {
            self.plan_body(env, &mut child, true, top, false)
        } else {
            Ok(vec![self.plan_statement(env, &mut child, top, false)?])
        }
    }
    fn plan_body(
        &mut self,
        env: &Env,
        scope: &mut Scope,
        braced: bool,
        top: bool,
        tasks: bool,
    ) -> Result<Vec<Value>, String> {
        let mut out = vec![];
        loop {
            self.skip_ws();
            if self.eat(';'){continue;}
            if braced && self.eat('}') {
                break;
            }
            if self.i >= self.end {
                if braced {
                    return Err(self.err("计划缺少结束括号"));
                }
                break;
            }
            out.push(self.plan_statement(env, scope, top, tasks)?);
            if out.len() > 128 {
                return Err(self.err("计划最多 128 条语句"));
            }
        }
        Ok(out)
    }

    pub(super) fn v5_then(&mut self, kind: &str, env: &Env) -> Result<Vec<Call>, String> {
        if !matches!(
            kind,
            "domTask" | "dataTask" | "pageTask" | "windowTask" | "countTask" | "cookieTask"
        ) {
            return Err(self.err("V5 不支持此回调对象"));
        }
        let line = self.line();
        let (_, callback_end) = self.clone().capture_balanced('(', ')')?;
        self.plan_tokens(&["("])?;
        let parameter = if self.empty_arrow_at() {
            self.plan_tokens(&["(", ")", "=>"])?;
            None
        } else {
            Some(self.arrow_parameter()?)
        };
        let mut scope = Scope {
            names: HashMap::new(),
            depth: 0,
            helpers: 0,
            locals: Default::default(),
                route: false,
        };
        let mut bindings = vec![];
        for (name, var) in &env.route_vars {
            scope.names.insert(name.clone(), false);
            if var.initial.is_array()&&!var.bound.get(){scope.locals.insert(name.clone());}
            bindings.push(json!({"name":name,"slot":var.slot,"flag":var.flag,"capture":var.capture,"initial":var.initial,"set":var.set,"writable":!var.bound.get()}));
        }
        if let Some(p) = &parameter {
            if scope.names.insert(p.clone(), false).is_some() {
                return Err(self.err("参数不能遮蔽请求采集变量"));
            }
        }
        self.skip_ws();
        let body = if self.eat('{') {
            self.plan_body(env, &mut scope, true, true, true)?
        } else {
            // An expression arrow has no statement separator before its closing ).
            let start = self.i;
            let end = callback_end;
            let mut expression = Cursor {
                src: self.src,
                i: start,
                end,
            };
            let stmt = expression.plan_statement(env, &mut scope, true, true)?;
            expression.skip_ws();
            if expression.i != expression.end {
                return Err(expression.err("表达式回调包含多余语句"));
            }
            self.i = end;
            vec![stmt]
        };
        self.plan_tokens(&[")"])?;
        fn returned(statements: &[Value]) -> bool {
            statements.iter().any(|s| {
                s["op"] == "return"
                    || s["op"] == "block" && s["body"].as_array().is_some_and(|a| returned(a))
                    || s["op"] == "if"
                        && ["yes", "no"]
                            .iter()
                            .any(|k| s[*k].as_array().is_some_and(|a| returned(a)))
            })
        }
        for (i, stmt) in body.iter().enumerate() {
            if stmt["op"] == "block" && stmt["body"].as_array().is_some_and(|a| returned(a)) {
                return Err(self.err("辅助回调不能提前返回"));
            }
            if stmt["op"] == "return"
                && (i + 1 != body.len() || body.iter().any(|s| matches!(s["op"].as_str(), Some("task"|"cookie"))))
            {
                return Err(self.err("同步 return 必须是最后一条语句且不能混合任务或条件返回"));
            }
        }
        let program = json!({"body":body,"parameter":parameter,"kind":kind,"bindings":bindings});
        fn validate_root(a: &Value, kind: &str, parameter: &Option<String>) -> Result<(), String> {
            if a["op"] == "member"
                && a["target"]["op"] == "var"
                && a["target"]["name"].as_str() == parameter.as_deref()
            {
                let key = &a["key"];
                if kind == "windowTask"
                    && (key["op"] != "lit"
                        || !matches!(key["value"].as_str(), Some("document" | "location" | "localStorage" | "sessionStorage")))
                {
                    return Err("V5 不支持此窗口字段".into());
                }
                if kind == "domTask"
                    && key["op"] == "lit"
                    && key["value"].as_str().is_some_and(|s| s != "length")
                {
                    return Err("V5 元素集合只支持 length 和下标".into());
                }
            }
            if a["op"] == "method"
                && a["name"] == "stringify"
                && kind == "domTask"
                && a["args"][0]["op"] == "var"
                && a["args"][0]["name"].as_str() == parameter.as_deref()
            {
                return Err("V5 元素集合不能序列化为 JSON".into());
            }
            if a["op"] == "expect"
                && a["name"] == "have.members"
                && a["args"][0]["op"] == "array"
                && a["args"][0]["items"].as_array().is_some_and(|a| {
                    a.iter().any(|x| {
                        x["op"] != "lit" || x["value"].is_object() || x["value"].is_array()
                    })
                })
            {
                return Err("have.members 只支持标量成员".into());
            }
            if a["op"] == "lit" {
                return Ok(());
            }
            match a {
                Value::Object(m) => {
                    for v in m.values() {
                        validate_root(v, kind, parameter)?
                    }
                }
                Value::Array(items) => {
                    for v in items {
                        validate_root(v, kind, parameter)?
                    }
                }
                _ => (),
            };
            Ok(())
        }
        validate_root(&program, kind, &parameter)?;
        if program.to_string().len() > STATIC_VALUE_BYTES {
            return Err(self.err("执行计划超过 1 MiB"));
        }
        let mut call = plain_call("then", vec![]);
        call.line = Some(line);
        call.task_input = Some(Box::new(TaskInput::Plan(program.clone())));
        let mut calls = vec![call];
        fn task_statements<'a>(body: &'a [Value], out: &mut Vec<&'a Value>) {
            for s in body {
                if matches!(s["op"].as_str(), Some("task"|"cookie")) {
                    out.push(s)
                } else if s["op"] == "block" {
                    task_statements(s["body"].as_array().unwrap(), out)
                }
            }
        }
        let mut pending = vec![];
        task_statements(program["body"].as_array().unwrap(), &mut pending);
        for stmt in pending {
            if matches!(stmt["op"].as_str(), Some("task"|"cookie")) {
                let cookie = stmt["op"] == "cookie";
                let mut task = if cookie {plain_call("setCookie",vec![stmt["name"].as_str().unwrap().into(),String::new()])} else {plain_call("task",vec![stmt["name"].as_str().unwrap().into()])};
                task.line = stmt["line"].as_u64().map(|n| n as usize);
                task.chain_start = true;
                task.timeout_ms = stmt["timeout"].as_u64();
                task.task_input = Some(Box::new(if cookie {TaskInput::PreparedCookie} else {TaskInput::Prepared}));
                calls.push(task)
            }
        }
        if calls.len() > 65 {
            return Err(self.err("then 最多 64 条任务"));
        }
        Ok(calls)
    }
    fn empty_arrow_at(&self) -> bool {
        let mut p = self.clone();
        p.skip_ws();
        p.eat('(')
            && {
                p.skip_ws();
                p.eat(')')
            }
            && {
                p.skip_ws();
                p.rest().starts_with("=>")
            }
    }
    pub(super) fn v6_route(&mut self, env: &Env) -> Result<Value,String> {
        let parameter=self.arrow_parameter()?;
        if taken_plan(env,&parameter){return Err(self.err("请求参数不能遮蔽外部变量"))}
        self.plan_tokens(&["{"])?;
        let mut scope=Scope{names:HashMap::from([(parameter.clone(),false)]),depth:0,helpers:0,locals:Default::default(),route:true};
        let mut states=vec![];
        for (name,var) in &env.route_vars {
            scope.names.insert(name.clone(),var.mutable);
            scope.locals.insert(name.clone());
            states.push(json!({"name":name,"slot":var.slot,"initial":var.initial,"set":var.set,"mutable":var.mutable}));
        }
        let body=self.plan_body(env,&mut scope,true,false,false)?;
        fn uses(value:&Value,name:&str)->bool {
            if value["op"]=="lit" {return false;}
            if value["op"]=="var" && value["name"]==name {return true;}
            if matches!(value["op"].as_str(),Some("assign")) && value["name"]==name {return true;}
            match value {Value::Object(m)=>m.values().any(|v|uses(v,name)),Value::Array(a)=>a.iter().any(|v|uses(v,name)),_=>false}
        }
        states.retain(|state|uses(&Value::Array(body.clone()),state["name"].as_str().unwrap()));
        let program=json!({"parameter":parameter,"body":body,"states":states,"native":true});
        validate_v6_route(&program)?;
        for state in program["states"].as_array().unwrap() {
            let var=&env.route_vars[state["name"].as_str().unwrap()];
            if var.bound.replace(true) {return Err(self.err("同一采集变量不能绑定多个拦截器"));}
        }
        if program.to_string().len()>STATIC_VALUE_BYTES{return Err(self.err("响应计划超过 1 MiB"))}
        Ok(program)
    }
    pub(super) fn v5_response(&mut self, env: &Env, parameter: &str) -> Result<Value, String> {
        let mut scope = Scope {
            names: HashMap::from([(parameter.into(), false)]),
            depth: 0,
            helpers: 0,
            locals: Default::default(),
                route: false,
        };
        let mut statements = vec![];
        // Pure declarations followed by one response. No route state is visible.
        loop {
            self.skip_ws();
            let mut p = self.clone();
            if p.eat_ident(parameter) {
                p.skip_ws();
                if p.eat('.') {
                    p.skip_ws();
                    if p.eat_ident("reply") {
                        p.plan_tokens(&["("])?;
                        let value = p.plan_expr(env, &scope, 0)?;
                        if value["op"] == "object" {
                            let fields = value["fields"].as_array().unwrap();
                            if !fields.iter().any(|f| f[0] == "body")
                                || fields.iter().any(|f| {
                                    !matches!(f[0].as_str(), Some("body" | "statusCode" | "delay"))
                                })
                            {
                                return Err(
                                    p.err("动态响应需要 body，仅另支持 statusCode 和 delay")
                                );
                            }
                        }
                        p.plan_tokens(&[")"])?;
                        p.plan_separator()?;
                        p.plan_tokens(&["}"])?;
                        *self = p;
                        statements.push(json!({"op":"return","value":value}));
                        break;
                    }
                }
            }
            if !self.clone().eat_ident("const") {
                return Err(self.err("动态响应只支持纯 const 和最终 req.reply"));
            }
            statements.push(self.plan_statement(env, &mut scope, false, false)?);
        }
        let program = json!({"parameter":parameter,"body":statements});
        validate_response_plan(&program)?;
        if program.to_string().len() > STATIC_VALUE_BYTES {
            return Err(self.err("响应计划超过 1 MiB"));
        }
        Ok(program)
    }
}
// Response plans use the common pure subset implemented by both the native
// resource interceptor and the fetch/XHR interpreter. Reject unsupported ASTs
// before registering any route, including unreachable branches and empty maps.
fn validate_pure_plan(value: &Value) -> Result<(),String> {
    match value {
        Value::Object(map) => {
            if value["op"]=="write" || (value["op"]=="method" && matches!(value["name"].as_str(),Some("click"|"dispatchEvent"|"handleSizeChange"|"setItem"|"removeItem"|"clear"|"__rsaEncrypt"))) {
                return Err("纯辅助函数和遍历不能执行页面副作用".into());
            }
            for child in map.values() {validate_pure_plan(child)?;}
        },
        Value::Array(items) => for child in items {validate_pure_plan(child)?;},
        _ => ()
    }
    Ok(())
}
fn validate_v6_route(program:&Value)->Result<(),String>{
    let parameter=program["parameter"].as_str().ok_or("缺少请求参数")?;
    let states: HashMap<_,_>=program["states"].as_array().ok_or("缺少响应状态")?.iter().map(|s|(s["name"].as_str().unwrap_or(""),s)).collect();
    fn expression(a:&Value,parameter:&str,depth:usize)->Result<(),String>{
        if depth>32 {return Err("响应表达式超过 32 层".into());}
        let op=a["op"].as_str().ok_or("缺少响应表达式")?;
        match op {
            "lit"|"undefined"|"var"=>return Ok(()),
            "builtin"=>{
                if !matches!(a["name"].as_str(),Some("String"|"Number"|"Boolean"|"Array")) {return Err("状态响应不支持此内建对象".into());}
                return Ok(())
            },
            "member" if a["target"]["op"]=="var" && a["target"]["name"]==parameter =>{
                if a["key"]["op"]!="lit" || !matches!(a["key"]["value"].as_str(),Some("query"|"body")) {return Err("请求只支持 query/body 读取".into());}
            },
            "method"=>{
                if !matches!(a["name"].as_str(),Some("from"|"trim"|"includes")) {return Err("响应计算必须是纯读取".into());}
                if a["name"]=="from" && (a["target"]!=json!({"op":"builtin","name":"Array"}) || a["args"][0]["op"]!="object" || a["args"].as_array().map(Vec::len)!=Some(2)) {return Err("Array.from 需要长度对象和纯映射函数".into());}
            },
            "lambda"=>{
                for s in a["body"].as_array().ok_or("缺少纯函数体")? {
                    match s["op"].as_str(){Some("declare") if s["mutable"]!=true=>expression(&s["value"],parameter,depth+1)?,Some("return")=>expression(&s["value"],parameter,depth+1)?,_=>return Err("响应工厂仅支持纯 const 和 return".into())}
                }
                return Ok(())
            },
            "array"|"object"|"member"|"unary"|"conditional"|"binary"|"call"=>(),
            _=>return Err("状态响应不支持此表达式".into())
        }
        fn children(v:&Value,p:&str,d:usize)->Result<(),String>{
            match v {
                Value::Object(m) if m.contains_key("op")=>expression(v,p,d),
                Value::Object(m)=>{for x in m.values(){children(x,p,d)?;}Ok(())},
                Value::Array(a)=>{for x in a{children(x,p,d)?;}Ok(())},_=>Ok(())
            }
        }
        for (key,v) in a.as_object().ok_or("响应表达式无效")? {if key!="op" {children(v,parameter,depth+1)?;}}
        Ok(())
    }
    fn reply(a:&Value,parameter:&str)->Result<bool,String>{
        if a["op"]!="method"||a["name"]!="reply"{return Ok(false)}
        if a["target"]!=json!({"op":"var","name":parameter}) || a["args"].as_array().map(Vec::len)!=Some(1){return Err("只允许本次请求 req.reply(response)".into());}
        let response=&a["args"][0];
        if response["op"]=="object" {
            let fields=response["fields"].as_array().ok_or("响应字段无效")?;
            if !fields.iter().any(|f|f[0]=="body")||fields.iter().any(|f|!matches!(f[0].as_str(),Some("body"|"statusCode"|"delay"))) {return Err("响应需要 body，仅另支持 statusCode/delay".into());}
        } else if response["op"]=="lit" {crate::v5::check_reply(&response["value"])?;} else {return Err("响应需要静态字段对象".into());}
        expression(response,parameter,0)?;Ok(true)
    }
    fn flow(body:&Value,parameter:&str,states:&HashMap<&str,&Value>,depth:usize)->Result<Vec<(u8,bool)>,String>{
        if depth>32{return Err("响应分支超过 32 层".into());}
        let mut paths=vec![(0u8,false)];
        for s in body.as_array().ok_or("缺少响应语句")? {
            let transitions=match s["op"].as_str(){
                Some("declare") if s["mutable"]!=true=>{expression(&s["value"],parameter,0)?;vec![(0,false)]},
                Some("assign")=>{
                    let state=states.get(s["name"].as_str().unwrap_or("")).ok_or("只能更新已声明的响应状态")?;
                    if state["mutable"]!=true{return Err("不能重新赋值 const 状态".into());}
                    if s["value"]["op"]=="lit" && ((state["initial"].is_number() && !s["value"]["value"].is_number()) || (state["initial"].is_boolean() && !s["value"]["value"].is_boolean())) {return Err("状态不能改变类型".into());}
                    if state["initial"].is_boolean() && s["value"]["op"]=="binary" && matches!(s["value"]["name"].as_str(),Some("+"|"-"|"*"|"/"|"%")) {return Err("布尔状态不能进行算术更新".into());}
                    expression(&s["value"],parameter,0)?;vec![(0,false)]
                },
                Some("write")=>{
                    let state=states.get(s["target"]["name"].as_str().unwrap_or("")).filter(|_|s["target"]["op"]=="var").ok_or("只允许写入响应状态的直接字段")?;
                    if !state["initial"].is_object(){return Err("字段写入需要对象状态".into());}
                    expression(&s["key"],parameter,0)?;expression(&s["value"],parameter,0)?;vec![(0,false)]
                },
                Some("expr"|"return")=>{
                    let e=&s["value"];let responds=reply(e,parameter)?;
                    if !responds && s["op"]=="expr" {
                        if e["op"]!="method"||!matches!(e["name"].as_str(),Some("push"|"add"))||e["target"]["op"]!="var" {return Err("响应仅支持采集和 reply".into());}
                        let state=states.get(e["target"]["name"].as_str().unwrap_or("")).ok_or("只能追加响应状态数组")?;
                        if !state["initial"].is_array() || (e["name"]=="add")!=(state["set"]==true){return Err("push/add 与状态类型不匹配".into());}
                        for arg in e["args"].as_array().ok_or("缺少采集参数")?{expression(arg,parameter,0)?;}
                    }else if !responds {expression(e,parameter,0)?;}
                    vec![(u8::from(responds),s["op"]=="return")]
                },
                Some("if")=>{
                    expression(&s["test"],parameter,0)?;
                    let mut out=flow(&s["yes"],parameter,states,depth+1)?;out.extend(flow(&s["no"],parameter,states,depth+1)?);out
                },
                _=>return Err("响应不支持此语句".into())
            };
            let mut next=vec![];
            for (count,returned) in paths {if returned {next.push((count,true));} else {for (extra,end) in &transitions{let n=count+extra;if n>1{return Err("同一路径不能 reply 多次".into());}next.push((n,*end));}}}
            next.sort();next.dedup();paths=next;
        }
        Ok(paths)
    }
    if flow(&program["body"],parameter,&states,0)?.iter().any(|(n,_)|*n!=1) {return Err("每条响应路径必须恰好 reply 一次".into());}
    Ok(())
}
fn validate_response_plan(value: &Value) -> Result<(), String> {
    match value {
        Value::Object(map) => {
            if let Some(op) = map.get("op").and_then(Value::as_str) {
                if !matches!(
                    op,
                    "lit"
                        | "undefined"
                        | "var"
                        | "builtin"
                        | "array"
                        | "object"
                        | "member"
                        | "unary"
                        | "conditional"
                        | "binary"
                        | "call"
                        | "method"
                        | "lambda"
                        | "declare"
                        | "return"
                ) {
                    return Err("V5 响应只支持纯表达式、const 和 return".into());
                }
                if op == "method"
                    && !matches!(value["name"].as_str(), Some("from" | "trim" | "includes"))
                {
                    return Err("V5 响应方法仅支持 Array.from、trim 和 includes".into());
                }
                if op == "method"
                    && value["name"] == "from"
                    && (value["args"].as_array().map(Vec::len) != Some(2)
                        || value["args"][0]["op"] != "object")
                {
                    return Err("V5 动态响应的 Array.from 需要长度对象和纯映射函数".into());
                }
                if op == "builtin"
                    && !matches!(
                        value["name"].as_str(),
                        Some("String" | "Number" | "Boolean" | "Array" | "JSON")
                    )
                {
                    return Err("V5 响应不支持此内建对象".into());
                }
                if op == "declare" && value["mutable"] == true {
                    return Err("V5 响应不能声明 let".into());
                }
                // Literal JSON is data, never executable AST.
                if op == "lit" {
                    return Ok(());
                }
            }
            for child in map.values() {
                validate_response_plan(child)?;
            }
        }
        Value::Array(items) => {
            for child in items {
                validate_response_plan(child)?;
            }
        }
        _ => (),
    }
    Ok(())
}
fn taken_plan(env: &Env, name: &str) -> bool {
    env.static_values.contains_key(name)
        || env.bindings.contains_key(name)
        || env.factories.contains_key(name)
        || env.functions.contains_key(name)
        || env.route_vars.contains_key(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn helper_callbacks_use_the_callers_lexical_scope() {
        let prefix="function read(cb){const hidden='helper';return cy.window().then(w=>{const rows=[];cb(rows)})}";
        for value in ["hidden", "w.location.pathname"] {
            let source =
                format!("{prefix}it('case',()=>{{read(rows=>{{cy.task('log',{value})}})}})");
            assert!(parse_with_tasks(&source).is_err(), "{value}");
        }
        let source=format!("{prefix}it('case',()=>{{const hidden='caller';read(rows=>{{cy.task('log',hidden+rows.length)}})}})");
        parse_with_tasks(&source).unwrap();
    }

    #[test]
    fn v5_plans_reject_side_effects_and_unbounded_control_flow() {
        let script = |body: &str| {
            format!("it('case',()=>{{cy.get('ul').then(c=>{{let found='';{body};cy.task('log','value='+found)}})}})")
        };
        for body in [
            "while(true){found='x'}",
            "c[0].textContent='x'",
            "window.fetch('/x')",
            "c.find('li').remove()",
            "c.html('changed')",
            "c.val('changed')",
            "c.css('display','none')",
            "c.constructor('return 1')()",
            "c.find('li').each((i,n)=>{cy.task('bad','x')})",
            "if(c.length){cy.task('bad','x')}",
            "const a=[];a.__proto__.push('x')",
            "found=eval('1')",
            "const a=c;a.push(1)",
            "let a=[];a=c;a.push(1)",
        ] {
            assert!(parse_with_tasks(&script(body)).is_err(), "{body}");
        }
        // These compile under V6; browser tests enforce action and recursion bounds.
        for body in ["const a=[];a.push(c[0]);a[0].click()", "const fn=()=>fn();fn()"] {
            parse_with_tasks(&script(body)).unwrap();
        }
        let valid=script("c.find('li').each((i,n)=>{const text=n.textContent||'';if(text==='xy')found=text});expect(found).to.eq('xy')");
        parse_with_tasks(&valid).unwrap();
        assert!(parse_run(&valid).is_err());
        assert!(parse_proposal(&valid).is_err());
    }
}

//! Lower a bounded set of query-dependent handlers to ordered static replies.
//! No handler source is shipped to the page or the task process.
use super::*;
use serde_json::json;

type Queries = HashMap<String, (String, bool)>;

fn scalar_text(value: &Value) -> String {
    value
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| value.to_string())
}

impl Cursor<'_> {
    fn factory_arg(&mut self, env: &Env) -> Result<Value, String> {
        let mut value = self.parse_js_value(env)?;
        loop {
            self.skip_ws();
            if !self.eat('+') {
                return Ok(value);
            }
            let rhs = self.parse_js_value(env)?;
            value = match (&value, &rhs) {
                (Value::String(_), _) | (_, Value::String(_))
                    if !value.is_array()
                        && !value.is_object()
                        && !rhs.is_array()
                        && !rhs.is_object() =>
                {
                    let text = scalar_text(&value) + &scalar_text(&rhs);
                    if text.len() > STATIC_VALUE_BYTES {
                        return Err(self.err("工厂参数超过 1 MiB"));
                    }
                    Value::String(text)
                }
                _ => {
                    let n = value
                        .as_i64()
                        .zip(rhs.as_i64())
                        .and_then(|(a, b)| a.checked_add(b))
                        .filter(|n| n.unsigned_abs() <= 9_007_199_254_740_991)
                        .ok_or_else(|| self.err("工厂加法只支持安全整数和字符串拼接"))?;
                    Value::from(n)
                }
            };
        }
    }

    pub(in crate::spec) fn task_factory(
        &mut self,
        env: &Env,
        factory: &Factory,
    ) -> Result<String, String> {
        self.skip_ws();
        self.expect('(')?;
        let mut args = HashMap::new();
        for (i, name) in factory.params.iter().enumerate() {
            self.skip_ws();
            if self.peek() == Some(')') {
                args.insert(
                    name,
                    factory
                        .defaults
                        .get(name)
                        .ok_or_else(|| self.err("工厂缺少必需参数"))?
                        .clone(),
                );
                continue;
            }
            if i > 0 {
                self.expect(',')?;
            }
            args.insert(name, self.factory_arg(env)?);
        }
        self.skip_ws();
        self.expect(')')?;
        let mut map = Map::new();
        let mut size = 0;
        for (field, source) in &factory.fields {
            let value = match source {
                FactoryValue::Quoted(text) => Value::String(text.clone()),
                FactoryValue::Literal(text) => {
                    serde_json::from_str(text).map_err(|_| self.err("工厂静态值无效"))?
                }
                FactoryValue::Param(name) => args
                    .get(name)
                    .ok_or_else(|| self.err("工厂只能读取自身参数"))?
                    .clone(),
            };
            size += field.len() + value.to_string().len() + 4;
            if size > STATIC_VALUE_BYTES {
                return Err(self.err("工厂数据超过 1 MiB"));
            }
            map.insert(field.clone(), value);
        }
        let value = Value::Object(map);
        Ok(if factory.array {
            Value::Array(vec![value])
        } else {
            value
        }
        .to_string())
    }

    fn route_value(
        &mut self,
        env: &Env,
        parameter: &str,
        queries: &Queries,
    ) -> Result<Value, String> {
        self.skip_ws();
        if !self.eat_ident("Array") {
            return self.parse_js_value(env);
        }
        if env.static_values.contains_key("Array")
            || env.bindings.contains_key("Array")
            || env.factories.contains_key("Array")
            || env.functions.contains_key("Array")
        {
            return Err(self.err("Array 不能被遮蔽"));
        }
        self.route_tokens(&[".", "from", "(", "{", "length", ":"])?;
        let n = self
            .parse_number()?
            .parse::<usize>()
            .ok()
            .filter(|n| *n <= 1000)
            .ok_or_else(|| self.err("Array.from 需要 0..1000 的静态长度"))?;
        self.route_tokens(&["}", ",", "(", "_", ","])?;
        let index = self
            .read_ident()
            .ok_or_else(|| self.err("需要数组下标变量"))?;
        let reserved =
            |name: &str| taken(env, name) || name == parameter || queries.contains_key(name);
        if reserved(&index) || index == "_" || reserved("_") {
            return Err(self.err("数组参数不能遮蔽外层变量"));
        }
        self.route_tokens(&[")", "=>"])?;
        let factory = self
            .read_ident()
            .and_then(|name| env.factories.get(&name))
            .ok_or_else(|| self.err("Array.from 需要静态数据工厂"))?;
        let start = self.i;
        let mut rows = Vec::new();
        let mut local = env.clone();
        let mut size = 2;
        // Even an empty array must have a fully supported mapper.
        for i in 0..n.max(1) {
            self.i = start;
            local.static_values.insert(index.clone(), Value::from(i));
            let row = self.task_factory(&local, factory)?;
            size += row.len() + 1;
            if size > STATIC_VALUE_BYTES {
                return Err(self.err("Array.from 结果超过 1 MiB"));
            }
            if n > 0 {
                rows.push(serde_json::from_str(&row).map_err(|_| self.err("工厂数据无效"))?);
            }
        }
        self.skip_ws();
        self.expect(')')?;
        Ok(Value::Array(rows))
    }

    fn query_ref(
        &mut self,
        env: &Env,
        parameter: &str,
        queries: &Queries,
    ) -> Result<Option<(String, bool)>, String> {
        let mark = self.i;
        let cast = self.eat_ident("String");
        if cast {
            if env.bindings.contains_key("String")
                || env.static_values.contains_key("String")
                || env.functions.contains_key("String")
                || env.factories.contains_key("String")
            {
                return Err(self.err("String 不能被遮蔽"));
            }
            self.route_tokens(&["("])?;
        }
        let (key, prior) = if !parameter.is_empty() && self.eat_ident(parameter) {
            self.route_tokens(&[".", "query", "."])?;
            (
                self.read_ident().ok_or_else(|| self.err("需要查询字段"))?,
                false,
            )
        } else if let Some(alias) = self.read_ident().and_then(|name| queries.get(&name)) {
            alias.clone()
        } else {
            self.i = mark;
            return Ok(None);
        };
        if cast {
            self.skip_ws();
            self.expect(')')?;
        }
        Ok(Some((key, cast || prior)))
    }

    fn compare_query(&mut self, (key, cast): (String, bool)) -> Result<QueryFilter, String> {
        self.skip_ws();
        let negative = self.rest().starts_with("!==");
        self.route_tokens(&[if negative { "!==" } else { "===" }])?;
        let value = self.parse_quoted_static()?;
        Ok(QueryFilter {
            key,
            cast,
            negative,
            value,
        })
    }

    fn reply(&mut self, env: &Env, parameter: &str, block: bool) -> Result<(Value, bool), String> {
        let mut returned = block && self.eat_ident("return");
        let mark = self.i;
        self.skip_ws();
        if returned && self.src[mark..self.i].contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
            return Err(self.err("return 与 reply 必须在同一行"));
        }
        if parameter.is_empty() || !self.eat_ident(parameter) {
            return Err(self.err("拦截回调需要参数自身的 reply"));
        }
        self.route_tokens(&[".", "reply", "("])?;
        let reply = self.parse_js_value(env)?;
        crate::runner_api::check_response(&reply.to_string()).map_err(|msg| self.err(&msg))?;
        self.skip_ws();
        self.expect(')')?;
        if block {
            self.callback_separator()?;
            self.skip_ws();
            if !returned && self.eat_ident("return") {
                self.skip_ws();
                self.eat(';');
                self.skip_ws();
                if self.peek() != Some('}') {
                    return Err(self.err("reply 后只允许空 return"));
                }
                returned = true;
            }
        }
        self.skip_ws();
        Ok((reply, returned))
    }

    pub(in crate::spec) fn task_route(&mut self, env: &Env) -> Result<(Option<String>, Vec<RouteBinding>), String> {
        let local = Env { queue_initials: false, ..env.clone() };
        let result = self.task_route_runtime(&local);
        if result.is_ok() {
            for (name,var) in &local.route_vars { env.route_vars[name].bound.set(var.bound.get()); }
        }
        result
    }
    fn task_route_runtime(&mut self,env:&Env)->Result<(Option<String>,Vec<RouteBinding>),String> {
        let saved: Vec<_> = env.route_vars.values().map(|v| (v, v.bound.get())).collect();
        let mut normal = self.clone();
        match normal.simple_task_route(env) {
            Ok(result) => { *self = normal; Ok(result) }
            Err(original) => {
                for (v, prior) in &saved { v.bound.set(*prior); }
                let mut plan = self.clone();
                match plan.plan_task_route(env) {
                    Ok(result) => { *self = plan; Ok(result) }
                    Err(_) => {
                        for (v,prior) in &saved {v.bound.set(*prior)}
                        let mut general=self.clone();
                        match general.v6_route(env){
                            Ok(program)=>{*self=general;Ok((Some(format!("\u{8}{program}")),vec![]))},
                            Err(error)=>{if std::env::var_os("TTT_PLAN_TRACE").is_some(){eprintln!("route error: {error}")};for (v,prior) in saved{v.bound.set(prior)};Err(original)}
                        }
                    }
                }
            }
        }
    }
    fn plan_task_route(&mut self, env: &Env) -> Result<(Option<String>, Vec<RouteBinding>), String> {
        let parameter = self.arrow_parameter()?;
        if taken(env, &parameter) { return Err(self.err("请求参数不能遮蔽外层声明")); }
        self.route_tokens(&["{"])?;
        let mut bindings = vec![];
        loop {
            self.skip_ws(); let mut probe = self.clone();
            let condition = if probe.eat_ident("if") {
                probe.route_tokens(&["("])?;
                let query = probe.query_ref(env, &parameter, &Queries::new())?.ok_or_else(|| probe.err("需要请求条件"))?;
                let filter = probe.compare_query(query)?;
                probe.route_tokens(&[")"])?; Some(filter)
            } else { None };
            let braced = condition.is_some() && probe.eat('{'); probe.skip_ws();
            let Some(var) = probe.read_ident().and_then(|n| env.route_vars.get(&n)) else { break; };
            let binding = probe.binding(&parameter, var, condition)?;
            if matches!(&binding.source, CaptureSource::Projection(columns) if columns.iter().any(|column| column.cast)) && taken(env,"String") { return Err(probe.err("String 不能被遮蔽")); }
            if braced { probe.route_tokens(&["}"])?; }
            if bindings.len() >= 16 { return Err(probe.err("最多 16 个请求变量")); }
            bindings.push(binding); *self = probe;
        }
        let program = self.v5_response(env, &parameter)?;
        Ok((Some(format!("\u{8}{}", program)), bindings))
    }

    fn simple_task_route(
        &mut self,
        env: &Env,
    ) -> Result<(Option<String>, Vec<RouteBinding>), String> {
        let mut probe = self.clone();
        let parameter = if probe.eat('(') && {
            probe.skip_ws();
            probe.eat(')')
        } {
            *self = probe;
            self.route_tokens(&["=>"])?;
            String::new()
        } else {
            self.arrow_parameter()?
        };
        if taken(env, &parameter) {
            return Err(self.err("请求参数不能遮蔽外层声明"));
        }
        let block = self.eat('{');
        self.skip_ws();
        if !block {
            return Ok((
                Some(self.reply(env, &parameter, false)?.0.to_string()),
                vec![],
            ));
        }
        let mut local = env.clone();
        let mut queries = Queries::new();
        let mut bindings = Vec::new();
        let mut branches = Vec::new();
        let mut size = 0;
        let mut else_if = false;
        let mut fallthrough = true;
        let default = loop {
            self.skip_ws();
            if branches.len() > 32
                || bindings.len() > 16
                || queries.len() > 32
                || size > STATIC_VALUE_BYTES
            {
                return Err(self.err("拦截回调超出分支、变量或数据上限"));
            }
            if !else_if && (self.eat_ident("const") || self.eat_ident("let")) {
                self.skip_ws();
                let name = self
                    .read_ident()
                    .ok_or_else(|| self.err("拦截声明需要变量名"))?;
                if name == parameter || taken(&local, &name) || queries.contains_key(&name) {
                    return Err(self.err("拦截局部变量不能重名或遮蔽外层声明"));
                }
                self.route_tokens(&["="])?;
                if let Some(query) = self.query_ref(env, &parameter, &queries)? {
                    let end = self.i;
                    self.skip_ws();
                    if self.rest().starts_with("===") || self.rest().starts_with("!==") {
                        let filter = self.compare_query(query)?;
                        self.route_tokens(&["?"])?;
                        let yes = self.route_value(&local, &parameter, &queries)?;
                        self.route_tokens(&[":"])?;
                        let no = self.route_value(&local, &parameter, &queries)?;
                        self.callback_separator()?;
                        self.skip_ws();
                        // Resolve the same reply twice, including rec.length, with
                        // the correct type and value in each branch.
                        local.static_values.insert(name.clone(), yes);
                        let yes = self.clone().reply(&local, &parameter, true)?.0;
                        branches.push(branch(filter, yes));
                        local.static_values.insert(name, no);
                        break self.reply(&local, &parameter, true)?.0;
                    }
                    self.i = end;
                    queries.insert(name, query);
                } else {
                    let data = self.route_value(&local, &parameter, &queries)?;
                    size += data.to_string().len();
                    local.static_values.insert(name, data);
                }
                self.callback_separator()?;
                continue;
            }
            let condition = if self.eat_ident("if") {
                self.route_tokens(&["("])?;
                let query = self
                    .query_ref(env, &parameter, &queries)?
                    .ok_or_else(|| self.err("拦截条件需要查询字段"))?;
                let filter = self.compare_query(query)?;
                self.route_tokens(&[")"])?;
                Some(filter)
            } else {
                None
            };
            let braced = condition.is_some() && self.eat('{');
            self.skip_ws();
            let mut probe = self.clone();
            if let Some(var) = probe
                .read_ident()
                .and_then(|name| env.route_vars.get(&name))
            {
                if !branches.is_empty() {
                    return Err(self.err("拦截变量必须在响应分支之前更新"));
                }
                *self = probe;
                let binding = self.binding(&parameter, var, condition)?;
                if matches!(&binding.source, CaptureSource::Projection(columns) if columns.iter().any(|column| column.cast))
                    && (local.bindings.contains_key("String") || local.static_values.contains_key("String")
                        || local.factories.contains_key("String") || local.functions.contains_key("String")) {
                    return Err(self.err("String 不能被遮蔽"));
                }
                bindings.push(binding);
                if braced {
                    self.route_tokens(&["}"])?;
                }
                continue;
            }
            if let Some(filter) = condition {
                if !braced {
                    return Err(self.err("条件 reply 需要花括号"));
                }
                let (yes, returned) = self.reply(&local, &parameter, true)?;
                self.route_tokens(&["}"])?;
                size += yes.to_string().len();
                branches.push(branch(filter, yes));
                fallthrough &= returned;
                else_if = false;
                if self.eat_ident("else") {
                    self.skip_ws();
                    if self.eat('{') {
                        self.skip_ws();
                        let other = self.reply(&local, &parameter, true)?.0;
                        self.route_tokens(&["}"])?;
                        break other;
                    }
                    if !self.clone().eat_ident("if") {
                        return Err(self.err("else 后需要 if 或响应块"));
                    }
                    else_if = true;
                } else if !fallthrough {
                    return Err(self.err("条件 reply 后必须 return 或使用 else"));
                }
                continue;
            }
            if !bindings.is_empty() && branches.is_empty() && self.eat('}') {
                return Ok((None, bindings));
            }
            break self.reply(&local, &parameter, true)?.0;
        };
        self.expect('}')?;
        let raw = if branches.is_empty() {
            default.to_string()
        } else {
            branches.push(json!({"default":true,"reply":default}));
            format!("\u{7}{}", json!({"branches":branches}))
        };
        if raw.len() > STATIC_VALUE_BYTES {
            return Err(self.err("拦截响应超过 1 MiB"));
        }
        Ok((Some(raw), bindings))
    }
}

fn branch(filter: QueryFilter, reply: Value) -> Value {
    let mut branch = json!(filter);
    branch["reply"] = reply;
    branch
}

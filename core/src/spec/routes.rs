//! Complete route handlers for the task engine. This grammar never extracts a
//! reply from a callback whose other statements cannot be represented.
use super::*;

#[derive(Clone)]
pub(super) struct Variable {
    pub slot: usize,
    pub flag: bool,
    pub bound: Cell<bool>,
}

fn taken(env: &Env, name: &str) -> bool {
    env.route_vars.contains_key(name)
        || env.static_values.contains_key(name)
        || env.bindings.contains_key(name)
        || env.factories.contains_key(name)
        || env.functions.contains_key(name)
        || callback::invalid_name(name)
        || matches!(
            name,
            "String" | "JSON" | "Cypress" | "encodeURIComponent" | "location"
        )
}

impl Cursor<'_> {
    pub(super) fn starts_counter(&self) -> bool {
        let mut probe = self.clone();
        probe.skip_ws();
        if probe.read_ident().is_none() {
            return false;
        }
        probe.skip_ws();
        if !probe.eat('=') {
            return false;
        }
        probe.skip_ws();
        probe.eat_ident("false") || probe.eat_ident("0")
    }

    pub(super) fn route_variable(&mut self, env: &mut Env) -> Result<(), String> {
        self.skip_ws();
        let slot = self.i;
        let name = self
            .read_ident()
            .ok_or_else(|| self.err("需要拦截计数变量名"))?;
        if taken(env, &name) {
            return Err(self.err("拦截计数变量不能重名或遮蔽外层声明"));
        }
        self.skip_ws();
        self.expect('=')?;
        self.skip_ws();
        let flag = self.eat_ident("false");
        if !flag && !self.eat('0') {
            return Err(self.err("Rust + Node 的局部 let 只支持拦截计数 0 或标志 false"));
        }
        self.callback_separator()?;
        env.route_vars.insert(
            name,
            Variable {
                slot,
                flag,
                bound: Cell::new(false),
            },
        );
        Ok(())
    }

    pub(super) fn starts_route_callback(&self) -> bool {
        if self.peek() == Some('(') {
            return true;
        }
        let mut probe = self.clone();
        probe.read_ident();
        probe.skip_ws();
        probe.rest().starts_with("=>")
    }

    fn route_tokens(&mut self, tokens: &[&str]) -> Result<(), String> {
        for token in tokens {
            self.skip_ws();
            self.expect_str(token)?;
        }
        self.skip_ws();
        Ok(())
    }

    fn response(
        &mut self,
        env: &Env,
        parameter: &str,
        block: bool,
    ) -> Result<(Value, bool), String> {
        self.skip_ws();
        let returned = block && self.eat_ident("return");
        let mark = self.i;
        self.skip_ws();
        if returned && self.src[mark..self.i].contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
            return Err(self.err("return 与 reply 必须在同一行"));
        }
        if !self.eat_ident(parameter) {
            return Err(self.err("此请求回调需要官方 Cypress，期望参数自身的 reply"));
        }
        self.route_tokens(&[".", "reply", "("])?;
        let reply = self.parse_js_value(env)?;
        crate::runner_api::check_response(&reply.to_string()).map_err(|msg| self.err(&msg))?;
        self.skip_ws();
        self.expect(')')?;
        if block {
            self.callback_separator()?;
        }
        self.skip_ws();
        Ok((reply, returned))
    }

    fn conditional_response(&mut self, env: &Env, parameter: &str) -> Result<String, String> {
        self.route_tokens(&["("])?;
        let cast = self.eat_ident("String");
        if cast {
            if env.bindings.contains_key("String")
                || env.static_values.contains_key("String")
                || env.functions.contains_key("String")
            {
                return Err(self.err("String 不能被遮蔽"));
            }
            self.route_tokens(&["("])?;
        }
        self.route_tokens(&[parameter, ".", "query", "."])?;
        let key = self.read_ident().ok_or_else(|| self.err("需要查询字段"))?;
        if cast {
            self.route_tokens(&[")"])?;
        }
        self.skip_ws();
        let negative = self.rest().starts_with("!==");
        self.route_tokens(&[if negative { "!==" } else { "===" }])?;
        let value = self.parse_quoted_static()?;
        if cast && value == "undefined" {
            return Err(self.err("不支持对缺失查询参数的字符串转换"));
        }
        self.route_tokens(&[")", "{"])?;
        let (mut yes, mut returned) = self.response(env, parameter, true)?;
        if !returned && self.eat_ident("return") {
            self.skip_ws();
            self.eat(';');
            returned = true;
        }
        self.route_tokens(&["}"])?;
        let other = self.eat_ident("else");
        if other {
            self.route_tokens(&["{"])?;
        } else if !returned {
            return Err(self.err("条件 reply 后必须 return 或使用 else"));
        }
        let (mut no, _) = self.response(env, parameter, true)?;
        if other {
            self.route_tokens(&["}"])?;
        }
        if negative {
            std::mem::swap(&mut yes, &mut no);
        }
        let branches = serde_json::json!({"branches":[{"key":key,"value":value,"reply":yes},{"default":true,"reply":no}]});
        Ok(format!("\u{7}{branches}"))
    }

    pub(super) fn task_route(&mut self, env: &Env) -> Result<(String, Option<usize>), String> {
        let parameter = self.arrow_parameter()?;
        if taken(env, &parameter) {
            return Err(self.err("请求参数不能遮蔽外层声明"));
        }
        let block = self.eat('{');
        self.skip_ws();
        let mut counter = None;
        if block {
            let mut probe = self.clone();
            if let Some(var) = probe
                .read_ident()
                .and_then(|name| env.route_vars.get(&name))
            {
                *self = probe;
                self.skip_ws();
                if var.flag {
                    self.expect('=')?;
                    self.skip_ws();
                    self.expect_str("true")?;
                } else if self.rest().starts_with("+=") {
                    self.expect_str("+=")?;
                    self.skip_ws();
                    self.expect('1')?;
                } else {
                    self.expect_str("++")?;
                }
                self.callback_separator()?;
                self.skip_ws();
                if var.bound.replace(true) {
                    return Err(self.err("每个计数变量只能绑定一条拦截"));
                }
                counter = Some(var.slot);
            }
        }
        let raw = if block && self.eat_ident("if") {
            self.conditional_response(env, &parameter)?
        } else {
            self.response(env, &parameter, block)?.0.to_string()
        };
        if block {
            self.expect('}')?;
        }
        Ok((raw, counter))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_callbacks_require_complete_replies_and_typed_local_counters() {
        for handler in [
            "req => { unknown(); req.reply({body:1}) }",
            "r => { req.reply({body:1}) }",
            "r => { r.reply({body:1}); leaked() }",
            "r => { return\nr.reply({body:1}) }",
            "r => { r.reply({body:1, headers:{key:'v'}}) }",
            "r => { if (r.query.k === 'a') {r.reply({body:1})} r.reply({body:2}) }",
            "r => { if (other.query.k === 'a') {return r.reply({body:1})} r.reply({body:2}) }",
            "r => { if (r.query.k === 'a') {return r.reply({body:1})} }",
            "r => { n++; r.reply({body:n}) }",
            "r => { n += 2; r.reply({body:1}) }",
            "r => { n = true; r.reply({body:1}) }",
            "n => { n++; n.reply({body:1}) }",
        ] {
            let src = format!("it('x',()=>{{let n=0;cy.intercept('GET','/x',{handler})}})");
            assert!(parse_with_tasks(&src).is_err(), "{handler}");
        }
        let route = "cy.intercept('GET','/x',r=>{n++; r.reply({body:1})});";
        for rest in [
            route,
            "cy.then(()=>{expect(n).to.eq('0')})",
            "cy.then(()=>{expect(n).to.eq(1); unknown()})",
            "cy.then(()=>{expect(n).to.eq(1)}).its('count')",
            "cy.task('log',n)",
            "cy.window().then(w=>{cy.task('log','n='+w.n)})",
            "cy.window().then(w=>{cy.task('log','n='+n);expect(w.n).to.eq(1)})",
            "cy.window().then(w=>{cy.task('log','n='+n);expect(w.location.pathname).to.eq('/')})",
        ] {
            let src = format!("it('x',()=>{{let n=0;{route}{rest}}})");
            assert!(parse_with_tasks(&src).is_err(), "{rest}");
        }
        for decl in [
            "const n=0;",
            "let n=false;",
            "",
            "let n=0;cy.then(()=>{expect(n).to.eq(0)});",
        ] {
            let src = format!("it('x',()=>{{{decl}{route}}})");
            assert!(parse_with_tasks(&src).is_err(), "{decl}");
        }
        let src = format!(
            "it('x',()=>{{let n=0;{route}}});it('y',()=>{{cy.then(()=>{{expect(n).to.eq(1)}})}})"
        );
        assert!(parse_with_tasks(&src).is_err());
    }
}

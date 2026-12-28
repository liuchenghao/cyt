//! Complete route handlers for the task engine. This grammar never extracts a
//! reply from a callback whose other statements cannot be represented.
use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CaptureSource {
    Query,
    Body,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct QueryFilter {
    pub key: String,
    pub value: String,
    pub negative: bool,
    pub cast: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RouteBinding {
    Counter(usize),
    Capture {
        slot: usize,
        source: CaptureSource,
        history: bool,
        filter: Option<QueryFilter>,
    },
}

#[derive(Clone)]
pub(super) struct Variable {
    pub slot: usize,
    pub flag: bool,
    pub capture: bool,
    history: bool,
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
            "String" | "JSON" | "Cypress" | "encodeURIComponent" | "location" | "document"
        )
}

impl Cursor<'_> {
    pub(super) fn starts_route_variable(&self, declaration: &str) -> bool {
        let mut probe = self.clone();
        probe.skip_ws();
        let Some(name) = probe.read_ident() else {
            return false;
        };
        probe.skip_ws();
        if !probe.eat('=') {
            return false;
        }
        probe.skip_ws();
        let history = probe.eat('[') && {
            probe.skip_ws();
            probe.eat(']')
        };
        if !history
            && !(declaration == "let"
                && (probe.eat_ident("false") || probe.eat_ident("0") || probe.eat_ident("null")))
        {
            return false;
        }
        // Ordinary static values may coexist with routes. Only reserve names
        // written later, never names mentioned in a string or a comment.
        while probe.i < probe.end {
            probe.skip_ws();
            if probe.at_string() {
                if probe.skip_string().is_err() {
                    return false;
                }
            } else if let Some(word) = probe.read_ident() {
                if word != name {
                    continue;
                }
                probe.skip_ws();
                if history {
                    if probe.eat('.') {
                        probe.skip_ws();
                        if probe.eat_ident("push") {
                            return true;
                        }
                    }
                } else if probe.rest().starts_with("++")
                    || probe.rest().starts_with("+=")
                    || (probe.eat('=') && !matches!(probe.peek(), Some('=' | '>')))
                {
                    return true;
                }
            } else {
                probe.bump();
            }
        }
        false
    }

    pub(super) fn route_variable(&mut self, env: &mut Env) -> Result<(), String> {
        self.skip_ws();
        let slot = self.i;
        let name = self
            .read_ident()
            .ok_or_else(|| self.err("需要拦截变量名"))?;
        if taken(env, &name) {
            return Err(self.err("拦截变量不能重名或遮蔽外层声明"));
        }
        self.skip_ws();
        self.expect('=')?;
        self.skip_ws();
        let history = self.eat('[');
        if history {
            self.skip_ws();
            self.expect(']')?;
        }
        let capture = history || self.eat_ident("null");
        let flag = !capture && self.eat_ident("false");
        if !capture && !flag {
            self.expect('0')?;
        }
        self.callback_separator()?;
        env.route_vars.insert(
            name,
            Variable {
                slot,
                flag,
                capture,
                history,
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

    pub(super) fn route_tokens(&mut self, tokens: &[&str]) -> Result<(), String> {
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

    fn query_filter(&mut self, env: &Env, parameter: &str) -> Result<QueryFilter, String> {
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
        self.route_tokens(&[")"])?;
        Ok(QueryFilter {
            key,
            value,
            negative,
            cast,
        })
    }

    fn conditional_response(
        &mut self,
        env: &Env,
        parameter: &str,
        filter: QueryFilter,
    ) -> Result<String, String> {
        let QueryFilter {
            key,
            value,
            negative,
            ..
        } = filter;
        self.route_tokens(&["{"])?;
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

    pub(super) fn task_route(
        &mut self,
        env: &Env,
    ) -> Result<(String, Option<RouteBinding>), String> {
        let parameter = self.arrow_parameter()?;
        if taken(env, &parameter) {
            return Err(self.err("请求参数不能遮蔽外层声明"));
        }
        let block = self.eat('{');
        self.skip_ws();
        let mut binding = None;
        let mut condition = None;
        if block {
            if self.eat_ident("if") {
                condition = Some(self.query_filter(env, &parameter)?);
            }
            let mut probe = self.clone();
            let guarded_block = condition.is_some() && probe.eat('{');
            probe.skip_ws();
            if let Some(var) = probe
                .read_ident()
                .and_then(|name| env.route_vars.get(&name))
            {
                *self = probe;
                self.skip_ws();
                if var.capture {
                    if var.history {
                        self.route_tokens(&[".", "push", "("])?;
                    } else {
                        self.route_tokens(&["="])?;
                    }
                    self.route_tokens(&[&parameter, "."])?;
                    let source = if self.eat_ident("query") {
                        CaptureSource::Query
                    } else if self.eat_ident("body") {
                        CaptureSource::Body
                    } else {
                        return Err(self.err("请求采集只支持 req.query 或 req.body"));
                    };
                    if var.history {
                        self.skip_ws();
                        self.expect(')')?;
                    }
                    binding = Some(RouteBinding::Capture {
                        slot: var.slot,
                        source,
                        history: var.history,
                        filter: condition.take(),
                    });
                } else if condition.is_some() {
                    return Err(self.err("暂不支持条件计数"));
                } else if var.flag {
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
                if guarded_block {
                    self.route_tokens(&["}"])?;
                }
                if var.bound.replace(true) {
                    return Err(self.err("每个局部变量只能绑定一条拦截"));
                }
                if !var.capture {
                    binding = Some(RouteBinding::Counter(var.slot));
                }
                if self.eat_ident("if") {
                    condition = Some(self.query_filter(env, &parameter)?);
                }
            }
        }
        let raw = if let Some(filter) = condition {
            self.conditional_response(env, &parameter, filter)?
        } else {
            self.response(env, &parameter, block)?.0.to_string()
        };
        if block {
            self.expect('}')?;
        }
        Ok((raw, binding))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_captures_are_local_and_require_complete_callbacks() {
        let src = r#"it('x',()=>{
            const rows=[]; let empty=null; // rows.push(req.query)
            cy.intercept('GET','/rows', {body:{rows:rows,empty:empty}})
            const seen=[]
            cy.intercept('GET','/x', r=>{
                if (r.query.kind !== 'skip') {seen.push(r.query)}
                r.reply({body:'empty = r.body'})
            })
            cy.then(()=>{expect(seen[0].page).to.eq('1')})
        })"#;
        assert!(parse_run(src).is_err());
        assert!(parse_proposal(src).is_err());
        parse_with_tasks(src).unwrap();
        for invalid in [
            "seen.push(other.query)",
            "seen.push(r.query.page)",
            "seen.push(r.query);doMore()",
            "seen.push({page:r.query.page})",
            "seen.push(r.query,r.body)",
        ] {
            assert!(
                parse_with_tasks(&src.replace("seen.push(r.query)", invalid)).is_err(),
                "{invalid}"
            );
        }
        let route = "let q=null;cy.intercept('GET','/x',r=>{q=r.query;r.reply({body:1})});";
        for action in [
            "cy.task('log',q)", "cy.wrap(q)", "cy.then(()=>{expect(q.name).to.have.length('1')})",
            "cy.then(()=>{cy.task('log','v='+JSON.stringify(q));q.name='a'})",
            "cy.then(()=>{cy.task('log','v='+JSON.stringify(q));cy.task('log','v='+JSON.stringify(q))})",
            "cy.then(()=>{cy.task('log','v='+JSON.stringify(q, null, 2))})",
            "cy.then(()=>{const JSON=q;cy.task('log','v='+JSON.stringify(q))})",
            "cy.intercept('POST','/x',r=>{q=r.body;r.reply({body:1})})",
            "let b=null;cy.intercept('GET','/b',r=>{b=r.body;r.reply({body:1})});cy.then(()=>{expect(q&&b.name).to.eq('x')})",
            "let b=null;cy.intercept('GET','/b',r=>{b=r.body;r.reply({body:1})});cy.then(()=>{expect(q).to.exist;expect(b).to.exist})",
        ] {
            assert!(parse_with_tasks(&format!("it('x',()=>{{{route}{action}}})")).is_err(),"{action}");
        }
    }

    #[test]
    fn page_reads_do_not_allow_writes_or_raw_storage_tasks() {
        for action in [
            "const v=w.localStorage.getItem('k');cy.task('log','v='+v)",
            "const v=w.localStorage.getItem('k');cy.task('log','v='+JSON.stringify(v))",
            "const v=w.localStorage.getItem(w.name);expect(v).to.exist",
            "const v=w.localStorage.setItem('k','v');expect(v).to.exist",
            "const v=other.localStorage.getItem('k');expect(v).to.exist",
            "const v=w.document.body.innerText.trim();w.close();expect(v).to.have.length(0)",
            "const v=w.localStorage.getItem('k');const z=w.localStorage.getItem('z');expect(v).to.exist;expect(z).to.exist",
        ] {
            assert!(parse_with_tasks(&format!("it('x',()=>{{cy.window().then(w=>{{{action}}})}})")).is_err(),"{action}");
        }
    }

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

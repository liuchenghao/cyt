//! Complete route handlers for the task engine. This grammar never extracts a
//! reply from a callback whose other statements cannot be represented.
use super::*;

mod response;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CaptureSource {
    Counter,
    Query,
    Body,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct QueryFilter {
    pub key: String,
    pub value: String,
    #[serde(default)]
    pub negative: bool,
    #[serde(default)]
    pub cast: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RouteBinding {
    pub slot: usize,
    pub source: CaptureSource,
    pub history: bool,
    pub filter: Option<QueryFilter>,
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
            "String"
                | "JSON"
                | "Cypress"
                | "encodeURIComponent"
                | "location"
                | "document"
                | "Array"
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

    pub(super) fn route_variable(
        &mut self,
        env: &mut Env,
        declaration: &str,
    ) -> Result<(), String> {
        loop {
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
            let mut next = self.clone();
            next.skip_ws();
            if !next.eat(',') {
                return self.callback_separator();
            }
            if !next.starts_route_variable(declaration) {
                return Err(next.err("同组声明只支持独立拦截变量"));
            }
            *self = next;
        }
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

    fn binding(
        &mut self,
        parameter: &str,
        var: &Variable,
        filter: Option<QueryFilter>,
    ) -> Result<RouteBinding, String> {
        self.skip_ws();
        let source = if var.capture {
            if var.history {
                self.route_tokens(&[".", "push", "("])?;
            } else {
                self.route_tokens(&["="])?;
            }
            self.route_tokens(&[parameter, "."])?;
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
            source
        } else {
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
            CaptureSource::Counter
        };
        self.callback_separator()?;
        self.skip_ws();
        if var.bound.replace(true) {
            return Err(self.err("每个局部变量只能绑定一次"));
        }
        Ok(RouteBinding {
            slot: var.slot,
            source,
            history: var.history,
            filter,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dynamic_routes_require_bounded_data_and_complete_branches() {
        let src = r#"const R = (id, label='01') => ({id, label, type:'4'})
            it('x',()=>{ cy.intercept('GET','/rows', r=>{
                const page = String(r.query.page)
                const prefix = 'row'
                const rows = Array.from({length:2}, (_,i)=>R(i+1,prefix+i))
                if (page === '1') {return r.reply({body:rows})}
                else if (page === '2') {return r.reply({body:R(3)})}
                r.reply({body:[]})
            }) })"#;
        parse_with_tasks(src).unwrap();
        assert!(parse_run(src).is_err());
        assert!(parse_proposal(src).is_err());
        for (from, to) in [
            ("length:2", "length:1001"),
            ("length:2", "length:page"),
            ("(_,i)=>R(i+1,prefix+i)", "(_,page)=>R(page)"),
            ("(_,i)=>R(i+1,prefix+i)", "(_,r)=>R(r)"),
            ("R(i+1,prefix+i)", "R(i+1,run())"),
            ("label='01'", "label=`${run()}`"),
            ("return r.reply({body:rows})", "r.reply({body:rows})"),
            ("r.reply({body:[]})", "r.reply({body:[]});doMore()"),
            ("r.reply({body:[]})", ""),
        ] {
            assert!(parse_with_tasks(&src.replace(from, to)).is_err(), "{from} -> {to}");
        }
        for expr in ["v.location.pathname", "JSON.stringify(v)", "v.text('mutate')"] {
            let src = format!("it('x',()=>{{cy.get('p').then(v=>{{cy.task('log','text='+{expr})}})}})");
            assert!(parse_with_tasks(&src).is_err(), "{expr}");
        }
    }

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
            "cy.then(()=>{cy.task('log','v='+JSON.stringify(q));cy.task('log','v='+JSON.stringify(other))})",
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

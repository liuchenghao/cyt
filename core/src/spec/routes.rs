//! Complete route handlers for the task engine. This grammar never extracts a
//! reply from a callback whose other statements cannot be represented.
use super::*;

mod response;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CaptureSource {
    Counter,
    Query,
    Body,
    Projection(Vec<RequestColumn>),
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
            let source = self.capture_source(parameter, var.history)?;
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

    fn capture_column(&mut self, parameter: &str) -> Result<RequestColumn, String> {
        self.skip_ws();
        let cast = self.eat_ident("String");
        if cast {
            self.route_tokens(&["("])?;
        }
        if parameter.is_empty() || !self.eat_ident(parameter) {
            return Err(self.err("请求采集只能读取回调自身参数"));
        }
        self.route_tokens(&["."])?;
        let root = self.read_ident().filter(|name| matches!(name.as_str(), "query" | "body"))
            .ok_or_else(|| self.err("请求采集只支持 req.query 或 req.body"))?;
        let mut fields = vec![root];
        loop {
            let mut next = self.clone();
            next.skip_ws();
            if !next.eat('.') {
                break;
            }
            *self = next;
            self.skip_ws();
            if fields.len() >= 32 {
                return Err(self.err("请求采集路径最多 32 段"));
            }
            let field = self.read_ident()
                .filter(|name| !callback::invalid_name(name)
                    && !matches!(name.as_str(), "__proto__" | "constructor" | "prototype"))
                .ok_or_else(|| self.err("请求采集需要静态字段路径"))?;
            fields.push(field);
        }
        if cast {
            self.route_tokens(&[")"])?;
        }
        let mut empty_fallback=false;let mut probe=self.clone();probe.skip_ws();
        if probe.rest().starts_with("||"){probe.i+=2;probe.skip_ws();if cast || !probe.parse_quoted_static()?.is_empty(){return Err(probe.err("请求采集只支持原始字段 || 空字符串"))}empty_fallback=true;*self=probe;}
        Ok(RequestColumn { empty_fallback, key: None, path: fields.join("."), guarded: false, cast })
    }

    fn capture_source(&mut self, parameter: &str, history: bool) -> Result<CaptureSource, String> {
        self.skip_ws();
        if self.eat('{') {
            let mut columns: Vec<RequestColumn> = vec![];
            loop {
                self.skip_ws();
                if self.eat('}') {
                    if columns.is_empty() {
                        return Err(self.err("请求采集对象至少需要一个字段"));
                    }
                    break;
                }
                if columns.len() >= 32 {
                    return Err(self.err("请求采集对象最多 32 个字段"));
                }
                let key = self.read_ident()
                    .filter(|name| !callback::invalid_name(name) && name != "__proto__")
                    .ok_or_else(|| self.err("请求采集对象需要静态字段名"))?;
                if columns.iter().any(|column| column.key.as_ref() == Some(&key)) {
                    return Err(self.err("请求采集对象字段不能重复"));
                }
                self.route_tokens(&[":"])?;
                let mut column = self.capture_column(parameter)?;
                column.key = Some(key);
                columns.push(column);
                self.skip_ws();
                if self.eat('}') {
                    break;
                }
                self.route_tokens(&[","])?;
            }
            return Ok(CaptureSource::Projection(columns));
        }
        let column = self.capture_column(parameter)?;
        if !column.cast {
            return match column.path.as_str() {
                "query" => Ok(CaptureSource::Query),
                "body" => Ok(CaptureSource::Body),
                _ => Err(self.err("直接字段采集须放在对象中；标量历史可用 String(req.query.field)")),
            };
        }
        if !history {
            return Err(self.err("String 标量采集仅支持追加到请求历史"));
        }
        Ok(CaptureSource::Projection(vec![column]))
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
            "seen.push({page:other.query.page})",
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
        ] {
            assert!(parse_with_tasks(&format!("it('x',()=>{{{route}{action}}})")).is_err(),"{action}");
        }
    }

    #[test]
    fn request_capture_projections_require_static_unique_fields_and_complete_handlers() {
        let source = |expression: &str| format!("it('case',()=>{{const seen=[];cy.intercept('POST','/entries',r=>{{if(String(r.query.kind)==='A') seen.push({expression});r.reply({{body:1}})}});cy.then(()=>{{expect(seen.length).to.eq(1)}})}})");
        for expression in [
            "{name:r.query.name,status:r.query.status}",
            "{current:String(r.query.current),size:String(r.query.size),id:r.body.row.id}",
            "{body:r.body,query:r.query}",
            "String(r.query.current)",
            "{kind:String(r.query.missing),}",
        ] {
            let script = source(expression);
            parse_with_tasks(&script).unwrap();
            assert!(parse_run(&script).is_err());
            assert!(parse_proposal(&script).is_err());
        }
        for expression in [
            "{name:other.query.name}", "{name:r.query.name,name:r.body.name}",
            "{__proto__:r.body}", "{name:r.query.constructor}", "{name:r.body.__proto__}",
            "{[r.query.name]:r.body}", "{...r.body}", "{name}", "{name:r.body.name()}",
            "{name:mutate(r.body)}", "{name:r.body.name='x'}", "{name:r.body.name+1}",
            "{name:r.url}", "{name:r.query[name]}", "{}", "r.query.name", "String(other.body.name)",
            "String(r.body.name,run())", "{name:r.query.name});run();seen.push(r.query",
        ] {
            assert!(parse_with_tasks(&source(expression)).is_err(), "{expression}");
        }
        let fields = (0..33).map(|index| format!("field{index}:r.body.id")).collect::<Vec<_>>().join(",");
        assert!(parse_with_tasks(&source(&format!("{{{fields}}}"))).is_err());
        let path = format!("{{value:r.body{}}}", ".field".repeat(32));
        assert!(parse_with_tasks(&source(&path)).is_err());
        for declaration in ["const String='shadow';", "const String=(value)=>({value});"] {
            let shadow = source("String(r.query.current)")
                .replace("String(r.query.kind)", "r.query.kind")
                .replace("const seen=[];", &format!("{declaration}const seen=[];"));
            assert!(parse_with_tasks(&shadow).unwrap_err().contains("String 不能被遮蔽"));
        }
        let latest = "it('case',()=>{let q=null;cy.intercept('POST','/entries',r=>{q={name:r.query.name,id:r.body.id};r.reply({body:1})});cy.then(()=>{expect(q.id).to.eq(1)})})";
        parse_with_tasks(latest).unwrap();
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

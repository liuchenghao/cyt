//! Compile a small set of pure array operations. Predicates contain only
//! literal data; no user callbacks are sent to the page.
use super::*;
use CallbackField as F;
use CallbackQuery as Q;

impl Cursor<'_> {
    pub(super) fn array_from(
        &mut self,
        env: &Env,
        reads: &mut Reads,
        remaining: &mut usize,
        window: bool,
    ) -> Result<CallbackRead, String> {
        if reads.contains_key("Array") || env.bindings.contains_key("Array")
            || env.static_values.contains_key("Array") || env.functions.contains_key("Array")
            || env.factories.contains_key("Array") || env.route_vars.contains_key("Array")
        {
            return Err(self.err("Array 不能被遮蔽"));
        }
        self.route_tokens(&["Array", ".", "from", "("])?;
        let source = if window {
            self.document_path(env, reads, remaining)?
        } else {
            self.read_path(reads, remaining, true)?
        };
        let CallbackRead::Dom { mut queries, field: F::NodeList } = source else {
            return Err(self.err("Array.from 需要 querySelectorAll 的节点列表"));
        };
        self.skip_ws();
        self.expect(')')?;
        queries.push(Q::Array);
        self.path_tail(CallbackRead::Dom { queries, field: F::NodeArray }, reads, remaining, true)
    }

    pub(super) fn node_text(&mut self, param: &str, predicate: bool) -> Result<NodeText, String> {
        let grouped = self.eat('(');
        self.route_tokens(&[param, ".", "textContent"])?;
        let fallback = self.rest().starts_with("||");
        if fallback {
            self.route_tokens(&["||"])?;
            if !self.parse_quoted_static()?.is_empty() {
                return Err(self.err("节点文本回退必须为空字符串"));
            }
        }
        if grouped {
            self.route_tokens(&[")"])?;
        } else if fallback && predicate {
            return Err(self.err("比较回退文本时需要括号"));
        } else if fallback {
            return Ok(NodeText::Raw);
        }
        let mut probe = self.clone();
        if probe.route_tokens(&[".", "replace", "(", r"/\s+/g", ","]).is_ok() {
            if probe.parse_quoted_static()? != " " {
                return Err(probe.err("仅支持用一个空格替换连续空白"));
            }
            probe.route_tokens(&[")", ".", "trim", "(", ")"])?;
            *self = probe;
            return Ok(NodeText::Normalize);
        }
        if self.clone().route_tokens(&[".", "trim"]).is_ok() {
            self.route_tokens(&[".", "trim", "(", ")"])?;
            return Ok(NodeText::Trim);
        }
        Ok(NodeText::Raw)
    }

    pub(super) fn array_method(
        &mut self,
        queries: &mut Vec<Q>,
        field: &mut F,
        name: &str,
    ) -> Result<bool, String> {
        match (*field, name) {
            (F::NodeArray, "find" | "filter" | "some" | "every" | "map") => {
                let param = self.arrow_parameter()?;
                let text = self.node_text(&param, name != "map")?;
                if name == "map" {
                    queries.push(Q::MapText(text));
                    *field = F::Strings;
                    return Ok(true);
                }
                let includes = self.eat('.');
                if includes {
                    self.route_tokens(&["includes", "("])?;
                } else {
                    self.route_tokens(&["==="])?;
                }
                let value = self.parse_quoted_static()?;
                if includes {
                    self.skip_ws();
                    self.expect(')')?;
                }
                let predicate = TextPredicate { text, includes, value };
                match name {
                    "some" | "every" => {
                        queries.push(if name == "some" { Q::Some(predicate) } else { Q::Every(predicate) });
                        *field = F::Boolean;
                    }
                    _ => {
                        queries.push(Q::Select(predicate));
                        if name == "find" {
                            queries.push(Q::First);
                            *field = F::Node;
                        }
                    }
                }
            }
            (F::Strings, "map") => {
                let param = self.arrow_parameter()?;
                self.route_tokens(&[&param, ".", "slice", "(", "0", ","])?;
                let limit = self.parse_number()?.parse().map_err(|_| self.err("slice 需要非负整数"))?;
                self.skip_ws();
                self.expect(')')?;
                queries.push(Q::SliceTexts(limit));
            }
            (F::Strings, "includes") => {
                queries.push(Q::HasString(self.parse_quoted_static()?));
                *field = F::Boolean;
            }
            _ => return Ok(false),
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn array_operations_require_complete_pure_expressions_and_typed_operands() {
        let source = r#"it('case',()=>{cy.window().then(w=>{
            const cards=Array.from(w.document.querySelectorAll('article'))
            const found=cards.find(e=>(e.textContent || '').includes('foo'))
            const active=found ? !!found.querySelector('i') : false
            const has=cards.some(e=>e.textContent==='foo')
            expect(active).to.eq(has)
        })})"#;
        parse_with_tasks(source).unwrap();
        assert!(parse_proposal(source).is_err());
        assert!(parse_run(source).is_err());
        // V5 permits pure conditions and typed comparisons; wrong expected
        // types fail during execution rather than being rejected as syntax.
        for (from,to) in [
            ("Array.from(w.document.querySelectorAll('article'))", "w.document.querySelectorAll('article')"),
            ("e.textContent==='foo'", "e.textContent || '' === 'foo'"),
            ("e.textContent==='foo'", "e.textContent==='foo' || true"),
            ("!!found", "!!cards"),
            ("cards.some(e=>e.textContent==='foo')", "w.location.pathname"),
            (": false", ": true"),
            ("eq(has)", "eq(has); found.click()"),
] { parse_with_tasks(&source.replace(from,to)).unwrap_or_else(|e|panic!("{from} -> {to}: {e}")); }
        for (from, to) in [
            ("cards.some(e=>e.textContent==='foo')", "cards.length"),
            ("cards.some(e=>e.textContent==='foo')", "cards.map(e=>e.textContent)"),
            ("'article'", "w.location.hash"),
            ("e.textContent==='foo'", "e.remove()"),
            ("e.textContent==='foo'", "other.textContent==='foo'"),
            ("eq(has)", "eq(has, false)"),

        ] {
            assert!(parse_with_tasks(&source.replace(from, to)).is_err(), "{to}");
        }
    }
}

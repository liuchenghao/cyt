//! Lower read-only element expressions into queries. Neither callback nor helper
//! source is evaluated in the browser or passed to the task process.
use super::*;

impl Cursor<'_> {
    pub(super) fn dom_expr(
        &mut self,
        env: &Env,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<CallbackRead, String> {
        if self.clone().eat_ident("Array") {
            return self.array_from(env, reads, remaining, false);
        }
        let mut call = self.clone();
        if let Some(name) = call.read_ident() {
            if !reads.contains_key(&name)
                && !env.bindings.contains_key(&name)
                && !env.static_values.contains_key(&name)
                && !env.route_vars.contains_key(&name)
            {
                if let Some(helper) = env.functions.get(&name) {
                    call.route_tokens(&["("])?;
                    let mut arg = call.read_path(reads, remaining, true)?;
                    if matches!(&arg, CallbackRead::Path(p) if p.is_empty()) {
                        arg = CallbackRead::Dom {
                            queries: vec![],
                            field: CallbackField::Elements,
                        };
                    }
                    call.skip_ws();
                    call.expect(')')?;
                    let mut body = Cursor {
                        src: self.src,
                        i: helper.start,
                        end: helper.end,
                    };
                    let value = body.dom_helper(helper, arg, remaining)?;
                    *self = call;
                    return Ok(value);
                }
            }
        }
        self.dom_scalar(reads, remaining)
    }

    // A single collection parameter, local read-only bindings and one return.
    // Use a fresh scope and disallow nested calls, early returns and side effects.
    fn dom_helper(
        &mut self,
        helper: &Function,
        arg: CallbackRead,
        remaining: &mut usize,
    ) -> Result<CallbackRead, String> {
        let [param] = helper.params.as_slice() else {
            return Err(self.err("元素辅助函数需要一个集合参数"));
        };
        if invalid_name(&param.name)
            || param.default.is_some()
            || !matches!(&arg, CallbackRead::Path(p) if p.is_empty())
                && !matches!(
                    &arg,
                    CallbackRead::Dom {
                        field: CallbackField::Elements,
                        ..
                    }
                )
        {
            return Err(self.err("辅助函数只能读取传入的元素集合"));
        }
        let mut probe = self.clone();
        probe.skip_ws();
        if probe.eat_ident("const") {
            probe.skip_ws();
            probe.read_ident();
            probe.skip_ws();
            if probe.eat('=') {
                probe.skip_ws();
                if probe.peek() == Some('[') {
                    return self.row_collection(&param.name, arg, remaining);
                }
            }
        }
        let mut locals = Reads::from([(param.name.clone(), (arg, false))]);
        self.skip_ws();
        while self.eat_ident("const") {
            self.skip_ws();
            let key = self.read_ident().ok_or_else(|| self.err("需要局部变量"))?;
            if invalid_name(&key) || locals.contains_key(&key) {
                return Err(self.err("辅助函数局部变量重复或无效"));
            }
            self.route_tokens(&["="])?;
            let read = self.dom_scalar(&mut locals, remaining)?;
            locals.insert(key, (read, false));
            self.callback_separator()?;
            self.skip_ws();
        }
        if !self.eat_ident("return") {
            return Err(self.err("元素辅助函数需要显式 return"));
        }
        let start = self.i;
        self.skip_ws();
        if self.src[start..self.i].contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
            return Err(self.err("return 后不能换行"));
        }
        let value = self.dom_scalar(&mut locals, remaining)?;
        self.skip_ws();
        self.eat(';');
        self.skip_ws();
        if self.i != self.end
            || locals.values().any(|(_, used)| !used)
            || !matches!(value, CallbackRead::Dom { .. })
        {
            return Err(self.err("辅助函数只允许完整的只读元素表达式"));
        }
        Ok(value)
    }

    fn dom_scalar(
        &mut self,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<CallbackRead, String> {
        let present = self.rest().starts_with("!!");
        if present {
            self.route_tokens(&["!!"])?;
        }
        let read = self.read_path(reads, remaining, true)?;
        self.dom_tail(read, reads, present)
    }

    pub(super) fn dom_tail(
        &mut self,
        mut read: CallbackRead,
        reads: &mut Reads,
        present: bool,
    ) -> Result<CallbackRead, String> {
        if present {
            let CallbackRead::Dom {
                field: field @ (CallbackField::Node | CallbackField::NullableNode),
                ..
            } = &mut read
            else {
                return Err(self.err("!! 只能判断原生节点是否存在"));
            };
            *field = CallbackField::Present;
        }
        let CallbackRead::Dom { queries, field } = &mut read else {
            return Ok(read);
        };
        let mut tail = self.clone();
        tail.skip_ws();
        if matches!(field, CallbackField::Text | CallbackField::Html) && tail.eat('.') {
            tail.skip_ws();
            if tail.eat_ident("includes") {
                tail.route_tokens(&["("])?;
                let token = tail.parse_quoted_static()?;
                queries.push(if *field == CallbackField::Html {
                    CallbackQuery::HtmlIncludes(token)
                } else {
                    CallbackQuery::Includes(token)
                });
                tail.skip_ws();
                *field = CallbackField::Boolean;
            } else if *field == CallbackField::Html {
                return Ok(read);
            } else if tail.eat_ident("replace") {
                tail.route_tokens(&["(", r"/\s+/g", ","])?;
                if tail.parse_quoted_static()? != " " {
                    return Err(self.err("只支持将连续空白替换为一个空格"));
                }
                tail.route_tokens(&[")", ".", "trim", "("])?;
                *field = CallbackField::NormalizedText;
            } else if tail.eat_ident("trim") {
                tail.route_tokens(&["("])?;
                *field = CallbackField::TrimmedText;
            } else {
                return Ok(read);
            }
            tail.expect(')')?;
            *self = tail;
        } else if *field == CallbackField::Html && tail.rest().starts_with("||") {
            tail.route_tokens(&["||"])?;
            queries.push(CallbackQuery::Or(tail.parse_quoted_static()?));
            *self = tail;
        } else if *field == CallbackField::Length && tail.eat('>') {
            tail.route_tokens(&["0", "&&"])?;
            let name = tail
                .read_ident()
                .ok_or_else(|| tail.err("需要同一元素集合"))?;
            let Some((
                CallbackRead::Dom {
                    queries: other,
                    field: CallbackField::Elements,
                },
                used,
            )) = reads.get_mut(&name)
            else {
                return Err(tail.err("需要同一元素集合"));
            };
            if other != queries {
                return Err(tail.err("长度和 display 必须来自同一集合"));
            }
            *used = true;
            tail.route_tokens(&[".", "css", "("])?;
            if tail.parse_quoted_static()? != "display" {
                return Err(tail.err("只支持读取 display"));
            }
            tail.route_tokens(&[")", "!=="])?;
            if tail.parse_quoted_static()? != "none" {
                return Err(tail.err("仅支持 display !== 'none'"));
            }
            *field = CallbackField::Displayed;
            *self = tail;
        }
        Ok(read)
    }

    pub(super) fn dom_parts(
        &mut self,
        env: &Env,
        reads: &mut Reads,
        remaining: &mut usize,
        prefix: String,
        window: bool,
    ) -> Result<TaskInput, String> {
        let mut parts = vec![DomPart::Literal(prefix)];
        loop {
            if parts.len() >= 64 {
                return Err(self.err("元素任务拼接超过 64 段"));
            }
            if self.at_string() {
                parts.push(DomPart::Literal(self.parse_quoted_static()?));
            } else {
                let json = self.eat_ident("JSON");
                if json {
                    if reads.contains_key("JSON")
                        || env.static_values.contains_key("JSON")
                        || env.bindings.contains_key("JSON")
                        || env.functions.contains_key("JSON")
                        || env.factories.contains_key("JSON")
                    {
                        return Err(self.err("JSON 不能被遮蔽"));
                    }
                    self.route_tokens(&[".", "stringify", "("])?;
                }
                let grouped = self.eat('(');
                self.skip_ws();
                let start = self.i;
                let expr = if window {
                    self.window_dom_expr(env, reads, remaining)?
                } else {
                    self.dom_expr(env, reads, remaining)?
                };
                let CallbackRead::Dom {
                    mut queries,
                    mut field,
                } = expr
                else {
                    return Err(self.err("元素任务只支持读取文本、数量或 display 判断"));
                };
                self.skip_ws();
                if !json && !grouped && self.src[start..self.i].contains("&&") {
                    return Err(self.err("拼接逻辑表达式需要括号"));
                }
                if (json || grouped)
                    && matches!(field, CallbackField::Node | CallbackField::NullableNode)
                    && self.eat('?')
                {
                    self.skip_ws();
                    let same = self.read_path(reads, remaining, true);
                    let mut required = queries.clone();
                    required.push(CallbackQuery::Required);
                    if same
                        != Ok(CallbackRead::Dom {
                            queries: required,
                            field: CallbackField::Value,
                        })
                    {
                        return Err(self.err("条件值需要读取同一节点 value"));
                    }
                    self.route_tokens(&[":"])?;
                    field = if self.eat_ident("null") {
                        CallbackField::ValueOrNull
                    } else if self.parse_quoted_static()?.is_empty() {
                        CallbackField::ValueOrEmpty
                    } else {
                        return Err(self.err("空节点回退仅支持 null 或空字符串"));
                    };
                }
                if grouped && field == CallbackField::Text && self.rest().starts_with("||") {
                    self.route_tokens(&["||"])?;
                    queries.push(CallbackQuery::Or(self.parse_quoted_static()?));
                }
                if grouped {
                    self.skip_ws();
                    self.expect(')')?;
                    self.skip_ws();
                }
                if matches!(
                    field,
                    CallbackField::Elements
                        | CallbackField::Node
                        | CallbackField::NullableNode
                        | CallbackField::NodeList
                        | CallbackField::NodeArray
                ) || (!json && matches!(field, CallbackField::Rows | CallbackField::Strings))
                {
                    return Err(self.err("元素集合不能直接传给任务"));
                }
                let limit = if self.eat('.') {
                    if !matches!(
                        field,
                        CallbackField::Text
                            | CallbackField::Html
                            | CallbackField::TrimmedText
                            | CallbackField::NormalizedText
                    ) {
                        return Err(self.err("slice 只支持文本"));
                    }
                    self.route_tokens(&["slice", "(", "0", ","])?;
                    let n = self
                        .parse_number()?
                        .parse::<u32>()
                        .map_err(|_| self.err("slice 需要非负整数"))?;
                    self.skip_ws();
                    self.expect(')')?;
                    self.skip_ws();
                    Some(n)
                } else {
                    None
                };
                if json {
                    self.expect(')')?;
                }
                parts.push(DomPart::Read {
                    queries,
                    field,
                    json,
                    limit,
                });
            }
            self.skip_ws();
            if !self.eat('+') {
                break;
            }
            self.skip_ws();
        }
        if !parts
            .iter()
            .any(|part| matches!(part, DomPart::Read { .. }))
        {
            return Err(self.err("元素任务需要读取页面值"));
        }
        Ok(TaskInput::Dom(parts))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_helpers_must_be_complete_and_task_values_are_typed() {
        let src = r#"
            function shown(c) {
                const m=c.find('.mask')
                return m.length > 0 && m.css('display') !== 'none'
            }
            it('card',()=>{
                cy.get('section').then(c=>{
                    const rows=c.find('tr')
                    cy.task('log','rows='+rows.length+' shown='+shown(c))
                    expect(shown(c)).to.eq(false)
                    expect(rows.length).to.be.lte(8)
                })
            })"#;
        parse_with_tasks(src).unwrap();
        assert!(parse_run(src).is_err());
        assert!(parse_proposal(src).is_err());
        for (from,to) in [
            ("m.css", "c.css"),
            ("'section').then", "'section').its('length').then"),
] { parse_with_tasks(&src.replace(from,to)).unwrap(); }
        for (from, to) in [
            (".eq(false)", ".eq('false')"),
            (".lte(8)", ".lte('8')"),
            ("return m", "c.click();return m"),
            ("return m", "return\nm"),
            ("'none'", "'none';mutate()"),
            ("'display'", "'display','none'"),
            ("'display'", "'visibility'"),
            (".lte(8)", ".lte(8,9)"),

            ("rows.length+' shown='", "rows.text('x')+' shown='"),
        ] {
            assert!(
                parse_with_tasks(&src.replace(from, to)).is_err(),
                "{from} -> {to}"
            );
        }
    }
}

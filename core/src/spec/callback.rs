use super::*;

fn invalid_name(name: &str) -> bool {
    matches!(
        name,
        "expect"
            | "cy"
            | "true"
            | "false"
            | "null"
            | "undefined"
            | "this"
            | "super"
            | "const"
            | "let"
            | "var"
            | "return"
            | "if"
            | "else"
            | "class"
            | "new"
            | "function"
            | "default"
            | "delete"
            | "void"
            | "throw"
            | "for"
            | "while"
            | "switch"
            | "case"
            | "try"
            | "catch"
            | "finally"
            | "break"
            | "continue"
            | "do"
            | "import"
            | "export"
            | "typeof"
            | "in"
            | "instanceof"
            | "with"
            | "debugger"
            | "extends"
            | "yield"
            | "await"
            | "enum"
            | "implements"
            | "interface"
            | "package"
            | "private"
            | "protected"
            | "public"
            | "static"
            | "arguments"
            | "eval"
    )
}

type Reads = HashMap<String, (CallbackRead, bool)>;

impl Cursor<'_> {
    fn callback_read(
        &mut self,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<CallbackRead, String> {
        let root = self
            .read_ident()
            .ok_or_else(|| self.err("需要回调参数或只读局部变量"))?;
        let (source, used) = reads
            .get_mut(&root)
            .ok_or_else(|| self.err("只能读取本次回调参数或已声明的局部变量"))?;
        *used = true;
        let mut read = source.clone();
        loop {
            let end = self.i;
            self.skip_ws();
            let field = if self.eat('.') {
                self.skip_ws();
                let name = self.read_ident().ok_or_else(|| self.err("需要字段名"))?;
                let mark = self.i;
                self.skip_ws();
                if self.eat('(') {
                    if matches!(&read, CallbackRead::Path(path) if path.is_empty()) {
                        read = CallbackRead::Dom {
                            queries: vec![],
                            field: CallbackField::Elements,
                        };
                    }
                    let CallbackRead::Dom {
                        queries,
                        field: field @ CallbackField::Elements,
                    } = &mut read
                    else {
                        return Err(self.err("只能对元素集合调用只读方法"));
                    };
                    self.skip_ws();
                    match name.as_str() {
                        "first" => queries.push(CallbackQuery::First),
                        "find" => {
                            let selector = self.parse_quoted_static()?;
                            if selector.trim().is_empty() || selector.contains(BASE_URL_MARK) {
                                return Err(self.err("find 需要非空静态 CSS 选择器"));
                            }
                            queries.push(CallbackQuery::Find(selector));
                        }
                        "text" => *field = CallbackField::Text,
                        _ => return Err(self.err(&format!("回调不支持方法 {name}"))),
                    }
                    self.skip_ws();
                    self.expect(')')?;
                    continue;
                }
                self.i = mark;
                name
            } else if self.eat('[') {
                self.skip_ws();
                let index = self.parse_number()?;
                if index
                    .parse::<u32>()
                    .map_or(true, |n| n.to_string() != index)
                {
                    return Err(self.err("数组下标需要非负整数"));
                }
                self.skip_ws();
                self.expect(']')?;
                index
            } else {
                self.i = end;
                break;
            };
            match &mut read {
                CallbackRead::Path(path) => {
                    if !path.is_empty() {
                        path.push('.');
                    }
                    path.push_str(&field);
                }
                CallbackRead::Dom {
                    field: kind @ CallbackField::Elements,
                    ..
                } if field == "length" => *kind = CallbackField::Length,
                _ => return Err(self.err("元素回调只支持集合、length 或 text()")),
            }
        }
        let size = match &read {
            CallbackRead::Path(path) => path.len(),
            CallbackRead::Dom { queries, .. } => queries
                .iter()
                .map(|op| match op {
                    CallbackQuery::First => 8,
                    CallbackQuery::Find(selector) => 8 + selector.len(),
                })
                .sum(),
        };
        *remaining = remaining
            .checked_sub(size + 1)
            .ok_or_else(|| self.err("回调路径展开超过 1 MiB"))?;
        Ok(read)
    }

    fn callback_separator(&mut self) -> Result<(), String> {
        let end = self.i;
        self.skip_ws();
        if !self.eat(';') && self.peek() != Some('}') && !self.src[end..self.i].contains('\n') {
            return Err(self.err("回调语句之间需要换行或分号"));
        }
        Ok(())
    }

    // Only accept complete, read-only declarations and assertions. Never run
    // source text in the page, or extract a passing subset of a callback.
    pub(super) fn assertion_callback(&mut self, method: &str, env: &Env) -> Result<Call, String> {
        self.expect('(')?;
        self.skip_ws();
        let parens = self.eat('(');
        self.skip_ws();
        let parameter = self
            .read_ident()
            .ok_or_else(|| self.err("回调需要一个参数"))?;
        if invalid_name(&parameter) {
            return Err(self.err("无效的断言回调参数"));
        }
        self.skip_ws();
        if parens {
            self.expect(')')?;
            self.skip_ws();
        }
        self.expect_str("=>")?;
        self.skip_ws();
        let block = self.eat('{');
        if !block && method == "then" {
            return Err(self.err("then 仅支持无返回值的断言块"));
        }
        let mut call = plain_call(method, Vec::new());
        let mut reads = Reads::from([(parameter, (CallbackRead::Path(String::new()), false))]);
        let mut remaining = STATIC_VALUE_BYTES;
        loop {
            self.skip_ws();
            if block && self.eat('}') {
                break;
            }
            if block && self.eat_ident("const") {
                self.skip_ws();
                let name = self
                    .read_ident()
                    .ok_or_else(|| self.err("只读 const 需要变量名"))?;
                if invalid_name(&name)
                    || reads.contains_key(&name)
                    || env.bindings.contains_key(&name)
                    || env.static_values.contains_key(&name)
                    || env.factories.contains_key(&name)
                    || env.functions.contains_key(&name)
                {
                    return Err(self.err("局部变量不能重名、遮蔽外层声明或使用保留字"));
                }
                self.skip_ws();
                self.expect('=')?;
                self.skip_ws();
                let read = self.callback_read(&mut reads, &mut remaining)?;
                reads.insert(name, (read, false));
                self.callback_separator()?;
                continue;
            }
            if !self.eat_ident("expect") {
                let statement = self
                    .rest()
                    .split(|ch: char| !is_ident_char(ch) && ch != '.')
                    .next()
                    .unwrap_or("");
                return Err(self.err(&format!(
                    "断言回调仅支持只读 const 与 expect，不支持语句 {statement}"
                )));
            }
            self.skip_ws();
            self.expect('(')?;
            self.skip_ws();
            let read = self.callback_read(&mut reads, &mut remaining)?;
            self.skip_ws();
            if self.eat(',') {
                self.skip_ws();
                if self.parse_string()?.contains("${") {
                    return Err(self.err("断言消息必须是静态字符串"));
                }
                self.skip_ws();
            }
            self.expect(')')?;
            self.skip_ws();
            self.expect_str(".to.")?;
            let mut name = self.read_ident().ok_or_else(|| self.err("需要断言名"))?;
            while self.eat('.') {
                name.push('.');
                name.push_str(&self.read_ident().ok_or_else(|| self.err("需要断言名"))?);
            }
            let mut check = plain_call("should", vec![name]);
            let mark = self.i;
            self.skip_ws();
            if self.eat('(') {
                loop {
                    self.skip_ws();
                    if self.eat(')') {
                        break;
                    }
                    if check.args.len() > 1 {
                        self.expect(',')?;
                        self.skip_ws();
                    }
                    if check.args.len() == 3 {
                        return Err(self.err("expect 最多接受两个断言参数"));
                    }
                    let mut probe = self.clone();
                    if probe.read_ident().is_some_and(|name| {
                        reads.contains_key(&name)
                            || (!matches!(name.as_str(), "true" | "false" | "null")
                                && !env.static_values.contains_key(&name)
                                && !env.bindings.contains_key(&name))
                    }) || matches!(self.peek(), Some('{' | '['))
                    {
                        return Err(self.err("expect 期望值需要静态标量"));
                    }
                    let value = if self.peek() == Some('`') {
                        // Interpolation could refer to the runtime callback parameter.
                        Value::String(self.parse_string()?)
                    } else {
                        self.parse_js_value(env)?
                    };
                    if value.is_array()
                        || value.is_object()
                        || value.as_str().is_some_and(|s| s.contains("${"))
                    {
                        return Err(self.err("expect 期望值需要静态标量"));
                    }
                    check.args.push(
                        value
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| value.to_string()),
                    );
                    check.expected_scalar = (!value.is_string()).then_some(value);
                }
                if check.args.len() == 1 {
                    return Err(self.err("无参断言不加括号"));
                }
            } else {
                self.i = mark;
            }
            call.checks.push((read, check));
            if !block {
                break;
            }
            self.callback_separator()?;
        }
        if reads.values().any(|(_, used)| !used) {
            return Err(self.err("每个只读变量都必须用于断言"));
        }
        if call.checks.is_empty() {
            return Err(self.err("断言回调不能为空"));
        }
        self.skip_ws();
        self.expect(')')?;
        Ok(call)
    }

    pub(super) fn starts_callback(&self) -> bool {
        let mut probe = self.clone();
        if !probe.eat('(') {
            return false;
        }
        probe.skip_ws();
        if probe.peek() == Some('(') {
            return true;
        }
        if probe.read_ident().is_none() {
            return false;
        }
        probe.skip_ws();
        probe.rest().starts_with("=>")
    }
}

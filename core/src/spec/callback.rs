use super::*;

pub(super) fn invalid_name(name: &str) -> bool {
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
    pub(super) fn has_task(&self, start: usize, end: usize) -> Result<bool, String> {
        let mut probe = Cursor {
            src: self.src,
            i: start,
            end,
        };
        while probe.i < end {
            probe.skip_ws();
            if probe.at_string() {
                probe.skip_string()?;
            } else if let Some(name) = probe.read_ident() {
                if name == "cy" {
                    probe.skip_ws();
                    if probe.eat('.') {
                        probe.skip_ws();
                        if probe.eat_ident("task") {
                            return Ok(true);
                        }
                    }
                }
            } else {
                probe.bump();
            }
        }
        Ok(false)
    }

    fn task_name(&mut self) -> Result<String, String> {
        self.expect('(')?;
        self.skip_ws();
        let name = self.parse_quoted_static()?;
        if name.trim().is_empty() || name.len() > 256 || name.chars().any(char::is_control) {
            return Err(self.err("task 需要非空的静态任务名（最多 256 字节）"));
        }
        self.skip_ws();
        Ok(name)
    }

    pub(super) fn static_task(&mut self, env: &Env) -> Result<Call, String> {
        let mut task = plain_call("task", vec![self.task_name()?]);
        let mut input = None;
        if self.eat(',') {
            let arg = self.parse_js_value(env)?;
            if arg.to_string().len() > STATIC_VALUE_BYTES {
                return Err(self.err("task 参数超过 1 MiB"));
            }
            input = Some(arg);
            self.skip_ws();
            if self.eat(',') {
                let options = self.parse_js_value(env)?;
                let timeout = options
                    .get("timeout")
                    .and_then(Value::as_u64)
                    .filter(|n| {
                        *n <= u32::MAX as u64 && options.as_object().is_some_and(|o| o.len() == 1)
                    })
                    .ok_or_else(|| self.err("task 选项仅支持 { timeout: 非负整数毫秒 }"))?;
                task.timeout_ms = Some(timeout);
                self.skip_ws();
            }
        }
        self.expect(')')?;
        task.task_input = Some(Box::new(TaskInput::Static(input)));
        Ok(task)
    }

    // Model the queued task separately from synchronous checks on the same snapshot.
    fn queued_task(
        &mut self,
        kind: &str,
        env: &Env,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<(String, TaskInput), String> {
        self.skip_ws();
        self.expect('.')?;
        self.skip_ws();
        self.expect_str("task")?;
        self.skip_ws();
        let name = self.task_name()?;
        self.expect(',')?;
        self.skip_ws();
        let prefix = self.parse_quoted_static()?;
        self.skip_ws();
        self.expect('+')?;
        self.skip_ws();
        let input = if kind == "cookieTask" {
            self.expect('(')?;
            self.skip_ws();
            if self.callback_read(reads, remaining)? != CallbackRead::Path(String::new()) {
                return Err(self.err("Cookie 任务只支持 (cookie !== null)"));
            }
            self.skip_ws();
            self.expect_str("!==")?;
            self.skip_ws();
            self.expect_str("null")?;
            self.skip_ws();
            self.expect(')')?;
            TaskInput::CookiePresent { prefix }
        } else {
            let read = self.callback_read(reads, remaining)?;
            let location = |path: &str| {
                path.strip_prefix("location.")
                    .filter(|key| {
                        matches!(*key, "pathname" | "href" | "search" | "hash" | "origin")
                    })
                    .map(str::to_owned)
            };
            if let CallbackRead::Counter(path) = read {
                let var = env
                    .route_vars
                    .get(&path)
                    .filter(|v| v.bound.get())
                    .ok_or_else(|| self.err("需要已绑定的拦截变量"))?;
                let mut suffix = String::new();
                let mut field = None;
                self.skip_ws();
                if self.eat('+') {
                    self.skip_ws();
                    suffix = self.parse_quoted_static()?;
                    self.skip_ws();
                    if self.eat('+') {
                        self.skip_ws();
                        let CallbackRead::Path(p) = self.callback_read(reads, remaining)? else {
                            return Err(self.err("需要 location 字段"));
                        };
                        field = Some(location(&p).ok_or_else(|| self.err("需要 location 字段"))?);
                    }
                }
                TaskInput::Route {
                    slot: var.slot,
                    name: path,
                    flag: var.flag,
                    prefix,
                    suffix,
                    field,
                }
            } else {
                let CallbackRead::Path(path) = read else {
                    return Err(self.err("window 任务需要 location 字段"));
                };
                let field = location(&path)
                    .ok_or_else(|| self.err("需要已绑定的计数变量或 location 字段"))?;
                TaskInput::Location { prefix, field }
            }
        };
        self.skip_ws();
        self.expect(')')?;
        Ok((name, input))
    }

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
            CallbackRead::Path(path) | CallbackRead::Counter(path) => path.len(),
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

    pub(super) fn callback_separator(&mut self) -> Result<(), String> {
        let end = self.i;
        self.skip_ws();
        if !self.eat(';') && self.peek() != Some('}') && !self.src[end..self.i].contains('\n') {
            return Err(self.err("回调语句之间需要换行或分号"));
        }
        Ok(())
    }

    pub(super) fn arrow_parameter(&mut self) -> Result<String, String> {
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
        Ok(parameter)
    }

    pub(super) fn window_clear(&mut self) -> Result<Call, String> {
        self.expect('(')?;
        let parameter = self.arrow_parameter()?;
        let block = self.eat('{');
        self.skip_ws();
        if !self.eat_ident(&parameter) {
            return Err(self.err("需要 window 回调参数"));
        }
        for token in [".", "sessionStorage", ".", "clear", "(", ")"] {
            self.skip_ws();
            self.expect_str(token)?;
        }
        self.skip_ws();
        if block {
            self.eat(';');
            self.skip_ws();
            self.expect('}')?;
            self.skip_ws();
        }
        self.expect(')')?;
        Ok(plain_call("clearSessionStorage", vec![]))
    }

    pub(super) fn empty_arrow(&self) -> bool {
        let mut probe = self.clone();
        if !probe.eat('(') {
            return false;
        }
        probe.skip_ws();
        if !probe.eat('(') {
            return false;
        }
        probe.skip_ws();
        probe.eat(')')
    }

    // Only accept complete, read-only declarations and assertions. Never run
    // source text in the page, or extract a passing subset of a callback.
    pub(super) fn assertion_callback(&mut self, method: &str, env: &Env) -> Result<Call, String> {
        let empty = self.empty_arrow();
        self.expect('(')?;
        self.skip_ws();
        let mut reads = Reads::new();
        if (method == "windowTask" && empty) || matches!(method, "countTask" | "routeCheck") {
            if !empty {
                return Err(self.err("cy.then 计数回调不能带参数"));
            }
            self.expect('(')?;
            self.skip_ws();
            self.expect(')')?;
            self.skip_ws();
            self.expect_str("=>")?;
            self.skip_ws();
        } else {
            let parameter = self.arrow_parameter()?;
            if env.route_vars.contains_key(&parameter) {
                return Err(self.err("回调参数不能遮蔽拦截变量"));
            }
            reads.insert(parameter, (CallbackRead::Path(String::new()), false));
        }
        if matches!(method, "windowTask" | "countTask" | "routeCheck") {
            for (name, var) in &env.route_vars {
                if var.bound.get() {
                    reads.insert(name.clone(), (CallbackRead::Counter(name.clone()), true));
                }
            }
        }
        let block = self.eat('{');
        if !block && matches!(method, "then" | "routeCheck") {
            return Err(self.err("then 仅支持无返回值的断言块"));
        }
        let queued = matches!(method, "windowTask" | "cookieTask" | "countTask");
        let mut call = plain_call(if queued { "task" } else { method }, Vec::new());
        let mut remaining = STATIC_VALUE_BYTES;
        loop {
            self.skip_ws();
            if block && self.eat('}') {
                break;
            }
            if queued && self.eat_ident("cy") {
                if !call.args.is_empty() {
                    return Err(self.err("每个 then 仅支持一个 cy.task"));
                }
                let (name, input) = self.queued_task(method, env, &mut reads, &mut remaining)?;
                call.args.push(name);
                call.task_input = Some(Box::new(input));
                if !block {
                    break;
                }
                self.callback_separator()?;
                continue;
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
        if method == "routeCheck" {
            let Some((CallbackRead::Counter(name), _)) = call.checks.first() else {
                return Err(self.err("缺少拦截计数断言"));
            };
            let var = env
                .route_vars
                .get(name)
                .filter(|v| v.bound.get())
                .ok_or_else(|| self.err("需要已绑定的拦截计数变量"))?;
            call.task_input = Some(Box::new(TaskInput::Route {
                slot: var.slot,
                name: name.clone(),
                flag: var.flag,
                prefix: String::new(),
                suffix: String::new(),
                field: None,
            }));
        }
        if queued || method == "routeCheck" {
            let input = call
                .task_input
                .as_deref()
                .ok_or_else(|| self.err("缺少 cy.task"))?;
            if call.checks.iter().any(|(read, _)| match input {
                TaskInput::Location { field, .. } => {
                    *read != CallbackRead::Path(format!("location.{field}"))
                }
                TaskInput::Route { name, field, .. } => {
                    !matches!(read, CallbackRead::Counter(p) if p == name) &&
                    !matches!(read, CallbackRead::Path(p) if field.as_ref().is_some_and(|key| *p == format!("location.{key}")))
                }
                _ => true,
            }) {
                return Err(self.err("任务回调只能检查本次读取的拦截变量或 location 字段"));
            }
        } else if call.checks.is_empty() {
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

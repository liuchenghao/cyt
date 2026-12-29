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

fn location(path: &str) -> Option<String> {
    path.strip_prefix("location.")
        .filter(|key| matches!(*key, "pathname" | "href" | "search" | "hash" | "origin"))
        .map(str::to_owned)
}

impl SnapshotRead {
    fn same_source(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Request { slot, .. }, Self::Request { slot: other, .. }) => slot == other,
            (Self::BodyText { .. }, Self::BodyText { .. }) => true,
            _ => self == other,
        }
    }
}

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
            let mut arg = self.parse_js_value(env)?;
            self.skip_ws();
            // Top-level cy.task arguments are evaluated while Cypress builds
            // the queue. A counter read here sees its initializer, not later hits.
            while self.eat('+') {
                self.skip_ws();
                let Value::String(value) = &mut arg else {
                    return Err(self.err("task 拼接需要字符串前缀"));
                };
                if self.at_string() {
                    value.push_str(&self.parse_quoted_static()?);
                } else {
                    let var = self
                        .read_ident()
                        .and_then(|name| env.route_vars.get(&name))
                        .filter(|var| var.bound.get() && !var.capture)
                        .ok_or_else(|| self.err("task 只可拼接拦截计数或标志初值"))?;
                    value.push_str(if var.flag { "false" } else { "0" });
                }
                self.skip_ws();
            }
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

    fn task_suffix(
        &mut self,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<(String, Option<String>), String> {
        self.skip_ws();
        if !self.eat('+') {
            return Ok((String::new(), None));
        }
        self.skip_ws();
        let suffix = self.parse_quoted_static()?;
        self.skip_ws();
        if !self.eat('+') {
            return Ok((suffix, None));
        }
        self.skip_ws();
        let CallbackRead::Path(p) = self.callback_read(reads, remaining)? else {
            return Err(self.err("需要 location 字段"));
        };
        Ok((
            suffix,
            Some(location(&p).ok_or_else(|| self.err("需要 location 字段"))?),
        ))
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
        } else if self.eat_ident("JSON") {
            if reads.contains_key("JSON")
                || env.static_values.contains_key("JSON")
                || env.functions.contains_key("JSON")
                || env.factories.contains_key("JSON")
                || env.bindings.contains_key("JSON")
            {
                return Err(self.err("JSON 不能被遮蔽"));
            }
            self.route_tokens(&[".", "stringify", "("])?;
            if kind == "domTask" {
                let local = self.read_ident().ok_or_else(|| self.err("需要文本变量"))?;
                let Some((CallbackRead::Dom { queries, field }, used)) = reads.get_mut(&local)
                else {
                    return Err(self.err("元素日志仅支持只读 text() 变量"));
                };
                if !matches!(field, CallbackField::Text | CallbackField::NormalizedText) {
                    return Err(self.err("需要元素文本"));
                }
                *used = true;
                self.skip_ws();
                let limit = if self.eat('.') {
                    self.route_tokens(&["slice", "(", "0", ","])?;
                    let limit = self
                        .parse_number()?
                        .parse::<u32>()
                        .map_err(|_| self.err("slice 需要非负整数"))?;
                    self.skip_ws();
                    self.expect(')')?;
                    Some(limit)
                } else {
                    None
                };
                self.route_tokens(&[")"])?;
                self.expect(')')?;
                return Ok((
                    name,
                    TaskInput::DomText {
                        queries: queries.clone(),
                        normalize: *field == CallbackField::NormalizedText,
                        limit,
                        prefix,
                    },
                ));
            }
            let CallbackRead::Snapshot(read @ SnapshotRead::Request { .. }) =
                self.callback_expr(reads, remaining)?
            else {
                return Err(self.err("JSON.stringify 仅支持已绑定的请求采集变量"));
            };
            self.skip_ws();
            self.expect(')')?;
            TaskInput::Snapshot {
                read,
                prefix,
                suffix: String::new(),
                field: None,
            }
        } else if kind == "domTask" {
            return Err(
                self.err("元素任务仅支持静态前缀拼接 JSON.stringify(文本变量)，可选 slice(0, N)")
            );
        } else if kind == "windowTask" && self.eat('(') {
            self.skip_ws();
            let CallbackRead::Snapshot(read @ SnapshotRead::Storage(_)) =
                self.callback_read(reads, remaining)?
            else {
                return Err(self.err("存储任务只支持 (value !== null)"));
            };
            self.route_tokens(&["!==", "null", ")"])?;
            let (suffix, field) = self.task_suffix(reads, remaining)?;
            TaskInput::Snapshot {
                read,
                prefix,
                suffix,
                field,
            }
        } else {
            let read = self.callback_read(reads, remaining)?;
            if let CallbackRead::Counter(path) = read {
                let var = env
                    .route_vars
                    .get(&path)
                    .filter(|v| v.bound.get())
                    .ok_or_else(|| self.err("需要已绑定的拦截变量"))?;
                let (suffix, field) = self.task_suffix(reads, remaining)?;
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
                self.skip_ws();
                if self.eat('+') {
                    self.skip_ws();
                    let suffix = self.parse_quoted_static()?;
                    self.route_tokens(&["+"])?;
                    match self.callback_read(reads, remaining)? {
                        CallbackRead::Snapshot(read @ SnapshotRead::BodyText { length: true }) => {
                            TaskInput::Snapshot {
                                read,
                                prefix,
                                suffix,
                                field: Some(field),
                            }
                        }
                        CallbackRead::Path(path) => TaskInput::Locations {
                            first: field,
                            second: location(&path)
                                .ok_or_else(|| self.err("需要 location 字段"))?,
                            prefix,
                            separator: suffix,
                        },
                        _ => {
                            return Err(
                                self.err("location 后仅支持拼接正文长度或另一个 location 字段")
                            )
                        }
                    }
                } else {
                    TaskInput::Location { prefix, field }
                }
            }
        };
        self.skip_ws();
        self.expect(')')?;
        Ok((name, input))
    }

    fn callback_expr(
        &mut self,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<CallbackRead, String> {
        let read = self.callback_read(reads, remaining)?;
        let CallbackRead::Snapshot(SnapshotRead::Request { slot, path, .. }) = &read else {
            return Ok(read);
        };
        let end = self.i;
        self.skip_ws();
        if !self.rest().starts_with("&&") {
            self.i = end;
            return Ok(read);
        }
        self.route_tokens(&["&&"])?;
        let mut right = self.callback_read(reads, remaining)?;
        if let CallbackRead::Snapshot(SnapshotRead::Request {
            slot: other,
            guarded,
            ..
        }) = &mut right
        {
            if path.is_empty() && slot == other {
                *guarded = true;
                return Ok(right);
            }
        }
        Err(self.err("短路表达式只能从同一请求变量的根读取字段"))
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
                    if name == "replace"
                        && matches!(
                            read,
                            CallbackRead::Dom {
                                field: CallbackField::Text,
                                ..
                            }
                        )
                    {
                        self.i = end;
                        break;
                    }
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
                CallbackRead::Path(path)
                | CallbackRead::Snapshot(SnapshotRead::Request { path, .. }) => {
                    if !path.is_empty() {
                        path.push('.');
                    }
                    path.push_str(&field);
                }
                CallbackRead::Snapshot(SnapshotRead::BodyText { length })
                    if !*length && field == "length" =>
                {
                    *length = true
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
            CallbackRead::Snapshot(SnapshotRead::Request { name, path, .. }) => {
                name.len() + path.len()
            }
            CallbackRead::Snapshot(SnapshotRead::Storage(key)) => key.len(),
            CallbackRead::Snapshot(SnapshotRead::BodyText { .. }) => 16,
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

    fn window_read(
        &mut self,
        reads: &mut Reads,
        env: &Env,
    ) -> Result<Option<CallbackRead>, String> {
        let mut probe = self.clone();
        let Some(root) = probe.read_ident() else {
            return Ok(None);
        };
        let window =
            matches!(reads.get(&root), Some((CallbackRead::Path(path), _)) if path.is_empty());
        if window {
            probe.skip_ws();
            if !probe.eat('.') {
                return Ok(None);
            }
            probe.skip_ws();
        }
        let read = if window && probe.eat_ident("localStorage") {
            probe.route_tokens(&[".", "getItem", "("])?;
            let key = probe.parse_quoted_static()?;
            probe.skip_ws();
            probe.expect(')')?;
            SnapshotRead::Storage(key)
        } else if (window && probe.eat_ident("document")) || (!window && root == "document") {
            if !window
                && (reads.contains_key(&root)
                    || env.static_values.contains_key(&root)
                    || env.bindings.contains_key(&root)
                    || env.functions.contains_key(&root)
                    || env.factories.contains_key(&root))
            {
                return Err(self.err("document 不能被遮蔽"));
            }
            probe
                .route_tokens(&[".", "body", ".", "innerText", ".", "trim", "("])
                .map_err(|_| {
                    self.err("document 仅读取 body.innerText.trim()，其他 DOM 操作需要官方 Cypress")
                })?;
            probe.expect(')')?;
            SnapshotRead::BodyText { length: false }
        } else {
            return Ok(None);
        };
        if window {
            if let Some((_, used)) = reads.get_mut(&root) {
                *used = true;
            }
        }
        *self = probe;
        Ok(Some(CallbackRead::Snapshot(read)))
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
                return Err(self.err("cy.then 拦截变量回调不能带参数"));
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
                    let read = if var.capture {
                        CallbackRead::Snapshot(SnapshotRead::Request {
                            slot: var.slot,
                            name: name.clone(),
                            path: String::new(),
                            guarded: false,
                        })
                    } else {
                        CallbackRead::Counter(name.clone())
                    };
                    reads.insert(name.clone(), (read, true));
                }
            }
        }
        let block = self.eat('{');
        if !block && matches!(method, "then" | "routeCheck" | "windowCheck") {
            return Err(self.err("then 仅支持无返回值的断言块"));
        }
        let queued = matches!(
            method,
            "windowTask" | "cookieTask" | "countTask" | "domTask"
        );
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
                let window_read = if matches!(method, "windowTask" | "windowCheck") {
                    self.window_read(&mut reads, env)?
                } else {
                    None
                };
                let mut read = match window_read {
                    Some(read) => read,
                    None => self.callback_read(&mut reads, &mut remaining)?,
                };
                if method == "domTask" {
                    let mut probe = self.clone();
                    probe.skip_ws();
                    if probe.eat('.') {
                        let CallbackRead::Dom {
                            field: field @ CallbackField::Text,
                            ..
                        } = &mut read
                        else {
                            return Err(self.err("需要元素文本"));
                        };
                        probe.route_tokens(&["replace", "(", r"/\s+/g", ","])?;
                        if probe.parse_quoted_static()? != " " {
                            return Err(self.err("只支持将连续空白替换为一个空格"));
                        }
                        probe.route_tokens(&[")", ".", "trim", "("])?;
                        probe.expect(')')?;
                        *field = CallbackField::NormalizedText;
                        *self = probe;
                    }
                }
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
            let read = self.callback_expr(&mut reads, &mut remaining)?;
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
        if matches!(method, "windowCheck" | "routeCheck")
            && call
                .checks
                .iter()
                .any(|(r, _)| matches!(r, CallbackRead::Snapshot(_)))
        {
            let mut field = None;
            let mut source = None;
            for (read, _) in &call.checks {
                match read {
                    CallbackRead::Snapshot(value) => {
                        source = Some(value.clone());
                    }
                    CallbackRead::Path(path) if method == "windowCheck" => {
                        field = Some(location(path).ok_or_else(|| self.err("需要 location 字段"))?);
                    }
                    _ => return Err(self.err("只允许检查同一快照")),
                }
            }
            call.method = "routeCheck".into();
            call.task_input = Some(Box::new(TaskInput::Snapshot {
                read: source.ok_or_else(|| self.err("缺少快照"))?,
                field,
                prefix: String::new(),
                suffix: String::new(),
            }));
        } else if method == "routeCheck" {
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
        if queued || call.method == "routeCheck" {
            let input = call
                .task_input
                .as_deref()
                .ok_or_else(|| self.err("缺少 cy.task"))?;
            if call.checks.iter().any(|(read, _)| match input {
                TaskInput::DomText {queries,normalize,..} => !matches!(read, CallbackRead::Dom{queries:q,field} if q==queries && *field==if *normalize {CallbackField::NormalizedText} else {CallbackField::Text}),
                TaskInput::Locations {first,second,..} => !matches!(read, CallbackRead::Path(p) if location(p).is_some_and(|v|v==*first || v==*second)),
                TaskInput::Location { field, .. } => {
                    *read != CallbackRead::Path(format!("location.{field}"))
                }
                TaskInput::Route { name, field, .. } => {
                    !matches!(read, CallbackRead::Counter(p) if p == name) &&
                    !matches!(read, CallbackRead::Path(p) if field.as_ref().is_some_and(|key| *p == format!("location.{key}")))
                }
                TaskInput::Snapshot {read:source,field,..} => {
                    !matches!(read, CallbackRead::Snapshot(r) if source.same_source(r)) &&
                    !matches!(read, CallbackRead::Path(p) if field.as_ref().is_some_and(|key| *p == format!("location.{key}")))
                }
                _ => true,
            }) {
                return Err(self.err("回调只能检查同一拦截变量或同一次页面快照"));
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

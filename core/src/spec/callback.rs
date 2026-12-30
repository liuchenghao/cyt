use super::*;

mod collection;
mod arrays;
mod dom;
mod document;
mod history;
mod queue;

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
    pub(crate) fn request_slot(&self) -> Option<usize> {
        match self {
            Self::Request { slot, .. } | Self::RequestPlan { slot, .. } => Some(*slot),
            _ => None,
        }
    }

    pub(crate) fn array_result(&self) -> bool {
        match self {
            Self::Request { map: true, .. } => true,
            Self::RequestPlan { ops, .. } => matches!(ops.last(), Some(RequestOp::Map(_) | RequestOp::Filter { .. })),
            _ => false,
        }
    }

    pub(crate) fn same_source(&self, other: &Self) -> bool {
        if let (Some(slot), Some(other)) = (self.request_slot(), other.request_slot()) { return slot == other; }
        match (self, other) {
            (Self::BodyText { .. }, Self::BodyText { .. }) => true,
            _ => self == other,
        }
    }
}

impl Cursor<'_> {
    // Keep the token position: a multi-line callback can start far above the task.
    pub(super) fn queue_site(
        &self,
        start: usize,
        end: usize,
        nested: bool,
    ) -> Result<Option<Self>, String> {
        let mut probe = Cursor {
            src: self.src,
            i: start,
            end,
        };
        while probe.i < end {
            probe.skip_ws();
            let site = probe.clone();
            if probe.at_string() {
                probe.skip_string()?;
            } else if let Some(name) = probe.read_ident() {
                if nested && name == "if" {
                    return Ok(Some(site));
                }
                if name == "cy" {
                    probe.skip_ws();
                    if probe.eat('.') {
                        probe.skip_ws();
                        if nested {
                            return Ok(Some(site));
                        }
                        // A read such as expect(data.cy.task) is not a task invocation.
                        if probe.eat_ident("task") {
                            probe.skip_ws();
                            if probe.peek() == Some('(') {
                                return Ok(Some(site));
                            }
                        }
                    }
                }
            } else {
                probe.bump();
            }
        }
        Ok(None)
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
                let piece = self.parse_js_value(env)?;
                if piece.is_object() || piece.is_array() { return Err(self.err("task 拼接需要静态标量或 JSON.stringify")); }
                value.push_str(piece.as_str().map(str::to_owned).unwrap_or_else(||piece.to_string()).as_str());
                self.skip_ws();
            }
            if arg.to_string().len() > STATIC_VALUE_BYTES {
                return Err(self.err("task 参数超过 1 MiB"));
            }
            input = Some(arg);
            self.skip_ws();
            self.task_options(env, &mut task)?;
        }
        self.expect(')')?;
        task.task_input = Some(Box::new(TaskInput::Static(input)));
        Ok(task)
    }

    fn task_options(&mut self, env: &Env, task: &mut Call) -> Result<(), String> {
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
        Ok(())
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
    ) -> Result<(Call, TaskInput), String> {
        self.skip_ws();
        self.expect('.')?;
        self.skip_ws();
        self.expect_str("task")?;
        self.skip_ws();
        let name = self.task_name()?;
        self.expect(',')?;
        self.skip_ws();
        let prefixed = self.at_string();
        let prefix = if prefixed {
            let value = self.parse_quoted_static()?;
            self.route_tokens(&["+"])?;
            value
        } else {
            String::new()
        };
        let input = if kind == "dataTask" {
            let CallbackRead::Path(path) = self.callback_read(reads, remaining)? else {
                return Err(self.err("任务参数需要 JSON 路径"));
            };
            TaskInput::Data {
                path,
                prefix: prefixed.then_some(prefix),
            }
        } else if kind == "pageTask" {
            if self.callback_read(reads, remaining)? != CallbackRead::Path(String::new()) {
                return Err(self.err("页面任务只允许拼接回调参数"));
            }
            TaskInput::Page { prefix }
        } else if kind == "domTask" || (kind == "windowTask" && self.window_dom_start(reads)) {
            self.dom_parts(env, reads, remaining, prefix, kind == "windowTask")?
        } else if kind == "cookieTask" {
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
            let CallbackRead::Snapshot(read) =
                self.request_projection(env, reads, remaining)?
            else {
                return Err(self.err("JSON.stringify 仅支持已绑定的请求采集变量"));
            };
            if read.request_slot().is_none() { return Err(self.err("JSON.stringify 需要请求采集变量")); }
            self.skip_ws();
            self.expect(')')?;
            TaskInput::Snapshot {
                read,
                prefix,
                suffix: String::new(),
                field: None,
            }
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
        let mut task = plain_call("task", vec![name]);
        self.task_options(env, &mut task)?;
        self.expect(')')?;
        Ok((task, input))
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
        self.read_path(reads, remaining, false)
    }

    fn read_path(
        &mut self,
        reads: &mut Reads,
        remaining: &mut usize,
        extended: bool,
    ) -> Result<CallbackRead, String> {
        let root = self
            .read_ident()
            .ok_or_else(|| self.err("需要回调参数或只读局部变量"))?;
        let (source, used) = reads
            .get_mut(&root)
            .ok_or_else(|| self.err("只能读取本次回调参数或已声明的局部变量"))?;
        if matches!(source, CallbackRead::Path(path) if path == "#inert-null") {
            return Err(self.err("Cypress.dom 空值探针只允许未使用的局部声明"));
        }
        *used = true;
        let source = source.clone();
        self.path_tail(source, reads, remaining, extended)
    }

    fn path_tail(
        &mut self,
        mut read: CallbackRead,
        reads: &mut Reads,
        remaining: &mut usize,
        extended: bool,
    ) -> Result<CallbackRead, String> {
        loop {
            let end = self.i;
            self.skip_ws();
            let field = if self.eat('.') {
                self.skip_ws();
                let name = self.read_ident().ok_or_else(|| self.err("需要字段名"))?;
                let mark = self.i;
                self.skip_ws();
                if self.eat('(') {
                    if extended && name == "each" {
                        self.i = end;
                        break;
                    }
                    if extended && self.request_method(&mut read, &name)? {
                        self.skip_ws();
                        self.expect(')')?;
                        continue;
                    }
                    if matches!(name.as_str(), "replace" | "trim" | "slice" | "includes")
                        && matches!(
                            read,
                            CallbackRead::Dom {
                                field: CallbackField::Text
                                    | CallbackField::Html
                                    | CallbackField::TrimmedText
                                    | CallbackField::NormalizedText,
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
                    if extended && self.collection_method(&mut read, &name)? {
                        self.skip_ws();
                        self.expect(')')?;
                        continue;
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
                if extended && self.request_last(&mut read, reads, remaining)? { continue; }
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
            if extended && self.collection_property(&mut read, &field)? {
                continue;
            }
            if extended && matches!(&read, CallbackRead::Snapshot(SnapshotRead::RequestPlan { .. })) {
                self.request_push(&mut read, RequestOp::Read { path: field, guarded: false, cast: false })?;
                continue;
            }
            match &mut read {
                CallbackRead::Path(path)
                | CallbackRead::Snapshot(SnapshotRead::Request {
                    path, cast: false, ..
                }) => {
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
            CallbackRead::Snapshot(SnapshotRead::RequestPlan { name, ops, .. }) => name.len() + format!("{ops:?}").len(),
            CallbackRead::Snapshot(SnapshotRead::Storage(key) | SnapshotRead::DocumentCount(key)) => key.len(),
            CallbackRead::Snapshot(SnapshotRead::BodyText { .. }) => 16,
            CallbackRead::Dom { queries, .. } => serde_json::to_vec(queries)
                .map_err(|_| self.err("元素查询无效"))?
                .len(),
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

    pub(super) fn window_storage(&mut self, env: &Env) -> Result<Call, String> {
        let line = self.line();
        self.expect('(')?;
        let parameter = self.arrow_parameter()?;
        let mut scope = env.clone();
        scope.queue_initials = false;
        scope.static_values.remove(&parameter);
        scope.bindings.remove(&parameter);
        scope.functions.remove(&parameter);
        scope.factories.remove(&parameter);
        let block = self.eat('{');
        self.skip_ws();
        if !self.eat_ident(&parameter) {
            return Err(self.err("需要 window 回调参数"));
        }
        self.route_tokens(&["."])?;
        let store = if self.eat_ident("localStorage") { "LocalStorage" } else {
            if !self.eat_ident("sessionStorage") { return Err(self.err("只支持 localStorage 或 sessionStorage")); }
            "SessionStorage"
        };
        self.route_tokens(&["."])?;
        let operation = self.read_ident().ok_or_else(|| self.err("需要存储操作"))?;
        self.route_tokens(&["("])?;
        let mut args = Vec::new();
        if operation != "clear" {
            let key = self.parse_js_value(&scope)?;
            args.push(key.as_str().ok_or_else(|| self.err("存储键需要静态文本"))?.to_owned());
            if operation == "setItem" {
                self.route_tokens(&[","])?;
                // Resolve only compile-time text (including helper arguments and
                // JSON.stringify of static JSON). Never execute a page expression.
                let value = self.parse_js_value(&scope)?;
                args.push(value.as_str().ok_or_else(|| self.err("存储值需要静态文本或 JSON.stringify"))?.to_owned());
            }
        }
        self.skip_ws();
        self.expect(')')?;
        let prefix = match operation.as_str() {
            "setItem" => "set", "removeItem" | "clear" => "clear",
            _ => return Err(self.err("独立存储回调只支持 setItem、removeItem、clear")),
        };
        let mut call = plain_call(&format!("{prefix}{store}"), args);
        call.line = Some(line);
        self.skip_ws();
        if block {
            self.eat(';');
            self.skip_ws();
            self.expect('}')?;
            self.skip_ws();
        }
        self.expect(')')?;
        Ok(call)
    }

    pub(super) fn ignore_page_exception(&mut self, env:&Env) -> Result<Call, String> {
        let line = self.line();
        self.expect('(')?;
        self.skip_ws();
        if self.parse_quoted_static()? != "uncaught:exception" {
            return Err(self.err("仅支持 uncaught:exception 的显式 return false 策略"));
        }
        self.route_tokens(&[","])?;
        let mut empty = self.clone();
        let no_parameter = empty.route_tokens(&["(", ")", "=>"]).is_ok();
        let parameter=if no_parameter { *self = empty;None } else {Some(self.arrow_parameter()?)};
        let mut capture=None;
        self.skip_ws();
        let block = self.eat('{');
        if block {
            self.skip_ws();
            let mut assignment=self.clone();
            if let Some((_,var))=assignment.read_ident().and_then(|name|env.route_vars.get(&name).map(|v|(name,v))) {
                if !var.mutable || !var.initial.is_null() || var.bound.get() {
                    return Err(self.err("异常捕获需要独立、未绑定的 let 变量，初值为 null"));
                }
                assignment.route_tokens(&["="])?;
                if parameter.as_deref()!=assignment.read_ident().as_deref(){return Err(self.err("异常捕获只能赋值回调参数"))}
                assignment.callback_separator()?;
                capture=Some(var.slot);var.bound.set(true);*self=assignment;
            }
            if !self.eat_ident("return") { return Err(self.err("异常策略只能捕获参数并 return false")); }
            let return_line = self.line();
            self.skip_ws();
            if self.line() != return_line { return Err(self.err("false 必须与 return 同行")); }
        }
        self.skip_ws();
        if !self.eat_ident("false") { return Err(self.err("异常策略必须无条件返回 false，不执行用户回调")); }
        self.skip_ws();
        if block { self.eat(';'); self.skip_ws(); self.expect('}')?; }
        self.skip_ws();
        self.expect(')')?;
        let mut call = plain_call("ignorePageException", capture.into_iter().map(|slot|slot.to_string()).collect());
        call.line = Some(line);
        Ok(call)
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
        remaining: &mut usize,
    ) -> Result<Option<CallbackRead>, String> {
        let mut probe = self.clone();
        let root = probe.read_ident().unwrap_or_default();
        let window = matches!(reads.get(&root), Some((CallbackRead::Path(path), _)) if path.is_empty());
        if window && probe.route_tokens(&["."]).is_err() { return Ok(None); }
        if window && probe.eat_ident("localStorage") {
            probe.route_tokens(&[".", "getItem", "("])?;
            let key = probe.parse_quoted_static()?;
            probe.skip_ws();
            probe.expect(')')?;
            reads.get_mut(&root).unwrap().1 = true;
            *self = probe;
            return Ok(Some(CallbackRead::Snapshot(SnapshotRead::Storage(key))));
        }
        if !self.window_dom_start(reads) { return Ok(None); }
        if ((window && probe.eat_ident("document")) || (root == "document" && !reads.contains_key(&root)))
            && probe.route_tokens(&[".", "body", ".", "innerText", ".", "trim", "("]).is_ok() {
            if !window && (env.static_values.contains_key(&root) || env.bindings.contains_key(&root)
                || env.functions.contains_key(&root) || env.factories.contains_key(&root) || env.route_vars.contains_key(&root)) {
                return Err(self.err("document 不能被遮蔽"));
            }
            probe.expect(')')?;
            if window { reads.get_mut(&root).unwrap().1 = true; }
            *self = probe;
            return Ok(Some(CallbackRead::Snapshot(SnapshotRead::BodyText { length: false })));
        }
        self.window_dom_expr(env, reads, remaining).map(Some)
    }

    // Only accept complete, read-only declarations and assertions. Never run
    // source text in the page, or extract a passing subset of a callback.
    pub(super) fn assertion_callback(&mut self, method: &str, env: &Env) -> Result<Call, String> {
        self.callback_body(method, env, &mut Vec::new())
    }

    fn callback_body(
        &mut self,
        method: &str,
        env: &Env,
        commands: &mut Vec<Call>,
    ) -> Result<Call, String> {
        let empty = self.empty_arrow();
        self.expect('(')?;
        self.skip_ws();
        let mut reads = Reads::new();
        let mut parameter_name = None;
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
            let subject = if method == "domTask" {
                CallbackRead::Dom {
                    queries: vec![],
                    field: CallbackField::Elements,
                }
            } else {
                CallbackRead::Path(String::new())
            };
            parameter_name = Some(parameter.clone());
            reads.insert(parameter, (subject, false));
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
                            cast: false,
                            map: false,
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
            "windowTask" | "cookieTask" | "countTask" | "domTask" | "pageTask" | "dataTask"
        );
        if queued && !block && !self.clone().eat_ident("cy") {
            return Err(self.err("表达式形式的 then 只能返回 cy 命令链"));
        }
        let mut call = plain_call(if queued { "then" } else { method }, Vec::new());
        let mut inputs = vec![];
        let mut click = None;
        let mut remaining = STATIC_VALUE_BYTES;
        loop {
            self.skip_ws();
            if block && self.eat('}') {
                break;
            }
            if click.is_some() {
                return Err(self.err("原生点击必须是回调最后一条语句"));
            }
            if block
                && env.mode == Mode::Tasks
                && matches!(method, "domTask" | "then")
                && self.eat_ident("if")
            {
                click = Some(self.dom_click(&mut reads, &call.checks)?);
                continue;
            }
            let returning = queued && block && self.eat_ident("return");
            if returning {
                let mark = self.i;
                self.skip_ws();
                if self.src[mark..self.i].contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
                    return Err(self.err("return 后不能换行"));
                }
            }
            if queued && self.eat_ident("cy") {
                self.enqueue_command(
                    method,
                    env,
                    &mut reads,
                    &mut remaining,
                    commands,
                    &mut inputs,
                )?;
                if !block {
                    break;
                }
                self.callback_separator()?;
                if returning {
                    self.skip_ws();
                    self.expect('}')?;
                    break;
                }
                continue;
            }
            if returning {
                return Err(self.err("then 只能返回最后一条 cy 命令链"));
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
                if queued && env.mode == Mode::Tasks {
                    let mut inert = self.clone();
                    if inert.route_tokens(&["Cypress", ".", "dom", "?", "null", ":"]).is_ok() && inert.eat_ident("null")
                        && !env.static_values.contains_key("Cypress") && !env.functions.contains_key("Cypress") {
                        inert.callback_separator()?; *self = inert;
                        // Both branches are null; this unused host-presence probe has no effect.
                        // Retain the name so any later read is rejected rather than fabricated.
                        reads.insert(name,(CallbackRead::Path("#inert-null".into()),true));
                        continue;
                    }
                }
                let start = self.i;
                let window_read = if matches!(method, "windowTask" | "windowCheck") {
                    self.window_read(&mut reads, env, &mut remaining)?
                } else {
                    None
                };
                if method == "domTask" && self.peek() == Some('[') {
                    let read = self.text_collection(&name, &mut reads, &mut remaining)?;
                    reads.insert(name, (read, false));
                    continue;
                }
                let mut read = match window_read {
                    Some(read) => read,
                    None if env.mode == Mode::Tasks && matches!(method, "domTask" | "then") => {
                        self.dom_expr(env, &mut reads, &mut remaining)?
                    }
                    None if matches!(method, "countTask" | "routeCheck") => {
                        self.request_projection(env, &mut reads, &mut remaining)?
                    }
                    None => self.callback_read(&mut reads, &mut remaining)?,
                };
                let root = &self.src[start..self.i];
                let guard = reads.contains_key(root).then(|| root.to_owned());
                self.guarded_child(guard, &mut read)?;
                reads.insert(name, (read, false));
                self.callback_separator()?;
                continue;
            }
            let expect_line = self.line();
            if !self.eat_ident("expect") {
                if matches!(method, "should" | "and") && self.clone().eat_ident("cy") {
                    return Err(self.err(&format!("{method} {RETRY_COMMAND_ERROR}")));
                }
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
            let read = if env.mode == Mode::Tasks && matches!(method, "domTask" | "then") {
                self.dom_expr(env, &mut reads, &mut remaining)?
            } else if matches!(method, "countTask" | "routeCheck") {
                self.request_projection(env, &mut reads, &mut remaining)?
            } else if matches!(method, "windowTask" | "windowCheck") {
                match self.window_read(&mut reads, env, &mut remaining)? {
                    Some(read) => read,
                    None => self.callback_expr(&mut reads, &mut remaining)?,
                }
            } else {
                self.callback_expr(&mut reads, &mut remaining)?
            };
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
            check.line = Some(expect_line);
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
                    if self.peek() == Some('[')
                        && (matches!(read, CallbackRead::Dom { field: CallbackField::Strings, .. })
                            || matches!(&read, CallbackRead::Snapshot(r) if r.request_slot().is_some()))
                        && matches!(check.args[0].as_str(), "deep.equal" | "have.members")
                    {
                        let value = self.parse_js_value(env)?;
                        let json_array = matches!(&read, CallbackRead::Snapshot(source) if source.request_slot().is_some());
                        if check.args.len() != 1 || !value.as_array().is_some_and(|a| json_array || a.iter().all(Value::is_string)) {
                            return Err(self.err("需要兼容的静态数组期望值"));
                        }
                        if check.args[0] == "have.members" && value.as_array().is_some_and(|a| a.iter().any(|v| v.is_object() || v.is_array())) {
                            return Err(self.err("对象数组请使用 deep.equal；have.members 仅支持标量成员"));
                        }
                        check.args.push(value.to_string());
                        check.expected_scalar = Some(value);
                        self.skip_ws();
                        self.expect(')')?;
                        break;
                    }
                    let mut probe = self.clone();
                    if matches!(method, "windowTask" | "windowCheck" | "domTask")
                        && matches!(read, CallbackRead::Dom { .. })
                        && check.args.len() == 1
                        && matches!(check.args[0].as_str(), "eq" | "not.eq")
                        && self.clone().read_ident().is_some_and(|id| matches!(reads.get(&id), Some((CallbackRead::Dom { .. }, _))))
                    {
                        let start = self.i;
                        let CallbackRead::Dom { queries, field } = self.read_path(&mut reads, &mut remaining, true)? else { unreachable!() };
                        check.args.push(self.src[start..self.i].to_owned());
                        check.expected_dom = Some(Box::new((queries, field)));
                        self.skip_ws();
                        self.expect(')')?;
                        break;
                    }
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
        if reads.iter().any(|(name,(_,used))| !used && !(queued && !commands.is_empty() && parameter_name.as_ref()==Some(name))) {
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
        if method == "windowTask" && inputs.iter().any(|i| !matches!(i, TaskInput::Dom(_))) {
            self.mixed_window_counts(&mut inputs, &mut call.checks)?;
        }
        let scalar_dom = matches!(method, "domTask" | "windowCheck" | "windowTask") && !call.checks.is_empty() && call.checks.iter().all(|(read,_)| {
            matches!(read, CallbackRead::Dom { field, .. } if *field != CallbackField::Elements)
        });
        if !inputs.is_empty() || click.is_some() || scalar_dom {
            if !inputs.is_empty() {
                self.check_sources(&inputs, &call.checks)?;
            }
            let document = matches!(method, "windowCheck" | "windowTask")
                && (scalar_dom || inputs.iter().any(|i| matches!(i, TaskInput::Dom(_))));
            call.method = "then".into();
            call.task_input = Some(Box::new(TaskInput::Batch { inputs, click, document }));
        } else if call.method == "routeCheck" {
            self.check_sources(
                std::slice::from_ref(call.task_input.as_deref().unwrap()),
                &call.checks,
            )?;
        } else if call.checks.is_empty() && commands.is_empty() {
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

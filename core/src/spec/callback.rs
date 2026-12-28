use super::*;

impl Cursor<'_> {
    // Only accept a complete, read-only list of expect statements. Never run
    // source text in the page, or extract a passing subset of a callback.
    pub(super) fn assertion_callback(&mut self, method: &str, env: &Env) -> Result<Call, String> {
        self.expect('(')?;
        self.skip_ws();
        let parens = self.eat('(');
        self.skip_ws();
        let parameter = self
            .read_ident()
            .ok_or_else(|| self.err("回调需要一个参数"))?;
        if matches!(
            parameter.as_str(),
            "expect" | "cy" | "true" | "false" | "null" | "undefined"
        ) {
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
        loop {
            self.skip_ws();
            if block && self.eat('}') {
                break;
            }
            if !self.eat_ident("expect") {
                return Err(self.err("断言回调仅支持 expect，不允许其他语句"));
            }
            self.skip_ws();
            self.expect('(')?;
            self.skip_ws();
            if !self.eat_ident(&parameter) {
                return Err(self.err("expect 必须读取本次回调参数"));
            }
            let mut path = Vec::new();
            loop {
                self.skip_ws();
                if self.eat('.') {
                    self.skip_ws();
                    path.push(self.read_ident().ok_or_else(|| self.err("需要字段名"))?);
                } else if self.eat('[') {
                    self.skip_ws();
                    let index = self.parse_number()?;
                    if index.parse::<usize>().is_err() {
                        return Err(self.err("数组下标需要非负整数"));
                    }
                    path.push(index);
                    self.skip_ws();
                    self.expect(']')?;
                } else {
                    break;
                }
            }
            if self.eat(',') {
                self.skip_ws();
                self.parse_string()?;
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
                    let mut probe = self.clone();
                    if probe.eat_ident(&parameter) || probe.eat_ident("undefined") {
                        return Err(self.err("expect 期望值需要静态标量"));
                    }
                    let value = self.parse_js_value(env)?;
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
            call.checks.push((path.join("."), check));
            if !block {
                break;
            }
            let end = self.i;
            self.skip_ws();
            if !self.eat(';') && self.peek() != Some('}') && !self.src[end..self.i].contains('\n') {
                return Err(self.err("expect 语句之间需要换行或分号"));
            }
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

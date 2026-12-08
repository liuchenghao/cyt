use std::collections::HashMap;

use serde_json::{Map, Value};

const SKIP_ARG: &str = "\u{0}";
pub(crate) const BASE_URL_MARK: char = '\u{3}';

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Call {
    pub method: String,
    pub args: Vec<String>,
    pub timeout_ms: Option<u64>,
    pub force: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TestCase {
    pub suite: Vec<String>,
    pub name: String,
    pub before: Vec<Vec<Call>>,
    pub before_each: Vec<Vec<Call>>,
    pub commands: Vec<Vec<Call>>,
    pub after_each: Vec<Vec<Call>>,
    pub after: Vec<Vec<Call>>,
    only: bool,
}

impl TestCase {
    pub(crate) fn title(&self) -> String {
        if self.suite.is_empty() {
            self.name.clone()
        } else {
            format!("{} / {}", self.suite.join(" / "), self.name)
        }
    }
}

struct Ctx {
    tests: Vec<TestCase>,
    suite: Vec<String>,
    skip: bool,
    only: bool,
    saw_only: bool,
    before: Vec<Vec<Call>>,
    before_each: Vec<Vec<Call>>,
    after_each: Vec<Vec<Call>>,
    after: Vec<Vec<Call>>,
}

#[derive(Clone)]
struct Param {
    name: String,
    default: Option<String>,
}

#[derive(Clone)]
struct Function {
    params: Vec<Param>,
    start: usize,
    end: usize,
}

#[derive(Clone)]
enum FactoryValue {
    Param(String),
    Literal(String),
}

#[derive(Clone)]
struct Factory {
    params: Vec<String>,
    fields: Vec<(String, FactoryValue)>,
}

#[derive(Clone)]
struct Env {
    bindings: HashMap<String, String>,
    functions: HashMap<String, Function>,
    factories: HashMap<String, Factory>,
}

#[derive(Clone)]
struct Cursor<'a> {
    src: &'a str,
    i: usize,
    end: usize,
}

pub(crate) fn parse_spec(source: &str) -> Result<Vec<TestCase>, String> {
    let mut ctx = Ctx {
        tests: Vec::new(),
        suite: Vec::new(),
        skip: false,
        only: false,
        saw_only: false,
        before: Vec::new(),
        before_each: Vec::new(),
        after_each: Vec::new(),
        after: Vec::new(),
    };
    let mut env = Env {
        bindings: HashMap::new(),
        functions: HashMap::new(),
        factories: HashMap::new(),
    };
    let mut cursor = Cursor {
        src: source,
        i: 0,
        end: source.len(),
    };
    if cursor.rest().starts_with("#!") {
        if let Some(rel) = cursor.rest().find('\n') {
            cursor.i += rel + 1;
        } else {
            cursor.i = cursor.end;
        }
    }
    cursor.parse_items(&mut ctx, &mut env)?;
    stamp(
        &mut ctx.tests,
        &ctx.before,
        &ctx.before_each,
        &ctx.after_each,
        &ctx.after,
    );
    if ctx.saw_only {
        ctx.tests.retain(|test| test.only);
    }
    Ok(ctx.tests)
}

fn stamp(
    tests: &mut [TestCase],
    before: &[Vec<Call>],
    before_each: &[Vec<Call>],
    after_each: &[Vec<Call>],
    after: &[Vec<Call>],
) {
    if tests.is_empty() {
        return;
    }
    for test in tests.iter_mut() {
        let mut setup = before_each.to_vec();
        setup.append(&mut test.before_each);
        test.before_each = setup;
        test.after_each.extend(after_each.iter().cloned());
    }
    let runnable: Vec<usize> = if tests.iter().any(|test| test.only) {
        tests
            .iter()
            .enumerate()
            .filter(|(_, test)| test.only)
            .map(|(index, _)| index)
            .collect()
    } else {
        (0..tests.len()).collect()
    };
    if runnable.is_empty() {
        return;
    }
    let first = runnable[0];
    let last = *runnable.last().unwrap_or(&first);
    let mut lead = before.to_vec();
    lead.append(&mut tests[first].before);
    tests[first].before = lead;
    tests[last].after.extend(after.iter().cloned());
}

impl<'a> Cursor<'a> {
    fn rest(&self) -> &'a str {
        &self.src[self.i.min(self.end)..self.end]
    }

    fn line(&self) -> usize {
        self.src[..self.i.min(self.src.len())]
            .bytes()
            .filter(|byte| *byte == b'\n')
            .count()
            + 1
    }

    fn err(&self, message: &str) -> String {
        format!("第 {} 行：{message}", self.line())
    }

    fn peek(&self) -> Option<char> {
        self.rest().chars().next()
    }

    fn bump(&mut self) -> Option<char> {
        let ch = self.peek()?;
        self.i += ch.len_utf8();
        Some(ch)
    }

    fn skip_ws(&mut self) {
        loop {
            if self.i >= self.end {
                return;
            }
            let rest = self.rest();
            if rest.starts_with("//") {
                self.i = rest.find('\n').map(|rel| self.i + rel + 1).unwrap_or(self.end);
                continue;
            }
            if rest.starts_with("/*") {
                self.i = rest.find("*/").map(|rel| self.i + rel + 2).unwrap_or(self.end);
                continue;
            }
            let ch = rest.chars().next().unwrap();
            if ch.is_whitespace() {
                self.i += ch.len_utf8();
                continue;
            }
            return;
        }
    }

    fn eat(&mut self, expected: char) -> bool {
        if self.peek() == Some(expected) {
            self.bump();
            true
        } else {
            false
        }
    }

    fn expect(&mut self, expected: char) -> Result<(), String> {
        if self.eat(expected) {
            Ok(())
        } else {
            Err(self.err(&format!("期望 {expected}")))
        }
    }

    fn expect_str(&mut self, expected: &str) -> Result<(), String> {
        if self.rest().starts_with(expected) {
            self.i += expected.len();
            Ok(())
        } else {
            Err(self.err(&format!("期望 {expected}")))
        }
    }

    fn eat_ident(&mut self, name: &str) -> bool {
        let rest = self.rest();
        if !rest.starts_with(name) {
            return false;
        }
        let boundary = rest[name.len()..].chars().next();
        if boundary.is_some_and(is_ident_char) {
            return false;
        }
        self.i += name.len();
        true
    }

    fn read_ident(&mut self) -> Option<String> {
        let first = self.peek()?;
        if !is_ident_start(first) {
            return None;
        }
        let mut name = String::new();
        name.push(first);
        self.bump();
        while let Some(ch) = self.peek() {
            if !is_ident_char(ch) {
                break;
            }
            name.push(ch);
            self.bump();
        }
        Some(name)
    }

    fn at_string(&self) -> bool {
        matches!(self.peek(), Some('\'' | '"' | '`'))
    }

    fn parse_arg(&mut self, env: &Env) -> Result<String, String> {
        self.skip_ws();
        if self.peek() == Some('{') || self.peek() == Some('[') || self.rest().starts_with("JSON") {
            let value = self.parse_js_value(env)?;
            if is_option_bag(&value) {
                return Ok(SKIP_ARG.into());
            }
            return Ok(value.to_string());
        }
        if self.at_string() {
            return self.parse_joined(env);
        }
        if self.eat_ident("true") {
            return Ok("true".into());
        }
        if self.eat_ident("false") {
            return Ok("false".into());
        }
        if self.eat_ident("null") {
            return Ok("null".into());
        }
        if self.peek() == Some('-') || self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
            return self.parse_number();
        }
        if self.peek() == Some('/') {
            return Ok(format!("\u{2}{}", self.parse_regex()?));
        }
        if self.peek() == Some('(') {
            if self.looks_like_route_handler() {
                return self.parse_route_handler(env);
            }
            let mark = self.i;
            let mut probe = self.clone();
            let captured = probe.capture_balanced('(', ')').ok();
            if captured.is_some() {
                probe.skip_ws();
                if probe.rest().starts_with("=>") {
                    probe.i += 2;
                    probe.skip_ws();
                    let _ = probe.skip_expression();
                }
            }
            let end = probe.i;
            let segment = if end > mark { &self.src[mark..end] } else { "" };
            let text = segment
                .split("includes(")
                .nth(1)
                .and_then(first_quoted);
            self.skip_expression()?;
            match text {
                Some(text) => return Ok(format!("\u{5}{text}")),
                None => {
                    self.i = mark;
                    self.skip_expression()?;
                    return Ok(SKIP_ARG.into());
                }
            }
        }
        if let Some(name) = self.read_ident() {
            let value = self.ident_value(env, &name)?;
            return self.parse_joined_from(value, env);
        }
        Err(self.err("期望字符串或数字"))
    }

    fn ident_value(&mut self, env: &Env, name: &str) -> Result<String, String> {
        if name == "encodeURIComponent" {
            self.skip_ws();
            self.expect('(')?;
            let value = self.parse_arg(env)?;
            self.skip_ws();
            self.expect(')')?;
            return Ok(encode_uri_component(&value));
        }
        if name == "Cypress" {
            self.skip_ws();
            self.expect('.')?;
            self.skip_ws();
            self.expect_str("config")?;
            self.skip_ws();
            self.expect('(')?;
            self.skip_ws();
            let key = if self.at_string() {
                self.parse_string()?
            } else {
                self.read_ident().ok_or_else(|| self.err("期望配置名"))?
            };
            self.skip_ws();
            self.expect(')')?;
            if key == "baseUrl" {
                return Ok(BASE_URL_MARK.to_string());
            }
            return Err(self.err(&format!("不支持 Cypress.config({key})")));
        }
        if let Some(factory) = env.factories.get(name).cloned() {
            return self.call_factory(env, &factory);
        }
        env.bindings
            .get(name)
            .cloned()
            .ok_or_else(|| self.err(&format!("不支持 {name}")))
    }

    fn call_factory(&mut self, env: &Env, factory: &Factory) -> Result<String, String> {
        self.skip_ws();
        self.expect('(')?;
        let mut args = Vec::new();
        loop {
            self.skip_ws();
            if self.peek() == Some(')') {
                break;
            }
            if !args.is_empty() {
                self.expect(',')?;
                self.skip_ws();
                if self.peek() == Some(')') {
                    break;
                }
            }
            let arg = self.parse_arg(env)?;
            if arg != SKIP_ARG {
                args.push(arg);
            }
        }
        self.expect(')')?;
        let mut bound: HashMap<String, String> = HashMap::new();
        for (index, param) in factory.params.iter().enumerate() {
            bound.insert(param.clone(), args.get(index).cloned().unwrap_or_default());
        }
        let mut map = serde_json::Map::new();
        for (field, source) in &factory.fields {
            let resolved = match source {
                FactoryValue::Param(param_name) => bound.get(param_name).cloned(),
                FactoryValue::Literal(literal) => Some(literal.clone()),
            };
            if let Some(resolved) = resolved {
                map.insert(field.clone(), serde_json::Value::String(resolved));
            }
        }
        Ok(serde_json::Value::Object(map).to_string())
    }

    fn parse_joined(&mut self, env: &Env) -> Result<String, String> {
        let value = self.parse_string()?;
        self.parse_joined_from(value, env)
    }

    fn parse_joined_from(&mut self, first: String, env: &Env) -> Result<String, String> {
        let mut value = first;
        loop {
            let mark = self.i;
            self.skip_ws();
            if self.peek() != Some('+') {
                self.i = mark;
                break;
            }
            self.bump();
            self.skip_ws();
            let next = if self.at_string() {
                self.parse_string()?
            } else if let Some(name) = self.read_ident() {
                self.ident_value(env, &name)?
            } else {
                return Err(self.err("期望字符串"));
            };
            value.push_str(&next);
        }
        Ok(value)
    }

    fn parse_regex(&mut self) -> Result<String, String> {
        self.expect('/')?;
        let mut pattern = String::new();
        while self.i < self.end {
            let ch = self.bump().ok_or_else(|| self.err("正则没有结束"))?;
            if ch == '\\' {
                let escaped = self.bump().ok_or_else(|| self.err("正则转义不完整"))?;
                pattern.push('\\');
                pattern.push(escaped);
                continue;
            }
            if ch == '/' {
                while self
                    .peek()
                    .is_some_and(|flag| matches!(flag, 'g' | 'i' | 'm' | 's' | 'u' | 'y'))
                {
                    self.bump();
                }
                return Ok(pattern);
            }
            if ch == '\n' {
                return Err(self.err("正则没有结束"));
            }
            pattern.push(ch);
        }
        Err(self.err("正则没有结束"))
    }

    fn parse_route_handler(&mut self, env: &Env) -> Result<String, String> {
        let _ = self.capture_balanced('(', ')')?;
        self.skip_ws();
        if !self.rest().starts_with("=>") {
            return Err(self.err("期望字符串或数字"));
        }
        self.i += 2;
        self.skip_ws();
        let body = if self.peek() == Some('{') {
            let (start, end) = self.capture_balanced('{', '}')?;
            self.src[start..end].to_string()
        } else {
            let start = self.i;
            let source = &self.src[start..self.end];
            let (reply_end, _) =
                reply_in(source, env).ok_or_else(|| self.err("拦截函数里没有 req.reply"))?;
            self.i = start + reply_end;
            source[..reply_end].to_string()
        };
        let (_, reply) = reply_in(&body, env).ok_or_else(|| self.err("拦截函数里没有 req.reply"))?;
        Ok(reply)
    }

    fn parse_or_value(&mut self, env: &Env) -> Result<Value, String> {
        let first = self.parse_js_value(env)?;
        loop {
            let mark = self.i;
            self.skip_ws();
            if !self.rest().starts_with("||") {
                self.i = mark;
                break;
            }
            self.i += 2;
            self.skip_ws();
            let right = self.parse_js_value(env)?;
            if falsy(&first) {
                return Ok(right);
            }
            return Ok(first);
        }
        Ok(first)
    }

    fn parse_js_value(&mut self, env: &Env) -> Result<Value, String> {
        self.skip_ws();
        if self.at_string() {
            return Ok(Value::String(self.parse_string()?));
        }        if self.eat_ident("true") {
            return Ok(Value::Bool(true));
        }
        if self.eat_ident("false") {
            return Ok(Value::Bool(false));
        }
        if self.eat_ident("null") {
            return Ok(Value::Null);
        }
        if self.eat_ident("JSON") {
            self.skip_ws();
            self.expect('.')?;
            self.skip_ws();
            self.expect_str("stringify")?;
            self.skip_ws();
            self.expect('(')?;
            let inner = self.parse_js_value(env)?;
            self.skip_ws();
            self.expect(')')?;
            return Ok(Value::String(inner.to_string()));
        }
        if self.peek() == Some('{') {
            return self.parse_js_object(env);
        }
        if self.peek() == Some('[') {
            return self.parse_js_array(env);
        }
        if self.peek() == Some('-') || self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
            let raw = self.parse_number()?;
            let number = raw.parse::<i64>().map_err(|_| self.err("期望数字"))?;
            return Ok(Value::from(number));
        }
        if let Some(name) = self.read_ident() {
            if let Some(value) = env.bindings.get(&name) {
                let base = Value::String(value.clone());
                return self.js_member(base, env);
            }
            if let Some(factory) = env.factories.get(&name).cloned() {
                let text = self.call_factory(env, &factory)?;
                let parsed = serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text));
                return self.js_member(parsed, env);
            }
            return Err(self.err(&format!("不支持 {name}")));
        }
        Err(self.err("期望值"))
    }

    fn js_member(&mut self, base: Value, _env: &Env) -> Result<Value, String> {
        let mut value = base;
        if let Value::String(text) = &value {
            if let Ok(parsed) = serde_json::from_str::<Value>(text) {
                if parsed.is_array() || parsed.is_object() {
                    value = parsed;
                }
            }
        }
        loop {
            let mark = self.i;
            self.skip_ws();
            if self.rest().starts_with(".length") {
                self.i += ".length".len();
                value = match value {
                    Value::Array(items) => Value::from(items.len() as i64),
                    Value::String(text) => Value::from(text.chars().count() as i64),
                    _ => return Err(self.err("值没有长度")),
                };
                continue;
            }
            self.i = mark;
            break;
        }
        Ok(value)
    }

    fn parse_js_object(&mut self, env: &Env) -> Result<Value, String> {
        self.expect('{')?;
        let mut map = Map::new();
        loop {
            self.skip_ws();
            if self.eat('}') {
                break;
            }
            let key = if self.at_string() {
                self.parse_string()?
            } else {
                self.read_ident().ok_or_else(|| self.err("期望字段名"))?
            };
            self.skip_ws();
            self.expect(':')?;
            let value = self.parse_or_value(env)?;
            map.insert(key, value);
            self.skip_ws();
            if self.eat(',') {
                continue;
            }
            self.skip_ws();
            self.expect('}')?;
            break;
        }
        Ok(Value::Object(map))
    }

    fn parse_js_array(&mut self, env: &Env) -> Result<Value, String> {
        self.expect('[')?;
        let mut items = Vec::new();
        loop {
            self.skip_ws();
            if self.eat(']') {
                break;
            }
            items.push(self.parse_or_value(env)?);
            self.skip_ws();
            if self.eat(',') {
                continue;
            }
            self.skip_ws();
            self.expect(']')?;
            break;
        }
        Ok(Value::Array(items))
    }

    fn parse_number(&mut self) -> Result<String, String> {
        let mut raw = String::new();
        if self.peek() == Some('-') {
            raw.push('-');
            self.bump();
        }
        if !self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
            return Err(self.err("期望数字"));
        }
        while self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
            raw.push(self.bump().expect("数字"));
        }
        Ok(raw)
    }

    fn parse_string(&mut self) -> Result<String, String> {
        let quote = self.peek().ok_or_else(|| self.err("期望字符串"))?;
        if !matches!(quote, '\'' | '"' | '`') {
            return Err(self.err("期望字符串"));
        }
        self.bump();
        let mut value = String::new();
        while self.i < self.end {
            let ch = self.bump().ok_or_else(|| self.err("字符串没有结束"))?;
            if ch == '\\' {
                let escaped = self.bump().ok_or_else(|| self.err("字符串转义不完整"))?;
                value.push(match escaped {
                    'n' => '\n',
                    't' => '\t',
                    'r' => '\r',
                    other => other,
                });
                continue;
            }
            if quote == '`' && ch == '$' && self.peek() == Some('{') {
                return Err(self.err("不支持模板字符串插值"));
            }
            if ch == quote {
                return Ok(value);
            }
            value.push(ch);
        }
        Err(self.err("字符串没有结束"))
    }

    fn skip_string(&mut self) -> Result<(), String> {
        self.parse_string().map(|_| ())
    }

    fn capture_balanced(&mut self, open: char, close: char) -> Result<(usize, usize), String> {
        self.skip_ws();
        self.expect(open)?;
        let start = self.i;
        let mut depth = 1;
        while depth > 0 {
            if self.i >= self.end {
                return Err(self.err("括号没有闭合"));
            }
            if self.rest().starts_with("//") || self.rest().starts_with("/*") {
                self.skip_ws();
                continue;
            }
            if self.at_string() {
                self.skip_string()?;
                continue;
            }
            let ch = self.bump().ok_or_else(|| self.err("括号没有闭合"))?;
            if ch == open {
                depth += 1;
            } else if ch == close {
                depth -= 1;
                if depth == 0 {
                    let end = self.i - close.len_utf8();
                    return Ok((start, end));
                }
            }
        }
        Err(self.err("括号没有闭合"))
    }

    fn callback_span(&mut self) -> Result<(usize, usize), String> {
        self.skip_ws();
        if self.eat_ident("async") {
            self.skip_ws();
        }
        if self.eat_ident("function") {
            self.skip_ws();
            if self.peek().is_some_and(is_ident_start) {
                let _ = self.read_ident();
                self.skip_ws();
            }
            let _ = self.capture_balanced('(', ')')?;
            self.skip_ws();
            return self.capture_balanced('{', '}');
        }
        let _ = self.capture_balanced('(', ')')?;
        self.skip_ws();
        self.expect_str("=>")?;
        self.skip_ws();
        if self.peek() != Some('{') {
            return Err(self.err("测试回调需要用花括号"));
        }
        self.capture_balanced('{', '}')
    }

    fn parse_items(&mut self, ctx: &mut Ctx, env: &mut Env) -> Result<(), String> {
        loop {
            self.skip_ws();
            if self.i >= self.end {
                return Ok(());
            }
            if self.eat(';') {
                continue;
            }
            let ident = self
                .read_ident()
                .ok_or_else(|| self.err("期望 describe 或 it"))?;
            let modifier = if self.peek() == Some('.') {
                self.bump();
                self.read_ident()
                    .ok_or_else(|| self.err("期望 skip 或 only"))?
            } else {
                String::new()
            };
            if !modifier.is_empty() && modifier != "skip" && modifier != "only" {
                return Err(self.err(&format!("不支持 {ident}.{modifier}")));
            }
            match ident.as_str() {
                "const" | "let" | "var" => self.parse_binding(env)?,
                "function" => self.parse_function(env)?,
                "describe" | "context" => self.parse_describe(&modifier, ctx, env)?,
                "it" | "test" | "specify" => self.parse_it(&modifier, ctx, env)?,
                "before" | "beforeEach" | "afterEach" | "after" => {
                    if !modifier.is_empty() {
                        return Err(self.err("钩子不支持 skip 或 only"));
                    }
                    self.parse_hook(&ident, ctx, env)?;
                }
                other => return Err(self.err(&format!("不支持 {other}"))),
            }
        }
    }

    fn parse_heading(&mut self) -> Result<(String, usize, usize), String> {
        self.skip_ws();
        self.expect('(')?;
        let name = self.parse_string()?;
        self.skip_ws();
        if self.peek() == Some(',') {
            self.bump();
        }
        let span = self.callback_span()?;
        self.skip_ws();
        self.expect(')')?;
        self.skip_ws();
        let _ = self.eat(';');
        Ok((name, span.0, span.1))
    }

    fn parse_describe(&mut self, modifier: &str, ctx: &mut Ctx, env: &mut Env) -> Result<(), String> {
        let (name, start, end) = self.parse_heading()?;
        let mut child = Ctx {
            tests: Vec::new(),
            suite: {
                let mut suite = ctx.suite.clone();
                suite.push(name);
                suite
            },
            skip: ctx.skip || modifier == "skip",
            only: ctx.only || modifier == "only",
            saw_only: false,
            before: Vec::new(),
            before_each: Vec::new(),
            after_each: Vec::new(),
            after: Vec::new(),
        };
        Cursor {
            src: self.src,
            i: start,
            end,
        }
        .parse_items(&mut child, env)?;
        if child.skip {
            return Ok(());
        }
        stamp(
            &mut child.tests,
            &child.before,
            &child.before_each,
            &child.after_each,
            &child.after,
        );
        if child.saw_only || modifier == "only" {
            ctx.saw_only = true;
        }
        ctx.tests.extend(child.tests);
        Ok(())
    }

    fn parse_it(&mut self, modifier: &str, ctx: &mut Ctx, env: &mut Env) -> Result<(), String> {
        let (name, start, end) = self.parse_heading()?;
        let commands = parse_commands(self.src, start, end, env)?;
        if ctx.skip || modifier == "skip" {
            return Ok(());
        }
        let only = ctx.only || modifier == "only";
        if only {
            ctx.saw_only = true;
        }
        ctx.tests.push(TestCase {
            suite: ctx.suite.clone(),
            name,
            before: Vec::new(),
            before_each: Vec::new(),
            commands,
            after_each: Vec::new(),
            after: Vec::new(),
            only,
        });
        Ok(())
    }

    fn parse_binding(&mut self, env: &mut Env) -> Result<(), String> {
        self.skip_ws();
        let Some(name) = self.read_ident() else {
            self.skip_statement()?;
            return Ok(());
        };
        self.skip_ws();
        if !self.eat('=') {
            self.skip_statement()?;
            return Ok(());
        }
        self.skip_ws();
        if self.at_string() {
            let value = self.parse_string()?;
            env.bindings.insert(name, value);
            self.finish_binding();
            return Ok(());
        }
        if self.peek() == Some('-') || self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
            let value = self.parse_number()?;
            env.bindings.insert(name, value);
            self.finish_binding();
            return Ok(());
        }
        if self.eat_ident("true") || self.eat_ident("false") || self.eat_ident("null") {
            self.finish_binding();
            return Ok(());
        }
        if self.peek() == Some('(') && self.looks_like_arrow() {
            if let Some(factory) = self.parse_factory()? {
                env.factories.insert(name, factory);
                self.finish_binding();
                return Ok(());
            }
        }
        self.skip_expression()?;
        Ok(())
    }

    fn looks_like_arrow(&self) -> bool {
        let mut cursor = self.clone();
        let _ = cursor.capture_balanced('(', ')');
        cursor.skip_ws();
        cursor.rest().starts_with("=>")
    }

    fn looks_like_route_handler(&self) -> bool {
        let mut cursor = self.clone();
        let Ok((_start, _end)) = cursor.capture_balanced('(', ')') else {
            return false;
        };
        cursor.skip_ws();
        if !cursor.rest().starts_with("=>") {
            return false;
        }
        cursor.i += 2;
        cursor.skip_ws();
        let body = if cursor.peek() == Some('{') {
            match cursor.capture_balanced('{', '}') {
                Ok((start, end)) => &cursor.src[start..end],
                Err(_) => return false,
            }
        } else {
            &cursor.src[cursor.i..cursor.end]
        };
        body.contains("reply")
    }

    fn parse_factory(&mut self) -> Result<Option<Factory>, String> {
        let mark = self.i;
        let params = self.parse_params()?;
        self.skip_ws();
        if !self.rest().starts_with("=>") {
            self.i = mark;
            return Ok(None);
        }
        self.i += 2;
        self.skip_ws();
        if self.peek() != Some('(') {
            self.i = mark;
            return Ok(None);
        }
        self.bump();
        self.skip_ws();
        let (start, end) = self.capture_balanced('{', '}')?;
        self.skip_ws();
        if self.peek() == Some(')') {
            self.bump();
        } else {
            self.i = mark;
            return Ok(None);
        }
        let body = &self.src[start..end];
        let fields = parse_object_fields(body)?;
        let names: Vec<String> = params.iter().map(|param| param.name.clone()).collect();
        Ok(Some(Factory { params: names, fields }))
    }

    fn finish_binding(&mut self) {
        let mark = self.i;
        while self.peek().is_some_and(|ch| ch == ' ' || ch == '\t') {
            self.bump();
        }
        if !self.eat(';') {
            self.i = mark;
        }
    }

    fn skip_expression(&mut self) -> Result<(), String> {
        self.skip_primary()?;
        loop {
            let mark = self.i;
            self.skip_ws();
            match self.peek() {
                Some('.') => {
                    self.bump();
                    self.skip_ws();
                    let _ = self.read_ident();
                }
                Some('=') if self.rest().starts_with("=>") => {
                    self.i += 2;
                    self.skip_ws();
                    match self.peek() {
                        Some('{') | Some('(') | Some('[') => {
                            let open = self.peek().unwrap();
                            let close = match open {
                                '(' => ')',
                                '[' => ']',
                                _ => '}',
                            };
                            let _ = self.capture_balanced(open, close)?;
                        }
                        _ => {
                            self.skip_primary()?;
                        }
                    }
                }
                Some('(') | Some('[') | Some('{') => {
                    let open = self.peek().unwrap();
                    let close = match open {
                        '(' => ')',
                        '[' => ']',
                        _ => '}',
                    };
                    let _ = self.capture_balanced(open, close)?;
                }
                _ => {
                    self.i = mark;
                    break;
                }
            }
        }
        self.finish_binding();
        Ok(())
    }

    fn skip_primary(&mut self) -> Result<(), String> {
        self.skip_ws();
        if self.at_string() {
            return self.skip_string();
        }
        if matches!(self.peek(), Some('(') | Some('[') | Some('{')) {
            let open = self.peek().unwrap();
            let close = match open {
                '(' => ')',
                '[' => ']',
                _ => '}',
            };
            let _ = self.capture_balanced(open, close)?;
            return Ok(());
        }
        if self.peek() == Some('/') {
            let _ = self.parse_regex()?;
            return Ok(());
        }
        if self.peek() == Some('-') || self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
            let _ = self.parse_number()?;
            return Ok(());
        }
        if self.read_ident().is_some() {
            return Ok(());
        }
        Err(self.err("期望表达式"))
    }

    fn parse_function(&mut self, env: &mut Env) -> Result<(), String> {
        self.skip_ws();
        let name = self.read_ident().ok_or_else(|| self.err("期望函数名"))?;
        self.skip_ws();
        let params = self.parse_params()?;
        self.skip_ws();
        let (start, end) = self.capture_balanced('{', '}')?;
        env.functions.insert(name, Function { params, start, end });
        Ok(())
    }

    fn parse_params(&mut self) -> Result<Vec<Param>, String> {
        self.expect('(')?;
        let mut params = Vec::new();
        loop {
            self.skip_ws();
            if self.eat(')') {
                break;
            }
            if !params.is_empty() {
                self.expect(',')?;
                self.skip_ws();
                if self.eat(')') {
                    break;
                }
            }
            let name = self.read_ident().ok_or_else(|| self.err("期望参数名"))?;
            self.skip_ws();
            let default = if self.eat('=') {
                self.skip_ws();
                Some(self.parse_literal()?)
            } else {
                None
            };
            params.push(Param { name, default });
        }
        Ok(params)
    }

    fn parse_literal(&mut self) -> Result<String, String> {
        if self.at_string() {
            return self.parse_string();
        }
        if self.peek() == Some('-') || self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
            return self.parse_number();
        }
        if self.eat_ident("true") {
            return Ok("true".into());
        }
        if self.eat_ident("false") {
            return Ok("false".into());
        }
        if self.eat_ident("null") {
            return Ok("null".into());
        }
        Err(self.err("期望默认值"))
    }

    fn skip_statement(&mut self) -> Result<(), String> {
        let mut depth = 0i32;
        while self.i < self.end {
            if self.rest().starts_with("//") || self.rest().starts_with("/*") {
                self.skip_ws();
                continue;
            }
            if self.at_string() {
                self.skip_string()?;
                continue;
            }
            let ch = self.bump().ok_or_else(|| self.err("语句没有结束"))?;
            match ch {
                '(' | '{' | '[' => depth += 1,
                ')' | '}' | ']' => depth -= 1,
                ';' if depth <= 0 => return Ok(()),
                _ => {}
            }
        }
        Ok(())
    }

    fn parse_hook(&mut self, kind: &str, ctx: &mut Ctx, env: &mut Env) -> Result<(), String> {
        self.skip_ws();
        self.expect('(')?;
        self.skip_ws();
        if self.at_string() {
            let _ = self.parse_string()?;
            self.skip_ws();
            if self.peek() == Some(',') {
                self.bump();
            }
        }
        let (start, end) = self.callback_span()?;
        self.skip_ws();
        self.expect(')')?;
        self.skip_ws();
        let _ = self.eat(';');
        let commands = parse_commands(self.src, start, end, env)?;
        match kind {
            "before" => ctx.before.extend(commands),
            "beforeEach" => ctx.before_each.extend(commands),
            "afterEach" => ctx.after_each.extend(commands),
            _ => ctx.after.extend(commands),
        }
        Ok(())
    }
}

fn parse_commands(
    src: &str,
    start: usize,
    end: usize,
    env: &mut Env,
) -> Result<Vec<Vec<Call>>, String> {
    let mut cursor = Cursor { src, i: start, end };
    let mut chains = Vec::new();
    loop {
        cursor.skip_ws();
        if cursor.i >= cursor.end {
            break;
        }
        if cursor.eat(';') {
            continue;
        }
        let ident = cursor
            .read_ident()
            .ok_or_else(|| cursor.err("期望 cy 命令"))?;
        match ident.as_str() {
            "const" | "let" | "var" => cursor.parse_binding(env)?,
            "function" => cursor.parse_function(env)?,
            "return" => {
                cursor.skip_ws();
                if cursor.rest().starts_with("cy.") {
                    chains.extend(cursor.parse_invocation(env)?);
                } else {
                    cursor.skip_statement()?;
                }
            }
            "cy" => chains.push(cursor.parse_chain(env)?),
            _ => chains.extend(cursor.finish_invocation(&ident, env)?),
        }
    }
    Ok(chains)
}

impl<'a> Cursor<'a> {
    fn parse_invocation(&mut self, env: &mut Env) -> Result<Vec<Vec<Call>>, String> {
        self.skip_ws();
        let ident = self.read_ident().ok_or_else(|| self.err("期望 cy 命令"))?;
        if ident == "cy" {
            return Ok(vec![self.parse_chain(env)?]);
        }
        self.finish_invocation(&ident, env)
    }

    fn finish_invocation(&mut self, name: &str, env: &Env) -> Result<Vec<Vec<Call>>, String> {
        self.skip_ws();
        if self.peek() != Some('(') {
            self.skip_statement()?;
            return Ok(Vec::new());
        }
        self.expect('(')?;
        let args = self.parse_args(env)?.args;
        self.skip_ws();
        self.expect(')')?;
        let function = env
            .functions
            .get(name)
            .cloned()
            .ok_or_else(|| self.err(&format!("不支持的语句 {name}")))?;
        let mut local = env.clone();
        for (index, param) in function.params.iter().enumerate() {
            let value = args
                .get(index)
                .cloned()
                .or_else(|| param.default.clone())
                .unwrap_or_default();
            local.bindings.insert(param.name.clone(), value);
        }
        let mut body = parse_commands(self.src, function.start, function.end, &mut local)?;
        self.skip_ws();
        if self.peek() == Some('.') {
            let extra = self.parse_chain(env)?;
            if let Some(last) = body.last_mut() {
                last.extend(extra);
            } else {
                body.push(extra);
            }
        }
        self.skip_ws();
        let _ = self.eat(';');
        Ok(body)
    }

    fn parse_chain(&mut self, env: &Env) -> Result<Vec<Call>, String> {
        let mut calls = Vec::new();
        loop {
            self.skip_ws();
            self.expect('.')?;
            self.skip_ws();
            let method = self.read_ident().ok_or_else(|| self.err("期望命令名"))?;
            self.skip_ws();
            if method == "then" {
                let (start, end) = self.capture_balanced('(', ')')?;
                let body = &self.src[start..end];
                calls.extend(sync_from_then(body));
            } else if matches!(method.as_str(), "window" | "task") {
                let _ = self.capture_balanced('(', ')')?;
            } else {
                self.expect('(')?;
                let parsed = self.parse_args(env)?;
                self.skip_ws();
                self.expect(')')?;
                check_arity(&method, &parsed.args).map_err(|message| self.err(&message))?;
                calls.push(Call {
                    method,
                    args: parsed.args,
                    timeout_ms: parsed.timeout_ms,
                    force: parsed.force,
                });
            }
            self.skip_ws();
            if self.peek() != Some('.') {
                break;
            }
        }
        Ok(calls)
    }

    fn parse_args(&mut self, env: &Env) -> Result<ParsedArgs, String> {
        let mut parsed = ParsedArgs {
            args: Vec::new(),
            timeout_ms: None,
            force: false,
        };
        loop {
            self.skip_ws();
            if self.peek() == Some(')') {
                break;
            }
            if !parsed.args.is_empty() || parsed.timeout_ms.is_some() || parsed.force {
                self.expect(',')?;
                self.skip_ws();
                if self.peek() == Some(')') {
                    break;
                }
            }
            let saved = self.i;
            let arg = self.parse_arg(env)?;
            if arg == SKIP_ARG {
                let bag = &self.src[saved..self.i];
                if let Some(ms) = number_field(bag, "timeout") {
                    parsed.timeout_ms = Some(ms);
                }
                if bag.contains("force") && bag.contains("true") {
                    parsed.force = true;
                }
                continue;
            }
            parsed.args.push(arg);
        }
        Ok(parsed)
    }
}

struct ParsedArgs {
    args: Vec<String>,
    timeout_ms: Option<u64>,
    force: bool,
}

fn number_field(source: &str, name: &str) -> Option<u64> {
    let token = format!("{name}:");
    let rest = source.split(&token).nth(1)?.trim_start();
    let digits: String = rest.chars().take_while(|ch| ch.is_ascii_digit()).collect();
    digits.parse().ok()
}

fn sync_from_then(body: &str) -> Vec<Call> {
    let mut calls = Vec::new();
    calls.extend(expects_from_then(body));
    calls.extend(cookies_from_then(body));
    calls.extend(request_from_then(body));
    calls.extend(pathname_from_then(body));
    calls.extend(cookie_value_from_then(body));
    calls.extend(count_from_then(body));
    calls.extend(storage_from_then(body));
    calls
}

fn request_from_then(body: &str) -> Vec<Call> {
    let mut calls = Vec::new();
    for chunk in body.split("expect(").skip(1) {
        let head = chunk.split(".to.").next().unwrap_or("");
        if head.contains("request.url") {
            if let Some(value) = chai_string(chunk, "include").or_else(|| chai_string(chunk, "contain")) {
                calls.push(plain_call("should", vec!["include".into(), value]));
            }
        } else if head.contains("request.body") {
            if let Some(key) = chai_string(chunk, "property") {
                calls.push(plain_call("should", vec!["have.property".into(), key]));
            }
        }
    }
    calls
}

fn pathname_from_then(body: &str) -> Vec<Call> {
    if !body.contains("location.pathname") {
        return Vec::new();
    }
    let mut calls = vec![plain_call("location", vec!["pathname".into()])];
    for chunk in body.split("expect(").skip(1) {
        let head = chunk.split(".to.").next().unwrap_or("");
        if !head.contains("location.pathname") {
            continue;
        }
        if let Some(value) = chai_string(chunk, "not.include") {
            calls.push(plain_call("should", vec!["not.include".into(), value]));
        } else if let Some(value) = chai_string(chunk, "include").or_else(|| chai_string(chunk, "contain")) {
            calls.push(plain_call("should", vec!["include".into(), value]));
        } else if let Some(value) = chai_string(chunk, "eq") {
            calls.push(plain_call("should", vec!["eq".into(), value]));
        }
    }
    if calls.len() == 1 { Vec::new() } else { calls }
}

fn cookie_value_from_then(body: &str) -> Vec<Call> {
    let mut calls = Vec::new();
    for chunk in body.split("expect(").skip(1) {
        let head = chunk.split(".to.").next().unwrap_or("");
        if !head.contains(".value") || head.contains("request.") {
            continue;
        }
        if let Some(value) = chai_string(chunk, "eq") {
            calls.push(plain_call("should", vec!["eq".into(), value]));
        }
    }
    calls
}

fn count_from_then(body: &str) -> Vec<Call> {
    if !body.contains("expect(count") || body.contains("parseInt") {
        return Vec::new();
    }
    let Some(bound) = number_after(body, "greaterThan") else {
        return Vec::new();
    };
    vec![
        plain_call("latestHits", vec![]),
        plain_call("should", vec!["be.greaterThan".into(), bound]),
    ]
}

fn storage_from_then(body: &str) -> Vec<Call> {
    let mut calls = Vec::new();
    if body.contains("sessionStorage.clear()") {
        calls.push(plain_call("clearSession", vec![]));
    }
    if let Some(rest) = body.split("localStorage.setItem(").nth(1) {
        // setItem 的值可能是表达式（如 JSON.stringify({...})），不能用 first_quoted
        // 只取第一个引号串（那会把 JSON.stringify({...}) 截断成残缺片段）。这里用
        // Cursor + 空 Env 正规解析：先读 key 字符串，越过逗号，再用 parse_js_value
        // 求值 value 表达式（parse_js_value 原生支持 JSON.stringify，返回其 JSON 字符串）。
        let mut cursor = Cursor {
            src: rest,
            i: 0,
            end: rest.len(),
        };
        let env = Env {
            bindings: HashMap::new(),
            functions: HashMap::new(),
            factories: HashMap::new(),
        };
        cursor.skip_ws();
        if let Ok(key) = cursor.parse_string() {
            cursor.skip_ws();
            if cursor.peek() == Some(',') {
                cursor.bump();
                cursor.skip_ws();
                if let Ok(value) = cursor.parse_js_value(&env) {
                    let value_str = match &value {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    };
                    calls.push(plain_call("writeStorage", vec![key, value_str]));
                }
            }
        }
    }
    if body.contains("localStorage.getItem") && body.contains("not.be.null") {
        if let Some(rest) = body.split("localStorage.getItem(").nth(1) {
            if let Some(key) = first_quoted(rest) {
                calls.push(plain_call("readStorage", vec![key]));
                calls.push(plain_call("should", vec!["not.be.null".into()]));
            }
        }
    }
    calls
}

fn chai_string(chunk: &str, name: &str) -> Option<String> {
    let token = format!(".{name}(");
    first_quoted(chunk.split(&token).nth(1)?)
}

fn plain_call(method: &str, args: Vec<String>) -> Call {
    Call {
        method: method.into(),
        args,
        timeout_ms: None,
        force: false,
    }
}

fn expects_from_then(body: &str) -> Vec<Call> {
    if !body.contains("parseInt") {
        return Vec::new();
    }
    let mut calls = Vec::new();
    for (name, chainer) in [("lessThan", "be.lessThan"), ("greaterThan", "be.greaterThan")] {
        if let Some(number) = number_after(body, name) {
            calls.push(plain_call("should", vec![chainer.into(), number]));
        }
    }
    calls
}

fn cookies_from_then(body: &str) -> Vec<Call> {
    if !body.contains("setCookie") {
        return Vec::new();
    }
    let rsa = body
        .split("__rsaEncrypt(")
        .nth(1)
        .and_then(first_quoted);
    let mut calls = Vec::new();
    let mut rest = body;
    while let Some(index) = rest.find("setCookie(") {
        rest = &rest[index + "setCookie(".len()..];
        let Some(name) = first_quoted(rest) else {
            continue;
        };
        let Some(after) = rest.split_once(',').map(|(_, item)| item) else {
            continue;
        };
        let value = if let Some(quoted) = first_quoted(after.trim_start()) {
            quoted
        } else if after.trim_start().starts_with("enc") {
            match &rsa {
                Some(plain) => format!("\u{4}{plain}"),
                None => continue,
            }
        } else {
            continue;
        };
        calls.push(plain_call("setCookie", vec![name, value]));
    }
    calls
}

fn first_quoted(source: &str) -> Option<String> {
    let trimmed = source.trim_start();
    let quote = trimmed.chars().next()?;
    if !matches!(quote, '\'' | '"') {
        return None;
    }
    let rest = &trimmed[quote.len_utf8()..];
    let end = rest.find(quote)?;
    Some(rest[..end].to_string())
}

fn number_after(body: &str, name: &str) -> Option<String> {
    let token = format!(".{name}(");
    let rest = body.split(&token).nth(1)?;
    let digits: String = rest
        .chars()
        .skip_while(|ch| ch.is_whitespace())
        .take_while(|ch| ch.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        None
    } else {
        Some(digits)
    }
}

fn check_arity(method: &str, args: &[String]) -> Result<(), String> {
    let valid = match method {
        "visit" | "get" | "type" | "find" | "filter" | "parents" | "eq" | "select" | "go" | "wait" | "as"
        | "getCookie" | "trigger" => args.len() == 1,
        "intercept" => args.len() == 2 || args.len() == 3,
        "invoke" => args.len() == 1 || args.len() == 2,
        "setCookie" => args.len() == 2,
        "contains" => args.len() == 1 || args.len() == 2,
        "location" => args.len() <= 1,
        "click" | "dblclick" | "rightclick" | "clear" | "check" | "uncheck" | "focus"
        | "blur" | "scrollIntoView" | "submit" | "reload" | "title" | "url" | "first"
        | "last" | "clearCookies" | "clearLocalStorage" => args.is_empty(),
        "viewport" => args.len() == 2,
        "should" | "and" => (1..=3).contains(&args.len()),
        _ => return Err(format!("不支持的命令 {method}")),
    };
    if valid {
        Ok(())
    } else {
        Err(format!("{method} 的参数数量不正确"))
    }
}

fn encode_uri_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn reply_in(source: &str, env: &Env) -> Option<(usize, String)> {
    let mut cursor = Cursor {
        src: source,
        i: 0,
        end: source.len(),
    };
    while cursor.i < cursor.end {
        if cursor.rest().starts_with("//") || cursor.rest().starts_with("/*") {
            cursor.skip_ws();
            continue;
        }
        if cursor.at_string() {
            cursor.skip_string().ok()?;
            continue;
        }
        if cursor.rest().starts_with("reply") {
            let after = cursor.i + "reply".len();
            let next = source[after..].chars().next();
            if next.is_some_and(|ch| is_ident_char(ch)) {
                cursor.i = after;
                continue;
            }
            cursor.i = after;
            cursor.skip_ws();
            if cursor.peek() != Some('(') {
                continue;
            }
            cursor.bump();
            let Ok(value) = cursor.parse_js_value(env) else {
                continue;
            };
            cursor.skip_ws();
            if cursor.peek() == Some(')') {
                cursor.bump();
            }
            return Some((cursor.i, value.to_string()));
        }
        let ch = source[cursor.i..].chars().next()?;
        cursor.i += ch.len_utf8();
    }
    None
}

fn parse_object_fields(body: &str) -> Result<Vec<(String, FactoryValue)>, String> {
    let mut cursor = Cursor {
        src: body,
        i: 0,
        end: body.len(),
    };
    let mut fields = Vec::new();
    loop {
        cursor.skip_ws();
        if cursor.i >= cursor.end {
            break;
        }
        let key = cursor.read_ident().ok_or_else(|| cursor.err("期望字段名"))?;
        cursor.skip_ws();
        if cursor.eat(':') {
            cursor.skip_ws();
            let value = if let Some(name) = cursor.read_ident() {
                FactoryValue::Param(name)
            } else if cursor.at_string() {
                FactoryValue::Literal(cursor.parse_string()?)
            } else {
                return Err(cursor.err("期望字段值"));
            };
            fields.push((key, value));
        } else {
            fields.push((key.clone(), FactoryValue::Param(key)));
        }
        cursor.skip_ws();
        if cursor.eat(',') {
            continue;
        }
        break;
    }
    Ok(fields)
}

fn is_option_bag(value: &Value) -> bool {
    let Some(map) = value.as_object() else {
        return false;
    };
    !map.is_empty()
        && map.keys().all(|key| {
            matches!(
                key.as_str(),
                "timeout" | "force" | "log" | "multiple" | "withinSubject"
            )
        })
}

fn falsy(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Bool(false) => true,
        Value::String(text) => text.is_empty(),
        Value::Number(number) => number.as_i64() == Some(0),
        _ => false,
    }
}

fn is_ident_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || ch == '_' || ch == '$'
}

fn is_ident_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || ch == '$'
}

#[cfg(test)]
mod tests {
    use super::parse_spec;

    #[test]
    fn parses_chains_skip_and_only() {
        let source = r#"
            describe('厨房', () => {
              it('展示', () => {
                cy.visit('/')
                cy.get('h1').should('contain', 'Kitchen')
              })
              it.skip('跳过', () => {
                cy.get('#nope').click()
              })
              it.only('只跑这条', function () {
                cy.contains('button', 'Save').click()
              })
            })
        "#;
        let tests = parse_spec(source).unwrap();
        assert_eq!(tests.len(), 1);
        assert_eq!(tests[0].name, "只跑这条");
        assert_eq!(tests[0].commands[0][0].method, "contains");
        assert_eq!(
            tests[0].commands[0][0].args,
            vec!["button".to_string(), "Save".to_string()]
        );
    }

    #[test]
    fn hooks_wrap_each_test_and_numbers_are_args() {
        let source = r#"
            describe('外层', () => {
              before(() => { cy.visit('/') })
              beforeEach(() => { cy.get('h1') })
              describe('内层', () => {
                beforeEach(() => { cy.get('h1').should('be.visible') })
                it('一条', () => { cy.get('li').eq(0).should('have.length', 1) })
                afterEach(() => { cy.title() })
              })
              after(() => { cy.url() })
            })
        "#;
        let tests = parse_spec(source).unwrap();
        assert_eq!(tests.len(), 1);
        let methods = |chains: &[Vec<super::Call>]| {
            chains
                .iter()
                .flat_map(|chain| chain.iter().map(|call| call.method.clone()))
                .collect::<Vec<_>>()
        };
        assert_eq!(methods(&tests[0].before), vec!["visit"]);
        assert_eq!(methods(&tests[0].before_each), vec!["get", "get", "should"]);
        assert_eq!(methods(&tests[0].commands), vec!["get", "eq", "should"]);
        assert_eq!(tests[0].commands[0][1].args, vec!["0".to_string()]);
        assert_eq!(methods(&tests[0].after_each), vec!["title"]);
        assert_eq!(methods(&tests[0].after), vec!["url"]);
        let source = r#"it('括号', () => { cy.get('a}b').should('contain', '}') })"#;
        let tests = parse_spec(source).unwrap();
        assert_eq!(tests[0].commands[0][0].args, vec!["a}b".to_string()]);
    }

    #[test]
    fn inlines_const_and_helper_functions() {
        let source = r#"
            const KEY = 'abc'
            function mockConfig() {
              cy.intercept('GET', '/api/config', { statusCode: 200, body: { code: 200, data: KEY } }).as('sysConfig')
            }
            function pane() { return cy.get('.pane').filter(':visible') }
            describe('登录', () => {
              beforeEach(() => { mockConfig() })
              it('输入', () => {
                const field = 'input[name=user]'
                cy.get(field).invoke('val', 'admin').trigger('input')
                pane().contains('button', '登录', { timeout: 20000 }).click({ force: true })
                cy.window().then((win) => { cy.task('log', win.location.href) })
              })
            })
        "#;
        let tests = parse_spec(source).unwrap();
        assert_eq!(tests[0].before_each[0][0].method, "intercept");
        assert_eq!(tests[0].before_each[0][1].method, "as");
        assert!(tests[0].before_each[0][0].args[2].contains("abc"));
        assert_eq!(tests[0].commands[0][0].args, vec!["input[name=user]".to_string()]);
        assert_eq!(tests[0].commands[0][1].method, "invoke");
        assert_eq!(tests[0].commands[1][0].method, "get");
        assert_eq!(tests[0].commands[1][2].method, "contains");
        assert_eq!(tests[0].commands[1].last().unwrap().method, "click");
    }

    #[test]
    fn parses_login_explore_r11() {
        let path = "/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front/cypress/e2e/login-explore-r11.cy.js";
        let source = std::fs::read_to_string(path).expect("r11");
        let tests = parse_spec(&source).expect("r11 应能解析");
        assert_eq!(tests.len(), 6);
        assert!(tests[0].before_each.iter().any(|chain| {
            chain.iter().any(|call| call.method == "intercept")
        }));
        assert!(tests[0].commands.iter().any(|chain| {
            chain.iter().any(|call| call.method == "invoke")
        }));
        assert!(tests[5].commands.iter().any(|chain| {
            chain.iter().any(|call| call.method == "getCookie" && call.args[0] == "Admin-Token")
        }));
    }

    #[test]
    fn parses_login_explore_r16() {
        let path = "/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front/cypress/e2e/login-explore-r16.cy.js";
        let source = std::fs::read_to_string(path).expect("r16");
        let tests = parse_spec(&source).expect("r16 应能解析");
        assert_eq!(tests.len(), 5);
        let reply = &tests[1].commands[0][0];
        assert_eq!(reply.method, "intercept");
        assert!(reply.args[2].contains("\"data\":\"1\""));
        let contains = tests[1]
            .commands
            .iter()
            .flatten()
            .find(|call| call.method == "contains")
            .unwrap();
        assert!(contains.args[1].starts_with('\u{2}'));
        assert!(contains.args[1].contains("确"));
        assert!(tests[0].commands.iter().flatten().any(|call| call.method == "intercept"));
    }

    #[test]
    fn parses_login_visit_with_query() {
        let source = r#"
            function visitLogin(query = '') {
              cy.visit('/login' + query)
            }
            it('空参数', () => { visitLogin() })
            it('带参数', () => { visitLogin('?redirect=/page/view') })
            it('地址', () => { cy.url().should('eq', Cypress.config('baseUrl') + '/index') })
            it('编码', () => { cy.visit('/login4n?key=' + encodeURIComponent('bad key')) })
        "#;
        let tests = parse_spec(source).unwrap();
        assert_eq!(tests[0].commands[0][0].args, vec!["/login".to_string()]);
        assert_eq!(tests[1].commands[0][0].args, vec!["/login?redirect=/page/view".to_string()]);
        assert_eq!(tests[2].commands[0][1].args[1], "\u{3}/index");
        assert_eq!(tests[3].commands[0][0].args, vec!["/login4n?key=bad%20key".to_string()]);
    }

    #[test]
    fn keeps_timeout_force_alias_and_cookie_seed() {
        let source = r#"
            it('选项', () => {
              cy.contains('.el-tabs__item', '密码登录', { timeout: 20000 }).should('exist')
              cy.contains('.el-tabs__item', '验证码登录').click({ force: true })
              cy.get('@phoneCode.all').should('have.length', 0)
              cy.window().then((win) => {
                const enc = win.__rsaEncrypt('Admin@123')
                cy.setCookie('username', 'admin')
                cy.setCookie('password', enc)
              })
            })
        "#;
        let tests = parse_spec(source).unwrap();
        let chain = &tests[0].commands;
        assert_eq!(chain[0][0].timeout_ms, Some(20000));
        assert!(chain[1][1].force);
        assert_eq!(chain[2][0].args, vec!["@phoneCode.all".to_string()]);
        assert_eq!(chain[3][0].method, "setCookie");
        assert_eq!(chain[3][0].args[0], "username");
        assert_eq!(chain[3][1].args[1], "\u{4}Admin@123");
    }

    #[test]
    fn syncs_request_location_cookie_count_and_storage() {
        let source = r#"
            it('同步', () => {
              cy.wait('@phoneCode').then((xhr) => {
                expect(xhr.request.url).to.include('phoneNumber=abc')
              })
              cy.wait('@loginCipher').then((xhr) => {
                expect(xhr.request.body).to.have.property('key')
                expect(xhr.request.body).to.have.property('reqBody')
              })
              cy.window().then((win) => {
                expect(win.location.pathname, '应回到登录页').to.eq('/login')
                expect(win.location.pathname, '不应改密').to.not.include('/resetPswd')
              })
              cy.getCookie('Admin-Token').then((c) => {
                expect(c.value, '写入 token').to.eq('from-url')
              })
              cy.then(() => {
                expect(count, '连点应多次提交').to.be.greaterThan(1)
              })
              cy.window().then((win) => {
                win.sessionStorage.clear()
                win.localStorage.setItem('themeConfigPrev', 'kept')
              })
              cy.window().then((win) => {
                const prev = win.localStorage.getItem('themeConfigPrev')
                expect(prev, '应残留').to.not.be.null
              })
            })
        "#;
        let tests = parse_spec(source).unwrap();
        let methods = |index: usize| {
            tests[0].commands[index]
                .iter()
                .map(|call| format!("{}:{}", call.method, call.args.join(",")))
                .collect::<Vec<_>>()
        };
        assert_eq!(methods(0), vec!["wait:@phoneCode".to_string(), "should:include,phoneNumber=abc".to_string()]);
        assert_eq!(
            methods(1),
            vec![
                "wait:@loginCipher".to_string(),
                "should:have.property,key".to_string(),
                "should:have.property,reqBody".to_string()
            ]
        );
        assert_eq!(
            methods(2),
            vec![
                "location:pathname".to_string(),
                "should:eq,/login".to_string(),
                "should:not.include,/resetPswd".to_string()
            ]
        );
        assert_eq!(methods(3), vec!["getCookie:Admin-Token".to_string(), "should:eq,from-url".to_string()]);
        assert_eq!(methods(4), vec!["latestHits:".to_string(), "should:be.greaterThan,1".to_string()]);
        assert_eq!(
            methods(5),
            vec!["clearSession:".to_string(), "writeStorage:themeConfigPrev,kept".to_string()]
        );
        assert_eq!(methods(6), vec!["readStorage:themeConfigPrev".to_string(), "should:not.be.null".to_string()]);
    }

    #[test]
    fn reads_invoke_text_then_compares_the_number() {
        let source = r#"
            it('倒计时', () => {
              cy.contains('button', /秒后重试/).invoke('text').then((t) => {
                const n = parseInt(t, 10)
                expect(n).to.be.lessThan(60)
                expect(n).to.be.greaterThan(50)
              })
            })
        "#;
        let tests = parse_spec(source).unwrap();
        let methods: Vec<_> = tests[0].commands[0].iter().map(|call| call.method.as_str()).collect();
        assert_eq!(methods, vec!["contains", "invoke", "should", "should"]);
        assert_eq!(tests[0].commands[0][2].args, vec!["be.lessThan".to_string(), "60".to_string()]);
        assert_eq!(tests[0].commands[0][3].args, vec!["be.greaterThan".to_string(), "50".to_string()]);
    }

    #[test]
    fn parses_mock_system_time_or_default() {
        let source = r#"
            function mockSystemTime(dateStr) {
              cy.intercept('GET', '/xhhp-api/public/systemDateTime', { statusCode: 200, body: { code: 200, msg: 'ok', data: dateStr || '2026-12-04 10:00:00' } }).as('systemDateTime')
            }
            describe('首页', () => {
              beforeEach(() => { mockSystemTime() })
              it('默认时间', () => { cy.visit('/index') })
            })
        "#;
        let tests = parse_spec(source).unwrap();
        let intercept = &tests[0].before_each[0][0];
        assert_eq!(intercept.method, "intercept");
        assert!(intercept.args[2].contains("2026-12-04 10:00:00"), "{:?}", intercept.args[2]);
        assert_eq!(tests[0].before_each[0][1].method, "as");
    }

    #[test]
    fn parses_login_cy() {
        let path = "/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front/cypress/e2e/login.cy.js";
        let source = std::fs::read_to_string(path).expect("login.cy.js");
        parse_spec(&source).expect("login.cy.js 应能解析");
    }

    #[test]
    fn factory_r_makes_a_row() {
        let source = r#"
            const R = (id, key, aid, name, status, formStatus, endTime) =>
              ({ id, form_key: key, answerId: aid, name, status, formStatus, endTime })
            function mockEvalList(rows) {
              cy.intercept('GET', '**/user/form/searchUserTask*', { statusCode: 200, body: { code: 200, msg: 'ok', data: { records: rows, total: rows.length } } }).as('searchUserTask')
            }
            describe('首页', () => {
              beforeEach(() => { mockEvalList([R(1, 'k1', 101, '评估一', 1, 2, '2099-01-01 00:00:00')]) })
              it('加载', () => { cy.visit('/index') })
            })
        "#;
        let tests = parse_spec(source).unwrap();
        let chain = &tests[0].before_each[0];
        assert_eq!(chain[0].method, "intercept");
        assert!(
            chain[0].args[2].contains("评估一"),
            "行应包含名称：{:?}",
            chain[0].args[2]
        );
    }

    #[test]
    fn reply_after_if_guard() {
        let source = r#"
            function trackEvalSearch() {
              const reqs = []
              cy.intercept('GET', '**/user/form/searchUserTask*', (req) => {
                if (String(req.query.type) === '4') reqs.push(req.query)
                return req.reply({ statusCode: 200, body: { code: 200, msg: 'ok', data: { records: [], total: 0 } } })
              })
              return reqs
            }
            describe('首页', () => {
              beforeEach(() => { trackEvalSearch() })
              it('加载', () => { cy.visit('/index') })
            })
        "#;
        let tests = parse_spec(source).unwrap();
        assert_eq!(tests[0].before_each[0][0].method, "intercept");
        assert!(tests[0].before_each[0][0].args[2].contains("total"), "{:?}", tests[0].before_each[0][0].args[2]);
    }

    #[test]
    fn reply_in_real_track() {
        let body = r#"if (String(req.query.type) === '4') reqs.push(req.query)
                return req.reply({ statusCode: 200, body: { code: 200, msg: 'ok', data: { records: [], total: 0 } } })"#;
        let env = super::Env {
            bindings: std::collections::HashMap::new(),
            functions: std::collections::HashMap::new(),
            factories: std::collections::HashMap::new(),
        };
        let (_, value) = super::reply_in(body, &env).expect("应找到 reply");
        assert!(value.contains("total"), "{value}");
    }

    #[test]
    fn parses_home_cy() {
        let path = "/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front/cypress/e2e/home.cy.js";
        let source = std::fs::read_to_string(path).expect("home.cy.js");
        parse_spec(&source).expect("home.cy.js 应能解析");
    }
}

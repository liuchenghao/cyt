mod callback;
mod chain_variables;
mod plan;
mod routes;
pub(crate) use routes::{RouteBinding, CaptureSource, QueryFilter};
pub(crate) mod config;
use std::collections::HashMap;
use std::cell::{Cell, RefCell};
use std::rc::Rc;

use serde_json::{Map, Value};

const SKIP_ARG: &str = "\u{0}";
const STATIC_VALUE_BYTES: usize = 1024 * 1024;
pub(crate) const BASE_URL_MARK: char = '\u{3}';

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Call {
    pub method: String,
    pub line: Option<usize>,
    // A nested cy.* starts a fresh chain even though it runs inline, before
    // the commands following its enclosing then.
    pub chain_start: bool,
    pub args: Vec<String>,
    pub timeout_ms: Option<u64>,
    pub force: bool,
    // Preserve scalar types for network assertions; legacy commands use string args.
    pub expected_scalar: Option<Value>,
    // A second DOM operand is observed alongside the first, never as JS source.
    pub expected_dom: Option<Box<(Vec<CallbackQuery>, CallbackField)>>,
    pub checks: Vec<(CallbackRead, Call)>,
    pub task_input: Option<Box<TaskInput>>,
    pub route: Vec<RouteBinding>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TaskInput {
    Static(Option<Value>),
    Batch { inputs: Vec<TaskInput>, click: Option<DomClick>, document: bool },
    Prepared,
    PreparedCookie,
    Plan(Value),
    Page { prefix: String },
    Data { path: String, prefix: Option<String> },
    Dom(Vec<DomPart>),
    Locations { first: String, second: String, prefix: String, separator: String },
    Location { prefix: String, field: String },
    Route { slot: usize, name: String, flag: bool, prefix: String, suffix: String, field: Option<String> },
    Snapshot { read: SnapshotRead, prefix: String, suffix: String, field: Option<String> },
    CookiePresent { prefix: String },
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub(crate) struct DomClick {
    pub queries: Vec<CallbackQuery>,
    pub minimum: u32,
    pub index: u32,
    pub times: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CallbackRead {
    Path(String),
    Counter(String),
    Snapshot(SnapshotRead),
    Dom { queries: Vec<CallbackQuery>, field: CallbackField },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SnapshotRead {
    Request { slot: usize, name: String, path: String, guarded: bool, cast: bool, map: bool },
    RequestPlan { slot: usize, name: String, ops: Vec<RequestOp> },
    BodyText { length: bool },
    Storage(String),
    DocumentCount(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RequestOp {
    Read { path: String, guarded: bool, cast: bool },
    // A sole unnamed column produces a scalar list; named columns produce objects.
    Map(Vec<RequestColumn>),
    Filter { path: String, expected: Value, negative: bool, nullish: bool },
    Last,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RequestColumn {
    pub empty_fallback: bool,
    pub key: Option<String>,
    pub path: String,
    pub guarded: bool,
    pub cast: bool,
}

impl SnapshotRead {
    pub(crate) fn label(&self) -> String {
        match self {
            Self::Request { name, path, .. } if path.is_empty() => name.clone(),
            Self::Request { name, path, .. } => format!("{name}.{path}"),
            Self::RequestPlan { name, .. } => format!("{name} (请求读取)"),
            Self::BodyText { length } => if *length { "bodyText.length" } else { "bodyText" }.into(),
            Self::Storage(_) => "localStorage.getItem".into(),
            Self::DocumentCount(_) => "document.querySelectorAll().length".into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "op", content = "selector", rename_all = "camelCase")]
pub(crate) enum CallbackQuery {
    Find(String), First, Index(i32), Filter(String), Native(String), Required, Body,
    Array, Select(TextPredicate), Some(TextPredicate), Every(TextPredicate), ChildPresent(String),
    MapText(NodeText), SliceTexts(u32), StringAt(u32), StringCount, HasString(String),
    Attribute(String), Class(String), Includes(String), HtmlIncludes(String), Or(String),
    Rows(Vec<Column>), Column(u32, String), TextList,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum NodeText { Raw, Trim, Normalize }

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub(crate) struct TextPredicate {
    text: NodeText,
    includes: bool,
    value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub(crate) struct Column {
    pub key: String,
    pub css: String,
    pub suffix: Option<(String, String, String)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CallbackField {
    Elements, Length, Text, TrimmedText, NormalizedText, Displayed,
    Node, NullableNode, NodeList, NodeArray, Present, Attribute, Html, Value, Display, Boolean,
    Rows, Strings, TextLength, ValueOrNull, ValueOrEmpty,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(untagged)]
pub(crate) enum DomPart {
    Literal(String),
    Read { queries: Vec<CallbackQuery>, field: CallbackField, json: bool, limit: Option<u32> },
}

impl CallbackField {
    fn label(self) -> &'static str {
        match self {
            Self::Elements => "",
            Self::Length => ".length",
            Self::Text => ".text()",
            Self::TrimmedText => ".text().trim()",
            Self::NormalizedText => ".text().replace(/\\s+/g, ' ').trim()",
            Self::Displayed => ".length > 0 && first.css('display') !== 'none'",
            Self::Node | Self::NullableNode => " (node)",
            Self::NodeList | Self::NodeArray => " (nodes)",
            Self::Present => " (present)",
            Self::Attribute => ".attr()",
            Self::Html => ".html()",
            Self::Value | Self::ValueOrNull | Self::ValueOrEmpty => ".value",
            Self::Display => ".css('display')",
            Self::Boolean => " (boolean)",
            Self::Rows | Self::Strings => " (collection)",
            Self::TextLength => ".text().length",
        }
    }
}

impl Call {
    pub(crate) fn at_line(&self, message: String) -> String {
        match self.line {
            Some(line) => format!("第 {line} 行：{message}"),
            None => message,
        }
    }

    pub(crate) fn expect_error(&self, index: usize, message: &str) -> String {
        self.at_line(format!("第 {} 条 expect：{message}", index + 1))
    }

    pub(crate) fn label(&self) -> String {
        if self.method == "initState" { return "声明测试状态".into(); }
        if self.task_input.as_deref().is_some_and(|i| matches!(i,TaskInput::PreparedCookie)) {return format!("setCookie {:?} <运行时值>", self.args[0]);}
        if self.method == "ignorePageException" { return "on \"uncaught:exception\" => false".into(); }
        if self.method == "task" {
            let mut label = format!("task {:?}", self.args[0]);
            for (read, check) in &self.checks {
                if let CallbackRead::Path(path) | CallbackRead::Counter(path) = read { label.push_str(&format!("; {path} {}", check.label())); }
                if let CallbackRead::Snapshot(value) = read { label.push_str(&format!("; {} {}", value.label(), check.label())); }
                if let CallbackRead::Dom { field, .. } = read { label.push_str(&format!("; subject{} {}", field.label(), check.label())); }
            }
            return label;
        }
        if !self.checks.is_empty() {
            let labels = self.checks.iter().map(|(read, check)| {
                let path = match read {
                    CallbackRead::Path(path) if path.is_empty() => "subject".into(),
                    CallbackRead::Path(path) | CallbackRead::Counter(path) => path.clone(),
                    CallbackRead::Snapshot(value) => value.label(),
                    CallbackRead::Dom { queries, field } => {
                        let mut path = String::from("subject");
                        for query in queries {
                            match query {
                                CallbackQuery::Find(selector) => path.push_str(&format!(".find({selector:?})")),
                                CallbackQuery::First => path.push_str(".first()"),
                                _ => path.push_str("[…]") ,
                            }
                        }
                        path.push_str(field.label());
                        path
                    }
                };
                format!("{path} {}", check.label())
            }).collect::<Vec<_>>();
            return format!("{} {{ {} }}", self.method, labels.join("; "));
        }
        if self.args.is_empty() { return self.method.clone(); }
        let args = self.args.iter().map(|arg| serde_json::to_string(arg).unwrap_or_else(|_| "\"\"".into())).collect::<Vec<_>>().join(", ");
        format!("{} {args}", self.method)
    }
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
    quoted: bool,
    default: Option<String>,
}

#[derive(Clone)]
struct Function {
    params: Vec<Param>,
    start: usize,
    end: usize,
    static_values: HashMap<String, Value>,
}

#[derive(Clone)]
enum FactoryValue {
    Param(String),
    Literal(String),
    Quoted(String),
}

#[derive(Clone)]
struct Factory {
    array: bool,
    defaults: HashMap<String, Value>,
    params: Vec<String>,
    fields: Vec<(String, FactoryValue)>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode { Design, Run, Tasks, Proposal }

#[derive(Clone)]
struct PlanCallback { params: Vec<String>, start: usize, end: usize, static_values: HashMap<String, Value>, captures: std::collections::HashSet<String> }
#[derive(Clone)]
struct Env {
    mode: Mode,
    response_literal: bool,
    queue_initials: bool,
    helper_result: Rc<RefCell<Option<routes::Variable>>>,
    state_sequence: Rc<Cell<usize>>,
    plan_callbacks: HashMap<String, PlanCallback>,
    command_params: HashMap<String, (Vec<Call>, Rc<Cell<bool>>)>,
    command_variables: HashMap<String, chain_variables::Variable>,
    nested: u8,
    route_vars: HashMap<String, routes::Variable>,
    bindings: HashMap<String, String>,
    static_values: HashMap<String, Value>,
    used_static_object: Rc<Cell<bool>>,
    unsupported_static_js: Rc<RefCell<Option<String>>>,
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
    parse(source, Mode::Design)
}

pub(crate) const TASK_REQUIRES_NODE: &str = "默认 Rust 不加载项目插件，无法执行 cy.task";
pub(crate) const RETRY_COMMAND_ERROR: &str = "回调会重试，不能执行 cy 命令；请将命令移至独立的 then 回调";

pub(crate) fn parse_run(source: &str) -> Result<Vec<TestCase>, String> {
    parse(source, Mode::Run)
}

pub(crate) fn parse_with_tasks(source: &str) -> Result<Vec<TestCase>, String> {
    parse(source, Mode::Tasks)
}

pub(crate) fn parse_proposal(source: &str) -> Result<Vec<TestCase>, String> {
    parse(source, Mode::Proposal)
}

fn parse(source: &str, mode: Mode) -> Result<Vec<TestCase>, String> {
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
        mode,
        plan_callbacks: Default::default(), command_params: Default::default(), command_variables: Default::default(),
        queue_initials: true, response_literal: false, helper_result: Default::default(), state_sequence: Default::default(),
        nested: 0,
        route_vars: HashMap::new(),
        bindings: HashMap::new(),
        static_values: HashMap::new(),
        used_static_object: Rc::new(Cell::new(false)),
        unsupported_static_js: Rc::new(RefCell::new(None)),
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
    if env.used_static_object.get() || mode == Mode::Proposal {
        if let Some(error) = env.unsupported_static_js.borrow().as_ref() { return Err(error.clone()); }
    }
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
    if mode != Mode::Design {
        for test in &ctx.tests {
            crate::runner_api::check_case(test, mode == Mode::Proposal)?;
        }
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
            Err(self.err(&format!(
                "期望 {expected} 附近 {:?}",
                self.rest().chars().take(48).collect::<String>()
            )))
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
        if self.eat_ident("null") || self.eat_ident("undefined") {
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
            let text = includes_text(segment, env);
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
            if let Some(value) = env.static_values.get(&name).filter(|value| value.is_object() || value.is_array()) {
                env.used_static_object.set(true);
                return Ok(if is_option_bag(value) { SKIP_ARG.into() } else { value.to_string() });
            }
            let value = self.ident_value(env, &name)?;
            return self.parse_joined_from(value, env);
        }
        Err(self.err("期望字符串或数字"))
    }

    fn ident_value(&mut self, env: &Env, name: &str) -> Result<String, String> {
        if name == "encodeURIComponent" {
            if env.mode != Mode::Design {
                return self.parse_encode_component(env);
            }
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
        if let Some(value) = env.static_values.get(name) {
            return Ok(value.as_str().map(str::to_string).unwrap_or_else(|| value.to_string()));
        }
        env.bindings
            .get(name)
            .cloned()
            .ok_or_else(|| self.err(&format!("不支持 {name}")))
    }

    fn parse_encode_component(&mut self, env: &Env) -> Result<String, String> {
        const NAME: &str = "encodeURIComponent";
        if env.static_values.contains_key(NAME) || env.bindings.contains_key(NAME)
            || env.factories.contains_key(NAME) || env.functions.contains_key(NAME) {
            return Err(self.err("不支持被遮蔽的 encodeURIComponent"));
        }
        self.skip_ws();
        self.expect('(')?;
        self.skip_ws();
        let value = if self.at_string() {
            self.parse_static_string(env)?
        } else {
            let start = self.i;
            if let Some(name) = self.read_ident() {
                if matches!(name.as_str(), "true" | "false" | "null") {
                    name
                } else {
                    env.static_values.get(&name).filter(|v| !v.is_array() && !v.is_object())
                        .filter(|v| !v.is_number() || v.as_i64().is_some_and(|n| n.unsigned_abs() <= 9_007_199_254_740_991))
                        .map(|v| v.as_str().map_or_else(|| v.to_string(), str::to_owned))
                        .ok_or_else(|| self.err("encodeURIComponent 只接受静态标量"))?
                }
            } else {
                self.i = start;
                let raw = self.parse_number()?;
                let number = raw.parse::<i64>().map_err(|_| self.err("URI 参数需要安全整数"))?;
                if number.unsigned_abs() > 9_007_199_254_740_991 || (raw != "-0" && raw != number.to_string()) {
                    return Err(self.err("URI 参数需要安全整数"));
                }
                number.to_string()
            }
        };
        self.skip_ws();
        self.expect(')')?;
        if value.contains(BASE_URL_MARK) || value.contains("${") || value.len() > STATIC_VALUE_BYTES / 3 {
            return Err(self.err("encodeURIComponent 需要有界的静态标量"));
        }
        Ok(encode_uri_component(&value))
    }

    fn call_factory(&mut self, env: &Env, factory: &Factory) -> Result<String, String> {
        if env.mode == Mode::Tasks { return self.task_factory(env, factory); }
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
                FactoryValue::Literal(literal) | FactoryValue::Quoted(literal) => Some(literal.clone()),
            };
            if let Some(resolved) = resolved {
                map.insert(field.clone(), json_literal(&resolved));
            }
        }
        Ok(serde_json::Value::Object(map).to_string())
    }

    fn parse_joined(&mut self, env: &Env) -> Result<String, String> {
        if self.peek() == Some('`') {
            return self.parse_template(env);
        }
        let value = self.parse_string()?;
        let value = self.apply_repeat(value)?;
        self.parse_joined_from(value, env)
    }

    fn parse_template(&mut self, env: &Env) -> Result<String, String> {
        self.bump();
        let mut value = String::new();
        while self.i < self.end {
            let ch = self.bump().ok_or_else(|| self.err("字符串没有结束"))?;
            if ch == '\\' {
                if env.mode == Mode::Design {
                    if let Some(escaped) = self.bump() { value.push(escaped); }
                } else {
                    self.push_static_escape(&mut value)?;
                }
                continue;
            }
            if ch == '`' {
                return Ok(value);
            }
            if ch == '$' && self.peek() == Some('{') {
                self.bump();
                self.skip_ws();
                let name = self.read_ident().ok_or_else(|| self.err("期望插值"))?;
                if env.mode == Mode::Design {
                    if let Some(piece) = env.bindings.get(&name) { value.push_str(piece); }
                } else if let Some(piece) = env.static_values.get(&name) {
                    if piece.is_object() || piece.is_array() { return Err(self.err("模板插值只支持静态标量")); }
                    if let Some(text) = piece.as_str() { value.push_str(text); }
                    else { value.push_str(&piece.to_string()); }
                } else if let Some(piece) = env.bindings.get(&name) {
                    value.push_str(piece);
                } else {
                    return Err(self.err(&format!("未定义的模板插值 {name}")));
                }
                self.skip_ws();
                self.expect('}')?;
                continue;
            }
            value.push(ch);
        }
        Err(self.err("字符串没有结束"))
    }

    fn parse_static_string(&mut self, env: &Env) -> Result<String, String> {
        if env.mode == Mode::Design { return self.parse_string(); }
        if self.peek() == Some('`') { return self.parse_template(env); }
        self.parse_quoted_static()
    }

    fn parse_quoted_static(&mut self) -> Result<String, String> {
        let quote = self.bump().filter(|ch| matches!(ch, '\'' | '"')).ok_or_else(|| self.err("期望字符串"))?;
        let mut value = String::new();
        while let Some(ch) = self.bump() {
            if ch == quote { return Ok(value); }
            match ch {
                '\\' => self.push_static_escape(&mut value)?,
                '\r' | '\n' => return Err(self.err("引号内的换行需要转义")),
                _ => value.push(ch),
            }
        }
        Err(self.err("字符串没有结束"))
    }

    fn push_static_escape(&mut self, value: &mut String) -> Result<(), String> {
        let escaped = self.bump().ok_or_else(|| self.err("字符串转义不完整"))?;
        value.push(match escaped {
            'n' => '\n', 't' => '\t', 'r' => '\r', 'b' => '\u{8}', 'f' => '\u{c}', 'v' => '\u{b}',
            '\\' | '\'' | '"' | '`' | '$' => escaped,
            '\n' => return Ok(()),
            '\r' => { self.eat('\n'); return Ok(()); }
            _ => return Err(self.err("不支持此字符串转义，请使用直接字符")),
        });
        Ok(())
    }

    fn apply_repeat(&mut self, value: String) -> Result<String, String> {
        let mark = self.i;
        self.skip_ws();
        if !self.rest().starts_with(".repeat") {
            self.i = mark;
            return Ok(value);
        }
        self.i += ".repeat".len();
        self.skip_ws();
        self.expect('(')?;
        self.skip_ws();
        let count = self.parse_number()?.parse::<usize>().unwrap_or(0).min(2000);
        self.skip_ws();
        self.expect(')')?;
        Ok(value.repeat(count))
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
        if env.mode == Mode::Tasks {
            return Err(self.err("请求回调仅支持 intercept 的第三个参数"));
        }
        env.unsupported_static_js.borrow_mut().get_or_insert_with(|| self.err("使用命名静态对象的 intercept 只支持静态响应参数，不支持请求回调"));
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
        // 先尝试条件分支（加法式：识别不出就回落静态单一 reply，保证现有用例零风险）
        if let Some(branches) = conditional_replies(&body, env) {
            let mut arr: Vec<Value> = Vec::new();
            for b in &branches {
                let mut m = Map::new();
                m.insert("key".into(), Value::String(b.key.clone()));
                m.insert("value".into(), Value::String(b.value.clone()));
                let reply_val: Value = serde_json::from_str(&b.reply).unwrap_or(Value::Null);
                m.insert("reply".into(), reply_val);
                if b.key.is_empty() {
                    m.insert("default".into(), Value::Bool(true));
                }
                arr.push(Value::Object(m));
            }
            let mut root = Map::new();
            root.insert("branches".into(), Value::Array(arr));
            return Ok(format!("\u{7}{}", Value::Object(root).to_string()));
        }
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
            let text = self.parse_static_string(env)?;
            let text = self.apply_repeat(text)?;
            return Ok(Value::String(text));
        }        if self.eat_ident("true") {
            return Ok(Value::Bool(true));
        }
        if self.eat_ident("false") {
            return Ok(Value::Bool(false));
        }
        if self.eat_ident("null") { return Ok(Value::Null); }
        if self.eat_ident("undefined") {
            if env.mode != Mode::Design { return Err(self.err("静态 JSON 不支持 undefined，请明确使用 null 或省略字段")); }
            return Ok(Value::Null);
        }
        if self.eat_ident("JSON") {
            self.skip_ws();
            self.expect('.')?;
            self.skip_ws();
            let operation = self.read_ident().ok_or_else(||self.err("需要 JSON 操作"))?;
            if operation != "stringify" && !(operation == "parse" && env.mode == Mode::Tasks) { return Err(self.err("仅支持受限 JSON.parse/stringify")); }
            self.skip_ws();
            self.expect('(')?;
            let inner = self.parse_js_value(env)?;
            self.skip_ws();
            self.expect(')')?;
            return if operation == "stringify" { Ok(Value::String(inner.to_string())) } else {
                serde_json::from_str(inner.as_str().ok_or_else(||self.err("JSON.parse 需要静态文本"))?).map_err(|_|self.err("静态 JSON 文本无效"))
            };
        }
        if self.peek() == Some('{') {
            return self.parse_js_object(env);
        }
        if self.peek() == Some('[') {
            return self.parse_js_array(env);
        }
        if self.peek() == Some('-') || self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
            let raw = self.parse_number()?;
            if env.mode == Mode::Tasks && self.eat('.') {
                let start = self.i;
                while self.peek().is_some_and(|ch| ch.is_ascii_digit()) { self.bump(); }
                return serde_json::from_str(&format!("{raw}.{}", &self.src[start..self.i]))
                    .map_err(|_| self.err("需要有限的十进制小数"));
            }
            let number = raw.parse::<i64>().map_err(|_| self.err("期望数字"))?;
            return Ok(Value::from(number));
        }
        if let Some(name) = self.read_ident() {
            if env.mode == Mode::Tasks && env.queue_initials { if let Some(var) = env.route_vars.get(&name) { return self.js_member(var.initial.clone(),env); } }
            if let Some(value) = env.static_values.get(&name) {
                if value.is_object() || value.is_array() { env.used_static_object.set(true); }
                return self.js_member(value.clone(), env);
            }
            if let Some(value) = env.bindings.get(&name) {
                let base = serde_json::from_str::<Value>(value).ok().filter(|value| value.is_array() || value.is_object()).unwrap_or_else(|| Value::String(value.clone()));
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
        loop {
            let mark = self.i;
            self.skip_ws();
            if self.rest().starts_with(".length") {
                self.i += ".length".len();
                value = match value {
                    Value::Array(items) => Value::from(items.len() as i64),
                    Value::String(text) => Value::from(text.encode_utf16().count() as i64),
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
        let mut bytes = 2usize;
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
            self.skip_ws();
            // JSON serialization omits undefined object properties. Do not
            // coerce them to null or extend this to arrays or task arguments.
            if env.response_literal && self.eat_ident("undefined") {
                map.remove(&key);
            } else {
                let value = self.parse_or_value(env)?;
                bytes += serde_json::to_string(&key).unwrap_or_default().len() + value.to_string().len() + 2;
                if bytes > STATIC_VALUE_BYTES { return Err(self.err("静态对象展开超过 1 MiB")); }
                map.insert(key, value);
            }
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
        let mut bytes = 2usize;
        loop {
            self.skip_ws();
            if self.eat(']') {
                break;
            }
            let value = self.parse_or_value(env)?;
            bytes += value.to_string().len() + 1;
            if bytes > STATIC_VALUE_BYTES { return Err(self.err("静态数组展开超过 1 MiB")); }
            items.push(value);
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
                value.push('$');
                value.push('{');
                self.bump();
                let mut depth = 1;
                while depth > 0 && self.i < self.end {
                    let inner = self.bump().ok_or_else(|| self.err("字符串没有结束"))?;
                    value.push(inner);
                    if inner == '{' {
                        depth += 1;
                    } else if inner == '}' {
                        depth -= 1;
                    }
                }
                continue;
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
            if env.mode == Mode::Proposal && !modifier.is_empty() {
                return Err(self.err("自动化草案不允许 skip/only"));
            }
            match ident.as_str() {
                "let" | "var" | "function" if env.mode == Mode::Proposal => {
                    return Err(self.err("自动化草案只允许静态 const 与直接命令链"));
                }
                "const" | "let" | "var" => {
                    let _ = self.parse_binding(env)?;
                }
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
        .parse_items(&mut child, &mut env.clone())?;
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
        let commands = parse_commands(self.src, start, end, &mut env.clone())?;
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

    fn parse_binding(&mut self, env: &mut Env) -> Result<Vec<Vec<Call>>, String> {
        let mut spawned = Vec::new();
        loop {
            self.skip_ws();
            let Some(name) = self.read_ident() else {
                if env.mode != Mode::Design { return Err(self.err("不支持解构声明")); }
                self.skip_statement()?;
                return Ok(spawned);
            };
            if env.command_variables.contains_key(&name) { return Err(self.err("不能重定义命令链变量")); }
            self.skip_ws();
            if !self.eat('=') {
                if env.mode == Mode::Proposal { return Err(self.err("const 必须以静态值初始化")); }
                self.skip_statement()?;
                return Ok(spawned);
            }
            self.skip_ws();
            if env.route_vars.contains_key(&name) { return Err(self.err("不能重定义拦截变量")); }
            env.static_values.remove(&name);
            if matches!(self.peek(), Some('{' | '[')) {
                let value = self.parse_js_value(env)?;
                env.bindings.remove(&name);
                env.static_values.insert(name, value);
            } else if self.at_string() {
                let value = self.parse_static_string(env)?;
                let value = self.apply_repeat(value)?;
                env.static_values.insert(name.clone(), Value::String(value.clone()));
                env.bindings.insert(name, value);
            } else if self.peek() == Some('-') || self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
                let value = self.parse_number()?;
                env.static_values.insert(name.clone(), serde_json::from_str(&value).map_err(|_| self.err("期望数字"))?);
                env.bindings.insert(name, value);
            } else if self.rest().starts_with("true") || self.rest().starts_with("false") || self.rest().starts_with("null") || self.rest().starts_with("undefined") {
                let value = self.parse_js_value(env)?;
                env.bindings.insert(name.clone(), value.to_string());
                env.static_values.insert(name, value);
            } else if self.peek() == Some('(') && self.looks_like_arrow() {
                if env.mode == Mode::Proposal { return Err(self.err("自动化草案不支持函数初始化器")); }
                if let Some(factory) = self.parse_factory(env.mode == Mode::Tasks)? {
                    env.factories.insert(name, factory);
                } else {
                    self.skip_expression()?;
                }
            } else {
                let mark = self.i;
                if let Some(rhs) = self.read_ident() {
                    self.skip_ws();
                    if env.command_variables.contains_key(&rhs) { return Err(self.err("命令链变量仅支持直接继续调用，不支持复制或传值")); }
                    if rhs == "encodeURIComponent" && self.peek() == Some('(') {
                        if name == rhs { return Err(self.err("不支持被遮蔽的 encodeURIComponent")); }
                        let value = self.parse_encode_component(env)?;
                        env.static_values.insert(name.clone(), Value::String(value.clone()));
                        env.bindings.insert(name, value);
                    } else if self.peek() == Some('(') && env.functions.contains_key(&rhs) {
                        spawned.extend(self.finish_invocation(&rhs, env)?);
                        if let Some(var) = env.helper_result.borrow_mut().take() {
                            env.route_vars.insert(name, var);
                        }
                    } else if rhs == "JSON" && env.mode == Mode::Tasks {
                        self.i = mark;
                        let mut queue_env = env.clone();
                        for (key, var) in &env.route_vars { queue_env.static_values.insert(key.clone(), var.initial.clone()); }
                        let value = self.parse_js_value(&queue_env)?;
                        env.static_values.insert(name, value);
                    } else if rhs == "new" {
                        if env.mode != Mode::Design { return Err(self.err("不支持构造函数初始化器")); }
                        env.unsupported_static_js.borrow_mut().get_or_insert_with(|| self.err("命名静态对象不支持构造函数初始化器"));
                        self.skip_ws();
                        let _ = self.read_ident();
                        self.skip_ws();
                        if self.peek() == Some('(') {
                            let _ = self.capture_balanced('(', ')')?;
                        }
                    } else if self.peek() == Some('(') || self.peek() == Some('.') {
                        if env.mode != Mode::Design { return Err(self.err(&format!("不支持动态初始化器 {rhs}，请使用独立静态命令链"))); }
                        env.unsupported_static_js.borrow_mut().get_or_insert_with(|| self.err("命名静态对象不支持动态声明初始化器"));
                        self.i = mark;
                        self.skip_expression()?;
                    } else {
                        if let Some(var) = env.route_vars.get(&rhs).filter(|v| !v.capture) {
                            let value = var.initial.clone();
                            env.bindings.insert(name.clone(), value.to_string());
                            env.static_values.insert(name, value);
                        } else if let Some(value) = env.static_values.get(&rhs).cloned() {
                            env.bindings.insert(name.clone(), value.as_str().map(str::to_string).unwrap_or_else(|| value.to_string()));
                            env.static_values.insert(name, value);
                        } else {
                            let value = self.ident_value(env, &rhs)?;
                            env.bindings.insert(name, value);
                        }
                    }
                } else {
                    if env.mode == Mode::Proposal { return Err(self.err("不支持动态声明初始化器")); }
                    env.unsupported_static_js.borrow_mut().get_or_insert_with(|| self.err("命名静态对象不支持动态声明初始化器"));
                    self.skip_expression()?;
                    self.finish_binding();
                    return Ok(spawned);
                }
            }
            self.skip_ws();
            if self.eat(',') {
                continue;
            }
            self.finish_binding();
            return Ok(spawned);
        }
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

    fn parse_factory(&mut self, strict: bool) -> Result<Option<Factory>, String> {
        let mark = self.i;
        let params = self.parse_params(strict)?;
        let mut defaults = HashMap::new();
        self.skip_ws();
        if !self.rest().starts_with("=>") {
            self.i = mark;
            return Ok(None);
        }
        self.i += 2;
        self.skip_ws();
        let array = strict && self.peek() == Some('[');
        if !array && self.peek() != Some('(') {
            self.i = mark;
            return Ok(None);
        }
        self.bump();
        self.skip_ws();
        if array && self.peek() != Some('{') { self.i = mark; return Ok(None); }
        let (start, end) = self.capture_balanced('{', '}')?;
        self.skip_ws();
        if self.peek() == Some(if array { ']' } else { ')' }) {
            self.bump();
        } else {
            self.i = mark;
            return Ok(None);
        }
        let body = &self.src[start..end];
        let fields = parse_object_fields(body, strict)?;
        let names: Vec<String> = params.iter().map(|param| param.name.clone()).collect();
        if strict {
            if names.iter().enumerate().any(|(i,name)| callback::invalid_name(name) || names[..i].contains(name)) {
                return Err(self.err("工厂参数不能重复或使用保留字"));
            }
            for param in &params {
                if let Some(text) = &param.default {
                    let value = if param.quoted { Value::String(text.clone()) } else {
                        serde_json::from_str(text).map_err(|_|self.err("工厂默认值需要静态标量"))?
                    };
                    defaults.insert(param.name.clone(), value);
                }
            }
        }
        Ok(Some(Factory { params: names, fields, array, defaults }))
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
        if env.command_variables.contains_key(&name) { return Err(self.err("不能重定义命令链变量")); }
        self.skip_ws();
        let params = self.parse_params(false)?;
        self.skip_ws();
        let (start, end) = self.capture_balanced('{', '}')?;
        env.functions.insert(name, Function { params, start, end, static_values: env.static_values.clone() });
        Ok(())
    }

    fn parse_params(&mut self, strict: bool) -> Result<Vec<Param>, String> {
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
            let mut quoted = false;
            let default = if self.eat('=') {
                self.skip_ws();
                quoted = self.at_string();
                Some(if strict && quoted { self.parse_quoted_static()? } else { self.parse_literal()? })
            } else {
                None
            };
            params.push(Param { name, default, quoted });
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
        if self.peek().is_some_and(is_ident_start)
            && !self.rest().starts_with("function")
            && !self.rest().starts_with("async")
        {
            let name = self.read_ident().ok_or_else(|| self.err("期望函数名"))?;
            self.skip_ws();
            let args = if self.peek() == Some('(') {
                self.expect('(')?;
                let parsed = self.parse_args(env, None)?;
                self.skip_ws();
                self.expect(')')?;
                parsed.args
            } else {
                Vec::new()
            };
            self.skip_ws();
            self.expect(')')?;
            self.skip_ws();
            let _ = self.eat(';');
            let function = env
                .functions
                .get(&name)
                .cloned()
                .ok_or_else(|| self.err(&format!("不支持的语句 {name}")))?;
            let mut local = env.clone();
            for (name, value) in &local.static_values { if value.is_object() { local.bindings.remove(name); } }
            local.static_values = function.static_values.clone();
            for (index, param) in function.params.iter().enumerate() {
                let value = args.get(index).cloned().unwrap_or_default();
                local.static_values.remove(&param.name);
                local.bindings.insert(param.name.clone(), value);
            }
            let commands = parse_commands(self.src, function.start, function.end, &mut local)?;
            match kind {
                "before" => ctx.before.extend(commands),
                "beforeEach" => ctx.before_each.extend(commands),
                "afterEach" => ctx.after_each.extend(commands),
                _ => ctx.after.extend(commands),
            }
            return Ok(());
        }
        let (start, end) = self.callback_span()?;
        self.skip_ws();
        self.expect(')')?;
        self.skip_ws();
        let _ = self.eat(';');
        let commands = parse_commands(self.src, start, end, &mut env.clone())?;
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
    parse_commands_with_return(src, start, end, env).map(|(chains, _)| chains)
}

fn parse_commands_with_return(
    src: &str,
    start: usize,
    end: usize,
    env: &mut Env,
) -> Result<(Vec<Vec<Call>>, bool), String> {
    env.route_vars.clear();
    env.command_variables.clear();
    parse_command_block(src,start,end,env)
}

fn parse_command_block(src: &str,start:usize,end:usize,env:&mut Env)->Result<(Vec<Vec<Call>>,bool),String>{
    let mut cursor = Cursor { src, i: start, end };
    let mut chains = Vec::new();
    let mut returns_chain = false;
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
            "let" | "var" | "function" if env.mode == Mode::Proposal => {
                return Err(cursor.err("自动化草案只允许静态 const 与直接命令链"));
            }
            "const" if env.mode == Mode::Tasks && cursor.starts_command_variable() => {
                chains.push(cursor.command_variable(env)?);
            },
            "let" | "const" if env.mode == Mode::Tasks && cursor.starts_route_variable(&ident) => {
                let prior:std::collections::HashSet<_>=env.route_vars.keys().cloned().collect();
                cursor.route_variable(env,&ident)?;
                if env.route_vars.keys().any(|name|!prior.contains(name)) { chain_variables::seal(env); }
                for (name,var) in &env.route_vars {if !prior.contains(name){chains.push(vec![plain_call("initState",vec![var.slot.to_string(),var.initial.to_string()])])}}
            },
            "const" | "let" | "var" => {
                let spawned=cursor.parse_binding(env)?;
                if !spawned.is_empty() { chain_variables::seal(env); }
                chains.extend(spawned);
            },
            "function" => cursor.parse_function(env)?,
            "return" => {
                chain_variables::seal(env);
                let after_return = cursor.i;
                cursor.skip_ws();
                let mut helper = cursor.clone();
                let helper = if env.mode == Mode::Tasks {
                    helper.read_ident().filter(|name| env.functions.contains_key(name))
                } else { None };
                if cursor.rest().starts_with("cy.") || helper.is_some() {
                    if env.mode != Mode::Design && cursor.src[after_return..cursor.i].contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
                        return Err(cursor.err("返回的 cy 命令链必须和 return 同行"));
                    }
                    if let Some(name) = helper {
                        cursor.read_ident();
                        chains.extend(cursor.finish_invocation_returning(&name, env, true)?);
                    } else { chains.extend(cursor.parse_invocation(env)?); }
                    returns_chain = true;
                    cursor.skip_ws();
                    cursor.eat(';');
                    cursor.skip_ws();
                    if env.mode != Mode::Design && cursor.i < cursor.end {
                        return Err(cursor.err("不支持 return 后的语句"));
                    }
                } else if env.mode == Mode::Tasks && !cursor.src[after_return..cursor.i].contains(['\n','\r','\u{2028}','\u{2029}']) {
                    let name = cursor.read_ident().ok_or_else(||cursor.err("仅支持返回已声明的采集变量"))?;
                    let value = env.route_vars.get(&name).filter(|v|v.bound.get()).cloned().ok_or_else(||cursor.err("仅支持返回已绑定的采集变量"))?;
                    cursor.skip_ws(); cursor.eat(';'); cursor.skip_ws();
                    if cursor.i != cursor.end { return Err(cursor.err("不支持 return 后的语句")); }
                    *env.helper_result.borrow_mut() = Some(value);
                } else {
                    if env.mode != Mode::Design { return Err(cursor.err("不支持返回动态 JavaScript 表达式")); }
                    env.unsupported_static_js.borrow_mut().get_or_insert_with(|| cursor.err("命名静态对象不支持返回 JavaScript 表达式"));
                    cursor.skip_statement()?;
                }
            }
            "for" if env.mode == Mode::Tasks => {
                cursor.route_tokens(&["(", "const"])?;
                let name = cursor.read_ident().ok_or_else(||cursor.err("静态循环需要变量名"))?;
                if callback::invalid_name(&name) || env.static_values.contains_key(&name) || env.route_vars.contains_key(&name) || env.command_variables.contains_key(&name) { return Err(cursor.err("循环变量不能遮蔽声明")); }
                cursor.route_tokens(&["of"])?;
                let values = cursor.parse_js_value(env)?;
                let values = values.as_array().filter(|v|v.len()<=64).ok_or_else(||cursor.err("静态循环最多 64 项"))?;
                cursor.route_tokens(&[")"])?;
                let (body_start, body_end) = cursor.capture_balanced('{','}')?;
                if env.nested >= 6 { return Err(cursor.err("循环展开最多 6 层")); }
                for value in values {
                    if value.is_array() || value.is_object() { return Err(cursor.err("循环项需要静态标量")); }
                    let mut local = env.clone(); local.nested += 1;
                    // Outer chain references cannot be captured by an unrolled block.
                    local.command_variables.clear();
                    local.static_values.insert(name.clone(), value.clone());
                    local.bindings.insert(name.clone(), value.as_str().map(str::to_owned).unwrap_or_else(||value.to_string()));
                    chains.extend(parse_command_block(src,body_start,body_end,&mut local)?.0);
                    if chains.iter().map(Vec::len).sum::<usize>() > 4096 { return Err(cursor.err("静态循环展开超过 4096 条命令")); }
                }
                if !values.is_empty() { chain_variables::seal(env); }
            }
            "cy" => { chain_variables::seal(env); chains.push(cursor.parse_chain(env)?); },
            _ if env.mode==Mode::Tasks && env.command_variables.contains_key(&ident) => {
                let tail=cursor.continue_command_variable(&ident,env)?;
                chains.last_mut().ok_or_else(||cursor.err("命令链变量缺少连续的初始化链"))?.extend(tail);
            },
            _ if env.mode==Mode::Tasks && env.command_params.contains_key(&ident) => {
                chain_variables::seal(env);
                let (prefix,used)=&env.command_params[&ident];if used.replace(true){return Err(cursor.err("命令参数只能使用一次"))}chains.push(cursor.parse_chain_from(env,prefix.clone())?);
            },
            _ => {
                chain_variables::seal(env);
                if !env.functions.contains_key(&ident) {
                    if env.mode != Mode::Design { return Err(cursor.err(&format!("不支持的语句 {ident}"))); }
                    env.unsupported_static_js.borrow_mut().get_or_insert_with(|| cursor.err("命名静态对象只支持声明和命令参数，不支持修改或其他 JavaScript 语句"));
                }
                if !env.functions.contains_key(&ident) && cursor.peek() == Some('.') {
                    cursor.skip_statement()?;
                } else {
                    chains.extend(cursor.finish_invocation(&ident, env)?);
                }
            }
        }
    }
    // Unused objects in historical designs do not change legacy callback handling.
    if env.used_static_object.get() {
        if let Some(error) = env.unsupported_static_js.borrow().as_ref() { return Err(error.clone()); }
    }
    Ok((chains, returns_chain))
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
        self.finish_invocation_returning(name, env, false)
    }

    fn finish_invocation_returning(&mut self, name: &str, env: &Env, require_return: bool) -> Result<Vec<Vec<Call>>, String> {
        self.skip_ws();
        if self.peek() != Some('(') {
            if require_return { return Err(self.err("return 必须调用已声明的命令链辅助函数")); }
            self.skip_statement()?;
            return Ok(Vec::new());
        }
        if !env.functions.contains_key(name) {
            if self.peek() == Some('(') {
                let _ = self.capture_balanced('(', ')')?;
            }
            self.skip_ws();
            if self.peek() == Some('{') {
                let _ = self.capture_balanced('{', '}')?;
            }
            self.skip_ws();
            let _ = self.eat(';');
            return Ok(Vec::new());
        }
        self.expect('(')?;
        let mut leading = Vec::new();
        let mut callback_args = HashMap::new();let mut chain_args = HashMap::new();let mut typed_args=HashMap::new();
        let mut args = Vec::new();
        loop {
            self.skip_ws();
            if self.peek() == Some(')') {
                break;
            }
            if !args.is_empty() || !leading.is_empty() {
                self.expect(',')?;
                self.skip_ws();
                if self.peek() == Some(')') {
                    break;
                }
            }
            let mark = self.i;
            if env.mode==Mode::Tasks {
                let mut probe=self.clone();
                if let Ok(callback)=probe.plan_callback_arg(env){callback_args.insert(args.len(),callback);args.push(String::new());*self=probe;continue;}
            }
            if let Some(nested) = self.read_ident() {
                self.skip_ws();
                if self.peek() == Some('(') && env.functions.contains_key(&nested) {
                    let commands=self.finish_invocation(&nested, env)?;
                    if env.mode==Mode::Tasks {
                        if commands.len()!=1{return Err(self.err("命令参数必须返回单条静态命令链"))}
                        chain_args.insert(args.len(),commands.into_iter().next().unwrap());
                    }else{leading.extend(commands);}
                    args.push(String::new());
                    continue;
                }
                self.i = mark;
            }
            let mut typed=self.clone();let value=typed.parse_js_value(env).ok();
            let arg = self.parse_arg(env)?;
            if arg != SKIP_ARG {
                if typed.i==self.i {if let Some(v)=value{typed_args.insert(args.len(),v);}}
                args.push(arg);
            }
        }
        self.skip_ws();
        self.expect(')')?;
        let function = env
            .functions
            .get(name)
            .cloned()
            .ok_or_else(|| self.err(&format!("不支持的语句 {name}")))?;
        let mut local = env.clone();
        if env.mode==Mode::Tasks {if local.nested>=6{return Err(self.err("辅助函数展开超过 6 层"))}local.nested+=1;}
        for (name, value) in &local.static_values { if value.is_object() { local.bindings.remove(name); } }
        local.static_values = function.static_values.clone();
        for (index,param) in function.params.iter().enumerate(){
            if let Some(callback)=callback_args.remove(&index){local.plan_callbacks.insert(param.name.clone(),callback);}
            if let Some(chain)=chain_args.remove(&index){local.command_params.insert(param.name.clone(),(chain,Rc::new(Cell::new(false))));}
        }
        for (index, param) in function.params.iter().enumerate() {
            let value = args
                .get(index)
                .cloned()
                .or_else(|| param.default.clone())
                .unwrap_or_default();
            local.static_values.remove(&param.name);
            local.bindings.insert(param.name.clone(), value);
            if env.mode==Mode::Tasks {if let Some(value)=typed_args.remove(&index){local.static_values.insert(param.name.clone(),value);}}
        }
        local.helper_result = Default::default();
        let (mut body, returns_chain) = parse_commands_with_return(self.src, function.start, function.end, &mut local)?;
        *env.helper_result.borrow_mut() = local.helper_result.borrow().clone();
        if require_return && !returns_chain { return Err(self.err("返回的辅助函数必须显式返回 cy 命令链")); }
        if env.mode==Mode::Tasks {
            for param in &function.params{if let Some((_,used))=local.command_params.get(&param.name){if !used.get()||body.len()!=1{return Err(self.err("命令参数必须在辅助函数的唯一命令链中使用一次"))}}}
        }
        if !leading.is_empty() {
            let mut merged = leading;
            merged.append(&mut body);
            body = merged;
        }
        self.skip_ws();
        if self.peek() == Some('.') {
            if env.mode != Mode::Design && !returns_chain {
                return Err(self.err("继续链式调用的辅助函数必须显式返回 cy 命令链"));
            }
            let prefix = body.pop().unwrap_or_default();
            body.push(self.parse_chain_from(env, prefix)?);
        }
        self.skip_ws();
        let _ = self.eat(';');
        Ok(body)
    }

    fn parse_chain(&mut self, env: &Env) -> Result<Vec<Call>, String> {
        self.parse_chain_from(env, Vec::new())
    }

    // The enclosing callback needs the line break to separate statements.
    fn continues_chain(&self) -> bool {
        let mut next = self.clone();
        next.skip_ws();
        next.peek() == Some('.')
    }

    fn parse_chain_from(&mut self, env: &Env, mut calls: Vec<Call>) -> Result<Vec<Call>, String> {
        let mut window = false;
        loop {
            self.skip_ws();
            self.expect('.')?;
            self.skip_ws();
            let site = self.clone();
            let method = self.read_ident().ok_or_else(|| self.err("期望命令名"))?;
            if method == "task" && env.mode == Mode::Run {
                return Err(self.err(TASK_REQUIRES_NODE));
            }
            self.skip_ws();
            if method == "on" && env.mode == Mode::Tasks {
                if !calls.is_empty() { return Err(self.err("异常策略需要从 cy 开始")); }
                calls.push(self.ignore_page_exception(env)?);
                if self.continues_chain() { return Err(self.err("异常策略不支持后续链式命令")); }
                break;
            }
            if method == "task" && env.mode == Mode::Tasks {
                if !calls.is_empty() { return Err(self.err("task 需要从 cy 开始")); }
                calls.push(self.static_task(env)?);
                if self.continues_chain() { continue; }
                break;
            }
            if method == "then" && matches!(env.mode, Mode::Tasks | Mode::Run) {
                let (start, end) = self.clone().capture_balanced('(', ')')?;
                let queued = self.queue_site(start, end, env.mode == Mode::Tasks)?;
                if let (Mode::Run, Some(site)) = (env.mode, &queued) {
                    return Err(site.err(TASK_REQUIRES_NODE));
                }
                let element = calls.last().is_some_and(|prev| match prev.method.as_str() {
                    "get" => !prev.args[0].starts_with('@'),
                    "contains" | "find" | "first" | "last" | "eq" | "filter" | "children" | "closest" => true,
                    _ => false,
                });
                let returned_json = calls.last().is_some_and(|prev| matches!(prev.task_input.as_deref(),
                    Some(TaskInput::Plan(p)) if plan::returns_value(p)));
                if env.mode == Mode::Tasks && (queued.is_some() || (element && !self.empty_arrow()) || self.empty_arrow() || returned_json || calls.last().is_some_and(|p| matches!(p.method.as_str(),"getCookie"|"invoke"))) {
                    let kind = if window && calls.is_empty() { "windowTask" }
                        else if calls.is_empty() || self.empty_arrow() { "countTask" }
                        else if calls.last().is_some_and(|prev| prev.method == "getCookie") { "cookieTask" }
                        else if calls.last().is_some_and(|prev| matches!(prev.method.as_str(), "location" | "url" | "title")) { "pageTask" }
                        else if calls.last().is_some_and(|prev| (matches!(prev.method.as_str(), "task" | "wrap" | "fixture" | "its" | "invoke") || matches!(prev.task_input.as_deref(), Some(TaskInput::Plan(p)) if plan::returns_value(p)))) { "dataTask" }
                        else { "domTask" };
                    if kind == "windowTask" {
                        let mut storage = self.clone();
                        if let Ok(call) = storage.window_storage(env) { *self = storage; calls.push(call); if self.continues_chain() { return Err(self.err("window 存储操作后不支持链式命令")); } break; }
                    }
                    calls.extend(self.then_queue(kind, env)?);
                    window = false;
                    if self.continues_chain() { continue; }
                    break;
                }
                if env.mode == Mode::Tasks && calls.is_empty() && !env.route_vars.is_empty() && self.empty_arrow() {
                    calls.push(self.assertion_callback("routeCheck", env)?);
                    if self.continues_chain() { return Err(self.err("拦截变量断言后不支持链式命令")); }
                    break;
                }
                if window && env.mode == Mode::Tasks {
                    let mut storage = self.clone();
                    if let Ok(call) = storage.window_storage(env) {
                        *self = storage;
                        calls.push(call);
                        if self.continues_chain() { return Err(self.err("window 存储操作后不支持链式命令")); }
                        break;
                    }
                    let mut normal = self.clone();
                    let mut check = match normal.assertion_callback("windowCheck", env) {
                        Ok(check) => { *self = normal; check },
                        Err(original) => {
                            let mut plan = self.clone();
                            match plan.v5_then("windowTask", env) {
                                Ok(new) => { *self = plan; calls.extend(new); if self.continues_chain() { continue; } break; },
                                Err(_) => return Err(original),
                            }
                        }
                    };
                    if check.task_input.is_some() {
                        calls.push(check);
                        if self.continues_chain() { return Err(self.err("window 断言块不支持后续链式命令")); }
                        break;
                    }
                    check.method = "then".into();
                    let Some((CallbackRead::Path(first), _)) = check.checks.first() else {
                        return Err(self.err("window 只支持同一个 location 字段的断言"));
                    };
                    let field = first.strip_prefix("location.").ok_or_else(|| self.err("window 只支持 location 字段"))?.to_owned();
                    if check.checks.iter().any(|(path, _)| !matches!(path, CallbackRead::Path(p) if p == first)) {
                        return Err(self.err("window 断言必须使用同一个 location 字段"));
                    }
                    for (path, _) in &mut check.checks { *path = CallbackRead::Path(String::new()); }
                    calls.push(plain_call("location", vec![field]));
                    calls.push(check);
                    if self.continues_chain() { return Err(self.err("window 断言块不支持后续链式命令")); }
                    break;
                }
            }
            let callback = matches!(method.as_str(), "should" | "and") && self.starts_callback();
            let mut strict = self.clone();
            let parsed = if callback || method == "then" {
                Some(strict.assertion_callback(&method, env))
            } else { None };
            // Keep historical window/cookie/parseInt conversions separate. Never
            // fall back to partial extraction for new value or exchange callbacks.
            let legacy = matches!(env.mode, Mode::Design | Mode::Run) && method == "then" && match calls.last() {
                None => true,
                Some(prev) if prev.method == "getCookie" => true,
                Some(prev) if prev.method == "invoke" && parsed.as_ref().is_some_and(Result::is_err) => {
                    let (start, end) = self.clone().capture_balanced('(', ')')?;
                    self.src[start..end].contains("parseInt(")
                }
                _ => false,
            };
            if let Some(parsed) = parsed.filter(|result| !legacy && (result.is_ok() || env.mode != Mode::Design)) {
                calls.push(parsed?);
                *self = strict;
                if self.continues_chain() { continue; }
                break;
            }
            if matches!(method.as_str(), "then" | "window" | "task" | "on") {
                if env.mode == Mode::Proposal || (matches!(env.mode, Mode::Run | Mode::Tasks) && method == "on") {
                    return Err(self.err(&format!("不支持的命令 {method}，请使用静态命令链")));
                }
                if env.mode != Mode::Tasks {
                    env.unsupported_static_js.borrow_mut().get_or_insert_with(|| self.err("命名静态对象不支持 JavaScript 回调或 window/task/on 命令；请使用静态命令链"));
                }
            }
            if method == "then" {
                let (start, end) = self.capture_balanced('(', ')')?;
                let body = &self.src[start..end];
                let lowered = sync_from_then(body);
                if matches!(env.mode, Mode::Run | Mode::Tasks) {
                    let assertions = lowered.iter().filter(|c| c.method == "should").count();
                    let cookies = lowered.iter().filter(|c| c.method == "setCookie").count();
                    if lowered.is_empty() || body.matches("expect(").count() > assertions || body.matches("cy.").count() > cookies {
                        return Err(self.err("无法执行此 then 回调，请改为静态命令或断言"));
                    }
                }
                calls.extend(lowered);
            } else if matches!(method.as_str(), "window" | "task" | "on") {
                window = method == "window";
                if env.mode == Mode::Tasks && !calls.is_empty() { return Err(self.err("window 需要从 cy 开始")); }
                let (start, end) = self.capture_balanced('(', ')')?;
                self.skip_ws();
                if matches!(env.mode, Mode::Run | Mode::Tasks) && (!self.src[start..end].trim().is_empty() || !self.rest().starts_with(".then(")) {
                    return Err(self.err("window 仅兼容可转换为静态步骤的旧 then 回调"));
                }
            } else {
                self.expect('(')?;
                let parsed = self.parse_args(env, Some(&method))?;
                self.skip_ws();
                self.expect(')')?;
                crate::runner_api::check_arity(&method, parsed.args.len(), env.mode == Mode::Design)
                    .map_err(|message| self.err(&message))?;
                // Trusted disk compatibility: a length comparison retains the
                // element subject. Lower to a retryable read, never its('length')
                // (which would incorrectly change subsequent chain semantics).
                if env.mode == Mode::Tasks && matches!(method.as_str(), "should" | "and") {
                    let comparison = match parsed.args.first().map(String::as_str) {
                        Some("have.length.greaterThan" | "have.length.above") => Some("be.greaterThan"),
                        Some("have.length.lessThan" | "have.length.below") => Some("be.lessThan"),
                        _ => None,
                    };
                    if let Some(comparison) = comparison {
                        if parsed.args.len()!=2 || !parsed.expected_scalar.as_ref().is_some_and(Value::is_i64) {
                            return Err(site.err("元素长度区间断言需要一个整数"));
                        }
                        let mut check=plain_call("should",vec![comparison.into(),parsed.args[1].clone()]);
                        check.line=Some(site.line());check.expected_scalar=parsed.expected_scalar;
                        let mut call=plain_call(&method,Vec::new());call.line=Some(site.line());
                        call.timeout_ms=parsed.timeout_ms;
                        call.checks.push((CallbackRead::Dom{queries:Vec::new(),field:CallbackField::Length},check));
                        calls.push(call);
                        if !self.continues_chain(){break;}
                        continue;
                    }
                }
                calls.push(Call {
                    line: (method == "visit" || !env.command_variables.is_empty()).then(|| site.line()),
                    method,
                    chain_start: false,
                    args: parsed.args,
                    timeout_ms: parsed.timeout_ms,
                    force: parsed.force,
                    expected_scalar: parsed.expected_scalar,
                    expected_dom: None,
                    route: parsed.route,
                    checks: Vec::new(),
                    task_input: None,
                });
            }
            if !self.continues_chain() { break; }
        }
        Ok(calls)
    }

    fn parse_args(&mut self, env: &Env, method: Option<&str>) -> Result<ParsedArgs, String> {
        let mut parsed = ParsedArgs {
            route: Vec::new(),
            args: Vec::new(),
            timeout_ms: None,
            force: false,
            expected_scalar: None,
        };
        let mut has_options = false;
        loop {
            self.skip_ws();
            if self.peek() == Some(')') {
                break;
            }
            if !parsed.args.is_empty() || has_options {
                self.expect(',')?;
                self.skip_ws();
                if self.peek() == Some(')') {
                    break;
                }
                if has_options { return Err(self.err("命令选项必须放在最后")); }
            }
            if env.mode == Mode::Proposal && matches!(self.peek(), Some('(' | '/')) {
                return Err(self.err("自动化草案仅支持静态参数，正则请使用 match 字符串"));
            }
            if env.mode == Mode::Tasks && method == Some("intercept") && parsed.args.len() == 2
                && self.starts_route_callback() {
                let (response, binding) = self.task_route(env)?;
                if let Some(response) = response { parsed.args.push(response); }
                parsed.route = binding;
                self.skip_ws();
                if self.eat(',') { self.skip_ws(); }
                if self.peek() != Some(')') { return Err(self.err("拦截回调必须是最后一个参数")); }
                continue;
            }
            if method == Some("wrap") && parsed.args.is_empty() {
                let value = self.parse_js_value(env)?.to_string();
                if value.len() > STATIC_VALUE_BYTES || value.contains("${") {
                    return Err(self.err("wrap 仅支持不超过 1 MiB 的静态值"));
                }
                parsed.args.push(value);
                continue;
            }
            let mut probe = self.clone();
            let named = probe.read_ident().and_then(|name| env.static_values.get(&name));
            if let Some(method) = method.filter(|_| self.peek() == Some('{') || named.is_some_and(Value::is_object)) {
                let value = if let Some(value) = named {
                    env.used_static_object.set(true);
                    self.i = probe.i;
                    value.clone()
                } else if env.mode == Mode::Tasks && method == "intercept" && parsed.args.len() == 2 {
                    self.parse_js_value(&Env { response_literal: true, ..env.clone() })?
                } else { self.parse_js_value(env)? };
                if method == "intercept" && parsed.args.len() == 2 {
                    parsed.args.push(value.to_string());
                } else {
                    if env.mode != Mode::Design {
                        crate::runner_api::check_options(method, &value).map_err(|e| self.err(&e))?;
                    }
                    parsed.timeout_ms = value.get("timeout").and_then(Value::as_u64);
                    parsed.force = value.get("force").and_then(Value::as_bool).unwrap_or(false);
                    has_options = true;
                }
                continue;
            }
            if env.mode == Mode::Proposal && (self.peek() == Some('[') || named.is_some_and(Value::is_array)) {
                return Err(self.err("命令位置参数不支持数组"));
            }
            if env.mode == Mode::Proposal && method == Some("intercept") && parsed.args.len() == 2 {
                return Err(self.err("intercept 需要静态响应对象，不能用字符串替代"));
            }
            let start = self.i;
            let arg = self.parse_arg(env)?;
            if matches!(method, Some("should" | "and")) && !parsed.args.is_empty() {
                let raw = self.src[start..self.i].trim();
                parsed.expected_scalar = env.static_values.get(raw).cloned()
                    .or_else(|| serde_json::from_str(raw).ok())
                    .filter(|v| v.is_number() || v.is_boolean() || v.is_null());
            }
            if arg == SKIP_ARG {
                if env.mode != Mode::Design && method.is_some() {
                    return Err(self.err("不支持此命令回调或参数"));
                }
                continue;
            }
            parsed.args.push(arg);
        }
        Ok(parsed)
    }
}

struct ParsedArgs {
    route: Vec<RouteBinding>,
    args: Vec<String>,
    timeout_ms: Option<u64>,
    force: bool,
    expected_scalar: Option<Value>,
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
            mode: Mode::Design,
            nested: 0,
            plan_callbacks: Default::default(), command_params: Default::default(), command_variables: Default::default(),
        queue_initials: true, response_literal: false, helper_result: Default::default(), state_sequence: Default::default(),
            route_vars: HashMap::new(),
            bindings: HashMap::new(),
            static_values: HashMap::new(),
            used_static_object: Rc::new(Cell::new(false)),
            unsupported_static_js: Rc::new(RefCell::new(None)),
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
        route: Vec::new(),
        line: None,
        method: method.into(),
        chain_start: false,
        args,
        timeout_ms: None,
        force: false,
        expected_scalar: None,
        expected_dom: None,
        checks: Vec::new(),
        task_input: None,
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

fn includes_text(segment: &str, env: &Env) -> Option<String> {
    let rest = segment.split("includes(").nth(1)?.trim_start();
    if let Some(quoted) = first_quoted(rest) {
        return Some(quoted);
    }
    let name: String = rest.chars().take_while(|ch| is_ident_char(*ch)).collect();
    if name.is_empty() {
        return None;
    }
    env.bindings.get(&name).cloned()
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

/// 拦截函数的条件分支：当 URL 的 query[key] == value 时返回 reply，否则用 default。
/// 形态：`const k = req.query.key; if (String(k) === 'V') { return req.reply(A) } return req.reply(B)`
/// 或直接 `if (String(req.query.key) === 'V') { return req.reply(A) } return req.reply(B)`。
#[derive(Debug, Clone)]
pub(crate) struct CondBranch {
    pub key: String,
    pub value: String,
    pub reply: String,
}

/// 找到 handler body 里第一个顶层 `if`，返回 (条件表达式源码, if块源码, if块之后的源码)。
fn split_if_block(body: &str) -> Option<(String, String, String)> {
    let bytes = body.as_bytes();
    let mut i = 0;
    let if_pos = loop {
        if i >= body.len() {
            return None;
        }
        if body[i..].starts_with("if") {
            let before_ok = i == 0 || !is_ident_char(body[..i].chars().last()?);
            let mut j = i + 2;
            while j < body.len() && (bytes[j] as char).is_whitespace() {
                j += 1;
            }
            if before_ok && j < body.len() && bytes[j] == b'(' {
                break i;
            }
        }
        let ch = body[i..].chars().next()?;
        i += ch.len_utf8();
    };
    let mut c = Cursor {
        src: body,
        i: if_pos,
        end: body.len(),
    };
    c.i += 2; // 跳过 "if"
    c.skip_ws();
    let (cond_start, cond_end) = c.capture_balanced('(', ')').ok()?;
    let cond = body[cond_start..cond_end].trim().to_string();
    c.skip_ws();
    if c.peek() != Some('{') {
        return None;
    }
    let (blk_start, blk_end) = c.capture_balanced('{', '}').ok()?;
    let if_block = body[blk_start..blk_end].to_string();
    let after_if = body[blk_end..].to_string();
    Some((cond, if_block, after_if))
}

/// 解析条件表达式 `String(X) === 'V'`（或 `==`），返回 (queryKey, value)。
/// X 可以是 `req.query.key`，也可以是绑定到它的局部常量。不依赖 Regex。
fn resolve_condition(cond: &str, bindings: &HashMap<String, String>) -> Option<(String, String)> {
    // 找到 `String(` … `)` 包住的表达式
    let sp = cond.find("String(")? + "String(".len();
    let inner_end = cond[sp..].find(')')? + sp;
    let expr = cond[sp..inner_end].trim().to_string();
    // 运算符必须是相等比较（=== / ==），排除 !== / != ：负向守卫不是“命中此分支”的条件
    let after = cond[inner_end + 1..].trim_start();
    let is_equality = after.starts_with("===") || (after.starts_with("==") && !after[2..].starts_with('='));
    if !is_equality {
        return None;
    }
    let value = first_quoted_anywhere(after)?;
    let key = if let Some(rest) = expr.strip_prefix("req.query.") {
        rest.trim().to_string()
    } else {
        bindings.get(&expr)?.clone()
    };
    if key.is_empty() {
        None
    } else {
        Some((key, value))
    }
}

/// 在字符串里找第一个引号串（引号可在任意位置，前面允许 === / == 等）。
fn first_quoted_anywhere(s: &str) -> Option<String> {
    let mut i = 0;
    while i < s.len() {
        let ch = s[i..].chars().next()?;
        if ch == '\'' || ch == '"' {
            let rest = &s[i + 1..];
            let end = rest.find(ch)?;
            return Some(rest[..end].to_string());
        }
        i += ch.len_utf8();
    }
    None
}

/// 收集 handler body 里的 `const/var/let NAME = req.query.KEY` 绑定。手动扫描。
fn query_bindings(body: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let needle = "req.query.";
    let mut search_from = 0;
    while let Some(rel) = body[search_from..].find(needle) {
        let pos = search_from + rel;
        let after_pos = pos + needle.len();
        // KEY = req.query. 之后的标识符
        let key: String = body[after_pos..].chars().take_while(|ch| is_ident_char(*ch)).collect();
        // 往前找 `NAME =`（NAME 是左值标识符），NAME 之前应是 const/let/var
        let before = body[..pos].trim_end();
        let eq_stripped = before.strip_suffix('=').map(str::trim_end).unwrap_or("");
        let name: String = eq_stripped
            .chars()
            .rev()
            .take_while(|ch| is_ident_char(*ch))
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        let kw_part = &eq_stripped[..eq_stripped.len() - name.len()];
        let kw = kw_part.trim_end();
        let is_decl = ["const", "let", "var"].iter().any(|k| kw.ends_with(k));
        if !name.is_empty() && !key.is_empty() && is_decl {
            map.insert(name, key);
        }
        search_from = after_pos;
    }
    map
}

/// 识别条件拦截。只有当：if 块内**确实含 req.reply**，且 if 之后还有默认 reply 时才返回 Some。
/// 否则返回 None，调用方回落到静态单一 reply（保证既有单 reply 用例零风险）。
fn conditional_replies(body: &str, env: &Env) -> Option<Vec<CondBranch>> {
    let (cond, if_block, after_if) = split_if_block(body)?;
    // if 块内必须有 reply，否则这不是条件返回（如 trackEvalSearch 的 if 里是 reqs.push）
    let branch_reply = reply_in(&if_block, env).map(|(_, value)| value)?;
    let (key, value) = resolve_condition(&cond, &query_bindings(body))?;
    // 默认 reply：if 之后的第一份
    let default_reply = reply_in(&after_if, env).map(|(_, value)| value)?;
    Some(vec![
        CondBranch { key, value, reply: branch_reply },
        CondBranch { key: String::new(), value: String::new(), reply: default_reply },
    ])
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
    let mut loose = Loose {
        src: source,
        i: 0,
        end: source.len(),
        env,
        before: 0,
        locals: HashMap::new(),
        resolving: Vec::new(),
    };
    let mut best: Option<(Value, i64)> = None;
    let mut end = 0;
    while loose.i < loose.end {
        if loose.rest().starts_with("//") || loose.rest().starts_with("/*") {
            loose.skip_ws();
            continue;
        }
        if loose.at_string() {
            let _ = loose.read_string();
            continue;
        }
        if loose.rest().starts_with("reply") {
            let after = loose.i + "reply".len();
            let next = source[after..].chars().next();
            if next.is_some_and(|ch| is_ident_char(ch)) {
                loose.i = after;
                continue;
            }
            loose.i = after;
            loose.skip_ws();
            if loose.peek() != Some('(') {
                continue;
            }
            loose.bump();
            loose.before = loose.i;
            let start = loose.i;
            let value = loose.parse_expr();
            if loose.i == start {
                loose.bump();
            }
            loose.skip_ws();
            if loose.peek() == Some(')') {
                loose.bump();
            }
            end = loose.i;
            let score = richness(&value);
            let replace = best.as_ref().map(|(_, prev)| score > *prev).unwrap_or(true);
            if replace {
                best = Some((value, score));
            }
            continue;
        }
        let ch = source[loose.i..].chars().next()?;
        loose.i += ch.len_utf8();
    }
    let (value, _) = best?;
    Some((end, value.to_string()))
}

struct Loose<'a> {
    src: &'a str,
    i: usize,
    end: usize,
    env: &'a Env,
    before: usize,
    locals: HashMap<String, Value>,
    resolving: Vec<String>,
}

impl<'a> Loose<'a> {
    fn rest(&self) -> &str {
        &self.src[self.i..self.end]
    }

    fn peek(&self) -> Option<char> {
        self.rest().chars().next()
    }

    fn bump(&mut self) -> Option<char> {
        let ch = self.peek()?;
        self.i += ch.len_utf8();
        Some(ch)
    }

    fn at_string(&self) -> bool {
        matches!(self.peek(), Some('\'' | '"' | '`'))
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

    fn parse_expr(&mut self) -> Value {
        self.parse_ternary()
    }

    fn parse_ternary(&mut self) -> Value {
        let cond = self.parse_or();
        self.skip_ws();
        if self.peek() != Some('?') || self.rest().starts_with("?.") {
            return cond;
        }
        self.bump();
        let yes = self.parse_ternary();
        self.skip_ws();
        if self.peek() == Some(':') {
            self.bump();
        }
        let no = self.parse_ternary();
        match cond {
            Value::Bool(true) => yes,
            Value::Bool(false) => no,
            _ => richer_value(yes, no),
        }
    }

    fn parse_or(&mut self) -> Value {
        let mut left = self.parse_eq();
        loop {
            self.skip_ws();
            if !self.rest().starts_with("||") {
                break;
            }
            self.i += 2;
            let right = self.parse_eq();
            if falsy(&left) {
                left = right;
            }
        }
        left
    }

    fn parse_eq(&mut self) -> Value {
        let mut left = self.parse_add();
        loop {
            self.skip_ws();
            let op = if self.rest().starts_with("===") || self.rest().starts_with("!==") {
                3
            } else if self.rest().starts_with("==") || self.rest().starts_with("!=") {
                2
            } else {
                break;
            };
            let neg = self.rest().starts_with('!');
            self.i += op;
            let right = self.parse_add();
            left = if left.is_null() || right.is_null() {
                Value::Null
            } else {
                Value::Bool((left == right) != neg)
            };
        }
        left
    }

    fn parse_add(&mut self) -> Value {
        let mut left = self.parse_postfix();
        loop {
            self.skip_ws();
            if self.peek() != Some('+') || self.rest().starts_with("++") {
                break;
            }
            self.bump();
            let right = self.parse_postfix();
            left = add_values(left, right);
        }
        left
    }

    fn parse_postfix(&mut self) -> Value {
        let mut value = self.parse_primary();
        loop {
            self.skip_ws();
            if self.peek() == Some('.') {
                self.bump();
                self.skip_ws();
                let Some(member) = self.read_ident() else {
                    value = Value::Null;
                    break;
                };
                value = member_value(value, &member);
                continue;
            }
            if self.peek() == Some('(') {
                self.consume_args();
                value = Value::Null;
                continue;
            }
            break;
        }
        value
    }

    fn parse_primary(&mut self) -> Value {
        self.skip_ws();
        if self.at_string() {
            return Value::String(self.read_string().unwrap_or_default());
        }
        if self.peek() == Some('-') || self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
            return self.read_number();
        }
        if self.peek() == Some('[') {
            return self.parse_array();
        }
        if self.peek() == Some('{') {
            return self.parse_object();
        }
        if self.peek() == Some('(') {
            self.bump();
            let value = self.parse_expr();
            self.skip_ws();
            if self.peek() == Some(')') {
                self.bump();
            }
            return value;
        }
        let Some(name) = self.read_ident() else {
            return Value::Null;
        };
        if name == "true" {
            return Value::Bool(true);
        }
        if name == "false" {
            return Value::Bool(false);
        }
        if name == "null" || name == "undefined" {
            return Value::Null;
        }
        self.skip_ws();
        if name == "Array" && self.rest().starts_with(".from") {
            return self.parse_array_from();
        }
        if name == "String" && self.peek() == Some('(') {
            let inner = self.one_call_arg();
            return if inner.is_null() {
                Value::Null
            } else {
                Value::String(show_value(&inner))
            };
        }
        if let Some(factory) = self.env.factories.get(&name).cloned() {
            if self.peek() == Some('(') {
                return self.apply_factory(&factory);
            }
        }
        if self.peek() == Some('(') {
            self.consume_args();
            return Value::Null;
        }
        self.lookup(&name)
    }

    fn parse_array_from(&mut self) -> Value {
        self.i += ".from".len();
        self.skip_ws();
        if self.peek() != Some('(') {
            return Value::Array(Vec::new());
        }
        self.bump();
        let spec = self.parse_expr();
        self.skip_ws();
        if self.peek() == Some(',') {
            self.bump();
        }
        self.skip_ws();
        let params = if self.peek() == Some('(') {
            self.read_param_names()
        } else {
            Vec::new()
        };
        self.skip_ws();
        if self.rest().starts_with("=>") {
            self.i += 2;
        }
        let length = length_hint(&spec).clamp(0, 40);
        let expr_at = self.i;
        let saved_end = self.end;
        if let Some(index_name) = params.get(1).cloned() {
            self.locals.insert(index_name, Value::from(0));
        }
        let _ = self.parse_expr();
        let expr_end = self.i;
        self.end = saved_end;
        let mut items = Vec::new();
        for index in 0..length {
            if let Some(index_name) = params.get(1) {
                self.locals.insert(index_name.clone(), Value::from(index));
            }
            let saved = self.i;
            self.i = expr_at;
            self.end = expr_end;
            items.push(self.parse_expr());
            self.i = saved;
            self.end = saved_end;
        }
        self.skip_ws();
        if self.peek() == Some(')') {
            self.bump();
        }
        Value::Array(items)
    }

    fn read_param_names(&mut self) -> Vec<String> {
        self.bump();
        let mut names = Vec::new();
        loop {
            self.skip_ws();
            if self.peek() == Some(')') {
                self.bump();
                break;
            }
            if self.peek() == Some(',') {
                self.bump();
                continue;
            }
            if let Some(name) = self.read_ident() {
                names.push(name);
                continue;
            }
            break;
        }
        names
    }

    fn one_call_arg(&mut self) -> Value {
        self.bump();
        let value = self.parse_expr();
        self.skip_ws();
        if self.peek() == Some(')') {
            self.bump();
        }
        value
    }

    fn consume_args(&mut self) {
        if self.peek() != Some('(') {
            return;
        }
        let mut depth = 0;
        while self.i < self.end {
            if self.at_string() {
                let _ = self.read_string();
                continue;
            }
            let Some(ch) = self.bump() else {
                break;
            };
            if ch == '(' {
                depth += 1;
            } else if ch == ')' {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
        }
    }

    fn apply_factory(&mut self, factory: &Factory) -> Value {
        self.bump();
        let mut args = Vec::new();
        loop {
            self.skip_ws();
            if self.peek() == Some(')') {
                self.bump();
                break;
            }
            if !args.is_empty() {
                if self.peek() == Some(',') {
                    self.bump();
                    self.skip_ws();
                }
                if self.peek() == Some(')') {
                    self.bump();
                    break;
                }
            }
            let start = self.i;
            args.push(self.parse_expr());
            if self.i == start {
                break;
            }
        }
        let mut map = Map::new();
        for (field, source) in &factory.fields {
            let value = match source {
                FactoryValue::Literal(text) => json_literal(text),
                FactoryValue::Quoted(text) => Value::String(text.clone()),
                FactoryValue::Param(param) => factory
                    .params
                    .iter()
                    .position(|item| item == param)
                    .and_then(|index| args.get(index))
                    .cloned()
                    .unwrap_or(Value::Null),
            };
            map.insert(field.clone(), value);
        }
        Value::Object(map)
    }

    fn lookup(&mut self, name: &str) -> Value {
        if let Some(value) = self.locals.get(name).cloned() {
            return coerce_json(value);
        }
        if !self.resolving.iter().any(|item| item == name) {
            if let Some(at) = decl_at(self.src, name, self.before) {
                self.resolving.push(name.to_string());
                let saved = (self.i, self.end, self.before);
                self.i = at;
                self.before = at;
                let value = self.parse_expr();
                self.i = saved.0;
                self.end = saved.1;
                self.before = saved.2;
                self.resolving.pop();
                self.locals.insert(name.to_string(), value.clone());
                return value;
            }
        }
        if let Some(text) = self.env.bindings.get(name) {
            return coerce_json(Value::String(text.clone()));
        }
        Value::Null
    }

    fn parse_array(&mut self) -> Value {
        self.bump();
        let mut items = Vec::new();
        loop {
            self.skip_ws();
            if self.i >= self.end || self.peek() == Some(']') {
                if self.peek() == Some(']') {
                    self.bump();
                }
                break;
            }
            if self.rest().starts_with("...") {
                self.i += 3;
                let value = self.parse_expr();
                if let Value::Array(extra) = value {
                    items.extend(extra);
                } else if !value.is_null() {
                    items.push(value);
                }
            } else {
                let start = self.i;
                items.push(self.parse_expr());
                if self.i == start {
                    break;
                }
            }
            self.skip_ws();
            if self.peek() == Some(',') {
                self.bump();
                continue;
            }
            if self.peek() == Some(']') {
                self.bump();
            }
            break;
        }
        Value::Array(items)
    }

    fn parse_object(&mut self) -> Value {
        self.bump();
        let mut map = Map::new();
        loop {
            self.skip_ws();
            if self.i >= self.end || self.peek() == Some('}') {
                if self.peek() == Some('}') {
                    self.bump();
                }
                break;
            }
            let key = if self.at_string() {
                self.read_string().unwrap_or_default()
            } else if let Some(name) = self.read_ident() {
                name
            } else {
                break;
            };
            self.skip_ws();
            if self.peek() == Some(':') {
                self.bump();
            } else {
                break;
            }
            let start = self.i;
            let value = self.parse_expr();
            if self.i == start {
                break;
            }
            map.insert(key, value);
            self.skip_ws();
            if self.peek() == Some(',') {
                self.bump();
                continue;
            }
            if self.peek() == Some('}') {
                self.bump();
            }
            break;
        }
        Value::Object(map)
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

    fn read_number(&mut self) -> Value {
        let start = self.i;
        if self.peek() == Some('-') {
            self.bump();
        }
        while self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
            self.bump();
        }
        let fraction = if self.peek() == Some('.') {
            self.bump();
            while self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
                self.bump();
            }
            true
        } else {
            false
        };
        let text = &self.src[start..self.i];
        if fraction {
            text.parse::<f64>()
                .ok()
                .and_then(serde_json::Number::from_f64)
                .map(Value::Number)
                .unwrap_or(Value::Null)
        } else {
            Value::from(text.parse::<i64>().unwrap_or(0))
        }
    }

    fn read_string(&mut self) -> Option<String> {
        let quote = self.peek()?;
        if !matches!(quote, '\'' | '"' | '`') {
            return None;
        }
        self.bump();
        let mut value = String::new();
        while self.i < self.end {
            let ch = self.bump()?;
            if ch == '\\' {
                if let Some(escaped) = self.bump() {
                    value.push(escaped);
                }
                continue;
            }
            if ch == quote {
                return Some(value);
            }
            value.push(ch);
        }
        Some(value)
    }
}

fn decl_at(source: &str, name: &str, before: usize) -> Option<usize> {
    let end = before.min(source.len());
    let mut i = 0;
    let mut found = None;
    while i < end {
        let rest = &source[i..end];
        if rest.starts_with("//") {
            i = rest.find('\n').map(|rel| i + rel + 1).unwrap_or(end);
            continue;
        }
        if rest.starts_with("/*") {
            i = rest.find("*/").map(|rel| i + rel + 2).unwrap_or(end);
            continue;
        }
        let ch = rest.chars().next()?;
        if matches!(ch, '\'' | '"' | '`') {
            i += ch.len_utf8();
            while i < end {
                let inner = source[i..].chars().next()?;
                i += inner.len_utf8();
                if inner == '\\' {
                    if let Some(escaped) = source[i..].chars().next() {
                        i += escaped.len_utf8();
                    }
                    continue;
                }
                if inner == ch {
                    break;
                }
            }
            continue;
        }
        if let Some(keyword) = ["const ", "let ", "var "].iter().find(|keyword| rest.starts_with(*keyword)) {
            let prev = source[..i].chars().next_back();
            if prev.is_none_or(|item| !is_ident_char(item)) {
                let mut at = i + keyword.len();
                while at < end && source[at..].chars().next().is_some_and(|item| item.is_whitespace()) {
                    at += source[at..].chars().next().unwrap().len_utf8();
                }
                if source[at..].starts_with(name) {
                    let after = at + name.len();
                    let boundary = source[after..].chars().next();
                    if boundary.is_none_or(|item| !is_ident_char(item)) {
                        let mut eq = after;
                        while eq < end && source[eq..].chars().next().is_some_and(|item| item.is_whitespace()) {
                            eq += source[eq..].chars().next().unwrap().len_utf8();
                        }
                        if source[eq..].starts_with('=') && !source[eq..].starts_with("==") {
                            let mut value_at = eq + 1;
                            while value_at < end && source[value_at..].chars().next().is_some_and(|item| item.is_whitespace()) {
                                value_at += source[value_at..].chars().next().unwrap().len_utf8();
                            }
                            found = Some(value_at);
                        }
                    }
                }
            }
        }
        i += ch.len_utf8();
    }
    found
}

fn coerce_json(value: Value) -> Value {
    let Value::String(text) = &value else {
        return value;
    };
    match serde_json::from_str::<Value>(text) {
        Ok(parsed) if parsed.is_array() || parsed.is_object() => parsed,
        _ => value,
    }
}

fn member_value(value: Value, member: &str) -> Value {
    let value = coerce_json(value);
    if member == "length" {
        return match &value {
            Value::Array(items) => Value::from(items.len() as i64),
            Value::String(text) => Value::from(text.chars().count() as i64),
            _ => Value::from(0),
        };
    }
    match value {
        Value::Object(map) => map.get(member).cloned().unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

fn length_hint(value: &Value) -> i64 {
    match value {
        Value::Number(number) => number.as_i64().unwrap_or(0),
        Value::Object(map) => map.get("length").map(length_hint).unwrap_or(0),
        _ => 0,
    }
}

fn add_values(left: Value, right: Value) -> Value {
    if let (Some(a), Some(b)) = (left.as_i64(), right.as_i64()) {
        return Value::from(a + b);
    }
    if left.is_string() || right.is_string() {
        return Value::String(format!("{}{}", show_value(&left), show_value(&right)));
    }
    if left.is_null() {
        return right;
    }
    if right.is_null() {
        return left;
    }
    Value::String(format!("{}{}", show_value(&left), show_value(&right)))
}

fn show_value(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        Value::Bool(flag) => flag.to_string(),
        other => other.to_string(),
    }
}

fn richness(value: &Value) -> i64 {
    match value {
        Value::Null => 0,
        Value::Array(items) => 2 + items.len() as i64 * 3 + items.iter().map(richness).sum::<i64>(),
        Value::Object(map) => {
            let mut score = map.values().map(richness).sum::<i64>();
            if records_of(map).is_some_and(|items| !items.is_empty()) {
                score += 1000;
            }
            if let Some(body) = map.get("body").and_then(Value::as_object) {
                if records_of(body).is_some_and(|items| !items.is_empty()) {
                    score += 1000;
                }
            }
            score
        }
        _ => 1,
    }
}

fn records_of(map: &Map<String, Value>) -> Option<&Vec<Value>> {
    map.get("records")
        .and_then(Value::as_array)
        .or_else(|| {
            map.get("data")
                .and_then(Value::as_object)
                .and_then(|data| data.get("records"))
                .and_then(Value::as_array)
        })
}

fn richer_value(yes: Value, no: Value) -> Value {
    if richness(&yes) >= richness(&no) {
        yes
    } else {
        no
    }
}

fn parse_object_fields(body: &str, strict: bool) -> Result<Vec<(String, FactoryValue)>, String> {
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
            let value = if cursor.peek().is_some_and(|ch| ch == '-' || ch.is_ascii_digit()) {
                FactoryValue::Literal(cursor.parse_number()?)
            } else if strict && cursor.at_string() {
                FactoryValue::Quoted(cursor.parse_quoted_static()?)
            } else if cursor.at_string() {
                FactoryValue::Literal(cursor.parse_string()?)
            } else if cursor.eat_ident("true") {
                FactoryValue::Literal("true".into())
            } else if cursor.eat_ident("false") {
                FactoryValue::Literal("false".into())
            } else if cursor.eat_ident("null") {
                FactoryValue::Literal("null".into())
            } else if let Some(name) = cursor.read_ident() {
                FactoryValue::Param(name)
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
    if strict && cursor.i != cursor.end {return Err(cursor.err("工厂字段只支持静态标量或参数"));}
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

fn json_literal(text: &str) -> Value {
    if text == "true" {
        return Value::Bool(true);
    }
    if text == "false" {
        return Value::Bool(false);
    }
    if text == "null" {
        return Value::Null;
    }
    if let Ok(number) = text.parse::<i64>() {
        return Value::from(number);
    }
    if let Ok(number) = text.parse::<f64>() {
        if let Some(number) = serde_json::Number::from_f64(number) {
            return Value::Number(number);
        }
    }
    Value::String(text.to_string())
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
    use super::{parse_run, parse_spec};

    #[test]
    fn static_url_encoding_and_interpolation_preserve_values() {
        let source = r#"
            const raw = '中文 &/😀\n-_.!~*\'()'
            const key = encodeURIComponent(raw)
            const n = encodeURIComponent(-0)
            const url = `/login?q=${key}&n=${n}`
            it('case', () => { cy.visit(url); cy.title().should('eq', 'Login') })
        "#;
        let tests = parse_run(source).unwrap();
        crate::validate_spec(source).unwrap();
        assert_eq!(tests[0].commands[0][0].args, ["/login?q=%E4%B8%AD%E6%96%87%20%26%2F%F0%9F%98%80%0A-_.!~*'()&n=0"]);
        for declaration in [
            "const url=`/${missing}`",
            "const url=encodeURIComponent(window.location.href)",
            "const url=encodeURIComponent({id:1})",
            "const url=encodeURIComponent(9007199254740992)",
            "const url=encodeURIComponent('\\u0041')",
            "const encodeURIComponent=(s)=>({value:s});const url=encodeURIComponent('a')",
        ] {
            let source = format!("{declaration};it('case',()=>{{cy.visit(url);cy.title().should('eq','Login')}})");
            assert!(parse_run(&source).is_err(), "{declaration}");
            assert!(crate::validate_spec(&source).is_err(), "{declaration}");
        }
        assert!(parse_run("it('case',()=>{cy.visit(`/${missing}`)})").unwrap_err().contains("未定义的模板插值"));
    }

    #[test]
    fn helper_chain_uses_strict_dom_callback_after_its_returned_query() {
        let source = "function card(){return cy.get('article').first()} it('case',()=>{card().then(el=>{const text=el.find('h2').text();expect(text).to.eq('Title')})})";
        let tests = parse_run(source).unwrap();
        assert_eq!(tests[0].commands[0][2].method, "then");
        assert_eq!(tests[0].commands[0][2].checks.len(), 1);
        let blocked = source.replace("expect(text)", "cy.task('log',text);expect(text)");
        assert!(parse_run(&blocked).unwrap_err().contains("cy.task"));
        assert!(parse_run(&source.replace("return cy", "cy")).unwrap_err().contains("必须显式返回"));
        assert!(parse_run(&source.replace("return cy", "return\ncy")).unwrap_err().contains("必须和 return 同行"));
    }

    #[test]
    #[ignore = "requires TTT_HISTORY_SPECS pointing to a local directory of Cypress specs"]
    fn historical_run_inventory() {
        let root = std::env::var_os("TTT_HISTORY_SPECS").expect("set TTT_HISTORY_SPECS");
        let mut files: Vec<_> = std::fs::read_dir(root).unwrap().map(|file| file.unwrap().path())
            .filter(|file| file.file_name().unwrap().to_string_lossy().ends_with(".cy.js")).collect();
        files.sort();
        assert!(!files.is_empty());
        let mut passed = 0;
        let mut cases = 0;
        for file in &files {
            let name = file.file_name().unwrap().to_string_lossy();
            let parse = if std::env::var_os("TTT_HISTORY_TASKS").is_some() { super::parse_with_tasks } else { super::parse_run };
            match parse(&std::fs::read_to_string(file).unwrap()) {
                Ok(tests) if !tests.is_empty() => {
                    passed += 1;
                    cases += tests.len();
                    println!("OK {name}: {} cases", tests.len());
                }
                Ok(_) => println!("EMPTY {name}"),
                Err(error) => println!("BLOCKED {name}: {error}"),
            }
        }
        println!("Run preflight: {passed}/{} specs, {cases} cases", files.len());
    }

    #[test]
    #[ignore = "requires TTT_V7_PROJECTS JSON array and a new TTT_V7_INVENTORY output file; parses originals without execution"]
    fn v7_multi_project_inventory() {
        let roots: Vec<String> = serde_json::from_str(&std::env::var("TTT_V7_PROJECTS").unwrap()).unwrap();
        assert!(!roots.is_empty());
        let mut records = Vec::new();
        for root in roots {
            let info = crate::load_project(std::path::Path::new(&root)).unwrap();
            assert!(!info.specs.is_empty(), "{root}");
            for spec in &info.specs {
                let source = std::fs::read_to_string(std::path::Path::new(&root).join(spec)).unwrap();
                let result = |parsed: Result<Vec<super::TestCase>, String>| match parsed {
                    Ok(cases) => serde_json::json!({"status":"parsed","cases":cases.iter().map(|t|t.title()).collect::<Vec<_>>()}),
                    Err(error) => serde_json::json!({"status":"blocked","error":error}),
                };
                records.push(serde_json::json!({"project":root,"spec":spec,"source":source,
                    "rust":result(super::parse_run(&source)),"rustNode":result(super::parse_with_tasks(&source))}));
            }
        }
        let output = std::fs::File::create_new(std::env::var("TTT_V7_INVENTORY").unwrap()).unwrap();
        serde_json::to_writer_pretty(output, &records).unwrap();
        println!("V7 multi-project inventory: {} specs (structure only)", records.len());
    }

    #[test]
    fn v7_disk_length_ranges_preserve_element_subject_and_generation_boundary() {
        let source="it('length',()=>{cy.get('li').should('have.length.greaterThan',1).and('have.length.below',4).first().should('have.text','one')})";
        let tests=super::parse_with_tasks(source).unwrap();
        assert_eq!(tests[0].commands[0][1].checks[0].1.args[0],"be.greaterThan");
        assert_eq!(tests[0].commands[0][2].checks[0].1.args[0],"be.lessThan");
        assert!(super::parse_run(source).is_err());
        assert!(super::parse_proposal(source).is_err());
        for invalid in [source.replace(",1)",",'1')"),source.replace(",1)",",1.2)"),source.replace("cy.get('li')","cy.wrap([1,2])")] {
            assert!(super::parse_with_tasks(&invalid).is_err(),"{invalid}");
        }
    }

    #[test]
    fn v6_storage_and_exception_policy_are_fully_checked_before_execution() {
        let source = r#"
            function theme(value) { cy.window().then(w=>{w.localStorage.setItem('theme',JSON.stringify(value))}) }
            it('storage',()=>{
                theme({banner:'图片',open:false})
                theme([1,2])
                theme(null)
                const key='session'
                cy.window().then(w=>w.sessionStorage.setItem(key,'value'))
                cy.window().then(w=>{w.localStorage.removeItem('theme')})
                cy.window().then(w=>{w.localStorage.clear()})
                cy.window().then(w=>{w.sessionStorage.clear()})
                cy.on('uncaught:exception',()=>false)
                cy.on('uncaught:exception',err=>{return false})
            })
        "#;
        let cases = super::parse_with_tasks(source).unwrap();
        let calls: Vec<_> = cases[0].commands.iter().flatten().collect();
        assert_eq!(calls.len(), 9);
        let object: serde_json::Value = serde_json::from_str(&calls[0].args[1]).unwrap();
        assert_eq!(object, serde_json::json!({"banner":"图片","open":false}));
        assert_eq!(calls[1].args, ["theme", "[1,2]"]);
        assert_eq!(calls[2].args, ["theme", "null"]);
        assert_eq!(calls[3].method, "setSessionStorage");
        assert_eq!(calls[4].args, ["theme"]);
        assert!(calls[5].args.is_empty());
        assert_eq!(calls[8].method, "ignorePageException");
        assert!(super::parse_run(source).is_err());
        assert!(crate::validate_spec(source).is_err());
        for body in [
            "cy.on('uncaught:exception',()=>true)",
            "cy.on('uncaught:exception',err=>err.name==='SyntaxError')",
            "cy.on('uncaught:exception',err=>{cy.task('log','error');return false})",
            "cy.on('uncaught:exception',err=>{return\nfalse})",
            "cy.on('uncaught:exception',err=>{return/*\n*/false})",
            "cy.on('window:alert',()=>false)",
            "cy.on('uncaught:exception',()=>false).visit('/')",
            "cy.get('main').on('uncaught:exception',()=>false)",
            "cy.ignorePageException()",
        ] {
            let source = format!("it('reject',()=>{{{body}}})");
            assert!(super::parse_with_tasks(&source).is_err(), "{body}");
        }
    }

    #[test]
    fn v6_returned_helpers_keep_the_return_contract() {
        let source = "function card(){return cy.get('main')} function rows(){return card().then(c=>{return Array.from(c[0].querySelectorAll('i')).map(n=>n.textContent)})} it('case',()=>{rows().then(v=>{expect(v.length).to.eq(2)})})";
        assert_eq!(super::parse_with_tasks(source).unwrap().len(), 1);
        for source in [
            source.replace("return cy", "cy"),
            source.replace("return card()", "return\ncard()"),
            source.replace("return card()", "return card"),
            source.replace("return card()", "return unknown()"),
        ] {
            assert!(super::parse_with_tasks(&source).is_err(), "{source}");
        }
    }

    #[test]
    fn resolves_named_static_intercept_responses() {
        let source = r#"
            const captchaStub = {
                statusCode: 200,
                body: {
                    code: 0, msg: 'ok',
                    data: { captchaId: 'cap-0001', image: 'data:image/png;base64,iVBORw0KGgo=' },
                    ts: 0,
                },
            }
            describe('登录页', () => {
                beforeEach(() => {
                    cy.intercept('GET', '/api/v1/auth/captcha', captchaStub).as('captcha')
                    cy.visit('/login')
                    cy.wait('@captcha')
                })
                it('验证码', () => { cy.get('img').should('be.visible') })
            })
        "#;
        let inline = source.replace("captchaStub).as", "{statusCode:200,body:{code:0,msg:'ok',data:{captchaId:'cap-0001',image:'data:image/png;base64,iVBORw0KGgo='},ts:0}}).as");
        let tests = parse_spec(source).expect("a named static response must match an inline response");
        assert_eq!(tests, parse_spec(&inline).expect("inline control must parse"));
        let calls = &tests[0].before_each[0];
        assert_eq!(calls[0].method, "intercept");
        assert_eq!(&calls[0].args[..2], ["GET", "/api/v1/auth/captcha"]);
        let response: serde_json::Value = serde_json::from_str(&calls[0].args[2]).unwrap();
        assert_eq!(response, serde_json::json!({"statusCode":200,"body":{"code":0,"msg":"ok","data":{"captchaId":"cap-0001","image":"data:image/png;base64,iVBORw0KGgo="},"ts":0}}));
        assert_eq!(calls[1].method, "as");
        assert_eq!(calls[1].args, ["captcha"]);
        assert_eq!(tests[0].commands[0][1].method, "should");
        assert!(crate::validate_spec(source).is_ok());
        assert!(crate::describe_spec(source).is_ok());
    }

    #[test]
    fn named_responses_keep_nested_values_and_isolated_scope() {
        let source = r#"
            const STATUS = 503, ENABLED = false, EMPTY = null, MESSAGE = '暂不可用', TEXT = '{}'
            const sharedReadyStub = { statusCode: STATUS, body: { message: MESSAGE, enabled: ENABLED, empty: EMPTY, text: TEXT, records: [{id: 1}, {id: 2}] } }
            const sharedCopy = sharedReadyStub
            describe('outer', () => {
                describe('inner', () => {
                    const sharedCopy = { statusCode: 201, body: { code: 1 } }
                    it('inner', () => { cy.intercept('GET','/inner',sharedCopy).as('inner'); cy.get('h1').should('exist') })
                })
                it('outer', () => { cy.intercept('GET','/outer',{body:sharedCopy}).as('outer'); cy.get('h1').should('exist') })
                it('local', () => {
                    const sharedCopy = {statusCode: 202, body: {code: 2}}
                    cy.intercept('GET','/local',sharedCopy).as('local'); cy.get('h1').should('exist')
                })
                it('after local', () => { cy.intercept('GET','/after',sharedCopy).as('after'); cy.get('h1').should('exist') })
            })
        "#;
        let tests = parse_spec(source).unwrap();
        let response = |index: usize| serde_json::from_str::<serde_json::Value>(&tests[index].commands[0][0].args[2]).unwrap();
        assert_eq!(response(0)["statusCode"], 201);
        assert_eq!(response(2)["statusCode"], 202);
        let expected = serde_json::json!({"statusCode":503,"body":{"message":"暂不可用","enabled":false,"empty":null,"text":"{}","records":[{"id":1},{"id":2}]}});
        assert_eq!(response(1)["body"], expected);
        assert_eq!(response(3), expected);
        for test in tests { assert_eq!(test.commands[1][1].args, ["exist"]); }
    }

    #[test]
    fn named_response_in_hook_does_not_leak_to_other_hooks_or_cases() {
        let source = r#"
            const response = {statusCode:200,body:{code:0}}
            beforeEach(() => { const response={statusCode:201,body:{code:1}}; cy.intercept('GET','/before',response) })
            afterEach(() => { cy.intercept('GET','/after',response) })
            it('case',()=>{cy.intercept('GET','/case',response);cy.get('h1').should('exist')})
        "#;
        let test = parse_spec(source).unwrap().remove(0);
        let status = |call: &super::Call| serde_json::from_str::<serde_json::Value>(&call.args[2]).unwrap()["statusCode"].as_u64().unwrap();
        assert_eq!(status(&test.before_each[0][0]), 201);
        assert_eq!(status(&test.after_each[0][0]), 200);
        assert_eq!(status(&test.commands[0][0]), 200);
    }

    #[test]
    fn dynamic_or_modified_named_responses_are_rejected_without_evaluation() {
        for declaration in [
            "const stub = {body:{code:Date.now()}}",
            "const stub = {body:{code:missing}}",
            "const stub = {body:{...other}}",
            "const stub = {get body(){return 0}}",
            "const stub = {body:()=>1}",
            "const stub = {body:1+2}",
            "const stub = loadResponse()",
        ] {
            let source = format!("{declaration}; it('case',()=>{{cy.intercept('GET','/api',stub);cy.get('h1').should('exist')}})");
            assert!(parse_spec(&source).is_err(), "must reject dynamic response: {source}");
        }
        for mutation in ["stub.body.code = 1", "stub['body'] = {}", "stub = {}", "Object.assign(stub,{body:{}})", "modify(stub)", "return (stub.body.code = 1)", "cy.window().then(()=>{stub.body.code=1})", "cy.get('h1').then(()=>{stub.body.code=1})", "cy.intercept('GET','/api',(req)=>{stub.body.code=1;req.reply(stub)})"] {
            let source = format!("const stub={{body:{{code:0}}}};it('case',()=>{{{mutation};cy.intercept('GET','/api',stub);cy.get('h1').should('exist')}})");
            assert!(parse_spec(&source).is_err(), "must not silently ignore: {mutation}");
        }
        assert!(parse_spec("it('case',()=>{cy.intercept('GET','/api',missing)})").unwrap_err().contains("不支持 missing"));
    }

    #[test]
    fn expanded_static_data_is_bounded_before_repeated_references_grow_unchecked() {
        let mut source = "const v0={text:'x'.repeat(1024)};".to_string();
        for index in 1..15 { source.push_str(&format!("const v{index}={{a:v{},b:v{}}};",index-1,index-1)); }
        source.push_str("it('case',()=>{cy.intercept('GET','/api',v14)})");
        assert!(parse_spec(&source).unwrap_err().contains("展开超过 1 MiB"));
    }

    #[test]
    fn helpers_use_declared_static_objects_not_callers_shadowed_values() {
        let source = r#"
            const stub={statusCode:200,body:{code:0}}
            function mock(){cy.intercept('GET','/api',stub)}
            describe('local',()=>{
                const stub={statusCode:503,body:{code:1}}
                it('case',()=>{mock();cy.get('h1').should('exist')})
            })
        "#;
        let test = parse_spec(source).unwrap().remove(0);
        let value: serde_json::Value = serde_json::from_str(&test.commands[0][0].args[2]).unwrap();
        assert_eq!(value["statusCode"],200);
        let before_definition = "function mock(){cy.intercept('GET','/api',stub)};const stub={body:{code:0}};it('case',()=>{mock()})";
        assert!(parse_spec(before_definition).is_err(), "forward object closures cannot use an unrelated caller snapshot");
    }

    #[test]
    fn named_option_bags_match_inline_options() {
        let source = r#"const options={timeout:50,force:true};it('case',()=>{cy.get('h1',options).click(options).should('exist')})"#;
        let inline = "it('case',()=>{cy.get('h1',{timeout:50,force:true}).click({timeout:50,force:true}).should('exist')})";
        assert_eq!(parse_spec(source).unwrap(), parse_spec(inline).unwrap());
    }

    #[test]
    fn named_response_checks_cover_initializer_helper_and_hook_mutations() {
        for initialization in [
            "const ignored = Object.assign(stub,{body:{code:1}})",
            "const ignored = mutate(stub)",
            "const ignored = new Mutator(stub)",
            "const ignored = (stub.body.code = 1)",
        ] {
            let source = format!("const stub={{body:{{code:0}}}};it('case',()=>{{{initialization};cy.intercept('GET','/api',stub)}})");
            assert!(parse_spec(&source).is_err(), "must not skip initializer: {initialization}");
        }
        for scope in [
            "function mock(stub){stub.body.code=1;cy.intercept('GET','/api',stub)};it('case',()=>{mock(stub)})",
            "function mutate(){stub.body.code=1};it('case',()=>{mutate();cy.intercept('GET','/api',stub)})",
            "beforeEach(()=>{stub.body.code=1});it('case',()=>{cy.intercept('GET','/api',stub)})",
            "it('case',()=>{cy.intercept('GET','/api',stub)});afterEach(()=>{stub.body.code=1})",
            "it('case',()=>{cy.intercept('GET','/api',stub)});it('another',()=>{const ignored=mutate(stub)})",
        ] {
            let source = format!("const stub={{body:{{code:0}}}};{scope}");
            assert!(parse_spec(&source).is_err(), "must reject mutation across scope: {scope}");
        }
    }

    #[test]
    fn static_object_shadowed_by_string_keeps_string_semantics() {
        let source = r#"const target={body:{}};describe('page',()=>{const target='h1';it('case',()=>{cy.get(target+' .label').should('have.text','Home')})})"#;
        let test = parse_spec(source).unwrap().remove(0);
        assert_eq!(test.commands[0][0].args, ["h1 .label"]);
    }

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
    fn inlines_nested_helper_arguments() {
        let source = r#"
            function card() { return cy.get('.card') }
            function clickCard(value, label) { cy.contains('button', label).click() }
            it('nested helpers', () => { clickCard(card(), 'Open') })
        "#;
        let tests = parse_spec(source).unwrap();
        let methods = tests[0].commands.iter().flatten().map(|call| call.method.as_str()).collect::<Vec<_>>();
        assert!(methods.contains(&"get"));
        assert!(methods.contains(&"contains"));
        assert!(methods.contains(&"click"));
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
        assert_eq!(methods(0), ["wait:@phoneCode", "then:"]);
        assert_eq!(tests[0].commands[0][1].checks[0].0, super::CallbackRead::Path("request.url".into()));
        assert_eq!(tests[0].commands[0][1].checks[0].1.args, ["include", "phoneNumber=abc"]);
        let checks = &tests[0].commands[1][1].checks;
        assert_eq!(checks.len(), 2);
        assert!(checks.iter().all(|(path, _)| matches!(path, super::CallbackRead::Path(p) if p == "request.body")));
        assert_eq!(checks[0].1.args, ["have.property", "key"]);
        assert_eq!(checks[1].1.args, ["have.property", "reqBody"]);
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
            mode: super::Mode::Design,
            nested: 0,
            plan_callbacks: Default::default(), command_params: Default::default(), command_variables: Default::default(),
        queue_initials: true, response_literal: false, helper_result: Default::default(), state_sequence: Default::default(),
            route_vars: Default::default(),
            bindings: std::collections::HashMap::new(),
            static_values: std::collections::HashMap::new(),
            used_static_object: std::rc::Rc::new(std::cell::Cell::new(false)),
            unsupported_static_js: std::rc::Rc::new(std::cell::RefCell::new(None)),
            functions: std::collections::HashMap::new(),
            factories: std::collections::HashMap::new(),
        };
        let (_, value) = super::reply_in(body, &env).expect("应找到 reply");
        assert!(value.contains("total"), "{value}");
    }

    #[test]
    fn conditional_reply_envelope() {
        // mockSurveyOnly 的真实形态：const 绑定 + if(String(k)==='V') reply(A) … reply(B)
        let source = r#"
            function mockSurveyOnly(rows) {
              cy.intercept('GET', '**/user/form/searchUserTask*', (req) => {
                const type = req.query.type
                if (String(type) === '1') {
                  return req.reply({ statusCode: 200, body: { code: 200, msg: 'ok', data: { records: rows, total: rows.length } } })
                }
                return req.reply({ statusCode: 200, body: { code: 200, msg: 'ok', data: { records: [], total: 0 } } })
              }).as('searchUserTask')
            }
            describe('首页', () => {
              it('加载', () => { mockSurveyOnly([]) })
            })
        "#;
        let tests = parse_spec(source).unwrap();
        let body = &tests[0].commands[0][0].args[2];
        // 应生成条件信封（哨兵 \u{7} + branches）
        assert!(body.starts_with('\u{7}'), "应为条件信封：{body:?}");
        assert!(body.contains("\"key\":\"type\""), "应含分支 key=type：{body:?}");
        assert!(body.contains("\"value\":\"1\""), "应含分支 value=1：{body:?}");
        assert!(body.contains("\"default\""), "应含默认分支：{body:?}");
    }

    #[test]
    fn negative_guard_is_not_conditional() {
        // `!==` 负向守卫不应被当成条件分支，应回落静态单一 reply
        let body = r#"if (String(req.query.type) !== '4') reqs.push(req.query)
                return req.reply({ statusCode: 200, body: { code: 200, msg: 'ok', data: { records: [], total: 0 } } })"#;
        let env = super::Env {
            mode: super::Mode::Design,
            nested: 0,
            plan_callbacks: Default::default(), command_params: Default::default(), command_variables: Default::default(),
        queue_initials: true, response_literal: false, helper_result: Default::default(), state_sequence: Default::default(),
            route_vars: Default::default(),
            bindings: std::collections::HashMap::new(),
            static_values: std::collections::HashMap::new(),
            used_static_object: std::rc::Rc::new(std::cell::Cell::new(false)),
            unsupported_static_js: std::rc::Rc::new(std::cell::RefCell::new(None)),
            functions: std::collections::HashMap::new(),
            factories: std::collections::HashMap::new(),
        };
        assert!(
            super::conditional_replies(body, &env).is_none(),
            "!== 守卫不应启用条件分支"
        );
    }

    #[test]
    fn reply_uses_local_rows_instead_of_failing() {
        let source = r#"
            const R = (id, key, name) => ({ id, form_key: key, name })
            function mock() {
              cy.intercept('GET', '**/user/form/searchUserTask*', (req) => {
                if (String(req.query.type) !== '4') {
                  req.reply({ statusCode: 200, body: { code: 200, msg: 'ok', data: { records: [], total: 0 } } })
                  return
                }
                const rec = String(req.query.type) === '4'
                  ? [R(1, 'k' + 1, '评估' + 0)]
                  : []
                req.reply({ statusCode: 200, body: { code: 200, msg: 'ok', data: { records: rec, total: 7.5 } } })
              })
            }
            describe('首页', () => {
              it('加载', () => { mock() })
            })
        "#;
        let tests = parse_spec(source).expect("应能解析带局部变量的 reply");
        let body = &tests[0].commands[0][0].args[2];
        assert!(body.contains("评估0"), "{body}");
        assert!(body.contains("7.5"), "{body}");
    }

    #[test]
    fn e2e_specs_do_not_miss_req_reply() {
        let dir = "/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front/cypress/e2e";
        let mut misses = Vec::new();
        for entry in std::fs::read_dir(dir).expect("e2e 目录") {
            let path = entry.expect("目录项").path();
            if path.extension().and_then(|item| item.to_str()) != Some("js") {
                continue;
            }
            let source = std::fs::read_to_string(&path).expect("读规格");
            if let Err(err) = parse_spec(&source) {
                if err.contains("拦截函数里没有 req.reply") {
                    misses.push(format!("{}: {err}", path.display()));
                }
            }
        }
        assert!(misses.is_empty(), "{}", misses.join("\n"));
    }

    #[test]
    fn filter_includes_uses_the_parameter() {
        let source = r#"
            function cardOf(title) {
              return cy.get('.table-card').filter((i, el) => el.textContent.includes(title)).first()
            }
            describe('首页', () => {
              it('卡片', () => { cardOf('我的问卷') })
            })
        "#;
        let tests = parse_spec(source).expect("filter 参数应能解析");
        let filter = tests[0].commands[0].iter().find(|call| call.method == "filter").expect("filter");
        assert_eq!(filter.args[0], "\u{5}我的问卷");
    }

    #[test]
    fn parses_home_explore_r8() {
        let path = "/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front/cypress/e2e/home-explore-r8.cy.js";
        let source = std::fs::read_to_string(path).expect("home-explore-r8.cy.js");
        parse_spec(&source).expect("home-explore-r8.cy.js 应能解析");
    }

    #[test]
    fn parses_the_reported_specs() {
        let dir = "/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front/cypress/e2e";
        let names = [
            "home-defect-evidence.cy.js",
            "home-explore-r1.cy.js",
            "home-explore-r2.cy.js",
            "home-explore-r9.cy.js",
            "home-explore-r12.cy.js",
            "home-explore-r13.cy.js",
            "home-explore-r16.cy.js",
            "home-explore-r17.cy.js",
            "home-explore-r18.cy.js",
            "home-explore-r19.cy.js",
            "home-explore-r20.cy.js",
            "home-explore-r21.cy.js",
            "home-explore-r22.cy.js",
            "home-explore-r23.cy.js",
            "home-explore-r24.cy.js",
            "home-explore-r25.cy.js",
            "home-explore-r26.cy.js",
            "home-explore-r27.cy.js",
            "home-explore-r28.cy.js",
            "home.cy.js",
            "login-explore-r4.cy.js",
            "login-explore-r14b.cy.js",
            "login-explore-r18.cy.js",
            "login.cy.js",
        ];
        let mut errors = Vec::new();
        for name in names {
            let source = std::fs::read_to_string(format!("{dir}/{name}")).unwrap_or_default();
            if let Err(err) = parse_spec(&source) {
                errors.push(format!("{name}: {err}"));
            }
        }
        assert!(errors.is_empty(), "{}", errors.join("\n"));
    }

    #[test]
    fn parses_home_cy() {
        let path = "/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front/cypress/e2e/home.cy.js";
        let source = std::fs::read_to_string(path).expect("home.cy.js");
        parse_spec(&source).expect("home.cy.js 应能解析");
    }
}

pub(crate) fn plan_returns_value(program:&Value)->bool {plan::returns_value(program)}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Call {
    pub method: String,
    pub args: Vec<String>,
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
    cursor.parse_items(&mut ctx)?;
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

    fn parse_arg(&mut self) -> Result<String, String> {
        self.skip_ws();
        if self.at_string() {
            return self.parse_string();
        }
        if self.eat_ident("true") {
            return Ok("true".into());
        }
        if self.eat_ident("false") {
            return Ok("false".into());
        }
        if self.peek() == Some('-') || self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
            return self.parse_number();
        }
        Err(self.err("期望字符串或数字"))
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

    fn parse_items(&mut self, ctx: &mut Ctx) -> Result<(), String> {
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
                "describe" | "context" => self.parse_describe(&modifier, ctx)?,
                "it" | "test" | "specify" => self.parse_it(&modifier, ctx)?,
                "before" | "beforeEach" | "afterEach" | "after" => {
                    if !modifier.is_empty() {
                        return Err(self.err("钩子不支持 skip 或 only"));
                    }
                    self.parse_hook(&ident, ctx)?;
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

    fn parse_describe(&mut self, modifier: &str, ctx: &mut Ctx) -> Result<(), String> {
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
        .parse_items(&mut child)?;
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

    fn parse_it(&mut self, modifier: &str, ctx: &mut Ctx) -> Result<(), String> {
        let (name, start, end) = self.parse_heading()?;
        let commands = parse_commands(self.src, start, end)?;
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

    fn parse_hook(&mut self, kind: &str, ctx: &mut Ctx) -> Result<(), String> {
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
        let commands = parse_commands(self.src, start, end)?;
        match kind {
            "before" => ctx.before.extend(commands),
            "beforeEach" => ctx.before_each.extend(commands),
            "afterEach" => ctx.after_each.extend(commands),
            _ => ctx.after.extend(commands),
        }
        Ok(())
    }
}

fn parse_commands(src: &str, start: usize, end: usize) -> Result<Vec<Vec<Call>>, String> {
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
        if ident != "cy" {
            return Err(cursor.err(&format!("不支持的语句 {ident}")));
        }
        chains.push(cursor.parse_chain()?);
    }
    Ok(chains)
}

impl<'a> Cursor<'a> {
    fn parse_chain(&mut self) -> Result<Vec<Call>, String> {
        let mut calls = Vec::new();
        loop {
            self.skip_ws();
            self.expect('.')?;
            self.skip_ws();
            let method = self.read_ident().ok_or_else(|| self.err("期望命令名"))?;
            self.skip_ws();
            self.expect('(')?;
            let args = self.parse_args()?;
            self.skip_ws();
            self.expect(')')?;
            check_arity(&method, &args).map_err(|message| self.err(&message))?;
            calls.push(Call { method, args });
            self.skip_ws();
            if self.peek() != Some('.') {
                break;
            }
        }
        Ok(calls)
    }

    fn parse_args(&mut self) -> Result<Vec<String>, String> {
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
            args.push(self.parse_arg()?);
        }
        Ok(args)
    }
}

fn check_arity(method: &str, args: &[String]) -> Result<(), String> {
    let valid = match method {
        "visit" | "get" | "type" | "find" | "filter" | "eq" | "select" | "go" | "wait" => {
            args.len() == 1
        }
        "contains" => args.len() == 1 || args.len() == 2,
        "location" => args.len() <= 1,
        "click" | "dblclick" | "rightclick" | "clear" | "check" | "uncheck" | "focus"
        | "blur" | "scrollIntoView" | "submit" | "reload" | "title" | "url" | "first"
        | "last" => args.is_empty(),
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
}

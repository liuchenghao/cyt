use std::collections::{HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use crate::spec::{CaptureSource, QueryFilter, RouteBinding};

mod capture;

#[cfg(test)]
mod navigation_tests;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Locator {
    pub selector: Option<String>,
    pub text: Option<String>,
    pub attr: Option<String>,
    pub text_regex: bool,
    // Keep queries ordered so an assertion can replay them without repeating actions.
    pub ops: Vec<Value>,
}

impl Locator {
    pub(crate) fn css(selector: String) -> Self {
        Self { selector: Some(selector), text: None, attr: None, text_regex: false, ops: Vec::new() }
    }

    pub(crate) fn text(selector: Option<String>, text: String) -> Self {
        let (text, text_regex) = split_text_pattern(text);
        Self { selector, text: Some(text), attr: None, text_regex, ops: Vec::new() }
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum DomField { Text, Value, Attribute, Length }

#[derive(Debug, Clone)]
pub(crate) enum Subject {
    Element(Locator),
    DomValue(Locator, DomField),
    Page(String),
    Cookie(String),
    Text(String),
    Hits(String),
    Exchange(Exchange),
    Data { path: String, value: Option<Value> },
    PlanReference(Value),
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Exchange {
    pub url: String,
    pub method: String,
    pub request_body: Option<String>,
    pub status: u16,
    pub response_body: Option<String>,
}

impl Exchange {
    pub fn property(&self, path: &str) -> Result<Option<Value>, String> {
        let mut parts = path.split('.');
        let key = (parts.next(), parts.next());
        let body = match key {
            (Some("request"), Some("url")) => return Ok(Some(json!(self.url))),
            (Some("request"), Some("method")) => return Ok(Some(json!(self.method))),
            (Some("response"), Some("statusCode")) => return Ok(Some(json!(self.status))),
            (Some("request"), Some("body")) => &self.request_body,
            (Some("response"), Some("body")) => &self.response_body,
            _ => return Err("不支持的网络属性".into()),
        };
        let text = body.as_deref().ok_or("无法读取请求或响应体（格式不支持或超过 1 MiB）")?;
        let root: Value = serde_json::from_str(text).unwrap_or_else(|_| json!(text));
        Ok(json_path(&root, parts))
    }
}

fn json_path<'a>(root: &Value, mut parts: impl Iterator<Item = &'a str>) -> Option<Value> {
    let mut value = root;
    while let Some(name) = parts.next() {
        if name == "length" {
            let len = match value {
                Value::String(s) => Some(s.encode_utf16().count()),
                Value::Array(a) => Some(a.len()),
                _ => None,
            };
            if let Some(n) = len { return parts.next().is_none().then(|| json!(n)); }
        }
        value = if value.is_array() { value.get(name.parse::<usize>().ok()?)? } else { value.get(name)? };
    }
    Some(value.clone())
}

pub(crate) fn callback_path(root: &Value, path: &str) -> Result<Option<Value>, String> {
    if path.is_empty() { return Ok(Some(root.clone())); }
    let mut keys = path.split('.').peekable();
    let mut value = root;
    while let Some(key) = keys.next() {
        if value.is_null() {
            return Err(format!("无法读取 {path}：中间字段为 null"));
        }
        let next = if value.is_array() { key.parse::<usize>().ok().and_then(|i| value.get(i)) } else { value.get(key) };
        if let Some(next) = next {
            value = next;
        } else if key == "length" && (value.is_array() || value.is_string()) {
            // Reading a missing field of the resulting number produces undefined;
            // reading further through that undefined would throw.
            return match (keys.next(), keys.next()) {
                (None, _) => Ok(json_path(value, [key].into_iter())),
                (Some(_), None) => Ok(None),
                _ => Err(format!("无法读取 {path}：中间字段不存在")),
            };
        } else if keys.peek().is_none() {
            return Ok(None);
        } else {
            return Err(format!("无法读取 {path}：中间字段不存在"));
        }
    }
    Ok(Some(value.clone()))
}

impl Subject {
    pub(crate) fn property(&self, key: &str) -> Result<Self, String> {
        match self {
            Self::Exchange(exchange) => Ok(Self::Data { path: key.into(), value: exchange.property(key)? }),
            Self::Data { path, value } => Ok(Self::Data {
                path: format!("{path}.{key}"),
                value: value.as_ref().and_then(|v| json_path(v, key.split('.'))),
            }),
            _ => Err("该对象不支持读取字段".into()),
        }
    }

    pub(crate) fn callback_property(&self, path: &str) -> Result<Self, String> {
        let value = match self {
            Self::Data { value: Some(value), .. } => callback_path(value, path)?,
            Self::Data { value: None, .. } => return Err(format!("无法读取 {path}：回调对象不存在")),
            Self::Exchange(exchange) => {
                if let Some((head, tail)) = ["request.body", "response.body"].into_iter().find_map(|head| {
                    path.strip_prefix(head).and_then(|tail| tail.strip_prefix('.')).map(|tail| (head, tail))
                }) {
                    let body = exchange.property(head)?.ok_or("无法读取请求或响应体")?;
                    callback_path(&body, tail)?
                } else { exchange.property(path)? }
            }
            _ => return Err("该对象不支持读取字段".into()),
        };
        Ok(Self::Data { path: path.into(), value })
    }
}

/// 条件拦截的分支：当 URL query[key] == value 时用本分支的 status/body。
#[derive(Debug, Clone)]
struct RouteBranch {
    delay: u64,
    filter: QueryFilter,
    status: u16,
    body: String,
}

struct Route {
    id: u64,
    bindings: Vec<capture::Capture>,
    mock: bool,
    method: String,
    pattern: String,
    status: u16,
    body: String,
    alias: String,
    delay: u64,
    hits: u32,
    completed: VecDeque<Exchange>,
    overflow: bool,
    /// query 条件分支（来自 `if (String(req.query.k)==='V') reply(A) … reply(B)`）。
    /// 空 = 静态单 body（绝大多数拦截），非空 = 请求时按 query 匹配分支。
    branches: Vec<RouteBranch>,
    plan: Option<Value>,
}

fn resolve_route_body(route: &Route, url: &str, request_body: Option<&str>) -> Result<(u16, String, u64), String> {
    if let Some(plan) = &route.plan {
        let reply = crate::v5::response(plan, capture::query(Some(url))?, request_body.map(|s|serde_json::from_str(s).unwrap_or_else(|_|json!(s))).unwrap_or(Value::Null))?;
        crate::v5::check_reply(&reply)?;
        return Ok(split_stub(&reply.to_string()));
    }
    if !route.branches.is_empty() {
        let fields = capture::query(Some(url))?;
        if let Some(branch) = route.branches.iter().find(|b| b.filter.matches(&fields)) {
            return Ok((branch.status, branch.body.clone(), branch.delay));
        }
    }
    Ok((route.status, route.body.clone(), route.delay))
}

impl Route {
    fn complete(&mut self, exchange: Exchange) {
        if self.completed.len() >= 64 {
            self.overflow = true;
        } else {
            self.completed.push_back(exchange);
        }
    }
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryState {
    pub found: bool,
    pub visible: bool,
    pub text: String,
    pub collection_text: String,
    pub displayed: Option<bool>,
    pub observed: Option<Value>,
    pub value: String,
    pub disabled: bool,
    pub checked: bool,
    pub classes: String,
    pub empty: bool,
    pub attr: String,
    pub attr_found: bool,
    pub length: i64,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ClickOutcome { Skipped, Disabled, Invoked }

enum NativeStubs {
    Chrome,
    Firefox { intercept: String, subscription: String },
}

struct DeferredResponse { due: Instant, method: &'static str, params: Value, route: u64, exchange: Exchange }
pub(crate) struct ChromeSession {
    ws: Option<Ws>,
    child: Option<Child>,
    pid: u32,
    profile: PathBuf,
    pid_slot: Arc<Mutex<Option<u32>>>,
    pub version: String,
    id: u64,
    stop: Arc<AtomicBool>,
    routes: Vec<Route>,
    watch_errors: bool,
    ignore_page_exception: bool,
    error_capture: Option<usize>,
    plan_values: std::collections::HashMap<usize,Value>,
    plan_references: bool,
    preload: Option<String>,
    native_stubs: Option<NativeStubs>,
    deferred: Vec<DeferredResponse>,
    inbox: Vec<Value>,
    ignored: HashSet<u64>,
    context: Option<String>,
    script: Option<Box<dyn FnMut(&str) -> Result<Value, String> + Send>>,
}

fn protocol_error(value: &Value) -> Option<String> {
    let error=value.get("error")?;
    if let Some(code)=error.as_str() {
        let memory=value["message"].as_str().is_some_and(|s|s.to_ascii_lowercase().contains("out of memory"));
        // BiDi puts its message next to the error code. Do not expose arbitrary
        // page text/URLs in reports, but retain a useful resource-failure class.
        return Some(format!("Firefox 协议错误：{code}{}",if memory {"（浏览器内存不足）"} else {""}));
    }
    Some(error.to_string())
}

impl ChromeSession {
    pub(crate) fn uses_bidi(&self) -> bool { self.context.is_some() }

    pub(crate) fn launch(
        browser: &Path,
        headless: bool,
        viewport: Option<(u32, u32)>,
        ignore_certificate_errors: bool,
        stop: Arc<AtomicBool>,
        pid_slot: Arc<Mutex<Option<u32>>>,
    ) -> Result<Self, String> {
        if !browser.is_file() {
            return Err(format!("找不到浏览器 {}", browser.display()));
        }
        let port = crate::free_port()?;
        let profile = std::env::temp_dir().join(format!("ttt-{}-{}", std::process::id(), port));
        fs::create_dir_all(&profile).map_err(|err| err.to_string())?;
        let log_path = profile.join("chrome.log");
        let log_file = File::create(&log_path).map_err(|err| err.to_string())?;
        let firefox = is_firefox(browser);
        // 窗口尺寸：优先用 cypress.config.js 配置的 viewport，缺省 1100x800。
        // 物理窗口与 CSS 视口一致，避免页面横向溢出裁剪 tooltip/校验提示。
        let (win_w, win_h) = viewport.map(|(w, h)| (w as i64, h as i64)).unwrap_or((1100, 800));
        let mut command = Command::new(browser);
        #[cfg(windows)] {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        if firefox {
            command
                .arg("--no-remote")
                .arg("--profile")
                .arg(&profile)
                .arg("--remote-debugging-port")
                .arg(port.to_string())
                .arg("--remote-allow-hosts=127.0.0.1")
                .arg(format!("--width={win_w}"))
                .arg(format!("--height={win_h}"));
            if headless {
                command.arg("--headless");
            }
        } else {
            command
                .arg(format!("--remote-debugging-port={port}"))
                .arg("--remote-debugging-address=127.0.0.1")
                .arg("--remote-allow-origins=*")
                .arg(format!("--user-data-dir={}", profile.display()))
                .arg("--no-first-run")
                .arg("--no-default-browser-check")
                .arg("--disable-background-networking")
                .arg("--disable-sync")
                .arg("--disable-extensions")
                .arg("--disable-popup-blocking")
                .arg("--disable-translate")
                .arg("--metrics-recording-only")
                .arg("--no-service-autorun")
                .arg("--password-store=basic")
                .arg("--use-mock-keychain")
                .arg(format!("--window-size={win_w},{win_h}"));
            if ignore_certificate_errors { command.arg("--ignore-certificate-errors"); }
            if headless {
                command.arg("--headless=new").arg("--disable-gpu");
            }
        }
        command
            .arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::from(log_file));
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let mut child = command.spawn().map_err(|err| {
            let _ = fs::remove_dir_all(&profile);
            format!("启动浏览器失败: {err}")
        })?;
        let pid = child.id();
        if let Ok(mut slot) = pid_slot.lock() {
            *slot = Some(pid);
        }
        let attached = if firefox {
            attach_bidi(port).map(|ws| (ws, "Firefox".to_string()))
        } else {
            attach(port)
        };
        match attached {
            Ok((ws, version)) => {
                let mut session = Self {
                    ws: Some(ws),
                    child: Some(child),
                    pid,
                    profile,
                    pid_slot,
                    version,
                    id: 2,
                    stop,
                    routes: Vec::new(),
                    watch_errors: false,
                    ignore_page_exception: false, error_capture: None, plan_values: Default::default(), plan_references: false,
                    preload: None,
                    native_stubs: None,
                    deferred: Vec::new(),
                    inbox: Vec::new(),
                    ignored: HashSet::new(),
                    context: None,
                    script: None,
                };
                if firefox {
                    if let Err(err) = session.start_bidi(ignore_certificate_errors) {
                        return Err(err);
                    }
                }
                Ok(session)
            }
            Err(err) => {
                let log = tail(&log_path);
                kill_group(pid);
                let _ = child.wait();
                if let Ok(mut slot) = pid_slot.lock() {
                    *slot = None;
                }
                let _ = fs::remove_dir_all(&profile);
                Err(format!("{err}\n{log}"))
            }
        }
    }

    pub(crate) fn from_script(
        script: Box<dyn FnMut(&str) -> Result<Value, String> + Send>,
        stop: Arc<AtomicBool>,
        pid_slot: Arc<Mutex<Option<u32>>>,
    ) -> Self {
        Self {
            ws: None,
            child: None,
            pid: 0,
            profile: PathBuf::new(),
            pid_slot,
            version: if cfg!(windows) {"WebView2"} else {"WebKit"}.into(),
            id: 0,
            stop,
            routes: Vec::new(),
            watch_errors: false,
            ignore_page_exception: false, error_capture: None, plan_values: Default::default(), plan_references: false,
            preload: None,
            native_stubs: None,
                    deferred: Vec::new(),
            inbox: Vec::new(),
            ignored: HashSet::new(),
            context: None,
            script: Some(script),
        }
    }

    pub(crate) fn prepare_reuse(&mut self) -> Result<(), String> {
        self.inbox.clear();
        self.reset_routes()
    }

    pub(crate) fn reset_routes(&mut self) -> Result<(), String> {
        self.ignore_page_exception = false;
        self.error_capture=None;
        self.plan_values.clear();
        if self.plan_references {
            self.eval_retry("(delete window.__tttV6References, null)")?;
            self.plan_references = false;
        }
        if !self.watch_errors && self.routes.is_empty() && self.preload.is_none() && self.native_stubs.is_none() { return Ok(()); }
        self.watch_errors = false;
        self.routes.clear();
        self.deferred.clear();
        self.publish_script_routes()?;
        match self.native_stubs.take() {
            Some(NativeStubs::Chrome) => {
                self.call("Fetch.disable", json!({}))?;
            }
            Some(NativeStubs::Firefox { intercept, subscription }) => {
                self.call("network.removeIntercept", json!({"intercept":intercept}))?;
                self.call("session.unsubscribe", json!({"subscriptions":[subscription]}))?;
            }
            None => (),
        }
        Ok(())
    }

    pub(crate) fn navigate(&mut self, url: &str) -> Result<(), String> {
        if self.script.is_some() {
            let before = self.eval_retry("location.href")?;
            if before.as_str().is_some_and(|current| {
                current != "about:blank"
                    && current.split('#').next() == url.split('#').next()
                    && (current.contains('#') || url.contains('#'))
            }) {
                // Fragment navigation keeps the old document (and tauriNav),
                // even for an identical URL. visit must create a fresh document,
                // so leave it first without clearing cookies/storage or stubs.
                self.leave("location.replace(\"about:blank\")", true)?;
            }
            let literal = serde_json::to_string(url).unwrap_or_else(|_| "\"\"".into());
            return self.leave(&format!("location.replace({literal})"), url == "about:blank");
        }
        if let Some(context) = self.context.clone() {
            self.call(
                "browsingContext.navigate",
                json!({ "context": context, "url": url, "wait": "complete" }),
            )?;
            return self.wait_ready();
        }
        let response = self.call("Page.navigate", json!({ "url": url }))?;
        if let Some(err) = response["result"]["errorText"].as_str() {
            return Err(err.to_string());
        }
        self.wait_ready()
    }

    pub(crate) fn reload(&mut self) -> Result<(), String> {
        if self.script.is_some() {
            return self.leave("location.reload()", false);
        }
        if let Some(context) = self.context.clone() {
            self.call(
                "browsingContext.reload",
                json!({ "context": context, "wait": "complete" }),
            )?;
            return self.wait_ready();
        }
        self.call("Page.reload", json!({ "ignoreCache": false }))?;
        self.wait_ready()
    }

    pub(crate) fn go(&mut self, delta: i64) -> Result<(), String> {
        if self.script.is_some() {
            // SPA 的后退/前进是 popstate 路由切换：不产生新文档加载，
            // tauriNav 标记留在同一 document 上，leave()/wait_motion 会一直等
            // “新文档”而超时（页面没有加载完）。改为等 location.href 变化即可，
            // 与 Chrome 路径（history.go + 短暂等待 + wait_ready）行为对齐。
            let before = self.eval_retry("location.href")?;
            let before = before.as_str().unwrap_or("").to_string();
            self.eval(&format!("history.go({delta})"))?;
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if self.stopped() {
                    return Err("已停止".into());
                }
                let href = match self.eval("location.href") {
                    Ok(value) => value.as_str().unwrap_or("").to_string(),
                    Err(err) if transient(&err) => String::new(),
                    Err(err) => return Err(err),
                };
                if !href.is_empty() && href != before && href != "about:blank" {
                    // SPA 后退到已加载过的路由：拦截脚本在导航时已随文档恢复，
                    // 但 popstate 路由渲染出的新组件发出的请求需要 stub 就位。
                    // 重发一次路由表，确保后退后的页面请求仍被拦截。
                    let _ = self.publish_script_routes();
                    thread::sleep(Duration::from_millis(80));
                    return Ok(());
                }
                if Instant::now() > deadline {
                    // URL 没变也放行：可能后退到同一 URL（hash 相同）或历史为空，
                    // 交给后续断言判定，而不是在这里报“页面没有加载完”。
                    return Ok(());
                }
                thread::sleep(Duration::from_millis(40));
            }
        }
        self.eval(&format!("history.go({delta})"))?;
        thread::sleep(Duration::from_millis(50));
        self.wait_ready()
    }

    pub(crate) fn viewport(&mut self, width: i64, height: i64) -> Result<(), String> {
        if !(1..=4000).contains(&width) || !(1..=4000).contains(&height) {
            return Err("viewport 尺寸需要在 1 到 4000 之间".into());
        }
        if self.script.is_some() {
            return Err("系统 WebView 不支持 viewport，请选择 Chrome 或 Firefox".into());
        }
        if let Some(context) = self.context.clone() {
            self.call(
                "browsingContext.setViewport",
                json!({ "context": context, "viewport": { "width": width, "height": height } }),
            )?;
            return Ok(());
        }
        self.call(
            "Emulation.setDeviceMetricsOverride",
            json!({
                "width": width,
                "height": height,
                "deviceScaleFactor": 1,
                "mobile": false
            }),
        )?;
        Ok(())
    }

    pub(crate) fn read_page(&mut self, key: &str) -> Result<String, String> {
        let expression = match key {
            "title" => "document.title".to_string(),
            "url" | "href" | "pathname" | "hash" | "search" | "host" | "hostname" | "port"
            | "origin" | "protocol" => format!("location.{key}", key = if key == "url" { "href" } else { key }),
            other => return Err(format!("不支持的页面属性 {other}")),
        };
        match self.eval(&expression)? {
            Value::String(value) => Ok(value),
            Value::Null => Ok(String::new()),
            other => Ok(other.to_string()),
        }
    }

    pub(crate) fn query(&mut self, subject: &Subject) -> Result<QueryState, String> {
        let value = self.eval(&dom_script(subject, "return readState(nodes, spec.attr)")?)?;
        serde_json::from_value(value).map_err(|err| format!("无法确认查询结果：{err}"))
    }

    pub(crate) fn v5_plan(&mut self, program: &Value, subject: Option<&Subject>, captures: &Value) -> Result<Value, String> {
        let interpreter = include_str!("v5-plan.js");
        let script = if program["kind"] == "domTask" {
            dom_script(subject.ok_or("V5 缺少元素")?, &format!("{interpreter}\nreturn runV5({program}, nodes, {captures})"))?
        } else {
            let root = match subject {
                Some(Subject::Data { value, .. }) => value.clone().unwrap_or(Value::Null),
                Some(Subject::Page(key)) => json!(self.read_page(key)?),
                Some(Subject::Cookie(name)) => self.cookie(name)?.map(|v|json!({"name":name,"value":v})).unwrap_or(Value::Null),
                Some(Subject::Text(text)) => json!(text),
                Some(Subject::DomValue(locator,field))=>{let state=self.query(&Subject::Element(locator.clone()))?;match field{DomField::Text=>json!(state.text),DomField::Value=>json!(state.value),_=>return Err("V6 不支持此回调值".into())}},
                _ => Value::Null,
            };
            let root = if let Some(Subject::PlanReference(reference))=subject {
                format!("(()=>{{const r=window.__tttV6References;if(!r||r.key!=={}||!r.values[{}])throw Error('V6 组件引用已失效');return r.values[{}]}})()",reference["key"],reference["id"],reference["id"])
            } else if matches!(subject, Some(Subject::Data { value: None, .. })) { "undefined".into() } else { root.to_string() };
            let vue_root=matches!(subject,Some(Subject::PlanReference(_)));
            format!("(function(){{{interpreter}\nreturn runV5({program}, {root}, {captures},{vue_root})}})()")
        };
        let output = self.page_eval(&script)?;
        if !output["reference"].is_null() { self.plan_references = true; }
        Ok(output)
    }

    pub(crate) fn query_group(
        &mut self, subject: Option<&Subject>, checks: &[(crate::spec::CallbackRead, crate::spec::Call)],
        parts: &[&[crate::spec::DomPart]], click: Option<&crate::spec::DomClick>,
    ) -> Result<(Vec<QueryState>, Vec<String>, Option<ClickOutcome>), String> {
        use crate::spec::{CallbackField, CallbackRead};
        let mut queries = Vec::with_capacity(checks.len());
        for (read, check) in checks {
            queries.push(match read {
                CallbackRead::Dom { queries, field } => (queries.as_slice(), *field),
                _ => (&[][..], CallbackField::Elements),
            });
            if let Some((path, field)) = check.expected_dom.as_deref() {
                queries.push((path.as_slice(), *field));
            }
        }
        let body = format!("{}\nreturn observe({}, {}, {})", include_str!("dom-observe.js"), json!(queries), json!(parts), json!(click));
        let script = match subject {
            Some(subject) => dom_script(subject, &body)?,
            None if click.is_none() => format!("(function() {{\n{}\nconst nodes = [document];\n{body}\n}})()", include_str!("dom-query.js")),
            None => return Err("文档查询不允许原生点击".into()),
        };
        let value = self.eval(&script)?;
        serde_json::from_value(value).map_err(|_| "无法确认整组查询结果".into())
    }

    pub(crate) fn act(
        &mut self, subject: &Subject, action: &Value, previous: Option<[f64; 2]>,
    ) -> Result<ActionResult, String> {
        let actions = include_str!("dom-actions.js");
        let keys = if action["name"] == "type" || action["name"] == "clear" {
            include_str!("dom-keyboard.js")
        } else { "" };
        let previous = json!(previous);
        let body = format!("{actions}\n{keys}\nreturn perform(nodes, {action}, {previous})");
        let result = self.eval(&dom_script(subject, &body)?)?;
        serde_json::from_value(result).map_err(|err| format!("无法确认动作结果：{err}"))
    }

    fn wait_ready(&mut self) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if self.stopped() {
                return Err("已停止".into());
            }
            if Instant::now() > deadline {
                return Err("页面没有加载完：等待 document.readyState 就绪超过 15 秒".into());
            }
            match self.eval("document.readyState") {
                Ok(value) => {
                    let state = value.as_str().unwrap_or("");
                    if state == "complete" || state == "interactive" {
                        thread::sleep(Duration::from_millis(40));
                        return Ok(());
                    }
                }
                Err(err) if transient(&err) => {}
                Err(err) => return Err(err),
            }
            thread::sleep(Duration::from_millis(40));
        }
    }

    fn leave(&mut self, statement: &str, blank: bool) -> Result<(), String> {
        let before = self.eval_retry("location.href")?;
        let before = before.as_str().unwrap_or("").to_string();
        self.eval_retry("document.documentElement && (document.documentElement.dataset.tauriNav='1')")?;
        match self.eval(statement) {
            Ok(_) => {}
            Err(err) if transient(&err) => {}
            Err(err) => return Err(err),
        }
        self.wait_motion(&before, blank)
    }

    fn eval_retry(&mut self, expression: &str) -> Result<Value, String> {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if self.stopped() {
                return Err("已停止".into());
            }
            if Instant::now() > deadline {
                return Err("页面没有加载完：等待页面脚本执行环境恢复超过 15 秒".into());
            }
            match self.eval(expression) {
                Ok(value) => return Ok(value),
                Err(err) if transient(&err) => thread::sleep(Duration::from_millis(40)),
                Err(err) => return Err(err),
            }
        }
    }

    fn wait_motion(&mut self, before: &str, blank: bool) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut last_status = "尚未取得导航状态".to_string();
        loop {
            if self.stopped() {
                return Err("已停止".into());
            }
            if Instant::now() > deadline {
                return Err(format!("页面没有加载完：等待导航超过 15 秒；{last_status}"));
            }
            let flag = match self.eval("document.documentElement ? (document.documentElement.dataset.tauriNav || '') : ''") {
                Ok(value) => value.as_str().unwrap_or("").to_string(),
                Err(err) if transient(&err) => {
                    thread::sleep(Duration::from_millis(40));
                    continue;
                }
                Err(err) => return Err(err),
            };
            let href = match self.eval("location.href") {
                Ok(value) => value.as_str().unwrap_or("").to_string(),
                Err(err) if transient(&err) => {
                    thread::sleep(Duration::from_millis(40));
                    continue;
                }
                Err(err) => return Err(err),
            };
            let state = match self.eval("document.readyState") {
                Ok(value) => value.as_str().unwrap_or("").to_string(),
                Err(err) if transient(&err) => {
                    thread::sleep(Duration::from_millis(40));
                    continue;
                }
                Err(err) => return Err(err),
            };
            let moved = href != before || flag != "1";
            let ready = state == "complete" || state == "interactive";
            last_status = format!("文档{}就绪，{}，{}", if ready { "已" } else { "未" },
                if moved { "已检测到导航变化" } else { "未检测到新文档或地址变化" },
                if (href == "about:blank") == blank { "页面类型符合预期" } else { "页面类型尚不符合预期" });
            if moved && ready && (href == "about:blank") == blank {
                thread::sleep(Duration::from_millis(40));
                return Ok(());
            }
            thread::sleep(Duration::from_millis(40));
        }
    }

    fn eval(&mut self, expression: &str) -> Result<Value, String> {
        if let Some(script) = self.script.as_mut() {
            return script(expression);
        }
        if self.context.is_some() {
            return self.bidi_eval(expression);
        }
        let response = self.call(
            "Runtime.evaluate",
            json!({
                "expression": expression,
                "returnByValue": true,
                "awaitPromise": true
            }),
        )?;
        if response["result"]["exceptionDetails"].is_object() {
            let text = response
                .pointer("/result/exceptionDetails/exception/description")
                .or_else(|| response.pointer("/result/exceptionDetails/text"))
                .and_then(|item| item.as_str())
                .unwrap_or("脚本执行失败");
            return Err(text.to_string());
        }
        Ok(response["result"]["result"]["value"].clone())
    }

    // Native interception pauses even unmatched requests until take() services
    // the protocol connection. Keep it moving without evaluating page JS.
    pub(crate) fn pump_intercepts(&mut self) -> Result<(), String> {
        if self.native_stubs.is_some() {
            let method = if self.context.is_some() { "session.status" } else { "Browser.getVersion" };
            self.call(method, json!({}))?;
        }
        Ok(())
    }

    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.send_only(method, params)?;
        self.take(id, method)
    }

    fn send_only(&mut self, method: &str, params: Value) -> Result<u64, String> {
        self.id += 1;
        let id = self.id;
        let payload = json!({ "id": id, "method": method, "params": params }).to_string();
        let ws = self.ws.as_mut().ok_or("调试连接不存在")?;
        ws.send_text(&payload)?;
        Ok(id)
    }

    fn take(&mut self, id: u64, method: &str) -> Result<Value, String> {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if self.stopped() {
                return Err("已停止".into());
            }
            self.flush_deferred()?;
            if Instant::now() > deadline {
                return Err(format!("{method} 超时"));
            }
            if let Some(index) = self.inbox.iter().position(|value| {
                value.get("id").and_then(|item| item.as_u64()) == Some(id)
            }) {
                let value = self.inbox.remove(index);
                if let Some(error) = protocol_error(&value) {
                    return Err(error);
                }
                return Ok(value);
            }
            let stale: Vec<u64> = self
                .inbox
                .iter()
                .filter_map(|value| value.get("id").and_then(|item| item.as_u64()))
                .filter(|item| self.ignored.contains(item))
                .collect();
            for item in stale {
                self.ignored.remove(&item);
                self.inbox.retain(|value| {
                    value.get("id").and_then(|id| id.as_u64()) != Some(item)
                });
            }
            let text = {
                let ws = self.ws.as_mut().ok_or("调试连接不存在")?;
                match ws.recv_text() {
                    Ok(text) => text,
                    Err(WsErr::Timeout) => continue,
                    Err(WsErr::Fatal(err)) => return Err(err),
                }
            };
            let value: Value = serde_json::from_str(&text).map_err(|err| err.to_string())?;
            if value.get("method").and_then(|item| item.as_str()) == Some("Fetch.requestPaused") {
                self.answer_paused(&value)?;
                continue;
            }
            if value.get("method").and_then(|item| item.as_str()) == Some("network.beforeRequestSent") {
                self.answer_bidi(&value)?;
                continue;
            }
            if value.get("id").and_then(|item| item.as_u64()) == Some(id) {
                if let Some(error) = protocol_error(&value) {
                    return Err(error);
                }
                return Ok(value);
            }
            self.inbox.push(value);
        }
    }

    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }

    pub(crate) fn intercept(&mut self, method: &str, pattern: &str, raw: Option<&str>, bindings: &[RouteBinding]) -> Result<(), String> {
        // Retain native interception for resources outside fetch/XHR. A listener
        // alone never enables interception or supplies a synthetic response.
        if raw.is_some() && self.script.is_none() && self.native_stubs.is_none() {
            self.enable_native_stubs()?;
        }
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let plan = raw.and_then(|s| s.strip_prefix('\u{8}')).map(serde_json::from_str::<Value>).transpose().map_err(|e|e.to_string())?;
        if self.script.is_some() && plan.as_ref().is_some_and(|p|p["native"]==true) {return Err("V6 状态化响应需要 Chrome 或 Firefox 的原生网络拦截；系统 WebView 不支持此规格".into());}
        let (status, body, delay, branches) = split_stub_branches(if plan.is_some() { "{}" } else { raw.unwrap_or_default() })?;
        self.routes.push(Route {
            id: NEXT.fetch_add(1, Ordering::Relaxed), mock: raw.is_some(),
            bindings: bindings.iter().map(capture::Capture::new).collect(),
            method: method.to_ascii_uppercase(), pattern: pattern.to_string(),
            status, body, delay, branches, plan, alias: String::new(), hits: 0,
            completed: VecDeque::new(), overflow: false,
        });
        self.publish_script_routes()
    }

    fn enable_native_stubs(&mut self) -> Result<(), String> {
        self.native_stubs = Some(if self.context.is_some() {
            let subscription = self.call(
                "session.subscribe",
                json!({ "events": ["network.beforeRequestSent"] }),
            )?["result"]["subscription"].as_str().ok_or("Firefox 未返回网络订阅 ID")?.to_owned();
            let intercept = self.call(
                "network.addIntercept",
                json!({ "phases": ["beforeRequestSent"] }),
            )?["result"]["intercept"].as_str().ok_or("Firefox 未返回拦截 ID")?.to_owned();
            NativeStubs::Firefox { intercept, subscription }
        } else {
            self.call(
                "Fetch.enable",
                json!({ "patterns": [{ "urlPattern": "*", "requestStage": "Request" }] }),
            )?;
            NativeStubs::Chrome
        });
        Ok(())
    }

    pub(crate) fn alias_last(&mut self, alias: &str) -> Result<(), String> {
        let alias = alias.trim_start_matches('@').to_string();
        let route = self
            .routes
            .last_mut()
            .ok_or("as 前面没有 intercept")?;
        route.alias = alias;
        Ok(())
    }

    // Share the document-start hook with interception so even synchronous
    // startup exceptions are observable before the first DOM assertion.
    pub(crate) fn watch_page_errors(&mut self) -> Result<(), String> {
        if !self.watch_errors {
            self.watch_errors = true;
            self.publish_script_routes()?;
            self.inbox.retain(|e| e["method"] != "Runtime.exceptionThrown");
        }
        Ok(())
    }

    pub(crate) fn init_plan_value(&mut self,slot:usize,value:Value){self.plan_values.insert(slot,value);}
    pub(crate) fn ignore_page_exception(&mut self,slot:Option<usize>) -> Result<(), String> {
        self.error_capture=slot;
        self.watch_page_errors()?;
        self.ignore_page_exception = true;
        self.publish_script_routes()
    }

    pub(crate) fn check_page_error(&mut self) -> Result<Option<String>, String> {
        if self.watch_errors {
            let error = self.eval_retry("window.__tttPageErrors?.take() ?? null")?;
            if let Some(mut kind) = error.as_str().or_else(||error["name"].as_str()) {
                // Some bundled scripts emit only "Script error." with a null
                // ErrorEvent.error. CDP still supplies the exception class.
                let native = self.inbox.iter()
                        .filter(|e| e["method"] == "Runtime.exceptionThrown")
                        .filter_map(|e| e.pointer("/params/exceptionDetails"))
                        .find(|d| d["text"] == "Uncaught")
                        .map(|d| &d["exception"]);
                if kind == "Error" {
                    kind = native.and_then(|e| e["className"].as_str())
                        .filter(|name| name.len() <= 53 && name.ends_with("Error") && name.bytes().all(|b| b.is_ascii_alphabetic()))
                        .unwrap_or(kind);
                }
                let kind = kind.to_owned();
                if let Some(slot)=self.error_capture {
                    let mut message=error["message"].as_str().unwrap_or(&kind);
                    // Cross-origin/eval bundles may expose only "Script error."
                    // through ErrorEvent. Preserve the actual CDP message when
                    // the original spec explicitly captures the error object.
                    if message == "Script error." || message == "Script error" || message == kind {
                        if let Some(description)=native.filter(|e| e["className"] == kind)
                            .and_then(|e| e["description"].as_str()) {
                            let first=description.lines().next().unwrap_or(description);
                            message=first.strip_prefix(&format!("{kind}: ")).unwrap_or(first);
                        }
                    }
                    if message.len()>1024*1024{return Err("异常消息超过 1 MiB".into())}
                    self.plan_values.insert(slot,json!({"name":kind,"message":message}));
                }
                // An ignored exception must not supply a stale type for a later
                // generic ErrorEvent in this same test.
                self.inbox.retain(|e| e["method"] != "Runtime.exceptionThrown");
                if self.ignore_page_exception {
                    return Ok(Some(format!("按脚本 uncaught:exception 返回 false，忽略页面异常：{kind}")));
                }
                return Err(format!("页面未捕获异常：{kind}"));
            }
        }
        Ok(None)
    }

    fn publish_script_routes(&mut self) -> Result<(), String> {
        let payload = serde_json::to_string(
            &self
                .routes
                .iter()
                .map(|route| {
                    json!({
                        "method": route.method,
                        "pattern": route.pattern,
                        "status": route.status,
                        "body": route.body,
                        "id": route.id,
                        "mock": route.mock,
                        "captureUrl": route.bindings.iter().any(capture::Capture::needs_url),
                        "captureBody": route.bindings.iter().any(capture::Capture::needs_body),
                        "delay": route.delay,
                        "plan": route.plan,
                        // query 条件分支也下发给 WebView 的 JS 拦截，
                        // 否则 WebView 模式仍返回静态默认 body（survey 数据丢失）。
                        "branches": route.branches.iter().map(|b| {
                            json!({
                                "delay": b.delay,
                                "filter": b.filter,
                                "status": b.status,
                                "body": b.body,
                            })
                        }).collect::<Vec<_>>(),
                    })
                })
                .collect::<Vec<_>>(),
        )
        .map_err(|err| err.to_string())?;
        let payload = if self.watch_errors { format!(r#"{{"watchErrors":true,"captureErrors":{},"routes":{payload}}}"#,self.error_capture.is_some()) } else { payload };
        if self.script.is_some() {
            self.eval(&format!("\u{1}{payload}"))?;
            return Ok(());
        }
        if let Some(id) = self.preload.clone() {
            if self.context.is_some() {
                self.call("script.removePreloadScript", json!({"script":id}))?;
            } else {
                self.call("Page.removeScriptToEvaluateOnNewDocument", json!({"identifier":id}))?;
            }
        }
        self.preload = None;
        let source = network_hook(&payload);
        if self.watch_errors || !self.routes.is_empty() {
            let id = if let Some(context) = self.context.clone() {
                self.call("script.addPreloadScript", json!({
                    "functionDeclaration":format!("() => {{ {source} }}"), "contexts":[context]
                }))?["result"]["script"].clone()
            } else {
                self.call("Page.addScriptToEvaluateOnNewDocument", json!({"source":source}))?["result"]["identifier"].clone()
            };
            self.preload = Some(id.as_str().ok_or("浏览器未返回拦截脚本 ID")?.into());
        }
        self.eval_retry(&source)?;
        Ok(())
    }

    fn absorb_hits(&mut self) -> Result<(), String> {
        let events = self.eval_retry("window.__tttNetwork ? window.__tttNetwork.drain() : []")?;
        self.record_hits(&events)
    }

    pub(crate) fn record_hits(&mut self, events: &Value) -> Result<(), String> {
        for item in events.as_array().ok_or("无法读取拦截记录")? {
            if item["overflow"] == true { return Err("网络记录超过缓存上限".into()); }
            if let Some(error) = item["error"].as_str() { return Err(error.into()); }
            let Some(route) = self.routes.iter_mut().find(|r| Some(r.id) == item["id"].as_u64()) else { continue };
            if item["started"] == true {
                route.started(item["url"].as_str(), item["requestBody"].as_str());
            } else {
                let exchange = serde_json::from_value(item.clone()).map_err(|_| "网络记录格式错误")?;
                route.complete(exchange);
            }
        }
        Ok(())
    }

    pub(crate) fn alias_hits(&mut self, alias: &str) -> Result<i64, String> {
        self.absorb_hits()?;
        self.routes
            .iter()
            .rev()
            .find(|route| route.alias == alias)
            .map(|route| i64::from(route.hits))
            .ok_or_else(|| format!("没有名为 {alias} 的拦截"))
    }

    pub(crate) fn flush_bindings(&mut self) -> Result<(), String> {
        if self.routes.iter().any(|r| !r.bindings.is_empty()) { self.absorb_hits()?; }
        Ok(())
    }

    pub(crate) fn latest_hits(&mut self) -> Result<i64, String> {
        self.absorb_hits()?;
        self.routes
            .iter()
            .rev()
            .find(|route| !route.alias.is_empty())
            .map(|route| i64::from(route.hits))
            .ok_or_else(|| "没有拦截".to_string())
    }

    pub(crate) fn page_eval(&mut self, expression: &str) -> Result<Value, String> {
        self.eval(expression)
    }

    pub(crate) fn encrypt_text(&mut self, plain: &str) -> Result<String, String> {
        let literal = serde_json::to_string(plain).unwrap_or_else(|_| "\"\"".into());
        let value = self.eval(&format!("window.__rsaEncrypt ? window.__rsaEncrypt({literal}) : null"))?;
        match value.as_str() {
            Some(text) if !text.is_empty() => Ok(text.to_string()),
            _ => Err("页面没有给出密码密文".into()),
        }
    }

    pub(crate) fn wait_alias(&mut self, alias: &str, stop: &AtomicBool, timeout: Duration) -> Result<Exchange, String> {
        let start = Instant::now();
        loop {
            if stop.load(Ordering::Relaxed) { return Err("已停止".into()); }
            self.absorb_hits()?;
            let route = self.routes.iter_mut().rev().find(|r| r.alias == alias)
                .ok_or_else(|| format!("没有名为 {alias} 的拦截"))?;
            if route.overflow { return Err(format!("@{alias} 超过 64 条未消费记录")); }
            if let Some(exchange) = route.completed.pop_front() {
                if exchange.status == 0 { return Err(format!("@{alias} 网络请求失败或响应不可读")); }
                return Ok(exchange);
            }
            if start.elapsed() >= timeout { return Err(format!("等待 @{alias} 超时，未取得新的完整响应")); }
            thread::sleep(Duration::from_millis(40).min(timeout.saturating_sub(start.elapsed())));
        }
    }

    pub(crate) fn isolate(&mut self) -> Result<(), String> {
        let href = self.eval_retry("location.href")?;
        if href == "about:blank" { return Ok(()); }
        if href.as_str().is_some_and(|url| url.starts_with("http://") || url.starts_with("https://")) {
            self.eval_retry("(() => { localStorage.clear(); sessionStorage.clear(); return true })()")?;
            self.clear_cookies()?;
        }
        self.navigate("about:blank")
    }

    pub(crate) fn clear_cookies(&mut self) -> Result<(), String> {
        if self.script.is_some() {
            self.eval("document.cookie.split(';').forEach(item => { const name = item.split('=')[0].trim(); if (name) document.cookie = name + '=;Max-Age=0;path=/'; })")?;
        } else if self.context.is_some() {
            self.call("storage.deleteCookies", json!({ "filter": {} }))?;
        } else {
            self.call("Network.clearBrowserCookies", json!({}))?;
        }
        Ok(())
    }

    pub(crate) fn clear_cookie(&mut self, name: &str) -> Result<(), String> {
        if self.script.is_some() {
            self.eval(&format!("document.cookie = {} + '=;Max-Age=0;path=/'", json!(name)))?;
        } else if self.context.is_some() {
            let domain = self.eval("location.hostname")?;
            self.call("storage.deleteCookies", json!({"filter":{"name":name,"domain":domain}}))?;
        } else {
            let url = self.eval("location.href")?;
            self.call("Network.deleteCookies", json!({"name":name,"url":url}))?;
        }
        if self.cookie(name)?.is_some() { return Err("未能清除当前页面的 Cookie".into()); }
        Ok(())
    }

    pub(crate) fn cookies(&mut self) -> Result<Value, String> {
        if self.script.is_some() {
            return self.eval("document.cookie.split(';').filter(v=>v.trim()).map(v=>{const i=v.indexOf('=');return {name:v.slice(0,i).trim(),value:v.slice(i+1)}})");
        }
        let response = if self.context.is_some() {
            let domain = self.eval("location.hostname")?;
            self.call("storage.getCookies", json!({"filter":{"domain":domain}}))?
        } else {
            self.call("Network.getCookies", json!({}))?
        };
        let cookies = response["result"]["cookies"].as_array().ok_or("未取得 Cookie 列表")?;
        Ok(Value::Array(cookies.iter().map(|item| json!({
            "name":item["name"], "value":cookie_text(&item["value"])
        })).collect()))
    }

    pub(crate) fn set_cookie(&mut self, name: &str, value: &str) -> Result<(), String> {
        if self.script.is_some() {
            let name = serde_json::to_string(name).unwrap_or_else(|_| "\"\"".into());
            let value = serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into());
            self.eval(&format!(
                "document.cookie = {name} + '=' + encodeURIComponent({value}) + ';path=/'"
            ))?;
            return Ok(());
        }
        if self.context.is_some() {
            let host = self.eval("location.hostname")?;
            let domain = host.as_str().unwrap_or("127.0.0.1");
            self.call(
                "storage.setCookie",
                json!({ "cookie": { "name": name, "value": { "type": "string", "value": value }, "domain": domain, "path": "/" } }),
            )?;
            return Ok(());
        }
        let href = self.eval("location.href")?;
        let url = href.as_str().unwrap_or("http://127.0.0.1/");
        self.call(
            "Network.setCookie",
            json!({ "name": name, "value": value, "url": url, "path":"/" }),
        )?;
        Ok(())
    }

    pub(crate) fn cookie(&mut self, name: &str) -> Result<Option<String>, String> {
        let list = self.cookies()?;
        Ok(list.as_array().ok_or("未取得 Cookie 列表")?.iter()
            .find(|item| item["name"] == name)
            .and_then(|item| item["value"].as_str()).map(str::to_owned))
    }

    fn defer_response(&mut self,delay:u64,route:u64,exchange:Exchange,method:&'static str,params:Value)->Result<(),String>{
        if self.deferred.len()>=128{return Err("原生待响应请求超过 128 条".into())}
        let due=Instant::now().checked_add(Duration::from_millis(delay)).ok_or("响应延迟超限")?;
        self.deferred.push(DeferredResponse{due,method,params,route,exchange});self.flush_deferred()
    }
    fn flush_deferred(&mut self)->Result<(),String>{
        while let Some(i)=self.deferred.iter().position(|r|r.due<=Instant::now()){
            let reply=self.deferred.remove(i);
            let id=self.send_only(reply.method,reply.params)?;self.ignored.insert(id);
            if let Some(route)=self.routes.iter_mut().find(|r|r.id==reply.route){route.complete(reply.exchange)}
        }
        Ok(())
    }
    fn native_response(&mut self, method: String, url: String, request_body: Option<String>) -> Result<Option<(u16, String, u64, u64, Exchange)>, String> {
        let Some(route) = self.routes.iter_mut().rev()
            .find(|r| method.eq_ignore_ascii_case(&r.method) && url_matches(&r.pattern, &url)) else { return Ok(None); };
        if !route.mock { return Ok(None); }
        route.started(Some(&url), request_body.as_deref());
        let posted=request_body.as_deref().or_else(||matches!(method.as_str(),"GET"|"HEAD").then_some(""));
        if route.plan.is_some() && posted.is_none(){return Err("原生资源拦截无法同步读取此请求体".into())}
        let (status, body, delay) = if let Some(plan)=route.plan.as_ref().filter(|p|p["native"]==true){
            let reply=crate::v5::stateful_response(plan,capture::query(Some(&url))?,posted.map(|s|serde_json::from_str(s).unwrap_or_else(|_|json!(s))).unwrap_or(Value::Null),&mut self.plan_values)?;
            crate::v5::check_reply(&reply)?;split_stub(&reply.to_string())
        } else {resolve_route_body(route, &url, posted)?};
        let encoded = b64(body.as_bytes());
        let exchange=Exchange {
            method, url, status,
            request_body: request_body.filter(|s| s.len() <= 1024 * 1024),
            response_body: (body.len() <= 1024 * 1024).then_some(body),
        };
        Ok(Some((status, encoded, delay, route.id, exchange)))
    }

    fn answer_paused(&mut self, event: &Value) -> Result<(), String> {
        let request_id = event
            .pointer("/params/requestId")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string();
        let method = event
            .pointer("/params/request/method")
            .and_then(|item| item.as_str())
            .unwrap_or("GET")
            .to_string();
        let url = event
            .pointer("/params/request/url")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string();
        let posted = event.pointer("/params/request/postData").and_then(Value::as_str)
            .or_else(|| (event.pointer("/params/request/hasPostData") != Some(&Value::Bool(true))).then_some(""));
        let prepared = self.native_response(method, url, posted.map(str::to_owned))?;
        if let Some((status, body, delay, route, exchange)) = prepared {
            self.defer_response(delay, route, exchange,
                "Fetch.fulfillRequest",
                json!({
                    "requestId": request_id,
                    "responseCode": status,
                    "responseHeaders": [{ "name": "Content-Type", "value": "application/json; charset=utf-8" }, { "name": "Access-Control-Allow-Origin", "value": "*" }],
                    "body": body
                }),
            )?;
            return Ok(());
        }
        let id = self.send_only("Fetch.continueRequest", json!({ "requestId": request_id }))?;
        self.ignored.insert(id);
        Ok(())
    }
}

impl Drop for ChromeSession {
    fn drop(&mut self) {
        self.ws.take();
        kill_group(self.pid);
        if let Some(mut child) = self.child.take() {
            let _ = child.wait();
        }
        if let Ok(mut slot) = self.pid_slot.lock() {
            if self.pid != 0 && *slot == Some(self.pid) {
                *slot = None;
            }
        }
        if !self.profile.as_os_str().is_empty() {
            let _ = fs::remove_dir_all(&self.profile);
        }
    }
}

fn is_firefox(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("firefox"))
}

fn attach_bidi(port: u16) -> Result<Ws, String> {
    let deadline = Instant::now() + Duration::from_secs(15);
    let url = format!("ws://127.0.0.1:{port}/session");
    let mut last = String::from("Firefox 没有打开调试端口");
    while Instant::now() < deadline {
        match Ws::connect(&url) {
            Ok(ws) => return Ok(ws),
            Err(WsErr::Fatal(err)) => last = err,
            Err(WsErr::Timeout) => {}
        }
        thread::sleep(Duration::from_millis(150));
    }
    Err(last)
}

fn cookie_text(value: &Value) -> Option<String> {
    if let Some(text) = value.as_str() {
        return Some(text.to_string());
    }
    value
        .get("value")
        .and_then(|item| item.as_str())
        .map(str::to_string)
}

impl ChromeSession {
    fn start_bidi(&mut self, ignore_certificate_errors: bool) -> Result<(), String> {
        let response = self.call(
            "session.new",
            json!({ "capabilities": { "alwaysMatch": { "acceptInsecureCerts": ignore_certificate_errors } } }),
        )?;
        if let Some(url) = response
            .pointer("/result/capabilities/webSocketUrl")
            .and_then(|item| item.as_str())
        {
            self.ws = Some(Ws::connect(url).map_err(|err| err.to_string())?);
        }
        if let Some(name) = response.pointer("/result/capabilities/browserVersion").and_then(|item| item.as_str()) {
            self.version = format!("Firefox {name}");
        }
        let tree = self.call("browsingContext.getTree", json!({}))?;
        let context = tree
            .pointer("/result/contexts/0/context")
            .and_then(|item| item.as_str())
            .ok_or("Firefox 没有打开页面")?
            .to_string();
        self.context = Some(context);
        Ok(())
    }

    fn bidi_eval(&mut self, expression: &str) -> Result<Value, String> {
        let context = self.context.clone().unwrap_or_default();
        let response = self.call(
            "script.evaluate",
            json!({
                "expression": format!("JSON.stringify({expression})"),
                "target": { "context": context },
                "awaitPromise": true,
                "resultOwnership": "none"
            }),
        )?;
        let result = &response["result"];
        if result["type"] == "exception" {
            let text = result
                .pointer("/exceptionDetails/text")
                .or_else(|| result.pointer("/exceptionDetails/exception/value"))
                .and_then(|item| item.as_str())
                .unwrap_or("脚本执行失败");
            return Err(text.to_string());
        }
        let value = &result["result"];
        if value["type"] == "string" {
            let text = value["value"].as_str().unwrap_or("null");
            return Ok(serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_string())));
        }
        if value["type"] == "null" || value["type"] == "undefined" {
            return Ok(Value::Null);
        }
        Err(format!("无法读取脚本结果 {value}"))
    }

    fn answer_bidi(&mut self, event: &Value) -> Result<(), String> {
        if event.pointer("/params/isBlocked").and_then(|item| item.as_bool()) != Some(true) {
            return Ok(());
        }
        let request_id = event
            .pointer("/params/request/request")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string();
        let method = event
            .pointer("/params/request/method")
            .and_then(|item| item.as_str())
            .unwrap_or("GET")
            .to_string();
        let url = event
            .pointer("/params/request/url")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string();
        let prepared = self.native_response(method, url, None)?;
        if let Some((status, body, delay, route, exchange)) = prepared {
            self.defer_response(delay, route, exchange,
                "network.provideResponse",
                json!({
                    "request": request_id,
                    "statusCode": status,
                    "headers": [
                        { "name": "Content-Type", "value": { "type": "string", "value": "application/json; charset=utf-8" } }
                    ],
                    "body": { "type": "base64", "value": body }
                }),
            )?;
            return Ok(());
        }
        let id = self.send_only("network.continueRequest", json!({ "request": request_id }))?;
        self.ignored.insert(id);
        Ok(())
    }
}

fn attach(port: u16) -> Result<(Ws, String), String> {
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut version = String::from("Chrome");
    let mut socket_url = None;
    while Instant::now() < deadline {
        if let Ok(body) = http_get(port, "/json/version") {
            if let Ok(value) = serde_json::from_str::<Value>(&body) {
                if let Some(name) = value["Browser"].as_str() {
                    version = name.to_string();
                }
            }
        }
        if let Ok(body) = http_get(port, "/json/list") {
            if let Ok(list) = serde_json::from_str::<Vec<Value>>(&body) {
                socket_url = list.iter().find_map(|page| {
                    (page["type"] == "page")
                        .then(|| page["webSocketDebuggerUrl"].as_str())
                        .flatten()
                        .map(str::to_string)
                });
                if socket_url.is_some() {
                    break;
                }
            }
        }
        thread::sleep(Duration::from_millis(100));
    }
    let socket_url = socket_url.ok_or("浏览器没有打开调试端口")?;
    let mut ws = Ws::connect(&socket_url).map_err(|err| err.to_string())?;
    enable(&mut ws, 1, "Page.enable")?;
    enable(&mut ws, 2, "Runtime.enable")?;
    Ok((ws, version))
}

fn enable(ws: &mut Ws, id: u64, method: &str) -> Result<(), String> {
    ws.send_text(&json!({ "id": id, "method": method, "params": {} }).to_string())?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if Instant::now() > deadline {
            return Err(format!("{method} 超时"));
        }
        match ws.recv_text() {
            Ok(text) => {
                let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                if value.get("id").and_then(|item| item.as_u64()) == Some(id) {
                    return Ok(());
                }
            }
            Err(WsErr::Timeout) => continue,
            Err(WsErr::Fatal(err)) => return Err(err),
        }
    }
}

fn http_get(port: u16, path: &str) -> Result<String, String> {
    let mut stream = TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_secs(2),
    )
    .map_err(|err| err.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|err| err.to_string())?;
    let request =
        format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .map_err(|err| err.to_string())?;
    let mut bytes = Vec::new();
    let _ = stream.read_to_end(&mut bytes);
    let text = String::from_utf8_lossy(&bytes);
    let Some((head, body)) = text.split_once("\r\n\r\n") else {
        return Err("HTTP 响应不完整".into());
    };
    if !head.contains("200") {
        return Err(head.lines().next().unwrap_or("HTTP 失败").to_string());
    }
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        Ok(decode_chunked(body))
    } else {
        Ok(body.to_string())
    }
}

fn decode_chunked(body: &str) -> String {
    let bytes = body.as_bytes();
    let mut index = 0;
    let mut out = Vec::new();
    while index < bytes.len() {
        let Some(rel) = bytes[index..].windows(2).position(|item| item == b"\r\n") else {
            break;
        };
        let line = std::str::from_utf8(&bytes[index..index + rel]).unwrap_or("0");
        let size =
            usize::from_str_radix(line.split(';').next().unwrap_or("0").trim(), 16).unwrap_or(0);
        index += rel + 2;
        if size == 0 {
            break;
        }
        let end = (index + size).min(bytes.len());
        out.extend_from_slice(&bytes[index..end]);
        index = end;
        if bytes.get(index..index + 2) == Some(b"\r\n") {
            index += 2;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn tail(path: &Path) -> String {
    let text = fs::read_to_string(path).unwrap_or_default();
    let tail = text.chars().rev().take(400).collect::<String>();
    tail.chars().rev().collect()
}

pub(crate) fn kill_group(pid: u32) {
    crate::stop_browser_process(pid);
}

fn transient(err: &str) -> bool {
    let text = err.to_ascii_lowercase();
    text.contains("context")
        || text.contains("destroyed")
        || text.contains("navigat")
        || text.contains("timeout")
        || text.contains("超时")
        || text.contains("exception")
        || text.contains("invalidated")
        || text.contains("未能完成")
}

#[derive(serde::Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum ActionResult {
    Done,
    Retry { reason: String, point: Option<[f64; 2]> },
    Failed { reason: String },
}

fn dom_script(subject: &Subject, body: &str) -> Result<String, String> {
    let Subject::Element(locator) = subject else {
        return Err("这个命令需要元素".into());
    };
    let spec = serde_json::to_string(locator).map_err(|err| err.to_string())?;
    let query = include_str!("dom-query.js");
    Ok(format!("(function() {{\n{query}\nconst spec = {spec};\nconst nodes = locate(spec);\n{body}\n}})()"))
}

fn split_stub(raw: &str) -> (u16, String, u64) {
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return (200, raw.to_string(), 0);
    };
    let status = value
        .get("statusCode")
        .and_then(|item| item.as_u64())
        .unwrap_or(200) as u16;
    let delay = value.get("delay").and_then(|item| item.as_u64()).unwrap_or(0);
    let body = value.get("body").cloned().unwrap_or(value);
    (status, body.to_string(), delay)
}

/// 解析拦截响应体。若带条件哨兵 `\u{7}`（来自 `if (String(req.query.k)==='V') reply(A) … reply(B)`），
/// 展开为默认 status/body + query 条件分支；否则等同 `split_stub`（branches 为空，行为不变）。
fn split_stub_branches(raw: &str) -> Result<(u16, String, u64, Vec<RouteBranch>), String> {
    let Some(rest) = raw.strip_prefix('\u{7}') else {
        let (status, body, delay) = split_stub(raw);
        return Ok((status, body, delay, Vec::new()));
    };
    let value: Value = serde_json::from_str(rest).map_err(|_| "拦截分支数据无效")?;
    let branches = value["branches"].as_array().ok_or("缺少拦截分支")?;
    let mut route_branches: Vec<RouteBranch> = Vec::new();
    let mut default: Option<(u16, String, u64)> = None;
    for item in branches {
        let reply = item.get("reply").ok_or("拦截分支缺少响应")?;
        let reply_raw = reply.to_string();
        let (status, body, delay) = split_stub(&reply_raw);
        if item["default"] == true {
            if default.is_some() { return Err("拦截分支包含多个默认响应".into()); }
            default = Some((status, body, delay));
        } else {
            let filter = serde_json::from_value(item.clone()).map_err(|_| "查询分支条件无效")?;
            route_branches.push(RouteBranch { filter, status, body, delay });
        }
    }
    let (status, body, delay) = default.ok_or("拦截分支缺少默认响应")?;
    Ok((status, body, delay, route_branches))
}

fn split_text_pattern(raw: String) -> (String, bool) {
    match raw.strip_prefix('\u{2}') {
        Some(pattern) => (pattern.to_string(), true),
        None => (raw, false),
    }
}

pub fn network_hook(payload: &str) -> String {
    format!("(function(){{ {}\n return ({})({payload}) }})()", include_str!("v5-plan.js"), include_str!("network.js"))
}

fn url_matches(pattern: &str, url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else { return false };
    let path = &parsed[url::Position::BeforePath..url::Position::AfterQuery];
    let target = if pattern.contains("://") { url } else { path };
    let target = if pattern.contains('?') { target } else { target.split('?').next().unwrap_or("") };
    let suffix = pattern.ends_with('*');
    let part = pattern.trim_start_matches('*').trim_end_matches('*');
    match (pattern.starts_with('*'), suffix) {
        (true, true) => target.contains(part),
        (true, false) => target.ends_with(part),
        (false, true) => target.starts_with(part),
        _ => target == part,
    }
}

fn b64(bytes: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    let mut index = 0;
    while index + 3 <= bytes.len() {
        let value = ((bytes[index] as u32) << 16)
            | ((bytes[index + 1] as u32) << 8)
            | bytes[index + 2] as u32;
        out.push(TABLE[((value >> 18) & 63) as usize] as char);
        out.push(TABLE[((value >> 12) & 63) as usize] as char);
        out.push(TABLE[((value >> 6) & 63) as usize] as char);
        out.push(TABLE[(value & 63) as usize] as char);
        index += 3;
    }
    let rest = bytes.len() - index;
    if rest == 1 {
        let value = (bytes[index] as u32) << 16;
        out.push(TABLE[((value >> 18) & 63) as usize] as char);
        out.push(TABLE[((value >> 12) & 63) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rest == 2 {
        let value = ((bytes[index] as u32) << 16) | ((bytes[index + 1] as u32) << 8);
        out.push(TABLE[((value >> 18) & 63) as usize] as char);
        out.push(TABLE[((value >> 12) & 63) as usize] as char);
        out.push(TABLE[((value >> 6) & 63) as usize] as char);
        out.push('=');
    }
    out
}

struct Ws {
    stream: TcpStream,
    pending: Vec<u8>,
}

enum WsErr {
    Timeout,
    Fatal(String),
}

impl std::fmt::Display for WsErr {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WsErr::Timeout => formatter.write_str("调试连接超时"),
            WsErr::Fatal(message) => formatter.write_str(message),
        }
    }
}

impl Ws {
    fn connect(raw: &str) -> Result<Self, WsErr> {
        let rest = raw
            .trim()
            .strip_prefix("ws://")
            .ok_or_else(|| WsErr::Fatal("只接受 ws:// 调试地址".into()))?;
        let (host, path) = rest
            .split_once('/')
            .ok_or_else(|| WsErr::Fatal("调试地址缺少路径".into()))?;
        let addr: SocketAddr = host
            .replace("localhost", "127.0.0.1")
            .parse()
            .map_err(|err| WsErr::Fatal(format!("调试地址无效: {err}")))?;
        let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5))
            .map_err(|err| WsErr::Fatal(err.to_string()))?;
        stream
            .set_read_timeout(Some(Duration::from_millis(800)))
            .map_err(|err| WsErr::Fatal(err.to_string()))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .map_err(|err| WsErr::Fatal(err.to_string()))?;
        let key = ws_key();
        let origin = if path == "session" {
            String::new()
        } else {
            "Origin: http://127.0.0.1\r\n".to_string()
        };
        let request = format!(
            "GET /{path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n{origin}Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        stream
            .write_all(request.as_bytes())
            .map_err(|err| WsErr::Fatal(err.to_string()))?;
        let mut socket = Self {
            stream,
            pending: Vec::new(),
        };
        socket.read_handshake()?;
        Ok(socket)
    }

    fn read_handshake(&mut self) -> Result<(), WsErr> {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 1024];
        let deadline = Instant::now() + Duration::from_secs(5);
        let split_at = loop {
            if Instant::now() > deadline {
                return Err(WsErr::Fatal("握手超时".into()));
            }
            if let Some(pos) = buf.windows(4).position(|item| item == b"\r\n\r\n") {
                break pos + 4;
            }
            match self.stream.read(&mut tmp) {
                Ok(0) => return Err(WsErr::Fatal("握手被关闭".into())),
                Ok(count) => buf.extend_from_slice(&tmp[..count]),
                Err(err)
                    if err.kind() == std::io::ErrorKind::WouldBlock
                        || err.kind() == std::io::ErrorKind::TimedOut =>
                {
                    thread::sleep(Duration::from_millis(20));
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
                Err(err) => return Err(WsErr::Fatal(err.to_string())),
            }
            if buf.len() > 65_536 {
                return Err(WsErr::Fatal("握手响应过大".into()));
            }
        };
        let head = String::from_utf8_lossy(&buf[..split_at]).into_owned();
        if !head.contains("101") {
            return Err(WsErr::Fatal(
                head.lines().next().unwrap_or("握手失败").to_string(),
            ));
        }
        self.pending.extend_from_slice(&buf[split_at..]);
        Ok(())
    }

    fn send_text(&mut self, text: &str) -> Result<(), String> {
        self.send_frame(0x1, text.as_bytes())
            .map_err(|err| match err {
                WsErr::Fatal(message) => message,
                WsErr::Timeout => "发送超时".into(),
            })
    }

    fn send_frame(&mut self, opcode: u8, payload: &[u8]) -> Result<(), WsErr> {
        let mask = [0x5a, 0x3c, 0x11, 0x9e];
        let mut header = Vec::new();
        header.push(0x80 | opcode);
        let len = payload.len();
        if len < 126 {
            header.push(0x80 | len as u8);
        } else if len <= u16::MAX as usize {
            header.push(0x80 | 126);
            header.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            header.push(0x80 | 127);
            header.extend_from_slice(&(len as u64).to_be_bytes());
        }
        header.extend_from_slice(&mask);
        self.stream
            .write_all(&header)
            .map_err(|err| WsErr::Fatal(err.to_string()))?;
        let masked: Vec<u8> = payload
            .iter()
            .enumerate()
            .map(|(index, byte)| byte ^ mask[index % 4])
            .collect();
        self.stream
            .write_all(&masked)
            .map_err(|err| WsErr::Fatal(err.to_string()))
    }

    fn recv_text(&mut self) -> Result<String, WsErr> {
        let mut acc = Vec::new();
        loop {
            let mut head = [0u8; 2];
            self.read_exact(&mut head)?;
            let opcode = head[0] & 0x0f;
            let fin = head[0] & 0x80 != 0;
            let masked = head[1] & 0x80 != 0;
            let mut len = (head[1] & 0x7f) as u64;
            if len == 126 {
                let mut extra = [0u8; 2];
                self.read_exact(&mut extra)?;
                len = u16::from_be_bytes(extra) as u64;
            } else if len == 127 {
                let mut extra = [0u8; 8];
                self.read_exact(&mut extra)?;
                len = u64::from_be_bytes(extra);
            }
            if len > 8_000_000 {
                return Err(WsErr::Fatal("调试帧过大".into()));
            }
            let mut mask = [0u8; 4];
            if masked {
                self.read_exact(&mut mask)?;
            }
            let mut payload = vec![0u8; len as usize];
            if len > 0 {
                self.read_exact(&mut payload)?;
            }
            if masked {
                for (index, byte) in payload.iter_mut().enumerate() {
                    *byte ^= mask[index % 4];
                }
            }
            match opcode {
                0x1 | 0x0 => {
                    acc.extend_from_slice(&payload);
                    if fin {
                        return String::from_utf8(acc).map_err(|err| WsErr::Fatal(err.to_string()));
                    }
                }
                0x9 => self.send_frame(0xA, &payload)?,
                0xA => {}
                0x8 => return Err(WsErr::Fatal("调试连接已关闭".into())),
                other => return Err(WsErr::Fatal(format!("未知帧 {other}"))),
            }
        }
    }

    fn read_exact(&mut self, buf: &mut [u8]) -> Result<(), WsErr> {
        let mut offset = 0;
        if !self.pending.is_empty() {
            let count = self.pending.len().min(buf.len());
            buf[..count].copy_from_slice(&self.pending[..count]);
            self.pending.drain(..count);
            offset = count;
        }
        let deadline = Instant::now() + Duration::from_secs(20);
        while offset < buf.len() {
            if Instant::now() > deadline {
                return Err(if offset == 0 {
                    WsErr::Timeout
                } else {
                    WsErr::Fatal("调试帧不完整".into())
                });
            }
            match self.stream.read(&mut buf[offset..]) {
                Ok(0) => return Err(WsErr::Fatal("调试连接已关闭".into())),
                Ok(count) => offset += count,
                Err(err)
                    if err.kind() == std::io::ErrorKind::WouldBlock
                        || err.kind() == std::io::ErrorKind::TimedOut =>
                {
                    if offset == 0 {
                        return Err(WsErr::Timeout);
                    }
                    thread::sleep(Duration::from_millis(10));
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
                Err(err) => return Err(WsErr::Fatal(err.to_string())),
            }
        }
        Ok(())
    }
}

fn ws_key() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let bytes = nanos.to_le_bytes();
    let mut raw = [0u8; 16];
    for (index, byte) in raw.iter_mut().enumerate() {
        *byte = bytes[index % 8] ^ (index as u8).wrapping_mul(17);
    }
    base64(&raw)
}

fn base64(data: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    let mut index = 0;
    while index + 3 <= data.len() {
        let value = ((data[index] as u32) << 16)
            | ((data[index + 1] as u32) << 8)
            | data[index + 2] as u32;
        out.push(TABLE[((value >> 18) & 63) as usize] as char);
        out.push(TABLE[((value >> 12) & 63) as usize] as char);
        out.push(TABLE[((value >> 6) & 63) as usize] as char);
        out.push(TABLE[(value & 63) as usize] as char);
        index += 3;
    }
    if index < data.len() {
        let mut value = (data[index] as u32) << 16;
        let mut count = 1;
        if index + 1 < data.len() {
            value |= (data[index + 1] as u32) << 8;
            count = 2;
        }
        out.push(TABLE[((value >> 18) & 63) as usize] as char);
        out.push(TABLE[((value >> 12) & 63) as usize] as char);
        if count == 2 {
            out.push(TABLE[((value >> 6) & 63) as usize] as char);
            out.push('=');
        } else {
            out.push('=');
            out.push('=');
        }
    }
    out
}

#[cfg(test)]
mod v6_error_tests {
    use super::*;
    #[test]
    fn v7_bidi_resource_errors_keep_the_class_without_copying_browser_messages() {
        let error = json!({"error":"unknown error","message":"out of memory at https://private.example/?token=secret"});
        assert_eq!(protocol_error(&error).as_deref(), Some("Firefox 协议错误：unknown error（浏览器内存不足）"));
        assert_eq!(protocol_error(&json!({"error":"no such frame","message":"private-page-title"})).as_deref(), Some("Firefox 协议错误：no such frame"));
        assert_eq!(protocol_error(&json!({"result":{}})), None);
        let cdp = json!({"code":-32000,"message":"original CDP error"});
        assert_eq!(protocol_error(&json!({"error":cdp})), Some(cdp.to_string()));
    }
    fn session(capture:bool)->ChromeSession {
        let mut session=ChromeSession::from_script(Box::new(move |_| Ok(if capture {
            json!({"name":"Error","message":"Script error."})
        }else{json!("Error")})),Arc::new(AtomicBool::new(false)),Arc::new(Mutex::new(None)));
        session.watch_errors=true;
        session.ignore_page_exception=true;
        session.error_capture=capture.then_some(0);
        session.inbox=vec![
            json!({"method":"Runtime.exceptionThrown","params":{"exceptionDetails":{"text":"Uncaught (in promise)","exception":{"className":"TypeError","description":"TypeError: unrelated rejection"}}}}),
            json!({"method":"Runtime.exceptionThrown","params":{"exceptionDetails":{"text":"Uncaught","exception":{"className":"SyntaxError","description":"SyntaxError: invalid JSON private-marker\n    at example.js:2"}}}}),
            json!({"method":"Runtime.exceptionThrown","params":{"exceptionDetails":{"text":"Uncaught","exception":{"className":"RangeError","description":"RangeError: later error"}}}}),
        ];
        session
    }
    #[test]
    fn v6_explicit_error_capture_recovers_the_first_native_message_without_stack_or_stale_errors() {
        let mut session=session(true);
        let detail=session.check_page_error().unwrap().unwrap();
        assert!(detail.ends_with("SyntaxError"),"{detail}");
        assert!(!detail.contains("private-marker"));
        assert_eq!(session.plan_values[&0],json!({"name":"SyntaxError","message":"invalid JSON private-marker"}));
        assert!(session.inbox.is_empty());
    }
    #[test]
    fn v6_default_error_reports_never_copy_native_messages() {
        let mut session=session(false);
        session.ignore_page_exception=false;
        assert_eq!(session.check_page_error().unwrap_err(),"页面未捕获异常：SyntaxError");
        assert!(session.plan_values.is_empty());
    }
}

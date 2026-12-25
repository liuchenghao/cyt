use std::collections::HashSet;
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

#[derive(Debug, Clone)]
pub(crate) struct Locator {
    pub kind: String,
    pub selector: Option<String>,
    pub text: Option<String>,
    pub finds: Vec<String>,
    pub filter: Option<String>,
    pub parents: Option<String>,
    pub index: Option<i64>,
    pub inner_text: Option<String>,
    pub attr: Option<String>,
    pub text_regex: bool,
    /// 链式操作序列：find/filter/parents/eq/first/last 按调用顺序记录，
    /// 查询时严格按此顺序执行。Cypress 的这些命令语义依赖先后顺序
    /// （如 `get(A).filter(B).first().find(C)` 是先筛卡片再在卡片内找），
    /// 不能像旧实现那样固定按 finds→filter→parents→index 执行。
    pub ops: Vec<Value>,
}

impl Locator {
    pub(crate) fn css(selector: String) -> Self {
        Self {
            kind: "css".into(),
            selector: Some(selector),
            text: None,
            finds: Vec::new(),
            filter: None,
            parents: None,
            index: None,
            inner_text: None,
            attr: None,
            text_regex: false,
            ops: Vec::new(),
        }
    }

    pub(crate) fn text(selector: Option<String>, text: String) -> Self {
        let (text, text_regex) = split_text_pattern(text);
        Self {
            kind: "text".into(),
            selector,
            text: Some(text),
            finds: Vec::new(),
            filter: None,
            parents: None,
            index: None,
            inner_text: None,
            attr: None,
            text_regex,
            ops: Vec::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) enum Subject {
    Element(Locator),
    Page(String),
    Cookie(String),
    Text(String),
    Hits(String),
    Exchange { url: String, body: String },
}

/// 条件拦截的分支：当 URL query[key] == value 时用本分支的 status/body。
#[derive(Debug, Clone)]
struct RouteBranch {
    key: String,
    value: String,
    status: u16,
    body: String,
}

struct Route {
    method: String,
    pattern: String,
    status: u16,
    body: String,
    alias: String,
    delay: u64,
    hits: u32,
    waited: u32,
    last_url: String,
    last_body: String,
    /// query 条件分支（来自 `if (String(req.query.k)==='V') reply(A) … reply(B)`）。
    /// 空 = 静态单 body（绝大多数拦截），非空 = 请求时按 query 匹配分支。
    branches: Vec<RouteBranch>,
}

/// 从 URL 里取 query 参数值（不依赖完整 URL 解析，容忍相对/绝对地址）。
fn query_param(url: &str, key: &str) -> Option<String> {
    let query = url.split_once('?').map(|(_, q)| q).unwrap_or("");
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key {
            return Some(percent_decode(v));
        }
    }
    None
}

/// 最小 percent-decode（+ 转空格、%XX 十六进制），足够还原 `String(req.query.k)` 比较值。
fn percent_decode(v: &str) -> String {
    let bytes = v.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(byte) => {
                        out.push(byte);
                        i += 3;
                    }
                    Err(_) => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            other => {
                out.push(other);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

/// 按请求 URL 的 query 选定分支；无匹配分支时用 Route 自身的 status/body（默认）。
fn resolve_route_body(route: &Route, url: &str) -> (u16, String) {
    if route.branches.is_empty() {
        return (route.status, route.body.clone());
    }
    for branch in &route.branches {
        if let Some(actual) = query_param(url, &branch.key) {
            if actual == branch.value {
                return (branch.status, branch.body.clone());
            }
        }
    }
    (route.status, route.body.clone())
}

fn note_hit(route: &mut Route, url: &str, body: &str) {
    route.hits += 1;
    route.last_url = url.to_string();
    route.last_body = body.to_string();
}

#[derive(Debug, Clone)]
pub(crate) struct QueryState {
    pub found: bool,
    pub visible: bool,
    pub text: String,
    pub value: String,
    pub disabled: bool,
    pub checked: bool,
    pub classes: String,
    pub empty: bool,
    pub attr: String,
    pub attr_found: bool,
    pub length: i64,
    pub reason: Option<String>,
}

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
    fetch_on: bool,
    inbox: Vec<Value>,
    ignored: HashSet<u64>,
    context: Option<String>,
    script: Option<Box<dyn FnMut(&str) -> Result<Value, String> + Send>>,
}

impl ChromeSession {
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
                    fetch_on: false,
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
            fetch_on: false,
            inbox: Vec::new(),
            ignored: HashSet::new(),
            context: None,
            script: Some(script),
        }
    }

    pub(crate) fn prepare_reuse(&mut self) -> Result<(), String> {
        self.routes.clear();
        self.inbox.clear();
        if self.script.is_some() {
            self.publish_script_routes()?;
        }
        Ok(())
    }

    pub(crate) fn navigate(&mut self, url: &str) -> Result<(), String> {
        if self.script.is_some() {
            let literal = serde_json::to_string(url).unwrap_or_else(|_| "\"\"".into());
            return self.leave(&format!("location.replace({literal})"));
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
            return self.leave("location.reload()");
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
        self.eval_state(subject, "query", "")
    }

    pub(crate) fn act(&mut self, subject: &Subject, action: &str, extra: &str) -> Result<QueryState, String> {
        self.eval_state(subject, action, extra)
    }

    fn wait_ready(&mut self) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if self.stopped() {
                return Err("已停止".into());
            }
            if Instant::now() > deadline {
                return Err("页面没有加载完".into());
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

    fn leave(&mut self, statement: &str) -> Result<(), String> {
        let before = self.eval_retry("location.href")?;
        let before = before.as_str().unwrap_or("").to_string();
        self.eval_retry("document.documentElement && (document.documentElement.dataset.tauriNav='1')")?;
        match self.eval(statement) {
            Ok(_) => {}
            Err(err) if transient(&err) => {}
            Err(err) => return Err(err),
        }
        self.wait_motion(&before)
    }

    fn eval_retry(&mut self, expression: &str) -> Result<Value, String> {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if self.stopped() {
                return Err("已停止".into());
            }
            if Instant::now() > deadline {
                return Err("页面没有加载完".into());
            }
            match self.eval(expression) {
                Ok(value) => return Ok(value),
                Err(err) if transient(&err) => thread::sleep(Duration::from_millis(40)),
                Err(err) => return Err(err),
            }
        }
    }

    fn wait_motion(&mut self, before: &str) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if self.stopped() {
                return Err("已停止".into());
            }
            if Instant::now() > deadline {
                return Err("页面没有加载完".into());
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
            if moved && ready && href != "about:blank" {
                thread::sleep(Duration::from_millis(40));
                return Ok(());
            }
            thread::sleep(Duration::from_millis(40));
        }
    }

    fn eval_state(&mut self, subject: &Subject, action: &str, extra: &str) -> Result<QueryState, String> {
        let Subject::Element(locator) = subject else {
            return Err("这个命令需要元素".into());
        };
        let value = self.eval(&script(locator, action, extra))?;
        Ok(state_from(&value))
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
            if Instant::now() > deadline {
                return Err(format!("{method} 超时"));
            }
            if let Some(index) = self.inbox.iter().position(|value| {
                value.get("id").and_then(|item| item.as_u64()) == Some(id)
            }) {
                let value = self.inbox.remove(index);
                if let Some(err) = value.get("error") {
                    return Err(err.to_string());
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
                if let Some(err) = value.get("error") {
                    return Err(err.to_string());
                }
                return Ok(value);
            }
            self.inbox.push(value);
        }
    }

    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }

    pub(crate) fn stub(&mut self, method: &str, pattern: &str, raw: &str) -> Result<(), String> {
        if self.script.is_some() {
            let (status, body, delay, branches) = split_stub_branches(raw);
            self.routes.push(Route {
                method: method.to_string(),
                pattern: pattern.to_string(),
                status,
                body,
                alias: String::new(),
                delay,
                hits: 0,
                waited: 0,
                last_url: String::new(),
                last_body: String::new(),
                branches,
            });
            return self.publish_script_routes();
        }
        if self.context.is_some() && !self.fetch_on {
            self.call(
                "session.subscribe",
                json!({ "events": ["network.beforeRequestSent"] }),
            )?;
            self.call(
                "network.addIntercept",
                json!({ "phases": ["beforeRequestSent"] }),
            )?;
            self.fetch_on = true;
        }
        if !self.fetch_on {
            self.call(
                "Fetch.enable",
                json!({ "patterns": [{ "urlPattern": "*", "requestStage": "Request" }] }),
            )?;
            self.fetch_on = true;
        }
        let (status, body, delay, branches) = split_stub_branches(raw);
        self.routes.push(Route {
            method: method.to_string(),
            pattern: pattern.to_string(),
            status,
            body,
            alias: String::new(),
            delay,
            hits: 0,
            waited: 0,
            last_url: String::new(),
            last_body: String::new(),
            branches,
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
        if self.script.is_some() {
            return self.publish_script_routes();
        }
        Ok(())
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
                        "alias": route.alias,
                        "delay": route.delay,
                        // query 条件分支也下发给 WebView 的 JS 拦截，
                        // 否则 WebView 模式仍返回静态默认 body（survey 数据丢失）。
                        "branches": route.branches.iter().map(|b| {
                            json!({
                                "key": b.key,
                                "value": b.value,
                                "status": b.status,
                                "body": b.body,
                            })
                        }).collect::<Vec<_>>(),
                    })
                })
                .collect::<Vec<_>>(),
        )
        .map_err(|err| err.to_string())?;
        self.eval(&format!("\u{1}{payload}"))?;
        Ok(())
    }

    fn absorb_hits(&mut self) -> Result<(), String> {
        let value = self.eval(
            "(function(){ var list = window.__tttHits || []; window.__tttHits = []; return list; })()",
        )?;
        let Some(list) = value.as_array() else {
            return Ok(());
        };
        for item in list {
            let alias = item
                .as_str()
                .or_else(|| item.get("alias").and_then(|value| value.as_str()))
                .unwrap_or("")
                .to_string();
            if alias.is_empty() {
                continue;
            }
            let url = item.get("url").and_then(|value| value.as_str()).unwrap_or("");
            let body = item.get("body").and_then(|value| value.as_str()).unwrap_or("");
            if let Some(route) = self.routes.iter_mut().rev().find(|route| route.alias == alias) {
                note_hit(route, url, body);
            }
        }
        Ok(())
    }

    pub(crate) fn alias_hits(&mut self, alias: &str) -> Result<i64, String> {
        if self.script.is_some() {
            self.absorb_hits()?;
        }
        self.routes
            .iter()
            .rev()
            .find(|route| route.alias == alias)
            .map(|route| i64::from(route.hits))
            .ok_or_else(|| format!("没有名为 {alias} 的拦截"))
    }

    pub(crate) fn latest_hits(&mut self) -> Result<i64, String> {
        if self.script.is_some() {
            self.absorb_hits()?;
        }
        self.routes
            .iter()
            .rev()
            .find(|route| !route.alias.is_empty())
            .map(|route| i64::from(route.hits))
            .ok_or_else(|| "没有拦截".to_string())
    }

    pub(crate) fn last_exchange(&self, alias: &str) -> Option<(String, String)> {
        self.routes
            .iter()
            .rev()
            .find(|route| route.alias == alias)
            .map(|route| (route.last_url.clone(), route.last_body.clone()))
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

    pub(crate) fn wait_alias(&mut self, alias: &str, stop: &AtomicBool) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if stop.load(Ordering::Relaxed) {
                return Err("已停止".into());
            }
            if Instant::now() > deadline {
                return Err(format!("等待 @{alias} 超时"));
            }
            if self.script.is_some() {
                self.absorb_hits()?;
            }
            let state = self
                .routes
                .iter()
                .rev()
                .find(|route| route.alias == alias)
                .map(|route| route.hits > route.waited);
            match state {
                None => return Err(format!("没有名为 {alias} 的拦截")),
                Some(true) => {
                    if let Some(route) = self.routes.iter_mut().rev().find(|route| route.alias == alias)
                    {
                        route.waited += 1;
                    }
                    return Ok(());
                }
                Some(false) => {}
            }
            let _ = self.eval("void 0");
            thread::sleep(Duration::from_millis(40));
        }
    }

    pub(crate) fn clear_cookies(&mut self) -> Result<(), String> {
        if self.script.is_some() {
            self.eval("document.cookie.split(';').forEach(function (item) { var name = item.split('=')[0].trim(); if (name) document.cookie = name + '=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/'; });")?;
            return Ok(());
        }
        if self.context.is_some() {
            self.call("storage.deleteCookies", json!({ "filter": {} }))?;
            return Ok(());
        }
        let _ = self.call("Network.clearBrowserCookies", json!({}));
        let _ = self.eval(
            "document.cookie.split(';').forEach(function (item) { var name = item.split('=')[0].trim(); if (name) document.cookie = name + '=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/'; });",
        );
        Ok(())
    }

    pub(crate) fn clear_storage(&mut self) -> Result<(), String> {
        let _ = self.eval("localStorage.clear(); sessionStorage.clear();");
        Ok(())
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
            json!({ "name": name, "value": value, "url": url }),
        )?;
        Ok(())
    }

    pub(crate) fn cookie(&mut self, name: &str) -> Result<Option<String>, String> {
        if self.script.is_some() {
            return self.cookie_from_document(name);
        }
        if self.context.is_some() {
            let response = self.call("storage.getCookies", json!({}))?;
            if let Some(list) = response["result"]["cookies"].as_array() {
                if let Some(found) = list.iter().find(|item| item["name"].as_str() == Some(name)) {
                    return Ok(cookie_text(&found["value"]));
                }
            }
            return Ok(None);
        }
        let response = self.call("Network.getCookies", json!({}))?;
        if let Some(list) = response["result"]["cookies"].as_array() {
            if let Some(found) = list.iter().find(|item| item["name"].as_str() == Some(name)) {
                return Ok(found["value"].as_str().map(str::to_string));
            }
        }
        self.cookie_from_document(name)
    }

    fn cookie_from_document(&mut self, name: &str) -> Result<Option<String>, String> {
        let raw = self.eval("document.cookie")?;
        let raw = raw.as_str().unwrap_or("");
        for part in raw.split(';') {
            let mut pieces = part.trim().splitn(2, '=');
            if pieces.next() == Some(name) {
                return Ok(Some(pieces.next().unwrap_or("").to_string()));
            }
        }
        Ok(None)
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
        let posted = event
            .pointer("/params/request/postData")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string();
        let prepared = self
            .routes
            .iter_mut()
            .rev()
            .find(|route| method.eq_ignore_ascii_case(&route.method) && url_matches(&route.pattern, &url))
            .map(|route| {
                note_hit(route, &url, &posted);
                let (status, body) = resolve_route_body(route, &url);
                (status, b64(body.as_bytes()))
            });
        if let Some((status, body)) = prepared {
            let id = self.send_only(
                "Fetch.fulfillRequest",
                json!({
                    "requestId": request_id,
                    "responseCode": status,
                    "responseHeaders": [{ "name": "Content-Type", "value": "application/json; charset=utf-8" }, { "name": "Access-Control-Allow-Origin", "value": "*" }],
                    "body": body
                }),
            )?;
            self.ignored.insert(id);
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
        let prepared = self
            .routes
            .iter_mut()
            .rev()
            .find(|route| method.eq_ignore_ascii_case(&route.method) && url_matches(&route.pattern, &url))
            .map(|route| {
                note_hit(route, &url, "");
                let (status, body) = resolve_route_body(route, &url);
                (status, b64(body.as_bytes()))
            });
        if let Some((status, body)) = prepared {
            let id = self.send_only(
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
            self.ignored.insert(id);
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FinderSpec<'a> {
    kind: &'a str,
    selector: Option<&'a str>,
    text: Option<&'a str>,
    ops: &'a [Value],
    inner_text: Option<&'a str>,
    attr: Option<&'a str>,
    text_regex: bool,
}

fn script(locator: &Locator, action: &str, extra: &str) -> String {
    let spec = FinderSpec {
        kind: &locator.kind,
        selector: locator.selector.as_deref(),
        text: locator.text.as_deref(),
        ops: &locator.ops,
        inner_text: locator.inner_text.as_deref(),
        attr: locator.attr.as_deref(),
        text_regex: locator.text_regex,
    };
    let spec = serde_json::to_string(&spec).unwrap_or_else(|_| "{}".into());
    let action = serde_json::to_string(action).unwrap_or_else(|_| "\"query\"".into());
    let extra = serde_json::to_string(extra).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function() {{
  const spec = {spec};
  const action = {action};
  const extra = {extra};
  function textOf(el) {{ return (el.innerText || el.textContent || ''); }}
  function depthOf(el) {{
    let d = 0;
    let cur = el;
    while (cur) {{ d++; cur = cur.parentElement; }}
    return d;
  }}
  function smallest(list, needle) {{
    let best = null;
    let bestLen = Infinity;
    let bestVisible = false;
    let bestDepth = -1;
    for (const el of list) {{
      if (!el) continue;
      const t = textOf(el);
      const matched = spec.textRegex ? new RegExp(needle).test(t) : t.includes(needle);
      if (!matched) continue;
      const shown = visible(el);
      const d = depthOf(el);
      // 优先可见；其次文本更短；长度完全相同则优先更深（内层）元素。
      // Cypress 的 contains 返回最内层匹配：如 td 只含一个 span，两者文本等长，
      // 应返回 span 而非 td，否则后续 .parents('td') 找不到祖先。
      if (!best
        || (shown && !bestVisible)
        || (shown === bestVisible && t.length < bestLen)
        || (shown === bestVisible && t.length === bestLen && d > bestDepth)) {{
        best = el;
        bestLen = t.length;
        bestVisible = shown;
        bestDepth = d;
      }}
    }}
    return best;
  }}
  function visible(el) {{
    if (!el) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }}
  function queryAll(root, sel) {{
    if (!sel) return [];
    const visibleOnly = sel.indexOf(':visible') !== -1;
    const parts = sel.replace(/:visible/g, '').split(',').map((item) => item.trim()).filter(Boolean);
    const nodes = [];
    const scope = root || document;
    for (const part of parts) {{
      try {{ nodes.push(...scope.querySelectorAll(part)); }} catch (e) {{}}
    }}
    return visibleOnly ? nodes.filter((node) => visible(node)) : nodes;
  }}
  function base() {{
    if (spec.kind === 'text') {{
      const pool = spec.selector
        ? queryAll(document, spec.selector)
        : [document.body, ...document.querySelectorAll('body *')];
      const best = smallest(pool, spec.text || '');
      return best ? [best] : [];
    }}
    if (!spec.selector) return [];
    return queryAll(document, spec.selector);
  }}
  let nodes = base();
  // 严格按链式调用顺序执行 find/filter/parents/index。Cypress 这些命令的语义
  // 依赖先后：如 get(卡).filter(文本).first().find(输入) 是先筛出卡片、取第一张、
  // 再在卡片内找输入；若固定先 find 后 filter 会把 filter 作用到错误的节点集上。
  for (const op of spec.ops || []) {{
    if (op.op === 'find') {{
      nodes = nodes.flatMap((node) => queryAll(node, op.sel));
    }} else if (op.op === 'filter') {{
      const arg = op.arg || '';
      if (arg === ':visible') nodes = nodes.filter((node) => visible(node));
      else if (arg.charCodeAt(0) === 5) {{
        const needle = arg.slice(1);
        nodes = nodes.filter((node) => (node.textContent || '').includes(needle));
      }}
      else nodes = nodes.filter((node) => node.matches(arg));
    }} else if (op.op === 'parents') {{
      nodes = nodes.map((node) => {{
        let cur = node && node.parentElement;
        while (cur) {{
          if (cur.matches(op.sel)) return cur;
          cur = cur.parentElement;
        }}
        return null;
      }}).filter(Boolean);
    }} else if (op.op === 'index') {{
      const i = op.i < 0 ? nodes.length + op.i : op.i;
      nodes = i >= 0 && nodes[i] ? [nodes[i]] : [];
    }}
  }}
  if (spec.innerText) {{
    const pool = nodes.flatMap((node) => [node, ...node.querySelectorAll('*')]);
    const best = smallest(pool, spec.innerText);
    nodes = best ? [best] : [];
  }}
  const el = nodes[0] || null;
  const matchCount = nodes.length;
  function pack(reason) {{
    const attrFound = !!(el && spec.attr && el.hasAttribute(spec.attr));
    return {{
      found: !!el,
      visible: visible(el),
      text: el ? textOf(el).trim() : '',
      value: el && ('value' in el) ? String(el.value) : '',
      disabled: !!(el && (el.disabled || el.getAttribute('aria-disabled') === 'true')),
      checked: !!(el && el.checked),
      classes: el && el.classList ? [...el.classList].join(' ') : '',
      empty: el ? (textOf(el).trim() === '' && (!('value' in el) || String(el.value) === '')) : false,
      attr: attrFound ? String(el.getAttribute(spec.attr) ?? '') : '',
      attrFound,
      length: matchCount,
      reason
    }};
  }}
  function writeValue(node, next, typed) {{
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {{
      const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(node, next); else node.value = next;
      node.dispatchEvent(new InputEvent('input', {{ bubbles:true, data:typed, inputType: typed ? 'insertText' : 'deleteContentBackward' }}));
      node.dispatchEvent(new Event('change', {{ bubbles:true }}));
      return;
    }}
    node.textContent = next;
    node.dispatchEvent(new InputEvent('input', {{ bubbles:true }}));
  }}
  if (action === 'query') return pack(null);
  if (!el || (!visible(el) && action !== 'force')) return pack(null);
  if (action === 'force') {{
    const opts = {{ bubbles: true, cancelable: true, view: window }};
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.dispatchEvent(new MouseEvent('click', opts));
    return pack(null);
  }}
  if (action === 'click') {{ el.click(); return pack(null); }}
  if (action === 'dblclick') {{
    el.dispatchEvent(new MouseEvent('click', {{ bubbles:true }}));
    el.dispatchEvent(new MouseEvent('click', {{ bubbles:true }}));
    el.dispatchEvent(new MouseEvent('dblclick', {{ bubbles:true }}));
    return pack(null);
  }}
  if (action === 'rightclick') {{
    el.dispatchEvent(new MouseEvent('contextmenu', {{ bubbles:true, button:2, cancelable:true }}));
    return pack(null);
  }}
  if (action === 'check' || action === 'uncheck') {{
    if (!(el instanceof HTMLInputElement) || (el.type !== 'checkbox' && el.type !== 'radio')) return pack('元素不能勾选');
    const want = action === 'check';
    if (el.checked !== want) el.click();
    return pack(el.checked === want ? null : '勾选状态没有改变');
  }}
  if (action === 'select') {{
    if (!(el instanceof HTMLSelectElement)) return pack('元素不是 select');
    const option = [...el.options].find((item) => item.value === extra) || [...el.options].find((item) => textOf(item).trim() === extra);
    if (!option) return pack('没有这个选项');
    el.value = option.value;
    el.dispatchEvent(new Event('input', {{ bubbles:true }}));
    el.dispatchEvent(new Event('change', {{ bubbles:true }}));
    return pack(null);
  }}
  if (action === 'focus') {{
    if (el === document.body) return pack(null);
    el.focus();
    return pack(document.activeElement === el ? null : '元素不能获得焦点');
  }}
  if (action === 'blur') {{
    el.dispatchEvent(new FocusEvent('blur', {{ bubbles: false }}));
    if (document.activeElement === el) el.blur();
    return pack(null);
  }}
  if (action === 'scroll') {{ el.scrollIntoView({{ block:'center', inline:'center' }}); return pack(null); }}
  if (action === 'submit') {{
    const form = el instanceof HTMLFormElement ? el : el.form;
    if (!form) return pack('元素不在表单里');
    if (typeof form.requestSubmit === 'function') form.requestSubmit(); else form.submit();
    return pack(null);
  }}
  if (action === 'clear') {{
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) return pack('元素不能输入');
    el.focus();
    writeValue(el, '', '');
    return pack(null);
  }}
  if (action === 'set') {{
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) return pack('元素不能输入');
    el.focus();
    writeValue(el, extra, extra);
    return pack(null);
  }}
  if (action === 'input' || action === 'change') {{
    el.dispatchEvent(new Event(action, {{ bubbles: true }}));
    return pack(null);
  }}
  // trigger 支持的鼠标类事件：element-ui 的 el-tooltip 靠 mouseenter/mouseover 拉起 popper
  const mouseActions = ['mouseenter', 'mouseleave', 'mouseover', 'mouseout', 'mousedown', 'mouseup'];
  if (mouseActions.includes(action)) {{
    el.dispatchEvent(new MouseEvent(action, {{ bubbles: true, cancelable: true, view: window }}));
    return pack(null);
  }}
  if (action === 'focus') {{
    el.focus();
    el.dispatchEvent(new FocusEvent('focus', {{ bubbles: false }}));
    return pack(null);
  }}
  if (action === 'blur') {{
    el.dispatchEvent(new FocusEvent('blur', {{ bubbles: false }}));
    return pack(null);
  }}
  if (action === 'type') {{
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) return pack('元素不能输入');
    const enter = extra.endsWith('{{enter}}');
    const typed = enter ? extra.slice(0, -7) : extra;
    el.focus();
    const next = (el.isContentEditable ? textOf(el) : String(el.value || '')) + typed;
    writeValue(el, next, typed);
    if (enter) {{
      const key = {{ key:'Enter', code:'Enter', keyCode:13, which:13, bubbles:true }};
      el.dispatchEvent(new KeyboardEvent('keydown', key));
      el.dispatchEvent(new KeyboardEvent('keypress', key));
      el.dispatchEvent(new KeyboardEvent('keyup', key));
    }}
    return pack(null);
  }}
  return pack('不支持的动作');
}})()"#
    )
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
fn split_stub_branches(raw: &str) -> (u16, String, u64, Vec<RouteBranch>) {
    let Some(rest) = raw.strip_prefix('\u{7}') else {
        let (status, body, delay) = split_stub(raw);
        return (status, body, delay, Vec::new());
    };
    let Ok(value) = serde_json::from_str::<Value>(rest) else {
        let (status, body, delay) = split_stub(raw);
        return (status, body, delay, Vec::new());
    };
    let Some(branches) = value.get("branches").and_then(|item| item.as_array()) else {
        let (status, body, delay) = split_stub(raw);
        return (status, body, delay, Vec::new());
    };
    let mut route_branches: Vec<RouteBranch> = Vec::new();
    let mut default: Option<(u16, String, u64)> = None;
    for item in branches {
        let Some(reply) = item.get("reply") else {
            continue;
        };
        let reply_raw = reply.to_string();
        let (status, body, delay) = split_stub(&reply_raw);
        let key = item.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let bvalue = item.get("value").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let is_default = item.get("default").and_then(|v| v.as_bool()).unwrap_or(false) || key.is_empty();
        if is_default {
            // 默认分支：填 Route 自身的 status/body（无匹配分支时用）
            if default.is_none() {
                default = Some((status, body, delay));
            }
        } else {
            route_branches.push(RouteBranch { key, value: bvalue, status, body });
        }
    }
    let (status, body, delay) = default.unwrap_or_else(|| split_stub(raw));
    (status, body, delay, route_branches)
}

fn split_text_pattern(raw: String) -> (String, bool) {
    match raw.strip_prefix('\u{2}') {
        Some(pattern) => (pattern.to_string(), true),
        None => (raw, false),
    }
}

fn url_matches(pattern: &str, url: &str) -> bool {
    let pattern = pattern
        .trim()
        .trim_start_matches("**/")
        .trim_start_matches('*');
    let pattern = pattern.strip_suffix('*').unwrap_or(pattern);
    !pattern.is_empty() && url.contains(pattern)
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

fn state_from(value: &Value) -> QueryState {
    QueryState {
        found: value.get("found").and_then(|item| item.as_bool()).unwrap_or(false),
        visible: value.get("visible").and_then(|item| item.as_bool()).unwrap_or(false),
        text: value.get("text").and_then(|item| item.as_str()).unwrap_or("").to_string(),
        value: value.get("value").and_then(|item| item.as_str()).unwrap_or("").to_string(),
        disabled: value.get("disabled").and_then(|item| item.as_bool()).unwrap_or(false),
        checked: value.get("checked").and_then(|item| item.as_bool()).unwrap_or(false),
        classes: value.get("classes").and_then(|item| item.as_str()).unwrap_or("").to_string(),
        empty: value.get("empty").and_then(|item| item.as_bool()).unwrap_or(false),
        attr: value.get("attr").and_then(|item| item.as_str()).unwrap_or("").to_string(),
        attr_found: value.get("attrFound").and_then(|item| item.as_bool()).unwrap_or(false),
        length: value.get("length").and_then(|item| item.as_i64()).unwrap_or(0),
        reason: value
            .get("reason")
            .and_then(|item| item.as_str())
            .filter(|item| !item.is_empty())
            .map(str::to_string),
    }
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

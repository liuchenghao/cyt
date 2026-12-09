use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::json;
use url::Url;

use crate::cdp::{ChromeSession, Locator, QueryState, Subject};
use crate::project::load_project;
use crate::server::StaticServer;
use crate::spec::{parse_spec, Call, TestCase};

const COMMAND_TIMEOUT: Duration = Duration::from_millis(4_000);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunEvent {
    pub id: u64,
    pub phase: String,
    pub status: String,
    pub spec: String,
    pub test: String,
    pub command: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub spec: String,
    pub name: String,
    pub status: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    pub passed: u32,
    pub failed: u32,
    pub cancelled: bool,
    pub tests: Vec<TestResult>,
}

pub struct Until {
    pub spec: String,
    pub test: String,
    pub command: u32,
}

struct HeldSession {
    browser: PathBuf,
    session: ChromeSession,
}

pub struct LiveSession {
    inner: Mutex<Option<HeldSession>>,
}

impl LiveSession {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }

    pub fn clear(&self) {
        let mut slot = self.inner.lock().unwrap_or_else(|err| err.into_inner());
        slot.take();
    }

    fn take_for(&self, browser: &Path) -> Option<ChromeSession> {
        let mut slot = self.inner.lock().unwrap_or_else(|err| err.into_inner());
        match slot.take() {
            Some(held) if held.browser == browser => Some(held.session),
            Some(held) => {
                drop(held);
                None
            }
            None => None,
        }
    }

    fn store(&self, browser: &Path, session: ChromeSession) {
        let mut slot = self.inner.lock().unwrap_or_else(|err| err.into_inner());
        *slot = Some(HeldSession {
            browser: browser.to_path_buf(),
            session,
        });
    }
}

pub struct RunOptions {
    pub project: PathBuf,
    pub specs: Vec<String>,
    pub browser: PathBuf,
    pub headless: bool,
    pub base_url: Option<String>,
    pub stop: Arc<AtomicBool>,
    pub pid: Arc<Mutex<Option<u32>>>,
    pub page: Option<Box<dyn FnMut(&str) -> Result<serde_json::Value, String> + Send>>,
    pub until: Option<Until>,
    pub hold: Option<Arc<LiveSession>>,
}

enum StepError {
    Stopped,
    Pinned,
    Failed(String),
}

struct StopAt {
    left: u32,
    finish_body: bool,
}

pub fn probe_browser(browser: &Path) -> Result<String, String> {
    if browser == Path::new("webview://tauri") {
        let version = crate::project::webkit_version();
        return Ok(if version.is_empty() {
            "WebKit".into()
        } else {
            format!("WebKit {version}")
        });
    }
    let session = ChromeSession::launch(
        browser,
        true,
        Arc::new(AtomicBool::new(false)),
        Arc::new(Mutex::new(None)),
    )?;
    Ok(session.version.clone())
}

pub fn run_project(mut options: RunOptions, report: &dyn Fn(RunEvent)) -> Result<RunSummary, String> {
    let project = load_project(&options.project)?;
    let override_url = options
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let configured = override_url.or(project.base_url.clone());
    let (base_url, server) = prepare_base(configured.as_deref(), Path::new(&project.root))?;
    emit(
        report,
        RunEvent {
            id: 0,
            phase: "base".into(),
            status: "info".into(),
            spec: String::new(),
            test: String::new(),
            command: String::new(),
            detail: base_url.clone(),
        },
    );
    let mut summary = RunSummary {
        passed: 0,
        failed: 0,
        cancelled: false,
        tests: Vec::new(),
    };
    let specs = if options.specs.is_empty() {
        project.specs.clone()
    } else {
        options.specs.clone()
    };
    if specs.is_empty() {
        summary.failed = 1;
        summary.tests.push(TestResult {
            spec: String::new(),
            name: "没有规格文件".into(),
            status: "failed".into(),
            error: Some("没有找到 cypress/e2e 下的规格".into()),
        });
        drop(server);
        return Ok(summary);
    }
    let browser = options.browser.clone();
    let mut session = if let Some(mut existing) = options.hold.as_ref().and_then(|hold| hold.take_for(&browser)) {
        match existing.prepare_reuse() {
            Ok(()) => existing,
            Err(_) => open_session(&mut options)?,
        }
    } else {
        open_session(&mut options)?
    };
    // 应用 cypress.config.js 里配置的 viewport。浏览器窗口尺寸是启动时写死的，
    // 与配置不一致会让页面在过小视口里横向溢出、tooltip/校验提示被裁剪，
    // `be.visible` 判负。配置存在时用 Emulation.setDeviceMetricsOverride 对齐。
    if let Some((width, height)) = project.viewport {
        if let Err(err) = session.viewport(width as i64, height as i64) {
            emit(
                report,
                RunEvent {
                    id: 0,
                    phase: "base".into(),
                    status: "info".into(),
                    spec: String::new(),
                    test: String::new(),
                    command: String::new(),
                    detail: format!("应用配置 viewport 失败: {err}"),
                },
            );
        }
    }
    let mut next_id = 1u64;
    for spec in &specs {
        if options.stop.load(Ordering::Relaxed) {
            summary.cancelled = true;
            break;
        }
        if let Some(limit) = &options.until {
            if limit.spec != *spec {
                continue;
            }
        }
        match run_spec(
            &mut session,
            Path::new(&project.root),
            spec,
            &base_url,
            &options.stop,
            options.until.as_ref(),
            report,
            &mut next_id,
        ) {
            Ok(results) => {
                let pinned = results.iter().any(|item| item.status == "pinned");
                record(&mut summary, results);
                if pinned {
                    break;
                }
            }
            Err(StepError::Pinned) => break,
            Err(StepError::Stopped) => {
                summary.cancelled = true;
                break;
            }
            Err(StepError::Failed(message)) => {
                let id = bump(&mut next_id);
                emit(
                    report,
                    event(id, "test", "failed", spec, "运行中断", "", &message),
                );
                summary.failed += 1;
                summary.tests.push(TestResult {
                    spec: spec.clone(),
                    name: "运行中断".into(),
                    status: "failed".into(),
                    error: Some(message),
                });
            }
        }
    }
    if options.until.is_some() && summary.tests.is_empty() && !summary.cancelled {
        summary.failed += 1;
        summary.tests.push(TestResult {
            spec: options.until.as_ref().map(|item| item.spec.clone()).unwrap_or_default(),
            name: "没有找到这一步".into(),
            status: "failed".into(),
            error: Some("规格里没有这条用例".into()),
        });
    }
    if !summary.cancelled {
        if let Some(hold) = options.hold.take() {
            hold.store(&browser, session);
        }
    }
    drop(server);
    Ok(summary)
}

fn open_session(options: &mut RunOptions) -> Result<ChromeSession, String> {
    if options.browser == Path::new("webview://tauri") {
        let page = options.page.take().ok_or("没有可用的系统 WebView")?;
        return Ok(ChromeSession::from_script(
            page,
            Arc::clone(&options.stop),
            Arc::clone(&options.pid),
        ));
    }
    ChromeSession::launch(
        &options.browser,
        options.headless,
        Arc::clone(&options.stop),
        Arc::clone(&options.pid),
    )
}

fn record(summary: &mut RunSummary, results: Vec<TestResult>) {
    for result in results {
        match result.status.as_str() {
            "passed" => summary.passed += 1,
            "pinned" => {}
            _ => summary.failed += 1,
        }
        summary.tests.push(result);
    }
}

fn run_spec(
    session: &mut ChromeSession,
    root: &Path,
    spec: &str,
    base_url: &str,
    stop: &AtomicBool,
    until: Option<&Until>,
    report: &dyn Fn(RunEvent),
    next_id: &mut u64,
) -> Result<Vec<TestResult>, StepError> {
    let path = resolve_spec(root, spec).map_err(StepError::Failed)?;
    let source = fs::read_to_string(&path).map_err(|err| StepError::Failed(format!("{spec}: {err}")))?;
    let tests = match parse_spec(&source) {
        Ok(tests) if tests.is_empty() => {
            return Ok(vec![TestResult {
                spec: spec.to_string(),
                name: "没有可运行的测试".into(),
                status: "failed".into(),
                error: Some("文件里没有 it".into()),
            }]);
        }
        Ok(tests) => tests,
        Err(err) => return Err(StepError::Failed(format!("{spec}: {err}"))),
    };
    let mut results = Vec::new();
    let mut matched = until.is_none();
    for test in tests {
        if stop.load(Ordering::Relaxed) {
            return Err(StepError::Stopped);
        }
        if let Some(limit) = until {
            if limit.test != test.title() {
                continue;
            }
            matched = true;
        }
        let result = run_case(session, spec, &test, base_url, stop, until, report, next_id)?;
        let pinned = result.status == "pinned";
        results.push(result);
        if pinned {
            break;
        }
    }
    if !matched {
        return Err(StepError::Failed("没有找到这条用例".into()));
    }
    Ok(results)
}

fn run_case(
    session: &mut ChromeSession,
    spec: &str,
    test: &TestCase,
    base_url: &str,
    stop: &AtomicBool,
    until: Option<&Until>,
    report: &dyn Fn(RunEvent),
    next_id: &mut u64,
) -> Result<TestResult, StepError> {
    let title = test.title();
    let id = bump(next_id);
    emit(report, event(id, "test", "running", spec, &title, "", ""));
    let mut failure: Option<String> = None;
    let mut stop_at = until.map(|limit| StopAt {
        left: if limit.command == 0 { u32::MAX } else { limit.command },
        finish_body: limit.command == 0,
    });
    for (chains, required, body) in [
        (&test.before, true, false),
        (&test.before_each, true, false),
        (&test.commands, true, true),
        (&test.after_each, false, false),
        (&test.after, false, false),
    ] {
        if stop_at.is_some() && !required {
            continue;
        }
        if required && failure.is_some() {
            continue;
        }
        if let Err(err) = exec_chains(
            session, base_url, chains, spec, &title, stop, report, next_id, &mut stop_at,
        ) {
            match err {
                StepError::Stopped => return Err(StepError::Stopped),
                StepError::Pinned => {
                    emit(report, event(id, "test", "pinned", spec, &title, "", "停在这一步"));
                    return Ok(pinned_result(spec, title));
                }
                StepError::Failed(message) if failure.is_none() => failure = Some(message),
                StepError::Failed(_) => {}
            }
        }
        if body && stop_at.as_ref().is_some_and(|limit| limit.finish_body || limit.left == 0) {
            emit(report, event(id, "test", "pinned", spec, &title, "", "停在这一步"));
            return Ok(pinned_result(spec, title));
        }
    }
    if let Some(message) = failure {
        emit(report, event(id, "test", "failed", spec, &title, "", &message));
        return Ok(TestResult {
            spec: spec.to_string(),
            name: title,
            status: "failed".into(),
            error: Some(message),
        });
    }
    emit(report, event(id, "test", "passed", spec, &title, "", ""));
    Ok(TestResult {
        spec: spec.to_string(),
        name: title,
        status: "passed".into(),
        error: None,
    })
}

fn pinned_result(spec: &str, title: String) -> TestResult {
    TestResult {
        spec: spec.to_string(),
        name: title,
        status: "pinned".into(),
        error: None,
    }
}

fn exec_chains(
    session: &mut ChromeSession,
    base_url: &str,
    chains: &[Vec<Call>],
    spec: &str,
    title: &str,
    stop: &AtomicBool,
    report: &dyn Fn(RunEvent),
    next_id: &mut u64,
    stop_at: &mut Option<StopAt>,
) -> Result<(), StepError> {
    for chain in chains {
        exec_chain(session, base_url, chain, spec, title, stop, report, next_id, stop_at)?;
    }
    Ok(())
}

fn exec_chain(
    session: &mut ChromeSession,
    base_url: &str,
    chain: &[Call],
    spec: &str,
    title: &str,
    stop: &AtomicBool,
    report: &dyn Fn(RunEvent),
    next_id: &mut u64,
    stop_at: &mut Option<StopAt>,
) -> Result<(), StepError> {
    let mut subject: Option<Subject> = None;
    for (index, call) in chain.iter().enumerate() {
        if stop.load(Ordering::Relaxed) {
            return Err(StepError::Stopped);
        }
        if let Some(limit) = stop_at {
            if limit.left == 0 {
                return Err(StepError::Pinned);
            }
            limit.left -= 1;
        }
        let id = bump(next_id);
        let label = format_call(call);
        let defer_exist = chain.get(index + 1).is_some_and(expects_absence);
        emit(report, event(id, "command", "running", spec, title, &label, ""));
        match apply_call(session, base_url, call, &mut subject, stop, defer_exist) {
            Ok(()) => emit(report, event(id, "command", "passed", spec, title, &label, "")),
            Err(StepError::Stopped) => {
                emit(report, event(id, "command", "failed", spec, title, &label, "已停止"));
                return Err(StepError::Stopped);
            }
            Err(StepError::Failed(message)) => {
                emit(report, event(id, "command", "failed", spec, title, &label, &message));
                return Err(StepError::Failed(message));
            }
            Err(StepError::Pinned) => return Err(StepError::Pinned),
        }
    }
    Ok(())
}

fn expects_absence(call: &Call) -> bool {
    matches!(call.method.as_str(), "should" | "and")
        && call.args.first().map(String::as_str) == Some("not.exist")
}

fn apply_call(
    session: &mut ChromeSession,
    base_url: &str,
    call: &Call,
    subject: &mut Option<Subject>,
    stop: &AtomicBool,
    defer_exist: bool,
) -> Result<(), StepError> {
    let budget = Duration::from_millis(call.timeout_ms.unwrap_or(COMMAND_TIMEOUT.as_millis() as u64));
    match call.method.as_str() {
        "visit" => {
            let target = expand_base(&call.args[0], base_url);
            let url = resolve_url(base_url, &target).map_err(StepError::Failed)?;
            session.navigate(&url).map_err(classify)?;
            *subject = None;
            Ok(())
        }
        "reload" => {
            session.reload().map_err(classify)?;
            Ok(())
        }
        "go" => {
            session.go(history_delta(&call.args[0])?).map_err(classify)?;
            Ok(())
        }
        "wait" => {
            if let Some(alias) = call.args[0].strip_prefix('@') {
                session.wait_alias(alias, stop).map_err(classify)?;
                if let Some((url, body)) = session.last_exchange(alias) {
                    *subject = Some(Subject::Exchange { url, body });
                }
                Ok(())
            } else {
                wait_ms(&call.args[0], stop)
            }
        }
        "intercept" => {
            let body = call.args.get(2).map(String::as_str).unwrap_or("{}");
            session
                .stub(&call.args[0], &call.args[1], body)
                .map_err(classify)?;
            *subject = None;
            Ok(())
        }
        "as" => session.alias_last(&call.args[0]).map_err(classify),
        "clearCookies" => session.clear_cookies().map_err(classify),
        "clearLocalStorage" => session.clear_storage().map_err(classify),
        "clearSession" => session.page_eval("sessionStorage.clear()").map(|_| ()).map_err(classify),
        "writeStorage" => {
            let key = serde_json::to_string(&call.args[0]).unwrap_or_else(|_| "\"\"".into());
            let value = serde_json::to_string(&call.args[1]).unwrap_or_else(|_| "\"\"".into());
            session
                .page_eval(&format!("localStorage.setItem({key}, {value})"))
                .map(|_| ())
                .map_err(classify)
        }
        "readStorage" => {
            let key = serde_json::to_string(&call.args[0]).unwrap_or_else(|_| "\"\"".into());
            let value = session
                .page_eval(&format!("localStorage.getItem({key})"))
                .map_err(classify)?;
            *subject = Some(Subject::Text(value.as_str().unwrap_or("").to_string()));
            Ok(())
        }
        "latestHits" => {
            let count = session.latest_hits().map_err(classify)?;
            *subject = Some(Subject::Text(count.to_string()));
            Ok(())
        }
        "setCookie" => {
            let value = if let Some(plain) = call.args[1].strip_prefix('\u{4}') {
                session.encrypt_text(plain).map_err(classify)?
            } else {
                call.args[1].clone()
            };
            session.set_cookie(&call.args[0], &value).map_err(classify)
        }
        "getCookie" => {
            *subject = Some(Subject::Cookie(call.args[0].clone()));
            Ok(())
        }
        "invoke" => match call.args[0].as_str() {
            "val" if call.args.len() >= 2 => {
                act(session, require_element(subject)?, "set", &call.args[1], stop, true, budget)
            }
            "text" if call.args.len() == 1 => {
                let state = session.query(&require_element(subject)?).map_err(classify)?;
                if !state.found {
                    return Err(StepError::Failed("找不到元素".into()));
                }
                *subject = Some(Subject::Text(state.text));
                Ok(())
            }
            other => Err(StepError::Failed(format!("不支持 invoke {other}"))),
        },
        "trigger" => {
            // 允许派发的原生事件名：input/change 用 Event，鼠标类用 MouseEvent，focus/blur 单独处理。
            if !matches!(
                call.args[0].as_str(),
                "input"
                    | "change"
                    | "mouseenter"
                    | "mouseleave"
                    | "mouseover"
                    | "mouseout"
                    | "mousedown"
                    | "mouseup"
                    | "focus"
                    | "blur"
            ) {
                return Err(StepError::Failed(format!("不支持 trigger {}", call.args[0])));
            }
            act(session, require_element(subject)?, &call.args[0], "", stop, true, budget)
        }
        "viewport" => {
            let width = number_arg(&call.args[0])?;
            let height = number_arg(&call.args[1])?;
            session.viewport(width, height).map_err(classify)
        }
        "title" => {
            *subject = Some(Subject::Page("title".into()));
            Ok(())
        }
        "url" => {
            *subject = Some(Subject::Page("url".into()));
            Ok(())
        }
        "location" => {
            let key = call.args.first().map(String::as_str).unwrap_or("href");
            if !matches!(
                key,
                "href" | "pathname" | "hash" | "search" | "host" | "hostname" | "port" | "origin" | "protocol"
            ) {
                return Err(StepError::Failed(format!("不支持的 location {key}")));
            }
            *subject = Some(Subject::Page(key.into()));
            Ok(())
        }
        "get" => {
            if let Some(alias) = call.args[0].strip_prefix('@') {
                let alias = alias.strip_suffix(".all").unwrap_or(alias);
                *subject = Some(Subject::Hits(alias.to_string()));
                return Ok(());
            }
            *subject = Some(Subject::Element(Locator::css(call.args[0].clone())));
            if defer_exist {
                Ok(())
            } else {
                wait_found(session, subject.as_ref().unwrap(), stop, budget)
            }
        }
        "contains" => {
            *subject = Some(contains_subject(call, subject.as_ref()));
            if defer_exist {
                Ok(())
            } else {
                wait_found(session, subject.as_ref().unwrap(), stop, budget)
            }
        }
        "find" | "filter" | "parents" | "eq" | "first" | "last" => {
            refine(subject, call)?;
            if defer_exist {
                Ok(())
            } else {
                wait_found(session, subject.as_ref().unwrap(), stop, budget)
            }
        }
        "click" | "dblclick" | "rightclick" | "check" | "uncheck" | "focus" | "blur" | "submit" => {
            let forced = call.method == "click" && call.force;
            let action = if forced { "force" } else { call.method.as_str() };
            act(session, require_element(subject)?, action, "", stop, !forced, budget)
        }
        "scrollIntoView" => act(session, require_element(subject)?, "scroll", "", stop, true, budget),
        "select" => act(session, require_element(subject)?, "select", &call.args[0], stop, true, budget),
        "type" => act(session, require_element(subject)?, "type", &call.args[0], stop, true, budget),
        "clear" => act(session, require_element(subject)?, "clear", "", stop, true, budget),
        "should" | "and" => assert_should(session, require_subject(subject)?, call, stop, base_url, budget),
        other => Err(StepError::Failed(format!("不支持的命令 {other}"))),
    }
}

fn history_delta(raw: &str) -> Result<i64, StepError> {
    let delta = match raw {
        "back" => -1,
        "forward" => 1,
        other => number_arg(other)?,
    };
    if delta == 0 {
        return Err(StepError::Failed("go 的步数不能是 0".into()));
    }
    Ok(delta)
}

fn number_arg(raw: &str) -> Result<i64, StepError> {
    raw.parse()
        .map_err(|_| StepError::Failed(format!("期望数字，得到 {raw}")))
}

fn wait_ms(raw: &str, stop: &AtomicBool) -> Result<(), StepError> {
    let ms = number_arg(raw)?;
    if !(0..=10_000).contains(&ms) {
        return Err(StepError::Failed("等待需要在 0 到 10000 毫秒之间".into()));
    }
    let deadline = Instant::now() + Duration::from_millis(ms as u64);
    while Instant::now() < deadline {
        if stop.load(Ordering::Relaxed) {
            return Err(StepError::Stopped);
        }
        thread::sleep(Duration::from_millis(20));
    }
    Ok(())
}

fn refine(subject: &mut Option<Subject>, call: &Call) -> Result<(), StepError> {
    let Some(Subject::Element(locator)) = subject else {
        return Err(StepError::Failed("前面没有可作用的元素".into()));
    };
    match call.method.as_str() {
        "find" => {
            locator.finds.push(call.args[0].clone());
            locator.ops.push(json!({ "op": "find", "sel": call.args[0] }));
        }
        "filter" => {
            locator.filter = Some(call.args[0].clone());
            locator.ops.push(json!({ "op": "filter", "arg": call.args[0] }));
        }
        "parents" => {
            locator.parents = Some(call.args[0].clone());
            locator.ops.push(json!({ "op": "parents", "sel": call.args[0] }));
        }
        "eq" => {
            let i = number_arg(&call.args[0])?;
            locator.index = Some(i);
            locator.ops.push(json!({ "op": "index", "i": i }));
        }
        "first" => {
            locator.index = Some(0);
            locator.ops.push(json!({ "op": "index", "i": 0 }));
        }
        "last" => {
            locator.index = Some(-1);
            locator.ops.push(json!({ "op": "index", "i": -1 }));
        }
        _ => {}
    }
    Ok(())
}

fn contains_subject(call: &Call, current: Option<&Subject>) -> Subject {
    match call.args.as_slice() {
        [selector, text] => Subject::Element(Locator::text(Some(selector.clone()), text.clone())),
        [text] => {
            if let Some(Subject::Element(locator)) = current {
                let mut next = locator.clone();
                let (text, text_regex) = match text.strip_prefix('\u{2}') {
                    Some(pattern) => (pattern.to_string(), true),
                    None => (text.clone(), false),
                };
                // contains 的文本收窄作用在前面链式（get/filter/find/parents）产出的节点集上，
                // 由 JS 末尾的 spec.innerText 统一处理；这里不再重置 index/ops，
                // 否则会丢掉链式顺序（如 contains→parents→contains）。
                next.inner_text = Some(text);
                next.text_regex = text_regex;
                Subject::Element(next)
            } else {
                Subject::Element(Locator::text(None, text.clone()))
            }
        }
        _ => Subject::Element(Locator::text(None, String::new())),
    }
}

fn require_subject(subject: &Option<Subject>) -> Result<Subject, StepError> {
    subject
        .clone()
        .ok_or_else(|| StepError::Failed("前面没有可断言的对象".into()))
}

fn require_element(subject: &Option<Subject>) -> Result<Subject, StepError> {
    match subject {
        Some(Subject::Element(_)) => Ok(subject.clone().unwrap()),
        _ => Err(StepError::Failed("前面没有可作用的元素".into())),
    }
}

fn wait_found(
    session: &mut ChromeSession,
    subject: &Subject,
    stop: &AtomicBool,
    budget: Duration,
) -> Result<(), StepError> {
    poll(stop, budget, || session.query(subject).map_err(classify), |state| {
        if state.found {
            Attempt::Done
        } else {
            Attempt::Retry("找不到元素".into())
        }
    })
    .map(|_| ())
}

fn act(
    session: &mut ChromeSession,
    subject: Subject,
    action: &str,
    extra: &str,
    stop: &AtomicBool,
    require_visible: bool,
    budget: Duration,
) -> Result<(), StepError> {
    let extra = extra.to_string();
    let name = action.to_string();
    poll(
        stop,
        budget,
        || session.act(&subject, &name, &extra).map_err(classify),
        if require_visible { accept_visible } else { accept_present },
    )?;
    if matches!(action, "click" | "force" | "dblclick" | "rightclick" | "check" | "uncheck" | "select" | "submit") {
        thread::sleep(Duration::from_millis(30));
    }
    Ok(())
}

fn expand_base(value: &str, base_url: &str) -> String {
    if !value.contains(crate::spec::BASE_URL_MARK) {
        return value.to_string();
    }
    value.replace(crate::spec::BASE_URL_MARK, base_url.trim_end_matches('/'))
}

fn assert_should(
    session: &mut ChromeSession,
    subject: Subject,
    call: &Call,
    stop: &AtomicBool,
    base_url: &str,
    budget: Duration,
) -> Result<(), StepError> {
    let chainer = call.args[0].as_str();
    let expected = call.args.get(1).map(String::as_str);
    let third = call.args.get(2).map(String::as_str);
    if matches!(chainer, "be.visible" | "exist" | "not.exist" | "be.null" | "not.be.null" | "be.disabled" | "be.enabled" | "be.checked" | "not.be.checked" | "be.empty" | "not.be.empty")
        && expected.is_some()
    {
        return Err(StepError::Failed("这个断言不接受第二个参数".into()));
    }
    if matches!(
        chainer,
        "contain" | "include" | "not.contain" | "not.include" | "have.text" | "have.value" | "eq" | "match"
            | "have.class" | "not.have.class" | "be.lessThan" | "be.greaterThan"
    ) && expected.is_none()
    {
        return Err(StepError::Failed("缺少期望值".into()));
    }
    if chainer == "have.length" && expected.is_none() {
        return Err(StepError::Failed("缺少期望数量".into()));
    }
    if chainer == "have.attr" && expected.is_none() {
        return Err(StepError::Failed("缺少属性名".into()));
    }
    let expected = expand_base(expected.unwrap_or(""), base_url);
    let third = expand_base(third.unwrap_or(""), base_url);
    // `contain.text` / `not.contain.text` / `include.text` / `not.include.text`
    // 是 `contain` 等的文本变体，断言语义完全一致，这里归一化成基础形式。
    let chainer = match chainer.strip_suffix(".text") {
        Some(base) if matches!(base, "contain" | "not.contain" | "include" | "not.include") => {
            base.to_string()
        }
        _ => chainer.to_string(),
    };
    if let Subject::Text(actual) = &subject {
        return judge_yielded(&chainer, &expected, actual).map_err(StepError::Failed);
    }
    if let Subject::Exchange { url, body } = &subject {
        return judge_exchange(&chainer, &expected, url, body).map_err(StepError::Failed);
    }
    if let Subject::Hits(alias) = &subject {
        // `exist` / `not.exist` 表示拦截是否至少命中过一次；`have.length` 用精确命中次数。
        if matches!(chainer.as_str(), "exist" | "not.exist") {
            let want_hit = chainer == "exist";
            let alias = alias.clone();
            return poll(
                stop,
                budget,
                || session.alias_hits(&alias).map_err(classify),
                |count| {
                    let hit = *count > 0;
                    if hit == want_hit {
                        Attempt::Done
                    } else if want_hit {
                        Attempt::Retry("拦截记录还没有命中".into())
                    } else {
                        Attempt::Fail(format!("拦截记录已命中 {count} 次，期望未命中"))
                    }
                },
            )
            .map(|_| ());
        }
        if chainer != "have.length" {
            return Err(StepError::Failed(format!("拦截记录不支持断言 {chainer}")));
        }
        let Ok(wanted) = expected.parse::<i64>() else {
            return Err(StepError::Failed(format!("期望数量不是数字: {expected}")));
        };
        let alias = alias.clone();
        return poll(
            stop,
            budget,
            || session.alias_hits(&alias).map_err(classify),
            |count| {
                if *count == wanted {
                    Attempt::Done
                } else {
                    Attempt::Retry(format!("拦截了 {count} 次，期望 {wanted}"))
                }
            },
        )
        .map(|_| ());
    }
    if let Subject::Cookie(name) = &subject {
        let name = name.clone();
        let chainer = chainer.clone();
        let expected = expected.clone();
        return poll(
            stop,
            budget,
            || session.cookie(&name).map_err(classify),
            |value| judge_cookie(&chainer, &expected, &third, value.as_deref()),
        )
        .map(|_| ());
    }
    if let Subject::Page(key) = subject {
        let key = key.clone();
        return poll(
            stop,
            budget,
            || session.read_page(&key).map_err(classify),
            |actual| judge_text(&chainer, &expected, actual),
        )
        .map(|_| ());
    }
    let mut queried = subject.clone();
    if chainer == "have.attr" {
        if let Subject::Element(locator) = &mut queried {
            locator.attr = Some(expected.clone());
        }
    }
    poll(
        stop,
        budget,
        || session.query(&queried).map_err(classify),
        |state| judge(&chainer, &expected, &third, state),
    )
    .map(|_| ())
}

fn judge(chainer: &str, expected: &str, third: &str, state: &QueryState) -> Attempt {
    if let Some(reason) = &state.reason {
        return Attempt::Fail(reason.clone());
    }
    if chainer == "have.length" {
        let Ok(wanted) = expected.parse::<i64>() else {
            return Attempt::Fail(format!("期望数量不是数字: {expected}"));
        };
        return if state.length == wanted {
            Attempt::Done
        } else {
            Attempt::Retry(format!("数量是 {}，期望 {wanted}", state.length))
        };
    }
    let ok = match chainer {
        "exist" => state.found,
        "not.exist" => !state.found,
        "be.visible" => state.found && state.visible,
        "be.disabled" => state.found && state.disabled,
        "be.enabled" => state.found && !state.disabled,
        "be.checked" => state.found && state.checked,
        "not.be.checked" => state.found && !state.checked,
        "be.empty" => state.found && state.empty,
        "not.be.empty" => state.found && !state.empty,
        "contain" | "include" => state.found && state.text.contains(expected),
        "not.contain" | "not.include" => state.found && !state.text.contains(expected),
        "have.text" | "eq" => state.found && state.text == expected,
        "have.value" => state.found && state.value == expected,
        "have.class" => state.found && has_class(&state.classes, expected),
        "not.have.class" => state.found && !has_class(&state.classes, expected),
        "have.attr" => {
            state.found
                && state.attr_found
                && (third.is_empty() || state.attr == third)
        }
        "match" => match regex::Regex::new(expected) {
            Ok(pattern) => state.found && pattern.is_match(&state.text),
            Err(err) => return Attempt::Fail(format!("正则无效: {err}")),
        },
        _ => return Attempt::Fail(format!("不支持的断言 {chainer}")),
    };
    if ok {
        Attempt::Done
    } else {
        Attempt::Retry(failure_reason(chainer, expected, third, state))
    }
}

fn judge_cookie(chainer: &str, expected: &str, third: &str, actual: Option<&str>) -> Attempt {
    let ok = match chainer {
        "exist" => actual.is_some(),
        "be.null" | "not.exist" => actual.is_none(),
        "eq" | "have.text" => actual == Some(expected),
        "contain" | "include" => actual.unwrap_or("").contains(expected),
        "have.property" if expected == "value" => actual == Some(third),
        _ => return Attempt::Fail(format!("这个值不支持断言 {chainer}")),
    };
    if ok {
        Attempt::Done
    } else {
        Attempt::Retry(match actual {
            Some(value) => format!("cookie 是「{value}」"),
            None => "cookie 不存在".into(),
        })
    }
}

fn judge_yielded(chainer: &str, expected: &str, actual: &str) -> Result<(), String> {
    match chainer {
        "be.lessThan" | "be.greaterThan" => {
            let Some(number) = leading_int(actual) else {
                return Err(format!("文本「{actual}」不是数字"));
            };
            let Ok(bound) = expected.parse::<i64>() else {
                return Err(format!("期望不是数字: {expected}"));
            };
            let ok = if chainer == "be.lessThan" {
                number < bound
            } else {
                number > bound
            };
            if ok {
                Ok(())
            } else {
                Err(format!("读到 {number}，不满足 {chainer} {bound}"))
            }
        }
        "eq" | "have.text" => {
            if actual == expected {
                Ok(())
            } else {
                Err(format!("实际是「{actual}」，期望「{expected}」"))
            }
        }
        "contain" | "include" => {
            if actual.contains(expected) {
                Ok(())
            } else {
                Err(format!("实际是「{actual}」，不包含「{expected}」"))
            }
        }
        "not.contain" | "not.include" => {
            if actual.contains(expected) {
                Err(format!("实际是「{actual}」，仍包含「{expected}」"))
            } else {
                Ok(())
            }
        }
        "not.be.null" => {
            if actual.is_empty() {
                Err("值是空的".into())
            } else {
                Ok(())
            }
        }
        "be.null" => {
            if actual.is_empty() {
                Ok(())
            } else {
                Err(format!("值是「{actual}」"))
            }
        }
        _ => Err(format!("这个值不支持断言 {chainer}")),
    }
}

fn leading_int(text: &str) -> Option<i64> {
    let trimmed = text.trim();
    let (sign, rest) = match trimmed.strip_prefix('-') {
        Some(rest) => (-1, rest),
        None => (1, trimmed),
    };
    let digits: String = rest.chars().take_while(|ch| ch.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<i64>().ok().map(|number| number * sign)
}

fn judge_exchange(chainer: &str, expected: &str, url: &str, body: &str) -> Result<(), String> {
    match chainer {
        "contain" | "include" => {
            if url.contains(expected) {
                Ok(())
            } else {
                Err(format!("地址是「{url}」，不包含「{expected}」"))
            }
        }
        "not.contain" | "not.include" => {
            if url.contains(expected) {
                Err(format!("地址是「{url}」，仍包含「{expected}」"))
            } else {
                Ok(())
            }
        }
        "have.property" => {
            let value = serde_json::from_str::<serde_json::Value>(body)
                .map_err(|_| format!("请求体不是 JSON：{body}"))?;
            if value.get(expected).is_some() {
                Ok(())
            } else {
                Err(format!("请求体没有「{expected}」"))
            }
        }
        _ => Err(format!("这次请求不支持断言 {chainer}")),
    }
}

fn judge_text(chainer: &str, expected: &str, actual: &str) -> Attempt {
    let ok = match chainer {
        "eq" | "have.text" => actual == expected,
        "contain" | "include" => actual.contains(expected),
        "not.contain" | "not.include" => !actual.contains(expected),
        "match" => match regex::Regex::new(expected) {
            Ok(pattern) => pattern.is_match(actual),
            Err(err) => return Attempt::Fail(format!("正则无效: {err}")),
        },
        _ => return Attempt::Fail(format!("这个值不支持断言 {chainer}")),
    };
    if ok {
        Attempt::Done
    } else {
        Attempt::Retry(format!("实际是「{actual}」，期望 {chainer} 「{expected}」"))
    }
}

fn has_class(classes: &str, expected: &str) -> bool {
    classes.split_whitespace().any(|item| item == expected)
}

fn accept_present(state: &QueryState) -> Attempt {
    if let Some(reason) = &state.reason {
        return Attempt::Fail(reason.clone());
    }
    if state.found {
        Attempt::Done
    } else {
        Attempt::Retry("找不到元素".into())
    }
}

fn accept_visible(state: &QueryState) -> Attempt {
    if let Some(reason) = &state.reason {
        return Attempt::Fail(reason.clone());
    }
    if state.found && state.visible {
        Attempt::Done
    } else if state.found {
        Attempt::Retry("元素不可见".into())
    } else {
        Attempt::Retry("找不到元素".into())
    }
}

fn failure_reason(chainer: &str, expected: &str, third: &str, state: &QueryState) -> String {
    if !state.found && chainer != "not.exist" {
        return "找不到元素".into();
    }
    match chainer {
        "be.visible" => "元素不可见".into(),
        "exist" => "找不到元素".into(),
        "not.exist" => "元素仍然存在".into(),
        "be.disabled" => "元素没有禁用".into(),
        "be.enabled" => "元素被禁用".into(),
        "be.checked" => "元素没有勾选".into(),
        "not.be.checked" => "元素仍然勾选".into(),
        "be.empty" => format!("内容是「{}」", state.text),
        "not.be.empty" => "元素是空的".into(),
        "contain" | "include" => format!("文本是「{}」，不包含「{expected}」", state.text),
        "not.contain" | "not.include" => format!("文本是「{}」，仍包含「{expected}」", state.text),
        "have.text" | "eq" => format!("文本是「{}」，期望「{expected}」", state.text),
        "have.value" => format!("值是「{}」，期望「{expected}」", state.value),
        "have.class" => format!("类名是「{}」，没有「{expected}」", state.classes),
        "not.have.class" => format!("类名是「{}」，仍有「{expected}」", state.classes),
        "have.attr" if !state.attr_found => format!("没有属性「{expected}」"),
        "have.attr" => format!("属性 {expected} 是「{}」，期望「{third}」", state.attr),
        "match" => format!("文本是「{}」，不匹配「{expected}」", state.text),
        _ => format!("断言失败: {chainer}"),
    }
}

enum Attempt {
    Done,
    Retry(String),
    Fail(String),
}

fn poll<T>(
    stop: &AtomicBool,
    budget: Duration,
    mut once: impl FnMut() -> Result<T, StepError>,
    mut accept: impl FnMut(&T) -> Attempt,
) -> Result<T, StepError> {
    let deadline = Instant::now() + budget;
    let mut last;
    loop {
        if stop.load(Ordering::Relaxed) {
            return Err(StepError::Stopped);
        }
        match once() {
            Ok(value) => match accept(&value) {
                Attempt::Done => return Ok(value),
                Attempt::Retry(message) => last = message,
                Attempt::Fail(message) => return Err(StepError::Failed(message)),
            },
            Err(StepError::Stopped) => return Err(StepError::Stopped),
            Err(StepError::Failed(message)) if transient_step(&message) => last = message,
            Err(err) => return Err(err),
        }
        if Instant::now() >= deadline {
            return Err(StepError::Failed(last));
        }
        thread::sleep(Duration::from_millis(40));
    }
}

fn classify(err: String) -> StepError {
    if err == "已停止" {
        StepError::Stopped
    } else {
        StepError::Failed(err)
    }
}

fn transient_step(err: &str) -> bool {
    let text = err.to_ascii_lowercase();
    text.contains("context") || text.contains("destroyed") || text.contains("navigat") || text.contains("超时")
}

fn prepare_base(raw: Option<&str>, project: &Path) -> Result<(String, Option<StaticServer>), String> {
    let chosen = match raw {
        None => format!("http://127.0.0.1:{}", crate::free_port()?),
        Some(value) if value.starts_with("http://") || value.starts_with("https://") => value.to_string(),
        Some(value) => format!("http://{value}"),
    };
    let parsed = Url::parse(&chosen).map_err(|err| format!("baseUrl 无效: {err}"))?;
    let host = parsed.host_str().unwrap_or("");
    let loopback = matches!(host, "127.0.0.1" | "localhost" | "::1");
    let port = parsed.port_or_known_default().unwrap_or(80);
    let server = if loopback && !port_open(port) {
        Some(StaticServer::start(project.to_path_buf(), port)?)
    } else {
        None
    };
    Ok((chosen, server))
}

fn port_open(port: u16) -> bool {
    TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(200),
    )
    .is_ok()
}

fn resolve_url(base: &str, target: &str) -> Result<String, String> {
    if target.starts_with("http://") || target.starts_with("https://") {
        return Ok(target.to_string());
    }
    let base = if base.ends_with('/') {
        base.to_string()
    } else {
        format!("{base}/")
    };
    Url::parse(&base)
        .and_then(|url| url.join(target))
        .map(|url| url.to_string())
        .map_err(|err| err.to_string())
}

fn resolve_spec(root: &Path, spec: &str) -> Result<PathBuf, String> {
    let full = root.join(spec).canonicalize().map_err(|err| format!("{spec}: {err}"))?;
    let root = root.canonicalize().map_err(|err| err.to_string())?;
    if !full.starts_with(&root) {
        return Err(format!("{spec} 不在项目内"));
    }
    let name = full.file_name().and_then(|item| item.to_str()).unwrap_or("");
    let supported = [".cy.js", ".cy.jsx", ".cy.ts", ".cy.tsx"]
        .iter()
        .any(|ext| name.ends_with(ext));
    if !supported {
        return Err(format!("{spec} 不是 Cypress 规格"));
    }
    Ok(full)
}

fn format_call(call: &Call) -> String {
    if call.args.is_empty() {
        return call.method.clone();
    }
    let args = call
        .args
        .iter()
        .map(|arg| serde_json::to_string(arg).unwrap_or_else(|_| "\"\"".into()))
        .collect::<Vec<_>>()
        .join(", ");
    format!("{} {args}", call.method)
}

fn bump(next_id: &mut u64) -> u64 {
    let id = *next_id;
    *next_id += 1;
    id
}

fn event(
    id: u64,
    phase: &str,
    status: &str,
    spec: &str,
    test: &str,
    command: &str,
    detail: &str,
) -> RunEvent {
    RunEvent {
        id,
        phase: phase.to_string(),
        status: status.to_string(),
        spec: spec.to_string(),
        test: test.to_string(),
        command: command.to_string(),
        detail: detail.to_string(),
    }
}

fn emit(report: &dyn Fn(RunEvent), event: RunEvent) {
    report(event);
}

#[cfg(test)]
mod tests {
    use super::{run_project, RunOptions};
    use crate::{browsers, example_project, free_port};
    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;
    use std::sync::{Arc, Mutex};

    #[test]
    fn request_exchange_checks_url_and_body_keys() {
        assert!(super::judge_exchange("include", "phoneNumber=abc", "http://127.0.0.1/xhhp-api/phoneCode?phoneNumber=abc", "").is_ok());
        assert!(super::judge_exchange("have.property", "key", "", r#"{"key":"a","reqBody":"b"}"#).is_ok());
        assert!(super::judge_exchange("have.property", "missing", "", r#"{"key":"a"}"#).is_err());
        assert!(super::judge_yielded("not.be.null", "", "kept").is_ok());
        assert!(super::judge_yielded("not.be.null", "", "").is_err());
        assert!(matches!(super::judge_text("not.include", "/resetPswd", "/login"), super::Attempt::Done));
    }

    #[test]
    fn invoke_text_number_is_compared_once() {
        assert!(super::judge_yielded("be.lessThan", "60", "58秒后重试").is_ok());
        assert!(super::judge_yielded("be.greaterThan", "50", "58秒后重试").is_ok());
        assert!(super::judge_yielded("be.lessThan", "60", "60秒后重试").is_err());
        assert!(super::judge_yielded("be.greaterThan", "50", "获取验证码").is_err());
    }

    #[test]
    fn kitchen_reports_two_passes_and_one_failure() {
        let browser = browsers()
            .into_iter()
            .find(|item| item.name == "chrome")
            .expect("本机需要 Chrome");
        let port = free_port().unwrap();
        let summary = run_project(
            RunOptions {
                project: example_project().unwrap(),
                specs: Vec::new(),
                browser: PathBuf::from(browser.path),
                headless: true,
                base_url: Some(format!("http://127.0.0.1:{port}")),
                stop: Arc::new(AtomicBool::new(false)),
                pid: Arc::new(Mutex::new(None)),
                page: None,
                until: None,
                hold: None,
            },
            &|_| {},
        )
        .unwrap();
        assert_eq!(summary.passed, 5, "{summary:?}");
        assert_eq!(summary.failed, 1, "{summary:?}");
        assert!(!summary.cancelled);
    }

    #[test]
    fn firefox_runs_kitchen_when_installed() {
        let path = PathBuf::from("/Applications/Firefox.app/Contents/MacOS/firefox");
        if !path.is_file() {
            return;
        }
        let port = free_port().unwrap();
        let summary = run_project(
            RunOptions {
                project: example_project().unwrap(),
                specs: Vec::new(),
                browser: path,
                headless: true,
                base_url: Some(format!("http://127.0.0.1:{port}")),
                stop: Arc::new(AtomicBool::new(false)),
                pid: Arc::new(Mutex::new(None)),
                page: None,
                until: None,
                hold: None,
            },
            &|event| {
                if event.status != "passed" && event.status != "running" {
                    println!("{} {} {} {}", event.phase, event.test, event.command, event.detail);
                }
            },
        )
        .unwrap();
        assert_eq!(summary.passed, 5, "{summary:?}");
        assert_eq!(summary.failed, 1, "{summary:?}");
    }

    #[test]
    #[ignore = "需要本机 127.0.0.1:8888 上的登录应用"]
    fn login_r11_against_local_app() {
        let browser = browsers()
            .into_iter()
            .find(|item| item.name == "chrome")
            .expect("本机需要 Chrome");
        let summary = run_project(
            RunOptions {
                project: PathBuf::from("/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front"),
                specs: vec!["cypress/e2e/login-explore-r11.cy.js".into()],
                browser: PathBuf::from(browser.path),
                headless: true,
                base_url: Some("http://127.0.0.1:8888".into()),
                stop: Arc::new(AtomicBool::new(false)),
                pid: Arc::new(Mutex::new(None)),
                page: None,
                until: None,
                hold: None,
            },
            &|event| {
                if event.status != "passed" && event.status != "running" {
                    println!("{} {} {} {}", event.phase, event.test, event.command, event.detail);
                }
            },
        )
        .unwrap();
        assert_eq!(summary.failed, 0, "{summary:?}");
    }

    #[test]
    #[ignore = "需要本机 127.0.0.1:8888 上的登录应用"]
    fn login_r16_against_local_app() {
        let browser = browsers()
            .into_iter()
            .find(|item| item.name == "chrome")
            .expect("本机需要 Chrome");
        let summary = run_project(
            RunOptions {
                project: PathBuf::from("/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front"),
                specs: vec!["cypress/e2e/login-explore-r16.cy.js".into()],
                browser: PathBuf::from(browser.path),
                headless: true,
                base_url: Some("http://127.0.0.1:8888".into()),
                stop: Arc::new(AtomicBool::new(false)),
                pid: Arc::new(Mutex::new(None)),
                page: None,
                until: None,
                hold: None,
            },
            &|event| {
                if event.status != "passed" && event.status != "running" {
                    println!("{} {} {} {}", event.phase, event.test, event.command, event.detail);
                }
            },
        )
        .unwrap();
        assert_eq!(summary.failed, 0, "{summary:?}");
    }

    #[test]
    fn stops_at_the_chosen_command_and_keeps_the_browser() {
        let browser = browsers()
            .into_iter()
            .find(|item| item.name == "chrome")
            .expect("本机需要 Chrome");
        let port = free_port().unwrap();
        let hold = Arc::new(super::LiveSession::new());
        let commands = Mutex::new(Vec::new());
        let summary = run_project(
            RunOptions {
                project: example_project().unwrap(),
                specs: vec!["cypress/e2e/home.cy.js".into()],
                browser: PathBuf::from(browser.path),
                headless: true,
                base_url: Some(format!("http://127.0.0.1:{port}")),
                stop: Arc::new(AtomicBool::new(false)),
                pid: Arc::new(Mutex::new(None)),
                page: None,
                until: Some(super::Until {
                    spec: "cypress/e2e/home.cy.js".into(),
                    test: "厨房 / 展示标题".into(),
                    command: 1,
                }),
                hold: Some(Arc::clone(&hold)),
            },
            &|event| {
                if event.phase == "command" && event.status == "passed" {
                    commands.lock().expect("commands").push(event.command.clone());
                }
            },
        )
        .unwrap();
        assert_eq!(
            commands.lock().expect("commands").as_slice(),
            ["visit \"/\""],
            "{summary:?}"
        );
        assert_eq!(summary.passed, 0);
        assert_eq!(summary.failed, 0);
        assert_eq!(summary.tests.len(), 1);
        assert_eq!(summary.tests[0].status, "pinned");
        hold.clear();
    }
}

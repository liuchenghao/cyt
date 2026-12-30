mod cases;
mod commands;
mod assertions;
mod snapshots;
mod v5;
mod support;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod state_tests;
#[cfg(test)]
mod certificates_tests;
use cases::*;
use commands::*;
use assertions::*;
use support::*;

use std::collections::HashMap;
use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;
use url::Url;

use crate::cdp::{ChromeSession, DomField, Locator, QueryState, Subject};
use crate::project::load_project;
use crate::server::StaticServer;
use crate::spec::{parse_run as parse_spec, Call, TestCase};

const COMMAND_TIMEOUT: Duration = Duration::from_millis(4_000);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunEvent {
    pub id: u64,
    pub attempt: u8,
    pub phase: String,
    pub status: String,
    pub spec: String,
    pub test: String,
    pub command: String,
    pub detail: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptResult {
    pub attempt: u8,
    pub status: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub attempts: Vec<AttemptResult>,
    pub flaky: bool,
    pub spec: String,
    pub name: String,
    pub status: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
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
    ignore_certificate_errors: bool,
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

    fn take_for(&self, browser: &Path, ignore: bool) -> Option<ChromeSession> {
        let mut slot = self.inner.lock().unwrap_or_else(|err| err.into_inner());
        match slot.take() {
            Some(held) if held.browser == browser && held.ignore_certificate_errors == ignore => Some(held.session),
            Some(held) => {
                drop(held);
                None
            }
            None => None,
        }
    }

    fn store(&self, browser: &Path, ignore: bool, session: ChromeSession) {
        let mut slot = self.inner.lock().unwrap_or_else(|err| err.into_inner());
        *slot = Some(HeldSession {
            browser: browser.to_path_buf(),
            ignore_certificate_errors: ignore,
            session,
        });
    }
}

#[derive(Clone, Copy)]
pub enum RunMode { Run, Open, Manual }

pub struct RunOptions {
    pub mode: RunMode,
    pub project: PathBuf,
    pub specs: Vec<String>,
    pub overrides: HashMap<String, String>,
    pub browser: PathBuf,
    pub headless: bool,
    pub ignore_certificate_errors: bool,
    pub base_url: Option<String>,
    /// cypress.config.js 里配置的 viewport（宽, 高）。启动浏览器时用它设窗口尺寸，
    /// 替代写死的尺寸，使物理窗口与 CSS 视口一致。
    pub viewport: Option<(u32, u32)>,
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
}

pub fn probe_browser(browser: &Path) -> Result<String, String> {
    if browser == Path::new("webview://tauri") {
        let version = crate::project::webkit_version();
        let engine = if cfg!(windows) {"WebView2"} else {"WebKit"};
        return Ok(if version.is_empty() { engine.into() } else { format!("{engine} {version}") });
    }
    let session = ChromeSession::launch(
        browser,
        true,
        None,
        false,
        Arc::new(AtomicBool::new(false)),
        Arc::new(Mutex::new(None)),
    )?;
    Ok(session.version.clone())
}

pub trait TaskRunner {
    /// Call `poll` before dispatch and while waiting to handle cancellation and
    /// browser requests. A polling error must abort the pending task.
    fn execute(
        &self,
        name: &str,
        arg: Option<serde_json::Value>,
        timeout_ms: Option<u64>,
        poll: &mut dyn FnMut() -> Result<(), String>,
    ) -> Result<serde_json::Value, String>;
}

pub fn run_project(options: RunOptions, report: &dyn Fn(RunEvent)) -> Result<RunSummary, String> {
    run_project_with_tasks(options, report, None)
}

pub fn run_project_with_tasks(mut options: RunOptions, report: &dyn Fn(RunEvent), tasks: Option<&dyn TaskRunner>) -> Result<RunSummary, String> {
    let project = load_project(&options.project)?;
    if tasks.is_some() && !options.overrides.is_empty() {
        return Err("Rust + Node 只运行磁盘规格，请先保存或取消会话覆盖。".into());
    }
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
            attempt: 0,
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
            ..Default::default()
        });
        drop(server);
        return Ok(summary);
    }
    if options.overrides.len() > 100 { return Err("单次运行规格覆盖不能超过 100 个".into()); }
    let mut override_bytes = 0usize;
    for (spec, source) in &options.overrides {
        override_bytes = override_bytes.saturating_add(source.len());
        if override_bytes > 4 * 1024 * 1024 { return Err("单次运行规格覆盖总量超过 4 MiB".into()); }
        if !specs.contains(spec) { return Err(format!("覆盖规格未包含在本次运行中: {spec}")); }
        if source.len() > 1024 * 1024 { return Err(format!("{spec} 覆盖内容超过 1 MiB")); }
        resolve_spec(Path::new(&project.root), spec)?;
        let tests = parse_spec(source).map_err(|error| format!("{spec}: {error}"))?;
        if tests.is_empty() { return Err(format!("{spec} 覆盖内容没有可运行用例")); }
    }
    let browser = options.browser.clone();
    if project.test_isolation {
        if let Some(held) = &options.hold { held.clear(); }
    }
    let launch_viewport = options.viewport;
    let mut session = if let Some(mut existing) = options.hold.as_ref().and_then(|hold| hold.take_for(&browser, options.ignore_certificate_errors)) {
        match existing.prepare_reuse() {
            Ok(()) => existing,
            Err(_) => open_session(&mut options)?,
        }
    } else {
        open_session(&mut options)?
    };
    // 配置的 viewport 不再用 Emulation.setDeviceMetricsOverride 应用：在有头真窗口里
    // 它会让 tooltip popper 定位错乱（元素不可见）。改为在浏览器启动时就把窗口尺寸
    // 设成配置的 viewport（见 open_session / ChromeSession::launch），物理窗口=CSS 视口，
    // 无坐标错配，既让登录/首页内容不溢出，又不破坏 tooltip。
    options.viewport = project.viewport;
    let policy = CasePolicy {
        tasks,
        root: Path::new(&project.root),
        isolate: project.test_isolation,
        retries: match options.mode {
            RunMode::Run => project.retries.run_mode,
            RunMode::Open => project.retries.open_mode,
            RunMode::Manual => 0,
        },
    };
    let mut next_id = 1u64;
    let mut first_spec = true;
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
        // Firefox can retain large document/compiled-script heaps across many
        // Vue navigations. An isolated spec must not inherit any prior spec's
        // browser resources. Do not restart a non-isolated project or retry a
        // failed case; those would change its declared state/order semantics.
        if !first_spec && policy.isolate && session.uses_bidi() {
            // Releasing resources must not change the viewport used for the
            // first launch (including an explicitly supplied RunOptions value).
            options.viewport = launch_viewport;
            drop(session);
            session = match open_session(&mut options) {
                Ok(session) => session,
                Err(message) => {
                    if options.stop.load(Ordering::Relaxed) {
                        summary.cancelled = true;
                    } else {
                        let message = format!("重建 Firefox 隔离浏览器失败：{message}");
                        emit(report, event(bump(&mut next_id), "test", "failed", spec, "运行中断", "", &message));
                        record(&mut summary, vec![TestResult {
                            spec: spec.clone(), name: "运行中断".into(), status: "failed".into(),
                            error: Some(message), ..Default::default()
                        }]);
                    }
                    // Keep completed cases if a later browser cannot start.
                    // Returning here also avoids retaining a dead live session.
                    return Ok(summary);
                }
            };
            emit(report,event(bump(&mut next_id),"session","info",spec,"","browser isolation","Firefox：隔离规格使用新浏览器进程"));
        }
        first_spec=false;
        match run_spec(
            &mut session,
            policy,
            spec,
            &base_url,
            &options.stop,
            options.until.as_ref(),
            report,
            &mut next_id,
            options.overrides.get(spec).map(String::as_str),
        ) {
            Ok(results) => {
                let pinned = results.iter().any(|item| item.status == "pinned");
                record(&mut summary, results);
                summary.cancelled |= options.stop.load(Ordering::Relaxed);
                if pinned || summary.cancelled {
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
                    ..Default::default()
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
            ..Default::default()
        });
    }
    if !summary.cancelled {
        if let Some(hold) = options.hold.take() {
            hold.store(&browser, options.ignore_certificate_errors, session);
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
        options.viewport,
        options.ignore_certificate_errors,
        Arc::clone(&options.stop),
        Arc::clone(&options.pid),
    )
}

fn record(summary: &mut RunSummary, results: Vec<TestResult>) {
    for result in results {
        match result.status.as_str() {
            "passed" => summary.passed += 1,
            "cancelled" => summary.cancelled = true,
            "pinned" => {}
            _ => summary.failed += 1,
        }
        summary.tests.push(result);
    }
}

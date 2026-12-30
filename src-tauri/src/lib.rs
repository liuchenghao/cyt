mod probe;
use probe::*;
mod certificates;
use certificates::*;
mod webview;
#[cfg(any(windows, test))]
mod webview_windows;
mod bridge;
mod windows;
mod runtime;
mod ai;
mod qa;
use qa::*;
mod control;
mod navigation;
mod artifacts;
use artifacts::*;
mod reporting;
mod provenance;
mod official_cypress;
mod project_tasks;
use reporting::*;
mod feedback;
use feedback::*;
#[cfg(test)]
mod run_event_tests;
use navigation::*;
use webview::*;
use bridge::*;
use windows::*;
use ai::*;
use control::*;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ttt_core::{
    browsers, example_project, inspect_project, load_project, probe_browser, run_project, Browser, LiveSession,
    ProjectInfo, RunEvent, RunOptions, Until,
};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

struct AppState {
    stop: Arc<AtomicBool>,
    control: RunControl,
    ai: AiService,
    running: Arc<AtomicBool>,
    pid: Arc<Mutex<Option<u32>>>,
    events: Arc<EventBus>,
    app: Mutex<Option<AppHandle>>,
    live: Arc<LiveSession>,
    page: Mutex<Option<WebviewWindow>>,
    active_browser: Mutex<String>,
    probe_lock: Mutex<()>,
}

struct EventBus {
    listeners: Mutex<Vec<Sender<String>>>,
}

impl EventBus {
    fn publish(&self, line: &str) {
        let mut listeners = match self.listeners.lock() {
            Ok(listeners) => listeners,
            Err(poisoned) => poisoned.into_inner(),
        };
        listeners.retain(|sender| sender.send(line.to_string()).is_ok());
    }

    fn subscribe(&self) -> Receiver<String> {
        let (sender, receiver) = mpsc::channel();
        let mut listeners = match self.listeners.lock() {
            Ok(listeners) => listeners,
            Err(poisoned) => poisoned.into_inner(),
        };
        listeners.push(sender);
        receiver
    }
}

struct RunningGuard(Arc<AtomicBool>);

impl Drop for RunningGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    browsers: Vec<Browser>,
    source_version: &'static str,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RunRequest {
    project: String,
    specs: Vec<String>,
    #[serde(default)]
    run_id: Option<String>,
    #[serde(default)]
    round: Option<u32>,
    #[serde(default)]
    manual: bool,
    #[serde(default)]
    engine: RunEngine,
    #[serde(default)]
    overrides: std::collections::HashMap<String, String>,
    browser: String,
    headless: bool,
    #[serde(default)]
    ignore_certificate_errors: bool,
    base_url: Option<String>,
    #[serde(default)]
    until_spec: Option<String>,
    #[serde(default)]
    until_test: Option<String>,
    #[serde(default)]
    until_command: Option<u32>,
    #[serde(default)]
    keep_open: bool,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum RunEngine { #[default] Rust, #[serde(rename = "rust-node")] RustNode, Cypress }

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        browsers: browsers(),
        source_version: "16.3.0",
    }
}

#[tauri::command]
fn example_path(app: AppHandle) -> Result<String, String> {
    runtime::example(Some(&app)).map(|path| path.to_string_lossy().into_owned())
}

#[tauri::command]
fn open_project(path: String) -> Result<ProjectInfo, String> {
    inspect_project(Path::new(&path))
}

#[tauri::command]
fn verify_browser(path: String) -> Result<String, String> {
    probe_browser(Path::new(&path))
}

#[tauri::command]
async fn run_specs(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    request: RunRequest,
) -> Result<Value, String> {
    if request.engine != RunEngine::Rust && window.label() != "main" {
        return Err("项目插件只能从 ttt 桌面主窗口运行。".into());
    }
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || execute_run(Some(&app), &state, request))
        .await
        .map_err(|err| format!("运行中断: {err}"))?
}

#[tauri::command]
fn stop_run(state: State<'_, Arc<AppState>>) {
    stop_browser(state.inner());
    if state.running.load(Ordering::SeqCst) {
        return;
    }
    release_page(state.inner());
}

fn execute_run(
    app: Option<&AppHandle>,
    state: &AppState,
    request: RunRequest,
) -> Result<Value, String> {
    let started=std::time::Instant::now();
    let started_at=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|e|e.to_string())?.as_millis() as u64;
    let mut report_request=json!({"project":request.project.clone(),"runId":request.run_id.clone().unwrap_or_default(),"browser":request.browser.clone(),"startedAt":started_at,"untilCommand":request.until_command.unwrap_or(0),"round":request.round.unwrap_or(1),"baseUrl":request.base_url.clone().unwrap_or_default(),"overriddenSpecs":request.overrides.keys().cloned().collect::<Vec<_>>()});
    if request.run_id.as_ref().is_some_and(|id| id.is_empty() || id.len() > 128) { return Err("运行请求 ID 为空或超过 128 字符".into()); }
    if request.round.is_some_and(|round|round==0||round>100) {return Err("测试轮次必须在 1 至 100 之间".into());}
    let evidence_request = serde_json::to_value(&request).map_err(|e| e.to_string())?;
    let mut evidence_specs = Vec::new();
    let mut evidence_bytes = 0usize;
    let mut evidence_truncated = false;
    let root = std::fs::canonicalize(&request.project).map_err(|e| e.to_string())?;
    let official = request.engine == RunEngine::Cypress;
    let info = if official { inspect_project(&root)? } else { load_project(&root)? };
    let provenance = (!request.manual).then(|| provenance::capture(&root, info.config_file.as_deref(), &request.browser));
    let tasks = if request.engine == RunEngine::RustNode {
        report_request["browser"] = json!(format!("Rust + Node · {}", request.browser));
        Some(project_tasks::Tasks::new(app, &root, &info, &request)?)
    } else { None };
    let evidence_paths = if request.specs.is_empty() { &info.specs } else { &request.specs };
    if official {
        official_cypress::validate(&request, &root, evidence_paths, &info.specs)?;
        report_request["browser"] = json!(format!("官方 Cypress · {}", if request.browser == "electron" { "Electron" } else { Path::new(&request.browser).file_name().and_then(|name| name.to_str()).unwrap_or(&request.browser) }));
    }
    for spec in evidence_paths {
        let disk = std::fs::canonicalize(root.join(spec)).ok().filter(|p| p.starts_with(&root));
        let content = request.overrides.get(spec).cloned().or_else(|| disk.and_then(|p| {
            if std::fs::metadata(&p).ok()?.len() > 1024 * 1024 { return None; }
            std::fs::read_to_string(p).ok()
        }));
        if let Some(content) = content {
            if evidence_bytes + content.len() <= 8 * 1024 * 1024 {
                evidence_bytes += content.len();
                use sha2::{Digest, Sha256};
                let source_hash = format!("{:x}", Sha256::digest(content.as_bytes()));
                evidence_specs.push(json!({"path":spec,"content":content,"sha256":source_hash,"overridden":request.overrides.contains_key(spec)}));
            } else { evidence_truncated = true; }
        } else { evidence_truncated = true; }
    }
    let run_id = request.run_id.clone();
    if state.running.swap(true, Ordering::SeqCst) {
        return Err("已有运行中的测试".into());
    }
    let _guard = RunningGuard(Arc::clone(&state.running));
    let _workflow = HostWorkflowGuard::new(state);
    state.stop.store(false, Ordering::Relaxed);
    state.control.reset();
    *state.active_browser.lock().map_err(|e| e.to_string())? = if official { official_cypress::ACTIVE.into() } else { request.browser.clone() };
    let keep = !official && (request.keep_open || !request.headless);
    let isolated = info.test_isolation;
    let held_isolated = state.page.lock().ok().is_some_and(|slot| slot.as_ref().is_some_and(|w| w.label()=="aut-isolated"));
    if !keep || isolated || held_isolated {
        release_page(state);
    }
    let aut = if request.browser == "webview://tauri" {
        let handle = app
            .cloned()
            .or_else(|| state.app.lock().ok().and_then(|slot| slot.clone()))
            .ok_or("系统 WebView 需要桌面窗口")?;
        let (window, reused) = open_aut_window(&handle, request.headless, request.ignore_certificate_errors, isolated)?;
        if !reused {
            state.live.clear();
        }
        Some(window)
    } else {
        None
    };
    if keep {
        if let Some(window) = aut.clone() {
            if let Ok(mut slot) = state.page.lock() {
                *slot = Some(window);
            }
        }
    }
    let mut closer = CloseOnDrop(if keep { None } else { aut.clone() });
    let page = aut.map(|window| {
        Box::new(move |expression: &str| {
            if let Some(error) = navigation_error(&window)? { return Err(error); }
            eval_in_window(&window, expression)
        })
            as Box<dyn FnMut(&str) -> Result<Value, String> + Send>
    });
    let until = match (&request.until_spec, &request.until_test, request.until_command) {
        (Some(spec), Some(test), Some(command)) => Some(Until { spec: spec.clone(), test: test.clone(), command }),
        _ => None,
    };
    let evidence_events = Mutex::new((Vec::<Value>::new(), 0usize, false));
    let record_event = |event: RunEvent| {
        publish(app, state, &event, run_id.as_deref());
        if let Ok(mut capture) = evidence_events.lock() {
            let value = json!({"receivedAt":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|t|t.as_millis() as u64).unwrap_or(0),
                "id":event.id,"attempt":event.attempt,"runId":run_id,"phase":event.phase,"status":event.status,"spec":event.spec,"test":event.test,"command":event.command,"detail":event.detail});
            let size = value.to_string().len();
            if capture.0.len() < 20000 && capture.1 + size <= 8 * 1024 * 1024 { capture.0.push(value); capture.1 += size; }
            else { capture.2 = true; }
        }
    };
    let mut official_evidence = None;
    let mut interruption = None;
    let execution = if official {
        official_cypress::run(app, state, &root, evidence_paths, &request).and_then(|reply| {
            official_evidence = reply.evidence;
            if let Some(evidence) = &official_evidence {
                if let Some(base) = evidence["baseUrl"].as_str() { report_request["baseUrl"] = json!(base); }
                if let Some(browser) = evidence["browser"].as_str() { report_request["browser"] = json!(format!("官方 Cypress · {browser}")); }
            }
            let summary = reply.summary.ok_or_else(|| reply.interruption.clone().unwrap_or_else(|| "官方 Cypress 未返回测试结果。".into()))?;
            interruption = reply.interruption;
            for (index, result) in summary.tests.iter().enumerate() {
                record_event(RunEvent { id: index as u64 + 1, attempt: 0, phase: "test".into(), status: result.status.clone(),
                    spec: result.spec.clone(), test: result.name.clone(), command: String::new(), detail: result.error.clone().unwrap_or_default() });
            }
            Ok(summary)
        })
    } else { ttt_core::run_project_with_tasks(
        RunOptions {
            mode: if request.manual { ttt_core::RunMode::Manual } else if request.headless { ttt_core::RunMode::Run } else { ttt_core::RunMode::Open },
            project: Path::new(&request.project).to_path_buf(),
            specs: request.specs,
            overrides: request.overrides,
            browser: Path::new(&request.browser).to_path_buf(),
            headless: request.headless,
            ignore_certificate_errors: request.ignore_certificate_errors,
            viewport: None,
            base_url: request.base_url,
            stop: Arc::clone(&state.stop),
            pid: Arc::clone(&state.pid),
            page,
            until,
            hold: keep.then(|| Arc::clone(&state.live)),
        },
        &record_event,
        tasks.as_ref().map(|tasks| tasks as &dyn ttt_core::TaskRunner),
    ) };
    drop(tasks);
    if !state.stop.load(Ordering::Relaxed) || !official {
        interruption = interruption.or_else(|| execution.as_ref().err().cloned());
    }
    let summary = execution.unwrap_or_else(|_| ttt_core::RunSummary { passed:0,failed:0,cancelled:state.stop.load(Ordering::Relaxed),tests:Vec::new() });
    if keep && !summary.cancelled {
        closer.0.take();
    }
    let mut response=serde_json::to_value(&summary).map_err(|e|e.to_string())?;
    if let Some(error)=interruption.as_ref() { response["interruption"]=json!(error); }
    if request.manual { return Ok(response); }
    report_request["summary"]=json!(&summary);
    report_request["durationMs"]=json!(started.elapsed().as_millis() as u64);
    let capture = evidence_events.into_inner().map_err(|e|e.to_string())?;
    let source_stability=provenance::stability(&root,provenance.as_ref().unwrap_or(&Value::Null),&evidence_specs,evidence_truncated);
    report_request["evidence"]=json!({"request":evidence_request,"specs":evidence_specs,"events":capture.0,
        "truncated":evidence_truncated || capture.2,"testIsolation":isolated,"retries":info.retries,"runtime":env!("CARGO_PKG_VERSION"),"cwd":root,"provenance":provenance,"sourceStability":source_stability,"initialFixture":null,"finalState":null});
    if official {
        report_request["evidence"]["cypress"] = json!(official_evidence);
        report_request["evidence"]["testIsolation"] = Value::Null;
        report_request["evidence"]["retries"] = Value::Null;
    }
    report_request["interruption"]=json!(interruption);
    report_request["incomplete"]=json!(interruption.is_some());
    report_request["deferPostReview"]=json!(request.round.is_some());
    match state.ai.request(state,"ai_run_report",report_request) { Ok(report)=>response["report"]=report,Err(error)=>response["reportError"]=json!(error) }
    Ok(response)
}

struct CloseOnDrop(Option<WebviewWindow>);

impl Drop for CloseOnDrop {
    fn drop(&mut self) {
        if let Some(window) = self.0.take() {
            let _ = window.close();
        }
    }
}

fn release_page(state: &AppState) {
    state.live.clear();
    let held = state.page.lock().ok().and_then(|mut slot| slot.take());
    if let Some(window) = held {
        let _ = window.close();
        return;
    }
    let app = state.app.lock().ok().and_then(|slot| slot.clone());
    if let Some(app) = app {
        if let Some(window) = app.get_webview_window("aut") {
            let _ = window.close();
        }
    }
}

fn open_aut_window(app: &AppHandle, headless: bool, ignore: bool, isolated: bool) -> Result<(WebviewWindow, bool), String> {
    let label = if isolated { "aut-isolated" } else { "aut" };
    if isolated {
        let start = std::time::Instant::now();
        while app.get_webview_window(label).is_some() {
            if start.elapsed() > Duration::from_secs(5) { return Err("关闭旧隔离窗口超时".into()); }
            std::thread::sleep(Duration::from_millis(20));
        }
    } else if let Some(existing) = reusable_window(app, label, ignore)? {
        reveal(app, &existing, headless)?;
        return Ok((existing, true));
    }
    let (sender, receiver) = mpsc::channel();
    let app_for_window = app.clone();
    app.run_on_main_thread(move || {
        let blank = match "about:blank".parse::<tauri::webview::Url>() {
            Ok(url) => url,
            Err(err) => {
                let _ = sender.send(Err(err.to_string()));
                return;
            }
        };
        let built = WebviewWindowBuilder::new(&app_for_window, label, WebviewUrl::External(blank))
            .title("被测页面")
            .inner_size(1100.0, 800.0)
            .visible(false)
            .incognito(ignore || isolated)
            .on_navigation(|_| true)
            .build()
            .map_err(|err| err.to_string());
        if let Ok(window) = &built {
            #[cfg(target_os = "macos")]
            place_aut_window(window);
            if !headless {
                let _ = window.show();
            }
        }
        let _ = sender.send(built);
    })
    .map_err(|err| err.to_string())?;
    let window = receiver
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| "创建 WebView 超时".to_string())??;
    if let Err(error) = install_certificate_policy(&window, ignore) {
        let _ = window.destroy();
        return Err(error);
    }
    Ok((window, false))
}

fn reveal(app: &AppHandle, window: &WebviewWindow, headless: bool) -> Result<(), String> {
    let (sender, receiver) = mpsc::channel();
    let window = window.clone();
    app.run_on_main_thread(move || {
        let visible = window.is_visible().unwrap_or(false);
        if headless {
            if visible {
                let _ = window.hide();
            }
        } else if !visible {
            let _ = window.show();
        }
        let _ = sender.send(());
    })
    .map_err(|err| err.to_string())?;
    receiver
        .recv_timeout(Duration::from_secs(2))
        .map_err(|_| "调整测试页失败".to_string())
}

fn publish(app: Option<&AppHandle>, state: &AppState, event: &RunEvent, run_id: Option<&str>) {
    if event.phase == "command" && event.status == "running" {
        state.control.checkpoint(&state.stop);
    }
    if event.status == "failed" {
        eprintln!("失败 {} — {}", event.spec, event.test);
        if !event.command.is_empty() {
            eprintln!("  {}", event.command);
        }
        if !event.detail.is_empty() {
            eprintln!("  {}", event.detail);
        }
    }
    let Ok(mut payload) = serde_json::to_value(event) else { return };
    if let Some(id) = run_id { payload["runId"] = json!(id); }
    if let Some(app) = app { let _ = app.emit("run://event", &payload); }
    if let Ok(line) = serde_json::to_string(&payload) { state.events.publish(&line); }
}

fn stop_browser(state: &AppState) {
    state.stop.store(true, Ordering::Relaxed);
    if let Ok(slot) = state.pid.lock() {
        if let Some(pid) = *slot { ttt_core::stop_browser_process(pid); }
    }
}

pub fn run_cli(args: &[String]) -> Result<(), String> {
    if args.first().map(String::as_str) != Some("run") {
        return Err("用法: ttt run [--project 目录] [--headed]".into());
    }
    let mut project = None;
    let mut headless = true;
    let mut index = 1;
    while index < args.len() {
        match args[index].as_str() {
            "--project" => {
                index += 1;
                let value = args.get(index).ok_or("缺少项目目录")?;
                project = Some(PathBuf::from(value));
            }
            "--headed" => headless = false,
            other => return Err(format!("未知参数 {other}")),
        }
        index += 1;
    }
    let project = match project { Some(project) => project, None => runtime::example(None)? };
    let browser = browsers()
        .into_iter()
        .find(|item| item.path != "webview://tauri")
        .ok_or("没有找到 Chrome 或 Firefox")?;
    let info = load_project(&project)?;
    println!("{} {}", browser.name, info.root);
    let report_project=project.clone();
    let report_browser=browser.name.clone();
    let started_at=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|e|e.to_string())?.as_millis() as u64;
    let started=std::time::Instant::now();
    let summary = run_project(
        RunOptions {
            mode: ttt_core::RunMode::Run,
            project,
            specs: info.specs.clone(),
            overrides: Default::default(),
            browser: PathBuf::from(browser.path),
            headless,
            ignore_certificate_errors: false,
            viewport: info.viewport,
            base_url: None,
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            page: None,
            until: None,
            hold: None,
        },
        &|event| {
            if event.phase == "test" && event.status != "running" {
                println!("{} {} {}", event.status, event.spec, event.test);
                if !event.detail.is_empty() {
                    println!("  {}", event.detail);
                }
            }
        },
    )?;
    println!(
        "通过 {}  失败 {}{}",
        summary.passed,
        summary.failed,
        if summary.cancelled { "  已取消" } else { "" }
    );
    match cli_report(&report_project,&summary,&report_browser,started.elapsed().as_millis() as u64,started_at) {
        Ok(report)=>println!("测试报告：{}",report["directory"].as_str().unwrap_or("")),
        Err(error)=>eprintln!("测试结果保持原样，报告生成失败：{error}"),
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let state = Arc::new(AppState {
        control: RunControl::default(),
        ai: AiService::default(),
        stop: Arc::new(AtomicBool::new(false)),
        running: Arc::new(AtomicBool::new(false)),
        pid: Arc::new(Mutex::new(None)),
        events: Arc::new(EventBus {
            listeners: Mutex::new(Vec::new()),
        }),
        app: Mutex::new(None),
        live: Arc::new(LiveSession::new()),
        page: Mutex::new(None),
        active_browser: Mutex::new(String::new()),
        probe_lock: Mutex::new(()),
    });
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            app_info,
            example_path,
            open_project,
            verify_browser,
            run_specs,
            stop_run, pause_run, resume_run,
            feedback_command,
            ai_config_package_command,
            ai_settings_get, ai_settings_save, ai_skills, ai_generate, ai_adjust,
            ai_apply, ai_cancel, ai_page_context, ai_page_apply,
            probe_page_url, navigate_test_page, generate_project_documents,
            ai_project_generate, ai_project_save, ai_project_update, ai_project_prepare, ai_report_batch, ai_requirements_parse,
            ai_cypress_status, ai_cypress_install,
            ai_qa_explore, ai_qa_generate, ai_qa_observe
        ])
        .setup(|app| {
            if let Some(state) = app.try_state::<Arc<AppState>>() {
                if let Ok(mut slot) = state.app.lock() {
                    *slot = Some(app.handle().clone());
                }
                start_bridge(Arc::clone(state.inner()));
            }
            place_main_window(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("启动 ttt 失败");
}

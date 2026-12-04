use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cypress_core::{
    browsers, example_project, load_project, probe_browser, run_project, Browser, ProjectInfo,
    RunEvent, RunOptions, RunSummary,
};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

struct AppState {
    stop: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
    pid: Arc<Mutex<Option<u32>>>,
    events: EventBus,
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

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunRequest {
    project: String,
    specs: Vec<String>,
    browser: String,
    headless: bool,
    base_url: Option<String>,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        browsers: browsers(),
        source_version: "16.3.0",
    }
}

#[tauri::command]
fn example_path() -> Result<String, String> {
    example_project().map(|path| path.to_string_lossy().into_owned())
}

#[tauri::command]
fn open_project(path: String) -> Result<ProjectInfo, String> {
    load_project(Path::new(&path))
}

#[tauri::command]
fn verify_browser(path: String) -> Result<String, String> {
    probe_browser(Path::new(&path))
}

#[tauri::command]
fn run_specs(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    request: RunRequest,
) -> Result<RunSummary, String> {
    execute_run(Some(&app), state.inner(), request)
}

#[tauri::command]
fn stop_run(state: State<'_, Arc<AppState>>) {
    stop_browser(state.inner());
}

fn execute_run(
    app: Option<&AppHandle>,
    state: &AppState,
    request: RunRequest,
) -> Result<RunSummary, String> {
    if state.running.swap(true, Ordering::SeqCst) {
        return Err("已有运行中的测试".into());
    }
    let _guard = RunningGuard(Arc::clone(&state.running));
    state.stop.store(false, Ordering::Relaxed);
    run_project(
        RunOptions {
            project: Path::new(&request.project).to_path_buf(),
            specs: request.specs,
            browser: Path::new(&request.browser).to_path_buf(),
            headless: request.headless,
            base_url: request.base_url,
            stop: Arc::clone(&state.stop),
            pid: Arc::clone(&state.pid),
        },
        &|event| publish(app, state, &event),
    )
}

fn publish(app: Option<&AppHandle>, state: &AppState, event: &RunEvent) {
    if let Some(app) = app {
        let _ = app.emit("run://event", event);
    }
    if let Ok(line) = serde_json::to_string(event) {
        state.events.publish(&line);
    }
}

fn stop_browser(state: &AppState) {
    state.stop.store(true, Ordering::Relaxed);
    let pid = state.pid.lock().ok().and_then(|slot| *slot);
    if let Some(pid) = pid {
        let _ = std::process::Command::new("kill")
            .args(["-9", &format!("-{pid}")])
            .output();
        let _ = std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .output();
    }
}

fn dispatch(state: &AppState, name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "app_info" => serde_json::to_value(app_info()).map_err(|error| error.to_string()),
        "example_path" => example_path().map(Value::String),
        "open_project" => {
            let path = args
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            open_project(path).and_then(|info| {
                serde_json::to_value(info).map_err(|error| error.to_string())
            })
        }
        "verify_browser" => {
            let path = args
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            verify_browser(path).map(Value::String)
        }
        "run_specs" => {
            let request = serde_json::from_value(args.get("request").cloned().unwrap_or(Value::Null))
                .map_err(|error| error.to_string())?;
            execute_run(None, state, request).and_then(|summary| {
                serde_json::to_value(summary).map_err(|error| error.to_string())
            })
        }
        "stop_run" => {
            stop_browser(state);
            Ok(Value::Null)
        }
        _ => Err(format!("未知命令 {name}")),
    }
}

fn start_bridge(state: Arc<AppState>) {
    std::thread::spawn(move || {
        let listener = match TcpListener::bind("127.0.0.1:14721") {
            Ok(listener) => listener,
            Err(error) => {
                eprintln!("命令通道没有监听 127.0.0.1:14721: {error}");
                return;
            }
        };
        for incoming in listener.incoming() {
            let Ok(stream) = incoming else { continue };
            let state = Arc::clone(&state);
            std::thread::spawn(move || serve_bridge(stream, state));
        }
    });
}

fn serve_bridge(mut stream: TcpStream, state: Arc<AppState>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let Some((method, path, body)) = read_http(&mut stream) else {
        return;
    };
    if method == "OPTIONS" {
        let _ = write_http(&mut stream, 204, "text/plain", b"");
        return;
    }
    if method == "GET" && path == "/events" {
        serve_events(&mut stream, &state);
        return;
    }
    if method == "POST" && path == "/call" {
        let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let name = payload.get("command").and_then(Value::as_str).unwrap_or("");
        let args = payload.get("args").cloned().unwrap_or_else(|| json!({}));
        let result = dispatch(&state, name, &args);
        let (status, json_body) = match result {
            Ok(data) => (200, json!({ "ok": true, "data": data })),
            Err(error) => (400, json!({ "ok": false, "error": error })),
        };
        let bytes = serde_json::to_vec(&json_body).unwrap_or_else(|_| b"{}".to_vec());
        let _ = write_http(&mut stream, status, "application/json", &bytes);
        return;
    }
    let _ = write_http(&mut stream, 404, "text/plain", b"not found");
}

fn serve_events(stream: &mut TcpStream, state: &AppState) {
    let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nAccess-Control-Allow-Origin: *\r\n\r\n";
    if stream.write_all(header.as_bytes()).is_err() {
        return;
    }
    let receiver = state.events.subscribe();
    loop {
        match receiver.recv_timeout(Duration::from_secs(15)) {
            Ok(line) => {
                if stream
                    .write_all(format!("data: {line}\n\n").as_bytes())
                    .is_err()
                {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if stream.write_all(b": ping\n\n").is_err() {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        if stream.flush().is_err() {
            break;
        }
    }
}

fn read_http(stream: &mut TcpStream) -> Option<(String, String, Vec<u8>)> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        if buffer.len() > 65_536 {
            return None;
        }
        match stream.read(&mut chunk) {
            Ok(0) => return None,
            Ok(size) => {
                buffer.extend_from_slice(&chunk[..size]);
                if let Some(position) = buffer.windows(4).position(|window| window == b"\r\n\r\n")
                {
                    break position + 4;
                }
            }
            Err(_) => return None,
        }
    };
    let header = String::from_utf8_lossy(&buffer[..header_end]).to_string();
    let mut lines = header.lines();
    let request = lines.next().unwrap_or("");
    let mut content_length = 0usize;
    for line in lines {
        let lower = line.to_ascii_lowercase();
        if let Some(value) = lower.strip_prefix("content-length:") {
            content_length = value.trim().parse().unwrap_or(0).min(1_000_000);
        }
    }
    let mut body = buffer[header_end..].to_vec();
    while body.len() < content_length {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(size) => body.extend_from_slice(&chunk[..size]),
        }
    }
    body.truncate(content_length);
    let mut parts = request.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("/").to_string();
    Some((method, path, body))
}

fn write_http(stream: &mut TcpStream, status: u16, content_type: &str, body: &[u8]) -> std::io::Result<()> {
    let reason = if status == 200 { "OK" } else if status == 204 { "No Content" } else { "Error" };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: content-type\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

pub fn run_cli(args: &[String]) -> Result<(), String> {
    if args.first().map(String::as_str) != Some("run") {
        return Err("用法: cypress-tauri run [--project 目录] [--headed]".into());
    }
    let mut project = example_project()?;
    let mut headless = true;
    let mut index = 1;
    while index < args.len() {
        match args[index].as_str() {
            "--project" => {
                index += 1;
                let value = args.get(index).ok_or("缺少项目目录")?;
                project = PathBuf::from(value);
            }
            "--headed" => headless = false,
            other => return Err(format!("未知参数 {other}")),
        }
        index += 1;
    }
    let browser = browsers()
        .into_iter()
        .next()
        .ok_or("没有找到 Chrome、Chromium 或 Edge")?;
    let info = load_project(&project)?;
    println!("{} {}", browser.name, info.root);
    let summary = run_project(
        RunOptions {
            project,
            specs: info.specs.clone(),
            browser: PathBuf::from(browser.path),
            headless,
            base_url: None,
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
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
    Ok(())
}

fn place_main_window(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    window.unminimize()?;
    window.show()?;
    window.set_focus()?;
    #[cfg(target_os = "macos")]
    place_on_main_screen(&window)?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn place_on_main_screen(window: &tauri::WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSScreen;
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    let marker = MainThreadMarker::new().ok_or("窗口定位不在主线程")?;
    let screen = NSScreen::mainScreen(marker).ok_or("没有主屏幕")?;
    let visible = screen.visibleFrame();
    let width = (visible.size.width - 80.0).clamp(720.0, 1080.0);
    let height = (visible.size.height - 80.0).clamp(520.0, 720.0);
    let frame = NSRect::new(
        NSPoint::new(
            visible.origin.x + 40.0,
            visible.origin.y + visible.size.height - height - 40.0,
        ),
        NSSize::new(width, height),
    );
    let pointer = window.ns_window()? as *mut objc2_app_kit::NSWindow;
    if pointer.is_null() {
        return Err("没有原生窗口".into());
    }
    let native = unsafe { &*pointer };
    native.setFrame_display(frame, true);
    let placed = native.frame();
    eprintln!(
        "screen {:.0}x{:.0} at {:.0},{:.0}; window {:.0}x{:.0} at {:.0},{:.0}",
        visible.size.width,
        visible.size.height,
        visible.origin.x,
        visible.origin.y,
        placed.size.width,
        placed.size.height,
        placed.origin.x,
        placed.origin.y
    );
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let state = Arc::new(AppState {
        stop: Arc::new(AtomicBool::new(false)),
        running: Arc::new(AtomicBool::new(false)),
        pid: Arc::new(Mutex::new(None)),
        events: EventBus {
            listeners: Mutex::new(Vec::new()),
        },
    });
    start_bridge(Arc::clone(&state));
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            app_info,
            example_path,
            open_project,
            verify_browser,
            run_specs,
            stop_run
        ])
        .setup(|app| {
            place_main_window(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("启动 Cypress Tauri 失败");
}

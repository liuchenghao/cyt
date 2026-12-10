use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cypress_core::{
    browsers, example_project, load_project, probe_browser, run_project, Browser, LiveSession,
    ProjectInfo, RunEvent, RunOptions, RunSummary, Until,
};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

struct AppState {
    stop: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
    pid: Arc<Mutex<Option<u32>>>,
    events: EventBus,
    app: Mutex<Option<AppHandle>>,
    live: Arc<LiveSession>,
    page: Mutex<Option<WebviewWindow>>,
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
    #[serde(default)]
    until_spec: Option<String>,
    #[serde(default)]
    until_test: Option<String>,
    #[serde(default)]
    until_command: Option<u32>,
    #[serde(default)]
    keep_open: bool,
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
async fn run_specs(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    request: RunRequest,
) -> Result<RunSummary, String> {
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
) -> Result<RunSummary, String> {
    if state.running.swap(true, Ordering::SeqCst) {
        return Err("已有运行中的测试".into());
    }
    let _guard = RunningGuard(Arc::clone(&state.running));
    state.stop.store(false, Ordering::Relaxed);
    let keep = request.keep_open || !request.headless;
    if !keep {
        release_page(state);
    }
    let aut = if request.browser == "webview://tauri" {
        let handle = app
            .cloned()
            .or_else(|| state.app.lock().ok().and_then(|slot| slot.clone()))
            .ok_or("系统 WebView 需要桌面窗口")?;
        let (window, reused) = open_aut_window(&handle, request.headless)?;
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
        Box::new(move |expression: &str| eval_in_window(&window, expression))
            as Box<dyn FnMut(&str) -> Result<Value, String> + Send>
    });
    let until = match (request.until_spec, request.until_test, request.until_command) {
        (Some(spec), Some(test), Some(command)) => Some(Until { spec, test, command }),
        _ => None,
    };
    let summary = run_project(
        RunOptions {
            project: Path::new(&request.project).to_path_buf(),
            specs: request.specs,
            browser: Path::new(&request.browser).to_path_buf(),
            headless: request.headless,
            viewport: None,
            base_url: request.base_url,
            stop: Arc::clone(&state.stop),
            pid: Arc::clone(&state.pid),
            page,
            until,
            hold: keep.then(|| Arc::clone(&state.live)),
        },
        &|event| publish(app, state, &event),
    )?;
    if keep && !summary.cancelled {
        closer.0.take();
    }
    Ok(summary)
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

fn open_aut_window(app: &AppHandle, headless: bool) -> Result<(WebviewWindow, bool), String> {
    if let Some(existing) = app.get_webview_window("aut") {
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
        let built = WebviewWindowBuilder::new(&app_for_window, "aut", WebviewUrl::External(blank))
            .title("被测页面")
            .inner_size(1100.0, 800.0)
            .visible(false)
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

fn eval_in_window(window: &WebviewWindow, expression: &str) -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    {
        if let Some(payload) = expression.strip_prefix('\u{1}') {
            return install_route_script(window, payload);
        }
        eval_webkit(window, expression)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, expression);
        Err("系统 WebView 目前只在 macOS 上运行".into())
    }
}

#[cfg(target_os = "macos")]
fn eval_webkit(window: &WebviewWindow, expression: &str) -> Result<Value, String> {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSError, NSString};
    use objc2_web_kit::WKWebView;

    let source = serde_json::to_string(expression).map_err(|err| err.to_string())?;
    let script = format!(
        "JSON.stringify((function(){{ var value = eval({source}); return value === undefined ? null : value; }})())"
    );
    let (sender, receiver) = mpsc::channel();
    window
        .with_webview(move |webview| {
            let view = webview.inner() as *mut WKWebView;
            if view.is_null() {
                let _ = sender.send(Err("没有 WebView".into()));
                return;
            }
            let javascript = NSString::from_str(&script);
            let block = RcBlock::new(move |value: *mut AnyObject, error: *mut NSError| {
                let _ = sender.send(decode_js(value, error));
            });
            unsafe {
                (*view).evaluateJavaScript_completionHandler(&javascript, Some(&block));
            }
        })
        .map_err(|err| err.to_string())?;
    receiver
        .recv_timeout(Duration::from_secs(15))
        .map_err(|_| "WebView 脚本超时".to_string())?
}

#[cfg(target_os = "macos")]
fn decode_js(value: *mut objc2::runtime::AnyObject, error: *mut objc2_foundation::NSError) -> Result<Value, String> {
    unsafe {
        if !error.is_null() {
            return Err((&*error).localizedDescription().to_string());
        }
        if value.is_null() {
            return Ok(Value::Null);
        }
        let text: objc2::rc::Retained<objc2_foundation::NSString> =
            objc2::msg_send![&*value, description];
        let text = text.to_string();
        Ok(serde_json::from_str(&text).unwrap_or(Value::String(text)))
    }
}

#[cfg(target_os = "macos")]
fn install_route_script(window: &WebviewWindow, payload: &str) -> Result<Value, String> {
    use objc2::{MainThreadMarker, MainThreadOnly};
    use objc2_foundation::NSString;
    use objc2_web_kit::{WKUserContentController, WKUserScript, WKUserScriptInjectionTime};

    let source = route_hook(payload);
    let (sender, receiver) = mpsc::channel();
    window
        .with_webview(move |webview| {
            let pointer = webview.controller() as *mut WKUserContentController;
            if pointer.is_null() {
                let _ = sender.send(Err("没有 WebView 脚本控制器".into()));
                return;
            }
            let installed = unsafe {
                let Some(marker) = MainThreadMarker::new() else {
                    let _ = sender.send(Err("拦截脚本不在主线程".into()));
                    return;
                };
                let controller = &*pointer;
                let script = WKUserScript::initWithSource_injectionTime_forMainFrameOnly(
                    WKUserScript::alloc(marker),
                    &NSString::from_str(&source),
                    WKUserScriptInjectionTime::AtDocumentStart,
                    false,
                );
                controller.removeAllUserScripts();
                controller.addUserScript(&script);
                Ok(())
            };
            if installed.is_err() {
                let _ = sender.send(installed.map(|_| Value::Null));
                return;
            }
            let view = webview.inner() as *mut objc2_web_kit::WKWebView;
            if view.is_null() {
                let _ = sender.send(Ok(Value::Null));
                return;
            }
            let javascript = NSString::from_str(&source);
            let block = block2::RcBlock::new(move |_value: *mut objc2::runtime::AnyObject, _error: *mut objc2_foundation::NSError| {
                let _ = sender.send(Ok(Value::Null));
            });
            unsafe {
                (*view).evaluateJavaScript_completionHandler(&javascript, Some(&block));
            }
        })
        .map_err(|err| err.to_string())?;
    receiver
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| "安装拦截脚本超时".to_string())?
}

fn route_hook(payload: &str) -> String {
    format!(
        r#"(function() {{
  window.Cypress = window.Cypress || {{}};
  // WKWebView 在后台/非聚焦窗口会节流 CSS 动画帧，element-ui 的淡入过渡
  // （表单校验提示、tooltip popper）会卡在 opacity:0，`be.visible` 判负。
  // 测试环境下禁用过渡/动画，让元素立即到达最终态（真实 Cypress 也默认关动画）。
  if (!window.__cypressTauriNoAnim) {{
    window.__cypressTauriNoAnim = true;
    var noAnim = document.createElement('style');
    // WKWebView 后台窗口冻结动画时钟：transitionend 永不派发，Vue 过渡类
    // （el-zoom-in-top-enter / el-fade-in-linear-enter 的 opacity:0）卡死。
    // 缩短时长无效（时钟不走）。直接用 !important 把这些类的起始帧属性钉到
    // 最终态：opacity:1、transform:none。过渡类摘不摘都无所谓，视觉立即到位。
    noAnim.textContent = [
      '*, *::before, *::after {{ transition-duration: 0.001s !important; transition-delay: 0s !important; animation-duration: 0.001s !important; animation-delay: 0s !important; }}',
      '[class*="-enter"], [class*="-enter-active"], [class*="-enter-to"],',
      '[class*="-appear"], [class*="-appear-active"], [class*="-appear-to"] {{',
      '  opacity: 1 !important; transform: none !important;',
      '}}',
      // leave 类不钉 opacity:0：Vue 在 leave-to 阶段元素仍在 DOM，
      // 钉 0 配合过渡时钟冻结会让 `not.exist` 前的元素判定混乱；
      // leave 的最终移除由 Vue 的 transitionend/timeout 兜底，保持原样即可。
    ].join('\n');
    (document.head || document.documentElement).appendChild(noAnim);
  }}
  window.__cypressTauriStubs = {payload};
  if (window.__cypressTauriHooked) return;
  window.__cypressTauriHooked = true;
  function matches(pattern, url) {{
    pattern = String(pattern || '').trim().replace(/^\*\*\/?/, '').replace(/^\*/, '').replace(/\*$/, '');
    return pattern.length > 0 && String(url).indexOf(pattern) !== -1;
  }}
  function take(method, url, body) {{
    var stubs = window.__cypressTauriStubs || [];
    method = String(method || 'GET').toUpperCase();
    for (var i = stubs.length - 1; i >= 0; i--) {{
      var stub = stubs[i];
      if (String(stub.method || 'GET').toUpperCase() === method && matches(stub.pattern, url)) {{
        if (stub.alias) {{
          var text = typeof body === 'string' ? body : '';
          window.__cypressTauriHits = window.__cypressTauriHits || [];
          window.__cypressTauriHits.push({{ alias: stub.alias, url: String(url || ''), body: text }});
        }}
        // query 条件分支：按请求 URL 的 query 参数选分支（与 Chrome CDP 路径一致）。
        // 无分支或无匹配时用 stub 自身的默认 status/body。
        var brs = stub.branches || [];
        if (brs.length) {{
          var q = String(url).split('?')[1] || '';
          var pairs = q ? q.split('&') : [];
          for (var bi = 0; bi < brs.length; bi++) {{
            var br = brs[bi];
            for (var pi = 0; pi < pairs.length; pi++) {{
              var eq = pairs[pi].indexOf('=');
              var k = eq === -1 ? pairs[pi] : pairs[pi].slice(0, eq);
              var v = eq === -1 ? '' : pairs[pi].slice(eq + 1);
              try {{ v = decodeURIComponent(v.replace(/\+/g, ' ')); }} catch (e) {{}}
              if (k === br.key && v === br.value) {{
                return {{ method: stub.method, pattern: stub.pattern, alias: '', delay: stub.delay, status: br.status, body: br.body }};
              }}
            }}
          }}
        }}
        return stub;
      }}
    }}
    return null;
  }}
  function wait(stub, done) {{
    setTimeout(done, Number(stub && stub.delay) || 0);
  }}
  var origFetch = window.fetch;
  if (origFetch) {{
    window.fetch = function(input, init) {{
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      var method = (init && init.method) || (input && input.method) || 'GET';
      var stub = take(method, url, init && init.body);
      if (!stub) return origFetch.apply(this, arguments);
      return new Promise(function(resolve) {{
        wait(stub, function() {{
          resolve(new Response(stub.body, {{ status: stub.status, headers: {{ 'Content-Type': 'application/json' }} }}));
        }});
      }});
    }};
  }}
  var Real = window.XMLHttpRequest;
  window.XMLHttpRequest = function() {{
    var real = new Real();
    var method = 'GET';
    var url = '';
    var listeners = {{}};
    var api = {{
      readyState: 0,
      status: 0,
      statusText: '',
      responseText: '',
      response: '',
      responseType: '',
      open: function(nextMethod, nextUrl) {{
        method = nextMethod;
        url = String(nextUrl);
        return real.open.apply(real, arguments);
      }},
      setRequestHeader: function() {{ return real.setRequestHeader.apply(real, arguments); }},
      abort: function() {{ return real.abort(); }},
      getAllResponseHeaders: function() {{
        return api._stub ? 'content-type: application/json\r\n' : real.getAllResponseHeaders();
      }},
      getResponseHeader: function(name) {{
        if (api._stub && String(name).toLowerCase() === 'content-type') return 'application/json';
        return real.getResponseHeader(name);
      }},
      addEventListener: function(name, fn) {{
        real.addEventListener(name, fn);
        (listeners[name] = listeners[name] || []).push(fn);
      }},
      removeEventListener: function(name, fn) {{
        real.removeEventListener(name, fn);
        listeners[name] = (listeners[name] || []).filter(function(item) {{ return item !== fn; }});
      }},
      dispatchEvent: function(event) {{
        var list = listeners[event.type] || [];
        for (var i = 0; i < list.length; i++) list[i].call(api, event);
        if (event.type === 'readystatechange' && typeof api._ready === 'function') api._ready.call(api, event);
        var handler = api['on' + event.type];
        if (event.type !== 'readystatechange' && typeof handler === 'function') handler.call(api, event);
      }},
      send: function(body) {{
        var stub = take(method, url, body);
        if (!stub) return real.send.apply(real, arguments);
        api._stub = stub;
        var text = stub.body == null ? '' : String(stub.body);
        var parsed = text;
        try {{ parsed = JSON.parse(text); }} catch (error) {{}}
        wait(stub, function() {{
          api.readyState = 4;
          api.status = stub.status;
          api.statusText = 'OK';
          api.responseText = text;
          api.response = api.responseType === 'json' ? parsed : text;
          api.dispatchEvent({{ type: 'readystatechange' }});
          api.dispatchEvent({{ type: 'load' }});
          api.dispatchEvent({{ type: 'loadend' }});
        }});
      }}
    }};
    Object.defineProperty(api, 'onreadystatechange', {{
      configurable: true,
      get: function() {{ return api._ready || null; }},
      set: function(fn) {{ real.onreadystatechange = fn; api._ready = fn; }}
    }});
    return api;
  }};
}})();"#
    )
}

fn publish(app: Option<&AppHandle>, state: &AppState, event: &RunEvent) {
    if event.status == "failed" {
        eprintln!("失败 {} — {}", event.spec, event.test);
        if !event.command.is_empty() {
            eprintln!("  {}", event.command);
        }
        if !event.detail.is_empty() {
            eprintln!("  {}", event.detail);
        }
    }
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
        .find(|item| item.path != "webview://tauri")
        .ok_or("没有找到 Chrome 或 Firefox")?;
    let info = load_project(&project)?;
    println!("{} {}", browser.name, info.root);
    let summary = run_project(
        RunOptions {
            project,
            specs: info.specs.clone(),
            browser: PathBuf::from(browser.path),
            headless,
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
fn place_aut_window(window: &WebviewWindow) {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSScreen;
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    let Some(marker) = MainThreadMarker::new() else {
        return;
    };
    let Some(screen) = NSScreen::mainScreen(marker) else {
        return;
    };
    let visible = screen.visibleFrame();
    // AUT 窗口上限提到 1440x900（与 cypress.config.js 的 viewportWidth/Height 一致）：
    // 首页 .table-card 是 min-width:1100px，之前 clamp 到 1100x800 会让页面横向溢出，
    // tooltip/表单校验提示被裁剪，`be.visible` 判负。上限放开后，大屏上窗口能开到
    // 配置的视口尺寸，页面不溢出。
    let width = (visible.size.width - 160.0).clamp(640.0, 1440.0);
    let height = (visible.size.height - 160.0).clamp(480.0, 900.0);
    let frame = NSRect::new(
        NSPoint::new(
            visible.origin.x + visible.size.width - width - 36.0,
            visible.origin.y + 36.0,
        ),
        NSSize::new(width, height),
    );
    let Ok(pointer) = window.ns_window() else {
        return;
    };
    let pointer = pointer as *mut objc2_app_kit::NSWindow;
    if pointer.is_null() {
        return;
    }
    unsafe { &*pointer }.setFrame_display(frame, true);
}

#[cfg(target_os = "macos")]
fn place_on_main_screen(window: &tauri::WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSScreen;
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    let marker = MainThreadMarker::new().ok_or("窗口定位不在主线程")?;
    let screen = NSScreen::mainScreen(marker).ok_or("没有主屏幕")?;
    let visible = screen.visibleFrame();
    // 同 place_aut_window：上限提到 1440x900，避免首页在过窄窗口里横向溢出。
    let width = (visible.size.width - 80.0).clamp(720.0, 1440.0);
    let height = (visible.size.height - 80.0).clamp(520.0, 900.0);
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
        app: Mutex::new(None),
        live: Arc::new(LiveSession::new()),
        page: Mutex::new(None),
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
            if let Some(state) = app.try_state::<Arc<AppState>>() {
                if let Ok(mut slot) = state.app.lock() {
                    *slot = Some(app.handle().clone());
                }
            }
            place_main_window(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("启动 Cypress Tauri 失败");
}

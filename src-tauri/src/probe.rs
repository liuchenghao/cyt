use super::*;

pub(super) fn probe_page(state: &AppState, input: &str, ignore: bool) -> Result<Value, String> {
    let _probe_guard = state.probe_lock.lock().map_err(|e| e.to_string())?;
    let url = tauri::Url::parse(input).map_err(|_| "页面链接无效")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none()
        || !url.username().is_empty() || url.password().is_some() {
        return Err("页面链接必须是无内嵌凭据的 HTTP(S) 地址".into());
    }
    let app = state.app.lock().map_err(|e| e.to_string())?.clone().ok_or("链接探测需要桌面窗口")?;
    // A separate, reusable window preserves login cookies and leaves paused tests intact.
    let window = if let Some(window) = reusable_window(&app, "page-probe", ignore)? {
        reset_probe(&window)?;
        let _ = window.show();
        window
    } else {
        let (sender, receiver) = mpsc::channel();
        let builder_app = app.clone();
        app.run_on_main_thread(move || {
            let result = WebviewWindowBuilder::new(&builder_app, "page-probe", WebviewUrl::External("about:blank".parse().unwrap()))
                .title("页面探测 · 登录后可在生成页重新探测")
                .inner_size(1100.0, 800.0).incognito(ignore).build().map_err(|e| e.to_string());
            let _ = sender.send(result);
        }).map_err(|e| e.to_string())?;
        let window = receiver.recv_timeout(Duration::from_secs(10)).map_err(|_| "创建探测窗口超时")??;
        if let Err(error) = install_certificate_policy(&window, ignore) {
            let _ = window.destroy();
            return Err(error);
        }
        window
    };
    window.navigate(url).map_err(|e| e.to_string())?;
    capture_probe(&window, None)
}

pub(super) fn reset_probe(window: &WebviewWindow) -> Result<(), String> {
    // Clear the previous document before navigation; a slow new request must not return old evidence.
    window.navigate("about:blank".parse().unwrap()).map_err(|e| e.to_string())?;
    let start = std::time::Instant::now();
    while start.elapsed() < Duration::from_secs(5) {
        if eval_in_window(window, "location.href === 'about:blank' && document.readyState === 'complete'") == Ok(Value::Bool(true)) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Err("清理上一次页面探测超时，请关闭探测窗口后重试".into())
}

pub(super) fn capture_probe(window: &WebviewWindow, stop: Option<&AtomicBool>) -> Result<Value, String> {
    let start = std::time::Instant::now();
    let mut previous = String::new();
    let mut stable = 0;
    while start.elapsed() < Duration::from_secs(25) {
        if stop.is_some_and(|stop| stop.load(Ordering::Relaxed)) { return Err("运行已停止，取消页面跳转".into()); }
        if let Some(error) = navigation_error(window)? { return Err(error); }
        let value = eval_in_window(window, r#"(() => {
            if (!/^https?:/.test(location.href) || document.readyState === 'loading' || !document.body) return null;
            const body = document.body.cloneNode(true);
            body.querySelectorAll('script,style,noscript,input[type=password],input[type=hidden]').forEach(el => el.remove());
            body.querySelectorAll('input,textarea').forEach(el => {el.removeAttribute('value');el.textContent=''});
            if (!body.textContent.trim() && !body.querySelector('input,textarea,button,select,a,img,canvas,svg')) return null;
            return {url:location.href,title:document.title,readyState:document.readyState,html:body.outerHTML.slice(0,60000),
                links:Array.from(document.querySelectorAll('a[href]')).slice(0,60).map(a=>({text:a.innerText,url:a.href}))};
        })()"#);
        if let Ok(value) = value {
            if !value.is_null() {
                let signature = value.to_string();
                if signature == previous { stable += 1; } else { stable = 0; previous = signature; }
                if stable >= 3 { return Ok(value); }
            }
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    if !previous.is_empty() { return serde_json::from_str(&previous).map_err(|e| e.to_string()); }
    Err("页面探测超时，请确认链接可访问；需要登录时请先在被测窗口完成登录".into())
}

#[tauri::command]
pub(super) async fn probe_page_url(state: State<'_, Arc<AppState>>, url: String, ignore_certificate_errors: Option<bool>) -> Result<Value, String> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || probe_page(&state, &url, ignore_certificate_errors.unwrap_or(false))).await.map_err(|e| e.to_string())?
}

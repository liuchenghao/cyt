use super::*;

#[derive(Default)]
pub(super) struct RunControl {
    requested: AtomicBool,
    paused: AtomicBool,
}

impl RunControl {
    pub fn reset(&self) {
        self.requested.store(false, Ordering::SeqCst);
        self.paused.store(false, Ordering::SeqCst);
    }

    pub fn checkpoint(&self, stop: &AtomicBool) {
        while self.requested.load(Ordering::SeqCst) && !stop.load(Ordering::Relaxed) {
            self.paused.store(true, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(20));
        }
        self.paused.store(false, Ordering::SeqCst);
    }

    pub fn editable(&self, running: bool) -> bool {
        !running || self.paused.load(Ordering::SeqCst)
    }
}

pub(super) fn pause(state: &AppState) -> Result<Value, String> {
    if state.active_browser.lock().ok().is_some_and(|browser| browser.as_str() == official_cypress::ACTIVE) {
        return Err("官方 Cypress 不支持从 ttt 暂停或单步运行。".into());
    }
    state.control.requested.store(true, Ordering::SeqCst);
    let started = std::time::Instant::now();
    while state.running.load(Ordering::SeqCst) && !state.control.paused.load(Ordering::SeqCst) {
        if started.elapsed() > Duration::from_secs(30) {
            state.control.requested.store(false, Ordering::SeqCst);
            return Err("当前命令尚未结束，未能暂停，请重试".into());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Ok(json!({"paused": true}))
}

#[tauri::command]
pub(super) async fn pause_run(state: State<'_, Arc<AppState>>) -> Result<Value, String> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || pause(&state)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(super) fn resume_run(state: State<'_, Arc<AppState>>) {
    state.control.requested.store(false, Ordering::SeqCst);
}

pub(super) fn page_context(state: &AppState) -> Result<Value, String> {
    ensure_editable(state)?;
    require_webview(state)?;
    let window = state.page.lock().map_err(|e| e.to_string())?.clone()
        .ok_or("请先在系统 WebView 中运行用例并保留页面")?;
    eval_in_window(&window, r#"JSON.stringify((() => {
        const body = document.body?.cloneNode(true);
        body?.querySelectorAll('script, input[type=password], input[type=hidden]').forEach(el => el.remove());
        return {url:location.href,title:document.title,html:body?.outerHTML.slice(0,60000) || ''};
    })())"#)
}

pub(super) fn require_webview(state: &AppState) -> Result<(), String> {
    let active = state.active_browser.lock().map_err(|e| e.to_string())?;
    if active.is_empty() {
        return Err("尚无运行中的被测页面。生成用例可在生成页输入链接并探测；调整页面请先使用系统 WebView 运行用例。".into());
    }
    if active.as_str() != "webview://tauri" {
        return Err("当前页面读取和调整仅支持系统 WebView；请使用系统 WebView 运行用例".into());
    }
    Ok(())
}

pub(super) fn ensure_editable(state: &AppState) -> Result<(), String> {
    if !state.control.editable(state.running.load(Ordering::SeqCst)) {
        return Err("请先暂停运行再调整用例或页面".into());
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn ai_page_context(state: State<'_, Arc<AppState>>) -> Result<Value, String> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || page_context(&state)).await.map_err(|e| e.to_string())?
}

pub(super) fn apply_page(state: &AppState, script: &str) -> Result<Value, String> {
    ensure_editable(state)?;
    require_webview(state)?;
    if script.len() > 100_000 { return Err("页面脚本过长".into()); }
    let window = state.page.lock().map_err(|e| e.to_string())?.clone()
        .ok_or("没有可调整的系统 WebView 页面")?;
    eval_in_window(&window, script)
}

#[tauri::command]
pub(super) async fn ai_page_apply(state: State<'_, Arc<AppState>>, script: String) -> Result<Value, String> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || apply_page(&state, &script)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checkpoint_blocks_until_resume_and_stop_unblocks() {
        let control = Arc::new(RunControl::default());
        let stop = Arc::new(AtomicBool::new(false));
        for stopping in [false, true] {
            control.requested.store(true, Ordering::SeqCst);
            let other = Arc::clone(&control);
            let cancelled = Arc::clone(&stop);
            let (done, result) = mpsc::channel();
            let worker = std::thread::spawn(move || {
                other.checkpoint(&cancelled);
                done.send(()).unwrap();
            });
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            while !control.paused.load(Ordering::SeqCst) {
                assert!(std::time::Instant::now() < deadline);
                std::thread::yield_now();
            }
            assert!(result.try_recv().is_err());
            if stopping { stop.store(true, Ordering::SeqCst); }
            else { control.requested.store(false, Ordering::SeqCst); }
            result.recv_timeout(Duration::from_secs(1)).unwrap();
            worker.join().unwrap();
            assert!(!control.paused.load(Ordering::SeqCst));
        }
    }

    #[test]
    fn editing_requires_acknowledged_pause() {
        let control = RunControl::default();
        assert!(control.editable(false));
        assert!(!control.editable(true));
        control.requested.store(true, Ordering::SeqCst);
        assert!(!control.editable(true));
        control.paused.store(true, Ordering::SeqCst);
        assert!(control.editable(true));
        control.reset();
        assert!(!control.editable(true));
    }
}

use super::*;

fn navigation_url(input: &str) -> Result<tauri::Url, String> {
    if input.len() > 8192 { return Err("链接目标超过 8192 字符".into()); }
    let url = tauri::Url::parse(input).map_err(|_| "链接目标必须是有效的 HTTP(S) 地址")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none()
        || !url.username().is_empty() || url.password().is_some() {
        return Err("链接目标必须是无内嵌凭据的 HTTP(S) 地址".into());
    }
    Ok(url)
}

pub(super) fn navigate_page(state: &AppState, input: &str) -> Result<Value, String> {
    let url = navigation_url(input)?;
    ensure_editable(state)?;
    require_webview(state)?;
    let window = state.page.lock().map_err(|e| e.to_string())?.clone()
        .ok_or("请先在系统 WebView 中运行用例并保留页面")?;
    if state.stop.load(Ordering::Relaxed) { return Err("运行已停止，取消页面跳转".into()); }
    clear_navigation_error(&window)?;
    reset_probe(&window)?;
    ensure_editable(state)?;
    if state.stop.load(Ordering::Relaxed) { return Err("运行已停止，取消页面跳转".into()); }
    // Navigate a validated URL only; never execute generated page scripts or resume the test.
    window.navigate(url).map_err(|e| e.to_string())?;
    let page = capture_probe(&window, Some(&state.stop))?;
    window.show().map_err(|e| e.to_string())?;
    Ok(page)
}

#[tauri::command]
pub(super) async fn navigate_test_page(state: State<'_, Arc<AppState>>, url: String) -> Result<Value, String> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || navigate_page(&state, &url)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_only_accepts_bounded_http_urls_without_credentials() {
        for url in ["javascript:alert(1)", "file:///tmp/page", "data:text/html,test", "/relative", "//example.test", "https://user:secret@example.test/"] {
            assert!(navigation_url(url).is_err(), "must reject {url}");
        }
        assert!(navigation_url(&format!("https://example.test/{}", "a".repeat(8192))).is_err());
        assert_eq!(navigation_url("https://example.test/path#route").unwrap().as_str(), "https://example.test/path#route");
    }
}

use super::*;

pub(super) fn eval_in_window(window: &WebviewWindow, expression: &str) -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    {
        if let Some(payload) = expression.strip_prefix('\u{1}') {
            return install_route_script(window, payload);
        }
        eval_webkit(window, expression)
    }
    #[cfg(windows)]
    {
        if let Some(payload) = expression.strip_prefix('\u{1}') { return webview_windows::install(window,payload); }
        webview_windows::eval(window,expression)
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (window, expression);
        Err("此平台尚未实现系统 WebView 执行通道".into())
    }
}

#[cfg(target_os = "macos")]
pub(super) fn eval_webkit(window: &WebviewWindow, expression: &str) -> Result<Value, String> {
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
pub(super) fn decode_js(value: *mut objc2::runtime::AnyObject, error: *mut objc2_foundation::NSError) -> Result<Value, String> {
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
pub(super) fn install_route_script(window: &WebviewWindow, payload: &str) -> Result<Value, String> {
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

pub(super) fn route_hook(payload: &str) -> String {
    format!(
        r#"(function() {{
  window.Cypress = window.Cypress || {{}};
  // WKWebView 在后台/非聚焦窗口会节流 CSS 动画帧，element-ui 的淡入过渡
  // （表单校验提示、tooltip popper）会卡在 opacity:0，`be.visible` 判负。
  // 测试环境下禁用过渡/动画，让元素立即到达最终态（真实 Cypress 也默认关动画）。
  if (!window.__tttNoAnim) {{
    window.__tttNoAnim = true;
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
}})();
{network}"#,
        network = ttt_core::network_hook(payload),
    )
}

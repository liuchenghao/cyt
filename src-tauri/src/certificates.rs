use super::*;

// Changing policy requires a fresh WebView so previously accepted TLS connections cannot leak.
pub(super) fn reusable_window(app: &AppHandle, label: &str, ignore: bool) -> Result<Option<WebviewWindow>, String> {
    let Some(window) = app.get_webview_window(label) else { return Ok(None) };
    // A closing window can remain registered briefly; unreadable native state must never be reused.
    if certificate_mode(&window).is_ok_and(|mode| mode == ignore) { return Ok(Some(window)); }
    window.destroy().map_err(|e| e.to_string())?;
    let start = std::time::Instant::now();
    while app.get_webview_window(label).is_some() {
        if start.elapsed() > Duration::from_secs(5) { return Err("切换证书校验时关闭旧窗口超时".into()); }
        std::thread::sleep(Duration::from_millis(20));
    }
    Ok(None)
}

#[cfg(not(target_os = "macos"))]
fn certificate_mode(_: &WebviewWindow) -> Result<bool, String> { Ok(false) }

#[cfg(not(target_os = "macos"))]
pub(super) fn install_certificate_policy(_: &WebviewWindow, ignore: bool) -> Result<(), String> {
    if ignore { Err("此平台的 WebView 不支持忽略证书错误，请选择 Chrome 或 Firefox".into()) } else { Ok(()) }
}

#[cfg(not(target_os = "macos"))]
pub(super) fn navigation_error(_: &WebviewWindow) -> Result<Option<String>, String> { Ok(None) }

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use objc2::{define_class, msg_send, DefinedClass, MainThreadOnly};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject, Sel};
    use objc2_foundation::{NSError, NSURLAuthenticationChallenge, NSURLCredential, NSURLSessionAuthChallengeDisposition};
    use objc2_web_kit::{WKNavigation, WKNavigationDelegate, WKWebView};

    struct DelegateState {
        original: Retained<ProtocolObject<dyn WKNavigationDelegate>>,
        ignore: bool,
        error: RefCell<Option<String>>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = DelegateState]
        struct CertificateDelegate;

        unsafe impl NSObjectProtocol for CertificateDelegate {
            #[unsafe(method(respondsToSelector:))]
            fn responds(&self, selector: Sel) -> bool {
                let own: bool = unsafe { msg_send![super(self), respondsToSelector: selector] };
                own || self.ivars().original.respondsToSelector(selector)
            }
        }

        impl CertificateDelegate {
            // Forward every untouched callback to Wry (navigation, injected scripts, downloads).
            #[unsafe(method(forwardingTargetForSelector:))]
            fn forwarding_target(&self, selector: Sel) -> *mut AnyObject {
                if self.ivars().original.respondsToSelector(selector) {
                    Retained::as_ptr(&self.ivars().original) as *mut AnyObject
                } else { std::ptr::null_mut() }
            }
        }

        unsafe impl WKNavigationDelegate for CertificateDelegate {
            #[unsafe(method(webView:didReceiveAuthenticationChallenge:completionHandler:))]
            unsafe fn challenge(&self, view: &WKWebView, challenge: &NSURLAuthenticationChallenge,
                handler: &block2::DynBlock<dyn Fn(NSURLSessionAuthChallengeDisposition, *mut NSURLCredential)>) {
                let space = challenge.protectionSpace();
                if self.ivars().ignore && space.authenticationMethod().to_string() == "NSURLAuthenticationMethodServerTrust" {
                    // SecTrust is owned by the challenge; the credential is retained through completion.
                    let trust: *mut AnyObject = unsafe { msg_send![&*space, serverTrust] };
                    if !trust.is_null() {
                        let credential: Retained<NSURLCredential> = unsafe {
                            msg_send![objc2::class!(NSURLCredential), credentialForTrust: trust]
                        };
                        handler.call((NSURLSessionAuthChallengeDisposition::UseCredential, Retained::as_ptr(&credential) as *mut _));
                        return;
                    }
                }
                let selector = objc2::sel!(webView:didReceiveAuthenticationChallenge:completionHandler:);
                if self.ivars().original.respondsToSelector(selector) {
                    unsafe { self.ivars().original.webView_didReceiveAuthenticationChallenge_completionHandler(view, challenge, handler) };
                } else {
                    handler.call((NSURLSessionAuthChallengeDisposition::PerformDefaultHandling, std::ptr::null_mut()));
                }
            }

            #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
            unsafe fn provisional_failure(&self, view: &WKWebView, navigation: Option<&WKNavigation>, error: &NSError) {
                self.record_error(error);
                if self.ivars().original.respondsToSelector(objc2::sel!(webView:didFailProvisionalNavigation:withError:)) {
                    unsafe { self.ivars().original.webView_didFailProvisionalNavigation_withError(view, navigation, error) };
                }
            }

            #[unsafe(method(webView:didFailNavigation:withError:))]
            unsafe fn failure(&self, view: &WKWebView, navigation: Option<&WKNavigation>, error: &NSError) {
                self.record_error(error);
                if self.ivars().original.respondsToSelector(objc2::sel!(webView:didFailNavigation:withError:)) {
                    unsafe { self.ivars().original.webView_didFailNavigation_withError(view, navigation, error) };
                }
            }
        }
    );

    impl CertificateDelegate {
        fn record_error(&self, error: &NSError) {
            // -999 is the expected cancellation when a reused page starts a new navigation.
            if error.code() == -999 { return; }
            let prefix = if error.domain().to_string() == "NSURLErrorDomain" && (-1206..=-1200).contains(&error.code()) {
                "HTTPS 证书或安全连接错误"
            } else { "页面加载失败" };
            *self.ivars().error.borrow_mut() = Some(format!("{prefix}：{}", error.localizedDescription()));
        }
    }

    thread_local! {
        // WKWebView's delegate property is weak; retain only until this window is destroyed.
        static DELEGATES: RefCell<HashMap<usize, Retained<CertificateDelegate>>> = RefCell::new(HashMap::new());
    }

    pub(super) fn install(window: &WebviewWindow, ignore: bool) -> Result<(), String> {
        let (sender, receiver) = mpsc::channel();
        window.with_webview(move |native| {
            let result = (|| {
                let view = unsafe { (native.inner() as *mut WKWebView).as_ref() }.ok_or("没有 WebView")?;
                let original = unsafe { view.navigationDelegate() }.ok_or("没有 WebView 导航代理")?;
                let allocated = CertificateDelegate::alloc(view.mtm()).set_ivars(DelegateState {
                    original, ignore, error: RefCell::new(None),
                });
                let delegate: Retained<CertificateDelegate> = unsafe { msg_send![super(allocated), init] };
                unsafe { view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate))) };
                let key = native.inner() as usize;
                DELEGATES.with_borrow_mut(|map| { map.insert(key, delegate); });
                Ok::<_, String>(key)
            })();
            let _ = sender.send(result);
        }).map_err(|e| e.to_string())?;
        let key = receiver.recv_timeout(Duration::from_secs(5)).map_err(|_| "设置 WebView 证书策略超时")??;
        let app = window.app_handle().clone();
        window.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let _ = app.run_on_main_thread(move || { DELEGATES.with_borrow_mut(|map| { map.remove(&key); }); });
            }
        });
        Ok(())
    }

    pub(super) fn state(window: &WebviewWindow, clear_error: bool) -> Result<(bool, Option<String>), String> {
        let (sender, receiver) = mpsc::channel();
        window.with_webview(move |native| {
            let state = DELEGATES.with_borrow(|map| map.get(&(native.inner() as usize)).map(|delegate| {
                let error = if clear_error { delegate.ivars().error.borrow_mut().take() }
                    else { delegate.ivars().error.borrow().clone() };
                (delegate.ivars().ignore, error)
            })).unwrap_or((false, None));
            let _ = sender.send(state);
        }).map_err(|e| e.to_string())?;
        receiver.recv_timeout(Duration::from_secs(5)).map_err(|_| "读取 WebView 证书策略超时".into())
    }
}

#[cfg(target_os = "macos")]
fn certificate_mode(window: &WebviewWindow) -> Result<bool, String> {
    let (ignore, _) = macos::state(window, true)?;
    Ok(ignore)
}

#[cfg(target_os = "macos")]
pub(super) fn install_certificate_policy(window: &WebviewWindow, ignore: bool) -> Result<(), String> { macos::install(window, ignore) }

#[cfg(target_os = "macos")]
pub(super) fn navigation_error(window: &WebviewWindow) -> Result<Option<String>, String> {
    macos::state(window, false).map(|(_, error)| error)
}

pub(super) fn clear_navigation_error(window: &WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    { macos::state(window, true).map(|_| ()) }
    #[cfg(windows)]
    { let _ = window; Ok(()) }
    #[cfg(not(any(target_os = "macos", windows)))]
    { let _ = window; Err("此平台尚未实现系统 WebView 执行通道".into()) }
}

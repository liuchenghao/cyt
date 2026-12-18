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


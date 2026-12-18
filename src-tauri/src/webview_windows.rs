use super::*;

fn script(expression: &str) -> Result<String, String> {
    let source = serde_json::to_string(expression).map_err(|e| e.to_string())?;
    Ok(format!("(function(){{try{{var value=eval({source});return {{ok:true,value:value===undefined?null:value}};}}catch(error){{return {{ok:false,error:String(error && error.message || error)}};}}}})()"))
}

fn decode(text: &str) -> Result<Value, String> {
    let result: Value = serde_json::from_str(text).map_err(|_| "WebView2 返回了无效的脚本结果")?;
    match result["ok"].as_bool() {
        Some(true) => Ok(result.get("value").cloned().unwrap_or(Value::Null)),
        Some(false) => Err(result["error"].as_str().unwrap_or("WebView2 脚本执行失败").to_owned()),
        None => Err("WebView2 没有返回脚本结果".into()),
    }
}

#[cfg(windows)]
pub(super) fn eval(window: &WebviewWindow, expression: &str) -> Result<Value, String> {
    let (sender,receiver) = mpsc::channel();
    window.eval_with_callback(script(expression)?, move |text| { let _ = sender.send(decode(&text)); }).map_err(|e| e.to_string())?;
    receiver.recv_timeout(Duration::from_secs(15)).map_err(|_| "WebView2 脚本超时".to_owned())?
}

#[cfg(windows)]
mod routes {
    use super::*;
    use std::collections::HashMap;
    use std::sync::OnceLock;
    use webview2_com::AddScriptToExecuteOnDocumentCreatedCompletedHandler;
    use ::windows::core::HSTRING;

    struct Route { id: Mutex<Option<String>>, alive: AtomicBool }
    fn all() -> &'static Mutex<HashMap<String,Arc<Route>>> {
        static ROUTES: OnceLock<Mutex<HashMap<String,Arc<Route>>>> = OnceLock::new();
        ROUTES.get_or_init(|| Mutex::new(HashMap::new()))
    }
    fn for_window(window: &WebviewWindow) -> Result<Arc<Route>,String> {
        let key = window.label().to_owned();
        let mut map = all().lock().map_err(|e| e.to_string())?;
        if let Some(route) = map.get(&key) { return Ok(route.clone()); }
        let route = Arc::new(Route { id: Mutex::new(None), alive: AtomicBool::new(true) });
        map.insert(key.clone(),route.clone());
        let watched = route.clone();
        window.on_window_event(move |event| {
            if matches!(event,tauri::WindowEvent::Destroyed) {
                watched.alive.store(false,Ordering::SeqCst);
                if let Ok(mut map) = all().lock() {
                    if map.get(&key).is_some_and(|entry| Arc::ptr_eq(entry,&watched)) { map.remove(&key); }
                }
            }
        });
        Ok(route)
    }

    pub(crate) fn install(window: &WebviewWindow, payload: &str) -> Result<Value,String> {
        let source = super::super::webview::route_hook(payload);
        let javascript = source.clone();
        let route = for_window(window)?;
        let (sender,receiver) = mpsc::channel();
        window.with_webview(move |native| {
            let complete = sender.clone();
            let result = (|| {
                let view = unsafe { native.controller().CoreWebView2() }.map_err(|e| e.to_string())?;
                let old = route.id.lock().map_err(|e| e.to_string())?.clone();
                if let Some(id) = old {
                    unsafe { view.RemoveScriptToExecuteOnDocumentCreated(&HSTRING::from(id)) }.map_err(|e| e.to_string())?;
                    *route.id.lock().map_err(|e| e.to_string())? = None;
                }
                // Replace only our route script, preserving Tauri's initialization scripts.
                let handler = AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(move |status,id| {
                    let result = status.map_err(|e| e.to_string()).and_then(|_| {
                        if !route.alive.load(Ordering::SeqCst) { return Err("WebView2 窗口已关闭".into()); }
                        *route.id.lock().map_err(|e| e.to_string())? = Some(id);
                        Ok(())
                    });
                    let _ = complete.send(result);
                    Ok(())
                }));
                unsafe { view.AddScriptToExecuteOnDocumentCreated(&HSTRING::from(javascript),&handler) }.map_err(|e| e.to_string())
            })();
            if let Err(error) = result { let _ = sender.send(Err(error)); }
        }).map_err(|e| e.to_string())?;
        receiver.recv_timeout(Duration::from_secs(5)).map_err(|_| "安装 WebView2 拦截脚本超时".to_owned())??;
        super::eval(window,&source)?;
        Ok(Value::Null)
    }
}

#[cfg(windows)]
pub(super) use routes::install;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_script_results_preserve_values_and_do_not_ignore_exceptions() {
        assert_eq!(decode(r#"{"ok":true,"value":{"title":"页面","items":[1,true]}}"#).unwrap(),json!({"title":"页面","items":[1,true]}));
        assert_eq!(decode(r#"{"ok":true,"value":null}"#).unwrap(),Value::Null);
        assert_eq!(decode(r#"{"ok":false,"error":"selector failed"}"#).unwrap_err(),"selector failed");
        assert!(decode("null").is_err());
        assert!(decode("not-json").is_err());
        let expression = "document.title + '\\n\"quoted\"'";
        assert!(script(expression).unwrap().contains(&serde_json::to_string(expression).unwrap()));
        assert!(script(expression).unwrap().contains("catch(error)"));
    }
}

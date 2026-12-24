use super::*;

fn observation_script(probe: &Value) -> Result<String,String> {
    let kind=probe["kind"].as_str().ok_or("缺少观察类型")?;
    if !matches!(kind,"page"|"links"|"controls"|"dialogs"|"element") {return Err("QA 只支持页面、链接、控件、弹窗或元素的只读观察".into());}
    if kind=="element" && !probe["selector"].as_str().is_some_and(|selector|!selector.trim().is_empty()&&selector.len()<=500) {
        return Err("元素观察需要 1 至 500 字符的 CSS 选择器".into());
    }
    if probe.as_object().is_none_or(|object|object.keys().any(|key|key!="kind"&&key!="selector")) {return Err("观察参数包含不支持的字段".into());}
    Ok(format!("JSON.stringify((() => {{const probe={};\n{}\n}})())",probe,include_str!("qa-observe.js")))
}

pub(super) fn observe_page(state: &AppState, probe: &Value) -> Result<Value,String> {
    if state.running.load(Ordering::SeqCst) {return Err("QA 探索需等测试轮次结束后进行".into());}
    require_webview(state)?;
    let script=observation_script(probe)?;
    let window=state.page.lock().map_err(|error|error.to_string())?.clone().ok_or("此轮未保留被测页面；请使用交互 WebView 运行后探索")?;
    let result=eval_in_window(&window,&script)?;
    let data=match result {Value::String(text)=>serde_json::from_str(&text).map_err(|error|error.to_string())?,value=>value};
    if data.to_string().len()>150000 {return Err("QA 页面证据超过采集上限".into());}
    Ok(data)
}

pub(super) fn observe_and_reply(state: &AppState, args: Value) -> Result<Value,String> {
    let probe=&args["probe"];
    let observation=observe_page(state,probe);
    let mut reply=json!({"id":args["id"],"observationId":args["observationId"],"probe":probe});
    match observation {Ok(data)=>reply["data"]=data,Err(error)=>reply["error"]=json!(error)}
    state.ai.request(state,"ai_qa_observation",reply)
}

#[tauri::command]
pub(super) async fn ai_qa_observe(state: State<'_,Arc<AppState>>,request:Value) -> Result<Value,String> {
    let state=Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || observe_and_reply(&state,request)).await.map_err(|error|error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn observation_allows_only_fixed_read_operations_and_json_escapes_selectors() {
        for kind in ["click","eval","navigate","request","submit"] {assert!(observation_script(&json!({"kind":kind})).is_err());}
        assert!(observation_script(&json!({"kind":"page","script":"alert(1)"})).is_err());
        assert!(observation_script(&json!({"kind":"element","selector":""})).is_err());
        assert!(observation_script(&json!({"kind":"element","selector":"x".repeat(501)})).is_err());
        let selector="#login\";fetch('/pay');//";
        let script=observation_script(&json!({"kind":"element","selector":selector})).unwrap();
        assert!(script.contains(&serde_json::to_string(selector).unwrap()));
        assert!(script.contains("document.querySelectorAll(selector)"));
    }
}

use super::*;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::AtomicU64;

type Reply = Result<Value, String>;
type Pending = Arc<Mutex<HashMap<String, Sender<Reply>>>>;

struct Process {
    child: Child,
    stdin: ChildStdin,
    pending: Pending,
    closed: Arc<AtomicBool>,
}
impl Drop for Process {
    fn drop(&mut self) { let _ = self.child.kill(); let _ = self.child.wait(); }
}

#[derive(Default)]
pub(super) struct AiService {
    process: Mutex<Option<Process>>,
    sequence: AtomicU64,
    validated: Mutex<std::collections::HashSet<String>>,
}

impl AiService {
    pub(super) fn request(&self, state: &AppState, command: &str, args: Value) -> Reply {
        let id = self.sequence.fetch_add(1, Ordering::SeqCst).to_string();
        let (sender, receiver) = mpsc::channel();
        let pending = self.send(state, json!({"id": id, "command": command, "args": args}), &id, sender)?;
        let result = receiver.recv_timeout(Duration::from_secs(600));
        pending.lock().map_err(|e| e.to_string())?.remove(&id);
        result.map_err(|_| "AI 服务响应超时或进程已退出".to_string())?
    }

    fn send(&self, state: &AppState, message: Value, id: &str, sender: Sender<Reply>) -> Result<Pending, String> {
        let mut slot = self.process.lock().map_err(|e| e.to_string())?;
        if let Some(process) = slot.as_mut() {
            if process.closed.load(Ordering::SeqCst) || process.child.try_wait().map_err(|e| e.to_string())?.is_some() { slot.take(); }
        }
        if slot.is_none() {
            let app = state.app.lock().ok().and_then(|slot| slot.clone());
            let mut child = runtime::ai_command(app.as_ref())?
                .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit())
                .spawn().map_err(|e| format!("无法启动 Pi AI 运行服务，请检查内置资源或 CYPRESS_TAURI_NODE 设置：{e}"))?;
            let mut stdin = child.stdin.take().ok_or("没有 AI 输入通道")?;
            writeln!(stdin,"{}",json!({"id":"host-busy-bootstrap","command":"ai_workflow_host_state","args":{"busy":state.running.load(Ordering::SeqCst)}})).and_then(|_|stdin.flush()).map_err(|e|e.to_string())?;
            let stdout = child.stdout.take().ok_or("没有 AI 输出通道")?;
            let process_pending: Pending = Arc::new(Mutex::new(HashMap::new()));
            let pending = Arc::clone(&process_pending);
            let closed = Arc::new(AtomicBool::new(false));
            let reader_closed = Arc::clone(&closed);
            let events = Arc::clone(&state.events);
            std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    let Ok(value) = serde_json::from_str::<Value>(&line) else { continue };
                    if let Some(event)=value.get("event").and_then(Value::as_str).filter(|event|matches!(*event,"ai-event"|"ai-feedback-event")) {
                        if let Some(app) = &app { let _ = app.emit(event, &value["data"]); }
                        events.publish(&json!({"event":event,"payload":value["data"]}).to_string());
                        continue;
                    }
                    let id = value["id"].as_str().map(str::to_owned)
                        .unwrap_or_else(|| value["id"].to_string());
                    if let Ok(mut calls) = pending.lock() {
                        if let Some(sender) = calls.remove(&id) {
                            let response = if value["ok"] == true { Ok(value["data"].clone()) }
                                else { Err(value["error"].as_str().unwrap_or("AI 服务失败").to_string()) };
                            let _ = sender.send(response);
                        }
                    }
                }
                if let Ok(mut calls) = pending.lock() {
                    reader_closed.store(true, Ordering::SeqCst);
                    for (_, sender) in calls.drain() { let _ = sender.send(Err("Pi AI 服务已退出".into())); }
                }
            });
            *slot = Some(Process { child, stdin, pending: process_pending, closed });
        }
        let process = slot.as_mut().ok_or("AI 服务未启动")?;
        {
            let mut pending = process.pending.lock().map_err(|e| e.to_string())?;
            if process.closed.load(Ordering::SeqCst) { return Err("Pi AI 服务已退出，请重试".into()); }
            pending.insert(id.to_owned(), sender);
        }
        if let Err(error) = writeln!(process.stdin, "{message}").and_then(|_| process.stdin.flush()) {
            process.closed.store(true, Ordering::SeqCst);
            process.pending.lock().map_err(|e| e.to_string())?.remove(id);
            return Err(error.to_string());
        }
        Ok(Arc::clone(&process.pending))
    }
}

pub(super) fn ai_dispatch(state: &AppState, command: &str, mut args: Value) -> Reply {
    if matches!(command,"ai_project_get"|"ai_project_build"|"ai_saved_project_get"|"ai_saved_project_build"|"ai_run_report"|"ai_workflow_host_state") { return Err("该命令仅供宿主内部使用".into()); }
    if matches!(command,"ai_feedback_run"|"ai_feedback_apply"|"ai_feedback_rollback") && state.running.load(Ordering::SeqCst) {
        return Err("测试正在运行，请结束后再处理或应用前端反馈修复".into());
    }
    if command == "ai_project_prepare" {
        let id=args["projectId"].as_str().ok_or("缺少项目提案 ID")?;
        let result=prepare_project(state,id)?;
        state.ai.validated.lock().map_err(|e|e.to_string())?.insert(id.to_owned());
        return Ok(result);
    }
    if command == "ai_apply" {
        ensure_editable(state)?;
        let id = args["proposalId"].as_str().ok_or("缺少提案 ID")?;
        if !state.ai.validated.lock().map_err(|e| e.to_string())?.contains(id) {
            return Err("提案未通过运行器语法检查，请重新生成".into());
        }
    }
    if command == "ai_project_save" {
        let id = args["projectId"].as_str().ok_or("缺少项目提案 ID")?;
        if !state.ai.validated.lock().map_err(|e| e.to_string())?.contains(id) {
            return Err("项目规格未通过运行器语法检查，不能保存".into());
        }
        prepare_project(state,id)?;
    }
    if command == "ai_adjust" {
        ensure_editable(state)?;
        if let Ok(context) = page_context(state) {
            args["pageContext"] = json!({"currentPage":context,"requestedPage":args.get("pageContext")});
        }
    }
    let previous_project = if command == "ai_project_update" { args["projectId"].as_str().map(str::to_owned) } else { None };
    let mut result = state.ai.request(state, command, args)?;
    if let Some(id) = previous_project { state.ai.validated.lock().map_err(|e| e.to_string())?.remove(&id); }
    if command == "ai_project_save" {
        if let Some(id) = result["projectId"].as_str() {
            state.ai.validated.lock().map_err(|e| e.to_string())?.remove(id);
        }
    }
    if matches!(command, "ai_generate" | "ai_adjust") {
        let source = result["updated"].as_str().ok_or("AI 没有返回规格内容")?;
        let validation = cypress_core::validate_spec(source);
        match validation {
            Ok(tests) => {
                if command == "ai_generate" {
                    if let Some(id) = result["proposalId"].as_str() {
                        state.ai.validated.lock().map_err(|e| e.to_string())?.insert(id.to_owned());
                    }
                }
                result["validation"] = json!({"ok":true,"tests":tests});
            }
            Err(error) => { result["validation"] = json!({"ok":false,"error":error}); }
        }
    }
    if matches!(command, "ai_project_generate" | "ai_project_update") {
        let files = result["files"].as_array().ok_or("项目未包含文件")?;
        let mut checks = Vec::new();
        let mut ok = true;
        for file in files {
            let path = file["path"].as_str().unwrap_or("");
            if path.contains(".cy.") {
                match cypress_core::validate_spec(file["content"].as_str().unwrap_or("")) {
                    Ok(tests) => checks.push(json!({"path":path,"ok":true,"tests":tests})),
                    Err(error) => { ok = false; checks.push(json!({"path":path,"ok":false,"error":error})); }
                }
            }
        }
        ok = ok && !checks.is_empty();
        result["validation"] = json!({"ok":ok,"files":checks});
        if ok {
            if let Some(id) = result["projectId"].as_str().map(str::to_owned) {
                state.ai.validated.lock().map_err(|e| e.to_string())?.insert(id.clone());
                match prepare_project(state,&id) { Ok(enriched)=>result=enriched, Err(error)=>result["artifactError"]=json!(error) }
            }
        }
    }
    Ok(result)
}

async fn request(state: Arc<AppState>, command: &'static str, args: Value) -> Reply {
    tauri::async_runtime::spawn_blocking(move || ai_dispatch(&state, command, args))
        .await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sdk_process_round_trip_does_not_return_credentials() {
        let state = AppState {
            stop: Arc::new(AtomicBool::new(false)), control: RunControl::default(),
            ai: AiService::default(), running: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            events: Arc::new(EventBus { listeners: Mutex::new(Vec::new()) }),
            app: Mutex::new(None), live: Arc::new(LiveSession::new()), page: Mutex::new(None),
            active_browser: Mutex::new(String::new()), probe_lock: Mutex::new(()),
        };
        let response = ai_dispatch(&state, "ai_settings_get", json!({})).unwrap();
        assert!(response.get("apiKey").is_none());
        assert!(response["hasApiKey"].is_boolean());
        let second = ai_dispatch(&state, "ai_settings_get", json!({})).unwrap();
        assert_eq!(response, second);
        {
            let mut slot = state.ai.process.lock().unwrap();
            let process = slot.as_mut().unwrap();
            process.child.kill().unwrap();
            process.child.wait().unwrap();
        }
        let restarted = ai_dispatch(&state, "ai_settings_get", json!({})).unwrap();
        assert_eq!(response, restarted);
        let previous_pid = {
            let slot = state.ai.process.lock().unwrap();
            let process = slot.as_ref().unwrap();
            process.closed.store(true, Ordering::SeqCst);
            process.child.id()
        };
        let reopened = ai_dispatch(&state, "ai_settings_get", json!({})).unwrap();
        assert_eq!(response, reopened);
        assert_ne!(state.ai.process.lock().unwrap().as_ref().unwrap().child.id(), previous_pid);
        assert!(ai_dispatch(&state, "ai_apply", json!({"proposalId":"unvalidated"})).is_err());
        for command in ["ai_run_report","ai_project_get","ai_project_build","ai_saved_project_get","ai_saved_project_build"] {
            assert!(ai_dispatch(&state,command,json!({})).unwrap_err().contains("内部"));
        }
        *state.active_browser.lock().unwrap() = "/browser/chrome".into();
        assert!(page_context(&state).unwrap_err().contains("仅支持系统 WebView"));
        assert!(apply_page(&state, "document.title = 'updated'").unwrap_err().contains("仅支持系统 WebView"));
    }
}

#[tauri::command]
pub(super) async fn ai_settings_get(state: State<'_, Arc<AppState>>) -> Reply {
    request(Arc::clone(state.inner()), "ai_settings_get", json!({})).await
}
#[tauri::command]
pub(super) async fn ai_settings_save(state: State<'_, Arc<AppState>>, settings: Value) -> Reply {
    request(Arc::clone(state.inner()), "ai_settings_save", json!({"settings":settings})).await
}
#[tauri::command]
pub(super) async fn ai_skills(state: State<'_, Arc<AppState>>, project: String) -> Reply {
    request(Arc::clone(state.inner()), "ai_skills", json!({"project":project})).await
}
#[tauri::command]
pub(super) async fn ai_generate(state: State<'_, Arc<AppState>>, request: Value) -> Reply {
    self::request(Arc::clone(state.inner()), "ai_generate", request).await
}
#[tauri::command]
pub(super) async fn ai_adjust(state: State<'_, Arc<AppState>>, request: Value) -> Reply {
    self::request(Arc::clone(state.inner()), "ai_adjust", request).await
}
#[tauri::command]
pub(super) async fn ai_apply(state: State<'_, Arc<AppState>>, request: Value) -> Reply {
    self::request(Arc::clone(state.inner()), "ai_apply", request).await
}
#[tauri::command]
pub(super) async fn ai_cancel(state: State<'_, Arc<AppState>>, id: String) -> Reply {
    request(Arc::clone(state.inner()), "ai_cancel", json!({"id":id})).await
}

#[tauri::command]
pub(super) async fn ai_project_generate(state: State<'_, Arc<AppState>>, request: Value) -> Reply {
    self::request(Arc::clone(state.inner()), "ai_project_generate", request).await
}
#[tauri::command]
pub(super) async fn ai_project_save(state: State<'_, Arc<AppState>>, request: Value) -> Reply {
    self::request(Arc::clone(state.inner()), "ai_project_save", request).await
}
#[tauri::command]
pub(super) async fn ai_project_update(state: State<'_, Arc<AppState>>, request: Value) -> Reply {
    self::request(Arc::clone(state.inner()), "ai_project_update", request).await
}
#[tauri::command]
pub(super) async fn ai_project_prepare(state: State<'_,Arc<AppState>>,request: Value)->Reply {
    self::request(Arc::clone(state.inner()),"ai_project_prepare",request).await
}
#[tauri::command]
pub(super) async fn ai_report_batch(state: State<'_,Arc<AppState>>,request: Value)->Reply {
    self::request(Arc::clone(state.inner()),"ai_report_batch",request).await
}

use super::*;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::AtomicU64;
#[path = "ai_diagnostics.rs"]
mod diagnostics;

type Reply = Result<Value, String>;
type Pending = Arc<Mutex<HashMap<String, Sender<Reply>>>>;

fn receive_reply(receiver: &mpsc::Receiver<Reply>, command: &str, transport_timeout: Duration) -> Reply {
    // Generation's configured deadline and cancellation are enforced by Node, not a fixed IPC cap.
    if matches!(command, "ai_generate" | "ai_adjust" | "ai_project_generate" | "ai_qa_explore" | "ai_qa_generate" | "ai_cypress_install") {
        receiver.recv().map_err(|_| "AI 服务响应通道已断开".to_string())?
    } else {
        receiver.recv_timeout(transport_timeout).map_err(|_| "AI 服务响应超时或进程已退出".to_string())?
    }
}

struct Process {
    child: Child,
    stdin: ChildStdin,
    pending: Pending,
    closed: Arc<AtomicBool>,
    ready: Arc<AtomicBool>,
    diagnostics: diagnostics::Diagnostics,
}
impl Process {
    fn failure(&mut self) -> String {
        let mut status = self.child.try_wait().ok().flatten();
        // EOF can arrive just before the OS reports process termination; never wait indefinitely.
        for _ in 0..20 {
            if status.is_some() { break; }
            std::thread::sleep(Duration::from_millis(5));
            status = self.child.try_wait().ok().flatten();
        }
        let category = self.diagnostics.category(status.is_some());
        let stage = if self.ready.load(Ordering::SeqCst) { "运行阶段" } else { "启动阶段" };
        let exit = status.map(|value| value.to_string()).unwrap_or_else(|| "输出通道关闭，进程尚未退出".into());
        format!("Pi AI 服务不可用（{stage}；{exit}；错误标识 {category}）。请运行 npm run diagnose:ai 检查实际运行资源；不要重复提交可能已执行的操作。")
    }
}
impl Drop for Process {
    fn drop(&mut self) { let _ = self.child.kill(); let _ = self.child.wait(); }
}

#[derive(Default)]
pub(super) struct AiService {
    process: Mutex<Option<Process>>,
    sequence: AtomicU64,
    validated: Mutex<std::collections::HashSet<String>>,
    #[cfg(test)]
    test_command: Mutex<Option<std::process::Command>>,
    #[cfg(test)]
    test_home: Option<PathBuf>,
}

impl AiService {
    #[cfg(test)]
    pub(super) fn isolated(home: PathBuf) -> Self {
        Self { test_home: Some(home), ..Self::default() }
    }

    pub(super) fn request(&self, state: &AppState, command: &str, args: Value) -> Reply {
        let id = self.sequence.fetch_add(1, Ordering::SeqCst).to_string();
        let (sender, receiver) = mpsc::channel();
        let pending = self.send(state, json!({"id": id, "command": command, "args": args}), &id, sender)?;
        let reply = receive_reply(&receiver, command, Duration::from_secs(600));
        pending.lock().map_err(|e| e.to_string())?.remove(&id);
        if matches!(&reply, Err(error) if error == "Pi AI 服务已退出") {
            let mut slot = self.process.lock().map_err(|e| e.to_string())?;
            if let Some(process) = slot.as_mut().filter(|process| Arc::ptr_eq(&process.pending, &pending)) {
                return Err(process.failure());
            }
            return Err("Pi AI 服务不可用（原输出通道关闭，服务已被其他请求重建，原退出状态未取得）。请运行 npm run diagnose:ai；不要自动重放失败请求。".into());
        }
        reply
    }

    fn send(&self, state: &AppState, message: Value, id: &str, sender: Sender<Reply>) -> Result<Pending, String> {
        let mut slot = self.process.lock().map_err(|e| e.to_string())?;
        if let Some(process) = slot.as_mut() {
            if process.closed.load(Ordering::SeqCst) || process.child.try_wait().map_err(|e| e.to_string())?.is_some() { slot.take(); }
        }
        let started = slot.is_none();
        if started {
            let app = state.app.lock().ok().and_then(|slot| slot.clone());
            let mut command = runtime::ai_command(app.as_ref())?;
            #[cfg(test)]
            if let Some(test_command) = self.test_command.lock().unwrap().take() { command = test_command; }
            #[cfg(test)]
            if let Some(home) = &self.test_home {
                command.env("TTT_AI_HOME", home.join("private")).env("HOME", home).env("USERPROFILE", home)
                    .env_remove("TTT_AI_API_KEY").env_remove("CYPRESS_TAURI_AI_API_KEY").env_remove("OPENAI_API_KEY");
            }
            let mut child = command
                .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
                .spawn().map_err(|e| format!("无法启动 Pi AI 运行服务，请检查内置资源或 TTT_NODE 设置：{e}"))?;
            let diagnostics = diagnostics::Diagnostics::capture(child.stderr.take().ok_or("没有 AI 错误通道")?);
            let stdin = child.stdin.take().ok_or("没有 AI 输入通道")?;
            let stdout = child.stdout.take().ok_or("没有 AI 输出通道")?;
            let process_pending: Pending = Arc::new(Mutex::new(HashMap::new()));
            let pending = Arc::clone(&process_pending);
            let closed = Arc::new(AtomicBool::new(false));
            let reader_closed = Arc::clone(&closed);
            let ready = Arc::new(AtomicBool::new(false));
            let reader_ready = Arc::clone(&ready);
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
                    if value.get("id").is_some() && value["ok"].is_boolean() { reader_ready.store(true, Ordering::SeqCst); }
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
            *slot = Some(Process { child, stdin, pending: process_pending, closed, ready, diagnostics });
        }
        let process = slot.as_mut().ok_or("AI 服务未启动")?;
        if started {
            if let Err(error) = writeln!(process.stdin,"{}",json!({"id":"host-busy-bootstrap","command":"ai_workflow_host_state","args":{"busy":state.running.load(Ordering::SeqCst)}})).and_then(|_|process.stdin.flush()) {
                process.closed.store(true, Ordering::SeqCst);
                let failure = format!("{}；初始化写入错误 {:?}", process.failure(), error.kind());
                slot.take();
                return Err(failure);
            }
        }
        {
            let mut pending = process.pending.lock().map_err(|e| e.to_string())?;
            if process.closed.load(Ordering::SeqCst) { drop(pending); return Err(process.failure()); }
            pending.insert(id.to_owned(), sender);
        }
        if let Err(error) = writeln!(process.stdin, "{message}").and_then(|_| process.stdin.flush()) {
            process.closed.store(true, Ordering::SeqCst);
            process.pending.lock().map_err(|e| e.to_string())?.remove(id);
            return Err(format!("{}；写入错误 {:?}", process.failure(), error.kind()));
        }
        Ok(Arc::clone(&process.pending))
    }
}

pub(super) fn ai_dispatch(state: &AppState, command: &str, mut args: Value) -> Reply {
    if command == "ai_cypress_install" && state.running.load(Ordering::SeqCst) {
        return Err("测试正在运行，请结束后再安装 Cypress".into());
    }
    if matches!(command,"ai_project_get"|"ai_project_build"|"ai_saved_project_get"|"ai_saved_project_build"|"ai_run_report"|"ai_workflow_host_state"|"ai_qa_observation") { return Err("该命令仅供宿主内部使用".into()); }
    if command=="ai_qa_observe" {return qa::observe_and_reply(state,args);}
    if matches!(command,"ai_qa_explore"|"ai_qa_generate") && state.running.load(Ordering::SeqCst) {return Err("请等测试轮次结束后进行 QA 探索与生成新用例".into());}
    if matches!(command,"ai_feedback_run"|"ai_feedback_apply"|"ai_feedback_rollback") && state.running.load(Ordering::SeqCst) {
        return Err("测试正在运行，请结束后再处理或应用前端反馈修复".into());
    }
    if matches!(command,"ai_settings_save"|"ai_config_package_install"|"ai_config_package_disable"|"ai_config_package_rollback"|"ai_config_plugin_toggle") && state.running.load(Ordering::SeqCst) {
        return Err("测试正在运行，请结束后再更改设置、配置包或插件".into());
    }
    if command == "ai_project_prepare" {
        let id=args["projectId"].as_str().ok_or("缺少项目提案 ID")?;
        let result=prepare_project(state,id,true)?;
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
        prepare_project(state,id,false)?;
    }
    if command == "ai_adjust" {
        ensure_editable(state)?;
        if args.get("reportId").is_none() {
            if let Ok(context) = page_context(state) {
                args["pageContext"] = json!({"currentPage":context,"requestedPage":args.get("pageContext")});
            }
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
    if matches!(command, "ai_generate" | "ai_adjust" | "ai_qa_generate") {
        let source = result["updated"].as_str().ok_or("AI 没有返回规格内容")?;
        let validation = ttt_core::validate_spec(source);
        match validation {
            Ok(tests) => {
                if matches!(command,"ai_generate"|"ai_qa_generate") {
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
                match ttt_core::validate_spec(file["content"].as_str().unwrap_or("")) {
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
                match prepare_project(state,&id,false) { Ok(enriched)=>result=enriched, Err(error)=>result["artifactError"]=json!(error) }
            }
        }
    }
    Ok(result)
}

#[tauri::command]
pub(super) async fn ai_config_package_command(state: State<'_, Arc<AppState>>, command: String, request: Value) -> Reply {
    if !matches!(command.as_str(),"ai_config_package_list"|"ai_config_package_preview"|"ai_config_package_review"|"ai_config_package_install"|"ai_config_package_disable"|"ai_config_package_rollback"|"ai_config_plugin_toggle"|"ai_config_package_export") {return Err("未知配置包命令".into());}
    let state=Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || ai_dispatch(&state,&command,request)).await.map_err(|e|e.to_string())?
}

async fn request(state: Arc<AppState>, command: &'static str, args: Value) -> Reply {
    tauri::async_runtime::spawn_blocking(move || ai_dispatch(&state, command, args))
        .await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generation_waits_for_the_backend_deadline_while_other_commands_keep_transport_timeout() {
        for command in ["ai_generate", "ai_adjust", "ai_project_generate"] {
            let (sender, receiver) = mpsc::channel();
            let thread = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(20));
                sender.send(Ok(json!({"completed":true}))).unwrap();
            });
            assert_eq!(receive_reply(&receiver, command, Duration::from_millis(1)).unwrap(), json!({"completed":true}));
            thread.join().unwrap();
        }
        let (_sender, receiver) = mpsc::channel();
        assert!(receive_reply(&receiver, "ai_settings_get", Duration::from_millis(1)).unwrap_err().contains("超时"));
        let (sender, receiver) = mpsc::channel();
        drop(sender);
        assert!(receive_reply(&receiver, "ai_generate", Duration::from_millis(1)).unwrap_err().contains("断开"));
    }

    #[test]
    fn startup_exit_exposes_status_and_safe_category() {
        let state = AppState {
            stop: Arc::new(AtomicBool::new(false)), control: RunControl::default(),
            ai: AiService::default(), running: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)), events: Arc::new(EventBus { listeners: Mutex::new(Vec::new()) }),
            app: Mutex::new(None), live: Arc::new(LiveSession::new()), page: Mutex::new(None),
            active_browser: Mutex::new(String::new()), probe_lock: Mutex::new(()),
        };
        let mut command = std::process::Command::new("node");
        command.args(["-e", "require('readline').createInterface({input:process.stdin}).on('line',line=>{if(JSON.parse(line).id==='host-busy-bootstrap')return;process.stderr.write('ERR_MODULE_NOT_FOUND: '+ '__TEST_SOURCE_MARKER__'.repeat(10000),()=>process.exit(23))})"]);
        *state.ai.test_command.lock().unwrap() = Some(command);
        let error = ai_dispatch(&state, "ai_feedback_list", json!({})).unwrap_err();
        assert!(error.contains("23"), "exit code was hidden: {error}");
        assert!(error.contains("ERR_MODULE_NOT_FOUND"), "startup category was hidden: {error}");
        assert!(error.contains("启动阶段"), "failure stage was hidden: {error}");
        assert!(!error.contains("__TEST_SOURCE_MARKER__"), "raw stderr must never reach UI/logs");
    }

    #[test]
    fn sdk_process_round_trip_does_not_return_credentials() {
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let home = std::env::temp_dir().join(format!("ttt-ai-native-{}-{nonce}", std::process::id()));
        std::fs::create_dir(&home).unwrap();
        let state = AppState {
            stop: Arc::new(AtomicBool::new(false)), control: RunControl::default(),
            ai: AiService { test_home: Some(home.clone()), ..AiService::default() }, running: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            events: Arc::new(EventBus { listeners: Mutex::new(Vec::new()) }),
            app: Mutex::new(None), live: Arc::new(LiveSession::new()), page: Mutex::new(None),
            active_browser: Mutex::new(String::new()), probe_lock: Mutex::new(()),
        };
        let response = ai_dispatch(&state, "ai_settings_get", json!({})).unwrap();
        assert!(response.get("apiKey").is_none());
        assert!(response["hasApiKey"].is_boolean());
        assert_eq!(response["hasApiKey"], json!(false), "native smoke must use an isolated private home");
        let second = ai_dispatch(&state, "ai_settings_get", json!({})).unwrap();
        assert_eq!(response, second);
        let config = ai_dispatch(&state, "ai_config_package_list", json!({})).unwrap();
        assert!(config["active"].is_null());
        assert_eq!(config["installed"], json!([]));
        state.running.store(true, Ordering::SeqCst);
        for command in ["ai_settings_save", "ai_config_package_install", "ai_config_package_disable", "ai_config_package_rollback", "ai_config_plugin_toggle"] {
            assert!(ai_dispatch(&state, command, json!({})).unwrap_err().contains("测试正在运行"));
        }
        state.running.store(false, Ordering::SeqCst);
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
        drop(state);
        std::fs::remove_dir_all(home).unwrap();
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
pub(super) async fn ai_requirements_parse(state: State<'_,Arc<AppState>>,request: Value)->Reply {
    self::request(Arc::clone(state.inner()),"ai_requirements_parse",request).await
}

#[tauri::command]
pub(super) async fn ai_cypress_status(state: State<'_,Arc<AppState>>,request: Value)->Reply {
    self::request(Arc::clone(state.inner()),"ai_cypress_status",request).await
}

#[tauri::command]
pub(super) async fn ai_cypress_install(state: State<'_,Arc<AppState>>,request: Value)->Reply {
    self::request(Arc::clone(state.inner()),"ai_cypress_install",request).await
}
#[tauri::command]
pub(super) async fn ai_report_batch(state: State<'_,Arc<AppState>>,request: Value)->Reply {
    self::request(Arc::clone(state.inner()),"ai_report_batch",request).await
}
#[tauri::command]
pub(super) async fn ai_qa_explore(state: State<'_,Arc<AppState>>,request:Value)->Reply {
    self::request(Arc::clone(state.inner()),"ai_qa_explore",request).await
}
#[tauri::command]
pub(super) async fn ai_qa_generate(state: State<'_,Arc<AppState>>,request:Value)->Reply {
    self::request(Arc::clone(state.inner()),"ai_qa_generate",request).await
}

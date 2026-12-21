use super::*;

const COMMANDS: &[&str] = &[
    "ai_feedback_create", "ai_feedback_list", "ai_feedback_config", "ai_feedback_run",
    "ai_feedback_cancel", "ai_feedback_apply", "ai_feedback_rollback", "ai_feedback_history", "ai_feedback_source_set",
    "ai_feedback_style_get", "ai_feedback_style_apply", "ai_feedback_style_rollback",
    "ai_operation_record", "ai_operation_list",
];

#[tauri::command]
pub(super) async fn feedback_command(state: State<'_, Arc<AppState>>, command: String, request: Value) -> Result<Value, String> {
    if !COMMANDS.contains(&command.as_str()) { return Err("未知反馈命令".into()); }
    let state=Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || ai_dispatch(&state,&command,request)).await.map_err(|e|e.to_string())?
}

pub(super) struct HostWorkflowGuard<'a>(&'a AppState);
impl<'a> HostWorkflowGuard<'a> {
    pub(super) fn new(state: &'a AppState) -> Self {
        let _=state.ai.request(state,"ai_workflow_host_state",json!({"busy":true}));
        Self(state)
    }
}
impl Drop for HostWorkflowGuard<'_> {
    fn drop(&mut self) { let _=self.0.ai.request(self.0,"ai_workflow_host_state",json!({"busy":false})); }
}

use super::*;

pub(super) fn cli_report(project: &Path, summary: &cypress_core::RunSummary, browser: &str, duration_ms: u64, started_at: u64) -> Result<Value,String> {
    let state=AppState {
        stop:Arc::new(AtomicBool::new(false)),control:RunControl::default(),ai:AiService::default(),running:Arc::new(AtomicBool::new(false)),
        pid:Arc::new(Mutex::new(None)),events:Arc::new(EventBus{listeners:Mutex::new(Vec::new())}),app:Mutex::new(None),
        live:Arc::new(LiveSession::new()),page:Mutex::new(None),active_browser:Mutex::new(String::new()),probe_lock:Mutex::new(()),
    };
    state.ai.request(&state,"ai_run_report",json!({"project":project,"summary":summary,"browser":browser,"runId":"cli","durationMs":duration_ms,"startedAt":started_at}))
}

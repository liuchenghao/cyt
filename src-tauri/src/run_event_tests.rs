use super::*;

fn state() -> AppState {
    AppState {
        stop: Arc::new(AtomicBool::new(false)), control: RunControl::default(), ai: AiService::default(),
        running: Arc::new(AtomicBool::new(false)), pid: Arc::new(Mutex::new(None)),
        events: Arc::new(EventBus { listeners: Mutex::new(Vec::new()) }), app: Mutex::new(None),
        live: Arc::new(LiveSession::new()), page: Mutex::new(None), active_browser: Mutex::new(String::new()), probe_lock: Mutex::new(()),
    }
}

#[test]
fn run_events_include_request_id_and_preserve_legacy_payloads() {
    let state = state();
    let receiver = state.events.subscribe();
    let event = RunEvent { id: 1, phase: "test".into(), status: "passed".into(), spec: "cypress/e2e/test.cy.js".into(), test: "case".into(), command: String::new(), detail: String::new() };
    publish(None, &state, &event, Some("batch-round-2"));
    let value: Value = serde_json::from_str(&receiver.recv_timeout(Duration::from_secs(1)).unwrap()).unwrap();
    assert_eq!(value["runId"], "batch-round-2");
    assert_eq!(value["id"], 1);
    assert_eq!(value["status"], "passed");
    publish(None, &state, &event, None);
    let legacy: Value = serde_json::from_str(&receiver.recv_timeout(Duration::from_secs(1)).unwrap()).unwrap();
    assert!(legacy.get("runId").is_none());
}

#[test]
fn invalid_round_metadata_cannot_start_a_run_or_create_reports() {
    let state=state();
    for round in [0,101] {
        let request:RunRequest=serde_json::from_value(json!({"project":"/unused","specs":[],"browser":"webview://tauri","headless":false,"round":round})).unwrap();
        assert!(execute_run(None,&state,request).unwrap_err().contains("测试轮次"));
        assert!(!state.running.load(Ordering::SeqCst));
    }
}

#[test]
fn empty_or_oversized_request_ids_do_not_start_a_run() {
    let state = state();
    for id in ["".to_string(), "x".repeat(129)] {
        let request: RunRequest = serde_json::from_value(json!({"project":"/unused", "specs":[], "browser":"webview://tauri", "headless":false, "runId":id})).unwrap();
        assert!(execute_run(None, &state, request).unwrap_err().contains("请求 ID"));
        assert!(!state.running.load(Ordering::SeqCst));
    }
    let request: RunRequest = serde_json::from_value(json!({"project":"/unused", "specs":[], "browser":"webview://tauri", "headless":false})).unwrap();
    assert!(request.run_id.is_none());
}

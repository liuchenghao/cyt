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
    let event = RunEvent { id: 1, attempt: 1, phase: "test".into(), status: "passed".into(), spec: "cypress/e2e/test.cy.js".into(), test: "case".into(), command: String::new(), detail: String::new() };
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

#[test]
fn manual_runs_return_real_results_without_persisting_round_reports() {
    let Some(browser)=browsers().into_iter().find(|browser|browser.name=="chrome") else { return; };
    let nonce=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let project=std::env::temp_dir().join(format!("ttt-manual-run-{}-{nonce}",std::process::id()));
    let spec="cypress/e2e/manual.cy.js";
    std::fs::create_dir_all(project.join("cypress/e2e")).unwrap();
    std::fs::write(project.join("cypress.config.js"),"module.exports={retries:2}").unwrap();
    let results=[200,0].into_iter().map(|width| {
        std::fs::write(project.join(spec),format!("it('manual',()=>{{cy.viewport({width},100)}})")).unwrap();
        let request:RunRequest=serde_json::from_value(json!({"project":project,"specs":[spec],"browser":browser.path,
            "headless":true,"manual":true,"untilSpec":spec,"untilTest":"manual","untilCommand":0})).unwrap();
        let result=execute_run(None,&state(),request);
        let recorded=project.join("reports").exists();
        (result,recorded)
    }).collect::<Vec<_>>();
    std::fs::remove_dir_all(&project).unwrap();
    for (index,(result,recorded)) in results.into_iter().enumerate() {
        let result=result.unwrap();
        assert_eq!(result["passed"],if index==0 {1} else {0},"{result}");
        assert_eq!(result["failed"],if index==0 {0} else {1},"{result}");
        assert_eq!(result["tests"][0]["name"],"manual");
        assert_eq!(result["tests"][0]["attempts"].as_array().unwrap().len(),1);
        assert!(result.get("report").is_none());
        assert!(result.get("reportError").is_none());
        assert!(!recorded,"manual execution must not persist reports or post-round exploration records");
    }
}

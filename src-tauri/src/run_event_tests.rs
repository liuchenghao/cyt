use super::*;

pub(super) fn state() -> AppState {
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
fn debug_bridge_cannot_start_project_plugins() {
    for engine in ["cypress", "rust-node"] {
        let reply = dispatch(&state(), "run_specs", &json!({"request": {
            "project":"/unused", "specs":[], "engine":engine, "browser":"electron", "headless":true
        }}));
        assert!(reply.unwrap_err().contains("桌面主窗口"));
    }
}

#[test]
#[ignore = "requires an installed Cypress npm package and its Electron binary"]
fn official_cypress_runs_disk_specs_reports_outcomes_and_stops() {
    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let scratch = Scratch(std::env::temp_dir().join(format!("ttt-cypress smoke [{nonce}],{}", std::process::id())));
    let root = &scratch.0;
    std::fs::create_dir_all(root.join("cypress/e2e")).unwrap();
    std::fs::write(root.join("cypress.config.js"), r#"
        const {writeFileSync} = require('node:fs')
        const retries = 1
        module.exports = {retries, video:false, e2e:{supportFile:false,setupNodeEvents(on){
          on('task',{twice: n=>n*2, hold(){writeFileSync('task.pid',String(process.pid));return new Promise(()=>{})}})
        }}}
    "#).unwrap();
    let spec = "cypress/e2e/mixed.cy.js";
    let invalid = "cypress/e2e/invalid.cy.js";
    let waiting = "cypress/e2e/waiting.cy.js";
    let source = r#"
        it('dynamic task',()=>cy.task('twice',21).then(v=>{const expected=40+2;expect(v).to.equal(expected)}))
        it('retry', function(){expect(this.test.currentRetry()).to.equal(1)})
        it('failure',()=>expect(1).to.equal(2))
        it.skip('skip',()=>{})
    "#;
    std::fs::write(root.join(spec), source).unwrap();
    std::fs::write(root.join(invalid), "it('invalid', () =>").unwrap();
    std::fs::write(root.join(waiting), "it('wait for stop',()=>cy.task('hold',null,{timeout:60000}))").unwrap();
    let request = |specs: &[&str], round: u32| json!({"project":root,"specs":specs,"engine":"cypress",
        "browser":"electron","headless":true,"round":round,"runId":format!("cypress-smoke-{round}")});
    let state = Arc::new(AppState { ai: AiService::isolated(root.join("local-home")), ..state() });
    std::fs::create_dir(root.join("local-home")).unwrap();
    let events = state.events.subscribe();
    let mut step = request(&[spec],1);
    step["untilCommand"] = json!(1);
    assert!(execute_run(None, &state, serde_json::from_value(step).unwrap()).unwrap_err().contains("单步"));
    let result = execute_run(None, &state, serde_json::from_value(request(&[spec,invalid],1)).unwrap()).unwrap();
    assert_eq!(result["passed"], 2, "{result}");
    assert_eq!(result["failed"], 1, "{result}");
    assert!(!result["cancelled"].as_bool().unwrap());
    assert!(result["interruption"].as_str().unwrap().contains(invalid));
    let cases = result["tests"].as_array().unwrap();
    assert!(cases.iter().any(|t| t["name"]=="retry" && t["flaky"]==true && t["attempts"][0]["status"]=="failed"));
    assert!(cases.iter().any(|t| t["name"]=="skip" && t["status"]=="pending"));
    assert!(cases.iter().any(|t| t["name"]=="failure" && t["error"].as_str().unwrap().contains("expected 1 to equal 2")));
    assert!(events.try_iter().filter_map(|line|serde_json::from_str::<Value>(&line).ok()).any(|event|
        event["runId"]=="cypress-smoke-1" && event["test"]=="dynamic task" && event["status"]=="passed"));
    let report_path = |result: &Value| PathBuf::from(result["report"]["directory"].as_str().unwrap_or_else(|| panic!("report missing: {}",result["reportError"])));
    let evidence: Value = serde_json::from_slice(&std::fs::read(report_path(&result).join("evidence.json")).unwrap()).unwrap();
    assert_eq!(evidence["evidence"]["request"]["engine"], "cypress");
    assert!(evidence["evidence"]["specs"].as_array().unwrap().iter().any(|snapshot|snapshot["path"]==spec && snapshot["content"]==source));
    assert_eq!(std::fs::read_to_string(root.join(spec)).unwrap(), source);

    let other = Arc::clone(&state);
    let request = serde_json::from_value(request(&[waiting], 2)).unwrap();
    let worker = std::thread::spawn(move || execute_run(None, &other, request));
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while !root.join("task.pid").is_file() && !worker.is_finished() && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(40));
    }
    let task_pid = std::fs::read_to_string(root.join("task.pid"));
    let owned_pid = *state.pid.lock().unwrap();
    stop_browser(&state);
    let stopped = worker.join().unwrap().unwrap();
    assert!(task_pid.is_ok(), "Cypress task did not start: {stopped}");
    assert!(owned_pid.is_some());
    assert_eq!(stopped["cancelled"], true);
    assert!(stopped.get("interruption").is_none());
    assert!(report_path(&stopped).join("evidence.json").is_file());
    assert!(state.pid.lock().unwrap().is_none());
    #[cfg(unix)]
    for pid in [owned_pid.unwrap().to_string(), task_pid.unwrap()] {
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while std::process::Command::new("kill").args(["-0", pid.trim()]).output().unwrap().status.success() {
            assert!(std::time::Instant::now() < deadline, "Cypress process {pid} remained alive after stop");
            std::thread::sleep(Duration::from_millis(40));
        }
    }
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

#[test]
#[ignore = "requires TTT_TASK_PROJECT with the historical login and home specs and its local app"]
fn rust_node_login_history() {
    let mut specs = [2, 4, 6, 7, 9, 13, 14, 15, 16, 17, 18, 19, 20]
        .map(|round| format!("cypress/e2e/login-explore-r{round}.cy.js")).to_vec();
    specs.push("cypress/e2e/login-explore-r14b.cy.js".into());
    specs.extend([4, 7, 8, 10, 17, 21, 22].map(|round| format!("cypress/e2e/home-explore-r{round}.cy.js")));
    let (result, tasks) = run_history(specs);
    let failures: Vec<_> = result["tests"].as_array().unwrap().iter().filter(|t| t["status"] != "passed").collect();
    // NN2 asserts an empty body at 1200 ms. The app renders a six-unit error
    // toast for the mocked business error, so its queued log must not run.
    assert_eq!(result["passed"], 104, "{failures:?}");
    assert_eq!(result["failed"], 1);
    assert_eq!(failures.len(), 1);
    assert_eq!(failures[0]["spec"], "cypress/e2e/login-explore-r18.cy.js");
    assert!(failures[0]["name"].as_str().unwrap().contains("NN2"));
    assert_eq!(failures[0]["error"], "第 51 行：第 2 条 expect：bodyText 长度实际为 6，期望 0");
    assert_eq!(tasks.iter().filter(|event| event["status"] == "passed").count(), 92);
}

#[test]
#[ignore = "requires TTT_TASK_PROJECT and the local home app with its fixed startup responses"]
fn rust_node_v5_history() {
    let (result, tasks) = run_history(vec!["cypress/e2e/home-explore-r9.cy.js".into(), "cypress/e2e/home-defect-evidence.cy.js".into()]);
    let tests = result["tests"].as_array().unwrap();
    assert_eq!(tests.len(), 18);
    assert_eq!(result["passed"], 6);
    assert!(tests[..6].iter().all(|t| t["status"] == "passed"));
    let lines = [34, 55, 61, 77, 94, 113, 125, 142, 155, 170, 186, 200];
    for (i, test) in tests[6..].iter().enumerate() {
        assert_eq!(test["status"], "failed", "{test}");
        assert!(test["name"].as_str().unwrap().contains(&format!("D{} ", i + 1)));
        let error = test["error"].as_str().unwrap();
        assert!(error.starts_with(&format!("第 {} 行：", lines[i])), "{error}");
        match i + 1 {
            2 => assert!(error.contains("实际为 false，期望 eq evDisabled（true）"), "{error}"),
            3 => assert!(error.ends_with("页面未捕获异常：SyntaxError"), "{error}"),
            _ => assert!(error.contains("第 1 条 expect"), "{error}"),
        }
    }
    assert_eq!(tasks.iter().filter(|event| event["status"] == "passed").count(), 6);
}

#[test]
#[ignore = "requires TTT_TASK_PROJECT and the local app with its fixed startup responses"]
fn rust_node_v5_completed_history() {
    let specs = [1, 2, 11, 14, 16, 18].map(|round| format!("cypress/e2e/home-explore-r{round}.cy.js")).to_vec();
    let (result, tasks) = run_history(specs);
    let tests = result["tests"].as_array().unwrap();
    assert_eq!(tests.len(), 41, "{result}");
    for failure in tests.iter().filter(|t| t["status"] != "passed") {
        eprintln!("V5 business result: {} / {}: {}", failure["spec"], failure["name"], failure["error"]);
    }
    assert_eq!(result["passed"], 41, "{result}");
    assert_eq!(result["failed"], 0, "{result}");
    assert_eq!(tasks.iter().filter(|t|t["status"] == "passed").count(), 54);
}

#[test]
#[ignore = "requires TTT_TASK_PROJECT and the local app with its fixed startup responses"]
fn rust_node_v6_storage_event_history() {
    let specs = [13, 23, 28].map(|round| format!("cypress/e2e/home-explore-r{round}.cy.js")).to_vec();
    let (result, tasks) = run_history(specs);
    let tests = result["tests"].as_array().unwrap();
    assert_eq!(tests.len(), 25, "{result}");
    for failure in tests.iter().filter(|t| t["status"] != "passed") {
        eprintln!("V6 business result: {} / {}: {}", failure["spec"], failure["name"], failure["error"]);
        assert_eq!(failure["spec"], "cypress/e2e/home-explore-r28.cy.js", "{failure}");
        let name = failure["name"].as_str().unwrap();
        let line = if name.contains("CD6 ") { 119 } else if name.contains("CD8 ") { 138 } else { panic!("unexpected failure: {failure}") };
        let error = failure["error"].as_str().unwrap();
        assert!(error.contains(&format!("第 {line} 行")) && error.contains("实际为 false，期望 eq true"), "{failure}");
    }
    assert_eq!(result["passed"], 23, "{result}");
    assert_eq!(result["failed"], 2, "{result}");
    assert_eq!(tasks.iter().filter(|t|t["status"] == "passed").count(), 23);
    assert_eq!(result["cancelled"], false, "{result}");
}

#[test]
#[ignore = "records the unchanged historical project against its local app; audit raw evidence with verify-v6-history.mjs"]
fn rust_node_v6_full_history() {
    let root = std::path::PathBuf::from(std::env::var("TTT_TASK_PROJECT").unwrap());
    let mut specs: Vec<_> = std::fs::read_dir(root.join("cypress/e2e")).unwrap()
        .map(|entry| entry.unwrap().path()).filter(|path| path.to_string_lossy().ends_with(".cy.js"))
        .map(|path| path.strip_prefix(&root).unwrap().to_string_lossy().into_owned()).collect();
    specs.sort();
    assert_eq!(specs.len(), 50);
    let (result, _) = run_history(specs);
    assert!(result.get("interruption").is_none(), "{result}");
    assert_eq!(result["tests"].as_array().unwrap().len(), 378, "{result}");
    assert_eq!(result["cancelled"], false, "{result}");
    println!("V6 full historical summary: passed={} failed={}", result["passed"], result["failed"]);
}

#[test]
#[ignore = "records selected original disk specs; requires TTT_TASK_PROJECT and comma-separated TTT_TASK_SPECS"]
fn rust_node_v6_selected_history() {
    let specs=std::env::var("TTT_TASK_SPECS").unwrap().split(',').map(str::trim).map(str::to_owned).collect();
    let (result, _)=run_history(specs);
    assert!(result.get("interruption").is_none(), "{result}");
    assert_eq!(result["cancelled"], false, "{result}");
    assert!(!result["tests"].as_array().unwrap().is_empty());
    println!("V6 selected historical summary: passed={} failed={}",result["passed"],result["failed"]);
}

fn run_history(specs: Vec<String>) -> (Value, Vec<Value>) {
    let root = std::env::var("TTT_TASK_PROJECT").unwrap();
    let browser_name = std::env::var("TTT_HISTORY_BROWSER").unwrap_or_else(|_| "chrome".into());
    let browser = browsers().into_iter().find(|b| b.name == browser_name).expect("requested history browser is not installed");
    let project_root=std::fs::canonicalize(&root).unwrap();
    let info=load_project(&project_root).unwrap();
    let provenance=provenance::capture(&project_root,info.config_file.as_deref(),&browser.path);
    let sources:Vec<_>=specs.iter().map(|spec|{
        use sha2::{Digest,Sha256};
        let content=std::fs::read_to_string(project_root.join(spec)).unwrap();
        json!({"path":spec,"sha256":format!("{:x}",Sha256::digest(content.as_bytes())),"content":content,"overridden":false})
    }).collect();
    let request = serde_json::from_value(json!({"project":root,"specs":specs,"engine":"rust-node",
        "browser":browser.path,"headless":true,"manual":true})).unwrap();
    let state = state();
    let events = state.events.subscribe();
    let result = execute_run(None, &state, request).unwrap();
    let events: Vec<Value> = events.try_iter().map(|line| serde_json::from_str::<Value>(&line).unwrap()).collect();
    let tasks: Vec<_> = events.iter()
        .filter(|event| event["command"].as_str().is_some_and(|s| s.starts_with("task "))).cloned().collect();
    if let Some(file) = std::env::var_os("TTT_TASK_RESULT") {
        let mut output = std::fs::File::create_new(file).unwrap();
        let stability=provenance::stability(&project_root,&provenance,&sources,false);
        serde_json::to_writer_pretty(&mut output, &json!({"summary":result,"tasks":tasks,"events":events,
            "context":{"provenance":provenance,"specs":sources,"sourceStability":stability,"manual":true}})).unwrap();
    }
    (result, tasks)
}

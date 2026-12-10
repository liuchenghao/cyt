use super::{run_project, RunOptions};
use crate::{browsers, example_project, free_port};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

#[test]
fn stopping_at_a_command_boundary_prevents_dispatch() {
    use std::sync::atomic::Ordering;
    let stop = Arc::new(AtomicBool::new(false));
    let mut session = super::ChromeSession::from_script(
        Box::new(|_| panic!("停止后不应执行页面操作")),
        Arc::clone(&stop), Arc::new(Mutex::new(None)),
    );
    let call = super::Call { method: "viewport".into(), args: vec!["1024".into(), "768".into()], timeout_ms: None, force: false };
    let report = |event: super::RunEvent| {
        assert_eq!(event.status, "running");
        stop.store(true, Ordering::SeqCst);
    };
    let result = super::exec_chain(&mut session, "http://localhost", &[call], "spec", "case", &stop, &report, &mut 1, &mut None);
    assert!(matches!(result, Err(super::StepError::Stopped)));
}

#[test]
fn request_exchange_checks_url_and_body_keys() {
    assert!(super::judge_exchange("include", "phoneNumber=abc", "http://127.0.0.1/xhhp-api/phoneCode?phoneNumber=abc", "").is_ok());
    assert!(super::judge_exchange("have.property", "key", "", r#"{"key":"a","reqBody":"b"}"#).is_ok());
    assert!(super::judge_exchange("have.property", "missing", "", r#"{"key":"a"}"#).is_err());
    assert!(super::judge_yielded("not.be.null", "", "kept").is_ok());
    assert!(super::judge_yielded("not.be.null", "", "").is_err());
    assert!(matches!(super::judge_text("not.include", "/resetPswd", "/login"), super::Attempt::Done));
}

#[test]
fn invoke_text_number_is_compared_once() {
    assert!(super::judge_yielded("be.lessThan", "60", "58秒后重试").is_ok());
    assert!(super::judge_yielded("be.greaterThan", "50", "58秒后重试").is_ok());
    assert!(super::judge_yielded("be.lessThan", "60", "60秒后重试").is_err());
    assert!(super::judge_yielded("be.greaterThan", "50", "获取验证码").is_err());
}

#[test]
fn kitchen_reports_two_passes_and_one_failure() {
    let browser = browsers()
        .into_iter()
        .find(|item| item.name == "chrome")
        .expect("本机需要 Chrome");
    let port = free_port().unwrap();
    let summary = run_project(
        RunOptions {
            project: example_project().unwrap(),
            specs: Vec::new(),
            browser: PathBuf::from(browser.path),
            headless: true,
            viewport: None,
            base_url: Some(format!("http://127.0.0.1:{port}")),
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            page: None,
            until: None,
            hold: None,
        },
        &|_| {},
    )
    .unwrap();
    assert_eq!(summary.passed, 5, "{summary:?}");
    assert_eq!(summary.failed, 1, "{summary:?}");
    assert!(!summary.cancelled);
}

#[test]
fn firefox_runs_kitchen_when_installed() {
    let path = PathBuf::from("/Applications/Firefox.app/Contents/MacOS/firefox");
    if !path.is_file() {
        return;
    }
    let port = free_port().unwrap();
    let summary = run_project(
        RunOptions {
            project: example_project().unwrap(),
            specs: Vec::new(),
            browser: path,
            headless: true,
            viewport: None,
            base_url: Some(format!("http://127.0.0.1:{port}")),
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            page: None,
            until: None,
            hold: None,
        },
        &|event| {
            if event.status != "passed" && event.status != "running" {
                println!("{} {} {} {}", event.phase, event.test, event.command, event.detail);
            }
        },
    )
    .unwrap();
    assert_eq!(summary.passed, 5, "{summary:?}");
    assert_eq!(summary.failed, 1, "{summary:?}");
}

#[test]
#[ignore = "需要本机 127.0.0.1:8888 上的登录应用"]
fn login_r11_against_local_app() {
    let browser = browsers()
        .into_iter()
        .find(|item| item.name == "chrome")
        .expect("本机需要 Chrome");
    let summary = run_project(
        RunOptions {
            project: PathBuf::from("/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front"),
            specs: vec!["cypress/e2e/login-explore-r11.cy.js".into()],
            browser: PathBuf::from(browser.path),
            headless: true,
            viewport: None,
            base_url: Some("http://127.0.0.1:8888".into()),
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            page: None,
            until: None,
            hold: None,
        },
        &|event| {
            if event.status != "passed" && event.status != "running" {
                println!("{} {} {} {}", event.phase, event.test, event.command, event.detail);
            }
        },
    )
    .unwrap();
    assert_eq!(summary.failed, 0, "{summary:?}");
}

#[test]
#[ignore = "需要本机 127.0.0.1:8888 上的登录应用"]
fn login_r16_against_local_app() {
    let browser = browsers()
        .into_iter()
        .find(|item| item.name == "chrome")
        .expect("本机需要 Chrome");
    let summary = run_project(
        RunOptions {
            project: PathBuf::from("/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front"),
            specs: vec!["cypress/e2e/login-explore-r16.cy.js".into()],
            browser: PathBuf::from(browser.path),
            headless: true,
            viewport: None,
            base_url: Some("http://127.0.0.1:8888".into()),
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            page: None,
            until: None,
            hold: None,
        },
        &|event| {
            if event.status != "passed" && event.status != "running" {
                println!("{} {} {} {}", event.phase, event.test, event.command, event.detail);
            }
        },
    )
    .unwrap();
    assert_eq!(summary.failed, 0, "{summary:?}");
}

#[test]
fn stops_at_the_chosen_command_and_keeps_the_browser() {
    let browser = browsers()
        .into_iter()
        .find(|item| item.name == "chrome")
        .expect("本机需要 Chrome");
    let port = free_port().unwrap();
    let hold = Arc::new(super::LiveSession::new());
    let commands = Mutex::new(Vec::new());
    let summary = run_project(
        RunOptions {
            project: example_project().unwrap(),
            specs: vec!["cypress/e2e/home.cy.js".into()],
            browser: PathBuf::from(browser.path),
            headless: true,
            viewport: None,
            base_url: Some(format!("http://127.0.0.1:{port}")),
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            page: None,
            until: Some(super::Until {
                spec: "cypress/e2e/home.cy.js".into(),
                test: "厨房 / 展示标题".into(),
                command: 1,
            }),
            hold: Some(Arc::clone(&hold)),
        },
        &|event| {
            if event.phase == "command" && event.status == "passed" {
                commands.lock().expect("commands").push(event.command.clone());
            }
        },
    )
    .unwrap();
    assert_eq!(
        commands.lock().expect("commands").as_slice(),
        ["visit \"/\""],
        "{summary:?}"
    );
    assert_eq!(summary.passed, 0);
    assert_eq!(summary.failed, 0);
    assert_eq!(summary.tests.len(), 1);
    assert_eq!(summary.tests[0].status, "pinned");
    hold.clear();
}

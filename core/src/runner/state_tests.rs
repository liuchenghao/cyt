use super::*;
use crate::{browsers, free_port, validate_spec};

struct TempProject(PathBuf);
impl TempProject {
    fn new() -> Self {
        let folder = std::env::temp_dir().join(format!(
            "ttt-state-{}-{}",
            std::process::id(),
            free_port().unwrap()
        ));
        fs::create_dir_all(folder.join("cypress/e2e")).unwrap();
        fs::create_dir_all(folder.join("cypress/fixtures/data")).unwrap();
        Self(folder.canonicalize().unwrap())
    }
}
impl Drop for TempProject {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn fixture_boundaries() {
    let project = TempProject::new();
    let base = project.0.join("cypress/fixtures");
    for name in ["../secret", "/etc/file", "a/../b", "C:/file", "test.js", ""] {
        let source = format!("it('name',()=>{{cy.fixture('{name}').should('exist')}})");
        assert!(validate_spec(&source).is_err(), "{name}");
        assert!(crate::fixture::load(&project.0, name).is_err());
    }
    fs::write(base.join("invalid.json"), "not json").unwrap();
    fs::write(base.join("huge.txt"), vec![b'x'; 1024 * 1024 + 1]).unwrap();
    for name in ["missing", "invalid", "huge"] {
        assert!(crate::fixture::load(&project.0, name).is_err());
    }
    #[cfg(unix)]
    {
        fs::write(project.0.join("outside.txt"), "x").unwrap();
        std::os::unix::fs::symlink(project.0.join("outside.txt"), base.join("link.txt")).unwrap();
        assert!(crate::fixture::load(&project.0, "link").is_err());
    }
}

#[test]
fn state_isolation_and_retry_in_browsers() {
    let project = TempProject::new();
    let root = &project.0;
    fs::write(root.join("index.html"), "<html><body>Ready</body></html>").unwrap();
    fs::write(
        root.join("cypress.config.js"),
        "module.exports={retries:{runMode:1,openMode:0},e2e:{testIsolation:true}}",
    )
    .unwrap();
    fs::write(
        root.join("cypress/fixtures/data/users.json"),
        r#"{"rows":[{"id":42}]}"#,
    )
    .unwrap();
    fs::write(root.join("cypress/fixtures/note.txt"), "hello").unwrap();
    let source = include_str!("../../tests/fixtures/state.cy.js");
    validate_spec(source).unwrap();
    fs::write(root.join("cypress/e2e/state.cy.js"), source).unwrap();
    let installed = browsers();
    for name in ["chrome", "firefox"] {
        let Some(browser) = installed.iter().find(|b| b.name == name) else {
            continue;
        };
        let summary = run_project(
            RunOptions {
                mode: RunMode::Run,
                project: root.clone(),
                specs: vec![],
                overrides: Default::default(),
                browser: browser.path.clone().into(),
                headless: true,
                ignore_certificate_errors: false,
                viewport: None,
                base_url: None,
                stop: Arc::new(AtomicBool::new(false)),
                pid: Arc::new(Mutex::new(None)),
                page: None,
                until: None,
                hold: None,
            },
            &|_| {},
        )
        .unwrap();
        assert_eq!(
            (summary.passed, summary.failed),
            (2, 1),
            "{name}: {summary:?}"
        );
        let failed = &summary.tests[2];
        assert_eq!(failed.attempts.len(), 2);
        assert!(
            failed
                .attempts
                .iter()
                .all(|a| a.error.as_deref().unwrap().contains("rows.0.id")),
            "{failed:?}"
        );
    }
}

#[test]
fn retries_keep_one_result_and_repeat_only_per_test_hooks() {
    let source = "before(()=>{cy.wrap('before')});beforeEach(()=>{cy.wrap('setup')});afterEach(()=>{cy.wrap('cleanup')});after(()=>{cy.wrap('after')});it('recover',()=>{cy.title().then(t=>{expect(t).to.eq('ready')})})";
    let test = parse_spec(source).unwrap().remove(0);
    for manual in [false, true] {
        let stop = Arc::new(AtomicBool::new(false));
        let mut reads = 0;
        let mut session = ChromeSession::from_script(
            Box::new(move |_| {
                reads += 1;
                Ok(json!(if reads == 1 { "waiting" } else { "ready" }))
            }),
            stop.clone(),
            Arc::new(Mutex::new(None)),
        );
        let events = Mutex::new(Vec::new());
        let policy = CasePolicy {
            retries: 2,
            ..CasePolicy::new()
        };
        let until = manual.then(|| Until {
            spec: "demo".into(),
            test: test.title(),
            command: 0,
        });
        let result = run_case(
            &mut session,
            policy,
            "demo",
            &test,
            "",
            &stop,
            until.as_ref(),
            &|event| events.lock().unwrap().push(event),
            &mut 1,
        )
        .ok()
        .unwrap();
        assert_eq!(result.flaky, !manual);
        assert_eq!(result.status, if manual { "failed" } else { "passed" });
        assert_eq!(result.error.is_some(), manual);
        assert!(result.attempts[0].error.is_some());
        let events = events.into_inner().unwrap();
        assert_eq!(events.iter().filter(|e| e.phase == "test").count(), 2);
        let attempts = if manual { 1 } else { 2 };
        assert_eq!(result.attempts.len(), attempts);
        for (name, n) in [
            ("before", 1),
            ("setup", attempts),
            ("cleanup", attempts),
            ("after", 1),
        ] {
            assert_eq!(
                events
                    .iter()
                    .filter(|e| e.status == "passed" && e.command.contains(name))
                    .count(),
                n,
                "{events:?}"
            );
        }
        assert_eq!(events.last().unwrap().attempt as usize, attempts);
    }
}

#[test]
fn stopping_during_retry_keeps_prior_results_and_does_not_continue() {
    let root = TempProject::new();
    let spec = "cypress/e2e/stop.cy.js";
    fs::write(root.0.join(spec), "it('done',()=>{cy.wrap(1).should('eq',1)});it('fail',()=>{cy.wrap(1).should('eq',2)});it('never',()=>{cy.wait(0)})").unwrap();
    fs::write(
        root.0.join("cypress.config.js"),
        "module.exports = { retries: 3 }",
    )
    .unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let summary = run_project(
        RunOptions {
            mode: RunMode::Run,
            project: root.0.clone(),
            specs: vec![],
            overrides: Default::default(),
            browser: "webview://tauri".into(),
            headless: true,
            ignore_certificate_errors: false,
            viewport: None,
            base_url: None,
            stop: stop.clone(),
            pid: Arc::new(Mutex::new(None)),
            page: Some(Box::new(|_| panic!("no page actions"))),
            until: None,
            hold: None,
        },
        &|event| {
            if event.attempt == 2 && event.status == "running" {
                stop.store(true, Ordering::SeqCst);
            }
        },
    )
    .unwrap();
    assert!(summary.cancelled);
    assert_eq!(
        (summary.passed, summary.failed, summary.tests.len()),
        (1, 0, 2)
    );
    let attempts = &summary.tests[1].attempts;
    assert_eq!(
        attempts
            .iter()
            .map(|item| item.status.as_str())
            .collect::<Vec<_>>(),
        ["failed", "cancelled"]
    );
}

#[test]
fn suite_hook_failures_are_terminal() {
    for hook in ["before", "after"] {
        let source =
            format!("{hook}(()=>{{cy.wrap(1).should('eq',2)}});it('example',()=>{{cy.wait(0)}})");
        let test = parse_spec(&source).unwrap().remove(0);
        let stop = Arc::new(AtomicBool::new(false));
        let mut session = ChromeSession::from_script(
            Box::new(|_| panic!()),
            stop.clone(),
            Arc::new(Mutex::new(None)),
        );
        let policy = CasePolicy {
            retries: 3,
            ..CasePolicy::new()
        };
        let result = run_case(
            &mut session,
            policy,
            "demo",
            &test,
            "",
            &stop,
            None,
            &|_| {},
            &mut 1,
        )
        .ok()
        .unwrap();
        assert_eq!(result.attempts.len(), 1);
        assert_eq!(result.status, "failed");
    }
}

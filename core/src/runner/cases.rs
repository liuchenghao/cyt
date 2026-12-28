use super::*;

pub(super) fn run_spec(
    session: &mut ChromeSession,
    root: &Path,
    spec: &str,
    base_url: &str,
    stop: &AtomicBool,
    until: Option<&Until>,
    report: &dyn Fn(RunEvent),
    next_id: &mut u64,
    source_override: Option<&str>,
) -> Result<Vec<TestResult>, StepError> {
    let path = resolve_spec(root, spec).map_err(StepError::Failed)?;
    let disk_source;
    let source = if let Some(source) = source_override {
        source
    } else {
        disk_source = fs::read_to_string(&path).map_err(|err| StepError::Failed(format!("{spec}: {err}")))?;
        &disk_source
    };
    let tests = match parse_spec(source) {
        Ok(tests) if tests.is_empty() => {
            return Ok(vec![TestResult {
                spec: spec.to_string(),
                name: "没有可运行的测试".into(),
                status: "failed".into(),
                error: Some("文件里没有 it".into()),
            }]);
        }
        Ok(tests) => tests,
        Err(err) => return Err(StepError::Failed(format!("{spec}: {err}"))),
    };
    let mut results = Vec::new();
    let mut matched = until.is_none();
    for test in tests {
        if stop.load(Ordering::Relaxed) {
            return Err(StepError::Stopped);
        }
        if let Some(limit) = until {
            if limit.test != test.title() {
                continue;
            }
            matched = true;
        }
        let result = run_case(session, spec, &test, base_url, stop, until, report, next_id)?;
        let pinned = result.status == "pinned";
        results.push(result);
        if pinned || until.is_some() {
            break;
        }
    }
    if !matched {
        return Err(StepError::Failed("没有找到这条用例".into()));
    }
    Ok(results)
}

pub(super) fn run_case(
    session: &mut ChromeSession,
    spec: &str,
    test: &TestCase,
    base_url: &str,
    stop: &AtomicBool,
    until: Option<&Until>,
    report: &dyn Fn(RunEvent),
    next_id: &mut u64,
) -> Result<TestResult, StepError> {
    let mut aliases = HashMap::new();
    session.reset_routes().map_err(classify)?;
    let title = test.title();
    let id = bump(next_id);
    emit(report, event(id, "test", "running", spec, &title, "", ""));
    let mut failure: Option<String> = None;
    let mut stop_at = until.filter(|limit| limit.command > 0).map(|limit| StopAt { left: limit.command });
    for (chains, required, body) in [
        (&test.before, true, false),
        (&test.before_each, true, false),
        (&test.commands, true, true),
        (&test.after_each, false, false),
        (&test.after, false, false),
    ] {
        if stop_at.is_some() && !required {
            continue;
        }
        if required && failure.is_some() {
            continue;
        }
        if let Err(err) = exec_chains(
            session, base_url, chains, spec, &title, stop, report, next_id, &mut stop_at, &mut aliases,
        ) {
            match err {
                StepError::Stopped => return Err(StepError::Stopped),
                StepError::Pinned => {
                    emit(report, event(id, "test", "pinned", spec, &title, "", "停在这一步"));
                    return Ok(pinned_result(spec, title));
                }
                StepError::Failed(message) if failure.is_none() => failure = Some(message),
                StepError::Failed(_) => {}
            }
        }
        if failure.is_none() && body && stop_at.as_ref().is_some_and(|limit| limit.left == 0) {
            emit(report, event(id, "test", "pinned", spec, &title, "", "停在这一步"));
            return Ok(pinned_result(spec, title));
        }
    }
    if let Some(message) = failure {
        emit(report, event(id, "test", "failed", spec, &title, "", &message));
        return Ok(TestResult {
            spec: spec.to_string(),
            name: title,
            status: "failed".into(),
            error: Some(message),
        });
    }
    emit(report, event(id, "test", "passed", spec, &title, "", ""));
    Ok(TestResult {
        spec: spec.to_string(),
        name: title,
        status: "passed".into(),
        error: None,
    })
}

pub(super) fn pinned_result(spec: &str, title: String) -> TestResult {
    TestResult {
        spec: spec.to_string(),
        name: title,
        status: "pinned".into(),
        error: None,
    }
}


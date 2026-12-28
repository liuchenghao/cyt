use super::*;

pub(super) fn run_spec(
    session: &mut ChromeSession,
    policy: CasePolicy<'_>,
    spec: &str,
    base_url: &str,
    stop: &AtomicBool,
    until: Option<&Until>,
    report: &dyn Fn(RunEvent),
    next_id: &mut u64,
    source_override: Option<&str>,
) -> Result<Vec<TestResult>, StepError> {
    let path = resolve_spec(policy.root, spec).map_err(StepError::Failed)?;
    let disk_source;
    let source = if let Some(source) = source_override {
        source
    } else {
        disk_source =
            fs::read_to_string(&path).map_err(|err| StepError::Failed(format!("{spec}: {err}")))?;
        &disk_source
    };
    let parse = if policy.tasks.is_some() { crate::spec::parse_with_tasks } else { parse_spec };
    let tests = match parse(source) {
        Ok(tests) if tests.is_empty() => {
            return Ok(vec![TestResult {
                spec: spec.to_string(),
                name: "没有可运行的测试".into(),
                status: "failed".into(),
                error: Some("文件里没有 it".into()),
                ..Default::default()
            }]);
        }
        Ok(tests) => tests,
        Err(err) => return Err(StepError::Failed(format!("{spec}: {err}。Rust 运行器未执行此规格；如采用原生 Cypress API，可选择「官方 Cypress」运行磁盘上的原脚本。"))),
    };
    let mut results = Vec::new();
    let mut matched = until.is_none();
    for test in tests {
        if stop.load(Ordering::Relaxed) {
            if results.is_empty() {
                return Err(StepError::Stopped);
            }
            break;
        }
        if let Some(limit) = until {
            if limit.test != test.title() {
                continue;
            }
            matched = true;
        }
        let result = run_case(
            session, policy, spec, &test, base_url, stop, until, report, next_id,
        )?;
        let finished = matches!(result.status.as_str(), "pinned" | "cancelled");
        results.push(result);
        if finished || until.is_some() {
            break;
        }
    }
    if !matched {
        return Err(StepError::Failed("没有找到这条用例".into()));
    }
    Ok(results)
}

#[derive(Clone, Copy)]
pub(super) struct CasePolicy<'a> {
    pub tasks: Option<&'a dyn TaskRunner>,
    pub root: &'a Path,
    pub isolate: bool,
    pub retries: u8,
}

#[cfg(test)]
impl CasePolicy<'static> {
    pub fn new() -> Self {
        Self {
            tasks: None,
            root: Path::new("."),
            isolate: false,
            retries: 0,
        }
    }
}

pub(super) fn run_case(
    session: &mut ChromeSession,
    policy: CasePolicy<'_>,
    spec: &str,
    test: &TestCase,
    base_url: &str,
    stop: &AtomicBool,
    until: Option<&Until>,
    report: &dyn Fn(RunEvent),
    next_id: &mut u64,
) -> Result<TestResult, StepError> {
    let title = test.title();
    let id = bump(next_id);
    emit(report, event(id, "test", "running", spec, &title, "", ""));
    let retries = if until.is_some() { 0 } else { policy.retries };
    let mut attempts = Vec::new();
    let mut stop_at = until.filter(|limit| limit.command > 0).map(|limit| StopAt {
        left: limit.command,
    });
    loop {
        let attempt = attempts.len() as u8 + 1;
        let notify = |mut e: RunEvent| {
            e.attempt = attempt;
            report(e);
        };
        let mut context = CommandContext {
            tasks: policy.tasks,
            root: policy.root.to_owned(),
            ..Default::default()
        };
        let mut retryable = false;
        let result = (|| {
            if stop.load(Ordering::Relaxed) {
                return Err(StepError::Stopped);
            }
            session.reset_routes().map_err(classify)?;
            if policy.isolate {
                session.isolate().map_err(classify)?;
            }
            let mut failure = None;
            let mut before_failed = false;
            for (phase, chains) in [
                ("before", &test.before),
                ("beforeEach", &test.before_each),
                ("body", &test.commands),
                ("afterEach", &test.after_each),
                ("after", &test.after),
            ] {
                match phase {
                    "before" if attempt > 1 => continue,
                    "beforeEach" | "body" if failure.is_some() => continue,
                    "afterEach" | "after" if stop_at.is_some() => continue,
                    "after" if failure.is_some() && !before_failed && attempt <= retries => {
                        retryable = true;
                        break;
                    }
                    _ => (),
                }
                match exec_chains(
                    session,
                    base_url,
                    chains,
                    spec,
                    &title,
                    stop,
                    &notify,
                    next_id,
                    &mut stop_at,
                    &mut context,
                ) {
                    Err(StepError::Failed(message)) => {
                        before_failed |= phase == "before";
                        failure.get_or_insert(message);
                    }
                    Err(err) => return Err(err),
                    Ok(()) => (),
                }
                if phase == "body"
                    && failure.is_none()
                    && stop_at.as_ref().is_some_and(|limit| limit.left == 0)
                {
                    return Err(StepError::Pinned);
                }
            }
            failure.map_or(Ok(()), |message| Err(StepError::Failed(message)))
        })();
        let (status, error) = match result {
            Ok(()) => ("passed", None),
            Err(StepError::Stopped) => ("cancelled", None),
            Err(StepError::Pinned) => ("pinned", None),
            Err(StepError::Failed(message)) => ("failed", Some(message)),
        };
        attempts.push(AttemptResult {
            attempt,
            status: status.into(),
            error: error.clone(),
        });
        if retryable && !stop.load(Ordering::Relaxed) {
            continue;
        }
        let flaky = attempt > 1 && status == "passed";
        let detail = match status {
            "passed" if flaky => format!("第 {attempt} 次尝试通过（不稳定）"),
            "pinned" => "停在这一步".into(),
            "cancelled" => "已停止".into(),
            _ => error.clone().unwrap_or_default(),
        };
        notify(event(id, "test", status, spec, &title, "", &detail));
        return Ok(TestResult {
            spec: spec.into(),
            name: title,
            status: status.into(),
            error,
            flaky,
            attempts,
        });
    }
}

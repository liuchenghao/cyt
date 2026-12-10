use super::*;

pub(super) fn poll<T>(
    stop: &AtomicBool,
    budget: Duration,
    mut once: impl FnMut() -> Result<T, StepError>,
    mut accept: impl FnMut(&T) -> Attempt,
) -> Result<T, StepError> {
    let deadline = Instant::now() + budget;
    let mut last;
    loop {
        if stop.load(Ordering::Relaxed) {
            return Err(StepError::Stopped);
        }
        match once() {
            Ok(value) => match accept(&value) {
                Attempt::Done => return Ok(value),
                Attempt::Retry(message) => last = message,
                Attempt::Fail(message) => return Err(StepError::Failed(message)),
            },
            Err(StepError::Stopped) => return Err(StepError::Stopped),
            Err(StepError::Failed(message)) if transient_step(&message) => last = message,
            Err(err) => return Err(err),
        }
        if Instant::now() >= deadline {
            return Err(StepError::Failed(last));
        }
        thread::sleep(Duration::from_millis(40));
    }
}

pub(super) fn classify(err: String) -> StepError {
    if err == "已停止" {
        StepError::Stopped
    } else {
        StepError::Failed(err)
    }
}

pub(super) fn transient_step(err: &str) -> bool {
    let text = err.to_ascii_lowercase();
    text.contains("context") || text.contains("destroyed") || text.contains("navigat") || text.contains("超时")
}

pub(super) fn prepare_base(raw: Option<&str>, project: &Path) -> Result<(String, Option<StaticServer>), String> {
    let chosen = match raw {
        None => format!("http://127.0.0.1:{}", crate::free_port()?),
        Some(value) if value.starts_with("http://") || value.starts_with("https://") => value.to_string(),
        Some(value) => format!("http://{value}"),
    };
    let parsed = Url::parse(&chosen).map_err(|err| format!("baseUrl 无效: {err}"))?;
    let host = parsed.host_str().unwrap_or("");
    let loopback = matches!(host, "127.0.0.1" | "localhost" | "::1");
    let port = parsed.port_or_known_default().unwrap_or(80);
    let server = if loopback && !port_open(port) {
        Some(StaticServer::start(project.to_path_buf(), port)?)
    } else {
        None
    };
    Ok((chosen, server))
}

pub(super) fn port_open(port: u16) -> bool {
    TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(200),
    )
    .is_ok()
}

pub(super) fn resolve_url(base: &str, target: &str) -> Result<String, String> {
    if target.starts_with("http://") || target.starts_with("https://") {
        return Ok(target.to_string());
    }
    let base = if base.ends_with('/') {
        base.to_string()
    } else {
        format!("{base}/")
    };
    Url::parse(&base)
        .and_then(|url| url.join(target))
        .map(|url| url.to_string())
        .map_err(|err| err.to_string())
}

pub(super) fn resolve_spec(root: &Path, spec: &str) -> Result<PathBuf, String> {
    let full = root.join(spec).canonicalize().map_err(|err| format!("{spec}: {err}"))?;
    let root = root.canonicalize().map_err(|err| err.to_string())?;
    if !full.starts_with(&root) {
        return Err(format!("{spec} 不在项目内"));
    }
    let name = full.file_name().and_then(|item| item.to_str()).unwrap_or("");
    let supported = [".cy.js", ".cy.jsx", ".cy.ts", ".cy.tsx"]
        .iter()
        .any(|ext| name.ends_with(ext));
    if !supported {
        return Err(format!("{spec} 不是 Cypress 规格"));
    }
    Ok(full)
}

pub(super) fn format_call(call: &Call) -> String {
    if call.args.is_empty() {
        return call.method.clone();
    }
    let args = call
        .args
        .iter()
        .map(|arg| serde_json::to_string(arg).unwrap_or_else(|_| "\"\"".into()))
        .collect::<Vec<_>>()
        .join(", ");
    format!("{} {args}", call.method)
}

pub(super) fn bump(next_id: &mut u64) -> u64 {
    let id = *next_id;
    *next_id += 1;
    id
}

pub(super) fn event(
    id: u64,
    phase: &str,
    status: &str,
    spec: &str,
    test: &str,
    command: &str,
    detail: &str,
) -> RunEvent {
    RunEvent {
        id,
        phase: phase.to_string(),
        status: status.to_string(),
        spec: spec.to_string(),
        test: test.to_string(),
        command: command.to_string(),
        detail: detail.to_string(),
    }
}

pub(super) fn emit(report: &dyn Fn(RunEvent), event: RunEvent) {
    report(event);
}


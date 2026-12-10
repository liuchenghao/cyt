use super::*;

pub(super) fn exec_chains(
    session: &mut ChromeSession,
    base_url: &str,
    chains: &[Vec<Call>],
    spec: &str,
    title: &str,
    stop: &AtomicBool,
    report: &dyn Fn(RunEvent),
    next_id: &mut u64,
    stop_at: &mut Option<StopAt>,
) -> Result<(), StepError> {
    for chain in chains {
        exec_chain(session, base_url, chain, spec, title, stop, report, next_id, stop_at)?;
    }
    Ok(())
}

pub(super) fn exec_chain(
    session: &mut ChromeSession,
    base_url: &str,
    chain: &[Call],
    spec: &str,
    title: &str,
    stop: &AtomicBool,
    report: &dyn Fn(RunEvent),
    next_id: &mut u64,
    stop_at: &mut Option<StopAt>,
) -> Result<(), StepError> {
    let mut subject: Option<Subject> = None;
    for (index, call) in chain.iter().enumerate() {
        if stop.load(Ordering::Relaxed) {
            return Err(StepError::Stopped);
        }
        if let Some(limit) = stop_at {
            if limit.left == 0 {
                return Err(StepError::Pinned);
            }
            limit.left -= 1;
        }
        let id = bump(next_id);
        let label = format_call(call);
        let defer_exist = chain.get(index + 1).is_some_and(expects_absence);
        emit(report, event(id, "command", "running", spec, title, &label, ""));
        if stop.load(Ordering::Relaxed) { return Err(StepError::Stopped); }
        match apply_call(session, base_url, call, &mut subject, stop, defer_exist) {
            Ok(()) => emit(report, event(id, "command", "passed", spec, title, &label, "")),
            Err(StepError::Stopped) => {
                emit(report, event(id, "command", "failed", spec, title, &label, "已停止"));
                return Err(StepError::Stopped);
            }
            Err(StepError::Failed(message)) => {
                emit(report, event(id, "command", "failed", spec, title, &label, &message));
                return Err(StepError::Failed(message));
            }
            Err(StepError::Pinned) => return Err(StepError::Pinned),
        }
    }
    Ok(())
}

pub(super) fn expects_absence(call: &Call) -> bool {
    matches!(call.method.as_str(), "should" | "and")
        && call.args.first().map(String::as_str) == Some("not.exist")
}

pub(super) fn apply_call(
    session: &mut ChromeSession,
    base_url: &str,
    call: &Call,
    subject: &mut Option<Subject>,
    stop: &AtomicBool,
    defer_exist: bool,
) -> Result<(), StepError> {
    let budget = Duration::from_millis(call.timeout_ms.unwrap_or(COMMAND_TIMEOUT.as_millis() as u64));
    match call.method.as_str() {
        "visit" => {
            let target = expand_base(&call.args[0], base_url);
            let url = resolve_url(base_url, &target).map_err(StepError::Failed)?;
            session.navigate(&url).map_err(classify)?;
            *subject = None;
            Ok(())
        }
        "reload" => {
            session.reload().map_err(classify)?;
            Ok(())
        }
        "go" => {
            session.go(history_delta(&call.args[0])?).map_err(classify)?;
            Ok(())
        }
        "wait" => {
            if let Some(alias) = call.args[0].strip_prefix('@') {
                session.wait_alias(alias, stop).map_err(classify)?;
                if let Some((url, body)) = session.last_exchange(alias) {
                    *subject = Some(Subject::Exchange { url, body });
                }
                Ok(())
            } else {
                wait_ms(&call.args[0], stop)
            }
        }
        "intercept" => {
            let body = call.args.get(2).map(String::as_str).unwrap_or("{}");
            session
                .stub(&call.args[0], &call.args[1], body)
                .map_err(classify)?;
            *subject = None;
            Ok(())
        }
        "as" => session.alias_last(&call.args[0]).map_err(classify),
        "clearCookies" => session.clear_cookies().map_err(classify),
        "clearLocalStorage" => session.clear_storage().map_err(classify),
        "clearSession" => session.page_eval("sessionStorage.clear()").map(|_| ()).map_err(classify),
        "writeStorage" => {
            let key = serde_json::to_string(&call.args[0]).unwrap_or_else(|_| "\"\"".into());
            let value = serde_json::to_string(&call.args[1]).unwrap_or_else(|_| "\"\"".into());
            session
                .page_eval(&format!("localStorage.setItem({key}, {value})"))
                .map(|_| ())
                .map_err(classify)
        }
        "readStorage" => {
            let key = serde_json::to_string(&call.args[0]).unwrap_or_else(|_| "\"\"".into());
            let value = session
                .page_eval(&format!("localStorage.getItem({key})"))
                .map_err(classify)?;
            *subject = Some(Subject::Text(value.as_str().unwrap_or("").to_string()));
            Ok(())
        }
        "latestHits" => {
            let count = session.latest_hits().map_err(classify)?;
            *subject = Some(Subject::Text(count.to_string()));
            Ok(())
        }
        "setCookie" => {
            let value = if let Some(plain) = call.args[1].strip_prefix('\u{4}') {
                session.encrypt_text(plain).map_err(classify)?
            } else {
                call.args[1].clone()
            };
            session.set_cookie(&call.args[0], &value).map_err(classify)
        }
        "getCookie" => {
            *subject = Some(Subject::Cookie(call.args[0].clone()));
            Ok(())
        }
        "invoke" => match call.args[0].as_str() {
            "val" if call.args.len() >= 2 => {
                act(session, require_element(subject)?, "set", &call.args[1], stop, true, budget)
            }
            "text" if call.args.len() == 1 => {
                let state = session.query(&require_element(subject)?).map_err(classify)?;
                if !state.found {
                    return Err(StepError::Failed("找不到元素".into()));
                }
                *subject = Some(Subject::Text(state.text));
                Ok(())
            }
            other => Err(StepError::Failed(format!("不支持 invoke {other}"))),
        },
        "trigger" => {
            // 允许派发的原生事件名：input/change 用 Event，鼠标类用 MouseEvent，focus/blur 单独处理。
            if !matches!(
                call.args[0].as_str(),
                "input"
                    | "change"
                    | "mouseenter"
                    | "mouseleave"
                    | "mouseover"
                    | "mouseout"
                    | "mousedown"
                    | "mouseup"
                    | "focus"
                    | "blur"
            ) {
                return Err(StepError::Failed(format!("不支持 trigger {}", call.args[0])));
            }
            act(session, require_element(subject)?, &call.args[0], "", stop, true, budget)
        }
        "viewport" => {
            let width = number_arg(&call.args[0])?;
            let height = number_arg(&call.args[1])?;
            session.viewport(width, height).map_err(classify)
        }
        "title" => {
            *subject = Some(Subject::Page("title".into()));
            Ok(())
        }
        "url" => {
            *subject = Some(Subject::Page("url".into()));
            Ok(())
        }
        "location" => {
            let key = call.args.first().map(String::as_str).unwrap_or("href");
            if !matches!(
                key,
                "href" | "pathname" | "hash" | "search" | "host" | "hostname" | "port" | "origin" | "protocol"
            ) {
                return Err(StepError::Failed(format!("不支持的 location {key}")));
            }
            *subject = Some(Subject::Page(key.into()));
            Ok(())
        }
        "get" => {
            if let Some(alias) = call.args[0].strip_prefix('@') {
                let alias = alias.strip_suffix(".all").unwrap_or(alias);
                *subject = Some(Subject::Hits(alias.to_string()));
                return Ok(());
            }
            *subject = Some(Subject::Element(Locator::css(call.args[0].clone())));
            if defer_exist {
                Ok(())
            } else {
                wait_found(session, subject.as_ref().unwrap(), stop, budget)
            }
        }
        "contains" => {
            *subject = Some(contains_subject(call, subject.as_ref()));
            if defer_exist {
                Ok(())
            } else {
                wait_found(session, subject.as_ref().unwrap(), stop, budget)
            }
        }
        "find" | "filter" | "parents" | "eq" | "first" | "last" => {
            refine(subject, call)?;
            if defer_exist {
                Ok(())
            } else {
                wait_found(session, subject.as_ref().unwrap(), stop, budget)
            }
        }
        "click" | "dblclick" | "rightclick" | "check" | "uncheck" | "focus" | "blur" | "submit" => {
            let forced = call.method == "click" && call.force;
            let action = if forced { "force" } else { call.method.as_str() };
            act(session, require_element(subject)?, action, "", stop, !forced, budget)
        }
        "scrollIntoView" => act(session, require_element(subject)?, "scroll", "", stop, true, budget),
        "select" => act(session, require_element(subject)?, "select", &call.args[0], stop, true, budget),
        "type" => act(session, require_element(subject)?, "type", &call.args[0], stop, true, budget),
        "clear" => act(session, require_element(subject)?, "clear", "", stop, true, budget),
        "should" | "and" => assert_should(session, require_subject(subject)?, call, stop, base_url, budget),
        other => Err(StepError::Failed(format!("不支持的命令 {other}"))),
    }
}

pub(super) fn history_delta(raw: &str) -> Result<i64, StepError> {
    let delta = match raw {
        "back" => -1,
        "forward" => 1,
        other => number_arg(other)?,
    };
    if delta == 0 {
        return Err(StepError::Failed("go 的步数不能是 0".into()));
    }
    Ok(delta)
}

pub(super) fn number_arg(raw: &str) -> Result<i64, StepError> {
    raw.parse()
        .map_err(|_| StepError::Failed(format!("期望数字，得到 {raw}")))
}

pub(super) fn wait_ms(raw: &str, stop: &AtomicBool) -> Result<(), StepError> {
    let ms = number_arg(raw)?;
    if !(0..=10_000).contains(&ms) {
        return Err(StepError::Failed("等待需要在 0 到 10000 毫秒之间".into()));
    }
    let deadline = Instant::now() + Duration::from_millis(ms as u64);
    while Instant::now() < deadline {
        if stop.load(Ordering::Relaxed) {
            return Err(StepError::Stopped);
        }
        thread::sleep(Duration::from_millis(20));
    }
    Ok(())
}

pub(super) fn refine(subject: &mut Option<Subject>, call: &Call) -> Result<(), StepError> {
    let Some(Subject::Element(locator)) = subject else {
        return Err(StepError::Failed("前面没有可作用的元素".into()));
    };
    match call.method.as_str() {
        "find" => {
            locator.finds.push(call.args[0].clone());
            locator.ops.push(json!({ "op": "find", "sel": call.args[0] }));
        }
        "filter" => {
            locator.filter = Some(call.args[0].clone());
            locator.ops.push(json!({ "op": "filter", "arg": call.args[0] }));
        }
        "parents" => {
            locator.parents = Some(call.args[0].clone());
            locator.ops.push(json!({ "op": "parents", "sel": call.args[0] }));
        }
        "eq" => {
            let i = number_arg(&call.args[0])?;
            locator.index = Some(i);
            locator.ops.push(json!({ "op": "index", "i": i }));
        }
        "first" => {
            locator.index = Some(0);
            locator.ops.push(json!({ "op": "index", "i": 0 }));
        }
        "last" => {
            locator.index = Some(-1);
            locator.ops.push(json!({ "op": "index", "i": -1 }));
        }
        _ => {}
    }
    Ok(())
}

pub(super) fn contains_subject(call: &Call, current: Option<&Subject>) -> Subject {
    match call.args.as_slice() {
        [selector, text] => Subject::Element(Locator::text(Some(selector.clone()), text.clone())),
        [text] => {
            if let Some(Subject::Element(locator)) = current {
                let mut next = locator.clone();
                let (text, text_regex) = match text.strip_prefix('\u{2}') {
                    Some(pattern) => (pattern.to_string(), true),
                    None => (text.clone(), false),
                };
                // contains 的文本收窄作用在前面链式（get/filter/find/parents）产出的节点集上，
                // 由 JS 末尾的 spec.innerText 统一处理；这里不再重置 index/ops，
                // 否则会丢掉链式顺序（如 contains→parents→contains）。
                next.inner_text = Some(text);
                next.text_regex = text_regex;
                Subject::Element(next)
            } else {
                Subject::Element(Locator::text(None, text.clone()))
            }
        }
        _ => Subject::Element(Locator::text(None, String::new())),
    }
}

pub(super) fn require_subject(subject: &Option<Subject>) -> Result<Subject, StepError> {
    subject
        .clone()
        .ok_or_else(|| StepError::Failed("前面没有可断言的对象".into()))
}

pub(super) fn require_element(subject: &Option<Subject>) -> Result<Subject, StepError> {
    match subject {
        Some(Subject::Element(_)) => Ok(subject.clone().unwrap()),
        _ => Err(StepError::Failed("前面没有可作用的元素".into())),
    }
}

pub(super) fn wait_found(
    session: &mut ChromeSession,
    subject: &Subject,
    stop: &AtomicBool,
    budget: Duration,
) -> Result<(), StepError> {
    poll(stop, budget, || session.query(subject).map_err(classify), |state| {
        if state.found {
            Attempt::Done
        } else {
            Attempt::Retry("找不到元素".into())
        }
    })
    .map(|_| ())
}

pub(super) fn act(
    session: &mut ChromeSession,
    subject: Subject,
    action: &str,
    extra: &str,
    stop: &AtomicBool,
    require_visible: bool,
    budget: Duration,
) -> Result<(), StepError> {
    let extra = extra.to_string();
    let name = action.to_string();
    poll(
        stop,
        budget,
        || session.act(&subject, &name, &extra).map_err(classify),
        if require_visible { accept_visible } else { accept_present },
    )?;
    if matches!(action, "click" | "force" | "dblclick" | "rightclick" | "check" | "uncheck" | "select" | "submit") {
        thread::sleep(Duration::from_millis(30));
    }
    Ok(())
}

pub(super) fn expand_base(value: &str, base_url: &str) -> String {
    if !value.contains(crate::spec::BASE_URL_MARK) {
        return value.to_string();
    }
    value.replace(crate::spec::BASE_URL_MARK, base_url.trim_end_matches('/'))
}


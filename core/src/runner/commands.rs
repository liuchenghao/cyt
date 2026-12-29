use super::*;

#[derive(Default)]
pub(super) struct CommandContext<'a> {
    pub tasks: Option<&'a dyn TaskRunner>,
    pub root: PathBuf,
    pub aliases: HashMap<String, Subject>,
}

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
    context: &mut CommandContext,
) -> Result<(), StepError> {
    for chain in chains {
        exec_chain(session, base_url, chain, spec, title, stop, report, next_id, stop_at, context)?;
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
    context: &mut CommandContext,
) -> Result<(), StepError> {
    let mut subject: Option<Subject> = None;
    let mut query_timeout = None;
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
        let defer_exist = chain[index + 1..].iter()
            .find(|next| next.method != "as")
            .is_some_and(expects_absence);
        emit(report, event(id, "command", "running", spec, title, &label, ""));
        if stop.load(Ordering::Relaxed) { return Err(StepError::Stopped); }
        // A query's timeout also bounds retrying the assertions on its result.
        match call.method.as_str() {
            "should" | "and" | "as" | "then" => (),
            "its" | "invoke" => query_timeout = call.timeout_ms.or(query_timeout),
            _ => query_timeout = call.timeout_ms,
        }
        let budget = call.timeout_ms.or(query_timeout).map(Duration::from_millis).unwrap_or(COMMAND_TIMEOUT);
        match apply_call(session, base_url, call, &mut subject, stop, defer_exist, budget, context) {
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
    if !call.checks.is_empty() {
        return call.checks.iter().any(|(read, check)| {
            matches!(read, crate::spec::CallbackRead::Path(path)
                if path == "length" || (path.is_empty() && expects_absence(check)))
        });
    }
    match (call.method.as_str(), call.args.as_slice()) {
        ("should" | "and", [name]) => name == "not.exist",
        ("should" | "and", [name, count]) => name == "have.length" && count == "0",
        ("its", [key]) => key == "length",
        _ => false,
    }
}

fn check_task_text(i: usize, check: &Call, base_url: &str, field: &str, actual: &str) -> Result<(), StepError> {
    let name = crate::runner_api::assertion_name(&check.args[0]);
    let expected = expand_base(check.args.get(1).map_or("", String::as_str), base_url);
    if !matches!(judge_text(name, &expected, actual), Attempt::Done) {
        return Err(StepError::Failed(format!("第 {} 条 expect：{field} 不满足 {name}", i + 1)));
    }
    Ok(())
}

pub(super) fn apply_call(
    session: &mut ChromeSession,
    base_url: &str,
    call: &Call,
    subject: &mut Option<Subject>,
    stop: &AtomicBool,
    defer_exist: bool,
    budget: Duration,
    context: &mut CommandContext,
) -> Result<(), StepError> {
    match call.method.as_str() {
        "task" | "routeCheck" => {
            let tasks = context.tasks.ok_or_else(|| StepError::Failed("cy.task 需要 Rust + Node".into()))?;
            use crate::spec::TaskInput;
            let arg = match call.task_input.as_deref() {
                Some(TaskInput::Static(arg)) => arg.clone(),
                Some(TaskInput::Dom(parts)) => {
                    use crate::spec::{CallbackField, CallbackRead};
                    let (states, argument) = session.query_group(&require_subject(subject)?, &call.checks, parts).map_err(classify)?;
                    if states.len() != call.checks.len() { return Err(StepError::Failed("整组查询结果数量不符".into())); }
                    for (i, ((read, check), state)) in call.checks.iter().zip(&states).enumerate() {
                        let CallbackRead::Dom { field, .. } = read else { return Err(StepError::Failed("缺少元素读取".into())); };
                        let name = crate::runner_api::assertion_name(&check.args[0]);
                        let expected = expand_base(check.args.get(1).map_or("", String::as_str), base_url);
                        if !matches!(judge_element_field(*field, state, name, &expected, None), Attempt::Done) {
                            let reason = match field {
                                CallbackField::Length => format!("元素数量为 {}，期望 {name} {expected}", state.length),
                                CallbackField::Displayed => format!("display 状态不满足 {name} {expected}"),
                                _ => format!("元素文本不满足 {name}"),
                            };
                            return Err(StepError::Failed(format!("第 {} 条 expect：{reason}", i+1)));
                        }
                    }
                    if argument.len() > 1024 * 1024 { return Err(StepError::Failed("task 参数超过 1 MiB".into())); }
                    Some(json!(argument))
                }
                Some(TaskInput::Locations {first,second,prefix,separator}) => {
                    let values = session.page_eval(&format!("[location[{}],location[{}]]", json!(first), json!(second))).map_err(classify)?;
                    let (Some(a), Some(b)) = (values[0].as_str(), values[1].as_str()) else { return Err(StepError::Failed("无法读取 location".into())); };
                    let first_path = format!("location.{first}");
                    for (i, (read, check)) in call.checks.iter().enumerate() {
                        let actual = if matches!(read, crate::spec::CallbackRead::Path(p) if *p == first_path) { a } else { b };
                        check_task_text(i, check, base_url, "location", actual)?;
                    }
                    Some(json!(format!("{prefix}{a}{separator}{b}")))
                }
                Some(TaskInput::Snapshot {read, prefix, suffix, field}) => {
                    let snapshot = snapshots::Snapshot::load(session, read, field.as_deref())?;
                    snapshot.check(call, base_url)?;
                    if call.method == "routeCheck" { return Ok(()); }
                    Some(snapshot.argument(read, prefix, suffix)?)
                }
                Some(TaskInput::CookiePresent { prefix }) => {
                    let Some(Subject::Cookie(key)) = subject else { return Err(StepError::Failed("task 缺少 Cookie 对象".into())); };
                    let present = session.cookie(key).map_err(classify)?.is_some();
                    Some(json!(format!("{prefix}{present}")))
                }
                Some(TaskInput::Location { prefix, field }) => {
                    // Synchronous assertions run before the enqueued task. Both use the same snapshot.
                    let actual = session.read_page(field).map_err(classify)?;
                    for (i, (_, check)) in call.checks.iter().enumerate() {
                        check_task_text(i, check, base_url, &format!("location.{field}"), &actual)?;
                    }
                    Some(json!(format!("{prefix}{actual}")))
                }
                Some(TaskInput::Route { slot, name, flag, prefix, suffix, field }) => {
                    let (hits, location) = session.counter_snapshot(*slot, field.as_deref()).map_err(classify)?;
                    let count = if *flag { json!(hits != 0) } else { json!(hits) };
                    for (i, (read, check)) in call.checks.iter().enumerate() {
                        let op = crate::runner_api::assertion_name(&check.args[0]);
                        let expected = expand_base(&check.args[1], base_url);
                        if matches!(read, crate::spec::CallbackRead::Counter(p) if p == name) {
                            let wanted = check.expected_scalar.as_ref().ok_or_else(|| StepError::Failed("缺少计数期望值".into()))?;
                            judge_data(name, Some(&count), op, &expected, false, wanted).map_err(|_| {
                                StepError::Failed(format!("第 {} 条 expect：{name} 实际为 {count}，期望 {op} {expected}", i+1))
                            })?;
                        } else if !matches!(judge_text(op, &expected, &location), Attempt::Done) {
                            return Err(StepError::Failed(format!("第 {} 条 expect：location 不满足 {op}", i+1)));
                        }
                    }
                    if call.method == "routeCheck" { return Ok(()); }
                    Some(json!(format!("{prefix}{count}{suffix}{location}")))
                }
                None => return Err(StepError::Failed("task 参数无效".into())),
            };
            let value = tasks.execute(&call.args[0], arg, call.timeout_ms, &mut || {
                if stop.load(Ordering::Relaxed) { return Err("已停止".into()); }
                session.pump_intercepts()
            }).map_err(classify)?;
            *subject = Some(Subject::Data { path: "task".into(), value: Some(value) });
            Ok(())
        }
        "visit" => {
            let target = expand_base(&call.args[0], base_url);
            let url = resolve_url(base_url, &target).map_err(StepError::Failed)?;
            session.flush_bindings().map_err(classify)?;
            session.navigate(&url).map_err(classify)?;
            *subject = None;
            Ok(())
        }
        "reload" => {
            session.flush_bindings().map_err(classify)?;
            session.reload().map_err(classify)?;
            Ok(())
        }
        "go" => {
            session.flush_bindings().map_err(classify)?;
            session.go(history_delta(&call.args[0])?).map_err(classify)?;
            Ok(())
        }
        "wait" => {
            if let Some(alias) = call.args[0].strip_prefix('@') {
                let timeout = Duration::from_millis(call.timeout_ms.unwrap_or(20_000));
                let exchange = session.wait_alias(alias, stop, timeout).map_err(classify)?;
                *subject = Some(Subject::Exchange(exchange));
                Ok(())
            } else {
                wait_ms(session, &call.args[0], stop)
            }
        }
        "intercept" => {
            session
                .intercept(&call.args[0], &call.args[1], call.args.get(2).map(String::as_str), &call.route)
                .map_err(classify)?;
            *subject = None;
            Ok(())
        }
        "fixture" => {
            let value = crate::fixture::load(&context.root, &call.args[0]).map_err(StepError::Failed)?;
            *subject = Some(Subject::Data { path: "fixture".into(), value: Some(value) });
            Ok(())
        }
        "wrap" => {
            let value = serde_json::from_str(&call.args[0]).map_err(|_| StepError::Failed("wrap 静态值无效".into()))?;
            *subject = Some(Subject::Data { path: "wrap".into(), value: Some(value) });
            Ok(())
        }
        "as" => {
            if let Some(current) = subject.as_ref() {
                context.aliases.insert(call.args[0].clone(), current.clone());
                Ok(())
            } else {
                session.alias_last(&call.args[0]).map_err(classify)
            }
        }
        "clearCookies" => session.clear_cookies().map_err(classify),
        "clearCookie" => session.clear_cookie(&call.args[0]).map_err(classify),
        "getCookies" => {
            *subject = Some(Subject::Data { path: "cookies".into(), value: Some(session.cookies().map_err(classify)?) });
            Ok(())
        }
        "getLocalStorage" | "getSessionStorage" | "setLocalStorage" | "setSessionStorage"
        | "clearLocalStorage" | "clearSessionStorage" => {
            let store = if call.method.ends_with("LocalStorage") { "localStorage" } else { "sessionStorage" };
            let expr = match (call.method.as_str(), call.args.as_slice()) {
                ("getLocalStorage" | "getSessionStorage", [key]) => format!("{store}.getItem({})", json!(key)),
                (_, [key, value]) => format!("{store}.setItem({}, {})", json!(key), json!(value)),
                (_, [key]) => format!("{store}.removeItem({})", json!(key)),
                _ => format!("{store}.clear()"),
            };
            // The initial or isolated blank page can have an opaque origin. There
            // is no current origin to clear and opening the app here would change
            // the order of its requests relative to intercepts and visit hooks.
            let expr = if call.method.starts_with("clear") {
                format!("location.href === 'about:blank' && self.origin === 'null' ? null : ({expr})")
            } else {
                expr
            };
            let value = session.page_eval(&expr).map_err(classify)?;
            *subject = call.method.starts_with("get").then(|| Subject::Data { path: store.into(), value: Some(value) });
            Ok(())
        }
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
        "invoke" if call.args[0] == "val" && call.args.len() == 2 => {
            act(session, require_element(subject)?, "set", &call.args[1], false, stop, budget)
        }
        "invoke" | "its" => {
            if let ("its", Some(data @ (Subject::Exchange(_) | Subject::Data { .. }))) = (call.method.as_str(), subject.as_ref()) {
                *subject = Some(data.property(&call.args[0]).map_err(StepError::Failed)?);
                return Ok(());
            }
            let Some(Subject::Element(locator)) = subject.take() else {
                return Err(StepError::Failed("读取属性需要元素".into()));
            };
            let mut locator = locator;
            let field = match (call.method.as_str(), call.args[0].as_str()) {
                ("its", "length") => DomField::Length,
                ("invoke", "text") => DomField::Text,
                ("invoke", "val") => DomField::Value,
                ("invoke", "attr") => {
                    locator.attr = Some(expand_base(&call.args[1], base_url));
                    DomField::Attribute
                }
                _ => return Err(StepError::Failed("不支持的元素取值方式".into())),
            };
            *subject = Some(Subject::DomValue(locator, field));
            Ok(())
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
            *subject = Some(Subject::Page(key.into()));
            Ok(())
        }
        "get" if call.args[0].starts_with('@') => {
            let alias = &call.args[0][1..];
            if let Some(saved) = context.aliases.get(alias) {
                *subject = Some(saved.clone());
                if matches!(saved, Subject::Element(_)) && !defer_exist {
                    wait_found(session, saved, stop, budget)?;
                }
                return Ok(());
            }
            *subject = Some(Subject::Hits(alias.strip_suffix(".all").unwrap_or(alias).into()));
            Ok(())
        }
        "get" | "contains" | "find" | "filter" | "not" | "children" | "closest" | "siblings" | "parent" | "parents"
        | "parentsUntil" | "next" | "nextAll" | "nextUntil" | "prev" | "prevAll" | "prevUntil"
        | "eq" | "first" | "last" => {
            match call.method.as_str() {
                "get" => *subject = Some(Subject::Element(Locator::css(call.args[0].clone()))),
                "contains" => *subject = Some(contains_subject(call, subject.as_ref())),
                _ => refine(subject, call)?,
            }
            let element = subject.as_ref().unwrap();
            if defer_exist {
                // Still evaluate the selector before reporting this command as passed.
                session.query(element).map(|_| ()).map_err(classify)
            } else {
                wait_found(session, element, stop, budget)
            }
        }
        "click" | "dblclick" | "rightclick" | "check" | "uncheck" | "focus" | "blur" | "submit"
        | "scrollIntoView" | "select" | "type" | "clear" | "trigger" => {
            let extra = call.args.first().map(String::as_str).unwrap_or_default();
            act(session, require_element(subject)?, &call.method, extra, call.force, stop, budget)
        }
        "then" | "should" | "and" if !call.checks.is_empty() => {
            assert_callback(session, require_subject(subject)?, call, stop, base_url, budget)
        }
        "should" | "and" => {
            assert_should(session, require_subject(subject)?, call, stop, base_url, budget)?;
            if crate::runner_api::yields_attribute(&call.args) {
                if let Some(Subject::Element(mut locator)) = subject.take() {
                    locator.attr = Some(expand_base(&call.args[1], base_url));
                    *subject = Some(Subject::DomValue(locator, DomField::Attribute));
                }
            }
            Ok(())
        }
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

fn wait_ms(session: &mut ChromeSession, raw: &str, stop: &AtomicBool) -> Result<(), StepError> {
    let ms = number_arg(raw)?;
    if !(0..=10_000).contains(&ms) {
        return Err(StepError::Failed("等待需要在 0 到 10000 毫秒之间".into()));
    }
    let deadline = Instant::now() + Duration::from_millis(ms as u64);
    while Instant::now() < deadline {
        if stop.load(Ordering::Relaxed) {
            return Err(StepError::Stopped);
        }
        session.pump_intercepts().map_err(classify)?;
        thread::sleep(deadline.saturating_duration_since(Instant::now()).min(Duration::from_millis(20)));
    }
    Ok(())
}

pub(super) fn refine(subject: &mut Option<Subject>, call: &Call) -> Result<(), StepError> {
    let Some(Subject::Element(locator)) = subject else {
        return Err(StepError::Failed("前面没有可作用的元素".into()));
    };
    let op = match call.method.as_str() {
        "eq" => json!({ "op": "index", "i": number_arg(&call.args[0])? }),
        "first" => json!({ "op": "index", "i": 0 }),
        "last" => json!({ "op": "index", "i": -1 }),
        _ => json!({ "op": call.method, "sel": call.args.first(), "filter": call.args.get(1) }),
    };
    locator.ops.push(op);
    Ok(())
}

pub(super) fn contains_subject(call: &Call, current: Option<&Subject>) -> Subject {
    let selector = (call.args.len() == 2).then(|| call.args[0].clone());
    let text = call.args.last().expect("contains requires text");
    if let Some(Subject::Element(locator)) = current {
        let mut next = locator.clone();
        let regex = text.strip_prefix('\u{2}');
        next.ops.push(json!({ "op": "contains", "sel": selector, "text": regex.unwrap_or(text), "regex": regex.is_some() }));
        Subject::Element(next)
    } else {
        Subject::Element(Locator::text(selector, text.clone()))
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

fn act(
    session: &mut ChromeSession,
    subject: Subject,
    name: &str,
    extra: &str,
    force: bool,
    stop: &AtomicBool,
    budget: Duration,
) -> Result<(), StepError> {
    use crate::cdp::ActionResult;
    let mut action = json!({ "name": name, "force": force });
    if name == "type" || name == "clear" {
        let text = if name == "clear" { "{selectall}{del}" } else { extra };
        action["keys"] = crate::runner_api::type_keys(text).map_err(StepError::Failed)?;
    } else {
        action["extra"] = json!(extra);
    }
    // Only an explicit pre-dispatch retry is safe. A lost response (e.g. navigation)
    // or a node disappearing after an event must never replay the action.
    let mut previous = None;
    poll(
        stop, budget,
        || {
            let result = match session.act(&subject, &action, previous) {
                Ok(result) => result,
                Err(reason) if reason == "已停止" => return Err(StepError::Stopped),
                Err(reason) => ActionResult::Failed { reason },
            };
            if let ActionResult::Retry { point, .. } = &result {
                previous = *point;
            }
            Ok(result)
        },
        |result| match result {
            ActionResult::Done => Attempt::Done,
            ActionResult::Retry { reason, .. } => Attempt::Retry(reason.clone()),
            ActionResult::Failed { reason } => Attempt::Fail(reason.clone()),
        },
    )?;
    if matches!(name, "click" | "dblclick" | "rightclick" | "check" | "uncheck" | "select" | "submit") {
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


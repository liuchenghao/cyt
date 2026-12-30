//! Prepare all task arguments before the first nested command. Browser data
//! and network bindings used in one callback are sampled in one page turn.
use super::*;
use crate::spec::{CallbackField, CallbackRead, DomClick, SnapshotRead, TaskInput};
use serde_json::Value;
#[path = "request_values.rs"]
mod request_values;
pub(super) use request_values::arrays_match;

fn failed(msg: &str) -> StepError {
    StepError::Failed(msg.into())
}

fn scalar(field: CallbackField, state: &crate::cdp::QueryState) -> Result<Value, StepError> {
    use CallbackField::{Length, TextLength, Text, TrimmedText, NormalizedText, Displayed, Boolean, Present};
    match field {
        Length | TextLength => Ok(json!(state.length)),
        Text | TrimmedText | NormalizedText => Ok(json!(state.collection_text)),
        Displayed => state.displayed.map(Value::Bool).ok_or_else(|| failed("缺少 display 状态")),
        Boolean | Present => state.observed.as_ref().and_then(Value::as_bool)
            .map(Value::Bool).ok_or_else(|| failed("缺少布尔值")),
        _ => Err(failed("跨元素比较需要标量")),
    }
}

pub(super) fn prepare(
    session: &mut ChromeSession,
    subject: Option<&Subject>,
    call: &Call,
    inputs: &[TaskInput],
    click: Option<&DomClick>,
    base: &str,
) -> Result<(Vec<Value>, String), StepError> {
    use crate::cdp::ClickOutcome;
    let mut detail = String::new();
    let values = if inputs.is_empty() || matches!(inputs.first(), Some(TaskInput::Dom(_))) {
        let parts = inputs
            .iter()
            .map(|input| match input {
                TaskInput::Dom(parts) => Ok(parts.as_slice()),
                _ => Err(failed("不能混用不同的元素快照")),
            })
            .collect::<Result<Vec<_>, _>>()?;
        let root = match call.task_input.as_deref() {
            Some(TaskInput::Batch { document: true, .. }) => None,
            _ => Some(subject.ok_or_else(|| failed("缺少元素"))?),
        };
        let (states, args, outcome) = session
            .query_group(root, &call.checks, &parts, click)
            .map_err(classify)?;
        let extra = call.checks.iter().filter(|(_, c)| c.expected_dom.is_some()).count();
        if states.len() != call.checks.len() + extra {
            return Err(failed("整组查询结果数量不符"));
        }
        let mut states = states.iter();
        for (i, (read, check)) in call.checks.iter().enumerate() {
            let state = states.next().unwrap();
            let CallbackRead::Dom { field, .. } = read else {
                return Err(failed("缺少元素读取"));
            };
            let name = crate::runner_api::assertion_name(&check.args[0]);
            if let Some((_, rhs)) = check.expected_dom.as_deref() {
                let actual = scalar(*field, state)?;
                let expected = scalar(*rhs, states.next().unwrap())?;
                if (actual == expected) != (name == "eq") {
                    let reason = if actual.is_string() {
                        format!("文本不满足 {name} {}", check.args[1])
                    } else {
                        format!("实际为 {actual}，期望 {name} {}（{expected}）", check.args[1])
                    };
                    return Err(StepError::Failed(check.expect_error(i, &reason)));
                }
                continue;
            }
            let expected = expand_base(check.args.get(1).map_or("", String::as_str), base);
            if !matches!(
                judge_element_field(*field, state, name, &expected, None),
                Attempt::Done
            ) {
                let reason = match field {
                    CallbackField::Length => {
                        format!("元素数量为 {}，期望 {name} {expected}", state.length)
                    }
                    CallbackField::Boolean | CallbackField::Present => {
                        format!("实际为 {}，期望 {name} {expected}", scalar(*field, state)?)
                    }
                    CallbackField::Displayed => format!("display 状态不满足 {name} {expected}"),
                    CallbackField::Text
                    | CallbackField::TrimmedText
                    | CallbackField::NormalizedText => format!("元素文本不满足 {name}"),
                    _ => format!("元素读取结果不满足 {name}"),
                };
                return Err(StepError::Failed(check.expect_error(i, &reason)));
            }
        }
        if let Some(action) = click {
            detail = match outcome.ok_or_else(|| failed("无法确认原生点击结果"))? {
                ClickOutcome::Skipped => "条件未满足，未调用 click()".into(),
                ClickOutcome::Disabled => "目标已禁用，原生 click() 不触发点击事件".into(),
                ClickOutcome::Invoked => format!("已调用原生 click() {} 次", action.times),
            };
        }
        args.into_iter().map(Value::String).collect()
    } else {
        let observations = Observations::load(session, subject, inputs)?;
        for (i, (read, check)) in call.checks.iter().enumerate() {
            observations
                .check(read, check, base)
                .map_err(|reason| StepError::Failed(check.expect_error(i, &reason)))?;
        }
        if call.method == "routeCheck" {
            return Ok((vec![], detail));
        }
        inputs
            .iter()
            .map(|input| observations.argument(input))
            .collect::<Result<Vec<_>, _>>()
            .map_err(StepError::Failed)?
    };
    if values.len() != inputs.len() {
        return Err(failed("排队的 task 数量不符"));
    }
    if values
        .iter()
        .any(|v| v.as_str().is_some_and(|s| s.len() > 1024 * 1024))
    {
        return Err(failed("task 参数超过 1 MiB"));
    }
    Ok((values, detail))
}

#[derive(Default)]
struct Observations {
    locations: HashMap<String, String>,
    fields: Vec<(SnapshotRead, Value)>,
    counters: HashMap<String, Value>,
    data: Option<Value>,
    page: String,
    cookie: bool,
}

impl Observations {
    fn load(
        session: &mut ChromeSession,
        subject: Option<&Subject>,
        inputs: &[TaskInput],
    ) -> Result<Self, StepError> {
        let mut obs = Self::default();
        let mut drain = false;
        for input in inputs {
            let field = match input {
                TaskInput::Data { .. } => {
                    let Some(Subject::Data {
                        value: Some(root), ..
                    }) = subject
                    else {
                        return Err(failed("缺少 JSON 回调值"));
                    };
                    obs.data = Some(root.clone());
                    return Ok(obs);
                }
                TaskInput::Page { .. } => {
                    let Some(Subject::Page(key)) = subject else {
                        return Err(failed("缺少页面属性"));
                    };
                    obs.page = session.read_page(key).map_err(classify)?;
                    return Ok(obs);
                }
                TaskInput::CookiePresent { .. } => {
                    let Some(Subject::Cookie(key)) = subject else {
                        return Err(failed("缺少 Cookie 对象"));
                    };
                    obs.cookie = session.cookie(key).map_err(classify)?.is_some();
                    return Ok(obs);
                }
                TaskInput::Location { field, .. } => Some(field),
                TaskInput::Locations { first, second, .. } => {
                    obs.locations.entry(first.clone()).or_default();
                    Some(second)
                }
                TaskInput::Route { field, .. } => {
                    drain = true;
                    field.as_ref()
                }
                TaskInput::Snapshot { read, field, .. } => {
                    drain |= read.request_slot().is_some();
                    if !obs.fields.iter().any(|(r, _)| r.same_source(read)) {
                        obs.fields.push((read.clone(), Value::Null));
                    }
                    field.as_ref()
                }
                _ => return Err(failed("无效的回调输入")),
            };
            if let Some(key) = field {
                obs.locations.entry(key.clone()).or_default();
            }
        }
        if !drain && obs.locations.len() == 1 && obs.fields.is_empty() {
            for (field, v) in &mut obs.locations {
                *v = session.read_page(field).map_err(classify)?;
            }
            return Ok(obs);
        }
        let mut exprs = vec![if drain {
            "window.__tttNetwork.drain()".to_owned()
        } else {
            "[]".to_owned()
        }];
        exprs.extend(
            obs.locations
                .keys()
                .map(|key| format!("location[{}]", json!(key))),
        );
        for (read, _) in &obs.fields {
            exprs.push(match read {
                SnapshotRead::Request { .. } | SnapshotRead::RequestPlan { .. } => "null".into(),
                SnapshotRead::BodyText { .. } => "document.body.innerText.trim()".into(),
                SnapshotRead::Storage(key) => {
                    format!("window.localStorage.getItem({})", json!(key))
                }
                SnapshotRead::DocumentCount(css) => {
                    format!("document.querySelectorAll({}).length", json!(css))
                }
            });
        }
        let values = session
            .page_eval(&format!("[{}]", exprs.join(",")))
            .map_err(classify)?;
        let mut values = values
            .as_array()
            .filter(|v| v.len() == exprs.len())
            .ok_or_else(|| failed("无法读取页面快照"))?
            .iter();
        session
            .record_hits(values.next().unwrap())
            .map_err(classify)?;
        for v in obs.locations.values_mut() {
            *v = values
                .next()
                .unwrap()
                .as_str()
                .ok_or_else(|| failed("无法读取 location"))?
                .into();
        }
        for ((read, v), raw) in obs.fields.iter_mut().zip(values) {
            *v = match read {
                SnapshotRead::Request { slot, .. } | SnapshotRead::RequestPlan { slot, .. } => {
                    session.bound_value(*slot).map_err(classify)?.clone()
                }
                SnapshotRead::BodyText { .. } if raw.is_string() => raw.clone(),
                SnapshotRead::Storage(_) if raw.is_null() || raw.is_string() => raw.clone(),
                SnapshotRead::DocumentCount(_) if raw.is_u64() => raw.clone(),
                _ => return Err(failed("页面快照类型错误")),
            };
        }
        for input in inputs {
            if let TaskInput::Route {
                slot, name, flag, ..
            } = input
            {
                let value = session.bound_value(*slot).map_err(classify)?;
                let value = if *flag && value.is_boolean() { value.clone() } else {
                    let n = value.as_u64().ok_or_else(|| failed("拦截计数类型无效"))?;
                    if *flag { json!(n != 0) } else { json!(n) }
                };
                obs.counters.insert(name.clone(), value);
            }
        }
        Ok(obs)
    }

    fn value(&self, read: &SnapshotRead) -> Result<Option<Value>, String> {
        let root = &self
            .fields
            .iter()
            .find(|(r, _)| r.same_source(read))
            .ok_or("缺少回调快照")?
            .1;
        match read {
            SnapshotRead::RequestPlan { ops, .. } => Ok(request_values::evaluate(root, ops)?.value),
            SnapshotRead::Request {
                path,
                guarded,
                cast,
                map,
                ..
            } => {
                let project = |item: &Value| -> Result<Option<Value>, String> {
                    let v = if *guarded
                        && (item.is_null()
                            || item == false
                            || item.as_f64() == Some(0.0)
                            || item == "")
                    {
                        Some(item.clone())
                    } else {
                        crate::cdp::callback_path(item, path)?
                    };
                    if !cast {
                        return Ok(v);
                    }
                    Ok(Some(Value::String(match v {
                        None => "undefined".into(),
                        Some(Value::String(s)) => s,
                        Some(v) if v.is_null() || v.is_boolean() || v.is_i64() => v.to_string(),
                        _ => return Err("String 只支持标量请求字段".into()),
                    })))
                };
                if *map {
                    let rows = root.as_array().ok_or("map 需要请求数组")?;
                    if rows.len() > 64 {
                        return Err("map 最多 64 行".into());
                    }
                    Ok(Some(Value::Array(
                        rows.iter()
                            .map(|item| project(item)?.ok_or_else(|| "缺少映射值".to_owned()))
                            .collect::<Result<_, String>>()?,
                    )))
                } else {
                    project(root)
                }
            }
            SnapshotRead::BodyText { length: true } => Ok(Some(json!(root
                .as_str()
                .ok_or("无法读取正文长度")?
                .encode_utf16()
                .count()))),
            _ => Ok(Some(root.clone())),
        }
    }
    fn check(&self, read: &CallbackRead, check: &Call, base: &str) -> Result<(), String> {
        let op = crate::runner_api::assertion_name(&check.args[0]);
        let expected = expand_base(check.args.get(1).map_or("", String::as_str), base);
        let third = check.args.get(2).map(|s| expand_base(s, base));
        let wanted = check
            .expected_scalar
            .clone()
            .unwrap_or_else(|| json!(third.as_ref().unwrap_or(&expected)));
        let undefined = if let CallbackRead::Snapshot(source @ SnapshotRead::RequestPlan { ops, .. }) = read {
            let root = &self.fields.iter().find(|(r, _)| r.same_source(source)).ok_or("缺少回调快照")?.1;
            request_values::evaluate(root, ops)?.undefined
        } else { vec![] };
        let (label, actual) = match read {
            CallbackRead::Path(path) if self.data.is_some() => (
                path.clone(),
                crate::cdp::callback_path(self.data.as_ref().unwrap(), path)?,
            ),
            CallbackRead::Path(path) => {
                let v = if path.is_empty() {
                    &self.page
                } else {
                    self.locations
                        .get(path.trim_start_matches("location."))
                        .ok_or("缺少 location")?
                };
                return if matches!(judge_text(op, &expected, v), Attempt::Done) {
                    Ok(())
                } else if path == "location.pathname" {
                    Err(format!("location.pathname 实际为 {v:?}，期望 {op} {expected:?}"))
                } else {
                    let label = if path.is_empty() { "页面属性" } else { path };
                    Err(format!("{label} 不满足 {op}"))
                };
            }
            CallbackRead::Counter(name) => (name.clone(), self.counters.get(name).cloned()),
            CallbackRead::Snapshot(read) => (read.label(), self.value(read)?),
            _ => return Err("无效的快照断言".into()),
        };
        if matches!(op,"be.gte"|"be.lte") {
            return if actual.as_ref().and_then(Value::as_i64).zip(wanted.as_i64()).is_some_and(|(a,b)|if op=="be.gte"{a>=b}else{a<=b}){Ok(())}else{Err(format!("{label} 不满足 {op} {expected}"))};
        }
        if let ("have.length", Some(Value::String(s))) = (op, &actual) {
            let length = s.encode_utf16().count() as u64;
            return if Some(length) == wanted.as_u64() {
                Ok(())
            } else {
                Err(format!("{label} 长度实际为 {length}，期望 {expected}"))
            };
        }
        if matches!(op, "have.members" | "deep.equal") {
            let items = actual
                .as_ref()
                .and_then(Value::as_array)
                .ok_or("需要请求数组")?;
            let wanted = wanted.as_array().ok_or("需要数组期望值")?;
            return if undefined.is_empty() && request_values::arrays_match(items, wanted, op == "have.members") {
                Ok(())
            } else {
                Err(format!("{label} 不满足 {op}"))
            };
        }
        if let Some(items) = actual.as_ref().and_then(Value::as_array) {
            if matches!(op, "include" | "contain" | "not.include" | "not.contain") {
                let contains = items.iter().enumerate().any(|(i,v)| !undefined.contains(&i) && v == &wanted);
                return if contains != op.starts_with("not.") { Ok(()) }
                    else { Err(format!("{label} 数组成员不满足 {op}")) };
            }
        }
        let result = judge_data(
            &label,
            actual.as_ref(),
            op,
            &expected,
            third.is_some(),
            &wanted,
        );
        if let (CallbackRead::Counter(_), Some(value)) = (read, actual) {
            return result.map_err(|_| format!("{label} 实际为 {value}，期望 {op} {expected}"));
        }
        result
    }

    fn argument(&self, input: &TaskInput) -> Result<Value, String> {
        let location = |key: &Option<String>| {
            key.as_ref()
                .map_or("", |field| self.locations[field].as_str())
        };
        let arg = match input {
            TaskInput::Data { path, prefix } => {
                let value =
                    crate::cdp::callback_path(self.data.as_ref().ok_or("缺少 JSON 回调值")?, path)?
                        .ok_or("任务参数不能为 undefined")?;
                match prefix {
                    None => return Ok(value),
                    Some(p) => match value {
                        Value::String(s) => format!("{p}{s}"),
                        v if v.is_null() || v.is_boolean() || v.is_i64() => format!("{p}{v}"),
                        _ => return Err("任务拼接需要字符串、整数、布尔值或 null".into()),
                    },
                }
            }
            TaskInput::Page { prefix } => format!("{prefix}{}", self.page),
            TaskInput::CookiePresent { prefix } => format!("{prefix}{}", self.cookie),
            TaskInput::Location { prefix, field } => format!("{prefix}{}", self.locations[field]),
            TaskInput::Locations {
                first,
                second,
                prefix,
                separator,
            } => format!(
                "{prefix}{}{separator}{}",
                self.locations[first], self.locations[second]
            ),
            TaskInput::Route {
                name,
                prefix,
                suffix,
                field,
                ..
            } => format!("{prefix}{}{suffix}{}", self.counters[name], location(field)),
            TaskInput::Snapshot {
                read,
                prefix,
                suffix,
                field,
            } => {
                let value = self.value(read)?;
                match read {
                    SnapshotRead::Request { .. } | SnapshotRead::RequestPlan { .. } => format!(
                        "{prefix}{}",
                        value
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| "undefined".into())
                    ),
                    SnapshotRead::Storage(_) => format!(
                        "{prefix}{}{suffix}{}",
                        value != Some(Value::Null),
                        location(field)
                    ),
                    SnapshotRead::DocumentCount(_) => format!("{prefix}{}", value.unwrap()),
                    SnapshotRead::BodyText { length: true } => {
                        format!("{prefix}{}{suffix}{}", location(field), value.unwrap())
                    }
                    SnapshotRead::BodyText { length: false } => {
                        return Err("正文任务仅支持长度".into())
                    }
                }
            }
            _ => return Err("无效的排队任务".into()),
        };
        Ok(Value::String(arg))
    }
}

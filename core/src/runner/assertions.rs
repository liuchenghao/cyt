use super::*;
use crate::spec::{CallbackField, CallbackRead};
use serde_json::Value;

// A should callback retries the entire list against ONE observation per poll.
// then takes just one observation. JSON values and completed exchanges are immutable.
pub(super) fn assert_callback(
    session: &mut ChromeSession,
    subject: Subject,
    call: &Call,
    stop: &AtomicBool,
    base_url: &str,
    budget: Duration,
) -> Result<(), StepError> {
    let budget = if call.method == "then" { Duration::ZERO } else { budget };
    let group = |judge: &mut dyn FnMut(usize, &CallbackRead, &str, &str, Option<&str>) -> Attempt| {
        for (index, (read, check)) in call.checks.iter().enumerate() {
            let name = crate::runner_api::assertion_name(&check.args[0]);
            let expected = expand_base(check.args.get(1).map_or("", String::as_str), base_url);
            let third = check.args.get(2).map(|s| expand_base(s, base_url));
            match judge(index, read, name, &expected, third.as_deref()) {
                Attempt::Done => (),
                Attempt::Retry(e) => return Attempt::Retry(format!("第 {} 条 expect：{e}", index + 1)),
                Attempt::Fail(e) => return Attempt::Fail(format!("第 {} 条 expect：{e}", index + 1)),
            }
        }
        Attempt::Done
    };
    match subject {
        Subject::Element(mut locator) => {
            // Preflight ensures all attribute checks use the same name.
            locator.attr = call.checks.iter().find_map(|(_, check)| {
                matches!(check.args[0].as_str(), "have.attr" | "not.have.attr")
                    .then(|| expand_base(&check.args[1], base_url))
            });
            let element = Subject::Element(locator);
            poll(stop, budget, || session.query_group(&element, &call.checks, &[], None).map_err(classify), |(states, _, _)| {
                if states.len() != call.checks.len() {
                    return Attempt::Fail("整组查询结果数量不符".into());
                }
                group(&mut |index, read, name, expected, third| {
                    let state = &states[index];
                    match read {
                        CallbackRead::Path(path) if path == "length" => judge_dom_value(DomField::Length, state, name, expected),
                        CallbackRead::Dom { field, .. } => judge_element_field(*field, state, name, expected, third),
                        _ => judge(name, expected, third, state),
                    }
                })
            }).map(|_| ())
        }
        Subject::DomValue(locator, field) => {
            let element = Subject::Element(locator);
            poll(stop, budget, || session.query(&element).map_err(classify), |state| {
                group(&mut |_, _, name, expected, _| judge_dom_value(field, state, name, expected))
            }).map(|_| ())
        }
        Subject::Page(key) => {
            poll(stop, budget, || session.read_page(&key).map_err(classify), |value| {
                group(&mut |_, _, name, expected, _| judge_text(name, expected, value))
            }).map(|_| ())
        }
        _ => {
            for (index, (read, check)) in call.checks.iter().enumerate() {
                let CallbackRead::Path(path) = read else { return Err(StepError::Failed("该对象不支持元素回调查询".into())); };
                let selected = if path.is_empty() { subject.clone() } else {
                    subject.callback_property(path).map_err(|error| StepError::Failed(format!("第 {} 条 expect：{error}", index + 1)))?
                };
                assert_should(session, selected, check, stop, base_url, budget).map_err(|err| match err {
                    StepError::Failed(e) => StepError::Failed(format!("第 {} 条 expect：{e}", index + 1)),
                    other => other,
                })?;
            }
            Ok(())
        }
    }
}

pub(super) fn string_array_matches(items: &[Value], name: &str, expected: &str) -> bool {
    let Ok(mut wanted) = serde_json::from_str::<Vec<String>>(expected) else {
        return false;
    };
    let Some(mut actual) = items.iter().map(Value::as_str).collect::<Option<Vec<_>>>() else {
        return false;
    };
    if name == "have.members" {
        actual.sort_unstable();
        wanted.sort_unstable();
    }
    actual == wanted
}

pub(super) fn judge_element_field(
    field: CallbackField,
    state: &QueryState,
    name: &str,
    expected: &str,
    third: Option<&str>,
) -> Attempt {
    match field {
        CallbackField::Elements => judge(name, expected, third, state),
        CallbackField::Length | CallbackField::TextLength => {
            judge_dom_value(DomField::Length, state, name, expected)
        }
        CallbackField::Node | CallbackField::NullableNode => {
            if state.found == name.starts_with("not.") {
                Attempt::Done
            } else {
                Attempt::Retry("节点存在性不符".into())
            }
        }
        CallbackField::Present | CallbackField::Boolean => {
            match state.observed.as_ref().and_then(Value::as_bool) {
                Some(v) => judge_text(name, expected, if v { "true" } else { "false" }),
                None => Attempt::Fail("缺少布尔值".into()),
            }
        }
        CallbackField::Attribute
        | CallbackField::Html
        | CallbackField::Value
        | CallbackField::Display => match (name, state.observed.as_ref().and_then(Value::as_str)) {
            ("exist", Some(_)) | ("be.undefined" | "not.exist", None) => Attempt::Done,
            (_, Some(v)) => judge_text(name, expected, v),
            _ => Attempt::Retry("属性不存在".into()),
        },
        CallbackField::Rows | CallbackField::Strings => {
            let Some(items) = state.observed.as_ref().and_then(Value::as_array) else {
                return Attempt::Fail("未获得集合".into());
            };
            let ok = match name {
                "have.length" => expected.parse::<usize>() == Ok(items.len()),
                "include" | "not.include" => {
                    items.iter().any(|v| v == expected) == (name == "include")
                }
                "deep.equal" | "have.members" => string_array_matches(items, name, expected),
                _ => false,
            };
            if ok {
                Attempt::Done
            } else {
                Attempt::Retry(format!("集合不满足 {name}"))
            }
        }
        CallbackField::NodeList | CallbackField::ValueOrNull | CallbackField::ValueOrEmpty => {
            Attempt::Fail("不支持该元素类型".into())
        }
        CallbackField::Displayed => match state.displayed {
            Some(value) => judge_text(name, expected, if value { "true" } else { "false" }),
            None => Attempt::Fail("未取得 display 状态".into()),
        },
        CallbackField::Text | CallbackField::TrimmedText | CallbackField::NormalizedText
            if name == "have.length.above" =>
        {
            let length = state.collection_text.encode_utf16().count() as i64;
            if expected.parse::<i64>().is_ok_and(|n| length > n) {
                Attempt::Done
            } else {
                Attempt::Retry(format!("文本长度为 {length}，期望超过 {expected}"))
            }
        }
        CallbackField::Text | CallbackField::TrimmedText | CallbackField::NormalizedText => {
            judge_text(name, expected, &state.collection_text)
        }
    }
}

pub(super) fn assert_should(
    session: &mut ChromeSession,
    subject: Subject,
    call: &Call,
    stop: &AtomicBool,
    base_url: &str,
    budget: Duration,
) -> Result<(), StepError> {
    let chainer = call.args[0].as_str();
    let expected = call.args.get(1).map(String::as_str);
    let third = call.args.get(2).map(String::as_str);
    let expected = expand_base(expected.unwrap_or(""), base_url);
    let third = third.map(|value| expand_base(value, base_url));
    let chainer = crate::runner_api::assertion_name(chainer).to_owned();
    if let Subject::DomValue(locator, field) = subject {
        let element = Subject::Element(locator);
        return poll(
            stop, budget,
            || session.query(&element).map_err(classify),
            |state| judge_dom_value(field, state, &chainer, &expected),
        ).map(|_| ());
    }
    if let Subject::Text(actual) = &subject {
        return judge_yielded(&chainer, &expected, actual).map_err(StepError::Failed);
    }
    if let Subject::Exchange(exchange) = &subject {
        return judge_exchange(&chainer, &expected, &exchange.url, exchange.request_body.as_deref().unwrap_or_default())
            .map_err(StepError::Failed);
    }
    if let Subject::Data { path, value } = &subject {
        let wanted = call.expected_scalar.clone().unwrap_or_else(|| json!(third.as_ref().unwrap_or(&expected)));
        return judge_data(path, value.as_ref(), &chainer, &expected, third.is_some(), &wanted)
            .map_err(StepError::Failed);
    }
    if let Subject::Hits(alias) = &subject {
        // `exist` / `not.exist` 表示拦截是否至少命中过一次；`have.length` 用精确命中次数。
        if matches!(chainer.as_str(), "exist" | "not.exist") {
            let want_hit = chainer == "exist";
            let alias = alias.clone();
            return poll(
                stop,
                budget,
                || session.alias_hits(&alias).map_err(classify),
                |count| {
                    let hit = *count > 0;
                    if hit == want_hit {
                        Attempt::Done
                    } else if want_hit {
                        Attempt::Retry("拦截记录还没有命中".into())
                    } else {
                        Attempt::Fail(format!("拦截记录已命中 {count} 次，期望未命中"))
                    }
                },
            )
            .map(|_| ());
        }
        if chainer != "have.length" {
            return Err(StepError::Failed(format!("拦截记录不支持断言 {chainer}")));
        }
        let Ok(wanted) = expected.parse::<i64>() else {
            return Err(StepError::Failed(format!("期望数量不是数字: {expected}")));
        };
        let alias = alias.clone();
        return poll(
            stop,
            budget,
            || session.alias_hits(&alias).map_err(classify),
            |count| {
                if *count == wanted {
                    Attempt::Done
                } else {
                    Attempt::Retry(format!("拦截了 {count} 次，期望 {wanted}"))
                }
            },
        )
        .map(|_| ());
    }
    if let Subject::Cookie(name) = &subject {
        let name = name.clone();
        let chainer = chainer.clone();
        let expected = expected.clone();
        return poll(
            stop,
            budget,
            || session.cookie(&name).map_err(classify),
            |value| judge_cookie(&chainer, &expected, third.as_deref().unwrap_or_default(), value.as_deref()),
        )
        .map(|_| ());
    }
    if let Subject::Page(key) = subject {
        let key = key.clone();
        return poll(
            stop,
            budget,
            || session.read_page(&key).map_err(classify),
            |actual| judge_text(&chainer, &expected, actual),
        )
        .map(|_| ());
    }
    let mut queried = subject.clone();
    if matches!(chainer.as_str(), "have.attr" | "not.have.attr") {
        if let Subject::Element(locator) = &mut queried {
            locator.attr = Some(expected.clone());
        }
    }
    poll(
        stop,
        budget,
        || session.query(&queried).map_err(classify),
        |state| judge(&chainer, &expected, third.as_deref(), state),
    )
    .map(|_| ())
}

// Re-evaluate the locator on retry, never the preceding click/type/set actions.
fn judge_dom_value(field: DomField, state: &QueryState, chainer: &str, expected: &str) -> Attempt {
    if matches!(field, DomField::Length) {
        let Ok(n) = expected.parse::<i64>() else { return Attempt::Fail("期望数量不是整数".into()); };
        let ok = match chainer {
            "eq" => state.length == n,
            "not.eq" => state.length != n,
            "be.lessThan" => state.length < n,
            "be.greaterThan" => state.length > n,
            "be.lte" => state.length <= n,
            "be.gte" => state.length >= n,
            _ => return Attempt::Fail(format!("数量不支持断言 {chainer}")),
        };
        return if ok { Attempt::Done } else { Attempt::Retry(format!("数量是 {}，期望 {chainer} {n}", state.length)) };
    }
    if !state.found { return Attempt::Retry("找不到元素".into()); }
    let actual = match field {
        DomField::Attribute if !state.attr_found => return if matches!(chainer, "not.exist" | "be.undefined") {
            Attempt::Done
        } else { Attempt::Retry("属性不存在".into()) },
        DomField::Attribute => &state.attr,
        DomField::Text => &state.collection_text,
        DomField::Value => &state.value,
        DomField::Length => unreachable!(),
    };
    match chainer {
        "exist" | "not.be.null" => Attempt::Done,
        "not.exist" | "be.undefined" | "be.null" => Attempt::Retry(format!("值存在：「{actual}」")),
        "match" | "not.eq" | "be.empty" | "not.be.empty" => judge_text(chainer, expected, actual),
        _ => match judge_yielded(chainer, expected, actual) {
            Ok(()) => Attempt::Done,
            Err(message) => Attempt::Retry(message),
        },
    }
}

pub(super) fn judge(chainer: &str, expected: &str, third: Option<&str>, state: &QueryState) -> Attempt {
    if chainer == "have.length" {
        let Ok(wanted) = expected.parse::<i64>() else {
            return Attempt::Fail(format!("期望数量不是数字: {expected}"));
        };
        return if state.length == wanted {
            Attempt::Done
        } else {
            Attempt::Retry(format!("数量是 {}，期望 {wanted}", state.length))
        };
    }
    let ok = match chainer {
        "exist" => state.found,
        "not.exist" => !state.found,
        "be.visible" => state.found && state.visible,
        "not.be.visible" | "be.hidden" => state.found && !state.visible,
        "be.disabled" => state.found && state.disabled,
        "be.enabled" => state.found && !state.disabled,
        "be.checked" => state.found && state.checked,
        "not.be.checked" => state.found && !state.checked,
        "be.empty" => state.found && state.empty,
        "not.be.empty" => state.found && !state.empty,
        "contain" | "include" => state.found && state.collection_text.contains(expected),
        "not.contain" | "not.include" => state.found && !state.collection_text.contains(expected),
        "have.text" => state.found && state.collection_text == expected,
        "eq" => state.found && state.text == expected,
        "have.value" => state.found && state.value == expected,
        "not.have.value" => state.found && state.value != expected,
        "not.have.text" => state.found && state.collection_text != expected,
        "have.class" => state.found && has_class(&state.classes, expected),
        "not.have.class" => state.found && !has_class(&state.classes, expected),
        "have.attr" | "not.have.attr" => {
            let matched = state.attr_found && third.is_none_or(|value| state.attr == value);
            state.found && matched == (chainer == "have.attr")
        }
        "match" => match regex::Regex::new(expected) {
            Ok(pattern) => state.found && pattern.is_match(&state.text),
            Err(err) => return Attempt::Fail(format!("正则无效: {err}")),
        },
        _ => return Attempt::Fail(format!("不支持的断言 {chainer}")),
    };
    if ok {
        Attempt::Done
    } else {
        Attempt::Retry(failure_reason(chainer, expected, third.unwrap_or_default(), state))
    }
}

pub(super) fn judge_cookie(chainer: &str, expected: &str, third: &str, actual: Option<&str>) -> Attempt {
    let ok = match chainer {
        "exist" => actual.is_some(),
        "be.null" | "not.exist" => actual.is_none(),
        "eq" | "have.text" => actual == Some(expected),
        "contain" | "include" => actual.unwrap_or("").contains(expected),
        "have.property" if expected == "value" => actual == Some(third),
        _ => return Attempt::Fail(format!("这个值不支持断言 {chainer}")),
    };
    if ok {
        Attempt::Done
    } else {
        Attempt::Retry(match actual {
            Some(value) => format!("cookie 是「{value}」"),
            None => "cookie 不存在".into(),
        })
    }
}

pub(super) fn judge_yielded(chainer: &str, expected: &str, actual: &str) -> Result<(), String> {
    match chainer {
        "be.lessThan" | "be.greaterThan" => {
            let Some(number) = leading_int(actual) else {
                return Err(format!("文本「{actual}」不是数字"));
            };
            let Ok(bound) = expected.parse::<i64>() else {
                return Err(format!("期望不是数字: {expected}"));
            };
            let ok = if chainer == "be.lessThan" {
                number < bound
            } else {
                number > bound
            };
            if ok {
                Ok(())
            } else {
                Err(format!("读到 {number}，不满足 {chainer} {bound}"))
            }
        }
        "eq" | "have.text" => {
            if actual == expected {
                Ok(())
            } else {
                Err(format!("实际是「{actual}」，期望「{expected}」"))
            }
        }
        "contain" | "include" => {
            if actual.contains(expected) {
                Ok(())
            } else {
                Err(format!("实际是「{actual}」，不包含「{expected}」"))
            }
        }
        "not.contain" | "not.include" => {
            if actual.contains(expected) {
                Err(format!("实际是「{actual}」，仍包含「{expected}」"))
            } else {
                Ok(())
            }
        }
        "not.be.null" => {
            if actual.is_empty() {
                Err("值是空的".into())
            } else {
                Ok(())
            }
        }
        "be.null" => {
            if actual.is_empty() {
                Ok(())
            } else {
                Err(format!("值是「{actual}」"))
            }
        }
        _ => Err(format!("这个值不支持断言 {chainer}")),
    }
}

pub(super) fn leading_int(text: &str) -> Option<i64> {
    let trimmed = text.trim();
    let (sign, rest) = match trimmed.strip_prefix('-') {
        Some(rest) => (-1, rest),
        None => (1, trimmed),
    };
    let digits: String = rest.chars().take_while(|ch| ch.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<i64>().ok().map(|number| number * sign)
}

pub(super) fn judge_exchange(chainer: &str, expected: &str, url: &str, body: &str) -> Result<(), String> {
    let ok = match chainer {
        "contain" | "include" => url.contains(expected),
        "not.contain" | "not.include" => !url.contains(expected),
        "have.property" => serde_json::from_str::<Value>(body).map_err(|_| "请求体不是可读 JSON")?.get(expected).is_some(),
        _ => return Err(format!("这次请求不支持断言 {chainer}")),
    };
    if ok { Ok(()) } else { Err(format!("网络请求不满足 {chainer}")) }
}

pub(super) fn judge_data(path: &str, actual: Option<&Value>, chainer: &str, expected: &str, has_third: bool, wanted: &Value) -> Result<(), String> {
    let Some(value) = actual else {
        return match chainer {
            "be.undefined" | "not.exist" => Ok(()),
            _ => Err(format!("属性 {path} 不存在")),
        };
    };
    let ok = match chainer {
        "exist" | "not.be.null" => !value.is_null(),
        "be.null" | "not.exist" => value.is_null(),
        "be.undefined" => false,
        "eq" => value == wanted,
        "not.eq" => value != wanted,
        "have.property" => value.get(expected).is_some_and(|v| !has_third || v == wanted),
        "have.length" => value.as_array().is_some_and(|v| Some(v.len() as u64) == wanted.as_u64()),
        "be.lessThan" | "be.greaterThan" => value.as_f64().zip(wanted.as_f64()).is_some_and(|(n, bound)| {
            if chainer == "be.lessThan" { n < bound } else { n > bound }
        }),
        "include" | "contain" | "not.include" | "not.contain" => value.as_str().is_some_and(|s| {
            s.contains(expected) != chainer.starts_with("not.")
        }),
        _ => return Err(format!("数据不支持断言 {chainer}")),
    };
    if ok { return Ok(()); }
    // Do not expose response data, query strings or credentials in the report.
    if path == "response.statusCode" {
        return Err(format!("response.statusCode 实际为 {value}，期望 {chainer} {expected}"));
    }
    Err(format!("属性 {path} 不满足 {chainer}"))
}

pub(super) fn judge_text(chainer: &str, expected: &str, actual: &str) -> Attempt {
    let ok = match chainer {
        "eq" | "have.text" => actual == expected,
        "not.eq" => actual != expected,
        "be.empty" => actual.is_empty(),
        "not.be.empty" => !actual.is_empty(),
        "contain" | "include" => actual.contains(expected),
        "not.contain" | "not.include" => !actual.contains(expected),
        "match" => match regex::Regex::new(expected) {
            Ok(pattern) => pattern.is_match(actual),
            Err(err) => return Attempt::Fail(format!("正则无效: {err}")),
        },
        _ => return Attempt::Fail(format!("这个值不支持断言 {chainer}")),
    };
    if ok {
        Attempt::Done
    } else {
        Attempt::Retry(format!("实际是「{actual}」，期望 {chainer} 「{expected}」"))
    }
}

pub(super) fn has_class(classes: &str, expected: &str) -> bool {
    classes.split_whitespace().any(|item| item == expected)
}

pub(super) fn failure_reason(chainer: &str, expected: &str, third: &str, state: &QueryState) -> String {
    if !state.found && chainer != "not.exist" {
        return "找不到元素".into();
    }
    match chainer {
        "be.visible" => "元素不可见".into(),
        "not.be.visible" | "be.hidden" => "元素仍可见".into(),
        "exist" => "找不到元素".into(),
        "not.exist" => "元素仍然存在".into(),
        "be.disabled" => "元素没有禁用".into(),
        "be.enabled" => "元素被禁用".into(),
        "be.checked" => "元素没有勾选".into(),
        "not.be.checked" => "元素仍然勾选".into(),
        "be.empty" => format!("内容是「{}」", state.text),
        "not.be.empty" => "元素是空的".into(),
        "contain" | "include" => format!("文本是「{}」，不包含「{expected}」", state.collection_text),
        "not.contain" | "not.include" => format!("文本是「{}」，仍包含「{expected}」", state.collection_text),
        "have.text" => format!("文本是「{}」，期望「{expected}」", state.collection_text),
        "eq" => format!("文本是「{}」，期望「{expected}」", state.text),
        "have.value" => format!("值是「{}」，期望「{expected}」", state.value),
        "not.have.value" => format!("值仍为「{expected}」"),
        "not.have.text" => format!("文本仍为「{expected}」"),
        "have.class" => format!("类名是「{}」，没有「{expected}」", state.classes),
        "not.have.class" => format!("类名是「{}」，仍有「{expected}」", state.classes),
        "have.attr" if !state.attr_found => format!("没有属性「{expected}」"),
        "have.attr" => format!("属性 {expected} 是「{}」，期望「{third}」", state.attr),
        "not.have.attr" => format!("属性 {expected} 仍存在，值为「{}」", state.attr),
        "match" => format!("文本是「{}」，不匹配「{expected}」", state.text),
        _ => format!("断言失败: {chainer}"),
    }
}

pub(super) enum Attempt {
    Done,
    Retry(String),
    Fail(String),
}


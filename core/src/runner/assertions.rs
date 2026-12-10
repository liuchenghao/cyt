use super::*;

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
    if matches!(chainer, "be.visible" | "exist" | "not.exist" | "be.null" | "not.be.null" | "be.disabled" | "be.enabled" | "be.checked" | "not.be.checked" | "be.empty" | "not.be.empty")
        && expected.is_some()
    {
        return Err(StepError::Failed("这个断言不接受第二个参数".into()));
    }
    if matches!(
        chainer,
        "contain" | "include" | "not.contain" | "not.include" | "have.text" | "have.value" | "eq" | "match"
            | "have.class" | "not.have.class" | "be.lessThan" | "be.greaterThan"
    ) && expected.is_none()
    {
        return Err(StepError::Failed("缺少期望值".into()));
    }
    if chainer == "have.length" && expected.is_none() {
        return Err(StepError::Failed("缺少期望数量".into()));
    }
    if chainer == "have.attr" && expected.is_none() {
        return Err(StepError::Failed("缺少属性名".into()));
    }
    let expected = expand_base(expected.unwrap_or(""), base_url);
    let third = expand_base(third.unwrap_or(""), base_url);
    // `contain.text` / `not.contain.text` / `include.text` / `not.include.text`
    // 是 `contain` 等的文本变体，断言语义完全一致，这里归一化成基础形式。
    let chainer = match chainer.strip_suffix(".text") {
        Some(base) if matches!(base, "contain" | "not.contain" | "include" | "not.include") => {
            base.to_string()
        }
        _ => chainer.to_string(),
    };
    if let Subject::Text(actual) = &subject {
        return judge_yielded(&chainer, &expected, actual).map_err(StepError::Failed);
    }
    if let Subject::Exchange { url, body } = &subject {
        return judge_exchange(&chainer, &expected, url, body).map_err(StepError::Failed);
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
            |value| judge_cookie(&chainer, &expected, &third, value.as_deref()),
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
    if chainer == "have.attr" {
        if let Subject::Element(locator) = &mut queried {
            locator.attr = Some(expected.clone());
        }
    }
    poll(
        stop,
        budget,
        || session.query(&queried).map_err(classify),
        |state| judge(&chainer, &expected, &third, state),
    )
    .map(|_| ())
}

pub(super) fn judge(chainer: &str, expected: &str, third: &str, state: &QueryState) -> Attempt {
    if let Some(reason) = &state.reason {
        return Attempt::Fail(reason.clone());
    }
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
        "be.disabled" => state.found && state.disabled,
        "be.enabled" => state.found && !state.disabled,
        "be.checked" => state.found && state.checked,
        "not.be.checked" => state.found && !state.checked,
        "be.empty" => state.found && state.empty,
        "not.be.empty" => state.found && !state.empty,
        "contain" | "include" => state.found && state.text.contains(expected),
        "not.contain" | "not.include" => state.found && !state.text.contains(expected),
        "have.text" | "eq" => state.found && state.text == expected,
        "have.value" => state.found && state.value == expected,
        "have.class" => state.found && has_class(&state.classes, expected),
        "not.have.class" => state.found && !has_class(&state.classes, expected),
        "have.attr" => {
            state.found
                && state.attr_found
                && (third.is_empty() || state.attr == third)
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
        Attempt::Retry(failure_reason(chainer, expected, third, state))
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
    match chainer {
        "contain" | "include" => {
            if url.contains(expected) {
                Ok(())
            } else {
                Err(format!("地址是「{url}」，不包含「{expected}」"))
            }
        }
        "not.contain" | "not.include" => {
            if url.contains(expected) {
                Err(format!("地址是「{url}」，仍包含「{expected}」"))
            } else {
                Ok(())
            }
        }
        "have.property" => {
            let value = serde_json::from_str::<serde_json::Value>(body)
                .map_err(|_| format!("请求体不是 JSON：{body}"))?;
            if value.get(expected).is_some() {
                Ok(())
            } else {
                Err(format!("请求体没有「{expected}」"))
            }
        }
        _ => Err(format!("这次请求不支持断言 {chainer}")),
    }
}

pub(super) fn judge_text(chainer: &str, expected: &str, actual: &str) -> Attempt {
    let ok = match chainer {
        "eq" | "have.text" => actual == expected,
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

pub(super) fn accept_present(state: &QueryState) -> Attempt {
    if let Some(reason) = &state.reason {
        return Attempt::Fail(reason.clone());
    }
    if state.found {
        Attempt::Done
    } else {
        Attempt::Retry("找不到元素".into())
    }
}

pub(super) fn accept_visible(state: &QueryState) -> Attempt {
    if let Some(reason) = &state.reason {
        return Attempt::Fail(reason.clone());
    }
    if state.found && state.visible {
        Attempt::Done
    } else if state.found {
        Attempt::Retry("元素不可见".into())
    } else {
        Attempt::Retry("找不到元素".into())
    }
}

pub(super) fn failure_reason(chainer: &str, expected: &str, third: &str, state: &QueryState) -> String {
    if !state.found && chainer != "not.exist" {
        return "找不到元素".into();
    }
    match chainer {
        "be.visible" => "元素不可见".into(),
        "exist" => "找不到元素".into(),
        "not.exist" => "元素仍然存在".into(),
        "be.disabled" => "元素没有禁用".into(),
        "be.enabled" => "元素被禁用".into(),
        "be.checked" => "元素没有勾选".into(),
        "not.be.checked" => "元素仍然勾选".into(),
        "be.empty" => format!("内容是「{}」", state.text),
        "not.be.empty" => "元素是空的".into(),
        "contain" | "include" => format!("文本是「{}」，不包含「{expected}」", state.text),
        "not.contain" | "not.include" => format!("文本是「{}」，仍包含「{expected}」", state.text),
        "have.text" | "eq" => format!("文本是「{}」，期望「{expected}」", state.text),
        "have.value" => format!("值是「{}」，期望「{expected}」", state.value),
        "have.class" => format!("类名是「{}」，没有「{expected}」", state.classes),
        "not.have.class" => format!("类名是「{}」，仍有「{expected}」", state.classes),
        "have.attr" if !state.attr_found => format!("没有属性「{expected}」"),
        "have.attr" => format!("属性 {expected} 是「{}」，期望「{third}」", state.attr),
        "match" => format!("文本是「{}」，不匹配「{expected}」", state.text),
        _ => format!("断言失败: {chainer}"),
    }
}

pub(super) enum Attempt {
    Done,
    Retry(String),
    Fail(String),
}


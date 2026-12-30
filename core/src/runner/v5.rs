//! Evaluate one bounded plan against one observation, validate every active
//! assertion, then hand prepared arguments to normal task command boundaries.
use super::*;
use serde_json::Value;
pub(super) fn prepare(
    session: &mut ChromeSession,
    subject: &mut Option<Subject>,
    call: &Call,
    program: &Value,
) -> Result<Vec<Value>, StepError> {
    session.flush_bindings().map_err(classify)?;
    let mut captured = serde_json::Map::new();
    for binding in program["bindings"]
        .as_array()
        .ok_or_else(|| StepError::Failed("V5 缺少绑定".into()))?
    {
        let slot = binding["slot"]
            .as_u64()
            .ok_or_else(|| StepError::Failed("V5 绑定无效".into()))? as usize;
        let mut v = session.bound_value(slot).map_err(classify)?.clone();
        if binding["flag"] == true && !v.is_boolean() {
            v = json!(v.as_u64().unwrap_or(0) != 0)
        }
        captured.insert(binding["name"].as_str().unwrap_or("").into(), v);
    }
    let output = session
        .v5_plan(program, subject.as_ref(), &Value::Object(captured))
        .map_err(classify)?;
    if let Some(error) = output["error"].as_str() {
        return Err(StepError::Failed(error.into()));
    }
    let checks = output["checks"]
        .as_array()
        .ok_or_else(|| StepError::Failed("V5 缺少断言结果".into()))?;
    for (index, check) in checks.iter().enumerate() {
        let op = crate::runner_api::assertion_name(check["name"].as_str().unwrap_or(""));
        let actual = if check["actual"]["defined"] == true {
            Some(check["actual"]["value"].clone())
        } else {
            None
        };
        let expected = if check["expected"]["defined"] == true {
            Some(check["expected"]["value"].clone())
        } else {
            None
        };
        let wanted = expected.clone().unwrap_or(Value::Null);
        let text = wanted
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| wanted.to_string());
        let result = match (op, actual.as_ref()) {
            (
                "exist" | "not.exist" | "be.null" | "not.be.null" | "be.undefined"
                | "not.be.undefined" | "be.true" | "be.false",
                _,
            ) => {
                let defined = check["actual"]["defined"] == true;
                let node = check["actual"]["node"] == true;
                let pass = match op {
                    "exist" => defined && (node || actual != Some(Value::Null)),
                    "not.exist" => !defined || (!node && actual == Some(Value::Null)),
                    "be.null" => defined && !node && actual == Some(Value::Null),
                    "not.be.null" => !defined || node || actual != Some(Value::Null),
                    "be.undefined" => !defined,
                    "not.be.undefined" => defined,
                    "be.true" => actual == Some(json!(true)),
                    _ => actual == Some(json!(false)),
                };
                if pass {
                    Ok(())
                } else {
                    Err(format!("读取不满足 {op}"))
                }
            }
            ("eq" | "not.eq", _) if !check["expected"].is_null() => {
                if (check["strictEqual"] == true) == (op == "eq") {
                    Ok(())
                } else {
                    Err(format!(
                        "实际为 {}，期望 {op} {text}",
                        actual.as_ref().map_or("undefined".into(), Value::to_string)
                    ))
                }
            }
            ("deep.equal", _) => {
                if actual == expected
                    && check["actual"]["missing"] == check["expected"]["missing"]
                    && check["actual"]["node"] != true
                    && check["expected"]["node"] != true
                {
                    Ok(())
                } else {
                    Err("数组或对象不满足 deep.equal".into())
                }
            }
            ("have.members", Some(Value::Array(items))) => {
                if check["actual"]["missing"]
                    .as_array()
                    .is_some_and(Vec::is_empty)
                    && check["expected"]["missing"]
                        .as_array()
                        .is_some_and(Vec::is_empty)
                    && wanted.as_array().is_some_and(|a| {
                        items
                            .iter()
                            .chain(a)
                            .all(|v| !v.is_array() && !v.is_object())
                            && super::snapshots::arrays_match(items, a, true)
                    })
                {
                    Ok(())
                } else {
                    Err("数组成员不满足 have.members".into())
                }
            }
            ("include" | "contain" | "not.include" | "not.contain", Some(Value::Array(_))) => {
                if (check["arrayIncludes"] == true) != op.starts_with("not.") {
                    Ok(())
                } else {
                    Err(format!("数组成员不满足 {op}"))
                }
            }
            ("have.length" | "have.length.above", Some(v)) if v.is_array() || v.is_string() => {
                let n = v
                    .as_array()
                    .map(Vec::len)
                    .unwrap_or_else(|| v.as_str().unwrap().encode_utf16().count())
                    as u64;
                let pass =
                    wanted
                        .as_u64()
                        .is_some_and(|w| if op == "have.length" { n == w } else { n > w });
                if pass {
                    Ok(())
                } else {
                    Err(format!("长度实际为 {n}，期望 {op} {text}"))
                }
            }
            (
                "be.gt" | "be.greaterThan" | "be.gte" | "be.lt" | "be.lessThan" | "be.lte",
                Some(Value::Number(n)),
            ) => {
                let pass = n
                    .as_f64()
                    .zip(wanted.as_f64())
                    .is_some_and(|(a, b)| match op {
                        "be.gt" | "be.greaterThan" => a > b,
                        "be.gte" => a >= b,
                        "be.lt" | "be.lessThan" => a < b,
                        _ => a <= b,
                    });
                if pass {
                    Ok(())
                } else {
                    Err(format!("实际为 {n}，期望 {op} {text}"))
                }
            }
            _ => judge_data("V5 读取", actual.as_ref(), op, &text, false, &wanted),
        };
        let result = result.and_then(|()| if check["passed"] == true { Ok(()) } else { Err("断言类型或结构不受支持".into()) });
        if let Err(reason) = result {
            let line = check["line"]
                .as_u64()
                .unwrap_or(call.line.unwrap_or(1) as u64);
            return Err(StepError::Failed(format!(
                "第 {line} 行：第 {} 条 expect：{reason}",
                index + 1
            )));
        }
    }
    let mut args = vec![];
    for arg in output["tasks"]
        .as_array()
        .ok_or_else(|| StepError::Failed("V5 缺少任务结果".into()))?
    {
        if arg["defined"] != true {
            return Err(StepError::Failed("V5 task 参数不能为 undefined".into()));
        }
        if arg["node"] == true || arg["missing"].as_array().is_none_or(|m| !m.is_empty()) {
            return Err(StepError::Failed("V5 task 参数必须是完整 JSON".into()));
        }
        args.push(arg["value"].clone())
    }
    if let Some(updates)=output["updates"].as_object(){
        for binding in program["bindings"].as_array().unwrap(){if binding["writable"]==true{if let Some(value)=updates.get(binding["name"].as_str().unwrap()){session.init_plan_value(binding["slot"].as_u64().unwrap() as usize,value.clone())}}}
    }
    if output["returned"] == true {
        if !output["reference"].is_null(){*subject=Some(Subject::PlanReference(output["reference"].clone()));return Ok(args)}
        if output["result"]["node"] == true
            || output["result"]["missing"]
                .as_array()
                .is_some_and(|m| !m.is_empty())
        {
            return Err(StepError::Failed(
                "V5 同步返回值须为完整 JSON 或 undefined".into(),
            ));
        }
        *subject = Some(Subject::Data {
            path: "V5 return".into(),
            value: if output["result"]["defined"] == true {
                Some(output["result"]["value"].clone())
            } else {
                None
            },
        })
    }
    Ok(args)
}

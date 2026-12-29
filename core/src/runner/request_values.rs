//! Execute deserialized read operations against the captured JSON value.
use crate::spec::{RequestColumn, RequestOp};
use serde_json::{Map, Value};

fn truthy(value: &Value) -> bool {
    !value.is_null() && value != false && value != "" && value.as_f64() != Some(0.0)
}

fn read(
    root: Option<&Value>,
    path: &str,
    guarded: bool,
    cast: bool,
) -> Result<Option<Value>, String> {
    let value = match root {
        None if path.is_empty() => None,
        None => return Err("请求读取中间字段为 undefined".into()),
        Some(v) if guarded && !truthy(v) => Some(v.clone()),
        Some(v) => crate::cdp::callback_path(v, path)?,
    };
    if !cast {
        return Ok(value);
    }
    Ok(Some(Value::String(match value {
        None => "undefined".into(),
        Some(Value::String(s)) => s,
        Some(v) if v.is_null() || v.is_boolean() || v.is_i64() => v.to_string(),
        _ => return Err("String 仅支持标量请求字段".into()),
    })))
}

#[derive(Clone)]
enum Observed {
    Scalar(Option<Value>),
    Array(Vec<Option<Value>>),
}

impl Observed {
    fn from(value: Option<Value>) -> Self {
        match value {
            Some(Value::Array(items)) => Self::Array(items.into_iter().map(Some).collect()),
            value => Self::Scalar(value),
        }
    }
    fn json(&self) -> Option<Value> {
        match self {
            Self::Scalar(v) => v.clone(),
            Self::Array(items) => Some(Value::Array(
                items
                    .iter()
                    .map(|v| v.clone().unwrap_or(Value::Null))
                    .collect(),
            )),
        }
    }
    fn read(&self, path: &str, guarded: bool, cast: bool) -> Result<Option<Value>, String> {
        match self {
            Self::Scalar(v) => read(v.as_ref(), path, guarded, cast),
            Self::Array(items) => {
                let (head, tail) = path.split_once('.').unwrap_or((path, ""));
                if let Ok(i) = head.parse::<usize>() {
                    read(items.get(i).and_then(Option::as_ref), tail, false, cast)
                } else {
                    read(self.json().as_ref(), path, guarded, cast)
                }
            }
        }
    }
}

pub(super) struct RequestResult {
    pub value: Option<Value>,
    pub undefined: Vec<usize>,
}

pub(super) fn evaluate(root: &Value, ops: &[RequestOp]) -> Result<RequestResult, String> {
    let mut value = Observed::from(Some(root.clone()));
    for op in ops {
        value = match op {
            RequestOp::Read {
                path,
                guarded,
                cast,
            } => Observed::from(value.read(path, *guarded, *cast)?),
            RequestOp::Last | RequestOp::Map(_) | RequestOp::Filter { .. } => {
                let Observed::Array(items) = &value else {
                    return Err("请求集合运算需要数组".into());
                };
                if items.len() > 64 {
                    return Err("请求数组最多 64 项".into());
                }
                match op {
                    RequestOp::Last => Observed::from(items.last().cloned().flatten()),
                    RequestOp::Map(cols) => Observed::Array(
                        items
                            .iter()
                            .map(|item| {
                                let column = |col: &RequestColumn| {
                                    read(item.as_ref(), &col.path, col.guarded, col.cast)
                                };
                                if let [col] = cols.as_slice() {
                                    if col.key.is_none() {
                                        return column(col);
                                    }
                                }
                                let mut object = Map::new();
                                for col in cols {
                                    if let Some(value) = column(col)? {
                                        object.insert(
                                            col.key.clone().ok_or("对象映射缺少字段名")?,
                                            value,
                                        );
                                    }
                                }
                                Ok(Some(Value::Object(object)))
                            })
                            .collect::<Result<Vec<_>, String>>()?,
                    ),
                    RequestOp::Filter {
                        path,
                        expected,
                        negative,
                        nullish,
                    } => {
                        let mut matches = vec![];
                        for item in items {
                            let actual = read(item.as_ref(), path, false, false)?;
                            let equal = if *nullish {
                                actual.as_ref().is_none_or(Value::is_null)
                            } else {
                                actual.as_ref() == Some(expected)
                            };
                            if equal != *negative {
                                matches.push(item.clone());
                            }
                        }
                        Observed::Array(matches)
                    }
                    _ => unreachable!(),
                }
            }
        };
        if value
            .json()
            .as_ref()
            .is_some_and(|v| v.to_string().len() > 1024 * 1024)
        {
            return Err("请求读取结果超过 1 MiB".into());
        }
    }
    let undefined = match &value {
        Observed::Array(items) => items
            .iter()
            .enumerate()
            .filter_map(|(i, v)| v.is_none().then_some(i))
            .collect(),
        _ => vec![],
    };
    Ok(RequestResult {
        value: value.json(),
        undefined,
    })
}

pub(in crate::runner) fn arrays_match(actual: &[Value], wanted: &[Value], unordered: bool) -> bool {
    if !unordered {
        return actual == wanted;
    }
    if actual.len() != wanted.len() {
        return false;
    }
    let mut used = vec![false; wanted.len()];
    actual.iter().all(|item| {
        match wanted
            .iter()
            .enumerate()
            .position(|(i, v)| !used[i] && v == item)
        {
            Some(i) => {
                used[i] = true;
                true
            }
            None => false,
        }
    })
}

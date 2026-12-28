//! Local intercept variables follow request starts, not the alias response queue.
use super::*;

const LIMIT: usize = 1024 * 1024;

fn query(url: Option<&str>) -> Result<Value, &'static str> {
    let url = url
        .filter(|s| s.len() <= LIMIT)
        .ok_or("无法采集请求地址或地址超过 1 MiB")?;
    let parsed = url::Url::parse(url).map_err(|_| "请求地址格式错误")?;
    let mut fields = serde_json::Map::new();
    for (key, value) in parsed.query_pairs() {
        let item = Value::String(value.into_owned());
        let field = fields.entry(key.into_owned()).or_insert(Value::Null);
        match field {
            Value::Null => *field = item,
            Value::Array(items) => items.push(item),
            _ => *field = Value::Array(vec![field.take(), item]),
        }
    }
    Ok(Value::Object(fields))
}

impl Route {
    pub(super) fn started(&mut self, url: Option<&str>, body: Option<&str>) {
        self.hits += 1;
        // Preserve the first error: a subsequent hit must not hide missing evidence.
        if self.captured.is_ok() {
            if let Err(error) = self.capture(url, body) {
                self.captured = Err(error);
            }
        }
    }

    fn capture(&mut self, url: Option<&str>, body: Option<&str>) -> Result<(), &'static str> {
        let Some(RouteBinding::Capture { source, filter, .. }) = &self.binding else {
            return Ok(());
        };
        let fields = if *source == CaptureSource::Query || filter.is_some() {
            query(url)?
        } else {
            Value::Null
        };
        if let Some(filter) = filter {
            let equal = match fields.get(&filter.key) {
                Some(Value::String(s)) => *s == filter.value,
                Some(Value::Array(items)) if filter.cast => {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(",")
                        == filter.value
                }
                _ => false,
            };
            if equal == filter.negative {
                return Ok(());
            }
        }
        let value = match source {
            CaptureSource::Query => fields,
            CaptureSource::Body => {
                let raw = body
                    .filter(|s| s.len() <= LIMIT)
                    .ok_or("无法同步采集请求体（格式不支持或超过 1 MiB）")?;
                serde_json::from_str(raw).unwrap_or_else(|_| json!(raw))
            }
        };
        let size = value.to_string().len();
        if matches!(
            self.binding,
            Some(RouteBinding::Capture { history: true, .. })
        ) {
            let Ok(Value::Array(items)) = &mut self.captured else {
                return Err("请求历史初始化失败");
            };
            if items.len() >= 64 {
                return Err("请求采集历史超过 64 条");
            }
            self.capture_bytes += size + usize::from(!items.is_empty());
            if self.capture_bytes > LIMIT {
                return Err("请求采集历史超过 1 MiB");
            }
            items.push(value);
        } else {
            if size > LIMIT {
                return Err("请求采集结果超过 1 MiB");
            }
            self.captured = Ok(value);
        }
        Ok(())
    }
}

impl ChromeSession {
    pub(crate) fn capture_snapshot(&mut self, slot: usize) -> Result<Value, String> {
        self.absorb_hits()?;
        let route = self.routes.iter().rev().find(|route| {
            matches!(route.binding, Some(RouteBinding::Capture {slot: id, ..}) if id == slot)
        }).ok_or("采集变量没有对应的拦截")?;
        route.captured.clone().map_err(str::to_owned)
    }
}

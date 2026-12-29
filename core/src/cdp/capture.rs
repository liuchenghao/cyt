//! Local intercept variables follow request starts, not the alias response queue.
use super::*;

const LIMIT: usize = 1024 * 1024;

pub(super) fn query(url: Option<&str>) -> Result<Value, &'static str> {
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

impl QueryFilter {
    pub(super) fn matches(&self, fields: &Value) -> bool {
        let equal = match fields.get(&self.key) {
            Some(Value::String(s)) => *s == self.value,
            Some(Value::Array(items)) if self.cast => {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(",")
                    == self.value
            }
            None if self.cast => self.value == "undefined",
            _ => false,
        };
        equal != self.negative
    }
}

pub(super) struct Capture {
    binding: RouteBinding,
    captured: Result<Value, &'static str>,
    capture_bytes: usize,
}

impl Route {
    pub(super) fn started(&mut self, url: Option<&str>, body: Option<&str>) {
        self.hits += 1;
        let fields = if self.bindings.iter().any(Capture::needs_url) {
            query(url)
        } else {
            Ok(Value::Null)
        };
        for capture in &mut self.bindings {
            if capture.captured.is_ok() {
                if let Err(error) = capture.capture(fields.as_ref().map_err(|e| *e), body) {
                    capture.captured = Err(error);
                }
            }
        }
    }
}

impl Capture {
    pub(super) fn new(binding: &RouteBinding) -> Self {
        let value = if binding.history {
            json!([])
        } else if binding.source == CaptureSource::Counter {
            json!(0)
        } else {
            Value::Null
        };
        Self {
            binding: binding.clone(),
            captured: Ok(value),
            capture_bytes: 2,
        }
    }
    pub(super) fn needs_url(&self) -> bool {
        self.binding.source == CaptureSource::Query || self.binding.filter.is_some()
    }
    pub(super) fn needs_body(&self) -> bool {
        self.binding.source == CaptureSource::Body
    }

    fn capture(
        &mut self,
        fields: Result<&Value, &'static str>,
        body: Option<&str>,
    ) -> Result<(), &'static str> {
        if let Some(filter) = &self.binding.filter {
            if !filter.matches(fields?) {
                return Ok(());
            }
        }
        let value = match self.binding.source {
            CaptureSource::Counter => {
                let count = self
                    .captured
                    .as_ref()
                    .ok()
                    .and_then(Value::as_u64)
                    .ok_or("拦截计数读取失败")?;
                self.captured = Ok(json!(count + 1));
                return Ok(());
            }
            CaptureSource::Query => fields?.clone(),
            CaptureSource::Body => {
                let raw = body
                    .filter(|s| s.len() <= LIMIT)
                    .ok_or("无法同步采集请求体（格式不支持或超过 1 MiB）")?;
                serde_json::from_str(raw).unwrap_or_else(|_| json!(raw))
            }
        };
        let size = value.to_string().len();
        if self.binding.history {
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
        self.bound_value(slot).cloned()
    }

    pub(super) fn bound_value(&self, slot: usize) -> Result<&Value, String> {
        let capture = self
            .routes
            .iter()
            .rev()
            .flat_map(|route| &route.bindings)
            .find(|c| c.binding.slot == slot)
            .ok_or("变量没有对应的拦截")?;
        capture
            .captured
            .as_ref()
            .map_err(|reason| reason.to_string())
    }
}

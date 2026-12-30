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
            || matches!(&self.binding.source, CaptureSource::Projection(columns)
                if columns.iter().any(|column| column.path == "query" || column.path.starts_with("query.")))
    }
    pub(super) fn needs_body(&self) -> bool {
        self.binding.source == CaptureSource::Body
            || matches!(&self.binding.source, CaptureSource::Projection(columns)
                if columns.iter().any(|column| column.path == "body" || column.path.starts_with("body.")))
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
        let value = match &self.binding.source {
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
                request_body(body)?
            }
            CaptureSource::Projection(columns) => {
                let mut root = serde_json::Map::new();
                if self.needs_url() {
                    root.insert("query".into(), fields?.clone());
                }
                if self.needs_body() {
                    root.insert("body".into(), request_body(body)?);
                }
                let root = Value::Object(root);
                let mut object = serde_json::Map::new();
                for column in columns {
                    let mut value = callback_path(&root, &column.path)
                        .map_err(|_| "请求采集路径的中间字段不存在或为 null")?;
                    if column.empty_fallback && value.as_ref().is_none_or(|v|match v{Value::Null=>true,Value::Bool(v)=>!*v,Value::Number(n)=>n.as_f64()==Some(0.),Value::String(s)=>s.is_empty(),_=>false}) { value=Some(json!("")); }
                    if column.cast {
                        value = Some(Value::String(match value {
                            None => "undefined".into(),
                            Some(Value::String(text)) => text,
                            Some(value) if value.is_null() || value.is_boolean() => value.to_string(),
                            Some(Value::Number(number)) => {
                                let number = number.as_f64()
                                    .filter(|number| number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0)
                                    .ok_or("String 请求采集只支持安全整数")?;
                                if number == 0.0 { "0".into() } else { format!("{number:.0}") }
                            }
                            _ => return Err("String 请求采集只支持字符串、安全整数、布尔值或 null"),
                        }));
                    }
                    if let Some(key) = &column.key {
                        if let Some(value) = value {
                            object.insert(key.clone(), value);
                        }
                    } else {
                        return self.append(value.ok_or("请求历史标量不能为 undefined")?);
                    }
                }
                Value::Object(object)
            }
        };
        self.append(value)
    }

    fn append(&mut self, value: Value) -> Result<(), &'static str> {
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

fn request_body(body: Option<&str>) -> Result<Value, &'static str> {
    let raw = body.filter(|text| text.len() <= LIMIT)
        .ok_or("无法同步采集请求体（格式不支持或超过 1 MiB）")?;
    Ok(serde_json::from_str(raw).unwrap_or_else(|_| json!(raw)))
}

impl ChromeSession {
    pub(crate) fn bound_value(&self, slot: usize) -> Result<&Value, String> {
        if let Some(capture)=self.routes.iter().rev().flat_map(|r|&r.bindings).find(|c|c.binding.slot==slot){return capture.captured.as_ref().map_err(|e|e.to_string())}
        if let Some(value)=self.plan_values.get(&slot){return Ok(value)}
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

#[cfg(test)]
mod tests {
    use super::*;

    fn capture_for(expression: &str) -> Capture {
        let source = format!("it('capture',()=>{{const seen=[];cy.intercept('POST','/items',req=>{{seen.push({expression});req.reply({{body:1}})}})}})");
        let tests = crate::spec::parse_with_tasks(&source).unwrap();
        Capture::new(tests[0].commands.iter().flatten().find_map(|call|call.route.first()).expect("legacy projection binding"))
    }

    #[test]
    fn request_projection_preserves_fields_types_and_limits() {
        let mut capture = capture_for("{name:req.query.name,missing:req.body.missing,empty:req.body.empty,active:req.body.active,id:req.body.row.id,text:String(req.body.active),absent:String(req.body.missing),tags:req.query.tag}");
        assert!(capture.needs_url());
        assert!(capture.needs_body());
        let fields = query(Some("http://local/items?name=a+b%2Bc&tag=x&tag=y")).unwrap();
        capture.capture(Ok(&fields), Some(r#"{"empty":null,"active":false,"row":{"id":0}}"#)).unwrap();
        assert_eq!(capture.captured, Ok(json!([{"name":"a b+c","empty":null,"active":false,"id":0,"text":"false","absent":"undefined","tags":["x","y"]}])));
        for _ in 1..64 {
            capture.capture(Ok(&fields), Some(r#"{"empty":null,"active":false,"row":{"id":0}}"#)).unwrap();
        }
        assert_eq!(capture.capture(Ok(&fields), Some("{}")), Err("请求采集路径的中间字段不存在或为 null"));
        assert_eq!(capture.capture(Ok(&fields), Some(r#"{"row":{"id":1}}"#)), Err("请求采集历史超过 64 条"));

        let mut oversized = capture_for("{value:req.body}");
        let body = "x".repeat(LIMIT - 20);
        oversized.capture(Ok(&Value::Null), Some(&body)).unwrap();
        assert_eq!(oversized.capture(Ok(&Value::Null), Some("other")), Err("请求采集历史超过 1 MiB"));
        let mut duplicated = capture_for("{first:req.body,second:req.body}");
        assert_eq!(duplicated.capture(Ok(&Value::Null), Some(&body)), Err("请求采集历史超过 1 MiB"));
    }

    #[test]
    fn request_projection_reads_only_required_sources_and_reports_invalid_paths() {
        let mut query_only = capture_for("String(req.query.missing)");
        assert!(!query_only.needs_body());
        query_only.capture(Ok(&json!({})), None).unwrap();
        assert_eq!(query_only.captured, Ok(json!(["undefined"])));
        let mut body_only = capture_for("{value:req.body.value}");
        assert!(!body_only.needs_url());
        body_only.capture(Err("unused URL"), Some(r#"{"value":null}"#)).unwrap();
        assert_eq!(body_only.captured, Ok(json!([{"value":null}])));
        assert!(body_only.capture(Ok(&Value::Null), None).is_err());
        let mut intermediate = capture_for("{value:req.body.row.id}");
        assert!(intermediate.capture(Ok(&Value::Null), Some("{}")).is_err());
        assert!(intermediate.capture(Ok(&Value::Null), Some(r#"{"row":null}"#)).is_err());
        let mut cast = capture_for("String(req.body.value)");
        for invalid in [r#"{"value":[]}"#, r#"{"value":{}}"#, r#"{"value":1.5}"#, r#"{"value":9007199254740992}"#] {
            assert!(cast.capture(Ok(&Value::Null), Some(invalid)).is_err(), "{invalid}");
        }
        for body in [r#"{"value":false}"#, r#"{"value":null}"#, r#"{"value":0}"#, r#"{"value":""}"#, r#"{"value":1.0}"#, r#"{"value":1e3}"#, r#"{"value":-0.0}"#] {
            cast.capture(Ok(&Value::Null), Some(body)).unwrap();
        }
        assert_eq!(cast.captured, Ok(json!(["false","null","0","","1","1000","0"])));
    }
}

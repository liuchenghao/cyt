//! One read per synchronous `then`. Only fixed expressions run in the page.
use super::*;
use crate::spec::{CallbackRead, SnapshotRead};
use serde_json::Value;

pub(super) struct Snapshot {
    root: Value,
    location: String,
}

impl Snapshot {
    pub(super) fn load(
        session: &mut ChromeSession,
        read: &SnapshotRead,
        field: Option<&str>,
    ) -> Result<Self, StepError> {
        let source = match read {
            SnapshotRead::Request { slot, .. } => {
                let root = session.capture_snapshot(*slot).map_err(classify)?;
                return Ok(Self {
                    root,
                    location: String::new(),
                });
            }
            SnapshotRead::BodyText { .. } => "document.body.innerText.trim()".to_string(),
            SnapshotRead::Storage(key) => format!("window.localStorage.getItem({})", json!(key)),
            SnapshotRead::DocumentCount(selector) => {
                format!("document.querySelectorAll({}).length", json!(selector))
            }
        };
        let location = field
            .map(|key| format!("location[{}]", json!(key)))
            .unwrap_or_else(|| "''".into());
        let mut snapshot = session
            .page_eval(&format!("[{source},{location}]"))
            .map_err(classify)?;
        let location = snapshot[1]
            .as_str()
            .ok_or_else(|| StepError::Failed("无法读取页面快照".into()))?
            .to_owned();
        let root = snapshot[0].take();
        let valid = match read {
            SnapshotRead::DocumentCount(_) => root.is_u64(),
            SnapshotRead::Storage(_) => root.is_null() || root.is_string(),
            _ => root.is_string(),
        };
        if !valid {
            return Err(StepError::Failed("页面快照类型错误".into()));
        }
        Ok(Self { root, location })
    }

    fn text_length(&self) -> Result<usize, StepError> {
        self.root
            .as_str()
            .map(|s| s.encode_utf16().count())
            .ok_or_else(|| StepError::Failed("无法读取正文长度".into()))
    }

    fn value(&self, read: &SnapshotRead) -> Result<Option<Value>, StepError> {
        match read {
            SnapshotRead::Request { path, guarded, .. } => {
                if *guarded
                    && (self.root.is_null()
                        || self.root == false
                        || self.root.as_f64() == Some(0.0)
                        || self.root == "")
                {
                    return Ok(Some(self.root.clone()));
                }
                crate::cdp::callback_path(&self.root, path).map_err(StepError::Failed)
            }
            SnapshotRead::BodyText { length: true } => Ok(Some(json!(self.text_length()?))),
            _ => Ok(Some(self.root.clone())),
        }
    }

    pub(super) fn check(&self, call: &Call, base_url: &str) -> Result<(), StepError> {
        for (i, (read, check)) in call.checks.iter().enumerate() {
            let op = crate::runner_api::assertion_name(&check.args[0]);
            let expected = expand_base(check.args.get(1).map_or("", String::as_str), base_url);
            let result = match read {
                CallbackRead::Path(path) => match judge_text(op, &expected, &self.location) {
                    Attempt::Done => Ok(()),
                    _ => Err(format!("{path} 不满足 {op}")),
                },
                CallbackRead::Snapshot(read) => {
                    let actual = self.value(read)?;
                    let third = check.args.get(2).map(|s| expand_base(s, base_url));
                    let wanted = check
                        .expected_scalar
                        .clone()
                        .unwrap_or_else(|| json!(third.as_ref().unwrap_or(&expected)));
                    let label = read.label();
                    if let ("have.length", Some(Value::String(s))) = (op, &actual) {
                        let length = s.encode_utf16().count() as u64;
                        if Some(length) == wanted.as_u64() {
                            Ok(())
                        } else {
                            Err(format!("{label} 长度实际为 {length}，期望 {expected}"))
                        }
                    } else {
                        judge_data(
                            &label,
                            actual.as_ref(),
                            op,
                            &expected,
                            third.is_some(),
                            &wanted,
                        )
                    }
                }
                _ => Err("无效的快照断言".into()),
            };
            result
                .map_err(|reason| StepError::Failed(format!("第 {} 条 expect：{reason}", i + 1)))?;
        }
        Ok(())
    }

    pub(super) fn argument(
        &self,
        read: &SnapshotRead,
        prefix: &str,
        suffix: &str,
    ) -> Result<Value, StepError> {
        let arg = match read {
            SnapshotRead::Request { .. } => {
                let data = self
                    .value(read)?
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| "undefined".into());
                format!("{prefix}{data}")
            }
            SnapshotRead::Storage(_) => {
                format!("{prefix}{}{suffix}{}", !self.root.is_null(), self.location)
            }
            SnapshotRead::DocumentCount(_) => format!("{prefix}{}", self.root),
            SnapshotRead::BodyText { length: true } => {
                format!("{prefix}{}{suffix}{}", self.location, self.text_length()?)
            }
            SnapshotRead::BodyText { length: false } => {
                return Err(StepError::Failed("正文任务仅支持长度".into()))
            }
        };
        if arg.len() > 1024 * 1024 {
            return Err(StepError::Failed("task 参数超过 1 MiB".into()));
        }
        Ok(Value::String(arg))
    }
}

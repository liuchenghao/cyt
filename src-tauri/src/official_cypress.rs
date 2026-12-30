use super::*;
use std::fs;
use std::process::Stdio;

struct Output(PathBuf);

impl Output {
    fn new() -> Result<Self, String> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "ttt-cypress-{}-{now}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let builder = fs::DirBuilder::new();
        #[cfg(unix)]
        let builder = {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = builder;
            builder.mode(0o700);
            builder
        };
        builder
            .create(&path)
            .map_err(|e| format!("不能创建 Cypress 临时目录: {e}"))?;
        Ok(Self(path))
    }
}

impl Drop for Output {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(super) const ACTIVE: &str = "cypress://official";

pub(super) fn validate(
    request: &RunRequest,
    root: &Path,
    specs: &[String],
    available: &[String],
) -> Result<(), String> {
    if request.manual
        || request.until_spec.is_some()
        || request.until_test.is_some()
        || request.until_command.is_some()
        || request.keep_open
    {
        return Err(
            "官方 Cypress 支持整批或整规格运行，不支持单步、单用例重跑或保留被测页面。".into(),
        );
    }
    if !request.overrides.is_empty() {
        return Err("官方 Cypress 只运行磁盘上的版本。请先保存或取消所选规格的会话覆盖。".into());
    }
    if request.ignore_certificate_errors {
        return Err(
            "官方 Cypress 使用项目和浏览器自己的证书配置，请关闭 ttt 的忽略证书开关。".into(),
        );
    }
    if request.browser != "electron"
        && !browsers()
            .iter()
            .any(|browser| browser.name != "webview" && browser.path == request.browser)
    {
        return Err("官方 Cypress 需要 Electron，或选择一个已发现的外部浏览器。".into());
    }
    if specs.is_empty() {
        return Err("没有找到可供官方 Cypress 运行的规格。".into());
    }
    for spec in specs {
        if spec.contains([',', '*', '?', '[', ']', '{', '}', '(', ')', '\\'])
            || !available.contains(spec)
            || !root
                .join(spec)
                .canonicalize()
                .is_ok_and(|p| p.starts_with(root) && p.is_file())
        {
            return Err(format!("不能作为官方 Cypress 的单一规格路径: {spec}"));
        }
    }
    if request.base_url.as_ref().is_some_and(|url| {
        !url.is_empty() && !(url.starts_with("http://") || url.starts_with("https://"))
    }) {
        return Err("官方 Cypress 的 baseUrl 必须是 HTTP 或 HTTPS 地址。".into());
    }
    Ok(())
}

#[derive(serde::Deserialize)]
pub(super) struct Reply {
    pub summary: Option<ttt_core::RunSummary>,
    pub interruption: Option<String>,
    pub evidence: Option<Value>,
}

pub(super) fn run(
    app: Option<&AppHandle>,
    state: &AppState,
    root: &Path,
    specs: &[String],
    request: &RunRequest,
) -> Result<Reply, String> {
    let output = Output::new()?;
    let file = output.0.join("result.json");
    let mut command = runtime::node_command(app, "ai/official-cypress.mjs")?;
    command
        .arg(&file)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let data = serde_json::to_vec(&json!({"project":root,"specs":specs,"browser":request.browser,"headless":request.headless,"baseUrl":request.base_url})).map_err(|e| e.to_string())?;
    let mut child = {
        let mut pid = state.pid.lock().map_err(|e| e.to_string())?;
        if state.stop.load(Ordering::Relaxed) {
            return Err("已停止".into());
        }
        let child = command
            .spawn()
            .map_err(|e| format!("无法启动官方 Cypress 的 Node 进程: {e}"))?;
        *pid = Some(child.id());
        child
    };
    let write = child
        .stdin
        .take()
        .ok_or("缺少 Cypress 进程输入")
        .and_then(|mut stdin| {
            stdin
                .write_all(&data)
                .map_err(|_| "无法发送 Cypress 运行请求")
        });
    if write.is_err() {
        ttt_core::stop_browser_process(child.id());
    }
    let status = loop {
        // Clear the owned PID under the same lock used by stop_run, before it can be reused.
        let mut pid = state.pid.lock().map_err(|e| e.to_string())?;
        match child.try_wait() {
            Ok(None) => {
                drop(pid);
                std::thread::sleep(Duration::from_millis(40));
            }
            Ok(Some(status)) => {
                *pid = None;
                break Ok(status);
            }
            Err(error) => {
                *pid = None;
                break Err(error);
            }
        }
    }
    .map_err(|e| format!("等待官方 Cypress 结束失败: {e}"))?;
    if state.stop.load(Ordering::Relaxed) {
        return Err("已停止".into());
    }
    write?;
    if !status.success() || !fs::metadata(&file).is_ok_and(|m| m.len() <= 8 * 1024 * 1024) {
        return Err(format!(
            "官方 Cypress 未返回有效结果（{status}）。请检查本机 Cypress 版本、二进制和项目配置。"
        ));
    }
    serde_json::from_reader(fs::File::open(file).map_err(|e| e.to_string())?)
        .map_err(|e| format!("官方 Cypress 结果无法读取: {e}"))
}

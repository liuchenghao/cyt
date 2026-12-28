use super::*;
use std::cell::RefCell;
use std::io::BufRead;
use std::process::{Child, Command, Stdio};
use std::time::Instant;

// A project gets one lazy task process per run. A timeout poisons the host:
// never resend an operation whose side effects may have already happened.
pub(super) struct Tasks {
    host: RefCell<Host>,
}

enum Host {
    Pending(Command, Value),
    Live(Session),
    Closed,
}

impl Tasks {
    pub fn new(
        app: Option<&AppHandle>,
        root: &Path,
        info: &ProjectInfo,
        request: &RunRequest,
    ) -> Result<Self, String> {
        if !request.overrides.is_empty() {
            return Err("Rust + Node 只运行磁盘规格，请先保存或取消会话覆盖。".into());
        }
        let mut command = runtime::node_command(app, "ai/project-tasks.mjs")?;
        command
            .arg(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let setup = json!({"configFile":info.config_file,"baseUrl":request.base_url,"headless":request.headless});
        Ok(Self {
            host: RefCell::new(Host::Pending(command, setup)),
        })
    }
}

struct Session {
    child: Child,
    requests: Sender<Vec<u8>>,
    responses: Receiver<Value>,
    timeout_ms: u64,
}

impl Drop for Session {
    fn drop(&mut self) {
        ttt_core::stop_browser_process(self.child.id());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Session {
    fn start(
        mut command: Command,
        setup: Value,
        poll: &mut dyn FnMut() -> Result<(), String>,
    ) -> Result<Self, String> {
        if setup["configFile"].is_null() {
            return Err("cy.task 缺少项目配置文件".into());
        }
        if setup["configFile"] == "cypress.config.ts" {
            return Err("TypeScript 插件配置请使用官方 Cypress".into());
        }
        let mut child = command.spawn().map_err(|_| "无法启动 Node 任务进程")?;
        let mut input = child.stdin.take().expect("piped stdin");
        let mut output = std::io::BufReader::new(child.stdout.take().expect("piped stdout"));
        let (requests, pending) = mpsc::channel::<Vec<u8>>();
        let (tx, responses) = mpsc::channel();
        // Pipe writes can block too. Keep cancellation independent of either stream.
        std::thread::spawn(move || {
            while let Ok(message) = pending.recv() {
                if input.write_all(&message).is_err() {
                    break;
                }
                let mut line = Vec::new();
                if output
                    .by_ref()
                    .take(1024 * 1024 + 128)
                    .read_until(b'\n', &mut line)
                    .is_err()
                    || !line.ends_with(b"\n")
                {
                    break;
                }
                let Ok(value) = serde_json::from_slice(&line) else {
                    break;
                };
                if tx.send(value).is_err() {
                    break;
                }
            }
        });
        let mut session = Self {
            child,
            requests,
            responses,
            timeout_ms: 60_000,
        };
        let reply = session.exchange(setup, 60_000, poll)?;
        session.timeout_ms = reply["timeout"]
            .as_u64()
            .filter(|n| *n <= u32::MAX as u64)
            .ok_or("加载任务失败，请检查项目依赖和 e2e.setupNodeEvents（仅支持 task 注册）")?;
        Ok(session)
    }

    fn exchange(
        &self,
        message: Value,
        timeout_ms: u64,
        poll: &mut dyn FnMut() -> Result<(), String>,
    ) -> Result<Value, String> {
        poll()?;
        let mut bytes = message.to_string().into_bytes();
        bytes.push(b'\n');
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        self.requests
            .send(bytes)
            .map_err(|_| "Node 任务进程已退出")?;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(format!("cy.task 超时（{timeout_ms} ms），已停止任务进程"));
            }
            match self
                .responses
                .recv_timeout(remaining.min(Duration::from_millis(25)))
            {
                Ok(reply) => return Ok(reply),
                Err(mpsc::RecvTimeoutError::Timeout) => poll()?,
                Err(_) => return Err("Node 任务进程中断，未收到有效结果".into()),
            }
        }
    }
}

impl ttt_core::TaskRunner for Tasks {
    fn execute(
        &self,
        name: &str,
        arg: Option<Value>,
        timeout_ms: Option<u64>,
        poll: &mut dyn FnMut() -> Result<(), String>,
    ) -> Result<Value, String> {
        let session = match self.host.replace(Host::Closed) {
            Host::Pending(command, setup) => {
                poll()?;
                Session::start(command, setup, poll)?
            }
            Host::Live(session) => session,
            Host::Closed => return Err("本轮 Node 任务进程已关闭".into()),
        };
        let mut request = json!({"name":name});
        if let Some(arg) = arg {
            request["arg"] = arg;
        }
        let mut reply =
            session.exchange(request, timeout_ms.unwrap_or(session.timeout_ms), poll)?;
        self.host.replace(Host::Live(session));
        if let Some(value) = reply.get_mut("value") {
            return Ok(value.take());
        }
        let reason = match reply["error"].as_str() {
            Some("missing") => "未在 setupNodeEvents 中注册",
            Some("undefined") => "返回 undefined；无返回值的任务应显式返回 null",
            Some("threw") => "处理函数抛出异常或 Promise 被拒绝",
            Some("size") => "返回结果超过 1 MiB",
            Some("json") => "返回值无法表示为 JSON",
            _ => "任务响应无效",
        };
        Err(format!("cy.task({name:?})：{reason}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ttt_core::TaskRunner;

    struct Project(PathBuf);
    impl Drop for Project {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    impl Project {
        fn new() -> Self {
            let nonce = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root =
                std::env::temp_dir().join(format!("ttt task {} {nonce}", std::process::id()));
            std::fs::create_dir_all(root.join("cypress/e2e")).unwrap();
            std::fs::write(root.join("cypress.config.mjs"), r#"
                import { writeFileSync } from 'node:fs'
                export default { e2e: { async setupNodeEvents(on, config) {
                    writeFileSync('loaded', 'yes')
                    let count = 0
                    on('task', { async echo(arg) {
                        process.stdout.write('not a JSON response')
                        return { count: ++count, arg, baseUrl: config.baseUrl }
                    } })
                    on('task', {
                        missingArg: value => value === undefined,
                        nothing: () => null,
                        slow: async arg => {
                            await new Promise(resolve => setTimeout(resolve, 450))
                            return { arg }
                        },
                        invalid: () => undefined,
                        failed: async () => { throw Error('private failure details') },
                        huge: () => 's'.repeat(1024*1024),
                        pending: () => { writeFileSync('pending', String(process.pid)); return new Promise(()=>{}) }
                    })
                    return { taskTimeout: 5000 }
                } } }
            "#).unwrap();
            Self(root)
        }
        fn host(&self) -> Tasks {
            let info = load_project(&self.0).unwrap();
            let request = serde_json::from_value(json!({"project":self.0,"specs":[],"browser":"webview://tauri","baseUrl":"http://example.test","headless":true,"engine":"rust-node"})).unwrap();
            Tasks::new(None, &self.0, &info, &request).unwrap()
        }
    }

    #[test]
    fn real_plugin_is_lazy_stateful_and_reports_errors_without_leaking_payloads() {
        let project = Project::new();
        let host = project.host();
        let mut poll = || Ok(());
        assert!(!project.0.join("loaded").exists());
        let value = json!({"rows":[null,true,"中文\nline",42]});
        for count in 1..=2 {
            let reply = host
                .execute("echo", Some(value.clone()), None, &mut poll)
                .unwrap();
            assert_eq!(
                reply,
                json!({"count":count,"arg":value,"baseUrl":"http://example.test"})
            );
        }
        assert_eq!(
            host.execute("missingArg", None, None, &mut poll).unwrap(),
            true
        );
        assert_eq!(
            host.execute("missingArg", Some(Value::Null), None, &mut poll)
                .unwrap(),
            false
        );
        assert!(host
            .execute("nothing", None, None, &mut poll)
            .unwrap()
            .is_null());
        for (name, expected) in [
            ("invalid", "undefined"),
            ("failed", "Promise"),
            ("absent", "未在"),
            ("huge", "1 MiB"),
        ] {
            let error = host.execute(name, None, None, &mut poll).unwrap_err();
            assert!(
                error.contains(expected) && !error.contains("private"),
                "{error}"
            );
        }
        assert!(host
            .execute("pending", None, Some(150), &mut poll)
            .unwrap_err()
            .contains("150 ms"));
        assert!(host
            .execute("echo", None, None, &mut poll)
            .unwrap_err()
            .contains("已关闭"));
    }

    #[test]
    fn async_task_allows_page_load_and_reports_unregistered_task() {
        let Some(browser) = browsers().into_iter().find(|b| b.name == "chrome") else {
            return;
        };
        let project = Project::new();
        std::fs::write(
            project.0.join("index.html"),
            include_str!("../../core/tests/fixtures/network.html"),
        )
        .unwrap();
        std::fs::write(
            project.0.join("late.js"),
            "history.pushState({}, '', '/ready')",
        )
        .unwrap();
        let spec = "cypress/e2e/task.cy.js";
        std::fs::write(
            project.0.join(spec),
            r#"
            it('load', () => {
                cy.intercept('GET','/unused',{body:{}})
                cy.visit('/')
                cy.get('#late').click()
                cy.task('slow', {id: 42}).its('arg.id').should('eq', 42)
                cy.location('pathname').then(path => { expect(path).to.eq('/ready') })
            })
            it('missing', () => { cy.task('unknown') })
        "#,
        )
        .unwrap();
        let request = serde_json::from_value(
            json!({"project":project.0, "specs":[spec], "browser":browser.path,
            "engine":"rust-node", "headless":true, "manual":true}),
        )
        .unwrap();
        let result = execute_run(None, &crate::run_event_tests::state(), request).unwrap();
        assert_eq!(result["passed"], 1, "{result}");
        assert_eq!(result["failed"], 1, "{result}");
        assert!(result["tests"][1]["error"]
            .as_str()
            .unwrap()
            .contains("未在 setupNodeEvents 中注册"));
    }

    #[test]
    fn stop_terminates_pending_plugin() {
        let project = Project::new();
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let host = project.host();
        let handle = std::thread::spawn(move || {
            host.execute("pending", None, None, &mut || {
                if flag.load(Ordering::Relaxed) {
                    Err("已停止".into())
                } else {
                    Ok(())
                }
            })
        });
        let deadline = Instant::now() + Duration::from_secs(4);
        let marker = project.0.join("pending");
        while !marker.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        stop.store(true, Ordering::Relaxed);
        assert_eq!(handle.join().unwrap().unwrap_err(), "已停止");
        assert!(marker.exists());
        #[cfg(unix)]
        {
            let pid = std::fs::read_to_string(marker).unwrap();
            let deadline = Instant::now() + Duration::from_secs(2);
            while Command::new("kill")
                .args(["-0", pid.trim()])
                .output()
                .unwrap()
                .status
                .success()
            {
                assert!(Instant::now() < deadline, "plugin is still running");
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
}

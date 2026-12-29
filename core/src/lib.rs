//! 独立重写的 Cypress `open` / `run` 主路径。
//! 桌面壳由 Tauri 承担。规格在系统 WebView、Chrome 或 Firefox 里执行。

mod cdp;
pub use cdp::network_hook;
mod project;
mod fixture;
mod platform;
pub use platform::stop_browser_process;
mod runner;
mod runner_api;
mod server;
mod spec;
mod v5;
mod design;
pub use design::{describe_spec, CaseDesign, DesignPhase};

pub use project::{browsers, example_project, inspect_project, load_project, Browser, ProjectInfo, RetryConfig};
pub use runner::{
    probe_browser, run_project, run_project_with_tasks, TaskRunner, LiveSession, RunMode, AttemptResult, RunEvent, RunOptions, RunSummary, TestResult, Until,
};

/// Validate an AI proposal against the same static command parser used for execution.
pub fn validate_spec(source: &str) -> Result<Vec<String>, String> {
    let tests = spec::parse_proposal(source)?;
    if tests.is_empty() {
        return Err("规格没有可运行的用例".into());
    }
    Ok(tests.iter().map(|test| test.title()).collect())
}

use std::net::TcpListener;

pub(crate) fn free_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|err| err.to_string())?;
    listener
        .local_addr()
        .map(|addr| addr.port())
        .map_err(|err| err.to_string())
}

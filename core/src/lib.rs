//! 独立重写的 Cypress `open` / `run` 主路径。
//! 桌面壳由 Tauri 承担。规格在系统 WebView、Chrome 或 Firefox 里执行。

mod cdp;
mod project;
mod runner;
mod server;
mod spec;

pub use project::{browsers, example_project, load_project, Browser, ProjectInfo};
pub use runner::{
    probe_browser, run_project, LiveSession, RunEvent, RunOptions, RunSummary, TestResult, Until,
};

use std::net::TcpListener;

pub(crate) fn free_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|err| err.to_string())?;
    listener
        .local_addr()
        .map(|addr| addr.port())
        .map_err(|err| err.to_string())
}

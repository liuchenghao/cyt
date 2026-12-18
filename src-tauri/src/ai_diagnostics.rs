use std::io::Read;
use std::process::ChildStderr;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

pub(super) fn classify(text: &str) -> Option<&'static str> {
    for code in ["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ERR_UNKNOWN_BUILTIN_MODULE", "ERR_DLOPEN_FAILED",
        "ERR_UNSUPPORTED_ESM_URL_SCHEME", "ERR_INVALID_FILE_URL_PATH", "ERR_INVALID_URL",
        "ERR_REQUIRE_ESM", "ENOENT", "EACCES", "EPERM"] {
        if text.contains(code) { return Some(code); }
    }
    if text.contains("uv_pipe_open") || text.contains("EBADF") { return Some("BAD_STDIO"); }
    if text.contains("SyntaxError") { return Some("SYNTAX_ERROR"); }
    if text.contains("TypeError") { return Some("TYPE_ERROR"); }
    None
}

pub(super) struct Diagnostics {
    code: Arc<Mutex<Option<&'static str>>>,
    done: mpsc::Receiver<()>,
}

impl Diagnostics {
    pub(super) fn capture(mut stderr: ChildStderr) -> Self {
        let code = Arc::new(Mutex::new(None));
        let reader_code = Arc::clone(&code);
        let (sender, done) = mpsc::channel();
        std::thread::spawn(move || {
            let mut chunk = [0u8; 4096];
            let mut tail = Vec::new();
            loop {
                let Ok(size) = stderr.read(&mut chunk) else { break };
                if size == 0 { break; }
                tail.extend_from_slice(&chunk[..size]);
                if tail.len() > 8192 { tail.drain(..tail.len() - 8192); }
                if let Some(found) = classify(&String::from_utf8_lossy(&tail)) {
                    if let Ok(mut slot) = reader_code.lock() { *slot = Some(found); }
                }
            }
            // Never retain or publish stderr text: SDK errors can contain prompts and credentials.
            let _ = sender.send(());
        });
        Self { code, done }
    }

    pub(super) fn category(&mut self, exited: bool) -> &'static str {
        if exited { let _ = self.done.recv_timeout(Duration::from_millis(100)); }
        self.code.lock().ok().and_then(|slot| *slot).unwrap_or("UNKNOWN")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn diagnostics_only_returns_allowlisted_codes_not_error_payloads() {
        assert_eq!(classify("ERR_MODULE_NOT_FOUND: __TEST_SOURCE_MARKER__"), Some("ERR_MODULE_NOT_FOUND"));
        assert_eq!(classify("Error: EBADF uv_pipe_open"), Some("BAD_STDIO"));
        assert_eq!(classify("SyntaxError: __TEST_SOURCE_MARKER__"), Some("SYNTAX_ERROR"));
        assert_eq!(classify("Error: ENOENT __TEST_SOURCE_MARKER__"), Some("ENOENT"));
        assert_eq!(classify("authorization=__TEST_SOURCE_MARKER__"), None);
    }
}

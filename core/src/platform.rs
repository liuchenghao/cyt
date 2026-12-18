use std::path::PathBuf;
#[cfg(windows)]
use std::path::Path;
use std::process::Command;

type Candidate = (&'static str, &'static str, PathBuf);

pub(crate) fn browser_candidates() -> Vec<Candidate> {
    #[cfg(windows)] {
        let roots: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"].iter()
            .filter_map(std::env::var_os).map(PathBuf::from).collect();
        windows_candidates(&roots)
    }
    #[cfg(not(windows))] {
        [
            ("chrome", "Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            ("chrome-canary", "Chrome Canary", "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"),
            ("chromium", "Chromium", "/Applications/Chromium.app/Contents/MacOS/Chromium"),
            ("edge", "Edge", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
            ("brave", "Brave", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"),
            ("firefox", "Firefox", "/Applications/Firefox.app/Contents/MacOS/firefox"),
            ("firefox-dev", "Firefox Developer", "/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox"),
            ("firefox-nightly", "Firefox Nightly", "/Applications/Firefox Nightly.app/Contents/MacOS/firefox"),
        ].into_iter().map(|(name,title,path)| (name,title,PathBuf::from(path))).collect()
    }
}

#[cfg(any(windows, test))]
fn windows_candidates(roots: &[PathBuf]) -> Vec<Candidate> {
    let mut result = Vec::new();
    for (name,title,relative) in [
        ("chrome", "Chrome", "Google/Chrome/Application/chrome.exe"),
        ("chrome-canary", "Chrome Canary", "Google/Chrome SxS/Application/chrome.exe"),
        ("chromium", "Chromium", "Chromium/Application/chrome.exe"),
        ("edge", "Edge", "Microsoft/Edge/Application/msedge.exe"),
        ("brave", "Brave", "BraveSoftware/Brave-Browser/Application/brave.exe"),
        ("firefox", "Firefox", "Mozilla Firefox/firefox.exe"),
        ("firefox-dev", "Firefox Developer", "Firefox Developer Edition/firefox.exe"),
        ("firefox-nightly", "Firefox Nightly", "Firefox Nightly/firefox.exe"),
    ] {
        for root in roots {
            let candidate = (name,title,root.join(relative));
            if !result.iter().any(|item: &Candidate| item.2 == candidate.2) { result.push(candidate); }
        }
    }
    result
}

#[cfg(windows)]
pub(crate) fn file_version(executable: &Path) -> String {
    use std::os::windows::process::CommandExt;
    // Quote a literal path; do not execute the browser just to discover its version.
    let path = executable.to_string_lossy().replace('\'', "''");
    let output = Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command"])
        .arg(format!("(Get-Item -LiteralPath '{path}').VersionInfo.ProductVersion"))
        .creation_flags(0x0800_0000).output();
    output.ok().filter(|output| output.status.success()).map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string()).unwrap_or_default()
}

// Only terminate the browser PID owned by the runner, never the user's ordinary browser session.
pub fn stop_browser_process(pid: u32) {
    if pid == 0 || pid == std::process::id() { return; }
    #[cfg(windows)] {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill.exe").args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x0800_0000).output();
    }
    #[cfg(not(windows))] {
        let _ = Command::new("kill").args(["-9", &format!("-{pid}")]).output();
        let _ = Command::new("kill").args(["-9", &pid.to_string()]).output();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_browser_locations_cover_machine_and_user_installs_without_duplicates() {
        let roots = vec![PathBuf::from("C:/Program Files"), PathBuf::from("C:/Users/example/AppData/Local"), PathBuf::from("C:/Program Files")];
        let candidates = windows_candidates(&roots);
        assert_eq!(candidates.len(), 16);
        assert!(candidates.iter().any(|(name,_,path)| *name=="edge" && path==&roots[0].join("Microsoft/Edge/Application/msedge.exe")));
        assert!(candidates.iter().any(|(name,_,path)| *name=="chrome" && path==&roots[1].join("Google/Chrome/Application/chrome.exe")));
        assert!(candidates.iter().all(|(_,_,path)| path.extension().is_some_and(|extension| extension=="exe")));
        assert!(windows_candidates(&[]).is_empty());
        stop_browser_process(0); stop_browser_process(std::process::id());
    }
}

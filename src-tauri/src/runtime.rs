use super::*;
use std::process::Command;

pub(super) fn env(name: &str) -> Option<std::ffi::OsString> {
    std::env::var_os(format!("TTT_{name}"))
        .or_else(|| std::env::var_os(format!("CYPRESS_TAURI_{name}")))
}

fn installed_root(executable: &Path) -> Result<PathBuf, String> {
    let parent = executable.parent().ok_or("无法定位应用资源")?;
    if cfg!(target_os = "macos") { Ok(parent.parent().ok_or("无法定位应用资源")?.join("Resources/runtime")) }
    else { Ok(parent.join("runtime")) }
}

pub(super) fn root(app: Option<&AppHandle>) -> Result<PathBuf, String> {
    if cfg!(debug_assertions) { return Ok(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")); }
    // Tauri's cached executable path can be unavailable when a relocated .app is launched directly.
    let root = app.and_then(|app| app.path().resource_dir().ok()).map(|path| path.join("runtime"))
        .map(Ok).unwrap_or_else(|| installed_root(&std::env::current_exe().map_err(|e| e.to_string())?))?;
    if !root.join("ai/service.mjs").is_file() { return Err("应用缺少内置 AI 运行资源，请重新安装完整应用".into()); }
    Ok(root)
}

pub(super) fn ai_command(app: Option<&AppHandle>) -> Result<Command, String> {
    Ok(ai_command_in(root(app)?))
}

pub(super) fn node_command(app: Option<&AppHandle>, script: &str) -> Result<Command, String> {
    Ok(node_command_in(&root(app)?, script))
}

fn node_command_in(root: &Path, script: &str) -> Command {
    let node = env("NODE").map(PathBuf::from)
        .unwrap_or_else(|| if cfg!(debug_assertions) { PathBuf::from("node") } else { root.join(if cfg!(windows) {"bin/node.exe"} else {"bin/node"}) });
    let mut command = Command::new(node);
    #[cfg(windows)] {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    // Windows namespace paths are valid for filesystem access but unreliable as Node CLI main entries.
    command.arg(script).current_dir(root);
    command
}

fn ai_command_in(root: PathBuf) -> Command {
    let mut command = node_command_in(&root, "ai/service.mjs");
    if !cfg!(debug_assertions) {
        command.env("TTT_PACKAGED", "1")
            .env("PYTHONNOUSERSITE", "1").env("PYTHONDONTWRITEBYTECODE", "1")
            .env_remove("PYTHONHOME").env_remove("PYTHONPATH");
        if env("PYTHON").is_none() { command.env("TTT_PYTHON", root.join(if cfg!(windows) {"python/python.exe"} else {"python/bin/python3"})); }
    }
    command
}

fn copy_directory(source: &Path, target: &Path) -> Result<(), String> {
    for entry in std::fs::read_dir(source).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        if kind.is_symlink() { return Err("示例资源不能包含符号链接".into()); }
        let destination = target.join(entry.file_name());
        if kind.is_dir() { std::fs::create_dir(&destination).map_err(|e| e.to_string())?; copy_directory(&entry.path(), &destination)?; }
        else if kind.is_file() { std::fs::copy(entry.path(), destination).map_err(|e| e.to_string())?; }
    }
    Ok(())
}

pub(super) fn example(app: Option<&AppHandle>) -> Result<PathBuf, String> {
    if cfg!(debug_assertions) { return example_project(); }
    let home = std::env::var_os(if cfg!(windows) {"USERPROFILE"} else {"HOME"}).ok_or("无法定位用户目录")?;
    let home = PathBuf::from(home);
    let legacy = home.join(".cypress-tauri/examples/kitchen");
    let parent = home.join(".ttt/examples");
    let target = parent.join("kitchen");
    if !target.exists() && legacy.exists() { load_project(&legacy)?; return Ok(legacy); }
    if target.exists() { load_project(&target)?; return Ok(target); }
    std::fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|e| e.to_string())?.as_nanos();
    let temporary = parent.join(format!(".kitchen-{}-{nonce}", std::process::id()));
    std::fs::create_dir(&temporary).map_err(|e| e.to_string())?;
    let result = copy_directory(&root(app)?.join("examples/kitchen"), &temporary).and_then(|_| {
        if target.exists() { return Err("示例项目已存在，请重试".into()); }
        std::fs::rename(&temporary, &target).map_err(|e| e.to_string())
    });
    // Only remove a temporary directory owned by this invocation.
    if result.is_err() { let _ = std::fs::remove_dir_all(&temporary); }
    result?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn node_entry_is_relative_even_when_the_runtime_directory_is_namespaced() {
        let roots = [r"C:\Program Files\ttt\runtime".to_owned(),
            r"\\?\C:\Program Files\ttt\runtime".to_owned(),
            r"\\?\UNC\server\share\ttt\runtime".to_owned(),
            format!(r"\\?\C:\{}\runtime", "中文目录\\".repeat(50))];
        for root in roots {
            let root = PathBuf::from(root);
            let command = ai_command_in(root.clone());
            assert_eq!(command.get_args().next().unwrap(), std::ffi::OsStr::new("ai/service.mjs"),
                "the Node CLI must not receive an absolute namespaced main entry");
            assert_eq!(command.get_current_dir(), Some(root.as_path()), "filesystem path identity must be preserved");
        }
    }

    #[test]
    fn packaged_runtime_is_relative_to_the_app_not_the_build_checkout() {
        if cfg!(target_os = "macos") {
            assert_eq!(installed_root(Path::new("/Applications/ttt.app/Contents/MacOS/ttt")).unwrap(),
                PathBuf::from("/Applications/ttt.app/Contents/Resources/runtime"));
        } else {
            assert_eq!(installed_root(Path::new("C:/Applications/ttt/ttt.exe")).unwrap(), PathBuf::from("C:/Applications/ttt/runtime"));
        }
        assert!(installed_root(Path::new("/")).is_err());
        let command = ai_command(None).unwrap();
        assert!(command.get_args().next().unwrap().to_string_lossy().ends_with("ai/service.mjs"));
    }
}

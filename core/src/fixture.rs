use serde_json::Value;
use std::{fs, io::Read, path::Path};

const LIMIT: u64 = 1024 * 1024;
const TYPES: [&str; 5] = ["json", "txt", "csv", "html", "xml"];

pub(crate) fn validate(name: &str) -> Result<(), String> {
    if name.contains(['\\', ':'])
        || name.chars().any(char::is_control)
        || name
            .split('/')
            .any(|part| matches!(part.trim(), "" | "." | ".."))
        || name.contains("${")
    {
        return Err("fixture 需要 cypress/fixtures 内的相对路径".into());
    }
    if let Some(ext) = Path::new(name).extension() {
        if !TYPES.iter().any(|kind| ext == *kind) {
            return Err("fixture 仅支持 json、txt、csv、html、xml".into());
        }
    }
    Ok(())
}

pub(crate) fn load(root: &Path, name: &str) -> Result<Value, String> {
    validate(name)?;
    let base = root.join("cypress/fixtures");
    let path = base.join(name);
    let path = if path.extension().is_none() {
        TYPES
            .iter()
            .map(|ext| path.with_extension(ext))
            .find(|file| file.is_file())
            .ok_or_else(|| format!("找不到 fixture {name}"))?
    } else {
        path
    };
    let resolved = path
        .canonicalize()
        .map_err(|_| format!("找不到 fixture {name}"))?;
    if !resolved.starts_with(&base) || !resolved.is_file() {
        return Err(format!("fixture {name} 不是 cypress/fixtures 内的文件"));
    }
    let mut bytes = Vec::new();
    fs::File::open(resolved)
        .and_then(|file| file.take(LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|err| format!("fixture {name} 读取失败: {err}"))?;
    if bytes.len() as u64 > LIMIT {
        return Err(format!("fixture {name} 超过 1 MiB"));
    }
    let text = String::from_utf8(bytes).map_err(|_| format!("fixture {name} 需要 UTF-8"))?;
    if path.extension().is_some_and(|ext| ext == "json") {
        serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|err| {
            format!(
                "fixture {name} JSON 无效（{}:{}）",
                err.line(),
                err.column()
            )
        })
    } else {
        Ok(Value::String(text))
    }
}

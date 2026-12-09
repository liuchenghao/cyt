use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use regex::Regex;
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Browser {
    pub name: String,
    pub path: String,
    pub version: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub root: String,
    pub config_file: Option<String>,
    pub base_url: Option<String>,
    pub spec_pattern: String,
    pub specs: Vec<String>,
    /// cypress.config.js 里的 viewportWidth / viewportHeight（像素）。
    /// 引擎启动浏览器时窗口尺寸是写死的，与配置的视口不一致会导致有头模式下
    /// 页面横向溢出、tooltip/校验提示被裁剪，`be.visible` 判负。这里读出来，
    /// 由 runner 在会话建立后用 Emulation.setDeviceMetricsOverride 应用。
    pub viewport: Option<(u32, u32)>,
}

const DEFAULT_SPEC_PATTERN: &str = "cypress/e2e/**/*.cy.{js,jsx,ts,tsx}";
const CONFIG_FILES: [&str; 4] = [
    "cypress.config.js",
    "cypress.config.ts",
    "cypress.config.mjs",
    "cypress.config.cjs",
];

pub(crate) fn webkit_version() -> String {
    let output = Command::new("/usr/bin/defaults")
        .args([
            "read",
            "/System/Library/Frameworks/WebKit.framework/Resources/Info.plist",
            "CFBundleShortVersionString",
        ])
        .output();
    let Ok(output) = output else {
        return String::new();
    };
    String::from_utf8(output.stdout).unwrap_or_default().trim().to_string()
}

fn webview_browser() -> Browser {
    Browser {
        name: "webview".into(),
        path: "webview://tauri".into(),
        version: webkit_version(),
        label: "WebView".into(),
    }
}

pub fn browsers() -> Vec<Browser> {
    let mut found = vec![webview_browser()];
    found.extend(
    [
        ("chrome", "Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ("chrome-canary", "Chrome Canary", "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"),
        ("chromium", "Chromium", "/Applications/Chromium.app/Contents/MacOS/Chromium"),
        ("edge", "Edge", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
        ("brave", "Brave", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"),
        ("firefox", "Firefox", "/Applications/Firefox.app/Contents/MacOS/firefox"),
        ("firefox-dev", "Firefox Developer", "/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox"),
        ("firefox-nightly", "Firefox Nightly", "/Applications/Firefox Nightly.app/Contents/MacOS/firefox"),
    ]
    .into_iter()
    .filter(|(_, _, path)| Path::new(path).is_file())
    .map(|(name, title, path)| {
        let version = bundle_version(Path::new(path));
        let label = if version.is_empty() {
            title.to_string()
        } else {
            format!("{title} {version}")
        };
        Browser {
            name: name.to_string(),
            path: path.to_string(),
            version,
            label,
        }
    })
    );
    found
}

fn bundle_version(executable: &Path) -> String {
    let Some(plist) = executable.parent().and_then(|dir| dir.parent()).map(|dir| dir.join("Info.plist")) else {
        return String::new();
    };
    let output = Command::new("/usr/bin/defaults")
        .args(["read", &plist.to_string_lossy(), "CFBundleShortVersionString"])
        .output();
    let Ok(output) = output else {
        return String::new();
    };
    let text = String::from_utf8(output.stdout).unwrap_or_default();
    text.split(['.', ' ']).next().unwrap_or("").trim().to_string()
}

pub fn example_project() -> Result<PathBuf, String> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../examples/kitchen");
    path.canonicalize()
        .map_err(|err| format!("找不到示例项目: {err}"))
}

pub fn load_project(root: &Path) -> Result<ProjectInfo, String> {
    let root = root
        .canonicalize()
        .map_err(|err| format!("打不开项目: {err}"))?;
    if !root.is_dir() {
        return Err("项目路径不是目录".into());
    }
    let (config_file, base_url, spec_pattern, viewport) = read_config(&root)?;
    let specs = collect_specs(&root, &spec_pattern)?;
    Ok(ProjectInfo {
        root: root.to_string_lossy().into_owned(),
        config_file,
        base_url,
        spec_pattern,
        specs,
        viewport,
    })
}

fn read_config(
    root: &Path,
) -> Result<(Option<String>, Option<String>, String, Option<(u32, u32)>), String> {
    let Some(name) = CONFIG_FILES.iter().find(|name| root.join(name).is_file()) else {
        return Ok((None, None, DEFAULT_SPEC_PATTERN.to_string(), None));
    };
    let text = fs::read_to_string(root.join(name)).map_err(|err| format!("读配置失败: {err}"))?;
    let (base_url, spec_pattern, viewport) = config_from_source(&text);
    Ok((
        Some((*name).to_string()),
        base_url,
        spec_pattern.unwrap_or_else(|| DEFAULT_SPEC_PATTERN.to_string()),
        viewport,
    ))
}

fn config_from_source(source: &str) -> (Option<String>, Option<String>, Option<(u32, u32)>) {
    let clean = strip_comments(source);
    let base_url = Regex::new(r#"baseUrl\s*:\s*['"]([^'"]+)['"]"#)
        .expect("baseUrl regex")
        .captures(&clean)
        .and_then(|caps| caps.get(1).map(|item| item.as_str().to_string()));
    let spec_pattern = Regex::new(r#"specPattern\s*:\s*['"]([^'"]+)['"]"#)
        .expect("specPattern regex")
        .captures(&clean)
        .and_then(|caps| caps.get(1).map(|item| item.as_str().to_string()));
    let viewport = parse_viewport(&clean);
    (base_url, spec_pattern, viewport)
}

/// 从配置里读 viewportWidth / viewportHeight（整数像素）。两项都存在且合法才返回。
fn parse_viewport(clean: &str) -> Option<(u32, u32)> {
    let width = Regex::new(r#"viewportWidth\s*:\s*(\d+)"#)
        .ok()?
        .captures(clean)?
        .get(1)?
        .as_str()
        .parse::<u32>()
        .ok()?;
    let height = Regex::new(r#"viewportHeight\s*:\s*(\d+)"#)
        .ok()?
        .captures(clean)?
        .get(1)?
        .as_str()
        .parse::<u32>()
        .ok()?;
    // 过滤掉不合理尺寸，避免把浏览器弄成不可用窗口
    if (1..=4000).contains(&width) && (1..=4000).contains(&height) {
        Some((width, height))
    } else {
        None
    }
}

fn strip_comments(source: &str) -> String {
    let mut out = String::new();
    let mut chars = source.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '/' && chars.peek() == Some(&'/') {
            for next in chars.by_ref() {
                if next == '\n' {
                    out.push('\n');
                    break;
                }
            }
            continue;
        }
        if ch == '/' && chars.peek() == Some(&'*') {
            chars.next();
            while let Some(next) = chars.next() {
                if next == '*' && chars.peek() == Some(&'/') {
                    chars.next();
                    break;
                }
            }
            continue;
        }
        if matches!(ch, '\'' | '"' | '`') {
            out.push(ch);
            while let Some(next) = chars.next() {
                out.push(next);
                if next == '\\' {
                    if let Some(escaped) = chars.next() {
                        out.push(escaped);
                    }
                    continue;
                }
                if next == ch {
                    break;
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn collect_specs(root: &Path, pattern: &str) -> Result<Vec<String>, String> {
    let mut specs = Vec::new();
    walk_specs(root, root, pattern, &mut specs)?;
    specs.sort();
    Ok(specs)
}

fn walk_specs(root: &Path, dir: &Path, pattern: &str, specs: &mut Vec<String>) -> Result<(), String> {
    if specs.len() > 8_000 {
        return Err("规格文件超过 8000 个".into());
    }
    let entries = fs::read_dir(dir).map_err(|err| format!("读目录失败: {err}"))?;
    for entry in entries {
        let entry = entry.map_err(|err| format!("读目录失败: {err}"))?;
        let file_type = entry.file_type().map_err(|err| err.to_string())?;
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.')
            || matches!(
                name.as_str(),
                "node_modules" | "dist" | "target" | "coverage"
            )
        {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            walk_specs(root, &path, pattern, specs)?;
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let relative = relative_path(root, &path);
        if relative.ends_with(".hot-update.js") || !glob_match(pattern, &relative) {
            continue;
        }
        specs.push(relative);
    }
    Ok(())
}

fn relative_path(root: &Path, file: &Path) -> String {
    file.strip_prefix(root)
        .unwrap_or(file)
        .components()
        .map(|component| component.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn glob_match(pattern: &str, path: &str) -> bool {
    expand_braces(pattern).iter().any(|item| {
        let pattern_segs = segments(item);
        let path_segs = segments(path);
        match_segments(&pattern_segs, &path_segs)
    })
}

fn segments(value: &str) -> Vec<&str> {
    value.split('/').filter(|item| !item.is_empty()).collect()
}

fn expand_braces(pattern: &str) -> Vec<String> {
    let Some(start) = pattern.find('{') else {
        return vec![pattern.to_string()];
    };
    let Some(rel) = pattern[start + 1..].find('}') else {
        return vec![pattern.to_string()];
    };
    let end = start + 1 + rel;
    let prefix = &pattern[..start];
    let suffix = &pattern[end + 1..];
    pattern[start + 1..end]
        .split(',')
        .flat_map(|alt| expand_braces(&format!("{prefix}{alt}{suffix}")))
        .collect()
}

fn match_segments(pattern: &[&str], path: &[&str]) -> bool {
    match pattern.first() {
        None => path.is_empty(),
        Some(&"**") => {
            match_segments(&pattern[1..], path)
                || (!path.is_empty() && match_segments(pattern, &path[1..]))
        }
        Some(item) => match path.first() {
            Some(segment) if segment_match(item, segment) => {
                match_segments(&pattern[1..], &path[1..])
            }
            _ => false,
        },
    }
}

fn segment_match(pattern: &str, segment: &str) -> bool {
    star_match(pattern.as_bytes(), segment.as_bytes())
}

fn star_match(pattern: &[u8], segment: &[u8]) -> bool {
    let mut pattern_index = 0;
    let mut segment_index = 0;
    let mut star = None;
    let mut mark = 0;
    while segment_index < segment.len() {
        if pattern_index < pattern.len()
            && (pattern[pattern_index] == b'?' || pattern[pattern_index] == segment[segment_index])
        {
            pattern_index += 1;
            segment_index += 1;
        } else if pattern_index < pattern.len() && pattern[pattern_index] == b'*' {
            star = Some(pattern_index);
            pattern_index += 1;
            mark = segment_index;
        } else if let Some(star_index) = star {
            pattern_index = star_index + 1;
            mark += 1;
            segment_index = mark;
        } else {
            return false;
        }
    }
    while pattern_index < pattern.len() && pattern[pattern_index] == b'*' {
        pattern_index += 1;
    }
    pattern_index == pattern.len()
}

#[cfg(test)]
mod tests {
    use super::{config_from_source, glob_match, load_project};
    use crate::example_project;

    #[test]
    fn matches_default_e2e_glob() {
        let pattern = "cypress/e2e/**/*.cy.{js,jsx,ts,tsx}";
        assert!(glob_match(pattern, "cypress/e2e/home.cy.js"));
        assert!(glob_match(pattern, "cypress/e2e/nested/home.cy.tsx"));
        assert!(!glob_match(pattern, "cypress/e2e/home.js"));
        assert!(!glob_match(pattern, "node_modules/home.cy.js"));
    }

    #[test]
    fn ignores_commented_base_url() {
        let source = r#"
            // baseUrl: 'http://commented.example'
            module.exports = { e2e: { baseUrl: "http://127.0.0.1:47653" } }
        "#;
        let (base_url, _, _) = config_from_source(source);
        assert_eq!(base_url.as_deref(), Some("http://127.0.0.1:47653"));
    }

    #[test]
    fn parses_configured_viewport() {
        let source = r#"
            module.exports = { e2e: {
                baseUrl: 'http://127.0.0.1:8888',
                viewportWidth: 1440,
                viewportHeight: 900,
            } }
        "#;
        let (_, _, viewport) = config_from_source(source);
        assert_eq!(viewport, Some((1440, 900)));
        // 注释里的 viewport 不应生效
        let commented = r#"
            // viewportWidth: 800
            module.exports = { e2e: { viewportWidth: 1024, viewportHeight: 768 } }
        "#;
        let (_, _, viewport) = config_from_source(commented);
        assert_eq!(viewport, Some((1024, 768)));
        // 缺一项则不应用
        let partial = "module.exports = { e2e: { viewportWidth: 1024 } }";
        let (_, _, viewport) = config_from_source(partial);
        assert_eq!(viewport, None);
    }

    #[test]
    fn loads_kitchen_project() {
        let project = load_project(&example_project().unwrap()).unwrap();
        assert_eq!(project.base_url.as_deref(), Some("http://127.0.0.1:47653"));
        assert_eq!(
            project.specs,
            vec![
                "cypress/e2e/commands.cy.js".to_string(),
                "cypress/e2e/home.cy.js".to_string(),
                "cypress/e2e/missing.cy.js".to_string()
            ]
        );
    }
}

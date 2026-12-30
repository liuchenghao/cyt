use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::Path, sync::OnceLock};

// The executable is immutable for this process. Hash once, without retaining it in memory.
fn artifact() -> Value {
    static HASH: OnceLock<Value> = OnceLock::new();
    HASH.get_or_init(|| {
        let hash = || -> Result<String, std::io::Error> {
            let mut file = fs::File::open(std::env::current_exe()?)?;
            let mut digest = Sha256::new();
            let mut buffer = [0u8; 65536];
            loop {
                let len = file.read(&mut buffer)?;
                if len == 0 {
                    break;
                }
                digest.update(&buffer[..len]);
            }
            Ok(format!("{:x}", digest.finalize()))
        };
        match hash() {
            Ok(hash) => json!({"sha256":hash}),
            Err(_) => json!({"sha256":null,"unavailable":true}),
        }
    })
    .clone()
}

pub(super) fn capture(root: &Path, config: Option<&str>, browser: &str) -> Value {
    let config = config.map(|name| {
        let path = root.join(name);
        let bytes = fs::canonicalize(&path)
            .ok()
            .filter(|p| p.starts_with(root))
            .and_then(|p| {
                (fs::metadata(&p).ok()?.len() <= 1024 * 1024)
                    .then(|| fs::read(p).ok())
                    .flatten()
            });
        match bytes {
            Some(bytes) => json!({"path":name,"sha256":format!("{:x}",Sha256::digest(bytes))}),
            None => json!({"path":name,"sha256":null,"unavailable":true}),
        }
    });
    let detected = ttt_core::browsers().into_iter().find(|b| b.path == browser);
    json!({"version":1,"platform":std::env::consts::OS,"arch":std::env::consts::ARCH,
        "runnerVersion":env!("CARGO_PKG_VERSION"),"artifact":artifact(),"config":config,
        "browser":{"path":browser,"name":detected.as_ref().map(|b| &b.name),
            "version":detected.as_ref().map(|b| &b.version)},
        "limitations":["浏览器版本来自已安装浏览器探测；不等于运行会话握手", "配置依赖、后端、身份与初始夹具需独立留证"]})
}

pub(super) fn stability(root: &Path, captured: &Value, specs: &[Value], truncated: bool) -> Value {
    let mut changed = Vec::new();
    // A newly created, higher-priority config can change execution even when
    // the previously selected file still has identical bytes.
    let selected = ttt_core::inspect_project(root).map(|project| project.config_file);
    if selected.is_err()
        || selected.as_ref().ok().and_then(|name| name.as_deref())
            != captured["config"]["path"].as_str()
    {
        changed.push(json!("活动配置选择"));
    }
    let same_file = |name: &str, expected: &Value| -> bool {
        fs::canonicalize(root.join(name))
            .ok()
            .filter(|p| p.starts_with(root))
            .and_then(|p| {
                (fs::metadata(&p).ok()?.len() <= 1024 * 1024)
                    .then(|| fs::read(p).ok())
                    .flatten()
            })
            .is_some_and(|bytes| {
                expected.as_str() == Some(format!("{:x}", Sha256::digest(bytes)).as_str())
            })
    };
    for spec in specs {
        if spec["overridden"] != true
            && !same_file(spec["path"].as_str().unwrap_or(""), &spec["sha256"])
        {
            changed.push(spec["path"].clone());
        }
    }
    if let Some(name) = captured["config"]["path"].as_str() {
        if !same_file(name, &captured["config"]["sha256"]) {
            changed.push(json!(name));
        }
    }
    json!({"verified":!truncated && !specs.is_empty() && changed.is_empty(),"changed":changed,
        "scope":"运行前后源码和活动配置指纹；不证明运行途中未曾改变，不含配置依赖或后端"})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn disk_changes_missing_sources_and_overrides_have_distinct_evidence() {
        let root = std::env::temp_dir().join(format!("ttt-provenance-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
        fs::write(root.join("case.cy.js"), "original").unwrap();
        fs::write(root.join("cypress.config.js"), "config").unwrap();
        let config = json!({"config":{"path":"cypress.config.js","sha256":format!("{:x}",Sha256::digest(b"config"))}});
        let specs = vec![
            json!({"path":"case.cy.js","sha256":format!("{:x}",Sha256::digest(b"original")),"overridden":false}),
        ];
        assert_eq!(stability(&root, &config, &specs, false)["verified"], true);
        fs::write(root.join("case.cy.js"), "changed").unwrap();
        assert_eq!(
            stability(&root, &config, &specs, false)["changed"],
            json!(["case.cy.js"])
        );
        let mut overlay = specs.clone();
        overlay[0]["overridden"] = json!(true);
        assert_eq!(stability(&root, &config, &overlay, false)["verified"], true);
        fs::remove_file(root.join("cypress.config.js")).unwrap();
        assert_eq!(
            stability(&root, &config, &overlay, false)["verified"],
            false
        );
        assert_eq!(
            stability(&root, &Value::Null, &[], false)["verified"],
            false
        );
        assert_eq!(
            stability(&root, &Value::Null, &overlay, true)["verified"],
            false
        );
        assert_eq!(
            stability(&root, &Value::Null, &overlay, false)["verified"],
            true
        );
        fs::write(root.join("cypress.config.js"), "module.exports={}").unwrap();
        assert_eq!(
            stability(&root, &Value::Null, &overlay, false)["changed"],
            json!(["活动配置选择"])
        );
        fs::remove_dir_all(root).unwrap();
    }
}

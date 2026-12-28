//! Only inspect literal exported options. Never execute project configuration.
use super::Cursor;
use crate::project::RetryConfig;
use std::collections::HashMap;

fn cursor(src: &str) -> Cursor<'_> {
    Cursor {
        src,
        i: 0,
        end: src.len(),
    }
}

fn skip_token(c: &mut Cursor<'_>) -> Result<(), String> {
    match c.peek() {
        Some('(' | '[' | '{' | '\'' | '"' | '`') => c.skip_primary()?,
        _ => {
            c.bump();
        }
    }
    c.skip_ws();
    Ok(())
}

// Skip unrelated options (including setupNodeEvents bodies) as balanced expressions.
fn fields(src: &str) -> Result<HashMap<String, &str>, String> {
    let mut c = cursor(src);
    let mut result = HashMap::new();
    c.skip_ws();
    while c.peek().is_some() {
        let key = if c.at_string() {
            Some(c.parse_string()?)
        } else {
            c.read_ident()
        };
        c.skip_ws();
        let colon = c.eat(':');
        let start = c.i;
        while c.peek().is_some() && c.peek() != Some(',') {
            skip_token(&mut c)?;
        }
        if let Some(key) = key {
            if colon
                || matches!(
                    key.as_str(),
                    "testIsolation" | "retries" | "runMode" | "openMode"
                )
            {
                result.insert(key, c.src[start..c.i].trim());
            }
        }
        c.eat(',');
        c.skip_ws();
    }
    Ok(result)
}

fn count(value: &str) -> Result<u8, String> {
    value
        .parse::<u8>()
        .ok()
        .filter(|n| *n <= 10 && value.bytes().all(|b| b.is_ascii_digit()))
        .ok_or_else(|| "retries 需要 0..10 的静态整数".into())
}

fn retries(value: &str) -> Result<RetryConfig, String> {
    if let Some(inner) = value.strip_prefix('{').and_then(|v| v.strip_suffix('}')) {
        let mut options = fields(inner)?;
        let run_mode = options
            .remove("runMode")
            .map(count)
            .transpose()?
            .unwrap_or(0);
        let open_mode = options
            .remove("openMode")
            .map(count)
            .transpose()?
            .unwrap_or(0);
        if !options.is_empty() {
            return Err("retries 对象仅支持 runMode / openMode".into());
        }
        Ok(RetryConfig {
            run_mode,
            open_mode,
        })
    } else {
        let n = count(value)?;
        Ok(RetryConfig {
            run_mode: n,
            open_mode: n,
        })
    }
}

pub(crate) fn execution_options(clean: &str) -> Result<(bool, RetryConfig), String> {
    let mut c = cursor(clean);
    c.skip_ws();
    while c.peek().is_some() {
        let export = if c.eat_ident("module") {
            c.skip_ws();
            if !c.eat('.') {
                continue;
            }
            c.skip_ws();
            if !c.eat_ident("exports") {
                continue;
            }
            c.skip_ws();
            c.eat('=')
        } else if c.eat_ident("export") {
            c.skip_ws();
            c.eat_ident("default")
        } else {
            false
        };
        if !export {
            skip_token(&mut c)?;
            continue;
        }
        c.skip_ws();
        if c.eat_ident("defineConfig") {
            c.skip_ws();
            c.expect('(')?;
            c.skip_ws();
        }
        if c.peek() != Some('{') {
            break;
        }
        let (start, end) = c.capture_balanced('{', '}')?;
        let mut opts = fields(&clean[start..end])?;
        if let Some(inner) = opts
            .remove("e2e")
            .and_then(|v| v.strip_prefix('{'))
            .and_then(|v| v.strip_suffix('}'))
        {
            opts.extend(fields(inner)?);
        }
        let isolate = match opts.get("testIsolation").copied() {
            None | Some("false") => false,
            Some("true") => true,
            _ => return Err("testIsolation 需要静态 true 或 false".into()),
        };
        return Ok((
            isolate,
            opts.remove("retries")
                .map(retries)
                .transpose()?
                .unwrap_or_default(),
        ));
    }
    Ok(Default::default())
}

#[test]
fn only_literal_exported_execution_settings_apply() {
    let parse = execution_options;
    let src = r#"import {defineConfig} from 'cypress'; const note = 'module.exports={retries:9}';
        export default defineConfig({env:{retries:7}, 'retries':2, testIsolation:false,
        e2e:{setupNodeEvents(on,config){foo({retries:6})},testIsolation:true,retries:{runMode:1,openMode:3}}})"#;
    let (isolate, r) = parse(src).unwrap();
    assert!(isolate);
    assert_eq!((r.run_mode, r.open_mode), (1, 3));
    let (_, r) = parse("module.exports={retries:2}").unwrap();
    assert_eq!((r.run_mode, r.open_mode), (2, 2));
    for setting in [
        "retries:-1",
        "retries:1 + 2",
        "retries:{runMode:11}",
        "testIsolation:'true'",
        "retries:dynamic",
    ] {
        assert!(parse(&format!("module.exports={{{setting}}}")).is_err());
    }
}

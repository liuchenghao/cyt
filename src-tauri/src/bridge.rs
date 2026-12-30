use super::*;

pub(super) fn dispatch(state: &AppState, name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "ai_cypress_install" => Err("Cypress 安装只能从 ttt 桌面主窗口发起。".into()),
        "app_info" => serde_json::to_value(app_info()).map_err(|error| error.to_string()),
        "example_path" => {
            let app = state.app.lock().ok().and_then(|slot| slot.clone());
            runtime::example(app.as_ref()).map(|path| Value::String(path.to_string_lossy().into_owned()))
        },
        "open_project" => {
            let path = args
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            open_project(path).and_then(|info| {
                serde_json::to_value(info).map_err(|error| error.to_string())
            })
        }
        "verify_browser" => {
            let path = args
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            verify_browser(path).map(Value::String)
        }
        "run_specs" => {
            let request: RunRequest = serde_json::from_value(args.get("request").cloned().unwrap_or(Value::Null))
                .map_err(|error| error.to_string())?;
            if request.engine != RunEngine::Rust {
                return Err("项目插件只能从 ttt 桌面主窗口运行。".into());
            }
            execute_run(None, state, request)
        }
        "stop_run" => {
            stop_browser(state);
            Ok(Value::Null)
        }
        "pause_run" => pause(state),
        "resume_run" => {
            state.control.reset();
            Ok(Value::Null)
        }
        "generate_project_documents" => saved_project_documents(state,args["project"].as_str().ok_or("缺少项目目录")?),
        "navigate_test_page" => navigate_page(state, args["url"].as_str().ok_or("缺少链接目标")?),
        "ai_page_context" => page_context(state),
        "ai_page_apply" => apply_page(state, args["script"].as_str().ok_or("缺少页面脚本")?),
        "probe_page_url" => {
            let ignore = args.get("ignoreCertificateErrors").map(|value| value.as_bool().ok_or("证书开关必须是布尔值")).transpose()?.unwrap_or(false);
            probe_page(state, args.get("url").and_then(Value::as_str).ok_or("缺少页面链接")?, ignore)
        }
        name if name.starts_with("ai_") => {
            let payload = args.get("request").unwrap_or(args).clone();
            ai_dispatch(state, name, payload)
        }
        _ => Err(format!("未知命令 {name}")),
    }
}

pub(super) fn start_bridge(state: Arc<AppState>) {
    std::thread::spawn(move || {
        let listener = match TcpListener::bind("127.0.0.1:14721") {
            Ok(listener) => listener,
            Err(error) => {
                eprintln!("命令通道没有监听 127.0.0.1:14721: {error}");
                return;
            }
        };
        for incoming in listener.incoming() {
            let Ok(stream) = incoming else { continue };
            let state = Arc::clone(&state);
            std::thread::spawn(move || serve_bridge(stream, state));
        }
    });
}

pub(super) fn serve_bridge(mut stream: TcpStream, state: Arc<AppState>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let Some((method, path, body)) = read_http(&mut stream) else {
        return;
    };
    if method == "OPTIONS" {
        let _ = write_http(&mut stream, 204, "text/plain", b"");
        return;
    }
    if method == "GET" && path == "/events" {
        serve_events(&mut stream, &state);
        return;
    }
    if method == "POST" && path == "/call" {
        let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let name = payload.get("command").and_then(Value::as_str).unwrap_or("");
        let args = payload.get("args").cloned().unwrap_or_else(|| json!({}));
        let result = dispatch(&state, name, &args);
        let (status, json_body) = match result {
            Ok(data) => (200, json!({ "ok": true, "data": data })),
            Err(error) => (400, json!({ "ok": false, "error": error })),
        };
        let bytes = serde_json::to_vec(&json_body).unwrap_or_else(|_| b"{}".to_vec());
        let _ = write_http(&mut stream, status, "application/json", &bytes);
        return;
    }
    let _ = write_http(&mut stream, 404, "text/plain", b"not found");
}

pub(super) fn serve_events(stream: &mut TcpStream, state: &AppState) {
    let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nAccess-Control-Allow-Origin: *\r\n\r\n";
    if stream.write_all(header.as_bytes()).is_err() {
        return;
    }
    let receiver = state.events.subscribe();
    loop {
        match receiver.recv_timeout(Duration::from_secs(15)) {
            Ok(line) => {
                if stream
                    .write_all(format!("data: {line}\n\n").as_bytes())
                    .is_err()
                {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if stream.write_all(b": ping\n\n").is_err() {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        if stream.flush().is_err() {
            break;
        }
    }
}

pub(super) fn read_http(stream: &mut TcpStream) -> Option<(String, String, Vec<u8>)> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        if buffer.len() > 65_536 {
            return None;
        }
        match stream.read(&mut chunk) {
            Ok(0) => return None,
            Ok(size) => {
                buffer.extend_from_slice(&chunk[..size]);
                if let Some(position) = buffer.windows(4).position(|window| window == b"\r\n\r\n")
                {
                    break position + 4;
                }
            }
            Err(_) => return None,
        }
    };
    let header = String::from_utf8_lossy(&buffer[..header_end]).to_string();
    let mut lines = header.lines();
    let request = lines.next().unwrap_or("");
    let mut content_length = 0usize;
    for line in lines {
        let lower = line.to_ascii_lowercase();
        if let Some(origin) = lower.strip_prefix("origin:") {
            if !matches!(origin.trim(), "http://localhost:14720" | "http://127.0.0.1:14720") {
                return None;
            }
        }
        if let Some(value) = lower.strip_prefix("content-length:") {
            content_length = value.trim().parse().ok()?;
            // Match the Node document command's base64 envelope budget. Never truncate JSON.
            if content_length > 72 * 1024 * 1024 {
                let _ = write_http(stream, 413, "application/json", br#"{"ok":false,"error":"HTTP request exceeds 72 MiB"}"#);
                return None;
            }
        }
    }
    let mut body = buffer[header_end..].to_vec();
    while body.len() < content_length {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return None,
            Ok(size) => body.extend_from_slice(&chunk[..size]),
        }
    }
    body.truncate(content_length);
    let mut parts = request.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("/").to_string();
    Some((method, path, body))
}

pub(super) fn write_http(stream: &mut TcpStream, status: u16, content_type: &str, body: &[u8]) -> std::io::Result<()> {
    let reason = if status == 200 { "OK" } else if status == 204 { "No Content" } else { "Error" };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: content-type\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn document_http_upload_above_one_mib_is_not_truncated() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let reader = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let (method, path, body) = read_http(&mut stream).unwrap();
            assert_eq!(method, "POST");
            assert_eq!(path, "/call");
            let payload: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(payload["args"]["request"]["content"].as_str().unwrap().len(), 2 * 1024 * 1024);
            assert_eq!(payload["args"]["request"]["name"], "需求.html");
        });
        let body = serde_json::to_vec(&json!({"command":"ai_requirements_parse","args":{"request":{"name":"需求.html","content":"x".repeat(2 * 1024 * 1024)}}})).unwrap();
        let mut stream = TcpStream::connect(address).unwrap();
        write!(stream, "POST /call HTTP/1.1\r\nContent-Length: {}\r\n\r\n", body.len()).unwrap();
        stream.write_all(&body).unwrap();
        reader.join().unwrap();
    }

    #[test]
    fn oversized_http_upload_returns_explicit_error_without_reading_or_truncating_body() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let reader = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            assert!(read_http(&mut stream).is_none());
        });
        let mut stream = TcpStream::connect(address).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        write!(stream, "POST /call HTTP/1.1\r\nContent-Length: {}\r\n\r\n", 72 * 1024 * 1024 + 1).unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        assert!(reply.starts_with("HTTP/1.1 413"));
        assert!(reply.contains("72 MiB"));
        reader.join().unwrap();
    }
}


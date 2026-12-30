use super::*;

#[test]
fn webview_visits_create_a_fresh_document_for_same_document_hash_urls() {
    for target in [
        "https://example.test/share/index.html#/article/1",
        "https://example.test/share/index.html#/article/2",
        "https://example.test/share/index.html",
        "https://example.test/other.html#/article/1",
        "https://other.test/share/index.html#/article/1",
        "about:blank",
    ] {
        let current = Arc::new(Mutex::new((
            "https://example.test/share/index.html#/article/1".to_string(),
            false,
            0,
        )));
        let observed = Arc::clone(&current);
        let mut session = ChromeSession::from_script(Box::new(move |expression| {
            let mut page = observed.lock().unwrap();
            if expression == "location.href" { return Ok(json!(page.0)); }
            if expression == "document.readyState" { return Ok(json!("complete")); }
            if expression.contains("dataset.tauriNav='1'") {
                page.1 = true;
                return Ok(json!("1"));
            }
            if expression.contains("dataset.tauriNav || ''") {
                return Ok(json!(if page.1 { "1" } else { "" }));
            }
            if let Some(url) = expression.strip_prefix("location.replace(").and_then(|s| s.strip_suffix(')')) {
                let next: String = serde_json::from_str(url).unwrap();
                // Fragment navigation keeps the same document and marker, even
                // when the fragment is identical. A new document clears it.
                if page.0.split('#').next() != next.split('#').next() {
                    page.1 = false;
                    if next != "about:blank" { page.2 += 1; }
                }
                page.0 = next;
                return Ok(Value::Null);
            }
            panic!("unexpected expression: {expression}");
        }), Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(None)));
        session.navigate(target).unwrap();
        let page = current.lock().unwrap();
        assert_eq!(page.0, target);
        assert!(!page.1, "visit must not retain the old document marker");
        assert_eq!(page.2, usize::from(target != "about:blank"), "visit must load a fresh document, including a changed hash");
    }
}

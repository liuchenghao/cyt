use super::*;

#[test]
fn changing_certificate_policy_discards_the_held_session() {
    let hold = LiveSession::new();
    let browser = Path::new("test-browser");
    let session = || ChromeSession::from_script(
        Box::new(|_| Ok(serde_json::Value::Null)),
        Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(None)),
    );
    hold.store(browser, true, session());
    assert!(hold.take_for(browser, false).is_none(), "cannot reuse a previously insecure session");
    hold.store(browser, false, session());
    assert!(hold.take_for(browser, false).is_some(), "same policy can reuse its session");
    hold.store(browser, false, session());
    assert!(hold.take_for(browser, true).is_none(), "enabling also starts a fresh session");
    hold.store(browser, true, session());
    assert!(hold.take_for(Path::new("other-browser"), true).is_none());
}

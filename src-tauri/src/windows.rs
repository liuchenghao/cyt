use super::*;

pub(super) fn place_main_window(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    window.unminimize()?;
    window.show()?;
    window.set_focus()?;
    #[cfg(target_os = "macos")]
    place_on_main_screen(&window)?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn place_aut_window(window: &WebviewWindow) {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSScreen;
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    let Some(marker) = MainThreadMarker::new() else {
        return;
    };
    let Some(screen) = NSScreen::mainScreen(marker) else {
        return;
    };
    let visible = screen.visibleFrame();
    // AUT 窗口上限提到 1440x900（与 cypress.config.js 的 viewportWidth/Height 一致）：
    // 首页 .table-card 是 min-width:1100px，之前 clamp 到 1100x800 会让页面横向溢出，
    // tooltip/表单校验提示被裁剪，`be.visible` 判负。上限放开后，大屏上窗口能开到
    // 配置的视口尺寸，页面不溢出。
    let width = (visible.size.width - 160.0).clamp(640.0, 1440.0);
    let height = (visible.size.height - 160.0).clamp(480.0, 900.0);
    let frame = NSRect::new(
        NSPoint::new(
            visible.origin.x + visible.size.width - width - 36.0,
            visible.origin.y + 36.0,
        ),
        NSSize::new(width, height),
    );
    let Ok(pointer) = window.ns_window() else {
        return;
    };
    let pointer = pointer as *mut objc2_app_kit::NSWindow;
    if pointer.is_null() {
        return;
    }
    unsafe { &*pointer }.setFrame_display(frame, true);
}

#[cfg(target_os = "macos")]
pub(super) fn place_on_main_screen(window: &tauri::WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSScreen;
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    let marker = MainThreadMarker::new().ok_or("窗口定位不在主线程")?;
    let screen = NSScreen::mainScreen(marker).ok_or("没有主屏幕")?;
    let visible = screen.visibleFrame();
    // 同 place_aut_window：上限提到 1440x900，避免首页在过窄窗口里横向溢出。
    let width = (visible.size.width - 80.0).clamp(720.0, 1440.0);
    let height = (visible.size.height - 80.0).clamp(520.0, 900.0);
    let frame = NSRect::new(
        NSPoint::new(
            visible.origin.x + 40.0,
            visible.origin.y + visible.size.height - height - 40.0,
        ),
        NSSize::new(width, height),
    );
    let pointer = window.ns_window()? as *mut objc2_app_kit::NSWindow;
    if pointer.is_null() {
        return Err("没有原生窗口".into());
    }
    let native = unsafe { &*pointer };
    native.setFrame_display(frame, true);
    let placed = native.frame();
    eprintln!(
        "screen {:.0}x{:.0} at {:.0},{:.0}; window {:.0}x{:.0} at {:.0},{:.0}",
        visible.size.width,
        visible.size.height,
        visible.origin.x,
        visible.origin.y,
        placed.size.width,
        placed.size.height,
        placed.origin.x,
        placed.origin.y
    );
    Ok(())
}


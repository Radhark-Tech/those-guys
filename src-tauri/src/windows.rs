//! The app's windows. The sidecar decides what windows exist (`new BrowserWindow(...)` in the shim); each is a Tauri
//! window labelled `w<id>` showing the app's own page. The window the page is in is how the app call knows who is asking.

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub fn label(id: u64) -> String {
    format!("w{id}")
}

/// The shim's id of the window with this label.
pub fn id_of(label: &str) -> Result<u64, String> {
    label.strip_prefix('w').and_then(|rest| rest.parse().ok()).ok_or_else(|| format!("{label}: not an app window"))
}

fn number(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}
fn flag(value: &Value, key: &str) -> Option<bool> {
    value.get(key).and_then(Value::as_bool)
}

fn window(app: &AppHandle, id: u64) -> Result<WebviewWindow, String> {
    app.get_webview_window(&label(id)).ok_or_else(|| format!("window {id} does not exist"))
}

/// Everything about a window the sidecar's code can see, as it was last known: logical pixels.
fn bounds(window: &WebviewWindow) -> Value {
    let scale = window.scale_factor().unwrap_or(1.0);
    match (window.outer_position(), window.outer_size()) {
        (Ok(position), Ok(size)) => {
            let (position, size) = (position.to_logical::<f64>(scale), size.to_logical::<f64>(scale));
            json!({ "x": position.x, "y": position.y, "width": size.width, "height": size.height })
        }
        _ => Value::Null,
    }
}

pub fn event(app: &AppHandle, id: u64, name: &str, data: Value) {
    let app = app.clone();
    let name = name.to_string();
    tauri::async_runtime::spawn(async move {
        if let Some(state) = app.try_state::<crate::Shared>() {
            state.sidecar.notify("window.event", json!({ "id": id, "name": name, "data": data })).await;
        }
    });
}

pub fn create(app: &AppHandle, id: u64, options: &Value, hash: &str) -> Result<(), String> {
    let quick = options.get("type").and_then(Value::as_str) == Some("panel");
    let show = flag(options, "show").unwrap_or(true);
    let url = if hash.is_empty() { "index.html".to_string() } else { format!("index.html#{hash}") };
    let mut builder = WebviewWindowBuilder::new(app, label(id), WebviewUrl::App(url.into())).title("those guys").visible(show);
    if let (Some(width), Some(height)) = (number(options, "width"), number(options, "height")) {
        builder = builder.inner_size(width, height);
    }
    if let (Some(width), Some(height)) = (number(options, "minWidth"), number(options, "minHeight")) {
        builder = builder.min_inner_size(width, height);
    }
    if let (Some(x), Some(y)) = (number(options, "x"), number(options, "y")) {
        builder = builder.position(x, y);
    }
    if flag(options, "frame") == Some(false) {
        builder = builder.decorations(false);
    }
    if let Some(resizable) = flag(options, "resizable") {
        builder = builder.resizable(resizable);
    }
    if let Some(on) = flag(options, "alwaysOnTop") {
        builder = builder.always_on_top(on);
    }
    if let Some(skip) = flag(options, "skipTaskbar") {
        builder = builder.skip_taskbar(skip);
    }
    if flag(options, "fullscreenable") == Some(false) {
        builder = builder.fullscreen(false);
    }
    if std::env::var_os("TG_BENCH").is_some() {
        builder = builder.initialization_script("window.__TG_BENCH__ = true");
    }
    // the window only ever shows the app's own page: a link clicked anywhere (a meeting summary, a PR body) opens in the
    // browser instead of replacing the app; about: is the review's sandboxed srcdoc frame, dev_url the dev server (any port)
    let dev_url = app.config().build.dev_url.clone().filter(|_| cfg!(debug_assertions));
    builder = builder
        .on_navigation(move |url| {
            let dev = dev_url.as_ref().is_some_and(|d| d.origin() == url.origin());
            let app = dev || matches!(url.scheme(), "tauri" | "about" | "blob" | "data") || url.host_str() == Some("tauri.localhost");
            if !app && matches!(url.scheme(), "http" | "https") {
                let _ = crate::native::open_external(url.as_str());
            }
            app
        })
        .on_new_window(|url, _| {
            if matches!(url.scheme(), "http" | "https" | "mailto") {
                let _ = crate::native::open_external(url.as_str());
            }
            tauri::webview::NewWindowResponse::Deny
        });
    // the page keeps painting while the window is behind others: shells and agents stream into it
    builder = builder.background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
    #[cfg(target_os = "macos")]
    {
        if options.get("titleBarStyle").and_then(Value::as_str) == Some("hiddenInset") {
            builder = builder.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
            if let (Some(x), Some(y)) = (options.pointer("/trafficLightPosition/x").and_then(Value::as_f64), options.pointer("/trafficLightPosition/y").and_then(Value::as_f64)) {
                builder = builder.traffic_light_position(LogicalPosition::new(x, y));
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Windows: the page draws the caption buttons (see src/bridge), so the native bar goes
        if options.get("titleBarStyle").and_then(Value::as_str) == Some("hidden") {
            builder = builder.decorations(false);
        }
    }
    // the meeting bar: see-through, its page draws the pill or card and the shadow
    if quick && flag(options, "transparent") == Some(true) {
        builder = builder.transparent(true).shadow(false);
    }
    crate::trace("window: building");
    let window = builder.build().map_err(|error| error.to_string())?;
    crate::trace("window: built");
    #[cfg(target_os = "macos")]
    let _ = window.with_webview(|webview| no_siri(webview.inner().cast()));
    if show {
        let _ = window.show().and_then(|_| window.set_focus());
    }
    let handle = app.clone();
    let was_full = std::sync::atomic::AtomicBool::new(false);
    window.on_window_event(move |event| match event {
        WindowEvent::Focused(on) => crate::windows::event(&handle, id, if *on { "focus" } else { "blur" }, Value::Null),
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            if let Some(window) = handle.get_webview_window(&label(id)) {
                let full = window.is_fullscreen().unwrap_or(false);
                if full != was_full.swap(full, std::sync::atomic::Ordering::SeqCst) {
                    crate::windows::event(&handle, id, if full { "enter-full-screen" } else { "leave-full-screen" }, Value::Null);
                }
                crate::windows::event(&handle, id, "moved", json!({ "bounds": bounds(&window) }));
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            // the sidecar decides: the app hides its window instead of closing it
            api.prevent_close();
            let (handle, ) = (handle.clone(),);
            tauri::async_runtime::spawn(async move {
                let Some(state) = handle.try_state::<crate::Shared>() else { return };
                let answer = state.sidecar.request("window.close", json!({ "id": id })).await;
                if answer.ok().and_then(|v| v.get("close").and_then(Value::as_bool)).unwrap_or(true) {
                    if let Some(window) = handle.get_webview_window(&label(id)) {
                        let _ = window.destroy();
                    }
                }
            });
        }
        WindowEvent::Destroyed => crate::windows::event(&handle, id, "closed", Value::Null),
        _ => {}
    });
    Ok(())
}

/// `win.<method>(...args)` from the sidecar.
pub fn call(app: &AppHandle, id: u64, method: &str, args: &[Value]) -> Result<(), String> {
    let window = window(app, id)?;
    let arg_bool = |at: usize| args.get(at).and_then(Value::as_bool).unwrap_or(false);
    let result = match method {
        "show" => window.show().and_then(|_| window.set_focus()),
        // shown without taking the keyboard where the platform lets us
        "showInactive" => window.show(),
        "hide" => window.hide(),
        "focus" => window.set_focus(),
        "minimize" => window.minimize(),
        "restore" => window.unminimize(),
        "close" => window.close(),
        "destroy" => window.destroy(),
        "setFullScreen" => window.set_fullscreen(arg_bool(0)),
        "setAlwaysOnTop" => window.set_always_on_top(arg_bool(0)),
        "setVisibleOnAllWorkspaces" => window.set_visible_on_all_workspaces(arg_bool(0)),
        "setContentProtection" => window.set_content_protected(arg_bool(0)),
        "setBounds" => {
            let bounds = args.first().cloned().unwrap_or(Value::Null);
            let (x, y, width, height) = (number(&bounds, "x"), number(&bounds, "y"), number(&bounds, "width"), number(&bounds, "height"));
            if let (Some(width), Some(height)) = (width, height) {
                let _ = window.set_size(LogicalSize::new(width, height));
            }
            if let (Some(x), Some(y)) = (x, y) {
                let _ = window.set_position(LogicalPosition::new(x, y));
            }
            Ok(())
        }
        // Windows' caption buttons are the page's own (src/bridge), so there is no overlay to tint
        "setTitleBarOverlay" => Ok(()),
        other => return Err(format!("window.{other}: sem suporte")),
    };
    result.map_err(|error| error.to_string())
}

/// What the page hears: `window.tg.on` gets `(channel, payload)`.
pub fn send(app: &AppHandle, id: u64, channel: &str, payload: Value) -> Result<(), String> {
    app.emit_to(label(id), "tg:event", json!([channel, payload])).map_err(|error| error.to_string())
}

/// The edit commands of a page, for a window whose app is not the active one.
pub fn edit(app: &AppHandle, id: u64, action: &str) -> Result<(), String> {
    let script = match action {
        "copy" | "cut" | "undo" | "redo" | "selectAll" => format!("document.execCommand({:?})", action),
        _ => return Ok(()),
    };
    window(app, id)?.eval(&script).map_err(|error| error.to_string())
}

/// macOS 27's "Write with Siri" glyph at the caret of every text field: WebKit says yes to it for any editable focus, and
/// neither `writingsuggestions` nor the configuration's `writingToolsBehavior` stops it. Answering NO to
/// `allowsWritingToolsAffordance` on wry's WKWebView subclass does, for every window (the class is shared).
#[cfg(target_os = "macos")]
fn no_siri(webview: *mut objc2::runtime::AnyObject) {
    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    unsafe extern "C-unwind" fn no(_this: *mut AnyObject, _cmd: Sel) -> Bool {
        Bool::NO
    }
    unsafe {
        // `class`, not `object_getClass`: KVO would hand back its private subclass
        let class: *const AnyClass = objc2::msg_send![webview, class];
        let imp: Imp = std::mem::transmute(no as unsafe extern "C-unwind" fn(*mut AnyObject, Sel) -> Bool);
        objc2::ffi::class_replaceMethod(class as *mut AnyClass, objc2::sel!(allowsWritingToolsAffordance), imp, c"B@:".as_ptr());
    }
}

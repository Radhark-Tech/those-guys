//! What the sidecar cannot do from bun: the clipboard, notifications (with a click that comes back), pictures, the
//! keychain, keeping the machine awake, permissions, and the screens.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{collections::HashMap, io::Cursor, sync::Mutex};
use tauri::{AppHandle, Manager};

fn text<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    params.get(key).and_then(Value::as_str).ok_or_else(|| format!("missing {key}"))
}

// ---- clipboard ------------------------------------------------------------------------------------------------------

pub fn clipboard_text(value: &str) -> Result<(), String> {
    arboard::Clipboard::new().and_then(|mut clipboard| clipboard.set_text(value.to_string())).map_err(|e| e.to_string())
}

pub fn clipboard_image(png_base64: &str) -> Result<(), String> {
    let bytes = STANDARD.decode(png_base64).map_err(|e| e.to_string())?;
    let rgba = image::load_from_memory(&bytes).map_err(|e| e.to_string())?.to_rgba8();
    let data = arboard::ImageData { width: rgba.width() as usize, height: rgba.height() as usize, bytes: rgba.into_raw().into() };
    arboard::Clipboard::new().and_then(|mut clipboard| clipboard.set_image(data)).map_err(|e| e.to_string())
}

// ---- pictures -------------------------------------------------------------------------------------------------------

/// `{ path | data (base64), format: 'png' | 'jpeg', quality }` → the converted picture, base64.
pub fn convert_image(params: &Value) -> Result<Value, String> {
    let source = if let Some(path) = params.get("path").and_then(Value::as_str) {
        image::open(path).map_err(|e| e.to_string())?
    } else {
        let bytes = STANDARD.decode(text(params, "data")?).map_err(|e| e.to_string())?;
        image::load_from_memory(&bytes).map_err(|e| e.to_string())?
    };
    let mut out = Cursor::new(Vec::new());
    match params.get("format").and_then(Value::as_str) {
        Some("jpeg") => {
            let quality = params.get("quality").and_then(Value::as_u64).unwrap_or(80).clamp(1, 100) as u8;
            let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality);
            source.to_rgb8().write_with_encoder(encoder).map_err(|e| e.to_string())?;
        }
        _ => source.write_to(&mut out, image::ImageFormat::Png).map_err(|e| e.to_string())?,
    }
    Ok(Value::String(STANDARD.encode(out.into_inner())))
}

// ---- notifications --------------------------------------------------------------------------------------------------

pub fn notify(app: &AppHandle, params: &Value) -> Result<(), String> {
    let id = params.get("id").and_then(Value::as_u64).unwrap_or(0);
    let title = text(params, "title")?.to_string();
    let body = params.get("body").and_then(Value::as_str).unwrap_or("").to_string();
    let silent = params.get("silent").and_then(Value::as_bool).unwrap_or(false);
    #[cfg(target_os = "macos")]
    if crate::notify_mac::bundled() {
        crate::notify_mac::show(id, &title, &body, silent);
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        // dev (no app bundle): the old API, which current macOS mostly ignores
        let app = app.clone();
        // Waits for the click on its own thread; the click is told to the app's logic, which brings the window up.
        std::thread::spawn(move || {
            let _ = mac_notification_sys::set_application("com.thoseguys.app");
            let mut notification = mac_notification_sys::Notification::new();
            notification.title(&title).message(&body).wait_for_click(true);
            // the system sound, as Electron's notifications had, unless asked for none
            if !silent {
                notification.sound(mac_notification_sys::Sound::Default);
            }
            match notification.send() {
                Ok(mac_notification_sys::NotificationResponse::Click) => {
                    tauri::async_runtime::spawn(async move {
                        if let Some(state) = app.try_state::<crate::Shared>() {
                            state.sidecar.notify("notify.click", json!({ "id": id })).await;
                        }
                    });
                }
                Ok(_) => {}
                Err(error) => eprintln!("those-guys: notification not shown: {error}"),
            }
        });
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        use tauri_plugin_notification::NotificationExt;
        let _ = (id, silent);
        app.notification().builder().title(title).body(body).show().map_err(|e| e.to_string())
    }
}

// ---- the keychain ---------------------------------------------------------------------------------------------------

/// The key tokens on disk are sealed with (base64, 32 bytes): made once, then kept in the system keychain.
pub fn secret_key() -> Result<Value, String> {
    let entry = keyring::Entry::new("com.thoseguys.app", "token-key").map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(existing) => return Ok(Value::String(existing)),
        Err(keyring::Error::NoEntry) => {}
        Err(error) => return Err(error.to_string()), // there is one, and it can't be read now: not a reason to make a new key over it
    }
    let mut key = Vec::with_capacity(32);
    key.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    key.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    let encoded = STANDARD.encode(key);
    entry.set_password(&encoded).map_err(|e| e.to_string())?;
    Ok(Value::String(encoded))
}

// ---- awake ----------------------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct Awake(Mutex<HashMap<u64, keepawake::KeepAwake>>);

impl Awake {
    pub fn block(&self, id: u64) {
        if let Ok(handle) = keepawake::Builder::default().display(true).idle(true).reason("those guys: keep awake").app_name("Those guys").create() {
            self.0.lock().unwrap().insert(id, handle);
        }
    }
    pub fn unblock(&self, id: u64) {
        self.0.lock().unwrap().remove(&id);
    }
}

// ---- permissions ----------------------------------------------------------------------------------------------------

#[cfg(target_os = "macos")]
mod mac {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        pub fn CGPreflightScreenCaptureAccess() -> bool;
        pub fn CGRequestScreenCaptureAccess() -> bool;
    }
}

pub fn permissions() -> Value {
    #[cfg(target_os = "macos")]
    {
        let screen = if unsafe { mac::CGPreflightScreenCaptureAccess() } { "granted" } else { "denied" };
        json!({ "screen": screen, "microphone": crate::mic::status() })
    }
    #[cfg(not(target_os = "macos"))]
    json!({ "screen": "granted", "microphone": "granted" })
}

/// Asking once puts the app in the system's list, where the person turns it on.
pub async fn ask_permission(kind: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        if kind == "screen" {
            return tauri::async_runtime::spawn_blocking(|| unsafe { mac::CGRequestScreenCaptureAccess() }).await.unwrap_or(false);
        }
        return crate::mic::request().await;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = kind;
        true
    }
}

// ---- screens --------------------------------------------------------------------------------------------------------

/// The screens in logical pixels.
pub fn displays(app: &AppHandle) -> Value {
    let list = app.available_monitors().unwrap_or_default();
    let rect = |x: f64, y: f64, w: f64, h: f64| json!({ "x": x.round(), "y": y.round(), "width": w.round(), "height": h.round() });
    Value::Array(
        list.iter()
            .map(|monitor| {
                let scale = monitor.scale_factor();
                let (p, s) = (monitor.position().to_logical::<f64>(scale), monitor.size().to_logical::<f64>(scale));
                let work = monitor.work_area();
                let (wp, ws) = (work.position.to_logical::<f64>(scale), work.size.to_logical::<f64>(scale));
                json!({ "bounds": rect(p.x, p.y, s.width, s.height), "workArea": rect(wp.x, wp.y, ws.width, ws.height) })
            })
            .collect(),
    )
}

pub fn cursor(app: &AppHandle) -> Value {
    let Ok(point) = app.cursor_position() else { return json!({ "x": 0, "y": 0 }) };
    let scale = app.monitor_from_point(point.x, point.y).ok().flatten().map(|m| m.scale_factor()).unwrap_or(1.0);
    json!({ "x": (point.x / scale).round(), "y": (point.y / scale).round() })
}

// ---- opening things -------------------------------------------------------------------------------------------------

pub fn open_external(url: &str) -> Result<(), String> {
    opener::open_browser(url).map_err(|e| e.to_string())
}

pub fn open_path(path: &str) -> Result<(), String> {
    opener::open(path).map_err(|e| e.to_string())
}

pub fn reveal(path: &str) -> Result<(), String> {
    opener::reveal(path).map_err(|e| e.to_string())
}

/// Already gone counts as trashed. On macOS through NSFileManager, not Finder: Finder's AppleScript hangs ~2 minutes on a
/// symlink and needs Automation permission (no "Put back", the price).
pub fn trash_item(path: impl AsRef<std::path::Path>) -> Result<(), String> {
    let path = path.as_ref();
    if path.symlink_metadata().is_err() {
        return Ok(());
    }
    #[allow(unused_mut)]
    let mut context = trash::TrashContext::default();
    #[cfg(target_os = "macos")]
    {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        context.set_delete_method(DeleteMethod::NsFileManager);
    }
    context.delete(path).map_err(|e| e.to_string())
}

pub fn play_sound(sound: &str) {
    #[cfg(target_os = "macos")]
    {
        let file = match sound {
            "Beep" => "Morse",
            "Ding" => "Glass",
            "Low bass" => "Basso",
            _ => "Ping",
        };
        let _ = std::process::Command::new("afplay")
            .arg(format!("/System/Library/Sounds/{file}.aiff"))
            .spawn();
    }
    #[cfg(not(target_os = "macos"))]
    let _ = sound;
}

/// Calls one of the widget library's functions (resources/widgets/Reload.swift). WidgetKit only takes these from the
/// app's own process, so the library is loaded into it; the dev app has none and gets an error.
#[cfg(target_os = "macos")]
pub fn widgets(app: &AppHandle, name: &str) -> Result<i32, String> {
    static LIB: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    let lib = *LIB.get_or_init(|| {
        let path = app.path().resource_dir().map(|d| d.join("widgets/libtgwidgets.dylib")).unwrap_or_default();
        let path = std::ffi::CString::new(path.display().to_string()).unwrap_or_default();
        unsafe { libc::dlopen(path.as_ptr(), libc::RTLD_NOW) as usize }
    });
    if lib == 0 {
        return Err("no widget library".into());
    }
    let name = std::ffi::CString::new(name).map_err(|e| e.to_string())?;
    let f = unsafe { libc::dlsym(lib as *mut libc::c_void, name.as_ptr()) };
    if f.is_null() {
        return Err("no such widget function".into());
    }
    let f: extern "C" fn() -> i32 = unsafe { std::mem::transmute(f) };
    Ok(f())
}

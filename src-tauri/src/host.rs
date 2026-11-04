//! What the sidecar may ask of the shell: one method name per thing the app's logic needs from the OS.

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

fn text<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    params.get(key).and_then(Value::as_str).ok_or_else(|| format!("missing {key}"))
}
fn number(params: &Value, key: &str) -> Result<u64, String> {
    params.get(key).and_then(Value::as_u64).ok_or_else(|| format!("missing {key}"))
}
fn list<'a>(params: &'a Value, key: &str) -> &'a [Value] {
    params.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// Runs `work` off the async runtime's threads: the keychain, the clipboard, the file manager and the system's permission
/// checks can wait on the OS (a keychain prompt waits on the person), and a thread that waits is a thread that does not
/// read the sidecar, which would hold the whole app up with it.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|e| e.to_string())
}

pub async fn handle(app: AppHandle, method: String, params: Value) -> Result<Value, String> {
    let state = app.state::<crate::Shared>();
    let ok = |()| Value::Null;
    match method.as_str() {
        // windows
        "window.create" => {
            let hash = params.get("hash").and_then(Value::as_str).unwrap_or("").to_string();
            let (id, options) = (number(&params, "id")?, params.get("options").cloned().unwrap_or(Value::Null));
            let handle = app.clone();
            // creating a window belongs on the main thread
            let (tx, rx) = tokio::sync::oneshot::channel();
            app.run_on_main_thread(move || {
                let _ = tx.send(crate::windows::create(&handle, id, &options, &hash));
            })
            .map_err(|e| e.to_string())?;
            rx.await.map_err(|e| e.to_string())?.map(ok)
        }
        "window.call" => crate::windows::call(&app, number(&params, "id")?, text(&params, "method")?, list(&params, "args")).map(ok),
        "window.send" => crate::windows::send(&app, number(&params, "id")?, text(&params, "channel")?, params.get("payload").cloned().unwrap_or(Value::Null)).map(ok),
        "window.edit" => crate::windows::edit(&app, number(&params, "id")?, text(&params, "action")?).map(ok),
        "card.render" => {
            let (title, meta) = (text(&params, "title")?.to_string(), text(&params, "meta")?.to_string());
            let png = tauri::async_runtime::spawn_blocking(move || crate::card::render(&title, &meta)).await.map_err(|e| e.to_string())??;
            Ok(Value::String(base64::Engine::encode(&base64::engine::general_purpose::STANDARD, png)))
        }
        // the PATH the person's login shell has, for the terminals (the sidecar asks the shell once, packaged)
        "shell.path" => {
            crate::pty::set_login_path(text(&params, "path")?);
            Ok(Value::Null)
        }
        // the macOS widgets: redraw them from widgets.json, and how many are on screen
        #[cfg(target_os = "macos")]
        "widgets.reload" => crate::native::widgets(&app, "tg_widgets_reload").map(|_| Value::Null),
        #[cfg(target_os = "macos")]
        "widgets.installed" => {
            let app = app.clone();
            blocking(move || crate::native::widgets(&app, "tg_widgets_installed")).await?.map(Value::from)
        }
        // the app
        "app.requestQuit" => {
            crate::request_quit(&app);
            Ok(Value::Null)
        }
        "app.installOnExit" => {
            *state.installer.lock().unwrap() = Some(text(&params, "path")?.into());
            Ok(Value::Null)
        }
        "app.exit" => {
            crate::quit(&app, params.get("code").and_then(Value::as_i64).unwrap_or(0) as i32);
            Ok(Value::Null)
        }
        // menus and the tray
        "menu.set" => crate::menus::set_menu(&app, list(&params, "template")).map(ok),
        "tray.create" => crate::menus::set_tray(&app, params.get("icon").and_then(Value::as_str), None, None).map(ok),
        "tray.tooltip" => crate::menus::set_tray(&app, None, params.get("text").and_then(Value::as_str), None).map(ok),
        "tray.menu" => crate::menus::set_tray(&app, None, None, Some(list(&params, "template"))).map(ok),
        // dialogs and the file manager
        "dialog.open" => crate::dialogs::open(app.clone(), params).await,
        "dialog.message" => crate::dialogs::message(app.clone(), params).await,
        "shell.openExternal" => {
            let url = text(&params, "url")?;
            if !(url.starts_with("http:") || url.starts_with("https:") || url.starts_with("mailto:") || url.starts_with("x-apple.systempreferences:") || url.starts_with("ms-settings:")) {
                return Err(format!("{url}: only web and system-settings links are allowed"));
            }
            let url = url.to_string();
            blocking(move || crate::native::open_external(&url)).await?.map(ok)
        }
        "shell.openPath" => {
            let path = text(&params, "path")?.to_string();
            blocking(move || crate::native::open_path(&path)).await?.map(|_| json!(""))
        }
        "shell.showItemInFolder" => {
            let path = text(&params, "path")?.to_string();
            blocking(move || crate::native::reveal(&path)).await?.map(ok)
        }
        "shell.trashItem" => {
            let path = text(&params, "path")?.to_string();
            blocking(move || crate::native::trash_item(&path)).await?.map(ok)
        }
        // clipboard, pictures, notifications
        "clipboard.writeText" => {
            let value = text(&params, "text")?.to_string();
            blocking(move || crate::native::clipboard_text(&value)).await?.map(ok)
        }
        "clipboard.writeImage" => {
            let png = text(&params, "png")?.to_string();
            blocking(move || crate::native::clipboard_image(&png)).await?.map(ok)
        }
        "image.convert" => blocking(move || crate::native::convert_image(&params)).await?,
        "notify.show" => crate::native::notify(&app, &params).map(ok),
        // the machine
        "power.block" => {
            state.awake.block(number(&params, "id")?);
            Ok(Value::Null)
        }
        "power.unblock" => {
            state.awake.unblock(number(&params, "id")?);
            Ok(Value::Null)
        }
        "perm.get" => blocking(crate::native::permissions).await,
        "perm.ask" => Ok(json!(crate::native::ask_permission(text(&params, "kind")?).await)),
        "screen.cursor" => Ok(crate::native::cursor(&app)),
        "secret.key" => blocking(crate::native::secret_key).await?,
        // shells
        "pty.create" => state.ptys.create(&app, &params).map(Value::String),
        "pty.write" => {
            state.ptys.write(text(&params, "id")?, text(&params, "data")?);
            Ok(Value::Null)
        }
        "pty.resize" => {
            state.ptys.resize(text(&params, "id")?, number(&params, "cols")? as u16, number(&params, "rows")? as u16);
            Ok(Value::Null)
        }
        "pty.buffer" => Ok(Value::String(state.ptys.buffer(text(&params, "id")?))),
        "pty.list" => Ok(json!(state.ptys.list())),
        "pty.kill" => {
            state.ptys.kill(text(&params, "id")?);
            Ok(Value::Null)
        }
        "pty.killAll" => {
            let handle = app.clone();
            tauri::async_runtime::spawn_blocking(move || handle.state::<crate::Shared>().ptys.kill_all()).await.map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "pty.busy" => {
            let ids: Vec<String> = list(&params, "ids").iter().filter_map(Value::as_str).map(str::to_string).collect();
            let handle = app.clone();
            let busy = tauri::async_runtime::spawn_blocking(move || handle.state::<crate::Shared>().ptys.busy(&ids)).await.map_err(|e| e.to_string())?;
            Ok(json!(busy))
        }
        other => Err(format!("unknown method: {other}")),
    }
}

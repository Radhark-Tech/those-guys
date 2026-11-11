//! Open-folder and message dialogs for the sidecar's `dialog.showOpenDialog` and `dialog.showMessageBox`.

use serde_json::{json, Value};
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};

pub async fn open(app: AppHandle, params: Value) -> Result<Value, String> {
    let options = params.get("options").cloned().unwrap_or(Value::Null);
    let properties: Vec<String> = options.get("properties").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
    tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app.dialog().file();
        if let Some(title) = options.get("message").and_then(Value::as_str).or_else(|| options.get("title").and_then(Value::as_str)) {
            dialog = dialog.set_title(title);
        }
        if let Some(start) = options.get("defaultPath").and_then(Value::as_str) {
            dialog = dialog.set_directory(start);
        }
        let picked: Vec<String> = if properties.iter().any(|p| p == "openDirectory") {
            dialog.blocking_pick_folder().into_iter().filter_map(|path| path.into_path().ok()).map(|p| p.display().to_string()).collect()
        } else if properties.iter().any(|p| p == "multiSelections") {
            dialog.blocking_pick_files().into_iter().flatten().filter_map(|path| path.into_path().ok()).map(|p| p.display().to_string()).collect()
        } else {
            dialog.blocking_pick_file().into_iter().filter_map(|path| path.into_path().ok()).map(|p| p.display().to_string()).collect()
        };
        json!({ "canceled": picked.is_empty(), "filePaths": picked })
    })
    .await
    .map_err(|error| error.to_string())
}

/// `{ response }`: the index of the button pressed. The platform's dialog takes up to three custom buttons.
pub async fn message(app: AppHandle, params: Value) -> Result<Value, String> {
    let options = params.get("options").cloned().unwrap_or(Value::Null);
    tauri::async_runtime::spawn_blocking(move || {
        let text = |key: &str| options.get(key).and_then(Value::as_str).unwrap_or("").to_string();
        let buttons: Vec<String> = options.get("buttons").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
        let (message, detail) = (text("message"), text("detail"));
        let kind = match options.get("type").and_then(Value::as_str) {
            Some("error") => MessageDialogKind::Error,
            Some("warning") => MessageDialogKind::Warning,
            _ => MessageDialogKind::Info,
        };
        let shown: Vec<String> = if buttons.is_empty() { vec!["OK".into()] } else { buttons.iter().take(3).cloned().collect() };
        let mut dialog = app.dialog().message(if detail.is_empty() { message.clone() } else { detail }).title(message).kind(kind);
        dialog = dialog.buttons(match shown.as_slice() {
            [a] => MessageDialogButtons::OkCustom(a.clone()),
            [a, b] => MessageDialogButtons::OkCancelCustom(a.clone(), b.clone()),
            [a, b, c, ..] => MessageDialogButtons::YesNoCancelCustom(a.clone(), b.clone(), c.clone()),
            [] => MessageDialogButtons::Ok,
        });
        let cancel = options.get("cancelId").and_then(Value::as_u64).unwrap_or(0) as usize;
        let response = match dialog.blocking_show_with_result() {
            MessageDialogResult::Custom(label) => shown.iter().position(|b| *b == label).unwrap_or(cancel),
            MessageDialogResult::Yes | MessageDialogResult::Ok => 0,
            MessageDialogResult::No => 1,
            MessageDialogResult::Cancel => cancel,
        };
        json!({ "response": response })
    })
    .await
    .map_err(|error| error.to_string())
}

/// The page reads the source through its scoped file provider; only the user chooses the destination.
pub async fn save_copy(app: AppHandle, args: &[Value]) -> Result<Value, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let name = args.first().and_then(Value::as_str).ok_or("missing filename")?;
    let name = name.rsplit(['/', '\\']).next().filter(|s| !s.is_empty()).unwrap_or("file").to_string();
    let encoded = args.get(1).and_then(|v| v.get("$bytes")).and_then(Value::as_str).ok_or("invalid data")?;
    let bytes = STANDARD.decode(encoded).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let Some(picked) = app.dialog().file().set_file_name(&name).blocking_save_file() else {
            return Ok(Value::Bool(false));
        };
        let path = picked.into_path().map_err(|e| e.to_string())?;
        std::fs::write(path, bytes).map_err(|e| e.to_string())?;
        Ok(Value::Bool(true))
    }).await.map_err(|e| e.to_string())?
}

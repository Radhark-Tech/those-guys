//! `tg-asset://look/<file>`, `img/<name>`, `out/<pid>/<name>`, `meet/<id>/<file>`: read-only files the page shows (imported
//! themes, pasted images, agent output, meeting snapshots). The sidecar knows where they are; this asks it and answers.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{http::Response, Manager, UriSchemeContext, UriSchemeResponder, Wry};

/// WebView2 and Android serve custom schemes as `http://tg-asset.localhost/<host>/<path>`; everywhere else it is `tg-asset://<host>/<path>`.
fn canonical(uri: &str) -> String {
    match uri.strip_prefix("http://tg-asset.localhost/").or_else(|| uri.strip_prefix("https://tg-asset.localhost/")) {
        Some(rest) => format!("tg-asset://{rest}"),
        None => uri.to_string(),
    }
}

pub fn handle(context: UriSchemeContext<'_, Wry>, request: tauri::http::Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = context.app_handle().clone();
    let url = canonical(&request.uri().to_string());
    #[cfg(debug_assertions)]
    eprintln!("tg-asset: {url}");
    tauri::async_runtime::spawn(async move {
        let reply = async {
            let state = app.try_state::<crate::Shared>().ok_or("sem estado")?;
            let sidecar = Arc::clone(&state.sidecar);
            sidecar.when_up().await;
            sidecar.request("asset", json!({ "url": url })).await
        }
        .await;
        let response = match reply {
            Ok(value) => {
                let status = value.get("status").and_then(Value::as_u64).unwrap_or(500) as u16;
                let kind = value.get("type").and_then(Value::as_str).unwrap_or("application/octet-stream").to_string();
                let body = value.get("body").and_then(Value::as_str).and_then(|b| STANDARD.decode(b).ok()).unwrap_or_default();
                Response::builder().status(status).header("content-type", kind).header("access-control-allow-origin", "*").body(body)
            }
            Err(error) => {
                #[cfg(debug_assertions)]
                eprintln!("tg-asset: {error}");
                let _ = error;
                Response::builder().status(404).body(Vec::new())
            }
        };
        responder.respond(response.unwrap_or_else(|_| Response::new(Vec::new())));
    });
}

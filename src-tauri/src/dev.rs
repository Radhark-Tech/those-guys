#![cfg_attr(not(debug_assertions), allow(dead_code))]
//! Development only: `TG_DEV_PORT=9555` opens a local socket that runs a line of JavaScript in a window and answers with
//! its result as JSON (`echo 'document.title' | nc 127.0.0.1 9555`), because WebKit's webview has no remote debugging port.

use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::oneshot,
};

fn waiting() -> &'static Mutex<HashMap<u64, oneshot::Sender<String>>> {
    static WAITING: OnceLock<Mutex<HashMap<u64, oneshot::Sender<String>>>> = OnceLock::new();
    WAITING.get_or_init(|| Mutex::new(HashMap::new()))
}

/// What the page sends back (see `eval`).
#[tauri::command]
pub fn dev_result(id: u64, value: String) {
    if let Some(tx) = waiting().lock().unwrap().remove(&id) {
        let _ = tx.send(value);
    }
}

pub fn serve(app: AppHandle) {
    let Some(port) = std::env::var("TG_DEV_PORT").ok().and_then(|p| p.parse::<u16>().ok()) else { return };
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = TcpListener::bind(("127.0.0.1", port)).await else { return };
        let mut next = 1u64;
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { continue };
            let app = app.clone();
            let id = next;
            next += 1;
            tauri::async_runtime::spawn(async move {
                let mut code = String::new();
                let _ = socket.read_to_string(&mut code).await;
                let answer = run(&app, id, code.trim()).await;
                let _ = socket.write_all(answer.as_bytes()).await;
            });
        }
    });
}

async fn run(app: &AppHandle, id: u64, code: &str) -> String {
    let (label, code) = match code.split_once("::") {
        Some((label, rest)) if label.starts_with('w') && label.len() < 6 => (label.to_string(), rest),
        _ => ("w1".to_string(), code),
    };
    let Some(window) = app.get_webview_window(&label) else { return format!("{{\"error\":\"no window {label}\"}}") };
    let (tx, rx) = oneshot::channel();
    waiting().lock().unwrap().insert(id, tx);
    let script = format!(
        "(async () => {{ let out; try {{ out = JSON.stringify(await (async () => {{ return ({code}); }})()) ?? 'null'; }} catch (e) {{ out = JSON.stringify({{ error: String(e) }}); }} window.__TAURI_INTERNALS__.invoke('dev_result', {{ id: {id}, value: out }}); }})()"
    );
    if window.eval(&script).is_err() {
        return "{\"error\":\"eval failed\"}".into();
    }
    match tokio::time::timeout(Duration::from_secs(15), rx).await {
        Ok(Ok(value)) => serde_json::from_str::<Value>(&value).map(|v| v.to_string()).unwrap_or(value),
        _ => "{\"error\":\"timeout\"}".into(),
    }
}

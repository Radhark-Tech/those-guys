//! The app's page served to a browser, for a phone that reaches the Mac through HostApp. Off unless HostApp started the
//! app with `HOSTAPP_WEB_PORT`: then this listens on that loopback port, and HostApp (which has already checked who is
//! asking) is its only way in, so every request must carry the `HOSTAPP_WEB_SECRET` HostApp was given.
//!
//! The browser is one more view of this running app, not a second app: its calls run through the same `tg_call` as the
//! window's (so the shells, chats and files are the ones on this Mac), and every `tg:event` the shell emits is mirrored
//! to it.

use axum::{
    extract::{Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Json, Router,
};
use futures_util::{stream, Stream, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{convert::Infallible, path::PathBuf, sync::Arc};
use tauri::{AppHandle, Listener, Manager};
use tokio::sync::broadcast;
use tokio_stream::wrappers::{errors::BroadcastStreamRecvError, BroadcastStream};

/// The header HostApp adds to every request it forwards.
const SECRET_HEADER: &str = "x-hostapp-web-secret";

#[derive(Clone)]
struct Web {
    app: AppHandle,
    secret: Arc<str>,
    events: broadcast::Sender<String>,
}

/// Where HostApp asked the app to serve its page, and the secret that goes with it.
pub fn requested() -> Option<(u16, String)> {
    let port = std::env::var("HOSTAPP_WEB_PORT").ok()?.parse().ok()?;
    let secret = std::env::var("HOSTAPP_WEB_SECRET").ok().filter(|secret| secret.len() >= 16)?;
    Some((port, secret))
}

pub fn start(app: &AppHandle, port: u16, secret: String) {
    let (events, _) = broadcast::channel(4096);
    // every event the shell sends to a window (the shells' output, the chats, the watchers) is also the browser's
    let mirror = events.clone();
    app.listen_any("tg:event", move |event| {
        let _ = mirror.send(event.payload().to_string());
    });
    let web = Web { app: app.clone(), secret: secret.into(), events };
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            Ok(listener) => listener,
            Err(error) => return eprintln!("those-guys: a versão web não abriu a porta {port}: {error}"),
        };
        crate::trace("web side listening");
        if let Err(error) = axum::serve(listener, router(web)).await {
            eprintln!("those-guys: a versão web parou: {error}");
        }
    });
}

fn router(web: Web) -> Router {
    Router::new()
        .route("/__tg/boot", get(boot))
        .route("/__tg/call", post(call))
        .route("/__tg/events", get(events))
        .route("/__tg/asset/{*path}", get(asset))
        .fallback(page)
        .layer(middleware::from_fn_with_state(web.clone(), only_hostapp))
        .with_state(web)
}

/// Constant-time, so the secret cannot be guessed a byte at a time.
fn same(expected: &str, given: &str) -> bool {
    expected.len() == given.len() && expected.bytes().zip(given.bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

async fn only_hostapp(State(web): State<Web>, request: Request, next: Next) -> Response {
    let given = request.headers().get(SECRET_HEADER).and_then(|value| value.to_str().ok()).unwrap_or("");
    if !same(&web.secret, given) {
        return (StatusCode::FORBIDDEN, "Abra o Those guys pelo HostApp.").into_response();
    }
    next.run(request).await
}

async fn boot(State(web): State<Web>) -> Response {
    match crate::tg_boot(web.app.state::<crate::Shared>()).await {
        Ok(boot) => Json(boot).into_response(),
        Err(error) => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": error }))).into_response(),
    }
}

#[derive(Deserialize)]
struct Call {
    name: String,
    #[serde(default)]
    args: Vec<Value>,
}

/// The page's `window.tg.call`. It acts as the app's main window, which is where the Mac's own page is.
async fn call(State(web): State<Web>, Json(request): Json<Call>) -> Response {
    let Some(window) = web.app.get_webview_window("w1") else {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": "O Those guys ainda está abrindo a janela principal." }))).into_response();
    };
    match crate::tg_call(window, web.app.state::<crate::Shared>(), request.name, request.args).await {
        Ok(result) => Json(json!({ "result": result })).into_response(),
        Err(error) => (StatusCode::BAD_REQUEST, Json(json!({ "error": error }))).into_response(),
    }
}

/// `window.tg.on`: the shell's events, as server-sent events. A browser that fell behind is told to start over.
async fn events(State(web): State<Web>) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let live = BroadcastStream::new(web.events.subscribe()).map(|item| {
        Ok(match item {
            Ok(payload) => Event::default().data(payload),
            Err(BroadcastStreamRecvError::Lagged(_)) => Event::default().event("resync").data("{}"),
        })
    });
    let hello = stream::once(async { Ok(Event::default().event("ready").data("{}")) });
    Sse::new(hello.chain(live)).keep_alive(KeepAlive::default())
}

/// `tg-asset://<host>/<path>` for a browser: the same read-only files the window's scheme handler serves.
async fn asset(State(web): State<Web>, axum::extract::Path(path): axum::extract::Path<String>) -> Response {
    let Some((host, rel)) = path.split_once('/').and_then(|(host, rest)| Some((host.to_string(), percent_decode(rest.split('?').next()?)?))) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if rel.split('/').any(|part| part == "..") {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let state = web.app.state::<crate::Shared>();
    let data_dir = state.data_dir.clone();
    let (read_host, read_rel) = (host.clone(), rel.clone());
    let direct = tauri::async_runtime::spawn_blocking(move || crate::core::asset_path(&data_dir, &read_host, &read_rel).map(|path| std::fs::read(path).ok())).await.ok().flatten();
    match direct {
        Some(Some(bytes)) => ([(header::CONTENT_TYPE, mime(&rel))], bytes).into_response(),
        Some(None) => StatusCode::NOT_FOUND.into_response(),
        // projects on WSL or behind a PR still resolve in the sidecar
        None => {
            state.sidecar.when_up().await;
            match state.sidecar.request("asset", json!({ "url": format!("tg-asset://{host}/{rel}") })).await {
                Ok(answer) => {
                    use base64::Engine;
                    let status = answer.get("status").and_then(Value::as_u64).unwrap_or(404) as u16;
                    let kind = answer.get("type").and_then(Value::as_str).unwrap_or("application/octet-stream").to_string();
                    let body = answer.get("body").and_then(Value::as_str).and_then(|body| base64::engine::general_purpose::STANDARD.decode(body).ok()).unwrap_or_default();
                    (StatusCode::from_u16(status).unwrap_or(StatusCode::NOT_FOUND), [(header::CONTENT_TYPE, kind)], body).into_response()
                }
                Err(_) => StatusCode::NOT_FOUND.into_response(),
            }
        }
    }
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            out.push(u8::from_str_radix(std::str::from_utf8(bytes.get(at + 1..at + 3)?).ok()?, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The built page: the app's own embedded assets when packaged, the `dist-web` folder next to the source in development.
async fn page(State(web): State<Web>, request: Request) -> Response {
    let path = request.uri().path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    if path.split('/').any(|part| part == "..") {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if let Some(asset) = web.app.asset_resolver().get(path.to_string()) {
        return ([(header::CONTENT_TYPE, asset.mime_type), (header::CACHE_CONTROL, "no-cache".into())], asset.bytes).into_response();
    }
    let dist = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("dist-web");
    match tokio::fs::read(dist.join(path)).await {
        Ok(bytes) => ([(header::CONTENT_TYPE, mime(path)), (header::CACHE_CONTROL, "no-cache")], bytes).into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "wasm" => "application/wasm",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::{percent_decode, same};

    #[test]
    fn asset_paths_are_decoded_and_bad_escapes_refused() {
        assert_eq!(percent_decode("pid/a%20b.png").as_deref(), Some("pid/a b.png"));
        assert_eq!(percent_decode("%ZZ"), None);
        assert_eq!(percent_decode("%2"), None);
    }

    #[test]
    fn the_secret_must_match_exactly() {
        assert!(same("abcdefabcdefabcd", "abcdefabcdefabcd"));
        assert!(!same("abcdefabcdefabcd", "abcdefabcdefabce"));
        assert!(!same("abcdefabcdefabcd", ""));
        assert!(!same("abcdefabcdefabcd", "abcdefabcdefabcdx"));
    }
}

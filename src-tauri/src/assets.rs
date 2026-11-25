//! `tg-asset://look/<file>`, `img/<name>`, `out/<pid>/<name>`, `meet/<id>/<file>`: read-only files the page shows (and a meeting's audio, played).

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use std::{
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    io::Cursor,
    path::Path,
};
use tauri::{http::Response, Manager, UriSchemeContext, UriSchemeResponder, Wry};

/// WebView2 and Android serve custom schemes as `http://tg-asset.localhost/<host>/<path>` (which wry hands over as
/// `tg-asset://localhost/<host>/<path>`); everywhere else it is `tg-asset://<host>/<path>`.
fn canonical(uri: &str) -> String {
    match uri
        .strip_prefix("http://tg-asset.localhost/")
        .or_else(|| uri.strip_prefix("https://tg-asset.localhost/"))
        .or_else(|| uri.strip_prefix("tg-asset://localhost/"))
    {
        Some(rest) => format!("tg-asset://{rest}"),
        None => uri.to_string(),
    }
}

pub fn handle(
    context: UriSchemeContext<'_, Wry>,
    request: tauri::http::Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = context.app_handle().clone();
    let url = canonical(&request.uri().to_string());
    #[cfg(debug_assertions)]
    eprintln!("tg-asset: {url}");
    tauri::async_runtime::spawn(async move {
        let Some(state) = app.try_state::<crate::Shared>() else {
            responder.respond(not_found());
            return;
        };
        let Some((host, rel)) = asset_parts(&url) else {
            responder.respond(not_found());
            return;
        };
        let data_dir = state.data_dir.clone();
        let host = host.to_string();
        let width = thumb_width(&url);
        let direct = tauri::async_runtime::spawn_blocking(move || {
            let path = crate::core::asset_path(&data_dir, &host, &rel)?;
            if let Some(body) = width.and_then(|w| thumb(&data_dir, &path, w)) {
                return Some(("image/png", Some(body)));
            }
            Some((mime(&rel), fs::read(path).ok()))
        })
        .await
        .ok()
        .flatten();
        let response = if let Some((kind, body)) = direct {
            match body {
                Some(body) => Response::builder()
                    .status(200)
                    .header("content-type", kind)
                    .header("access-control-allow-origin", "*")
                    .body(body)
                    .unwrap(),
                None => not_found(),
            }
        } else {
            // PR/WSL paths still use Bun's project resolver until their roots are native-safe.
            state.sidecar.when_up().await;
            match state.sidecar.request("asset", json!({ "url": url })).await {
                Ok(answer) => sidecar_response(&answer),
                Err(_) => not_found(),
            }
        };
        responder.respond(response);
    });
}

/// `?w=<px>`: the width a thumbnail is asked at.
fn thumb_width(url: &str) -> Option<u32> {
    let (_, query) = url.split_once('?')?;
    query.split('&').find_map(|kv| kv.strip_prefix("w=")?.parse().ok())
}

/// A png/jpeg/webp wider than `w` scaled down to it, cached in <data>/thumbs by path, mtime and width: Artifacts' tiles
/// would otherwise decode every full-size screenshot. None: serve the file itself.
// ponytail: thumbs/ is never pruned, sweep it if it grows
fn thumb(data_dir: &Path, path: &Path, w: u32) -> Option<Vec<u8>> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp") {
        return None;
    }
    let mut h = DefaultHasher::new();
    (path, fs::metadata(path).ok()?.modified().ok()?, w).hash(&mut h);
    let cached = data_dir.join("thumbs").join(format!("{:016x}.png", h.finish()));
    if let Ok(body) = fs::read(&cached) {
        return Some(body);
    }
    let img = image::open(path).ok()?;
    if img.width() <= w {
        return None;
    }
    let mut out = Cursor::new(Vec::new());
    img.thumbnail(w, u32::MAX).write_to(&mut out, image::ImageFormat::Png).ok()?;
    let _ = fs::create_dir_all(cached.parent()?);
    let _ = fs::write(&cached, out.get_ref());
    Some(out.into_inner())
}

fn not_found() -> Response<Vec<u8>> {
    Response::builder().status(404).body(Vec::new()).unwrap()
}

fn sidecar_response(answer: &serde_json::Value) -> Response<Vec<u8>> {
    let status = answer
        .get("status")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(404);
    let kind = answer
        .get("type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("application/octet-stream");
    let body = answer
        .get("body")
        .and_then(serde_json::Value::as_str)
        .and_then(|body| STANDARD.decode(body).ok())
        .unwrap_or_default();
    Response::builder()
        .status(status as u16)
        .header("content-type", kind)
        .header("access-control-allow-origin", "*")
        .body(body)
        .unwrap()
}

fn asset_parts(url: &str) -> Option<(&str, String)> {
    let rest = url
        .strip_prefix("tg-asset://")?
        .split('?')
        .next()?
        .trim_end_matches('/');
    let (host, encoded) = rest.split_once('/')?;
    Some((host, percent_decode(encoded)?))
}

fn percent_decode(input: &str) -> Option<String> {
    let mut out = Vec::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn mime(path: &str) -> &'static str {
    match path
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        // WebKit shows an SVG in <img> only as image/svg+xml: file icons, theme icons, SVG artifacts
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "json" => "application/json",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "m4a" => "audio/mp4",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::{asset_parts, canonical, mime, thumb_width};

    #[test]
    fn parses_encoded_asset_urls() {
        assert_eq!(
            canonical("http://tg-asset.localhost/out/pid/a%20b.png?cache=1"),
            "tg-asset://out/pid/a%20b.png?cache=1"
        );
        assert_eq!(canonical("tg-asset://localhost/img/p/a.png"), "tg-asset://img/p/a.png");
        assert_eq!(
            asset_parts("tg-asset://out/pid/a%20b.png?cache=1"),
            Some(("out", "pid/a b.png".into()))
        );
        assert_eq!(mime("a.PNG"), "image/png");
        assert_eq!(mime("icons/folder.SVG"), "image/svg+xml");
        assert!(asset_parts("tg-asset://out/pid/%ZZ.png").is_none());
        assert_eq!(thumb_width("tg-asset://img/a.png?x=1&w=320"), Some(320));
        assert_eq!(thumb_width("tg-asset://img/a.png"), None);
    }
}

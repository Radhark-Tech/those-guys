//! Language-server processes and their JSON-RPC byte relay.

use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
};
use tauri::{Emitter, Manager};

struct Running {
    stopped: AtomicBool,
    child: Mutex<Child>,
}

#[derive(Clone, Default)]
pub struct Servers(Arc<Mutex<HashMap<String, Arc<Running>>>>);

pub fn server_for(language: &str) -> Option<&'static str> {
    match language {
        "typescript" | "typescriptreact" | "javascript" | "javascriptreact" => Some("typescript"),
        "python" => Some("python"),
        "go" => Some("go"),
        "rust" => Some("rust"),
        _ => None,
    }
}

impl Servers {
    pub fn start(
        &self,
        app: &tauri::AppHandle,
        label: String,
        key: String,
        root: &Path,
        server_id: &str,
    ) -> Option<bool> {
        let (program, args) = command(app, server_id)?;
        self.stop(&key);
        let mut command = if cfg!(windows)
            && matches!(
                program.extension().and_then(|ext| ext.to_str()),
                Some("cmd") | Some("bat")
            ) {
            let mut command = Command::new("cmd.exe");
            command.arg("/C").arg(&program).args(&args);
            command
        } else {
            let mut command = Command::new(&program);
            command.args(&args);
            command
        };
        if let Some(path) = crate::pty::login_path() {
            command.env("PATH", path);
        }
        let spawned = command
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let Ok(mut child) = spawned else {
            return Some(false);
        };
        let Some(mut stdout) = child.stdout.take() else {
            return Some(false);
        };
        if let Some(mut stderr) = child.stderr.take() {
            thread::spawn(move || {
                let mut sink = [0u8; 4096];
                while stderr.read(&mut sink).ok().is_some_and(|n| n > 0) {}
            });
        }
        let running = Arc::new(Running {
            stopped: AtomicBool::new(false),
            child: Mutex::new(child),
        });
        self.0
            .lock()
            .unwrap()
            .insert(key.clone(), Arc::clone(&running));
        let servers = Arc::clone(&self.0);
        let app = app.clone();
        thread::spawn(move || {
            read_messages(&mut stdout, &app, &label, &key);
            let code = running
                .child
                .lock()
                .unwrap()
                .wait()
                .ok()
                .and_then(|status| status.code());
            if running.stopped.load(Ordering::Relaxed) {
                return;
            }
            let mut all = servers.lock().unwrap();
            if all
                .get(&key)
                .is_some_and(|current| Arc::ptr_eq(current, &running))
            {
                all.remove(&key);
                let _ = app.emit_to(
                    &label,
                    "tg:event",
                    json!(["lsp:exit", { "key": key, "code": code }]),
                );
            }
        });
        Some(true)
    }

    pub fn has(&self, key: &str) -> bool {
        self.0.lock().unwrap().contains_key(key)
    }

    pub fn send(&self, key: &str, message: &Value) -> bool {
        let Some(running) = self.0.lock().unwrap().get(key).cloned() else {
            return false;
        };
        let Ok(mut child) = running.child.lock() else {
            return false;
        };
        let Some(stdin) = child.stdin.as_mut() else {
            return false;
        };
        let Ok(body) = serde_json::to_vec(message) else {
            return false;
        };
        let header = format!("Content-Length: {}\r\n\r\n", body.len());
        stdin
            .write_all(header.as_bytes())
            .and_then(|_| stdin.write_all(&body))
            .and_then(|_| stdin.flush())
            .is_ok()
    }

    pub fn stop(&self, key: &str) {
        if let Some(running) = self.0.lock().unwrap().remove(key) {
            running.stopped.store(true, Ordering::Relaxed);
            let _ = running.child.lock().unwrap().kill();
        }
    }

    pub fn stop_project(&self, project_id: &str) {
        let prefix = format!("{project_id}:");
        // collected first so the guard drops before stop() re-locks
        let keys: Vec<String> = self
            .0
            .lock()
            .unwrap()
            .keys()
            .filter(|key| key.starts_with(&prefix))
            .cloned()
            .collect();
        for key in keys {
            self.stop(&key);
        }
    }

    pub fn stop_all(&self) {
        let keys: Vec<String> = self.0.lock().unwrap().keys().cloned().collect();
        for key in keys {
            self.stop(&key);
        }
    }
}

fn command(app: &tauri::AppHandle, server_id: &str) -> Option<(PathBuf, Vec<String>)> {
    match server_id {
        "typescript" => {
            let exe = if cfg!(windows) { "tsc.exe" } else { "tsc" };
            let packaged = app
                .path()
                .resource_dir()
                .ok()
                .map(|dir| dir.join("tsc").join(exe))
                .filter(|path| path.is_file());
            Some((
                packaged.or_else(|| which(exe))?,
                vec!["--lsp".into(), "--stdio".into()],
            ))
        }
        "python" => Some((
            which("pyright-langserver").or_else(|| which("basedpyright-langserver"))?,
            vec!["--stdio".into()],
        )),
        "go" => Some((which("gopls")?, Vec::new())),
        "rust" => Some((which("rust-analyzer")?, Vec::new())),
        _ => None,
    }
}

fn which(program: &str) -> Option<PathBuf> {
    let lookup = if cfg!(windows) { "where" } else { "which" };
    let mut probe = Command::new(lookup);
    probe.arg(program);
    // a Finder launch only has launchd's bare PATH
    if let Some(path) = crate::pty::login_path() {
        probe.env("PATH", path);
    }
    let output = probe.output().ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .next()
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
}

fn read_messages(reader: &mut impl Read, app: &tauri::AppHandle, label: &str, key: &str) {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 8192];
    while let Ok(size) = reader.read(&mut chunk) {
        if size == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..size]);
        loop {
            let Some(header_end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") else {
                break;
            };
            let header = String::from_utf8_lossy(&bytes[..header_end]);
            let Some(length) = header.lines().find_map(|line| {
                line.strip_prefix("Content-Length:")
                    .and_then(|value| value.trim().parse::<usize>().ok())
            }) else {
                bytes.drain(..header_end + 4);
                continue;
            };
            if bytes.len() < header_end + 4 + length {
                break;
            }
            let body = bytes[header_end + 4..header_end + 4 + length].to_vec();
            bytes.drain(..header_end + 4 + length);
            if let Ok(message) = serde_json::from_slice::<Value>(&body) {
                let _ = app.emit_to(
                    label,
                    "tg:event",
                    json!(["lsp:msg", { "key": key, "msg": message }]),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn maps_supported_languages() {
        assert_eq!(super::server_for("typescriptreact"), Some("typescript"));
        assert_eq!(super::server_for("python"), Some("python"));
        assert_eq!(super::server_for("ruby"), None);
    }
}

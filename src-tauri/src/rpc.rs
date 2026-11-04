//! The line to the sidecar (the app's old main process, on bun): JSON lines on its stdin/stdout, both ways.
//! A message with an `id` and a `method` is a request (it gets an answer with the same id); with a `method` and no `id`
//! it is a notice; with an `id` and no `method` it is the answer to one of ours.

use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tauri::{AppHandle, Manager};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::{oneshot, Notify},
};

type Answer = Result<Value, String>;

pub struct Sidecar {
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Answer>>>,
    next: AtomicU64,
    /// Told once the sidecar has loaded the app's logic (it says `sidecar.ready`).
    up: Notify,
    is_up: std::sync::atomic::AtomicBool,
    child: Mutex<Option<Child>>,
}

impl Sidecar {
    pub fn new() -> Arc<Self> {
        Arc::new(Sidecar { stdin: tokio::sync::Mutex::new(None), pending: Mutex::new(HashMap::new()), next: AtomicU64::new(1), up: Notify::new(), is_up: false.into(), child: Mutex::new(None) })
    }

    async fn write(&self, message: &Value) -> Result<(), String> {
        let mut line = message.to_string();
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        let stdin = stdin.as_mut().ok_or("the sidecar is not running")?;
        stdin.write_all(line.as_bytes()).await.map_err(|error| error.to_string())?;
        stdin.flush().await.map_err(|error| error.to_string())
    }

    /// Asks the sidecar and waits for the answer.
    pub async fn request(&self, method: &str, params: Value) -> Answer {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if let Err(error) = self.write(&json!({ "id": id, "method": method, "params": params })).await {
            self.pending.lock().unwrap().remove(&id);
            return Err(error);
        }
        rx.await.unwrap_or_else(|_| Err("the sidecar exited before responding".into()))
    }

    pub async fn notify(&self, method: &str, params: Value) {
        let _ = self.write(&json!({ "method": method, "params": params })).await;
    }

    /// Waits until the sidecar is up: a call from the page can arrive before it has finished loading.
    pub async fn when_up(&self) {
        loop {
            let waiting = self.up.notified();
            if self.is_up.load(Ordering::SeqCst) {
                return;
            }
            waiting.await;
        }
    }

    fn mark_up(&self) {
        self.is_up.store(true, Ordering::SeqCst);
        self.up.notify_waiters();
    }

    /// Stops it: the app is exiting and nothing it started may outlive it.
    pub fn kill(&self) {
        if let Some(child) = self.child.lock().unwrap().as_mut() {
            let _ = child.start_kill();
        }
    }

    /// Waits for it to be gone after `kill`, at most `limit`.
    pub fn wait_gone(&self, limit: std::time::Duration) {
        let until = std::time::Instant::now() + limit;
        while std::time::Instant::now() < until {
            if self.child.lock().unwrap().as_mut().is_none_or(|child| !matches!(child.try_wait(), Ok(None))) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
}

/// How to start the sidecar: the compiled binary beside the app's own when packaged, `bun` on the source in development.
fn command(app: &AppHandle) -> Command {
    if cfg!(debug_assertions) {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let mut command = Command::new(std::env::var("TG_BUN").unwrap_or_else(|_| "bun".into()));
        command.arg("sidecar/main.ts").current_dir(root);
        command
    } else {
        let exe = std::env::current_exe().ok().and_then(|path| path.parent().map(|dir| dir.join(if cfg!(windows) { "those-guys-sidecar.exe" } else { "those-guys-sidecar" })));
        let _ = app;
        Command::new(exe.unwrap_or_else(|| PathBuf::from("those-guys-sidecar")))
    }
}

/// Starts the sidecar and the task that reads it. `host` answers its requests and notices.
pub fn spawn<F, Fut>(app: &AppHandle, sidecar: &Arc<Sidecar>, env: Vec<(String, String)>, host: F) -> Result<(), String>
where
    F: Fn(AppHandle, String, Value) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = Answer> + Send + 'static,
{
    let mut command = command(app);
    command.envs(env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // no console window
    let sidecar = Arc::clone(sidecar);
    let host = Arc::new(host);
    let app = app.clone();
    // tokio's process spawning needs the runtime, which setup (the main thread) is not in
    tauri::async_runtime::spawn(async move {
        // a failed start falls through to the dialog below (no window exists yet, so quitting silently would look like a hang)
        let stdout: Box<dyn tokio::io::AsyncRead + Unpin + Send> = match command.spawn() {
            Ok(mut child) => {
                crate::trace("sidecar process started");
                match (child.stdin.take(), child.stdout.take()) {
                    (Some(stdin), Some(stdout)) => {
                        *sidecar.child.lock().unwrap() = Some(child);
                        *sidecar.stdin.lock().await = Some(stdin);
                        Box::new(stdout)
                    }
                    _ => {
                        eprintln!("those-guys: sidecar has no stdin/stdout pipe");
                        Box::new(tokio::io::empty())
                    }
                }
            }
            Err(error) => {
                eprintln!("those-guys: could not start sidecar: {error}");
                Box::new(tokio::io::empty())
            }
        };
        let mut lines = BufReader::new(stdout).lines();
        let mut sidecar_error = None;
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
            let id = message.get("id").and_then(Value::as_u64);
            if let Some(method) = message.get("method").and_then(Value::as_str) {
                crate::trace(&format!("sidecar says {method}"));
            }
            let method = message.get("method").and_then(Value::as_str).map(str::to_string);
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            match (id, method) {
                (Some(id), None) => {
                    // the answer to one of ours
                    let answer = match message.get("error").and_then(Value::as_str) {
                        Some(error) => Err(error.to_string()),
                        None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                    };
                    if let Some(waiting) = sidecar.pending.lock().unwrap().remove(&id) {
                        let _ = waiting.send(answer);
                    }
                }
                (id, Some(method)) if method == "sidecar.ready" && id.is_none() => sidecar.mark_up(),
                (None, Some(method)) if method == "sidecar.error" => {
                    sidecar_error = params.get("message").and_then(Value::as_str).map(str::to_string);
                }
                (id, Some(method)) => {
                    // a request or a notice from the sidecar. Notices are applied in order (window.create, then its calls);
                    // requests may take long (a dialog), so each goes on its own.
                    let (host, app, sidecar) = (Arc::clone(&host), app.clone(), Arc::clone(&sidecar));
                    if id.is_some() {
                        tauri::async_runtime::spawn(async move {
                            let answer = host(app, method, params).await;
                            let message = match answer {
                                Ok(result) => json!({ "id": id, "result": result }),
                                Err(error) => json!({ "id": id, "error": error }),
                            };
                            let _ = sidecar.write(&message).await;
                        });
                    } else {
                        let _ = host(app, method, params).await;
                    }
                }
                (None, None) => {}
            }
        }
        // the sidecar is gone
        let waiting: Vec<_> = sidecar.pending.lock().unwrap().drain().collect();
        for (_, tx) in waiting {
            let _ = tx.send(Err("the sidecar exited".into()));
        }
        eprintln!("those-guys: sidecar exited");
        if app.try_state::<crate::Shared>().is_some_and(|state| state.quitting.load(Ordering::SeqCst)) {
            return;
        }
        use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
        let message = sidecar_error.unwrap_or_else(|| "Those guys could not start its internal component. Reinstall the app or check the log at ~/Library/Logs/those-guys.".into());
        let handle = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            handle.dialog().message(message).title("Those guys").kind(MessageDialogKind::Error).blocking_show();
        })
        .await;
        app.exit(1);
    });
    Ok(())
}

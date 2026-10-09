//! The shells of the panes (portable-pty). The sidecar picks the program, arguments, folder and environment; output
//! goes straight from here to the window that owns the shell (`pty:data`/`pty:exit` on `tg:event`), and the sidecar is
//! told only when a shell ends. node-pty's addon does not deliver data on bun, which is why this is not in the sidecar.

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};

const MAX_BUFFER: usize = 200_000;

struct Shell {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    pid: Option<u32>,
    cmd: Option<String>,
    /// Recent output, replayed when a pane re-attaches.
    buffer: Mutex<String>,
}

#[derive(Default)]
pub struct Ptys {
    shells: Mutex<HashMap<String, Arc<Shell>>>,
}

fn text<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    params.get(key).and_then(Value::as_str).ok_or_else(|| format!("pty: falta {key}"))
}

/// Takes the text out of `pending`: what is whole UTF-8, with the bytes that never will be shown as U+FFFD (as a terminal
/// does), and a character still arriving left for the next read.
fn drain_utf8(pending: &mut Vec<u8>) -> String {
    let mut text = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(valid) => {
                text.push_str(valid);
                pending.clear();
                return text;
            }
            Err(error) => {
                let good = error.valid_up_to();
                text.push_str(std::str::from_utf8(&pending[..good]).unwrap_or_default());
                match error.error_len() {
                    Some(bad) => {
                        text.push('\u{FFFD}');
                        pending.drain(..good + bad);
                    }
                    None => {
                        pending.drain(..good); // unfinished: keep it for the next read
                        return text;
                    }
                }
            }
        }
    }
}

impl Ptys {
    pub fn create(&self, app: &AppHandle, params: &Value) -> Result<String, String> {
        let window = params.get("window").and_then(Value::as_u64).ok_or("pty: falta window")?;
        let program = text(params, "shell")?;
        let mut command = CommandBuilder::new(program);
        for arg in params.get("args").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            command.arg(arg);
        }
        command.cwd(text(params, "cwd")?);
        command.env_clear();
        for (key, value) in params.get("env").and_then(Value::as_object).into_iter().flatten() {
            if let Some(value) = value.as_str() {
                command.env(key, value);
            }
        }
        let pair = native_pty_system().openpty(PtySize { rows: 30, cols: 100, pixel_width: 0, pixel_height: 0 }).map_err(|error| error.to_string())?;
        let child = pair.slave.spawn_command(command).map_err(|error| format!("{program}: {error}"))?;
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().map_err(|error| error.to_string())?;
        let writer = pair.master.take_writer().map_err(|error| error.to_string())?;
        // unique across restarts: saved panes keep their old id, which must never match a new shell
        let id = format!("pty-{}", uuid::Uuid::new_v4());
        let shell = Arc::new(Shell {
            pid: child.process_id(),
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            child: Mutex::new(child),
            cmd: params.get("cmd").and_then(Value::as_str).map(str::to_string),
            buffer: Mutex::new(String::new()),
        });
        self.shells.lock().unwrap().insert(id.clone(), Arc::clone(&shell));

        let app = app.clone();
        let label = crate::windows::label(window);
        let shell_id = id.clone();
        std::thread::spawn(move || {
            let mut pending: Vec<u8> = Vec::new();
            let mut chunk = [0u8; 16 * 1024];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        pending.extend_from_slice(&chunk[..n]);
                        let text = drain_utf8(&mut pending);
                        if text.is_empty() {
                            continue;
                        }
                        {
                            let mut buffer = shell.buffer.lock().unwrap();
                            buffer.push_str(&text);
                            if buffer.len() > MAX_BUFFER {
                                let mut cut = buffer.len() - MAX_BUFFER;
                                while !buffer.is_char_boundary(cut) {
                                    cut += 1;
                                }
                                buffer.drain(..cut);
                            }
                        }
                        let _ = app.emit_to(&label, "tg:event", json!(["pty:data", { "id": shell_id, "data": text }]));
                    }
                }
            }
            let code = shell.child.lock().unwrap().wait().map(|status| status.exit_code() as i64).unwrap_or(-1);
            if let Some(state) = app.try_state::<crate::Shared>() {
                state.ptys.shells.lock().unwrap().remove(&shell_id);
                let _ = app.emit_to(&label, "tg:event", json!(["pty:exit", { "id": shell_id, "exitCode": code }]));
                let sidecar = Arc::clone(&state.sidecar);
                let id = shell_id.clone();
                tauri::async_runtime::spawn(async move { sidecar.notify("pty.exit", json!({ "id": id })).await });
            }
        });
        Ok(id)
    }

    fn get(&self, id: &str) -> Option<Arc<Shell>> {
        self.shells.lock().unwrap().get(id).cloned()
    }

    pub fn write(&self, id: &str, data: &str) {
        if let Some(shell) = self.get(id) {
            let mut writer = shell.writer.lock().unwrap();
            let _ = writer.write_all(data.as_bytes());
            let _ = writer.flush();
        }
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) {
        if let Some(shell) = self.get(id) {
            let _ = shell.master.lock().unwrap().resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
        }
    }

    pub fn buffer(&self, id: &str) -> String {
        self.get(id).map(|shell| shell.buffer.lock().unwrap().clone()).unwrap_or_default()
    }

    /// Hangs up the shell and everything it started (its whole process group, so `make dev` children die with it).
    pub fn kill(&self, id: &str) {
        let Some(shell) = self.shells.lock().unwrap().remove(id) else { return };
        hang_up(&shell);
    }

    /// Quit: hang up every shell, then SIGKILL any group that ignored it (servers that trap SIGHUP).
    pub fn kill_all(&self) {
        let shells: Vec<Arc<Shell>> = self.shells.lock().unwrap().drain().map(|(_, shell)| shell).collect();
        for shell in &shells {
            hang_up(shell);
        }
        std::thread::sleep(Duration::from_millis(400));
        #[cfg(unix)]
        for shell in &shells {
            if let Some(pid) = shell.pid {
                unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
            }
        }
    }

    /// Shells with something running, not just a prompt: a job at the prompt, or a command pane still in its `sh -c <cmd>`.
    pub fn busy(&self, ids: &[String]) -> Vec<String> {
        #[cfg(unix)]
        {
            let is_shell = |name: &str| {
                let base = name.rsplit('/').next().unwrap_or(name).trim_start_matches('-');
                matches!(base, "zsh" | "bash" | "fish" | "sh")
            };
            let ps = |args: &[&str]| std::process::Command::new("ps").args(args).output().ok().filter(|out| out.status.success()).map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string());
            let mut busy = Vec::new();
            for id in ids {
                let Some(shell) = self.get(id) else { continue };
                if let Some(foreground) = shell.master.lock().unwrap().process_group_leader() {
                    if let Some(name) = ps(&["-o", "comm=", "-p", &foreground.to_string()]).filter(|name| !name.is_empty()) {
                        if !is_shell(&name) {
                            busy.push(shell.cmd.clone().unwrap_or(name));
                            continue;
                        }
                    }
                }
                if let (Some(cmd), Some(pid)) = (shell.cmd.clone(), shell.pid) {
                    // `-c` runs the command without job control, so the foreground stays the shell; its args still show `-c` until the command ends
                    if ps(&["-o", "args=", "-p", &pid.to_string()]).is_some_and(|args| args.contains(" -c ")) {
                        busy.push(cmd);
                    }
                }
            }
            busy
        }
        #[cfg(not(unix))]
        {
            let _ = ids;
            Vec::new()
        }
    }
}

fn hang_up(shell: &Shell) {
    #[cfg(unix)]
    if let Some(pid) = shell.pid {
        if unsafe { libc::kill(-(pid as i32), libc::SIGHUP) } == 0 {
            return;
        }
    }
    let _ = shell.child.lock().unwrap().kill();
}

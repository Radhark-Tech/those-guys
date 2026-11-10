//! The shells of the panes (portable-pty). The Tauri process owns the program, arguments, folder and environment;
//! output goes straight from here to the window that owns the shell (`pty:data`/`pty:exit` on `tg:event`). The sidecar
//! only receives lifecycle notices while the incremental migration still keeps its ownership map.

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};

const MAX_BUFFER: usize = 200_000;
const SIDECAR_BATCH: usize = 8 * 1024;
/// At most one `pty:data` per frame for each shell: heavy output otherwise floods the webview with tiny events.
const FRAME: Duration = Duration::from_millis(12);

struct Shell {
    master: Mutex<Box<dyn MasterPty + Send>>,
    input: Input,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    pid: Option<u32>,
    cmd: Option<String>,
    /// Recent output, replayed when a pane re-attaches.
    buffer: Mutex<String>,
}

/// Keystrokes go through a thread: a write blocks once the tty's input queue is full (~1 KB, a program that doesn't
/// read stdin), which must hold neither the caller nor a Ctrl+C behind it.
struct Input {
    queue: mpsc::Sender<(u64, Vec<u8>)>,
    /// Bumped by an interrupt: what's still queued from before it is dropped.
    epoch: Arc<AtomicU64>,
    /// The epoch of the last interrupt that flushed the tty's input queue itself.
    flushed: Arc<AtomicU64>,
}

fn input(mut writer: Box<dyn Write + Send>, master: &dyn MasterPty) -> Input {
    let (queue, rx) = mpsc::channel::<(u64, Vec<u8>)>();
    let (epoch, flushed) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
    let (current, cleared) = (Arc::clone(&epoch), Arc::clone(&flushed));
    // its own copy of the fd: the master may be dropped while this thread still runs
    #[cfg(unix)]
    let fd = master.as_raw_fd().map(|fd| unsafe { libc::dup(fd) }).filter(|&fd| fd >= 0);
    #[cfg(not(unix))]
    let _ = master;
    std::thread::spawn(move || {
        for (at, data) in rx {
            // in pieces, so an interrupt also cuts off the rest of a paste already being written
            for piece in data.chunks(1024) {
                if at != current.load(Ordering::SeqCst) || writer.write_all(piece).is_err() {
                    break;
                }
            }
            let _ = writer.flush();
            // an interrupt flushed the tty while a piece was blocked mid-write: the rest of it landed after the flush
            #[cfg(unix)]
            if let Some(fd) = fd.filter(|_| cleared.load(Ordering::SeqCst) > at) {
                unsafe { libc::tcflush(fd, libc::TCIFLUSH) };
            }
        }
        #[cfg(unix)]
        if let Some(fd) = fd {
            unsafe { libc::close(fd) };
        }
    });
    Input { queue, epoch, flushed }
}

/// A shell as it was at quit. `pty:create` with its old id starts a new one there, with this output above its prompt
/// (VS Code's persistent sessions: the output and folder come back, the processes don't).
#[derive(Serialize, Deserialize)]
struct Saved {
    cwd: Option<String>,
    buffer: String,
    at: u64,
}

/// Saved shells whose pane never came back (a project not opened since) are dropped after this.
const KEEP_SAVED: u64 = 14 * 24 * 3600;

#[derive(Default)]
pub struct Ptys {
    shells: Mutex<HashMap<String, Arc<Shell>>>,
    saved: Mutex<HashMap<String, Saved>>,
    file: Mutex<Option<PathBuf>>,
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// The folder a shell is in now (after its `cd`s).
#[cfg(target_os = "macos")]
fn cwd_of(pid: u32) -> Option<String> {
    let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as i32;
    let n = unsafe { libc::proc_pidinfo(pid as i32, libc::PROC_PIDVNODEPATHINFO, 0, &mut info as *mut _ as *mut libc::c_void, size) };
    if n != size {
        return None;
    }
    let path = unsafe { std::ffi::CStr::from_ptr(info.pvi_cdir.vip_path.as_ptr() as *const libc::c_char) };
    Some(path.to_string_lossy().into_owned()).filter(|p| !p.is_empty())
}
#[cfg(target_os = "linux")]
fn cwd_of(pid: u32) -> Option<String> {
    fs::read_link(format!("/proc/{pid}/cwd")).ok().map(|p| p.display().to_string())
}
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn cwd_of(_pid: u32) -> Option<String> {
    None
}
/// Where a PowerShell pane's prompt last said it was (OSC 9;9, backend/pty.ts): its cd doesn't move the process's folder.
fn cwd_said(buffer: &str) -> Option<String> {
    let rest = &buffer[buffer.rfind("\x1b]9;9;\"")? + 7..];
    Some(rest[..rest.find("\"\x07")?].to_string()).filter(|p| !p.is_empty())
}

/// Windows: each process's parent and exe name, for what runs under a shell (no process groups or `ps` there).
#[cfg(windows)]
fn children() -> HashMap<u32, Vec<String>> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    let mut kids: HashMap<u32, Vec<String>> = HashMap::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return kids;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snap, &mut entry) != 0;
        while more {
            let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
            kids.entry(entry.th32ParentProcessID).or_default().push(String::from_utf16_lossy(&entry.szExeFile[..len]));
            more = Process32NextW(snap, &mut entry) != 0;
        }
        CloseHandle(snap);
    }
    kids
}

/// What a restored shell shows first: its old output, out of a full-screen program it was left in, colors reset, and
/// mouse and focus reporting off (a TUI left them on: the new shell would get the reports typed at its prompt).
fn revived(mut buffer: String) -> String {
    if buffer.rfind("\x1b[?1049h") > buffer.rfind("\x1b[?1049l") {
        buffer.push_str("\x1b[?1049l");
    }
    buffer.push_str("\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\r\n");
    buffer
}

fn text<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("pty: missing {key}"))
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

/// Sends what `queued` gives to `emit`, joined into at most one piece per `frame`: a piece after a quiet frame goes at once
/// (a keystroke's echo waits for nothing), one soon after the last waits out the rest of that frame. Returns once the
/// sender is gone, the remainder sent first.
fn coalesce(queued: mpsc::Receiver<String>, frame: Duration, mut emit: impl FnMut(String)) {
    let mut last = Instant::now().checked_sub(frame).unwrap_or_else(Instant::now);
    while let Ok(mut text) = queued.recv() {
        let due = last + frame;
        loop {
            let wait = due.saturating_duration_since(Instant::now());
            if wait.is_zero() {
                text.extend(queued.try_iter());
                break;
            }
            match queued.recv_timeout(wait) {
                Ok(more) => text.push_str(&more),
                Err(_) => break, // the frame is over, or the shell ended
            }
        }
        emit(text);
        last = Instant::now();
    }
}

impl Ptys {
    pub fn create(&self, app: &AppHandle, params: &Value) -> Result<String, String> {
        let window = params
            .get("window")
            .and_then(Value::as_u64)
        .ok_or("pty: missing window")?;
        let program = text(params, "shell")?;
        let mut command = CommandBuilder::new(program);
        for arg in params
            .get("args")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            command.arg(arg);
        }
        let saved = params
            .get("from")
            .and_then(Value::as_str)
            .and_then(|from| self.saved.lock().unwrap().remove(from));
        let cwd = saved
            .as_ref()
            .and_then(|s| s.cwd.clone())
            .filter(|dir| std::path::Path::new(dir).is_dir());
        command.cwd(cwd.as_deref().unwrap_or(text(params, "cwd")?));
        command.env_clear();
        for (key, value) in params
            .get("env")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
        {
            if let Some(value) = value.as_str() {
                command.env(key, value);
            }
        }
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 30,
                cols: 100,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| error.to_string())?;
        let child = pair
            .slave
            .spawn_command(command)
            .map_err(|error| format!("{program}: {error}"))?;
        drop(pair.slave);
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|error| error.to_string())?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|error| error.to_string())?;
        // unique across restarts: saved panes keep their old id, which must never match a new shell
        let id = format!("pty-{}", uuid::Uuid::new_v4());
        let input = input(writer, pair.master.as_ref());
        let shell = Arc::new(Shell {
            pid: child.process_id(),
            master: Mutex::new(pair.master),
            input,
            child: Mutex::new(child),
            cmd: params
                .get("cmd")
                .and_then(Value::as_str)
                .map(str::to_string),
            buffer: Mutex::new(saved.map(|s| revived(s.buffer)).unwrap_or_default()),
        });
        self.shells
            .lock()
            .unwrap()
            .insert(id.clone(), Arc::clone(&shell));

        let app = app.clone();
        let label = crate::windows::label(window);
        let shell_id = id.clone();
        let (frames, queued) = mpsc::channel::<String>();
        let window_out = {
            let (app, label, shell_id, shell) = (app.clone(), label.clone(), shell_id.clone(), Arc::clone(&shell));
            std::thread::spawn(move || {
                coalesce(queued, FRAME, |text| {
                    // kept and sent under one lock: a pane's pty:buffer reply holds either all of it or none
                    let mut buffer = shell.buffer.lock().unwrap();
                    buffer.push_str(&text);
                    if buffer.len() > MAX_BUFFER {
                        let mut cut = buffer.len() - MAX_BUFFER;
                        while !buffer.is_char_boundary(cut) {
                            cut += 1;
                        }
                        buffer.drain(..cut);
                    }
                    let _ = app.emit_to(&label, "tg:event", json!(["pty:data", { "id": shell_id, "data": text }]));
                })
            })
        };
        // one forwarder per shell, so the sidecar gets its pieces in order and pty.exit after the last; ends with the reader
        let (to_sidecar, mut notices) = tokio::sync::mpsc::unbounded_channel::<(&'static str, Value)>();
        if let Some(state) = app.try_state::<crate::Shared>() {
            let sidecar = Arc::clone(&state.sidecar);
            tauri::async_runtime::spawn(async move {
                while let Some((method, params)) = notices.recv().await {
                    sidecar.notify(method, params).await;
                }
            });
        }
        std::thread::spawn(move || {
            let mut pending: Vec<u8> = Vec::new();
            let mut sidecar_batch = String::new();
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
                        let _ = frames.send(text.clone());
                        sidecar_batch.push_str(&text);
                        // a prompt's folder (shellhook.ts) has no newline after it: sent at once, for the pane's branch chip
                        if sidecar_batch.len() < SIDECAR_BATCH && !sidecar_batch.contains('\n') && !sidecar_batch.contains("\x1b]633;P;") {
                            continue;
                        }
                        let data = std::mem::take(&mut sidecar_batch);
                        let _ = to_sidecar.send(("pty.data", json!({ "id": shell_id, "data": data })));
                    }
                }
            }
            drop(frames);
            let _ = window_out.join(); // the window has all of the output before pty:exit
            if !sidecar_batch.is_empty() {
                let _ = to_sidecar.send(("pty.data", json!({ "id": shell_id, "data": sidecar_batch })));
            }
            let code = shell
                .child
                .lock()
                .unwrap()
                .wait()
                .map(|status| status.exit_code() as i64)
                .unwrap_or(-1);
            if let Some(state) = app.try_state::<crate::Shared>() {
                state.ptys.shells.lock().unwrap().remove(&shell_id);
                let _ = app.emit_to(
                    &label,
                    "tg:event",
                    json!(["pty:exit", { "id": shell_id, "exitCode": code }]),
                );
                let _ = to_sidecar.send(("pty.exit", json!({ "id": shell_id })));
            }
        });
        Ok(id)
    }

    /// Loads the shells saved at the last quit from `file`, which the next quit writes.
    pub fn restore_from(&self, file: PathBuf) {
        let saved: HashMap<String, Saved> = fs::read_to_string(&file)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        let fresh = now().saturating_sub(KEEP_SAVED);
        *self.saved.lock().unwrap() = saved.into_iter().filter(|(_, s)| s.at >= fresh).collect();
        *self.file.lock().unwrap() = Some(file);
    }

    /// Quit: each shell's output and folder, with the ones saved before whose panes haven't come back yet.
    fn save(&self, shells: &[(String, Arc<Shell>)]) {
        let Some(file) = self.file.lock().unwrap().clone() else { return };
        let mut saved = self.saved.lock().unwrap();
        let at = now();
        for (id, shell) in shells {
            let buffer = shell.buffer.lock().unwrap().clone();
            let cwd = shell.pid.and_then(cwd_of).or_else(|| cwd_said(&buffer));
            saved.insert(id.clone(), Saved { cwd, buffer, at });
        }
        if let Ok(text) = serde_json::to_string(&*saved) {
            let _ = fs::write(file, text);
        }
    }

    fn get(&self, id: &str) -> Option<Arc<Shell>> {
        self.shells.lock().unwrap().get(id).cloned()
    }

    pub fn list(&self) -> Vec<Value> {
        self.shells
            .lock()
            .unwrap()
            .iter()
            .map(|(id, shell)| json!({ "id": id, "pid": shell.pid }))
            .collect()
    }

    pub fn write(&self, id: &str, data: &str) {
        let Some(shell) = self.get(id) else { return };
        let input = &shell.input;
        // Ctrl+C, Ctrl+Z, Ctrl+\ skip the queue (and drop it). Writing the byte would block with the tty's input queue
        // full, so do what the tty would: signal the foreground group and flush its input
        #[cfg(unix)]
        if let [byte @ (0x03 | 0x1a | 0x1c)] = data.as_bytes() {
            let epoch = input.epoch.fetch_add(1, Ordering::SeqCst) + 1;
            let (key, signal) = match byte {
                0x03 => (libc::VINTR, libc::SIGINT),
                0x1a => (libc::VSUSP, libc::SIGTSTP),
                _ => (libc::VQUIT, libc::SIGQUIT),
            };
            let master = shell.master.lock().unwrap();
            if let Some(fd) = master.as_raw_fd() {
                let mut tio: libc::termios = unsafe { std::mem::zeroed() };
                // raw mode (no ISIG, or the key remapped) wants the byte itself: it goes through the queue
                let target = (unsafe { libc::tcgetattr(fd, &mut tio) } == 0
                    && tio.c_lflag & libc::ISIG != 0
                    && tio.c_cc[key] == *byte)
                    .then(|| master.process_group_leader())
                    .flatten()
                    .filter(|&group| group > 0);
                drop(master);
                // room in the queue: type it, so the tty echoes ^C and does the rest as always
                let mut room = libc::pollfd { fd, events: libc::POLLOUT, revents: 0 };
                if target.is_some() && unsafe { libc::poll(&mut room, 1, 0) } == 1 && room.revents & libc::POLLOUT != 0 {
                    unsafe { libc::write(fd, [*byte].as_ptr().cast(), 1) };
                    return;
                }
                if let Some(group) = target {
                    if tio.c_lflag & libc::NOFLSH == 0 {
                        // marked first: a piece finishing before the flush is cleared by it, one finishing after sees the mark
                        input.flushed.store(epoch, Ordering::SeqCst);
                        unsafe { libc::tcflush(fd, libc::TCIFLUSH) };
                    }
                    unsafe { libc::kill(-group, signal) };
                    return;
                }
            }
        }
        let _ = input.queue.send((input.epoch.load(Ordering::SeqCst), data.as_bytes().to_vec()));
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) {
        // as Electron's pty.ts: anything outside 1..=1000 leaves the size alone
        if !(1..=1000).contains(&cols) || !(1..=1000).contains(&rows) {
            return;
        }
        if let Some(shell) = self.get(id) {
            let _ = shell.master.lock().unwrap().resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            });
        }
    }

    pub fn buffer(&self, id: &str) -> String {
        self.get(id)
            .map(|shell| shell.buffer.lock().unwrap().clone())
            .unwrap_or_default()
    }

    pub fn alive(&self, id: &str) -> bool {
        self.get(id).is_some()
    }

    pub fn tail(&self, id: &str, lines: usize) -> String {
        let text = strip_ansi(&self.buffer(id)).replace('\r', "");
        let mut rows: Vec<&str> = text.split('\n').collect();
        let from = if lines == 0 {
            0
        } else {
            rows.len().saturating_sub(lines)
        };
        rows.drain(..from);
        rows.join("\n")
    }

    /// Hangs up the shell and everything it started (its whole process group, so `make dev` children die with it).
    pub fn kill(&self, id: &str) {
        self.saved.lock().unwrap().remove(id); // a closed pane's history goes with it
        let Some(shell) = self.shells.lock().unwrap().remove(id) else {
            return;
        };
        let groups = hang_up(&shell);
        if !groups.is_empty() {
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(400));
                force(&groups);
            });
        }
    }

    /// Quit: hang up every shell, then SIGKILL any group that ignored it (servers that trap SIGHUP).
    pub fn kill_all(&self) {
        let shells: Vec<(String, Arc<Shell>)> = self.shells.lock().unwrap().drain().collect();
        self.save(&shells);
        let groups: Vec<i32> = shells.iter().flat_map(|(_, shell)| hang_up(shell)).collect();
        std::thread::sleep(Duration::from_millis(400));
        force(&groups);
    }

    /// Shells with something running, not just a prompt: a job at the prompt, or a command pane still in its `sh -c <cmd>`.
    pub fn busy(&self, ids: &[String]) -> Vec<String> {
        #[cfg(unix)]
        {
            let is_shell = |name: &str| {
                let base = name
                    .rsplit('/')
                    .next()
                    .unwrap_or(name)
                    .trim_start_matches('-');
                matches!(base, "zsh" | "bash" | "fish" | "sh")
            };
            let ps = |args: &[&str]| {
                std::process::Command::new("ps")
                    .args(args)
                    .output()
                    .ok()
                    .filter(|out| out.status.success())
                    .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            };
            let mut busy = Vec::new();
            for id in ids {
                let Some(shell) = self.get(id) else { continue };
                if let Some(foreground) = shell.master.lock().unwrap().process_group_leader() {
                    if let Some(name) = ps(&["-o", "comm=", "-p", &foreground.to_string()])
                        .filter(|name| !name.is_empty())
                    {
                        if !is_shell(&name) {
                            busy.push(shell.cmd.clone().unwrap_or(name));
                            continue;
                        }
                    }
                }
                if let (Some(cmd), Some(pid)) = (shell.cmd.clone(), shell.pid) {
                    // `-c` runs the command without job control, so the foreground stays the shell; its args still show `-c` until the command ends
                    if ps(&["-o", "args=", "-p", &pid.to_string()])
                        .is_some_and(|args| args.contains(" -c "))
                    {
                        busy.push(cmd);
                    }
                }
            }
            busy
        }
        // a prompt has no children; a command (and a command pane's) runs as one. WSL's Linux processes don't show.
        #[cfg(windows)]
        {
            let kids = children();
            ids.iter()
                .filter_map(|id| {
                    let shell = self.get(id)?;
                    let name = kids.get(&shell.pid?)?.iter().find(|name| !name.eq_ignore_ascii_case("conhost.exe"))?;
                    Some(shell.cmd.clone().unwrap_or_else(|| name.trim_end_matches(".exe").to_string()))
                })
                .collect()
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = ids;
            Vec::new()
        }
    }
}

/// SIGHUPs the shell's group and its foreground job's (job control gives each job its own group, which the shell's
/// SIGHUP misses), returning the groups it reached for `force`.
fn hang_up(shell: &Shell) -> Vec<i32> {
    #[cfg(unix)]
    if let Some(pid) = shell.pid {
        let foreground = shell.master.lock().unwrap().process_group_leader().filter(|&g| g > 0 && g != pid as i32);
        let groups: Vec<i32> = [Some(pid as i32), foreground]
            .into_iter()
            .flatten()
            .filter(|&g| unsafe { libc::kill(-g, libc::SIGHUP) } == 0)
            .collect();
        if !groups.is_empty() {
            return groups;
        }
    }
    let _ = shell.child.lock().unwrap().kill();
    Vec::new()
}

/// SIGKILL for whatever ignored the hang-up (servers that trap SIGHUP).
fn force(groups: &[i32]) {
    #[cfg(unix)]
    for &group in groups {
        unsafe { libc::kill(-group, libc::SIGKILL) };
    }
    #[cfg(not(unix))]
    let _ = groups;
}

fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch != '\u{1b}' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('[') => {
                for ch in chars.by_ref() {
                    if ('@'..='~').contains(&ch) {
                        break;
                    }
                }
            }
            Some(']') => {
                while let Some(ch) = chars.next() {
                    if ch == '\u{7}' {
                        break;
                    }
                    if ch == '\u{1b}' && chars.next() == Some('\\') {
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    out
}

static LOGIN_PATH: std::sync::OnceLock<String> = std::sync::OnceLock::new();
/// Launched from Finder the app has launchd's bare PATH; a command pane (`zsh -l -c`) never reads .zshrc, so its
/// tools (pnpm, ~/.local/bin, nvm) would be missing. The sidecar tells the login shell's PATH once (backend/index.ts).
pub fn set_login_path(path: &str) {
    let _ = LOGIN_PATH.set(path.to_string());
}
pub fn login_path() -> Option<&'static str> {
    LOGIN_PATH.get().map(String::as_str)
}

/// How a pane's zsh or bash starts so it prints each command typed at its prompt (OSC 633;E), which the free-port
/// rerun reads: the hook files the sidecar writes into `<data>/shell-hook` (backend/shellhook.ts). zsh through
/// ZDOTDIR, bash through --rcfile (so it starts interactive, not login). No hook files, or another shell: `-l`.
pub fn hook(data_dir: &std::path::Path, shell: &str) -> (Vec<String>, Vec<(String, String)>) {
    let dir = data_dir.join("shell-hook");
    let name = std::path::Path::new(shell).file_name().and_then(|n| n.to_str()).unwrap_or("");
    let zsh = dir.join("zsh");
    if name == "zsh" && zsh.join(".zshrc").is_file() {
        let zdotdir = zsh.display().to_string();
        let user = std::env::var("ZDOTDIR").ok().filter(|d| !d.is_empty()).or_else(|| std::env::var("HOME").ok()).unwrap_or_default();
        let env = vec![("ZDOTDIR".into(), zdotdir.clone()), ("TG_ZDOTDIR".into(), zdotdir), ("TG_USER_ZDOTDIR".into(), user)];
        return (vec!["-l".into()], env);
    }
    let bashrc = dir.join("bashrc");
    if name == "bash" && bashrc.is_file() {
        return (vec!["--rcfile".into(), bashrc.display().to_string(), "-i".into()], vec![]);
    }
    (vec!["-l".into()], vec![])
}

/// `word` as one sh word.
pub fn sh_quote(word: &str) -> String {
    if !word.is_empty() && word.chars().all(|c| c.is_ascii_alphanumeric() || "_./-".contains(c)) {
        word.to_string()
    } else {
        format!("'{}'", word.replace('\'', r"'\''"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn joins_a_burst_into_one_piece_and_sends_a_lone_one_at_once() {
        let (tx, rx) = mpsc::channel();
        let (sent, got) = mpsc::channel();
        let flusher = std::thread::spawn(move || coalesce(rx, Duration::from_millis(200), |text| sent.send((text, Instant::now())).unwrap()));
        let start = Instant::now();
        tx.send("a".to_string()).unwrap(); // after quiet: at once
        let (text, at) = got.recv().unwrap();
        assert_eq!(text, "a");
        assert!(at - start < Duration::from_millis(100));
        for piece in ["b", "c", "d"] {
            tx.send(piece.to_string()).unwrap(); // within the frame: held and joined
        }
        let (text, at) = got.recv().unwrap();
        assert_eq!(text, "bcd");
        assert!(at - start >= Duration::from_millis(200));
        tx.send("e".to_string()).unwrap();
        drop(tx); // ended mid-frame: the remainder still goes
        flusher.join().unwrap();
        assert_eq!(got.recv().unwrap().0, "e");
        assert!(got.try_recv().is_err());
    }

    #[test]
    fn hooks_zsh_and_bash_only_when_the_files_are_there() {
        let data = std::env::temp_dir().join(format!("tg-hook-{}", uuid::Uuid::new_v4()));
        assert_eq!(hook(&data, "/bin/zsh"), (vec!["-l".to_string()], vec![]));
        std::fs::create_dir_all(data.join("shell-hook/zsh")).unwrap();
        std::fs::write(data.join("shell-hook/zsh/.zshrc"), "").unwrap();
        std::fs::write(data.join("shell-hook/bashrc"), "").unwrap();
        let (login, env) = hook(&data, "/bin/zsh");
        assert_eq!(login, vec!["-l"]);
        assert!(env.contains(&("ZDOTDIR".into(), data.join("shell-hook/zsh").display().to_string())));
        let (login, env) = hook(&data, "/opt/homebrew/bin/bash");
        assert_eq!(login, vec!["--rcfile".to_string(), data.join("shell-hook/bashrc").display().to_string(), "-i".into()]);
        assert!(env.is_empty());
        assert_eq!(hook(&data, "/usr/local/bin/fish").0, vec!["-l"]);
        assert_eq!(sh_quote("/bin/zsh"), "/bin/zsh");
        assert_eq!(sh_quote("/Users/me/Library/Application Support/x"), "'/Users/me/Library/Application Support/x'");
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
        let _ = std::fs::remove_dir_all(data);
    }

    #[test]
    fn reads_the_folder_a_powershell_prompt_reported_last() {
        assert_eq!(cwd_said("a\x1b]9;9;\"C:\\one\"\x07PS> cd two\r\n\x1b]9;9;\"C:\\one\\two\"\x07PS> "), Some(r"C:\one\two".into()));
        assert_eq!(cwd_said("no prompt yet"), None);
        assert_eq!(cwd_said("\x1b]9;9;\"C:\\cut off"), None);
    }

    #[test]
    fn strips_terminal_control_sequences() {
        assert_eq!(
            strip_ansi("\u{1b}[31mred\u{1b}[0m\r\n\u{1b}]0;title\u{7}"),
            "red\r\n"
        );
    }

    /// Feeds `chunks` through `drain_utf8` the way the reader thread does and joins what comes out.
    fn feed(chunks: &[&[u8]]) -> (String, Vec<u8>) {
        let (mut pending, mut out) = (Vec::new(), String::new());
        for chunk in chunks {
            pending.extend_from_slice(chunk);
            out.push_str(&drain_utf8(&mut pending));
        }
        (out, pending)
    }

    #[test]
    fn multibyte_char_split_at_every_boundary_arrives_intact() {
        let text = "a é € 😀 z";
        let bytes = text.as_bytes();
        for cut in 0..=bytes.len() {
            let (out, rest) = feed(&[&bytes[..cut], &bytes[cut..]]);
            assert_eq!(out, text, "split at byte {cut}");
            assert!(rest.is_empty(), "split at byte {cut}");
        }
    }

    #[test]
    fn text_before_a_split_char_is_sent_at_once() {
        let mut pending = b"ok \xE2\x82".to_vec(); // "€" is E2 82 AC
        assert_eq!(drain_utf8(&mut pending), "ok ");
        assert_eq!(pending, b"\xE2\x82");
    }

    #[test]
    fn invalid_bytes_become_one_replacement_char_each() {
        assert_eq!(feed(&[b"f\xFFo"]).0, "f\u{FFFD}o");
        assert_eq!(feed(&[b"\xFF\xFE"]).0, "\u{FFFD}\u{FFFD}");
    }

    #[test]
    fn truncated_sequence_followed_by_ascii_is_one_replacement_char() {
        // E2 82 is cut short by 'A': one U+FFFD for the whole broken sequence (maximal subpart), then the 'A'
        let (out, rest) = feed(&[b"\xE2\x82A"]);
        assert_eq!(out, "\u{FFFD}A");
        assert!(rest.is_empty());
    }

    #[test]
    fn invalid_byte_after_a_held_prefix_is_resolved_on_the_next_read() {
        let (out, rest) = feed(&[b"x\xE2\x82", b"y"]);
        assert_eq!(out, "x\u{FFFD}y");
        assert!(rest.is_empty());
    }

    #[test]
    fn mixed_valid_invalid_and_split_input_never_loses_valid_text() {
        let (out, rest) = feed(&[b"a\xFF\xC3", b"\xA9b\xF0\x9F", b"\x98\x80c"]);
        assert_eq!(out, "a\u{FFFD}éb😀c");
        assert!(rest.is_empty());
    }

    // ---- real shells (unix): the Shell is built by hand, create() needs a live AppHandle ----

    #[cfg(unix)]
    fn spawn(ptys: &Ptys, program: &str, args: &[&str]) -> (String, Arc<Shell>, mpsc::Receiver<String>) {
        let mut command = CommandBuilder::new(program);
        command.args(args);
        command.env_clear();
        command.env("PATH", "/usr/bin:/bin");
        let pair = native_pty_system().openpty(PtySize { rows: 30, cols: 100, pixel_width: 0, pixel_height: 0 }).unwrap();
        let child = pair.slave.spawn_command(command).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let writer = pair.master.take_writer().unwrap();
        let input = input(writer, pair.master.as_ref());
        let shell = Arc::new(Shell {
            pid: child.process_id(),
            master: Mutex::new(pair.master),
            input,
            child: Mutex::new(child),
            cmd: None,
            buffer: Mutex::new(String::new()),
        });
        let id = "pty-test".to_string();
        ptys.shells.lock().unwrap().insert(id.clone(), Arc::clone(&shell));
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (mut pending, mut chunk) = (Vec::new(), [0u8; 4096]);
            while let Ok(n) = reader.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                pending.extend_from_slice(&chunk[..n]);
                if tx.send(drain_utf8(&mut pending)).is_err() {
                    break;
                }
            }
        });
        (id, shell, rx)
    }

    /// Reads until `needle` shows up in the output (or 5 s pass) and returns everything read.
    #[cfg(unix)]
    fn read_until(rx: &mpsc::Receiver<String>, needle: &str) -> String {
        let (mut all, deadline) = (String::new(), std::time::Instant::now() + Duration::from_secs(5));
        while !all.contains(needle) {
            let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) else { break };
            match rx.recv_timeout(left) {
                Ok(part) => all.push_str(&part),
                Err(_) => break,
            }
        }
        all
    }

    #[cfg(unix)]
    #[test]
    fn quit_saves_each_shells_folder_and_output_for_the_next_launch() {
        let dir = std::env::temp_dir().join(format!("those-guys-shells-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        let file = dir.join("shells.json");
        let ptys = Ptys::default();
        ptys.restore_from(file.clone());
        let (id, shell, rx) = spawn(&ptys, "/bin/sh", &[]);
        ptys.write(&id, &format!("cd '{}'; echo here$((0+1))\n", dir.display()));
        read_until(&rx, "here1\r\n");
        shell.buffer.lock().unwrap().push_str("old output\x1b[?1049h");
        ptys.kill_all();

        let next = Ptys::default();
        next.restore_from(file);
        let saved = next.saved.lock().unwrap().remove(&id).expect("saved at quit");
        assert_eq!(saved.cwd.as_deref(), Some(dir.to_str().unwrap()));
        assert!(revived(saved.buffer).ends_with("old output\x1b[?1049h\x1b[?1049l\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\r\n"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn resize_ignores_zero_and_absurd_sizes_like_electron() {
        // old pty.ts: `ok = n => Number.isInteger(n) && n > 0 && n <= 1000`; anything else leaves the size alone.
        // The sidecar's src/main/pty.ts still filters before `pty.resize`, so this only guards the Rust side on its own.
        let ptys = Ptys::default();
        let (id, _shell, rx) = spawn(&ptys, "/bin/sh", &[]);
        for (cols, rows) in [(0u16, 0u16), (0, 24), (80, 0), (1001, 24), (80, 1001), (u16::MAX, u16::MAX)] {
            ptys.resize(&id, cols, rows);
            ptys.write(&id, "stty size; echo mark$((0+1))\n");
            let out = read_until(&rx, "mark1\r\n");
            assert!(out.contains("30 100"), "resize({cols}, {rows}) should be ignored, shell sees: {out:?}");
        }
        ptys.kill(&id);
    }

    #[cfg(unix)]
    #[test]
    fn kill_removes_the_shell_and_hangs_up_its_whole_group() {
        let ptys = Ptys::default();
        let (id, shell, rx) = spawn(&ptys, "/bin/sh", &["-c", "sleep 60 & echo child=$!; wait"]);
        let out = read_until(&rx, "\n");
        let child: i32 = out.split("child=").nth(1).and_then(|s| s.trim().split_whitespace().next()).and_then(|s| s.parse().ok()).expect(&out);
        assert_eq!(unsafe { libc::kill(child, 0) }, 0, "grandchild should be running");
        ptys.kill(&id);
        assert!(ptys.get(&id).is_none());
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let gone = |pid| unsafe { libc::kill(pid, 0) } != 0;
        while std::time::Instant::now() < deadline && !(gone(child) && shell.child.lock().unwrap().try_wait().unwrap().is_some()) {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(shell.child.lock().unwrap().try_wait().unwrap().is_some(), "shell still running");
        assert!(gone(child), "background child of the shell survived the hang-up");
    }

    #[cfg(unix)]
    #[test]
    fn busy_flags_a_foreground_job_but_not_a_prompt() {
        let ptys = Ptys::default();
        let (id, _shell, rx) = spawn(&ptys, "/bin/sh", &["-i"]);
        ptys.write(&id, "echo rea$((0+1))dy\n");
        read_until(&rx, "rea1dy\r\n");
        assert!(ptys.busy(&[id.clone()]).is_empty(), "idle prompt flagged busy");
        ptys.write(&id, "sleep 30\n");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while ptys.busy(&[id.clone()]).is_empty() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(ptys.busy(&[id.clone()]).len(), 1, "running `sleep` not flagged");
        ptys.kill(&id);
    }

    #[cfg(unix)]
    fn wait_until(mut done: impl FnMut() -> bool) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !done() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        done()
    }

    #[cfg(unix)]
    #[test]
    fn ctrl_c_gets_past_a_paste_stuck_on_a_program_that_never_reads() {
        let ptys = Ptys::default();
        let (id, _shell, rx) = spawn(&ptys, "/bin/sh", &["-i"]);
        ptys.write(&id, "echo rea$((0+1))dy\n");
        read_until(&rx, "rea1dy\r\n");
        ptys.write(&id, "sleep 30\n");
        assert!(wait_until(|| !ptys.busy(&[id.clone()]).is_empty()), "sleep never started");
        ptys.write(&id, &"x".repeat(64 * 1024)); // fills the tty's input queue: the write blocks
        ptys.write(&id, "\x03");
        assert!(wait_until(|| ptys.busy(&[id.clone()]).is_empty()), "Ctrl+C stuck behind the paste");
        ptys.kill(&id);
    }

    #[cfg(unix)]
    #[test]
    fn ctrl_c_never_blocks_on_a_full_tty_queue() {
        let ptys = Arc::new(Ptys::default());
        let (id, _shell, rx) = spawn(&ptys, "/bin/sh", &["-i"]);
        ptys.write(&id, "echo rea$((0+1))dy\n");
        read_until(&rx, "rea1dy\r\n");
        ptys.write(&id, "stty -icanon; sleep 100\n"); // no line limit: the paste fills the raw queue and master writes block
        assert!(wait_until(|| !ptys.busy(&[id.clone()]).is_empty()), "sleep never started");
        ptys.write(&id, &"x".repeat(170 * 1024)); // far past the tty queue: a write of the byte itself would block
        std::thread::sleep(Duration::from_millis(300));
        let (done, returned) = mpsc::channel();
        let (p, i) = (Arc::clone(&ptys), id.clone());
        std::thread::spawn(move || {
            p.write(&i, "\x03");
            let _ = done.send(());
        });
        assert!(returned.recv_timeout(Duration::from_secs(2)).is_ok(), "Ctrl+C write blocked");
        assert!(wait_until(|| ptys.busy(&[id.clone()]).is_empty()), "sleep survived Ctrl+C");
        // nothing of the paste reaches the prompt: leftover x's would turn this into an unknown command
        ptys.write(&id, "echo do$((0+1))ne\n");
        assert!(read_until(&rx, "do1ne\r\n").contains("do1ne\r\n"), "paste leaked past Ctrl+C");
        ptys.kill(&id);
    }

    #[cfg(unix)]
    #[test]
    fn quit_kills_a_foreground_job_that_ignores_the_hang_up() {
        let ptys = Ptys::default();
        let (id, _shell, rx) = spawn(&ptys, "/bin/sh", &["-i"]);
        ptys.write(&id, "sh -c 'trap \"\" HUP; echo job=$$ end; exec sleep 60'\n");
        let out = read_until(&rx, " end\r\n");
        let job: i32 = out.split("\njob=").nth(1).and_then(|s| s.split_whitespace().next()).and_then(|s| s.parse().ok()).expect(&out);
        assert!(wait_until(|| !ptys.busy(&[id.clone()]).is_empty()), "job never took the foreground");
        ptys.kill_all();
        assert!(wait_until(|| unsafe { libc::kill(job, 0) } != 0), "job that ignores SIGHUP survived quit");
    }
}

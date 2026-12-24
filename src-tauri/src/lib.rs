//! Those guys, as a Tauri app. This process owns the windows, the menu and the tray, PTYs and the local file/Git core;
//! high-level app logic remains in the Bun backend where its SDK and streaming integrations live.

mod assets;
mod card;
mod core;
mod dialogs;
mod host;
mod lint;
mod lsp;
mod look;
mod menus;
#[cfg(target_os = "macos")]
mod mic;
mod native;
#[cfg(target_os = "macos")]
mod notify_mac;
mod pty;
mod rpc;
mod watch;
mod windows;

use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{AppHandle, Manager, RunEvent, WebviewWindow};

/// A program run in the background. On Windows a GUI app's console children each flash up a console window without CREATE_NO_WINDOW.
pub(crate) fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut command = Command::new(program);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
    command
}

/// Runs a Windows update's installer. Installed where this user can't write (Program Files, picked when installing as
/// admin), it's started with the "runas" verb: Windows asks for admin then, instead of the installer failing quietly. The
/// installer relaunches the app as the user, not elevated (RunAsUser).
fn run_installer(installer: &std::path::Path) {
    const ARGS: &str = "/P /R /UPDATE";
    #[cfg(windows)]
    if !app_dir_writable() {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
        let wide = |s: &std::ffi::OsStr| s.encode_wide().chain(Some(0)).collect::<Vec<u16>>();
        let (verb, file, args) = (wide("runas".as_ref()), wide(installer.as_os_str()), wide(ARGS.as_ref()));
        // > 32 is success; a declined prompt leaves this version in place, the update is offered again
        unsafe { ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), file.as_ptr(), args.as_ptr(), std::ptr::null(), SW_SHOWNORMAL) };
        return;
    }
    let _ = Command::new(installer).args(ARGS.split(' ')).spawn();
}

/// Whether this user can write the app's folder: a file created and removed there.
#[cfg(windows)]
fn app_dir_writable() -> bool {
    let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from)) else { return true };
    let probe = dir.join(format!(".write-test-{}", std::process::id()));
    let ok = OpenOptions::new().write(true).create_new(true).open(&probe).is_ok();
    let _ = fs::remove_file(&probe);
    ok
}

/// Where the start spends its time, on stderr (`TG_BENCH=1`): milliseconds since the process began.
pub fn trace(what: &str) {
    use std::sync::OnceLock;
    static START: OnceLock<std::time::Instant> = OnceLock::new();
    let start = START.get_or_init(std::time::Instant::now);
    if std::env::var_os("TG_BENCH").is_some() {
        eprintln!("[tg-trace] {:>6} ms  {what}", start.elapsed().as_millis());
    }
}

/// Everything the shell shares between its tasks and the commands the page calls.
pub struct Shared {
    pub sidecar: Arc<rpc::Sidecar>,
    pub data_dir: PathBuf,
    pub pending_files: Mutex<Vec<String>>,
    pub ptys: pty::Ptys,
    pub lsp: lsp::Servers,
    pub watchers: watch::Watchers,
    pub awake: native::Awake,
    pub quitting: AtomicBool,
    /// A Windows update's installer, run once the app has quit (backend/update.ts).
    pub installer: Mutex<Option<PathBuf>>,
}

/// Someone asked to quit (⌘Q, the menu, the tray, an update): the app decides, and may ask the person first.
pub fn request_quit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let sidecar = Arc::clone(&app.state::<Shared>().sidecar);
        // A stuck sidecar answers nothing, not even the quit question: ⌘Q would do nothing. Any answer, even an error, is
        // alive; the quit question itself has no time limit, since it may be waiting on the person.
        let ping = sidecar.request("ping", Value::Null);
        if tokio::time::timeout(std::time::Duration::from_secs(5), ping).await.is_err() {
            return quit(&app, 0);
        }
        match sidecar.request("app.quit", Value::Null).await {
            Ok(answer)
                if answer
                    .get("cancel")
                    .and_then(Value::as_bool)
                    .unwrap_or(false) => {}
            _ => quit(&app, 0),
        }
    });
}

/// Exits for real: the sidecar is stopped, the shells hung up, and the app goes.
pub fn quit(app: &AppHandle, code: i32) {
    if let Some(state) = app.try_state::<Shared>() {
        state.quitting.store(true, Ordering::SeqCst);
    }
    app.exit(code);
}

pub fn zoom(window: &WebviewWindow, change: impl Fn(f64) -> f64) {
    use std::sync::Mutex;
    static CURRENT: Mutex<f64> = Mutex::new(1.0);
    let mut current = CURRENT.lock().unwrap();
    *current = change(*current);
    let _ = window.set_zoom(*current);
}

/// The app's data and log folders, where Electron kept them (package.json `name`): userData is `~/Library/Application Support/those-guys`,
/// `%APPDATA%\those-guys` or `~/.config/those-guys`; logs are `~/Library/Logs/those-guys` on macOS, userData's `logs` elsewhere.
fn data_dir() -> PathBuf {
    std::env::var_os("TG_USER_DATA")
        .map(PathBuf::from)
        .or_else(|| dirs::config_dir().map(|d| d.join("those-guys")))
        .unwrap_or_else(|| PathBuf::from(".those-guys"))
}

fn paths() -> Value {
    let name = "those-guys";
    let data = data_dir();
    let logs = if cfg!(target_os = "macos") {
        dirs::home_dir().map(|h| h.join("Library/Logs").join(name))
    } else {
        Some(data.join("logs"))
    }
    .unwrap_or_else(|| data.join("logs"));
    json!({ "userData": data, "logs": logs })
}

/// What the page asks before its modules load: the OS it runs on and the UI language.
#[tauri::command]
async fn tg_boot(state: tauri::State<'_, Shared>) -> Result<Value, String> {
    state.sidecar.when_up().await;
    let boot = state.sidecar.request("boot", Value::Null).await?;
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    Ok(json!({ "platform": platform, "lang": boot.get("lang").cloned().unwrap_or(json!("en")) }))
}

const LOCAL_FALLBACKS: &[&str] = &[
    "pty:create",
    "pty:write",
    "pty:resize",
    "pty:kill",
    "pty:buffer",
    "pty:alive",
    "pty:tail",
    "git:status",
    "git:branches",
    "git:fetch",
    "git:switch",
    "git:push",
    "git:pull",
    "git:remote",
    "git:head",
    "git:show",
    "git:changes",
    "git:init",
    "git:stage",
    "git:unstage",
    "git:discard",
    "git:commit",
    "git:log",
    "git:commitFiles",
    "git:stageContent",
    "git:stash",
    "git:stashPop",
    "git:stashApply",
    "git:stashDrop",
    "git:stashList",
    "fs:list",
    "fs:create",
    "fs:rename",
    "fs:copy",
    "fs:trash",
    "fs:all",
    "fs:search",
    "fs:reveal",
    "fs:browse",
    "fs:watch",
    "fs:replace",
    "fsp:stat",
    "fsp:readdir",
    "fsp:read",
    "fsp:probe",
    "fsp:write",
    "fsp:mkdir",
    "fsp:delete",
    "fsp:rename",
    "lsp:start",
    "lsp:send",
    "lsp:stop",
    "lint:run",
    "chats:image",
    "chats:file",
    "chats:pastes",
    "chats:openImage",
    "chats:out",
    "chats:openOut",
    "chats:openOutDir",
    "chats:artifact",
];

fn is_local_fallback(name: &str) -> bool {
    LOCAL_FALLBACKS.contains(&name)
}

/// `window.tg.call(name, …args)`: direct Rust handlers first, then explicit Bun fallbacks.
#[tauri::command]
async fn tg_call(
    window: WebviewWindow,
    state: tauri::State<'_, Shared>,
    name: String,
    args: Vec<Value>,
) -> Result<Value, String> {
    let id = windows::id_of(window.label())?;
    if name == "files:take" {
        let mut pending = state.pending_files.lock().unwrap();
        let files = pending.clone();
        let result = core::take_files(&state.data_dir, &files);
        if result.is_ok() {
            pending.clear();
        }
        return result;
    }
    if name == "session:end" {
        let pty_ids = args
            .first()
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let chat_ids = args
            .get(1)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for id in pty_ids.iter().filter_map(Value::as_str) {
            state.ptys.kill(id);
        }
        let sidecar = Arc::clone(&state.sidecar);
        tauri::async_runtime::spawn(async move {
            sidecar.when_up().await;
            sidecar
                .notify(
                    "session.end",
                    json!({ "ptyIds": pty_ids, "chatIds": chat_ids }),
                )
                .await;
        });
        return Ok(Value::Null);
    }
    if let Some(result) = direct_os_call(&window, &name, &args).await {
        return result;
    }
    if let Some(result) = direct_lsp_call(&state, &window, &name, &args) {
        return result;
    }
    if name == "lint:run" {
        if let Some(result) = lint::call(&state.data_dir, &args).await {
            return result;
        }
    }
    if name == "fs:watch" {
        if let Some(project_id) = args.first().and_then(Value::as_str) {
            if let Some(root) = core::project_root(&state.data_dir, project_id) {
                state.watchers.start(
                    window.app_handle(),
                    window.label().to_string(),
                    project_id.to_string(),
                    root,
                );
                return Ok(Value::Null);
            }
        }
    }
    if let Some(result) = direct_project_call(&state, &window, &name, &args).await {
        if result.is_ok() {
            notify_sidecar_change(&state, &name, &args).await;
        }
        return result;
    }
    let look_data_dir = state.data_dir.clone();
    let look_name = name.clone();
    let look_args = args.clone();
    if let Some(result) = tauri::async_runtime::spawn_blocking(move || {
        look::call(&look_data_dir, &look_name, &look_args)
    })
    .await
    .map_err(|error| error.to_string())?
    {
        return result;
    }
    if name == "fs:search" {
        // hits reach the window in batches as they're found (`search:hits` with the caller's token); the call still returns them all
        if let Some(root) = args.first().and_then(Value::as_str).and_then(|id| core::project_root(&state.data_dir, id)) {
            let window = window.clone();
            return tauri::async_runtime::spawn_blocking(move || {
                let options = args.get(2).cloned().unwrap_or(Value::Null);
                let token = options.get("token").cloned().unwrap_or(Value::Null);
                core::search_streaming(&root, args.get(1).and_then(Value::as_str).unwrap_or(""), &options, &mut |hits| {
                    let _ = tauri::Emitter::emit_to(&window, window.label(), "tg:event", json!(["search:hits", { "token": token, "hits": hits }]));
                })
            })
            .await
            .map_err(|error| error.to_string())?;
        }
    }
    let data_dir = state.data_dir.clone();
    let core_name = name.clone();
    let core_args = args.clone();
    if let Some(result) =
        tauri::async_runtime::spawn_blocking(move || core::call(&data_dir, &core_name, &core_args))
            .await
            .map_err(|error| error.to_string())?
    {
        if result.is_ok() {
            if name == "projects:close" {
                if let Some(id) = args.first().and_then(Value::as_str) {
                    state.watchers.stop(id);
                    state.lsp.stop_project(id);
                }
            }
            notify_sidecar_change(&state, &name, &args).await;
        }
        return result;
    }
    if let Some(result) = direct_pty_call(&state, &window, id, &name, &args) {
        return result;
    }
    state.sidecar.when_up().await;
    let route = if is_local_fallback(&name) {
        "local.fallback"
    } else {
        "backend.call"
    };
    state
        .sidecar
        .request(route, json!({ "window": id, "name": name, "args": args }))
        .await
}

async fn direct_os_call(window: &WebviewWindow, name: &str, args: &[Value]) -> Option<Result<Value, String>> {
    match name {
        "files:saveCopy" => Some(dialogs::save_copy(window.app_handle().clone(), args).await),
        "log:renderer" => {
            let level = args.first().and_then(Value::as_str).unwrap_or("log");
            let message = args.get(1).and_then(Value::as_str).unwrap_or("");
            let message = message.chars().take(2000).collect::<String>();
            Some(write_log(&format!("renderer:{level}"), &message).map(|_| Value::Null))
        }
        "app:revealLog" => Some(async {
            let path = debug_log_path();
            tauri::async_runtime::spawn_blocking(move || native::reveal(&path.display().to_string()))
                .await
                .map_err(|error| error.to_string())??;
            Ok(Value::Null)
        }.await),
        "notify:settings" => Some(async {
            let url = if cfg!(windows) {
                "ms-settings:notifications"
            } else {
                "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.thoseguys.app"
            };
            let url = url.to_string();
            tauri::async_runtime::spawn_blocking(move || native::open_external(&url))
                .await
                .map_err(|error| error.to_string())??;
            Ok(Value::Null)
        }.await),
        "sound:play" => {
            native::play_sound(args.first().and_then(Value::as_str).unwrap_or("Ping"));
            Some(Ok(Value::Null))
        }
        "notify:test" => {
            let title = args.first().and_then(Value::as_str).unwrap_or("Those guys");
            let body = args
                .get(1)
                .and_then(Value::as_str)
                .unwrap_or("This is how those guys tells you an agent needs you.");
            native::play_sound("Ding");
            Some(native::notify(
                window.app_handle(),
                &json!({
                    "id": 0,
                    "title": title,
                    "body": body
                }),
            ).map(|_| Value::Null))
        }
        "perms:get" => {
            let status = native::permissions();
            Some(Ok(json!({ "screen": status.get("screen").cloned().unwrap_or(json!("unknown")), "mic": status.get("microphone").cloned().unwrap_or(json!("unknown")) })))
        }
        "perms:ask" => Some(async {
            let which = args.first().and_then(Value::as_str).ok_or("perms:ask: missing which")?;
            let kind = if which == "mic" { "microphone" } else { "screen" };
            let _ = native::ask_permission(kind).await;
            let status = native::permissions();
            if status.get(kind).and_then(Value::as_str) != Some("granted") {
                let url = if cfg!(windows) {
                    "ms-settings:privacy"
                } else if kind == "microphone" {
                    "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
                } else {
                    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
                };
                let url = url.to_string();
                tauri::async_runtime::spawn_blocking(move || native::open_external(&url))
                    .await
                    .map_err(|error| error.to_string())??;
            }
            Ok(Value::Null)
        }.await),
        _ => None,
    }
}

fn direct_lsp_call(
    state: &Shared,
    window: &WebviewWindow,
    name: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match name {
        "lsp:servers" => {
            let root = args
                .get(1)
                .and_then(Value::as_str)
                .and_then(|id| core::project_root(&state.data_dir, id));
            let language = args.first().and_then(Value::as_str).unwrap_or("");
            let project_id = args.get(1).and_then(Value::as_str).unwrap_or("");
            let trusted = core::trusted(&state.data_dir, project_id);
            Some(Ok(json!(lsp::servers_for(language, root.as_deref())
                .iter()
                .filter(|s| trusted || lsp::reads_only(s.id))
                .map(|s| json!({ "id": s.id, "languages": s.languages, "install": s.install }))
                .collect::<Vec<_>>())))
        }
        "lsp:start" => {
            let (Some(project_id), Some(server_id)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
            ) else {
                return Some(Err("lsp:start: missing arguments".into()));
            };
            if !lsp::reads_only(server_id) && !core::trusted(&state.data_dir, project_id) {
                return Some(Ok(json!(false)));
            }
            let Some(root) = core::project_root(&state.data_dir, project_id) else {
                return None;
            };
            let key = format!("{project_id}:{server_id}");
            state
                .lsp
                .start(
                    window.app_handle(),
                    window.label().to_string(),
                    key,
                    &root,
                    server_id,
                )
                .map(|started| Ok(json!(started)))
        }
        "lsp:send" => {
            let (Some(key), Some(message)) = (args.first().and_then(Value::as_str), args.get(1))
            else {
                return Some(Err("lsp:send: missing arguments".into()));
            };
            if state.lsp.has(key) {
                let _ = state.lsp.send(key, message);
                Some(Ok(Value::Null))
            } else {
                None
            }
        }
        "lsp:stop" => {
            let Some(key) = args.first().and_then(Value::as_str) else {
                return Some(Err("lsp:stop: missing key".into()));
            };
            if state.lsp.has(key) {
                state.lsp.stop(key);
                Some(Ok(Value::Null))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn debug_log_path() -> PathBuf {
    let dir = if cfg!(target_os = "macos") {
        dirs::home_dir()
            .map(|home| home.join("Library/Logs/those-guys"))
            .unwrap_or_else(|| data_dir().join("logs"))
    } else {
        data_dir().join("logs")
    };
    dir.join("debug.log")
}

fn write_log(tag: &str, message: &str) -> Result<(), String> {
    let file = debug_log_path();
    let parent = file.parent().ok_or("log path has no parent")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    if fs::metadata(&file)
        .map(|meta| meta.len() > 5 * 1024 * 1024)
        .unwrap_or(false)
    {
        let old = file.with_file_name("debug.old.log");
        let _ = fs::rename(&file, old);
    }
    let mut out = OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
        .map_err(|error| error.to_string())?;
    use std::io::Write;
    writeln!(out, "{} [{tag}] {message}", chrono_like_timestamp())
        .map_err(|error| error.to_string())
}

fn chrono_like_timestamp() -> String {
    // ISO 8601 UTC like the backend's lines, without adding a date/time crate to the shell.
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    iso_utc(ms)
}

/// Howard Hinnant's days-to-civil date.
fn iso_utc(ms: i64) -> String {
    let (days, rem) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    let (h, mi, s, milli) = (rem / 3_600_000, rem / 60_000 % 60, rem / 1000 % 60, rem % 1000);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{milli:03}Z")
}

#[cfg(test)]
mod iso_tests {
    #[test]
    fn iso_utc() {
        assert_eq!(super::iso_utc(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(super::iso_utc(1_792_604_841_123), "2026-10-21T17:47:21.123Z");
        assert_eq!(super::iso_utc(951_782_400_000), "2000-02-29T00:00:00.000Z");
    }
}

async fn direct_project_call(
    state: &Shared,
    window: &WebviewWindow,
    name: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    let options = match name {
        "projects:open" => {
            json!({ "options": { "properties": ["openDirectory", "createDirectory"], "defaultPath": core::project_start_dir(&state.data_dir), "message": args.first().and_then(Value::as_str).unwrap_or("Open a project folder") } })
        }
        "projects:pickDir" => {
            json!({ "options": { "properties": ["openDirectory", "createDirectory"], "defaultPath": args.first().and_then(Value::as_str), "message": args.get(1).and_then(Value::as_str).unwrap_or("Where should the project live?") } })
        }
        _ => return None,
    };
    let picked = match dialogs::open(window.app_handle().clone(), options).await {
        Ok(value) => value,
        Err(error) => return Some(Err(error)),
    };
    let Some(path) = picked
        .get("filePaths")
        .and_then(Value::as_array)
        .and_then(|paths| paths.first())
        .and_then(Value::as_str)
    else {
        return Some(Ok(if name == "projects:open" {
            Value::Null
        } else {
            Value::Null
        }));
    };
    if name == "projects:pickDir" {
        return Some(Ok(Value::String(path.replace('\\', "/"))));
    }
    let data_dir = state.data_dir.clone();
    let path = path.to_string();
    Some(
        tauri::async_runtime::spawn_blocking(move || core::open_project(&data_dir, &path))
            .await
            .map_err(|error| error.to_string())
            .and_then(|result| result),
    )
}

async fn notify_sidecar_change(state: &Shared, name: &str, args: &[Value]) {
    let sidecar = Arc::clone(&state.sidecar);
    let name = name.to_string();
    let id = args.first().cloned().unwrap_or(Value::Null);
    let patch = args.first().cloned().unwrap_or(Value::Null);
    tauri::async_runtime::spawn(async move {
        sidecar.when_up().await;
        match name.as_str() {
            "projects:close" => sidecar.notify("project.closed", json!({ "id": id })).await,
            "projects:create" | "projects:open" | "projects:reopen" | "projects:rename" | "projects:order" | "projects:style" | "projects:trust" => {
                sidecar.notify("projects.changed", Value::Null).await
            }
            "prefs:set" => sidecar.notify("prefs.changed", patch).await,
            "accounts:rename" | "accounts:remove" | "accounts:color" => {
                sidecar.notify("accounts.changed", Value::Null).await
            }
            _ => {}
        }
    });
}

/// Calls whose implementation already lives in the shell do not need to cross the sidecar bridge.
fn direct_pty_call(
    state: &Shared,
    window: &WebviewWindow,
    window_id: u64,
    name: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    let string = |at: usize, what: &str| {
        args.get(at)
            .and_then(Value::as_str)
            .ok_or_else(|| format!("{name}: missing {what}"))
    };
    Some(match name {
        "pty:create" => {
            let Some(project_id) = args.first().and_then(Value::as_str) else {
                return Some(Err(format!("{name}: missing projectId")));
            };
            let Some(cwd) = core::project_root(&state.data_dir, project_id) else {
                return None;
            };
            let cmd = args
                .get(1)
                .and_then(Value::as_str)
                .filter(|cmd| !cmd.is_empty());
            let from = args.get(2).and_then(Value::as_str);
            let (shell, shell_args, cwd) = if cfg!(windows) {
                let shell = if command("where")
                    .arg("pwsh.exe")
                    .output()
                    .is_ok_and(|output| output.status.success())
                {
                    "pwsh.exe"
                } else {
                    "powershell.exe"
                };
                let args = cmd
                    .map(|cmd| {
                        vec![
                            "-NoLogo".into(),
                            "-NoExit".into(),
                            "-Command".into(),
                            cmd.into(),
                        ]
                    })
                    .unwrap_or_else(|| vec!["-NoLogo".into()]);
                (shell.to_string(), args, cwd)
            } else {
                let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
                // a command pane stays a (hooked) shell after its command exits
                let login = pty::hook(&state.data_dir, &shell).0;
                let again = std::iter::once(&shell).chain(&login).map(|word| pty::sh_quote(word)).collect::<Vec<_>>().join(" ");
                let args = cmd
                    .map(|cmd| vec!["-l".into(), "-c".into(), format!("{cmd}; exec {again}")])
                    .unwrap_or(login);
                (shell, args, cwd)
            };
            let mut env = serde_json::Map::new();
            for (key, value) in std::env::vars() {
                env.insert(key, Value::String(value));
            }
            env.insert("TERM_PROGRAM".into(), Value::String("those-guys".into()));
            env.insert("COLORTERM".into(), Value::String("truecolor".into()));
            env.insert("TERM".into(), Value::String("xterm-256color".into()));
            for (key, value) in pty::hook(&state.data_dir, &shell).1 {
                env.insert(key, Value::String(value));
            }
            if let Some(path) = pty::login_path() {
                env.insert("PATH".into(), Value::String(path.into()));
            }
            let params = json!({
                "window": window_id,
                "shell": shell,
                "args": shell_args,
                "cwd": cwd,
                "env": env,
                "cmd": cmd,
                "from": from,
            });
            let id = match state.ptys.create(window.app_handle(), &params) {
                Ok(id) => id,
                Err(error) => return Some(Err(error)),
            };
            let sidecar = Arc::clone(&state.sidecar);
            let owner = project_id.to_string();
            let created = id.clone();
            let cmd = cmd.map(str::to_string);
            tauri::async_runtime::spawn(async move {
                sidecar.when_up().await;
                // the pane's command: what the free-port rerun reruns when nothing was typed (backend/pty.ts)
                sidecar
                    .notify("pty.created", json!({ "id": created, "owner": owner, "cmd": cmd }))
                    .await;
            });
            Ok(Value::String(id))
        }
        "pty:write" => {
            let id = string(0, "id");
            let data = string(1, "data");
            match (id, data) {
                (Ok(id), Ok(data)) => {
                    state.ptys.write(id, data);
                    Ok(Value::Null)
                }
                (Err(error), _) | (_, Err(error)) => Err(error),
            }
        }
        "pty:resize" => {
            let id = string(0, "id");
            let cols = args.get(1).and_then(Value::as_u64);
            let rows = args.get(2).and_then(Value::as_u64);
            match (id, cols, rows) {
                (Ok(id), Some(cols), Some(rows))
                    if (1..=1000).contains(&cols) && (1..=1000).contains(&rows) =>
                {
                    state.ptys.resize(id, cols as u16, rows as u16);
                    Ok(Value::Null)
                }
                (Err(error), _, _) => Err(error),
                _ => Err(format!("{name}: invalid dimensions")),
            }
        }
        "pty:buffer" => string(0, "id").map(|id| Value::String(state.ptys.buffer(id))),
        "pty:alive" => string(0, "id").map(|id| json!(state.ptys.alive(id))),
        "pty:tail" => {
            let id = string(0, "id");
            let lines = args.get(1).and_then(Value::as_u64).unwrap_or(40).min(2000) as usize;
            id.map(|id| Value::String(state.ptys.tail(id, lines)))
        }
        "pty:kill" => string(0, "id").map(|id| {
            state.ptys.kill(id);
            Value::Null
        }),
        _ => return None,
    })
}

/// Benchmarking (`TG_BENCH=1`, see scripts/bench): the page says when its first screen is drawn, and this says so on stdout.
#[tauri::command]
fn bench_ready() {
    println!("TG_BENCH_READY");
}

/// Links the page opens (`window.open`) go to the real browser.
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    if url.starts_with("http://") || url.starts_with("https://") {
        native::open_external(&url)
    } else {
        Err("only http(s) links are allowed".into())
    }
}

pub fn run() {
    trace("main");
    let sidecar = rpc::Sidecar::new();
    let shared = Shared {
        sidecar: Arc::clone(&sidecar),
        data_dir: data_dir(),
        pending_files: Mutex::new(Vec::new()),
        ptys: pty::Ptys::default(),
        lsp: lsp::Servers::default(),
        watchers: watch::Watchers::default(),
        awake: native::Awake::default(),
        quitting: AtomicBool::new(false),
        installer: Mutex::new(None),
    };
    shared.ptys.restore_from(shared.data_dir.join("shells.json"));

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init());
    // Not on macOS: the system opens an app once and hands it its files, while the plugin's socket there is a fixed name in
    // /tmp, which another user of the Mac could take first (the app then wouldn't start).
    #[cfg(not(target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Some(state) = app.try_state::<Shared>() {
                queue_open_files(&app, argv.into_iter().skip(1).collect());
                state.sidecar.notify("app.activate", Value::Null).await;
            }
        });
    }));
    let app = builder
        .manage(shared)
        .manage(menus::Checks::default())
        .register_asynchronous_uri_scheme_protocol("tg-asset", assets::handle)
        .invoke_handler(tauri::generate_handler![
            tg_boot,
            tg_call,
            open_external,
            bench_ready
        ])
        .on_menu_event(|app, event| menus::click(app, &event))
        .setup(|app| {
            trace("setup");
            let handle = app.handle().clone();
            #[cfg(target_os = "macos")]
            if notify_mac::bundled() {
                notify_mac::init(&handle);
            }
            let state = app.state::<Shared>();
            let displays = native::displays(&handle);
            let resources = app
                .path()
                .resource_dir()
                .map(|d| d.display().to_string())
                .unwrap_or_default();
            let mut env: Vec<(String, String)> = vec![
                ("TG_PATHS".into(), paths().to_string()),
                (
                    "TG_PACKAGED".into(),
                    if cfg!(debug_assertions) { "0" } else { "1" }.into(),
                ),
                ("TG_VERSION".into(), app.package_info().version.to_string()),
                ("TG_RESOURCES".into(), resources),
                (
                    "TG_LOCALE".into(),
                    // an app opened from Finder has no $LANG: ask macOS for the first preferred language
                    {
                        #[cfg(target_os = "macos")]
                        let os = objc2_foundation::NSLocale::preferredLanguages().firstObject().map(|l| l.to_string());
                        #[cfg(not(target_os = "macos"))]
                        let os: Option<String> = None;
                        os
                    }
                    .or_else(|| std::env::var("LANG").ok().and_then(|l| l.split('.').next().map(|s| s.replace('_', "-"))))
                    .unwrap_or_else(|| "en-US".into()),
                ),
                ("TG_DISPLAYS".into(), displays.to_string()),
            ];
            if cfg!(debug_assertions) {
                // the unpackaged app reads the resources beside the source
                env.push((
                    "TG_RESOURCES".into(),
                    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                        .join("..")
                        .display()
                        .to_string(),
                ));
            }
            rpc::spawn(&handle, &state.sidecar, env, host::handle)?;
            trace("sidecar spawn requested");
            // the sidecar loads, then is told the app is up (it creates the window, the menu and the tray from there)
            let sidecar = Arc::clone(&state.sidecar);
            tauri::async_runtime::spawn(async move {
                sidecar.when_up().await;
                trace("sidecar is up: telling it the app is ready");
                let _ = sidecar.request("app.ready", Value::Null).await;
                trace("app.ready answered");
                // screens plugged in, removed or rearranged: the sidecar places the quick bar from this list
                // ponytail: polled, Tauri has no monitor-change event; use one if it gets it
                let mut last = displays;
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    let now = native::displays(&handle);
                    if now != last {
                        sidecar.notify("displays", now.clone()).await;
                        last = now;
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build the Those guys app");

    app.run(|app, event| match event {
        RunEvent::ExitRequested { api, .. } => {
            let quitting = app.state::<Shared>().quitting.load(Ordering::SeqCst);
            if quitting {
                return;
            }
            // someone asked to quit (⌘Q, the menu, the last window closing)
            api.prevent_exit();
            request_quit(app);
        }
        RunEvent::Exit => {
            let state = app.state::<Shared>();
            state.ptys.kill_all();
            state.lsp.stop_all();
            state.sidecar.kill();
            // Started from here: a child of the sidecar didn't outlive it. Once the sidecar is gone (it and what it started
            // hold the app's files); the installer itself closes this app if it's still exiting (Restart Manager, /P).
            let installer = state.installer.lock().unwrap().take();
            if let Some(installer) = installer {
                state.sidecar.wait_gone(std::time::Duration::from_secs(5));
                run_installer(&installer);
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            // thoseguys:// links (the widgets) go to the sidecar once it's up: a click can be what launched the app
            for url in urls.iter().filter(|u| u.scheme() == "thoseguys") {
                let (app, url) = (app.clone(), url.to_string());
                tauri::async_runtime::spawn(async move {
                    let sidecar = Arc::clone(&app.state::<Shared>().sidecar);
                    sidecar.when_up().await;
                    sidecar.notify("app.open-url", serde_json::json!({ "url": url })).await;
                });
            }
            let paths: Vec<String> = urls
                .iter()
                .filter_map(|u| u.to_file_path().ok())
                .map(|p| p.display().to_string())
                .collect();
            queue_open_files(app, paths);
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                app.state::<Shared>()
                    .sidecar
                    .notify("app.activate", Value::Null)
                    .await;
            });
        }
        _ => {}
    });
}

fn queue_open_files(app: &tauri::AppHandle, paths: Vec<String>) {
    let paths = paths
        .into_iter()
        .filter(|path| std::path::Path::new(path).is_file())
        .collect::<Vec<_>>();
    if paths.is_empty() {
        return;
    }
    if let Some(state) = app.try_state::<Shared>() {
        state.pending_files.lock().unwrap().extend(paths);
        if app.get_webview_window("w1").is_some() {
            let _ = windows::send(app, 1, "files:open", Value::Null);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::is_local_fallback;

    #[test]
    fn routes_only_local_fallback_calls_to_the_private_handler() {
        assert!(is_local_fallback("fs:list"));
        assert!(is_local_fallback("lsp:send"));
        assert!(!is_local_fallback("chats:send"));
        assert!(!is_local_fallback("prs:list"));
    }
}

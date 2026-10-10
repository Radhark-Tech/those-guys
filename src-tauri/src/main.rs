//! Those guys, as a Tauri app. This shell owns the windows, the menu and the tray, the PTYs and what only the OS can do;
//! the rest of the app (chats, agents, git, files, MCP, sync…) runs as a sidecar on bun and talks to it over `rpc`.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assets;
mod card;
mod dev;
mod dialogs;
mod host;
mod menus;
#[cfg(target_os = "macos")]
mod mic;
mod native;
mod pty;
mod rpc;
mod windows;

use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use tauri::{AppHandle, Manager, RunEvent, WebviewWindow};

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
    pub ptys: pty::Ptys,
    pub awake: native::Awake,
    pub quitting: AtomicBool,
}

/// Someone asked to quit (⌘Q, the menu, the tray, an update): the app decides, and may ask the person first.
pub fn request_quit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let sidecar = Arc::clone(&app.state::<Shared>().sidecar);
        match sidecar.request("app.quit", Value::Null).await {
            Ok(answer) if answer.get("cancel").and_then(Value::as_bool).unwrap_or(false) => {}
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
fn paths() -> Value {
    let name = "those-guys";
    let data = dirs::config_dir().map(|d| d.join(name)).unwrap_or_else(|| PathBuf::from(".those-guys"));
    let logs = if cfg!(target_os = "macos") { dirs::home_dir().map(|h| h.join("Library/Logs").join(name)) } else { Some(data.join("logs")) }.unwrap_or_else(|| data.join("logs"));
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

/// `window.tg.call(name, …args)`: the page's call to a handler in the sidecar, from one of the app's own windows.
#[tauri::command]
async fn tg_call(window: WebviewWindow, state: tauri::State<'_, Shared>, name: String, args: Vec<Value>) -> Result<Value, String> {
    let id = windows::id_of(window.label())?;
    state.sidecar.when_up().await;
    state.sidecar.request("ipc", json!({ "window": id, "name": name, "args": args })).await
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
        Err("só links http(s)".into())
    }
}

fn main() {
    trace("main");
    let sidecar = rpc::Sidecar::new();
    let shared = Shared { sidecar: Arc::clone(&sidecar), ptys: pty::Ptys::default(), awake: native::Awake::default(), quitting: AtomicBool::new(false) };

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Some(state) = app.try_state::<Shared>() {
                    state.sidecar.notify("app.second-instance", json!({ "argv": argv })).await;
                }
            });
        }))
        .manage(shared)
        .manage(menus::Checks::default())
        .register_asynchronous_uri_scheme_protocol("tg-asset", assets::handle)
        .invoke_handler(tauri::generate_handler![tg_boot, tg_call, open_external, bench_ready, dev::dev_result])
        .on_menu_event(|app, event| menus::click(app, &event))
        .setup(|app| {
            trace("setup");
            let handle = app.handle().clone();
            let state = app.state::<Shared>();
            let displays = native::displays(&handle);
            let resources = app.path().resource_dir().map(|d| d.display().to_string()).unwrap_or_default();
            let mut env: Vec<(String, String)> = vec![
                ("TG_PATHS".into(), paths().to_string()),
                ("TG_PACKAGED".into(), if cfg!(debug_assertions) { "0" } else { "1" }.into()),
                ("TG_VERSION".into(), app.package_info().version.to_string()),
                ("TG_RESOURCES".into(), resources),
                ("TG_LOCALE".into(), std::env::var("LANG").ok().and_then(|l| l.split('.').next().map(|s| s.replace('_', "-"))).unwrap_or_else(|| "en-US".into())),
                ("TG_DISPLAYS".into(), displays.to_string()),
            ];
            if cfg!(debug_assertions) {
                // the unpackaged app reads the resources beside the source
                env.push(("TG_RESOURCES".into(), PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").display().to_string()));
            }
            #[cfg(debug_assertions)]
            dev::serve(handle.clone());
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
        .expect("erro ao montar o Those guys");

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
            state.sidecar.kill();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            let paths: Vec<String> = urls.iter().filter_map(|u| u.to_file_path().ok()).map(|p| p.display().to_string()).collect();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let sidecar = Arc::clone(&app.state::<Shared>().sidecar);
                for path in paths {
                    sidecar.notify("app.open-file", json!({ "path": path })).await;
                }
            });
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                app.state::<Shared>().sidecar.notify("app.activate", Value::Null).await;
            });
        }
        _ => {}
    });
}

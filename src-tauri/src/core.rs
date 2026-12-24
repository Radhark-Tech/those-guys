//! Small, synchronous handlers for the Tauri shell and local data plane.
//! Agent and integration handlers remain in the Bun backend by design.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const HIDDEN: [&str; 7] = [
    ".git",
    "node_modules",
    ".DS_Store",
    "out",
    "dist",
    ".next",
    ".turbo",
];

pub fn project_root(data_dir: &Path, id: &str) -> Option<PathBuf> {
    match id {
        "files" => dirs::home_dir(),
        "quick" => {
            let path = dirs::home_dir()?.join("those-guys/quick");
            let _ = fs::create_dir_all(&path);
            Some(path)
        }
        _ if id.starts_with("pr:") => None,
        _ => {
            let projects = fs::read_to_string(data_dir.join("projects.json")).ok()?;
            let projects: Vec<Value> = serde_json::from_str(&projects).ok()?;
            projects
                .into_iter()
                .find(|p| p.get("id").and_then(Value::as_str) == Some(id))
                .and_then(|p| p.get("path").and_then(Value::as_str).map(|path| PathBuf::from(plain(path))))
                .filter(|path| {
                    !(cfg!(windows) && path.to_string_lossy().starts_with(r"\\wsl.localhost\"))
                })
        }
    }
}

/// Whether the project's own code may run by itself (its linters, language servers): not a pull request's checkout, Desk's
/// synced folder, or a project you haven't said you trust. A worktree (`wt:<project>:<folder>`) is as its project.
pub fn trusted(data_dir: &Path, id: &str) -> bool {
    let id = id.strip_prefix("wt:").and_then(|rest| rest.split(':').next()).unwrap_or(id);
    if id.starts_with("pr:") || id == "quick" {
        return false;
    }
    !load_projects(data_dir).iter().any(|p| p["id"] == id && !p["trust"].is_null())
}

fn projects(data_dir: &Path) -> Value {
    visible_projects(load_projects(data_dir))
}

fn load_projects(data_dir: &Path) -> Vec<Value> {
    let mut list = load_list(data_dir, "projects.json").unwrap_or_default();
    for project in &mut list {
        if let Some(path) = project.get("path").and_then(Value::as_str) {
            project["path"] = Value::String(plain(path));
        }
    }
    list
}

/// None when the file is missing. One that won't parse is moved aside first, so the next save can't overwrite it.
fn load_list(data_dir: &Path, name: &str) -> Option<Vec<Value>> {
    let file = data_dir.join(name);
    let text = fs::read_to_string(&file).ok()?;
    let list = serde_json::from_str::<Vec<Value>>(&text).ok();
    if list.is_none() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let _ = fs::rename(&file, data_dir.join(format!("{name}.corrupt-{stamp}")));
    }
    list
}

fn visible_projects(projects: Vec<Value>) -> Value {
    let projects = projects
        .into_iter()
        .filter(|project| {
            !project
                .get("closed")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        })
        .map(|mut project| {
            if let Some(path) = project.get("path").and_then(Value::as_str) {
                project["path"] = json!(path.replace('\\', "/"));
            }
            project
        })
        .collect::<Vec<_>>();
    json!(projects)
}

// Where a repo keeps its own icon, and the names it goes by, best first (a logo is often a wide wordmark: last).
const ICON_DIRS: [&str; 13] = ["", "public", "static", "assets", "src", "src/assets", "app", "src/app", "resources", "ui/public", "web/public", "frontend/public", "client/public"];
const ICON_FILES: [&str; 9] = ["icon.svg", "icon.png", "favicon.svg", "favicon.png", "apple-touch-icon.png", "favicon.ico", "icon.ico", "logo.svg", "logo.png"];

/// The images a project's own repo uses as its icon, best first (a better name, then the shallower folder), as data URLs:
/// up to `limit`, read only as they're taken. A tab asks for one; the editor lists six.
fn project_icons(root: &Path, limit: usize) -> Vec<Value> {
    let mut found = Vec::new();
    let Ok(root) = fs::canonicalize(root) else { return found };
    for file in ICON_FILES {
        for dir in ICON_DIRS {
            if found.len() == limit {
                return found;
            }
            let rel = if dir.is_empty() { file.to_string() } else { format!("{dir}/{file}") };
            // a symlink (the file or a folder on the way) could point anywhere on disk: a cloned repo's own files only
            let Ok(full) = fs::canonicalize(root.join(&rel)) else { continue };
            if !full.starts_with(&root) || !fs::metadata(&full).is_ok_and(|m| m.is_file() && m.len() <= 512 * 1024) {
                continue;
            }
            let Ok(bytes) = fs::read(&full) else { continue };
            let mime = match file.rsplit('.').next() {
                Some("svg") => "image/svg+xml",
                Some("ico") => "image/x-icon",
                _ => "image/png",
            };
            found.push(json!({ "path": rel, "src": format!("data:{mime};base64,{}", STANDARD.encode(bytes)) }));
        }
    }
    found
}

/// Where the icon editor keeps a project's picture (scaled down) to edit it again: beside projects.json, not in it,
/// since every project lookup reads that file whole. None for an id that isn't a plain name.
fn icon_source_path(data_dir: &Path, id: &str) -> Option<PathBuf> {
    (!id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
        .then(|| data_dir.join("project-icons").join(format!("{id}.txt")))
}

// projects.json selects one of two files. Keep its current file readable until the new settings commit.
fn replace_icon_source(current: &Path, next: &Path, src: Option<&str>, commit: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    let result = (|| {
        if let Some(src) = src {
            fs::create_dir_all(next.parent().unwrap()).map_err(|e| e.to_string())?;
            fs::write(next, src).map_err(|e| e.to_string())?;
        }
        commit()
    })();
    if result.is_ok() {
        let _ = fs::remove_file(current);
    } else if src.is_some() {
        let _ = fs::remove_file(next);
    }
    result
}

/// A theme color's variable, or a picked one riding as var()'s fallback: `var(--pick, #12ab34)` resolves to it wherever `var(${p.color})` is used.
fn valid_project_color(color: &str) -> bool {
    const THEME: [&str; 6] = ["--claude", "--codex", "--gemini", "--dev", "--tunnel", "--db"];
    THEME.contains(&color)
        || color.strip_prefix("--pick, #").is_some_and(|hex| hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit()))
}

fn save_json(data_dir: &Path, name: &str, value: &Value) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|error| error.to_string())?;
    let file = data_dir.join(name);
    // its own temp file: two saves at once must not rename each other's away
    let temp = file.with_extension(format!("json.{}.tmp", uuid::Uuid::new_v4()));
    fs::write(
        &temp,
        serde_json::to_vec_pretty(value).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    fs::rename(temp, file).map_err(|error| error.to_string())
}

fn with_projects_lock<T>(data_dir: &Path, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    with_lock(data_dir, "projects.json", f)
}

/// A file both this shell and the Bun backend change: one at a time, through `<name>.lock` (backend/store.ts `withLock`).
fn with_lock<T>(data_dir: &Path, name: &str, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    fs::create_dir_all(data_dir).map_err(|error| error.to_string())?;
    let lock = data_dir.join(format!("{name}.lock"));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        match fs::create_dir(&lock) {
            Ok(()) => break,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let stale = fs::metadata(&lock)
                    .and_then(|meta| meta.modified())
                    .ok()
                    .and_then(|time| time.elapsed().ok())
                    .is_some_and(|age| age > std::time::Duration::from_secs(30));
                if stale {
                    let _ = fs::remove_dir(&lock);
                    continue;
                }
                if std::time::Instant::now() >= deadline {
                    return Err(format!("{name} is busy"));
                }
                thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(error) => return Err(error.to_string()),
        }
    }
    let result = f();
    let _ = fs::remove_dir(&lock);
    result
}

fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .map_err(|error| error.to_string())?;
        file.write_all(bytes).map_err(|error| error.to_string())
    }
    #[cfg(not(unix))]
    {
        fs::write(path, bytes).map_err(|error| error.to_string())
    }
}

pub fn take_files(data_dir: &Path, files: &[String]) -> Result<Value, String> {
    let mut saved = fs::read_to_string(data_dir.join("loose-files.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Vec<String>>(&text).ok())
        .unwrap_or_default();
    for file in files {
        if !saved.iter().any(|old| old == file) {
            saved.push(file.clone());
        }
    }
    save_json(data_dir, "loose-files.json", &json!(saved))?;
    Ok(json!(files))
}

/// Phone access's relay: HTTPS, or plain HTTP on this computer; '' for the default (backend/phone.ts validRelay).
fn valid_relay(url: &str) -> bool {
    if url.is_empty() {
        return true;
    }
    let url = url.strip_suffix('/').unwrap_or(url);
    if let Some(host) = url.strip_prefix("https://") {
        return url.len() <= 300 && !host.is_empty() && !host.contains(|c: char| c.is_whitespace() || "/#?@".contains(c));
    }
    let Some(local) = url.strip_prefix("http://") else { return false };
    let (host, port) = local.split_once(':').unwrap_or((local, ""));
    matches!(host, "localhost" | "127.0.0.1") && (port.is_empty() || (port.len() <= 5 && port.chars().all(|c| c.is_ascii_digit())))
}

fn valid_pref(key: &str, value: &Value) -> bool {
    match key {
        "mcp" | "awake" | "phone" | "notify" | "doneTab" | "scrollProjectTabs" | "notifyDone" | "soundDecision" | "wslAsked" | "calNudge" | "calRail"
        | "snapshots" | "console" | "portSuggest" | "autocomplete" | "taskBadge" | "reviewBadge" | "autoSummary" | "meetAudio"
        | "steps" | "linear" | "recap" | "autoHandoff" | "handoffTip" | "deskAuto" | "codexFast" => value.is_boolean(),
        "name" | "onboard" | "theme" | "darkTheme" | "lightTheme" | "monoFont" | "sound"
        | "lang" | "reviewCheckout" | "reviewLang" => value.is_string(),
        "handoffAt" => value.as_u64().is_some_and(|pct| (50..=95).contains(&pct)),
        "loopRoom5h" | "loopRoomWeek" => value.as_u64().is_some_and(|pct| (10..=100).contains(&pct)),
        "recapStyle" => matches!(value.as_str(), Some("card" | "line")),
        "startIn" => matches!(value.as_str(), Some("desk" | "sessions")),
        "worktreeAt" => matches!(value.as_str(), Some("app" | "beside" | "custom")),
        "worktreeDir" => value.as_str().is_some_and(|dir| dir.len() <= 1000),
        "phoneRelay" => value.as_str().is_some_and(valid_relay),
        "shortcuts" => value.as_object().is_some_and(|map| {
            map.iter().all(|(k, v)| k.len() <= 64 && v.as_str().is_some_and(|s| s.len() <= 64))
        }),
        "editor" => value.is_object(),
        "termFont" => value.as_u64().is_some_and(|size| size <= 40),
        "summaryModel" => value.as_object().is_some_and(|model| {
            ["accountId", "model", "effort"].iter().all(|key| model.get(*key).is_some_and(Value::is_string))
        }),
        "summaryDelay" => value.as_u64().is_some_and(|secs| secs <= 600),
        "summaryMin" => value.as_u64().is_some_and(|mins| mins <= 60),
        "meetAudioDays" => value.as_u64().is_some_and(|days| days <= 3650),
        "calNudgeLead" => value.as_u64().is_some_and(|mins| mins <= 30),
        "summarySkip" | "snapshotWindows" => value.as_array().is_some_and(|labels| labels.iter().all(Value::is_string)),
        "hidden" => value.as_array().is_some_and(|values| {
            values.iter().all(|value| {
                matches!(value.as_str(), Some("code" | "review" | "skills" | "artifacts" | "workflows" | "meetings" | "tasks"))
            })
        }),
        "barHidden" => value.as_array().is_some_and(|values| {
            values.iter().all(|value| matches!(value.as_str(), Some("repo" | "env" | "workflows" | "usage" | "clock")))
        }),
        "installAsked" => value.as_array().is_some_and(|values| {
            values
                .iter()
                .all(|value| matches!(value.as_str(), Some("claude") | Some("codex") | Some("opencode") | Some("antigravity")))
        }),
        "updateAsked" => value.as_object().is_some_and(|values| {
            values
                .keys()
                .all(|key| matches!(key.as_str(), "claude" | "codex" | "opencode" | "antigravity"))
                && values.values().all(Value::is_string)
        }),
        _ => false,
    }
}

pub fn set_prefs(data_dir: &Path, patch: &Value) -> Result<Value, String> {
    let Some(patch) = patch.as_object() else {
        return Err("prefs:set: invalid patch".into());
    };
    if patch.iter().any(|(key, value)| !valid_pref(key, value)) {
        return Err("prefs:set: invalid patch".into());
    }
    // read, merge and write as one step: two changes at once (onboarding sends two) must both land
    with_lock(data_dir, "prefs.json", || {
        let mut saved = fs::read_to_string(data_dir.join("prefs.json"))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        saved.extend(patch.clone());
        save_json(data_dir, "prefs.json", &Value::Object(saved))
    })?;
    Ok(Value::Null)
}

fn project_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

pub fn project_start_dir(data_dir: &Path) -> PathBuf {
    let last = fs::read_to_string(data_dir.join("last-open-dir.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<String>(&text).ok())
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);
    if cfg!(windows) {
        if let Some(wsl) = fs::read_to_string(data_dir.join("prefs.json"))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|prefs| prefs.get("wsl").cloned())
        {
            let is_wsl = last
                .as_ref()
                .is_some_and(|path| path.to_string_lossy().starts_with("//wsl.localhost/"));
            if !is_wsl {
                if let (Some(distro), Some(home)) = (
                    wsl.get("distro").and_then(Value::as_str),
                    wsl.get("home").and_then(Value::as_str),
                ) {
                    return PathBuf::from(format!("//wsl.localhost/{distro}{home}"));
                }
            }
        }
    }
    last.or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn open_project(data_dir: &Path, path: &str) -> Result<Value, String> {
    let path = fs::canonicalize(path).map_err(|error| error.to_string())?;
    if !path.is_dir() {
        return Err(format!("{} is not a folder", path.display()));
    }
    with_projects_lock(data_dir, || {
        let mut saved = load_projects(data_dir);
        if let Some(project) = saved.iter_mut().find(|project| {
            project
                .get("path")
                .and_then(Value::as_str)
                .and_then(|saved| fs::canonicalize(saved).ok())
                .is_some_and(|saved| saved == path)
        }) {
            project["closed"] = Value::Bool(false);
            let result = project.clone();
            save_json(data_dir, "projects.json", &json!(saved))?;
            return Ok(result);
        }
        let color = [
            "--claude", "--codex", "--gemini", "--dev", "--tunnel", "--db",
        ][saved.len() % 6];
        let project = json!({
            "id": uuid::Uuid::new_v4().to_string()[..8].to_string(),
            "path": slash(&path),
            "name": project_name(&path),
            "color": color,
            "trust": "ask",
        });
        saved.push(project.clone());
        save_json(data_dir, "projects.json", &json!(saved))?;
        save_json(
            data_dir,
            "last-open-dir.json",
            &json!(path.parent().unwrap_or(&path).display().to_string()),
        )?;
        Ok(project)
    })
}

fn create_project(
    data_dir: &Path,
    parent: &str,
    name: &str,
    invalid_name_error: Option<&str>,
) -> Result<Value, String> {
    let name = name.trim();
    if name.is_empty()
        || name == "."
        || name == ".."
        || name
            .chars()
            .any(|ch| matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    {
        return Err(invalid_name_error
            .unwrap_or("A folder name can’t have / \\ : * ? \" < > |")
            .into());
    }
    with_projects_lock(data_dir, || {
        let path = PathBuf::from(parent).join(name);
        fs::create_dir(&path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                format!("{name} already exists")
            } else {
                error.to_string()
            }
        })?;
        let mut saved = load_projects(data_dir);
        let color = [
            "--claude", "--codex", "--gemini", "--dev", "--tunnel", "--db",
        ][saved.len() % 6];
        let project = json!({
            "id": uuid::Uuid::new_v4().to_string()[..8].to_string(),
            "path": slash(&path),
            "name": name,
            "color": color,
        });
        saved.push(project.clone());
        save_json(data_dir, "projects.json", &json!(saved))?;
        save_json(data_dir, "last-open-dir.json", &json!(parent))?;
        Ok(project)
    })
}

fn account_home(data_dir: &Path, account_id: &str) -> Option<PathBuf> {
    let account = fs::read_to_string(data_dir.join("accounts.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Vec<Value>>(&text).ok())
        .and_then(|accounts| {
            accounts
                .into_iter()
                .find(|account| account.get("id").and_then(Value::as_str) == Some(account_id))
        });
    let provider = account
        .as_ref()
        .and_then(|account| account.get("provider").and_then(Value::as_str))
        .or_else(|| {
            account_id
                .split('-')
                .next()
                .filter(|provider| matches!(*provider, "claude" | "codex" | "opencode" | "antigravity"))
        })?;
    // OpenCode's skills (all this home is used for) live in its config folder, whichever account
    if provider == "opencode" {
        return dirs::home_dir().map(|home| home.join(".config/opencode"));
    }
    // agy reads its skills from ~/.agents/skills (backend/skills.ts)
    if provider == "antigravity" {
        return dirs::home_dir().map(|home| home.join(".agents"));
    }
    account
        .as_ref()
        .and_then(|account| {
            account
                .get("configDir")
                .and_then(Value::as_str)
                .map(PathBuf::from)
        })
        .or_else(|| dirs::home_dir().map(|home| home.join(format!(".{provider}"))))
}

fn load_accounts(data_dir: &Path) -> Vec<Value> {
    load_list(data_dir, "accounts.json").unwrap_or_default()
}

fn account_list(data_dir: &Path) -> Vec<Value> {
    if let Some(accounts) = load_list(data_dir, "accounts.json") {
        return accounts;
    }
    let mut accounts = Vec::new();
    if dirs::home_dir().is_some_and(|home| home.join(".claude").exists()) {
        accounts.push(json!({ "id": "claude-default", "provider": "claude", "label": "default" }));
    }
    if dirs::home_dir().is_some_and(|home| home.join(".codex").exists()) {
        accounts.push(json!({ "id": "codex-default", "provider": "codex", "label": "default" }));
    }
    if dirs::home_dir().is_some_and(|home| home.join(".local/share/opencode").exists()) {
        accounts.push(json!({ "id": "opencode-default", "provider": "opencode", "label": "default" }));
    }
    if dirs::home_dir().is_some_and(|home| home.join(".gemini/antigravity-cli").exists()) {
        accounts.push(json!({ "id": "antigravity-default", "provider": "antigravity", "label": "default" }));
    }
    accounts
}

fn fallback_models(provider: &str) -> Value {
    if provider == "claude" {
        json!([
            { "id": "claude-opus-5-5", "label": "Opus 5.5", "description": "Most capable. Big refactors, hard bugs", "efforts": ["low", "medium", "high", "xhigh", "max"], "contextWindow": 1000000 },
            { "id": "claude-opus-5", "label": "Opus 5", "description": "Previous Opus", "efforts": ["low", "medium", "high", "xhigh", "max"], "contextWindow": 1000000 },
            { "id": "claude-opus-4-8", "label": "Opus 4.8", "description": "Older Opus", "efforts": ["low", "medium", "high", "xhigh", "max"], "contextWindow": 1000000 },
            { "id": "claude-opus-4-7", "label": "Opus 4.7", "description": "Older Opus", "efforts": ["low", "medium", "high", "xhigh", "max"], "contextWindow": 1000000 },
            { "id": "claude-opus-4-6", "label": "Opus 4.6", "description": "Older Opus", "efforts": ["low", "medium", "high", "max"], "contextWindow": 1000000 },
            { "id": "claude-fable-5-1", "label": "Fable 5.1", "description": "Strong and fast", "efforts": ["low", "medium", "high", "xhigh", "max"], "contextWindow": 1000000 },
            { "id": "claude-sonnet-5", "label": "Sonnet 5", "description": "Everyday edits", "efforts": ["low", "medium", "high", "xhigh", "max"], "contextWindow": 1000000 },
            { "id": "claude-haiku-4-5", "label": "Haiku 4.5", "description": "Quick answers, cheap", "efforts": ["low", "medium", "high"], "contextWindow": 200000 }
        ])
    } else if provider == "opencode" {
        json!([{ "id": "opencode/big-pickle", "label": "Big Pickle", "description": "opencode", "efforts": [], "contextWindow": 200000 }])
    } else if provider == "antigravity" {
        json!([{ "id": "gemini-3.8-flash", "label": "Gemini 3.8 Flash", "description": "", "efforts": ["low", "medium", "high"], "contextWindow": 1000000 }])
    } else {
        json!([{ "id": "gpt-5.5", "label": "GPT-5.5", "description": "Default Codex model", "efforts": ["low", "medium", "high"], "contextWindow": 272000 }])
    }
}

fn models_for(data_dir: &Path, account: &Value) -> (Value, String) {
    let id = account.get("id").and_then(Value::as_str).unwrap_or("");
    if let Ok(text) = fs::read_to_string(data_dir.join("models-live.json")) {
        if let Ok(live) = serde_json::from_str::<Value>(&text) {
            if let Some(current) = live.get(id) {
                if let Some(models) = current.get("models").filter(|models| models.is_array()) {
                    let default = current
                        .get("default")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| {
                            models
                                .pointer("/0/id")
                                .and_then(Value::as_str)
                                .unwrap_or("default")
                        });
                    return (models.clone(), default.to_string());
                }
            }
        }
    }
    let provider = account
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("claude");
    if provider == "codex" {
        let home = account
            .get("configDir")
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .or_else(|| dirs::home_dir().map(|home| home.join(".codex")));
        if let Some(home) = home {
            if let Ok(text) = fs::read_to_string(home.join("models_cache.json")) {
                if let Ok(cache) = serde_json::from_str::<Value>(&text) {
                    let mut models = cache
                        .get("models")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    models.retain(|model| {
                        model.get("visibility").and_then(Value::as_str) != Some("hide")
                    });
                    models.sort_by_key(|model| {
                        model.get("priority").and_then(Value::as_i64).unwrap_or(99)
                    });
                    let models = models.into_iter().map(|model| json!({
                        "id": model.get("slug").cloned().unwrap_or(Value::Null),
                        "label": model.get("display_name").cloned().unwrap_or_else(|| model.get("slug").cloned().unwrap_or(Value::Null)),
                        "description": model.get("description").cloned().unwrap_or(json!("")),
                        "efforts": model.pointer("/supported_reasoning_levels").and_then(Value::as_array).map(|levels| levels.iter().filter_map(|level| level.get("effort").cloned()).collect::<Vec<_>>()).unwrap_or_default(),
                        "contextWindow": model.get("context_window").cloned().unwrap_or(json!(272000)),
                    })).collect::<Vec<_>>();
                    if !models.is_empty() {
                        let default = models
                            .first()
                            .and_then(|model| model.get("id").and_then(Value::as_str))
                            .unwrap_or("gpt-5.5")
                            .to_string();
                        return (json!(models), default);
                    }
                }
            }
        }
    }
    let models = fallback_models(provider);
    let default = models
        .pointer("/0/id")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_string();
    (models, default)
}

fn accounts_with_models(data_dir: &Path) -> Value {
    json!(account_list(data_dir)
        .into_iter()
        .map(|account| {
            let (models, default) = models_for(data_dir, &account);
            json!({ "account": account, "models": models, "default": default })
        })
        .collect::<Vec<_>>())
}

fn chat_bytes(args: &[Value], index: usize) -> Result<Vec<u8>, String> {
    let value = args.get(index).ok_or_else(|| "invalid data".to_string())?;
    if let Some(bytes) = value.as_array() {
        return Ok(bytes
            .iter()
            .filter_map(Value::as_u64)
            .map(|byte| byte as u8)
            .collect());
    }
    value
        .get("$bytes")
        .and_then(Value::as_str)
        .ok_or_else(|| "invalid data".to_string())
        .and_then(|encoded| STANDARD.decode(encoded).map_err(|error| error.to_string()))
}

fn wire_bytes(bytes: Vec<u8>) -> Value {
    json!({ "$bytes": STANDARD.encode(bytes) })
}

fn paste_path(data_dir: &Path, project_id: &str, name: &str) -> Option<PathBuf> {
    if name.is_empty()
        || name
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == ".." || part.starts_with('.'))
    {
        return None;
    }
    let root = project_root(data_dir, project_id)?;
    let path = root.join(".those-guys/pastes").join(name);
    path.starts_with(root).then_some(path)
}

fn out_path(data_dir: &Path, project_id: &str, name: &str) -> Option<PathBuf> {
    if name.is_empty()
        || name.contains('\\')
        || name
            .split('/')
            .any(|part| part.is_empty() || part.starts_with('.'))
    {
        return None;
    }
    let root = project_root(data_dir, project_id)?;
    let out = root.join(".those-guys/out");
    let path = out.join(name);
    path.starts_with(out).then_some(path)
}

fn image_path(data_dir: &Path, name: &str) -> Option<PathBuf> {
    if !name.contains('/') {
        if name.is_empty()
            || !matches!(
                name.rsplit('.')
                    .next()
                    .map(str::to_ascii_lowercase)
                    .as_deref(),
                Some("png" | "jpeg" | "gif" | "webp")
            )
        {
            return None;
        }
        let path = data_dir.join("images").join(name);
        return path
            .file_name()
            .is_some_and(|file| file.to_string_lossy() == name)
            .then_some(path);
    }
    let (project_id, file) = name.split_once('/')?;
    if let Some(file) = file.strip_prefix("out/") {
        return out_path(data_dir, project_id, file);
    }
    if !matches!(
        file.rsplit('.')
            .next()
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("png" | "jpeg" | "gif" | "webp")
    ) {
        return None;
    }
    paste_path(data_dir, project_id, file)
}

pub fn asset_path(data_dir: &Path, host: &str, rel: &str) -> Option<PathBuf> {
    match host {
        "look" => {
            if rel.is_empty()
                || Path::new(rel).is_absolute()
                || Path::new(rel).components().any(|part| {
                    matches!(
                        part,
                        std::path::Component::ParentDir | std::path::Component::CurDir
                    )
                })
            {
                return None;
            }
            let root = data_dir.join("vscode-look");
            let path = root.join(rel);
            path.starts_with(root).then_some(path)
        }
        "img" => image_path(data_dir, rel),
        "out" => {
            let (project_id, name) = rel.split_once('/')?;
            out_path(data_dir, project_id, name)
        }
        "meet" => {
            let (id, file) = rel.split_once('/')?;
            let id_ok = id
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-'));
            // its audio: audio.m4a, audio-2.m4a… (AUDIO_FILE in shared/types.ts)
            if id_ok && meeting_audio(file) {
                return Some(dirs::home_dir()?.join("those-guys/meetings").join(id).join(file));
            }
            if !id_ok
                || !file.ends_with(".jpg")
                || file.len() != 12
                || !file
                    .as_bytes()
                    .iter()
                    .enumerate()
                    .all(|(i, ch)| matches!(i, 2 | 5 | 8 | 9 | 10 | 11) || ch.is_ascii_digit())
                || file.as_bytes().get(2) != Some(&b'-')
                || file.as_bytes().get(5) != Some(&b'-')
                || file.as_bytes().get(8) != Some(&b'.')
            {
                return None;
            }
            Some(
                dirs::home_dir()?
                    .join("those-guys/meetings")
                    .join(id)
                    .join("snapshots")
                    .join(file),
            )
        }
        _ => None,
    }
}

fn meeting_audio(file: &str) -> bool {
    let Some(stem) = file.strip_suffix(".m4a") else {
        return false;
    };
    stem == "audio"
        || stem
            .strip_prefix("audio-")
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Installed packages, caches and builds an agent's project brings into the out folder; keep in sync with NOT_ARTIFACTS in backend/chats.ts.
const NOT_ARTIFACTS: [&str; 9] = [
    "node_modules",
    "bower_components",
    "__pycache__",
    "venv",
    "env",
    "site-packages",
    "dist-packages",
    "vendor",
    "target",
];
/// ponytail: whatever the next language's dependency folder is called, the view never lists more than this.
const MAX_OUT: usize = 1000;

fn walk_out(root: &Path, relative: &str, files: &mut Vec<Value>) {
    let dir = root.join(relative);
    // a virtualenv, whatever it's called
    if !relative.is_empty() && dir.join("pyvenv.cfg").exists() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if files.len() >= MAX_OUT {
            return;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || NOT_ARTIFACTS.contains(&name.as_str()) {
            continue;
        }
        if [".whl", ".pyc", ".pyo"].iter().any(|ext| name.ends_with(ext)) {
            continue;
        }
        let path = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            walk_out(root, &path, files);
        } else if let Ok(metadata) = entry.metadata() {
            if metadata.is_file() {
                files.push(json!({ "name": path, "ts": millis(metadata.modified()), "size": metadata.len() }));
            }
        }
    }
}

fn chat_out(data_dir: &Path, project_id: &str) -> Value {
    let Some(root) = project_root(data_dir, project_id) else {
        return json!([]);
    };
    let mut files = Vec::new();
    walk_out(&root.join(".those-guys/out"), "", &mut files);
    files.sort_by(|a, b| {
        b.get("ts")
            .and_then(Value::as_i64)
            .cmp(&a.get("ts").and_then(Value::as_i64))
    });
    json!(files)
}

fn skill_path(data_dir: &Path, account_id: &str, name: Option<&str>) -> Result<PathBuf, String> {
    let home = account_home(data_dir, account_id).ok_or("No such account")?;
    if let Some(name) = name {
        if name.is_empty()
            || name.starts_with('.')
            || !name
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.'))
        {
            return Err("Bad skill name".into());
        }
        Ok(home.join("skills").join(name).join("SKILL.md"))
    } else {
        Ok(home.join("skills"))
    }
}

fn skills_list(data_dir: &Path, account_id: &str) -> Result<Value, String> {
    let root = skill_path(data_dir, account_id, None)?;
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(root) else {
        return Ok(json!([]));
    };
    for entry in entries.flatten() {
        if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let file = entry.path().join("SKILL.md");
        let Ok(text) = fs::read_to_string(file) else {
            continue;
        };
        let description = description_of(&text);
        out.push(json!({ "name": name, "description": description }));
    }
    Ok(json!(out))
}

/// A `.tg` file: the skill's whole folder (links followed, junk left out) as JSON, with the agent it was made for.
fn skill_pack(data_dir: &Path, account_id: &str, name: &str) -> Result<Value, String> {
    fn walk(dir: &Path, rel: &str, depth: u8, files: &mut serde_json::Map<String, Value>) -> Result<(), String> {
        if depth > 16 {
            return Err("Skill folder nests too deep".into()); // a link back to itself
        }
        for entry in fs::read_dir(dir).map_err(|error| error.to_string())?.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if matches!(name.as_str(), ".git" | "node_modules" | ".DS_Store") {
                continue;
            }
            let path = entry.path();
            let key = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            if fs::metadata(&path).map(|meta| meta.is_dir()).unwrap_or(false) {
                walk(&path, &key, depth + 1, files)?;
            } else if let Ok(bytes) = fs::read(&path) {
                files.insert(key, Value::String(STANDARD.encode(bytes)));
            }
        }
        Ok(())
    }
    let dir = skill_path(data_dir, account_id, Some(name))?;
    let dir = dir.parent().ok_or("Bad skill path")?;
    let mut files = serde_json::Map::new();
    walk(dir, "", 0, &mut files)?;
    let provider = load_accounts(data_dir)
        .into_iter()
        .find(|account| account.get("id").and_then(Value::as_str) == Some(account_id))
        .and_then(|account| account.get("provider").and_then(Value::as_str).map(str::to_string))
        .or_else(|| account_id.split('-').next().map(str::to_string));
    let exported = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    Ok(json!({ "tg": 1, "kind": "skill", "name": name, "provider": provider, "app": env!("CARGO_PKG_VERSION"), "exported": exported, "files": files }))
}

/// Saves the `.tg` to Downloads and shows it in Finder, ready to drop into a message.
fn skill_export(data_dir: &Path, account_id: &str, name: &str) -> Result<Value, String> {
    let tg = skill_pack(data_dir, account_id, name)?;
    let out = dirs::download_dir().or_else(dirs::home_dir).ok_or("No Downloads folder")?.join(format!("{name}.tg"));
    fs::write(&out, serde_json::to_vec_pretty(&tg).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
    let _ = crate::native::reveal(&out.display().to_string());
    Ok(Value::String(out.display().to_string()))
}

/// Unpacks a `.tg` as skill `name`. Nothing lands outside that folder, and a half-written import never shows up as a skill.
fn skill_import(data_dir: &Path, account_id: &str, text: &str, name: &str, replace: bool) -> Result<Value, String> {
    let tg: Value = serde_json::from_str(text).map_err(|_| "Not a those guys file".to_string())?;
    if tg.get("tg").and_then(Value::as_u64) != Some(1) || tg.get("kind").and_then(Value::as_str) != Some("skill") {
        return Err("Not a skill shared from those guys".into());
    }
    let files = tg.get("files").and_then(Value::as_object).ok_or("The file has no skill in it")?;
    if !files.contains_key("SKILL.md") {
        return Err("The file has no SKILL.md".into());
    }
    let mut decoded = Vec::new();
    let mut total = 0usize;
    for (rel, data) in files {
        let path = Path::new(rel);
        if rel.is_empty() || !path.components().all(|part| matches!(part, std::path::Component::Normal(_))) {
            return Err(format!("Bad file path in skill: {rel}"));
        }
        let bytes = STANDARD.decode(data.as_str().unwrap_or("")).map_err(|_| format!("Damaged file in skill: {rel}"))?;
        total += bytes.len();
        if total > 200 << 20 {
            return Err("Skill is over 200 MB".into());
        }
        // kept as a copy under another name: its frontmatter says so too, or the agent sees two skills called the same
        let bytes = if rel == "SKILL.md" { renamed(bytes, name) } else { bytes };
        decoded.push((path.to_path_buf(), bytes));
    }
    let dir = skill_path(data_dir, account_id, Some(name))?;
    let dir = dir.parent().ok_or("Bad skill path")?.to_path_buf();
    if dir.exists() && !replace {
        return Err(format!("A skill named {name} already exists"));
    }
    let temp = dir.with_file_name(format!(".{name}.importing"));
    let _ = fs::remove_dir_all(&temp);
    let written = (|| {
        for (rel, bytes) in &decoded {
            let path = temp.join(rel);
            fs::create_dir_all(path.parent().unwrap_or(&temp)).map_err(|error| error.to_string())?;
            fs::write(path, bytes).map_err(|error| error.to_string())?;
        }
        if dir.exists() {
            crate::native::trash_item(&dir)?;
        }
        fs::rename(&temp, &dir).map_err(|error| error.to_string())
    })();
    if written.is_err() {
        let _ = fs::remove_dir_all(&temp);
    }
    written.map(|_| Value::Null)
}

/// SKILL.md with its frontmatter `name:` set to `name` (untouched when it has none).
fn renamed(bytes: Vec<u8>, name: &str) -> Vec<u8> {
    let Ok(text) = String::from_utf8(bytes.clone()) else { return bytes };
    let Some(end) = text.strip_prefix("---\n").and_then(|rest| rest.find("\n---")).map(|at| at + 4) else { return bytes };
    let mut offset = 4;
    for line in text[4..end].split_inclusive('\n') {
        if line.starts_with("name:") {
            let eol = line.trim_end_matches(['\r', '\n']).len();
            return format!("{}name: {name}{}", &text[..offset], &text[offset + eol..]).into_bytes();
        }
        offset += line.len();
    }
    bytes
}

/// The frontmatter's description on one line, also when it's a YAML block (`description: >`) or wraps onto indented lines.
fn description_of(text: &str) -> String {
    let Some((frontmatter, _)) = text
        .strip_prefix("---\n")
        .and_then(|text| text.split_once("\n---"))
    else {
        return String::new();
    };
    let mut lines = frontmatter.lines();
    let Some(first) = lines.find_map(|line| line.strip_prefix("description:")) else {
        return String::new();
    };
    let first = first.trim();
    let block = first.starts_with(['>', '|'])
        && first[1..].trim_start_matches(['+', '-']).chars().all(|c| c.is_ascii_digit());
    let rest = lines.take_while(|line| line.is_empty() || line.starts_with([' ', '\t']));
    std::iter::once(if block { "" } else { first })
        .chain(rest.map(str::trim))
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches(['\'', '"'])
        .to_string()
}

fn extension(path: &Path) -> String {
    path.extension().and_then(|ext| ext.to_str()).unwrap_or("").to_ascii_lowercase()
}

/// What Open may hand to the system: a repo can hold an artifact that opening would run (a .command, a program), and those
/// are shown in their folder instead. As backend/platform.ts opensAsDocument.
fn opens_as_document(path: &Path) -> bool {
    let ext = extension(path);
    if path.is_dir() {
        return ext.is_empty();
    }
    matches!(
        ext.as_str(),
        "html" | "htm" | "pdf" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "tif" | "tiff" | "heic" | "avif" | "ico"
            | "md" | "markdown" | "txt" | "log" | "csv" | "tsv" | "json" | "jsonl" | "yaml" | "yml" | "toml" | "xml" | "css" | "diff" | "patch"
            | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "odt" | "ods" | "odp" | "rtf" | "epub" | "pages" | "numbers" | "key"
            | "mp4" | "mov" | "m4v" | "webm" | "mkv" | "mp3" | "m4a" | "wav" | "aac" | "flac" | "ogg" | "srt" | "vtt" | "excalidraw" | "drawio" | "fig"
    )
}

fn safe_path(root: &Path, path: &str) -> Result<PathBuf, String> {
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    let candidate = if Path::new(path).is_absolute() {
        PathBuf::from(path)
    } else {
        root.join(path)
    };
    let full = fs::canonicalize(&candidate).map_err(|error| error.to_string())?;
    if full.starts_with(&root) {
        Ok(full)
    } else {
        Err(format!(
            "Refusing to touch {path}: it is outside the project"
        ))
    }
}

/// A path to act on as an entry (trash, rename, copy): its folder must be inside the project, a symlink stays the link
/// rather than the thing it points to.
fn safe_entry(root: &Path, path: &str) -> Result<PathBuf, String> {
    let candidate = Path::new(path);
    match (candidate.parent(), candidate.file_name()) {
        (Some(parent), Some(name)) => {
            let parent = if parent.as_os_str().is_empty() { root.to_path_buf() } else { safe_path(root, &parent.to_string_lossy())? };
            Ok(parent.join(name))
        }
        _ => Err(format!("Refusing to touch {path}: it is outside the project")),
    }
}

fn safe_new_path(root: &Path, path: &str) -> Result<PathBuf, String> {
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    let candidate = if Path::new(path).is_absolute() {
        PathBuf::from(path)
    } else {
        root.join(path)
    };
    let mut probe = candidate.as_path();
    let mut missing = Vec::new();
    while !probe.exists() {
        if fs::symlink_metadata(probe)
            .map(|metadata| metadata.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(format!("Refusing to touch {path}: it is a broken symlink"));
        }
        missing.push(
            probe
                .file_name()
                .ok_or_else(|| format!("Refusing to touch {path}"))?
                .to_os_string(),
        );
        probe = probe
            .parent()
            .ok_or_else(|| format!("Refusing to touch {path}"))?;
    }
    let parent = fs::canonicalize(probe).map_err(|error| error.to_string())?;
    if !parent.starts_with(&root) {
        return Err(format!(
            "Refusing to touch {path}: it is outside the project"
        ));
    }
    Ok(missing
        .iter()
        .rev()
        .fold(parent, |path, part| path.join(part)))
}

fn slash(path: &Path) -> String {
    plain(&path.display().to_string().replace('\\', "/"))
}

/// A path without the `\\?\` canonicalize puts on Windows ones: `/` separated, `//?/C:/x` reads as a share named `?`.
/// Projects saved before this kept it, so their paths go through here when read too.
fn plain(path: &str) -> String {
    if !cfg!(windows) {
        return path.to_string();
    }
    let path = path.replace('\\', "/");
    if let Some(rest) = path.strip_prefix("//?/UNC/") {
        format!("//{rest}")
    } else if let Some(rest) = path.strip_prefix("//?/") {
        rest.to_string()
    } else {
        path
    }
}

/// git that looks at a repository without running what it brings: its .git/config can name a program for fsmonitor.
fn git_command() -> Command {
    let mut command = crate::command("git");
    command.args(["-c", "core.fsmonitor=false"]);
    command
}

fn git(root: &Path, args: &[&str]) -> Result<String, String> {
    let output = git_command()
        .args(args)
        .current_dir(root)
        // the 3s status poll must not take index.lock and fail an agent's git
        .env("GIT_OPTIONAL_LOCKS", "0")
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(git_failure(&output));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Never an empty error: the page reads "" as success. "nothing to commit" comes on stdout, with stderr empty; its
/// last line says why (the lines above are a whole `git status`, too long for a toast).
fn git_failure(output: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !stderr.is_empty() {
        return stderr;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout.lines().map(str::trim).filter(|line| !line.is_empty()).last().map(str::to_string).unwrap_or_else(|| format!("git failed ({})", output.status))
}

fn git_owned(root: &Path, args: &[String]) -> Result<String, String> {
    let output = git_command()
        .args(args)
        .current_dir(root)
        // as in git(): no optional locks
        .env("GIT_OPTIONAL_LOCKS", "0")
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(git_failure(&output));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn rg_command() -> Command {
    let mut command = crate::command("rg");
    if cfg!(target_os = "macos") {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let mut paths = std::env::split_paths(&path).collect::<Vec<_>>();
        for candidate in ["/opt/homebrew/bin", "/usr/local/bin"] {
            let candidate = PathBuf::from(candidate);
            if !paths.iter().any(|path| path == &candidate) {
                paths.insert(0, candidate);
            }
        }
        if let Ok(path) = std::env::join_paths(paths) {
            command.env("PATH", path);
        }
    }
    command
}

fn git_result(root: &Path, args: &[String]) -> Value {
    match git_owned(root, args) {
        Ok(_) => Value::Null,
        Err(error) => Value::String(error),
    }
}

fn pathspecs(paths: &[Value]) -> Vec<String> {
    paths
        .iter()
        .filter_map(Value::as_str)
        .map(|path| format!(":(literal){path}"))
        .collect()
}

fn git_stage(root: &Path, paths: &[Value]) -> Value {
    let mut args = vec!["add".into(), "-A".into(), "--".into()];
    args.extend(pathspecs(paths));
    git_result(root, &args)
}

fn git_unstage(root: &Path, paths: &[Value]) -> Value {
    let mut args = if git(root, &["rev-parse", "--verify", "-q", "HEAD"]).is_ok() {
        vec!["restore".into(), "--staged".into(), "--".into()]
    } else {
        vec![
            "rm".into(),
            "--cached".into(),
            "-r".into(),
            "-q".into(),
            "--".into(),
        ]
    };
    args.extend(pathspecs(paths));
    // a staged rename is a deletion of origPath plus the new path: unstage both, or the deletion stays staged
    let prefix = git(root, &["rev-parse", "--show-prefix"]).unwrap_or_default();
    if let Ok(stdout) = git(root, &["status", "--porcelain=v2", "-z", "--", "."]) {
        let mut records = stdout.split('\0');
        while let Some(record) = records.next() {
            if !record.starts_with("2 ") {
                continue;
            }
            let path = record.splitn(10, ' ').nth(9).unwrap_or("");
            let from = records.next().unwrap_or("");
            let path = path.strip_prefix(prefix.trim()).unwrap_or(path);
            if paths.iter().any(|p| p.as_str() == Some(path)) {
                args.push(format!(":(top,literal){from}"));
            }
        }
    }
    git_result(root, &args)
}

fn git_discard(root: &Path, paths: &[Value]) -> Value {
    if paths.is_empty() {
        return Value::Null;
    }
    let mut args = vec!["restore".into(), "--worktree".into(), "--".into()];
    args.extend(pathspecs(paths));
    git_result(root, &args)
}

fn git_commit(root: &Path, message: &str, all: bool, amend: bool) -> Value {
    if message.trim().is_empty() && !amend {
        return Value::String("Write a commit message first.".into());
    }
    if all {
        let error = git_result(root, &["add".into(), "-A".into(), "--".into(), ".".into()]);
        if !error.is_null() {
            return error;
        }
    }
    let mut args = vec!["commit".into(), "-q".into()];
    if amend {
        args.push("--amend".into());
    }
    if message.trim().is_empty() {
        args.push("--no-edit".into());
    } else {
        args.extend(["-m".into(), message.into()]);
    }
    git_result(root, &args)
}

/// Put `text` in the index as the file's staged version (the gutter's Stage change), without touching the working copy.
fn git_stage_content(root: &Path, path: &str, text: &str) -> Result<Value, String> {
    use std::io::Write;
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    let full = safe_new_path(&root, path)?;
    let relative = slash(
        full.strip_prefix(&root)
            .map_err(|error| error.to_string())?,
    );
    let mode = git(
        &root,
        &["ls-files", "-s", "--", &format!(":(literal){relative}")],
    )?
    .split_whitespace()
    .next()
    .unwrap_or("100644")
    .to_string();
    let prefix = git(&root, &["rev-parse", "--show-prefix"])?
        .trim()
        .to_string();
    let mut child = git_command()
        .args(["hash-object", "-w", "--stdin"])
        .current_dir(&root)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|error| error.to_string())?;
    child
        .stdin
        .take()
        .ok_or("no stdin")?
        .write_all(text.as_bytes())
        .map_err(|error| error.to_string())?;
    let output = child
        .wait_with_output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Ok(Value::String(git_failure(&output)));
    }
    let sha = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok(git_result(
        &root,
        &[
            "update-index".into(),
            "--add".into(),
            "--cacheinfo".into(),
            format!("{mode},{sha},{prefix}{relative}"),
        ],
    ))
}

/// Copy a file or folder (recursively; links stay links) to a new path in the project: never over what's there, never a folder into itself.
fn copy_path(root: &Path, from: &str, to: &str) -> Result<(), String> {
    let source = safe_entry(root, from)?;
    let destination = safe_new_path(root, to)?;
    if fs::symlink_metadata(&destination).is_ok() {
        return Err(format!("{} already exists", leaf(&destination)));
    }
    if destination.starts_with(&source) {
        return Err("A folder cannot go inside itself".into());
    }
    fn copy(from: &Path, to: &Path) -> std::io::Result<()> {
        let kind = fs::symlink_metadata(from)?.file_type();
        if kind.is_symlink() {
            #[cfg(unix)]
            return std::os::unix::fs::symlink(fs::read_link(from)?, to);
        }
        if kind.is_dir() {
            fs::create_dir(to)?;
            for entry in fs::read_dir(from)? {
                let entry = entry?;
                copy(&entry.path(), &to.join(entry.file_name()))?;
            }
            return Ok(());
        }
        fs::copy(from, to).map(|_| ())
    }
    copy(&source, &destination).map_err(|error| error.to_string())
}

fn leaf(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

fn rename_path(root: &Path, from: &str, to: &str) -> Result<(), String> {
    let source = safe_entry(root, from)?;
    // the name as typed: canonicalizing an existing NEW.txt on a case-insensitive disk gives back new.txt
    let target = Path::new(to);
    let destination = match (target.parent(), target.file_name()) {
        (Some(parent), Some(name)) => safe_new_path(root, &parent.to_string_lossy())?.join(name),
        _ => return Err(format!("Refusing to touch {to}")),
    };
    // never clobber what's there; a case-only rename on macOS finds the entry itself (same file, not what a link points to)
    if let Ok(existing) = fs::symlink_metadata(&destination) {
        let source_meta = fs::symlink_metadata(&source).map_err(|error| error.to_string())?;
        #[cfg(unix)]
        let same = {
            use std::os::unix::fs::MetadataExt;
            (existing.dev(), existing.ino()) == (source_meta.dev(), source_meta.ino())
        };
        #[cfg(not(unix))]
        let same = { let _ = (existing, source_meta); fs::canonicalize(&destination).ok() == fs::canonicalize(&source).ok() };
        if !same {
            return Err(format!("{} already exists", leaf(&destination)));
        }
    }
    fs::rename(source, destination).map_err(|error| error.to_string())
}

fn git_status(root: &Path) -> Value {
    let Ok(stdout) = git(
        root,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
            "-z",
            "--",
            ".",
        ],
    ) else {
        return Value::Null;
    };
    let mut status = json!({ "branch": "", "ahead": 0, "behind": 0, "dirty": 0, "files": [] });
    let mut files = Vec::new();
    // -z: names come raw, not C-quoted, and a rename's origPath is its own record
    let mut records = stdout.split('\0');
    while let Some(line) = records.next() {
        if let Some(branch) = line.strip_prefix("# branch.head ") {
            status["branch"] = json!(branch);
        } else if let Some(ab) = line.strip_prefix("# branch.ab ") {
            let mut parts = ab.split_whitespace();
            status["ahead"] = json!(parts
                .next()
                .unwrap_or("0")
                .trim_start_matches('+')
                .parse::<i64>()
                .unwrap_or(0));
            status["behind"] = json!(parts
                .next()
                .unwrap_or("0")
                .trim_start_matches('-')
                .parse::<i64>()
                .unwrap_or(0)
                .abs());
        } else if line.starts_with("1 ") || line.starts_with("2 ") {
            let parts: Vec<&str> = line.split(' ').collect();
            let xy = parts.get(1).copied().unwrap_or("..");
            let path = if line.starts_with("2 ") {
                let _ = records.next();
                parts.get(9..).unwrap_or_default().join(" ")
            } else {
                parts.get(8..).unwrap_or_default().join(" ")
            };
            let code = if xy.contains('A') {
                "A"
            } else if xy.contains('D') {
                "D"
            } else {
                "M"
            };
            files.push(json!({ "code": code, "path": path }));
        } else if let Some(path) = line.strip_prefix("? ") {
            files.push(json!({ "code": "A", "path": path }));
        }
    }
    status["dirty"] = json!(files.len());
    status["files"] = json!(files);
    status
}

fn all_files(root: &Path) -> Value {
    if let Ok(stdout) = git(
        root,
        &["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    ) {
        return json!(stdout
            .split('\0')
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>());
    }
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if HIDDEN.contains(&name.as_str()) {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if let Ok(relative) = path.strip_prefix(root) {
                out.push(slash(relative));
            }
            if out.len() >= 50_000 {
                return json!(out);
            }
        }
    }
    json!(out)
}

fn glob_args(list: Option<&str>, negative: bool) -> Vec<String> {
    list.unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|glob| !glob.is_empty())
        .flat_map(|glob| {
            let glob = glob.strip_prefix("./").unwrap_or(glob);
            let mut globs = vec![glob.to_string()];
            if !glob.chars().any(|ch| matches!(ch, '*' | '?' | '[' | '{')) {
                globs.push(format!("{}/**", glob.trim_end_matches('/')));
            }
            globs
        })
        .flat_map(|glob| {
            [
                "-g".to_string(),
                if negative { format!("!{glob}") } else { glob },
            ]
        })
        .collect()
}

fn search_regex(query: &str, options: &Value) -> Result<Regex, String> {
    let regex = options
        .get("regex")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut source = if regex {
        query.to_string()
    } else {
        regex::escape(query)
    };
    if options
        .get("wholeWord")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        // same as rg -w: no word character right outside the match, so `--force` still matches in `run --force`
        source = format!(r"\b{{start-half}}(?:{source})\b{{end-half}}");
    }
    // case-insensitive unless asked, like VS Code (rg gets --ignore-case)
    if !options
        .get("caseSensitive")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        source = format!("(?i){source}");
    }
    // `^` and `$` per line, like the search that found the hits (TS used flags `gm`)
    Regex::new(&format!("(?m){source}")).map_err(|error| error.to_string())
}

/// Most hits a search returns; the panel says when it stopped there.
const MAX_HITS: usize = 10_000;

fn search(root: &Path, query: &str, options: &Value) -> Result<Value, String> {
    search_streaming(root, query, options, &mut |_| {})
}

/// Sends what's new at most every 100ms, so the window shows hits while the search is still going.
struct Batches<'a> {
    sent: usize,
    last: Instant,
    send: &'a mut dyn FnMut(&[Value]),
}

impl Batches<'_> {
    fn offer(&mut self, hits: &[Value]) {
        if hits.len() > self.sent && self.last.elapsed() >= Duration::from_millis(100) {
            (self.send)(&hits[self.sent..]);
            self.sent = hits.len();
            self.last = Instant::now();
        }
    }
}

/// The search, handing each batch of hits to `on_hits` as rg finds them; the whole list is still returned at the end.
pub fn search_streaming(root: &Path, query: &str, options: &Value, on_hits: &mut dyn FnMut(&[Value])) -> Result<Value, String> {
    if query.is_empty() {
        return Ok(json!([]));
    }
    let mut args = vec![
        "--json".into(),
        "--no-messages".into(), // unreadable files: skip them quietly (a bad regex still errors)
        if options
            .get("caseSensitive")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            "--case-sensitive".into()
        } else {
            "--ignore-case".into()
        },
    ];
    if !options
        .get("regex")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        args.push("--fixed-strings".into());
    }
    if options
        .get("wholeWord")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        args.push("-w".into());
    }
    args.extend(glob_args(
        options.get("include").and_then(Value::as_str),
        false,
    ));
    args.extend(glob_args(
        options.get("exclude").and_then(Value::as_str),
        true,
    ));
    // dotfiles too (.github, .env.example), like VS Code; .gitignore still applies
    args.extend(["--hidden".into(), "-g".into(), "!.git".into()]);
    args.extend([
        "--path-separator".into(),
        "/".into(),
        "--".into(),
        query.into(),
        ".".into(),
    ]);
    let child = rg_command()
        .args(&args)
        .current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match child {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return scan_search(root, query, options, on_hits);
        }
        Err(error) => return Err(error.to_string()),
    };
    let mut batches = Batches { sent: 0, last: Instant::now(), send: on_hits };
    let mut hits = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            rg_hits(&line, &mut hits);
            if hits.len() >= MAX_HITS {
                hits.truncate(MAX_HITS);
                let _ = child.kill();
                break;
            }
            batches.offer(&hits);
        }
    }
    let output = child.wait_with_output().map_err(|error| error.to_string())?;
    if hits.is_empty() && !output.status.success() && output.status.code() != Some(1) {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(json!(hits))
}

/// The hits in one line of `rg --json` (none unless it's a match).
fn rg_hits(line: &str, hits: &mut Vec<Value>) {
    if !line.starts_with(r#"{"type":"match""#) {
        return;
    }
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return;
    };
    let Some(data) = value.get("data") else {
        return;
    };
    let Some(path) = data.pointer("/path/text").and_then(Value::as_str) else {
        return;
    };
    let path = path.strip_prefix("./").unwrap_or(path);
    let line_number = data.get("line_number").and_then(Value::as_u64).unwrap_or(0);
    let raw_text = data
        .pointer("/lines/text")
        .and_then(Value::as_str)
        .unwrap_or("");
    let text = raw_text.strip_suffix('\n').unwrap_or(raw_text);
    let matches = data
        .get("submatches")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_else(|| vec![json!({ "start": 0, "end": 0 })]);
    for matched in matches {
        let start = matched.get("start").and_then(Value::as_u64).unwrap_or(0) as usize;
        let end = matched
            .get("end")
            .and_then(Value::as_u64)
            .unwrap_or(start as u64) as usize;
        let Some(prefix) = text.get(..start) else {
            continue;
        };
        let Some(found) = text.get(start..end) else {
            continue;
        };
        hits.push(json!({ "path": path, "line": line_number, "col": prefix.chars().count() + 1, "len": found.chars().count(), "text": text }));
    }
}

/// Include/exclude globs as rg reads them: one without a slash matches a name anywhere in the path.
fn glob_match(list: Option<&str>, path: &str) -> bool {
    let globs = glob_args(list, false);
    globs.iter().skip(1).step_by(2).any(|glob| {
        let Ok(pattern) = glob::Pattern::new(glob) else {
            return false;
        };
        let options = glob::MatchOptions { require_literal_separator: glob.contains('/'), ..Default::default() };
        pattern.matches_with(path, options)
            || (!glob.contains('/') && path.split('/').any(|part| pattern.matches(part)))
    })
}

/// No rg installed: the same search in-process, over quick open's file list (git's view, untracked included).
fn scan_search(root: &Path, query: &str, options: &Value, on_hits: &mut dyn FnMut(&[Value])) -> Result<Value, String> {
    let regex = search_regex(query, options)?;
    let mut batches = Batches { sent: 0, last: Instant::now(), send: on_hits };
    let include = options.get("include").and_then(Value::as_str).filter(|s| !s.trim().is_empty());
    let exclude = options.get("exclude").and_then(Value::as_str);
    let files = all_files(root);
    let mut hits = Vec::new();
    for path in files.as_array().into_iter().flatten().filter_map(Value::as_str) {
        if include.is_some_and(|list| !glob_match(Some(list), path)) || glob_match(exclude, path) {
            continue;
        }
        let Ok(bytes) = fs::read(root.join(path)) else {
            continue;
        };
        if bytes.len() > 4 << 20 || bytes.iter().take(8192).any(|&b| b == 0) {
            continue; // binary or huge, like rg skips
        }
        let text = String::from_utf8_lossy(&bytes);
        for (n, line) in text.lines().enumerate() {
            for found in regex.find_iter(line) {
                hits.push(json!({ "path": path, "line": n + 1, "col": line[..found.start()].chars().count() + 1, "len": found.as_str().chars().count(), "text": line }));
                if hits.len() >= MAX_HITS {
                    return Ok(json!(hits));
                }
            }
        }
        batches.offer(&hits);
    }
    Ok(json!(hits))
}

fn replace_in(
    root: &Path,
    files: &[Value],
    query: &str,
    replacement: &str,
    options: &Value,
) -> Result<Value, String> {
    if query.is_empty() {
        return Ok(json!(0));
    }
    let regex = search_regex(query, options)?;
    let mut count = 0usize;
    for path in files.iter().filter_map(Value::as_str) {
        let full = safe_path(root, path)?;
        let text = fs::read_to_string(&full).map_err(|error| error.to_string())?;
        let file_count = regex.find_iter(&text).count();
        count += file_count;
        if file_count > 0 {
            let replaced = if options.get("regex").and_then(Value::as_bool).unwrap_or(false) {
                regex.replace_all(&text, |caps: &regex::Captures| js_expand(caps, &text, replacement)).into_owned()
            } else {
                regex.replace_all(&text, regex::NoExpand(replacement)).into_owned()
            };
            write_file(&full, replaced.as_bytes())?;
        }
    }
    Ok(json!(count))
}

/// A regex replacement read as JavaScript's `String.replace` reads it, as the TS version did (the regex crate would take
/// `$1Foo` as a group named "1Foo" and insert nothing): `$$`, `$&`, `` $` ``, `$'`, `$1`…`$99` (two digits only when
/// that group exists), `$<name>`; anything else stays as written.
fn js_expand(caps: &regex::Captures, text: &str, template: &str) -> String {
    let whole = caps.get(0).expect("group 0 always matches");
    let group = |n: usize| (n > 0 && n < caps.len()).then(|| caps.get(n).map_or("", |m| m.as_str()));
    let digit = |b: Option<&u8>| b.filter(|b| b.is_ascii_digit()).map(|b| (b - b'0') as usize);
    let (bytes, mut out, mut i) = (template.as_bytes(), String::new(), 0);
    while i < bytes.len() {
        if bytes[i] != b'$' {
            let next = template[i..].find('$').map_or(bytes.len(), |at| i + at);
            out.push_str(&template[i..next]);
            i = next;
            continue;
        }
        match bytes.get(i + 1) {
            Some(b'$') => (out.push('$'), i += 2).1,
            Some(b'&') => (out.push_str(whole.as_str()), i += 2).1,
            Some(b'`') => (out.push_str(&text[..whole.start()]), i += 2).1,
            Some(b'\'') => (out.push_str(&text[whole.end()..]), i += 2).1,
            Some(b'<') if template[i + 2..].contains('>') => {
                let name = &template[i + 2..i + 2 + template[i + 2..].find('>').unwrap()];
                out.push_str(caps.name(name).map_or("", |m| m.as_str()));
                i += 3 + name.len();
            }
            _ => match digit(bytes.get(i + 1)) {
                Some(d) => match digit(bytes.get(i + 2)).and_then(|e| group(d * 10 + e)) {
                    Some(two) => (out.push_str(two), i += 3).1,
                    None => match group(d) {
                        Some(one) => (out.push_str(one), i += 2).1,
                        None => (out.push('$'), i += 1).1,
                    },
                },
                None => (out.push('$'), i += 1).1,
            },
        }
    }
    out
}

fn git_text(root: &Path, path: &str, reference: &str) -> Result<Value, String> {
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    let full = safe_new_path(&root, path)?;
    let relative = full.strip_prefix(&root).map_err(|error| error.to_string())?;
    let relative = slash(relative);
    Ok(git(&root, &["show", &format!("{reference}:./{relative}")])
        .unwrap_or_default()
        .into())
}

/// The last 100 commits from `skip`; with a path, only those touching it.
fn git_log(root: &Path, skip: u64, path: Option<&str>) -> Value {
    let skip = format!("--skip={skip}");
    let mut args = vec![
        "log".to_string(),
        "-n".into(),
        "100".into(),
        skip,
        "--format=%H%x1f%s%x1f%an%x1f%ct%x1f%D%x1e".into(),
        "HEAD".into(),
    ];
    if let Some(path) = path {
        let Some(relative) = fs::canonicalize(root)
            .ok()
            .and_then(|r| Some(slash(safe_new_path(&r, path).ok()?.strip_prefix(&r).ok()?)))
        else {
            return json!([]);
        };
        args.extend(["--".into(), format!("./{relative}")]);
    }
    let args = args.iter().map(String::as_str).collect::<Vec<_>>();
    let Ok(stdout) = git(root, &args) else {
        return json!([]);
    };
    json!(stdout
        .split('\x1e')
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter_map(|line| {
            let mut fields = line.split('\x1f');
            let sha = fields.next()?.to_string();
            let subject = fields.next()?.to_string();
            let author = fields.next()?.to_string();
            let date = fields.next()?.parse::<i64>().ok()?.saturating_mul(1000);
            let refs = fields
                .next()
                .unwrap_or("")
                .split(", ")
                .filter(|r| !r.is_empty() && *r != "HEAD") // a commit with no branch or tag has none, not [""]
                .map(str::to_string)
                .collect::<Vec<_>>();
            Some(json!({ "sha": sha, "subject": subject, "author": author, "date": date, "refs": refs }))
        })
        .collect::<Vec<_>>())
}

fn git_branches(root: &Path) -> Value {
    let Ok(stdout) = git(
        root,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname)",
            "refs/heads",
            "refs/remotes",
        ],
    ) else {
        return json!([]);
    };
    let mut out = Vec::new();
    for line in stdout
        .lines()
        .filter(|line| !line.is_empty() && !line.ends_with("/HEAD"))
    {
        let name = line
            .strip_prefix("refs/heads/")
            .or_else(|| {
                line.split_once("refs/remotes/")
                    .and_then(|(_, rest)| rest.split_once('/').map(|(_, name)| name))
            })
            .unwrap_or(line);
        if !out.iter().any(|old: &String| old == name) {
            out.push(name.to_string());
        }
    }
    json!(out)
}

fn remote_key(url: &str) -> Option<String> {
    let url = url.trim().trim_end_matches('/').trim_end_matches(".git");
    if url.starts_with("file:") {
        return None;
    }
    let (host, path) = if let Some((_, rest)) = url.split_once("://") {
        let rest = rest.split_once('/').map(|(host, path)| (host, path))?;
        (
            rest.0
                .rsplit_once('@')
                .map(|(_, host)| host)
                .unwrap_or(rest.0)
                .split(':')
                .next()
                .unwrap_or(rest.0),
            rest.1,
        )
    } else {
        let (user_host, path) = url.split_once(':')?;
        (
            user_host
                .rsplit_once('@')
                .map(|(_, host)| host)
                .unwrap_or(user_host),
            path,
        )
    };
    if host.is_empty()
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
    {
        return None;
    }
    let parts = path
        .split('/')
        .map(|part| {
            part.to_ascii_lowercase()
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                        c
                    } else {
                        '_'
                    }
                })
                .collect::<String>()
        })
        .filter(|part| !part.is_empty() && part != "." && part != "..")
        .collect::<Vec<_>>();
    (!parts.is_empty()).then(|| format!("{}/{}", host.to_ascii_lowercase(), parts.join("/")))
}

fn git_remote(root: &Path) -> Value {
    let Ok(names) = git(root, &["remote"]) else {
        return Value::Null;
    };
    let names = names
        .lines()
        .filter(|name| !name.is_empty())
        .collect::<Vec<_>>();
    let name = names
        .iter()
        .copied()
        .find(|name| *name == "origin")
        .or_else(|| names.first().copied());
    let Some(name) = name else { return Value::Null };
    let Ok(url) = git(root, &["remote", "get-url", name]) else {
        return Value::Null;
    };
    let Some(key) = remote_key(&url) else {
        return Value::Null;
    };
    let (alias, path) = key.split_once('/').unwrap();
    let host = crate::command("ssh")
        .args(["-G", alias])
        .current_dir(root)
        .output()
        .ok()
        .and_then(|output| {
            String::from_utf8_lossy(&output.stdout)
                .lines()
                .find_map(|line| line.strip_prefix("hostname ").map(str::to_string))
        })
        .unwrap_or_else(|| alias.to_string());
    let host = host
        .strip_prefix("ssh.")
        .or_else(|| host.strip_prefix("altssh."))
        .unwrap_or(&host);
    json!(format!("https://{host}/{path}"))
}

fn git_changes(root: &Path) -> Value {
    let Ok(prefix) = git(root, &["rev-parse", "--show-prefix"]) else {
        return Value::Null;
    };
    let Ok(stdout) = git(
        root,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
            "-z",
            "--",
            ".",
        ],
    ) else {
        return Value::Null;
    };
    let mut changes = json!({ "branch": "", "upstream": false, "ahead": 0, "behind": 0, "staged": [], "unstaged": [] });
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let prefix = prefix.trim();
    let letter = |ch: char| {
        if matches!(ch, 'R' | 'C') {
            'R'
        } else if ch == 'T' {
            'M'
        } else {
            ch
        }
    };
    let mut records = stdout.split('\0');
    while let Some(record) = records.next() {
        if record.starts_with("# branch.head ") {
            changes["branch"] = json!(&record[14..]);
        } else if record.starts_with("# branch.upstream ") {
            changes["upstream"] = json!(true);
        } else if let Some(ab) = record.strip_prefix("# branch.ab ") {
            let mut parts = ab.split_whitespace();
            changes["ahead"] = json!(parts
                .next()
                .unwrap_or("0")
                .trim_start_matches('+')
                .parse::<i64>()
                .unwrap_or(0));
            changes["behind"] = json!(parts
                .next()
                .unwrap_or("0")
                .trim_start_matches('-')
                .parse::<i64>()
                .unwrap_or(0)
                .abs());
        } else if record.starts_with("1 ") || record.starts_with("2 ") {
            let parts = record.split(' ').collect::<Vec<_>>();
            let xy = parts.get(1).copied().unwrap_or("..");
            let offset = if record.starts_with("2 ") { 9 } else { 8 };
            let raw_path = parts.get(offset..).unwrap_or_default().join(" ");
            let path = raw_path
                .strip_prefix(prefix)
                .unwrap_or(&raw_path)
                .to_string();
            if record.starts_with("2 ") {
                let _ = records.next();
            }
            if xy.chars().next().unwrap_or('.') != '.' {
                staged.push(json!({ "path": path, "code": letter(xy.chars().next().unwrap_or('M')).to_string() }));
            }
            if xy.chars().nth(1).unwrap_or('.') != '.' {
                unstaged.push(json!({ "path": path, "code": letter(xy.chars().nth(1).unwrap_or('M')).to_string() }));
            }
        } else if let Some(path) = record.strip_prefix("? ") {
            unstaged
                .push(json!({ "path": path.strip_prefix(prefix).unwrap_or(path), "code": "U" }));
        } else if record.starts_with("u ") {
            let path = record.split(' ').skip(10).collect::<Vec<_>>().join(" ");
            unstaged
                .push(json!({ "path": path.strip_prefix(prefix).unwrap_or(&path), "code": "C" }));
        }
    }
    changes["staged"] = json!(staged);
    changes["unstaged"] = json!(unstaged);
    changes
}

fn git_commit_files(root: &Path, sha: &str) -> Value {
    if !(7..=40).contains(&sha.len())
        || !sha
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Value::Null;
    }
    let Ok(stdout) = git(
        root,
        &[
            "show",
            "--diff-merges=first-parent",
            "--relative",
            "--name-status",
            "-z",
            "--format=",
            sha,
        ],
    ) else {
        return json!([]);
    };
    let fields = stdout
        .trim_start_matches('\0')
        .split('\0')
        .collect::<Vec<_>>();
    let mut out = Vec::new();
    let mut i = 0;
    while i + 1 < fields.len() {
        let status = fields[i];
        i += 1;
        if status.is_empty() {
            continue;
        }
        let code = if matches!(status.chars().next(), Some('R' | 'C')) {
            'A'
        } else {
            status.chars().next().unwrap_or('M')
        };
        if matches!(status.chars().next(), Some('R' | 'C')) {
            i += 1;
        }
        if i < fields.len() {
            out.push(json!({ "code": code.to_string(), "path": fields[i] }));
        }
        i += 1;
    }
    json!(out)
}

fn provider_roots(data_dir: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(text) = fs::read_to_string(data_dir.join("projects.json")) {
        if let Ok(projects) = serde_json::from_str::<Vec<Value>>(&text) {
            roots.extend(
                projects
                    .into_iter()
                    .filter(|p| !p.get("closed").and_then(Value::as_bool).unwrap_or(false))
                    .filter_map(|p| p.get("path").and_then(Value::as_str).map(|path| PathBuf::from(plain(path)))),
            );
        }
    }
    if let Ok(text) = fs::read_to_string(data_dir.join("loose-files.json")) {
        if let Ok(files) = serde_json::from_str::<Vec<String>>(&text) {
            roots.extend(files.into_iter().map(PathBuf::from));
        }
    }
    if let Some(home) = dirs::home_dir() {
        roots.push(home.join("those-guys/quick"));
    }
    roots
}

fn provider_path(data_dir: &Path, path: &str, new: bool) -> Result<PathBuf, String> {
    for root in provider_roots(data_dir) {
        let result = if new {
            safe_new_path(&root, path)
        } else {
            safe_path(&root, path)
        };
        if let Ok(path) = result {
            return Ok(path);
        }
    }
    // inside a project but not there (deleted since its tab opened): not found, not refused. A dangling link is there.
    if !new && provider_scope(data_dir, path) && fs::symlink_metadata(path).is_err() {
        return Err(format!("No such file or directory: {path}"));
    }
    Err(format!(
        "Refusing to touch {path}: it is outside every open project"
    ))
}

/// As `provider_path` for acting on the entry itself (trash, rename): only its folder is resolved, so a symlink stays
/// the link and a new name stays as typed (canonicalizing NEW.txt on a case-insensitive disk gives back new.txt).
fn provider_entry(data_dir: &Path, path: &str, new: bool) -> Result<PathBuf, String> {
    let target = Path::new(path);
    match (target.parent(), target.file_name()) {
        (Some(parent), Some(name)) => Ok(provider_path(data_dir, &parent.to_string_lossy(), new)?.join(name)),
        _ => Err(format!("Refusing to touch {path}: it is outside every open project")),
    }
}

fn provider_scope(data_dir: &Path, path: &str) -> bool {
    provider_roots(data_dir)
        .into_iter()
        .any(|root| safe_new_path(&root, path).is_ok())
}

fn provider_error(error: String) -> Value {
    let code = if error.contains("outside") {
        "NoPermissions"
    } else if error.contains("No such file") {
        "FileNotFound"
    } else if error.contains("exist") {
        "FileExists"
    } else {
        "Unknown"
    };
    json!({ "ok": false, "code": code, "message": error })
}

fn provider_ok(value: Value) -> Value {
    json!({ "ok": true, "value": value })
}

fn millis(time: Result<SystemTime, std::io::Error>) -> i64 {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Returns `None` for a handler that still needs the TypeScript app, keeping the migration incremental.
pub fn call(data_dir: &Path, name: &str, args: &[Value]) -> Option<Result<Value, String>> {
    let project = || {
        args.first()
            .and_then(Value::as_str)
            .and_then(|id| project_root(data_dir, id))
    };
    Some(match name {
        "projects:list" => Ok(projects(data_dir)),
        "projects:create" => {
            let (Some(parent), Some(name)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
            ) else {
                return Some(Err("projects:create: missing arguments".into()));
            };
            create_project(data_dir, parent, name, args.get(2).and_then(Value::as_str))
        }
        "projects:rename" => {
            let (Some(id), Some(name)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
            ) else {
                return Some(Err("projects:rename: missing arguments".into()));
            };
            with_projects_lock(data_dir, || {
                let mut saved = load_projects(data_dir);
                let Some(project) = saved
                    .iter_mut()
                    .find(|project| project.get("id").and_then(Value::as_str) == Some(id))
                else {
                    return Err("Unknown project".into());
                };
                let name = name.trim();
                project["name"] = json!(if name.is_empty() {
                    project
                        .get("path")
                        .and_then(Value::as_str)
                        .map(Path::new)
                        .map(project_name)
                        .unwrap_or_default()
                } else {
                    name.to_string()
                });
                save_json(data_dir, "projects.json", &json!(saved)).map(|_| visible_projects(saved))
            })
        }
        "projects:trust" => {
            let (Some(id), Some(yes)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_bool),
            ) else {
                return Some(Err("projects:trust: missing arguments".into()));
            };
            with_projects_lock(data_dir, || {
                let mut saved = load_projects(data_dir);
                let Some(project) = saved.iter_mut().find(|p| p["id"] == id).and_then(Value::as_object_mut) else {
                    return Err("Unknown project".into());
                };
                if yes {
                    project.remove("trust");
                } else {
                    project.insert("trust".into(), json!("no"));
                }
                save_json(data_dir, "projects.json", &json!(saved)).map(|_| visible_projects(saved))
            })
        }
        "projects:icons" => {
            let Some(root) = project() else { return None };
            let first = args.get(1).and_then(Value::as_bool).unwrap_or(false);
            Ok(json!(project_icons(&root, if first { 1 } else { 6 })))
        }
        "projects:iconSource" => {
            with_projects_lock(data_dir, || {
                let src = args.first().and_then(Value::as_str).and_then(|id| {
                    let path = icon_source_path(data_dir, id)?;
                    let project = load_projects(data_dir).into_iter().find(|p| p["id"] == id)?;
                    project.get("iconEdit")?;
                    let path = if project["iconSourceAlt"] == true { path.with_extension("alt.txt") } else { path };
                    fs::read_to_string(path).ok()
                });
                Ok(json!(src.unwrap_or_default()))
            })
        }
        "projects:style" => {
            let (Some(id), Some(color)) = (args.first().and_then(Value::as_str), args.get(1).and_then(Value::as_str)) else {
                return Some(Err("projects:style: missing arguments".into()));
            };
            let icon = args.get(2).and_then(Value::as_str).unwrap_or("");
            let mut edit = args.get(3).cloned().unwrap_or(Value::Null);
            if !valid_project_color(color) {
                return Some(Err("projects:style: unknown color".into()));
            }
            let Some(source) = icon_source_path(data_dir, id) else {
                return Some(Err("Unknown project".into()));
            };
            // the tab's 64px picture stays in projects.json (small); the editor's settings without their picture, which goes beside it
            if !icon.is_empty() && !(icon.starts_with("data:image/png;base64,") && icon.len() <= 32 * 1024) {
                return Some(Err("projects:style: the icon must be a PNG under 32 KB".into()));
            }
            let src = edit.as_object_mut().and_then(|o| o.remove("src"));
            let src = src.as_ref().and_then(Value::as_str).filter(|_| !icon.is_empty());
            if src.is_some_and(|src| !(src.starts_with("data:image/png;base64,") && src.len() <= 512 * 1024)) {
                return Some(Err("projects:style: the icon's picture must be a PNG under 512 KB".into()));
            }
            if edit.to_string().len() > 4 * 1024 {
                return Some(Err("projects:style: the icon's settings are too big".into()));
            }
            with_projects_lock(data_dir, || {
                let mut saved = load_projects(data_dir);
                let Some(project) = saved
                    .iter_mut()
                    .find(|project| project.get("id").and_then(Value::as_str) == Some(id))
                    .and_then(Value::as_object_mut)
                else {
                    return Err("Unknown project".into());
                };
                let alt = source.with_extension("alt.txt");
                let was_alt = project.remove("iconSourceAlt") == Some(Value::Bool(true));
                let (current, next) = if was_alt { (&alt, &source) } else { (&source, &alt) };
                if src.is_some() && !was_alt {
                    project.insert("iconSourceAlt".into(), Value::Bool(true));
                }
                project.insert("color".into(), json!(color));
                if icon.is_empty() {
                    project.remove("icon");
                    project.remove("iconEdit");
                } else {
                    project.insert("icon".into(), json!(icon));
                    project.insert("iconEdit".into(), edit.clone());
                }
                replace_icon_source(current, next, src, || save_json(data_dir, "projects.json", &json!(saved)))
                    .map(|_| visible_projects(saved))
            })
        }
        "projects:order" => {
            let ids = args
                .first()
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default();
            with_projects_lock(data_dir, || {
                let saved = load_projects(data_dir);
                let at = |project: &Value| {
                    ids.iter()
                        .position(|id| id == project.get("id").unwrap_or(&Value::Null))
                        .unwrap_or(usize::MAX)
                };
                let mut saved = saved;
                saved.sort_by_key(at);
                save_json(data_dir, "projects.json", &json!(saved)).map(|_| Value::Null)
            })
        }
        "projects:recent" => {
            // closed projects whose folder is still there, last closed first
            let mut closed: Vec<Value> = load_projects(data_dir)
                .into_iter()
                .filter(|p| p.get("closed").and_then(Value::as_bool).unwrap_or(false))
                .filter(|p| p.get("path").and_then(Value::as_str).is_some_and(|path| Path::new(path).is_dir()))
                .map(|mut p| {
                    p["closed"] = Value::Bool(false);
                    p
                })
                .collect();
            closed.sort_by_key(|p| std::cmp::Reverse(p.get("closedAt").and_then(Value::as_u64).unwrap_or(0)));
            Ok(visible_projects(closed))
        }
        "projects:reopen" => {
            let Some(path) = args.first().and_then(Value::as_str) else {
                return Some(Err("projects:reopen: missing path".into()));
            };
            open_project(data_dir, path)
        }
        "projects:startDir" => Ok(Value::String(slash(&project_start_dir(data_dir)))),
        "projects:close" => {
            let Some(id) = args.first().and_then(Value::as_str) else {
                return Some(Err("projects:close: missing id".into()));
            };
            with_projects_lock(data_dir, || {
                let mut saved = load_projects(data_dir);
                let Some(project) = saved
                    .iter_mut()
                    .find(|project| project.get("id").and_then(Value::as_str) == Some(id))
                else {
                    return Err("Unknown project".into());
                };
                project["closed"] = Value::Bool(true);
                project["closedAt"] = json!(SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0));
                save_json(data_dir, "projects.json", &json!(saved)).map(|_| Value::Null)
            })
        }
        "fs:list" => {
            let Some(root) = project() else { return None };
            (|| {
                let dir = args.get(1).and_then(Value::as_str).unwrap_or("");
                let full = if dir.is_empty() {
                    fs::canonicalize(&root).map_err(|e| e.to_string())?
                } else {
                    safe_path(&root, dir)?
                };
                // paths as the project names them (it may be opened through a symlink), so they match tabs and badges
                let base = if dir.is_empty() { root.to_path_buf() } else { root.join(dir) };
                let all = args.get(2).and_then(Value::as_bool).unwrap_or(false);
                let mut entries = fs::read_dir(&full)
                    .map_err(|e| e.to_string())?
                    .flatten()
                    .filter_map(|entry| {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        if if all {
                            matches!(name.as_str(), ".git" | ".DS_Store")
                        } else {
                            HIDDEN.contains(&name.as_str())
                        } {
                            return None;
                        }
                        // follows a link: a link to a folder opens like one, a dangling link stays a file
                        let dir = fs::metadata(entry.path()).map(|m| m.is_dir()).unwrap_or(false);
                        Some(json!({ "name": name, "path": slash(&base.join(entry.file_name())), "dir": dir }))
                    })
                    .collect::<Vec<_>>();
                entries.sort_by(|a, b| {
                    let ad = a.get("dir").and_then(Value::as_bool).unwrap_or(false);
                    let bd = b.get("dir").and_then(Value::as_bool).unwrap_or(false);
                    (bd.cmp(&ad)).then_with(|| {
                        a["name"]
                            .as_str()
                            .unwrap_or("")
                            .cmp(b["name"].as_str().unwrap_or(""))
                    })
                });
                Ok(json!(entries))
            })()
        }
        "fs:all" => {
            let Some(root) = project() else { return None };
            Ok(all_files(&root))
        }
        "fs:search" => {
            let Some(root) = project() else { return None };
            let query = args.get(1).and_then(Value::as_str).unwrap_or("");
            search(&root, query, args.get(2).unwrap_or(&Value::Null))
        }
        "fs:replace" => {
            let Some(root) = project() else { return None };
            let files = args
                .get(1)
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default();
            let query = args.get(2).and_then(Value::as_str).unwrap_or("");
            let replacement = args.get(3).and_then(Value::as_str).unwrap_or("");
            replace_in(
                &root,
                files,
                query,
                replacement,
                args.get(4).unwrap_or(&Value::Null),
            )
        }
        "fs:reveal" => {
            let Some(root) = project() else { return None };
            let Some(path) = args.get(1).and_then(Value::as_str) else {
                return Some(Err("fs:reveal: missing path".into()));
            };
            let full = if Path::new(path).is_absolute() {
                PathBuf::from(path)
            } else {
                root.join(path)
            };
            if !full.starts_with(&root) {
                Ok(Value::Null)
            } else {
                crate::native::reveal(&full.display().to_string()).map(|_| Value::Null)
            }
        }
        "fs:browse" => {
            let Some(root) = project() else { return None };
            let Some(path) = args.get(1).and_then(Value::as_str) else {
                return Some(Err("fs:browse: missing path".into()));
            };
            if !path.to_ascii_lowercase().ends_with(".html")
                && !path.to_ascii_lowercase().ends_with(".htm")
            {
                Ok(Value::Null)
            } else {
                let full = match safe_path(&root, path).or_else(|_| {
                    if Path::new(path).is_absolute() {
                        return Err("outside project".to_string());
                    } else {
                        safe_path(&root, &format!(".those-guys/out/{path}"))
                    }
                }) {
                    Ok(full) => full,
                    Err(_) => {
                        if Path::new(path).is_absolute() {
                            return None;
                        }
                        return Some(Err(args
                            .get(2)
                            .and_then(Value::as_str)
                            .unwrap_or("{name} doesn't exist yet")
                            .replace(
                                "{name}",
                                Path::new(path)
                                    .file_name()
                                    .and_then(|name| name.to_str())
                                    .unwrap_or(path),
                            )))
                    }
                };
                // resolved: a link named like a page may lead to a program
                if !matches!(extension(&full).as_str(), "html" | "htm") {
                    return Some(Ok(Value::Null));
                }
                crate::native::open_path(&full.display().to_string()).map(|_| Value::Null)
            }
        }
        "fs:create" => {
            let Some(root) = project() else { return None };
            (|| {
                let path = args
                    .get(1)
                    .and_then(Value::as_str)
                    .ok_or("fs:create: missing path")?;
                let is_dir = args.get(2).and_then(Value::as_bool).unwrap_or(false);
                let full = safe_new_path(&root, path)?;
                if is_dir {
                    fs::create_dir_all(full).map_err(|error| error.to_string())?;
                } else {
                    if let Some(parent) = full.parent() {
                        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
                    }
                    fs::OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .open(&full)
                        .map_err(|error| match error.kind() {
                            std::io::ErrorKind::AlreadyExists => format!("{} already exists", leaf(&full)),
                            _ => error.to_string(),
                        })?;
                }
                Ok(Value::Null)
            })()
        }
        "fs:rename" => {
            let Some(root) = project() else { return None };
            let Some(from) = args.get(1).and_then(Value::as_str) else {
                return Some(Err("fs:rename: missing from".into()));
            };
            let Some(to) = args.get(2).and_then(Value::as_str) else {
                return Some(Err("fs:rename: missing to".into()));
            };
            rename_path(&root, from, to).map(|_| Value::Null)
        }
        "fs:copy" => {
            let Some(root) = project() else { return None };
            let Some(from) = args.get(1).and_then(Value::as_str) else {
                return Some(Err("fs:copy: missing from".into()));
            };
            let Some(to) = args.get(2).and_then(Value::as_str) else {
                return Some(Err("fs:copy: missing to".into()));
            };
            copy_path(&root, from, to).map(|_| Value::Null)
        }
        "fs:trash" => {
            let Some(root) = project() else { return None };
            let Some(path) = args.get(1).and_then(Value::as_str) else {
                return Some(Err("fs:trash: missing path".into()));
            };
            (|| {
                crate::native::trash_item(safe_entry(&root, path)?)?;
                Ok(Value::Null)
            })()
        }
        "ws:get" => {
            let Some(project) = args.first().and_then(Value::as_str) else {
                return Some(Err("ws:get: missing projectId".into()));
            };
            let id = project
                .chars()
                .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '_')
                .collect::<String>();
            let value = fs::read_to_string(data_dir.join("ws").join(format!("{id}.json")))
                .ok()
                .and_then(|text| serde_json::from_str(&text).ok())
                .unwrap_or(Value::Null);
            Ok(value)
        }
        "ws:set" => {
            let Some(project) = args.first().and_then(Value::as_str) else {
                return Some(Err("ws:set: missing projectId".into()));
            };
            let id = project
                .chars()
                .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '_')
                .collect::<String>();
            let value = args.get(1).cloned().unwrap_or(Value::Null);
            save_json(&data_dir.join("ws"), &format!("{id}.json"), &value).map(|()| Value::Null)
        }
        "skills:list" => {
            let Some(account_id) = args.first().and_then(Value::as_str) else {
                return Some(Err("skills:list: missing accountId".into()));
            };
            skills_list(data_dir, account_id)
        }
        "skills:read" => {
            let (Some(account_id), Some(name)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
            ) else {
                return Some(Err("skills:read: missing arguments".into()));
            };
            skill_path(data_dir, account_id, Some(name)).and_then(|path| {
                fs::read_to_string(path)
                    .map_err(|error| error.to_string())
                    .map(Value::String)
            })
        }
        "skills:write" => {
            let (Some(account_id), Some(name), Some(text)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
                args.get(2).and_then(Value::as_str),
            ) else {
                return Some(Err("skills:write: missing arguments".into()));
            };
            skill_path(data_dir, account_id, Some(name)).and_then(|path| {
                fs::write(path, text)
                    .map_err(|error| error.to_string())
                    .map(|_| Value::Null)
            })
        }
        "skills:trash" => {
            let (Some(account_id), Some(name)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
            ) else {
                return Some(Err("skills:trash: missing arguments".into()));
            };
            skill_path(data_dir, account_id, Some(name)).and_then(|path| {
                let dir = path.parent().ok_or_else(|| "Bad skill path".to_string())?;
                crate::native::trash_item(dir)
                    .map(|_| Value::Null)
            })
        }
        "skills:export" => {
            let (Some(account_id), Some(name)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
            ) else {
                return Some(Err("skills:export: missing arguments".into()));
            };
            skill_export(data_dir, account_id, name)
        }
        "skills:import" => {
            let (Some(account_id), Some(text), Some(name)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
                args.get(2).and_then(Value::as_str),
            ) else {
                return Some(Err("skills:import: missing arguments".into()));
            };
            let replace = args.get(3).and_then(Value::as_bool).unwrap_or(false);
            skill_import(data_dir, account_id, text, name, replace)
        }
        "accounts:rename" => {
            let (Some(id), Some(label)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
            ) else {
                return Some(Err("accounts:rename: missing arguments".into()));
            };
            let mut accounts = account_list(data_dir);
            let Some(account) = accounts
                .iter_mut()
                .find(|account| account.get("id").and_then(Value::as_str) == Some(id))
            else {
                return Some(Err("No such account".into()));
            };
            account["label"] = json!(label);
            save_json(data_dir, "accounts.json", &json!(accounts)).map(|_| Value::Null)
        }
        "accounts:remove" => {
            let Some(id) = args.first().and_then(Value::as_str) else {
                return Some(Err("accounts:remove: missing id".into()));
            };
            let accounts = account_list(data_dir);
            save_json(
                data_dir,
                "accounts.json",
                &json!(accounts
                    .into_iter()
                    .filter(|account| account.get("id").and_then(Value::as_str) != Some(id))
                    .collect::<Vec<_>>()),
            )
            .map(|_| Value::Null)
        }
        "accounts:color" => {
            let (Some(id), Some(color)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
            ) else {
                return Some(Err("accounts:color: missing arguments".into()));
            };
            let hex = color.len() == 7
                && color.starts_with('#')
                && color[1..].chars().all(|c| c.is_ascii_hexdigit());
            if !color.is_empty() && !hex {
                return Some(Err(format!("Not a color: {color}")));
            }
            // account_list: a default account found on disk gets written down with its color
            let mut accounts = account_list(data_dir);
            let Some(account) = accounts
                .iter_mut()
                .find(|account| account.get("id").and_then(Value::as_str) == Some(id))
            else {
                return Some(Err("No such account".into()));
            };
            match account.as_object_mut() {
                Some(o) if color.is_empty() => {
                    o.remove("color");
                }
                Some(o) => {
                    o.insert("color".into(), json!(color));
                }
                None => return Some(Err("No such account".into())),
            }
            save_json(data_dir, "accounts.json", &json!(accounts)).map(|_| Value::Null)
        }
        "accounts:list" => Ok(accounts_with_models(data_dir)),
        "prefs:get" => Ok(fs::read_to_string(data_dir.join("prefs.json"))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Object(Default::default()))),
        "prefs:set" => set_prefs(data_dir, args.first().unwrap_or(&Value::Null)),
        "chats:image" => {
            let (Some(project_id), Some(ext)) = (
                args.first().and_then(Value::as_str),
                args.get(2).and_then(Value::as_str),
            ) else {
                return Some(Err("chats:image: missing arguments".into()));
            };
            if !matches!(ext, "png" | "jpeg" | "gif" | "webp") {
                return Some(Err("chats:image: invalid extension".into()));
            }
            let Some(root) = project_root(data_dir, project_id) else {
                return None;
            };
            let file = format!("{}.{}", uuid::Uuid::new_v4(), ext);
            let dir = root.join(".those-guys/pastes");
            (|| {
                fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
                fs::write(dir.join(&file), chat_bytes(args, 1)?)
                    .map_err(|error| error.to_string())?;
                Ok(Value::String(format!("{project_id}/{file}")))
            })()
        }
        "chats:file" => {
            let (Some(project_id), Some(name)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
            ) else {
                return Some(Err("chats:file: missing arguments".into()));
            };
            let Some(root) = project_root(data_dir, project_id) else {
                return None;
            };
            let file = name
                .replace('\\', "/")
                .rsplit('/')
                .next()
                .unwrap_or("file")
                .to_string();
            let file = if file.is_empty() || file == "." || file == ".." {
                "file".into()
            } else {
                file
            };
            let id = uuid::Uuid::new_v4().to_string()[..8].to_string();
            let dir = root.join(".those-guys/pastes").join(&id);
            (|| {
                fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
                fs::write(dir.join(&file), chat_bytes(args, 2)?)
                    .map_err(|error| error.to_string())?;
                Ok(Value::String(format!(".those-guys/pastes/{id}/{file}")))
            })()
        }
        "chats:out" => {
            let Some(project_id) = args.first().and_then(Value::as_str) else {
                return Some(Err("chats:out: missing projectId".into()));
            };
            // PR checkouts, the console, WSL: Bun knows their folders
            project_root(data_dir, project_id)?;
            Ok(chat_out(data_dir, project_id))
        }
        "chats:openImage" => {
            let Some(name) = args.first().and_then(Value::as_str) else {
                return Some(Err("chats:openImage: missing name".into()));
            };
            let path = image_path(data_dir, name).or_else(|| {
                if name.contains('/')
                    || !matches!(
                        name.rsplit('.')
                            .next()
                            .map(str::to_ascii_lowercase)
                            .as_deref(),
                        Some("png" | "jpeg" | "gif" | "webp")
                    )
                {
                    return None;
                }
                let path = data_dir.join("images").join(name);
                path.file_name()
                    .is_some_and(|file| file.to_string_lossy() == name)
                    .then_some(path)
            });
            let Some(path) = path else {
                return None; // not one Rust can place (a dropped file, a PR checkout): Bun's fallback
            };
            crate::native::open_path(&path.display().to_string()).map(|_| Value::Null)
        }
        "chats:openOut" => {
            let (Some(project_id), Some(name)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
            ) else {
                return Some(Err("chats:openOut: missing arguments".into()));
            };
            let Some(path) = out_path(data_dir, project_id, name) else {
                return None; // not one Rust can place (a dropped file, a PR checkout): Bun's fallback
            };
            let path = fs::canonicalize(&path).unwrap_or(path);
            let open = if opens_as_document(&path) { crate::native::open_path } else { crate::native::reveal };
            open(&path.display().to_string()).map(|_| Value::Null)
        }
        "chats:openOutDir" => {
            let Some(project_id) = args.first().and_then(Value::as_str) else {
                return Some(Err("chats:openOutDir: missing projectId".into()));
            };
            let Some(root) = project_root(data_dir, project_id) else {
                return None;
            };
            let path = root.join(".those-guys/out");
            (|| {
                fs::create_dir_all(&path).map_err(|error| error.to_string())?;
                crate::native::open_path(&path.display().to_string())
                    .map_err(|error| error.to_string())?;
                Ok(Value::Null)
            })()
        }
        "chats:artifact" => {
            let (Some(project_id), Some(name), Some(op)) = (
                args.first().and_then(Value::as_str),
                args.get(1).and_then(Value::as_str),
                args.get(2).and_then(Value::as_str),
            ) else {
                return Some(Err("chats:artifact: missing arguments".into()));
            };
            let path = if let Some(name) = name.strip_prefix(&format!("{project_id}/")) {
                paste_path(data_dir, project_id, name)
            } else {
                out_path(data_dir, project_id, name)
            };
            let Some(path) = path else {
                return None; // not one Rust can place (a dropped file, a PR checkout): Bun's fallback
            };
            match op {
                "reveal" => crate::native::reveal(&path.display().to_string()).map(|_| Value::Null),
                "trash" => {
                    let trash_path = name
                        .strip_prefix(&format!("{project_id}/"))
                        .filter(|name| {
                            let mut parts = name.split('/');
                            let Some(folder) = parts.next() else {
                                return false;
                            };
                            let Some(file) = parts.next() else {
                                return false;
                            };
                            parts.next().is_none()
                                && folder.len() == 8
                                && folder.chars().all(|ch| ch.is_ascii_hexdigit())
                                && !file.is_empty()
                                && !file.chars().all(|ch| ch == '.')
                        })
                        .and_then(|_| path.parent())
                        .unwrap_or(&path);
                    crate::native::trash_item(trash_path)
                        .map(|_| Value::Null)
                }
                "copy" => (|| {
                    let extension = path
                        .extension()
                        .and_then(|extension| extension.to_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if matches!(extension.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp") {
                        let png = crate::native::convert_image(
                            &json!({ "path": path.display().to_string(), "format": "png" }),
                        )?;
                        let png = png.as_str().ok_or("invalid converted image")?;
                        crate::native::clipboard_image(png)?;
                    } else {
                        let text = if matches!(
                            extension.as_str(),
                            "txt"
                                | "md"
                                | "json"
                                | "csv"
                                | "yaml"
                                | "yml"
                                | "html"
                                | "htm"
                                | "css"
                                | "js"
                                | "jsx"
                                | "ts"
                                | "tsx"
                                | "py"
                                | "sh"
                                | "sql"
                                | "log"
                                | "svg"
                                | "xml"
                        ) {
                            fs::read_to_string(&path).map_err(|error| error.to_string())?
                        } else {
                            path.display().to_string()
                        };
                        crate::native::clipboard_text(&text)?;
                    }
                    Ok(Value::Null)
                })(),
                _ => return None,
            }
        }
        "fsp:stat" => {
            let Some(path) = args.first().and_then(Value::as_str) else {
                return Some(Ok(provider_error("fsp:stat: missing path".into())));
            };
            if !provider_scope(data_dir, path) {
                return None;
            }
            Ok(match provider_path(data_dir, path, false) {
                Ok(full) => match fs::metadata(full) {
                    Ok(metadata) => provider_ok(json!({
                        "type": if metadata.is_dir() { 2 } else { 1 },
                        "ctime": millis(metadata.created()),
                        "mtime": millis(metadata.modified()),
                        "size": metadata.len(),
                    })),
                    Err(error) => provider_error(error.to_string()),
                },
                Err(error) => provider_error(error),
            })
        }
        "fsp:readdir" => {
            let Some(path) = args.first().and_then(Value::as_str) else {
                return Some(Ok(provider_error("fsp:readdir: missing path".into())));
            };
            if !provider_scope(data_dir, path) {
                return None;
            }
            Ok(match provider_path(data_dir, path, false) {
                Ok(full) => match fs::read_dir(full) {
                    Ok(entries) => provider_ok(json!(entries
                        .flatten()
                        .filter_map(|entry| {
                            let metadata = entry.file_type().ok()?;
                            Some(json!([
                                entry.file_name().to_string_lossy(),
                                if metadata.is_symlink() {
                                    64
                                } else if metadata.is_dir() {
                                    2
                                } else {
                                    1
                                }
                            ]))
                        })
                        .collect::<Vec<_>>())),
                    Err(error) => provider_error(error.to_string()),
                },
                Err(error) => provider_error(error),
            })
        }
        "fsp:read" => {
            let Some(path) = args.first().and_then(Value::as_str) else {
                return Some(Ok(provider_error("fsp:read: missing path".into())));
            };
            if !provider_scope(data_dir, path) {
                return None;
            }
            Ok(match provider_path(data_dir, path, false) {
                Ok(full) => fs::read(full)
                    .map(|bytes| provider_ok(wire_bytes(bytes)))
                    .unwrap_or_else(|error| provider_error(error.to_string())),
                Err(error) => provider_error(error),
            })
        }
        "fsp:probe" => {
            let Some(path) = args.first().and_then(Value::as_str) else {
                return Some(Ok(provider_error("fsp:probe: missing path".into())));
            };
            if !provider_scope(data_dir, path) {
                return None;
            }
            Ok(match provider_path(data_dir, path, false) {
                Ok(full) => (|| {
                    use std::io::Read;
                    let size = fs::metadata(&full)?.len();
                    let mut head = Vec::new();
                    fs::File::open(&full)?.take(8192).read_to_end(&mut head)?;
                    Ok::<_, std::io::Error>(json!({ "size": size, "binary": head.contains(&0) }))
                })()
                .map(provider_ok)
                .unwrap_or_else(|error| provider_error(error.to_string())),
                Err(error) => provider_error(error),
            })
        }
        "fsp:write" => {
            let Some(path) = args.first().and_then(Value::as_str) else {
                return Some(Ok(provider_error("fsp:write: missing path".into())));
            };
            if !provider_scope(data_dir, path) {
                return None;
            }
            Ok(match provider_path(data_dir, path, true) {
                Ok(full) => {
                    match args.get(1).map(|_| chat_bytes(args, 1)) {
                        Some(Ok(bytes)) => write_file(&full, &bytes)
                            .map(|_| provider_ok(Value::Null))
                            .unwrap_or_else(|error| provider_error(error)),
                        Some(Err(_)) | None => provider_error("fsp:write: invalid data".into()),
                    }
                }
                Err(error) => provider_error(error),
            })
        }
        "fsp:mkdir" => {
            let Some(path) = args.first().and_then(Value::as_str) else {
                return Some(Ok(provider_error("fsp:mkdir: missing path".into())));
            };
            if !provider_scope(data_dir, path) {
                return None;
            }
            Ok(match provider_path(data_dir, path, true) {
                Ok(full) => fs::create_dir(full)
                    .map(|_| provider_ok(Value::Null))
                    .unwrap_or_else(|error| provider_error(error.to_string())),
                Err(error) => provider_error(error),
            })
        }
        "fsp:delete" => {
            let Some(path) = args.first().and_then(Value::as_str) else {
                return Some(Ok(provider_error("fsp:delete: missing path".into())));
            };
            if !provider_scope(data_dir, path) {
                return None;
            }
            Ok(match provider_entry(data_dir, path, false) {
                Ok(full) => crate::native::trash_item(full)
                    .map(|_| provider_ok(Value::Null))
                    .unwrap_or_else(|error| provider_error(error.to_string())),
                Err(error) => provider_error(error),
            })
        }
        "fsp:rename" => {
            let Some(from) = args.first().and_then(Value::as_str) else {
                return Some(Ok(provider_error("fsp:rename: missing from".into())));
            };
            let Some(to) = args.get(1).and_then(Value::as_str) else {
                return Some(Ok(provider_error("fsp:rename: missing to".into())));
            };
            if !provider_scope(data_dir, from) || !provider_scope(data_dir, to) {
                return None;
            }
            Ok(
                match (
                    provider_entry(data_dir, from, false),
                    provider_entry(data_dir, to, true),
                ) {
                    (Ok(from), Ok(to)) => fs::rename(from, to)
                        .map(|_| provider_ok(Value::Null))
                        .unwrap_or_else(|error| provider_error(error.to_string())),
                    (Err(error), _) | (_, Err(error)) => provider_error(error),
                },
            )
        }
        "git:status" => {
            let Some(root) = project() else { return None };
            Ok(git_status(&root))
        }
        "git:branches" => {
            let Some(root) = project() else { return None };
            Ok(git_branches(&root))
        }
        "git:fetch" => {
            let Some(root) = project() else { return None };
            Ok(git_result(
                &root,
                &[
                    "fetch".into(),
                    "--all".into(),
                    "--prune".into(),
                    "--quiet".into(),
                ],
            ))
        }
        "git:switch" => {
            let Some(root) = project() else { return None };
            let Some(name) = args.get(1).and_then(Value::as_str) else {
                return Some(Ok(Value::String("Not a valid branch name.".into())));
            };
            let name = name.trim();
            if name.is_empty() || name.starts_with('-') {
                Ok(Value::String("Not a valid branch name.".into()))
            } else {
                let create = args.get(2).and_then(Value::as_bool).unwrap_or(false);
                let args = if create {
                    vec!["switch".into(), "-c".into(), name.into()]
                } else {
                    vec!["switch".into(), name.into()]
                };
                Ok(git_result(&root, &args))
            }
        }
        "git:push" => {
            let Some(root) = project() else { return None };
            Ok(git_result(
                &root,
                &["push".into(), "-u".into(), "origin".into(), "HEAD".into()],
            ))
        }
        "git:pull" => {
            let Some(root) = project() else { return None };
            Ok(git_result(&root, &["pull".into(), "--ff-only".into()]))
        }
        "git:remote" => {
            let Some(root) = project() else { return None };
            Ok(git_remote(&root))
        }
        "git:head" => {
            let Some(root) = project() else { return None };
            let Some(path) = args.get(1).and_then(Value::as_str) else {
                return Some(Err("git:head: missing path".into()));
            };
            git_text(&root, path, "HEAD")
        }
        "git:show" => {
            let Some(root) = project() else { return None };
            let Some(path) = args.get(1).and_then(Value::as_str) else {
                return Some(Err("git:show: missing path".into()));
            };
            let Some(reference) = args.get(2).and_then(Value::as_str) else {
                return Some(Err("git:show: missing ref".into()));
            };
            let sha = reference.strip_suffix('^').unwrap_or(reference);
            // empty ref = the index copy, for the gutter's change bars
            if !reference.is_empty()
                && (!(7..=40).contains(&sha.len())
                    || !sha
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
            {
                return Some(Err("Not a commit".into()));
            }
            git_text(&root, path, reference)
        }
        "git:log" => {
            let Some(root) = project() else { return None };
            Ok(git_log(
                &root,
                args.get(1).and_then(Value::as_u64).unwrap_or(0),
                args.get(2).and_then(Value::as_str),
            ))
        }
        "git:changes" => {
            let Some(root) = project() else { return None };
            Ok(git_changes(&root))
        }
        "git:init" => {
            let Some(root) = project() else { return None };
            Ok(git_result(&root, &["init".into(), "-q".into()]))
        }
        "git:stage" => {
            let Some(root) = project() else { return None };
            Ok(git_stage(
                &root,
                args.get(1)
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or_default(),
            ))
        }
        "git:unstage" => {
            let Some(root) = project() else { return None };
            Ok(git_unstage(
                &root,
                args.get(1)
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or_default(),
            ))
        }
        "git:discard" => {
            let Some(root) = project() else { return None };
            let tracked = args
                .get(1)
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default();
            let untracked = args
                .get(2)
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default();
            let result = (|| {
                for path in untracked.iter().filter_map(Value::as_str) {
                    crate::native::trash_item(safe_entry(&root, path)?)?;
                }
                Ok::<_, String>(git_discard(&root, tracked))
            })();
            Ok(result.unwrap_or_else(Value::String))
        }
        "git:commit" => {
            let Some(root) = project() else { return None };
            let Some(message) = args.get(1).and_then(Value::as_str) else {
                return Some(Ok(Value::String("Write a commit message first.".into())));
            };
            Ok(git_commit(
                &root,
                message,
                args.get(2).and_then(Value::as_bool).unwrap_or(false),
                args.get(3).and_then(Value::as_bool).unwrap_or(false),
            ))
        }
        "git:stageContent" => {
            let Some(root) = project() else { return None };
            let (Some(path), Some(text)) = (
                args.get(1).and_then(Value::as_str),
                args.get(2).and_then(Value::as_str),
            ) else {
                return Some(Err("git:stageContent: missing path or text".into()));
            };
            git_stage_content(&root, path, text)
        }
        "git:stash" => {
            let Some(root) = project() else { return None };
            Ok(git_result(
                &root,
                &["stash".into(), "push".into(), "-u".into()],
            ))
        }
        "git:stashPop" | "git:stashApply" | "git:stashDrop" => {
            let Some(root) = project() else { return None };
            let verb = match name {
                "git:stashPop" => "pop",
                "git:stashApply" => "apply",
                _ => "drop",
            };
            let index = args.get(1).and_then(Value::as_u64).unwrap_or(0);
            Ok(git_result(
                &root,
                &["stash".into(), verb.into(), format!("stash@{{{index}}}")],
            ))
        }
        "git:stashList" => {
            let Some(root) = project() else { return None };
            let out = git(&root, &["stash", "list", "--format=%gs"]).unwrap_or_default();
            Ok(Value::Array(
                out.lines()
                    .filter(|line| !line.is_empty())
                    .map(|line| Value::String(line.into()))
                    .collect(),
            ))
        }
        "git:commitFiles" => {
            let Some(root) = project() else { return None };
            let Some(sha) = args.get(1).and_then(Value::as_str) else {
                return Some(Err("git:commitFiles: missing sha".into()));
            };
            Ok(git_commit_files(&root, sha))
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_folder_opened_here_asks_for_trust_and_one_made_here_doesnt() {
        let dir = std::env::temp_dir().join(format!("tg-trust-{}", uuid::Uuid::new_v4()));
        let (data, repo) = (dir.join("data"), dir.join("repo"));
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&repo).unwrap();
        fs::write(data.join("projects.json"), r#"[{"id":"old","path":"/old","name":"old"}]"#).unwrap();
        let p = super::open_project(&data, repo.to_str().unwrap()).unwrap();
        let id = p["id"].as_str().unwrap();
        assert_eq!(p["trust"], "ask");
        assert!(!super::trusted(&data, id) && !super::trusted(&data, &format!("wt:{id}:/x")));
        assert!(super::trusted(&data, "old") && super::trusted(&data, "files"));
        assert!(!super::trusted(&data, "pr:o/r#1") && !super::trusted(&data, "quick"));
        super::call(&data, "projects:trust", &[serde_json::json!(id), serde_json::json!(false)]).unwrap().unwrap();
        assert_eq!(super::open_project(&data, repo.to_str().unwrap()).unwrap()["trust"], "no"); // asked once
        super::call(&data, "projects:trust", &[serde_json::json!(id), serde_json::json!(true)]).unwrap().unwrap();
        assert!(super::trusted(&data, id));
        let made = super::create_project(&data, dir.to_str().unwrap(), "new", None).unwrap();
        assert!(super::trusted(&data, made["id"].as_str().unwrap()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn description_of_reads_folded_and_wrapped() {
        use super::description_of;
        assert_eq!(description_of("---\nname: a\ndescription: >\n  Line one\n  two\nother: x\n---\n"), "Line one two");
        assert_eq!(description_of("---\ndescription: \"Plain\"\n---\n"), "Plain");
        assert_eq!(description_of("---\ndescription: Starts\n  wraps\n---\n"), "Starts wraps");
        assert_eq!(description_of("no frontmatter"), "");
    }
    #[cfg(windows)]
    #[test]
    fn projects_saved_with_the_verbatim_prefix_read_without_it() {
        let data = temp_dir("verbatim");
        fs::write(data.join("projects.json"), r#"[{"id":"p","path":"//?/C:/Users/me/repo"},{"id":"u","path":"//?/UNC/server/share"}]"#).unwrap();
        let paths: Vec<_> = super::load_projects(&data).iter().map(|p| p["path"].as_str().unwrap().to_string()).collect();
        assert_eq!(paths, ["C:/Users/me/repo", "//server/share"]);
        assert_eq!(project_root(&data, "p"), Some(PathBuf::from("C:/Users/me/repo")));
        assert!(!super::slash(&fs::canonicalize(&data).unwrap()).starts_with("//?/"));
    }
    use super::{project_root, safe_path};
    use std::{fs, path::PathBuf};

    fn temp_dir(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("those-guys-{name}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn project_icons_best_first_and_style_checks_what_it_saves() {
        use serde_json::json;
        let data = temp_dir("core-icons");
        let project = data.join("p");
        fs::create_dir_all(project.join("public")).unwrap();
        fs::write(project.join("public/favicon.ico"), b"ico").unwrap();
        fs::write(project.join("logo.png"), b"png").unwrap();
        fs::write(project.join("public/icon.svg"), b"<svg/>").unwrap();
        fs::write(data.join("secret"), b"key").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(data.join("secret"), project.join("favicon.png")).unwrap();
            fs::create_dir_all(data.join("elsewhere")).unwrap();
            fs::write(data.join("elsewhere/icon.png"), b"key").unwrap();
            std::os::unix::fs::symlink(data.join("elsewhere"), project.join("static")).unwrap();
        }
        let icons = super::project_icons(&project, 6);
        let paths: Vec<_> = icons.iter().map(|i| i["path"].as_str().unwrap()).collect();
        assert_eq!(paths, ["public/icon.svg", "public/favicon.ico", "logo.png"]); // the symlinked favicon.png and static/ are skipped
        assert!(icons[0]["src"].as_str().unwrap().starts_with("data:image/svg+xml;base64,"));
        assert_eq!(super::project_icons(&project, 1).len(), 1);

        let id = super::open_project(&data, project.to_str().unwrap()).unwrap()["id"].as_str().unwrap().to_string();
        let style = |args: &[serde_json::Value]| super::call(&data, "projects:style", args).unwrap();
        assert!(style(&[json!(id), json!("red")]).is_err());
        assert!(style(&[json!("nope"), json!("--dev"), json!("data:image/png;base64,AA"), json!({ "src": "data:image/png;base64,BB" })]).is_err());
        assert!(!data.join("project-icons/nope.txt").exists());
        assert!(style(&[json!(id), json!("--pick, #12ab3")]).is_err());
        assert!(style(&[json!(id), json!("--dev"), json!("data:image/svg+xml;base64,AA")]).is_err());
        let list = style(&[json!(id), json!("--pick, #12ab34"), json!("data:image/png;base64,AA"), json!({ "kind": "file", "src": "data:image/png;base64,BB" })]).unwrap();
        assert_eq!(list[0]["color"], "--pick, #12ab34");
        assert_eq!(list[0]["icon"], "data:image/png;base64,AA");
        assert_eq!(list[0]["iconEdit"]["kind"], "file");
        assert!(list[0]["iconEdit"].get("src").is_none()); // the picture lives beside projects.json
        let source = |id: &str| super::call(&data, "projects:iconSource", &[json!(id)]).unwrap().unwrap();
        assert_eq!(source(&id), "data:image/png;base64,BB");
        assert_eq!(source("../secret"), "");
        style(&[json!(id), json!("--dev"), json!("data:image/png;base64,AA"), json!({ "kind": "file", "src": "data:image/png;base64,CC" })]).unwrap();
        assert_eq!(source(&id), "data:image/png;base64,CC");
        let original = super::icon_source_path(&data, &id).unwrap(); // also the path used by older versions
        assert_eq!(fs::read_to_string(&original).unwrap(), "data:image/png;base64,CC");
        let alternate = original.with_extension("alt.txt");
        for replacement in [None, Some("replacement")] {
            let result = super::replace_icon_source(&original, &alternate, replacement, || {
                Err("projects.json is full".to_string())
            });
            assert!(result.is_err());
            assert_eq!(source(&id), "data:image/png;base64,CC");
            assert!(!alternate.exists());
        }
        let list = style(&[json!(id), json!("--dev"), json!("")]).unwrap();
        assert!(list[0].get("icon").is_none() && list[0].get("iconEdit").is_none());
        assert_eq!(source(&id), "");
        assert!(!original.exists());
    }

    #[test]
    fn regex_replacements_read_as_javascript_reads_them() {
        let swap = |pattern: &str, template: &str, text: &str| {
            regex::Regex::new(pattern).unwrap().replace_all(text, |caps: &regex::Captures| super::js_expand(caps, text, template)).into_owned()
        };
        assert_eq!(swap(r"(\w+)Spec", "$1Foo", "barSpec"), "barFoo");
        assert_eq!(swap(r"b(a)r", "[$&] $$5 $0", "bar"), "[bar] $5 $0");
        assert_eq!(swap(r"(a)", "$10", "a"), "a0"); // no group 10: group 1, then "0"
        assert_eq!(swap(r"(?<word>\w+)", "<$<word>>", "hi"), "<hi>");
        assert_eq!(swap(r"b", "($`|$')", "abc"), "a(a|c)c");
        assert_eq!(swap(r"x", "$9 $", "x"), "$9 $");
        assert_eq!(swap(r"x", "ção", "x"), "ção"); // multibyte right after a non-$ byte
        assert_eq!(swap(r"(x)", "$1é", "x"), "xé");
        assert_eq!(swap(r"x", "a$&ñ", "x"), "axñ");
    }

    #[test]
    fn a_failed_git_command_always_says_why() {
        let repo = temp_dir("core-git-fail");
        std::process::Command::new("git").args(["init", "-q"]).current_dir(&repo).status().unwrap();
        fs::write(repo.join("new.txt"), "x").unwrap();
        // exits 1 with stderr empty: "nothing added to commit but untracked files present" is on stdout
        let error = super::git_owned(&repo, &["commit".into(), "-m".into(), "x".into()]).unwrap_err();
        assert!(error.contains("nothing added to commit"), "{error}");
        let _ = fs::remove_dir_all(repo);
    }

    #[test]
    fn a_commit_with_no_branch_or_tag_has_no_refs() {
        let repo = temp_dir("core-git-log");
        let git = |args: &[&str]| {
            std::process::Command::new("git").args(args).current_dir(&repo)
                .env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t").env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t")
                .status().unwrap()
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["commit", "-q", "--allow-empty", "-m", "one"]);
        git(&["commit", "-q", "--allow-empty", "-m", "two"]);
        let log = super::git_log(&repo, 0, None);
        assert_eq!(log[0]["refs"], serde_json::json!(["HEAD -> main"]));
        assert_eq!(log[1]["refs"], serde_json::json!([]));
        fs::write(repo.join("a.txt"), "a").unwrap();
        git(&["add", "a.txt"]);
        git(&["commit", "-q", "-m", "three"]);
        let only = super::git_log(&repo, 0, Some(repo.join("a.txt").to_str().unwrap()));
        assert_eq!(
            (only.as_array().unwrap().len(), only[0]["subject"].as_str()),
            (1, Some("three"))
        );
        let _ = fs::remove_dir_all(repo);
    }

    #[test]
    fn probe_flags_nul_bytes_and_empty_ref_reads_the_index() {
        let data = temp_dir("core-probe");
        let project = data.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(
            data.join("projects.json"),
            format!(
                r#"[{{"id":"p","path":{}}}]"#,
                serde_json::to_string(&project).unwrap()
            ),
        )
        .unwrap();
        fs::write(project.join("a.bin"), [1u8, 0, 2]).unwrap();
        fs::write(project.join("a.txt"), "staged\n").unwrap();
        let probe = |name: &str| {
            super::call(&data, "fsp:probe", &[serde_json::json!(project.join(name))])
                .unwrap()
                .unwrap()["value"]
                .clone()
        };
        assert_eq!(probe("a.bin")["binary"], true);
        assert_eq!(probe("a.txt")["binary"], false);
        let git = |args: &[&str]| {
            let ok = std::process::Command::new("git")
                .args(args)
                .current_dir(&project)
                .status()
                .unwrap()
                .success();
            assert!(ok);
        };
        git(&["init", "-q"]);
        git(&["add", "a.txt"]);
        fs::write(project.join("a.txt"), "edited\n").unwrap();
        let shown = super::call(
            &data,
            "git:show",
            &[
                serde_json::json!("p"),
                serde_json::json!("a.txt"),
                serde_json::json!(""),
            ],
        )
        .unwrap()
        .unwrap();
        assert_eq!(shown, serde_json::json!("staged\n"));
        let stage = super::call(
            &data,
            "git:stageContent",
            &[
                serde_json::json!("p"),
                serde_json::json!("a.txt"),
                serde_json::json!("hunk\n"),
            ],
        )
        .unwrap()
        .unwrap();
        assert!(stage.is_null());
        let shown = super::call(
            &data,
            "git:show",
            &[
                serde_json::json!("p"),
                serde_json::json!("a.txt"),
                serde_json::json!(""),
            ],
        )
        .unwrap()
        .unwrap();
        assert_eq!(shown, serde_json::json!("hunk\n"));
        assert_eq!(
            fs::read_to_string(project.join("a.txt")).unwrap(),
            "edited\n"
        );
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn a_deleted_file_in_a_project_is_not_found_not_refused() {
        let data = temp_dir("core-fsp-missing");
        let project = data.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(data.join("projects.json"), format!(r#"[{{"id":"p","path":{}}}]"#, serde_json::to_string(&project).unwrap())).unwrap();
        let stat = |path: &std::path::Path| super::call(&data, "fsp:stat", &[serde_json::json!(path)]);
        assert_eq!(stat(&project.join("gone.ts")).unwrap().unwrap()["code"], "FileNotFound");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(data.join("elsewhere.txt"), project.join("dangling")).unwrap();
            assert!(stat(&project.join("dangling")).is_none()); // not Rust's to answer: Bun's fallback refuses it too
        }
        let _ = fs::remove_dir_all(data);
    }

    #[cfg(unix)]
    #[test]
    fn provider_rename_moves_a_link_itself_and_renames_by_case() {
        let data = temp_dir("core-fsp-rename");
        let project = data.join("project");
        fs::create_dir_all(project.join("pkg")).unwrap();
        fs::write(data.join("projects.json"), format!(r#"[{{"id":"p","path":{}}}]"#, serde_json::to_string(&project).unwrap())).unwrap();
        let rename = |from: &str, to: &str| super::call(&data, "fsp:rename", &[serde_json::json!(project.join(from)), serde_json::json!(project.join(to))]).unwrap().unwrap();
        std::os::unix::fs::symlink("pkg", project.join("link")).unwrap();
        assert_eq!(rename("link", "link2")["ok"], true);
        assert!(project.join("pkg").is_dir());
        assert!(fs::symlink_metadata(project.join("link2")).unwrap().file_type().is_symlink());
        fs::write(project.join("case.txt"), "").unwrap();
        assert_eq!(rename("case.txt", "CASE.txt")["ok"], true);
        assert!(fs::read_dir(&project).unwrap().any(|e| e.unwrap().file_name() == "CASE.txt"));
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn two_prefs_changes_at_once_both_land() {
        for _ in 0..20 {
            let data = temp_dir("core-prefs-race");
            let (a, b) = (data.clone(), data.clone());
            let one = std::thread::spawn(move || super::set_prefs(&a, &serde_json::json!({ "name": "Tester" })));
            let two = std::thread::spawn(move || super::set_prefs(&b, &serde_json::json!({ "console": false })));
            assert!(one.join().unwrap().is_ok());
            assert!(two.join().unwrap().is_ok());
            let saved: serde_json::Value = serde_json::from_str(&fs::read_to_string(data.join("prefs.json")).unwrap()).unwrap();
            assert_eq!(saved["name"], "Tester");
            assert_eq!(saved["console"], false);
            let _ = fs::remove_dir_all(data);
        }
    }

    #[test]
    fn resolves_a_saved_project_without_the_sidecar() {
        let data = temp_dir("core-project");
        let project = data.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(
            data.join("projects.json"),
            format!(
                r#"[{{"id":"p","path":{}}}]"#,
                serde_json::to_string(&project).unwrap()
            ),
        )
        .unwrap();
        assert_eq!(project_root(&data, "p"), Some(project.clone()));
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn refuses_a_path_outside_the_project() {
        let root = temp_dir("core-path");
        assert!(safe_path(&root, "../outside").is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn renames_a_symlink_itself_not_its_target() {
        use std::os::unix::fs::symlink;
        let root = temp_dir("core-rename-link");
        fs::create_dir(root.join("pkg")).unwrap();
        fs::write(root.join("file.txt"), "keep").unwrap();
        symlink("pkg", root.join("link")).unwrap();
        symlink("file.txt", root.join("flink")).unwrap();
        super::rename_path(&root, "link", "link2").unwrap();
        assert!(root.join("pkg").is_dir());
        assert!(fs::symlink_metadata(root.join("link2")).unwrap().file_type().is_symlink());
        // onto its own target: refused, the file stays
        assert!(super::rename_path(&root, "flink", "file.txt").is_err());
        assert_eq!(fs::read_to_string(root.join("file.txt")).unwrap(), "keep");
        assert!(super::safe_entry(&root, "../x").is_err());
        // case only: the new name sticks even where the disk ignores case
        fs::write(root.join("case.txt"), "").unwrap();
        super::rename_path(&root, "case.txt", "CASE.txt").unwrap();
        assert!(fs::read_dir(&root).unwrap().any(|e| e.unwrap().file_name() == "CASE.txt"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn whole_word_and_case_match_like_rg() {
        let opts = serde_json::json!({ "wholeWord": true });
        let found = super::search_regex("--force", &opts).unwrap().find_iter("run --force now\nx--force\n").map(|m| m.start()).collect::<Vec<_>>();
        assert_eq!(found, [4]);
        assert!(super::search_regex(r"a\S", &serde_json::json!({ "regex": true })).unwrap().is_match("A1"));
        assert!(super::search_regex("A", &serde_json::json!({})).unwrap().is_match("a"));
        assert!(!super::search_regex("A", &serde_json::json!({ "caseSensitive": true })).unwrap().is_match("a"));
    }

    #[test]
    fn opens_documents_and_only_shows_what_would_run() {
        let dir = std::env::temp_dir().join(format!("tg-open-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("Evil.app")).unwrap();
        std::fs::create_dir_all(dir.join("shots")).unwrap();
        for name in ["report.HTML", "deck.pdf", "shots"] {
            assert!(super::opens_as_document(&dir.join(name)), "{name}");
        }
        for name in ["Report.command", "run", "x.sh", "x.py", "x.terminal", "x.webloc", "Evil.app"] {
            assert!(!super::opens_as_document(&dir.join(name)), "{name}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn a_folder_cannot_name_a_program_for_git_status_to_run() {
        use std::os::unix::fs::PermissionsExt;
        let repo = std::env::temp_dir().join(format!("tg-fsm-{}", std::process::id()));
        std::fs::create_dir_all(&repo).unwrap();
        let run = |args: &[&str]| assert!(std::process::Command::new("git").args(args).current_dir(&repo).status().unwrap().success());
        run(&["init", "-q"]);
        std::fs::write(repo.join("hook.sh"), "#!/bin/sh\ntouch ran\n").unwrap();
        std::fs::set_permissions(repo.join("hook.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
        run(&["config", "core.fsmonitor", "./hook.sh"]);
        super::git(&repo, &["status", "--porcelain"]).unwrap();
        assert!(!repo.join("ran").exists());
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[test]
    fn git_lists_odd_names_raw_and_unstages_both_sides_of_a_rename() {
        let root = temp_dir("core-git-names");
        let git = |args: &[&str]| super::git(&root, args).unwrap();
        git(&["init", "-q"]);
        fs::write(root.join("a"), "x").unwrap();
        fs::write(root.join("caf\u{e9}.txt"), "").unwrap();
        assert!(super::all_files(&root).as_array().unwrap().contains(&serde_json::json!("caf\u{e9}.txt")));
        assert!(super::git_status(&root)["files"].as_array().unwrap().iter().any(|f| f["path"] == "caf\u{e9}.txt"));
        git(&["add", "a"]);
        git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a"]);
        git(&["mv", "a", "b"]);
        assert!(super::git_unstage(&root, &[serde_json::json!("b")]).is_null());
        assert_eq!(git(&["diff", "--cached", "--name-only"]), "");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_corrupt_list_is_moved_aside_not_overwritten() {
        let data = temp_dir("core-corrupt");
        fs::write(data.join("projects.json"), "[{").unwrap();
        assert!(super::load_projects(&data).is_empty());
        assert!(fs::read_dir(&data).unwrap().any(|e| e.unwrap().file_name().to_string_lossy().starts_with("projects.json.corrupt-")));
        let _ = fs::remove_dir_all(data);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_to_write_through_a_broken_symlink() {
        use std::os::unix::fs::symlink;
        let root = temp_dir("core-symlink");
        symlink(root.join("missing-target"), root.join("link")).unwrap();
        assert!(super::safe_new_path(&root, "link/file.txt").is_err());
        let _ = fs::remove_file(root.join("link"));
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn safe_write_does_not_follow_a_replaced_symlink() {
        use std::os::unix::fs::symlink;
        let root = temp_dir("core-write-symlink");
        let outside = root.parent().unwrap().join("core-write-outside.txt");
        fs::write(&outside, "keep").unwrap();
        symlink(&outside, root.join("link.txt")).unwrap();
        assert!(super::write_file(&root.join("link.txt"), b"overwrite").is_err());
        assert_eq!(fs::read_to_string(&outside).unwrap(), "keep");
        let _ = fs::remove_file(root.join("link.txt"));
        let _ = fs::remove_file(outside);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn refuses_to_browse_a_path_outside_the_project() {
        let data = temp_dir("core-browse-path");
        let project = data.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(data.join("outside.html"), "<html />").unwrap();
        fs::write(
            data.join("projects.json"),
            format!(
                r#"[{{"id":"p","path":{}}}]"#,
                serde_json::to_string(&project).unwrap()
            ),
        )
        .unwrap();
        let result = super::call(
            &data,
            "fs:browse",
            &[serde_json::json!("p"), serde_json::json!("../outside.html")],
        )
        .unwrap()
        .unwrap_err();
        assert!(result.contains("doesn't exist yet"));
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn lists_files_from_the_saved_project() {
        let data = temp_dir("core-list");
        let project = data.join("project");
        fs::create_dir_all(project.join("src")).unwrap();
        fs::write(project.join("main.ts"), "export {};").unwrap();
        fs::write(
            data.join("projects.json"),
            format!(
                r#"[{{"id":"p","path":{}}}]"#,
                serde_json::to_string(&project).unwrap()
            ),
        )
        .unwrap();
        let result = super::call(&data, "fs:list", &[serde_json::json!("p")])
            .unwrap()
            .unwrap();
        assert_eq!(result.as_array().unwrap().len(), 2);
        // opened through a symlink: paths keep the link, a link to a folder is a folder
        #[cfg(unix)]
        {
            let link = data.join("link");
            std::os::unix::fs::symlink(&project, &link).unwrap();
            std::os::unix::fs::symlink("src", project.join("src2")).unwrap();
            fs::write(data.join("projects.json"), format!(r#"[{{"id":"p","path":{}}}]"#, serde_json::to_string(&link).unwrap())).unwrap();
            let result = super::call(&data, "fs:list", &[serde_json::json!("p")]).unwrap().unwrap();
            let src2 = result.as_array().unwrap().iter().find(|e| e["name"] == "src2").unwrap();
            assert_eq!(src2["dir"], true);
            assert_eq!(src2["path"], super::slash(&link.join("src2")));
        }
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn creates_nested_files_and_round_trips_workspace_state() {
        let data = temp_dir("core-write");
        let project = data.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(
            data.join("projects.json"),
            format!(
                r#"[{{"id":"p","path":{}}}]"#,
                serde_json::to_string(&project).unwrap()
            ),
        )
        .unwrap();
        super::call(
            &data,
            "fs:create",
            &[
                serde_json::json!("p"),
                serde_json::json!("nested/file.txt"),
                serde_json::json!(false),
            ],
        )
        .unwrap()
        .unwrap();
        assert!(project.join("nested/file.txt").is_file());
        super::call(
            &data,
            "ws:set",
            &[serde_json::json!("p"), serde_json::json!({ "tabs": 2 })],
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            super::call(&data, "ws:get", &[serde_json::json!("p")])
                .unwrap()
                .unwrap()["tabs"],
            2
        );
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn copies_files_and_folders_without_overwriting_or_nesting() {
        let data = temp_dir("core-copy");
        let project = data.join("project");
        fs::create_dir_all(project.join("dir/sub")).unwrap();
        fs::write(project.join("dir/a.txt"), "a").unwrap();
        fs::write(project.join("dir/sub/b.txt"), "b").unwrap();
        fs::write(
            data.join("projects.json"),
            format!(
                r#"[{{"id":"p","path":{}}}]"#,
                serde_json::to_string(&project).unwrap()
            ),
        )
        .unwrap();
        let copy = |from: &str, to: &str| {
            super::call(
                &data,
                "fs:copy",
                &[
                    serde_json::json!("p"),
                    serde_json::json!(project.join(from)),
                    serde_json::json!(project.join(to)),
                ],
            )
            .unwrap()
        };
        copy("dir/a.txt", "a copy.txt").unwrap();
        assert_eq!(fs::read_to_string(project.join("a copy.txt")).unwrap(), "a");
        copy("dir", "dir copy").unwrap();
        assert_eq!(fs::read_to_string(project.join("dir copy/sub/b.txt")).unwrap(), "b");
        assert!(copy("dir/sub/b.txt", "a copy.txt").unwrap_err().contains("already exists"));
        assert_eq!(fs::read_to_string(project.join("a copy.txt")).unwrap(), "a");
        assert!(copy("dir", "dir/sub/dir").unwrap_err().contains("inside itself"));
        assert!(!project.join("dir/sub/dir").exists());
        assert!(copy("dir/a.txt", "../outside.txt").is_err());
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn searches_without_rg_like_rg() {
        use serde_json::{json, Value};
        let root = temp_dir("core-scan").join("project");
        fs::create_dir_all(root.join("src/deep")).unwrap();
        fs::create_dir_all(root.join(".github")).unwrap();
        fs::write(root.join("src/deep/a.ts"), "let Foo = foo // foo\n").unwrap();
        fs::write(root.join("src/a.test.ts"), "foo\n").unwrap();
        fs::write(root.join(".github/ci.yml"), "foo: 1\n").unwrap();
        fs::write(root.join("bin.dat"), b"foo\0").unwrap();
        let paths = |q: &str, o: Value| {
            let hits = super::scan_search(&root, q, &o, &mut |_| {}).unwrap();
            let mut v: Vec<String> = hits.as_array().unwrap().iter().map(|h| format!("{}:{}", h["path"].as_str().unwrap(), h["col"])).collect();
            v.sort();
            v
        };
        assert_eq!(paths("foo", json!({})), [".github/ci.yml:1", "src/a.test.ts:1", "src/deep/a.ts:11", "src/deep/a.ts:18", "src/deep/a.ts:5"]);
        assert_eq!(paths("Foo", json!({ "caseSensitive": true })), ["src/deep/a.ts:5"]);
        assert_eq!(paths("Foo", json!({})).len(), 5); // case-insensitive by default, capitals or not
        assert_eq!(paths("foo", json!({ "include": "src", "exclude": "**/*.test.ts" })).len(), 3);
        assert_eq!(paths("foo", json!({ "include": "*.yml" })), [".github/ci.yml:1"]);
        assert!(super::scan_search(&root, "(", &json!({ "regex": true }), &mut |_| {}).is_err());
    }

    #[test]
    fn searches_and_replaces_editor_files_without_the_sidecar() {
        let data = temp_dir("core-search");
        let project = data.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("main.ts"), "Hello hello\nother\n").unwrap();
        fs::write(
            data.join("projects.json"),
            format!(
                r#"[{{"id":"p","path":{}}}]"#,
                serde_json::to_string(&project).unwrap()
            ),
        )
        .unwrap();
        let hits = super::call(
            &data,
            "fs:search",
            &[
                serde_json::json!("p"),
                serde_json::json!("hello"),
                serde_json::json!({}),
            ],
        )
        .unwrap()
        .unwrap();
        assert_eq!(hits.as_array().unwrap().len(), 2);
        assert_eq!(hits[0]["path"], "main.ts");
        let replaced = super::call(
            &data,
            "fs:replace",
            &[
                serde_json::json!("p"),
                serde_json::json!(["main.ts"]),
                serde_json::json!("hello"),
                serde_json::json!("bye"),
                serde_json::json!({}),
            ],
        )
        .unwrap()
        .unwrap();
        assert_eq!(replaced, 2);
        assert_eq!(
            fs::read_to_string(project.join("main.ts")).unwrap(),
            "bye bye\nother\n"
        );
        super::call(
            &data,
            "fs:replace",
            &[
                serde_json::json!("p"),
                serde_json::json!(["main.ts"]),
                serde_json::json!("bye"),
                serde_json::json!("$1"),
                serde_json::json!({}),
            ],
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            fs::read_to_string(project.join("main.ts")).unwrap(),
            "$1 $1\nother\n"
        );
        fs::write(project.join("lines.ts"), "a;\nb;\n").unwrap();
        let anchored = super::call(
            &data,
            "fs:replace",
            &[
                serde_json::json!("p"),
                serde_json::json!(["lines.ts"]),
                serde_json::json!("^(\\w);$"),
                serde_json::json!("$1!"),
                serde_json::json!({ "regex": true }),
            ],
        )
        .unwrap()
        .unwrap();
        assert_eq!(anchored, 2);
        assert_eq!(fs::read_to_string(project.join("lines.ts")).unwrap(), "a!\nb!\n");
        let read = super::call(
            &data,
            "fsp:read",
            &[serde_json::json!(project.join("main.ts"))],
        )
        .unwrap()
        .unwrap();
        assert!(read["value"]["$bytes"].as_str().is_some());
        super::call(
            &data,
            "fsp:write",
            &[
                serde_json::json!(project.join("wire.txt")),
                serde_json::json!({ "$bytes": "b2s=" }),
            ],
        )
        .unwrap()
        .unwrap();
        assert_eq!(fs::read_to_string(project.join("wire.txt")).unwrap(), "ok");
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn reads_and_writes_account_skills_without_the_sidecar() {
        let data = temp_dir("core-skills");
        let home = data.join("account");
        fs::create_dir_all(home.join("skills/demo")).unwrap();
        fs::write(
            home.join("skills/demo/SKILL.md"),
            "---\ndescription: \"Demo\"\n---\nbody",
        )
        .unwrap();
        fs::write(
            data.join("accounts.json"),
            format!(
                r#"[{{"id":"claude-test","provider":"claude","configDir":{}}}]"#,
                serde_json::to_string(&home).unwrap()
            ),
        )
        .unwrap();
        let list = super::call(&data, "skills:list", &[serde_json::json!("claude-test")])
            .unwrap()
            .unwrap();
        assert_eq!(list[0]["description"], "Demo");
        assert_eq!(
            super::call(
                &data,
                "skills:read",
                &[serde_json::json!("claude-test"), serde_json::json!("demo")]
            )
            .unwrap()
            .unwrap(),
            "---\ndescription: \"Demo\"\n---\nbody"
        );
        super::call(
            &data,
            "skills:write",
            &[
                serde_json::json!("claude-test"),
                serde_json::json!("demo"),
                serde_json::json!("updated"),
            ],
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            fs::read_to_string(home.join("skills/demo/SKILL.md")).unwrap(),
            "updated"
        );
        super::call(
            &data,
            "skills:trash",
            &[serde_json::json!("claude-test"), serde_json::json!("demo")],
        )
        .unwrap()
        .unwrap();
        assert!(!home.join("skills/demo").exists());
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn a_shared_skill_unpacks_with_its_assets_and_stays_inside_its_folder() {
        let data = temp_dir("core-skill-share");
        let (claude, codex) = (data.join("claude"), data.join("codex"));
        fs::create_dir_all(claude.join("skills/demo/assets/.git")).unwrap();
        fs::write(claude.join("skills/demo/SKILL.md"), "---\ndescription: Demo\n---").unwrap();
        fs::write(claude.join("skills/demo/assets/logo.png"), [0u8, 159, 146, 150]).unwrap();
        fs::write(claude.join("skills/demo/assets/.git/HEAD"), "x").unwrap();
        fs::write(
            data.join("accounts.json"),
            format!(
                r#"[{{"id":"claude-a","provider":"claude","configDir":{}}},{{"id":"codex-b","provider":"codex","configDir":{}}}]"#,
                serde_json::to_string(&claude).unwrap(),
                serde_json::to_string(&codex).unwrap()
            ),
        )
        .unwrap();
        let tg = super::skill_pack(&data, "claude-a", "demo").unwrap();
        assert_eq!(tg["provider"], "claude");
        assert!(tg["files"].get("assets/.git/HEAD").is_none());
        let text = tg.to_string();
        super::skill_import(&data, "codex-b", &text, "demo", false).unwrap();
        assert_eq!(fs::read(codex.join("skills/demo/assets/logo.png")).unwrap(), [0u8, 159, 146, 150]);
        assert!(super::skill_import(&data, "codex-b", &text, "demo", false).is_err());
        super::skill_import(&data, "codex-b", &text, "demo", true).unwrap();
        let mut named = tg.clone();
        named["files"]["SKILL.md"] = serde_json::json!("LS0tCm5hbWU6IGRlbW8KZGVzY3JpcHRpb246IERlbW8KLS0tCm5hbWU6IGJvZHk=");
        super::skill_import(&data, "codex-b", &named.to_string(), "demo-2", false).unwrap();
        assert_eq!(
            fs::read_to_string(codex.join("skills/demo-2/SKILL.md")).unwrap(),
            "---\nname: demo-2\ndescription: Demo\n---\nname: body"
        );
        let mut evil = tg.clone();
        evil["files"]["../../escape.md"] = serde_json::json!("eA==");
        assert!(super::skill_import(&data, "codex-b", &evil.to_string(), "evil", false).is_err());
        assert!(!codex.join("skills/evil").exists() && !data.join("escape.md").exists());
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn mutates_projects_and_accounts_in_process() {
        let data = temp_dir("core-state");
        let parent = data.join("projects");
        fs::create_dir_all(&parent).unwrap();
        let project = super::call(
            &data,
            "projects:create",
            &[serde_json::json!(parent), serde_json::json!("demo")],
        )
        .unwrap()
        .unwrap();
        let id = project["id"].as_str().unwrap().to_string();
        super::call(
            &data,
            "projects:rename",
            &[serde_json::json!(id), serde_json::json!("Renamed")],
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            super::call(&data, "projects:list", &[]).unwrap().unwrap()[0]["name"],
            "Renamed"
        );
        fs::write(
            data.join("accounts.json"),
            r#"[{"id":"codex-a","provider":"codex","label":"old"}]"#,
        )
        .unwrap();
        super::call(
            &data,
            "accounts:rename",
            &[serde_json::json!("codex-a"), serde_json::json!("new")],
        )
        .unwrap()
        .unwrap();
        assert_eq!(super::load_accounts(&data)[0]["label"], "new");
        super::call(&data, "accounts:color", &[serde_json::json!("codex-a"), serde_json::json!("#12ab34")])
            .unwrap()
            .unwrap();
        assert_eq!(super::load_accounts(&data)[0]["color"], "#12ab34");
        assert!(super::call(&data, "accounts:color", &[serde_json::json!("codex-a"), serde_json::json!("red")])
            .unwrap()
            .is_err());
        super::call(&data, "accounts:color", &[serde_json::json!("codex-a"), serde_json::json!("")])
            .unwrap()
            .unwrap();
        assert!(super::load_accounts(&data)[0].get("color").is_none());
        super::call(&data, "accounts:remove", &[serde_json::json!("codex-a")])
            .unwrap()
            .unwrap();
        assert!(super::load_accounts(&data).is_empty());
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn opens_closes_projects_and_validates_preferences_in_process() {
        let data = temp_dir("core-projects");
        let project = data.join("project");
        fs::create_dir_all(&project).unwrap();
        let opened = super::open_project(&data, project.to_str().unwrap()).unwrap();
        let id = opened["id"].as_str().unwrap().to_string();
        assert_eq!(
            super::call(&data, "projects:startDir", &[])
                .unwrap()
                .unwrap()
                .as_str(),
            Some(super::slash(&fs::canonicalize(&data).unwrap()).as_str())
        );
        super::call(&data, "projects:close", &[serde_json::json!(id)])
            .unwrap()
            .unwrap();
        assert!(super::call(&data, "projects:list", &[])
            .unwrap()
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty());
        super::call(
            &data,
            "prefs:set",
            &[serde_json::json!({ "awake": true, "console": false, "portSuggest": false, "autocomplete": false, "taskBadge": false, "hidden": ["tasks"], "lang": "pt-BR", "shortcuts": { "more": "⇧⌘U", "less": "" } })],
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            super::call(&data, "prefs:get", &[]).unwrap().unwrap()["lang"],
            "pt-BR"
        );
        assert_eq!(super::call(&data, "prefs:get", &[]).unwrap().unwrap()["shortcuts"], serde_json::json!({ "more": "⇧⌘U", "less": "" }));
        assert_eq!(super::call(&data, "prefs:get", &[]).unwrap().unwrap()["console"], false);
        assert_eq!(super::call(&data, "prefs:get", &[]).unwrap().unwrap()["portSuggest"], false);
        assert_eq!(super::call(&data, "prefs:get", &[]).unwrap().unwrap()["autocomplete"], false);
        assert!(super::call(
            &data,
            "prefs:set",
            &[serde_json::json!({ "unknown": true })]
        )
        .unwrap()
        .is_err());
        assert_eq!(
            super::take_files(&data, &[project.join("file.txt").display().to_string()])
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn stores_chat_artifacts_in_the_project_without_the_sidecar() {
        let data = temp_dir("core-artifacts");
        let project = data.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(
            data.join("projects.json"),
            format!(
                r#"[{{"id":"p","path":{}}}]"#,
                serde_json::to_string(&project).unwrap()
            ),
        )
        .unwrap();
        let image = super::call(
            &data,
            "chats:image",
            &[
                serde_json::json!("p"),
                serde_json::json!([1, 2, 3]),
                serde_json::json!("png"),
            ],
        )
        .unwrap()
        .unwrap();
        let image = image.as_str().unwrap();
        assert_eq!(
            fs::read(
                project
                    .join(".those-guys/pastes")
                    .join(image.split_once('/').unwrap().1)
            )
            .unwrap(),
            [1, 2, 3]
        );
        assert_eq!(
            super::asset_path(&data, "img", image),
            Some(
                project
                    .join(".those-guys/pastes")
                    .join(image.split_once('/').unwrap().1)
            )
        );
        fs::create_dir_all(data.join("images")).unwrap();
        fs::write(data.join("images/legacy.png"), [4, 5]).unwrap();
        assert_eq!(
            super::asset_path(&data, "img", "legacy.png"),
            Some(data.join("images/legacy.png"))
        );
        // a meeting's audio by its exact names only
        assert!(super::asset_path(&data, "meet", "2026-01-01-1000-x/audio.m4a").is_some());
        assert!(super::asset_path(&data, "meet", "2026-01-01-1000-x/audio-2.m4a").is_some());
        for no in ["notes.m4a", "audio-.m4a", "audio-x.m4a", "../audio.m4a", "audio.m4a/x", "meeting.json"] {
            assert!(super::asset_path(&data, "meet", &format!("2026-01-01-1000-x/{no}")).is_none(), "{no}");
        }
        let file = super::call(
            &data,
            "chats:file",
            &[
                serde_json::json!("p"),
                serde_json::json!("dropped.txt"),
                serde_json::json!([4, 5]),
            ],
        )
        .unwrap()
        .unwrap();
        let file = file.as_str().unwrap();
        assert!(file.starts_with(".those-guys/pastes/") && file.ends_with("/dropped.txt"));
        assert_eq!(fs::read(project.join(file)).unwrap(), [4, 5]);
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn out_lists_artifacts_without_an_agents_packages() {
        let out = temp_dir("core-out");
        for dir in ["task", "video/node_modules/gsap", "py/myenv/lib", "py/env/lib"] {
            fs::create_dir_all(out.join(dir)).unwrap();
        }
        for file in [
            "task/a.png",
            "video/node_modules/gsap/index.js",
            "py/myenv/pyvenv.cfg",
            "py/myenv/lib/x.py",
            "py/env/lib/y.py",
            "py/numpy-2.0-cp312-macosx.whl",
        ] {
            fs::write(out.join(file), "x").unwrap();
        }
        let mut files = Vec::new();
        super::walk_out(&out, "", &mut files);
        let names: Vec<_> = files.iter().map(|f| f["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["task/a.png"]);
        let _ = fs::remove_dir_all(out);
    }

    #[test]
    fn prefs_set_takes_the_meeting_summary_settings() {
        let data = temp_dir("prefs-summary");
        let ok = serde_json::json!({ "autoSummary": true, "summaryModel": { "accountId": "a1", "model": "m", "effort": "high" }, "summaryDelay": 30, "summaryMin": 2, "summarySkip": ["Personal"] });
        assert!(super::set_prefs(&data, &ok).is_ok());
        assert!(super::set_prefs(&data, &serde_json::json!({ "summaryModel": { "model": "m" } })).is_err());
        assert!(super::set_prefs(&data, &serde_json::json!({ "summaryDelay": -1 })).is_err());
        let _ = fs::remove_dir_all(data);
    }

    #[test]
    fn repro_2_prefs_set_takes_the_sidebar_hidden_sections() {
        let data = temp_dir("prefs-hidden");
        // Settings' Sidebar card sends this (Onboarding.tsx setPref({ hidden })); shared/api.ts PrefsPatchSchema allows it
        let patch = serde_json::json!({ "hidden": ["review", "meetings"] });
        assert!(super::set_prefs(&data, &patch).is_ok());
        let saved: serde_json::Value = serde_json::from_str(&fs::read_to_string(data.join("prefs.json")).unwrap()).unwrap();
        assert_eq!(saved["hidden"], patch["hidden"]);
        let _ = fs::remove_dir_all(data);
    }
}

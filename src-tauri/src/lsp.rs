//! Language-server processes and their JSON-RPC byte relay.

use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
};
use tauri::{Emitter, Manager};

struct Running {
    stopped: AtomicBool,
    /// the child lock is only for kill/wait, never held across a write
    child: Mutex<Child>,
    /// framed messages for the writer thread, in send order
    stdin: mpsc::Sender<Vec<u8>>,
}

#[derive(Clone, Default)]
pub struct Servers(Arc<Mutex<HashMap<String, Arc<Running>>>>);

/// A language server: the languages it serves, how to run it, how to install it.
pub struct Spec {
    pub id: &'static str,
    pub languages: &'static [&'static str],
    /// the first one found runs
    pub programs: &'static [&'static str],
    pub args: &'static [&'static str],
    /// a shell command the user can run from the Code panel; never run on its own
    pub install: &'static str,
    /// files of which one must be at the project root (empty: any project)
    pub markers: &'static [&'static str],
}

const JS: &[&str] = &[
    "typescript",
    "typescriptreact",
    "javascript",
    "javascriptreact",
];
const XCODE: &str = "xcode-select --install";
const EXTRACTED: &str = "npm i -g vscode-langservers-extracted";

const fn spec(
    id: &'static str,
    languages: &'static [&'static str],
    programs: &'static [&'static str],
    args: &'static [&'static str],
    install: &'static str,
) -> Spec {
    Spec {
        id,
        languages,
        programs,
        args,
        install,
        markers: &[],
    }
}

pub const SERVERS: &[Spec] = &[
    // the bundled tsc: see command()
    spec("typescript", JS, &["tsc"], &["--lsp", "--stdio"], ""),
    Spec {
        markers: &[
            "eslint.config.js",
            "eslint.config.mjs",
            "eslint.config.cjs",
            "eslint.config.ts",
            "eslint.config.mts",
            "eslint.config.cts",
            ".eslintrc",
            ".eslintrc.js",
            ".eslintrc.cjs",
            ".eslintrc.json",
            ".eslintrc.yml",
            ".eslintrc.yaml",
        ],
        ..spec(
            "eslint",
            JS,
            &["vscode-eslint-language-server"],
            &["--stdio"],
            EXTRACTED,
        )
    },
    spec(
        "python",
        &["python"],
        // ty takes `server` instead: see command()
        &["ty", "pyright-langserver", "basedpyright-langserver"],
        &["--stdio"],
        "uv tool install ty",
    ),
    spec(
        "go",
        &["go"],
        &["gopls"],
        &[],
        "go install golang.org/x/tools/gopls@latest",
    ),
    spec(
        "rust",
        &["rust"],
        &["rust-analyzer"],
        &[],
        "rustup component add rust-analyzer",
    ),
    // terraform-ls doesn't take plain HCL or Terragrunt files
    spec(
        "terraform",
        &["terraform", "terraform-vars"],
        &["terraform-ls"],
        &["serve"],
        "brew install hashicorp/tap/terraform-ls",
    ),
    spec(
        "yaml",
        &["yaml"],
        &["yaml-language-server"],
        &["--stdio"],
        "npm i -g yaml-language-server",
    ),
    spec(
        "bash",
        &["shellscript"],
        &["bash-language-server"],
        &["start"],
        "npm i -g bash-language-server",
    ),
    spec(
        "docker",
        &["dockerfile"],
        &["docker-langserver"],
        &["--stdio"],
        "npm i -g dockerfile-language-server-nodejs",
    ),
    spec(
        "json",
        &["json", "jsonc"],
        &["vscode-json-language-server"],
        &["--stdio"],
        EXTRACTED,
    ),
    spec(
        "css",
        &["css", "scss", "less"],
        &["vscode-css-language-server"],
        &["--stdio"],
        EXTRACTED,
    ),
    spec(
        "html",
        &["html"],
        &["vscode-html-language-server"],
        &["--stdio"],
        EXTRACTED,
    ),
    spec(
        "lua",
        &["lua"],
        &["lua-language-server"],
        &[],
        "brew install lua-language-server",
    ),
    spec(
        "clangd",
        &["c", "cpp", "objective-c", "objective-cpp"],
        &["clangd"],
        &[],
        XCODE,
    ),
    spec(
        "ruby",
        &["ruby"],
        &["ruby-lsp"],
        &[],
        "gem install ruby-lsp",
    ),
    spec("swift", &["swift"], &["sourcekit-lsp"], &[], XCODE),
    spec("java", &["java"], &["jdtls"], &[], "brew install jdtls"),
    spec(
        "toml",
        &["toml"],
        &["taplo"],
        &["lsp", "stdio"],
        "brew install taplo",
    ),
    spec(
        "markdown",
        &["markdown"],
        &["marksman"],
        &["server"],
        "brew install marksman",
    ),
];

/// Whether a server just reads the files: the only ones for a project that isn't trusted (core::trusted), since the others
/// run its code (rust-analyzer build.rs, ruby-lsp the Gemfile, ...). The same list is in backend/lsp.ts.
pub fn reads_only(server_id: &str) -> bool {
    ["typescript", "json", "css", "html", "yaml", "docker", "toml", "markdown"].contains(&server_id)
}

/// The servers for a language in a project (`root` None: one whose root can't be read here).
pub fn servers_for(language: &str, root: Option<&Path>) -> Vec<&'static Spec> {
    SERVERS
        .iter()
        .filter(|s| s.languages.contains(&language))
        .filter(|s| {
            s.markers.is_empty()
                || root.is_some_and(|r| s.markers.iter().any(|m| r.join(m).is_file()))
        })
        .collect()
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
            let mut command = crate::command("cmd.exe");
            command.arg("/C").arg(&program).args(&args);
            command
        } else {
            let mut command = crate::command(&program);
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
        let (Some(mut stdout), Some(stdin)) = (child.stdout.take(), child.stdin.take()) else {
            let _ = child.kill();
            return Some(false);
        };
        if let Some(mut stderr) = child.stderr.take() {
            thread::spawn(move || {
                let mut sink = [0u8; 4096];
                while stderr.read(&mut sink).ok().is_some_and(|n| n > 0) {}
            });
        }
        // a server that stops reading blocks only this thread; it ends when the channel closes or a write fails
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        thread::spawn(move || write_messages(stdin, rx));
        let running = Arc::new(Running {
            stopped: AtomicBool::new(false),
            child: Mutex::new(child),
            stdin: tx,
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
        frame(message).is_some_and(|bytes| running.stdin.send(bytes).is_ok())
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
    let spec = SERVERS.iter().find(|s| s.id == server_id)?;
    let args = spec.args.iter().map(|a| a.to_string()).collect();
    if server_id == "typescript" {
        let exe = if cfg!(windows) { "tsc.exe" } else { "tsc" };
        let packaged = app
            .path()
            .resource_dir()
            .ok()
            .map(|dir| dir.join("tsc").join(exe))
            .filter(|path| path.is_file());
        return Some((packaged.or_else(|| which(exe))?, args));
    }
    let (program, name) = spec.programs.iter().find_map(|p| which(p).map(|b| (b, *p)))?;
    Some((program, if name == "ty" { vec!["server".into()] } else { args }))
}

/// A program on the login PATH, or where Homebrew, cargo, go and npm put them.
pub(crate) fn which(program: &str) -> Option<PathBuf> {
    if cfg!(windows) {
        let mut probe = crate::command("where");
        probe.arg(program);
        if let Some(path) = crate::pty::login_path() {
            probe.env("PATH", path);
        }
        let output = probe.output().ok()?;
        return String::from_utf8_lossy(&output.stdout)
            .lines()
            .next()
            .map(PathBuf::from)
            .filter(|path| output.status.success() && !path.as_os_str().is_empty());
    }
    let home = dirs::home_dir().unwrap_or_default();
    // a Finder launch only has launchd's bare PATH
    let path = crate::pty::login_path()
        .map(String::from)
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_default();
    std::env::split_paths(&path)
        .chain(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from))
        .chain(
            [
                ".cargo/bin",
                "go/bin",
                ".npm-global/bin",
                ".bun/bin",
                ".local/bin",
            ]
            .map(|d| home.join(d)),
        )
        .map(|dir| dir.join(program))
        .find(|path| path.is_file())
}

/// A message with its Content-Length header, as it goes on the wire.
fn frame(message: &Value) -> Option<Vec<u8>> {
    let body = serde_json::to_vec(message).ok()?;
    let mut bytes = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
    bytes.extend_from_slice(&body);
    Some(bytes)
}

fn write_messages(mut stdin: impl Write, rx: mpsc::Receiver<Vec<u8>>) {
    for bytes in rx {
        if stdin.write_all(&bytes).and_then(|_| stdin.flush()).is_err() {
            return;
        }
    }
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
    use super::servers_for;

    #[test]
    fn writes_framed_messages_in_order() {
        let (tx, rx) = std::sync::mpsc::channel();
        for id in [1, 2] {
            tx.send(super::frame(&serde_json::json!({ "id": id })).unwrap())
                .unwrap();
        }
        drop(tx);
        let mut out = Vec::new();
        super::write_messages(&mut out, rx);
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "Content-Length: 8\r\n\r\n{\"id\":1}Content-Length: 8\r\n\r\n{\"id\":2}"
        );
    }

    fn ids(language: &str, root: Option<&std::path::Path>) -> Vec<&'static str> {
        servers_for(language, root).iter().map(|s| s.id).collect()
    }

    #[test]
    fn maps_languages_to_servers() {
        assert_eq!(ids("typescriptreact", None), ["typescript"]);
        assert_eq!(ids("python", None), ["python"]);
        assert_eq!(ids("terraform", None), ["terraform"]);
        assert_eq!(ids("terraform-vars", None), ["terraform"]);
        assert!(ids("terragrunt", None).is_empty());
        assert!(ids("hcl", None).is_empty());
        assert_eq!(ids("scss", None), ["css"]);
        assert_eq!(ids("objective-c", None), ["clangd"]);
        assert_eq!(ids("toml", None), ["toml"]);
        assert!(ids("plaintext", None).is_empty());
        for s in super::SERVERS {
            assert!(
                !s.programs.is_empty() && !s.languages.is_empty(),
                "{}",
                s.id
            );
            assert!(
                s.id == "typescript" || !s.install.is_empty(),
                "{} has no install command",
                s.id
            );
        }
    }

    #[test]
    fn servers_that_run_the_projects_code_need_trust() {
        assert!(!["rust", "ruby", "eslint", "python", "go", "java"].into_iter().any(super::reads_only));
        assert_eq!(super::SERVERS.iter().filter(|s| super::reads_only(s.id)).count(), 8);
    }

    #[test]
    fn eslint_joins_only_with_a_config() {
        let root = std::env::temp_dir().join(format!("tg-lsp-test-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        assert_eq!(ids("javascript", Some(&root)), ["typescript"]);
        std::fs::write(root.join("eslint.config.mjs"), "").unwrap();
        assert_eq!(ids("javascript", Some(&root)), ["typescript", "eslint"]);
        let _ = std::fs::remove_dir_all(&root);
    }
}

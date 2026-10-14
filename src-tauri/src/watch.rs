//! Small project watcher for the editor. It reports the same absolute paths as the old fs.watch bridge.

use serde_json::json;
use std::{
    collections::{HashMap, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime},
};
use tauri::Emitter;

/// Folders a tool generates: nothing in them is the person's to edit, and a build rewrites thousands of files in them.
const IGNORED: [&str; 17] = [
    ".git", "node_modules", "out", "dist", ".next", "target", ".venv", "venv", "__pycache__", ".turbo", ".cache", "coverage", ".gradle", "Pods", "DerivedData", ".svelte-kit", ".nuxt",
];
/// The shortest wait between two looks at the project.
const POLL: Duration = Duration::from_millis(250);
/// The longest: a project too big to look at every `POLL` is looked at less often, never back to back.
const MAX_POLL: Duration = Duration::from_secs(5);
/// Paths in one `fs:changed`. The page does work for each path it is told about (and a build can touch tens of thousands),
/// so past this the rest are reported as the folders they are in.
const MAX_PATHS: usize = 2_000;

#[derive(Clone, PartialEq, Eq)]
struct Stamp {
    modified: Option<SystemTime>,
    len: u64,
    directory: bool,
}

#[derive(Default)]
pub struct Watchers(Mutex<HashMap<String, Arc<AtomicBool>>>);

impl Watchers {
    pub fn start(&self, app: &tauri::AppHandle, label: String, project_id: String, root: PathBuf) {
        let mut active = self.0.lock().unwrap();
        if active.contains_key(&project_id) {
            return;
        }
        let stop = Arc::new(AtomicBool::new(false));
        active.insert(project_id.clone(), Arc::clone(&stop));
        drop(active);

        let app = app.clone();
        thread::spawn(move || {
            let mut previous = snapshot(&root);
            let mut pause = POLL;
            while !stop.load(Ordering::Relaxed) {
                thread::sleep(pause);
                let began = Instant::now();
                let current = snapshot(&root);
                // looking takes a core for as long as it lasts: wait at least three times that before the next look
                pause = POLL.max(began.elapsed() * 3).min(MAX_POLL);
                let mut changed = previous
                    .iter()
                    .filter(|(path, old)| current.get(*path) != Some(*old))
                    .map(|(path, _)| path.clone())
                    .collect::<Vec<_>>();
                changed.extend(
                    current
                        .keys()
                        .filter(|path| !previous.contains_key(*path))
                        .cloned(),
                );
                if !changed.is_empty() {
                    changed.sort();
                    changed.dedup();
                    let changed = cap(changed);
                    let _ = app.emit_to(
                        &label,
                        "tg:event",
                        json!(["fs:changed", { "projectId": project_id, "paths": changed }]),
                    );
                }
                previous = current;
            }
        });
    }

    pub fn stop(&self, project_id: &str) {
        if let Some(stop) = self.0.lock().unwrap().remove(project_id) {
            stop.store(true, Ordering::Relaxed);
        }
    }
}

/// At most `MAX_PATHS` paths: the first ones as they are, the rest as the folders they are in.
fn cap(mut changed: Vec<String>) -> Vec<String> {
    if changed.len() <= MAX_PATHS {
        return changed;
    }
    let rest = changed.split_off(MAX_PATHS);
    let mut folders: Vec<String> = rest.iter().filter_map(|path| Path::new(path).parent()).map(|folder| folder.display().to_string()).collect();
    folders.sort();
    folders.dedup();
    folders.truncate(MAX_PATHS);
    changed.extend(folders);
    changed
}

fn snapshot(root: &Path) -> HashMap<String, Stamp> {
    let mut out = HashMap::new();
    let mut dirs = VecDeque::from([root.to_path_buf()]);
    while let Some(dir) = dirs.pop_front() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if IGNORED.contains(&name.as_str()) || name == ".DS_Store" {
                continue;
            }
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            let metadata = entry.metadata().ok();
            out.insert(
                path.display().to_string(),
                Stamp {
                    modified: metadata
                        .as_ref()
                        .and_then(|metadata| metadata.modified().ok()),
                    len: metadata
                        .as_ref()
                        .map(|metadata| metadata.len())
                        .unwrap_or_default(),
                    directory: kind.is_dir(),
                },
            );
            if kind.is_dir() {
                dirs.push_back(path);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{cap, snapshot, MAX_PATHS};
    use std::fs;

    #[test]
    fn a_burst_of_changes_is_reported_in_bounded_size() {
        let few: Vec<String> = (0..10).map(|n| format!("/p/a/{n}.rs")).collect();
        assert_eq!(cap(few.clone()), few);
        let many: Vec<String> = (0..50_000).map(|n| format!("/p/d{}/{n}.o", n % 40)).collect();
        let capped = cap(many.clone());
        assert!(capped.len() <= 2 * MAX_PATHS);
        assert_eq!(capped[..MAX_PATHS], many[..MAX_PATHS]);
        assert!(capped[MAX_PATHS..].iter().all(|folder| folder.starts_with("/p/d") && !folder.ends_with(".o")));
    }

    #[test]
    fn ignores_generated_directories() {
        let root = std::env::temp_dir().join(format!("tg-watch-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::create_dir_all(root.join("target/debug")).unwrap();
        fs::write(root.join("src/main.ts"), "one").unwrap();
        fs::write(root.join("node_modules/ignored.js"), "two").unwrap();
        fs::write(root.join("target/debug/ignored.o"), "three").unwrap();
        let files = snapshot(&root);
        assert!(files.keys().any(|path| path.ends_with("src/main.ts")));
        assert!(!files.keys().any(|path| path.contains("node_modules") || path.contains("target")));
        let _ = fs::remove_dir_all(root);
    }
}

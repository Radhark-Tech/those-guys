//! Linters VS Code users get from extensions (tflint, shellcheck, ruff…), run on a saved file when installed.
//! Their findings go back to the Code tab, which shows them as markers.

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::{Output, Stdio},
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tokio::{process::Command, sync::watch};

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Diag {
    line: u32,
    col: u32,
    end_line: u32,
    end_col: u32,
    severity: &'static str,
    message: String,
    code: String,
    source: &'static str,
}

const TIMEOUT: Duration = Duration::from_secs(20);
const CAP: usize = 2 << 20; // output bytes read
const MAX: usize = 500; // diagnostics kept per tool
const EOL: u32 = 10_000; // to the end of the line: Monaco clamps it

/// The linters for a file, by its name (or a shell shebang).
fn linters_for(path: &Path) -> Vec<&'static str> {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let dir = path.parent().unwrap_or(Path::new(""));
    match ext.as_str() {
        "tf" => vec!["tflint"],
        "hcl"
            if name == "terragrunt.hcl"
                || name == "root.hcl"
                || (!name.starts_with('.') && dir.join("terragrunt.hcl").is_file()) =>
        {
            vec!["terragrunt"]
        }
        "sh" | "bash" | "ksh" => vec!["shellcheck"],
        "py" | "pyi" => vec!["ruff"],
        "yml" | "yaml" if dir.ends_with(".github/workflows") => vec!["yamllint", "actionlint"],
        "yml" | "yaml" => vec!["yamllint"],
        "md" | "markdown" => vec!["markdownlint"],
        _ if name == "Dockerfile"
            || name == "Containerfile"
            || name.starts_with("Dockerfile.")
            || ext == "dockerfile" =>
        {
            vec!["hadolint"]
        }
        "" if shebang_sh(path) => vec!["shellcheck"],
        _ => vec![],
    }
}

fn shebang_sh(path: &Path) -> bool {
    use std::io::Read;
    let mut head = [0u8; 128];
    let n = std::fs::File::open(path)
        .and_then(|mut f| f.read(&mut head))
        .unwrap_or(0);
    let head = String::from_utf8_lossy(&head[..n]);
    let line = head.lines().next().unwrap_or("");
    line.starts_with("#!")
        && line
            .split(|c: char| c == '/' || c.is_whitespace())
            .any(|w| matches!(w, "sh" | "bash" | "ksh" | "dash"))
}

async fn exec(exe: &Path, args: &[String], cwd: &Path) -> Result<Output, String> {
    let mut cmd = Command::new(exe);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // no console window
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    if let Some(path) = crate::pty::login_path() {
        cmd.env("PATH", path);
    }
    match tokio::time::timeout(TIMEOUT, cmd.output()).await {
        Ok(out) => out.map_err(|e| e.to_string()),
        Err(_) => Err(format!("timed out after {}s", TIMEOUT.as_secs())),
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(&bytes[..bytes.len().min(CAP)]).into_owned()
}

fn strings(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}

/// `hcl validate --json` on Terragrunt 0.7x+, `hclvalidate` before, `hclfmt --check` when neither has JSON.
// ponytail: probed once per app run; a Terragrunt upgrade shows after a restart
async fn terragrunt_mode(exe: &Path) -> &'static [&'static str] {
    static MODE: tokio::sync::OnceCell<&'static [&'static str]> =
        tokio::sync::OnceCell::const_new();
    MODE.get_or_init(|| async {
        let help = |a: &[&str]| {
            let args = strings(a);
            async move {
                exec(exe, &args, &std::env::temp_dir())
                    .await
                    .map(|o| text(&o.stdout) + &text(&o.stderr))
                    .unwrap_or_default()
            }
        };
        if help(&["hcl", "validate", "--help"])
            .await
            .contains("--json")
        {
            return &["hcl", "validate", "--json"][..];
        }
        let old = help(&["hclvalidate", "--help"]).await;
        if old.contains("--terragrunt-hclvalidate-json") {
            &["hclvalidate", "--terragrunt-hclvalidate-json"][..]
        } else if old.contains("--json") {
            &["hclvalidate", "--json"][..]
        } else if help(&["hclfmt", "--help"])
            .await
            .contains("--terragrunt-check")
        {
            &["hclfmt", "--terragrunt-check"][..]
        } else {
            &["hclfmt", "--check"][..]
        }
    })
    .await
}

/// One linter on one file. None: it isn't installed.
async fn run(tool: &'static str, file: &Path, root: &Path) -> Option<Result<Vec<Diag>, String>> {
    let exe = crate::lsp::which(if tool == "markdownlint" {
        "markdownlint-cli2"
    } else {
        tool
    })?;
    let dir = file.parent()?;
    let f = file.to_string_lossy();
    let name = file.file_name()?.to_string_lossy();
    let (args, cwd) = match tool {
        "tflint" => (
            strings(&["--format=json", &format!("--filter={name}")]),
            dir,
        ),
        "terragrunt" => (strings(terragrunt_mode(&exe).await), dir),
        "shellcheck" => (strings(&["-f", "json1", &f]), dir),
        "hadolint" => (strings(&["-f", "json", &f]), dir),
        "ruff" => (
            strings(&[
                "check",
                "--output-format=json",
                "--no-fix",
                "--no-cache", // no .ruff_cache left in the project
                "--force-exclude",
                &f,
            ]),
            root,
        ),
        "yamllint" => (strings(&["-f", "parsable", &f]), root),
        "actionlint" => (strings(&["-format", "{{json .}}", &f]), root),
        _ => (
            vec![file
                .strip_prefix(root)
                .unwrap_or(file)
                .to_string_lossy()
                .into()],
            root,
        ),
    };
    let out = match exec(&exe, &args, cwd).await {
        Ok(out) => out,
        Err(e) => return Some(Err(e)),
    };
    let stdout = text(&out.stdout);
    let mut d = match tool {
        "tflint" => tflint(&stdout, file),
        "terragrunt" if args.iter().any(|a| a.ends_with("json")) => terragrunt(&stdout, file),
        "terragrunt" if !out.status.success() => vec![d(
            "terragrunt",
            "info",
            (1, 1, 1, EOL),
            format!("Not formatted: terragrunt {}", args.join(" ")),
            String::new(),
        )],
        "shellcheck" => shellcheck(&stdout),
        "hadolint" => hadolint(&stdout),
        "ruff" => ruff(&stdout),
        "yamllint" => yamllint(&stdout),
        "actionlint" => actionlint(&stdout),
        "markdownlint" => markdownlint(&(stdout + &text(&out.stderr))),
        _ => vec![],
    };
    d.truncate(MAX);
    Some(Ok(d))
}

/// Linting a file again stops its last run.
static RUNS: LazyLock<Mutex<HashMap<PathBuf, watch::Sender<bool>>>> =
    LazyLock::new(Default::default);

/// `lint:run(projectId, path, off?)`: `{ ran: [{tool, n} | {tool, error}], items: Diag[] }`, null when a newer run took over.
/// None (the sidecar answers) for projects without a local root: PR checkouts, WSL.
pub async fn call(data_dir: &Path, args: &[Value]) -> Option<Result<Value, String>> {
    let root = crate::core::project_root(data_dir, args.first()?.as_str()?)?;
    // real paths: Terragrunt reports /private/tmp for /tmp
    let (root, file) = (
        root.canonicalize().unwrap_or(root),
        PathBuf::from(args.get(1)?.as_str()?),
    );
    let file = file.canonicalize().unwrap_or(file);
    // the app's own folder may be synced: a linter would run the config someone else put there
    let ours = dirs::home_dir().map(|home| home.join("those-guys"));
    let synced = args[0] == "files" && ours.is_some_and(|dir| file.starts_with(dir.canonicalize().unwrap_or(dir)));
    let trusted = args[0].as_str().is_some_and(|id| crate::core::trusted(data_dir, id));
    if !trusted || synced || !file.starts_with(&root) || !file.is_file() {
        return Some(Ok(json!({ "ran": [], "items": [] })));
    }
    let off: Vec<&str> = args
        .get(2)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let tools: Vec<_> = linters_for(&file)
        .into_iter()
        .filter(|t| !off.contains(t))
        .collect();
    let (tx, mut rx) = watch::channel(false);
    if let Some(old) = RUNS.lock().unwrap().insert(file.clone(), tx.clone()) {
        let _ = old.send(true);
    }
    let all = futures_util::future::join_all(tools.iter().map(|t| run(t, &file, &root)));
    let results = tokio::select! {
        r = all => r,
        _ = rx.wait_for(|stale| *stale) => return Some(Ok(Value::Null)),
    };
    {
        let mut runs = RUNS.lock().unwrap();
        if runs.get(&file).is_some_and(|s| s.same_channel(&tx)) {
            runs.remove(&file);
        }
    }
    let (mut ran, mut items) = (vec![], vec![]);
    for (tool, r) in tools.iter().zip(results) {
        match r {
            Some(Ok(d)) => {
                ran.push(json!({ "tool": tool, "n": d.len() }));
                items.extend(d);
            }
            Some(Err(error)) => ran.push(json!({ "tool": tool, "error": error })),
            None => {}
        }
    }
    Some(Ok(json!({ "ran": ran, "items": items })))
}

/* ---------- output parsers ---------- */

fn d(
    source: &'static str,
    severity: &'static str,
    (line, col, end_line, end_col): (u32, u32, u32, u32),
    message: String,
    code: String,
) -> Diag {
    Diag {
        line,
        col,
        end_line,
        end_col,
        severity,
        message,
        code,
        source,
    }
}
fn sev(s: &Value) -> &'static str {
    match s.as_str().unwrap_or("").to_ascii_lowercase().as_str() {
        "error" | "fatal" => "error",
        "info" | "notice" | "style" => "info",
        _ => "warning",
    }
}
fn num(v: &Value) -> u32 {
    v.as_u64().unwrap_or(1).clamp(1, u32::MAX as u64) as u32
}
fn s(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}
fn arr(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}
fn json_of(out: &str) -> Value {
    serde_json::from_str(out).unwrap_or_default()
}
/// tflint's and HCL's `{filename, start: {line, column}, end: {…}}`.
fn hcl_span(r: &Value) -> (u32, u32, u32, u32) {
    (
        num(&r["start"]["line"]),
        num(&r["start"]["column"]),
        num(&r["end"]["line"]),
        num(&r["end"]["column"]),
    )
}
fn hcl_ours(r: &Value, file: &Path) -> bool {
    r["filename"].as_str().is_none_or(|f| {
        let f = Path::new(f);
        if f.is_absolute() {
            f == file
        } else {
            file.ends_with(f)
        }
    })
}

fn tflint(out: &str, file: &Path) -> Vec<Diag> {
    let v = json_of(out);
    let issues = arr(&v["issues"])
        .filter(|i| hcl_ours(&i["range"], file))
        .map(|i| {
            d(
                "tflint",
                sev(&i["rule"]["severity"]),
                hcl_span(&i["range"]),
                s(&i["message"]),
                s(&i["rule"]["name"]),
            )
        });
    let errors = arr(&v["errors"])
        .filter(|e| hcl_ours(&e["range"], file))
        .map(|e| {
            d(
                "tflint",
                "error",
                hcl_span(&e["range"]),
                s(&e["message"]),
                String::new(),
            )
        });
    issues.chain(errors).collect()
}

fn terragrunt(out: &str, file: &Path) -> Vec<Diag> {
    arr(&json_of(out))
        .filter(|e| hcl_ours(&e["range"], file))
        .map(|e| {
            let detail = s(&e["detail"]);
            let message = if detail.is_empty() {
                s(&e["summary"])
            } else {
                format!("{}: {detail}", s(&e["summary"]))
            };
            d(
                "terragrunt",
                sev(&e["severity"]),
                hcl_span(&e["range"]),
                message,
                String::new(),
            )
        })
        .collect()
}

fn shellcheck(out: &str) -> Vec<Diag> {
    arr(&json_of(out)["comments"])
        .map(|c| {
            let span = (
                num(&c["line"]),
                num(&c["column"]),
                num(&c["endLine"]),
                num(&c["endColumn"]),
            );
            d(
                "shellcheck",
                sev(&c["level"]),
                span,
                s(&c["message"]),
                format!("SC{}", c["code"]),
            )
        })
        .collect()
}

fn hadolint(out: &str) -> Vec<Diag> {
    arr(&json_of(out))
        .map(|c| {
            d(
                "hadolint",
                sev(&c["level"]),
                (num(&c["line"]), num(&c["column"]), num(&c["line"]), EOL),
                s(&c["message"]),
                s(&c["code"]),
            )
        })
        .collect()
}

fn ruff(out: &str) -> Vec<Diag> {
    arr(&json_of(out))
        .map(|c| {
            let (a, b) = (&c["location"], &c["end_location"]);
            let span = (
                num(&a["row"]),
                num(&a["column"]),
                num(&b["row"]),
                num(&b["column"]),
            );
            d(
                "ruff",
                if c["code"].is_null() || c["code"] == "invalid-syntax" {
                    "error"
                } else {
                    "warning"
                },
                span,
                s(&c["message"]),
                s(&c["code"]),
            )
        })
        .collect()
}

fn actionlint(out: &str) -> Vec<Diag> {
    arr(&json_of(out))
        .map(|c| {
            let line = num(&c["line"]);
            let end = c["end_column"].as_u64().map_or(EOL, |e| e as u32 + 1);
            d(
                "actionlint",
                "error",
                (line, num(&c["column"]), line, end),
                s(&c["message"]),
                s(&c["kind"]),
            )
        })
        .collect()
}

/// `file:line:col: [level] message (rule)`
fn yamllint(out: &str) -> Vec<Diag> {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^.*:(\d+):(\d+): \[(\w+)\] (.*?)(?: \(([\w-]+)\))?$").unwrap()
    });
    out.lines()
        .filter_map(|l| RE.captures(l))
        .map(|c| {
            let (line, col) = (c[1].parse().unwrap_or(1), c[2].parse().unwrap_or(1));
            let code = c.get(5).map_or("", |m| m.as_str()).to_string();
            d(
                "yamllint",
                sev(&json!(&c[3])),
                (line, col, line, EOL),
                c[4].to_string(),
                code,
            )
        })
        .collect()
}

/// `file:line[:col] [error] MD009/no-trailing-spaces message`
fn markdownlint(out: &str) -> Vec<Diag> {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^.+?:(\d+)(?::(\d+))?\s+(?:(?:error|warning)\s+)?(MD\d+)\S*\s+(.*)$").unwrap()
    });
    out.lines()
        .filter_map(|l| RE.captures(l))
        .map(|c| {
            let line = c[1].parse().unwrap_or(1);
            let col = c.get(2).and_then(|m| m.as_str().parse().ok()).unwrap_or(1);
            d(
                "markdownlint",
                "warning",
                (line, col, line, EOL),
                c[4].to_string(),
                c[3].to_string(),
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_linters_by_name() {
        assert_eq!(linters_for(Path::new("/p/main.tf")), ["tflint"]);
        assert_eq!(
            linters_for(Path::new("/p/a/terragrunt.hcl")),
            ["terragrunt"]
        );
        assert!(linters_for(Path::new("/p/.terraform.lock.hcl")).is_empty());
        assert_eq!(linters_for(Path::new("/p/Dockerfile.dev")), ["hadolint"]);
        assert_eq!(
            linters_for(Path::new("/p/.github/workflows/ci.yml")),
            ["yamllint", "actionlint"]
        );
        assert_eq!(linters_for(Path::new("/p/x.yaml")), ["yamllint"]);
        assert_eq!(linters_for(Path::new("/p/x.py")), ["ruff"]);
    }

    #[test]
    fn parses_shellcheck_json1() {
        let out = r#"{"comments":[{"file":"a.sh","line":3,"endLine":3,"column":6,"endColumn":8,"level":"info","code":2086,"message":"Double quote to prevent globbing and word splitting.","fix":null}]}"#;
        assert_eq!(
            shellcheck(out),
            [d(
                "shellcheck",
                "info",
                (3, 6, 3, 8),
                "Double quote to prevent globbing and word splitting.".into(),
                "SC2086".into()
            )]
        );
        assert!(shellcheck("not json").is_empty());
    }

    #[test]
    fn parses_tflint_json() {
        let out = r#"{"issues":[{"rule":{"name":"terraform_unused_declarations","severity":"warning","link":""},"message":"variable \"x\" is declared but not used","range":{"filename":"main.tf","start":{"line":1,"column":1},"end":{"line":1,"column":13}},"callers":[]},
            {"rule":{"name":"other","severity":"error"},"message":"elsewhere","range":{"filename":"other.tf","start":{"line":2,"column":1},"end":{"line":2,"column":3}}}],
            "errors":[{"message":"Failed to parse","severity":"error","range":{"filename":"main.tf","start":{"line":4,"column":2},"end":{"line":4,"column":5}}}]}"#;
        let got = tflint(out, Path::new("/p/main.tf"));
        assert_eq!(got.len(), 2);
        assert_eq!(
            got[0],
            d(
                "tflint",
                "warning",
                (1, 1, 1, 13),
                "variable \"x\" is declared but not used".into(),
                "terraform_unused_declarations".into()
            )
        );
        assert_eq!((got[1].severity, got[1].line, got[1].col), ("error", 4, 2));
    }

    #[test]
    fn parses_terragrunt_hcl_validate() {
        let out = r#"[{"range":{"filename":"/p/terragrunt.hcl","start":{"line":2,"column":7},"end":{"line":3,"column":1}},"summary":"Invalid expression","detail":"Expected the start of an expression.","severity":"error"},
            {"range":{"filename":"/p/sub/terragrunt.hcl","start":{"line":1,"column":1},"end":{"line":1,"column":2}},"summary":"x","detail":"","severity":"error"}]"#;
        let got = terragrunt(out, Path::new("/p/terragrunt.hcl"));
        assert_eq!(
            got,
            [d(
                "terragrunt",
                "error",
                (2, 7, 3, 1),
                "Invalid expression: Expected the start of an expression.".into(),
                String::new()
            )]
        );
    }

    #[test]
    fn parses_hadolint_json() {
        let out = r#"[{"code":"DL3006","column":1,"file":"Dockerfile","level":"warning","line":1,"message":"Always tag the version of an image explicitly"},{"code":"SC2086","column":1,"file":"Dockerfile","level":"style","line":4,"message":"q"}]"#;
        let got = hadolint(out);
        assert_eq!(
            got[0],
            d(
                "hadolint",
                "warning",
                (1, 1, 1, EOL),
                "Always tag the version of an image explicitly".into(),
                "DL3006".into()
            )
        );
        assert_eq!(got[1].severity, "info");
    }

    #[test]
    fn parses_ruff_json() {
        let out = r#"[{"cell":null,"code":"F401","end_location":{"column":10,"row":1},"filename":"/p/x.py","fix":null,"location":{"column":8,"row":1},"message":"`os` imported but unused","noqa_row":1,"url":""},
            {"code":null,"end_location":{"column":5,"row":3},"location":{"column":1,"row":3},"message":"SyntaxError: Expected an expression"}]"#;
        let got = ruff(out);
        assert_eq!(
            got[0],
            d(
                "ruff",
                "warning",
                (1, 8, 1, 10),
                "`os` imported but unused".into(),
                "F401".into()
            )
        );
        assert_eq!((got[1].severity, got[1].code.as_str()), ("error", ""));
        assert_eq!(ruff(r#"[{"code":"invalid-syntax","location":{"column":1,"row":3},"end_location":{"column":1,"row":3},"message":"x"}]"#)[0].severity, "error");
    }

    #[test]
    fn parses_line_formats() {
        let y = yamllint("/p/a.yml:2:1: [error] syntax error: mapping values are not allowed here (syntax)\n/p/a.yml:5:3: [warning] wrong indentation (indentation)");
        assert_eq!(
            (y[0].line, y[0].severity, y[0].code.as_str()),
            (2, "error", "syntax")
        );
        assert_eq!(y[1].message, "wrong indentation");
        let m = markdownlint("Summary: 2 error(s)\nREADME.md:3:10 error MD009/no-trailing-spaces Trailing spaces [Expected: 0; Actual: 1]\nREADME.md:7 MD041/first-line-heading First line");
        assert_eq!(m.len(), 2);
        assert_eq!((m[0].line, m[0].col, m[0].code.as_str()), (3, 10, "MD009"));
        assert_eq!(
            (m[1].line, m[1].col, m[1].message.as_str()),
            (7, 1, "First line")
        );
    }
}

//! Local editor look detection/import. It has no agent or integration state, so it belongs in the shell.

use serde_json::{json, Map, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const KEEP: &[&str] = &[
    "editor.fontFamily",
    "editor.fontSize",
    "editor.fontWeight",
    "editor.fontLigatures",
    "editor.lineHeight",
    "editor.letterSpacing",
    "editor.cursorStyle",
    "editor.cursorBlinking",
    "editor.cursorSmoothCaretAnimation",
    "editor.tabSize",
    "editor.insertSpaces",
    "editor.wordWrap",
    "editor.rulers",
    "editor.renderWhitespace",
    "editor.minimap.enabled",
    "editor.lineNumbers",
    "editor.bracketPairColorization.enabled",
    "editor.guides.bracketPairs",
    "editor.stickyScroll.enabled",
    "editor.smoothScrolling",
    "editor.tokenColorCustomizations",
    "workbench.colorCustomizations",
    "terminal.integrated.fontFamily",
    "terminal.integrated.fontSize",
    "terminal.integrated.lineHeight",
    "terminal.integrated.fontWeight",
    "terminal.integrated.cursorStyle",
    "terminal.integrated.cursorBlinking",
];

struct Product {
    id: &'static str,
    name: &'static str,
    user_dir: PathBuf,
    ext_dirs: Vec<PathBuf>,
}

struct Found {
    label: String,
    file: PathBuf,
    ui_theme: Option<String>,
}

struct ProductRead {
    settings: Value,
    color_theme: String,
    icon_theme: Option<String>,
    color: Option<Found>,
    icons: Option<Found>,
}

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

fn products() -> Vec<Product> {
    let home = home();
    #[cfg(target_os = "macos")]
    let base = home.join("Library/Application Support");
    #[cfg(not(target_os = "macos"))]
    let base = dirs::config_dir().unwrap_or_else(|| home.join(".config"));

    vec![
        Product {
            id: "vscode",
            name: "VS Code",
            user_dir: base.join("Code/User"),
            ext_dirs: vec![
                home.join(".vscode/extensions"),
                PathBuf::from(if cfg!(target_os = "macos") {
                    "/Applications/Visual Studio Code.app/Contents/Resources/app/extensions"
                } else {
                    "/usr/share/code/resources/app/extensions"
                }),
            ],
        },
        Product {
            id: "insiders",
            name: "VS Code Insiders",
            user_dir: base.join("Code - Insiders/User"),
            ext_dirs: vec![
                home.join(".vscode-insiders/extensions"),
                PathBuf::from(if cfg!(target_os = "macos") {
                    "/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/extensions"
                } else {
                    "/usr/share/code-insiders/resources/app/extensions"
                }),
            ],
        },
        Product {
            id: "cursor",
            name: "Cursor",
            user_dir: base.join("Cursor/User"),
            ext_dirs: vec![
                home.join(".cursor/extensions"),
                PathBuf::from(if cfg!(target_os = "macos") {
                    "/Applications/Cursor.app/Contents/Resources/app/extensions"
                } else {
                    "/usr/share/cursor/resources/app/extensions"
                }),
            ],
        },
        Product {
            id: "vscodium",
            name: "VSCodium",
            user_dir: base.join("VSCodium/User"),
            ext_dirs: vec![
                home.join(".vscode-oss/extensions"),
                PathBuf::from(if cfg!(target_os = "macos") {
                    "/Applications/VSCodium.app/Contents/Resources/app/extensions"
                } else {
                    "/usr/share/codium/resources/app/extensions"
                }),
            ],
        },
        Product {
            id: "windsurf",
            name: "Windsurf",
            user_dir: base.join("Windsurf/User"),
            ext_dirs: vec![
                home.join(".windsurf/extensions"),
                PathBuf::from(if cfg!(target_os = "macos") {
                    "/Applications/Windsurf.app/Contents/Resources/app/extensions"
                } else {
                    "/usr/share/windsurf/resources/app/extensions"
                }),
            ],
        },
    ]
}

/// VS Code settings and theme manifests allow comments and trailing commas.
fn parse_jsonc(text: &str) -> Result<Value, String> {
    let mut without_comments = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    let mut string = false;
    let mut escaped = false;
    while i < chars.len() {
        let ch = chars[i];
        if string {
            without_comments.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                string = false;
            }
            i += 1;
            continue;
        }
        if ch == '"' {
            string = true;
            without_comments.push(ch);
            i += 1;
        } else if ch == '/' && chars.get(i + 1) == Some(&'/') {
            i += 2;
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
        } else if ch == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(chars.len());
        } else {
            without_comments.push(ch);
            i += 1;
        }
    }

    let chars: Vec<char> = without_comments.chars().collect();
    let mut clean = String::with_capacity(without_comments.len());
    let mut i = 0;
    let mut string = false;
    let mut escaped = false;
    while i < chars.len() {
        let ch = chars[i];
        if string {
            clean.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                string = false;
            }
            i += 1;
            continue;
        }
        if ch == '"' {
            string = true;
            clean.push(ch);
        } else if ch == ',' {
            let mut next = i + 1;
            while next < chars.len() && chars[next].is_whitespace() {
                next += 1;
            }
            if next < chars.len() && matches!(chars[next], '}' | ']') {
                i += 1;
                continue;
            }
            clean.push(ch);
        } else {
            clean.push(ch);
        }
        i += 1;
    }
    serde_json::from_str(&clean).map_err(|error| error.to_string())
}

fn read_jsonc(path: &Path) -> Result<Value, String> {
    parse_jsonc(&fs::read_to_string(path).map_err(|error| error.to_string())?)
}

fn installed(product: &Product) -> bool {
    #[cfg(target_os = "macos")]
    {
        return product
            .ext_dirs
            .get(1)
            .and_then(|dir| {
                dir.ancestors()
                    .find(|path| path.extension().is_some_and(|ext| ext == "app"))
            })
            .is_some_and(Path::is_dir);
    }
    #[cfg(not(target_os = "macos"))]
    {
        product.user_dir.is_dir() || product.ext_dirs.iter().any(|dir| dir.is_dir())
    }
}

fn localized(value: &Value, nls: &Map<String, Value>) -> Option<String> {
    let value = value.as_str()?;
    if value.starts_with('%') && value.ends_with('%') {
        nls.get(&value[1..value.len() - 1])
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| Some(value.to_string()))
    } else {
        Some(value.to_string())
    }
}

fn find_contribution(ext_dirs: &[PathBuf], kind: &str, wanted: &str) -> Option<Found> {
    for root in ext_dirs {
        let Ok(entries) = fs::read_dir(root) else {
            continue;
        };
        let mut dirs = entries
            .flatten()
            .filter_map(|entry| {
                entry
                    .file_type()
                    .ok()
                    .filter(|kind| kind.is_dir())
                    .map(|_| entry.file_name())
            })
            .collect::<Vec<_>>();
        dirs.sort_by(|a, b| b.cmp(a));
        for dir in dirs {
            let ext_dir = root.join(&dir);
            let Ok(package) = fs::read_to_string(ext_dir.join("package.json")) else {
                continue;
            };
            let Ok(package) = serde_json::from_str::<Value>(&package) else {
                continue;
            };
            let mut nls = Map::new();
            if let Ok(text) = fs::read_to_string(ext_dir.join("package.nls.json")) {
                if let Ok(Value::Object(values)) = serde_json::from_str(&text) {
                    nls = values;
                }
            }
            let Some(items) = package
                .pointer(&format!("/contributes/{kind}"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            for item in items {
                let Some(label) = localized(item.get("label").unwrap_or(&Value::Null), &nls) else {
                    continue;
                };
                if item.get("id").and_then(Value::as_str) != Some(wanted) && label != wanted {
                    continue;
                }
                let Some(path) = item.get("path").and_then(Value::as_str) else {
                    continue;
                };
                return Some(Found {
                    label,
                    file: ext_dir.join(path),
                    ui_theme: item
                        .get("uiTheme")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                });
            }
        }
    }
    None
}

fn read_product(product: &Product) -> Option<ProductRead> {
    let settings_file = product.user_dir.join("settings.json");
    if !settings_file.is_file() {
        return None;
    }
    let settings = read_jsonc(&settings_file).unwrap_or_else(|_| json!({}));
    let color_theme = settings
        .get("workbench.colorTheme")
        .and_then(Value::as_str)
        .unwrap_or("Default Dark Modern")
        .to_string();
    let icon_theme = match settings.get("workbench.iconTheme") {
        Some(Value::Null) => None,
        Some(value) => value.as_str().map(str::to_string),
        None => Some("vs-seti".into()),
    };
    let color = find_contribution(&product.ext_dirs, "themes", &color_theme);
    let icons = icon_theme
        .as_deref()
        .and_then(|theme| find_contribution(&product.ext_dirs, "iconThemes", theme));
    Some(ProductRead {
        settings,
        color_theme,
        icon_theme,
        color,
        icons,
    })
}

fn builtin_theme(name: &str) -> Option<&'static str> {
    match name {
        "Default Dark Modern" | "Default Dark+" | "Visual Studio Dark" => Some("vs-dark"),
        "Default Light Modern" | "Default Light+" | "Visual Studio Light" => Some("vs"),
        "Default High Contrast" => Some("hc-black"),
        "Default High Contrast Light" => Some("hc-light"),
        _ => None,
    }
}

fn detected(_data_dir: &Path) -> Value {
    let out = products()
        .into_iter()
        .filter(|product| installed(product))
        .filter_map(|product| {
            let read = read_product(&product)?;
            Some(json!({
                "product": product.id,
                "name": product.name,
                "colorTheme": read.color.as_ref().map(|found| found.label.clone()).unwrap_or(read.color_theme.clone()),
                "iconTheme": read.icons.as_ref().map(|found| found.label.clone()).or(read.icon_theme.clone()),
                "editorFont": read.settings.get("editor.fontFamily").cloned().unwrap_or(Value::Null),
                "editorFontSize": read.settings.get("editor.fontSize").cloned().unwrap_or(Value::Null),
                "terminalFont": read.settings.get("terminal.integrated.fontFamily").cloned().unwrap_or(Value::Null),
                "found": {
                    "color": read.color.is_some() || builtin_theme(&read.color_theme).is_some(),
                    "icons": read.icons.is_some(),
                },
            }))
        })
        .collect::<Vec<_>>();
    json!(out)
}

fn merge_object(base: Option<&Value>, current: Option<&Value>) -> Map<String, Value> {
    let mut result = base.and_then(Value::as_object).cloned().unwrap_or_default();
    if let Some(values) = current.and_then(Value::as_object) {
        result.extend(values.clone());
    }
    result
}

fn flatten_theme(file: &Path, depth: usize) -> Result<Value, String> {
    let theme = read_jsonc(file)?;
    let parent = if depth < 5 {
        theme
            .get("include")
            .and_then(Value::as_str)
            .map(|include| {
                flatten_theme(
                    &file.parent().unwrap_or(Path::new(".")).join(include),
                    depth + 1,
                )
            })
            .transpose()?
            .unwrap_or_else(|| json!({}))
    } else {
        json!({})
    };
    let mut result = parent.as_object().cloned().unwrap_or_default();
    if let Some(values) = theme.as_object() {
        result.extend(values.clone());
    }
    result.remove("include");

    let mut token_colors = parent
        .get("tokenColors")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let current_tokens = match theme.get("tokenColors") {
        Some(Value::String(path)) => {
            read_jsonc(&file.parent().unwrap_or(Path::new(".")).join(path))
                .ok()
                .and_then(|value| value.get("tokenColors").cloned().or(Some(value)))
                .unwrap_or_else(|| json!([]))
        }
        Some(value) => value.clone(),
        None => json!([]),
    };
    if let Some(values) = current_tokens.as_array() {
        token_colors.extend(values.clone());
    }
    result.insert("tokenColors".into(), json!(token_colors));
    result.insert(
        "colors".into(),
        json!(merge_object(parent.get("colors"), theme.get("colors"))),
    );
    result.insert(
        "semanticTokenColors".into(),
        json!(merge_object(
            parent.get("semanticTokenColors"),
            theme.get("semanticTokenColors")
        )),
    );
    Ok(Value::Object(result))
}

fn safe_copy(base: &Path, destination: &Path, reference: &str) -> String {
    let source = base.join(reference);
    let Ok(source) = fs::canonicalize(source) else {
        return reference.to_string();
    };
    let Ok(parent) = fs::canonicalize(base.parent().unwrap_or(base)) else {
        return reference.to_string();
    };
    let Ok(relative) = source.strip_prefix(parent) else {
        return reference.to_string();
    };
    let destination = destination.join(relative);
    if let Some(parent) = destination.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::copy(&source, &destination);
    relative.to_string_lossy().replace('\\', "/")
}

fn copy_icon_theme(file: &Path, destination: &Path) -> Result<(), String> {
    let mut theme = read_jsonc(file).unwrap_or_else(|_| json!({}));
    let base = file.parent().unwrap_or(Path::new("."));
    if let Some(definitions) = theme
        .get_mut("iconDefinitions")
        .and_then(Value::as_object_mut)
    {
        for definition in definitions.values_mut() {
            let reference = definition
                .get("iconPath")
                .and_then(Value::as_str)
                .map(str::to_string);
            if let Some(reference) = reference {
                let copied = safe_copy(base, destination, &reference);
                definition["iconPath"] = Value::String(copied);
            }
        }
    }
    if let Some(fonts) = theme.get_mut("fonts").and_then(Value::as_array_mut) {
        for font in fonts {
            if let Some(sources) = font.get_mut("src").and_then(Value::as_array_mut) {
                for source in sources {
                    let reference = source
                        .get("path")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    if let Some(reference) = reference {
                        source["path"] = Value::String(safe_copy(base, destination, &reference));
                    }
                }
            }
        }
    }
    fs::create_dir_all(destination).map_err(|error| error.to_string())?;
    fs::write(
        destination.join("icons.json"),
        serde_json::to_vec(&theme).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())
}

fn import(data_dir: &Path, product_id: &str) -> Result<Value, String> {
    let product = products()
        .into_iter()
        .find(|product| product.id == product_id)
        .ok_or("Unknown editor")?;
    let read =
        read_product(&product).ok_or_else(|| format!("{} settings not found", product.name))?;
    let directory = data_dir.join("vscode-look");
    let _ = fs::remove_dir_all(&directory);
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;

    let color_theme = if let Some(color) = read.color {
        let mut flat = flatten_theme(&color.file, 0)?;
        flat["name"] = Value::String(color.label.clone());
        fs::write(
            directory.join("theme.json"),
            serde_json::to_vec(&flat).map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())?;
        let ui_theme = color.ui_theme.unwrap_or_else(|| {
            if flat.get("type").and_then(Value::as_str) == Some("light") {
                "vs".into()
            } else {
                "vs-dark".into()
            }
        });
        Some(json!({ "label": color.label, "uiTheme": ui_theme }))
    } else {
        builtin_theme(&read.color_theme).map(
            |ui_theme| json!({ "label": read.color_theme, "uiTheme": ui_theme, "builtin": true }),
        )
    };
    let icon_theme = if let Some(icons) = read.icons {
        copy_icon_theme(&icons.file, &directory.join("icons"))?;
        Some(json!({ "label": icons.label }))
    } else {
        None
    };
    if !directory.join("theme.json").is_file() {
        fs::write(directory.join("theme.json"), b"{}").map_err(|error| error.to_string())?;
    }
    let settings = read
        .settings
        .as_object()
        .map(|values| {
            KEEP.iter()
                .filter_map(|key| {
                    values
                        .get(*key)
                        .cloned()
                        .map(|value| ((*key).into(), value))
                })
                .collect::<Map<String, Value>>()
        })
        .unwrap_or_default();
    let imported_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default();
    let look = json!({
        "product": product.id,
        "name": product.name,
        "importedAt": imported_at,
        "settings": settings,
        "colorTheme": color_theme,
        "iconTheme": icon_theme,
    });
    fs::write(
        directory.join("look.json"),
        serde_json::to_vec_pretty(&look).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    Ok(look)
}

/// Every color theme the installed editors have (their extensions and built-ins), for the Code tab's theme picker.
/// A theme is known by its file; the same extension in two editors shows once.
fn themes() -> Value {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for product in products().iter().filter(|product| installed(product)) {
        for root in &product.ext_dirs {
            let Ok(entries) = fs::read_dir(root) else {
                continue;
            };
            let mut dirs = entries
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                .map(|entry| entry.path())
                .collect::<Vec<_>>();
            dirs.sort_by(|a, b| b.cmp(a)); // newest version of an extension first
            for dir in dirs {
                let Some(package) = fs::read_to_string(dir.join("package.json"))
                    .ok()
                    .and_then(|text| serde_json::from_str::<Value>(&text).ok())
                else {
                    continue;
                };
                let Some(items) = package.pointer("/contributes/themes").and_then(Value::as_array) else {
                    continue;
                };
                let nls = fs::read_to_string(dir.join("package.nls.json"))
                    .ok()
                    .and_then(|text| serde_json::from_str::<Value>(&text).ok())
                    .and_then(|value| value.as_object().cloned())
                    .unwrap_or_default();
                let ext_id = format!(
                    "{}.{}",
                    package.get("publisher").and_then(Value::as_str).unwrap_or(""),
                    package.get("name").and_then(Value::as_str).unwrap_or("")
                );
                let ext = package
                    .get("displayName")
                    .and_then(|name| localized(name, &nls))
                    .unwrap_or_else(|| ext_id.clone());
                for item in items {
                    let (Some(label), Some(path)) = (
                        item.get("label").and_then(|label| localized(label, &nls)).or_else(|| item.get("id").and_then(Value::as_str).map(str::to_string)),
                        item.get("path").and_then(Value::as_str),
                    ) else {
                        continue;
                    };
                    if !seen.insert(format!("{ext_id}\n{label}")) {
                        continue;
                    }
                    out.push(json!({
                        "id": dir.join(path).to_string_lossy(),
                        "label": label,
                        "uiTheme": item.get("uiTheme").and_then(Value::as_str).unwrap_or("vs-dark"),
                        "ext": ext,
                        "product": product.name,
                    }));
                }
            }
        }
    }
    Value::Array(out)
}

/// One theme from `themes`, flattened (its `include`s and token files folded in). Only files inside an editor's
/// extension folders are read.
fn theme(file: &str) -> Result<Value, String> {
    let file = fs::canonicalize(file).map_err(|error| error.to_string())?;
    let inside = products().iter().filter(|product| installed(product)).any(|product| {
        product
            .ext_dirs
            .iter()
            .filter_map(|dir| fs::canonicalize(dir).ok())
            .any(|dir| file.starts_with(dir))
    });
    if !inside || file.extension().is_none_or(|ext| ext != "json") {
        return Err("Not an editor theme".into());
    }
    flatten_theme(&file, 0)
}

pub fn call(data_dir: &Path, name: &str, args: &[Value]) -> Option<Result<Value, String>> {
    match name {
        "look:detect" => Some(Ok(detected(data_dir))),
        "look:themes" => Some(Ok(themes())),
        "look:theme" => Some(theme(args.first().and_then(Value::as_str).unwrap_or(""))),
        "look:import" => Some(import(
            data_dir,
            args.first().and_then(Value::as_str).unwrap_or(""),
        )),
        "look:get" => Some(Ok(fs::read_to_string(
            data_dir.join("vscode-look/look.json"),
        )
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(Value::Null))),
        "look:remove" => Some(
            fs::remove_dir_all(data_dir.join("vscode-look"))
                .or_else(|error| {
                    if error.kind() == std::io::ErrorKind::NotFound {
                        Ok(())
                    } else {
                        Err(error)
                    }
                })
                .map(|_| Value::Null)
                .map_err(|error: std::io::Error| error.to_string()),
        ),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{flatten_theme, parse_jsonc};
    use std::fs;

    #[test]
    fn parses_comments_and_trailing_commas_without_touching_strings() {
        let value = parse_jsonc(
            r#"{
                // keep this comment out
                "url": "https://example.test//theme",
                "colors": ["red",],
            }"#,
        )
        .unwrap();
        assert_eq!(value["url"], "https://example.test//theme");
        assert_eq!(value["colors"][0], "red");
    }

    #[test]
    fn flattens_included_theme_and_external_tokens() {
        let dir = std::env::temp_dir().join(format!("those-guys-look-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("parent.json"),
            r#"{"type":"dark","colors":{"editor.background":"black"},"tokenColors":[{"scope":"a"}]}"#,
        )
        .unwrap();
        fs::write(
            dir.join("tokens.json"),
            r#"{"tokenColors":[{"scope":"b"}]}"#,
        )
        .unwrap();
        fs::write(
            dir.join("child.json"),
            r#"{"include":"parent.json","colors":{"editor.foreground":"white"},"tokenColors":"tokens.json"}"#,
        )
        .unwrap();
        let flat = flatten_theme(&dir.join("child.json"), 0).unwrap();
        assert_eq!(flat["colors"]["editor.background"], "black");
        assert_eq!(flat["colors"]["editor.foreground"], "white");
        assert_eq!(flat["tokenColors"].as_array().unwrap().len(), 2);
        let _ = fs::remove_dir_all(dir);
    }
}

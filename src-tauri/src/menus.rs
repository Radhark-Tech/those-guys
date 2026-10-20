//! The application menu and the tray icon. The sidecar sends a template (items with ids, labels, roles, submenus); a
//! click comes back as `menu.click { id, checked }`. Roles that are the window's own (reload, zoom, full screen) are done here.

use serde_json::{json, Value};
use std::{collections::HashMap, sync::Mutex};
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, MenuItemBuilder, PredefinedMenuItem, Submenu, SubmenuBuilder},
    tray::TrayIconBuilder,
    AppHandle, Manager, Wry,
};

const TRAY: &str = "those-guys-tray";

/// The checkbox items of the menus, to read what a click left them at.
#[derive(Default)]
pub struct Checks(Mutex<HashMap<String, CheckMenuItem<Wry>>>);

fn focused(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    app.webview_windows().into_values().find(|window| window.is_focused().unwrap_or(false)).or_else(|| app.webview_windows().into_values().next())
}

/// The template's accelerator spelling (`Command`, `CommandOrControl`, `Control`), as muda reads it.
fn accelerator(text: &str) -> String {
    text.replace("CommandOrControl", "CmdOrCtrl").replace("Command", "Cmd").replace("Control", "Ctrl")
}

fn append(app: &AppHandle, menu: &Submenu<Wry>, items: &[Value], checks: &Checks) -> tauri::Result<()> {
    for item in items {
        let label = item.get("label").and_then(Value::as_str).unwrap_or("");
        let role = item.get("role").and_then(Value::as_str).unwrap_or("");
        let kind = item.get("type").and_then(Value::as_str).unwrap_or("normal");
        let id = item.get("id").and_then(Value::as_u64).unwrap_or(0);
        if kind == "separator" {
            menu.append(&PredefinedMenuItem::separator(app)?)?;
            continue;
        }
        if let Some(sub) = item.get("submenu").and_then(Value::as_array) {
            let submenu = SubmenuBuilder::new(app, label).build()?;
            append(app, &submenu, sub, checks)?;
            menu.append(&submenu)?;
            continue;
        }
        match role {
            "undo" => menu.append(&PredefinedMenuItem::undo(app, None)?)?,
            "redo" => menu.append(&PredefinedMenuItem::redo(app, None)?)?,
            "cut" => menu.append(&PredefinedMenuItem::cut(app, None)?)?,
            "copy" => menu.append(&PredefinedMenuItem::copy(app, None)?)?,
            "paste" => menu.append(&PredefinedMenuItem::paste(app, None)?)?,
            "selectAll" => menu.append(&PredefinedMenuItem::select_all(app, None)?)?,
            "minimize" => menu.append(&PredefinedMenuItem::minimize(app, None)?)?,
            "zoom" => menu.append(&PredefinedMenuItem::maximize(app, None)?)?,
            "togglefullscreen" => menu.append(&PredefinedMenuItem::fullscreen(app, None)?)?,
            "reload" | "toggleDevTools" | "resetZoom" | "zoomIn" | "zoomOut" | "close" => {
                let title = match role {
                    "reload" => "Reload",
                    "toggleDevTools" => "Toggle Developer Tools",
                    "resetZoom" => "Actual Size",
                    "zoomIn" => "Zoom In",
                    "zoomOut" => "Zoom Out",
                    _ => "Close Window",
                };
                let mut builder = MenuItemBuilder::with_id(format!("role:{role}"), title);
                if let Some(keys) = item.get("accelerator").and_then(Value::as_str) {
                    builder = builder.accelerator(accelerator(keys));
                } else {
                    builder = match role {
                        "reload" => builder.accelerator("CmdOrCtrl+R"),
                        "toggleDevTools" => builder.accelerator("Alt+CmdOrCtrl+I"),
                        "resetZoom" => builder.accelerator("CmdOrCtrl+0"),
                        "zoomIn" => builder.accelerator("CmdOrCtrl+="),
                        "zoomOut" => builder.accelerator("CmdOrCtrl+-"),
                        _ => builder,
                    };
                }
                menu.append(&builder.build(app)?)?;
            }
            _ if kind == "checkbox" => {
                let checked = item.get("checked").and_then(Value::as_bool).unwrap_or(false);
                let entry = CheckMenuItem::with_id(app, format!("m{id}"), label, item.get("enabled").and_then(Value::as_bool).unwrap_or(true), checked, item.get("accelerator").and_then(Value::as_str).map(accelerator))?;
                checks.0.lock().unwrap().insert(format!("m{id}"), entry.clone());
                menu.append(&entry)?;
            }
            _ => {
                let entry = MenuItem::with_id(app, format!("m{id}"), label, item.get("enabled").and_then(Value::as_bool).unwrap_or(true), item.get("accelerator").and_then(Value::as_str).map(accelerator))?;
                menu.append(&entry)?;
            }
        }
    }
    Ok(())
}

/// The macOS application menu ("those guys": about, services, hide, quit) the template asks for with `role: 'appMenu'`.
#[cfg(target_os = "macos")]
fn app_menu(app: &AppHandle) -> tauri::Result<Submenu<Wry>> {
    SubmenuBuilder::new(app, "those guys")
        .about(None)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()
}

pub fn set_menu(app: &AppHandle, template: &[Value]) -> Result<(), String> {
    let checks = app.state::<Checks>();
    checks.0.lock().unwrap().clear();
    let menu = Menu::new(app).map_err(|e| e.to_string())?;
    for top in template {
        let label = top.get("label").and_then(Value::as_str).unwrap_or("");
        let role = top.get("role").and_then(Value::as_str).unwrap_or("");
        #[cfg(target_os = "macos")]
        if role == "appMenu" {
            menu.append(&app_menu(app).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            continue;
        }
        let title = if role == "help" { "Help" } else { label };
        let submenu = SubmenuBuilder::new(app, title).build().map_err(|e| e.to_string())?;
        if let Some(items) = top.get("submenu").and_then(Value::as_array) {
            append(app, &submenu, items, &checks).map_err(|e| e.to_string())?;
        }
        menu.append(&submenu).map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        let _ = menu.set_as_app_menu();
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Windows shows no menu bar (the top bar is the title bar); only its accelerators work
        for window in app.webview_windows().into_values() {
            let _ = window.set_menu(menu.clone());
            let _ = window.hide_menu();
        }
    }
    Ok(())
}

pub fn set_tray(app: &AppHandle, icon: Option<&str>, tooltip: Option<&str>, template: Option<&[Value]>) -> Result<(), String> {
    let tray = match app.tray_by_id(TRAY) {
        Some(tray) => tray,
        None => {
            // no on_menu_event here: Tauri hands a tray's handler every menu's clicks, and the app's (lib.rs) already
            // gets them all, so each click ran twice (two "You're up to date" dialogs)
            let mut builder = TrayIconBuilder::with_id(TRAY).icon_as_template(true);
            if let Some(path) = icon {
                builder = builder.icon(Image::from_path(path).map_err(|e| e.to_string())?);
            }
            builder.build(app).map_err(|e| e.to_string())?
        }
    };
    if let Some(text) = tooltip {
        let _ = tray.set_tooltip(Some(text));
    }
    if let Some(template) = template {
        let checks = app.state::<Checks>();
        let menu = Menu::new(app).map_err(|e| e.to_string())?;
        let holder = SubmenuBuilder::new(app, "tray").build().map_err(|e| e.to_string())?;
        append(app, &holder, template, &checks).map_err(|e| e.to_string())?;
        for item in holder.items().map_err(|e| e.to_string())? {
            menu.append(&item).map_err(|e| e.to_string())?;
        }
        tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// A click on a menu item: the window's own roles here, the rest back to the sidecar.
pub fn click(app: &AppHandle, event: &MenuEvent) {
    let id = event.id().as_ref().to_string();
    if let Some(role) = id.strip_prefix("role:") {
        let Some(window) = focused(app) else { return };
        match role {
            "reload" => {
                // the page asks first with unsaved files (ui.tsx reloadApp); a page that failed to load just reloads
                let _ = window.eval("window.tgReload ? window.tgReload() : location.reload()");
            }
            "toggleDevTools" => {
                if window.is_devtools_open() {
                    window.close_devtools();
                } else {
                    window.open_devtools();
                }
            }
            // a focused terminal sizes its text instead (terms.ts tgZoomTerms); else the whole window zooms
            "resetZoom" | "zoomIn" | "zoomOut" => {
                let step = match role {
                    "zoomIn" => 1,
                    "zoomOut" => -1,
                    _ => 0,
                };
                let target = window.clone();
                let _ = window.eval_with_callback(
                    format!("!!window.tgZoomTerms?.({step})"),
                    move |taken| {
                        if taken != "true" {
                            crate::zoom(&target, |z| {
                                if step == 0 {
                                    1.0
                                } else {
                                    (z + 0.1 * step as f64).clamp(0.3, 3.0)
                                }
                            });
                        }
                    },
                );
            }
            "close" => {
                let _ = window.close();
            }
            _ => {}
        }
        return;
    }
    let Some(number) = id.strip_prefix('m').and_then(|rest| rest.parse::<u64>().ok()) else { return };
    let checked = app.state::<Checks>().0.lock().unwrap().get(&id).and_then(|item| item.is_checked().ok()).unwrap_or(false);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(state) = app.try_state::<crate::Shared>() {
            state.sidecar.notify("menu.click", json!({ "id": number, "checked": checked })).await;
        }
    });
}

//! The Toolkit capabilities hosted by the Tauri shell.
//!
//! Bun talks to these loopback routes through the Toolkit TypeScript clients. The app-specific
//! meeting handlers stay in Bun, but capture, persistence and Calendar OAuth do not.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Json, Router,
};
use calendar_sync::{
    google::{Client, Urls},
    model::{PastEvent, PastMeeting},
    service::{Calendar, Options as CalendarOptions, Vault},
};
use meeting_recorder::{Meetings, Options as MeetingOptions};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::TcpListener,
    path::{Path as FsPath, PathBuf},
    sync::{Arc, RwLock},
    time::{SystemTime, UNIX_EPOCH},
};

const CLIENT_KEY: &str = "calendar.google.client";

#[derive(Clone)]
struct KeychainVault;

impl Vault for KeychainVault {
    fn get(&self, key: &str) -> Option<String> {
        keyring::Entry::new("com.thoseguys.app", key)
            .ok()?
            .get_password()
            .ok()
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        keyring::Entry::new("com.thoseguys.app", key)
            .map_err(|error| error.to_string())?
            .set_password(value)
            .map_err(|error| error.to_string())
    }
}

fn utc_offset_seconds() -> i64 {
    #[cfg(unix)]
    unsafe {
        let now = libc::time(std::ptr::null_mut());
        let mut local: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&now, &mut local).is_null() {
            return 0;
        }
        return local.tm_gmtoff as i64;
    }
    #[cfg(not(unix))]
    0
}

pub struct CalendarHost {
    vault: Arc<dyn Vault>,
    cache_file: PathBuf,
    current: RwLock<Arc<Calendar>>,
}

impl CalendarHost {
    fn new(cache_file: PathBuf) -> Arc<Self> {
        let vault: Arc<dyn Vault> = Arc::new(KeychainVault);
        let current = Arc::new(Self::build(&vault, &cache_file));
        Arc::new(Self {
            vault,
            cache_file,
            current: RwLock::new(current),
        })
    }

    fn build(vault: &Arc<dyn Vault>, cache_file: &FsPath) -> Calendar {
        let client = vault.get(CLIENT_KEY).and_then(|value| {
            let credentials: Value = serde_json::from_str(&value).ok()?;
            Some(Client::new(
                credentials["id"].as_str()?.into(),
                credentials["secret"].as_str()?.into(),
                Urls::google(),
            ))
        });
        let locale = std::env::var("TG_LOCALE").unwrap_or_default();
        Calendar::new(
            client,
            Arc::clone(vault),
            CalendarOptions {
                untitled: if locale.starts_with("pt") {
                    "(Sem título)".into()
                } else {
                    "(No title)".into()
                },
                brand: "Those guys".into(),
                cache_file: Some(cache_file.to_path_buf()),
                utc_offset_seconds: utc_offset_seconds(),
            },
        )
    }

    fn calendar(&self) -> Arc<Calendar> {
        self.current
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn set_credentials(&self, id: &str, secret: &str) -> Result<(), String> {
        let id = id.trim();
        let secret = secret.trim();
        if id.is_empty()
            || secret.is_empty()
            || id.contains(char::is_whitespace)
            || secret.contains(char::is_whitespace)
        {
            return Err("Cole o ID e o segredo do cliente do Google, sem espaços.".into());
        }
        self.vault.set(
            CLIENT_KEY,
            &json!({ "id": id, "secret": secret }).to_string(),
        )?;
        *self
            .current
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) =
            Arc::new(Self::build(&self.vault, &self.cache_file));
        Ok(())
    }

    fn import_account(
        &self,
        email: &str,
        token: &str,
        on: HashMap<String, bool>,
    ) -> Result<(), String> {
        self.calendar().import_account(email, token, on)
    }

    fn past_meetings(&self, meetings: &Meetings) -> Vec<PastMeeting> {
        meetings
            .list()
            .unwrap_or_default()
            .into_iter()
            .map(|meeting| PastMeeting {
                label: meeting
                    .ext
                    .get("label")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                event: meeting.ext.get("event").map(|event| PastEvent {
                    title: event["title"].as_str().unwrap_or_default().to_string(),
                    attendee_emails: event["attendees"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|person| person["email"].as_str().map(str::to_string))
                        .collect(),
                }),
            })
            .collect()
    }

    fn state(&self, meetings: &Meetings) -> Value {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis() as i64)
            .unwrap_or_default();
        serde_json::to_value(self.calendar().state(
            &self.past_meetings(meetings),
            now,
            meetings.current().is_some(),
        ))
        .unwrap_or_else(|_| json!({}))
    }
}

struct HostState {
    meetings: Arc<Meetings>,
    calendar: Arc<CalendarHost>,
}

fn failure(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

async fn calendar_state(State(state): State<Arc<HostState>>) -> Json<Value> {
    Json(state.calendar.state(&state.meetings))
}

async fn calendar_connect(State(state): State<Arc<HostState>>) -> Response {
    match state
        .calendar
        .calendar()
        .connect(|url| {
            let _ = crate::native::open_external(url);
        })
        .await
    {
        Ok(accounts) => Json(json!({ "accounts": accounts })).into_response(),
        Err(message) => failure(StatusCode::BAD_REQUEST, message),
    }
}

async fn calendar_disconnect(
    State(state): State<Arc<HostState>>,
    Path(email): Path<String>,
) -> Response {
    state.calendar.calendar().remove(&email).await;
    StatusCode::NO_CONTENT.into_response()
}

#[derive(Deserialize)]
struct ToggleBody {
    on: bool,
}

async fn calendar_toggle(
    State(state): State<Arc<HostState>>,
    Path((email, calendar_id)): Path<(String, String)>,
    Json(body): Json<ToggleBody>,
) -> Response {
    state
        .calendar
        .calendar()
        .toggle(&email, &calendar_id, body.on);
    state.calendar.calendar().refresh().await;
    StatusCode::NO_CONTENT.into_response()
}

async fn calendar_refresh(State(state): State<Arc<HostState>>) -> Json<Value> {
    state.calendar.calendar().refresh().await;
    Json(state.calendar.state(&state.meetings))
}

#[derive(Deserialize)]
struct DismissBody {
    key: String,
}

async fn calendar_dismiss(
    State(state): State<Arc<HostState>>,
    Json(body): Json<DismissBody>,
) -> Response {
    state.calendar.calendar().dismiss(&body.key);
    StatusCode::NO_CONTENT.into_response()
}

#[derive(Deserialize)]
struct NotesBody {
    next: bool,
}

async fn calendar_notes(
    State(state): State<Arc<HostState>>,
    Path(id): Path<String>,
    Json(body): Json<NotesBody>,
) -> Response {
    let detail = match state.meetings.get(&id) {
        Ok(detail) => detail,
        Err(_) => return failure(StatusCode::NOT_FOUND, "Reunião não encontrada."),
    };
    let Some(event) = detail.meta.ext.get("event") else {
        return failure(
            StatusCode::BAD_REQUEST,
            "Esta reunião não é de um evento da agenda.",
        );
    };
    let account = event["account"].as_str().unwrap_or_default();
    let calendar_id = event["calendarId"].as_str().unwrap_or_default();
    let event_id = event["id"].as_str().unwrap_or_default();
    match state
        .calendar
        .calendar()
        .add_notes(account, calendar_id, event_id, &detail.summary, body.next)
        .await
    {
        Ok(()) => {
            let _ = state.meetings.set_ext(&id, "onEvent", Some(json!(true)));
            StatusCode::NO_CONTENT.into_response()
        }
        Err(message) => failure(StatusCode::BAD_GATEWAY, message),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CredentialsBody {
    client_id: String,
    client_secret: String,
}

async fn calendar_credentials(
    State(state): State<Arc<HostState>>,
    Json(body): Json<CredentialsBody>,
) -> Response {
    match state
        .calendar
        .set_credentials(&body.client_id, &body.client_secret)
    {
        Ok(()) => Json(state.calendar.state(&state.meetings)).into_response(),
        Err(message) => failure(StatusCode::BAD_REQUEST, message),
    }
}

#[derive(Deserialize)]
struct ImportBody {
    email: String,
    token: String,
    #[serde(default)]
    on: HashMap<String, bool>,
}

async fn calendar_import(
    State(state): State<Arc<HostState>>,
    Json(body): Json<ImportBody>,
) -> Response {
    match state
        .calendar
        .import_account(&body.email, &body.token, body.on)
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(message) => failure(StatusCode::BAD_REQUEST, message),
    }
}

fn router(state: Arc<HostState>) -> Router {
    Router::new()
        .route("/calendar", get(calendar_state))
        .route("/calendar/connect", post(calendar_connect))
        .route("/calendar/refresh", post(calendar_refresh))
        .route("/calendar/credentials", put(calendar_credentials))
        .route("/calendar/import", post(calendar_import))
        .route("/calendar/nudge/dismiss", post(calendar_dismiss))
        .route("/calendar/accounts/{email}", delete(calendar_disconnect))
        .route(
            "/calendar/accounts/{email}/calendars/{id}",
            put(calendar_toggle),
        )
        .route("/calendar/meetings/{id}/notes", post(calendar_notes))
        .merge(meeting_recorder::http::router(
            Arc::clone(&state.meetings),
            "/meetings",
        ))
        .with_state(state)
}

pub struct Toolkit {
    pub meetings: Arc<Meetings>,
    pub calendar: Arc<CalendarHost>,
    pub base_url: String,
}

pub fn start(data_dir: &FsPath, helper: PathBuf) -> Result<Toolkit, String> {
    let meetings_root = dirs::home_dir()
        .ok_or("A pasta pessoal não está disponível.")?
        .join("those-guys/meetings");
    let meetings = Meetings::with_options(meetings_root, Some(helper), MeetingOptions::default());
    let calendar = CalendarHost::new(data_dir.join("calendar.json"));
    let state = Arc::new(HostState {
        meetings: Arc::clone(&meetings),
        calendar: Arc::clone(&calendar),
    });
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|error| error.to_string())?;
    listener
        .set_nonblocking(true)
        .map_err(|error| error.to_string())?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    let listener =
        tokio::net::TcpListener::from_std(listener).map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn(async move {
        if let Err(error) = axum::serve(listener, router(state)).await {
            eprintln!("those-guys: Toolkit server stopped: {error}");
        }
    });
    Ok(Toolkit {
        meetings,
        calendar,
        base_url: format!("http://127.0.0.1:{port}"),
    })
}

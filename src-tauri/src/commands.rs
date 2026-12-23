use std::path::PathBuf;
use std::sync::atomic::Ordering;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::agent::delta::DeltaManager;
use crate::agent::{self, llm::AgentConfig};
use crate::fs_util::{self, DirEntry};
use crate::git::{self, GitStatus};
use crate::lsp::LspManager;
use crate::search::{self, FileMatch, SearchMatch, SearchOptions, SearchDocument, ReplaceRequest, ReplaceResult};
use crate::state::AppState;
use crate::tasks::{self, WorkspaceTasks};
use crate::watcher::{should_watch, WorkspaceWatcher};

type CommandResult<T> = Result<T, String>;

#[tauri::command]
pub fn get_workspace(state: State<'_, AppState>) -> String {
    state.workspace_root().display().to_string()
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> CommandResult<Option<String>> {
    let picked = pick_folder_path(&app, "Scegli la cartella")?;
    Ok(picked.map(|path| path.display().to_string()))
}

#[tauri::command]
pub async fn open_workspace(app: AppHandle, path: String) -> CommandResult<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = dunce::canonicalize(&path).map_err(|error| error.to_string())?;
        if !canonical.is_dir() {
            return Err("la cartella selezionata non esiste".to_string());
        }
        apply_workspace(&app, canonical.clone())?;
        Ok(canonical.display().to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn reveal_in_explorer(app: AppHandle, path: String) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = dunce::canonicalize(&path).map_err(|error| error.to_string())?;
        let opener = tauri_plugin_opener::OpenerExt::opener(&app);
        if canonical.is_dir() {
            opener
                .open_path(canonical.display().to_string(), None::<String>)
                .map_err(|error| error.to_string())
        } else {
            opener
                .reveal_item_in_dir(canonical)
                .map_err(|error| error.to_string())
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TerminalLinkTarget {
    Url(String),
    Path(PathBuf),
}

const BLOCKED_LINK_EXTENSIONS: &[&str] = &[
    "exe", "bat", "cmd", "com", "msi", "msp", "scr", "pif", "hta", "vbs", "vbe", "wsf", "wsh",
    "msc", "cpl", "reg", "jse",
];

fn has_url_scheme(value: &str) -> bool {
    let Some((scheme, _)) = value.split_once(':') else {
        return false;
    };
    let mut chars = scheme.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    scheme.len() >= 2
        && first.is_ascii_alphabetic()
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.'))
}

fn normalize_file_url(raw: &str) -> String {
    let replaced = raw.replace('\\', "/");
    let lower = replaced.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("file://") {
        let original_rest = &replaced[7..];
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return format!("file:///{original_rest}");
        }
    }
    replaced
}

fn strip_numeric_location(value: &str) -> Option<&str> {
    if let Some(base) = value.strip_suffix(')') {
        if let Some((prefix, inner)) = base.rsplit_once('(') {
            if !prefix.is_empty()
                && !inner.is_empty()
                && inner.split(',').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
                && inner.split(',').count() <= 2
            {
                return Some(prefix);
            }
        }
    }
    let mut current = value;
    let mut stripped = false;
    for _ in 0..2 {
        let Some((prefix, suffix)) = current.rsplit_once(':') else {
            break;
        };
        if prefix.len() <= 1 || suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
            break;
        }
        current = prefix;
        stripped = true;
    }
    if stripped { Some(current) } else { None }
}

fn expand_home_path(candidate: &str, home: Option<&std::path::Path>) -> PathBuf {
    if let Some(rest) = candidate.strip_prefix("~/").or_else(|| candidate.strip_prefix("~\\")) {
        if let Some(home) = home {
            return home.join(rest);
        }
    }
    PathBuf::from(candidate)
}

fn resolve_local_link_path(
    workspace: &std::path::Path,
    home: Option<&std::path::Path>,
    raw: &str,
) -> CommandResult<PathBuf> {
    if raw.starts_with("\\\\") || raw.starts_with("//") {
        return Err("Percorso di rete non consentito".to_string());
    }
    let mut candidates = vec![raw];
    if let Some((before_hash, _)) = raw.split_once('#') {
        if !before_hash.is_empty() {
            candidates.push(before_hash);
            if let Some(without_loc) = strip_numeric_location(before_hash) {
                candidates.push(without_loc);
            }
        }
    }
    if let Some(without_loc) = strip_numeric_location(raw) {
        candidates.push(without_loc);
    }

    for candidate in candidates {
        let expanded = expand_home_path(candidate, home);
        let full = if expanded.is_absolute() {
            expanded
        } else {
            workspace.join(expanded)
        };
        if let Ok(canonical) = dunce::canonicalize(&full) {
            if !canonical.is_dir() {
                if let Some(ext) = canonical.extension().and_then(|value| value.to_str()) {
                    let lower = ext.to_ascii_lowercase();
                    if BLOCKED_LINK_EXTENSIONS.contains(&lower.as_str()) {
                        return Err(format!("Apertura diretta non consentita per file .{lower}"));
                    }
                }
            }
            return Ok(canonical);
        }
    }

    Err(format!("File non trovato: {raw}"))
}

fn resolve_terminal_link(
    workspace: &std::path::Path,
    home: Option<&std::path::Path>,
    raw: &str,
) -> CommandResult<TerminalLinkTarget> {
    let mut value = raw.trim();
    if let Some(inner) = value.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
        value = inner.trim();
    }
    if let Some(inner) = value
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .or_else(|| value.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
    {
        value = inner.trim();
    }
    if value.is_empty() || value.chars().any(char::is_control) {
        return Err("Collegamento non valido".to_string());
    }

    let lower = value.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let parsed = url::Url::parse(value).map_err(|_| "URL non valido".to_string())?;
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
            return Err("URL non valido".to_string());
        }
        return Ok(TerminalLinkTarget::Url(parsed.to_string()));
    }

    if lower.starts_with("file:") {
        let normalized = normalize_file_url(value);
        let mut parsed =
            url::Url::parse(&normalized).map_err(|_| "Collegamento file non valido".to_string())?;
        parsed.set_fragment(None);
        parsed.set_query(None);
        let path = parsed
            .to_file_path()
            .map_err(|_| "Percorso file non valido".to_string())?;
        let canonical = resolve_local_link_path(workspace, home, &path.to_string_lossy())?;
        return Ok(TerminalLinkTarget::Path(canonical));
    }

    if has_url_scheme(value) {
        return Err("Tipo di collegamento non supportato".to_string());
    }

    let canonical = resolve_local_link_path(workspace, home, value)?;
    Ok(TerminalLinkTarget::Path(canonical))
}

#[tauri::command]
pub async fn open_terminal_link(app: AppHandle, target: String) -> CommandResult<()> {
    let workspace = app.state::<AppState>().workspace_root();
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = resolve_terminal_link(&workspace, home.as_deref(), &target)?;
        let opener = tauri_plugin_opener::OpenerExt::opener(&app);
        match resolved {
            TerminalLinkTarget::Url(url) => opener
                .open_url(url, None::<String>)
                .map_err(|error| error.to_string()),
            TerminalLinkTarget::Path(path) => opener
                .open_path(path.display().to_string(), None::<String>)
                .map_err(|error| error.to_string()),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn create_workspace(
    app: AppHandle,
    parent: String,
    name: String,
    open: bool,
) -> CommandResult<String> {
    let name = validate_project_name(&name)?;
    tauri::async_runtime::spawn_blocking(move || {
        let parent = dunce::canonicalize(&parent).map_err(|error| error.to_string())?;
        if !parent.is_dir() {
            return Err("la cartella padre non esiste".to_string());
        }
        let path = parent.join(name);
        if path.exists() {
            return Err("esiste già una cartella con questo nome".to_string());
        }
        std::fs::create_dir(&path).map_err(|error| error.to_string())?;
        let canonical = dunce::canonicalize(&path).map_err(|error| error.to_string())?;
        if open {
            apply_workspace(&app, canonical.clone())?;
        }
        Ok(canonical.display().to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn open_new_window(workspace: Option<String>) -> CommandResult<()> {
    let exe = std::env::current_exe()
        .map_err(|error| format!("impossibile trovare l'eseguibile: {error}"))?;
    let mut command = std::process::Command::new(exe);
    command
        .env_remove("DEV_WORKSPACE")
        .env_remove("HELMCODE_WORKSPACE")
        .env_remove("HELMCODE_START_EMPTY");
    if let Some(workspace) = workspace {
        let canonical = dunce::canonicalize(&workspace).map_err(|error| error.to_string())?;
        if !canonical.is_dir() {
            return Err("la cartella del progetto non esiste".into());
        }
        command.env("HELMCODE_WORKSPACE", canonical);
    } else {
        command.env("HELMCODE_START_EMPTY", "1");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("impossibile aprire una nuova finestra: {error}"))
}

#[tauri::command]
pub fn startup_empty_requested() -> bool {
    std::env::var_os("HELMCODE_START_EMPTY").is_some()
}

fn pick_folder_path(app: &AppHandle, title: &str) -> CommandResult<Option<PathBuf>> {
    let picked = app.dialog().file().set_title(title).blocking_pick_folder();
    let Some(path) = picked else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|error| error.to_string())?;
    let canonical = dunce::canonicalize(&path).map_err(|error| error.to_string())?;
    Ok(Some(canonical))
}

fn validate_project_name(name: &str) -> CommandResult<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("inserisci un nome per il progetto".to_string());
    }
    if name == "." || name == ".." || name.ends_with('.') || name.ends_with(' ') {
        return Err("nome progetto non valido".to_string());
    }
    if name.chars().any(|ch| {
        ch.is_control() || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
    }) {
        return Err("il nome non può contenere caratteri speciali".to_string());
    }
    Ok(name.to_string())
}

#[tauri::command]
pub async fn list_directory(state: State<'_, AppState>, path: String) -> CommandResult<Vec<DirEntry>> {
    let workspace = state.workspace_root();
    tauri::async_runtime::spawn_blocking(move || {
        fs_util::list_entries(&workspace, &path).map_err(|error| error.to_string())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn create_entry(state: State<'_, AppState>, expected_workspace: String, parent: String, name: String, is_dir: bool) -> CommandResult<DirEntry> {
    let workspace = state.workspace_root();
    if workspace != std::path::Path::new(&expected_workspace) { return Err("Il progetto è cambiato: riprova".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        fs_util::create_entry(&workspace, &parent, &name, is_dir).map_err(|error| format!("{error:#}"))
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn import_dropped_file(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> CommandResult<()> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Contenuto del file non valido".into());
    };
    let bytes = bytes.clone();
    let header = |name: &str| -> CommandResult<String> {
        let raw = request.headers().get(name).and_then(|value| value.to_str().ok())
            .ok_or_else(|| format!("Intestazione mancante: {name}"))?;
        url::form_urlencoded::parse(format!("v={raw}").as_bytes())
            .next()
            .map(|(_, value)| value.into_owned())
            .ok_or_else(|| format!("Intestazione non valida: {name}"))
    };
    let expected_workspace = header("x-helmcode-workspace")?;
    let parent = header("x-helmcode-parent")?;
    let name = header("x-helmcode-name")?;
    let workspace = state.workspace_root();
    if workspace != std::path::Path::new(&expected_workspace) {
        return Err("Il progetto è cambiato: riprova".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        fs_util::import_file(&workspace, &parent, &name, &bytes).map(|_| ()).map_err(|error| format!("{error:#}"))
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn read_file_text(state: State<'_, AppState>, path: String) -> CommandResult<String> {
    let workspace = state.workspace_root();
    tauri::async_runtime::spawn_blocking(move || {
        fs_util::read_text(&workspace, &path).map_err(|error| error.to_string())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn save_file(app: AppHandle, expected_workspace: String, path: String, content: String) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _operation = state.file_operations.lock().map_err(|_| "Operazione file non disponibile".to_string())?;
        let workspace = state.workspace.read().map_err(|_| "Progetto non disponibile".to_string())?;
        if workspace.as_path() != std::path::Path::new(&expected_workspace) {
            return Err("Il progetto è cambiato: riprova".into());
        }
        fs_util::write_text(&workspace, &path, &content).map_err(|error| error.to_string())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn pty_create(
    app: AppHandle,
    id: String,
    rows: u16,
    cols: u16,
    agent: Option<String>,
) -> CommandResult<()> {
    let workspace = app.state::<AppState>().workspace_root();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        {
            let manager = state
                .pty
                .lock()
                .map_err(|_| "terminali non disponibili".to_string())?;
            if manager.contains(&id) {
                return Err(format!("terminale già esistente: {id}"));
            }
            if state.workspace_root() != workspace {
                return Err("Il progetto è cambiato: riprova".into());
            }
        }
        // Spawn PowerShell/ConPTY outside the global PtyManager lock so other
        // open terminals never stall while a new session starts.
        let session = std::sync::Arc::new(
            crate::pty::session::PtySession::start(
                &app,
                &id,
                &workspace,
                rows,
                cols,
                agent.as_deref(),
            )
            .map_err(|error| error.to_string())?,
        );
        let mut manager = state
            .pty
            .lock()
            .map_err(|_| "terminali non disponibili".to_string())?;
        if state.workspace_root() != workspace {
            return Err("Il progetto è cambiato: riprova".into());
        }
        manager.insert(id, session).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn pty_write(app: AppHandle, id: String, data: String) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let session = {
            let manager = state
                .pty
                .lock()
                .map_err(|_| "terminali non disponibili".to_string())?;
            manager
                .get(&id)
                .ok_or_else(|| format!("terminale non trovato: {id}"))?
        };
        session.write(&data).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn pty_resize(
    app: AppHandle,
    id: String,
    rows: u16,
    cols: u16,
) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let session = {
            let manager = state
                .pty
                .lock()
                .map_err(|_| "terminali non disponibili".to_string())?;
            manager
                .get(&id)
                .ok_or_else(|| format!("terminale non trovato: {id}"))?
        };
        session.resize(rows, cols).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn pty_snapshot(app: AppHandle, id: String) -> CommandResult<Vec<u8>> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let session = state.pty.lock().ok().and_then(|manager| manager.get(&id));
        Ok(session.map(|s| s.snapshot()).unwrap_or_default())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn pty_close(app: AppHandle, id: String) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let removed = {
            let mut manager = state
                .pty
                .lock()
                .map_err(|_| "terminali non disponibili".to_string())?;
            manager.close(&id)
        };
        drop(removed);
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn accept_diff(
    app: AppHandle,
    state: State<'_, AppState>,
    diff_id: String,
) -> CommandResult<String> {
    let workspace = state.workspace_root();
    let path = {
        let mut delta = state
            .delta
            .lock()
            .map_err(|_| "revisioni non disponibili".to_string())?;
        delta
            .accept(&workspace, &diff_id)
            .map_err(|error| error.to_string())?
    };
    let _ = app.emit(
        "diff-resolved",
        json!({ "id": diff_id, "path": path, "status": "accepted" }),
    );
    Ok(path)
}

#[tauri::command]
pub fn reject_diff(
    app: AppHandle,
    state: State<'_, AppState>,
    diff_id: String,
) -> CommandResult<String> {
    let path = {
        let mut delta = state
            .delta
            .lock()
            .map_err(|_| "revisioni non disponibili".to_string())?;
        delta.reject(&diff_id).map_err(|error| error.to_string())?
    };
    let _ = app.emit(
        "diff-resolved",
        json!({ "id": diff_id, "path": path, "status": "rejected" }),
    );
    Ok(path)
}

#[tauri::command]
pub async fn run_agent_prompt(
    app: AppHandle,
    state: State<'_, AppState>,
    prompt: String,
) -> CommandResult<()> {
    if prompt.trim().is_empty() {
        return Err("il prompt è vuoto".to_string());
    }
    if state.agent_busy.swap(true, Ordering::SeqCst) {
        return Err("l'agente è già in esecuzione".to_string());
    }

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = agent::run(app_handle.clone(), prompt).await;
        if let Err(error) = result {
            agent::emit(
                &app_handle,
                json!({ "kind": "error", "message": error.to_string() }),
            );
        }
        app_handle
            .state::<AppState>()
            .agent_busy
            .store(false, Ordering::SeqCst);
        agent::emit(&app_handle, json!({ "kind": "done" }));
    });

    Ok(())
}

#[tauri::command]
pub fn get_agent_config() -> Value {
    AgentConfig::from_env().public_json()
}

#[tauri::command]
pub async fn search_text(
    state: State<'_, AppState>,
    query: String,
    case_sensitive: bool,
    options: Option<SearchOptions>,
    documents: Option<Vec<SearchDocument>>,
    replacement: Option<String>,
    path: Option<String>,
) -> CommandResult<Vec<SearchMatch>> {
    let workspace = state.workspace_root();
    tauri::async_runtime::spawn_blocking(move || {
        let options = options.unwrap_or(SearchOptions { case_sensitive, ..Default::default() });
        search::search_with_options(&workspace, &query, &options, &documents.unwrap_or_default(), replacement.as_deref(), 200, path.as_deref())
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn replace_text(app: AppHandle, expected_workspace: String, request: ReplaceRequest, documents: Vec<SearchDocument>) -> CommandResult<ReplaceResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _operation = state.file_operations.lock().map_err(|_| "Operazione file non disponibile".to_string())?;
        let workspace = state.workspace.read().map_err(|_| "Progetto non disponibile".to_string())?;
        if workspace.as_path() != std::path::Path::new(&expected_workspace) { return Err("Il progetto è cambiato: riprova".into()); }
        let result = search::replace(&workspace, &request, &documents).map_err(|error| format!("{error:#}"))?;
        let paths: Vec<_> = result.documents.iter().map(|doc| doc.path.clone()).collect();
        let _ = app.emit("fs-changed", json!({ "workspace": expected_workspace, "paths": paths }));
        Ok(result)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn search_files(state: State<'_, AppState>, query: String) -> CommandResult<Vec<FileMatch>> {
    let workspace = state.workspace_root();
    tauri::async_runtime::spawn_blocking(move || search::search_files(&workspace, &query, 200))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn workspace_tasks(state: State<'_, AppState>) -> CommandResult<WorkspaceTasks> {
    let workspace = state.workspace_root();
    tauri::async_runtime::spawn_blocking(move || tasks::detect(&workspace))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn git_status(state: State<'_, AppState>) -> CommandResult<GitStatus> {
    let workspace = state.workspace_root();
    tauri::async_runtime::spawn_blocking(move || git::status(&workspace))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn lsp_open_file(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    text: String,
) -> CommandResult<()> {
    let workspace = state.workspace_root();
    tauri::async_runtime::spawn_blocking(move || {
        let (_,_,document)=lsp_document(&app,&workspace.to_string_lossy(),&path)?;
        if let Some(document)=document { document.sync(&text).map_err(|error|error.to_string())?; }
        Ok(())
    }).await.map_err(|error|error.to_string())?
}

fn lsp_document(app: &AppHandle, expected_workspace: &str, path: &str) -> CommandResult<(PathBuf, PathBuf, Option<crate::lsp::DocumentClient>)> {
    let state = app.state::<AppState>();
    let workspace = state.workspace_root();
    if workspace != std::path::Path::new(expected_workspace) { return Err("Il progetto è cambiato: riprova".into()); }
    let absolute = fs_util::resolve_workspace_path(&workspace, path).map_err(|error| error.to_string())?;
    let mut manager = state.lsp.lock().map_err(|_| "LSP non disponibile".to_string())?;
    if state.workspace_root() != workspace { return Err("Il progetto è cambiato: riprova".into()); }
    let document = manager.document(app, &workspace, &absolute).map_err(|error| format!("{error:#}"))?;
    Ok((workspace,absolute,document))
}

#[tauri::command]
pub async fn lsp_sync_file(app: AppHandle, expected_workspace: String, path: String, text: String) -> CommandResult<crate::lsp::LanguageStatus> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = std::path::Path::new(&expected_workspace);
        let absolute = workspace.join(&path);
        match lsp_document(&app,&expected_workspace,&path) {
            Ok((workspace,absolute,Some(document))) => match document.sync(&text) {
                Ok(()) => Ok(crate::lsp::status_for(&workspace,&absolute,"ready",None)),
                Err(error) => Ok(crate::lsp::status_for(&workspace,&absolute,"error",Some(format!("{error:#}")))),
            },
            Ok((workspace,absolute,None)) => Ok(crate::lsp::status_for(&workspace,&absolute,"unsupported",None)),
            Err(message) if app.state::<AppState>().workspace_root() == workspace => Ok(crate::lsp::status_for(workspace,&absolute,"missing",Some(message))),
            Err(message) => Err(message),
        }
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn lsp_completion(app: AppHandle, expected_workspace: String, path: String, text: String, line: u32, character: u32, trigger_character: Option<String>) -> CommandResult<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_,_,document) = lsp_document(&app,&expected_workspace,&path)?;
        match document {
            Some(document) => document.complete(&text,line,character,trigger_character.as_deref()).map_err(|error|format!("{error:#}")),
            None => Ok(Value::Null),
        }
    }).await.map_err(|error|error.to_string())?
}

#[tauri::command]
pub async fn lsp_navigate(app: AppHandle, expected_workspace: String, path: String, text: String, line: u32, character: u32, kind: String) -> CommandResult<Vec<crate::lsp::NavigationTarget>> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_,_,document) = lsp_document(&app,&expected_workspace,&path)?;
        match document {
            Some(document) => document.navigate(&text,line,character,&kind).map_err(|error|format!("{error:#}")),
            None => Err("Nessun language server configurato per questo linguaggio".into()),
        }
    }).await.map_err(|error|error.to_string())?
}

#[tauri::command]
pub async fn lsp_save_file(app: AppHandle, expected_workspace: String, path: String, text: String) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_,_,document) = lsp_document(&app,&expected_workspace,&path)?;
        if let Some(document) = document { document.save(&text).map_err(|error|format!("{error:#}"))?; }
        Ok(())
    }).await.map_err(|error|error.to_string())?
}

#[tauri::command]
pub async fn lsp_close_file(app: AppHandle, expected_workspace: String, path: String) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state=app.state::<AppState>();
        let workspace=state.workspace_root();
        if workspace != std::path::Path::new(&expected_workspace) { return Ok(()); }
        let absolute=fs_util::resolve_workspace_path(&workspace,&path).map_err(|error|error.to_string())?;
        let manager=state.lsp.lock().map_err(|_|"LSP non disponibile".to_string())?;
        manager.close(&absolute).map_err(|error|error.to_string())
    }).await.map_err(|error|error.to_string())?
}

#[tauri::command]
pub async fn lsp_read_target(app: AppHandle, expected_workspace: String, path: String) -> CommandResult<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state=app.state::<AppState>();
        if state.workspace_root() != std::path::Path::new(&expected_workspace) { return Err("Il progetto è cambiato: riprova".into()); }
        if crate::lsp::is_virtual_jdt_uri(&path) {
            let client = {
                let manager=state.lsp.lock().map_err(|_|"LSP non disponibile".to_string())?;
                manager.virtual_target(&path).map_err(|error|format!("{error:#}"))?
            };
            return client.read(&path).map_err(|error|format!("{error:#}"));
        }
        let manager=state.lsp.lock().map_err(|_|"LSP non disponibile".to_string())?;
        manager.read_target(std::path::Path::new(&path)).map_err(|error|format!("{error:#}"))
    }).await.map_err(|error|error.to_string())?
}

#[tauri::command]
pub async fn lsp_install_server(app: AppHandle, server_id: String) -> CommandResult<String> {
    let message = crate::lsp::install_server(&app, &server_id)
        .await
        .map_err(|error| format!("{error:#}"))?;
    if let Ok(mut manager) = app.state::<AppState>().lsp.lock() {
        manager.clear_failures();
    }
    Ok(message)
}

fn restart_watcher(
    app: &AppHandle,
    state: &AppState,
    workspace: &std::path::Path,
) -> anyhow::Result<()> {
    {
        let mut watcher = state
            .watcher
            .lock()
            .map_err(|_| anyhow::anyhow!("watcher non disponibile"))?;
        *watcher = None;
    }
    if should_watch(workspace) {
        let watcher = WorkspaceWatcher::start(app, workspace)?;
        let mut guard = state
            .watcher
            .lock()
            .map_err(|_| anyhow::anyhow!("watcher non disponibile"))?;
        *guard = Some(watcher);
    }
    Ok(())
}

fn apply_workspace(app: &AppHandle, workspace: PathBuf) -> CommandResult<()> {
    let state = app.state::<AppState>();
    state.set_workspace(workspace.clone());
    {
        let mut delta = state
            .delta
            .lock()
            .map_err(|_| "revisioni non disponibili".to_string())?;
        *delta = DeltaManager::new();
    }
    {
        let mut lsp = state
            .lsp
            .lock()
            .map_err(|_| "LSP non disponibile".to_string())?;
        *lsp = LspManager::new();
    }
    let removed_ptys = {
        let mut pty = state
            .pty
            .lock()
            .map_err(|_| "terminali non disponibili".to_string())?;
        pty.close_all()
    };
    drop(removed_ptys);
    if let Err(error) = restart_watcher(app, &state, &workspace) {
        eprintln!("watcher non avviato: {error}");
    }
    let _ = app.emit("workspace-changed", workspace.display().to_string());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{resolve_terminal_link, validate_project_name, TerminalLinkTarget};
    use std::fs;
    use std::path::PathBuf;
    use uuid::Uuid;

    fn temp_workspace() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("helmcode-links-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dunce::canonicalize(dir).unwrap()
    }

    #[test]
    fn accepts_plain_project_names() {
        assert_eq!(validate_project_name(" demo ").unwrap(), "demo");
        assert_eq!(validate_project_name("my-app_2").unwrap(), "my-app_2");
    }

    #[test]
    fn rejects_paths_and_windows_specials() {
        for name in ["", "  ", ".", "..", "a/b", "a\\b", "CON:", "a?", "bad."] {
            assert!(validate_project_name(name).is_err(), "{name}");
        }
    }

    #[test]
    fn resolves_http_and_https_terminal_links() {
        let workspace = temp_workspace();
        assert_eq!(
            resolve_terminal_link(&workspace, None, "https://example.com/docs?a=1#top").unwrap(),
            TerminalLinkTarget::Url("https://example.com/docs?a=1#top".to_string())
        );
        assert_eq!(
            resolve_terminal_link(&workspace, None, "http://localhost:1420/").unwrap(),
            TerminalLinkTarget::Url("http://localhost:1420/".to_string())
        );
        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn resolves_file_urls_with_fragments_spaces_and_line_numbers() {
        let workspace = temp_workspace();
        let nested = workspace.join("My Notes");
        fs::create_dir_all(&nested).unwrap();
        let file = nested.join("plan.md");
        fs::write(&file, "# Plan\n").unwrap();
        let canonical = dunce::canonicalize(&file).unwrap();

        let file_url = url::Url::from_file_path(&canonical).unwrap().to_string();
        assert_eq!(
            resolve_terminal_link(&workspace, None, &format!("{file_url}#L10-L20")).unwrap(),
            TerminalLinkTarget::Path(canonical.clone())
        );
        assert_eq!(
            resolve_terminal_link(&workspace, None, &format!("{file_url}:12:4")).unwrap(),
            TerminalLinkTarget::Path(canonical.clone())
        );
        assert_eq!(
            resolve_terminal_link(&workspace, None, &canonical.display().to_string()).unwrap(),
            TerminalLinkTarget::Path(canonical.clone())
        );
        assert_eq!(
            resolve_terminal_link(&workspace, None, "My Notes/plan.md#L5").unwrap(),
            TerminalLinkTarget::Path(canonical.clone())
        );
        assert_eq!(
            resolve_terminal_link(&workspace, None, "My Notes/plan.md(5,2)").unwrap(),
            TerminalLinkTarget::Path(canonical.clone())
        );

        #[cfg(windows)]
        {
            let two_slash = format!("file://{}", canonical.display().to_string().replace('\\', "/"));
            assert_eq!(
                resolve_terminal_link(&workspace, None, &two_slash).unwrap(),
                TerminalLinkTarget::Path(canonical.clone())
            );
        }

        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn expands_home_relative_links_and_blocks_unsafe_targets() {
        let workspace = temp_workspace();
        let home = temp_workspace();
        let artifact = home.join("notes.md");
        fs::write(&artifact, "hello").unwrap();
        let canonical = dunce::canonicalize(&artifact).unwrap();

        assert_eq!(
            resolve_terminal_link(&workspace, Some(&home), "~/notes.md").unwrap(),
            TerminalLinkTarget::Path(canonical)
        );

        let batch = workspace.join("run.bat");
        fs::write(&batch, "@echo off\n").unwrap();
        assert!(resolve_terminal_link(&workspace, Some(&home), "run.bat").is_err());
        assert!(resolve_terminal_link(&workspace, Some(&home), "javascript:alert(1)").is_err());
        assert!(resolve_terminal_link(&workspace, Some(&home), "data:text/html,hi").is_err());
        assert!(resolve_terminal_link(&workspace, Some(&home), "\\\\server\\share\\a.md").is_err());
        assert!(resolve_terminal_link(&workspace, Some(&home), "does-not-exist.md").is_err());

        let _ = fs::remove_dir_all(workspace);
        let _ = fs::remove_dir_all(home);
    }
}

//! ImageView session manager, frame cache/preload pipeline, and `cvatframe://` protocol handler.

use std::path::{Path, PathBuf};
use serde_json::{json, Value};
use tauri::{
    http::{Request, Response},
    AppHandle, Runtime, State, UriSchemeContext, UriSchemeResponder,
};

use crate::AppState;

/// Per-module state owned by `imageview` (expandable in Stage 2 without editing `lib.rs`).
pub struct ImageViewState {
    pub cache_dir: PathBuf,
}

impl ImageViewState {
    pub fn new(user_data_dir: &Path) -> Self {
        Self {
            cache_dir: user_data_dir.join("cache").join("imageview-v1"),
        }
    }
}

/// Asynchronous custom URI scheme handler for `cvatframe://` frame streaming.
pub fn handle_cvatframe_protocol<R: Runtime>(
    _ctx: UriSchemeContext<'_, R>,
    _request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let response = Response::builder()
        .status(501)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Access-Control-Allow-Origin", "*")
        .body(b"Not implemented yet: cvatframe protocol".to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()));
    responder.respond(response);
}

#[tauri::command]
pub async fn viewer_open(
    _request: Value,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Err("Not implemented yet: viewer_open".to_string())
}

#[tauri::command]
pub async fn viewer_frame(
    _request: Value,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Err("Not implemented yet: viewer_frame".to_string())
}

#[tauri::command]
pub async fn viewer_cancel(
    _request: Value,
    _state: State<'_, AppState>,
) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
pub async fn viewer_close(
    _session_id: String,
    _state: State<'_, AppState>,
) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
pub async fn viewer_cache(
    _request: Value,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Err("Not implemented yet: viewer_cache".to_string())
}

#[tauri::command]
pub async fn viewer_preload(
    _session_id: String,
    _options: Option<Value>,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Err("Not implemented yet: viewer_preload".to_string())
}

#[tauri::command]
pub async fn viewer_preload_status(
    _session_id: String,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Ok(json!({
        "state": "idle",
        "total": 0,
        "completed": 0,
        "failed": 0,
        "message": "",
    }))
}

#[tauri::command]
pub async fn viewer_prefetch_window(
    _request: Value,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<(), String> {
    Ok(())
}

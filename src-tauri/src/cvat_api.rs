//! CVAT API proxy, DPAPI PAT storage, dataset cache, backup helpers, and app info/updater commands.

use std::path::{Path, PathBuf};
use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::AppState;

/// Per-module state owned by `cvat_api` (expandable in Stage 2 without editing `lib.rs`).
pub struct CvatApiState {
    pub user_data_dir: PathBuf,
}

impl CvatApiState {
    pub fn new(user_data_dir: &Path) -> Self {
        Self {
            user_data_dir: user_data_dir.to_path_buf(),
        }
    }
}

#[tauri::command]
pub async fn app_info(
    app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    let executable_path = std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(json!({
        "version": app.package_info().version.to_string(),
        "executablePath": executable_path,
        "lastUpdate": Value::Null,
        "autoUpdate": true,
    }))
}

#[tauri::command]
pub async fn app_update_set_auto(
    enabled: bool,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Ok(json!({ "autoUpdate": enabled }))
}

#[tauri::command]
pub async fn app_update_check(
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Err("Not implemented yet: app_update_check".to_string())
}

#[tauri::command]
pub async fn app_update_install(
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Err("Not implemented yet: app_update_install".to_string())
}

#[tauri::command]
pub async fn cvat_request(
    _request: Value,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Err("Not implemented yet: cvat_request".to_string())
}

#[tauri::command]
pub async fn cvat_dataset_cache_get(
    _key: String,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Ok(Value::Null)
}

#[tauri::command]
pub async fn cvat_dataset_cache_set(
    _key: String,
    _data: Value,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<bool, String> {
    Err("Not implemented yet: cvat_dataset_cache_set".to_string())
}

#[tauri::command]
pub async fn cvat_token_get(
    _server_url: Option<String>,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    Ok(None)
}

#[tauri::command]
pub async fn cvat_token_set(
    _token: Option<String>,
    _server_url: Option<String>,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<(), String> {
    Err("Not implemented yet: cvat_token_set".to_string())
}

#[tauri::command]
pub async fn cvat_token_has_default(
    _state: State<'_, AppState>,
) -> Result<bool, String> {
    Ok(false)
}

#[tauri::command]
pub async fn cvat_backup_save(
    _payload: Value,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Err("Not implemented yet: cvat_backup_save".to_string())
}

#[tauri::command]
pub async fn cvat_backup_open_folder(
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<(), String> {
    Err("Not implemented yet: cvat_backup_open_folder".to_string())
}

//! Google Drive OAuth2 PKCE/loopback sign-in, encrypted DPAPI config persistence, and ZIP upload.

use std::path::{Path, PathBuf};
use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::AppState;

/// Per-module state owned by `gdrive` (expandable in Stage 2 without editing `lib.rs`).
pub struct GDriveState {
    pub auth_file_path: PathBuf,
}

impl GDriveState {
    pub fn new(user_data_dir: &Path) -> Self {
        Self {
            auth_file_path: user_data_dir.join("gdrive-auth.bin"),
        }
    }
}

#[tauri::command]
pub async fn gdrive_status(
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Ok(json!({
        "configured": false,
        "connected": false,
        "userEmail": "",
        "userName": "",
        "clientId": "",
        "hasClientSecret": false,
        "defaultFolderUrl": "",
        "defaultFolderId": "",
    }))
}

#[tauri::command]
pub async fn gdrive_config_set(
    _config: Option<Value>,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Err("Not implemented yet: gdrive_config_set".to_string())
}

#[tauri::command]
pub async fn gdrive_auth_start(
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Err("Not implemented yet: gdrive_auth_start".to_string())
}

#[tauri::command]
pub async fn gdrive_auth_signout(
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Err("Not implemented yet: gdrive_auth_signout".to_string())
}

#[tauri::command]
pub async fn gdrive_upload_zip(
    _payload: Value,
    _app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<Value, String> {
    Err("Not implemented yet: gdrive_upload_zip".to_string())
}

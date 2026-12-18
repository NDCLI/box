pub mod cvat_api;
pub mod dpapi;
pub mod gdrive;
pub mod imageview;

use std::path::PathBuf;
use tauri::Manager;

pub struct AppState {
    pub user_data_dir: PathBuf,
    pub http_client: reqwest::Client,
    pub cvat: cvat_api::CvatApiState,
    pub imageview: imageview::ImageViewState,
    pub gdrive: gdrive::GDriveState,
}

impl AppState {
    pub fn new(user_data_dir: PathBuf) -> Self {
        let http_client = reqwest::Client::builder()
            .user_agent("CVAT-Tools/1.2.66")
            .build()
            .unwrap_or_default();

        let cvat = cvat_api::CvatApiState::new(&user_data_dir);
        let imageview = imageview::ImageViewState::new(&user_data_dir);
        let gdrive = gdrive::GDriveState::new(&user_data_dir);

        Self {
            user_data_dir,
            http_client,
            cvat,
            imageview,
            gdrive,
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let user_data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("com.ndcli.cvatboxcounter"));
            let _ = std::fs::create_dir_all(&user_data_dir);
            app.manage(AppState::new(user_data_dir));
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol(
            "cvatframe",
            imageview::handle_cvatframe_protocol,
        )
        .invoke_handler(tauri::generate_handler![
            cvat_api::app_info,
            cvat_api::app_update_set_auto,
            cvat_api::app_update_check,
            cvat_api::app_update_install,
            cvat_api::cvat_request,
            cvat_api::cvat_dataset_cache_get,
            cvat_api::cvat_dataset_cache_set,
            cvat_api::cvat_token_get,
            cvat_api::cvat_token_set,
            cvat_api::cvat_token_has_default,
            cvat_api::cvat_backup_save,
            cvat_api::cvat_backup_open_folder,
            imageview::viewer_open,
            imageview::viewer_frame,
            imageview::viewer_cancel,
            imageview::viewer_close,
            imageview::viewer_cache,
            imageview::viewer_preload,
            imageview::viewer_preload_status,
            imageview::viewer_prefetch_window,
            gdrive::gdrive_status,
            gdrive::gdrive_config_set,
            gdrive::gdrive_auth_start,
            gdrive::gdrive_auth_signout,
            gdrive::gdrive_upload_zip,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

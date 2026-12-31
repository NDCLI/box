pub mod cvat_api;
pub mod dpapi;
pub mod exporter;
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
            .user_agent("CVAT-Tools/1.2.84")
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

            #[cfg(all(not(debug_assertions), not(feature = "imageview-only")))]
            {
                let app_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                    let state = app_handle.state::<AppState>();
                    let user_data_dir = state.cvat.user_data_dir.clone();
                    let legacy_dir = state.cvat.legacy_electron_dir.clone();
                    let auto_update = tokio::task::spawn_blocking(move || {
                        cvat_api::read_updater_settings(&user_data_dir, legacy_dir.as_deref())
                            .auto_update
                    })
                    .await
                    .unwrap_or(false);
                    if auto_update {
                        let _ = cvat_api::check_or_install_github_update(
                            &app_handle,
                            &state.http_client,
                            &state.cvat,
                            false,
                        )
                        .await;
                    }
                });
            }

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
            gdrive::gdrive_ensure_valid,
            gdrive::gdrive_upload_zip,
            gdrive::gdrive_upload_zip_file,
            exporter::export_pick_folder,
            exporter::export_pick_save_zip,
            exporter::export_write_relative_file,
            exporter::export_save_binary_file,
            exporter::export_open_path,
            exporter::export_alloc_temp_zip_path,
            exporter::export_open_external_url,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                let state = app_handle.state::<AppState>();
                let cache = std::sync::Arc::clone(&state.imageview.cache);
                tauri::async_runtime::block_on(async move {
                    let _ = cache.flush_index_now().await;
                });
            }
        });
}

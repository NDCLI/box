//! Native Windows folder/file pickers (PowerShell WinForms STA) and safe local file/directory writer
//! for the Sorted Neighbor Image Downloader & Exporter.

use std::path::{Component, Path, PathBuf};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::gdrive::base64_decode;

const MAX_EXPORT_FILE_BYTES: usize = 1536 * 1024 * 1024; // 1.5 GiB ceiling for single ZIP save

#[derive(Debug, Deserialize)]
pub struct ExportPickZipRequest {
    #[serde(rename = "defaultName", default)]
    pub default_name: Option<String>,
    #[serde(rename = "initialDir", default)]
    pub initial_dir: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ExportWriteFileRequest {
    #[serde(rename = "baseDir")]
    pub base_dir: String,
    #[serde(rename = "relativePath")]
    pub relative_path: String,
    #[serde(rename = "dataBase64")]
    pub data_base64: String,
}

#[derive(Debug, Deserialize)]
pub struct ExportSaveBinaryFileRequest {
    #[serde(rename = "targetPath")]
    pub target_path: String,
    #[serde(rename = "dataBase64")]
    pub data_base64: String,
    #[serde(default)]
    pub append: bool,
}

#[derive(Debug, Serialize)]
pub struct ExportWriteResult {
    pub path: String,
    pub bytes: usize,
}

/// Validates and joins a relative export path beneath `base_dir`, strictly rejecting
/// any parent traversal (`..`), root/prefix injection, or invalid characters.
pub fn resolve_safe_export_subpath(base_dir: &Path, relative_path: &str) -> Result<PathBuf, String> {
    if !base_dir.is_absolute() {
        return Err("Thư mục đích phải là đường dẫn tuyệt đối.".to_string());
    }
    let trimmed = relative_path.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return Err("Đường dẫn tệp xuất trống.".to_string());
    }

    let rel = Path::new(&trimmed);
    let mut joined = base_dir.to_path_buf();
    let mut depth = 0usize;

    for comp in rel.components() {
        match comp {
            Component::Normal(os) => {
                let seg = os.to_string_lossy();
                let clean = seg.trim();
                if clean.is_empty() || clean == "." || clean == ".." {
                    return Err("Đường dẫn tệp xuất không hợp lệ.".to_string());
                }
                if clean
                    .chars()
                    .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || c.is_control())
                {
                    return Err(format!("Tên tệp chứa ký tự không hợp lệ: {clean}"));
                }
                joined.push(clean);
                depth += 1;
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("Không cho phép đường dẫn vượt khỏi thư mục đích.".to_string());
            }
        }
    }

    if depth == 0 {
        return Err("Đường dẫn tệp xuất không hợp lệ.".to_string());
    }
    Ok(joined)
}

pub fn write_relative_file_sync(
    base_dir: &Path,
    relative_path: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    if bytes.len() > MAX_EXPORT_FILE_BYTES {
        return Err("Kích thước tệp vượt quá giới hạn cho phép.".to_string());
    }
    let target = resolve_safe_export_subpath(base_dir, relative_path)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Không thể tạo thư mục xuất dữ liệu: {e}"))?;
    }
    std::fs::write(&target, bytes).map_err(|e| format!("Không thể ghi tệp xuất dữ liệu: {e}"))?;
    Ok(target)
}

pub fn write_target_file_sync(
    target: &Path,
    bytes: &[u8],
    append: bool,
) -> Result<PathBuf, String> {
    if !target.is_absolute() {
        return Err("Đường dẫn lưu tệp phải là đường dẫn tuyệt đối.".to_string());
    }
    if bytes.len() > MAX_EXPORT_FILE_BYTES {
        return Err("Kích thước tệp vượt quá giới hạn cho phép.".to_string());
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Không thể tạo thư mục lưu tệp: {e}"))?;
    }
    if append {
        use std::io::Write as _;
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(target)
            .map_err(|e| format!("Không thể mở tệp để ghi tiếp: {e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("Không thể ghi tiếp dữ liệu vào tệp: {e}"))?;
    } else {
        std::fs::write(target, bytes).map_err(|e| format!("Không thể lưu tệp: {e}"))?;
    }
    Ok(target.to_path_buf())
}

#[cfg(windows)]
fn pick_folder_dialog_sync(initial_dir: Option<&str>) -> Result<Option<String>, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = 'Chọn thư mục lưu ảnh và metadata từ CVAT'
$dlg.ShowNewFolderButton = $true
if ($env:CVAT_PICK_INIT_DIR -and (Test-Path -LiteralPath $env:CVAT_PICK_INIT_DIR)) {
  $dlg.SelectedPath = $env:CVAT_PICK_INIT_DIR
}
$res = $dlg.ShowDialog()
if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {
  [Console]::Write($dlg.SelectedPath)
}
"#;

    let mut cmd = std::process::Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
    ])
    .creation_flags(CREATE_NO_WINDOW);

    if let Some(dir) = initial_dir.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.env("CVAT_PICK_INIT_DIR", dir);
    }

    let output = cmd
        .output()
        .map_err(|e| format!("Không mở được hộp thoại chọn thư mục: {e}"))?;
    if !output.status.success() {
        return Err("Hộp thoại chọn thư mục gặp lỗi.".to_string());
    }
    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if path.is_empty() {
        Ok(None)
    } else {
        Ok(Some(path))
    }
}

#[cfg(not(windows))]
fn pick_folder_dialog_sync(_initial_dir: Option<&str>) -> Result<Option<String>, String> {
    Err("Hộp thoại chọn thư mục gốc chỉ hỗ trợ trên Windows. Hãy nhập đường dẫn thư mục trực tiếp.".to_string())
}

#[cfg(windows)]
fn pick_save_zip_dialog_sync(
    default_name: Option<&str>,
    initial_dir: Option<&str>,
) -> Result<Option<String>, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.SaveFileDialog
$dlg.Title = 'Lưu gói ảnh & metadata CVAT (.zip)'
$dlg.Filter = 'ZIP Archive (*.zip)|*.zip'
$dlg.DefaultExt = 'zip'
$dlg.AddExtension = $true
$dlg.OverwritePrompt = $true
if ($env:CVAT_PICK_INIT_DIR -and (Test-Path -LiteralPath $env:CVAT_PICK_INIT_DIR)) {
  $dlg.InitialDirectory = $env:CVAT_PICK_INIT_DIR
}
if ($env:CVAT_PICK_DEFAULT_NAME) {
  $dlg.FileName = $env:CVAT_PICK_DEFAULT_NAME
}
$res = $dlg.ShowDialog()
if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.FileName) {
  [Console]::Write($dlg.FileName)
}
"#;

    let mut cmd = std::process::Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
    ])
    .creation_flags(CREATE_NO_WINDOW);

    if let Some(dir) = initial_dir.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.env("CVAT_PICK_INIT_DIR", dir);
    }
    if let Some(name) = default_name.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.env("CVAT_PICK_DEFAULT_NAME", name);
    }

    let output = cmd
        .output()
        .map_err(|e| format!("Không mở được hộp thoại lưu tệp ZIP: {e}"))?;
    if !output.status.success() {
        return Err("Hộp thoại lưu tệp ZIP gặp lỗi.".to_string());
    }
    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if path.is_empty() {
        Ok(None)
    } else {
        Ok(Some(path))
    }
}

#[cfg(not(windows))]
fn pick_save_zip_dialog_sync(
    _default_name: Option<&str>,
    _initial_dir: Option<&str>,
) -> Result<Option<String>, String> {
    Err("Hộp thoại lưu tệp chỉ hỗ trợ trên Windows.".to_string())
}

#[tauri::command]
pub async fn export_pick_folder(initial_dir: Option<String>) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || pick_folder_dialog_sync(initial_dir.as_deref()))
        .await
        .map_err(|e| format!("Lỗi chọn thư mục: {e}"))?
}

#[tauri::command]
pub async fn export_pick_save_zip(request: Option<ExportPickZipRequest>) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        let default_name = request.as_ref().and_then(|r| r.default_name.as_deref());
        let initial_dir = request.as_ref().and_then(|r| r.initial_dir.as_deref());
        pick_save_zip_dialog_sync(default_name, initial_dir)
    })
    .await
    .map_err(|e| format!("Lỗi chọn đường dẫn lưu ZIP: {e}"))?
}

#[tauri::command]
pub async fn export_write_relative_file(
    request: ExportWriteFileRequest,
) -> Result<ExportWriteResult, String> {
    tokio::task::spawn_blocking(move || {
        let bytes = base64_decode(&request.data_base64)?;
        let base = PathBuf::from(request.base_dir.trim());
        let written = write_relative_file_sync(&base, &request.relative_path, &bytes)?;
        Ok(ExportWriteResult {
            path: written.to_string_lossy().into_owned(),
            bytes: bytes.len(),
        })
    })
    .await
    .map_err(|e| format!("Lỗi ghi tệp xuất: {e}"))?
}

#[tauri::command]
pub async fn export_save_binary_file(
    request: ExportSaveBinaryFileRequest,
) -> Result<ExportWriteResult, String> {
    tokio::task::spawn_blocking(move || {
        let bytes = base64_decode(&request.data_base64)?;
        let target = PathBuf::from(request.target_path.trim());
        let written = write_target_file_sync(&target, &bytes, request.append)?;
        Ok(ExportWriteResult {
            path: written.to_string_lossy().into_owned(),
            bytes: bytes.len(),
        })
    })
    .await
    .map_err(|e| format!("Lỗi lưu tệp: {e}"))?
}

#[tauri::command]
pub async fn export_open_path(path: String) -> Result<Value, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        return Err("Đường dẫn trống.".to_string());
    }
    let target = PathBuf::from(&trimmed);
    let to_open = if target.is_file() {
        target.parent().map(Path::to_path_buf).unwrap_or(target)
    } else {
        target
    };
    if !to_open.exists() {
        return Err("Thư mục không tồn tại.".to_string());
    }
    open::that(&to_open).map_err(|e| format!("Không thể mở thư mục: {e}"))?;
    Ok(json!({ "opened": to_open.to_string_lossy() }))
}

/// Opens an http(s) URL in the OS default browser (WebView2 ignores `target="_blank"`).
pub fn validate_external_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|_| "URL không hợp lệ.".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Chỉ cho phép mở liên kết http/https.".to_string());
    }
    Ok(parsed)
}

#[tauri::command]
pub async fn export_open_external_url(url: String) -> Result<(), String> {
    let parsed = validate_external_url(&url)?;
    open::that(parsed.as_str()).map_err(|e| format!("Không thể mở trình duyệt: {e}"))
}

#[tauri::command]
pub async fn export_alloc_temp_zip_path(filename: Option<String>) -> Result<String, String> {
    let raw = filename.unwrap_or_else(|| "cvat_export.zip".to_string());
    let safe_leaf: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let clean_leaf = if safe_leaf.to_ascii_lowercase().ends_with(".zip") {
        safe_leaf
    } else {
        format!("{safe_leaf}.zip")
    };
    let dir = std::env::temp_dir().join("CVAT-Tools").join("gdrive-staging");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Không thể tạo thư mục đệm tải lên Drive: {e}"))?;
    let path = dir.join(format!("{}-{}", uuid::Uuid::new_v4(), clean_leaf));
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn safe_export_subpath_blocks_traversal_and_writes_nested_files() {
        let base = std::env::temp_dir().join(format!("cvat-export-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();

        assert!(resolve_safe_export_subpath(&base, "../outside.jpg").is_err());
        assert!(resolve_safe_export_subpath(&base, "images/../../secret.txt").is_err());
        assert!(resolve_safe_export_subpath(&base, "").is_err());

        let written =
            write_relative_file_sync(&base, "bundle_1/images/camA/001.jpg", b"jpeg-bytes").unwrap();
        assert!(written.exists());
        assert_eq!(std::fs::read(&written).unwrap(), b"jpeg-bytes");

        // Append mode for chunked ZIP writing
        let zip_path = base.join("out.zip");
        write_target_file_sync(&zip_path, b"PK\x03\x04", false).unwrap();
        write_target_file_sync(&zip_path, b"-more", true).unwrap();
        assert_eq!(std::fs::read(&zip_path).unwrap(), b"PK\x03\x04-more");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn external_url_only_allows_http_and_https() {
        assert!(validate_external_url("https://drive.google.com/file/d/abc/view").is_ok());
        assert!(validate_external_url("http://example.com").is_ok());
        assert!(validate_external_url("file:///C:/Windows/System32/calc.exe").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("not a url").is_err());
    }
}

//! Google Drive OAuth2 PKCE/loopback sign-in, encrypted DPAPI config persistence, and ZIP upload.
//! 100% faithful port of `desktop/google-drive.cjs`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use url::Url;
use uuid::Uuid;

use crate::cvat_api::resolve_legacy_electron_dir;
use crate::dpapi;
use crate::AppState;

const GOOGLE_DRIVE_BIN_FILENAME: &str = "google-drive.bin";
const LEGACY_GDRIVE_AUTH_FILENAME: &str = "gdrive-auth.bin";

const OAUTH_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const OAUTH_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const DRIVE_ABOUT_URL: &str =
    "https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)";
const DRIVE_FILES_URL: &str = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD_URL: &str = "https://www.googleapis.com/upload/drive/v3/files";
const DRIVE_SCOPE: &str = "https://www.googleapis.com/auth/drive";

const TOKEN_REFRESH_BUFFER_MS: i64 = 60_000;
const DEFAULT_AUTH_TIMEOUT_SECS: u64 = 3 * 60;

const BASE64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// RFC 4648 URL-safe Base64 encoder without padding (`base64url` for PKCE S256).
pub(crate) fn base64url_encode_nopad(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(BASE64URL_ALPHABET[((triple >> 18) & 0x3F) as usize] as char);
        out.push(BASE64URL_ALPHABET[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64URL_ALPHABET[((triple >> 6) & 0x3F) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(BASE64URL_ALPHABET[(triple & 0x3F) as usize] as char);
        }
    }
    out
}

/// Decodes standard or URL-safe Base64 (ignoring whitespace and optional `=` padding).
pub(crate) fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' | b'-' => Some(62),
            b'/' | b'_' => Some(63),
            _ => None,
        }
    }

    let mut clean = Vec::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_whitespace() || b == b'=' {
            continue;
        }
        let v = val(b).ok_or_else(|| "Dữ liệu base64 không hợp lệ.".to_string())?;
        clean.push(v);
    }

    if clean.len() % 4 == 1 {
        return Err("Độ dài dữ liệu base64 không hợp lệ.".to_string());
    }

    let mut out = Vec::with_capacity((clean.len() * 3) / 4);
    for chunk in clean.chunks(4) {
        let b0 = chunk[0] as u32;
        let b1 = chunk[1] as u32;
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let b3 = if chunk.len() > 3 { chunk[3] as u32 } else { 0 };
        let triple = (b0 << 18) | (b1 << 12) | (b2 << 6) | b3;

        out.push(((triple >> 16) & 0xFF) as u8);
        if chunk.len() > 2 {
            out.push(((triple >> 8) & 0xFF) as u8);
        }
        if chunk.len() > 3 {
            out.push((triple & 0xFF) as u8);
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
struct StoredGDriveTokens {
    #[serde(rename = "accessToken", default)]
    access_token: String,
    #[serde(rename = "refreshToken", default)]
    refresh_token: String,
    #[serde(rename = "expiresAt", default)]
    expires_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub(crate) struct StoredGDriveData {
    #[serde(rename = "clientId", default)]
    pub client_id: String,
    #[serde(rename = "clientSecret", default)]
    pub client_secret: String,
    #[serde(rename = "defaultFolderUrl", default)]
    pub default_folder_url: String,
    #[serde(rename = "defaultFolderId", alias = "folderId", default)]
    pub default_folder_id: String,
    #[serde(rename = "accessToken", default)]
    pub access_token: String,
    #[serde(rename = "refreshToken", default)]
    pub refresh_token: String,
    #[serde(rename = "expiresAt", default)]
    pub expires_at: i64,
    #[serde(rename = "userEmail", alias = "email", default)]
    pub user_email: String,
    #[serde(rename = "userName", default)]
    pub user_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tokens: Option<StoredGDriveTokens>,
}

impl StoredGDriveData {
    fn normalized(mut self) -> Self {
        if let Some(toks) = self.tokens.take() {
            if self.access_token.is_empty() && !toks.access_token.is_empty() {
                self.access_token = toks.access_token;
            }
            if self.refresh_token.is_empty() && !toks.refresh_token.is_empty() {
                self.refresh_token = toks.refresh_token;
            }
            if self.expires_at == 0 && toks.expires_at > 0 {
                self.expires_at = toks.expires_at;
            }
        }
        if self.default_folder_id.is_empty() && !self.default_folder_url.is_empty() {
            self.default_folder_id = extract_drive_folder_id(&self.default_folder_url);
        }
        self
    }

    fn parse_flexible(raw: &str) -> Option<Self> {
        let val: Value = serde_json::from_str(raw).ok()?;
        let obj = val.as_object()?;

        let get_str = |keys: &[&str]| -> String {
            for k in keys {
                if let Some(s) = obj.get(*k).and_then(Value::as_str) {
                    if !s.is_empty() {
                        return s.to_string();
                    }
                }
            }
            String::new()
        };

        let parse_i64 = |v: Option<&Value>| -> i64 {
            match v {
                Some(Value::Number(n)) => n
                    .as_i64()
                    .or_else(|| n.as_f64().filter(|f| f.is_finite()).map(|f| f as i64))
                    .unwrap_or(0),
                _ => 0,
            }
        };

        let mut access_token = get_str(&["accessToken"]);
        let mut refresh_token = get_str(&["refreshToken"]);
        let mut expires_at = parse_i64(obj.get("expiresAt"));

        if let Some(tokens_obj) = obj.get("tokens").and_then(Value::as_object) {
            if access_token.is_empty() {
                if let Some(s) = tokens_obj
                    .get("accessToken")
                    .or_else(|| tokens_obj.get("access_token"))
                    .and_then(Value::as_str)
                {
                    access_token = s.to_string();
                }
            }
            if refresh_token.is_empty() {
                if let Some(s) = tokens_obj
                    .get("refreshToken")
                    .or_else(|| tokens_obj.get("refresh_token"))
                    .and_then(Value::as_str)
                {
                    refresh_token = s.to_string();
                }
            }
            if expires_at == 0 {
                expires_at = parse_i64(
                    tokens_obj
                        .get("expiresAt")
                        .or_else(|| tokens_obj.get("expiry_date")),
                );
            }
        }

        let default_folder_url = get_str(&["defaultFolderUrl", "folderUrl"]);
        let mut default_folder_id = get_str(&["defaultFolderId", "folderId"]);
        if default_folder_id.is_empty() && !default_folder_url.is_empty() {
            default_folder_id = extract_drive_folder_id(&default_folder_url);
        }

        Some(
            Self {
                client_id: get_str(&["clientId"]),
                client_secret: get_str(&["clientSecret"]),
                default_folder_url,
                default_folder_id,
                access_token,
                refresh_token,
                expires_at,
                user_email: get_str(&["userEmail", "email"]),
                user_name: get_str(&["userName"]),
                tokens: None,
            }
            .normalized(),
        )
    }

    fn to_persisted_json(&self) -> Value {
        json!({
            "clientId": self.client_id,
            "clientSecret": self.client_secret,
            "folderId": self.default_folder_id,
            "defaultFolderUrl": self.default_folder_url,
            "defaultFolderId": self.default_folder_id,
            "accessToken": self.access_token,
            "refreshToken": self.refresh_token,
            "expiresAt": self.expires_at,
            "email": self.user_email,
            "userEmail": self.user_email,
            "userName": self.user_name,
            "tokens": {
                "accessToken": self.access_token,
                "refreshToken": self.refresh_token,
                "expiresAt": self.expires_at,
            }
        })
    }
}

struct CachedStore {
    loaded: bool,
    data: StoredGDriveData,
}

/// Per-module state owned by `gdrive`.
pub struct GDriveState {
    pub auth_file_path: PathBuf,
    pub legacy_electron_dir: Option<PathBuf>,
    store: Mutex<CachedStore>,
    active_sign_in: Arc<AtomicBool>,
}

impl GDriveState {
    pub fn new(user_data_dir: &Path) -> Self {
        let legacy_electron_dir = resolve_legacy_electron_dir(user_data_dir);
        Self {
            auth_file_path: user_data_dir.join(GOOGLE_DRIVE_BIN_FILENAME),
            legacy_electron_dir,
            store: Mutex::new(CachedStore {
                loaded: false,
                data: StoredGDriveData::default(),
            }),
            active_sign_in: Arc::new(AtomicBool::new(false)),
        }
    }

    #[cfg(test)]
    fn with_dirs(user_data_dir: &Path, legacy_electron_dir: Option<PathBuf>) -> Self {
        Self {
            auth_file_path: user_data_dir.join(GOOGLE_DRIVE_BIN_FILENAME),
            legacy_electron_dir,
            store: Mutex::new(CachedStore {
                loaded: false,
                data: StoredGDriveData::default(),
            }),
            active_sign_in: Arc::new(AtomicBool::new(false)),
        }
    }

    fn candidate_read_paths(&self) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        paths.push(self.auth_file_path.clone());
        if let Some(parent) = self.auth_file_path.parent() {
            let sibling_legacy = parent.join(LEGACY_GDRIVE_AUTH_FILENAME);
            if sibling_legacy != self.auth_file_path {
                paths.push(sibling_legacy);
            }
        }
        if let Some(ref legacy_dir) = self.legacy_electron_dir {
            paths.push(legacy_dir.join(GOOGLE_DRIVE_BIN_FILENAME));
            paths.push(legacy_dir.join(LEGACY_GDRIVE_AUTH_FILENAME));
        }
        paths
    }

    async fn load_state(&self) -> StoredGDriveData {
        let mut guard = self.store.lock().await;
        if guard.loaded {
            return guard.data.clone();
        }
        guard.loaded = true;
        if !dpapi::is_encryption_available() {
            guard.data = StoredGDriveData::default();
            return guard.data.clone();
        }

        for candidate in self.candidate_read_paths() {
            if let Ok(encrypted) = std::fs::read(&candidate) {
                let candidate_dir = candidate.parent().unwrap_or_else(|| Path::new("."));
                if let Ok(raw) = dpapi::decrypt_string_from_dir(&encrypted, candidate_dir) {
                    if let Some(parsed) = StoredGDriveData::parse_flexible(&raw) {
                        guard.data = parsed.clone();
                        // If loaded from a fallback path, persist to primary `google-drive.bin`
                        if candidate != self.auth_file_path {
                            if let Ok(json_str) = serde_json::to_string(&parsed.to_persisted_json())
                            {
                                if let Ok(re_enc) = dpapi::encrypt_string(&json_str) {
                                    if let Some(parent) = self.auth_file_path.parent() {
                                        let _ = std::fs::create_dir_all(parent);
                                    }
                                    let _ = std::fs::write(&self.auth_file_path, re_enc);
                                }
                            }
                        }
                        return parsed;
                    }
                }
            }
        }

        guard.data = StoredGDriveData::default();
        guard.data.clone()
    }

    async fn persist_state(&self, next: StoredGDriveData) -> Result<StoredGDriveData, String> {
        if !dpapi::is_encryption_available() {
            return Err(
                "Windows không hỗ trợ mã hóa thông tin Google Drive trên thiết bị này.".to_string(),
            );
        }
        let normalized = next.normalized();
        let serialized = serde_json::to_string(&normalized.to_persisted_json())
            .map_err(|e| format!("Không thể mã hóa cấu hình Google Drive: {e}"))?;
        let encrypted = dpapi::encrypt_string(&serialized)?;

        if let Some(parent) = self.auth_file_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Không thể tạo thư mục lưu cấu hình Google Drive: {e}"))?;
        }
        std::fs::write(&self.auth_file_path, encrypted)
            .map_err(|e| format!("Không thể lưu file cấu hình Google Drive: {e}"))?;

        let mut guard = self.store.lock().await;
        guard.loaded = true;
        guard.data = normalized.clone();
        Ok(normalized)
    }
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn is_valid_folder_id(s: &str) -> bool {
    s.len() >= 10
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Extracts a Google Drive Folder ID from a URL or raw ID string, matching `extractDriveFolderId` in `desktop/google-drive.cjs`.
pub fn extract_drive_folder_id(input: &str) -> String {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let Ok(parsed) = Url::parse(trimmed) else {
            return String::new();
        };
        let Some(host) = parsed.host_str() else {
            return String::new();
        };
        if !host.eq_ignore_ascii_case("drive.google.com") {
            return String::new();
        }

        let segments: Vec<&str> = parsed.path().split('/').collect();
        for window in segments.windows(2) {
            if window[0] == "folders" && is_valid_folder_id(window[1]) {
                return window[1].to_string();
            }
        }

        for (k, v) in parsed.query_pairs() {
            if k == "id" {
                let id_trim = v.trim();
                if is_valid_folder_id(id_trim) {
                    return id_trim.to_string();
                }
            }
        }
        return String::new();
    }

    if is_valid_folder_id(trimmed) {
        trimmed.to_string()
    } else {
        String::new()
    }
}

fn format_status(current: &StoredGDriveData, now_ms: i64) -> Value {
    let configured = !current.client_id.is_empty();
    let connected = !current.refresh_token.is_empty()
        || (!current.access_token.is_empty() && current.expires_at > now_ms);
    json!({
        "configured": configured,
        "connected": connected,
        "userEmail": current.user_email,
        "userName": current.user_name,
        "clientId": current.client_id,
        "hasClientSecret": !current.client_secret.is_empty(),
        "defaultFolderUrl": current.default_folder_url,
        "defaultFolderId": current.default_folder_id,
    })
}

pub(crate) fn build_multipart_related_body(
    metadata: &Value,
    binary_data: &[u8],
    boundary: Option<&str>,
) -> (String, Vec<u8>) {
    let generated;
    let b = match boundary {
        Some(custom) => custom,
        None => {
            generated = format!("cvat_drive_{}", Uuid::new_v4().simple());
            &generated
        }
    };
    let meta_json = serde_json::to_string(metadata).unwrap_or_else(|_| "{}".to_string());
    let header = format!(
        "--{b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta_json}\r\n--{b}\r\nContent-Type: application/zip\r\n\r\n"
    );
    let footer = format!("\r\n--{b}--");

    let mut body = Vec::with_capacity(header.len() + binary_data.len() + footer.len());
    body.extend_from_slice(header.as_bytes());
    body.extend_from_slice(binary_data);
    body.extend_from_slice(footer.as_bytes());

    (format!("multipart/related; boundary={b}"), body)
}

fn escape_drive_query_value(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "\\'")
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn render_callback_html(ok: bool, title: &str, message: &str) -> String {
    let accent = if ok { "#22c55e" } else { "#ef4444" };
    let badge = if ok {
        "Google Drive Connected"
    } else {
        "Google Drive Auth Error"
    };
    let escaped_title = escape_html(title);
    let escaped_message = escape_html(message);

    format!(
        "<!doctype html>
<html lang=\"vi\">
<head>
  <meta charset=\"utf-8\" />
  <title>{escaped_title}</title>
  <style>
    body {{ font-family: system-ui, -apple-system, Segoe UI, sans-serif; background: #0b1020; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }}
    .card {{ max-width: 460px; padding: 28px 32px; border-radius: 14px; background: #121a30; border: 1px solid #243154; box-shadow: 0 20px 45px rgba(0,0,0,0.45); }}
    .badge {{ display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: {accent}22; color: {accent}; margin-bottom: 12px; }}
    h1 {{ margin: 0 0 10px; font-size: 20px; }}
    p {{ margin: 0; color: #94a3b8; line-height: 1.5; font-size: 14px; }}
  </style>
</head>
<body>
  <div class=\"card\">
    <div class=\"badge\">{badge}</div>
    <h1>{escaped_title}</h1>
    <p>{escaped_message}</p>
  </div>
</body>
</html>"
    )
}

struct ParsedGoogleError {
    message: String,
    oauth_error: String,
}

async fn parse_google_error_response(
    response: reqwest::Response,
    fallback_message: &str,
) -> ParsedGoogleError {
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    let parsed: Option<Value> = if text.is_empty() {
        None
    } else {
        serde_json::from_str(&text).ok()
    };

    let mut detail = String::new();
    let mut oauth_error = String::new();

    if let Some(ref p) = parsed {
        if let Some(s) = p.get("error").and_then(Value::as_str) {
            oauth_error = s.to_string();
        } else if let Some(s) = p
            .get("error")
            .and_then(|e| e.get("status"))
            .and_then(Value::as_str)
        {
            oauth_error = s.to_string();
        }

        if let Some(desc) = p.get("error_description").and_then(Value::as_str) {
            detail = desc.to_string();
        } else if let Some(msg) = p
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
        {
            detail = msg.to_string();
        } else if let Some(err_str) = p.get("error").and_then(Value::as_str) {
            detail = err_str.to_string();
        }
    }

    if detail.is_empty() {
        detail = text.trim().to_string();
    }

    let message = if !detail.is_empty() {
        format!("{fallback_message}: {detail}")
    } else {
        format!("{fallback_message} (HTTP {status}).")
    };

    ParsedGoogleError {
        message,
        oauth_error,
    }
}

struct GoogleEndpoints<'a> {
    auth_url: &'a str,
    token_url: &'a str,
    about_url: &'a str,
    files_url: &'a str,
    upload_url: &'a str,
}

impl Default for GoogleEndpoints<'static> {
    fn default() -> Self {
        Self {
            auth_url: OAUTH_AUTH_URL,
            token_url: OAUTH_TOKEN_URL,
            about_url: DRIVE_ABOUT_URL,
            files_url: DRIVE_FILES_URL,
            upload_url: DRIVE_UPLOAD_URL,
        }
    }
}

async fn save_config_inner(
    gdrive: &GDriveState,
    config: Option<&Value>,
    now_ms: i64,
) -> Result<Value, String> {
    let current = gdrive.load_state().await;
    let obj = config.and_then(Value::as_object);

    let client_id = match obj.and_then(|o| o.get("clientId")).and_then(Value::as_str) {
        Some(s) => s.trim().to_string(),
        None => current.client_id.clone(),
    };

    let supplied_secret = obj
        .and_then(|o| o.get("clientSecret"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let client_secret = if !supplied_secret.is_empty() {
        supplied_secret.to_string()
    } else {
        current.client_secret.clone()
    };

    let default_folder_url = match obj
        .and_then(|o| o.get("defaultFolderUrl").or_else(|| o.get("folderId")))
        .and_then(Value::as_str)
    {
        Some(s) => s.trim().to_string(),
        None => current.default_folder_url.clone(),
    };

    let mut default_folder_id = String::new();
    if !default_folder_url.is_empty() {
        default_folder_id = extract_drive_folder_id(&default_folder_url);
        if default_folder_id.is_empty() {
            return Err("Link hoặc ID thư mục Google Drive mặc định không hợp lệ.".to_string());
        }
    }

    let client_changed = !current.client_id.is_empty() && client_id != current.client_id;
    let next = if client_changed {
        StoredGDriveData {
            client_id,
            client_secret,
            default_folder_url,
            default_folder_id,
            access_token: String::new(),
            refresh_token: String::new(),
            expires_at: 0,
            user_email: String::new(),
            user_name: String::new(),
            tokens: None,
        }
    } else {
        StoredGDriveData {
            client_id,
            client_secret,
            default_folder_url,
            default_folder_id,
            ..current
        }
    };

    let saved = gdrive.persist_state(next).await?;
    Ok(format_status(&saved, now_ms))
}

async fn sign_out_inner(gdrive: &GDriveState, now_ms: i64) -> Result<Value, String> {
    let current = gdrive.load_state().await;
    let saved = gdrive
        .persist_state(StoredGDriveData {
            access_token: String::new(),
            refresh_token: String::new(),
            expires_at: 0,
            user_email: String::new(),
            user_name: String::new(),
            ..current
        })
        .await?;
    Ok(format_status(&saved, now_ms))
}

async fn ensure_access_token_inner(
    gdrive: &GDriveState,
    http_client: &reqwest::Client,
    endpoints: &GoogleEndpoints<'_>,
    now_ms: i64,
) -> Result<String, String> {
    let current = gdrive.load_state().await;
    if !current.access_token.is_empty() && current.expires_at > now_ms + TOKEN_REFRESH_BUFFER_MS {
        return Ok(current.access_token);
    }
    if current.refresh_token.is_empty() || current.client_id.is_empty() {
        return Err("Chưa đăng nhập Google Drive hoặc phiên đăng nhập đã hết hạn.".to_string());
    }

    let mut form_pairs = vec![
        ("client_id", current.client_id.clone()),
        ("refresh_token", current.refresh_token.clone()),
        ("grant_type", "refresh_token".to_string()),
    ];
    if !current.client_secret.is_empty() {
        form_pairs.push(("client_secret", current.client_secret.clone()));
    }

    let body = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(form_pairs.iter().map(|(k, v)| (*k, v.as_str())))
        .finish();

    let response = http_client
        .post(endpoints.token_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Không thể làm mới token Google Drive: {e}"))?;

    if !response.status().is_success() {
        let parsed_err =
            parse_google_error_response(response, "Không thể làm mới token Google Drive").await;
        if parsed_err.oauth_error == "invalid_grant" {
            let _ = gdrive
                .persist_state(StoredGDriveData {
                    access_token: String::new(),
                    refresh_token: String::new(),
                    expires_at: 0,
                    user_email: String::new(),
                    user_name: String::new(),
                    ..current
                })
                .await;
        }
        return Err(parsed_err.message);
    }

    let token_data: Value = response
        .json()
        .await
        .map_err(|e| format!("Phản hồi Google OAuth không hợp lệ: {e}"))?;
    let access_token = token_data
        .get("access_token")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if access_token.is_empty() {
        return Err("Google OAuth không trả về access token hợp lệ.".to_string());
    }

    let expires_in_secs = token_data
        .get("expires_in")
        .and_then(Value::as_i64)
        .filter(|&v| v > 0)
        .unwrap_or(3600);
    let expires_at = now_ms + expires_in_secs * 1000;
    let refresh_token = token_data
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| current.refresh_token.clone());

    gdrive
        .persist_state(StoredGDriveData {
            access_token: access_token.clone(),
            refresh_token,
            expires_at,
            ..current
        })
        .await?;

    Ok(access_token)
}

fn generate_pkce_verifier_and_state() -> (String, String, String) {
    let mut verifier_bytes = [0u8; 32];
    verifier_bytes[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    verifier_bytes[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    let code_verifier = base64url_encode_nopad(&verifier_bytes);

    let mut hasher = Sha256::new();
    hasher.update(code_verifier.as_bytes());
    let code_challenge = base64url_encode_nopad(&hasher.finalize());

    let expected_state = hex::encode(Uuid::new_v4().as_bytes());
    (code_verifier, code_challenge, expected_state)
}

async fn write_http_response(
    stream: &mut tokio::net::TcpStream,
    status_code: u16,
    content_type: &str,
    body: &str,
) {
    let reason = match status_code {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        _ => "Internal Server Error",
    };
    let resp = format!(
        "HTTP/1.1 {status_code} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
}

async fn sign_in_inner<F>(
    gdrive: &GDriveState,
    http_client: &reqwest::Client,
    endpoints: &GoogleEndpoints<'_>,
    auth_timeout: Duration,
    open_url: F,
) -> Result<Value, String>
where
    F: FnOnce(&str) -> Result<(), String>,
{
    let current = gdrive.load_state().await;
    if current.client_id.is_empty() {
        return Err("Chưa cấu hình Google OAuth Client ID.".to_string());
    }

    if gdrive
        .active_sign_in
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(
            "Đang có một phiên đăng nhập Google Drive khác đang chờ xác nhận.".to_string(),
        );
    }

    struct ActiveSignInGuard(Arc<AtomicBool>);
    impl Drop for ActiveSignInGuard {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }
    let _active_guard = ActiveSignInGuard(Arc::clone(&gdrive.active_sign_in));

    let (code_verifier, code_challenge, expected_state) = generate_pkce_verifier_and_state();

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Không thể mở cổng xác thực cục bộ: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Không đọc được địa chỉ cổng xác thực: {e}"))?
        .port();

    let redirect_uri = format!("http://127.0.0.1:{port}/oauth2callback");
    let mut auth_url = Url::parse(endpoints.auth_url)
        .map_err(|e| format!("URL xác thực Google không hợp lệ: {e}"))?;
    auth_url
        .query_pairs_mut()
        .append_pair("client_id", &current.client_id)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", DRIVE_SCOPE)
        .append_pair("access_type", "offline")
        .append_pair("prompt", "consent")
        .append_pair("code_challenge", &code_challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", &expected_state);

    open_url(auth_url.as_str())?;

    let flow = async {
        loop {
            let (mut stream, _) = listener
                .accept()
                .await
                .map_err(|e| format!("Lỗi nhận phản hồi xác thực OAuth: {e}"))?;

            let mut buf = vec![0u8; 8192];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                continue;
            }
            let req_text = String::from_utf8_lossy(&buf[..n]);
            let first_line = req_text.lines().next().unwrap_or_default();
            let raw_target = first_line.split_whitespace().nth(1).unwrap_or("/");
            let Ok(request_url) = Url::parse(&format!("http://127.0.0.1{raw_target}")) else {
                write_http_response(&mut stream, 400, "text/plain; charset=utf-8", "Bad request")
                    .await;
                continue;
            };

            if request_url.path() != "/oauth2callback" {
                // Ignore `/favicon.ico` or stray probes while keeping listener alive for the real callback
                write_http_response(&mut stream, 404, "text/plain; charset=utf-8", "Not found")
                    .await;
                continue;
            }

            let mut oauth_error = String::new();
            let mut oauth_error_desc = String::new();
            let mut returned_state = String::new();
            let mut code = String::new();
            for (k, v) in request_url.query_pairs() {
                match k.as_ref() {
                    "error" => oauth_error = v.into_owned(),
                    "error_description" => oauth_error_desc = v.into_owned(),
                    "state" => returned_state = v.into_owned(),
                    "code" => code = v.into_owned(),
                    _ => {}
                }
            }

            if !oauth_error.is_empty() {
                let desc = if !oauth_error_desc.is_empty() {
                    oauth_error_desc
                } else {
                    oauth_error
                };
                let html = render_callback_html(
                    false,
                    "Đăng nhập bị từ chối",
                    &format!(
                        "Google trả về lỗi: {desc}. Bạn có thể đóng tab này và thử lại trong ứng dụng."
                    ),
                );
                write_http_response(&mut stream, 400, "text/html; charset=utf-8", &html).await;
                return Err(format!("Đăng nhập Google Drive thất bại: {desc}"));
            }

            if code.is_empty() || returned_state != expected_state {
                let html = render_callback_html(
                    false,
                    "Xác thực không hợp lệ",
                    "Thiếu mã xác thực hoặc state không khớp. Vui lòng thử đăng nhập lại từ CVAT Tools.",
                );
                write_http_response(&mut stream, 400, "text/html; charset=utf-8", &html).await;
                return Err(
                    "Xác thực OAuth không hợp lệ (state hoặc code không khớp).".to_string()
                );
            }

            let mut token_pairs = vec![
                ("code", code),
                ("client_id", current.client_id.clone()),
                ("redirect_uri", redirect_uri.clone()),
                ("grant_type", "authorization_code".to_string()),
                ("code_verifier", code_verifier.clone()),
            ];
            if !current.client_secret.is_empty() {
                token_pairs.push(("client_secret", current.client_secret.clone()));
            }
            let token_body = url::form_urlencoded::Serializer::new(String::new())
                .extend_pairs(token_pairs.iter().map(|(k, v)| (*k, v.as_str())))
                .finish();

            let token_resp = match http_client
                .post(endpoints.token_url)
                .header("Content-Type", "application/x-www-form-urlencoded")
                .body(token_body)
                .send()
                .await
            {
                Ok(r) => r,
                Err(e) => {
                    let msg = format!("Không thể đổi mã xác thực Google: {e}");
                    let html =
                        render_callback_html(false, "Không thể hoàn tất đăng nhập", &msg);
                    write_http_response(&mut stream, 500, "text/html; charset=utf-8", &html).await;
                    return Err(msg);
                }
            };

            if !token_resp.status().is_success() {
                let err = parse_google_error_response(
                    token_resp,
                    "Không thể đổi mã xác thực Google",
                )
                .await;
                let html = render_callback_html(
                    false,
                    "Không thể hoàn tất đăng nhập",
                    &err.message,
                );
                write_http_response(&mut stream, 500, "text/html; charset=utf-8", &html).await;
                return Err(err.message);
            }

            let token_data: Value = token_resp
                .json()
                .await
                .map_err(|e| format!("Phản hồi Google OAuth không hợp lệ: {e}"))?;
            let access_token = token_data
                .get("access_token")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if access_token.is_empty() {
                let msg = "Google OAuth không trả về access token.".to_string();
                let html = render_callback_html(false, "Không thể hoàn tất đăng nhập", &msg);
                write_http_response(&mut stream, 500, "text/html; charset=utf-8", &html).await;
                return Err(msg);
            }

            let now_ms = now_epoch_ms();
            let expires_in_secs = token_data
                .get("expires_in")
                .and_then(Value::as_i64)
                .filter(|&v| v > 0)
                .unwrap_or(3600);
            let expires_at = now_ms + expires_in_secs * 1000;
            let refresh_token = token_data
                .get("refresh_token")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| current.refresh_token.clone());

            let mut user_email = String::new();
            let mut user_name = String::new();
            if let Ok(about_resp) = http_client
                .get(endpoints.about_url)
                .header("Authorization", format!("Bearer {access_token}"))
                .send()
                .await
            {
                if about_resp.status().is_success() {
                    if let Ok(about_data) = about_resp.json::<Value>().await {
                        if let Some(user_obj) = about_data.get("user") {
                            user_email = user_obj
                                .get("emailAddress")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            user_name = user_obj
                                .get("displayName")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                        }
                    }
                }
            }

            let latest = gdrive.load_state().await;
            let saved = gdrive
                .persist_state(StoredGDriveData {
                    access_token,
                    refresh_token,
                    expires_at,
                    user_email: user_email.clone(),
                    user_name,
                    ..latest
                })
                .await?;

            let success_msg = if !user_email.is_empty() {
                format!(
                    "Đã kết nối tài khoản {user_email}. Bạn có thể đóng tab này và quay lại CVAT Tools."
                )
            } else {
                "Đã kết nối Google Drive. Bạn có thể đóng tab này và quay lại CVAT Tools."
                    .to_string()
            };
            let html = render_callback_html(
                true,
                "Đăng nhập Google Drive thành công",
                &success_msg,
            );
            write_http_response(&mut stream, 200, "text/html; charset=utf-8", &html).await;

            return Ok(format_status(&saved, now_ms));
        }
    };

    tokio::time::timeout(auth_timeout, flow)
        .await
        .map_err(|_| "Hết thời gian chờ đăng nhập Google Drive (3 phút).".to_string())?
}

fn extract_zip_bytes_from_payload(payload: &Value) -> Result<Vec<u8>, String> {
    let Some(obj) = payload.as_object() else {
        return Err("Dữ liệu file .zip không hợp lệ hoặc trống.".to_string());
    };

    // 1. Base64 string (`bytesBase64` or `dataBase64` or string `data`)
    for key in ["bytesBase64", "dataBase64", "data", "bytes"] {
        if let Some(b64) = obj.get(key).and_then(Value::as_str) {
            if !b64.is_empty() {
                let decoded = base64_decode(b64)?;
                if !decoded.is_empty() {
                    return Ok(decoded);
                }
            }
        }
    }

    // 2. JSON array of byte integers (`bytes` or `data`) or `{ "0": ..., "1": ... }` serialized Uint8Array
    for key in ["bytes", "data"] {
        if let Some(val) = obj.get(key) {
            if let Some(arr) = val.as_array() {
                if !arr.is_empty() {
                    let mut out = Vec::with_capacity(arr.len());
                    for item in arr {
                        let n = item
                            .as_u64()
                            .filter(|&v| v <= 255)
                            .ok_or_else(|| "Dữ liệu file .zip không hợp lệ hoặc trống.".to_string())?;
                        out.push(n as u8);
                    }
                    return Ok(out);
                }
            } else if let Some(buf_obj) = val.as_object() {
                // Node Buffer `{ type: "Buffer", data: [...] }`
                if let Some(inner_arr) = buf_obj.get("data").and_then(Value::as_array) {
                    if !inner_arr.is_empty() {
                        let mut out = Vec::with_capacity(inner_arr.len());
                        for item in inner_arr {
                            let n = item.as_u64().filter(|&v| v <= 255).ok_or_else(|| {
                                "Dữ liệu file .zip không hợp lệ hoặc trống.".to_string()
                            })?;
                            out.push(n as u8);
                        }
                        return Ok(out);
                    }
                }
                // Plain JS Uint8Array serialized via JSON.stringify (`{"0": 80, "1": 75, ...}`)
                if !buf_obj.is_empty() && buf_obj.contains_key("0") {
                    let mut out = Vec::with_capacity(buf_obj.len());
                    for idx in 0..buf_obj.len() {
                        let key_str = idx.to_string();
                        let n = buf_obj
                            .get(&key_str)
                            .and_then(Value::as_u64)
                            .filter(|&v| v <= 255)
                            .ok_or_else(|| {
                                "Dữ liệu file .zip không hợp lệ hoặc trống.".to_string()
                            })?;
                        out.push(n as u8);
                    }
                    return Ok(out);
                }
            }
        }
    }

    Err("Dữ liệu file .zip không hợp lệ hoặc trống.".to_string())
}

async fn find_existing_file_id(
    http_client: &reqwest::Client,
    files_url: &str,
    access_token: &str,
    filename: &str,
    folder_id: &str,
) -> Result<String, String> {
    let escaped_name = escape_drive_query_value(filename);
    let parent_clause = if !folder_id.is_empty() {
        format!("'{}' in parents", escape_drive_query_value(folder_id))
    } else {
        "'root' in parents".to_string()
    };
    let q = format!("name = '{escaped_name}' and trashed = false and {parent_clause}");

    let mut query_url =
        Url::parse(files_url).map_err(|e| format!("URL Google Drive Files không hợp lệ: {e}"))?;
    query_url
        .query_pairs_mut()
        .append_pair("q", &q)
        .append_pair("supportsAllDrives", "true")
        .append_pair("includeItemsFromAllDrives", "true")
        .append_pair("fields", "files(id,name)");

    let response = http_client
        .get(query_url.as_str())
        .header("Authorization", format!("Bearer {access_token}"))
        .send()
        .await
        .map_err(|e| format!("Không thể kiểm tra file trùng trên Google Drive: {e}"))?;

    if !response.status().is_success() {
        let err = parse_google_error_response(
            response,
            "Không thể kiểm tra file trùng trên Google Drive",
        )
        .await;
        return Err(err.message);
    }

    let data: Value = response
        .json()
        .await
        .map_err(|e| format!("Phản hồi tìm kiếm Google Drive không hợp lệ: {e}"))?;

    if let Some(files) = data.get("files").and_then(Value::as_array) {
        for item in files {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                if !id.is_empty() {
                    return Ok(id.to_string());
                }
            }
        }
    }

    Ok(String::new())
}

async fn upload_zip_inner(
    gdrive: &GDriveState,
    http_client: &reqwest::Client,
    endpoints: &GoogleEndpoints<'_>,
    payload: &Value,
    now_ms: i64,
) -> Result<Value, String> {
    let clean_filename = payload
        .get("filename")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();

    if clean_filename.is_empty()
        || !clean_filename.to_ascii_lowercase().ends_with(".zip")
        || clean_filename.contains('/')
        || clean_filename.contains('\\')
    {
        return Err("Tên file upload phải hợp lệ và kết thúc bằng .zip.".to_string());
    }

    let zip_bytes = extract_zip_bytes_from_payload(payload)?;
    if zip_bytes.is_empty() {
        return Err("Dữ liệu file .zip không hợp lệ hoặc trống.".to_string());
    }

    let current = gdrive.load_state().await;
    let folder_url_override = payload
        .get("folderUrl")
        .or_else(|| payload.get("folderId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();

    let folder_id = if !folder_url_override.is_empty() {
        let extracted = extract_drive_folder_id(folder_url_override);
        if extracted.is_empty() {
            return Err("Link hoặc ID thư mục Google Drive không hợp lệ.".to_string());
        }
        extracted
    } else {
        current.default_folder_id.clone()
    };

    let overwrite = payload
        .get("overwrite")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let access_token =
        ensure_access_token_inner(gdrive, http_client, endpoints, now_ms).await?;

    let existing_id = if overwrite {
        find_existing_file_id(
            http_client,
            endpoints.files_url,
            &access_token,
            clean_filename,
            &folder_id,
        )
        .await?
    } else {
        String::new()
    };

    let is_update = !existing_id.is_empty();
    let metadata = if is_update {
        json!({
            "name": clean_filename,
            "mimeType": "application/zip",
        })
    } else if !folder_id.is_empty() {
        json!({
            "name": clean_filename,
            "mimeType": "application/zip",
            "parents": [folder_id],
        })
    } else {
        json!({
            "name": clean_filename,
            "mimeType": "application/zip",
        })
    };

    let (content_type, body) = build_multipart_related_body(&metadata, &zip_bytes, None);
    let encoded_existing_id: String =
        url::form_urlencoded::byte_serialize(existing_id.as_bytes()).collect();
    let upload_url = if is_update {
        format!(
            "{}/{encoded_existing_id}?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink",
            endpoints.upload_url
        )
    } else {
        format!(
            "{}?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink",
            endpoints.upload_url
        )
    };

    let method = if is_update {
        Method::PATCH
    } else {
        Method::POST
    };

    let response = http_client
        .request(method, &upload_url)
        .header("Authorization", format!("Bearer {access_token}"))
        .header("Content-Type", content_type)
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Không thể tải file lên Google Drive: {e}"))?;

    if !response.status().is_success() {
        let err =
            parse_google_error_response(response, "Không thể tải file lên Google Drive").await;
        return Err(err.message);
    }

    let uploaded: Value = response
        .json()
        .await
        .map_err(|e| format!("Phản hồi tải file Google Drive không hợp lệ: {e}"))?;

    let id = uploaded
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or(&existing_id)
        .to_string();
    let name = uploaded
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(clean_filename)
        .to_string();
    let web_view_link = uploaded
        .get("webViewLink")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    Ok(json!({
        "id": id,
        "name": name,
        "webViewLink": web_view_link,
        "updated": is_update,
    }))
}

const RESUMABLE_CHUNK_BYTES: usize = 4 * 1024 * 1024; // 4 MiB (multiple of Google Drive's 256 KiB requirement)

async fn upload_zip_resumable_inner<F>(
    gdrive: &GDriveState,
    http_client: &reqwest::Client,
    endpoints: &GoogleEndpoints<'_>,
    payload: &Value,
    now_ms: i64,
    mut on_progress: F,
) -> Result<Value, String>
where
    F: FnMut(u64, u64, u8),
{
    let clean_filename = payload
        .get("filename")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();

    if clean_filename.is_empty()
        || !clean_filename.to_ascii_lowercase().ends_with(".zip")
        || clean_filename.contains('/')
        || clean_filename.contains('\\')
    {
        return Err("Tên file upload phải hợp lệ và kết thúc bằng .zip.".to_string());
    }

    let delete_source_after = payload
        .get("deleteSourceAfter")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let source_file_opt = payload
        .get("filePath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    let in_memory_bytes: Option<Vec<u8>> = if source_file_opt.is_none() {
        let bytes = extract_zip_bytes_from_payload(payload)?;
        if bytes.is_empty() {
            return Err("Dữ liệu file .zip không hợp lệ hoặc trống.".to_string());
        }
        Some(bytes)
    } else {
        None
    };

    let total_size: u64 = if let Some(ref p) = source_file_opt {
        let meta = std::fs::metadata(p)
            .map_err(|e| format!("Không thể đọc tệp .zip tạm để tải lên Drive: {e}"))?;
        if meta.len() == 0 {
            return Err("Dữ liệu file .zip không hợp lệ hoặc trống.".to_string());
        }
        meta.len()
    } else {
        in_memory_bytes.as_ref().map(|b| b.len() as u64).unwrap_or(0)
    };

    let current = gdrive.load_state().await;
    let folder_url_override = payload
        .get("folderUrl")
        .or_else(|| payload.get("folderId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();

    let folder_id = if !folder_url_override.is_empty() {
        let extracted = extract_drive_folder_id(folder_url_override);
        if extracted.is_empty() {
            return Err("Link hoặc ID thư mục Google Drive không hợp lệ.".to_string());
        }
        extracted
    } else {
        current.default_folder_id.clone()
    };

    let overwrite = payload
        .get("overwrite")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let access_token =
        ensure_access_token_inner(gdrive, http_client, endpoints, now_ms).await?;

    let existing_id = if overwrite {
        find_existing_file_id(
            http_client,
            endpoints.files_url,
            &access_token,
            clean_filename,
            &folder_id,
        )
        .await?
    } else {
        String::new()
    };

    let is_update = !existing_id.is_empty();
    let metadata = if is_update {
        json!({
            "name": clean_filename,
            "mimeType": "application/zip",
        })
    } else if !folder_id.is_empty() {
        json!({
            "name": clean_filename,
            "mimeType": "application/zip",
            "parents": [folder_id],
        })
    } else {
        json!({
            "name": clean_filename,
            "mimeType": "application/zip",
        })
    };

    let encoded_existing_id: String =
        url::form_urlencoded::byte_serialize(existing_id.as_bytes()).collect();
    let init_url = if is_update {
        format!(
            "{}/{encoded_existing_id}?uploadType=resumable&supportsAllDrives=true&fields=id,name,webViewLink",
            endpoints.upload_url
        )
    } else {
        format!(
            "{}?uploadType=resumable&supportsAllDrives=true&fields=id,name,webViewLink",
            endpoints.upload_url
        )
    };

    let init_method = if is_update {
        Method::PATCH
    } else {
        Method::POST
    };

    on_progress(0, total_size, 0);

    let init_resp = http_client
        .request(init_method, &init_url)
        .header("Authorization", format!("Bearer {access_token}"))
        .header("Content-Type", "application/json; charset=UTF-8")
        .header("X-Upload-Content-Type", "application/zip")
        .header("X-Upload-Content-Length", total_size.to_string())
        .body(serde_json::to_string(&metadata).unwrap_or_else(|_| "{}".to_string()))
        .send()
        .await
        .map_err(|e| format!("Không thể khởi tạo phiên tải lên Google Drive: {e}"))?;

    if !init_resp.status().is_success() {
        let err = parse_google_error_response(
            init_resp,
            "Không thể khởi tạo phiên tải lên Google Drive",
        )
        .await;
        return Err(err.message);
    }

    let session_uri = init_resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Google Drive không trả về URL phiên tải lên (Location).".to_string())?
        .to_string();

    let mut uploaded_json: Option<Value> = None;
    let mut offset: u64 = 0;

    let mut file_handle = if let Some(ref p) = source_file_opt {
        Some(
            tokio::fs::File::open(p)
                .await
                .map_err(|e| format!("Không thể mở tệp .zip để tải lên Drive: {e}"))?,
        )
    } else {
        None
    };

    while offset < total_size {
        let remaining = (total_size - offset) as usize;
        let chunk_len = remaining.min(RESUMABLE_CHUNK_BYTES);
        let chunk_bytes: Vec<u8> = if let Some(ref mut fh) = file_handle {
            let mut buf = vec![0u8; chunk_len];
            fh.read_exact(&mut buf)
                .await
                .map_err(|e| format!("Lỗi đọc dữ liệu tệp .zip khi tải lên Drive: {e}"))?;
            buf
        } else if let Some(ref mem) = in_memory_bytes {
            let start = offset as usize;
            mem[start..start + chunk_len].to_vec()
        } else {
            return Err("Dữ liệu file .zip không hợp lệ hoặc trống.".to_string());
        };

        let end_inclusive = offset + (chunk_len as u64) - 1;
        let content_range = format!("bytes {offset}-{end_inclusive}/{total_size}");

        let chunk_resp = http_client
            .put(&session_uri)
            .header("Content-Length", chunk_len.to_string())
            .header("Content-Range", content_range)
            .body(chunk_bytes)
            .send()
            .await
            .map_err(|e| format!("Không thể tải dữ liệu lên Google Drive: {e}"))?;

        let code = chunk_resp.status().as_u16();
        if code == 308 {
            // Resume Incomplete -> advance offset
            offset += chunk_len as u64;
            let pct = ((offset * 100) / total_size).min(99) as u8;
            on_progress(offset, total_size, pct);
        } else if chunk_resp.status().is_success() {
            offset += chunk_len as u64;
            let body_val: Value = chunk_resp
                .json()
                .await
                .map_err(|e| format!("Phản hồi tải file Google Drive không hợp lệ: {e}"))?;
            uploaded_json = Some(body_val);
            on_progress(total_size, total_size, 100);
            break;
        } else {
            let err =
                parse_google_error_response(chunk_resp, "Không thể tải file lên Google Drive")
                    .await;
            return Err(err.message);
        }
    }

    drop(file_handle);
    if delete_source_after {
        if let Some(ref p) = source_file_opt {
            let _ = tokio::fs::remove_file(p).await;
        }
    }

    let uploaded = uploaded_json.unwrap_or_else(|| json!({}));
    let id = uploaded
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or(&existing_id)
        .to_string();
    let name = uploaded
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(clean_filename)
        .to_string();
    let web_view_link = uploaded
        .get("webViewLink")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    Ok(json!({
        "id": id,
        "name": name,
        "webViewLink": web_view_link,
        "updated": is_update,
    }))
}

// ── Tauri IPC Commands ──────────────────────────────────────────────────────

#[tauri::command]
pub async fn gdrive_status(
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let current = state.gdrive.load_state().await;
    Ok(format_status(&current, now_epoch_ms()))
}

#[tauri::command]
pub async fn gdrive_config_set(
    config: Option<Value>,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    save_config_inner(&state.gdrive, config.as_ref(), now_epoch_ms()).await
}

#[tauri::command]
pub async fn gdrive_auth_start(
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let endpoints = GoogleEndpoints::default();
    sign_in_inner(
        &state.gdrive,
        &state.http_client,
        &endpoints,
        Duration::from_secs(DEFAULT_AUTH_TIMEOUT_SECS),
        |auth_url| {
            open::that(auth_url)
                .map_err(|e| format!("Không thể mở trình duyệt đăng nhập Google Drive: {e}"))
        },
    )
    .await
}

#[tauri::command]
pub async fn gdrive_auth_signout(
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    sign_out_inner(&state.gdrive, now_epoch_ms()).await
}

#[tauri::command]
pub async fn gdrive_ensure_valid(
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let endpoints = GoogleEndpoints::default();
    let now_ms = now_epoch_ms();
    let _ = ensure_access_token_inner(&state.gdrive, &state.http_client, &endpoints, now_ms).await?;
    let current = state.gdrive.load_state().await;
    Ok(format_status(&current, now_ms))
}

#[tauri::command]
pub async fn gdrive_upload_zip(
    payload: Value,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let endpoints = GoogleEndpoints::default();
    upload_zip_inner(
        &state.gdrive,
        &state.http_client,
        &endpoints,
        &payload,
        now_epoch_ms(),
    )
    .await
}

#[tauri::command]
pub async fn gdrive_upload_zip_file(
    payload: Value,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let endpoints = GoogleEndpoints::default();
    let upload_id = payload
        .get("uploadId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let delete_source_after = payload
        .get("deleteSourceAfter")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let source_path = payload
        .get("filePath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    let res = upload_zip_resumable_inner(
        &state.gdrive,
        &state.http_client,
        &endpoints,
        &payload,
        now_epoch_ms(),
        |uploaded, total, percent| {
            let _ = app.emit(
                "gdrive:upload:progress",
                json!({
                    "uploadId": upload_id,
                    "uploadedBytes": uploaded,
                    "totalBytes": total,
                    "percent": percent,
                }),
            );
        },
    )
    .await;

    if res.is_err() && delete_source_after {
        if let Some(p) = source_path {
            let _ = tokio::fs::remove_file(p).await;
        }
    }
    res
}

// ── Unit Tests ──────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cvat_api::base64_encode;

    struct TempTestDir(PathBuf);

    impl TempTestDir {
        fn new(prefix: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("cvat-gdrive-test-{prefix}-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }
    }

    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn extract_drive_folder_id_matches_all_electron_cases() {
        assert_eq!(
            extract_drive_folder_id("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrSt"),
            "1AbCdEfGhIjKlMnOpQrSt"
        );
        assert_eq!(
            extract_drive_folder_id(
                "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrSt?usp=sharing"
            ),
            "1AbCdEfGhIjKlMnOpQrSt"
        );
        assert_eq!(
            extract_drive_folder_id(
                "https://drive.google.com/drive/u/0/folders/1AbCdEfGhIjKlMnOpQrSt"
            ),
            "1AbCdEfGhIjKlMnOpQrSt"
        );
        assert_eq!(
            extract_drive_folder_id(
                "https://drive.google.com/drive/u/2/folders/1AbCdEfGhIjKlMnOpQrSt/"
            ),
            "1AbCdEfGhIjKlMnOpQrSt"
        );
        assert_eq!(
            extract_drive_folder_id("https://drive.google.com/open?id=1AbCdEfGhIjKlMnOpQrSt"),
            "1AbCdEfGhIjKlMnOpQrSt"
        );
        assert_eq!(
            extract_drive_folder_id(
                "https://drive.google.com/drive/folders?id=1AbCdEfGhIjKlMnOpQrSt&usp=drive_link"
            ),
            "1AbCdEfGhIjKlMnOpQrSt"
        );
        assert_eq!(
            extract_drive_folder_id("1AbCdEfGhIj_KlMn-OpQr"),
            "1AbCdEfGhIj_KlMn-OpQr"
        );
        assert_eq!(extract_drive_folder_id("  1234567890  "), "1234567890");

        assert_eq!(extract_drive_folder_id(""), "");
        assert_eq!(extract_drive_folder_id("   "), "");
        assert_eq!(extract_drive_folder_id("short123"), "");
        assert_eq!(extract_drive_folder_id("invalid id with spaces"), "");
        assert_eq!(
            extract_drive_folder_id("https://example.com/drive/folders/1AbCdEfGhIjKlMnOpQrSt"),
            ""
        );
        assert_eq!(
            extract_drive_folder_id("https://drive.google.com/drive/my-drive"),
            ""
        );
    }

    #[test]
    fn base64_decode_and_base64url_roundtrip() {
        let samples: &[&[u8]] = &[
            b"PK\x03\x04\x14\x00\x08\x00annotations.xml",
            &[0x00, 0xFF, 0xFE, 0xFD, 0x7F, 0x80, 0x3E, 0x3F],
            b"a",
            b"ab",
            b"abc",
        ];
        for &sample in samples {
            let std_b64 = base64_encode(sample);
            assert_eq!(base64_decode(&std_b64).unwrap(), sample);

            let url_b64 = base64url_encode_nopad(sample);
            assert!(!url_b64.contains('='));
            assert!(!url_b64.contains('+'));
            assert!(!url_b64.contains('/'));
            assert_eq!(base64_decode(&url_b64).unwrap(), sample);
        }
    }

    #[test]
    fn multipart_related_body_matches_google_drive_v3_spec() {
        let metadata = json!({
            "name": "annotations.zip",
            "mimeType": "application/zip",
            "parents": ["1DefaultFolderId999"]
        });
        let zip_bytes = b"PK\x03\x04dummyzip";
        let (ct, body) =
            build_multipart_related_body(&metadata, zip_bytes, Some("test_boundary_123"));
        assert_eq!(ct, "multipart/related; boundary=test_boundary_123");

        let body_str = String::from_utf8_lossy(&body);
        assert!(body_str.starts_with(
            "--test_boundary_123\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"
        ));
        assert!(body_str.contains("\"name\":\"annotations.zip\""));
        assert!(body_str.contains("\r\n--test_boundary_123\r\nContent-Type: application/zip\r\n\r\n"));
        assert!(body_str.ends_with("\r\n--test_boundary_123--"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn dpapi_config_persistence_secret_preservation_and_electron_fallback() {
        let primary = TempTestDir::new("cfg-primary");
        let legacy = TempTestDir::new("cfg-legacy");

        // Seed legacy Electron `gdrive-auth.bin` in `%APPDATA%\cvat-duplicate-box-detector`
        let legacy_json = json!({
            "clientId": "legacy-client.apps.googleusercontent.com",
            "clientSecret": "legacy-secret-xyz",
            "defaultFolderUrl": "https://drive.google.com/drive/folders/1LegacyFolderABCDEF",
            "defaultFolderId": "1LegacyFolderABCDEF",
            "accessToken": "tok-1",
            "refreshToken": "ref-1",
            "expiresAt": 9_999_999_999_999_i64,
            "userEmail": "migrated@example.com",
            "userName": "Migrated User"
        })
        .to_string();
        std::fs::write(
            legacy.0.join("gdrive-auth.bin"),
            dpapi::encrypt_string(&legacy_json).unwrap(),
        )
        .unwrap();

        let state = GDriveState::with_dirs(&primary.0, Some(legacy.0.clone()));
        let loaded = state.load_state().await;
        assert_eq!(loaded.client_id, "legacy-client.apps.googleusercontent.com");
        assert_eq!(loaded.user_email, "migrated@example.com");
        // Migrated to primary `google-drive.bin`
        assert!(primary.0.join("google-drive.bin").exists());

        // Saving config with empty clientSecret preserves existing secret without leaking secrets in status
        let updated = save_config_inner(
            &state,
            Some(&json!({
                "clientId": "legacy-client.apps.googleusercontent.com",
                "clientSecret": "",
                "defaultFolderUrl": "1NewFolderIdXYZ98765"
            })),
            1_000_000,
        )
        .await
        .unwrap();
        assert_eq!(updated["configured"], true);
        assert_eq!(updated["connected"], true);
        assert_eq!(updated["hasClientSecret"], true);
        assert_eq!(updated["defaultFolderId"], "1NewFolderIdXYZ98765");
        assert!(updated.get("clientSecret").is_none());
        assert!(updated.get("accessToken").is_none());
        assert!(updated.get("refreshToken").is_none());

        // Invalid folder URL fails
        assert!(
            save_config_inner(
                &state,
                Some(&json!({
                    "clientId": "legacy-client.apps.googleusercontent.com",
                    "defaultFolderUrl": "https://example.com/not-drive"
                })),
                1_000_000,
            )
            .await
            .is_err()
        );

        // Changing clientId clears OAuth tokens
        let after_client_change = save_config_inner(
            &state,
            Some(&json!({
                "clientId": "brand-new-client.apps.googleusercontent.com"
            })),
            1_000_000,
        )
        .await
        .unwrap();
        assert_eq!(after_client_change["connected"], false);
        assert_eq!(after_client_change["userEmail"], "");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn oauth_pkce_loopback_signin_token_refresh_and_multipart_upload() {
        // Start a mock Google OAuth + Drive v3 HTTP server
        let mock_google = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let google_addr = mock_google.local_addr().unwrap();

        let google_server = tokio::spawn(async move {
            // Expect 5 requests:
            // 1. POST /token (authorization_code)
            // 2. GET /drive/v3/about
            // 3. POST /token (refresh_token)
            // 4. GET /drive/v3/files (overwrite lookup)
            // 5. PATCH /upload/drive/v3/files/existing-file-42
            for step in 0..5 {
                let (mut stream, _) = mock_google.accept().await.unwrap();
                let mut buf = vec![0u8; 16384];
                let n = stream.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");

                match step {
                    0 => {
                        assert!(first_line.starts_with("POST /token "));
                        assert!(req.contains("grant_type=authorization_code"));
                        assert!(req.contains("code=auth-code-xyz"));
                        assert!(req.contains("code_verifier="));
                        let body = r#"{"access_token":"short-lived-access","refresh_token":"refresh-xyz","expires_in":10}"#;
                        write_http_response(&mut stream, 200, "application/json", body).await;
                    }
                    1 => {
                        assert!(first_line.starts_with("GET /drive/v3/about"));
                        let body = r#"{"user":{"displayName":"Jane Doe","emailAddress":"jane@example.com"}}"#;
                        write_http_response(&mut stream, 200, "application/json", body).await;
                    }
                    2 => {
                        assert!(first_line.starts_with("POST /token "));
                        assert!(req.contains("grant_type=refresh_token"));
                        assert!(req.contains("refresh_token=refresh-xyz"));
                        let body = r#"{"access_token":"refreshed-access-token","expires_in":3600}"#;
                        write_http_response(&mut stream, 200, "application/json", body).await;
                    }
                    3 => {
                        assert!(first_line.starts_with("GET /drive/v3/files?"));
                        assert!(first_line.contains("supportsAllDrives=true"));
                        let body = r#"{"files":[{"id":"existing-file-42","name":"export.zip"}]}"#;
                        write_http_response(&mut stream, 200, "application/json", body).await;
                    }
                    4 => {
                        assert!(first_line.starts_with(
                            "PATCH /upload/drive/v3/files/existing-file-42?uploadType=multipart"
                        ));
                        assert!(req.contains("Content-Type: application/zip"));
                        assert!(req.contains("PK_ZIP_PAYLOAD"));
                        let body = r#"{"id":"existing-file-42","name":"export.zip","webViewLink":"https://drive.google.com/file/d/existing-file-42/view"}"#;
                        write_http_response(&mut stream, 200, "application/json", body).await;
                    }
                    _ => unreachable!(),
                }
            }
        });

        let endpoints = GoogleEndpoints {
            auth_url: "https://accounts.google.com/o/oauth2/v2/auth",
            token_url: &format!("http://{google_addr}/token"),
            about_url: &format!(
                "http://{google_addr}/drive/v3/about?fields=user(displayName,emailAddress)"
            ),
            files_url: &format!("http://{google_addr}/drive/v3/files"),
            upload_url: &format!("http://{google_addr}/upload/drive/v3/files"),
        };

        let dir = TempTestDir::new("oauth-flow");
        let state = GDriveState::with_dirs(&dir.0, None);
        let client = reqwest::Client::new();

        save_config_inner(
            &state,
            Some(&json!({
                "clientId": "pkce-client-id",
                "clientSecret": "pkce-secret",
                "defaultFolderUrl": "1DefaultFolderId999"
            })),
            1_000_000,
        )
        .await
        .unwrap();

        // 1. Run PKCE loopback sign-in, simulating browser callback inside `open_url`
        let client_for_cb = client.clone();
        let signin_status = sign_in_inner(
            &state,
            &client,
            &endpoints,
            Duration::from_secs(10),
            move |auth_url_str| {
                let parsed = Url::parse(auth_url_str).unwrap();
                let mut redirect_uri = String::new();
                let mut st = String::new();
                let mut challenge = String::new();
                let mut method = String::new();
                for (k, v) in parsed.query_pairs() {
                    match k.as_ref() {
                        "redirect_uri" => redirect_uri = v.into_owned(),
                        "state" => st = v.into_owned(),
                        "code_challenge" => challenge = v.into_owned(),
                        "code_challenge_method" => method = v.into_owned(),
                        _ => {}
                    }
                }
                assert_eq!(method, "S256");
                assert!(!challenge.is_empty());

                tokio::spawn(async move {
                    let cb_url = format!("{redirect_uri}?code=auth-code-xyz&state={st}");
                    let resp = client_for_cb.get(&cb_url).send().await.unwrap();
                    assert_eq!(resp.status().as_u16(), 200);
                    let html = resp.text().await.unwrap();
                    assert!(html.contains("jane@example.com"));
                });
                Ok(())
            },
        )
        .await
        .unwrap();

        assert_eq!(signin_status["connected"], true);
        assert_eq!(signin_status["userEmail"], "jane@example.com");
        assert_eq!(signin_status["userName"], "Jane Doe");

        // 2. Upload ZIP (token expires in 10s which is within the 60s refresh buffer, triggering refresh + overwrite PATCH)
        let zip_b64 = base64_encode(b"PK_ZIP_PAYLOAD");
        let upload_res = upload_zip_inner(
            &state,
            &client,
            &endpoints,
            &json!({
                "filename": "export.zip",
                "bytesBase64": zip_b64,
                "overwrite": true
            }),
            now_epoch_ms(),
        )
        .await
        .unwrap();

        assert_eq!(upload_res["id"], "existing-file-42");
        assert_eq!(upload_res["name"], "export.zip");
        assert_eq!(upload_res["updated"], true);

        // 3. Sign out clears session while keeping client config
        let after_signout = sign_out_inner(&state, now_epoch_ms()).await.unwrap();
        assert_eq!(after_signout["configured"], true);
        assert_eq!(after_signout["connected"], false);
        assert_eq!(after_signout["userEmail"], "");

        google_server.await.unwrap();
    }
}

//! CVAT API proxy, DPAPI PAT storage, dataset cache, backup helpers, and app info/updater commands.
//! 100% faithful port of `desktop/main.cjs`, `desktop/updater-script.cjs`, and `desktop/prepare-default-tokens.cjs`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};
use url::Url;
use uuid::Uuid;

use crate::dpapi;
use crate::AppState;

const ELECTRON_LEGACY_APP_DIR_NAMES: &[&str] = &[
    "CVAT Tools",
    "Cvat Tools",
    "cvat-duplicate-box-detector",
];
const DEFAULT_PATS_FILENAME: &str = "cvat-default-pats.bin";
const UPDATER_SETTINGS_FILENAME: &str = "updater-settings.json";
const LEGACY_APP_SETTINGS_FILENAME: &str = "app-settings.json";
const GITHUB_RELEASES_URL: &str = "https://api.github.com/repos/NDCLI/box/releases";
const MAX_DATASET_CACHE_KEY_LEN: usize = 2048;
const MAX_UPDATE_ASSET_BYTES: u64 = 300 * 1024 * 1024;

const MUTATION_RESOURCES: &[&str] = &[
    "jobAnnotationsDelete",
    "jobAnnotationsCreate",
    "jobAnnotationsUpdate",
    "taskAnnotationsDelete",
    "taskAnnotationsCreate",
    "taskAnnotationsUpdate",
];

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// RFC 4648 standard Base64 encoder (with `=` padding).
pub(crate) fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(BASE64_ALPHABET[((triple >> 18) & 0x3F) as usize] as char);
        out.push(BASE64_ALPHABET[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_ALPHABET[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_ALPHABET[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Per-module state owned by `cvat_api`.
pub struct CvatApiState {
    pub user_data_dir: PathBuf,
    pub legacy_electron_dir: Option<PathBuf>,
    saved_default_tokens: RwLock<HashMap<String, String>>,
    update_check_running: Arc<AtomicBool>,
}

impl CvatApiState {
    pub fn new(user_data_dir: &Path) -> Self {
        let legacy_electron_dir = resolve_legacy_electron_dir(user_data_dir);
        let state = Self {
            user_data_dir: user_data_dir.to_path_buf(),
            legacy_electron_dir,
            saved_default_tokens: RwLock::new(HashMap::new()),
            update_check_running: Arc::new(AtomicBool::new(false)),
        };
        state.restore_default_tokens();
        state
    }

    #[cfg(test)]
    fn with_dirs(user_data_dir: &Path, legacy_electron_dir: Option<PathBuf>) -> Self {
        let state = Self {
            user_data_dir: user_data_dir.to_path_buf(),
            legacy_electron_dir,
            saved_default_tokens: RwLock::new(HashMap::new()),
            update_check_running: Arc::new(AtomicBool::new(false)),
        };
        state.restore_default_tokens();
        state
    }

    /// Loads encrypted `cvat-default-pats.bin` (with Electron fallback) and merges `token.txt` /
    /// compile-time `CVAT_DEFAULT_PAT` / generated default tokens, persisting back to DPAPI storage.
    pub fn restore_default_tokens(&self) {
        let mut restored = HashMap::new();
        if dpapi::is_encryption_available() {
            let candidates: Vec<PathBuf> = std::iter::once(self.user_data_dir.clone())
                .chain(self.legacy_electron_dir.iter().cloned())
                .chain(resolve_legacy_electron_dirs(&self.user_data_dir))
                .collect();

            for dir in candidates {
                let candidate = dir.join(DEFAULT_PATS_FILENAME);
                if let Ok(encrypted) = std::fs::read(&candidate) {
                    if let Ok(raw) = dpapi::decrypt_string_from_dir(&encrypted, &dir) {
                        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
                            for (k, v) in map {
                                if let Some(s) = v.as_str() {
                                    let trimmed = s.trim();
                                    if !trimmed.is_empty() {
                                        restored.insert(normalize_server_key(&k), trimmed.to_string());
                                    }
                                }
                            }
                            break;
                        }
                    }
                }
            }
        }

        if let Ok(mut guard) = self.saved_default_tokens.write() {
            *guard = restored;
        }

        let merged = self.default_tokens();
        if !merged.is_empty() && dpapi::is_encryption_available() {
            if let Ok(serialized) = serde_json::to_string(&merged) {
                if let Ok(encrypted) = dpapi::encrypt_string(&serialized) {
                    let _ = std::fs::create_dir_all(&self.user_data_dir);
                    let _ = std::fs::write(self.user_data_dir.join(DEFAULT_PATS_FILENAME), encrypted);
                }
            }
        }
    }

    /// Collects default tokens from saved DPAPI defaults + `desktop/generated/default-tokens.cjs`
    /// + `token.txt` (in cwd or exe dir) + compile-time `option_env!("CVAT_DEFAULT_PAT")`.
    pub fn default_tokens(&self) -> HashMap<String, String> {
        let mut tokens = self
            .saved_default_tokens
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();

        for (k, v) in load_external_default_tokens() {
            tokens.insert(k, v);
        }
        tokens
    }

    pub fn token_for_server(&self, server_url: Option<&str>) -> String {
        let normalized = normalize_server_key(server_url.unwrap_or_default());
        let tokens = self.default_tokens();
        if !normalized.is_empty() {
            if let Some(tok) = tokens.get(&normalized) {
                if !tok.is_empty() {
                    return tok.clone();
                }
            }
        }
        tokens.get("*").cloned().unwrap_or_default()
    }
}

pub(crate) fn resolve_legacy_electron_dirs(user_data_dir: &Path) -> Vec<PathBuf> {
    let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    for name in ELECTRON_LEGACY_APP_DIR_NAMES {
        let candidate = appdata.join(name);
        if candidate != user_data_dir && !dirs.contains(&candidate) {
            dirs.push(candidate);
        }
    }
    dirs
}

pub(crate) fn resolve_legacy_electron_dir(user_data_dir: &Path) -> Option<PathBuf> {
    let candidates = resolve_legacy_electron_dirs(user_data_dir);
    candidates
        .iter()
        .find(|dir| dir.is_dir())
        .cloned()
        .or_else(|| candidates.into_iter().next())
}

fn normalize_server_key(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed == "*" {
        "*".to_string()
    } else {
        trimmed.to_lowercase()
    }
}

/// Parses `token.txt` contents supporting `server=token`, `*=token`, or bare `token` lines.
pub(crate) fn parse_token_txt(contents: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for raw_line in contents.lines() {
        let line = raw_line.trim().trim_start_matches('\u{feff}');
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(sep) = line.find('=') {
            let server = normalize_server_key(&line[..sep]);
            let token = line[sep + 1..].trim();
            if !server.is_empty() && !token.is_empty() {
                map.insert(server, token.to_string());
            }
        } else {
            map.insert("*".to_string(), line.to_string());
        }
    }
    map
}

fn parse_generated_cjs_json(contents: &str) -> Option<Value> {
    let trimmed = contents.trim();
    let rhs = trimmed.strip_prefix("module.exports")?;
    let rhs = rhs.trim_start().strip_prefix('=')?.trim();
    let rhs = rhs.strip_suffix(';').unwrap_or(rhs).trim();
    serde_json::from_str::<Value>(rhs).ok()
}

fn candidate_token_txt_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        paths.push(cwd.join("token.txt"));
        if let Some(parent) = cwd.parent() {
            paths.push(parent.join("token.txt"));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            paths.push(exe_dir.join("token.txt"));
        }
    }
    if let Ok(portable_exe) = std::env::var("PORTABLE_EXECUTABLE_FILE") {
        let p = PathBuf::from(portable_exe);
        if let Some(dir) = p.parent() {
            paths.push(dir.join("token.txt"));
        }
    }
    paths
}

fn candidate_generated_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        dirs.push(cwd.join("desktop").join("generated"));
        if let Some(parent) = cwd.parent() {
            dirs.push(parent.join("desktop").join("generated"));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            dirs.push(exe_dir.join("desktop").join("generated"));
        }
    }
    dirs
}

fn load_external_default_tokens() -> HashMap<String, String> {
    let mut tokens = HashMap::new();

    // 1. Compile-time CVAT_DEFAULT_PAT (and runtime env fallback if set during dev/build)
    if let Some(compile_pat) = option_env!("CVAT_DEFAULT_PAT") {
        let trimmed = compile_pat.trim();
        if !trimmed.is_empty() {
            tokens.insert("*".to_string(), trimmed.to_string());
        }
    }
    if tokens.is_empty() {
        if let Ok(runtime_pat) = std::env::var("CVAT_DEFAULT_PAT") {
            let trimmed = runtime_pat.trim();
            if !trimmed.is_empty() {
                tokens.insert("*".to_string(), trimmed.to_string());
            }
        }
    }

    // 2. Generated `desktop/generated/default-token.cjs` & `default-tokens.cjs` (if present)
    for dir in candidate_generated_dirs() {
        let single_path = dir.join("default-token.cjs");
        if let Ok(raw) = std::fs::read_to_string(&single_path) {
            if let Some(Value::String(tok)) = parse_generated_cjs_json(&raw) {
                let trimmed = tok.trim();
                if !trimmed.is_empty() {
                    tokens.entry("*".to_string()).or_insert_with(|| trimmed.to_string());
                }
            }
        }
        let multi_path = dir.join("default-tokens.cjs");
        if let Ok(raw) = std::fs::read_to_string(&multi_path) {
            if let Some(Value::Object(obj)) = parse_generated_cjs_json(&raw) {
                for (k, v) in obj {
                    if let Some(s) = v.as_str() {
                        let key = normalize_server_key(&k);
                        let val = s.trim();
                        if !key.is_empty() && !val.is_empty() {
                            tokens.insert(key, val.to_string());
                        }
                    }
                }
            }
        }
    }

    // 3. `token.txt` in cwd or executable directory
    for path in candidate_token_txt_paths() {
        if let Ok(contents) = std::fs::read_to_string(&path) {
            let parsed = parse_token_txt(&contents);
            if !parsed.is_empty() {
                for (k, v) in parsed {
                    tokens.insert(k, v);
                }
                break;
            }
        }
    }

    tokens
}

pub(crate) fn sha256_hex(input: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input);
    hex::encode(hasher.finalize())
}

/// Normalizes a CVAT server URL into its `/api` base URL, matching `cvatApiBaseUrl` in `desktop/main.cjs`.
pub fn cvat_api_base_url(server_url: &str) -> Result<String, String> {
    let trimmed = server_url.trim();
    if trimmed.is_empty() {
        return Err("URL CVAT không hợp lệ.".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "URL CVAT không hợp lệ.".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("URL CVAT không hợp lệ.".to_string());
    }
    let normalized = parsed.as_str().trim_end_matches('/');
    if normalized.ends_with("/api") {
        Ok(normalized.to_string())
    } else {
        Ok(format!("{normalized}/api"))
    }
}

pub(crate) fn stored_token_filename(server_url: Option<&str>) -> Result<String, String> {
    let raw = server_url.unwrap_or_default().trim();
    if raw.is_empty() {
        Ok("cvat-pat.bin".to_string())
    } else {
        let base = cvat_api_base_url(raw)?;
        let hash = sha256_hex(base.as_bytes());
        Ok(format!("cvat-pat-{hash}.bin"))
    }
}

fn stored_token_path(base_dir: &Path, server_url: Option<&str>) -> Result<PathBuf, String> {
    Ok(base_dir.join(stored_token_filename(server_url)?))
}

fn read_stored_dpapi_token(cvat: &CvatApiState, server_url: Option<&str>) -> Result<Option<String>, String> {
    if !dpapi::is_encryption_available() {
        return Ok(None);
    }
    let filename = stored_token_filename(server_url)?;
    let primary = cvat.user_data_dir.join(&filename);
    if let Ok(encrypted) = std::fs::read(&primary) {
        if let Ok(token) = dpapi::decrypt_string_from_dir(&encrypted, &cvat.user_data_dir) {
            let trimmed = token.trim().to_string();
            if !trimmed.is_empty() {
                return Ok(Some(trimmed));
            }
        }
    }

    let legacy_dirs: Vec<PathBuf> = cvat
        .legacy_electron_dir
        .iter()
        .cloned()
        .chain(resolve_legacy_electron_dirs(&cvat.user_data_dir))
        .collect();
    for legacy_dir in legacy_dirs {
        let legacy_path = legacy_dir.join(&filename);
        if let Ok(encrypted) = std::fs::read(&legacy_path) {
            if let Ok(token) = dpapi::decrypt_string_from_dir(&encrypted, &legacy_dir) {
                let trimmed = token.trim().to_string();
                if !trimmed.is_empty() {
                    // Opportunistically migrate to Tauri user_data_dir
                    if let Ok(re_encrypted) = dpapi::encrypt_string(&trimmed) {
                        let _ = std::fs::create_dir_all(&cvat.user_data_dir);
                        let _ = std::fs::write(&primary, re_encrypted);
                    }
                    return Ok(Some(trimmed));
                }
            }
        }
    }

    Ok(None)
}

fn token_get_inner(cvat: &CvatApiState, server_url: Option<&str>) -> Result<Option<String>, String> {
    if !dpapi::is_encryption_available() {
        return Ok(None);
    }
    if let Some(stored) = read_stored_dpapi_token(cvat, server_url)? {
        return Ok(Some(stored));
    }
    let fallback = cvat.token_for_server(server_url);
    if fallback.is_empty() {
        return Ok(None);
    }
    if let Ok(target) = stored_token_path(&cvat.user_data_dir, server_url) {
        if let Some(parent) = target.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(encrypted) = dpapi::encrypt_string(&fallback) {
            let _ = std::fs::write(&target, encrypted);
        }
    }
    Ok(Some(fallback))
}

fn token_set_inner(
    cvat: &CvatApiState,
    value: Option<&str>,
    server_url: Option<&str>,
) -> Result<(), String> {
    if !dpapi::is_encryption_available() {
        return Err("Windows không hỗ trợ mã hóa token trên thiết bị này.".to_string());
    }
    let target = stored_token_path(&cvat.user_data_dir, server_url)?;
    let token = value.unwrap_or_default().trim();
    if token.is_empty() {
        let _ = std::fs::remove_file(&target);
        return Ok(());
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Không thể tạo thư mục lưu PAT: {e}"))?;
    }
    let encrypted = dpapi::encrypt_string(token)?;
    std::fs::write(&target, encrypted)
        .map_err(|e| format!("Không thể lưu PAT đã mã hóa: {e}"))?;
    Ok(())
}

/// Resolves token in priority order: `request.token` -> stored DPAPI token -> default token for `serverUrl`.
fn resolve_request_token(cvat: &CvatApiState, supplied_token: Option<&str>, server_url: &str) -> String {
    let supplied = supplied_token.unwrap_or_default().trim();
    if !supplied.is_empty() {
        return supplied.to_string();
    }
    if let Ok(Some(stored)) = read_stored_dpapi_token(cvat, Some(server_url)) {
        if !stored.is_empty() {
            return stored;
        }
    }
    cvat.token_for_server(Some(server_url))
}

fn parse_positive_int(val: Option<&Value>) -> Option<i64> {
    match val? {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                if i > 0 {
                    return Some(i);
                }
            }
            if let Some(f) = n.as_f64() {
                if f.is_finite() && f.fract() == 0.0 && f >= 1.0 && f <= (i64::MAX as f64) {
                    return Some(f as i64);
                }
            }
            None
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return None;
            }
            trimmed.parse::<i64>().ok().filter(|&i| i > 0)
        }
        _ => None,
    }
}

fn parse_digits_frame_id(val: Option<&Value>) -> Option<String> {
    let raw = match val? {
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                u.to_string()
            } else {
                let i = n.as_i64()?;
                if i >= 0 {
                    i.to_string()
                } else {
                    return None;
                }
            }
        }
        Value::String(s) => s.clone(),
        _ => return None,
    };
    if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) {
        Some(raw)
    } else {
        None
    }
}

/// Maps a CVAT request object to its exact API path, matching `cvatPath` in `desktop/main.cjs`.
pub fn cvat_path(request: &Value) -> Result<String, String> {
    let resource = request
        .get("resource")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let task_id = parse_positive_int(request.get("taskId"));
    let job_id = parse_positive_int(request.get("jobId"));
    let frame_id = parse_digits_frame_id(request.get("frameId"));
    let issue_id = parse_positive_int(request.get("issueId"));
    let page_num = parse_positive_int(request.get("page")).unwrap_or(1);
    let page_query = if page_num > 1 {
        format!("&page={page_num}")
    } else {
        String::new()
    };

    if resource == "tasks" {
        return Ok("/tasks?page_size=1000".to_string());
    }
    if resource == "jobs" {
        if let Some(id) = task_id {
            return Ok(format!("/jobs?task_id={id}&page_size=1000"));
        }
    }
    if resource == "labels" {
        if let Some(id) = task_id {
            return Ok(format!("/labels?task_id={id}&page_size=1000"));
        }
    }
    if resource == "issues" {
        if let Some(id) = task_id {
            return Ok(format!("/issues?task_id={id}&page_size=1000{page_query}"));
        }
    }
    if resource == "issueComments" {
        if let Some(iss_id) = issue_id {
            return Ok(format!(
                "/comments?issue_id={iss_id}&page_size=1000{page_query}"
            ));
        }
    }
    if resource == "events" {
        let mut params = Vec::new();
        if let Some(job) = job_id {
            params.push(format!("job_id={job}"));
        } else if let Some(id) = task_id {
            params.push(format!("task_id={id}"));
        }
        if let Some(qid) = request.get("queryId").and_then(Value::as_str) {
            let clean: String = qid
                .trim()
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .collect();
            if !clean.is_empty() {
                params.push(format!("query_id={clean}"));
            }
        }
        if let Some(action) = request.get("action").and_then(Value::as_str) {
            if action == "download" {
                params.push("action=download".to_string());
            }
        }
        return if params.is_empty() {
            Ok("/events".to_string())
        } else {
            Ok(format!("/events?{}", params.join("&")))
        };
    }

    if let Some(job) = job_id {
        match resource {
            "job" => return Ok(format!("/jobs/{job}")),
            "jobMeta" => return Ok(format!("/jobs/{job}/data/meta")),
            "jobIssues" => return Ok(format!("/issues?job_id={job}&page_size=1000{page_query}")),
            "jobAnnotations" => return Ok(format!("/jobs/{job}/annotations")),
            "jobAnnotationsCreate" => return Ok(format!("/jobs/{job}/annotations?action=create")),
            "jobAnnotationsUpdate" => return Ok(format!("/jobs/{job}/annotations?action=update")),
            "jobAnnotationsDelete" => return Ok(format!("/jobs/{job}/annotations?action=delete")),
            "jobFrame" => {
                if let Some(ref fid) = frame_id {
                    return Ok(format!(
                        "/jobs/{job}/data?type=frame&number={fid}&quality=compressed"
                    ));
                }
            }
            _ => {}
        }
    }

    let id = task_id.ok_or_else(|| "Task ID không hợp lệ.".to_string())?;
    match resource {
        "task" => Ok(format!("/tasks/{id}")),
        "meta" => Ok(format!("/tasks/{id}/data/meta")),
        "annotations" => Ok(format!("/tasks/{id}/annotations")),
        "taskAnnotationsCreate" => Ok(format!("/tasks/{id}/annotations?action=create")),
        "taskAnnotationsUpdate" => Ok(format!("/tasks/{id}/annotations?action=update")),
        "taskAnnotationsDelete" => Ok(format!("/tasks/{id}/annotations?action=delete")),
        "frame" => {
            if let Some(fid) = frame_id {
                Ok(format!(
                    "/tasks/{id}/data?type=frame&number={fid}&quality=compressed"
                ))
            } else {
                Err("Yêu cầu CVAT không hợp lệ.".to_string())
            }
        }
        _ => Err("Yêu cầu CVAT không hợp lệ.".to_string()),
    }
}

pub fn validate_cvat_method_and_resource(method: &str, resource: &str) -> Result<(), String> {
    if method != "GET" && method != "PATCH" {
        return Err("Phương thức CVAT không được phép.".to_string());
    }
    let is_mutation = MUTATION_RESOURCES.contains(&resource);
    if method == "PATCH" && !is_mutation {
        return Err(
            "Chỉ cho phép PATCH tạo, cập nhật hoặc xóa Shape trong Job hoặc Task.".to_string(),
        );
    }
    if method == "GET" && is_mutation {
        return Err("Endpoint tạo/cập nhật/xóa Shape chỉ nhận PATCH.".to_string());
    }
    Ok(())
}

async fn execute_cvat_request(
    http_client: &reqwest::Client,
    cvat: &CvatApiState,
    request: &Value,
) -> Result<Value, String> {
    if !request.is_object() {
        return Err("Thiếu URL CVAT hoặc token.".to_string());
    }
    let server_url = request
        .get("serverUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let supplied_token = request.get("token").and_then(Value::as_str);
    let token = resolve_request_token(cvat, supplied_token, server_url);
    if server_url.is_empty() || token.is_empty() {
        return Err("Thiếu URL CVAT hoặc token.".to_string());
    }

    let resource = request
        .get("resource")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let method_str = request
        .get("method")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("GET");

    validate_cvat_method_and_resource(method_str, resource)?;

    let base_url = cvat_api_base_url(server_url)?;
    let path = cvat_path(request)?;
    let full_url = format!("{base_url}{path}");

    let method = match method_str {
        "GET" => Method::GET,
        "PATCH" => Method::PATCH,
        _ => return Err("Phương thức CVAT không được phép.".to_string()),
    };

    let is_frame = resource == "frame" || resource == "jobFrame";
    let accept = if is_frame {
        "*/*"
    } else if resource == "events" {
        "text/csv, application/json, */*"
    } else {
        "application/vnd.cvat+json, application/json"
    };

    let mut req_builder = http_client
        .request(method, &full_url)
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", accept);

    if method_str == "PATCH" {
        let body_value = request
            .get("body")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        let body_text = serde_json::to_string(&body_value)
            .map_err(|e| format!("Dữ liệu body PATCH không hợp lệ: {e}"))?;
        req_builder = req_builder
            .header("Content-Type", "application/json")
            .body(body_text);
    }

    let response = req_builder
        .send()
        .await
        .map_err(|e| format!("Không thể kết nối tới CVAT: {e}"))?;

    let status = response.status().as_u16();
    if is_frame {
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty())
            .unwrap_or("application/octet-stream")
            .to_string();
        let bytes = response
            .bytes()
            .await
            .map_err(|e| format!("Lỗi đọc dữ liệu ảnh từ CVAT: {e}"))?;
        let data_base64 = base64_encode(&bytes);
        return Ok(json!({
            "status": status,
            "contentType": content_type,
            "dataBase64": data_base64,
        }));
    }

    if status == 204 {
        return Ok(json!({
            "status": status,
            "data": Value::Null,
        }));
    }

    let text = response
        .text()
        .await
        .map_err(|e| format!("Lỗi đọc phản hồi từ CVAT: {e}"))?;
    let data = if text.is_empty() {
        Value::Null
    } else {
        serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text))
    };

    Ok(json!({
        "status": status,
        "data": data,
    }))
}

// ── Dataset Cache ───────────────────────────────────────────────────────────

fn dataset_cache_file_path(user_data_dir: &Path, key: &str) -> PathBuf {
    let hash = sha256_hex(key.as_bytes());
    user_data_dir
        .join("cache")
        .join("cvat-data-v1")
        .join(format!("{hash}.json"))
}

fn dataset_cache_get_sync(
    user_data_dir: &Path,
    legacy_dir: Option<&Path>,
    key: &str,
) -> Value {
    if key.is_empty() || key.len() > MAX_DATASET_CACHE_KEY_LEN {
        return Value::Null;
    }
    let primary = dataset_cache_file_path(user_data_dir, key);
    if let Ok(raw) = std::fs::read_to_string(&primary) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            return val;
        }
    }
    if let Some(legacy) = legacy_dir {
        let fallback = dataset_cache_file_path(legacy, key);
        if let Ok(raw) = std::fs::read_to_string(&fallback) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                return val;
            }
        }
    }
    Value::Null
}

fn dataset_cache_set_sync(user_data_dir: &Path, key: &str, data: &Value) -> bool {
    if key.is_empty() || key.len() > MAX_DATASET_CACHE_KEY_LEN {
        return false;
    }
    let target = dataset_cache_file_path(user_data_dir, key);
    let Some(parent) = target.parent() else {
        return false;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return false;
    }
    let tmp_name = format!(
        "{}.{}.tmp",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("cache.json"),
        Uuid::new_v4()
    );
    let tmp_path = parent.join(tmp_name);
    let serialized = match serde_json::to_vec(data) {
        Ok(bytes) => bytes,
        Err(_) => return false,
    };
    let write_res = std::fs::write(&tmp_path, serialized);
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
        return false;
    }
    // On Windows, `std::fs::rename` replaces existing files on NTFS (Rust 1.58+),
    // with a remove fallback if target is locked/obstinate.
    if std::fs::rename(&tmp_path, &target).is_err() {
        let _ = std::fs::remove_file(&target);
        if std::fs::rename(&tmp_path, &target).is_err() {
            let _ = std::fs::remove_file(&tmp_path);
            return false;
        }
    }
    true
}

// ── Backups ─────────────────────────────────────────────────────────────────

fn format_iso8601_filename_timestamp(now: SystemTime) -> String {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = dur.as_secs();
    let millis = dur.subsec_millis();

    let days = (total_secs / 86_400) as i64;
    let rem_secs = total_secs % 86_400;
    let hour = rem_secs / 3600;
    let minute = (rem_secs % 3600) / 60;
    let second = rem_secs % 60;

    // Howard Hinnant's civil_from_days algorithm (UTC)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}-{minute:02}-{second:02}-{millis:03}Z")
}

fn sanitize_server_slug(server_url: Option<&str>) -> String {
    if let Some(raw) = server_url {
        if let Ok(parsed) = Url::parse(raw) {
            if let Some(host) = parsed.host_str() {
                let sanitized: String = host
                    .chars()
                    .map(|c| {
                        if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                            c
                        } else {
                            '_'
                        }
                    })
                    .collect();
                if !sanitized.is_empty() {
                    return sanitized;
                }
            }
        }
    }
    "server".to_string()
}

fn is_integer_value(val: Option<&Value>) -> Option<i64> {
    let v = val?;
    if let Some(i) = v.as_i64() {
        return Some(i);
    }
    if let Some(f) = v.as_f64() {
        if f.is_finite() && f.fract() == 0.0 && f >= (i64::MIN as f64) && f <= (i64::MAX as f64) {
            return Some(f as i64);
        }
    }
    None
}

fn save_backup_sync(user_data_dir: &Path, payload: &Value) -> Result<PathBuf, String> {
    let Some(obj) = payload.as_object() else {
        return Err("Dữ liệu backup không hợp lệ.".to_string());
    };
    let job_id = is_integer_value(obj.get("jobId"));
    let task_id = is_integer_value(obj.get("taskId"));
    if job_id.is_none() && task_id.is_none() {
        return Err("Dữ liệu backup không hợp lệ.".to_string());
    }

    let backup_dir = user_data_dir.join("cvat-backups");
    std::fs::create_dir_all(&backup_dir)
        .map_err(|e| format!("Không thể tạo thư mục backup: {e}"))?;

    let timestamp = format_iso8601_filename_timestamp(SystemTime::now());
    let server_slug = sanitize_server_slug(obj.get("serverUrl").and_then(Value::as_str));
    let scope_prefix = if let Some(jid) = job_id {
        format!("job-{jid}")
    } else if let Some(tid) = task_id {
        format!("task-{tid}")
    } else {
        unreachable!()
    };

    let mut backup_path = backup_dir.join(format!("{scope_prefix}-{server_slug}-{timestamp}.json"));
    if backup_path.exists() {
        backup_path = backup_dir.join(format!(
            "{scope_prefix}-{server_slug}-{timestamp}-{}.json",
            &Uuid::new_v4().to_string()[..8]
        ));
    }

    let pretty = serde_json::to_string_pretty(payload)
        .map_err(|e| format!("Không thể mã hóa JSON backup: {e}"))?;
    std::fs::write(&backup_path, pretty)
        .map_err(|e| format!("Không thể ghi file backup: {e}"))?;

    Ok(backup_path)
}

// ── App Info & Updater ──────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct UpdaterSettings {
    #[serde(rename = "autoUpdate")]
    pub(crate) auto_update: bool,
}

impl Default for UpdaterSettings {
    fn default() -> Self {
        Self { auto_update: true }
    }
}

pub(crate) fn read_updater_settings(
    user_data_dir: &Path,
    legacy_dir: Option<&Path>,
) -> UpdaterSettings {
    let mut candidates = vec![
        user_data_dir.join(UPDATER_SETTINGS_FILENAME),
        user_data_dir.join(LEGACY_APP_SETTINGS_FILENAME),
    ];
    if let Some(legacy) = legacy_dir {
        candidates.push(legacy.join(UPDATER_SETTINGS_FILENAME));
        candidates.push(legacy.join(LEGACY_APP_SETTINGS_FILENAME));
    }

    for path in candidates {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            let trimmed = raw.trim_start_matches('\u{feff}');
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                let auto_update = val
                    .get("autoUpdate")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                return UpdaterSettings { auto_update };
            }
        }
    }
    UpdaterSettings::default()
}

fn write_updater_settings(user_data_dir: &Path, enabled: bool) -> Result<UpdaterSettings, String> {
    let next = UpdaterSettings {
        auto_update: enabled,
    };
    std::fs::create_dir_all(user_data_dir)
        .map_err(|e| format!("Không thể tạo thư mục cấu hình: {e}"))?;
    let serialized = serde_json::to_string_pretty(&next)
        .map_err(|e| format!("Không thể lưu cấu hình cập nhật: {e}"))?;
    std::fs::write(user_data_dir.join(UPDATER_SETTINGS_FILENAME), &serialized)
        .map_err(|e| format!("Không thể ghi file cấu hình cập nhật: {e}"))?;
    // Also mirror to `app-settings.json` for full parity with Electron's filename
    let _ = std::fs::write(user_data_dir.join(LEGACY_APP_SETTINGS_FILENAME), serialized);
    Ok(next)
}

fn read_last_update_status(user_data_dir: &Path, legacy_dir: Option<&Path>) -> Value {
    let mut candidates = vec![user_data_dir.join("updates").join("status.json")];
    if let Some(legacy) = legacy_dir {
        candidates.push(legacy.join("updates").join("status.json"));
    }
    for path in candidates {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            let trimmed = raw.trim_start_matches('\u{feff}');
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                return val;
            }
        }
    }
    Value::Null
}

pub(crate) fn parse_semver_triplet(raw: &str) -> Result<[u64; 3], String> {
    let cleaned = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let parts: Vec<&str> = cleaned.split('.').collect();
    if parts.len() != 3 {
        return Err("Tag phiên bản trên GitHub không hợp lệ.".to_string());
    }
    let major = parts[0]
        .parse::<u64>()
        .map_err(|_| "Tag phiên bản trên GitHub không hợp lệ.".to_string())?;
    let minor = parts[1]
        .parse::<u64>()
        .map_err(|_| "Tag phiên bản trên GitHub không hợp lệ.".to_string())?;
    let patch = parts[2]
        .parse::<u64>()
        .map_err(|_| "Tag phiên bản trên GitHub không hợp lệ.".to_string())?;
    Ok([major, minor, patch])
}

pub(crate) fn is_newer_version(current: &str, latest: &str) -> Result<bool, String> {
    let cur = parse_semver_triplet(current)?;
    let lat = parse_semver_triplet(latest)?;
    Ok(lat > cur)
}

pub(crate) fn quote_ps(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

struct UpdaterScriptOptions<'a> {
    target: &'a str,
    staged: &'a str,
    staged_directory: &'a str,
    update_directory: &'a str,
    temporary_app_directory: &'a str,
    helper_path: &'a str,
    batch_path: &'a str,
    backup: &'a str,
    expected_hash: &'a str,
    log_path: &'a str,
    status_path: &'a str,
    from_version: &'a str,
    to_version: &'a str,
    executable_name: &'a str,
    pid: u32,
    is_portable: bool,
    staged_and_target_share_volume: bool,
}

fn build_updater_script(opts: &UpdaterScriptOptions<'_>) -> String {
    let unpack_block = if opts.is_portable {
        String::new()
    } else {
        format!(
            "\n  $payload=Join-Path (Split-Path $staged -Parent) 'unpacked'\n  Expand-Archive -LiteralPath $staged -DestinationPath $payload\n  if (!(Test-Path -LiteralPath (Join-Path $payload {}))) {{ throw 'ZIP không chứa app hợp lệ.' }}\n  ",
            quote_ps(opts.executable_name)
        )
    };

    let share_vol_ps = if opts.staged_and_target_share_volume {
        "$true"
    } else {
        "$false"
    };

    let replace_block = if opts.is_portable {
        format!(
            "Wait-FileUnlocked $target 45
  Copy-Item -LiteralPath $target -Destination $backup
  $originalHash=Get-Sha256 $target
  $backupHash=Get-Sha256 $backup
  if ($originalHash -ne $backupHash) {{ throw 'Không tạo được bản dự phòng trong thư mục Temp.' }}
  Invoke-Retry {{ Remove-Item -LiteralPath $target -Force }}
  try {{
    if ({share_vol_ps}) {{ Invoke-Retry {{ Move-Item -LiteralPath $staged -Destination $target }} }}
    else {{
      Invoke-Retry {{ Copy-Item -LiteralPath $staged -Destination $target }}
      $actualHash=Get-Sha256 $target
      if ($actualHash -ne $expectedHash) {{ throw 'Checksum của file sau khi chép không khớp.' }}
    }}
    Wait-FileUnlocked $target 15
    $updatedProcess=Invoke-Retry {{ Start-Process -FilePath $target -WorkingDirectory (Split-Path $target -Parent) -WindowStyle Normal -PassThru }}
    Start-Sleep -Seconds 3
    if ($updatedProcess.HasExited -and $updatedProcess.ExitCode -ne 0) {{ throw \"Phiên bản mới thoát với mã lỗi $($updatedProcess.ExitCode).\" }}
    Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
  }} catch {{
    if (Test-Path -LiteralPath $backup) {{
      Invoke-Retry {{ Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue }}
      Invoke-Retry {{ Move-Item -LiteralPath $backup -Destination $target -Force }}
    }}
    throw
  }}"
        )
    } else {
        let exe_q = quote_ps(opts.executable_name);
        format!(
            "Wait-FileUnlocked (Join-Path $target {exe_q}) 45
  Invoke-Retry {{ Copy-Item -Path (Join-Path $payload '*') -Destination $target -Recurse -Force }}
  Invoke-Retry {{ Start-Process -FilePath (Join-Path $target {exe_q}) -WorkingDirectory $target -WindowStyle Normal }}
  Remove-Item -LiteralPath (Join-Path $target 'CVAT Box Counter & Duplicate Inspector.exe') -Force -ErrorAction SilentlyContinue"
        )
    };

    format!(
        "$ErrorActionPreference='Stop'
$target={}
$staged={}
$stagingDirectory={}
$updateDirectory={}
$temporaryAppDirectory={}
$helperScript={}
$helperBatch={}
$backup={}
$expectedHash={}
$payload=$staged
$log={}
$statusFile={}
function Write-UpdateStatus($state, $message) {{
  @{{ state=$state; message=$message; fromVersion={}; toVersion={}; time=(Get-Date).ToString('o') }} | ConvertTo-Json | Set-Content -LiteralPath $statusFile -Encoding UTF8
}}
function Get-Sha256([string]$file) {{
  $algorithm=[System.Security.Cryptography.SHA256]::Create()
  try {{
    $stream=[System.IO.File]::OpenRead($file)
    try {{ [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }}
    finally {{ $stream.Dispose() }}
  }} finally {{ $algorithm.Dispose() }}
}}
function Wait-FileUnlocked([string]$file, [int]$timeoutSeconds = 20) {{
  $deadline=(Get-Date).AddSeconds($timeoutSeconds)
  while ((Get-Date) -lt $deadline) {{
    try {{
      $stream=[System.IO.File]::Open($file, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
      $stream.Dispose()
      return
    }} catch {{
      Start-Sleep -Milliseconds 500
    }}
  }}
  throw 'Tệp ứng dụng vẫn đang bị khóa bởi tiến trình khác.'
}}
function Invoke-Retry([scriptblock]$action, [int]$maxAttempts = 10, [int]$delayMs = 500) {{
  for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {{
    try {{
      return (& $action)
    }} catch {{
      if ($attempt -eq $maxAttempts) {{ throw }}
      Start-Sleep -Milliseconds $delayMs
    }}
  }}
}}
try {{
  Write-UpdateStatus 'applying' 'Đang giải nén và cài bản vá.'{unpack_block}
  while (Get-Process -Id {} -ErrorAction SilentlyContinue) {{ Start-Sleep -Milliseconds 500 }}
  Start-Sleep -Seconds 2
  {replace_block}
  'Update completed' | Set-Content -LiteralPath $log
  Write-UpdateStatus 'success' 'Đã thay app và khởi động phiên bản mới.'
}} catch {{
  $_ | Out-String | Set-Content -LiteralPath $log
  Write-UpdateStatus 'failed' $_.Exception.Message
  throw
}} finally {{
  Remove-Item -LiteralPath $stagingDirectory -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $helperScript -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $helperBatch -Force -ErrorAction SilentlyContinue
  foreach ($directory in @($updateDirectory, $temporaryAppDirectory)) {{
    if ((Test-Path -LiteralPath $directory -PathType Container) -and (Get-ChildItem -LiteralPath $directory -Force -ErrorAction SilentlyContinue | Measure-Object).Count -eq 0) {{
      Remove-Item -LiteralPath $directory -Force -ErrorAction SilentlyContinue
    }}
  }}
}}",
        quote_ps(opts.target),
        quote_ps(opts.staged),
        quote_ps(opts.staged_directory),
        quote_ps(opts.update_directory),
        quote_ps(opts.temporary_app_directory),
        quote_ps(opts.helper_path),
        quote_ps(opts.batch_path),
        quote_ps(opts.backup),
        quote_ps(opts.expected_hash),
        quote_ps(opts.log_path),
        quote_ps(opts.status_path),
        quote_ps(opts.from_version),
        quote_ps(opts.to_version),
        opts.pid,
    )
}

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Option<Vec<GitHubAsset>>,
}

impl GitHubRelease {
    fn tools_version(&self) -> Option<[u64; 3]> {
        if self.draft || self.prerelease || !self.tag_name.starts_with('v') {
            return None;
        }
        parse_semver_triplet(&self.tag_name).ok()
    }
}

#[derive(Debug, Deserialize)]
struct GitHubAsset {
    name: String,
    size: u64,
    browser_download_url: String,
}

async fn github_release_json<T: serde::de::DeserializeOwned>(
    client: &reqwest::Client,
    url: &str,
) -> Result<T, String> {
    let response = client
        .get(url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "CVAT-Box-Counter-Updater")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("Không kiểm tra được cập nhật: {e}"))?;

    if !response.status().is_success() {
        return Err(format!(
            "Không kiểm tra được cập nhật (HTTP {}).",
            response.status().as_u16()
        ));
    }
    response
        .json()
        .await
        .map_err(|e| format!("Phản hồi GitHub Releases không hợp lệ: {e}"))
}

async fn latest_tools_release(
    client: &reqwest::Client,
    releases_url: &str,
) -> Result<GitHubRelease, String> {
    let latest: GitHubRelease =
        github_release_json(client, &format!("{releases_url}/latest")).await?;
    if latest.tools_version().is_some() {
        return Ok(latest);
    }

    // GitHub has one Latest label for both CVAT Tools and standalone Image View.
    const PAGE_SIZE: usize = 30;
    let mut page = 1;
    loop {
        let url = format!("{releases_url}?per_page={PAGE_SIZE}&page={page}");
        let releases: Vec<GitHubRelease> = github_release_json(client, &url).await?;
        let count = releases.len();
        if let Some((_, release)) = releases
            .into_iter()
            .filter_map(|release| Some((release.tools_version()?, release)))
            .max_by_key(|(version, _)| *version)
        {
            return Ok(release);
        }
        if count < PAGE_SIZE {
            return Err("Không tìm thấy bản phát hành CVAT Tools ổn định trên GitHub.".to_string());
        }
        page += 1;
    }
}

pub(crate) fn parse_expected_sha256(
    hash_text: &str,
    asset_name: &str,
    is_checksum_manifest: bool,
) -> Option<String> {
    let is_valid_sha256 = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit());

    for line in hash_text.lines() {
        let trimmed = line.trim().trim_start_matches('\u{feff}');
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        if !is_valid_sha256(hash) {
            continue;
        }
        if let Some(name) = parts.next() {
            let normalized = name.trim_start_matches('*').trim_start_matches("./");
            if normalized.eq_ignore_ascii_case(asset_name) {
                return Some(hash.to_lowercase());
            }
        }
    }

    if !is_checksum_manifest {
        let first = hash_text
            .trim_start_matches('\u{feff}')
            .split_whitespace()
            .next()
            .unwrap_or_default();
        if is_valid_sha256(first) {
            return Some(first.to_lowercase());
        }
    }

    None
}

pub(crate) async fn check_or_install_github_update(
    app: &AppHandle,
    http_client: &reqwest::Client,
    cvat: &CvatApiState,
    install_mode: bool,
) -> Result<Value, String> {
    if cvat
        .update_check_running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(json!({
            "available": false,
            "currentVersion": app.package_info().version.to_string(),
            "latestVersion": app.package_info().version.to_string(),
            "message": "Đang kiểm tra cập nhật…",
        }));
    }

    struct RunningGuard(Arc<AtomicBool>);
    impl Drop for RunningGuard {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }
    let _guard = RunningGuard(Arc::clone(&cvat.update_check_running));

    let current_version = app.package_info().version.to_string();

    let release = latest_tools_release(http_client, GITHUB_RELEASES_URL).await?;
    let latest_version = release.tag_name.trim_start_matches('v');

    if !is_newer_version(&current_version, latest_version)? {
        return Ok(json!({
            "available": false,
            "currentVersion": current_version,
            "latestVersion": latest_version,
            "message": format!("Bạn đang dùng phiên bản mới nhất ({current_version})."),
        }));
    }

    // In dev builds (`cfg!(debug_assertions)` or non-Windows), report clean availability metadata without overwriting cargo binary.
    if !cfg!(windows) || cfg!(debug_assertions) {
        let _ = app.emit("app:update:available", json!({ "version": latest_version }));
        return Ok(json!({
            "available": false,
            "currentVersion": current_version,
            "latestVersion": latest_version,
            "message": format!(
                "Phát hiện bản mới {latest_version} (hiện tại {current_version}). Kiểm tra cập nhật tự động chỉ cài đặt trong bản Windows đóng gói độc lập."
            ),
        }));
    }

    let portable_exe = std::env::var("PORTABLE_EXECUTABLE_FILE")
        .ok()
        .filter(|s| !s.trim().is_empty());
    // Standalone Tauri Windows builds are always single-file portable executables.
    let is_portable = true;
    let asset_name = format!("CVAT-Tools-{latest_version}-portable-win-x64.exe");
    let assets = release.assets.unwrap_or_default();
    let asset = assets.iter().find(|a| a.name == asset_name);
    let checksum_name = format!("{asset_name}.sha256");
    let checksum = assets
        .iter()
        .find(|a| a.name == checksum_name)
        .or_else(|| assets.iter().find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt")));

    let (Some(asset), Some(checksum)) = (asset, checksum) else {
        if !install_mode {
            return Ok(json!({
                "available": false,
                "currentVersion": current_version,
                "latestVersion": latest_version,
                "message": "Bản phát hành chưa có đủ gói cập nhật và checksum.",
            }));
        }
        return Err("Bản phát hành chưa có đủ gói cập nhật và checksum.".to_string());
    };

    if asset.size == 0 || asset.size > MAX_UPDATE_ASSET_BYTES {
        return Err("Gói cập nhật không hợp lệ.".to_string());
    }

    let _ = app.emit("app:update:available", json!({ "version": latest_version }));

    let hash_resp = http_client
        .get(&checksum.browser_download_url)
        .header("User-Agent", "CVAT-Box-Counter-Updater")
        .send()
        .await
        .map_err(|e| format!("Không tải được checksum cập nhật: {e}"))?;
    if !hash_resp.status().is_success() {
        return Err("Không tải được bản cập nhật.".to_string());
    }
    let hash_text = hash_resp
        .text()
        .await
        .map_err(|e| format!("Không đọc được checksum cập nhật: {e}"))?;
    let is_manifest = checksum.name.eq_ignore_ascii_case("SHA256SUMS.txt");
    let expected_hash = parse_expected_sha256(&hash_text, &asset_name, is_manifest)
        .ok_or_else(|| "Checksum bản cập nhật không hợp lệ.".to_string())?;

    let mut bin_resp = http_client
        .get(&asset.browser_download_url)
        .header("User-Agent", "CVAT-Box-Counter-Updater")
        .send()
        .await
        .map_err(|e| format!("Không tải được bản cập nhật: {e}"))?;
    if !bin_resp.status().is_success() {
        return Err("Không tải được bản cập nhật.".to_string());
    }

    let total_size = asset.size as usize;
    let mut binary = Vec::with_capacity(total_size);
    let mut percent: u64 = 0;
    let _ = app.emit(
        "app:update:progress",
        json!({ "percent": 0, "phase": "download" }),
    );

    while let Some(chunk) = bin_resp
        .chunk()
        .await
        .map_err(|e| format!("Lỗi tải gói cập nhật: {e}"))?
    {
        if binary.len() + chunk.len() > total_size {
            return Err("Gói cập nhật vượt kích thước dự kiến.".to_string());
        }
        binary.extend_from_slice(&chunk);
        let next = ((binary.len() as u64) * 100) / asset.size;
        if next != percent {
            percent = next;
            let _ = app.emit(
                "app:update:progress",
                json!({ "percent": percent, "phase": "download" }),
            );
        }
    }

    let _ = app.emit(
        "app:update:progress",
        json!({ "percent": 100, "phase": "prepare" }),
    );

    if binary.len() != total_size || sha256_hex(&binary) != expected_hash {
        return Err("Checksum bản cập nhật không khớp.".to_string());
    }

    let current_exe = std::env::current_exe()
        .map_err(|e| format!("Không xác định được đường dẫn thực thi: {e}"))?;
    let target_path = portable_exe
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| current_exe.clone());
    if !target_path.is_absolute() || target_path.parent().is_none() {
        return Err("Thư mục app không hợp lệ.".to_string());
    }

    let temp_app_dir = std::env::temp_dir().join("CVAT-Tools");
    let update_dir = temp_app_dir.join("updates");
    let staged_dir = update_dir.join(format!("patch-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&staged_dir)
        .map_err(|e| format!("Không tạo được thư mục tạm cập nhật: {e}"))?;

    let staged_file = staged_dir.join(&asset_name);
    if let Err(e) = std::fs::write(&staged_file, &binary) {
        let _ = std::fs::remove_dir_all(&staged_dir);
        return Err(format!("Không ghi được gói cập nhật tạm: {e}"));
    }

    let helper_dir = cvat.user_data_dir.join("updates");
    let _ = std::fs::create_dir_all(&helper_dir);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let status_path = helper_dir.join("status.json");
    let helper_path = helper_dir.join(format!("apply-{now_ms}.ps1"));
    let batch_path = helper_dir.join(format!("apply-{now_ms}.cmd"));
    let log_path = helper_dir.join("last-update.log");
    let launch_log = helper_dir.join("helper-launch.log");
    let backup_path = staged_dir.join(format!(
        "{}.backup",
        target_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("app")
    ));

    let share_volume = same_volume_root(&staged_dir, &target_path);
    let exe_name = current_exe
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("cvat-tools.exe");

    let script = build_updater_script(&UpdaterScriptOptions {
        target: &target_path.to_string_lossy(),
        staged: &staged_file.to_string_lossy(),
        staged_directory: &staged_dir.to_string_lossy(),
        update_directory: &update_dir.to_string_lossy(),
        temporary_app_directory: &temp_app_dir.to_string_lossy(),
        helper_path: &helper_path.to_string_lossy(),
        batch_path: &batch_path.to_string_lossy(),
        backup: &backup_path.to_string_lossy(),
        expected_hash: &expected_hash,
        log_path: &log_path.to_string_lossy(),
        status_path: &status_path.to_string_lossy(),
        from_version: &current_version,
        to_version: latest_version,
        executable_name: exe_name,
        pid: std::process::id(),
        is_portable,
        staged_and_target_share_volume: share_volume,
    });

    std::fs::write(&helper_path, format!("\u{feff}{script}"))
        .map_err(|e| format!("Không thể tạo script cập nhật: {e}"))?;
    std::fs::write(
        &status_path,
        json!({
            "state": "scheduled",
            "fromVersion": current_version,
            "toVersion": latest_version,
            "message": "Đã tải bản vá; đang khởi động trình cập nhật."
        })
        .to_string(),
    )
    .map_err(|e| format!("Không thể lưu trạng thái cập nhật: {e}"))?;
    std::fs::write(
        &batch_path,
        "@echo off\r\nstart \"\" /b \"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"%CVAT_UPDATE_SCRIPT%\" >>\"%CVAT_UPDATE_LOG%\" 2>&1\r\n",
    )
    .map_err(|e| format!("Không thể tạo trình khởi chạy cập nhật: {e}"))?;

    launch_windows_updater_batch(&batch_path, &helper_path, &launch_log)?;

    let mut helper_started = false;
    for _ in 0..100 {
        if let Ok(raw) = std::fs::read_to_string(&status_path) {
            let trimmed = raw.trim_start_matches('\u{feff}');
            if let Ok(status_json) = serde_json::from_str::<Value>(trimmed) {
                let state_str = status_json
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if state_str == "failed" {
                    let msg = status_json
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("Cập nhật thất bại.");
                    return Err(msg.to_string());
                }
                if !state_str.is_empty() && state_str != "scheduled" {
                    helper_started = true;
                    break;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    if !helper_started {
        return Err(format!(
            "Không khởi động được trình cập nhật. Nhật ký: {}",
            launch_log.to_string_lossy()
        ));
    }

    let _ = app.emit(
        "app:update:progress",
        json!({ "percent": 100, "phase": "restart" }),
    );
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        app_clone.exit(0);
    });

    Ok(json!({
        "available": true,
        "updating": true,
        "version": latest_version,
        "currentVersion": current_version,
        "latestVersion": latest_version,
        "message": format!("Đang tải và cài đặt phiên bản {latest_version}, ứng dụng sẽ tự khởi động lại…"),
    }))
}

fn same_volume_root(a: &Path, b: &Path) -> bool {
    let root_of = |p: &Path| -> Option<String> {
        p.components()
            .next()
            .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
    };
    match (root_of(a), root_of(b)) {
        (Some(ra), Some(rb)) => ra == rb,
        _ => false,
    }
}

#[cfg(windows)]
fn launch_windows_updater_batch(
    batch_path: &Path,
    helper_path: &Path,
    launch_log: &Path,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;

    std::process::Command::new("cmd.exe")
        .args(["/d", "/v:off", "/s", "/c"])
        .raw_arg("\"\"%CVAT_UPDATE_LAUNCHER%\"\"")
        .current_dir(std::env::temp_dir())
        .env("CVAT_UPDATE_LAUNCHER", batch_path)
        .env("CVAT_UPDATE_SCRIPT", helper_path)
        .env("CVAT_UPDATE_LOG", launch_log)
        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Không thể khởi chạy trình cập nhật: {e}"))
}

#[cfg(not(windows))]
fn launch_windows_updater_batch(
    _batch_path: &Path,
    _helper_path: &Path,
    _launch_log: &Path,
) -> Result<(), String> {
    Err("Kiểm tra cập nhật chỉ dùng trong bản Windows chạy độc lập.".to_string())
}

// ── Tauri IPC Commands ──────────────────────────────────────────────────────

#[tauri::command]
pub async fn app_info(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let executable_path = std::env::var("PORTABLE_EXECUTABLE_FILE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .map(|p| p.to_string_lossy().into_owned())
        })
        .unwrap_or_default();

    let user_data_dir = state.cvat.user_data_dir.clone();
    let legacy_dir = state.cvat.legacy_electron_dir.clone();
    let (settings, last_update) = tokio::task::spawn_blocking(move || {
        let s = read_updater_settings(&user_data_dir, legacy_dir.as_deref());
        let last = read_last_update_status(&user_data_dir, legacy_dir.as_deref());
        (s, last)
    })
    .await
    .map_err(|e| format!("Lỗi đọc thông tin ứng dụng: {e}"))?;

    Ok(json!({
        "version": app.package_info().version.to_string(),
        "executablePath": executable_path,
        "lastUpdate": last_update,
        "autoUpdate": settings.auto_update,
    }))
}

#[tauri::command]
pub async fn app_update_set_auto(
    enabled: bool,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let user_data_dir = state.cvat.user_data_dir.clone();
    let next = tokio::task::spawn_blocking(move || write_updater_settings(&user_data_dir, enabled))
        .await
        .map_err(|e| format!("Lỗi lưu cấu hình cập nhật: {e}"))??;
    Ok(json!({ "autoUpdate": next.auto_update }))
}

#[tauri::command]
pub async fn app_update_check(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    check_or_install_github_update(&app, &state.http_client, &state.cvat, false).await
}

#[tauri::command]
pub async fn app_update_install(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    check_or_install_github_update(&app, &state.http_client, &state.cvat, true).await
}

#[tauri::command]
pub async fn cvat_request(
    request: Value,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    execute_cvat_request(&state.http_client, &state.cvat, &request).await
}

#[tauri::command]
pub async fn cvat_dataset_cache_get(
    key: String,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    if key.is_empty() || key.len() > MAX_DATASET_CACHE_KEY_LEN {
        return Ok(Value::Null);
    }
    let user_data_dir = state.cvat.user_data_dir.clone();
    let legacy_dir = state.cvat.legacy_electron_dir.clone();
    tokio::task::spawn_blocking(move || {
        dataset_cache_get_sync(&user_data_dir, legacy_dir.as_deref(), &key)
    })
    .await
    .map_err(|e| format!("Lỗi đọc dataset cache: {e}"))
}

#[tauri::command]
pub async fn cvat_dataset_cache_set(
    key: String,
    data: Value,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    if key.is_empty() || key.len() > MAX_DATASET_CACHE_KEY_LEN {
        return Ok(false);
    }
    let user_data_dir = state.cvat.user_data_dir.clone();
    tokio::task::spawn_blocking(move || dataset_cache_set_sync(&user_data_dir, &key, &data))
        .await
        .map_err(|e| format!("Lỗi ghi dataset cache: {e}"))
}

#[tauri::command]
pub async fn cvat_token_get(
    server_url: Option<String>,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    token_get_inner(&state.cvat, server_url.as_deref())
}

#[tauri::command]
pub async fn cvat_token_set(
    token: Option<String>,
    server_url: Option<String>,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    token_set_inner(&state.cvat, token.as_deref(), server_url.as_deref())
}

#[tauri::command]
pub async fn cvat_token_has_default(
    state: State<'_, AppState>,
) -> Result<bool, String> {
    Ok(!state.cvat.default_tokens().is_empty())
}

#[tauri::command]
pub async fn cvat_backup_save(
    payload: Value,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let user_data_dir = state.cvat.user_data_dir.clone();
    let backup_path =
        tokio::task::spawn_blocking(move || save_backup_sync(&user_data_dir, &payload))
            .await
            .map_err(|e| format!("Lỗi lưu backup: {e}"))??;
    Ok(json!({ "path": backup_path.to_string_lossy() }))
}

#[tauri::command]
pub async fn cvat_backup_open_folder(
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let backup_dir = state.cvat.user_data_dir.join("cvat-backups");
    std::fs::create_dir_all(&backup_dir)
        .map_err(|e| format!("Không thể tạo thư mục backup: {e}"))?;
    open::that(&backup_dir).map_err(|e| format!("Không thể mở thư mục backup: {e}"))
}

// ── Unit Tests ──────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    struct TempTestDir(PathBuf);

    impl TempTestDir {
        fn new(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("cvat-core-test-{prefix}-{}", Uuid::new_v4()));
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
    fn rfc4648_base64_encode_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(
            base64_encode(&[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]),
            "/9j/4AAQ"
        );
    }

    #[test]
    fn cvat_api_base_url_normalizes_and_validates() {
        assert_eq!(
            cvat_api_base_url("https://app.cvat.ai").unwrap(),
            "https://app.cvat.ai/api"
        );
        assert_eq!(
            cvat_api_base_url("https://app.cvat.ai/").unwrap(),
            "https://app.cvat.ai/api"
        );
        assert_eq!(
            cvat_api_base_url("http://10.43.2.147:8080/api/").unwrap(),
            "http://10.43.2.147:8080/api"
        );
        assert!(cvat_api_base_url("").is_err());
        assert!(cvat_api_base_url("ftp://example.com").is_err());
        assert!(cvat_api_base_url("not-a-url").is_err());
    }

    #[test]
    fn cvat_path_matches_all_17_resources_and_rejects_invalid() {
        assert_eq!(
            cvat_path(&json!({ "resource": "tasks" })).unwrap(),
            "/tasks?page_size=1000"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "jobs", "taskId": 42 })).unwrap(),
            "/jobs?task_id=42&page_size=1000"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "labels", "taskId": 42 })).unwrap(),
            "/labels?task_id=42&page_size=1000"
        );

        assert_eq!(
            cvat_path(&json!({ "resource": "job", "jobId": 7 })).unwrap(),
            "/jobs/7"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "jobMeta", "jobId": 7 })).unwrap(),
            "/jobs/7/data/meta"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "jobAnnotations", "jobId": 7 })).unwrap(),
            "/jobs/7/annotations"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "jobAnnotationsCreate", "jobId": 7 })).unwrap(),
            "/jobs/7/annotations?action=create"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "jobAnnotationsUpdate", "jobId": 7 })).unwrap(),
            "/jobs/7/annotations?action=update"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "jobAnnotationsDelete", "jobId": 7 })).unwrap(),
            "/jobs/7/annotations?action=delete"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "jobFrame", "jobId": 7, "frameId": "15" })).unwrap(),
            "/jobs/7/data?type=frame&number=15&quality=compressed"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "jobFrame", "jobId": 7, "frameId": 0 })).unwrap(),
            "/jobs/7/data?type=frame&number=0&quality=compressed"
        );

        assert_eq!(
            cvat_path(&json!({ "resource": "task", "taskId": 99 })).unwrap(),
            "/tasks/99"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "meta", "taskId": 99 })).unwrap(),
            "/tasks/99/data/meta"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "annotations", "taskId": 99 })).unwrap(),
            "/tasks/99/annotations"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "taskAnnotationsCreate", "taskId": 99 })).unwrap(),
            "/tasks/99/annotations?action=create"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "taskAnnotationsUpdate", "taskId": 99 })).unwrap(),
            "/tasks/99/annotations?action=update"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "taskAnnotationsDelete", "taskId": 99 })).unwrap(),
            "/tasks/99/annotations?action=delete"
        );
        assert_eq!(
            cvat_path(&json!({ "resource": "frame", "taskId": 99, "frameId": "120" })).unwrap(),
            "/tasks/99/data?type=frame&number=120&quality=compressed"
        );

        // Reject invalid taskId / frameId / unknown resource
        assert!(cvat_path(&json!({ "resource": "task", "taskId": 0 })).is_err());
        assert!(cvat_path(&json!({ "resource": "frame", "taskId": 10, "frameId": "12a" })).is_err());
        assert!(cvat_path(&json!({ "resource": "unknownResource", "taskId": 10 })).is_err());
    }

    #[test]
    fn method_allowlist_enforced_for_get_and_patch() {
        assert!(validate_cvat_method_and_resource("GET", "tasks").is_ok());
        assert!(validate_cvat_method_and_resource("GET", "frame").is_ok());
        assert!(validate_cvat_method_and_resource("PATCH", "jobAnnotationsCreate").is_ok());
        assert!(validate_cvat_method_and_resource("PATCH", "jobAnnotationsUpdate").is_ok());
        assert!(validate_cvat_method_and_resource("PATCH", "jobAnnotationsDelete").is_ok());
        assert!(validate_cvat_method_and_resource("PATCH", "taskAnnotationsCreate").is_ok());
        assert!(validate_cvat_method_and_resource("PATCH", "taskAnnotationsUpdate").is_ok());
        assert!(validate_cvat_method_and_resource("PATCH", "taskAnnotationsDelete").is_ok());

        // Forbidden combinations
        assert!(validate_cvat_method_and_resource("DELETE", "jobAnnotationsDelete").is_err());
        assert!(validate_cvat_method_and_resource("POST", "tasks").is_err());
        assert!(validate_cvat_method_and_resource("PATCH", "tasks").is_err());
        assert!(validate_cvat_method_and_resource("PATCH", "annotations").is_err());
        assert!(validate_cvat_method_and_resource("GET", "jobAnnotationsCreate").is_err());
        assert!(validate_cvat_method_and_resource("GET", "taskAnnotationsDelete").is_err());
    }

    #[test]
    fn parse_token_txt_supports_server_scoped_wildcard_and_bare_tokens() {
        let content = "\u{feff}# comment\n\nhttps://APP.CVAT.AI/ = pat_cvat_ai \n*=pat_wildcard\n";
        let parsed = parse_token_txt(content);
        assert_eq!(parsed.get("https://app.cvat.ai").unwrap(), "pat_cvat_ai");
        assert_eq!(parsed.get("*").unwrap(), "pat_wildcard");

        let bare = parse_token_txt("bare_pat_token_123\n");
        assert_eq!(bare.get("*").unwrap(), "bare_pat_token_123");
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_token_storage_and_electron_fallback_migration() {
        let primary_dir = TempTestDir::new("pat-primary");
        let legacy_dir = TempTestDir::new("pat-legacy");
        let server = "http://10.43.2.147:8080/";

        // Seed token in legacy Electron directory (`%APPDATA%\cvat-duplicate-box-detector`)
        let filename = stored_token_filename(Some(server)).unwrap();
        assert!(filename.starts_with("cvat-pat-") && filename.ends_with(".bin"));
        let legacy_encrypted = dpapi::encrypt_string("legacy_electron_pat_999").unwrap();
        std::fs::write(legacy_dir.0.join(&filename), legacy_encrypted).unwrap();

        let state = CvatApiState::with_dirs(&primary_dir.0, Some(legacy_dir.0.clone()));
        // Reading falls back to legacy Electron token and migrates it into primary_dir
        let got = token_get_inner(&state, Some(server)).unwrap();
        assert_eq!(got.as_deref(), Some("legacy_electron_pat_999"));
        assert!(primary_dir.0.join(&filename).exists());

        // Overwriting token updates primary_dir
        token_set_inner(&state, Some("  updated_pat_123  "), Some(server)).unwrap();
        let got2 = token_get_inner(&state, Some(server)).unwrap();
        assert_eq!(got2.as_deref(), Some("updated_pat_123"));

        // Clearing token deletes from primary_dir
        token_set_inner(&state, Some("   "), Some(server)).unwrap();
        assert!(!primary_dir.0.join(&filename).exists());
    }

    #[test]
    fn dataset_cache_atomic_roundtrip_and_key_bounds() {
        let dir = TempTestDir::new("dataset-cache");
        let key = "https://app.cvat.ai/api|job:123|annotations|2026-12-18T00:00:00Z";
        let payload = json!({
            "shapes": [{ "id": 1, "label_id": 5, "points": [10.0, 20.0, 30.0, 40.0] }],
            "tracks": []
        });

        assert_eq!(dataset_cache_get_sync(&dir.0, None, key), Value::Null);
        assert!(dataset_cache_set_sync(&dir.0, key, &payload));
        assert_eq!(dataset_cache_get_sync(&dir.0, None, key), payload);

        // Overwrite existing entry atomically
        let payload2 = json!({ "shapes": [], "tracks": [{ "id": 9 }] });
        assert!(dataset_cache_set_sync(&dir.0, key, &payload2));
        assert_eq!(dataset_cache_get_sync(&dir.0, None, key), payload2);

        // Reject empty and overly long keys
        assert!(!dataset_cache_set_sync(&dir.0, "", &payload));
        let huge_key = "k".repeat(MAX_DATASET_CACHE_KEY_LEN + 1);
        assert!(!dataset_cache_set_sync(&dir.0, &huge_key, &payload));
        assert_eq!(dataset_cache_get_sync(&dir.0, None, &huge_key), Value::Null);
    }

    #[test]
    fn backup_save_writes_formatted_file_and_validates_payload() {
        let dir = TempTestDir::new("backups");
        assert!(save_backup_sync(&dir.0, &json!({ "serverUrl": "https://app.cvat.ai" })).is_err());

        let job_backup = save_backup_sync(
            &dir.0,
            &json!({
                "serverUrl": "http://10.43.2.147:8080",
                "taskId": 12,
                "jobId": 34,
                "deletedShapes": [{ "id": 100 }]
            }),
        )
        .unwrap();
        assert!(job_backup.exists());
        let fname = job_backup.file_name().unwrap().to_string_lossy();
        assert!(fname.starts_with("job-34-10.43.2.147-"));
        assert!(fname.ends_with(".json"));

        let task_backup = save_backup_sync(
            &dir.0,
            &json!({
                "serverUrl": "https://app.cvat.ai",
                "taskId": 88,
                "deletedShapes": []
            }),
        )
        .unwrap();
        let tfname = task_backup.file_name().unwrap().to_string_lossy();
        assert!(tfname.starts_with("task-88-app.cvat.ai-"));
    }

    #[test]
    fn updater_settings_persistence_and_semver_comparison() {
        let dir = TempTestDir::new("updater");
        assert!(read_updater_settings(&dir.0, None).auto_update);

        write_updater_settings(&dir.0, false).unwrap();
        assert!(!read_updater_settings(&dir.0, None).auto_update);

        write_updater_settings(&dir.0, true).unwrap();
        assert!(read_updater_settings(&dir.0, None).auto_update);

        assert!(is_newer_version("1.2.66", "1.2.67").unwrap());
        assert!(is_newer_version("1.2.66", "v1.3.0").unwrap());
        assert!(!is_newer_version("1.2.66", "1.2.66").unwrap());
        assert!(!is_newer_version("1.2.66", "1.2.65").unwrap());
        assert!(is_newer_version("1.2.66", "invalid-tag").is_err());
    }

    #[tokio::test]
    async fn updater_recovers_when_latest_is_standalone_image_view() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let image_view =
                json!({"tag_name": "imageview-v1.0.0", "draft": false, "prerelease": false});
            let releases = json!([
                image_view,
                {"tag_name": "v3.0.0", "draft": true, "prerelease": false},
                {"tag_name": "v2.0.0", "draft": false, "prerelease": true},
                {"tag_name": "v1.4.0-rc1", "draft": false, "prerelease": false},
                {"tag_name": "v1.3.9", "draft": false, "prerelease": false},
                {"tag_name": "v1.3.10", "draft": false, "prerelease": false}
            ]);
            for (path, body) in [
                ("/releases/latest", image_view),
                ("/releases?per_page=30&page=1", releases),
            ] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                assert!(String::from_utf8_lossy(&buf[..n]).starts_with(&format!("GET {path} ")));
                let body = body.to_string();
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let release = latest_tools_release(&client, &format!("http://{addr}/releases"))
            .await
            .unwrap();
        assert_eq!(release.tag_name, "v1.3.10");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn cvat_request_executes_json_204_and_frame_base64_against_local_server() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                let req_str = String::from_utf8_lossy(&buf[..n]);
                let first_line = req_str.lines().next().unwrap_or("");

                assert!(req_str.contains("authorization: Bearer test_pat_token") || req_str.contains("Authorization: Bearer test_pat_token"));

                if first_line.starts_with("GET /api/tasks?page_size=1000") {
                    let body = r#"{"results":[{"id":1,"name":"Demo"}]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    stream.write_all(resp.as_bytes()).await.unwrap();
                } else if first_line.starts_with("PATCH /api/jobs/7/annotations?action=delete") {
                    let resp = "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n";
                    stream.write_all(resp.as_bytes()).await.unwrap();
                } else if first_line.starts_with("GET /api/jobs/7/data?type=frame&number=3&quality=compressed") {
                    let img: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        img.len()
                    );
                    stream.write_all(header.as_bytes()).await.unwrap();
                    stream.write_all(img).await.unwrap();
                }
            }
        });

        let temp = TempTestDir::new("cvat-http");
        let cvat = CvatApiState::with_dirs(&temp.0, None);
        let client = reqwest::Client::new();
        let server_url = format!("http://{addr}");

        // 1. JSON GET
        let res1 = execute_cvat_request(
            &client,
            &cvat,
            &json!({
                "serverUrl": server_url,
                "token": "test_pat_token",
                "resource": "tasks",
            }),
        )
        .await
        .unwrap();
        assert_eq!(res1["status"], 200);
        assert_eq!(res1["data"]["results"][0]["name"], "Demo");

        // 2. PATCH 204
        let res2 = execute_cvat_request(
            &client,
            &cvat,
            &json!({
                "serverUrl": server_url,
                "token": "test_pat_token",
                "resource": "jobAnnotationsDelete",
                "jobId": 7,
                "method": "PATCH",
                "body": { "shapes": [], "tracks": [], "tags": [] }
            }),
        )
        .await
        .unwrap();
        assert_eq!(res2["status"], 204);
        assert!(res2["data"].is_null());

        // 3. Frame binary -> dataBase64
        let res3 = execute_cvat_request(
            &client,
            &cvat,
            &json!({
                "serverUrl": server_url,
                "token": "test_pat_token",
                "resource": "jobFrame",
                "jobId": 7,
                "frameId": "3"
            }),
        )
        .await
        .unwrap();
        assert_eq!(res3["status"], 200);
        assert_eq!(res3["contentType"], "image/png");
        assert_eq!(
            res3["dataBase64"],
            base64_encode(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A])
        );

        server.await.unwrap();
    }

    #[test]
    fn parse_expected_sha256_supports_sidecar_and_manifest() {
        let hash = "a".repeat(64);
        let other = "b".repeat(64);
        let asset = "CVAT-Tools-1.2.79-portable-win-x64.exe";

        // Sidecar .sha256 with filename
        assert_eq!(
            parse_expected_sha256(&format!("{}  {}\n", hash.to_uppercase(), asset), asset, false),
            Some(hash.clone())
        );

        // Sidecar .sha256 with bare hash
        assert_eq!(
            parse_expected_sha256(&format!("{hash}\r\n"), asset, false),
            Some(hash.clone())
        );

        // Multi-line SHA256SUMS.txt manifest
        let manifest = format!(
            "{other}  CVAT-Tools-1.2.79-win-x64.zip\n{hash} *{asset}\n"
        );
        assert_eq!(
            parse_expected_sha256(&manifest, asset, true),
            Some(hash.clone())
        );

        // Manifest missing target asset returns None
        assert_eq!(
            parse_expected_sha256(&format!("{other}  other.exe\n"), asset, true),
            None
        );
    }
}

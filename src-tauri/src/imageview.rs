//! ImageView session manager, 2-tier (512 MB RAM LRU + disk) frame cache/preload pipeline,
//! binary `viewer_frame` IPC, and `cvatframe://` asynchronous protocol handler.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::Read as _,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex, RwLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bytes::Bytes;
use lru::LruCache;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{
    http::{Request, Response},
    ipc::Response as IpcResponse,
    AppHandle, Manager, Runtime, State, UriSchemeContext, UriSchemeResponder,
};
use tokio::sync::Notify;
use url::Url;
use uuid::Uuid;

use crate::AppState;

/// Default RAM Tier-1 LRU budget: 512 MiB of compressed frame bytes.
pub const DEFAULT_RAM_BUDGET_BYTES: usize = 512 * 1024 * 1024;
/// Default Disk Tier-2 quota in GiB.
pub const DEFAULT_DISK_LIMIT_GB: f64 = 100.0;
/// Minimum Disk Tier-2 quota in GiB.
pub const MIN_DISK_LIMIT_GB: f64 = 0.1;
/// Maximum Disk Tier-2 quota in GiB.
pub const MAX_DISK_LIMIT_GB: f64 = 150.0;
/// Maximum concurrent CVAT frame HTTP downloads across interactive/prefetch/preload slots.
pub const MAX_CONCURRENT_DOWNLOADS: usize = 6;
/// Debounce window before flushing `index.json` asynchronously in background (matches Electron v1.2.68).
const INDEX_SAVE_DEBOUNCE_MS: u64 = 30_000;
/// Adjacent frame radius around a locked Job prioritized for boundary comparison.
const LOCKED_JOB_NEIGHBOR_RADIUS: u64 = 50;
/// Gentle sleep (ms) between background tail frames outside the locked job / active window so UI & SSD stay snappy.
const BACKGROUND_PRELOAD_IDLE_MS: u64 = 80;
/// Re-validate CVAT session permissions every 60 seconds.
const AUTH_REVALIDATE_TTL: Duration = Duration::from_secs(60);

const BYTES_PER_GB: f64 = 1024.0 * 1024.0 * 1024.0;

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn is_valid_cache_filename(name: &str) -> bool {
    if name.len() != 70 || !name.ends_with(".cache") {
        return false;
    }
    name[..64]
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_stale_tmp_filename(name: &str) -> bool {
    name.len() > 69
        && name.ends_with(".tmp")
        && name.as_bytes().get(64) == Some(&b'.')
        && name[..64]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn gb_to_bytes(limit_gb: f64) -> u64 {
    (limit_gb * BYTES_PER_GB).round() as u64
}

/// Validates a CVAT server URL cleanly (`http:` or `https:`, no credentials/query/fragment)
/// and normalizes it to `<origin_and_path>/api`.
pub fn validate_and_normalize_cvat_api_base(server_url: &str) -> Result<String, String> {
    let trimmed = server_url.trim();
    let parsed = Url::parse(trimmed).map_err(|_| "URL CVAT không hợp lệ.".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("URL CVAT không hợp lệ.".to_string());
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("URL CVAT không hợp lệ.".to_string());
    }
    let normalized = parsed.as_str().trim_end_matches('/');
    let without_api = normalized.strip_suffix("/api").unwrap_or(normalized);
    Ok(format!("{without_api}/api"))
}

fn server_lookup_key(server_url: &str) -> String {
    server_url.trim().trim_end_matches('/').to_lowercase()
}

/// Computes the exact cache key JSON array matching `desktop/imageview-service.cjs`:
/// `JSON.stringify([scope, taskId, revisionHex, frameId, "compressed"])`.
pub fn build_frame_cache_key(
    scope: &str,
    task_id: u64,
    revision_hex: &str,
    frame_id: u64,
) -> String {
    serde_json::to_string(&(scope, task_id, revision_hex, frame_id, "compressed"))
        .unwrap_or_else(|_| format!("[\"{scope}\",{task_id},\"{revision_hex}\",{frame_id},\"compressed\"]"))
}

/// Encodes `(content_type, raw_bytes)` into binary framing for `viewer_frame` IPC:
/// `[ct_len as u8][ct_utf8_bytes][raw_image_bytes]`.
pub fn encode_binary_frame_payload(content_type: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    let ct_bytes = content_type.as_bytes();
    let ct_len = u8::try_from(ct_bytes.len())
        .map_err(|_| "Content-Type ảnh vượt quá 255 byte.".to_string())?;
    if ct_len == 0 {
        return Err("Content-Type ảnh không hợp lệ.".to_string());
    }
    let mut framed = Vec::with_capacity(1 + ct_bytes.len() + data.len());
    framed.push(ct_len);
    framed.extend_from_slice(ct_bytes);
    framed.extend_from_slice(data);
    Ok(framed)
}

/// Decodes `[ct_len as u8][ct_utf8_bytes][raw_image_bytes]`.
/// Returns `Ok(None)` when `ct_len == 0` (cancelled sentinel).
pub fn decode_binary_frame_payload(framed: &[u8]) -> Result<Option<(String, &[u8])>, String> {
    let Some(&ct_len_u8) = framed.first() else {
        return Err("Empty binary frame response".to_string());
    };
    if ct_len_u8 == 0 {
        return Ok(None);
    }
    let ct_len = ct_len_u8 as usize;
    if framed.len() < 1 + ct_len {
        return Err("Truncated binary frame header".to_string());
    }
    let ct = std::str::from_utf8(&framed[1..1 + ct_len])
        .map_err(|_| "Invalid UTF-8 in frame content-type".to_string())?
        .to_string();
    Ok(Some((ct, &framed[1 + ct_len..])))
}

// ---------------------------------------------------------------------------
// Token Resolution (DPAPI + Electron migration fallback + token.txt + env)
// ---------------------------------------------------------------------------

fn parse_token_txt_contents(contents: &str, server_key: &str) -> Option<String> {
    let mut wildcard: Option<String> = None;
    for raw_line in contents.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(eq_idx) = line.find('=') {
            let srv = line[..eq_idx].trim().trim_end_matches('/').to_lowercase();
            let tok = line[eq_idx + 1..].trim();
            if tok.is_empty() {
                continue;
            }
            if srv == server_key {
                return Some(tok.to_string());
            }
            if srv == "*" && wildcard.is_none() {
                wildcard = Some(tok.to_string());
            }
        } else if wildcard.is_none() {
            wildcard = Some(line.to_string());
        }
    }
    wildcard
}

fn candidate_data_dirs(user_data_dir: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![user_data_dir.to_path_buf()];
    for electron_dir in crate::cvat_api::resolve_legacy_electron_dirs(user_data_dir) {
        if !dirs.contains(&electron_dir) {
            dirs.push(electron_dir);
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        let tauri_id_dir = PathBuf::from(&appdata).join("com.ndcli.cvatboxcounter");
        if tauri_id_dir != user_data_dir && !dirs.contains(&tauri_id_dir) {
            dirs.push(tauri_id_dir);
        }
    }
    dirs
}

/// Resolves a CVAT PAT when `supplied_token` is empty:
/// 1. `<user_data_dir>/cvat-pat-<sha256(api_base)>.bin` (or Electron `%APPDATA%\cvat-duplicate-box-detector\...`)
/// 2. `<user_data_dir>/cvat-pat.bin` (unscoped fallback)
/// 3. `cvat-default-pats.bin` (DPAPI encrypted JSON map `{ "<server>": "<pat>", "*": "<pat>" }`)
/// 4. `token.txt` in current working dir or executable dir
/// 5. Compile-time `option_env!("CVAT_DEFAULT_PAT")` or runtime `CVAT_DEFAULT_PAT`
pub fn resolve_token_for_server(
    user_data_dir: &Path,
    server_url: &str,
    supplied_token: Option<&str>,
) -> String {
    if let Some(tok) = supplied_token {
        let trimmed = tok.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    let Ok(api_base) = validate_and_normalize_cvat_api_base(server_url) else {
        return String::new();
    };
    let pat_hash = sha256_hex(api_base.as_bytes());
    let scoped_filename = format!("cvat-pat-{pat_hash}.bin");
    let server_key = server_lookup_key(server_url);
    let dirs = candidate_data_dirs(user_data_dir);

    if crate::dpapi::is_encryption_available() {
        for dir in &dirs {
            let scoped_path = dir.join(&scoped_filename);
            if let Ok(cipher) = std::fs::read(&scoped_path) {
                if let Ok(plain) = crate::dpapi::decrypt_string_from_dir(&cipher, dir) {
                    let trimmed = plain.trim();
                    if !trimmed.is_empty() {
                        return trimmed.to_string();
                    }
                }
            }
        }
        for dir in &dirs {
            let unscoped_path = dir.join("cvat-pat.bin");
            if let Ok(cipher) = std::fs::read(&unscoped_path) {
                if let Ok(plain) = crate::dpapi::decrypt_string_from_dir(&cipher, dir) {
                    let trimmed = plain.trim();
                    if !trimmed.is_empty() {
                        return trimmed.to_string();
                    }
                }
            }
        }
        for dir in &dirs {
            let defaults_path = dir.join("cvat-default-pats.bin");
            if let Ok(cipher) = std::fs::read(&defaults_path) {
                if let Ok(plain) = crate::dpapi::decrypt_string_from_dir(&cipher, dir) {
                    if let Ok(map) = serde_json::from_str::<HashMap<String, String>>(&plain) {
                        if let Some(tok) = map.get(&server_key).or_else(|| map.get("*")) {
                            let trimmed = tok.trim();
                            if !trimmed.is_empty() {
                                return trimmed.to_string();
                            }
                        }
                    }
                }
            }
        }
    }

    let mut token_txt_paths = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        token_txt_paths.push(cwd.join("token.txt"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            token_txt_paths.push(exe_dir.join("token.txt"));
        }
    }
    for path in token_txt_paths {
        if let Ok(contents) = std::fs::read_to_string(&path) {
            if let Some(tok) = parse_token_txt_contents(&contents, &server_key) {
                return tok;
            }
        }
    }

    if let Some(compile_pat) = option_env!("CVAT_DEFAULT_PAT") {
        let trimmed = compile_pat.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(env_pat) = std::env::var("CVAT_DEFAULT_PAT") {
        let trimmed = env_pat.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    String::new()
}

// ---------------------------------------------------------------------------
// Tier 1 (Hot RAM LRU) + Tier 2 (Disk Cache compatible with Electron v1)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct CachedFrame {
    pub data: Bytes,
    pub content_type: String,
}

struct RamLruTier {
    lru: LruCache<String, CachedFrame>,
    current_bytes: usize,
    budget_bytes: usize,
}

impl RamLruTier {
    fn new(budget_bytes: usize) -> Self {
        Self {
            lru: LruCache::unbounded(),
            current_bytes: 0,
            budget_bytes,
        }
    }

    fn get(&mut self, sha_hex: &str) -> Option<CachedFrame> {
        self.lru.get(sha_hex).cloned()
    }

    fn peek_contains(&self, sha_hex: &str) -> bool {
        self.lru.contains(sha_hex)
    }

    fn insert(&mut self, sha_hex: String, frame: CachedFrame) {
        let size = frame.data.len();
        if size > self.budget_bytes || self.budget_bytes == 0 {
            return;
        }
        if let Some(prev) = self.lru.pop(&sha_hex) {
            self.current_bytes = self.current_bytes.saturating_sub(prev.data.len());
        }
        while self.current_bytes + size > self.budget_bytes {
            let Some((_, evicted)) = self.lru.pop_lru() else {
                break;
            };
            self.current_bytes = self.current_bytes.saturating_sub(evicted.data.len());
        }
        self.current_bytes += size;
        self.lru.put(sha_hex, frame);
    }

    fn remove(&mut self, sha_hex: &str) {
        if let Some(prev) = self.lru.pop(sha_hex) {
            self.current_bytes = self.current_bytes.saturating_sub(prev.data.len());
        }
    }

    fn clear(&mut self) {
        self.lru.clear();
        self.current_bytes = 0;
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct DiskEntryMeta {
    size: u64,
    touched: f64,
    #[serde(rename = "taskId")]
    task_id: Option<u64>,
    #[serde(rename = "taskName", default)]
    task_name: String,
}

#[derive(Serialize, Deserialize)]
struct DiskIndexPayload {
    version: u32,
    entries: HashMap<String, DiskEntryMeta>,
}

#[derive(Serialize, Deserialize)]
struct DiskSettingsPayload {
    #[serde(rename = "limitGB")]
    limit_gb: f64,
}

#[derive(Serialize, Deserialize)]
struct CacheFileHeader {
    #[serde(rename = "savedAt")]
    saved_at: Option<f64>,
    #[serde(rename = "contentType")]
    content_type: Option<String>,
    digest: Option<String>,
    #[serde(rename = "taskId")]
    task_id: Option<i64>,
    #[serde(rename = "taskName")]
    task_name: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct TaskCacheSummary {
    #[serde(rename = "taskId")]
    pub task_id: Option<u64>,
    #[serde(rename = "taskName")]
    pub task_name: String,
    pub bytes: u64,
    pub entries: usize,
    pub files: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CacheSummary {
    pub bytes: u64,
    pub entries: usize,
    #[serde(rename = "limitGB")]
    pub limit_gb: f64,
    #[serde(rename = "ramBytes")]
    pub ram_bytes: usize,
    #[serde(rename = "ramEntries")]
    pub ram_entries: usize,
    pub tasks: Vec<TaskCacheSummary>,
    #[serde(rename = "byTask")]
    pub by_task: Vec<TaskCacheSummary>,
}

struct DiskTierState {
    limit_gb: f64,
    entries: HashMap<String, DiskEntryMeta>,
    pins: HashMap<String, HashSet<String>>,
    total_bytes: u64,
    index_dirty: bool,
}

impl DiskTierState {
    fn new() -> Self {
        Self {
            limit_gb: DEFAULT_DISK_LIMIT_GB,
            entries: HashMap::new(),
            pins: HashMap::new(),
            total_bytes: 0,
            index_dirty: false,
        }
    }

    fn is_protected(&self, filename: &str) -> bool {
        self.pins.values().any(|set| set.contains(filename))
    }

    fn candidates_for_eviction(&self, exclude_file: Option<&str>, needed_extra: u64) -> Vec<String> {
        let limit_bytes = gb_to_bytes(self.limit_gb);
        if self.total_bytes.saturating_add(needed_extra) <= limit_bytes {
            return Vec::new();
        }
        let mut ordered: Vec<(&String, f64, u64)> = self
            .entries
            .iter()
            .filter(|(file, _)| {
                Some(file.as_str()) != exclude_file && !self.is_protected(file.as_str())
            })
            .map(|(file, meta)| (file, meta.touched, meta.size))
            .collect();
        ordered.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));

        let mut projected = self.total_bytes.saturating_add(needed_extra);
        let mut victims = Vec::new();
        for (file, _, size) in ordered {
            if projected <= limit_bytes {
                break;
            }
            victims.push(file.clone());
            projected = projected.saturating_sub(size);
        }
        victims
    }
}

pub struct ImageViewCache {
    directory: PathBuf,
    fallback_directory: Option<PathBuf>,
    dir_created: AtomicBool,
    ram: Mutex<RamLruTier>,
    disk: Mutex<DiskTierState>,
    init_cell: tokio::sync::OnceCell<()>,
    index_flush_scheduled: AtomicBool,
    index_write_mutex: tokio::sync::Mutex<()>,
    touch_counter: AtomicU64,
}

impl ImageViewCache {
    pub fn new(directory: PathBuf) -> Arc<Self> {
        Self::with_budgets(directory, DEFAULT_RAM_BUDGET_BYTES, None)
    }

    pub fn with_fallback(
        directory: PathBuf,
        ram_budget_bytes: usize,
        fallback_directory: Option<PathBuf>,
    ) -> Arc<Self> {
        Self::with_budgets(directory, ram_budget_bytes, fallback_directory)
    }

    pub fn with_budgets(
        directory: PathBuf,
        ram_budget_bytes: usize,
        fallback_directory: Option<PathBuf>,
    ) -> Arc<Self> {
        let clean_fallback = fallback_directory.filter(|fb| fb != &directory);
        Arc::new(Self {
            directory,
            fallback_directory: clean_fallback,
            dir_created: AtomicBool::new(false),
            ram: Mutex::new(RamLruTier::new(ram_budget_bytes)),
            disk: Mutex::new(DiskTierState::new()),
            init_cell: tokio::sync::OnceCell::new(),
            index_flush_scheduled: AtomicBool::new(false),
            index_write_mutex: tokio::sync::Mutex::new(()),
            touch_counter: AtomicU64::new(0),
        })
    }

    fn next_touch_timestamp(&self) -> f64 {
        // Sub-millisecond monotonic bump guarantees deterministic LRU order even on rapid bursts.
        let ms = now_epoch_ms() as f64;
        let seq = (self.touch_counter.fetch_add(1, Ordering::Relaxed) % 1000) as f64 * 0.001;
        ms + seq
    }

    pub fn key_hash(key: &str) -> String {
        sha256_hex(key.as_bytes())
    }

    pub fn filename_for_hash(sha_hex: &str) -> String {
        format!("{sha_hex}.cache")
    }

    pub fn filename(key: &str) -> String {
        Self::filename_for_hash(&Self::key_hash(key))
    }

    pub async fn ensure_initialized(self: &Arc<Self>) {
        let this = Arc::clone(self);
        let _ = self
            .init_cell
            .get_or_init(|| async move {
                this.initialize_inner().await;
            })
            .await;
    }

    async fn initialize_inner(self: &Arc<Self>) {
        let dir = self.directory.clone();
        let scan_result = tokio::task::spawn_blocking(move || {
            let _ = std::fs::create_dir_all(&dir);

            let mut limit_gb = DEFAULT_DISK_LIMIT_GB;
            if let Ok(raw_settings) = std::fs::read_to_string(dir.join("settings.json")) {
                if let Ok(parsed) = serde_json::from_str::<DiskSettingsPayload>(&raw_settings) {
                    if parsed.limit_gb.is_finite()
                        && (MIN_DISK_LIMIT_GB..=MAX_DISK_LIMIT_GB).contains(&parsed.limit_gb)
                    {
                        limit_gb = parsed.limit_gb;
                    }
                }
            }

            let mut indexed: HashMap<String, DiskEntryMeta> = HashMap::new();
            if let Ok(raw_index) = std::fs::read_to_string(dir.join("index.json")) {
                if let Ok(parsed) = serde_json::from_str::<DiskIndexPayload>(&raw_index) {
                    if parsed.version == 1 {
                        for (file, mut meta) in parsed.entries {
                            if is_valid_cache_filename(&file) && meta.touched.is_finite() {
                                if meta.task_id == Some(0) {
                                    meta.task_id = None;
                                }
                                indexed.insert(file, meta);
                            }
                        }
                    }
                }
            }

            let mut entries: HashMap<String, DiskEntryMeta> = HashMap::new();
            let mut total_bytes: u64 = 0;
            let mut missing_files: Vec<String> = Vec::new();

            if let Ok(read_dir) = std::fs::read_dir(&dir) {
                for item in read_dir.flatten() {
                    let file_name = item.file_name().to_string_lossy().to_string();
                    if is_valid_cache_filename(&file_name) {
                        if let Some(hit) = indexed.get(&file_name) {
                            total_bytes += hit.size;
                            entries.insert(file_name, hit.clone());
                        } else {
                            missing_files.push(file_name);
                        }
                    } else if is_stale_tmp_filename(&file_name) {
                        let _ = std::fs::remove_file(dir.join(&file_name));
                    }
                }
            }

            let index_changed = entries.len() != indexed.len() || !missing_files.is_empty();

            for file_name in missing_files {
                let full_path = dir.join(&file_name);
                let Ok(stat) = std::fs::metadata(&full_path) else {
                    continue;
                };
                let size = stat.len();
                let touched = stat
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as f64)
                    .unwrap_or_else(|| now_epoch_ms() as f64);

                let mut task_id: Option<u64> = None;
                let mut task_name = String::new();
                if let Ok(mut fh) = std::fs::File::open(&full_path) {
                    let mut probe = vec![0u8; std::cmp::min(2048, size as usize)];
                    if let Ok(n) = fh.read(&mut probe) {
                        if let Some(sep) = probe[..n].iter().position(|&b| b == b'\n') {
                            if sep > 0 {
                                if let Ok(hdr) =
                                    serde_json::from_slice::<CacheFileHeader>(&probe[..sep])
                                {
                                    if let Some(tid) = hdr.task_id {
                                        if tid > 0 {
                                            task_id = Some(tid as u64);
                                        }
                                    }
                                    if let Some(tname) = hdr.task_name {
                                        task_name = tname;
                                    }
                                }
                            }
                        }
                    }
                }

                total_bytes += size;
                entries.insert(
                    file_name,
                    DiskEntryMeta {
                        size,
                        touched,
                        task_id,
                        task_name,
                    },
                );
            }

            (limit_gb, entries, total_bytes, index_changed)
        })
        .await;

        if let Ok((limit_gb, entries, total_bytes, index_changed)) = scan_result {
            {
                let mut guard = self.disk.lock().unwrap();
                guard.limit_gb = limit_gb;
                guard.entries = entries;
                guard.total_bytes = total_bytes;
                guard.index_dirty = index_changed;
            }
            self.trim_disk().await;
            if index_changed {
                let _ = self.flush_index_now().await;
            }
        }
    }

    fn schedule_index_save(self: &Arc<Self>) {
        if self
            .index_flush_scheduled
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            let this = Arc::clone(self);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(INDEX_SAVE_DEBOUNCE_MS)).await;
                this.index_flush_scheduled.store(false, Ordering::SeqCst);
                let _ = this.flush_index_now().await;
            });
        }
    }

    pub async fn flush_index_now(&self) -> Result<(), String> {
        let _guard = self.index_write_mutex.lock().await;
        let snapshot = {
            let mut disk = self.disk.lock().unwrap();
            if !disk.index_dirty {
                return Ok(());
            }
            disk.index_dirty = false;
            disk.entries.clone()
        };

        let dir = self.directory.clone();
        let write_res = tokio::task::spawn_blocking(move || -> Result<(), String> {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let index_path = dir.join("index.json");
            let tmp_path = dir.join(format!("index.json.{}.tmp", Uuid::new_v4()));
            let payload = DiskIndexPayload {
                version: 1,
                entries: snapshot,
            };
            let serialized = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            let res = (|| -> Result<(), String> {
                std::fs::write(&tmp_path, &serialized).map_err(|e| e.to_string())?;
                if index_path.exists() {
                    let _ = std::fs::remove_file(&index_path);
                }
                std::fs::rename(&tmp_path, &index_path).map_err(|e| e.to_string())?;
                Ok(())
            })();
            if res.is_err() {
                let _ = std::fs::remove_file(&tmp_path);
            }
            res
        })
        .await
        .map_err(|e| e.to_string())?;

        if let Err(err) = write_res {
            self.disk.lock().unwrap().index_dirty = true;
            return Err(err);
        }
        Ok(())
    }

    /// Fast synchronous existence check (RAM Tier-1 OR Disk Tier-2 index) after initialization.
    pub fn has(&self, key: &str) -> bool {
        let sha_hex = Self::key_hash(key);
        if self.ram.lock().unwrap().peek_contains(&sha_hex) {
            return true;
        }
        let file = Self::filename_for_hash(&sha_hex);
        self.disk.lock().unwrap().entries.contains_key(&file)
    }

    pub fn protect(&self, owner: &str, keys: &[String]) {
        let files: HashSet<String> = keys.iter().map(|k| Self::filename(k)).collect();
        self.disk.lock().unwrap().pins.insert(owner.to_string(), files);
    }

    pub fn release(&self, owner: &str) {
        self.disk.lock().unwrap().pins.remove(owner);
    }

    async fn remove_disk_files(self: &Arc<Self>, files: Vec<String>) {
        if files.is_empty() {
            return;
        }
        let mut to_unlink = Vec::with_capacity(files.len());
        {
            let mut ram = self.ram.lock().unwrap();
            let mut disk = self.disk.lock().unwrap();
            for file in files {
                if let Some(sha_hex) = file.strip_suffix(".cache") {
                    ram.remove(sha_hex);
                }
                if let Some(removed) = disk.entries.remove(&file) {
                    disk.total_bytes = disk.total_bytes.saturating_sub(removed.size);
                    disk.index_dirty = true;
                    to_unlink.push(self.directory.join(&file));
                }
            }
        }
        if !to_unlink.is_empty() {
            let _ = tokio::task::spawn_blocking(move || {
                for path in to_unlink {
                    let _ = std::fs::remove_file(path);
                }
            })
            .await;
            self.schedule_index_save();
        }
    }

    async fn trim_disk(self: &Arc<Self>) {
        let victims = {
            let disk = self.disk.lock().unwrap();
            disk.candidates_for_eviction(None, 0)
        };
        if !victims.is_empty() {
            self.remove_disk_files(victims).await;
        }
    }

    /// Sub-0.1ms Tier-1 RAM lookup! Does NOT touch filesystem or await async tasks when hot.
    pub fn read_ram_fast(&self, key: &str) -> Option<CachedFrame> {
        let sha_hex = Self::key_hash(key);
        let hit = self.ram.lock().unwrap().get(&sha_hex)?;
        let file = Self::filename_for_hash(&sha_hex);
        let touched = self.next_touch_timestamp();
        let mut disk = self.disk.lock().unwrap();
        if let Some(entry) = disk.entries.get_mut(&file) {
            entry.touched = touched;
        }
        Some(hit)
    }

    fn parse_and_verify_cache_blob(raw: &[u8]) -> Result<CachedFrame, String> {
        let Some(sep) = raw.iter().take(2049).position(|&b| b == b'\n') else {
            return Err("Corrupt cache header".to_string());
        };
        if sep == 0 || sep > 2048 || sep + 1 >= raw.len() {
            return Err("Expired or corrupt cache".to_string());
        }
        let header: CacheFileHeader =
            serde_json::from_slice(&raw[..sep]).map_err(|_| "Corrupt cache header JSON".to_string())?;
        let Some(saved_at) = header.saved_at else {
            return Err("Missing savedAt".to_string());
        };
        if !saved_at.is_finite() || saved_at <= 0.0 {
            return Err("Invalid savedAt".to_string());
        }
        let Some(content_type) = header.content_type else {
            return Err("Missing contentType".to_string());
        };
        if !content_type.starts_with("image/") {
            return Err("Invalid contentType".to_string());
        }
        let Some(expected_digest) = header.digest else {
            return Err("Missing digest".to_string());
        };
        let image_slice = &raw[sep + 1..];
        if sha256_hex(image_slice) != expected_digest {
            return Err("Corrupt cache image digest".to_string());
        }
        Ok(CachedFrame {
            data: Bytes::copy_from_slice(image_slice),
            content_type,
        })
    }

    /// Reads a frame from Tier-1 RAM (sub-0.1ms) or Tier-2 Disk (promoting into Tier-1 RAM).
    pub async fn read(self: &Arc<Self>, key: &str) -> Option<CachedFrame> {
        if let Some(ram_hit) = self.read_ram_fast(key) {
            return Some(ram_hit);
        }

        self.ensure_initialized().await;

        if let Some(ram_hit) = self.read_ram_fast(key) {
            return Some(ram_hit);
        }

        let sha_hex = Self::key_hash(key);
        let file = Self::filename_for_hash(&sha_hex);
        let in_primary = self.disk.lock().unwrap().entries.contains_key(&file);

        if in_primary {
            let full_path = self.directory.join(&file);
            let read_res = tokio::task::spawn_blocking(move || -> Result<CachedFrame, String> {
                let raw = std::fs::read(&full_path).map_err(|e| e.to_string())?;
                Self::parse_and_verify_cache_blob(&raw)
            })
            .await
            .ok()?;

            match read_res {
                Ok(frame) => {
                    let touched = self.next_touch_timestamp();
                    {
                        let mut disk = self.disk.lock().unwrap();
                        if let Some(entry) = disk.entries.get_mut(&file) {
                            entry.touched = touched;
                            disk.index_dirty = true;
                        }
                    }
                    self.ram.lock().unwrap().insert(sha_hex, frame.clone());
                    self.schedule_index_save();
                    return Some(frame);
                }
                Err(_) => {
                    self.remove_disk_files(vec![file]).await;
                    return None;
                }
            }
        }

        // Optional read fallback from Electron `%APPDATA%\cvat-duplicate-box-detector\cache\imageview-v1`
        if let Some(fallback_dir) = &self.fallback_directory {
            let fb_path = fallback_dir.join(&file);
            let fb_res = tokio::task::spawn_blocking(move || -> Option<CachedFrame> {
                let raw = std::fs::read(&fb_path).ok()?;
                Self::parse_and_verify_cache_blob(&raw).ok()
            })
            .await
            .ok()
            .flatten();

            if let Some(frame) = fb_res {
                self.ram.lock().unwrap().insert(sha_hex, frame.clone());
                return Some(frame);
            }
        }

        None
    }

    /// Writes a frame to Tier-1 RAM and atomically to Tier-2 Disk (`.tmp` + rename).
    pub async fn write<F>(
        self: &Arc<Self>,
        key: &str,
        frame: CachedFrame,
        task_id: Option<u64>,
        task_name: &str,
        can_write: F,
    ) -> Result<(), String>
    where
        F: Fn() -> bool + Send + Sync,
    {
        self.ensure_initialized().await;
        if !can_write() {
            return Ok(());
        }

        let clean_task_id = task_id.filter(|&id| id > 0);
        let clean_task_name: String = task_name.chars().take(200).collect();
        let digest = sha256_hex(&frame.data);
        let saved_at = now_epoch_ms();

        let mut header_obj = serde_json::Map::new();
        header_obj.insert("savedAt".to_string(), json!(saved_at));
        header_obj.insert("contentType".to_string(), json!(frame.content_type));
        header_obj.insert("digest".to_string(), json!(digest));
        if let Some(tid) = clean_task_id {
            header_obj.insert("taskId".to_string(), json!(tid));
        }
        if !clean_task_name.is_empty() {
            header_obj.insert("taskName".to_string(), json!(clean_task_name));
        }
        let header_line = serde_json::to_string(&Value::Object(header_obj))
            .map_err(|e| format!("Failed to serialize cache header: {e}"))?;

        let total_file_len = (header_line.len() + 1 + frame.data.len()) as u64;
        let sha_hex = Self::key_hash(key);
        let file = Self::filename_for_hash(&sha_hex);

        let victims = {
            let disk = self.disk.lock().unwrap();
            let limit_bytes = gb_to_bytes(disk.limit_gb);
            if total_file_len > limit_bytes {
                return Err(
                    "Cache đầy. Tăng giới hạn cache trong Cài đặt để lưu đủ Job.".to_string(),
                );
            }
            let existing_size = disk.entries.get(&file).map(|e| e.size).unwrap_or(0);
            let needed_extra = total_file_len.saturating_sub(existing_size);
            disk.candidates_for_eviction(Some(&file), needed_extra)
        };

        if !victims.is_empty() {
            self.remove_disk_files(victims).await;
        }

        {
            let disk = self.disk.lock().unwrap();
            let limit_bytes = gb_to_bytes(disk.limit_gb);
            let existing_size = disk.entries.get(&file).map(|e| e.size).unwrap_or(0);
            let projected = disk
                .total_bytes
                .saturating_sub(existing_size)
                .saturating_add(total_file_len);
            if projected > limit_bytes {
                return Err(
                    "Cache đầy. Tăng giới hạn cache trong Cài đặt để lưu đủ Job.".to_string(),
                );
            }
        }

        let dir = self.directory.clone();
        let need_mkdir = !self.dir_created.load(Ordering::Acquire);
        let tmp_name = format!("{sha_hex}.{}.tmp", Uuid::new_v4());
        let tmp_path = dir.join(&tmp_name);
        let final_path = dir.join(&file);
        let data_clone = frame.data.clone();

        // Single blocking task for mkdir (once) + atomic write + rename (cuts thread hops & I/O overhead in half).
        let write_ok = tokio::task::spawn_blocking(move || -> Result<(), String> {
            if need_mkdir {
                std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            }
            let mut buf = Vec::with_capacity(header_line.len() + 1 + data_clone.len());
            buf.extend_from_slice(header_line.as_bytes());
            buf.push(b'\n');
            buf.extend_from_slice(&data_clone);
            std::fs::write(&tmp_path, &buf).map_err(|e| e.to_string())?;
            if let Err(err) = std::fs::rename(&tmp_path, &final_path) {
                let _ = std::fs::remove_file(&final_path);
                if let Err(err2) = std::fs::rename(&tmp_path, &final_path) {
                    let _ = std::fs::remove_file(&tmp_path);
                    return Err(format!("{err}; retry failed: {err2}"));
                }
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?;

        write_ok?;
        self.dir_created.store(true, Ordering::Release);

        if !can_write() {
            let orphan_path = dir_join(&self.directory, &file);
            let _ = tokio::task::spawn_blocking(move || std::fs::remove_file(orphan_path)).await;
            return Ok(());
        }

        let touched = self.next_touch_timestamp();
        {
            let mut disk = self.disk.lock().unwrap();
            if let Some(prev) = disk.entries.remove(&file) {
                disk.total_bytes = disk.total_bytes.saturating_sub(prev.size);
            }
            disk.entries.insert(
                file,
                DiskEntryMeta {
                    size: total_file_len,
                    touched,
                    task_id: clean_task_id,
                    task_name: clean_task_name,
                },
            );
            disk.total_bytes += total_file_len;
            disk.index_dirty = true;
        }
        self.ram.lock().unwrap().insert(sha_hex, frame);
        self.schedule_index_save();
        self.trim_disk().await;

        Ok(())
    }

    pub fn summarize(&self) -> CacheSummary {
        let (ram_bytes, ram_entries) = {
            let ram = self.ram.lock().unwrap();
            (ram.current_bytes, ram.lru.len())
        };
        let disk = self.disk.lock().unwrap();
        let mut by_task_map: HashMap<Option<u64>, TaskCacheSummary> = HashMap::new();
        for entry in disk.entries.values() {
            let tid = entry.task_id.filter(|&id| id > 0);
            let slot = by_task_map.entry(tid).or_insert_with(|| TaskCacheSummary {
                task_id: tid,
                task_name: entry.task_name.clone(),
                bytes: 0,
                entries: 0,
                files: 0,
            });
            slot.bytes += entry.size;
            slot.entries += 1;
            slot.files += 1;
            if slot.task_name.is_empty() && !entry.task_name.is_empty() {
                slot.task_name = entry.task_name.clone();
            }
        }
        let mut tasks: Vec<TaskCacheSummary> = by_task_map.into_values().collect();
        tasks.sort_by(|a, b| {
            b.bytes.cmp(&a.bytes).then_with(|| {
                a.task_id
                    .unwrap_or(u64::MAX)
                    .cmp(&b.task_id.unwrap_or(u64::MAX))
            })
        });
        CacheSummary {
            bytes: disk.total_bytes,
            entries: disk.entries.len(),
            limit_gb: disk.limit_gb,
            ram_bytes,
            ram_entries,
            by_task: tasks.clone(),
            tasks,
        }
    }

    /// Sets the disk cache limit directly (useful in unit tests and `configure` / `setLimit`).
    pub async fn set_limit_gb(self: &Arc<Self>, limit_gb: f64) -> Result<(), String> {
        self.ensure_initialized().await;
        if !limit_gb.is_finite() || !(MIN_DISK_LIMIT_GB..=MAX_DISK_LIMIT_GB).contains(&limit_gb) {
            return Err("Cache phải từ 0.1 đến 150 GB.".to_string());
        }
        self.disk.lock().unwrap().limit_gb = limit_gb;
        let dir = self.directory.clone();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let tmp = dir.join(format!("settings.json.{}.tmp", Uuid::new_v4()));
            let target = dir.join("settings.json");
            let payload = serde_json::to_vec(&DiskSettingsPayload { limit_gb })
                .map_err(|e| e.to_string())?;
            std::fs::write(&tmp, &payload).map_err(|e| e.to_string())?;
            if target.exists() {
                let _ = std::fs::remove_file(&target);
            }
            let res = std::fs::rename(&tmp, &target).map_err(|e| e.to_string());
            if res.is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
            res
        })
        .await
        .map_err(|e| e.to_string())??;

        self.trim_disk().await;
        let _ = self.flush_index_now().await;
        Ok(())
    }

    #[cfg(test)]
    pub async fn set_raw_limit_gb_for_test(self: &Arc<Self>, limit_gb: f64) {
        self.ensure_initialized().await;
        self.disk.lock().unwrap().limit_gb = limit_gb;
        self.trim_disk().await;
    }

    pub async fn manage(self: &Arc<Self>, request: &Value) -> Result<CacheSummary, String> {
        self.ensure_initialized().await;
        let action = request
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("");

        match action {
            "clear" => {
                self.ram.lock().unwrap().clear();
                let all_files: Vec<String> =
                    self.disk.lock().unwrap().entries.keys().cloned().collect();
                self.remove_disk_files(all_files).await;
                let _ = self.flush_index_now().await;
            }
            "clear-task" | "clearTask" => {
                let target_task_id = request
                    .get("taskId")
                    .and_then(Value::as_i64)
                    .filter(|&id| id > 0)
                    .map(|id| id as u64);
                let matching_files: Vec<String> = {
                    let disk = self.disk.lock().unwrap();
                    disk.entries
                        .iter()
                        .filter(|(_, entry)| entry.task_id.filter(|&id| id > 0) == target_task_id)
                        .map(|(file, _)| file.clone())
                        .collect()
                };
                self.remove_disk_files(matching_files).await;
                let _ = self.flush_index_now().await;
            }
            "configure" | "setLimit" => {
                let limit_gb = request
                    .get("limitGB")
                    .and_then(Value::as_f64)
                    .ok_or_else(|| "Cache phải từ 0.1 đến 150 GB.".to_string())?;
                self.set_limit_gb(limit_gb).await?;
            }
            "info" | "stats" => {}
            _ => return Err("Thao tác cache không hợp lệ.".to_string()),
        }

        Ok(self.summarize())
    }
}

fn dir_join(dir: &Path, name: &str) -> PathBuf {
    dir.join(name)
}

// ---------------------------------------------------------------------------
// Cancellation Token & Priority Download Scheduler (6 concurrent slots)
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
pub struct CancelToken {
    aborted: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        if !self.aborted.swap(true, Ordering::SeqCst) {
            self.notify.notify_waiters();
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.aborted.load(Ordering::SeqCst)
    }

    pub async fn cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        let notified = self.notify.notified();
        if self.is_cancelled() {
            return;
        }
        notified.await;
    }
}

struct WaiterEntry {
    id: u64,
    priority: bool,
    cancel: CancelToken,
    tx: tokio::sync::oneshot::Sender<DownloadPermit>,
}

struct SchedulerQueue {
    active_downloads: usize,
    active_priority_downloads: usize,
    waiting: VecDeque<WaiterEntry>,
    next_id: u64,
}

pub struct PriorityScheduler {
    max_concurrent: usize,
    inner: Mutex<SchedulerQueue>,
    priority_waiting_count: AtomicUsize,
    active_priority_count: AtomicUsize,
    priority_idle_notify: Notify,
}

pub struct DownloadPermit {
    scheduler: Arc<PriorityScheduler>,
    priority: bool,
}

impl Drop for DownloadPermit {
    fn drop(&mut self) {
        self.scheduler.release_slot(self.priority);
    }
}

impl PriorityScheduler {
    pub fn new(max_concurrent: usize) -> Arc<Self> {
        Arc::new(Self {
            max_concurrent: max_concurrent.max(1),
            inner: Mutex::new(SchedulerQueue {
                active_downloads: 0,
                active_priority_downloads: 0,
                waiting: VecDeque::new(),
                next_id: 1,
            }),
            priority_waiting_count: AtomicUsize::new(0),
            active_priority_count: AtomicUsize::new(0),
            priority_idle_notify: Notify::new(),
        })
    }

    pub fn has_priority_activity(&self) -> bool {
        self.active_priority_count.load(Ordering::Acquire) > 0
            || self.priority_waiting_count.load(Ordering::Acquire) > 0
    }

    /// Background `preload` calls this to yield whenever any `priority == true` download is active or queued.
    pub async fn wait_until_no_priority(&self, cancel: &CancelToken) {
        while self.has_priority_activity() && !cancel.is_cancelled() {
            let notified = self.priority_idle_notify.notified();
            if !self.has_priority_activity() || cancel.is_cancelled() {
                break;
            }
            tokio::select! {
                _ = notified => {}
                _ = cancel.cancelled() => break,
                _ = tokio::time::sleep(Duration::from_millis(80)) => {}
            }
        }
    }

    pub async fn acquire(
        self: &Arc<Self>,
        priority: bool,
        cancel: &CancelToken,
    ) -> Result<DownloadPermit, FrameFetchError> {
        if cancel.is_cancelled() {
            return Err(FrameFetchError::Cancelled);
        }

        let (tx, rx) = tokio::sync::oneshot::channel::<DownloadPermit>();
        let waiter_id;
        {
            let mut q = self.inner.lock().unwrap();
            if q.active_downloads < self.max_concurrent && q.waiting.is_empty() {
                q.active_downloads += 1;
                if priority {
                    q.active_priority_downloads += 1;
                    self.active_priority_count.fetch_add(1, Ordering::Release);
                }
                return Ok(DownloadPermit {
                    scheduler: Arc::clone(self),
                    priority,
                });
            }

            waiter_id = q.next_id;
            q.next_id += 1;
            let entry = WaiterEntry {
                id: waiter_id,
                priority,
                cancel: cancel.clone(),
                tx,
            };
            if priority {
                self.priority_waiting_count.fetch_add(1, Ordering::Release);
                let insert_pos = q.waiting.iter().position(|item| !item.priority);
                match insert_pos {
                    Some(idx) => q.waiting.insert(idx, entry),
                    None => q.waiting.push_back(entry),
                }
            } else {
                q.waiting.push_back(entry);
            }
        }

        tokio::select! {
            res = rx => {
                match res {
                    Ok(permit) => Ok(permit),
                    Err(_) => Err(FrameFetchError::Cancelled),
                }
            }
            _ = cancel.cancelled() => {
                let mut q = self.inner.lock().unwrap();
                if let Some(pos) = q.waiting.iter().position(|w| w.id == waiter_id) {
                    let removed = q.waiting.remove(pos).unwrap();
                    if removed.priority {
                        self.priority_waiting_count.fetch_sub(1, Ordering::Release);
                        if !self.has_priority_activity() {
                            self.priority_idle_notify.notify_waiters();
                        }
                    }
                }
                Err(FrameFetchError::Cancelled)
            }
        }
    }

    fn release_slot(self: &Arc<Self>, was_priority: bool) {
        let mut q = self.inner.lock().unwrap();
        q.active_downloads = q.active_downloads.saturating_sub(1);
        if was_priority {
            q.active_priority_downloads = q.active_priority_downloads.saturating_sub(1);
            self.active_priority_count.fetch_sub(1, Ordering::Release);
        }

        while q.active_downloads < self.max_concurrent {
            let Some(next) = q.waiting.pop_front() else {
                break;
            };
            if next.priority {
                self.priority_waiting_count.fetch_sub(1, Ordering::Release);
            }
            if next.cancel.is_cancelled() {
                continue;
            }
            q.active_downloads += 1;
            if next.priority {
                q.active_priority_downloads += 1;
                self.active_priority_count.fetch_add(1, Ordering::Release);
            }
            let permit = DownloadPermit {
                scheduler: Arc::clone(self),
                priority: next.priority,
            };
            if next.tx.send(permit).is_err() {
                // Receiver raced with cancel and dropped; roll back slot and pump next waiter.
                q.active_downloads = q.active_downloads.saturating_sub(1);
                if next.priority {
                    q.active_priority_downloads = q.active_priority_downloads.saturating_sub(1);
                    self.active_priority_count.fetch_sub(1, Ordering::Release);
                }
                continue;
            }
        }

        let no_priority_left = q.active_priority_downloads == 0
            && !q.waiting.iter().any(|w| w.priority);
        drop(q);
        if no_priority_left {
            self.priority_idle_notify.notify_waiters();
        }
    }
}

// ---------------------------------------------------------------------------
// Session Manager, Auth Revalidator, Inflight Deduplicator, and Preloader
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum FrameFetchError {
    Cancelled,
    Message(String),
}

impl FrameFetchError {
    pub fn into_message(self) -> String {
        match self {
            Self::Cancelled => "Cancelled".to_string(),
            Self::Message(msg) => msg,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct PreloadProgress {
    pub state: String,
    pub total: usize,
    pub completed: usize,
    pub failed: usize,
    pub message: String,
    #[serde(skip)]
    pub stopped: bool,
}

impl Default for PreloadProgress {
    fn default() -> Self {
        Self {
            state: "idle".to_string(),
            total: 0,
            completed: 0,
            failed: 0,
            message: String::new(),
            stopped: false,
        }
    }
}

struct SessionAuthState {
    start_frame: u64,
    stop_frame: u64,
    validated_at: Option<Instant>,
}

/// Number of concurrent background preload workers (yielding to interactive priority=true frames).
const PRELOAD_WORKERS: usize = 3;
/// Rolling pin window size for large jobs (> LARGE_JOB_PIN_THRESHOLD frames).
const LARGE_JOB_PIN_THRESHOLD: usize = 5000;
const ROLLING_PIN_BACKWARD: usize = 100;
const ROLLING_PIN_FORWARD: usize = 300;
const ROLLING_PIN_REPIN_DISTANCE: usize = 50;
const MAX_TRANSIENT_RETRIES: usize = 2;
const MAX_CONSECUTIVE_FAILURES: usize = 20;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct ScopePriority {
    anchor_frame: Option<u64>,
    /// Locked job frame bounds `(start_frame, stop_frame)` inclusive.
    locked_range: Option<(u64, u64)>,
}

struct PreloadQueue {
    frames: Vec<u64>,
    index_by_frame: HashMap<u64, usize>,
    visited: Vec<bool>,
    last_anchor_idx: Option<usize>,
    last_locked_range: Option<(u64, u64)>,
    fwd: usize,
    bwd: isize,
    forward_streak: u8,
    priority_fwd: usize,
    priority_bwd: isize,
    priority_bounds: Option<(usize, usize)>,
}

enum NextPreload {
    Frame { frame_id: u64, priority_zone: bool },
    WaitForPriority,
    Done,
}

impl PreloadQueue {
    fn new(frames: Vec<u64>, anchor_frame: Option<u64>, locked_range: Option<(u64, u64)>) -> Self {
        let len = frames.len();
        let mut index_by_frame = HashMap::with_capacity(len);
        for (idx, &f) in frames.iter().enumerate() {
            index_by_frame.entry(f).or_insert(idx);
        }
        let mut q = Self {
            frames,
            index_by_frame,
            visited: vec![false; len],
            last_anchor_idx: None,
            last_locked_range: None,
            fwd: 0,
            bwd: -1,
            forward_streak: 0,
            priority_fwd: 0,
            priority_bwd: -1,
            priority_bounds: None,
        };
        q.retarget(anchor_frame, locked_range);
        q
    }

    fn compute_priority_bounds(&self, range: (u64, u64)) -> Option<(usize, usize)> {
        if self.frames.is_empty() {
            return None;
        }
        let win_start = range.0.saturating_sub(LOCKED_JOB_NEIGHBOR_RADIUS);
        let win_end = range.1.saturating_add(LOCKED_JOB_NEIGHBOR_RADIUS);
        let mut min_idx: Option<usize> = None;
        let mut max_idx: Option<usize> = None;
        for (idx, &f) in self.frames.iter().enumerate() {
            if f >= win_start && f <= win_end {
                min_idx = Some(min_idx.map_or(idx, |m| m.min(idx)));
                max_idx = Some(max_idx.map_or(idx, |m| m.max(idx)));
            }
        }
        match (min_idx, max_idx) {
            (Some(lo), Some(hi)) => Some((lo, hi)),
            _ => None,
        }
    }

    fn retarget(&mut self, anchor_frame: Option<u64>, locked_range: Option<(u64, u64)>) {
        if self.frames.is_empty() {
            return;
        }
        let anchor_idx = anchor_frame
            .and_then(|f| self.index_by_frame.get(&f).copied())
            .or(self.last_anchor_idx)
            .unwrap_or(0)
            .min(self.frames.len() - 1);
        let anchor_changed = self.last_anchor_idx != Some(anchor_idx);
        let range_changed = self.last_locked_range != locked_range;
        if !anchor_changed && !range_changed {
            return;
        }
        self.last_anchor_idx = Some(anchor_idx);
        self.fwd = anchor_idx;
        self.bwd = anchor_idx as isize - 1;
        self.forward_streak = 0;

        if range_changed || anchor_changed {
            self.last_locked_range = locked_range;
            self.priority_bounds = locked_range.and_then(|r| self.compute_priority_bounds(r));
            if let Some((lo, hi)) = self.priority_bounds {
                let p_anchor = anchor_idx.clamp(lo, hi);
                self.priority_fwd = p_anchor;
                self.priority_bwd = p_anchor as isize - 1;
            }
        }
    }

    /// Returns `(frame_id, is_priority_zone)` where `is_priority_zone == true` means the frame is
    /// inside the locked Job or its adjacent comparison neighbor window (`±LOCKED_JOB_NEIGHBOR_RADIUS`).
    fn next_frame(
        &mut self,
        anchor_frame: Option<u64>,
        locked_range: Option<(u64, u64)>,
        allow_background: bool,
    ) -> NextPreload {
        if self.frames.is_empty() {
            return NextPreload::Done;
        }
        self.retarget(anchor_frame, locked_range);

        // Phase 1: locked Job + immediately adjacent neighbor frames (±50 frames for comparison).
        if let Some((lo, hi)) = self.priority_bounds {
            loop {
                let can_fwd = self.priority_fwd <= hi && self.priority_fwd < self.frames.len();
                let can_bwd = self.priority_bwd >= lo as isize;
                if !can_fwd && !can_bwd {
                    break;
                }
                let take_fwd = if can_fwd && can_bwd {
                    if self.forward_streak < 3 {
                        self.forward_streak += 1;
                        true
                    } else {
                        self.forward_streak = 0;
                        false
                    }
                } else {
                    can_fwd
                };
                let idx = if take_fwd {
                    let i = self.priority_fwd;
                    self.priority_fwd += 1;
                    i
                } else {
                    let i = self.priority_bwd as usize;
                    self.priority_bwd -= 1;
                    i
                };
                if !self.visited[idx] {
                    self.visited[idx] = true;
                    return NextPreload::Frame {
                        frame_id: self.frames[idx],
                        priority_zone: true,
                    };
                }
            }
        }

        if !allow_background {
            // Check whether any unvisited frames remain; exit cleanly when everything is visited.
            let has_remaining = self.fwd < self.frames.len() || self.bwd >= 0;
            return if has_remaining {
                NextPreload::WaitForPriority
            } else {
                NextPreload::Done
            };
        }

        // Phase 2: remaining frames expanding outward from the active anchor.
        loop {
            let can_fwd = self.fwd < self.frames.len();
            let can_bwd = self.bwd >= 0;
            if !can_fwd && !can_bwd {
                return NextPreload::Done;
            }
            let take_fwd = if can_fwd && can_bwd {
                if self.forward_streak < 3 {
                    self.forward_streak += 1;
                    true
                } else {
                    self.forward_streak = 0;
                    false
                }
            } else {
                can_fwd
            };
            let idx = if take_fwd {
                let i = self.fwd;
                self.fwd += 1;
                i
            } else {
                let i = self.bwd as usize;
                self.bwd -= 1;
                i
            };
            if !self.visited[idx] {
                self.visited[idx] = true;
                return NextPreload::Frame {
                    frame_id: self.frames[idx],
                    priority_zone: false,
                };
            }
        }
    }
}

struct PreloadHandle {
    run_id: String,
    cancel: CancelToken,
    progress: PreloadProgress,
}

pub struct ViewerSession {
    pub id: String,
    pub base: String,
    pub task_id: u64,
    pub task_name: String,
    pub job_id: Option<u64>,
    pub token: String,
    pub scope: String,
    pub revision_hex: String,
    pub frames_ordered: Vec<u64>,
    pub frames_set: HashSet<u64>,
    auth: Mutex<SessionAuthState>,
    auth_flight_mutex: tokio::sync::Mutex<()>,
    requests: Mutex<HashMap<String, CancelToken>>,
    preload: Mutex<Option<PreloadHandle>>,
    prefetch_run_id: Mutex<String>,
    anchor_frame: AtomicU64,
    has_anchor: AtomicBool,
    last_pin_anchor_idx: AtomicUsize,
    has_pin_anchor: AtomicBool,
    closed: AtomicBool,
}

impl ViewerSession {
    fn frame_key(&self, frame_id: u64) -> String {
        build_frame_cache_key(&self.scope, self.task_id, &self.revision_hex, frame_id)
    }

    fn current_anchor(&self) -> Option<u64> {
        if self.has_anchor.load(Ordering::Acquire) {
            Some(self.anchor_frame.load(Ordering::Acquire))
        } else {
            self.frames_ordered.first().copied()
        }
    }

    fn set_anchor_and_maybe_repin(&self, frame_id: u64, cache: &Arc<ImageViewCache>) {
        if !self.frames_set.contains(&frame_id) {
            return;
        }
        self.anchor_frame.store(frame_id, Ordering::Release);
        self.has_anchor.store(true, Ordering::Release);

        if self.frames_ordered.len() <= LARGE_JOB_PIN_THRESHOLD {
            return;
        }
        let anchor_idx = self
            .frames_ordered
            .binary_search(&frame_id)
            .ok()
            .or_else(|| self.frames_ordered.iter().position(|&f| f == frame_id));
        let Some(idx) = anchor_idx else {
            return;
        };
        if self.has_pin_anchor.load(Ordering::Acquire) {
            let prev = self.last_pin_anchor_idx.load(Ordering::Acquire);
            if idx.abs_diff(prev) < ROLLING_PIN_REPIN_DISTANCE {
                return;
            }
        }
        self.last_pin_anchor_idx.store(idx, Ordering::Release);
        self.has_pin_anchor.store(true, Ordering::Release);
        let start = idx.saturating_sub(ROLLING_PIN_BACKWARD);
        let end = (idx + ROLLING_PIN_FORWARD).min(self.frames_ordered.len());
        let keys: Vec<String> = self.frames_ordered[start..end]
            .iter()
            .map(|&f| self.frame_key(f))
            .collect();
        cache.protect(&self.id, &keys);
    }

    fn abort_requests_with_prefix(&self, prefix: &str) {
        let tokens: Vec<CancelToken> = {
            let guard = self.requests.lock().unwrap();
            guard
                .iter()
                .filter(|(k, _)| k.starts_with(prefix))
                .map(|(_, tok)| tok.clone())
                .collect()
        };
        for tok in tokens {
            tok.cancel();
        }
    }

    fn abort_all_requests(&self) {
        let tokens: Vec<CancelToken> = {
            let mut guard = self.requests.lock().unwrap();
            guard.drain().map(|(_, tok)| tok).collect()
        };
        for tok in tokens {
            tok.cancel();
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct ViewerOpenRequest {
    #[serde(rename = "serverUrl")]
    pub server_url: String,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(rename = "taskId")]
    pub task_id: i64,
    #[serde(rename = "taskName", default)]
    pub task_name: Option<String>,
    #[serde(rename = "jobId", default)]
    pub job_id: Option<i64>,
    pub revision: String,
    pub frames: Vec<i64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ViewerFrameRequest {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(rename = "frameId")]
    pub frame_id: i64,
    #[serde(default)]
    pub priority: bool,
    #[serde(rename = "requireCache", default)]
    pub require_cache: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ViewerCancelRequest {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ViewerLockedJobRange {
    #[serde(rename = "startFrame")]
    pub start_frame: i64,
    #[serde(rename = "stopFrame")]
    pub stop_frame: i64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ViewerPreloadOptions {
    #[serde(default)]
    pub frames: Option<Vec<i64>>,
    #[serde(rename = "anchorFrame", default)]
    pub anchor_frame: Option<i64>,
    #[serde(default)]
    pub restart: Option<bool>,
    #[serde(rename = "lockedJobRange", default)]
    pub locked_job_range: Option<ViewerLockedJobRange>,
    #[serde(rename = "clearLockedJobRange", default)]
    pub clear_locked_job_range: Option<bool>,
    #[serde(rename = "updatePriorityOnly", default)]
    pub update_priority_only: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ViewerPrefetchWindowRequest {
    #[serde(rename = "serverUrl")]
    pub server_url: String,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(rename = "taskId")]
    pub task_id: i64,
    #[serde(rename = "jobId", default)]
    pub job_id: Option<i64>,
    #[serde(rename = "frameIds")]
    pub frame_ids: Vec<i64>,
}

#[derive(Deserialize)]
struct CvatJobValidationPayload {
    task_id: Option<u64>,
    start_frame: Option<u64>,
    stop_frame: Option<u64>,
}

/// Per-module state owned by `imageview` inside `AppState`.
pub struct ImageViewState {
    pub user_data_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub cache: Arc<ImageViewCache>,
    pub scheduler: Arc<PriorityScheduler>,
    sessions: Arc<RwLock<HashMap<String, Arc<ViewerSession>>>>,
    inflight: Arc<Mutex<HashMap<String, Arc<Notify>>>>,
    cache_generation: Arc<AtomicU64>,
    scope_priorities: Arc<RwLock<HashMap<String, ScopePriority>>>,
}

impl ImageViewState {
    pub fn new(user_data_dir: &Path) -> Self {
        let cache_dir = user_data_dir.join("cache").join("imageview-v1");
        let fallback_cache_dir = crate::cvat_api::resolve_legacy_electron_dirs(user_data_dir)
            .into_iter()
            .map(|dir| dir.join("cache").join("imageview-v1"))
            .find(|fb| fb != &cache_dir && fb.is_dir());

        Self::with_options(
            user_data_dir.to_path_buf(),
            cache_dir,
            DEFAULT_RAM_BUDGET_BYTES,
            MAX_CONCURRENT_DOWNLOADS,
            fallback_cache_dir,
        )
    }

    pub fn with_options(
        user_data_dir: PathBuf,
        cache_dir: PathBuf,
        ram_budget_bytes: usize,
        max_concurrent_downloads: usize,
        fallback_cache_dir: Option<PathBuf>,
    ) -> Self {
        Self {
            user_data_dir,
            cache_dir: cache_dir.clone(),
            cache: ImageViewCache::with_fallback(cache_dir, ram_budget_bytes, fallback_cache_dir),
            scheduler: PriorityScheduler::new(max_concurrent_downloads),
            sessions: Arc::new(RwLock::new(HashMap::new())),
            inflight: Arc::new(Mutex::new(HashMap::new())),
            cache_generation: Arc::new(AtomicU64::new(0)),
            scope_priorities: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    fn scope_priority_key(session: &ViewerSession) -> String {
        format!("{}\0{}", session.scope, session.task_id)
    }

    fn update_scope_anchor(&self, session: &ViewerSession, frame_id: u64) {
        let key = Self::scope_priority_key(session);
        let mut guard = self.scope_priorities.write().unwrap();
        guard.entry(key).or_default().anchor_frame = Some(frame_id);
    }

    fn update_scope_locked_range(&self, session: &ViewerSession, range: Option<(u64, u64)>) {
        let key = Self::scope_priority_key(session);
        let mut guard = self.scope_priorities.write().unwrap();
        guard.entry(key).or_default().locked_range = range;
    }

    fn get_scope_priority(&self, session: &ViewerSession) -> ScopePriority {
        let key = Self::scope_priority_key(session);
        let mut shared = self
            .scope_priorities
            .read()
            .unwrap()
            .get(&key)
            .cloned()
            .unwrap_or_default();
        if shared.anchor_frame.is_none() {
            shared.anchor_frame = session.current_anchor();
        }
        shared
    }

    fn pin_locked_range_if_set(&self, session: &ViewerSession, range: (u64, u64)) {
        let win_start = range.0.saturating_sub(LOCKED_JOB_NEIGHBOR_RADIUS);
        let win_end = range.1.saturating_add(LOCKED_JOB_NEIGHBOR_RADIUS);
        let keys: Vec<String> = session
            .frames_ordered
            .iter()
            .copied()
            .filter(|&f| f >= win_start && f <= win_end)
            .map(|f| session.frame_key(f))
            .collect();
        if !keys.is_empty() {
            self.cache.protect(&session.id, &keys);
        }
    }

    fn get_session(&self, session_id: &str) -> Result<Arc<ViewerSession>, String> {
        self.sessions
            .read()
            .unwrap()
            .get(session_id)
            .cloned()
            .ok_or_else(|| "Phiên ImageView đã đóng. Hãy mở lại Job.".to_string())
    }

    pub fn close_session(&self, session_id: &str) {
        let removed = self.sessions.write().unwrap().remove(session_id);
        if let Some(session) = removed {
            session.closed.store(true, Ordering::SeqCst);
            if let Some(preload) = session.preload.lock().unwrap().as_mut() {
                preload.progress.stopped = true;
                if preload.progress.state == "running" {
                    preload.progress.state = "stopped".to_string();
                }
                preload.cancel.cancel();
            }
            self.cache.release(session_id);
            session.abort_all_requests();
            let cache_flush = Arc::clone(&self.cache);
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _ = cache_flush.flush_index_now().await;
                });
            }
        }
    }

    async fn invalidate_scope_on_permission_loss(&self, scope: &str) {
        self.cache_generation.fetch_add(1, Ordering::SeqCst);
        let matching_ids: Vec<String> = {
            let guard = self.sessions.read().unwrap();
            guard
                .iter()
                .filter(|(_, s)| s.scope == scope)
                .map(|(id, _)| id.clone())
                .collect()
        };
        for id in matching_ids {
            self.close_session(&id);
        }
        let _ = self.cache.manage(&json!({ "action": "clear" })).await;
    }

    async fn ensure_authorized(
        &self,
        http_client: &reqwest::Client,
        session: &Arc<ViewerSession>,
        force: bool,
    ) -> Result<(), String> {
        if !force {
            let auth = session.auth.lock().unwrap();
            if let Some(ts) = auth.validated_at {
                if ts.elapsed() < AUTH_REVALIDATE_TTL {
                    return Ok(());
                }
            }
        }

        let _flight = session.auth_flight_mutex.lock().await;
        if !force {
            let auth = session.auth.lock().unwrap();
            if let Some(ts) = auth.validated_at {
                if ts.elapsed() < AUTH_REVALIDATE_TTL {
                    return Ok(());
                }
            }
        }

        let endpoint = match session.job_id {
            Some(jid) => format!("{}/jobs/{jid}", session.base),
            None => format!("{}/tasks/{}", session.base, session.task_id),
        };

        let response = http_client
            .get(&endpoint)
            .header("Authorization", format!("Bearer {}", session.token))
            .header("Accept", "application/vnd.cvat+json, application/json")
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|e| format!("Không kết nối được máy chủ CVAT: {e}"))?;

        let status = response.status();
        if !status.is_success() {
            if status.as_u16() == 401 || status.as_u16() == 403 {
                self.invalidate_scope_on_permission_loss(&session.scope).await;
            }
            return Err(format!(
                "Không xác thực được quyền đọc CVAT ({}).",
                status.as_u16()
            ));
        }

        let body: CvatJobValidationPayload = response
            .json()
            .await
            .map_err(|e| format!("Phản hồi CVAT không hợp lệ: {e}"))?;

        if session.job_id.is_some() {
            if body.task_id != Some(session.task_id) {
                return Err("Job không thuộc Task đã chọn.".to_string());
            }
            let start = body.start_frame.unwrap_or(0);
            let stop = body.stop_frame.unwrap_or(u64::MAX);
            let mut auth = session.auth.lock().unwrap();
            auth.start_frame = start;
            auth.stop_frame = stop;
            auth.validated_at = Some(Instant::now());
        } else {
            let mut auth = session.auth.lock().unwrap();
            auth.start_frame = 0;
            auth.stop_frame = u64::MAX;
            auth.validated_at = Some(Instant::now());
        }

        Ok(())
    }

    pub async fn open_session(
        &self,
        http_client: &reqwest::Client,
        req: ViewerOpenRequest,
    ) -> Result<String, String> {
        let base = validate_and_normalize_cvat_api_base(&req.server_url)?;
        if req.task_id < 1 {
            return Err("Task/Job ID không hợp lệ.".to_string());
        }
        let task_id = req.task_id as u64;
        let job_id = match req.job_id {
            Some(jid) if jid < 1 => return Err("Task/Job ID không hợp lệ.".to_string()),
            Some(jid) => Some(jid as u64),
            None => None,
        };
        if req.frames.iter().any(|&f| f < 0) {
            return Err("Danh sách frame không hợp lệ.".to_string());
        }
        if req.revision.len() > 50_000_000 {
            return Err("Revision không hợp lệ.".to_string());
        }

        let token = resolve_token_for_server(
            &self.user_data_dir,
            &req.server_url,
            req.token.as_deref(),
        );
        if token.is_empty() {
            return Err("Thiếu PAT CVAT.".to_string());
        }

        let scope = sha256_hex(format!("{base}\0{token}").as_bytes());
        let revision_hex = sha256_hex(req.revision.as_bytes());
        let task_name: String = req
            .task_name
            .unwrap_or_default()
            .chars()
            .take(200)
            .collect();

        let mut frames_ordered = Vec::with_capacity(req.frames.len());
        let mut frames_set = HashSet::with_capacity(req.frames.len());
        for raw_f in req.frames {
            let f = raw_f as u64;
            if frames_set.insert(f) {
                frames_ordered.push(f);
            }
        }

        let session_id = Uuid::new_v4().to_string();
        let session = Arc::new(ViewerSession {
            id: session_id.clone(),
            base,
            task_id,
            task_name,
            job_id,
            token,
            scope,
            revision_hex,
            frames_ordered,
            frames_set,
            auth: Mutex::new(SessionAuthState {
                start_frame: 0,
                stop_frame: u64::MAX,
                validated_at: None,
            }),
            auth_flight_mutex: tokio::sync::Mutex::new(()),
            requests: Mutex::new(HashMap::new()),
            preload: Mutex::new(None),
            prefetch_run_id: Mutex::new(String::new()),
            anchor_frame: AtomicU64::new(0),
            has_anchor: AtomicBool::new(false),
            last_pin_anchor_idx: AtomicUsize::new(0),
            has_pin_anchor: AtomicBool::new(false),
            closed: AtomicBool::new(false),
        });

        self.ensure_authorized(http_client, &session, true).await?;
        self.sessions
            .write()
            .unwrap()
            .insert(session_id.clone(), session);
        Ok(session_id)
    }

    /// Core 2-tier cache + inflight dedup + 6-slot priority HTTP frame loader.
    #[allow(clippy::too_many_arguments)]
    async fn load_or_download_by_key(
        &self,
        http_client: &reqwest::Client,
        cache_key: &str,
        download_url: &str,
        token: &str,
        scope_for_401: Option<&str>,
        task_id: Option<u64>,
        task_name: &str,
        priority: bool,
        require_cache: bool,
        cancel: &CancelToken,
        session_alive: impl Fn() -> bool + Send + Sync,
    ) -> Result<CachedFrame, FrameFetchError> {
        // 1. Sub-0.1ms Tier-1 RAM hit!
        if let Some(hit) = self.cache.read_ram_fast(cache_key) {
            if cancel.is_cancelled() {
                return Err(FrameFetchError::Cancelled);
            }
            return Ok(hit);
        }

        // 2. Tier-2 Disk cache hit (promotes into Tier-1 RAM).
        if let Some(hit) = self.cache.read(cache_key).await {
            if cancel.is_cancelled() {
                return Err(FrameFetchError::Cancelled);
            }
            return Ok(hit);
        }

        let generation_at_start = self.cache_generation.load(Ordering::SeqCst);

        // 3. Inflight deduplication per cache key (`tokio::sync::Notify`):
        // If another request is already downloading this exact frame, wait for it unless cancelled.
        let leader_notify: Arc<Notify> = loop {
            if cancel.is_cancelled() {
                return Err(FrameFetchError::Cancelled);
            }
            let existing = {
                let mut map = self.inflight.lock().unwrap();
                if let Some(wait_notify) = map.get(cache_key) {
                    Err(Arc::clone(wait_notify))
                } else {
                    let created = Arc::new(Notify::new());
                    map.insert(cache_key.to_string(), Arc::clone(&created));
                    Ok(created)
                }
            };

            match existing {
                Ok(owned_notify) => break owned_notify,
                Err(wait_notify) => {
                    let notified = wait_notify.notified();
                    if self.inflight.lock().unwrap().contains_key(cache_key) {
                        tokio::select! {
                            _ = notified => {}
                            _ = cancel.cancelled() => return Err(FrameFetchError::Cancelled),
                        }
                    }
                    if cancel.is_cancelled() {
                        return Err(FrameFetchError::Cancelled);
                    }
                    if let Some(shared) = self.cache.read(cache_key).await {
                        return Ok(shared);
                    }
                }
            }
        };

        struct InflightGuard<'a> {
            inflight: &'a Mutex<HashMap<String, Arc<Notify>>>,
            key: String,
            notify: Arc<Notify>,
        }
        impl Drop for InflightGuard<'_> {
            fn drop(&mut self) {
                self.inflight.lock().unwrap().remove(&self.key);
                self.notify.notify_waiters();
            }
        }
        let _inflight_guard = InflightGuard {
            inflight: &self.inflight,
            key: cache_key.to_string(),
            notify: leader_notify,
        };

        // 4. Acquire 1 of 6 concurrent HTTP download slots (priority=true jumps ahead of priority=false!).
        let _permit = self.scheduler.acquire(priority, cancel).await?;
        if cancel.is_cancelled() {
            return Err(FrameFetchError::Cancelled);
        }

        // Re-check cache after waiting for slot.
        if let Some(shared) = self.cache.read(cache_key).await {
            return Ok(shared);
        }

        // 5. Download compressed frame over shared connection-pooled `reqwest::Client`.
        let http_fut = http_client
            .get(download_url)
            .header("Authorization", format!("Bearer {token}"))
            .timeout(Duration::from_secs(30))
            .send();

        let response = tokio::select! {
            res = http_fut => res.map_err(|e| FrameFetchError::Message(format!("Không tải được ảnh CVAT: {e}")))?,
            _ = cancel.cancelled() => return Err(FrameFetchError::Cancelled),
        };

        let status = response.status();
        if !status.is_success() {
            if status.as_u16() == 401 || status.as_u16() == 403 {
                if let Some(scope) = scope_for_401 {
                    self.invalidate_scope_on_permission_loss(scope).await;
                }
            }
            return Err(FrameFetchError::Message(format!(
                "Không tải được ảnh CVAT ({}).",
                status.as_u16()
            )));
        }

        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(';').next())
            .unwrap_or("")
            .trim()
            .to_string();
        if !content_type.starts_with("image/") {
            return Err(FrameFetchError::Message(
                "CVAT không trả về dữ liệu ảnh hợp lệ.".to_string(),
            ));
        }

        let body_bytes = tokio::select! {
            res = response.bytes() => res.map_err(|e| FrameFetchError::Message(format!("Lỗi đọc dữ liệu ảnh CVAT: {e}")))?,
            _ = cancel.cancelled() => return Err(FrameFetchError::Cancelled),
        };
        if body_bytes.is_empty() {
            return Err(FrameFetchError::Message("CVAT trả ảnh rỗng.".to_string()));
        }
        if cancel.is_cancelled() {
            return Err(FrameFetchError::Cancelled);
        }

        let frame = CachedFrame {
            data: body_bytes,
            content_type,
        };

        let write_res = self
            .cache
            .write(
                cache_key,
                frame.clone(),
                task_id,
                task_name,
                || {
                    self.cache_generation.load(Ordering::SeqCst) == generation_at_start
                        && !cancel.is_cancelled()
                        && session_alive()
                },
            )
            .await;

        if require_cache {
            write_res.map_err(FrameFetchError::Message)?;
        }

        if cancel.is_cancelled() {
            return Err(FrameFetchError::Cancelled);
        }
        Ok(frame)
    }

    pub async fn fetch_session_frame(
        &self,
        http_client: &reqwest::Client,
        req: ViewerFrameRequest,
    ) -> Result<CachedFrame, FrameFetchError> {
        let session = self
            .get_session(&req.session_id)
            .map_err(FrameFetchError::Message)?;

        if req.request_id.is_empty() || req.request_id.len() > 100 {
            return Err(FrameFetchError::Message(
                "Request ID không hợp lệ.".to_string(),
            ));
        }
        if req.frame_id < 0 {
            return Err(FrameFetchError::Message(
                "Frame không thuộc phiên đang xem.".to_string(),
            ));
        }
        let frame_id = req.frame_id as u64;
        if !session.frames_set.contains(&frame_id) {
            return Err(FrameFetchError::Message(
                "Frame không thuộc phiên đang xem.".to_string(),
            ));
        }

        let cancel = CancelToken::new();
        {
            let mut requests = session.requests.lock().unwrap();
            if requests.contains_key(&req.request_id) {
                return Err(FrameFetchError::Message(
                    "Request ID không hợp lệ.".to_string(),
                ));
            }
            requests.insert(req.request_id.clone(), cancel.clone());
        }

        struct RequestCleanup<'a> {
            session: &'a ViewerSession,
            request_id: String,
        }
        impl Drop for RequestCleanup<'_> {
            fn drop(&mut self) {
                self.session.requests.lock().unwrap().remove(&self.request_id);
            }
        }
        let _cleanup = RequestCleanup {
            session: &session,
            request_id: req.request_id.clone(),
        };

        self.ensure_authorized(http_client, &session, false)
            .await
            .map_err(FrameFetchError::Message)?;

        if session.closed.load(Ordering::SeqCst)
            || !self.sessions.read().unwrap().contains_key(&req.session_id)
        {
            return Err(FrameFetchError::Cancelled);
        }
        if cancel.is_cancelled() {
            return Err(FrameFetchError::Cancelled);
        }

        let (start_frame, stop_frame) = {
            let auth = session.auth.lock().unwrap();
            (auth.start_frame, auth.stop_frame)
        };
        if frame_id < start_frame || frame_id > stop_frame {
            return Err(FrameFetchError::Message(
                "Frame ngoài phạm vi Job.".to_string(),
            ));
        }

        if req.priority {
            session.set_anchor_and_maybe_repin(frame_id, &self.cache);
            self.update_scope_anchor(&session, frame_id);
        }

        let cache_key = session.frame_key(frame_id);
        let endpoint = match session.job_id {
            Some(jid) => format!("jobs/{jid}"),
            None => format!("tasks/{}", session.task_id),
        };
        let download_url = format!(
            "{}/{endpoint}/data?type=frame&number={frame_id}&quality=compressed",
            session.base
        );

        let sessions_map = &self.sessions;
        let session_id_ref = req.session_id.as_str();
        self.load_or_download_by_key(
            http_client,
            &cache_key,
            &download_url,
            &session.token,
            Some(&session.scope),
            Some(session.task_id),
            &session.task_name,
            req.priority,
            req.require_cache,
            &cancel,
            || {
                !session.closed.load(Ordering::SeqCst)
                    && sessions_map.read().unwrap().contains_key(session_id_ref)
            },
        )
        .await
    }

    /// Direct sessionless frame fetch (for `/direct/<task_id>/<frame_id>?serverUrl=...&jobId=...&token=...`).
    /// Reuses any active matching `ViewerSession` if one is open so it shares the exact same task revision cache key;
    /// otherwise uses a deterministic direct scope cache key in the exact same 2-tier RAM+Disk cache!
    #[allow(clippy::too_many_arguments)]
    pub async fn fetch_direct_frame(
        &self,
        http_client: &reqwest::Client,
        server_url: &str,
        supplied_token: Option<&str>,
        task_id: u64,
        job_id: Option<u64>,
        frame_id: u64,
        priority: bool,
    ) -> Result<CachedFrame, FrameFetchError> {
        let base =
            validate_and_normalize_cvat_api_base(server_url).map_err(FrameFetchError::Message)?;
        let token = resolve_token_for_server(&self.user_data_dir, server_url, supplied_token);
        if token.is_empty() {
            return Err(FrameFetchError::Message("Thiếu PAT CVAT.".to_string()));
        }

        // Check if an active session already matches `(base, token, job_id/task_id, frame_id)`.
        let matching_session_id = {
            let guard = self.sessions.read().unwrap();
            guard.iter().find_map(|(sid, s)| {
                let same_scope = match job_id {
                    Some(jid) => s.job_id == Some(jid),
                    None => s.job_id.is_none() && s.task_id == task_id,
                };
                if s.base == base
                    && s.token == token
                    && same_scope
                    && s.frames_set.contains(&frame_id)
                {
                    Some(sid.clone())
                } else {
                    None
                }
            })
        };

        if let Some(session_id) = matching_session_id {
            return self
                .fetch_session_frame(
                    http_client,
                    ViewerFrameRequest {
                        session_id,
                        request_id: format!("direct-{}", Uuid::new_v4()),
                        frame_id: frame_id as i64,
                        priority,
                        require_cache: false,
                    },
                )
                .await;
        }

        let scope = sha256_hex(format!("{base}\0{token}").as_bytes());
        let direct_rev = match job_id {
            Some(jid) => sha256_hex(format!("direct-v1:task:{task_id}:job:{jid}").as_bytes()),
            None => sha256_hex(format!("direct-v1:task:{task_id}").as_bytes()),
        };
        let cache_key = build_frame_cache_key(&scope, task_id, &direct_rev, frame_id);
        let endpoint = match job_id {
            Some(jid) => format!("jobs/{jid}"),
            None => format!("tasks/{task_id}"),
        };
        let download_url =
            format!("{base}/{endpoint}/data?type=frame&number={frame_id}&quality=compressed");
        let cancel = CancelToken::new();

        self.load_or_download_by_key(
            http_client,
            &cache_key,
            &download_url,
            &token,
            None,
            Some(task_id),
            "",
            priority,
            false,
            &cancel,
            || true,
        )
        .await
    }

    pub fn cancel_request(&self, req: &ViewerCancelRequest) {
        if let Ok(session) = self.get_session(&req.session_id) {
            if let Some(tok) = session.requests.lock().unwrap().get(&req.request_id) {
                tok.cancel();
            }
        }
    }

    pub fn preload_status(&self, session_id: &str) -> Result<PreloadProgress, String> {
        let session = self.get_session(session_id)?;
        let guard = session.preload.lock().unwrap();
        Ok(guard
            .as_ref()
            .map(|h| h.progress.clone())
            .unwrap_or_default())
    }

    pub async fn start_preload(
        &self,
        http_client: reqwest::Client,
        session_id: &str,
        options: Option<ViewerPreloadOptions>,
    ) -> Result<PreloadProgress, String> {
        self.cache.ensure_initialized().await;
        let session = self.get_session(session_id)?;
        let restart_requested = options
            .as_ref()
            .and_then(|o| o.restart)
            .unwrap_or(false);
        let update_priority_only = options
            .as_ref()
            .and_then(|o| o.update_priority_only)
            .unwrap_or(false);
        let clear_locked = options
            .as_ref()
            .and_then(|o| o.clear_locked_job_range)
            .unwrap_or(false);
        let locked_range_opt = options
            .as_ref()
            .and_then(|o| o.locked_job_range.as_ref())
            .filter(|r| r.start_frame >= 0 && r.stop_frame >= r.start_frame)
            .map(|r| (r.start_frame as u64, r.stop_frame as u64));
        let anchor_override = options
            .as_ref()
            .and_then(|o| o.anchor_frame)
            .filter(|&f| f >= 0)
            .map(|f| f as u64);
        let target_frames_opt = options.and_then(|o| o.frames);

        if let Some(anchor) = anchor_override {
            session.set_anchor_and_maybe_repin(anchor, &self.cache);
            self.update_scope_anchor(&session, anchor);
        }
        if clear_locked {
            self.update_scope_locked_range(&session, None);
        } else if let Some(range) = locked_range_opt {
            self.update_scope_locked_range(&session, Some(range));
            self.pin_locked_range_if_set(&session, range);
        }
        if update_priority_only {
            let guard = session.preload.lock().unwrap();
            return Ok(guard
                .as_ref()
                .map(|h| h.progress.clone())
                .unwrap_or_default());
        }

        {
            let mut preload_guard = session.preload.lock().unwrap();
            if let Some(existing) = preload_guard.as_mut() {
                if target_frames_opt.is_none() && !restart_requested {
                    return Ok(existing.progress.clone());
                }
                existing.progress.stopped = true;
                if existing.progress.state == "running" {
                    existing.progress.state = "stopped".to_string();
                }
                existing.cancel.cancel();
            }
        }
        if target_frames_opt.is_some() || restart_requested {
            session.abort_requests_with_prefix("preload-");
        }

        let raw_frames: Vec<u64> = match target_frames_opt {
            Some(custom) => {
                let mut seen = HashSet::new();
                let mut out = Vec::new();
                for raw in custom {
                    if raw >= 0 {
                        let f = raw as u64;
                        if session.frames_set.contains(&f) && seen.insert(f) {
                            out.push(f);
                        }
                    }
                }
                out
            }
            None => session.frames_ordered.clone(),
        };

        let run_id = Uuid::new_v4().to_string();
        let cancel = CancelToken::new();
        let initial_progress = PreloadProgress {
            state: if raw_frames.is_empty() {
                "complete".to_string()
            } else {
                "running".to_string()
            },
            total: raw_frames.len(),
            completed: 0,
            failed: 0,
            message: String::new(),
            stopped: false,
        };

        {
            let mut preload_guard = session.preload.lock().unwrap();
            *preload_guard = Some(PreloadHandle {
                run_id: run_id.clone(),
                cancel: cancel.clone(),
                progress: initial_progress.clone(),
            });
        }

        if raw_frames.is_empty() {
            return Ok(initial_progress);
        }

        if raw_frames.len() <= LARGE_JOB_PIN_THRESHOLD {
            let keys: Vec<String> = raw_frames.iter().map(|&f| session.frame_key(f)).collect();
            self.cache.protect(session_id, &keys);
        } else {
            let anchor = anchor_override
                .or_else(|| session.current_anchor())
                .or_else(|| raw_frames.first().copied());
            if let Some(f) = anchor {
                session.set_anchor_and_maybe_repin(f, &self.cache);
            }
        }

        // Spawn parallel background preloader workers yielding whenever interactive priority downloads are active.
        let session_id_owned = session_id.to_string();
        let session_clone = Arc::clone(&session);
        let worker_state = self.clone_handles();

        let shared_priority = self.get_scope_priority(&session);
        let queue = Arc::new(Mutex::new(PreloadQueue::new(
            raw_frames,
            anchor_override.or(shared_priority.anchor_frame),
            shared_priority.locked_range,
        )));
        let consecutive_failures = Arc::new(AtomicUsize::new(0));
        let fatal_err: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let worker_count = PRELOAD_WORKERS.max(1);

        tokio::spawn(async move {
            let mut join_set = tokio::task::JoinSet::new();

            for worker_idx in 0..worker_count {
                let ws = worker_state.clone_handles();
                let client = http_client.clone();
                let sid = session_id_owned.clone();
                let sess = Arc::clone(&session_clone);
                let cancel_w = cancel.clone();
                let rid = run_id.clone();
                let queue_w = Arc::clone(&queue);
                let streak_w = Arc::clone(&consecutive_failures);
                let fatal_w = Arc::clone(&fatal_err);

                join_set.spawn(async move {
                    loop {
                        if cancel_w.is_cancelled()
                            || fatal_w.lock().unwrap().is_some()
                            || sess.closed.load(Ordering::SeqCst)
                            || !ws.sessions.read().unwrap().contains_key(&sid)
                        {
                            break;
                        }

                        let next_item = {
                            let prio = ws.get_scope_priority(&sess);
                            queue_w.lock().unwrap().next_frame(
                                prio.anchor_frame,
                                prio.locked_range,
                                worker_idx == 0,
                            )
                        };
                        let (frame_id, is_priority_zone) = match next_item {
                            NextPreload::Frame {
                                frame_id,
                                priority_zone,
                            } => (frame_id, priority_zone),
                            NextPreload::WaitForPriority => {
                                tokio::select! {
                                    _ = tokio::time::sleep(Duration::from_millis(500)) => {}
                                    _ = cancel_w.cancelled() => break,
                                }
                                continue;
                            }
                            NextPreload::Done => break,
                        };

                        let key = sess.frame_key(frame_id);
                        if ws.cache.has(&key) {
                            let mut pg = sess.preload.lock().unwrap();
                            if let Some(h) = pg.as_mut() {
                                if h.run_id == rid && !h.progress.stopped {
                                    h.progress.completed += 1;
                                }
                            }
                            streak_w.store(0, Ordering::Release);
                            continue;
                        }

                        ws.scheduler.wait_until_no_priority(&cancel_w).await;
                        if cancel_w.is_cancelled()
                            || fatal_w.lock().unwrap().is_some()
                            || sess.closed.load(Ordering::SeqCst)
                            || !ws.sessions.read().unwrap().contains_key(&sid)
                        {
                            break;
                        }

                        let started = Instant::now();
                        let mut res = Err(FrameFetchError::Message(String::new()));
                        for attempt in 0..=MAX_TRANSIENT_RETRIES {
                            let req_id = format!("preload-{}", Uuid::new_v4());
                            res = ws
                                .fetch_session_frame(
                                    &client,
                                    ViewerFrameRequest {
                                        session_id: sid.clone(),
                                        request_id: req_id,
                                        frame_id: frame_id as i64,
                                        priority: false,
                                        require_cache: true,
                                    },
                                )
                                .await;
                            match &res {
                                Ok(_) | Err(FrameFetchError::Cancelled) => break,
                                Err(FrameFetchError::Message(msg)) => {
                                    let is_auth_error =
                                        msg.contains("(401)") || msg.contains("(403)");
                                    if is_auth_error || attempt == MAX_TRANSIENT_RETRIES {
                                        break;
                                    }
                                    let backoff_ms = 300u64 * (attempt as u64 + 1);
                                    tokio::select! {
                                        _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                                        _ = cancel_w.cancelled() => {
                                            res = Err(FrameFetchError::Cancelled);
                                            break;
                                        }
                                    }
                                }
                            }
                        }

                        match res {
                            Ok(_) => {
                                streak_w.store(0, Ordering::Release);
                                let is_stopped = {
                                    let mut pg = sess.preload.lock().unwrap();
                                    if let Some(h) = pg.as_mut() {
                                        if h.run_id == rid {
                                            if !h.progress.stopped {
                                                h.progress.completed += 1;
                                            }
                                            h.progress.stopped
                                        } else {
                                            true
                                        }
                                    } else {
                                        true
                                    }
                                };
                                if is_stopped || cancel_w.is_cancelled() {
                                    break;
                                }
                                let elapsed_ms = started.elapsed().as_millis() as u64;
                                let pause_ms = if !is_priority_zone {
                                    BACKGROUND_PRELOAD_IDLE_MS
                                } else if elapsed_ms > 1500 {
                                    (elapsed_ms / 4).min(250)
                                } else {
                                    0
                                };
                                if pause_ms > 0 {
                                    tokio::select! {
                                        _ = tokio::time::sleep(Duration::from_millis(pause_ms)) => {}
                                        _ = cancel_w.cancelled() => break,
                                    }
                                }
                            }
                            Err(FrameFetchError::Cancelled) => break,
                            Err(FrameFetchError::Message(msg)) => {
                                let is_auth_error =
                                    msg.contains("(401)") || msg.contains("(403)");
                                if is_auth_error {
                                    let mut guard = fatal_w.lock().unwrap();
                                    if guard.is_none() {
                                        *guard = Some(msg);
                                    }
                                    cancel_w.cancel();
                                    break;
                                }
                                let streak = streak_w.fetch_add(1, Ordering::AcqRel) + 1;
                                let should_stop = {
                                    let mut pg = sess.preload.lock().unwrap();
                                    if let Some(h) = pg.as_mut() {
                                        if h.run_id == rid && !h.progress.stopped {
                                            h.progress.failed += 1;
                                            h.progress.message =
                                                format!("Frame #{frame_id}: {msg}");
                                            false
                                        } else {
                                            true
                                        }
                                    } else {
                                        true
                                    }
                                };
                                if should_stop || cancel_w.is_cancelled() {
                                    break;
                                }
                                if streak >= MAX_CONSECUTIVE_FAILURES {
                                    let mut guard = fatal_w.lock().unwrap();
                                    if guard.is_none() {
                                        *guard = Some(format!(
                                            "Dừng cache sau {MAX_CONSECUTIVE_FAILURES} lỗi liên tiếp. Lỗi gần nhất (frame #{frame_id}): {msg}"
                                        ));
                                    }
                                    cancel_w.cancel();
                                    break;
                                }
                            }
                        }
                    }
                });
            }

            while join_set.join_next().await.is_some() {}

            let fatal_msg = fatal_err.lock().unwrap().take();
            let mut release_pin = false;
            {
                let mut pg = session_clone.preload.lock().unwrap();
                if let Some(h) = pg.as_mut() {
                    if h.run_id == run_id {
                        if let Some(err_msg) = fatal_msg {
                            if h.progress.stopped {
                                h.progress.state = "stopped".to_string();
                            } else {
                                h.progress.state = "error".to_string();
                                h.progress.failed = h.progress.failed.max(1);
                                h.progress.message = err_msg;
                                release_pin = true;
                            }
                        } else {
                            h.progress.state = if h.progress.stopped || cancel.is_cancelled() {
                                "stopped".to_string()
                            } else {
                                "complete".to_string()
                            };
                        }
                    }
                }
            }
            if release_pin {
                worker_state.cache.release(&session_id_owned);
            }
        });

        Ok(initial_progress)
    }

    pub async fn prefetch_window(
        &self,
        http_client: reqwest::Client,
        req: ViewerPrefetchWindowRequest,
    ) {
        if req.frame_ids.is_empty() || req.task_id < 1 {
            return;
        }
        let Ok(base) = validate_and_normalize_cvat_api_base(&req.server_url) else {
            return;
        };
        let token = resolve_token_for_server(
            &self.user_data_dir,
            &req.server_url,
            req.token.as_deref(),
        );
        let target_task_id = req.task_id as u64;
        let target_job_id = req.job_id.filter(|&j| j > 0).map(|j| j as u64);

        let matched = {
            let guard = self.sessions.read().unwrap();
            guard.iter().find_map(|(sid, s)| {
                let same_scope = match target_job_id {
                    Some(jid) => s.job_id == Some(jid),
                    None => s.job_id.is_none() && s.task_id == target_task_id,
                };
                if s.base == base && s.token == token && same_scope {
                    Some((sid.clone(), Arc::clone(s)))
                } else {
                    None
                }
            })
        };

        let Some((matched_id, matched_session)) = matched else {
            return;
        };

        self.cache.ensure_initialized().await;
        if let Some(first_valid) = req.frame_ids.iter().copied().find(|&f| f >= 0) {
            matched_session.set_anchor_and_maybe_repin(first_valid as u64, &self.cache);
            self.update_scope_anchor(&matched_session, first_valid as u64);
        }
        matched_session.abort_requests_with_prefix("prefetch-");

        let frames: Vec<u64> = req
            .frame_ids
            .into_iter()
            .filter(|&f| f >= 0)
            .map(|f| f as u64)
            .filter(|&f| {
                matched_session.frames_set.contains(&f)
                    && !self.cache.has(&matched_session.frame_key(f))
            })
            .take(16)
            .collect();

        if frames.is_empty() {
            return;
        }

        let run_id = Uuid::new_v4().to_string();
        *matched_session.prefetch_run_id.lock().unwrap() = run_id.clone();

        // Spawn up to 4 concurrent prefetch tasks sharing the 6-slot scheduler for rapid lookahead!
        let worker_state = self.clone_handles();
        tokio::spawn(async move {
            let sem = Arc::new(tokio::sync::Semaphore::new(4));
            let mut join_set = tokio::task::JoinSet::new();

            for frame_id in frames {
                if *matched_session.prefetch_run_id.lock().unwrap() != run_id
                    || matched_session.closed.load(Ordering::SeqCst)
                    || !worker_state.sessions.read().unwrap().contains_key(&matched_id)
                {
                    break;
                }
                if worker_state.cache.has(&matched_session.frame_key(frame_id)) {
                    continue;
                }
                let Ok(permit) = Arc::clone(&sem).acquire_owned().await else {
                    break;
                };
                if *matched_session.prefetch_run_id.lock().unwrap() != run_id
                    || matched_session.closed.load(Ordering::SeqCst)
                {
                    break;
                }
                let st = worker_state.clone_handles();
                let client = http_client.clone();
                let sid = matched_id.clone();
                let rid = run_id.clone();
                join_set.spawn(async move {
                    let _p = permit;
                    let _ = st
                        .fetch_session_frame(
                            &client,
                            ViewerFrameRequest {
                                session_id: sid,
                                request_id: format!("prefetch-{rid}-{frame_id}"),
                                frame_id: frame_id as i64,
                                priority: false,
                                require_cache: false,
                            },
                        )
                        .await;
                });
            }
            while join_set.join_next().await.is_some() {}
        });
    }

    pub async fn manage_cache(&self, request: &Value) -> Result<CacheSummary, String> {
        let action = request.get("action").and_then(Value::as_str).unwrap_or("");
        if matches!(
            action,
            "clear" | "configure" | "setLimit" | "clear-task" | "clearTask"
        ) {
            self.cache_generation.fetch_add(1, Ordering::SeqCst);
            let is_clear_task = matches!(action, "clear-task" | "clearTask");
            let target_task_id = if is_clear_task {
                request
                    .get("taskId")
                    .and_then(Value::as_i64)
                    .filter(|&id| id > 0)
                    .map(|id| id as u64)
            } else {
                None
            };

            let sessions_snapshot: Vec<(String, Arc<ViewerSession>)> = self
                .sessions
                .read()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), Arc::clone(v)))
                .collect();

            for (sid, session) in sessions_snapshot {
                if is_clear_task {
                    if let Some(tid) = target_task_id {
                        if session.task_id != tid {
                            continue;
                        }
                    }
                }
                {
                    let mut pg = session.preload.lock().unwrap();
                    if let Some(h) = pg.as_mut() {
                        if h.progress.state == "running" {
                            h.progress.stopped = true;
                            h.progress.state = "stopped".to_string();
                            h.cancel.cancel();
                        }
                    }
                }
                session.abort_requests_with_prefix("preload-");
                self.cache.release(&sid);
            }
        }
        self.cache.manage(request).await
    }

    pub fn clone_handles(&self) -> Self {
        Self {
            user_data_dir: self.user_data_dir.clone(),
            cache_dir: self.cache_dir.clone(),
            cache: Arc::clone(&self.cache),
            scheduler: Arc::clone(&self.scheduler),
            sessions: Arc::clone(&self.sessions),
            inflight: Arc::clone(&self.inflight),
            cache_generation: Arc::clone(&self.cache_generation),
            scope_priorities: Arc::clone(&self.scope_priorities),
        }
    }
}

// ---------------------------------------------------------------------------
// Zero-IPC `cvatframe://` Custom Protocol Route Parser & Asynchronous Handler
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CvatFrameRoute {
    Session {
        session_id: String,
        frame_id: u64,
        priority: bool,
        request_id: String,
    },
    Direct {
        task_id: u64,
        frame_id: u64,
        server_url: String,
        job_id: Option<u64>,
        token: Option<String>,
        priority: bool,
    },
}

fn percent_decode_str(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_query_map(query: Option<&str>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(q) = query else {
        return map;
    };
    for pair in q.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.find('=') {
            Some(idx) => (&pair[..idx], &pair[idx + 1..]),
            None => (pair, ""),
        };
        map.insert(percent_decode_str(k), percent_decode_str(v));
    }
    map
}

fn parse_priority_param(params: &HashMap<String, String>, default_val: bool) -> bool {
    match params.get("priority").map(|s| s.as_str()) {
        Some("1" | "true" | "yes") => true,
        Some("0" | "false" | "no") => false,
        _ => default_val,
    }
}

/// Cleanly parses both Windows WebView2 `http://cvatframe.localhost/<path>?<query>`
/// and `cvatframe://localhost/<path>?<query>` (as well as `cvatframe://session/...` where
/// the route name may appear in the URI host position).
pub fn parse_cvatframe_uri(uri: &tauri::http::Uri) -> Result<CvatFrameRoute, String> {
    let host = uri.host().unwrap_or("");
    let raw_path = uri.path();
    let mut segments: Vec<String> = Vec::new();

    if !host.is_empty() && host != "localhost" && host != "cvatframe.localhost" {
        segments.push(percent_decode_str(host));
    }
    for seg in raw_path.split('/') {
        if !seg.is_empty() {
            segments.push(percent_decode_str(seg));
        }
    }

    let params = parse_query_map(uri.query());

    match segments.first().map(|s| s.as_str()) {
        Some("session") => {
            if segments.len() != 3 {
                return Err("Invalid /session/<session_id>/<frame_id> route".to_string());
            }
            let session_id = segments[1].clone();
            if session_id.is_empty() {
                return Err("Missing session_id".to_string());
            }
            let frame_id: u64 = segments[2]
                .parse()
                .map_err(|_| "Invalid frame_id".to_string())?;
            let priority = parse_priority_param(&params, true);
            let request_id = params
                .get("req")
                .or_else(|| params.get("requestId"))
                .filter(|s| !s.is_empty())
                .cloned()
                .unwrap_or_else(|| format!("proto-{}", Uuid::new_v4()));
            Ok(CvatFrameRoute::Session {
                session_id,
                frame_id,
                priority,
                request_id,
            })
        }
        Some("direct") => {
            if segments.len() != 3 {
                return Err("Invalid /direct/<task_id>/<frame_id> route".to_string());
            }
            let task_id: u64 = segments[1]
                .parse()
                .map_err(|_| "Invalid task_id".to_string())?;
            if task_id < 1 {
                return Err("Invalid task_id".to_string());
            }
            let frame_id: u64 = segments[2]
                .parse()
                .map_err(|_| "Invalid frame_id".to_string())?;
            let server_url = params
                .get("serverUrl")
                .cloned()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "Missing serverUrl query parameter".to_string())?;
            let job_id = match params.get("jobId").map(|s| s.trim()).filter(|s| !s.is_empty()) {
                Some(raw_jid) => {
                    let parsed: u64 = raw_jid.parse().map_err(|_| "Invalid jobId".to_string())?;
                    if parsed < 1 {
                        return Err("Invalid jobId".to_string());
                    }
                    Some(parsed)
                }
                None => None,
            };
            let token = params
                .get("token")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let priority = parse_priority_param(&params, true);
            Ok(CvatFrameRoute::Direct {
                task_id,
                frame_id,
                server_url,
                job_id,
                token,
                priority,
            })
        }
        _ => Err("Unknown cvatframe route".to_string()),
    }
}

fn build_http_response(status: u16, content_type: &str, cache_control: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", content_type)
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "GET, OPTIONS")
        .header("Cache-Control", cache_control)
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// Asynchronous custom URI scheme handler for `cvatframe://` / `http://cvatframe.localhost/` frame streaming.
pub fn handle_cvatframe_protocol<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    if request.method() == tauri::http::Method::OPTIONS {
        responder.respond(build_http_response(
            204,
            "text/plain; charset=utf-8",
            "no-store",
            Vec::new(),
        ));
        return;
    }

    let route = match parse_cvatframe_uri(request.uri()) {
        Ok(r) => r,
        Err(msg) => {
            responder.respond(build_http_response(
                400,
                "text/plain; charset=utf-8",
                "no-store",
                msg.into_bytes(),
            ));
            return;
        }
    };

    let app_handle = ctx.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let state = app_handle.state::<AppState>();
        let result = match route {
            CvatFrameRoute::Session {
                session_id,
                frame_id,
                priority,
                request_id,
            } => {
                state
                    .imageview
                    .fetch_session_frame(
                        &state.http_client,
                        ViewerFrameRequest {
                            session_id,
                            request_id,
                            frame_id: frame_id as i64,
                            priority,
                            require_cache: false,
                        },
                    )
                    .await
            }
            CvatFrameRoute::Direct {
                task_id,
                frame_id,
                server_url,
                job_id,
                token,
                priority,
            } => {
                state
                    .imageview
                    .fetch_direct_frame(
                        &state.http_client,
                        &server_url,
                        token.as_deref(),
                        task_id,
                        job_id,
                        frame_id,
                        priority,
                    )
                    .await
            }
        };

        match result {
            Ok(frame) => {
                responder.respond(build_http_response(
                    200,
                    &frame.content_type,
                    "private, max-age=3600",
                    frame.data.to_vec(),
                ));
            }
            Err(FrameFetchError::Cancelled) => {
                responder.respond(build_http_response(
                    499,
                    "text/plain; charset=utf-8",
                    "no-store",
                    b"Cancelled".to_vec(),
                ));
            }
            Err(FrameFetchError::Message(err)) => {
                let status = if err.contains("(401)") || err.contains("(403)") {
                    403
                } else if err.contains("ngoài phạm vi") || err.contains("không thuộc phiên") {
                    404
                } else {
                    502
                };
                responder.respond(build_http_response(
                    status,
                    "text/plain; charset=utf-8",
                    "no-store",
                    err.into_bytes(),
                ));
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Tauri IPC Commands (8 commands matching `src-tauri/src/lib.rs`)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn viewer_open(
    request: Value,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let parsed: ViewerOpenRequest =
        serde_json::from_value(request).map_err(|e| format!("Yêu cầu mở phiên không hợp lệ: {e}"))?;
    let session_id = state
        .imageview
        .open_session(&state.http_client, parsed)
        .await?;
    Ok(json!({ "sessionId": session_id }))
}

/// Binary `viewer_frame` IPC command returning `tauri::ipc::Response` (`ArrayBuffer` in JS):
/// - Normal frame: `[ct_len as u8][ct_utf8_bytes][raw_image_bytes]`
/// - Cancelled (`AbortError` via `viewer_cancel` / `viewer_close`): 1-byte `[0]` (`ct_len == 0`)
#[tauri::command]
pub async fn viewer_frame(
    request: Value,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<IpcResponse, String> {
    let parsed: ViewerFrameRequest = serde_json::from_value(request)
        .map_err(|e| format!("Yêu cầu tải frame không hợp lệ: {e}"))?;

    match state
        .imageview
        .fetch_session_frame(&state.http_client, parsed)
        .await
    {
        Ok(frame) => {
            let framed = encode_binary_frame_payload(&frame.content_type, &frame.data)?;
            Ok(IpcResponse::new(framed))
        }
        Err(FrameFetchError::Cancelled) => Ok(IpcResponse::new(vec![0u8])),
        Err(FrameFetchError::Message(msg)) => Err(msg),
    }
}

#[tauri::command]
pub async fn viewer_cancel(
    request: Value,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if let Ok(parsed) = serde_json::from_value::<ViewerCancelRequest>(request) {
        state.imageview.cancel_request(&parsed);
    }
    Ok(())
}

#[tauri::command]
pub async fn viewer_close(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.imageview.close_session(&session_id);
    Ok(())
}

#[tauri::command]
pub async fn viewer_cache(
    request: Value,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let summary = state.imageview.manage_cache(&request).await?;
    serde_json::to_value(summary).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn viewer_preload(
    session_id: String,
    options: Option<Value>,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let parsed_opts = match options {
        Some(Value::Null) | None => None,
        Some(v) => Some(
            serde_json::from_value::<ViewerPreloadOptions>(v)
                .map_err(|e| format!("Tùy chọn preload không hợp lệ: {e}"))?,
        ),
    };
    let progress = state
        .imageview
        .start_preload(state.http_client.clone(), &session_id, parsed_opts)
        .await?;
    serde_json::to_value(progress).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn viewer_preload_status(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let progress = state.imageview.preload_status(&session_id)?;
    serde_json::to_value(progress).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn viewer_prefetch_window(
    request: Value,
    _app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if let Ok(parsed) = serde_json::from_value::<ViewerPrefetchWindowRequest>(request) {
        state
            .imageview
            .prefetch_window(state.http_client.clone(), parsed)
            .await;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Unit Tests & Live Verification Test (`#[ignore]`)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn cache_2tier_ram_and_disk_persistence_corruption_and_eviction() {
        let tmp = TempDirGuard::new("cvat-2tier-cache");
        let cache = ImageViewCache::with_budgets(tmp.path().to_path_buf(), 1024, None);

        // Default limitGB = 100, configure up to 150
        let info0 = cache.manage(&json!({ "action": "info" })).await.unwrap();
        assert_eq!(info0.limit_gb, 100.0);
        let info150 = cache
            .manage(&json!({ "action": "configure", "limitGB": 150.0 }))
            .await
            .unwrap();
        assert_eq!(info150.limit_gb, 150.0);
        assert!(cache
            .manage(&json!({ "action": "setLimit", "limitGB": 151.0 }))
            .await
            .is_err());

        // Write entry and verify sub-0.1ms Tier-1 RAM hit
        let payload = Bytes::from_static(b"\x89PNG\r\n\x1a\nsample-compressed-image");
        cache
            .write(
                "server-account-rev-frame0",
                CachedFrame {
                    data: payload.clone(),
                    content_type: "image/png".to_string(),
                },
                Some(42),
                "Urban Traffic",
                || true,
            )
            .await
            .unwrap();

        let t0 = Instant::now();
        let ram_hit = cache
            .read_ram_fast("server-account-rev-frame0")
            .expect("should hit Tier-1 RAM");
        assert!(t0.elapsed() < Duration::from_millis(1));
        assert_eq!(ram_hit.data, payload);
        assert_eq!(ram_hit.content_type, "image/png");

        // Flush index and restart a fresh cache instance (empty RAM) -> reads from Tier-2 Disk & promotes to RAM
        cache.flush_index_now().await.unwrap();
        let restored = ImageViewCache::with_budgets(tmp.path().to_path_buf(), 1024, None);
        assert!(restored.read_ram_fast("server-account-rev-frame0").is_none());
        let disk_hit = restored
            .read("server-account-rev-frame0")
            .await
            .expect("should hit Tier-2 Disk");
        assert_eq!(disk_hit.data, payload);
        assert!(restored.read_ram_fast("server-account-rev-frame0").is_some());

        // Corrupt last byte on disk -> fresh instance detects SHA-256 mismatch and evicts file
        let cache_file = std::fs::read_dir(tmp.path())
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .find(|p| p.extension().and_then(|s| s.to_str()) == Some("cache"))
            .expect("cache file exists");
        let mut raw_bytes = std::fs::read(&cache_file).unwrap();
        let last_idx = raw_bytes.len() - 1;
        raw_bytes[last_idx] ^= 0x01;
        std::fs::write(&cache_file, &raw_bytes).unwrap();

        let verifier = ImageViewCache::with_budgets(tmp.path().to_path_buf(), 1024, None);
        assert!(verifier.read("server-account-rev-frame0").await.is_none());
        assert_eq!(
            verifier
                .manage(&json!({ "action": "stats" }))
                .await
                .unwrap()
                .entries,
            0
        );
    }

    #[tokio::test]
    async fn cache_per_task_breakdown_clear_task_header_recovery_and_pins() {
        let tmp = TempDirGuard::new("cvat-task-cache");
        let cache = ImageViewCache::new(tmp.path().to_path_buf());

        let mk = |b: &'static [u8]| CachedFrame {
            data: Bytes::from_static(b),
            content_type: "image/jpeg".to_string(),
        };
        cache
            .write("t10-0", mk(b"a1"), Some(10), "Highway", || true)
            .await
            .unwrap();
        cache
            .write("t10-1", mk(b"a22"), Some(10), "Highway", || true)
            .await
            .unwrap();
        cache
            .write("t20-0", mk(b"b111"), Some(20), "City", || true)
            .await
            .unwrap();
        cache
            .write("legacy-0", mk(b"old"), None, "", || true)
            .await
            .unwrap();

        let stats = cache.manage(&json!({ "action": "stats" })).await.unwrap();
        assert_eq!(stats.entries, 4);
        assert_eq!(stats.tasks.len(), 3);
        assert_eq!(stats.by_task.len(), 3);
        assert_eq!(stats.tasks[0].task_id, Some(10));
        assert_eq!(stats.tasks[0].task_name, "Highway");
        assert_eq!(stats.tasks[0].entries, 2);
        assert_eq!(stats.by_task[0].files, 2);

        // Clear Task #10 only (accepts both `clear-task` and `clearTask`)
        let after = cache
            .manage(&json!({ "action": "clearTask", "taskId": 10 }))
            .await
            .unwrap();
        assert_eq!(after.entries, 2);
        assert!(cache.read("t10-0").await.is_none());
        assert_eq!(cache.read("t20-0").await.unwrap().data, Bytes::from_static(b"b111"));

        // Delete index.json and rebuild from `.cache` 1-line JSON headers
        let _ = std::fs::remove_file(tmp.path().join("index.json"));
        let rebuilt = ImageViewCache::new(tmp.path().to_path_buf());
        let rebuilt_stats = rebuilt.manage(&json!({ "action": "info" })).await.unwrap();
        assert_eq!(rebuilt_stats.entries, 2);
        assert_eq!(
            rebuilt_stats
                .tasks
                .iter()
                .map(|t| (t.task_id, t.task_name.as_str(), t.entries))
                .collect::<Vec<_>>(),
            vec![(Some(20), "City", 1), (None, "", 1)]
        );

        // Pin protection & LRU eviction under tight quota
        let pin_dir = TempDirGuard::new("cvat-pin-cache");
        let pin_cache = ImageViewCache::new(pin_dir.path().to_path_buf());
        pin_cache
            .set_raw_limit_gb_for_test(480.0 / BYTES_PER_GB)
            .await;
        pin_cache.protect(
            "job-session-1",
            &["a".to_string(), "b".to_string(), "c".to_string()],
        );
        let eighty = CachedFrame {
            data: Bytes::from(vec![7u8; 80]),
            content_type: "image/png".to_string(),
        };
        pin_cache
            .write("a", eighty.clone(), None, "", || true)
            .await
            .unwrap();
        pin_cache
            .write("b", eighty.clone(), None, "", || true)
            .await
            .unwrap();
        let full_err = pin_cache
            .write("c", eighty.clone(), None, "", || true)
            .await
            .unwrap_err();
        assert!(full_err.contains("Cache đầy"));

        // Unpin -> LRU evicts oldest (`a` after touching `b`)
        pin_cache.release("job-session-1");
        let _ = pin_cache.read("b").await;
        pin_cache
            .write("c", eighty, None, "", || true)
            .await
            .unwrap();
        assert!(pin_cache.read("a").await.is_none());
        assert!(pin_cache.read("b").await.is_some());
        assert!(pin_cache.read("c").await.is_some());
    }

    #[tokio::test]
    async fn priority_scheduler_jumps_queue_and_preload_yields() {
        let scheduler = PriorityScheduler::new(2);
        let cancel = CancelToken::new();

        // Occupy both download slots with non-priority permits
        let p1 = scheduler.acquire(false, &cancel).await.unwrap();
        let p2 = scheduler.acquire(false, &cancel).await.unwrap();

        let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));

        // Queue two low-priority waiters, then one high-priority waiter
        let s_low1 = Arc::clone(&scheduler);
        let o_low1 = Arc::clone(&order);
        let c1 = cancel.clone();
        let h_low1 = tokio::spawn(async move {
            let _permit = s_low1.acquire(false, &c1).await.unwrap();
            o_low1.lock().unwrap().push("low-1");
        });

        let s_low2 = Arc::clone(&scheduler);
        let o_low2 = Arc::clone(&order);
        let c2 = cancel.clone();
        let h_low2 = tokio::spawn(async move {
            let _permit = s_low2.acquire(false, &c2).await.unwrap();
            o_low2.lock().unwrap().push("low-2");
        });

        tokio::time::sleep(Duration::from_millis(15)).await;

        let s_high = Arc::clone(&scheduler);
        let o_high = Arc::clone(&order);
        let c_high = cancel.clone();
        let h_high = tokio::spawn(async move {
            let _permit = s_high.acquire(true, &c_high).await.unwrap();
            o_high.lock().unwrap().push("priority-high");
        });

        tokio::time::sleep(Duration::from_millis(15)).await;
        assert!(scheduler.has_priority_activity());

        // Release first slot -> `priority-high` must jump ahead of `low-1` and `low-2`!
        drop(p1);
        h_high.await.unwrap();
        drop(p2);
        h_low1.await.unwrap();
        h_low2.await.unwrap();

        let recorded = order.lock().unwrap().clone();
        assert_eq!(recorded, vec!["priority-high", "low-1", "low-2"]);
        assert!(!scheduler.has_priority_activity());
    }

    #[test]
    fn protocol_uri_parsing_and_binary_framing_roundtrip() {
        // Windows WebView2 format: http://cvatframe.localhost/session/<sid>/<fid>?priority=1&req=r-42
        let win_uri: tauri::http::Uri =
            "http://cvatframe.localhost/session/abc-123/48?priority=1&req=req-42"
                .parse()
                .unwrap();
        assert_eq!(
            parse_cvatframe_uri(&win_uri).unwrap(),
            CvatFrameRoute::Session {
                session_id: "abc-123".to_string(),
                frame_id: 48,
                priority: true,
                request_id: "req-42".to_string(),
            }
        );

        // macOS/Linux format: cvatframe://localhost/session/<sid>/<fid>?priority=0&req=pf-7
        let unix_uri: tauri::http::Uri =
            "cvatframe://localhost/session/sess-9/0?priority=0&req=pf-7"
                .parse()
                .unwrap();
        assert_eq!(
            parse_cvatframe_uri(&unix_uri).unwrap(),
            CvatFrameRoute::Session {
                session_id: "sess-9".to_string(),
                frame_id: 0,
                priority: false,
                request_id: "pf-7".to_string(),
            }
        );

        // Direct route with URL-encoded serverUrl and optional jobId/token
        let direct_uri: tauri::http::Uri =
            "http://cvatframe.localhost/direct/105/12?serverUrl=https%3A%2F%2Fapp.cvat.ai&jobId=209&token=pat_xyz&priority=0"
                .parse()
                .unwrap();
        assert_eq!(
            parse_cvatframe_uri(&direct_uri).unwrap(),
            CvatFrameRoute::Direct {
                task_id: 105,
                frame_id: 12,
                server_url: "https://app.cvat.ai".to_string(),
                job_id: Some(209),
                token: Some("pat_xyz".to_string()),
                priority: false,
            }
        );

        // Binary framing roundtrip
        let raw_img = b"\xff\xd8\xff\xe0jpeg-payload";
        let framed = encode_binary_frame_payload("image/jpeg", raw_img).unwrap();
        assert_eq!(framed[0], b"image/jpeg".len() as u8);
        let (ct, body) = decode_binary_frame_payload(&framed)
            .unwrap()
            .expect("not cancelled");
        assert_eq!(ct, "image/jpeg");
        assert_eq!(body, raw_img);
        assert!(decode_binary_frame_payload(&[0u8]).unwrap().is_none());
    }

    #[tokio::test]
    async fn session_inflight_dedup_preload_and_direct_route_against_mock_server() {
        let frame_hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&frame_hits);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let hits = Arc::clone(&hits_clone);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let req_text = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req_text.lines().next().unwrap_or("");
                    let path = first_line.split_whitespace().nth(1).unwrap_or("");

                    if !req_text.to_ascii_lowercase().contains("authorization: bearer mock-pat") {
                        let resp = "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
                        let _ = socket.write_all(resp.as_bytes()).await;
                        return;
                    }

                    if path == "/api/jobs/20" {
                        let body = r#"{"id":20,"task_id":10,"start_frame":0,"stop_frame":4}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                    } else if path.starts_with("/api/jobs/20/data?") {
                        hits.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(25)).await;
                        let img = b"\x89PNG\r\n\x1a\nmock-frame-bytes";
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            img.len()
                        );
                        let _ = socket.write_all(header.as_bytes()).await;
                        let _ = socket.write_all(img).await;
                    } else {
                        let _ = socket
                            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                    }
                });
            }
        });

        let tmp = TempDirGuard::new("cvat-session-mock");
        let iv = ImageViewState::new(tmp.path());
        let client = reqwest::Client::new();
        let server_url = format!("http://{addr}");

        let sid = iv
            .open_session(
                &client,
                ViewerOpenRequest {
                    server_url: server_url.clone(),
                    token: Some("mock-pat".to_string()),
                    task_id: 10,
                    task_name: Some("Mock Task".to_string()),
                    job_id: Some(20),
                    revision: "rev-1".to_string(),
                    frames: vec![0, 1, 2],
                },
            )
            .await
            .expect("open session");

        // Fire 4 concurrent requests for frame 1 -> inflight dedup must perform ONLY 1 HTTP download!
        let mut tasks = Vec::new();
        for idx in 0..4 {
            let iv_c = iv.clone_handles();
            let client_c = client.clone();
            let sid_c = sid.clone();
            tasks.push(tokio::spawn(async move {
                iv_c.fetch_session_frame(
                    &client_c,
                    ViewerFrameRequest {
                        session_id: sid_c,
                        request_id: format!("req-{idx}"),
                        frame_id: 1,
                        priority: true,
                        require_cache: false,
                    },
                )
                .await
                .unwrap()
            }));
        }
        for t in tasks {
            let f = t.await.unwrap();
            assert_eq!(f.content_type, "image/png");
        }
        assert_eq!(frame_hits.load(Ordering::SeqCst), 1);

        // Direct route fetch for frame 1 reuses the active session's 2-tier cache (0 extra downloads!)
        let direct_hit = iv
            .fetch_direct_frame(
                &client,
                &server_url,
                Some("mock-pat"),
                10,
                Some(20),
                1,
                true,
            )
            .await
            .unwrap();
        assert_eq!(direct_hit.content_type, "image/png");
        assert_eq!(frame_hits.load(Ordering::SeqCst), 1);

        // Preload remaining frames [0, 1, 2] -> only 2 more downloads (frames 0 and 2)
        iv.start_preload(client.clone(), &sid, None).await.unwrap();
        for _ in 0..100 {
            let st = iv.preload_status(&sid).unwrap();
            if st.state == "complete" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let final_status = iv.preload_status(&sid).unwrap();
        assert_eq!(final_status.state, "complete");
        assert_eq!(final_status.completed, 3);
        assert_eq!(frame_hits.load(Ordering::SeqCst), 3);

        iv.close_session(&sid);
        server_task.abort();
    }

    #[tokio::test]
    #[ignore]
    async fn live_cvat_ai_viewer_open_fetch_and_sub_millisecond_ram_hit() {
        let server_url = "https://app.cvat.ai";
        let pat = "mQaBN4YC.gZR4LiSVZmTPgPMXrL95RtOPs6VXllii";
        let client = reqwest::Client::builder()
            .user_agent("CVAT-Tools/1.2.66-test")
            .build()
            .unwrap();

        let tasks_resp: Value = client
            .get("https://app.cvat.ai/api/tasks?page_size=10")
            .header("Authorization", format!("Bearer {pat}"))
            .header("Accept", "application/vnd.cvat+json, application/json")
            .send()
            .await
            .expect("connect to app.cvat.ai")
            .error_for_status()
            .expect("tasks HTTP 200")
            .json()
            .await
            .expect("tasks JSON");

        let results = tasks_resp["results"]
            .as_array()
            .expect("tasks results array");
        let task = results
            .iter()
            .find(|t| t["size"].as_u64().unwrap_or(0) > 0)
            .expect("at least one non-empty task on app.cvat.ai");

        let task_id = task["id"].as_i64().unwrap();
        let task_name = task["name"].as_str().unwrap_or("").to_string();
        let size = task["size"].as_u64().unwrap_or(1);

        let jobs_resp: Value = client
            .get(format!(
                "https://app.cvat.ai/api/jobs?task_id={task_id}&page_size=5"
            ))
            .header("Authorization", format!("Bearer {pat}"))
            .header("Accept", "application/vnd.cvat+json, application/json")
            .send()
            .await
            .expect("jobs request")
            .error_for_status()
            .expect("jobs HTTP 200")
            .json()
            .await
            .expect("jobs JSON");

        let first_job = jobs_resp["results"].as_array().and_then(|a| a.first());
        let (job_id, start_frame, stop_frame) = match first_job {
            Some(j) => (
                j["id"].as_i64(),
                j["start_frame"].as_i64().unwrap_or(0),
                j["stop_frame"].as_i64().unwrap_or((size - 1) as i64),
            ),
            None => (None, 0, (size - 1) as i64),
        };

        let sample_count = (stop_frame - start_frame + 1).clamp(1, 3);
        let frames: Vec<i64> = (0..sample_count).map(|i| start_frame + i).collect();

        let tmp = TempDirGuard::new("cvat-live-test");
        let iv = ImageViewState::new(tmp.path());

        let session_id = iv
            .open_session(
                &client,
                ViewerOpenRequest {
                    server_url: server_url.to_string(),
                    token: Some(pat.to_string()),
                    task_id,
                    task_name: Some(task_name.clone()),
                    job_id,
                    revision: format!("live-rev-{task_id}"),
                    frames: frames.clone(),
                },
            )
            .await
            .expect("viewer_open against live app.cvat.ai");

        // Cold network download for first frame
        let t_cold = Instant::now();
        let cold_frame = iv
            .fetch_session_frame(
                &client,
                ViewerFrameRequest {
                    session_id: session_id.clone(),
                    request_id: "live-cold-0".to_string(),
                    frame_id: frames[0],
                    priority: true,
                    require_cache: true,
                },
            )
            .await
            .expect("fetch live frame 0");
        let cold_ms = t_cold.elapsed().as_secs_f64() * 1000.0;
        assert!(cold_frame.content_type.starts_with("image/"));
        assert!(!cold_frame.data.is_empty());

        // Hot Tier-1 RAM hit for the exact same frame -> must be < 1 ms!
        let t_hot = Instant::now();
        let hot_frame = iv
            .fetch_session_frame(
                &client,
                ViewerFrameRequest {
                    session_id: session_id.clone(),
                    request_id: "live-hot-0".to_string(),
                    frame_id: frames[0],
                    priority: true,
                    require_cache: false,
                },
            )
            .await
            .expect("hot RAM hit");
        let hot_us = t_hot.elapsed().as_secs_f64() * 1_000_000.0;
        assert_eq!(hot_frame.data.len(), cold_frame.data.len());
        assert!(
            t_hot.elapsed() < Duration::from_millis(1),
            "Expected Tier-1 RAM hit < 1ms, got {hot_us:.1} us"
        );

        println!(
            "[LIVE CVAT BENCH] task_id={task_id} job_id={job_id:?} frame={} bytes={} content_type={} cold_ms={cold_ms:.2}ms hot_ram_us={hot_us:.1}us",
            frames[0],
            cold_frame.data.len(),
            cold_frame.content_type
        );

        let stats = iv.manage_cache(&json!({ "action": "stats" })).await.unwrap();
        assert_eq!(stats.entries, 1);
        assert_eq!(stats.ram_entries, 1);
        iv.close_session(&session_id);
    }

    #[test]
    fn preload_queue_prioritizes_around_anchor_and_retargets() {
        let mut q = PreloadQueue::new((0..10).collect(), Some(5), None);
        assert!(matches!(
            q.next_frame(Some(5), None, true),
            NextPreload::Frame { frame_id: 5, priority_zone: false }
        ));
        assert!(matches!(
            q.next_frame(Some(5), None, true),
            NextPreload::Frame { frame_id: 6, priority_zone: false }
        ));
        assert!(matches!(
            q.next_frame(Some(5), None, true),
            NextPreload::Frame { frame_id: 7, priority_zone: false }
        ));
        assert!(matches!(
            q.next_frame(Some(5), None, true),
            NextPreload::Frame { frame_id: 4, priority_zone: false }
        ));

        // User jumps to frame 9 -> queue retargets and visits every remaining frame exactly once.
        let mut rest = Vec::new();
        while let NextPreload::Frame { frame_id: f, .. } = q.next_frame(Some(9), None, true) {
            rest.push(f);
        }
        assert_eq!(rest[0], 9);
        assert_eq!(rest[1], 8);
        assert_eq!(rest.len(), 6);
        let mut all = vec![5, 6, 7, 4];
        all.extend(rest);
        all.sort();
        assert_eq!(all, (0..10).collect::<Vec<u64>>());
    }

    #[test]
    fn preload_queue_prioritizes_locked_job_and_adjacent_neighbors() {
        let frames: Vec<u64> = (0..500).collect();
        let locked = Some((200u64, 210u64));
        let mut q = PreloadQueue::new(frames, Some(200), locked);

        // Background worker=false gets all priority frames [150..=260] and then waits instead of skipping tail.
        let mut prio = Vec::new();
        loop {
            match q.next_frame(Some(200), locked, false) {
                NextPreload::Frame { frame_id, priority_zone } => {
                    assert!(priority_zone);
                    prio.push(frame_id);
                }
                NextPreload::WaitForPriority => break,
                NextPreload::Done => panic!("should still have tail frames"),
            }
        }
        assert_eq!(prio.len(), 111); // 150..=260 inclusive
        assert!(prio.contains(&199));
        assert!(prio.contains(&211));
        assert_eq!(prio[0], 200);

        // Worker 0 (allow_background=true) still visits every remaining tail frame.
        let mut tail_count = 0usize;
        while let NextPreload::Frame { frame_id, priority_zone } =
            q.next_frame(Some(200), locked, true)
        {
            assert!(!priority_zone);
            assert!(!(150..=260).contains(&frame_id), "priority frame leaked to tail: {frame_id}");
            tail_count += 1;
        }
        assert_eq!(tail_count, 500 - 111);
    }
}

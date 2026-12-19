const { app, BrowserWindow, Menu, shell, ipcMain, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const physicalFs = require('original-fs').promises;
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { safeStorage } = require('electron');
const { buildUpdaterScript } = require('./updater-script.cjs');
const imageView = require('./imageview-service.cjs').registerImageView({ ipcMain, app, path, tokenForServer });
require('./google-drive.cjs').registerGoogleDrive({ ipcMain, app, safeStorage, shell });

const APP_ID = 'com.ndcli.cvatboxcounter';
const APP_TITLE = 'Cvat Tools';
const rendererUrl = process.env.ELECTRON_RENDERER_URL;
let savedDefaultTokens = {};

function defaultToken() {
  try {
    return require('./generated/default-token.cjs');
  } catch {
    return '';
  }
}

function defaultTokens() {
  try {
    return { ...savedDefaultTokens, ...require('./generated/default-tokens.cjs') };
  } catch {
    const token = defaultToken();
    return { ...savedDefaultTokens, ...(token ? { '*': token } : {}) };
  }
}

async function restoreDefaultTokens() {
  if (!safeStorage.isEncryptionAvailable()) return;
  const filename = path.join(app.getPath('userData'), 'cvat-default-pats.bin');
  try {
    const parsed = JSON.parse(safeStorage.decryptString(await fs.readFile(filename)));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      savedDefaultTokens = Object.fromEntries(Object.entries(parsed).filter(([, value]) => typeof value === 'string' && value));
    }
  } catch { /* A new machine has no stored server tokens yet. */ }
  const tokens = defaultTokens();
  if (Object.keys(tokens).length) {
    await fs.mkdir(app.getPath('userData'), { recursive: true });
    await fs.writeFile(filename, safeStorage.encryptString(JSON.stringify(tokens)));
  }
}

function tokenForServer(serverUrl) {
  const normalized = String(serverUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  const tokens = defaultTokens();
  return tokens[normalized] || tokens['*'] || '';
}

function storedTokenPath(serverUrl) {
  const suffix = serverUrl ? `-${crypto.createHash('sha256').update(cvatApiBaseUrl(serverUrl)).digest('hex')}` : '';
  return path.join(app.getPath('userData'), `cvat-pat${suffix}.bin`);
}

function encryptToken(token) {
  return safeStorage.encryptString(token);
}

function decryptToken(value) {
  return safeStorage.decryptString(value);
}

ipcMain.handle('cvat:token:get', async (_event, serverUrl) => {
  if (!safeStorage.isEncryptionAvailable()) return null;
  try {
    return decryptToken(await fs.readFile(storedTokenPath(serverUrl)));
  } catch {
    const fallback = tokenForServer(serverUrl);
    if (!fallback) return null;
    await fs.mkdir(path.dirname(storedTokenPath(serverUrl)), { recursive: true });
    await fs.writeFile(storedTokenPath(serverUrl), encryptToken(fallback));
    return fallback;
  }
});

ipcMain.handle('cvat:token:set', async (_event, value, serverUrl) => {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows không hỗ trợ mã hóa token trên thiết bị này.');
  const token = typeof value === 'string' ? value.trim() : '';
  if (!token) {
    await fs.rm(storedTokenPath(serverUrl), { force: true });
    return;
  }
  await fs.mkdir(path.dirname(storedTokenPath(serverUrl)), { recursive: true });
  await fs.writeFile(storedTokenPath(serverUrl), encryptToken(token));
});

ipcMain.handle('cvat:token:has-default', () => Object.keys(defaultTokens()).length > 0);

function cvatApiBaseUrl(serverUrl) {
  const parsedUrl = new URL(serverUrl);
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('URL CVAT không hợp lệ.');
  const normalized = parsedUrl.toString().replace(/\/+$/, '');
  return normalized.endsWith('/api') ? normalized : `${normalized}/api`;
}

function cvatPath({ resource, taskId, jobId, frameId, issueId, page }) {
  const id = Number(taskId);
  const pageNum = Number.isInteger(Number(page)) && Number(page) > 0 ? Number(page) : 1;
  const pageQuery = pageNum > 1 ? `&page=${pageNum}` : '';
  if (resource === 'tasks') return '/tasks?page_size=1000';
  if (resource === 'jobs' && Number.isInteger(id) && id > 0) return `/jobs?task_id=${id}&page_size=1000`;
  if (resource === 'labels' && Number.isInteger(id) && id > 0) return `/labels?task_id=${id}&page_size=1000`;
  if (resource === 'issues' && Number.isInteger(id) && id > 0) return `/issues?task_id=${id}&page_size=1000${pageQuery}`;
  const issId = Number(issueId);
  if (resource === 'issueComments' && Number.isInteger(issId) && issId > 0) return `/comments?issue_id=${issId}&page_size=1000${pageQuery}`;
  const job = Number(jobId);
  if (resource === 'job' && Number.isInteger(job) && job > 0) return `/jobs/${job}`;
  if (resource === 'jobMeta' && Number.isInteger(job) && job > 0) return `/jobs/${job}/data/meta`;
  if (resource === 'jobIssues' && Number.isInteger(job) && job > 0) return `/issues?job_id=${job}&page_size=1000${pageQuery}`;
  if (resource === 'jobAnnotations' && Number.isInteger(job) && job > 0) return `/jobs/${job}/annotations`;
  if (resource === 'jobAnnotationsCreate' && Number.isInteger(job) && job > 0) return `/jobs/${job}/annotations?action=create`;
  if (resource === 'jobAnnotationsUpdate' && Number.isInteger(job) && job > 0) return `/jobs/${job}/annotations?action=update`;
  if (resource === 'jobAnnotationsDelete' && Number.isInteger(job) && job > 0) return `/jobs/${job}/annotations?action=delete`;
  if (resource === 'jobFrame' && Number.isInteger(job) && job > 0 && /^\d+$/.test(String(frameId))) return `/jobs/${job}/data?type=frame&number=${encodeURIComponent(frameId)}&quality=compressed`;
  if (!Number.isInteger(id) || id < 1) throw new Error('Task ID không hợp lệ.');
  if (resource === 'task') return `/tasks/${id}`;
  if (resource === 'meta') return `/tasks/${id}/data/meta`;
  if (resource === 'annotations') return `/tasks/${id}/annotations`;
  if (resource === 'taskAnnotationsCreate') return `/tasks/${id}/annotations?action=create`;
  if (resource === 'taskAnnotationsUpdate') return `/tasks/${id}/annotations?action=update`;
  if (resource === 'taskAnnotationsDelete') return `/tasks/${id}/annotations?action=delete`;
  if (resource === 'frame' && /^\d+$/.test(String(frameId))) {
    return `/tasks/${id}/data?type=frame&number=${encodeURIComponent(frameId)}&quality=compressed`;
  }
  throw new Error('Yêu cầu CVAT không hợp lệ.');
}

ipcMain.handle('cvat:request', async (_event, request) => {
  const suppliedToken = typeof request?.token === 'string' ? request.token.trim() : '';
  const token = suppliedToken || tokenForServer(request?.serverUrl);
  if (!request || typeof request.serverUrl !== 'string' || token.length === 0) {
    throw new Error('Thiếu URL CVAT hoặc token.');
  }

  const resource = request.resource;
  const method = request.method || 'GET';
  const mutationResources = [
    'jobAnnotationsDelete',
    'jobAnnotationsCreate',
    'jobAnnotationsUpdate',
    'taskAnnotationsDelete',
    'taskAnnotationsCreate',
    'taskAnnotationsUpdate',
  ];
  if (!['GET', 'PATCH'].includes(method)) throw new Error('Phương thức CVAT không được phép.');
  if (method === 'PATCH' && !mutationResources.includes(resource)) {
    throw new Error('Chỉ cho phép PATCH tạo, cập nhật hoặc xóa Shape trong Job hoặc Task.');
  }
  if (method === 'GET' && mutationResources.includes(resource)) {
    throw new Error('Endpoint tạo/cập nhật/xóa Shape chỉ nhận PATCH.');
  }
  if (method === 'GET' && (resource === 'frame' || resource === 'jobFrame')) {
    const cached = await imageView.frameForRequest(_event.sender.id, { ...request, token });
    if (cached) return { status: 200, contentType: cached.contentType, data: cached.data };
  }
  const response = await fetch(`${cvatApiBaseUrl(request.serverUrl)}${cvatPath(request)}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: resource === 'frame' || resource === 'jobFrame' ? '*/*' : 'application/vnd.cvat+json, application/json',
      ...(method === 'PATCH' ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(method === 'PATCH' ? { body: JSON.stringify(request.body ?? []) } : {}),
  });

  if (resource === 'frame' || resource === 'jobFrame') {
    return {
      status: response.status,
      contentType: response.headers.get('content-type') || 'application/octet-stream',
      data: Buffer.from(await response.arrayBuffer()),
    };
  }

  if (response.status === 204) return { status: response.status, data: null };
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data };
});

ipcMain.handle('cvat:backup:save', async (_event, payload) => {
  const hasJobId = Number.isInteger(payload?.jobId);
  const hasTaskId = Number.isInteger(payload?.taskId);
  if (!payload || typeof payload !== 'object' || (!hasJobId && !hasTaskId)) {
    throw new Error('Dữ liệu backup không hợp lệ.');
  }
  const backupDir = path.join(app.getPath('userData'), 'cvat-backups');
  await fs.mkdir(backupDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  let serverSlug = 'server';
  try { serverSlug = new URL(String(payload.serverUrl || '')).hostname.replace(/[^a-z0-9.-]/gi, '_') || serverSlug; } catch { /* keep fallback */ }
  const scopePrefix = hasJobId ? `job-${payload.jobId}` : `task-${payload.taskId}`;
  const backupPath = path.join(backupDir, `${scopePrefix}-${serverSlug}-${timestamp}.json`);
  await fs.writeFile(backupPath, JSON.stringify(payload, null, 2), 'utf8');
  return { path: backupPath };
});

ipcMain.handle('cvat:backup:open-folder', async () => {
  const backupDir = path.join(app.getPath('userData'), 'cvat-backups');
  await fs.mkdir(backupDir, { recursive: true });
  const result = await shell.openPath(backupDir);
  if (result) throw new Error(result);
});

function datasetCacheFilePath(key) {
  const hash = crypto.createHash('sha256').update(String(key)).digest('hex');
  return path.join(app.getPath('userData'), 'cache', 'cvat-data-v1', `${hash}.json`);
}

ipcMain.handle('cvat:dataset-cache:get', async (_event, key) => {
  if (typeof key !== 'string' || !key || key.length > 2048) return null;
  try {
    const raw = await fs.readFile(datasetCacheFilePath(key), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
});

ipcMain.handle('cvat:dataset-cache:set', async (_event, key, data) => {
  if (typeof key !== 'string' || !key || key.length > 2048) return false;
  const target = datasetCacheFilePath(key);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(data), 'utf8');
    await fs.rename(tmp, target);
    return true;
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
});

let updateCheckRunning = false;
async function cleanupUpdaterArtifacts() {
  const staleBefore = Date.now() - 24 * 60 * 60 * 1000;
  const removeOld = async (directory, matches) => {
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!matches(entry)) continue;
      const filename = path.join(directory, entry.name);
      try {
        const info = await fs.stat(filename);
        if (info.mtimeMs < staleBefore) await fs.rm(filename, { recursive: true, force: true });
      } catch { /* Best-effort cleanup; never block app startup. */ }
    }
  };
  const removeIfEmpty = async directory => {
    try { if ((await fs.readdir(directory)).length === 0) await fs.rmdir(directory); } catch { /* Not empty or already removed. */ }
  };

  await removeOld(path.join(app.getPath('userData'), 'updates'), entry =>
    /^(?:apply-|remove-legacy-exe-).*\.(?:ps1|cmd)$/i.test(entry.name));
  const tempUpdateDirectory = path.join(os.tmpdir(), 'CVAT-Tools', 'updates');
  await removeOld(tempUpdateDirectory, entry => entry.isDirectory() && entry.name.startsWith('patch-'));
  await removeIfEmpty(tempUpdateDirectory);
  await removeIfEmpty(path.dirname(tempUpdateDirectory));

  if (process.env.PORTABLE_EXECUTABLE_FILE) {
    const legacyUpdateDirectory = path.join(path.dirname(process.env.PORTABLE_EXECUTABLE_FILE), '.updates');
    await removeOld(legacyUpdateDirectory, entry => entry.isDirectory() && entry.name.startsWith('patch-'));
    await removeIfEmpty(legacyUpdateDirectory);
  }
}
const APP_SETTINGS_FILENAME = 'app-settings.json';

async function readAppSettings() {
  try {
    const raw = await fs.readFile(path.join(app.getPath('userData'), APP_SETTINGS_FILENAME), 'utf8');
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return { autoUpdate: parsed?.autoUpdate !== false };
  } catch {
    return { autoUpdate: true };
  }
}

async function writeAppSettings(partial) {
  const current = await readAppSettings();
  const next = {
    autoUpdate: (partial && typeof partial.autoUpdate === 'boolean' ? partial.autoUpdate : current.autoUpdate) !== false,
  };
  const userDataDir = app.getPath('userData');
  await fs.mkdir(userDataDir, { recursive: true });
  await fs.writeFile(path.join(userDataDir, APP_SETTINGS_FILENAME), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

ipcMain.handle('app:info', async () => {
  let lastUpdate = null;
  try { lastUpdate = JSON.parse((await fs.readFile(path.join(app.getPath('userData'), 'updates', 'status.json'), 'utf8')).replace(/^\uFEFF/, '')); } catch { /* No update has run yet. */ }
  const { autoUpdate } = await readAppSettings();
  return { version: app.getVersion(), executablePath: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, lastUpdate, autoUpdate };
});
ipcMain.handle('app:update:set-auto', async (_event, enabled) => writeAppSettings({ autoUpdate: Boolean(enabled) }));
ipcMain.handle('app:update:check', () => checkForPortableUpdate('manual'));
ipcMain.handle('app:update:install', () => checkForPortableUpdate('install'));
async function checkForPortableUpdate(mode = 'automatic') {
  const manual = mode === 'manual';
  const automatic = mode === 'automatic';
  if (automatic && !(await readAppSettings()).autoUpdate) return { available: false, skipped: true };
  if (updateCheckRunning) return { message: 'Đang kiểm tra cập nhật…' };
  if (process.platform !== 'win32' || !app.isPackaged || process.windowsStore) return { message: 'Kiểm tra cập nhật chỉ dùng trong bản Windows chạy độc lập.' };
  updateCheckRunning = true;
  let stagedDirectory = '';
  let updateDirectory = '';
  let temporaryAppDirectory = '';
  let helperPath = '';
  let batchPath = '';
  let helperLaunched = false;
  try {
    const response = await fetch('https://api.github.com/repos/NDCLI/box/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'CVAT-Box-Counter-Updater' },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Không kiểm tra được cập nhật (HTTP ${response.status}).`);
    const release = await response.json();
    const latest = String(release.tag_name || '').replace(/^v/, '');
    const parts = value => value.split('.').map(Number);
    const currentParts = parts(app.getVersion()), latestParts = parts(latest);
    if (latestParts.length !== 3 || latestParts.some(Number.isNaN)) throw new Error('Tag phiên bản trên GitHub không hợp lệ.');
    const firstDifference = latestParts.findIndex((n, i) => n !== currentParts[i]);
    if (firstDifference < 0 || latestParts[firstDifference] < currentParts[firstDifference]) {
      return manual ? { message: `Bạn đang dùng phiên bản mới nhất (${app.getVersion()}).` } : { available: false };
    }
    const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
    const assetName = isPortable ? `CVAT-Tools-${latest}-portable-win-x64.exe` : `CVAT-Tools-${latest}-win-x64.zip`;
    const asset = release.assets?.find(item => item.name === assetName);
    const checksum = release.assets?.find(item => item.name === `${asset?.name}.sha256`);
    if (!asset || !checksum || asset.size > 300 * 1024 * 1024) throw new Error('Bản phát hành chưa có đủ gói cập nhật và checksum.');
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('app:update:available', { version: latest });
    }
    const [binaryResponse, hashResponse] = await Promise.all([fetch(asset.browser_download_url), fetch(checksum.browser_download_url)]);
    if (!binaryResponse.ok || !hashResponse.ok) throw new Error('Không tải được bản cập nhật.');
    const reportProgress = (percent, phase = 'download') => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('app:update:progress', { percent, phase });
      }
    };
    if (!binaryResponse.body || !Number.isSafeInteger(asset.size) || asset.size <= 0) throw new Error('Gói cập nhật không hợp lệ.');
    const binary = Buffer.alloc(asset.size);
    let received = 0;
    let percent = 0;
    reportProgress(0);
    for await (const chunk of binaryResponse.body) {
      if (received + chunk.length > binary.length) throw new Error('Gói cập nhật vượt kích thước dự kiến.');
      binary.set(chunk, received);
      received += chunk.length;
      const next = Math.floor(received * 100 / binary.length);
      if (next !== percent) reportProgress(percent = next);
    }
    reportProgress(100, 'prepare');
    const expectedHash = (await hashResponse.text()).trim().split(/\s+/)[0].toLowerCase();
    if (received !== asset.size || crypto.createHash('sha256').update(binary).digest('hex') !== expectedHash) throw new Error('Checksum bản cập nhật không khớp.');
    const target = isPortable ? process.env.PORTABLE_EXECUTABLE_FILE : path.dirname(process.execPath);
    if (!path.isAbsolute(target) || target === path.parse(target).root) throw new Error('Thư mục app không hợp lệ.');
    if (!isPortable) await physicalFs.access(path.join(target, 'resources', 'app.asar'));
    temporaryAppDirectory = path.join(os.tmpdir(), 'CVAT-Tools');
    updateDirectory = path.join(temporaryAppDirectory, 'updates');
    await fs.mkdir(updateDirectory, { recursive: true });
    stagedDirectory = await fs.mkdtemp(path.join(updateDirectory, 'patch-'));
    const staged = path.join(stagedDirectory, assetName);
    await fs.writeFile(staged, binary);
    const executableName = path.basename(process.execPath);
    const helperDirectory = path.join(app.getPath('userData'), 'updates');
    await fs.mkdir(helperDirectory, { recursive: true });
    const statusPath = path.join(helperDirectory, 'status.json');
    helperPath = path.join(helperDirectory, `apply-${Date.now()}.ps1`);
    batchPath = helperPath.replace(/\.ps1$/, '.cmd');
    const backup = path.join(stagedDirectory, `${path.basename(target)}.backup`);
    const stagedAndTargetShareVolume = path.parse(path.resolve(stagedDirectory)).root.toLowerCase() === path.parse(path.resolve(target)).root.toLowerCase();
    const script = buildUpdaterScript({
      target,
      staged,
      stagedDirectory,
      updateDirectory,
      temporaryAppDirectory,
      helperPath,
      batchPath,
      backup,
      expectedHash,
      logPath: path.join(helperDirectory, 'last-update.log'),
      statusPath,
      fromVersion: app.getVersion(),
      toVersion: latest,
      executableName,
      pid: process.pid,
      ppid: process.ppid,
      isPortable,
      stagedAndTargetShareVolume,
    });
    await fs.writeFile(helperPath, '\uFEFF' + script, 'utf8');
    await fs.writeFile(statusPath, JSON.stringify({ state: 'scheduled', fromVersion: app.getVersion(), toVersion: latest, message: 'Đã tải bản vá; đang khởi động trình cập nhật.' }));
    const launchLog = path.join(helperDirectory, 'helper-launch.log');
    await fs.writeFile(batchPath, '@echo off\r\nstart "" /b "%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "%CVAT_UPDATE_SCRIPT%" >>"%CVAT_UPDATE_LOG%" 2>&1\r\n', 'ascii');
    const child = spawn('cmd.exe', ['/d', '/v:off', '/s', '/c', '""%CVAT_UPDATE_LAUNCHER%""'], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true, cwd: os.tmpdir(), env: { ...process.env, CVAT_UPDATE_LAUNCHER: batchPath, CVAT_UPDATE_SCRIPT: helperPath, CVAT_UPDATE_LOG: launchLog } });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    helperLaunched = true;
    child.unref();
    let helperStarted = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const status = JSON.parse((await fs.readFile(statusPath, 'utf8')).replace(/^\uFEFF/, ''));
      if (status.state === 'failed') throw new Error(status.message);
      if (status.state !== 'scheduled') { helperStarted = true; break; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!helperStarted) throw new Error(`Không khởi động được trình cập nhật. Nhật ký: ${launchLog}`);
    reportProgress(100, 'restart');
    setTimeout(() => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.destroy();
      }
      app.quit();
      setTimeout(() => app.exit(0), 800).unref();
    }, 150).unref();
    return {
      available: true,
      updating: true,
      version: latest,
      message: `Đang tải và cài đặt phiên bản ${latest}, ứng dụng sẽ tự khởi động lại…`,
    };
  } catch (error) {
    if (!helperLaunched) {
      for (const filename of [stagedDirectory, helperPath, batchPath]) {
        if (filename) await fs.rm(filename, { recursive: true, force: true }).catch(() => {});
      }
      for (const directory of [updateDirectory, temporaryAppDirectory]) {
        if (directory) {
          try { if ((await fs.readdir(directory)).length === 0) await fs.rmdir(directory); } catch { /* Best-effort cleanup. */ }
        }
      }
    }
    if (!automatic) throw error;
  }
  finally { updateCheckRunning = false; }
}

function isExternalUrl(url) {
  return url.startsWith('http://') || url.startsWith('https://');
}

function createWindow() {
  const iconPath = path.join(__dirname, 'assets', 'app-icon.ico');
  const mainWindow = new BrowserWindow({
    title: APP_TITLE,
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    center: true,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#070a12',
    icon: iconPath,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
      devTools: Boolean(rendererUrl),
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.on('page-title-updated', (event) => event.preventDefault());
  mainWindow.once('ready-to-show', () => mainWindow.show());

  mainWindow.webContents.on('will-prevent-unload', (event) => {
    const stay = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      title: APP_TITLE,
      message: 'ImageView có thay đổi chưa lưu / Unsaved ImageView changes',
      detail: 'Chọn Ở lại để lưu bằng Ctrl+S. / Stay to save with Ctrl+S.',
      buttons: ['Ở lại / Stay', 'Rời đi không lưu / Leave without saving'],
      defaultId: 0,
      cancelId: 0,
    });
    // Electron uses preventDefault here to override the renderer's unload veto.
    if (stay === 1) event.preventDefault();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowedUrl = rendererUrl
      ? url.startsWith(rendererUrl)
      : url.startsWith('file://');

    if (!allowedUrl) {
      event.preventDefault();
      if (isExternalUrl(url)) void shell.openExternal(url);
    }
  });

  if (rendererUrl) {
    void mainWindow.loadURL(rendererUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '..', 'dist-desktop', 'index.html'));
  }
}

app.setAppUserModelId(APP_ID);

app.whenReady().then(async () => {
  await restoreDefaultTokens();
  if (process.platform === 'win32') await cleanupUpdaterArtifacts();
  if (app.isPackaged && process.platform === 'win32') {
    const preferredExecutable = path.join(path.dirname(process.execPath), 'CVAT Tools.exe');
    if (path.resolve(process.execPath).toLowerCase() !== path.resolve(preferredExecutable).toLowerCase() && await physicalFs.access(preferredExecutable).then(() => true, () => false)) {
      const legacyExecutable = process.execPath;
      const child = spawn(preferredExecutable, process.argv.slice(1), { detached: true, stdio: 'ignore', windowsHide: false, cwd: path.dirname(preferredExecutable) });
      child.unref();
      const helperDirectory = path.join(app.getPath('userData'), 'updates');
      await fs.mkdir(helperDirectory, { recursive: true });
      const helperPath = path.join(helperDirectory, `remove-legacy-exe-${Date.now()}.ps1`);
      const batchPath = helperPath.replace(/\.ps1$/, '.cmd');
      await fs.writeFile(helperPath, `\uFEFF$ErrorActionPreference='SilentlyContinue'\nwhile (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 500 }\nStart-Sleep -Seconds 2\nRemove-Item -LiteralPath $env:CVAT_LEGACY_EXE -Force\n`, 'utf8');
      await fs.writeFile(batchPath, '@echo off\r\nstart "" /b "%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "%CVAT_REMOVE_SCRIPT%"\r\n', 'ascii');
      const remover = spawn('cmd.exe', ['/d', '/v:off', '/s', '/c', '""%CVAT_REMOVE_LAUNCHER%""'], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true, cwd: os.tmpdir(), env: { ...process.env, CVAT_REMOVE_LAUNCHER: batchPath, CVAT_REMOVE_SCRIPT: helperPath, CVAT_LEGACY_EXE: legacyExecutable } });
      remover.unref();
      app.quit();
      return;
    }
  }
  Menu.setApplicationMenu(null);
  createWindow();
  setTimeout(() => {
    void readAppSettings().then((settings) => {
      if (settings.autoUpdate) void checkForPortableUpdate();
    }).catch(() => {});
  }, 8000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

let cacheIndexFlushed = false;
app.on('will-quit', (event) => {
  if (cacheIndexFlushed || !imageView.hasPendingFlush?.()) return;
  cacheIndexFlushed = true;
  event.preventDefault();
  Promise.resolve(imageView.flush?.())
    .catch(() => {})
    .finally(() => app.quit());
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

const path = require('node:path');
const fs = require('node:fs/promises');
const http = require('node:http');
const crypto = require('node:crypto');

const AUTH_FILENAME = 'gdrive-auth.bin';
const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_ABOUT_URL = 'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)';
const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const TOKEN_REFRESH_BUFFER_MS = 60_000;
const DEFAULT_AUTH_TIMEOUT_MS = 3 * 60 * 1000;
const FOLDER_ID_RE = /^[A-Za-z0-9_-]{10,}$/;

const EMPTY_STATE = {
  clientId: '',
  clientSecret: '',
  defaultFolderUrl: '',
  defaultFolderId: '',
  accessToken: '',
  refreshToken: '',
  expiresAt: 0,
  userEmail: '',
  userName: '',
};

function extractDriveFolderId(input) {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase() !== 'drive.google.com') return '';
      const folderMatch = parsed.pathname.match(/\/folders\/([A-Za-z0-9_-]{10,})(?:\/|$)/);
      if (folderMatch) return folderMatch[1];
      const queryId = (parsed.searchParams.get('id') || '').trim();
      if (FOLDER_ID_RE.test(queryId)) return queryId;
      return '';
    } catch {
      return '';
    }
  }

  return FOLDER_ID_RE.test(trimmed) ? trimmed : '';
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }
  return null;
}

function buildMultipartRelatedBody(metadata, binaryData, boundary = `cvat_drive_${crypto.randomBytes(16).toString('hex')}`) {
  const header = Buffer.from(
    `--${boundary}\r\n`
    + 'Content-Type: application/json; charset=UTF-8\r\n\r\n'
    + `${JSON.stringify(metadata)}\r\n`
    + `--${boundary}\r\n`
    + 'Content-Type: application/zip\r\n\r\n',
    'utf8',
  );
  const footer = Buffer.from(`\r\n--${boundary}--`, 'utf8');
  return {
    boundary,
    contentType: `multipart/related; boundary=${boundary}`,
    body: Buffer.concat([header, binaryData, footer]),
  };
}

function escapeDriveQueryValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderCallbackHtml({ ok, title, message }) {
  const accent = ok ? '#22c55e' : '#ef4444';
  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, Segoe UI, sans-serif; background: #0b1020; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { max-width: 460px; padding: 28px 32px; border-radius: 14px; background: #121a30; border: 1px solid #243154; box-shadow: 0 20px 45px rgba(0,0,0,0.45); }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: ${accent}22; color: ${accent}; margin-bottom: 12px; }
    h1 { margin: 0 0 10px; font-size: 20px; }
    p { margin: 0; color: #94a3b8; line-height: 1.5; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${ok ? 'Google Drive Connected' : 'Google Drive Auth Error'}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}

async function parseErrorResponse(response, fallbackMessage) {
  const text = await response.text().catch(() => '');
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  const detail = parsed?.error_description
    || parsed?.error?.message
    || (typeof parsed?.error === 'string' ? parsed.error : '')
    || text.trim();
  const error = new Error(detail ? `${fallbackMessage}: ${detail}` : `${fallbackMessage} (HTTP ${response.status}).`);
  error.status = response.status;
  error.oauthError = typeof parsed?.error === 'string' ? parsed.error : parsed?.error?.status || '';
  return error;
}

function createGoogleDriveService({
  userDataDir,
  safeStorage,
  shell,
  fetchImpl = fetch,
  now = () => Date.now(),
  authTimeoutMs = DEFAULT_AUTH_TIMEOUT_MS,
}) {
  const authFilePath = path.join(userDataDir, AUTH_FILENAME);
  let loaded = false;
  let state = { ...EMPTY_STATE };
  let activeSignIn = null;

  async function loadState() {
    if (loaded) return state;
    loaded = true;
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
      state = { ...EMPTY_STATE };
      return state;
    }
    try {
      const encrypted = await fs.readFile(authFilePath);
      const raw = safeStorage.decryptString(encrypted);
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        state = {
          clientId: typeof parsed.clientId === 'string' ? parsed.clientId : '',
          clientSecret: typeof parsed.clientSecret === 'string' ? parsed.clientSecret : '',
          defaultFolderUrl: typeof parsed.defaultFolderUrl === 'string' ? parsed.defaultFolderUrl : '',
          defaultFolderId: typeof parsed.defaultFolderId === 'string' ? parsed.defaultFolderId : '',
          accessToken: typeof parsed.accessToken === 'string' ? parsed.accessToken : '',
          refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : '',
          expiresAt: Number.isFinite(Number(parsed.expiresAt)) ? Number(parsed.expiresAt) : 0,
          userEmail: typeof parsed.userEmail === 'string' ? parsed.userEmail : '',
          userName: typeof parsed.userName === 'string' ? parsed.userName : '',
        };
      }
    } catch {
      state = { ...EMPTY_STATE };
    }
    return state;
  }

  async function persistState(nextState) {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
      throw new Error('Windows không hỗ trợ mã hóa thông tin Google Drive trên thiết bị này.');
    }
    state = { ...EMPTY_STATE, ...nextState };
    loaded = true;
    await fs.mkdir(path.dirname(authFilePath), { recursive: true });
    await fs.writeFile(authFilePath, safeStorage.encryptString(JSON.stringify(state)));
  }

  function formatStatus(current) {
    return {
      configured: Boolean(current.clientId),
      connected: Boolean(current.refreshToken || (current.accessToken && current.expiresAt > now())),
      userEmail: current.userEmail || '',
      userName: current.userName || '',
      clientId: current.clientId || '',
      hasClientSecret: Boolean(current.clientSecret),
      defaultFolderUrl: current.defaultFolderUrl || '',
      defaultFolderId: current.defaultFolderId || '',
    };
  }

  async function getStatus() {
    const current = await loadState();
    return formatStatus(current);
  }

  async function saveConfig(config = {}) {
    const current = await loadState();
    const clientId = config && typeof config.clientId === 'string'
      ? config.clientId.trim()
      : current.clientId;
    const suppliedSecret = config && typeof config.clientSecret === 'string'
      ? config.clientSecret.trim()
      : '';
    const clientSecret = suppliedSecret || current.clientSecret;

    const defaultFolderUrl = config && typeof config.defaultFolderUrl === 'string'
      ? config.defaultFolderUrl.trim()
      : current.defaultFolderUrl;
    let defaultFolderId = '';
    if (defaultFolderUrl) {
      defaultFolderId = extractDriveFolderId(defaultFolderUrl);
      if (!defaultFolderId) {
        throw new Error('Link hoặc ID thư mục Google Drive mặc định không hợp lệ.');
      }
    }

    const clientChanged = Boolean(current.clientId && clientId !== current.clientId);
    const nextState = {
      ...current,
      clientId,
      clientSecret,
      defaultFolderUrl,
      defaultFolderId,
      ...(clientChanged ? {
        accessToken: '',
        refreshToken: '',
        expiresAt: 0,
        userEmail: '',
        userName: '',
      } : {}),
    };

    await persistState(nextState);
    return formatStatus(state);
  }

  async function signOut() {
    const current = await loadState();
    await persistState({
      ...current,
      accessToken: '',
      refreshToken: '',
      expiresAt: 0,
      userEmail: '',
      userName: '',
    });
    return formatStatus(state);
  }

  async function ensureAccessToken() {
    const current = await loadState();
    if (current.accessToken && current.expiresAt > now() + TOKEN_REFRESH_BUFFER_MS) {
      return current.accessToken;
    }
    if (!current.refreshToken || !current.clientId) {
      throw new Error('Chưa đăng nhập Google Drive hoặc phiên đăng nhập đã hết hạn.');
    }

    const params = new URLSearchParams({
      client_id: current.clientId,
      refresh_token: current.refreshToken,
      grant_type: 'refresh_token',
    });
    if (current.clientSecret) {
      params.set('client_secret', current.clientSecret);
    }

    const response = await fetchImpl(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    if (!response.ok) {
      const error = await parseErrorResponse(response, 'Không thể làm mới token Google Drive');
      if (error.oauthError === 'invalid_grant') {
        await persistState({
          ...current,
          accessToken: '',
          refreshToken: '',
          expiresAt: 0,
          userEmail: '',
          userName: '',
        });
      }
      throw error;
    }

    const tokenData = await response.json();
    const accessToken = typeof tokenData.access_token === 'string' ? tokenData.access_token : '';
    if (!accessToken) {
      throw new Error('Google OAuth không trả về access token hợp lệ.');
    }
    const expiresInSeconds = Number(tokenData.expires_in) || 3600;
    const expiresAt = now() + expiresInSeconds * 1000;
    const refreshToken = typeof tokenData.refresh_token === 'string' && tokenData.refresh_token
      ? tokenData.refresh_token
      : current.refreshToken;

    await persistState({
      ...current,
      accessToken,
      refreshToken,
      expiresAt,
    });
    return accessToken;
  }

  async function signIn() {
    const current = await loadState();
    if (!current.clientId) {
      throw new Error('Chưa cấu hình Google OAuth Client ID.');
    }
    if (activeSignIn) {
      throw new Error('Đang có một phiên đăng nhập Google Drive khác đang chờ xác nhận.');
    }

    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const expectedState = crypto.randomBytes(16).toString('hex');

    const run = new Promise((resolve, reject) => {
      let settled = false;
      let timeoutHandle = null;
      let server = null;

      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (server) {
          try {
            server.close();
            if (typeof server.closeAllConnections === 'function') {
              server.closeAllConnections();
            }
          } catch {
            /* ignore close errors */
          }
        }
        if (err) reject(err);
        else resolve(result);
      };

      const sendHtmlAndFinish = (res, statusCode, htmlOptions, err, result) => {
        const html = renderCallbackHtml(htmlOptions);
        res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
        res.end(html, () => {
          finish(err, result);
        });
      };

      server = http.createServer(async (req, res) => {
        try {
          const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
          if (requestUrl.pathname !== '/oauth2callback') {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
            res.end('Not found');
            return;
          }

          const oauthError = requestUrl.searchParams.get('error');
          if (oauthError) {
            const desc = requestUrl.searchParams.get('error_description') || oauthError;
            sendHtmlAndFinish(res, 400, {
              ok: false,
              title: 'Đăng nhập bị từ chối',
              message: `Google trả về lỗi: ${desc}. Bạn có thể đóng tab này và thử lại trong ứng dụng.`,
            }, new Error(`Đăng nhập Google Drive thất bại: ${desc}`));
            return;
          }

          const returnedState = requestUrl.searchParams.get('state') || '';
          const code = requestUrl.searchParams.get('code') || '';
          if (!code || returnedState !== expectedState) {
            sendHtmlAndFinish(res, 400, {
              ok: false,
              title: 'Xác thực không hợp lệ',
              message: 'Thiếu mã xác thực hoặc state không khớp. Vui lòng thử đăng nhập lại từ CVAT Tools.',
            }, new Error('Xác thực OAuth không hợp lệ (state hoặc code không khớp).'));
            return;
          }

          const address = server.address();
          const redirectUri = `http://127.0.0.1:${address.port}/oauth2callback`;

          const tokenParams = new URLSearchParams({
            code,
            client_id: current.clientId,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code',
            code_verifier: codeVerifier,
          });
          if (current.clientSecret) {
            tokenParams.set('client_secret', current.clientSecret);
          }

          const tokenResponse = await fetchImpl(OAUTH_TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: tokenParams.toString(),
          });
          if (!tokenResponse.ok) {
            const err = await parseErrorResponse(tokenResponse, 'Không thể đổi mã xác thực Google');
            sendHtmlAndFinish(res, 500, {
              ok: false,
              title: 'Không thể hoàn tất đăng nhập',
              message: err.message,
            }, err);
            return;
          }

          const tokenData = await tokenResponse.json();
          const accessToken = typeof tokenData.access_token === 'string' ? tokenData.access_token : '';
          if (!accessToken) {
            const err = new Error('Google OAuth không trả về access token.');
            sendHtmlAndFinish(res, 500, {
              ok: false,
              title: 'Không thể hoàn tất đăng nhập',
              message: err.message,
            }, err);
            return;
          }

          const expiresInSeconds = Number(tokenData.expires_in) || 3600;
          const expiresAt = now() + expiresInSeconds * 1000;
          const refreshToken = typeof tokenData.refresh_token === 'string' && tokenData.refresh_token
            ? tokenData.refresh_token
            : current.refreshToken;

          let userEmail = '';
          let userName = '';
          const aboutResponse = await fetchImpl(DRIVE_ABOUT_URL, {
            method: 'GET',
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          if (aboutResponse.ok) {
            const aboutData = await aboutResponse.json().catch(() => null);
            userEmail = typeof aboutData?.user?.emailAddress === 'string' ? aboutData.user.emailAddress : '';
            userName = typeof aboutData?.user?.displayName === 'string' ? aboutData.user.displayName : '';
          }

          const latest = await loadState();
          await persistState({
            ...latest,
            accessToken,
            refreshToken,
            expiresAt,
            userEmail,
            userName,
          });

          sendHtmlAndFinish(res, 200, {
            ok: true,
            title: 'Đăng nhập Google Drive thành công',
            message: userEmail
              ? `Đã kết nối tài khoản ${userEmail}. Bạn có thể đóng tab này và quay lại CVAT Tools.`
              : 'Đã kết nối Google Drive. Bạn có thể đóng tab này và quay lại CVAT Tools.',
          }, null, formatStatus(state));
        } catch (error) {
          try {
            if (!res.headersSent) {
              sendHtmlAndFinish(res, 500, {
                ok: false,
                title: 'Lỗi đăng nhập Google Drive',
                message: error instanceof Error ? error.message : 'Đã xảy ra lỗi không xác định.',
              }, error);
              return;
            }
          } catch {
            /* ignore response write error */
          }
          finish(error);
        }
      });

      server.on('error', (error) => {
        finish(error);
      });

      server.listen(0, '127.0.0.1', async () => {
        try {
          const address = server.address();
          const redirectUri = `http://127.0.0.1:${address.port}/oauth2callback`;
          const authUrl = new URL(OAUTH_AUTH_URL);
          authUrl.searchParams.set('client_id', current.clientId);
          authUrl.searchParams.set('redirect_uri', redirectUri);
          authUrl.searchParams.set('response_type', 'code');
          authUrl.searchParams.set('scope', DRIVE_SCOPE);
          authUrl.searchParams.set('access_type', 'offline');
          authUrl.searchParams.set('prompt', 'consent');
          authUrl.searchParams.set('code_challenge', codeChallenge);
          authUrl.searchParams.set('code_challenge_method', 'S256');
          authUrl.searchParams.set('state', expectedState);

          timeoutHandle = setTimeout(() => {
            finish(new Error('Hết thời gian chờ đăng nhập Google Drive (3 phút).'));
          }, authTimeoutMs);
          if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref();

          await shell.openExternal(authUrl.toString());
        } catch (error) {
          finish(error);
        }
      });
    });

    activeSignIn = run;
    try {
      return await run;
    } finally {
      activeSignIn = null;
    }
  }

  async function findExistingFileId({ accessToken, filename, folderId }) {
    const escapedName = escapeDriveQueryValue(filename);
    const clauses = [`name = '${escapedName}'`, 'trashed = false'];
    if (folderId) {
      clauses.push(`'${escapeDriveQueryValue(folderId)}' in parents`);
    } else {
      clauses.push("'root' in parents");
    }
    const queryUrl = new URL(DRIVE_FILES_URL);
    queryUrl.searchParams.set('q', clauses.join(' and '));
    queryUrl.searchParams.set('supportsAllDrives', 'true');
    queryUrl.searchParams.set('includeItemsFromAllDrives', 'true');
    queryUrl.searchParams.set('fields', 'files(id,name)');

    const response = await fetchImpl(queryUrl.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw await parseErrorResponse(response, 'Không thể kiểm tra file trùng trên Google Drive');
    }
    const data = await response.json();
    const match = Array.isArray(data?.files) ? data.files.find((item) => item && item.id) : null;
    return match ? String(match.id) : '';
  }

  async function uploadZip({ filename, data, folderUrl, overwrite = false } = {}) {
    const cleanFilename = typeof filename === 'string' ? filename.trim() : '';
    if (!cleanFilename || !/\.zip$/i.test(cleanFilename) || /[\\/]/.test(cleanFilename)) {
      throw new Error('Tên file upload phải hợp lệ và kết thúc bằng .zip.');
    }

    const zipBuffer = toBuffer(data);
    if (!zipBuffer || zipBuffer.length === 0) {
      throw new Error('Dữ liệu file .zip không hợp lệ hoặc trống.');
    }

    const current = await loadState();
    let folderId = '';
    if (typeof folderUrl === 'string' && folderUrl.trim()) {
      folderId = extractDriveFolderId(folderUrl);
      if (!folderId) {
        throw new Error('Link hoặc ID thư mục Google Drive không hợp lệ.');
      }
    } else {
      folderId = current.defaultFolderId || '';
    }

    const accessToken = await ensureAccessToken();
    let existingId = '';
    if (overwrite) {
      existingId = await findExistingFileId({ accessToken, filename: cleanFilename, folderId });
    }

    const isUpdate = Boolean(existingId);
    const metadata = isUpdate
      ? { name: cleanFilename, mimeType: 'application/zip' }
      : {
          name: cleanFilename,
          mimeType: 'application/zip',
          ...(folderId ? { parents: [folderId] } : {}),
        };

    const { contentType, body } = buildMultipartRelatedBody(metadata, zipBuffer);
    const uploadUrl = isUpdate
      ? `${DRIVE_UPLOAD_URL}/${encodeURIComponent(existingId)}?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink`
      : `${DRIVE_UPLOAD_URL}?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink`;

    const response = await fetchImpl(uploadUrl, {
      method: isUpdate ? 'PATCH' : 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': contentType,
      },
      body,
    });
    if (!response.ok) {
      throw await parseErrorResponse(response, 'Không thể tải file lên Google Drive');
    }

    const uploaded = await response.json();
    return {
      id: typeof uploaded?.id === 'string' ? uploaded.id : existingId,
      name: typeof uploaded?.name === 'string' ? uploaded.name : cleanFilename,
      webViewLink: typeof uploaded?.webViewLink === 'string' ? uploaded.webViewLink : '',
      updated: isUpdate,
    };
  }

  return {
    getStatus,
    saveConfig,
    signIn,
    signOut,
    ensureAccessToken,
    uploadZip,
  };
}

function registerGoogleDrive({ ipcMain, app, safeStorage, shell }) {
  let service;
  const get = () => service ||= createGoogleDriveService({
    userDataDir: app.getPath('userData'),
    safeStorage,
    shell,
  });

  ipcMain.handle('gdrive:status', () => get().getStatus());
  ipcMain.handle('gdrive:config:set', (_event, config) => get().saveConfig(config));
  ipcMain.handle('gdrive:auth:start', () => get().signIn());
  ipcMain.handle('gdrive:auth:signout', () => get().signOut());
  ipcMain.handle('gdrive:upload-zip', (_event, payload) => get().uploadZip(payload));
  return get;
}

module.exports = {
  extractDriveFolderId,
  buildMultipartRelatedBody,
  createGoogleDriveService,
  registerGoogleDrive,
};

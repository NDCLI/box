import { describe, expect, it, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const {
  extractDriveFolderId,
  createGoogleDriveService,
} = require('./google-drive.cjs');

const tempDirs: string[] = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cvat-gdrive-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeMockSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const text = buf.toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('corrupt');
      return text.slice(4);
    },
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('extractDriveFolderId', () => {
  it('extracts folder ID from standard and multi-account Google Drive URLs', () => {
    expect(extractDriveFolderId('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrSt')).toBe('1AbCdEfGhIjKlMnOpQrSt');
    expect(extractDriveFolderId('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrSt?usp=sharing')).toBe('1AbCdEfGhIjKlMnOpQrSt');
    expect(extractDriveFolderId('https://drive.google.com/drive/u/0/folders/1AbCdEfGhIjKlMnOpQrSt')).toBe('1AbCdEfGhIjKlMnOpQrSt');
    expect(extractDriveFolderId('https://drive.google.com/drive/u/2/folders/1AbCdEfGhIjKlMnOpQrSt/')).toBe('1AbCdEfGhIjKlMnOpQrSt');
  });

  it('extracts folder ID from ?id= query parameter', () => {
    expect(extractDriveFolderId('https://drive.google.com/open?id=1AbCdEfGhIjKlMnOpQrSt')).toBe('1AbCdEfGhIjKlMnOpQrSt');
    expect(extractDriveFolderId('https://drive.google.com/drive/folders?id=1AbCdEfGhIjKlMnOpQrSt&usp=drive_link')).toBe('1AbCdEfGhIjKlMnOpQrSt');
  });

  it('accepts raw valid folder IDs', () => {
    expect(extractDriveFolderId('1AbCdEfGhIj_KlMn-OpQr')).toBe('1AbCdEfGhIj_KlMn-OpQr');
    expect(extractDriveFolderId('  1234567890  ')).toBe('1234567890');
  });

  it('returns empty string for empty, short, invalid, or non-Drive inputs', () => {
    expect(extractDriveFolderId('')).toBe('');
    expect(extractDriveFolderId('   ')).toBe('');
    expect(extractDriveFolderId(null)).toBe('');
    expect(extractDriveFolderId('short123')).toBe('');
    expect(extractDriveFolderId('invalid id with spaces')).toBe('');
    expect(extractDriveFolderId('https://example.com/drive/folders/1AbCdEfGhIjKlMnOpQrSt')).toBe('');
    expect(extractDriveFolderId('https://drive.google.com/drive/my-drive')).toBe('');
  });
});

describe('createGoogleDriveService', () => {
  it('saves encrypted config, preserves secret when omitted, and never leaks secrets in status', async () => {
    const userDataDir = makeTempDir();
    const safeStorage = makeMockSafeStorage();
    const service = createGoogleDriveService({
      userDataDir,
      safeStorage,
      shell: { openExternal: vi.fn() },
    });

    const initial = await service.getStatus();
    expect(initial).toEqual({
      configured: false,
      connected: false,
      userEmail: '',
      userName: '',
      clientId: '',
      hasClientSecret: false,
      defaultFolderUrl: '',
      defaultFolderId: '',
    });

    const saved = await service.saveConfig({
      clientId: 'my-client-id.apps.googleusercontent.com',
      clientSecret: 'super-secret-value',
      defaultFolderUrl: 'https://drive.google.com/drive/u/0/folders/1FolderIdABCDEF12345?usp=sharing',
    });

    expect(existsSync(join(userDataDir, 'gdrive-auth.bin'))).toBe(true);
    expect(saved).toEqual({
      configured: true,
      connected: false,
      userEmail: '',
      userName: '',
      clientId: 'my-client-id.apps.googleusercontent.com',
      hasClientSecret: true,
      defaultFolderUrl: 'https://drive.google.com/drive/u/0/folders/1FolderIdABCDEF12345?usp=sharing',
      defaultFolderId: '1FolderIdABCDEF12345',
    });
    expect(saved).not.toHaveProperty('clientSecret');
    expect(saved).not.toHaveProperty('accessToken');
    expect(saved).not.toHaveProperty('refreshToken');

    const updated = await service.saveConfig({
      clientId: 'my-client-id.apps.googleusercontent.com',
      clientSecret: '',
      defaultFolderUrl: '1NewFolderIdXYZ98765',
    });
    expect(updated.hasClientSecret).toBe(true);
    expect(updated.defaultFolderId).toBe('1NewFolderIdXYZ98765');

    await expect(service.saveConfig({
      clientId: 'my-client-id.apps.googleusercontent.com',
      defaultFolderUrl: 'https://example.com/not-drive',
    })).rejects.toThrow();
  });

  it('refreshes access token when missing or within 60s of expiry and persists the refreshed token', async () => {
    const userDataDir = makeTempDir();
    const safeStorage = makeMockSafeStorage();
    let currentNow = 1_000_000;

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        const params = new URLSearchParams(String(init?.body || ''));
        expect(params.get('grant_type')).toBe('refresh_token');
        expect(params.get('client_id')).toBe('client-123');
        expect(params.get('client_secret')).toBe('secret-456');
        expect(params.get('refresh_token')).toBe('refresh-abc');
        return jsonResponse({
          access_token: 'fresh-access-token',
          expires_in: 3600,
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // Seed stored credentials expiring in 30 seconds (within 60s refresh window)
    const seedService = createGoogleDriveService({
      userDataDir,
      safeStorage,
      shell: { openExternal: vi.fn() },
      fetchImpl: fetchMock,
      now: () => currentNow,
    });
    await seedService.saveConfig({
      clientId: 'client-123',
      clientSecret: 'secret-456',
    });

    // Simulate an authenticated state persisted on disk with an expiring token
    const fs = require('node:fs');
    fs.writeFileSync(
      join(userDataDir, 'gdrive-auth.bin'),
      safeStorage.encryptString(JSON.stringify({
        clientId: 'client-123',
        clientSecret: 'secret-456',
        defaultFolderUrl: '',
        defaultFolderId: '',
        accessToken: 'stale-token',
        refreshToken: 'refresh-abc',
        expiresAt: currentNow + 30_000,
        userEmail: 'tester@example.com',
        userName: 'Tester',
      })),
    );

    const service = createGoogleDriveService({
      userDataDir,
      safeStorage,
      shell: { openExternal: vi.fn() },
      fetchImpl: fetchMock,
      now: () => currentNow,
    });

    const token1 = await service.ensureAccessToken();
    expect(token1).toBe('fresh-access-token');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Subsequent call well before expiry reuses cached token without calling fetch
    currentNow += 60_000;
    const token2 = await service.ensureAccessToken();
    expect(token2).toBe('fresh-access-token');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A fresh service instance reads the persisted refreshed token
    const reloaded = createGoogleDriveService({
      userDataDir,
      safeStorage,
      shell: { openExternal: vi.fn() },
      fetchImpl: fetchMock,
      now: () => currentNow,
    });
    const token3 = await reloaded.ensureAccessToken();
    expect(token3).toBe('fresh-access-token');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // signOut clears tokens while preserving config
    const afterSignOut = await reloaded.signOut();
    expect(afterSignOut.configured).toBe(true);
    expect(afterSignOut.connected).toBe(false);
    expect(afterSignOut.hasClientSecret).toBe(true);
    expect(afterSignOut.userEmail).toBe('');
  });

  it('completes OAuth2 PKCE sign-in loopback flow and stores user info', async () => {
    const userDataDir = makeTempDir();
    const safeStorage = makeMockSafeStorage();
    const nowValue = 2_000_000;

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        const params = new URLSearchParams(String(init?.body || ''));
        expect(params.get('grant_type')).toBe('authorization_code');
        expect(params.get('code')).toBe('auth-code-xyz');
        expect(params.get('code_verifier')).toBeTruthy();
        return jsonResponse({
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          expires_in: 3600,
        });
      }
      if (url === 'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)') {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer new-access');
        return jsonResponse({
          user: {
            displayName: 'Jane Doe',
            emailAddress: 'jane@example.com',
          },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    let callbackPromise: Promise<string> | null = null;
    const shell = {
      openExternal: vi.fn((authUrlString: string) => {
        const authUrl = new URL(authUrlString);
        expect(authUrl.origin + authUrl.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
        expect(authUrl.searchParams.get('response_type')).toBe('code');
        expect(authUrl.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive');
        expect(authUrl.searchParams.get('access_type')).toBe('offline');
        expect(authUrl.searchParams.get('prompt')).toBe('consent');
        expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
        expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();

        const redirectUri = authUrl.searchParams.get('redirect_uri')!;
        const state = authUrl.searchParams.get('state')!;
        callbackPromise = fetch(`${redirectUri}?code=auth-code-xyz&state=${encodeURIComponent(state)}`)
          .then(async (callbackResponse) => {
            expect(callbackResponse.status).toBe(200);
            return callbackResponse.text();
          });
        return Promise.resolve();
      }),
    };

    const service = createGoogleDriveService({
      userDataDir,
      safeStorage,
      shell,
      fetchImpl: fetchMock,
      now: () => nowValue,
      authTimeoutMs: 10_000,
    });

    await service.saveConfig({ clientId: 'pkce-client-id', clientSecret: 'pkce-secret' });
    const status = await service.signIn();
    const callbackHtml = await callbackPromise!;

    expect(status.connected).toBe(true);
    expect(status.userEmail).toBe('jane@example.com');
    expect(status.userName).toBe('Jane Doe');
    expect(callbackHtml).toContain('jane@example.com');
  });

  it('builds multipart/related upload body with supportsAllDrives=true for create flow', async () => {
    const userDataDir = makeTempDir();
    const safeStorage = makeMockSafeStorage();
    const nowValue = 5_000_000;
    const fs = require('node:fs');
    fs.writeFileSync(
      join(userDataDir, 'gdrive-auth.bin'),
      safeStorage.encryptString(JSON.stringify({
        clientId: 'client-1',
        clientSecret: '',
        defaultFolderUrl: 'https://drive.google.com/drive/folders/1DefaultFolderId999',
        defaultFolderId: '1DefaultFolderId999',
        accessToken: 'valid-token',
        refreshToken: 'refresh-1',
        expiresAt: nowValue + 3_600_000,
        userEmail: 'u@example.com',
        userName: 'User',
      })),
    );

    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: Buffer }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: init?.method || 'GET',
        headers: (init?.headers || {}) as Record<string, string>,
        body: Buffer.isBuffer(init?.body) ? init.body : Buffer.from(String(init?.body || '')),
      });
      return jsonResponse({
        id: 'file-created-1',
        name: 'annotations.zip',
        webViewLink: 'https://drive.google.com/file/d/file-created-1/view',
      });
    });

    const service = createGoogleDriveService({
      userDataDir,
      safeStorage,
      shell: { openExternal: vi.fn() },
      fetchImpl: fetchMock,
      now: () => nowValue,
    });

    const zipBytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const result = await service.uploadZip({
      filename: 'annotations.zip',
      data: zipBytes,
      overwrite: false,
    });

    expect(result).toEqual({
      id: 'file-created-1',
      name: 'annotations.zip',
      webViewLink: 'https://drive.google.com/file/d/file-created-1/view',
      updated: false,
    });

    expect(calls).toHaveLength(1);
    const [uploadCall] = calls;
    expect(uploadCall.method).toBe('POST');
    expect(uploadCall.url).toBe('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink');
    expect(uploadCall.headers.Authorization).toBe('Bearer valid-token');

    const contentType = uploadCall.headers['Content-Type'];
    const boundaryMatch = contentType.match(/^multipart\/related; boundary=(.+)$/);
    expect(boundaryMatch).not.toBeNull();
    const boundary = boundaryMatch![1];

    const bodyText = uploadCall.body.toString('latin1');
    expect(bodyText).toContain(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`);
    expect(bodyText).toContain(JSON.stringify({
      name: 'annotations.zip',
      mimeType: 'application/zip',
      parents: ['1DefaultFolderId999'],
    }));
    expect(bodyText).toContain(`\r\n--${boundary}\r\nContent-Type: application/zip\r\n\r\n`);
    expect(bodyText).toContain(Buffer.from(zipBytes).toString('latin1'));
    expect(bodyText.endsWith(`\r\n--${boundary}--`)).toBe(true);
  });

  it('queries existing file and PATCHes when overwrite=true finds a match, or POSTs when not found', async () => {
    const userDataDir = makeTempDir();
    const safeStorage = makeMockSafeStorage();
    const nowValue = 5_000_000;
    const fs = require('node:fs');
    fs.writeFileSync(
      join(userDataDir, 'gdrive-auth.bin'),
      safeStorage.encryptString(JSON.stringify({
        clientId: 'client-1',
        clientSecret: '',
        defaultFolderUrl: '',
        defaultFolderId: '1DefaultFolderId999',
        accessToken: 'valid-token',
        refreshToken: 'refresh-1',
        expiresAt: nowValue + 3_600_000,
        userEmail: 'u@example.com',
        userName: 'User',
      })),
    );

    let existingFiles: Array<{ id: string; name: string }> = [{ id: 'existing-file-42', name: 'batch.zip' }];
    const requests: Array<{ url: string; method: string; bodyText: string }> = [];

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method || 'GET';
      const bodyText = Buffer.isBuffer(init?.body) ? init.body.toString('utf8') : String(init?.body || '');
      requests.push({ url, method, bodyText });

      if (method === 'GET' && url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
        const parsed = new URL(url);
        expect(parsed.searchParams.get('supportsAllDrives')).toBe('true');
        expect(parsed.searchParams.get('includeItemsFromAllDrives')).toBe('true');
        expect(parsed.searchParams.get('fields')).toBe('files(id,name)');
        expect(parsed.searchParams.get('q')).toContain("name = 'batch.zip'");
        expect(parsed.searchParams.get('q')).toContain("'1OverrideFolderId777' in parents");
        expect(parsed.searchParams.get('q')).toContain('trashed = false');
        return jsonResponse({ files: existingFiles });
      }
      if (method === 'PATCH') {
        return jsonResponse({
          id: 'existing-file-42',
          name: 'batch.zip',
          webViewLink: 'https://drive.google.com/file/d/existing-file-42/view',
        });
      }
      if (method === 'POST') {
        return jsonResponse({
          id: 'brand-new-99',
          name: 'batch.zip',
          webViewLink: 'https://drive.google.com/file/d/brand-new-99/view',
        });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const service = createGoogleDriveService({
      userDataDir,
      safeStorage,
      shell: { openExternal: vi.fn() },
      fetchImpl: fetchMock,
      now: () => nowValue,
    });

    // Case 1: existing file found -> PATCH
    const updatedRes = await service.uploadZip({
      filename: 'batch.zip',
      data: Buffer.from('PK\x03\x04updated'),
      folderUrl: 'https://drive.google.com/drive/folders/1OverrideFolderId777',
      overwrite: true,
    });
    expect(updatedRes).toEqual({
      id: 'existing-file-42',
      name: 'batch.zip',
      webViewLink: 'https://drive.google.com/file/d/existing-file-42/view',
      updated: true,
    });
    expect(requests[1].method).toBe('PATCH');
    expect(requests[1].url).toBe('https://www.googleapis.com/upload/drive/v3/files/existing-file-42?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink');
    expect(requests[1].bodyText).not.toContain('"parents"');

    // Case 2: no existing file found -> POST
    existingFiles = [];
    requests.length = 0;
    const createdRes = await service.uploadZip({
      filename: 'batch.zip',
      data: Buffer.from('PK\x03\x04created'),
      folderUrl: '1OverrideFolderId777',
      overwrite: true,
    });
    expect(createdRes).toEqual({
      id: 'brand-new-99',
      name: 'batch.zip',
      webViewLink: 'https://drive.google.com/file/d/brand-new-99/view',
      updated: false,
    });
    expect(requests[1].method).toBe('POST');
    expect(requests[1].url).toBe('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink');
    expect(requests[1].bodyText).toContain('"parents":["1OverrideFolderId777"]');
  });

  it("scopes overwrite lookup to 'root' in parents when uploading to Drive root (no folderId)", async () => {
    const userDataDir = makeTempDir();
    const safeStorage = makeMockSafeStorage();
    const nowValue = 5_000_000;
    const fs = require('node:fs');
    fs.writeFileSync(
      join(userDataDir, 'gdrive-auth.bin'),
      safeStorage.encryptString(JSON.stringify({
        clientId: 'client-1',
        clientSecret: '',
        defaultFolderUrl: '',
        defaultFolderId: '',
        accessToken: 'valid-token',
        refreshToken: 'refresh-1',
        expiresAt: nowValue + 3_600_000,
        userEmail: 'u@example.com',
        userName: 'User',
      })),
    );

    let capturedQuery = '';
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method || 'GET';
      if (method === 'GET' && url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
        capturedQuery = new URL(url).searchParams.get('q') || '';
        return jsonResponse({ files: [{ id: 'root-file-7', name: 'root-export.zip' }] });
      }
      if (method === 'PATCH') {
        return jsonResponse({
          id: 'root-file-7',
          name: 'root-export.zip',
          webViewLink: 'https://drive.google.com/file/d/root-file-7/view',
        });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const service = createGoogleDriveService({
      userDataDir,
      safeStorage,
      shell: { openExternal: vi.fn() },
      fetchImpl: fetchMock,
      now: () => nowValue,
    });

    const res = await service.uploadZip({
      filename: 'root-export.zip',
      data: Buffer.from('PK\x03\x04root'),
      overwrite: true,
    });

    expect(capturedQuery).toContain("name = 'root-export.zip'");
    expect(capturedQuery).toContain('trashed = false');
    expect(capturedQuery).toContain("'root' in parents");
    expect(res).toEqual({
      id: 'root-file-7',
      name: 'root-export.zip',
      webViewLink: 'https://drive.google.com/file/d/root-file-7/view',
      updated: true,
    });
  });
});

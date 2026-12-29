import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDirectFrameUrl,
  buildViewerFrameUrl,
  createTauriDesktopBridge,
  decodeBase64,
  encodeBase64,
  installTauriBridge,
  parseViewerFrameResponse,
} from './tauri-bridge';
import { loadCvatFrameImage } from './utils/cvatApi';
import { createCvatSource } from './imageview/sources';
import { mountViewer } from './imageview/solid/entry.jsx';
import type { ViewerPayload } from './imageview/metadata';
import type { ViewerSource } from './imageview/types';

afterEach(() => {
  delete window.cvatDesktop;
  delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  delete (window as Window & { __TAURI__?: unknown }).__TAURI__;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('tauri-bridge', () => {
  it('detects Tauri v2 runtime without overwriting an existing Electron cvatDesktop bridge', () => {
    expect(installTauriBridge(window)).toBe(false);
    expect(window.cvatDesktop).toBeUndefined();

    const electronBridge = {
      request: vi.fn(),
      getStoredToken: vi.fn(),
      saveToken: vi.fn(),
      hasDefaultToken: vi.fn(),
    };
    window.cvatDesktop = electronBridge;
    (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
      invoke: vi.fn(),
    };
    expect(installTauriBridge(window)).toBe(false);
    expect(window.cvatDesktop).toBe(electronBridge);

    delete window.cvatDesktop;
    expect(installTauriBridge(window)).toBe(true);
    const installedBridge = window.cvatDesktop as Window['cvatDesktop'];
    expect(installedBridge).toBeDefined();
    expect(typeof installedBridge?.viewerFrameUrl).toBe('function');
  });

  it('maps all desktop methods 1-for-1 to Tauri v2 commands and events', async () => {
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'cvat_request') {
        const req = args?.request as { resource?: string };
        if (req?.resource === 'frame' || req?.resource === 'jobFrame') {
          return {
            status: 200,
            contentType: 'image/png',
            dataBase64: encodeBase64(new Uint8Array([137, 80, 78, 71])),
          };
        }
        return { status: 200, data: { id: 10 } };
      }
      if (cmd === 'viewer_frame') {
        const ct = new TextEncoder().encode('image/jpeg');
        const img = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
        const framed = new Uint8Array(1 + ct.length + img.length);
        framed[0] = ct.length;
        framed.set(ct, 1);
        framed.set(img, 1 + ct.length);
        return framed.buffer;
      }
      if (cmd === 'viewer_open') return { sessionId: 'sess-1' };
      if (cmd === 'app_info') return { version: '1.2.66', executablePath: 'C:/app.exe', lastUpdate: null, autoUpdate: true };
      if (cmd === 'app_update_set_auto') return { autoUpdate: (args as { enabled: boolean }).enabled };
      if (cmd === 'app_update_check') return { available: false };
      if (cmd === 'app_update_install') return { available: false };
      if (cmd === 'viewer_cache') return { bytes: 0, entries: 0, limitGB: 100, tasks: [] };
      if (cmd === 'viewer_preload' || cmd === 'viewer_preload_status') {
        return { state: 'complete', total: 2, completed: 2, failed: 0, message: '' };
      }
      if (cmd === 'cvat_dataset_cache_get') return { cached: true };
      if (cmd === 'cvat_dataset_cache_set') return true;
      if (cmd === 'cvat_token_get') return 'stored-pat';
      if (cmd === 'cvat_token_has_default') return true;
      if (cmd === 'cvat_backup_save') return { path: 'C:/backup.json' };
      if (
        cmd === 'gdrive_status' ||
        cmd === 'gdrive_config_set' ||
        cmd === 'gdrive_auth_start' ||
        cmd === 'gdrive_auth_signout' ||
        cmd === 'gdrive_ensure_valid'
      ) {
        return {
          configured: true,
          connected: true,
          userEmail: 'user@example.com',
          userName: 'User',
          clientId: 'cid',
          hasClientSecret: false,
          defaultFolderUrl: '',
          defaultFolderId: '',
        };
      }
      if (cmd === 'gdrive_upload_zip' || cmd === 'gdrive_upload_zip_file') {
        return { id: 'f1', name: 'export.zip', webViewLink: 'https://drive.google.com/file/d/f1', updated: false };
      }
      if (cmd === 'export_pick_folder') return 'D:/CVAT_Exports';
      if (cmd === 'export_pick_save_zip') return 'D:/CVAT_Exports/bundle.zip';
      if (cmd === 'export_alloc_temp_zip_path') return 'C:/Temp/staging.zip';
      if (cmd === 'export_write_relative_file' || cmd === 'export_save_binary_file') {
        return { path: 'D:/CVAT_Exports/file.bin', bytes: 4 };
      }
      if (cmd === 'export_open_path') return { opened: 'D:/CVAT_Exports' };
      return null;
    });

    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    const unlistenProgress = vi.fn();
    const unlistenAvailable = vi.fn();
    const listen = vi.fn(async (event: string, handler: (e: { payload: unknown }) => void) => {
      listeners.set(event, handler);
      return event === 'app:update:progress' ? unlistenProgress : unlistenAvailable;
    });

    (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
    (window as Window & { __TAURI__?: unknown }).__TAURI__ = { event: { listen } };

    const bridge = createTauriDesktopBridge(window);
    window.cvatDesktop = bridge;

    // 1-4: App info & updater commands
    await expect(bridge.getAppInfo!()).resolves.toMatchObject({ version: '1.2.66' });
    expect(invoke).toHaveBeenCalledWith('app_info');

    await expect(bridge.setAutoUpdate!(false)).resolves.toEqual({ autoUpdate: false });
    expect(invoke).toHaveBeenCalledWith('app_update_set_auto', { enabled: false });

    await bridge.checkForUpdates!();
    expect(invoke).toHaveBeenCalledWith('app_update_check');

    await bridge.installUpdate!();
    expect(invoke).toHaveBeenCalledWith('app_update_install');

    // 5-6: Updater event listeners
    const progressEvents: unknown[] = [];
    const availableEvents: unknown[] = [];
    const offProgress = bridge.onUpdateProgress!((p) => progressEvents.push(p));
    const offAvailable = bridge.onUpdateAvailable!((u) => availableEvents.push(u));
    await Promise.resolve();
    listeners.get('app:update:progress')?.({ payload: { percent: 50, phase: 'download' } });
    listeners.get('app:update:available')?.({ payload: { version: '1.2.67' } });
    expect(progressEvents).toEqual([{ percent: 50, phase: 'download' }]);
    expect(availableEvents).toEqual([{ version: '1.2.67' }]);
    offProgress();
    offAvailable();
    expect(unlistenProgress).toHaveBeenCalledTimes(1);
    expect(unlistenAvailable).toHaveBeenCalledTimes(1);

    // 7: cvat_request JSON & base64 frame decoding (with loadCvatFrameImage integration)
    const jsonRes = await bridge.request({
      resource: 'task',
      serverUrl: 'https://app.cvat.ai',
      token: 'pat',
      taskId: 10,
    });
    expect(jsonRes).toEqual({ status: 200, contentType: undefined, data: { id: 10 } });

    const frameBlob = await loadCvatFrameImage(
      { mode: 'electron', serverUrl: 'https://app.cvat.ai', token: 'pat' },
      10,
      '4',
    );
    expect(frameBlob.type).toBe('image/png');
    expect(new Uint8Array(await frameBlob.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));

    // 8-15: ImageView commands
    await expect(
      bridge.viewerOpen!({
        serverUrl: 'https://app.cvat.ai',
        token: 'pat',
        taskId: 10,
        revision: 'rev1',
        frames: [0, 1],
      }),
    ).resolves.toEqual({ sessionId: 'sess-1' });
    expect(invoke).toHaveBeenCalledWith('viewer_open', {
      request: {
        serverUrl: 'https://app.cvat.ai',
        token: 'pat',
        taskId: 10,
        revision: 'rev1',
        frames: [0, 1],
      },
    });

    const frameData = await bridge.viewerFrame!({
      sessionId: 'sess-1',
      requestId: 'req-1',
      frameId: 0,
      priority: true,
    });
    expect(frameData.contentType).toBe('image/jpeg');
    expect(Array.from(frameData.data)).toEqual([0xff, 0xd8, 0xff, 0xd9]);

    await bridge.viewerCancel!({ sessionId: 'sess-1', requestId: 'req-1' });
    expect(invoke).toHaveBeenCalledWith('viewer_cancel', { request: { sessionId: 'sess-1', requestId: 'req-1' } });

    await bridge.viewerClose!('sess-1');
    expect(invoke).toHaveBeenCalledWith('viewer_close', { sessionId: 'sess-1' });

    await bridge.viewerCache!({ action: 'info' });
    expect(invoke).toHaveBeenCalledWith('viewer_cache', { request: { action: 'info' } });

    await bridge.viewerPreload!('sess-1');
    expect(invoke).toHaveBeenCalledWith('viewer_preload', { sessionId: 'sess-1', options: null });

    await bridge.viewerPreload!('sess-1', { frames: [1, 2] });
    expect(invoke).toHaveBeenCalledWith('viewer_preload', { sessionId: 'sess-1', options: { frames: [1, 2] } });

    await bridge.viewerPreloadStatus!('sess-1');
    expect(invoke).toHaveBeenCalledWith('viewer_preload_status', { sessionId: 'sess-1' });

    await bridge.viewerPrefetchWindow!({
      serverUrl: 'https://app.cvat.ai',
      token: 'pat',
      taskId: 10,
      frameIds: [1, 2, 3],
    });
    expect(invoke).toHaveBeenCalledWith('viewer_prefetch_window', {
      request: { serverUrl: 'https://app.cvat.ai', token: 'pat', taskId: 10, frameIds: [1, 2, 3] },
    });

    // 16-20: Dataset cache & DPAPI token commands
    await expect(bridge.getDatasetCache!('k1')).resolves.toEqual({ cached: true });
    expect(invoke).toHaveBeenCalledWith('cvat_dataset_cache_get', { key: 'k1' });

    await expect(bridge.setDatasetCache!('k1', { a: 1 })).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('cvat_dataset_cache_set', { key: 'k1', data: { a: 1 } });

    await expect(bridge.getStoredToken()).resolves.toBe('stored-pat');
    expect(invoke).toHaveBeenCalledWith('cvat_token_get', { serverUrl: null });

    await bridge.saveToken('new-pat', 'https://app.cvat.ai');
    expect(invoke).toHaveBeenCalledWith('cvat_token_set', {
      token: 'new-pat',
      serverUrl: 'https://app.cvat.ai',
    });

    await expect(bridge.hasDefaultToken()).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('cvat_token_has_default');

    // 21-22: Backups
    await expect(bridge.saveBackup!({ taskId: 10 })).resolves.toEqual({ path: 'C:/backup.json' });
    expect(invoke).toHaveBeenCalledWith('cvat_backup_save', { payload: { taskId: 10 } });

    await bridge.openBackupFolder!();
    expect(invoke).toHaveBeenCalledWith('cvat_backup_open_folder');

    // 23-27 (5 gdrive methods -> total 24 preload methods): Google Drive
    await bridge.gdriveStatus!();
    expect(invoke).toHaveBeenCalledWith('gdrive_status');

    await bridge.gdriveSaveConfig!({ clientId: 'cid', defaultFolderUrl: 'https://drive.google.com/drive/folders/abcdefghij' });
    expect(invoke).toHaveBeenCalledWith('gdrive_config_set', {
      config: { clientId: 'cid', defaultFolderUrl: 'https://drive.google.com/drive/folders/abcdefghij' },
    });

    await bridge.gdriveSignIn!();
    expect(invoke).toHaveBeenCalledWith('gdrive_auth_start');

    await bridge.gdriveSignOut!();
    expect(invoke).toHaveBeenCalledWith('gdrive_auth_signout');

    await bridge.gdriveEnsureValid!();
    expect(invoke).toHaveBeenCalledWith('gdrive_ensure_valid');

    const zipBytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3]);
    await bridge.gdriveUploadZip!({
      filename: 'annotations.zip',
      data: zipBytes,
      folderUrl: 'folder123456',
      overwrite: true,
    });
    expect(invoke).toHaveBeenCalledWith('gdrive_upload_zip', {
      payload: {
        filename: 'annotations.zip',
        bytesBase64: encodeBase64(zipBytes),
        folderUrl: 'folder123456',
        overwrite: true,
      },
    });
    expect(decodeBase64(encodeBase64(zipBytes))).toEqual(zipBytes);

    // Neighbor image exporter commands
    await expect(bridge.exportPickFolder!('D:/Init')).resolves.toBe('D:/CVAT_Exports');
    expect(invoke).toHaveBeenCalledWith('export_pick_folder', { initialDir: 'D:/Init' });

    await expect(bridge.exportPickSaveZip!({ defaultName: 'job_1.zip' })).resolves.toBe('D:/CVAT_Exports/bundle.zip');
    expect(invoke).toHaveBeenCalledWith('export_pick_save_zip', { request: { defaultName: 'job_1.zip' } });

    await bridge.exportWriteRelativeFile!({
      baseDir: 'D:/CVAT_Exports',
      relativePath: 'images/001.jpg',
      data: new Uint8Array([1, 2, 3, 4]),
    });
    expect(invoke).toHaveBeenCalledWith('export_write_relative_file', {
      request: {
        baseDir: 'D:/CVAT_Exports',
        relativePath: 'images/001.jpg',
        dataBase64: encodeBase64(new Uint8Array([1, 2, 3, 4])),
      },
    });

    await bridge.exportSaveBinaryFile!({
      targetPath: 'D:/CVAT_Exports/bundle.zip',
      data: new Uint8Array([1, 2, 3, 4]),
      append: true,
    });
    expect(invoke).toHaveBeenCalledWith('export_save_binary_file', {
      request: {
        targetPath: 'D:/CVAT_Exports/bundle.zip',
        dataBase64: encodeBase64(new Uint8Array([1, 2, 3, 4])),
        append: true,
      },
    });

    await bridge.exportOpenPath!('D:/CVAT_Exports');
    expect(invoke).toHaveBeenCalledWith('export_open_path', { path: 'D:/CVAT_Exports' });

    await bridge.exportOpenExternalUrl!('https://drive.google.com/file/d/f1/view');
    expect(invoke).toHaveBeenCalledWith('export_open_external_url', {
      url: 'https://drive.google.com/file/d/f1/view',
    });

    await expect(bridge.exportAllocTempZipPath!('bundle.zip')).resolves.toBe('C:/Temp/staging.zip');
    expect(invoke).toHaveBeenCalledWith('export_alloc_temp_zip_path', { filename: 'bundle.zip' });

    await bridge.gdriveUploadZipFile!({
      filePath: 'C:/Temp/staging.zip',
      filename: 'bundle.zip',
      folderUrl: 'folder123456',
      overwrite: true,
      deleteSourceAfter: true,
      uploadId: 'up-1',
    });
    expect(invoke).toHaveBeenCalledWith('gdrive_upload_zip_file', {
      payload: {
        filePath: 'C:/Temp/staging.zip',
        filename: 'bundle.zip',
        folderUrl: 'folder123456',
        overwrite: true,
        deleteSourceAfter: true,
        uploadId: 'up-1',
      },
    });
  });

  it('parses binary ArrayBuffer, cancelled 1-byte ArrayBuffer, and JSON base64 viewer_frame responses', () => {
    const ct = new TextEncoder().encode('image/webp');
    const body = new Uint8Array([82, 73, 70, 70]);
    const framed = new Uint8Array(1 + ct.length + body.length);
    framed[0] = ct.length;
    framed.set(ct, 1);
    framed.set(body, 1 + ct.length);

    const parsedBinary = parseViewerFrameResponse(framed.buffer);
    expect(parsedBinary.contentType).toBe('image/webp');
    expect(Array.from(parsedBinary.data)).toEqual([82, 73, 70, 70]);

    // Cancelled 1-byte [0] response from tauri-frames
    expect(() => parseViewerFrameResponse(new Uint8Array([0]).buffer)).toThrowError(/Cancelled/);
    try {
      parseViewerFrameResponse(new Uint8Array([0]).buffer);
    } catch (err) {
      expect((err as DOMException).name).toBe('AbortError');
    }

    // JSON base64 fallback
    const parsedJson = parseViewerFrameResponse({
      contentType: 'image/png',
      dataBase64: encodeBase64(new Uint8Array([1, 2, 3, 4])),
    });
    expect(parsedJson.contentType).toBe('image/png');
    expect(Array.from(parsedJson.data)).toEqual([1, 2, 3, 4]);
  });

  it('formats cvatframe custom protocol URLs for Windows WebView2 and macOS/Linux', () => {
    const winWindow = { navigator: { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } } as unknown as Window;
    const macWindow = { navigator: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' } } as unknown as Window;

    expect(buildViewerFrameUrl('sess/1', 42, true, 'req-9', winWindow)).toBe(
      'http://cvatframe.localhost/session/sess%2F1/42?priority=1&req=req-9',
    );
    expect(buildViewerFrameUrl('sess-1', 7, false, 'req-2', macWindow)).toBe(
      'cvatframe://localhost/session/sess-1/7?priority=0&req=req-2',
    );
    expect(
      buildDirectFrameUrl(
        { serverUrl: 'https://app.cvat.ai', token: 'pat-1', taskId: 12, frameId: '5', jobId: 34 },
        winWindow,
      ),
    ).toBe('http://cvatframe.localhost/direct/12/5?serverUrl=https%3A%2F%2Fapp.cvat.ai&jobId=34&token=pat-1');
  });

  it('exposes getImageUrl in createCvatSource and prefetches 16 forward frames immediately without URL.revokeObjectURL in ViewerPage', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    window.cvatDesktop = {
      viewerOpen: vi.fn().mockResolvedValue({ sessionId: 'tauri-sess' }),
      viewerClose: vi.fn().mockResolvedValue(undefined),
      viewerFrame: vi.fn(),
      viewerFrameUrl: (sessionId, frameId, priority, requestId) =>
        `http://cvatframe.localhost/session/${encodeURIComponent(sessionId)}/${frameId}?priority=${priority ? 1 : 0}&req=${encodeURIComponent(requestId)}`,
      viewerCancel: cancel,
      request: vi.fn(),
      getStoredToken: vi.fn(),
      saveToken: vi.fn(),
      hasDefaultToken: vi.fn(),
    };

    const frames = Array.from({ length: 30 }, (_, idx) => ({
      name: `img_${String(idx).padStart(3, '0')}.jpg`,
      width: 1920,
      height: 1080,
    }));
    const payload: ViewerPayload = {
      task: { id: 99, name: 'HeavyTask', size: 30 },
      meta: { frames },
      labels: [{ id: 1, name: 'car' }],
      annotations: { shapes: [] },
    };

    const source = await createCvatSource(
      { mode: 'electron', serverUrl: 'https://app.cvat.ai', token: 'pat' },
      99,
      undefined,
      payload,
    );
    expect(typeof source.getImageUrl).toBe('function');

    const abortController = new AbortController();
    const url0 = source.getImageUrl!('0', { priority: true, signal: abortController.signal });
    expect(url0).toContain('http://cvatframe.localhost/session/tauri-sess/0?priority=1&req=');
    abortController.abort();
    expect(cancel).toHaveBeenCalledTimes(1);

    // Mount ViewerPage with direct URL source and verify zero createObjectURL / revokeObjectURL calls and 16-frame forward prefetch
    const createObjSpy = vi.spyOn(URL, 'createObjectURL');
    const revokeObjSpy = vi.spyOn(URL, 'revokeObjectURL');
    const requestedUrls: string[] = [];

    class FastMockImage {
      src = '';
      onload: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      decode() {
        requestedUrls.push(this.src);
        return Promise.resolve();
      }
    }
    vi.stubGlobal('Image', FastMockImage);
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });

    const pane = document.createElement('div');
    pane.className = 'imageview-pane';
    const host = document.createElement('div');
    pane.appendChild(host);
    document.body.appendChild(pane);

    const getImageSpy = vi.spyOn(source as ViewerSource, 'getImage');
    const handle = mountViewer(host, source);

    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));

    // Active frame (0) + 16 forward frames = 17 direct URLs requested immediately on microtask without waiting 30ms
    expect(getImageSpy).not.toHaveBeenCalled();
    expect(createObjSpy).not.toHaveBeenCalled();
    expect(requestedUrls.length).toBe(17);
    expect(requestedUrls[0]).toContain('/session/tauri-sess/0?priority=1');
    expect(requestedUrls[16]).toContain('/session/tauri-sess/16?priority=0');

    handle.dispose();
    source.dispose();
    pane.remove();
    expect(revokeObjSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

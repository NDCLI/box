import type {
  GDriveSaveConfigInput,
  GDriveStatus,
  GDriveUploadProgress,
  GDriveUploadResult,
  GDriveUploadZipFileInput,
  GDriveUploadZipInput,
  JobCacheProgress,
} from './utils/cvatApi';

interface TauriInternals {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

interface TauriEventApi {
  listen: <T = unknown>(
    event: string,
    handler: (event: { payload: T }) => void,
  ) => Promise<() => void>;
}

interface TauriGlobal {
  event?: TauriEventApi;
}

export function encodeBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function decodeBase64(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(value as number[]);
  }
  return null;
}

export function parseViewerFrameResponse(raw: unknown): { data: Uint8Array; contentType: string } {
  const binary =
    raw instanceof ArrayBuffer
      ? new Uint8Array(raw)
      : raw instanceof Uint8Array
        ? raw
        : ArrayBuffer.isView(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : null;

  if (binary) {
    if (binary.byteLength === 0) {
      throw new Error('CVAT trả ảnh rỗng.');
    }
    const ctLen = binary[0];
    if (ctLen === 0) {
      throw new DOMException('Cancelled', 'AbortError');
    }
    if (binary.byteLength < 1 + ctLen) {
      throw new Error('Dữ liệu khung hình nhị phân từ Tauri không hợp lệ.');
    }
    const contentType = new TextDecoder().decode(binary.subarray(1, 1 + ctLen)) || 'application/octet-stream';
    const data = binary.subarray(1 + ctLen);
    return { data, contentType };
  }

  if (raw && typeof raw === 'object') {
    const obj = raw as {
      cancelled?: boolean;
      contentType?: string;
      dataBase64?: string;
      data?: unknown;
    };
    if (obj.cancelled) {
      throw new DOMException('Cancelled', 'AbortError');
    }
    const contentType = typeof obj.contentType === 'string' && obj.contentType
      ? obj.contentType
      : 'application/octet-stream';
    if (typeof obj.dataBase64 === 'string') {
      return { data: decodeBase64(obj.dataBase64), contentType };
    }
    const bytes = toUint8Array(obj.data);
    if (bytes) {
      return { data: bytes, contentType };
    }
  }

  throw new Error('Phản hồi viewer_frame từ Tauri không hợp lệ.');
}

function isWindowsPlatform(win: Window): boolean {
  const nav = win.navigator;
  const uaDataPlatform = (nav as Navigator & { userAgentData?: { platform?: string } })?.userAgentData?.platform;
  if (typeof uaDataPlatform === 'string' && uaDataPlatform.length > 0) {
    return /win/i.test(uaDataPlatform);
  }
  const platform = nav?.platform || '';
  if (platform) {
    return /^win/i.test(platform);
  }
  return /windows/i.test(nav?.userAgent || '');
}

export function buildCvatFrameOrigin(win: Window = window): string {
  return isWindowsPlatform(win) ? 'http://cvatframe.localhost' : 'cvatframe://localhost';
}

export function buildViewerFrameUrl(
  sessionId: string,
  frameId: number,
  priority: boolean,
  requestId: string,
  win: Window = window,
): string {
  const origin = buildCvatFrameOrigin(win);
  return `${origin}/session/${encodeURIComponent(sessionId)}/${frameId}?priority=${priority ? 1 : 0}&req=${encodeURIComponent(requestId)}`;
}

export function buildDirectFrameUrl(
  request: { serverUrl: string; token: string; taskId: number; frameId: string | number; jobId?: number },
  win: Window = window,
): string {
  const origin = buildCvatFrameOrigin(win);
  const params = new URLSearchParams();
  params.set('serverUrl', request.serverUrl.trim());
  if (request.jobId != null) {
    params.set('jobId', String(request.jobId));
  }
  const trimmedToken = request.token.trim();
  if (trimmedToken) {
    params.set('token', trimmedToken);
  }
  return `${origin}/direct/${encodeURIComponent(String(request.taskId))}/${encodeURIComponent(String(request.frameId))}?${params.toString()}`;
}

function subscribeTauriEvent<T>(
  win: Window,
  eventName: string,
  callback: (payload: T) => void,
): () => void {
  const listen = (win as Window & { __TAURI__?: TauriGlobal }).__TAURI__?.event?.listen;
  if (typeof listen !== 'function') {
    return () => {};
  }
  let disposed = false;
  let unlistenFn: (() => void) | null = null;
  void listen<T>(eventName, (event) => {
    if (!disposed) {
      callback(event.payload);
    }
  })
    .then((unlisten) => {
      if (disposed) {
        unlisten();
      } else {
        unlistenFn = unlisten;
      }
    })
    .catch(() => {});

  return () => {
    disposed = true;
    if (unlistenFn) {
      const fn = unlistenFn;
      unlistenFn = null;
      fn();
    }
  };
}

export function createTauriDesktopBridge(win: Window = window): NonNullable<Window['cvatDesktop']> {
  const invoke = <T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    const internals = (win as Window & { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== 'function') {
      return Promise.reject(new Error('Tauri runtime is not available.'));
    }
    return args === undefined ? internals.invoke<T>(cmd) : internals.invoke<T>(cmd, args);
  };

  return {
    getAppInfo: () => invoke('app_info'),
    setAutoUpdate: (enabled: boolean) => invoke('app_update_set_auto', { enabled: Boolean(enabled) }),
    checkForUpdates: () => invoke('app_update_check'),
    installUpdate: () => invoke('app_update_install'),
    onUpdateProgress: (callback) => subscribeTauriEvent(win, 'app:update:progress', callback),
    onUpdateAvailable: (callback) => subscribeTauriEvent(win, 'app:update:available', callback),
    request: async (request) => {
      const response = await invoke<{
        status: number;
        contentType?: string;
        data?: unknown;
        dataBase64?: string;
      }>('cvat_request', { request });
      if (response && typeof response === 'object' && typeof response.dataBase64 === 'string') {
        const { dataBase64, ...rest } = response;
        return {
          ...rest,
          data: decodeBase64(dataBase64),
        };
      }
      return {
        status: response.status,
        contentType: response.contentType,
        data: response.data,
      };
    },
    viewerOpen: (request) => invoke<{ sessionId: string }>('viewer_open', { request }),
    viewerFrame: async (request) => {
      const raw = await invoke('viewer_frame', { request });
      return parseViewerFrameResponse(raw);
    },
    viewerFrameUrl: (sessionId: string, frameId: number, priority: boolean, requestId: string) =>
      buildViewerFrameUrl(sessionId, frameId, priority, requestId, win),
    directFrameUrl: (request) => buildDirectFrameUrl(request, win),
    viewerCancel: (request) => invoke<void>('viewer_cancel', { request }),
    viewerClose: (sessionId: string) => invoke<void>('viewer_close', { sessionId }),
    viewerCache: (request) => invoke('viewer_cache', { request }),
    viewerPreload: (
      sessionId: string,
      options?: {
        frames?: number[];
        anchorFrame?: number;
        restart?: boolean;
        lockedJobRange?: { startFrame: number; stopFrame: number };
        clearLockedJobRange?: boolean;
        updatePriorityOnly?: boolean;
      },
    ) => invoke<JobCacheProgress>('viewer_preload', { sessionId, options: options ?? null }),
    viewerPreloadStatus: (sessionId: string) =>
      invoke<JobCacheProgress>('viewer_preload_status', { sessionId }),
    viewerPrefetchWindow: (request) => invoke<void>('viewer_prefetch_window', { request }),
    getDatasetCache: <T = unknown>(key: string) => invoke<T | null>('cvat_dataset_cache_get', { key }),
    setDatasetCache: (key: string, data: unknown) => invoke<boolean>('cvat_dataset_cache_set', { key, data }),
    getStoredToken: (serverUrl?: string) =>
      invoke<string | null>('cvat_token_get', { serverUrl: serverUrl ?? null }),
    saveToken: (token: string, serverUrl?: string) =>
      invoke<void>('cvat_token_set', { token: token ?? null, serverUrl: serverUrl ?? null }),
    hasDefaultToken: () => invoke<boolean>('cvat_token_has_default'),
    saveBackup: (payload: unknown) => invoke<{ path: string }>('cvat_backup_save', { payload }),
    openBackupFolder: () => invoke<void>('cvat_backup_open_folder'),
    gdriveStatus: () => invoke<GDriveStatus>('gdrive_status'),
    gdriveSaveConfig: (config: GDriveSaveConfigInput) =>
      invoke<GDriveStatus>('gdrive_config_set', { config: config ?? null }),
    gdriveSignIn: () => invoke<GDriveStatus>('gdrive_auth_start'),
    gdriveSignOut: () => invoke<GDriveStatus>('gdrive_auth_signout'),
    gdriveEnsureValid: () => invoke<GDriveStatus>('gdrive_ensure_valid'),
    gdriveUploadZip: (payload: GDriveUploadZipInput & { bytes?: Uint8Array | ArrayBuffer }) => {
      const rawBytes = payload.data ?? payload.bytes;
      const u8 = toUint8Array(rawBytes);
      if (!u8) {
        return Promise.reject(new Error('Dữ liệu file .zip không hợp lệ hoặc trống.'));
      }
      const bytesBase64 = encodeBase64(u8);
      return invoke<GDriveUploadResult>('gdrive_upload_zip', {
        payload: {
          filename: payload.filename,
          bytesBase64,
          folderUrl: payload.folderUrl,
          overwrite: payload.overwrite,
        },
      });
    },
    gdriveUploadZipFile: (payload: GDriveUploadZipFileInput) =>
      invoke<GDriveUploadResult>('gdrive_upload_zip_file', {
        payload: {
          filePath: payload.filePath,
          filename: payload.filename,
          folderUrl: payload.folderUrl,
          overwrite: payload.overwrite,
          deleteSourceAfter: payload.deleteSourceAfter,
          uploadId: payload.uploadId,
        },
      }),
    onGDriveUploadProgress: (callback: (progress: GDriveUploadProgress) => void) =>
      subscribeTauriEvent(win, 'gdrive:upload:progress', callback),
    exportPickFolder: (initialDir?: string) =>
      invoke<string | null>('export_pick_folder', { initialDir: initialDir ?? null }),
    exportPickSaveZip: (request?: { defaultName?: string; initialDir?: string }) =>
      invoke<string | null>('export_pick_save_zip', { request: request ?? null }),
    exportWriteRelativeFile: (request: { baseDir: string; relativePath: string; data: Uint8Array }) => {
      const u8 = toUint8Array(request.data);
      if (!u8) {
        return Promise.reject(new Error('Dữ liệu tệp xuất không hợp lệ.'));
      }
      return invoke<{ path: string; bytes: number }>('export_write_relative_file', {
        request: {
          baseDir: request.baseDir,
          relativePath: request.relativePath,
          dataBase64: encodeBase64(u8),
        },
      });
    },
    exportSaveBinaryFile: (request: { targetPath: string; data: Uint8Array; append?: boolean }) => {
      const u8 = toUint8Array(request.data);
      if (!u8) {
        return Promise.reject(new Error('Dữ liệu tệp lưu không hợp lệ.'));
      }
      return invoke<{ path: string; bytes: number }>('export_save_binary_file', {
        request: {
          targetPath: request.targetPath,
          dataBase64: encodeBase64(u8),
          append: Boolean(request.append),
        },
      });
    },
    exportOpenPath: (path: string) =>
      invoke<{ opened: string }>('export_open_path', { path }),
    exportAllocTempZipPath: (filename?: string) =>
      invoke<string>('export_alloc_temp_zip_path', { filename: filename ?? null }),
    exportOpenExternalUrl: (url: string) =>
      invoke<void>('export_open_external_url', { url }),
  };
}

export function installTauriBridge(win: Window | undefined = typeof window !== 'undefined' ? window : undefined): boolean {
  if (!win || win.cvatDesktop) {
    return false;
  }
  if (!('__TAURI_INTERNALS__' in win)) {
    return false;
  }
  win.cvatDesktop = createTauriDesktopBridge(win);
  return true;
}

installTauriBridge();

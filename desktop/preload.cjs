const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cvatDesktop', {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  setAutoUpdate: (enabled) => ipcRenderer.invoke('app:update:set-auto', enabled),
  checkForUpdates: () => ipcRenderer.invoke('app:update:check'),
  installUpdate: () => ipcRenderer.invoke('app:update:install'),
  onUpdateProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('app:update:progress', listener);
    return () => ipcRenderer.removeListener('app:update:progress', listener);
  },
  onUpdateAvailable: (callback) => {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on('app:update:available', listener);
    return () => ipcRenderer.removeListener('app:update:available', listener);
  },
  request: (request) => ipcRenderer.invoke('cvat:request', request),
  viewerOpen: (request) => ipcRenderer.invoke('viewer:open', request),
  viewerFrame: (request) => ipcRenderer.invoke('viewer:frame', request),
  viewerCancel: (request) => ipcRenderer.invoke('viewer:cancel', request),
  viewerClose: (sessionId) => ipcRenderer.invoke('viewer:close', sessionId),
  viewerCache: (request) => ipcRenderer.invoke('viewer:cache', request),
  viewerPreload: (sessionId, options) => ipcRenderer.invoke('viewer:preload', sessionId, options),
  viewerPreloadStatus: (sessionId) => ipcRenderer.invoke('viewer:preload-status', sessionId),
  viewerPrefetchWindow: (request) => ipcRenderer.invoke('viewer:prefetch-window', request),
  getDatasetCache: (key) => ipcRenderer.invoke('cvat:dataset-cache:get', key),
  setDatasetCache: (key, data) => ipcRenderer.invoke('cvat:dataset-cache:set', key, data),
  getStoredToken: (serverUrl) => ipcRenderer.invoke('cvat:token:get', serverUrl),
  saveToken: (token, serverUrl) => ipcRenderer.invoke('cvat:token:set', token, serverUrl),
  hasDefaultToken: () => ipcRenderer.invoke('cvat:token:has-default'),
  saveBackup: (payload) => ipcRenderer.invoke('cvat:backup:save', payload),
  openBackupFolder: () => ipcRenderer.invoke('cvat:backup:open-folder'),
  gdriveStatus: () => ipcRenderer.invoke('gdrive:status'),
  gdriveSaveConfig: (config) => ipcRenderer.invoke('gdrive:config:set', config),
  gdriveSignIn: () => ipcRenderer.invoke('gdrive:auth:start'),
  gdriveSignOut: () => ipcRenderer.invoke('gdrive:auth:signout'),
  gdriveUploadZip: (payload) => ipcRenderer.invoke('gdrive:upload-zip', payload),
});

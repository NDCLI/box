import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, CloudUpload, ExternalLink, Loader2, Settings, X } from 'lucide-react';
import { useLocale } from '../i18n/LocaleProvider';
import type { ViewerPayload } from '../imageview/metadata';
import type { GDriveStatus, GDriveUploadResult } from '../utils/cvatApi';
import { buildCvatAnnotationsZip, buildCvatExportFilename } from '../utils/cvatExport';

interface DriveUploadModalProps {
  isOpen: boolean;
  payload: ViewerPayload | null;
  onClose: () => void;
  onOpenSettings: () => void;
}

export default function DriveUploadModal({
  isOpen,
  payload,
  onClose,
  onOpenSettings,
}: DriveUploadModalProps) {
  const { locale, t } = useLocale();
  const vi = locale === 'vi';

  const [status, setStatus] = useState<GDriveStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [filename, setFilename] = useState('');
  const [folderUrl, setFolderUrl] = useState('');
  const [overwrite, setOverwrite] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<GDriveUploadResult | null>(null);

  useEffect(() => {
    if (!isOpen || !payload) return;
    let active = true;
    setFilename(buildCvatExportFilename(payload));
    setError('');
    setResult(null);
    setLoadingStatus(true);
    void window.cvatDesktop?.gdriveStatus?.()
      .then((nextStatus) => {
        if (!active) return;
        setStatus(nextStatus);
        setFolderUrl(nextStatus.defaultFolderUrl || '');
      })
      .catch((err) => {
        if (!active) return;
        setError(
          err instanceof Error
            ? t(err.message)
            : (vi ? 'Không kiểm tra được trạng thái Google Drive.' : 'Unable to check Google Drive status.'),
        );
      })
      .finally(() => {
        if (active) setLoadingStatus(false);
      });
    return () => {
      active = false;
    };
  }, [isOpen, payload, vi]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !uploading) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, uploading, onClose]);

  if (!isOpen || !payload) return null;

  const isConnected = Boolean(status?.configured && status?.connected);

  const handleUpload = async () => {
    if (!window.cvatDesktop?.gdriveUploadZip) {
      setError(vi ? 'Ứng dụng hiện chưa hỗ trợ tải lên Google Drive.' : 'Google Drive upload is not available.');
      return;
    }
    const trimmedName = filename.trim();
    if (!trimmedName) {
      setError(vi ? 'Vui lòng nhập tên file .zip.' : 'Please enter a .zip filename.');
      return;
    }
    const normalizedFilename = trimmedName.toLowerCase().endsWith('.zip') ? trimmedName : `${trimmedName}.zip`;
    setUploading(true);
    setError('');
    setResult(null);
    try {
      const { bytes } = await buildCvatAnnotationsZip(payload);
      const uploaded = await window.cvatDesktop.gdriveUploadZip({
        filename: normalizedFilename,
        data: bytes,
        folderUrl: folderUrl.trim() || undefined,
        overwrite,
      });
      setFilename(normalizedFilename);
      setResult(uploaded);
    } catch (err) {
      setError(
        err instanceof Error
          ? t(err.message)
          : (vi ? 'Tải lên Google Drive thất bại.' : 'Failed to upload to Google Drive.'),
      );
    } finally {
      setUploading(false);
    }
  };

  return (
    <div
      className="dt-modal-backdrop fixed inset-0 z-[130] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="drive-upload-title"
      onClick={(event) => {
        if (event.target === event.currentTarget && !uploading) onClose();
      }}
    >
      <div className="dt-modal w-full max-w-lg overflow-hidden rounded-xl animate-[modalIn_0.16s_ease-out_both]">
        <div className="flex items-start gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--accent-border)] bg-[var(--accent-subtle)] text-[var(--accent-primary)]">
            <CloudUpload className="h-4.5 w-4.5" />
          </span>
          <div className="min-w-0 flex-1">
            <h3 id="drive-upload-title" className="text-sm font-semibold text-[var(--text-primary)]">
              {vi ? 'Lưu annotation lên Google Drive' : 'Save annotations to Google Drive'}
            </h3>
            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
              {vi
                ? 'Xuất định dạng CVAT for images 1.1 (.zip chỉ gồm annotations.xml, không kèm ảnh).'
                : 'Exports CVAT for images 1.1 (.zip containing annotations.xml only, without images).'}
            </p>
          </div>
          <button
            type="button"
            disabled={uploading}
            onClick={onClose}
            className="dt-icon-btn"
            aria-label={vi ? 'Đóng' : 'Close'}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3.5 px-5 py-4 text-xs">
          {loadingStatus ? (
            <div className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-2.5 text-[var(--text-secondary)]">
              <Loader2 className="h-4 w-4 animate-spin text-[var(--accent-primary)]" />
              <span>{vi ? 'Đang kiểm tra kết nối Google Drive…' : 'Checking Google Drive connection…'}</span>
            </div>
          ) : !isConnected ? (
            <div className="space-y-2.5 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-subtle)] px-3.5 py-3">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warning)]" />
                <div className="space-y-1">
                  <p className="font-semibold text-[var(--text-primary)]">
                    {!status?.configured
                      ? (vi ? 'Chưa cấu hình Google Drive' : 'Google Drive is not configured')
                      : (vi ? 'Chưa đăng nhập Google Drive' : 'Not signed in to Google Drive')}
                  </p>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    {vi
                      ? 'Vào tab Cài đặt để nhập Google OAuth Client ID và đăng nhập trước khi tải lên.'
                      : 'Open the Settings tab to configure your Google OAuth Client ID and sign in before uploading.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenSettings();
                }}
                className="dt-btn dt-btn-primary dt-btn-sm"
              >
                <Settings className="h-3.5 w-3.5" />
                {vi ? 'Mở Cài đặt Google Drive' : 'Open Google Drive Settings'}
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--status-success-border)] bg-[var(--status-success-subtle)] px-3 py-2">
              <div className="min-w-0">
                <p className="text-[11px] text-[var(--text-secondary)]">
                  {vi ? 'Tài khoản Google Drive' : 'Google Drive account'}
                </p>
                <p className="truncate font-semibold text-[var(--text-primary)]">
                  {status?.userName
                    ? `${status.userName}${status.userEmail ? ` (${status.userEmail})` : ''}`
                    : status?.userEmail || (vi ? 'Đã kết nối' : 'Connected')}
                </p>
              </div>
              <span className="rounded-full bg-[var(--status-success)]/15 px-2 py-0.5 text-[10px] font-semibold text-[var(--status-success-text)]">
                {vi ? 'Sẵn sàng' : 'Ready'}
              </span>
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="drive-export-filename" className="block font-semibold text-[var(--text-secondary)]">
              {vi ? 'Tên file (.zip)' : 'Filename (.zip)'}
            </label>
            <input
              id="drive-export-filename"
              type="text"
              disabled={uploading}
              value={filename}
              onChange={(event) => setFilename(event.target.value)}
              className="dt-input dt-input-sm dt-mono w-full"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="drive-export-folder" className="block font-semibold text-[var(--text-secondary)]">
              {vi ? 'Thư mục Google Drive (link hoặc Folder ID)' : 'Google Drive folder (URL or Folder ID)'}
            </label>
            <input
              id="drive-export-folder"
              type="text"
              disabled={uploading}
              value={folderUrl}
              onChange={(event) => setFolderUrl(event.target.value)}
              placeholder={vi ? 'Để trống để lưu vào My Drive hoặc thư mục mặc định' : 'Leave empty to use default folder or My Drive'}
              className="dt-input dt-input-sm dt-mono w-full"
            />
          </div>

          <label className="flex cursor-pointer items-center gap-2 select-none text-xs text-[var(--text-primary)]">
            <input
              type="checkbox"
              disabled={uploading}
              checked={overwrite}
              onChange={(event) => setOverwrite(event.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--accent-primary)]"
            />
            <span>{vi ? 'Ghi đè nếu trùng tên' : 'Overwrite if file exists'}</span>
          </label>

          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-[var(--status-danger-border)] bg-[var(--status-danger-subtle)] px-3 py-2 text-[var(--status-danger-text)]">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {result && (
            <div role="status" className="space-y-1.5 rounded-lg border border-[var(--status-success-border)] bg-[var(--status-success-subtle)] px-3 py-2.5">
              <div className="flex items-center gap-2 font-semibold text-[var(--status-success-text)]">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>
                  {result.updated
                    ? (vi ? `Đã ghi đè file "${result.name}" trên Google Drive.` : `Updated "${result.name}" on Google Drive.`)
                    : (vi ? `Đã tải lên "${result.name}" lên Google Drive.` : `Uploaded "${result.name}" to Google Drive.`)}
                </span>
              </div>
              {result.webViewLink && (
                <a
                  href={result.webViewLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(event) => {
                    const open = window.cvatDesktop?.exportOpenExternalUrl;
                    if (!open) return;
                    event.preventDefault();
                    void open(result.webViewLink).catch(() => {});
                  }}
                  className="inline-flex items-center gap-1 font-medium text-[var(--accent-text)] underline hover:opacity-80"
                >
                  <span>{vi ? 'Mở file trên Google Drive' : 'Open on Google Drive'}</span>
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-5 py-3">
          <button
            type="button"
            disabled={uploading}
            onClick={onClose}
            className="dt-btn dt-btn-secondary"
          >
            {vi ? 'Đóng' : 'Close'}
          </button>
          <button
            type="button"
            disabled={uploading || loadingStatus || !isConnected}
            onClick={() => void handleUpload()}
            className="dt-btn dt-btn-primary"
          >
            {uploading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <CloudUpload className="h-3.5 w-3.5" />
            )}
            {uploading
              ? (vi ? 'Đang tải lên…' : 'Uploading…')
              : (vi ? 'Tải lên Drive' : 'Upload to Drive')}
          </button>
        </div>
      </div>
    </div>
  );
}

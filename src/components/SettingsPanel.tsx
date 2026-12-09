import { useEffect, useState } from 'react';
import { Download, Globe, Info, Keyboard, Monitor, Moon, Palette, RotateCcw, Sun } from 'lucide-react';
import { useLocale } from '../i18n/LocaleProvider';
import { useTheme, type ThemePreference } from '../theme/ThemeProvider';
import {
  formatShortcutKey,
  loadImageViewShortcuts,
  normalizeShortcutKey,
  resetImageViewShortcuts,
  saveImageViewShortcuts,
  type ImageViewShortcutAction,
  type ImageViewShortcuts,
} from '../imageview/shortcuts';
import ImageViewCacheSettings from './ImageViewCacheSettings';
import StatusPill from './ui/StatusPill';

const AUTO_UPDATE_STORAGE_KEY = 'cvat-tools-auto-update';

export default function SettingsPanel() {
  const { locale, setLocale } = useLocale();
  const { theme, setTheme } = useTheme();
  const vi = locale === 'vi';
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState('');
  const [updateProgress, setUpdateProgress] = useState<{
    percent: number;
    phase: 'download' | 'prepare' | 'restart';
  } | null>(null);
  const [info, setInfo] = useState<Awaited<ReturnType<NonNullable<NonNullable<Window['cvatDesktop']>['getAppInfo']>>> | null>(null);
  const [autoUpdate, setAutoUpdate] = useState<boolean>(() => {
    try {
      return localStorage.getItem(AUTO_UPDATE_STORAGE_KEY) !== 'false';
    } catch {
      return true;
    }
  });
  const [shortcuts, setShortcuts] = useState<ImageViewShortcuts>(() => loadImageViewShortcuts());
  const [listeningAction, setListeningAction] = useState<ImageViewShortcutAction | null>(null);

  useEffect(() => {
    if (!listeningAction) return;
    const ignoredKeys = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Tab']);
    let pendingChordFirstKey = '';
    const commitCapturedKey = (nextKey: string) => {
      const updated = saveImageViewShortcuts({ ...shortcuts, [listeningAction]: nextKey });
      setShortcuts(updated);
      setListeningAction(null);
    };
    const readNormalizedEventKey = (event: KeyboardEvent) => {
      const rawKey = event.code === 'Space' || event.key === ' ' ? ' ' : event.key;
      const baseKey = normalizeShortcutKey(rawKey, '');
      if (!baseKey) return '';
      if (event.ctrlKey || event.metaKey) {
        if (event.altKey || event.shiftKey) return '';
        return normalizeShortcutKey(`ctrl+${baseKey}`, '');
      }
      if (event.altKey) return '';
      return event.shiftKey ? normalizeShortcutKey(`shift+${baseKey}`, '') : baseKey;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (ignoredKeys.has(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        pendingChordFirstKey = '';
        setListeningAction(null);
        return;
      }
      const key = readNormalizedEventKey(event);
      if (!key) return;
      if (listeningAction === 'toggleAllBoxes' && !key.startsWith('shift+') && !key.startsWith('ctrl+')) {
        if (!pendingChordFirstKey) {
          pendingChordFirstKey = key;
          return;
        }
        if (key !== pendingChordFirstKey) {
          const chord = normalizeShortcutKey(`${pendingChordFirstKey}+${key}`, shortcuts[listeningAction]);
          pendingChordFirstKey = '';
          commitCapturedKey(chord);
        }
        return;
      }
      pendingChordFirstKey = '';
      commitCapturedKey(normalizeShortcutKey(key, shortcuts[listeningAction]));
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (listeningAction !== 'toggleAllBoxes' || !pendingChordFirstKey) return;
      const key = readNormalizedEventKey(event);
      if (key === pendingChordFirstKey) {
        const single = normalizeShortcutKey(pendingChordFirstKey, shortcuts[listeningAction]);
        pendingChordFirstKey = '';
        commitCapturedKey(single);
      }
    };
    const onBlur = () => {
      pendingChordFirstKey = '';
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [listeningAction, shortcuts]);

  useEffect(() => {
    void window.cvatDesktop?.getAppInfo?.().then((data) => {
      setInfo(data);
      setAutoUpdate(data.autoUpdate !== false);
    }).catch(() => {});
    const unsubscribe = window.cvatDesktop?.onUpdateProgress?.((progress) => {
      setUpdateProgress(progress);
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  const toggleAutoUpdate = async () => {
    const next = !autoUpdate;
    setAutoUpdate(next);
    setInfo((prev) => (prev ? { ...prev, autoUpdate: next } : prev));
    if (window.cvatDesktop?.setAutoUpdate) {
      try {
        const res = await window.cvatDesktop.setAutoUpdate(next);
        if (typeof res?.autoUpdate === 'boolean') {
          setAutoUpdate(res.autoUpdate);
          setInfo((prev) => (prev ? { ...prev, autoUpdate: res.autoUpdate } : prev));
        }
      } catch {
        setAutoUpdate(!next);
        setInfo((prev) => (prev ? { ...prev, autoUpdate: !next } : prev));
      }
    } else {
      try {
        localStorage.setItem(AUTO_UPDATE_STORAGE_KEY, String(next));
      } catch {
        /* Ignore storage errors in restricted environments. */
      }
    }
  };

  const check = async () => {
    setChecking(true);
    setMessage('');
    setUpdateProgress(null);
    try {
      const result = await window.cvatDesktop?.checkForUpdates?.();
      const updating = Boolean((result as { updating?: boolean } | undefined)?.updating);
      if (result?.available || updating) {
        setMessage(
          result?.message ||
            (vi
              ? 'Đang tải và cài đặt bản cập nhật, ứng dụng sẽ tự khởi động lại…'
              : 'Downloading and installing update, the app will restart…'),
        );
      } else {
        setMessage(
          result?.message ||
            (vi
              ? 'Hãy mở bản Portable Windows để kiểm tra cập nhật.'
              : 'Open the Windows Portable app to check for updates.'),
        );
      }
    } catch (error) {
      setUpdateProgress(null);
      setMessage(
        error instanceof Error
          ? error.message
          : (vi ? 'Không kiểm tra được cập nhật.' : 'Unable to check for updates.'),
      );
    } finally {
      setChecking(false);
    }
  };

  const progressLabel = updateProgress
    ? updateProgress.phase === 'download'
      ? (vi ? `Đang tải bản cập nhật (${updateProgress.percent}%)…` : `Downloading update (${updateProgress.percent}%)…`)
      : updateProgress.phase === 'prepare'
        ? (vi ? 'Đang xác minh và chuẩn bị cài đặt…' : 'Verifying and preparing update…')
        : (vi ? 'Đang khởi động lại ứng dụng…' : 'Restarting application…')
    : null;

  const themeOptions: { id: ThemePreference; label: string; icon: typeof Moon }[] = [
    { id: 'dark', label: vi ? 'Tối (Dark)' : 'Dark', icon: Moon },
    { id: 'light', label: vi ? 'Sáng (Light)' : 'Light', icon: Sun },
    { id: 'system', label: vi ? 'Theo hệ thống' : 'System', icon: Monitor },
  ];

  return (
    <section className="mx-auto flex w-full max-w-4xl flex-col gap-3">
      <div>
        <span className="dt-mono text-[10px] font-semibold uppercase tracking-widest text-[var(--accent-text)]">
          SYSTEM / PREFERENCES
        </span>
        <h2 className="mt-0.5 text-lg font-bold text-[var(--text-primary)]">
          {vi ? 'Cài đặt' : 'Settings'}
        </h2>
      </div>

      {/* Appearance & Language */}
      <div className="dt-panel overflow-hidden">
        <div className="dt-panel-header bg-[var(--bg-surface-elevated)]">
          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
            <Palette className="h-4 w-4 text-[var(--accent-primary)]" />
            <span>{vi ? 'Giao diện & Ngôn ngữ' : 'Appearance & Language'}</span>
          </div>
        </div>

        <div className="grid gap-4 p-4 sm:grid-cols-2">
          <div className="space-y-2">
            <span className="block text-xs font-semibold text-[var(--text-secondary)]">
              {vi ? 'Chủ đề màu (Theme)' : 'Color theme'}
            </span>
            <div className="inline-grid w-full grid-cols-3 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-1">
              {themeOptions.map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTheme(id)}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                    theme === id
                      ? 'bg-[var(--accent-primary)] text-white'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <label htmlFor="app-language" className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
              <Globe className="h-3.5 w-3.5" />
              <span>{vi ? 'Ngôn ngữ' : 'Language'}</span>
            </label>
            <select
              id="app-language"
              value={locale}
              onChange={(event) => setLocale(event.target.value as 'en' | 'vi')}
              className="dt-select w-full"
            >
              <option value="en">English</option>
              <option value="vi">Tiếng Việt</option>
            </select>
          </div>
        </div>
      </div>

      {/* ImageView Disk Cache */}
      <ImageViewCacheSettings />

      {/* ImageView Shortcuts */}
      <div className="dt-panel overflow-hidden">
        <div className="dt-panel-header bg-[var(--bg-surface-elevated)]">
          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
            <Keyboard className="h-4 w-4 text-[var(--accent-primary)]" />
            <span>{vi ? 'Phím tắt ImageView' : 'ImageView Shortcuts'}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setListeningAction(null);
              setShortcuts(resetImageViewShortcuts());
            }}
            className="dt-btn dt-btn-secondary dt-btn-sm"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {vi ? 'Mặc định' : 'Reset defaults'}
          </button>
        </div>

        <div className="space-y-4 p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-2.5">
            <div className="space-y-0.5">
              <p className="font-semibold text-[var(--text-primary)]">
                {vi ? 'Dùng phím Space để vẽ box' : 'Use Space key to draw box'}
              </p>
              <p className="text-[11px] text-[var(--text-secondary)]">
                {vi
                  ? 'Cho phép nhấn Space để bắt đầu vẽ box (khi đang vẽ vẫn giữ Space để kéo ảnh).'
                  : 'Allow pressing Space to start drawing a box (holding Space while drawing still pans).'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={shortcuts.spaceToDraw}
              aria-label={vi ? 'Dùng phím Space để vẽ box' : 'Use Space key to draw box'}
              onClick={() => {
                setShortcuts(
                  saveImageViewShortcuts({ ...shortcuts, spaceToDraw: !shortcuts.spaceToDraw }),
                );
              }}
              className={`inline-flex min-w-[58px] items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                shortcuts.spaceToDraw
                  ? 'bg-[var(--accent-primary)] text-white'
                  : 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {shortcuts.spaceToDraw ? (vi ? 'Bật' : 'On') : (vi ? 'Tắt' : 'Off')}
            </button>
          </div>

          <div className="space-y-2">
            <span className="block text-xs font-semibold text-[var(--text-secondary)]">
              {vi ? 'Cài đặt phím tắt' : 'Shortcut bindings'}
            </span>
            <div className="grid gap-2.5 sm:grid-cols-2">
              {(
                [
                  { action: 'drawBox', label: vi ? 'Vẽ box' : 'Draw box' },
                  { action: 'deleteBox', label: vi ? 'Xóa box' : 'Delete box' },
                  { action: 'hideBox', label: vi ? 'Ẩn box lẻ' : 'Hide box' },
                  { action: 'toggleAllBoxes', label: vi ? 'Ẩn/hiện tất cả box' : 'Toggle all boxes' },
                  { action: 'prevImage', label: vi ? 'Ảnh trước' : 'Previous image' },
                  { action: 'nextImage', label: vi ? 'Ảnh sau' : 'Next image' },
                  { action: 'toggleFrameSort', label: vi ? 'Sắp xếp theo Frame' : 'Sort by Frame' },
                  { action: 'copyConsecutive', label: vi ? 'Copy liên tiếp' : 'Copy consecutive' },
                  { action: 'rememberBox', label: vi ? 'Ghi nhớ box' : 'Remember box' },
                ] as const
              ).map(({ action, label }) => {
                const isListening = listeningAction === action;
                return (
                  <div
                    key={action}
                    className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-2"
                  >
                    <span className="font-medium text-[var(--text-primary)]">{label}</span>
                    <button
                      type="button"
                      data-shortcut-action={action}
                      aria-label={
                        isListening
                          ? `${label}: ${vi ? 'Nhấn phím mới… (Esc để hủy)' : 'Press new key… (Esc to cancel)'}`
                          : `${label}: ${formatShortcutKey(shortcuts[action])}`
                      }
                      onClick={() => setListeningAction(isListening ? null : action)}
                      className={`dt-mono rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                        isListening
                          ? 'bg-[var(--accent-primary)] text-white'
                          : 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
                      }`}
                    >
                      {isListening
                        ? (vi ? 'Nhấn phím mới… (Esc để hủy)' : 'Press new key… (Esc to cancel)')
                        : formatShortcutKey(shortcuts[action])}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          <p className="border-t border-[var(--border-subtle)] pt-2.5 text-[11px] text-[var(--text-secondary)]">
            {vi
              ? 'Ctrl+Z Hoàn tác · Ctrl+Y Làm lại · Ctrl+V Dán · Ctrl+A Chọn tất cả · Esc Hủy'
              : 'Ctrl+Z Undo · Ctrl+Y Redo · Ctrl+V Paste · Ctrl+A Select all · Esc Cancel'}
          </p>
        </div>
      </div>

      {/* App Info & Updates */}
      <div className="dt-panel overflow-hidden">
        <div className="dt-panel-header bg-[var(--bg-surface-elevated)]">
          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
            <Info className="h-4 w-4 text-[var(--accent-primary)]" />
            <span>{vi ? 'Thông tin ứng dụng & Cập nhật' : 'Application Info & Updates'}</span>
          </div>
          <StatusPill tone="accent">
            <span className="dt-mono">v{info?.version || '—'}</span>
          </StatusPill>
        </div>

        <div className="space-y-4 p-4 text-xs">
          <div className="space-y-1.5">
            <p className="font-semibold text-[var(--text-primary)]">
              {vi ? 'Phiên bản đang chạy' : 'Running version'}:{' '}
              <span className="dt-mono text-[var(--accent-text)]">{info?.version || '—'}</span>
            </p>
            {info && (
              <p className="dt-mono break-all text-[11px] text-[var(--text-muted)]">
                {info.executablePath}
              </p>
            )}
            {info?.lastUpdate && (
              <p className="text-xs text-[var(--text-secondary)]">
                {vi ? 'Cập nhật gần nhất' : 'Last update'}:{' '}
                <span className="dt-mono">{info.lastUpdate.fromVersion} → {info.lastUpdate.toVersion}</span> ·{' '}
                {info.lastUpdate.state === 'success'
                  ? (vi ? 'Thành công' : 'Success')
                  : info.lastUpdate.state === 'failed'
                    ? (vi ? 'Thất bại' : 'Failed')
                    : (vi ? 'Chưa hoàn tất' : 'Not completed')}{' '}
                — {info.lastUpdate.message}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-2.5">
            <div className="space-y-0.5">
              <p className="font-semibold text-[var(--text-primary)]">
                {vi ? 'Tự động cập nhật khi mở app' : 'Auto-update on startup'}
              </p>
              <p className="text-[11px] text-[var(--text-secondary)]">
                {vi
                  ? 'Tự động kiểm tra và cài đặt bản cập nhật mới sau khi khởi động.'
                  : 'Automatically check for and install updates after startup.'}
              </p>
            </div>
            <button
              type="button"
              aria-pressed={autoUpdate}
              aria-label={vi ? 'Tự động cập nhật khi mở app' : 'Auto-update on startup'}
              onClick={() => void toggleAutoUpdate()}
              className={`inline-flex min-w-[82px] items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                autoUpdate
                  ? 'bg-[var(--accent-primary)] text-white'
                  : 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {autoUpdate ? (vi ? 'Đang bật' : 'On') : (vi ? 'Đang tắt' : 'Off')}
            </button>
          </div>

          <div className="flex flex-col gap-2.5 border-t border-[var(--border-subtle)] pt-3">
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={checking}
                onClick={() => void check()}
                className="dt-btn dt-btn-primary"
              >
                <Download className="h-3.5 w-3.5" />
                {checking
                  ? (vi ? 'Đang kiểm tra cập nhật…' : 'Checking for updates…')
                  : (vi ? 'Kiểm tra cập nhật' : 'Check for updates')}
              </button>
              {message && (
                <p role="status" className="text-xs text-[var(--text-secondary)]">
                  {message}
                </p>
              )}
            </div>
            {updateProgress && progressLabel && (
              <div className="space-y-1.5" aria-live="polite">
                <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                  <span>{progressLabel}</span>
                  <span className="dt-mono">{Math.min(100, Math.max(0, updateProgress.percent))}%</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-elevated)]">
                  <div
                    className="h-full rounded-full bg-[var(--accent-primary)] transition-all duration-200"
                    style={{ width: `${Math.min(100, Math.max(0, updateProgress.percent))}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

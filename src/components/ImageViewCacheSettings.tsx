import { useEffect, useState } from 'react';
import { HardDrive, Save, Trash2 } from 'lucide-react';
import { useLocale } from '../i18n/LocaleProvider';

interface CachedTaskSummary {
  taskId: number | null;
  taskName: string;
  bytes: number;
  entries: number;
}

interface CacheInfoState {
  bytes: number;
  entries: number;
  limitGB: number;
  tasks?: CachedTaskSummary[];
}

function formatCacheSize(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  if (gb >= 0.1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / 1024 ** 2;
  return `${mb.toFixed(1)} MB`;
}

export default function ImageViewCacheSettings() {
  const { locale, t } = useLocale();
  const vi = locale === 'vi';
  const [info, setInfo] = useState<CacheInfoState | null>(null);
  const [limit, setLimit] = useState('100');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const cache = window.cvatDesktop?.viewerCache;

  useEffect(() => {
    let active = true;
    void cache?.({ action: 'info' })
      .then((value) => {
        if (active) {
          setInfo(value);
          setLimit(String(value.limitGB));
        }
      })
      .catch((error) => {
        if (active) setMessage(error.message);
      });
    return () => { active = false; };
  }, [cache]);

  useEffect(() => {
    if (!message || busy) return;
    const timer = setTimeout(() => setMessage(''), 4000);
    return () => clearTimeout(timer);
  }, [message, busy]);

  if (!cache) return null;

  const run = async (action: 'clear' | 'clear-task' | 'configure', taskId?: number | null) => {
    setBusy(true);
    setMessage('');
    try {
      setInfo(await cache({ action, limitGB: Number(limit), ...(action === 'clear-task' ? { taskId } : {}) }));
      setMessage(vi ? 'Đã cập nhật cache.' : 'Cache updated.');
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      setMessage(raw);
    } finally {
      setBusy(false);
    }
  };

  const usedGB = info ? info.bytes / 1024 ** 3 : 0;
  const usagePct = info && info.limitGB > 0 ? Math.min(100, Math.round((usedGB / info.limitGB) * 100)) : 0;
  const cachedTasks = info?.tasks ?? [];

  return (
    <div className="dt-panel overflow-hidden">
      <div className="dt-panel-header bg-[var(--bg-surface-elevated)]">
        <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
          <HardDrive className="h-4 w-4 text-[var(--status-info)]" />
          <h3>{vi ? 'Bộ nhớ đệm ImageView' : 'ImageView cache'}</h3>
        </div>
        <span className="dt-mono text-xs text-[var(--text-secondary)]">
          {info ? `${usedGB.toFixed(2)} / ${info.limitGB} GB · ${info.entries} ${vi ? 'ảnh' : 'images'}` : '…'}
        </span>
      </div>

      <div className="space-y-3 p-4 text-xs">
        <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)]">
          <div
            className="h-full rounded-full bg-[var(--accent-primary)] transition-all duration-200"
            style={{ width: `${usagePct}%` }}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <label className="flex items-center gap-2 font-medium text-[var(--text-secondary)]">
            <span>{vi ? 'Giới hạn (GB)' : 'Limit (GB)'}</span>
            <input
              aria-label="ImageView cache GB"
              type="number"
              min="0.1"
              max="150"
              step="0.1"
              value={limit}
              onChange={(event) => setLimit(event.target.value)}
              className="dt-input dt-input-sm dt-mono w-24"
            />
          </label>
          <button
            type="button"
            disabled={busy}
            onClick={() => void run('configure')}
            className="dt-btn dt-btn-secondary dt-btn-sm"
          >
            <Save className="h-3.5 w-3.5" />
            {vi ? 'Lưu giới hạn' : 'Save limit'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void run('clear')}
            className="dt-btn dt-btn-danger dt-btn-sm"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {vi ? 'Xóa tất cả cache' : 'Clear all cache'}
          </button>
        </div>

        {cachedTasks.length > 0 && (
          <div className="space-y-1.5 pt-1" data-testid="imageview-cache-tasks">
            <span className="block text-[11px] font-semibold text-[var(--text-secondary)]">
              {vi ? 'Cache theo Task' : 'Cache by Task'}
            </span>
            <div className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)]">
              {cachedTasks.map((item) => {
                const label = item.taskId != null
                  ? (item.taskName ? `Task #${item.taskId} — ${item.taskName}` : `Task #${item.taskId}`)
                  : (vi ? 'Cache cũ (chưa gắn Task)' : 'Legacy cache (untagged)');
                return (
                  <div
                    key={item.taskId ?? 'untagged'}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-semibold text-[var(--text-primary)]" title={label}>
                        {label}
                      </p>
                      <p className="dt-mono text-[11px] text-[var(--text-secondary)]">
                        {formatCacheSize(item.bytes)} · {item.entries} {vi ? 'ảnh' : 'images'}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void run('clear-task', item.taskId)}
                      aria-label={vi ? `Xóa cache ${label}` : `Clear cache ${label}`}
                      className="dt-btn dt-btn-secondary dt-btn-sm text-[var(--status-danger)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      {vi ? 'Xóa' : 'Clear'}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {message && (
          <p role="status" className="text-xs text-[var(--text-secondary)]">
            {t(message)}
          </p>
        )}
      </div>
    </div>
  );
}

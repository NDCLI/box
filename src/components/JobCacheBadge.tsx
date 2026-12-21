import { memo, useEffect, useRef, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import type { CVATDataset } from '../types';
import type { CvatFrameSource } from '../hooks/useFrameImage';
import { useJobImageCache } from '../hooks/useJobImageCache';
import type { JobCacheProgress } from '../utils/cvatApi';
import { useLocale } from '../i18n/LocaleProvider';
import StatusPill from './ui/StatusPill';

interface JobCacheBadgeViewProps {
  jobImageCache: JobCacheProgress;
  onRetryCache?: () => void;
}

export function JobCacheBadgeView({ jobImageCache, onRetryCache }: JobCacheBadgeViewProps) {
  const { locale } = useLocale();
  const vi = locale === 'vi';
  const [cachePopoverOpen, setCachePopoverOpen] = useState(false);
  const cacheRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!cachePopoverOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (cacheRef.current && !cacheRef.current.contains(event.target as Node)) {
        setCachePopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [cachePopoverOpen]);

  const cacheTone = jobImageCache.state === 'complete'
    ? (jobImageCache.failed > 0 ? 'warning' : 'success')
    : jobImageCache.state === 'error'
      ? 'warning'
      : jobImageCache.state === 'running'
        ? (jobImageCache.failed > 0 ? 'warning' : 'info')
        : 'neutral';

  return (
    <div ref={cacheRef} className="relative">
      <button
        type="button"
        onClick={() => setCachePopoverOpen(open => !open)}
        className="cursor-pointer bg-transparent p-0 border-0"
        title={jobImageCache.message || (vi ? 'Nhấn để xem chi tiết / thử lại cache' : 'Click for cache details / retry')}
      >
        <StatusPill
          tone={cacheTone}
          dot
          pulse={jobImageCache.state === 'running'}
        >
          <span data-testid="job-image-cache" data-state={jobImageCache.state} role="status" className="dt-mono">
            {jobImageCache.state === 'complete'
              ? '✓ Cache'
              : jobImageCache.state === 'error'
                ? (vi ? 'Lỗi cache' : 'Cache error')
                : jobImageCache.state === 'stopped'
                  ? (vi ? 'Cache đã dừng' : 'Cache stopped')
                  : (vi ? 'Lưu cache' : 'Caching')}{' '}
            {jobImageCache.completed}/{jobImageCache.total}
            {jobImageCache.failed > 0 && jobImageCache.state !== 'error'
              ? ` (${vi ? 'lỗi' : 'err'} ${jobImageCache.failed})`
              : ''}
          </span>
        </StatusPill>
      </button>

      {cachePopoverOpen && (
        <div
          role="dialog"
          aria-label={vi ? 'Chi tiết cache ảnh' : 'Image cache details'}
          className="absolute right-0 top-full z-40 mt-2 w-80 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-3 text-left text-xs shadow-xl"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[var(--text-primary)]">
              {vi ? 'Trạng thái cache ảnh' : 'Image cache status'}
            </span>
            <button
              type="button"
              onClick={() => setCachePopoverOpen(false)}
              className="rounded p-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              aria-label={vi ? 'Đóng' : 'Close'}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="mt-2 space-y-1 text-[var(--text-secondary)] dt-mono">
            <div>
              {vi ? 'Tiến độ' : 'Progress'}: <strong className="text-[var(--text-primary)]">{jobImageCache.completed}/{jobImageCache.total}</strong>
            </div>
            <div>
              {vi ? 'Frame lỗi' : 'Failed frames'}: <strong className={jobImageCache.failed > 0 ? 'text-amber-400' : 'text-[var(--text-primary)]'}>{jobImageCache.failed}</strong>
            </div>
          </div>
          {jobImageCache.message && (
            <p className="mt-2 max-h-24 overflow-y-auto break-words rounded-lg border border-amber-500/30 bg-amber-500/10 p-2 text-[11px] text-amber-200">
              {jobImageCache.message}
            </p>
          )}
          {onRetryCache && (
            <button
              type="button"
              onClick={() => {
                setCachePopoverOpen(false);
                onRetryCache();
              }}
              className="dt-btn dt-btn-secondary dt-btn-sm mt-2.5 w-full justify-center"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {vi ? 'Thử lại cache' : 'Retry cache'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface JobCacheBadgeProps {
  dataset: CVATDataset | null;
  source: CvatFrameSource | null;
}

const JobCacheBadge = memo(function JobCacheBadge({ dataset, source }: JobCacheBadgeProps) {
  const { progress, retry } = useJobImageCache(dataset, source);
  if (!progress) return null;
  return <JobCacheBadgeView jobImageCache={progress} onRetryCache={source ? retry : undefined} />;
});

export default JobCacheBadge;

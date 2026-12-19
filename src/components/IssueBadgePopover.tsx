import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, AlertCircle, MessageSquare, Loader2, MapPin, Hash, Layers } from 'lucide-react';
import type { DuplicateGroupIssueSummary, MatchedIssueItem } from '../types';
import { formatIssueTimestamp } from '../utils/issueMatching';

interface IssueBadgePopoverProps {
  summary: DuplicateGroupIssueSummary | undefined;
  loading?: boolean;
  loadingCommentIds?: Set<number>;
  onRequestComments?: (issueIds: number[]) => void;
  vi: boolean;
  compact?: boolean;
}

function matchTypeLabel(matchType: MatchedIssueItem['matchType'], vi: boolean): string {
  if (matchType === 'box_id') return vi ? 'Khớp ID box' : 'Box ID match';
  if (matchType === 'position') return vi ? 'Khớp ghim [x, y]' : 'Pin match';
  return vi ? 'Cùng frame' : 'Same frame';
}

function MatchTypeIcon({ matchType }: { matchType: MatchedIssueItem['matchType'] }) {
  if (matchType === 'box_id') return <Hash className="h-2.5 w-2.5" />;
  if (matchType === 'position') return <MapPin className="h-2.5 w-2.5" />;
  return <Layers className="h-2.5 w-2.5" />;
}

export default function IssueBadgePopover({
  summary,
  loading = false,
  loadingCommentIds,
  onRequestComments,
  vi,
  compact = false,
}: IssueBadgePopoverProps) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number; placement: 'top' | 'bottom' }>({
    top: 0,
    left: 0,
    placement: 'bottom',
  });

  const hasIssues = Boolean(summary && summary.totalCount > 0);

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const popoverWidth = 310;
    const spaceBelow = window.innerHeight - rect.bottom;
    const placement: 'top' | 'bottom' = spaceBelow < 260 && rect.top > 240 ? 'top' : 'bottom';
    const left = Math.max(8, Math.min(window.innerWidth - popoverWidth - 8, rect.right - popoverWidth));
    const top = placement === 'bottom' ? rect.bottom + 6 : rect.top - 6;
    setCoords({ top, left, placement });
  };

  const requestMissingComments = () => {
    if (!summary || !onRequestComments) return;
    const missing = [...summary.directIssues, ...summary.frameIssues]
      .filter((item) => !item.issue.commentsLoaded)
      .map((item) => item.issue.id);
    if (missing.length > 0) onRequestComments(missing);
  };

  const openPopover = () => {
    if (!hasIssues) return;
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    updatePosition();
    setOpen(true);
    requestMissingComments();
  };

  const scheduleClose = () => {
    if (pinned) return;
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      setOpen(false);
    }, 150);
  };

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setPinned(false);
      setOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPinned(false);
        setOpen(false);
      }
    };
    const handleScrollOrResize = () => updatePosition();
    window.addEventListener('mousedown', handleOutsideClick);
    window.addEventListener('keydown', handleEscape);
    window.addEventListener('scroll', handleScrollOrResize, true);
    window.addEventListener('resize', handleScrollOrResize);
    return () => {
      window.removeEventListener('mousedown', handleOutsideClick);
      window.removeEventListener('keydown', handleEscape);
      window.removeEventListener('scroll', handleScrollOrResize, true);
      window.removeEventListener('resize', handleScrollOrResize);
    };
  }, [open]);

  if (loading) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
        <Loader2 className="h-2.5 w-2.5 animate-spin" />
        {compact ? '…' : (vi ? 'Đang tải' : 'Loading')}
      </span>
    );
  }

  if (!summary || summary.status === 'none') {
    return (
      <span
        className={`inline-flex items-center whitespace-nowrap rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] text-[var(--text-muted)] ${
          compact ? 'px-1.5 py-0.5 text-[9px] font-medium' : 'px-2 py-0.5 text-[10px] font-medium'
        }`}
        title={vi ? 'Chưa có issue nào khớp với cặp box này' : 'No issue matches this box pair'}
      >
        {compact ? (vi ? 'Trống' : 'None') : (vi ? 'Chưa đánh dấu' : 'Unmarked')}
      </span>
    );
  }

  const isOpen = summary.status === 'open';
  const isFrameOnly = summary.matchScope === 'frame';
  const relevantCount = isFrameOnly
    ? (isOpen ? summary.openFrameCount : summary.resolvedFrameCount)
    : (isOpen ? summary.openDirectCount : summary.resolvedDirectCount);

  const badgeTone = isOpen
    ? isFrameOnly
      ? 'border-dashed border-[var(--status-warning-border)] bg-[var(--status-warning-subtle)] text-[var(--status-warning-text)]'
      : 'border-[var(--status-warning-border)] bg-[var(--status-warning-subtle)] text-[var(--status-warning-text)]'
    : isFrameOnly
      ? 'border-dashed border-[var(--status-success-border)] bg-[var(--status-success-subtle)] text-[var(--status-success-text)]'
      : 'border-[var(--status-success-border)] bg-[var(--status-success-subtle)] text-[var(--status-success-text)]';

  const labelText = isFrameOnly
    ? (vi ? 'Cùng frame' : 'Same frame')
    : isOpen
      ? (vi ? 'Open' : 'Open')
      : (vi ? 'Resolved' : 'Resolved');

  const renderIssueEntry = (item: MatchedIssueItem) => {
    const { issue, matchType } = item;
    const isLoadingComments = loadingCommentIds?.has(issue.id) ?? false;
    const timeLabel = formatIssueTimestamp(issue.updatedDate || issue.createdDate, vi ? 'vi' : 'en');
    return (
      <div
        key={issue.id}
        className="space-y-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 text-[11px]"
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5">
            <span
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                issue.resolved
                  ? 'bg-[var(--status-success-subtle)] text-[var(--status-success-text)]'
                  : 'bg-[var(--status-warning-subtle)] text-[var(--status-warning-text)]'
              }`}
            >
              {issue.resolved ? <CheckCircle2 className="h-2.5 w-2.5" /> : <AlertCircle className="h-2.5 w-2.5" />}
              {issue.resolved ? 'Resolved' : 'Open'}
            </span>
            <span className="dt-mono text-[10px] text-[var(--text-muted)]">#{issue.id}</span>
          </div>
          <span className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-1.5 py-0.5 text-[9px] font-medium text-[var(--text-secondary)]">
            <MatchTypeIcon matchType={matchType} />
            {matchTypeLabel(matchType, vi)}
          </span>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-[var(--text-secondary)]">
          <span>
            {vi ? 'Reviewer:' : 'Reviewer:'}{' '}
            <strong className="font-semibold text-[var(--text-primary)]">{issue.owner || '—'}</strong>
          </span>
          {timeLabel && <span className="dt-mono text-[var(--text-muted)]">{timeLabel}</span>}
        </div>

        {isLoadingComments ? (
          <div className="flex items-center gap-1.5 pt-0.5 text-[10px] text-[var(--text-muted)]">
            <Loader2 className="h-3 w-3 animate-spin" />
            {vi ? 'Đang tải comment…' : 'Loading comments…'}
          </div>
        ) : issue.comments.length > 0 ? (
          <div className="space-y-1 pt-0.5">
            {issue.comments.map((comment, idx) => (
              <div key={comment.id ?? idx} className="rounded bg-[var(--bg-surface-elevated)] px-2 py-1 text-[11px] text-[var(--text-primary)]">
                {comment.owner && comment.owner !== issue.owner && (
                  <span className="mr-1 font-semibold text-[var(--text-secondary)]">{comment.owner}:</span>
                )}
                <span className="whitespace-pre-wrap break-words">{comment.message}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-[10px] italic text-[var(--text-muted)]">
            {vi ? 'Không có nội dung comment.' : 'No comment text.'}
          </div>
        )}
      </div>
    );
  };

  return (
    <span className="relative inline-flex">
      <button
        ref={triggerRef}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          if (pinned) {
            setPinned(false);
            setOpen(false);
          } else {
            setPinned(true);
            openPopover();
          }
        }}
        onMouseEnter={openPopover}
        onMouseLeave={scheduleClose}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border font-semibold transition-opacity hover:opacity-90 ${badgeTone} ${
          compact ? 'px-1.5 py-0.5 text-[9px]' : 'px-2 py-0.5 text-[10px]'
        }`}
      >
        {isOpen ? (
          <AlertCircle className={compact ? 'h-2.5 w-2.5 shrink-0' : 'h-3 w-3 shrink-0'} />
        ) : (
          <CheckCircle2 className={compact ? 'h-2.5 w-2.5 shrink-0' : 'h-3 w-3 shrink-0'} />
        )}
        <span>{labelText}</span>
        {relevantCount > 1 && <span className="dt-mono opacity-80">({relevantCount})</span>}
      </button>

      {open && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label={vi ? 'Chi tiết issue' : 'Issue details'}
          onClick={(e) => e.stopPropagation()}
          onMouseEnter={() => {
            if (closeTimerRef.current) {
              clearTimeout(closeTimerRef.current);
              closeTimerRef.current = null;
            }
          }}
          onMouseLeave={scheduleClose}
          style={{
            position: 'fixed',
            top: coords.top,
            left: coords.left,
            width: 310,
            transform: coords.placement === 'top' ? 'translateY(-100%)' : undefined,
          }}
          className="z-[150] max-h-[340px] overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface-elevated)] p-2.5 text-left shadow-[var(--shadow-popover)]"
        >
          <div className="mb-2 flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-primary)]">
              <MessageSquare className="h-3.5 w-3.5 text-[var(--accent-text)]" />
              {vi ? `Issue liên quan (${summary.totalCount})` : `Related issues (${summary.totalCount})`}
            </span>
            {pinned && (
              <button
                type="button"
                onClick={() => { setPinned(false); setOpen(false); }}
                className="text-[10px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                {vi ? 'Đóng' : 'Close'}
              </button>
            )}
          </div>

          <div className="space-y-2">
            {summary.directIssues.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  {vi ? `Khớp cặp box (${summary.directIssues.length})` : `Matched box pair (${summary.directIssues.length})`}
                </div>
                {summary.directIssues.map(renderIssueEntry)}
              </div>
            )}

            {summary.frameIssues.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  {summary.directIssues.length > 0
                    ? (vi ? `Issue khác trên cùng frame (${summary.frameIssues.length})` : `Other issues on same frame (${summary.frameIssues.length})`)
                    : (vi ? `Issue trên cùng frame (${summary.frameIssues.length})` : `Issues on same frame (${summary.frameIssues.length})`)}
                </div>
                {summary.frameIssues.map(renderIssueEntry)}
              </div>
            )}
          </div>
        </div>
      )}
    </span>
  );
}

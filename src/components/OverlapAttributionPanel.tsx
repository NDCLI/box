import { startTransition, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Download,
  RefreshCw,
  Search,
  Users,
} from 'lucide-react';
import type { CVATDataset } from '../types';
import {
  enrichServerEvents,
  fetchCvatEventsWithDiagnostics,
  formatServerLogCsv,
  type BoxDiffItem,
  type CvatEventRecord,
  type CvatEventsDiagnostics,
  type ServerLogEntry,
} from '../utils/overlapAttribution';
import {
  listCvatJobs,
  listCvatTasks,
  loadCvatJobDataset,
  type CvatConnection,
  type CvatJobSummary,
  type CvatTaskSummary,
} from '../utils/cvatApi';

interface OverlapAttributionPanelProps {
  currentDataset?: CVATDataset | null;
  cvatConnection?: CvatConnection | null;
  onOpenInImageView?: (item: BoxDiffItem) => void;
}

const SCOPE_LABELS: Record<string, string> = {
  'add:annotations': 'Thêm annotation',
  'create:annotations': 'Tạo annotation',
  'update:annotations': 'Sửa annotation',
  'delete:annotations': 'Xóa annotation',
  'save:annotations': 'Lưu annotation',
  'create:shape': 'Vẽ box',
  'create:shapes': 'Vẽ box',
  'update:shape': 'Sửa box',
  'update:shapes': 'Sửa box',
  'delete:shape': 'Xóa box',
  'delete:shapes': 'Xóa box',
  'create:tracks': 'Tạo track',
  'update:tracks': 'Sửa track',
  'delete:tracks': 'Xóa track',
  'create:tags': 'Gắn tag',
  'update:tags': 'Sửa tag',
  'delete:tags': 'Xóa tag',
  'save:job': 'Lưu job',
  'change:frame': 'Chuyển frame',
  'load:job': 'Mở job',
  'update:assignee': 'Đổi assignee',
  'update:stage': 'Đổi stage',
  'update:state': 'Đổi trạng thái',
};

function scopeBadgeClass(scope?: string): string {
  const s = (scope ?? '').toLowerCase();
  if (s.includes('delete')) return 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/30';
  if (s.includes('update') || s.includes('save')) return 'bg-amber-500/15 text-amber-600 dark:text-amber-300 border-amber-500/30';
  if (s.includes('add') || s.includes('create') || s.includes('draw')) return 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border-emerald-500/30';
  return 'bg-slate-500/15 text-slate-600 dark:text-slate-300 border-slate-500/30';
}

function formatDateTime(value?: string): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString('vi-VN', {
    hour12: false,
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function payloadSummary(ev: ServerLogEntry): string {
  if (!ev.payload) return '';
  const hasShapeIds = Boolean(ev.shapeIds && ev.shapeIds.length > 0);
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(ev.payload)) {
    if (v === null || v === undefined || v === '') continue;
    if (k === 'frame' || k === 'id' || k === 'shape_id' || k === 'label') continue;
    if (hasShapeIds && (k === 'shapes' || k === 'tracks' || k === 'tags' || k === 'ids' || k === 'shape_ids' || k === 'obj_ids')) continue;
    if (k === 'request' && typeof v === 'object' && v !== null && 'id' in v) {
      const reqId = String((v as { id?: unknown }).id ?? '');
      if (reqId) pairs.push(`req: ${reqId.slice(0, 8)}`);
      continue;
    }
    const text = typeof v === 'object' ? JSON.stringify(v) : String(v);
    pairs.push(`${k}: ${text.length > 40 ? `${text.slice(0, 40)}…` : text}`);
    if (pairs.length >= 3) break;
  }
  return pairs.join(' • ');
}

const INITIAL_VISIBLE_ROWS = 100;
const LOAD_MORE_STEP = 100;

export function OverlapAttributionPanel({
  currentDataset,
  cvatConnection,
  onOpenInImageView,
}: OverlapAttributionPanelProps) {
  const [rawEvents, setRawEvents] = useState<CvatEventRecord[]>([]);
  const [extraJobDatasets, setExtraJobDatasets] = useState<Record<number, CVATDataset>>({});
  const [tasks, setTasks] = useState<CvatTaskSummary[]>([]);
  const [jobs, setJobs] = useState<CvatJobSummary[]>([]);
  const [showJobs, setShowJobs] = useState(false);
  const [diagnostics, setDiagnostics] = useState<CvatEventsDiagnostics | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [pollSeconds, setPollSeconds] = useState(0);
  const [onlyAnnotations, setOnlyAnnotations] = useState(false);
  const [filterUser, setFilterUser] = useState<string>('all');
  const [frameStartInput, setFrameStartInput] = useState('');
  const [frameEndInput, setFrameEndInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_ROWS);
  const [errorMsg, setErrorMsg] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingShapes, setLoadingShapes] = useState(false);
  const [taskIdInput, setTaskIdInput] = useState(
    currentDataset?.cvatContext?.taskId ? String(currentDataset.cvatContext.taskId) : ''
  );
  const [jobIdInput, setJobIdInput] = useState(
    currentDataset?.cvatContext?.jobId ? String(currentDataset.cvatContext.jobId) : ''
  );

  const fetchingRef = useRef(false);
  const autoLoadedRef = useRef(false);
  const syncedDatasetKeyRef = useRef<string>('');

  // Sync Task/Job inputs ONLY when a new dataset is opened (never overwrite when user clears Job ID)
  useEffect(() => {
    const ctx = currentDataset?.cvatContext;
    if (!ctx) return;
    const key = `${ctx.taskId ?? ''}:${ctx.jobId ?? ''}`;
    if (syncedDatasetKeyRef.current === key) return;
    syncedDatasetKeyRef.current = key;
    if (ctx.taskId) setTaskIdInput(String(ctx.taskId));
    setJobIdInput(ctx.jobId ? String(ctx.jobId) : '');
  }, [currentDataset]);

  // Load Task list for dropdown when connected to CVAT
  useEffect(() => {
    if (!cvatConnection) return;
    let cancelled = false;
    void listCvatTasks(cvatConnection)
      .then((list) => {
        if (!cancelled) setTasks(list);
      })
      .catch(() => {
        // Silent fallback: user can still type Task ID manually
      });
    return () => {
      cancelled = true;
    };
  }, [cvatConnection]);

  // Load Job list for the selected Task ID so user can pick from dropdown
  useEffect(() => {
    if (!cvatConnection) return;
    const tid = Number(taskIdInput);
    if (!Number.isInteger(tid) || tid < 1) {
      setJobs([]);
      return;
    }
    let cancelled = false;
    void listCvatJobs(cvatConnection, tid)
      .then((list) => {
        if (!cancelled) setJobs(list);
      })
      .catch(() => {
        // Silent fallback
      });
    return () => {
      cancelled = true;
    };
  }, [cvatConnection, taskIdInput]);

  const fetchServerLogs = useCallback(async () => {
    if (fetchingRef.current) return;
    setErrorMsg('');
    if (!cvatConnection) {
      setErrorMsg('Chưa có kết nối CVAT. Hãy mở Task/Job từ server trước.');
      return;
    }
    const taskId = Number(taskIdInput) || currentDataset?.cvatContext?.taskId || undefined;
    const jobId = Number(jobIdInput) || undefined;
    if (!taskId && !jobId) {
      setErrorMsg('Vui lòng nhập Task ID hoặc Job ID để đọc log server.');
      return;
    }

    fetchingRef.current = true;
    setLoading(true);
    try {
      const errors: string[] = [];
      const [loadedJobs, eventsResult] = await Promise.all([
        taskId
          ? listCvatJobs(cvatConnection, taskId).catch((err) => {
              errors.push(err instanceof Error ? err.message : 'Không tải được danh sách job.');
              return [] as CvatJobSummary[];
            })
          : Promise.resolve([] as CvatJobSummary[]),
        fetchCvatEventsWithDiagnostics(cvatConnection, { taskId, jobId }).catch((err) => {
          errors.push(err instanceof Error ? err.message : 'Không thể đọc /api/events.');
          return null;
        }),
      ]);

      startTransition(() => {
        setJobs(loadedJobs);
        if (eventsResult) {
          setRawEvents(eventsResult.events);
          setDiagnostics(eventsResult.diagnostics);
          setVisibleCount(INITIAL_VISIBLE_ROWS);
        }
        if (errors.length > 0) setErrorMsg(errors.join(' '));
        setLastUpdated(new Date().toLocaleTimeString('vi-VN', { hour12: false }));
      });

      if (eventsResult) {
        // Resolve fresh annotations for up to 5 recent jobs whose shapeIds aren't matched in currentDataset
        const resolvedTaskId = taskId ?? currentDataset?.cvatContext?.taskId;
        if (resolvedTaskId && eventsResult.events.length > 0) {
          const initialEnriched = enrichServerEvents(eventsResult.events, currentDataset);
          const missingJobIds = Array.from(
            new Set(
              initialEnriched
                .filter((ev) => ev.shapeIds && ev.shapeIds.length > 0 && !ev.matchedBox && ev.jobId)
                .map((ev) => ev.jobId!)
            )
          ).slice(0, 5);

          if (missingJobIds.length > 0) {
            setLoadingShapes(true);
            try {
              const fetchedEntries = await Promise.all(
                missingJobIds.map(async (jid) => {
                  try {
                    const ds = await loadCvatJobDataset(cvatConnection, resolvedTaskId, jid);
                    return [jid, ds] as const;
                  } catch {
                    return null;
                  }
                })
              );
              const nextMap: Record<number, CVATDataset> = {};
              for (const entry of fetchedEntries) {
                if (entry) nextMap[entry[0]] = entry[1];
              }
              if (Object.keys(nextMap).length > 0) {
                startTransition(() => {
                  setExtraJobDatasets((prev) => ({ ...prev, ...nextMap }));
                });
              }
            } finally {
              setLoadingShapes(false);
            }
          }
        }
      }
    } finally {
      fetchingRef.current = false;
      setLoading(false);
    }
  }, [cvatConnection, taskIdInput, jobIdInput, currentDataset]);

  // Auto-load server log once when opened with an active CVAT connection
  useEffect(() => {
    if (autoLoadedRef.current) return;
    const taskId = Number(taskIdInput) || currentDataset?.cvatContext?.taskId;
    const jobId = Number(jobIdInput) || currentDataset?.cvatContext?.jobId;
    if (cvatConnection && (taskId || jobId)) {
      autoLoadedRef.current = true;
      void fetchServerLogs();
    }
  }, [cvatConnection, taskIdInput, jobIdInput, currentDataset, fetchServerLogs]);

  // Optional auto-refresh
  useEffect(() => {
    if (pollSeconds <= 0 || !cvatConnection) return;
    const timer = window.setInterval(() => {
      void fetchServerLogs();
    }, pollSeconds * 1000);
    return () => window.clearInterval(timer);
  }, [pollSeconds, cvatConnection, fetchServerLogs]);

  const extraDatasetsList = useMemo(() => Object.values(extraJobDatasets), [extraJobDatasets]);
  const entries = useMemo(
    () => enrichServerEvents(rawEvents, currentDataset, extraDatasetsList),
    [rawEvents, currentDataset, extraDatasetsList]
  );

  const userCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const ev of entries) {
      if (onlyAnnotations && !ev.isAnnotation) continue;
      const u = ev.user?.trim() || 'Không xác định';
      map.set(u, (map.get(u) ?? 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }, [entries, onlyAnnotations]);

  const filteredEntries = useMemo(() => {
    const q = deferredSearchQuery.trim().toLowerCase();
    const startRaw = frameStartInput.trim();
    const endRaw = frameEndInput.trim();
    const hasStart = startRaw !== '' && Number.isFinite(Number(startRaw));
    const hasEnd = endRaw !== '' && Number.isFinite(Number(endRaw));
    const startFrame = hasStart ? Number(startRaw) : -Infinity;
    const endFrame = hasEnd ? Number(endRaw) : Infinity;

    return entries.filter((ev) => {
      if (onlyAnnotations && !ev.isAnnotation) return false;
      if (filterUser !== 'all') {
        const u = ev.user?.trim() || 'Không xác định';
        if (u !== filterUser) return false;
      }
      if (hasStart || hasEnd) {
        if (typeof ev.frame !== 'number' || ev.frame < startFrame || ev.frame > endFrame) {
          return false;
        }
      }
      if (q) {
        const baseHay = `${ev.scope ?? ''} ${ev.user ?? ''} ${ev.frame ?? ''} ${ev.shapeId ?? ''} ${ev.label ?? ''} ${ev.jobId ?? ''} ${ev.taskId ?? ''}`.toLowerCase();
        if (!baseHay.includes(q)) {
          const payloadHay = ev.payload ? JSON.stringify(ev.payload).toLowerCase() : '';
          if (!payloadHay.includes(q)) return false;
        }
      }
      return true;
    });
  }, [entries, onlyAnnotations, filterUser, frameStartInput, frameEndInput, deferredSearchQuery]);

  const visibleEntries = useMemo(
    () => filteredEntries.slice(0, visibleCount),
    [filteredEntries, visibleCount]
  );
  const remainingCount = Math.max(0, filteredEntries.length - visibleEntries.length);

  const handleOpenEvent = (ev: ServerLogEntry) => {
    if (!onOpenInImageView || (ev.frame === undefined && !ev.matchedBox)) return;
    const ids = ev.shapeIds && ev.shapeIds.length > 0
      ? ev.shapeIds
      : ev.shapeId !== undefined
        ? [ev.shapeId]
        : [];
    onOpenInImageView({
      id: ev.key,
      type: 'modified',
      frameId: ev.matchedFrameId ?? String(ev.frame ?? ''),
      frameName: ev.matchedFrameName ?? `Frame ${ev.frame ?? ''}`,
      frameNumber: ev.frame ?? null,
      label: ev.label ?? '',
      afterBox: ev.matchedBox,
      extraBoxes: ev.matchedBoxes,
      extraBoxIds: ids,
      iou: 0,
      suspectedUser: ev.user,
      confidence: ids.length > 0 ? 'high' : 'medium',
      matchedEvents: [ev],
      reason: ev.scope ?? '',
    });
  };

  const handleExportCsv = () => {
    if (filteredEntries.length === 0) return;
    const csv = formatServerLogCsv(filteredEntries);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cvat-server-log-task-${taskIdInput || 'export'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Activity className="h-5 w-5 text-indigo-500" />
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Log hoạt động CVAT Server
          </h2>
          <span className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-xs font-medium text-indigo-600 dark:text-indigo-300">
            Beta
          </span>
          {pollSeconds > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
              Auto {pollSeconds}s
            </span>
          )}
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Đọc trực tiếp từ /api/events &amp; /api/jobs (không cần lưu mốc)
        </p>
      </div>

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-700 dark:bg-slate-800/50">
        <div className="flex items-center gap-1">
          <input
            type="number"
            list="overlap-task-list"
            placeholder="Task ID"
            title="Chọn Task từ danh sách hoặc nhập tay Task ID"
            value={taskIdInput}
            onChange={(e) => {
              setTaskIdInput(e.target.value);
              setJobIdInput('');
            }}
            className="w-28 rounded-md border border-slate-300 bg-white px-2 py-1.5 dark:border-slate-600 dark:bg-slate-900"
          />
          <datalist id="overlap-task-list">
            {tasks.map((t) => (
              <option key={t.id} value={t.id}>
                {`#${t.id} — ${t.name}`}
              </option>
            ))}
          </datalist>
        </div>
        <div className="flex items-center gap-1">
          <input
            type="number"
            list="overlap-job-list"
            placeholder="Cả Task (Job ID)"
            title="Để trống để đọc log cả Task, hoặc chọn/nhập Job ID"
            value={jobIdInput}
            onChange={(e) => setJobIdInput(e.target.value)}
            className="w-36 rounded-md border border-slate-300 bg-white px-2 py-1.5 dark:border-slate-600 dark:bg-slate-900"
          />
          <datalist id="overlap-job-list">
            {jobs.map((j) => (
              <option key={j.id} value={j.id}>
                {`Job #${j.id} (${j.start_frame ?? '?'}–${j.stop_frame ?? '?'})${j.assignee?.username ? ` • ${j.assignee.username}` : ''}`}
              </option>
            ))}
          </datalist>
          {jobIdInput && (
            <button
              type="button"
              onClick={() => setJobIdInput('')}
              title="Xóa Job ID để đọc log cả Task"
              className="rounded border border-slate-300 bg-white px-1.5 py-1 text-[11px] text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-300"
            >
              ×
            </button>
          )}
        </div>
        <select
          value={pollSeconds}
          onChange={(e) => setPollSeconds(Number(e.target.value))}
          title="Tự động tải lại log từ server"
          className="rounded-md border border-slate-300 bg-white px-2 py-1.5 dark:border-slate-600 dark:bg-slate-900"
        >
          <option value={0}>Thủ công</option>
          <option value={15}>Tự làm mới 15s</option>
          <option value={30}>Tự làm mới 30s</option>
          <option value={60}>Tự làm mới 60s</option>
          <option value={120}>Tự làm mới 2 phút</option>
        </select>
        <button
          type="button"
          onClick={() => void fetchServerLogs()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          {loading ? 'Đang tải log...' : 'Làm mới log server'}
        </button>
        <label className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300">
          <input
            type="checkbox"
            checked={onlyAnnotations}
            onChange={(e) => setOnlyAnnotations(e.target.checked)}
          />
          <span>Chỉ thao tác box / annotation</span>
        </label>
        <button
          type="button"
          onClick={handleExportCsv}
          disabled={filteredEntries.length === 0}
          className="ml-auto inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200"
        >
          <Download className="h-3.5 w-3.5" />
          Xuất CSV
        </button>
      </div>

      {errorMsg && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {diagnostics && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-800/40">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-mono text-slate-700 dark:text-slate-200">
              /api/events: HTTP {diagnostics.status} • {diagnostics.format.toUpperCase()} • {diagnostics.rawCount} event ({diagnostics.withUserCount} có User) • {jobs.length} job
              {lastUpdated ? ` • ${lastUpdated}` : ''}
            </span>
            <button
              type="button"
              onClick={() => setShowDiagnostics((v) => !v)}
              className="ml-auto inline-flex items-center gap-1 text-indigo-600 hover:underline dark:text-indigo-400"
            >
              {showDiagnostics ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              {showDiagnostics ? 'Ẩn phản hồi gốc' : 'Xem phản hồi gốc'}
            </button>
          </div>
          {showDiagnostics && (
            <div className="mt-2 space-y-1.5 border-t border-slate-200 pt-2 dark:border-slate-700">
              {diagnostics.queryId && (
                <div className="text-slate-500">
                  query_id: <span className="font-mono">{diagnostics.queryId}</span>
                </div>
              )}
              {diagnostics.scopes.length > 0 && (
                <div className="text-slate-500">
                  Scopes: <span className="font-mono">{diagnostics.scopes.join(', ')}</span>
                </div>
              )}
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-slate-900 p-2 font-mono text-[11px] text-slate-100">
                {diagnostics.preview}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* Jobs overview dropdown (collapsed by default) */}
      {jobs.length > 0 && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800/40">
          <button
            type="button"
            onClick={() => setShowJobs((v) => !v)}
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-100/70 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Users className="h-3.5 w-3.5 text-indigo-500" />
            <span>Phân công &amp; cập nhật theo Job ({jobs.length})</span>
            {loadingShapes && (
              <span className="ml-2 text-[11px] font-normal text-indigo-500">Đang khớp box từ job…</span>
            )}
            <span className="ml-auto inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400">
              {showJobs ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              {showJobs ? 'Ẩn' : 'Mở'}
            </span>
          </button>
          {showJobs && (
            <div className="flex max-h-56 flex-wrap gap-2 overflow-auto border-t border-slate-200 p-3 dark:border-slate-700">
              {jobs.map((job) => (
                <div
                  key={job.id}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] dark:border-slate-700 dark:bg-slate-900"
                >
                  <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">Job #{job.id}</span>
                  <span className="mx-1.5 text-slate-400">•</span>
                  <span className="text-slate-500">
                    Frame {job.start_frame ?? '?'}–{job.stop_frame ?? '?'}
                  </span>
                  <span className="mx-1.5 text-slate-400">•</span>
                  <span className="font-medium text-indigo-600 dark:text-indigo-300">
                    {job.assignee?.username ?? 'Chưa giao'}
                  </span>
                  {job.updated_date && (
                    <>
                      <span className="mx-1.5 text-slate-400">•</span>
                      <span className="font-mono text-slate-400">{formatDateTime(job.updated_date)}</span>
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Filter by user + search */}
      <div className="flex flex-wrap items-center gap-1.5">
        {userCounts.length > 0 && (
          <>
            <button
              type="button"
              onClick={() => setFilterUser('all')}
              className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                filterUser === 'all'
                  ? 'border-indigo-500 bg-indigo-500 text-white'
                  : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'
              }`}
            >
              Tất cả User ({entries.filter((e) => !onlyAnnotations || e.isAnnotation).length})
            </button>
            {userCounts.map(([u, count]) => (
              <button
                key={u}
                type="button"
                onClick={() => setFilterUser(filterUser === u ? 'all' : u)}
                className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                  filterUser === u
                    ? 'border-indigo-500 bg-indigo-500 text-white'
                    : 'border-slate-300 text-slate-700 hover:border-indigo-400 dark:border-slate-600 dark:text-slate-200'
                }`}
              >
                {u} ({count})
              </button>
            ))}
          </>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 text-xs">
            <span className="text-slate-500">Frame:</span>
            <input
              type="number"
              value={frameStartInput}
              onChange={(e) => { setFrameStartInput(e.target.value); setVisibleCount(INITIAL_VISIBLE_ROWS); }}
              placeholder="Từ"
              title="Lọc từ frame bắt đầu"
              className="w-20 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs dark:border-slate-600 dark:bg-slate-800"
            />
            <span className="text-slate-400">–</span>
            <input
              type="number"
              value={frameEndInput}
              onChange={(e) => { setFrameEndInput(e.target.value); setVisibleCount(INITIAL_VISIBLE_ROWS); }}
              placeholder="Đến"
              title="Lọc đến frame kết thúc"
              className="w-20 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs dark:border-slate-600 dark:bg-slate-800"
            />
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm user, scope, frame, #box..."
              className="w-56 rounded-md border border-slate-300 bg-white py-1 pl-7 pr-2 text-xs dark:border-slate-600 dark:bg-slate-800"
            />
          </div>
        </div>
      </div>

      {/* Server Events Table */}
      <div className="max-h-96 overflow-auto rounded-lg border border-slate-200 dark:border-slate-700">
        <table className="w-full text-left text-xs">
          <thead className="sticky top-0 bg-slate-50 text-slate-500 dark:bg-slate-800 dark:text-slate-400">
            <tr>
              <th className="px-3 py-2">Thời gian</th>
              <th className="px-3 py-2">User</th>
              <th className="px-3 py-2">Hành động</th>
              <th className="px-3 py-2">Job</th>
              <th className="px-3 py-2">Frame</th>
              <th className="px-3 py-2">Box</th>
              <th className="px-3 py-2">Label</th>
              <th className="px-3 py-2">Chi tiết</th>
              {onOpenInImageView && <th className="px-3 py-2 text-right">ImageView</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 dark:divide-slate-700">
            {visibleEntries.map((ev) => {
              const ids = ev.shapeIds && ev.shapeIds.length > 0
                ? ev.shapeIds
                : ev.shapeId !== undefined
                  ? [ev.shapeId]
                  : [];
              const canFocus = Boolean(onOpenInImageView && (ev.frame !== undefined || ev.matchedBox));
              const detail = payloadSummary(ev);
              return (
                <tr
                  key={ev.key}
                  onClick={canFocus ? () => handleOpenEvent(ev) : undefined}
                  className={`hover:bg-slate-50 dark:hover:bg-slate-800/50 ${canFocus ? 'cursor-pointer' : ''}`}
                >
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-slate-500">
                    {formatDateTime(ev.timestamp)}
                  </td>
                  <td className="px-3 py-2 font-medium text-indigo-600 dark:text-indigo-300">
                    {ev.user ?? '—'}
                  </td>
                  <td className="px-3 py-2">
                    <span
                      title={ev.scope}
                      className={`inline-block rounded border px-1.5 py-0.5 font-medium ${scopeBadgeClass(ev.scope)}`}
                    >
                      {(ev.scope && SCOPE_LABELS[ev.scope]) || ev.scope || '—'}
                    </span>
                  </td>
                  <td className="px-3 py-2 font-mono text-slate-600 dark:text-slate-300">
                    {ev.jobId ? `#${ev.jobId}` : '—'}
                  </td>
                  <td className="px-3 py-2 font-mono">{ev.frame ?? '—'}</td>
                  <td className="px-3 py-2 font-mono text-slate-700 dark:text-slate-200">
                    {ids.length > 0 ? `#${ids.join(', #')}` : '—'}
                  </td>
                  <td className="px-3 py-2">{ev.label ?? '—'}</td>
                  <td className="px-3 py-2 text-slate-600 dark:text-slate-300">
                    <div>{detail || '—'}</div>
                    {ev.matchedBox && (
                      <div className="font-mono text-[10px] text-slate-400">
                        ({Math.round(ev.matchedBox.xtl)},{Math.round(ev.matchedBox.ytl)}) → ({Math.round(ev.matchedBox.xbr)},{Math.round(ev.matchedBox.ybr)})
                        {ev.matchedBoxes && ev.matchedBoxes.length > 1 ? ` • ${ev.matchedBoxes.length} box` : ''}
                      </div>
                    )}
                  </td>
                  {onOpenInImageView && (
                    <td className="px-3 py-2 text-right">
                      <button
                        type="button"
                        disabled={!canFocus}
                        title={
                          ev.matchedBox
                            ? `Mở và chọn đúng box #${ids.join(', #')} trên ImageView`
                            : ev.frame !== undefined
                              ? `Mở Frame ${ev.frame} trên ImageView`
                              : ids.length > 0
                                ? `Chưa tìm thấy box #${ids.join(', #')} trong dataset (box có thể đã bị xóa hoặc đang tải)`
                                : 'Event không có thông tin frame/box'
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenEvent(ev);
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2 py-1 text-[11px] font-medium text-indigo-600 hover:bg-indigo-500/20 disabled:opacity-40 dark:text-indigo-300"
                      >
                        <Crosshair className="h-3.5 w-3.5" />
                        Xem
                      </button>
                    </td>
                  )}
                </tr>
              );
            })}
            {filteredEntries.length === 0 && (
              <tr>
                <td colSpan={onOpenInImageView ? 9 : 8} className="px-3 py-8 text-center text-slate-500">
                  {loading
                    ? 'Đang tải log trực tiếp từ CVAT server...'
                    : 'Chưa có event nào từ /api/events. Bấm "Xem phản hồi gốc" ở thanh chẩn đoán phía trên để kiểm tra phản hồi của server.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {remainingCount > 0 && (
        <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => setVisibleCount((prev) => prev + LOAD_MORE_STEP)}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            Xem thêm {Math.min(LOAD_MORE_STEP, remainingCount)} dòng (còn {remainingCount})
          </button>
          <button
            type="button"
            onClick={() => setVisibleCount(filteredEntries.length)}
            className="rounded-md border border-indigo-500/30 bg-indigo-500/10 px-3 py-1.5 font-medium text-indigo-600 hover:bg-indigo-500/20 dark:text-indigo-300"
          >
            Hiện tất cả ({filteredEntries.length})
          </button>
        </div>
      )}
    </div>
  );
}

export default OverlapAttributionPanel;

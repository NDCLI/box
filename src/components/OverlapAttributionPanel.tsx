import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Camera,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Download,
  RefreshCw,
  Search,
  Trash2,
  UserCheck,
} from 'lucide-react';
import type { CVATDataset } from '../types';
import {
  attributeDiffWithEvents,
  attributeDiffWithJobs,
  diffSnapshots,
  fetchCvatEventsWithDiagnostics,
  formatActivityCsv,
  summarizeActivityByUser,
  type ActivityLogEntry,
  type BoxDiffItem,
  type CvatEventsDiagnostics,
  type OverlapDiffType,
} from '../utils/overlapAttribution';
import {
  listCvatJobs,
  loadCvatJobDataset,
  loadCvatTaskDataset,
  type CvatConnection,
  type CvatJobSummary,
} from '../utils/cvatApi';

interface OverlapAttributionPanelProps {
  currentDataset?: CVATDataset | null;
  cvatConnection?: CvatConnection | null;
  onOpenInImageView?: (item: BoxDiffItem) => void;
}

const TYPE_BADGE: Record<OverlapDiffType, string> = {
  overwritten: 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/30',
  modified: 'bg-amber-500/15 text-amber-600 dark:text-amber-300 border-amber-500/30',
  added: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border-emerald-500/30',
  removed: 'bg-slate-500/15 text-slate-600 dark:text-slate-300 border-slate-500/30',
};

const TYPE_LABEL: Record<OverlapDiffType, string> = {
  overwritten: 'Vẽ đè',
  modified: 'Sửa',
  added: 'Thêm',
  removed: 'Xóa',
};

const CONFIDENCE_LABEL: Record<string, string> = {
  high: 'Event (Shape ID)',
  medium: 'Event (Frame)',
  low: 'Event (Task/Job)',
  assignee: 'Job Assignee',
  unknown: 'Chưa xác định',
};

function formatClock(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('vi-VN', { hour12: false });
  } catch {
    return iso;
  }
}

export function OverlapAttributionPanel({
  currentDataset,
  cvatConnection,
  onOpenInImageView,
}: OverlapAttributionPanelProps) {
  const [baselineDataset, setBaselineDataset] = useState<CVATDataset | null>(currentDataset ?? null);
  const [baselineTime, setBaselineTime] = useState<string | null>(
    currentDataset ? new Date().toLocaleTimeString('vi-VN', { hour12: false }) : null
  );
  const [lastScanTime, setLastScanTime] = useState<string | null>(null);
  const [activityLog, setActivityLog] = useState<ActivityLogEntry[]>([]);
  const [iouThreshold, setIouThreshold] = useState(50);
  const [matchLabelOnly, setMatchLabelOnly] = useState(true);
  const [advanceBaseline, setAdvanceBaseline] = useState(true);
  const [pollSeconds, setPollSeconds] = useState(0);
  const [filterType, setFilterType] = useState<'all' | OverlapDiffType>('all');
  const [filterUser, setFilterUser] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [jobs, setJobs] = useState<CvatJobSummary[]>([]);
  const [diagnostics, setDiagnostics] = useState<CvatEventsDiagnostics | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [loading, setLoading] = useState(false);
  const [taskIdInput, setTaskIdInput] = useState(
    currentDataset?.cvatContext?.taskId ? String(currentDataset.cvatContext.taskId) : ''
  );
  const [jobIdInput, setJobIdInput] = useState(
    currentDataset?.cvatContext?.jobId ? String(currentDataset.cvatContext.jobId) : ''
  );

  const baselineRef = useRef<CVATDataset | null>(baselineDataset);
  baselineRef.current = baselineDataset;
  const scanningRef = useRef(false);

  useEffect(() => {
    if (currentDataset && !baselineRef.current) {
      setBaselineDataset(currentDataset);
      setBaselineTime(new Date().toLocaleTimeString('vi-VN', { hour12: false }));
    }
    if (currentDataset?.cvatContext?.taskId && !taskIdInput) {
      setTaskIdInput(String(currentDataset.cvatContext.taskId));
    }
    if (currentDataset?.cvatContext?.jobId && !jobIdInput) {
      setJobIdInput(String(currentDataset.cvatContext.jobId));
    }
  }, [currentDataset, taskIdInput, jobIdInput]);

  const scanServer = useCallback(async () => {
    if (scanningRef.current) return;
    setErrorMsg('');
    if (!cvatConnection) {
      setErrorMsg('Chưa có kết nối CVAT. Hãy mở Task/Job từ server trước.');
      return;
    }
    const taskId = Number(taskIdInput) || currentDataset?.cvatContext?.taskId || undefined;
    const jobId = Number(jobIdInput) || undefined;
    if (!taskId && !jobId) {
      setErrorMsg('Vui lòng nhập Task ID hoặc Job ID.');
      return;
    }
    if (jobId && !taskId) {
      setErrorMsg('Vui lòng nhập thêm Task ID khi theo dõi theo Job ID.');
      return;
    }

    scanningRef.current = true;
    setLoading(true);
    try {
      const fresh =
        jobId && taskId
          ? await loadCvatJobDataset(cvatConnection, taskId, jobId)
          : await loadCvatTaskDataset(cvatConnection, taskId!);

      const errors: string[] = [];
      const [loadedJobs, eventsResult] = await Promise.all([
        taskId
          ? listCvatJobs(cvatConnection, taskId).catch((err) => {
              errors.push(err instanceof Error ? err.message : 'Không tải được danh sách job.');
              return [] as CvatJobSummary[];
            })
          : Promise.resolve([] as CvatJobSummary[]),
        fetchCvatEventsWithDiagnostics(cvatConnection, { taskId, jobId }).catch((err) => {
          errors.push(err instanceof Error ? err.message : 'Không thể tải /api/events.');
          return null;
        }),
      ]);

      setJobs(loadedJobs);
      if (eventsResult) setDiagnostics(eventsResult.diagnostics);
      if (errors.length > 0) setErrorMsg(errors.join(' '));

      const nowIso = new Date().toISOString();
      const nowClock = formatClock(nowIso);
      setLastScanTime(nowClock);

      const previous = baselineRef.current;
      if (!previous) {
        setBaselineDataset(fresh);
        setBaselineTime(nowClock);
        return;
      }

      let summary = diffSnapshots(previous, fresh, {
        iouThreshold: iouThreshold / 100,
        matchLabelOnly,
      });
      if (eventsResult && eventsResult.events.length > 0) {
        summary = attributeDiffWithEvents(summary, eventsResult.events);
      }
      if (loadedJobs.length > 0) {
        summary = attributeDiffWithJobs(summary, loadedJobs);
      }

      if (summary.items.length > 0) {
        const newEntries: ActivityLogEntry[] = summary.items.map((item, idx) => ({
          ...item,
          id: `${nowIso}-${idx}-${item.id}`,
          detectedAt: nowIso,
        }));
        setActivityLog((prev) => [...newEntries, ...prev].slice(0, 1000));
        if (advanceBaseline) {
          setBaselineDataset(fresh);
          setBaselineTime(nowClock);
        }
      }
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : 'Không thể quét dữ liệu trực tiếp từ CVAT server.');
    } finally {
      scanningRef.current = false;
      setLoading(false);
    }
  }, [cvatConnection, taskIdInput, jobIdInput, currentDataset, iouThreshold, matchLabelOnly, advanceBaseline]);

  useEffect(() => {
    if (pollSeconds <= 0 || !cvatConnection) return;
    const timer = window.setInterval(() => {
      void scanServer();
    }, pollSeconds * 1000);
    return () => window.clearInterval(timer);
  }, [pollSeconds, cvatConnection, scanServer]);

  const userStats = useMemo(() => summarizeActivityByUser(activityLog), [activityLog]);

  const counts = useMemo(() => {
    let overwritten = 0;
    let modified = 0;
    let added = 0;
    let removed = 0;
    let attributed = 0;
    for (const e of activityLog) {
      if (e.type === 'overwritten') overwritten++;
      else if (e.type === 'modified') modified++;
      else if (e.type === 'added') added++;
      else if (e.type === 'removed') removed++;
      if (e.suspectedUser) attributed++;
    }
    return { total: activityLog.length, overwritten, modified, added, removed, attributed };
  }, [activityLog]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return activityLog.filter((item) => {
      if (filterType !== 'all' && item.type !== filterType) return false;
      if (filterUser !== 'all') {
        const u = item.suspectedUser?.trim() || 'Không xác định';
        if (u !== filterUser) return false;
      }
      if (q) {
        const shapeId = String(item.afterBox?.serverShapeId ?? item.beforeBox?.serverShapeId ?? '');
        const hay = `${item.frameNumber ?? item.frameName} ${shapeId} ${item.label} ${item.suspectedUser ?? ''} ${item.reason}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activityLog, filterType, filterUser, searchQuery]);

  const handleSetBaselineNow = () => {
    if (!currentDataset) return;
    setBaselineDataset(currentDataset);
    setBaselineTime(new Date().toLocaleTimeString('vi-VN', { hour12: false }));
  };

  const handleExportCsv = () => {
    if (filteredItems.length === 0) return;
    const csv = formatActivityCsv(filteredItems);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cvat-activity-task-${taskIdInput || 'export'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Activity className="h-5 w-5 text-indigo-500" />
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Theo dõi hoạt động CVAT
          </h2>
          <span className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-xs font-medium text-indigo-600 dark:text-indigo-300">
            Beta
          </span>
          {pollSeconds > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
              Live {pollSeconds}s
            </span>
          )}
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Chi tiết từng box / frame / tọa độ / User (Snapshot Diff + /api/events + Job Assignee)
        </p>
      </div>

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-700 dark:bg-slate-800/50">
        <input
          type="number"
          placeholder="Task ID"
          value={taskIdInput}
          onChange={(e) => setTaskIdInput(e.target.value)}
          className="w-24 rounded-md border border-slate-300 bg-white px-2 py-1.5 dark:border-slate-600 dark:bg-slate-900"
        />
        <input
          type="number"
          placeholder="Job ID"
          value={jobIdInput}
          onChange={(e) => setJobIdInput(e.target.value)}
          className="w-24 rounded-md border border-slate-300 bg-white px-2 py-1.5 dark:border-slate-600 dark:bg-slate-900"
        />
        <select
          value={pollSeconds}
          onChange={(e) => setPollSeconds(Number(e.target.value))}
          title="Tự động quét server định kỳ"
          className="rounded-md border border-slate-300 bg-white px-2 py-1.5 dark:border-slate-600 dark:bg-slate-900"
        >
          <option value={0}>Quét thủ công</option>
          <option value={15}>Tự quét mỗi 15s</option>
          <option value={30}>Tự quét mỗi 30s</option>
          <option value={60}>Tự quét mỗi 60s</option>
          <option value={120}>Tự quét mỗi 2 phút</option>
        </select>
        <button
          type="button"
          onClick={() => void scanServer()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          {loading ? 'Đang quét...' : 'Quét hoạt động ngay'}
        </button>
        <button
          type="button"
          onClick={handleSetBaselineNow}
          disabled={!currentDataset}
          title="Đặt dữ liệu đang mở làm mốc so sánh"
          className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200"
        >
          <Camera className="h-3.5 w-3.5" />
          Đặt lại mốc
        </button>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={filteredItems.length === 0}
            className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200"
          >
            <Download className="h-3.5 w-3.5" />
            Xuất CSV
          </button>
          <button
            type="button"
            onClick={() => setActivityLog([])}
            disabled={activityLog.length === 0}
            title="Xóa nhật ký hiển thị"
            className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1.5 text-slate-600 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-300"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Options */}
      <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 dark:text-slate-300">
        <label className="flex items-center gap-2">
          <span>Ngưỡng IoU vẽ đè:</span>
          <input
            type="range"
            min={10}
            max={95}
            step={5}
            value={iouThreshold}
            onChange={(e) => setIouThreshold(Number(e.target.value))}
          />
          <span className="font-mono">{iouThreshold}%</span>
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={matchLabelOnly}
            onChange={(e) => setMatchLabelOnly(e.target.checked)}
          />
          <span>Chỉ khớp cùng label</span>
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={advanceBaseline}
            onChange={(e) => setAdvanceBaseline(e.target.checked)}
          />
          <span>Tự cập nhật mốc sau mỗi lần có thay đổi</span>
        </label>
        <span className="ml-auto text-slate-500">
          Mốc: <span className="font-mono">{baselineTime ?? 'chưa có'}</span>
          {lastScanTime && (
            <>
              {' • '}Quét gần nhất: <span className="font-mono">{lastScanTime}</span>
            </>
          )}
        </span>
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

      {/* Summary KPIs */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        <div className="rounded-lg border border-rose-500/20 bg-rose-500/5 p-2.5 text-center">
          <div className="text-lg font-bold text-rose-600 dark:text-rose-400">{counts.overwritten}</div>
          <div className="text-[11px] text-slate-500">Vẽ đè</div>
        </div>
        <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-2.5 text-center">
          <div className="text-lg font-bold text-amber-600 dark:text-amber-400">{counts.modified}</div>
          <div className="text-[11px] text-slate-500">Sửa</div>
        </div>
        <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-2.5 text-center">
          <div className="text-lg font-bold text-emerald-600 dark:text-emerald-400">{counts.added}</div>
          <div className="text-[11px] text-slate-500">Thêm</div>
        </div>
        <div className="rounded-lg border border-slate-300/60 bg-slate-500/5 p-2.5 text-center dark:border-slate-700">
          <div className="text-lg font-bold text-slate-700 dark:text-slate-300">{counts.removed}</div>
          <div className="text-[11px] text-slate-500">Xóa</div>
        </div>
        <div className="rounded-lg border border-indigo-500/20 bg-indigo-500/5 p-2.5 text-center">
          <div className="flex items-center justify-center gap-1 text-lg font-bold text-indigo-600 dark:text-indigo-400">
            <UserCheck className="h-4 w-4" />
            {counts.attributed}
          </div>
          <div className="text-[11px] text-slate-500">Gán được User</div>
        </div>
      </div>

      {/* Per-user chips */}
      {userStats.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-slate-500">Theo User:</span>
          <button
            type="button"
            onClick={() => setFilterUser('all')}
            className={`rounded-full border px-2.5 py-0.5 font-medium ${
              filterUser === 'all'
                ? 'border-indigo-500 bg-indigo-500 text-white'
                : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'
            }`}
          >
            Tất cả ({counts.total})
          </button>
          {userStats.map((stat) => (
            <button
              key={stat.user}
              type="button"
              onClick={() => setFilterUser(filterUser === stat.user ? 'all' : stat.user)}
              className={`rounded-full border px-2.5 py-0.5 font-medium ${
                filterUser === stat.user
                  ? 'border-indigo-500 bg-indigo-500 text-white'
                  : 'border-slate-300 text-slate-700 hover:border-indigo-400 dark:border-slate-600 dark:text-slate-200'
              }`}
            >
              {stat.user} ({stat.total})
            </button>
          ))}
        </div>
      )}

      {/* Action filters + search */}
      <div className="flex flex-wrap items-center gap-1.5">
        {(['all', 'overwritten', 'modified', 'added', 'removed'] as const).map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilterType(key)}
            className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
              filterType === key
                ? 'border-indigo-500 bg-indigo-500 text-white'
                : 'border-slate-300 text-slate-600 hover:border-slate-400 dark:border-slate-600 dark:text-slate-300'
            }`}
          >
            {key === 'all' ? `Tất cả (${counts.total})` : TYPE_LABEL[key]}
          </button>
        ))}
        <div className="relative ml-auto">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Tìm frame, #box, label, user..."
            className="w-56 rounded-md border border-slate-300 bg-white py-1 pl-7 pr-2 text-xs dark:border-slate-600 dark:bg-slate-800"
          />
        </div>
      </div>

      {/* Activity Table */}
      <div className="max-h-96 overflow-auto rounded-lg border border-slate-200 dark:border-slate-700">
        <table className="w-full text-left text-xs">
          <thead className="sticky top-0 bg-slate-50 text-slate-500 dark:bg-slate-800 dark:text-slate-400">
            <tr>
              <th className="px-3 py-2">Thời gian</th>
              <th className="px-3 py-2">Hành động</th>
              <th className="px-3 py-2">Frame</th>
              <th className="px-3 py-2">Box</th>
              <th className="px-3 py-2">Label</th>
              <th className="px-3 py-2">User</th>
              <th className="px-3 py-2">Nguồn</th>
              <th className="px-3 py-2">Chi tiết</th>
              {onOpenInImageView && <th className="px-3 py-2 text-right">ImageView</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 dark:divide-slate-700">
            {filteredItems.map((item) => {
              const canFocus = Boolean(onOpenInImageView && (item.afterBox || item.beforeBox));
              const shapeIds = Array.from(
                new Set(
                  [item.afterBox?.serverShapeId, item.beforeBox?.serverShapeId].filter(
                    (id): id is number => Number.isInteger(id)
                  )
                )
              );
              const box = item.afterBox ?? item.beforeBox;
              return (
                <tr
                  key={item.id}
                  onClick={canFocus ? () => onOpenInImageView?.(item) : undefined}
                  className={`hover:bg-slate-50 dark:hover:bg-slate-800/50 ${canFocus ? 'cursor-pointer' : ''}`}
                >
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-slate-500">
                    {formatClock(item.detectedAt)}
                  </td>
                  <td className="px-3 py-2">
                    <span className={`inline-block rounded border px-1.5 py-0.5 font-medium ${TYPE_BADGE[item.type]}`}>
                      {TYPE_LABEL[item.type]}
                    </span>
                  </td>
                  <td className="px-3 py-2 font-mono">{item.frameNumber ?? item.frameName}</td>
                  <td className="px-3 py-2 font-mono text-slate-700 dark:text-slate-200">
                    {shapeIds.length > 0 ? `#${shapeIds.join(', #')}` : '—'}
                  </td>
                  <td className="px-3 py-2">{item.label}</td>
                  <td className="px-3 py-2 font-medium text-indigo-600 dark:text-indigo-300">
                    {item.suspectedUser ?? '—'}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-slate-500">
                    {CONFIDENCE_LABEL[item.confidence]}
                  </td>
                  <td className="px-3 py-2 text-slate-600 dark:text-slate-300">
                    <div>{item.reason}</div>
                    {box && (
                      <div className="font-mono text-[10px] text-slate-400">
                        ({Math.round(box.xtl)},{Math.round(box.ytl)}) → ({Math.round(box.xbr)},{Math.round(box.ybr)})
                        {item.iou > 0 ? ` • IoU ${(item.iou * 100).toFixed(1)}%` : ''}
                      </div>
                    )}
                  </td>
                  {onOpenInImageView && (
                    <td className="px-3 py-2 text-right">
                      <button
                        type="button"
                        disabled={!canFocus}
                        title={
                          shapeIds.length > 0
                            ? `Mở và chọn đúng box #${shapeIds.join(', #')} trên ImageView`
                            : 'Zoom tới vị trí box trên ImageView'
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenInImageView(item);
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
            {filteredItems.length === 0 && (
              <tr>
                <td colSpan={onOpenInImageView ? 9 : 8} className="px-3 py-8 text-center text-slate-500">
                  Chưa ghi nhận hoạt động nào. Bấm <strong>Quét hoạt động ngay</strong> hoặc chọn chế độ <strong>Tự quét</strong> để theo dõi trực tiếp từng box thay đổi.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default OverlapAttributionPanel;

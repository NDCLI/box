import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Camera, ChevronDown, ChevronUp, Crosshair, FileDiff, RefreshCw, Search, UserCheck } from 'lucide-react';
import type { CVATDataset } from '../types';
import {
  attributeDiffWithEvents,
  attributeDiffWithJobs,
  diffSnapshots,
  fetchCvatEventsWithDiagnostics,
  type BoxDiffItem,
  type CvatEventRecord,
  type CvatEventsDiagnostics,
  type OverlapDiffSummary,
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
  high: 'Cao (Shape ID)',
  medium: 'Trung bình (Frame)',
  low: 'Thấp (Task/Job)',
  assignee: 'Job Assignee',
  unknown: 'Chưa đối chiếu',
};

export function OverlapAttributionPanel({ currentDataset, cvatConnection, onOpenInImageView }: OverlapAttributionPanelProps) {
  const [beforeDataset, setBeforeDataset] = useState<CVATDataset | null>(currentDataset ?? null);
  const [afterDataset, setAfterDataset] = useState<CVATDataset | null>(currentDataset ?? null);
  const [beforeTime, setBeforeTime] = useState<string | null>(currentDataset ? new Date().toLocaleTimeString() : null);
  const [afterTime, setAfterTime] = useState<string | null>(currentDataset ? new Date().toLocaleTimeString() : null);
  const [iouThreshold, setIouThreshold] = useState(50);
  const [matchLabelOnly, setMatchLabelOnly] = useState(true);
  const [filterType, setFilterType] = useState<'all' | OverlapDiffType>('all');
  const [events, setEvents] = useState<CvatEventRecord[]>([]);
  const [jobs, setJobs] = useState<CvatJobSummary[]>([]);
  const [diagnostics, setDiagnostics] = useState<CvatEventsDiagnostics | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [eventsError, setEventsError] = useState('');
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [loadingServer, setLoadingServer] = useState(false);
  const [taskIdInput, setTaskIdInput] = useState(currentDataset?.cvatContext?.taskId ? String(currentDataset.cvatContext.taskId) : '');
  const [jobIdInput, setJobIdInput] = useState(currentDataset?.cvatContext?.jobId ? String(currentDataset.cvatContext.jobId) : '');

  useEffect(() => {
    if (currentDataset && !beforeDataset) {
      setBeforeDataset(currentDataset);
      setAfterDataset(currentDataset);
      setBeforeTime(new Date().toLocaleTimeString());
      setAfterTime(new Date().toLocaleTimeString());
    }
    if (currentDataset?.cvatContext?.taskId && !taskIdInput) {
      setTaskIdInput(String(currentDataset.cvatContext.taskId));
    }
    if (currentDataset?.cvatContext?.jobId && !jobIdInput) {
      setJobIdInput(String(currentDataset.cvatContext.jobId));
    }
  }, [currentDataset, beforeDataset, taskIdInput, jobIdInput]);

  const diffSummary: OverlapDiffSummary | null = useMemo(() => {
    if (!beforeDataset || !afterDataset) return null;
    let summary = diffSnapshots(beforeDataset, afterDataset, {
      iouThreshold: iouThreshold / 100,
      matchLabelOnly,
    });
    if (events.length > 0) summary = attributeDiffWithEvents(summary, events);
    if (jobs.length > 0) summary = attributeDiffWithJobs(summary, jobs);
    return summary;
  }, [beforeDataset, afterDataset, iouThreshold, matchLabelOnly, events, jobs]);

  const filteredItems = useMemo(() => {
    if (!diffSummary) return [];
    if (filterType === 'all') return diffSummary.items;
    return diffSummary.items.filter((item) => item.type === filterType);
  }, [diffSummary, filterType]);

  const loadAttributionSources = async (taskId?: number, jobId?: number) => {
    if (!cvatConnection) return;
    const errors: string[] = [];

    const jobsPromise = taskId
      ? listCvatJobs(cvatConnection, taskId).catch((err) => {
          errors.push(err instanceof Error ? err.message : 'Không tải được danh sách job.');
          return [] as CvatJobSummary[];
        })
      : Promise.resolve([] as CvatJobSummary[]);

    const eventsPromise = fetchCvatEventsWithDiagnostics(cvatConnection, { taskId, jobId }).catch((err) => {
      errors.push(err instanceof Error ? err.message : 'Không thể tải /api/events.');
      return null;
    });

    const [loadedJobs, eventsResult] = await Promise.all([jobsPromise, eventsPromise]);
    setJobs(loadedJobs);
    if (eventsResult) {
      setEvents(eventsResult.events);
      setDiagnostics(eventsResult.diagnostics);
    }
    setEventsError(errors.join(' '));
  };

  const handleCaptureBaseline = () => {
    const source = afterDataset ?? currentDataset;
    if (!source) return;
    setBeforeDataset(source);
    setBeforeTime(new Date().toLocaleTimeString());
  };

  const handleFetchEvents = async () => {
    setEventsError('');
    if (!cvatConnection) {
      setEventsError('Chưa có kết nối CVAT. Hãy mở Task/Job từ server trước.');
      return;
    }
    const taskId = Number(taskIdInput) || currentDataset?.cvatContext?.taskId || undefined;
    const jobId = Number(jobIdInput) || undefined;
    if (!taskId && !jobId) {
      setEventsError('Vui lòng nhập Task ID hoặc Job ID để tra cứu.');
      return;
    }
    setLoadingEvents(true);
    try {
      await loadAttributionSources(taskId, jobId);
    } finally {
      setLoadingEvents(false);
    }
  };

  const handleRefreshFromServer = async () => {
    setEventsError('');
    if (!cvatConnection) {
      setEventsError('Chưa có kết nối CVAT. Hãy mở Task/Job từ server trước.');
      return;
    }
    const taskId = Number(taskIdInput) || currentDataset?.cvatContext?.taskId || undefined;
    const jobId = Number(jobIdInput) || undefined;
    if (!taskId && !jobId) {
      setEventsError('Vui lòng nhập Task ID hoặc Job ID.');
      return;
    }
    if (jobId && !taskId) {
      setEventsError('Vui lòng nhập thêm Task ID khi tải lại theo Job ID.');
      return;
    }
    setLoadingServer(true);
    try {
      const fresh = jobId && taskId
        ? await loadCvatJobDataset(cvatConnection, taskId, jobId)
        : await loadCvatTaskDataset(cvatConnection, taskId!);
      if (!beforeDataset) {
        setBeforeDataset(fresh);
        setBeforeTime(new Date().toLocaleTimeString());
      }
      setAfterDataset(fresh);
      setAfterTime(new Date().toLocaleTimeString());

      await loadAttributionSources(taskId, jobId);
    } catch (error) {
      setEventsError(error instanceof Error ? error.message : 'Không thể tải dữ liệu trực tiếp từ CVAT server.');
    } finally {
      setLoadingServer(false);
    }
  };

  return (
    <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <FileDiff className="h-5 w-5 text-indigo-500" />
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Phát hiện người vẽ đè box
          </h2>
          <span className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-xs font-medium text-indigo-600 dark:text-indigo-300">
            Beta
          </span>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Dữ liệu trực tiếp từ CVAT Server (Snapshot Diff + IoU/frame + /api/events + Job Assignee)
        </p>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs dark:border-slate-700 dark:bg-slate-800/50">
          <div>
            <div className="font-semibold text-slate-700 dark:text-slate-200">Snapshot trước (Baseline)</div>
            <div className="text-slate-500 dark:text-slate-400">
              {beforeDataset ? `${beforeDataset.filename}${beforeTime ? ` • ${beforeTime}` : ''}` : 'Chưa có snapshot'}
            </div>
          </div>
          <button
            type="button"
            onClick={handleCaptureBaseline}
            disabled={!afterDataset && !currentDataset}
            className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200"
          >
            <Camera className="h-3.5 w-3.5" />
            Lưu làm mốc
          </button>
        </div>

        <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs dark:border-slate-700 dark:bg-slate-800/50">
          <div>
            <div className="font-semibold text-slate-700 dark:text-slate-200">Dữ liệu hiện tại (Live Server)</div>
            <div className="text-slate-500 dark:text-slate-400">
              {afterDataset ? `${afterDataset.filename}${afterTime ? ` • ${afterTime}` : ''}` : 'Chưa tải dữ liệu'}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleRefreshFromServer()}
            disabled={loadingServer}
            className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingServer ? 'animate-spin' : ''}`} />
            {loadingServer ? 'Đang tải...' : 'Tải mới & So sánh'}
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-4 text-sm">
        <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
          <span>Ngưỡng IoU:</span>
          <input
            type="range"
            min={10}
            max={95}
            step={5}
            value={iouThreshold}
            onChange={(e) => setIouThreshold(Number(e.target.value))}
          />
          <span className="font-mono text-xs">{iouThreshold}%</span>
        </label>

        <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
          <input
            type="checkbox"
            checked={matchLabelOnly}
            onChange={(e) => setMatchLabelOnly(e.target.checked)}
          />
          <span>Chỉ đối chiếu cùng label</span>
        </label>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <input
            type="number"
            placeholder="Task ID"
            value={taskIdInput}
            onChange={(e) => setTaskIdInput(e.target.value)}
            className="w-24 rounded-md border border-slate-300 px-2 py-1 text-xs dark:border-slate-600 dark:bg-slate-800"
          />
          <input
            type="number"
            placeholder="Job ID"
            value={jobIdInput}
            onChange={(e) => setJobIdInput(e.target.value)}
            className="w-24 rounded-md border border-slate-300 px-2 py-1 text-xs dark:border-slate-600 dark:bg-slate-800"
          />
          <button
            type="button"
            onClick={() => void handleFetchEvents()}
            disabled={loadingEvents}
            className="inline-flex items-center gap-1.5 rounded-md bg-slate-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
          >
            <Search className="h-3.5 w-3.5" />
            {loadingEvents ? 'Đang tra cứu...' : 'Tra cứu /api/events'}
          </button>
        </div>
      </div>

      {eventsError && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{eventsError}</span>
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
                <div className="text-slate-500">query_id: <span className="font-mono">{diagnostics.queryId}</span></div>
              )}
              {diagnostics.scopes.length > 0 && (
                <div className="text-slate-500">Scopes: <span className="font-mono">{diagnostics.scopes.join(', ')}</span></div>
              )}
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-slate-900 p-2 font-mono text-[11px] text-slate-100">
                {diagnostics.preview}
              </pre>
            </div>
          )}
        </div>
      )}

      {diffSummary && (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            <div className="rounded-lg border border-rose-500/20 bg-rose-500/5 p-2.5 text-center">
              <div className="text-lg font-bold text-rose-600 dark:text-rose-400">{diffSummary.overwritten}</div>
              <div className="text-[11px] text-slate-500">Vẽ đè</div>
            </div>
            <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-2.5 text-center">
              <div className="text-lg font-bold text-amber-600 dark:text-amber-400">{diffSummary.modified}</div>
              <div className="text-[11px] text-slate-500">Sửa</div>
            </div>
            <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-2.5 text-center">
              <div className="text-lg font-bold text-emerald-600 dark:text-emerald-400">{diffSummary.added}</div>
              <div className="text-[11px] text-slate-500">Thêm</div>
            </div>
            <div className="rounded-lg border border-slate-300/60 bg-slate-500/5 p-2.5 text-center dark:border-slate-700">
              <div className="text-lg font-bold text-slate-700 dark:text-slate-300">{diffSummary.removed}</div>
              <div className="text-[11px] text-slate-500">Xóa</div>
            </div>
            <div className="rounded-lg border border-indigo-500/20 bg-indigo-500/5 p-2.5 text-center">
              <div className="flex items-center justify-center gap-1 text-lg font-bold text-indigo-600 dark:text-indigo-400">
                <UserCheck className="h-4 w-4" />
                {diffSummary.attributed}
              </div>
              <div className="text-[11px] text-slate-500">Gán được user</div>
            </div>
          </div>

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
                {key === 'all' ? `Tất cả (${diffSummary.totalDiffs})` : TYPE_LABEL[key]}
              </button>
            ))}
          </div>

          <div className="max-h-80 overflow-auto rounded-lg border border-slate-200 dark:border-slate-700">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                <tr>
                  <th className="px-3 py-2">Loại</th>
                  <th className="px-3 py-2">Frame</th>
                  <th className="px-3 py-2">Label</th>
                  <th className="px-3 py-2">IoU</th>
                  <th className="px-3 py-2">User</th>
                  <th className="px-3 py-2">Độ tin cậy</th>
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
                  return (
                  <tr
                    key={item.id}
                    onClick={canFocus ? () => onOpenInImageView?.(item) : undefined}
                    className={`hover:bg-slate-50 dark:hover:bg-slate-800/50 ${canFocus ? 'cursor-pointer' : ''}`}
                  >
                    <td className="px-3 py-2">
                      <span className={`inline-block rounded border px-1.5 py-0.5 font-medium ${TYPE_BADGE[item.type]}`}>
                        {TYPE_LABEL[item.type]}
                      </span>
                    </td>
                    <td className="px-3 py-2 font-mono">{item.frameNumber ?? item.frameName}</td>
                    <td className="px-3 py-2">{item.label}</td>
                    <td className="px-3 py-2 font-mono">{(item.iou * 100).toFixed(1)}%</td>
                    <td className="px-3 py-2 font-medium text-indigo-600 dark:text-indigo-300">
                      {item.suspectedUser ?? '—'}
                    </td>
                    <td className="px-3 py-2 text-slate-500">{CONFIDENCE_LABEL[item.confidence]}</td>
                    <td className="px-3 py-2 text-slate-600 dark:text-slate-300">{item.reason}</td>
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
                          {shapeIds.length > 0 ? `#${shapeIds[0]}` : 'Zoom'}
                        </button>
                      </td>
                    )}
                  </tr>
                  );
                })}
                {filteredItems.length === 0 && (
                  <tr>
                    <td colSpan={onOpenInImageView ? 8 : 7} className="px-3 py-6 text-center text-slate-500">
                      Chưa có thay đổi giữa mốc Snapshot và dữ liệu hiện tại.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
export default OverlapAttributionPanel;

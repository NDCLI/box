import React, { useMemo, useState } from 'react';
import { AlertTriangle, FileDiff, Search, Upload, UserCheck } from 'lucide-react';
import type { CVATDataset } from '../types';
import { parseCVATXML } from '../utils/parser';
import {
  attributeDiffWithEvents,
  diffSnapshots,
  fetchCvatEvents,
  type CvatEventRecord,
  type OverlapDiffSummary,
  type OverlapDiffType,
} from '../utils/overlapAttribution';
import type { CvatConnection } from '../utils/cvatApi';

interface OverlapAttributionPanelProps {
  currentDataset?: CVATDataset | null;
  cvatConnection?: CvatConnection | null;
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
  unknown: 'Chưa đối chiếu',
};

export function OverlapAttributionPanel({ currentDataset, cvatConnection }: OverlapAttributionPanelProps) {
  const [beforeDataset, setBeforeDataset] = useState<CVATDataset | null>(null);
  const [afterDataset, setAfterDataset] = useState<CVATDataset | null>(currentDataset ?? null);
  const [iouThreshold, setIouThreshold] = useState(50);
  const [matchLabelOnly, setMatchLabelOnly] = useState(false);
  const [filterType, setFilterType] = useState<'all' | OverlapDiffType>('all');
  const [events, setEvents] = useState<CvatEventRecord[]>([]);
  const [eventsError, setEventsError] = useState('');
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [taskIdInput, setTaskIdInput] = useState(currentDataset?.cvatContext?.taskId ? String(currentDataset.cvatContext.taskId) : '');
  const [jobIdInput, setJobIdInput] = useState(currentDataset?.cvatContext?.jobId ? String(currentDataset.cvatContext.jobId) : '');

  const diffSummary: OverlapDiffSummary | null = useMemo(() => {
    if (!beforeDataset || !afterDataset) return null;
    const raw = diffSnapshots(beforeDataset, afterDataset, {
      iouThreshold: iouThreshold / 100,
      matchLabelOnly,
    });
    return events.length > 0 ? attributeDiffWithEvents(raw, events) : raw;
  }, [beforeDataset, afterDataset, iouThreshold, matchLabelOnly, events]);

  const filteredItems = useMemo(() => {
    if (!diffSummary) return [];
    if (filterType === 'all') return diffSummary.items;
    return diffSummary.items.filter((item) => item.type === filterType);
  }, [diffSummary, filterType]);

  const handleUploadXml = async (file: File | undefined, target: 'before' | 'after') => {
    if (!file) return;
    const text = await file.text();
    const parsed = parseCVATXML(text, file.name);
    if (target === 'before') setBeforeDataset(parsed);
    else setAfterDataset(parsed);
  };

  const handleFetchEvents = async () => {
    setEventsError('');
    if (!cvatConnection) {
      setEventsError('Chưa có kết nối CVAT để tra cứu /api/events.');
      return;
    }
    const taskId = Number(taskIdInput) || undefined;
    const jobId = Number(jobIdInput) || undefined;
    if (!taskId && !jobId) {
      setEventsError('Vui lòng nhập Task ID hoặc Job ID để tra cứu /api/events.');
      return;
    }
    setLoadingEvents(true);
    try {
      const result = await fetchCvatEvents(cvatConnection, { taskId, jobId });
      setEvents(result);
    } catch (error) {
      setEventsError(error instanceof Error ? error.message : 'Không thể tải /api/events.');
    } finally {
      setLoadingEvents(false);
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
          Snapshot Diff + đối chiếu IoU/frame + tra cứu /api/events
        </p>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <label className="flex cursor-pointer items-center justify-between rounded-lg border border-dashed border-slate-300 p-3 text-sm hover:border-indigo-400 dark:border-slate-600">
          <span className="flex items-center gap-2 text-slate-700 dark:text-slate-200">
            <Upload className="h-4 w-4 text-slate-400" />
            {beforeDataset ? `Before: ${beforeDataset.filename}` : 'Chọn snapshot XML trước (Before)'}
          </span>
          <input
            type="file"
            accept=".xml"
            className="hidden"
            onChange={(e) => void handleUploadXml(e.target.files?.[0], 'before')}
          />
        </label>

        <label className="flex cursor-pointer items-center justify-between rounded-lg border border-dashed border-slate-300 p-3 text-sm hover:border-indigo-400 dark:border-slate-600">
          <span className="flex items-center gap-2 text-slate-700 dark:text-slate-200">
            <Upload className="h-4 w-4 text-slate-400" />
            {afterDataset ? `After: ${afterDataset.filename}` : 'Chọn snapshot XML sau (After)'}
          </span>
          <input
            type="file"
            accept=".xml"
            className="hidden"
            onChange={(e) => void handleUploadXml(e.target.files?.[0], 'after')}
          />
        </label>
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
            className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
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

          <div className="flex flex-wrap gap-1.5">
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
                  <th className="px-3 py-2">Người nghi vấn</th>
                  <th className="px-3 py-2">Độ tin cậy</th>
                  <th className="px-3 py-2">Chi tiết</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-700">
                {filteredItems.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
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
                  </tr>
                ))}
                {filteredItems.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-3 py-6 text-center text-slate-500">
                      Không có thay đổi nào khớp bộ lọc.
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

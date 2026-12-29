import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Eye, EyeOff, Loader2, Maximize2, RotateCcw, ScanSearch, Scissors, Trash2 } from 'lucide-react';
import type { CVATBox, CVATDataset, CVATFrameData } from '../types';
import type { MaskFrame, MaskOverlapPair } from '../utils/maskOverlap';
import { getMaskSpans } from '../utils/maskOverlap';
import { protectedMask, subtractMaskFromMask } from '../utils/maskOverlapRules';
import {
  getMaskPairSignature,
  getReviewedStorageKey,
  loadReviewedSignatures,
  saveReviewedSignatures,
} from '../utils/reviewedItems';
import type { Locale } from '../i18n/LocaleProvider';
import { useFrameImage, type CvatFrameSource } from '../hooks/useFrameImage';
import type { Entry } from '@zip.js/zip.js';
import { getLabelColor } from '../constants/colors';

export interface DpmPreviewRequest {
  pair: MaskOverlapPair;
  frame: CVATFrameData;
  maskA: CVATBox;
  maskB: CVATBox;
}

export function DpmSsegProject({ dataset, locale, zipEntries, manualImages, cvatFrameSource, onDeleteShape, onUpdateShape, onOpenPreview }: {
  dataset: CVATDataset | null;
  locale: Locale;
  zipEntries: Entry[] | null;
  manualImages: Record<string, string>;
  cvatFrameSource: CvatFrameSource | null;
  onDeleteShape?: (box: CVATBox) => Promise<void>;
  onUpdateShape?: (box: CVATBox, nextPoints: number[], note?: string) => Promise<void>;
  onOpenPreview?: (request: DpmPreviewRequest) => void;
}) {
  const en = locale === 'en';
  const bounds = useMemo(() => {
    const ids = (dataset?.frames ?? []).map((frame) => Number(frame.id)).filter(Number.isFinite);
    return ids.length ? { min: Math.min(...ids), max: Math.max(...ids) } : { min: 0, max: 0 };
  }, [dataset]);

  const [start, setStart] = useState<number | ''>('');
  const [end, setEnd] = useState<number | ''>('');
  const [threshold, setThreshold] = useState(10);
  const [scanMode, setScanMode] = useState<'both' | 'pixels' | 'percent'>('both');
  const [sameLabelOnly, setSameLabelOnly] = useState(false);
  const [minSharedPixels, setMinSharedPixels] = useState(10);
  const [scanRequest, setScanRequest] = useState<{ frames: MaskFrame[]; threshold: number; minIntersectionPixels: number; sameLabelOnly: boolean } | null>(null);
  const [results, setResults] = useState<MaskOverlapPair[] | null>(null);
  const [progress, setProgress] = useState({ completed: 0, total: 0 });
  const [scanError, setScanError] = useState('');
  const [isScanning, setIsScanning] = useState(false);
  const [selectedPairKey, setSelectedPairKey] = useState('');
  const [filtersDirty, setFiltersDirty] = useState(false);
  const autoScannedKeyRef = useRef('');
  const [inlineHideA, setInlineHideA] = useState(false);
  const [inlineHideB, setInlineHideB] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [trimPreview, setTrimPreview] = useState<{ target: CVATBox; cutter: CVATBox; removed: number; remaining: number } | null>(null);
  const [trimmingTarget, setTrimmingTarget] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const previewViewportRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [previewZoom, setPreviewZoom] = useState({ scale: 1, x: 0, y: 0 });
  const reviewedStorageKey = useMemo(() => getReviewedStorageKey('dpm', dataset), [dataset]);
  const [reviewedSigs, setReviewedSigs] = useState<Set<string>>(() => loadReviewedSignatures(getReviewedStorageKey('dpm', dataset)));

  useEffect(() => {
    setReviewedSigs(loadReviewedSignatures(reviewedStorageKey));
  }, [reviewedStorageKey]);

  const markPairReviewed = (pair: MaskOverlapPair) => {
    const sig = getMaskPairSignature(pair);
    setReviewedSigs((prev) => {
      const next = new Set(prev);
      next.add(sig);
      saveReviewedSignatures(reviewedStorageKey, next);
      return next;
    });
  };

  const resetReviewedPairs = () => {
    const next = new Set<string>();
    setReviewedSigs(next);
    saveReviewedSignatures(reviewedStorageKey, next);
  };

  const from = start === '' ? bounds.min : start;
  const to = end === '' ? bounds.max : end;
  const frames = useMemo(() => (dataset?.frames ?? []).filter((frame) => Number(frame.id) >= from && Number(frame.id) <= to), [dataset, from, to]);
  const maskCount = useMemo(() => frames.reduce((sum, frame) => sum + frame.boxes.filter((box) => box.shapeType === 'mask' && !box.outside).length, 0), [frames]);
  const pairKey = (pair: MaskOverlapPair) => `${pair.frameId}:${pair.first.id}:${pair.second.id}`;
  const rawResults = results ?? [];
  const reviewedCount = useMemo(
    () => rawResults.filter((pair) => reviewedSigs.has(getMaskPairSignature(pair))).length,
    [rawResults, reviewedSigs]
  );
  const visibleResults = useMemo(
    () => rawResults.filter((pair) => !reviewedSigs.has(getMaskPairSignature(pair))).slice(0, 1000),
    [rawResults, reviewedSigs]
  );
  const selectedPairIndex = useMemo(() => {
    if (!visibleResults.length) return -1;
    const idx = visibleResults.findIndex((pair) => pairKey(pair) === selectedPairKey);
    return idx >= 0 ? idx : 0;
  }, [visibleResults, selectedPairKey]);
  const selectedPair = selectedPairIndex >= 0 ? visibleResults[selectedPairIndex] : null;
  const previewFrame: CVATFrameData | null = selectedPair ? dataset?.frames.find((frame) => frame.id === selectedPair.frameId) ?? null : null;
  const previewMaskA: CVATBox | undefined = previewFrame?.boxes.find((box) => box.id === selectedPair?.first.id);
  const previewMaskB: CVATBox | undefined = previewFrame?.boxes.find((box) => box.id === selectedPair?.second.id);
  const preview = useFrameImage({ selectedFrameData: previewFrame, zipEntries, manualImages, cvatFrameSource });

  useEffect(() => {
    if (!selectedPair || !previewFrame) return;
    setSelectedPairKey(pairKey(selectedPair));
  }, [selectedPair?.frameId, selectedPair?.first.id, selectedPair?.second.id]);

  useEffect(() => {
    setPreviewZoom({ scale: 1, x: 0, y: 0 });
    setInlineHideA(false);
    setInlineHideB(false);
    setConfirmDeleteId(null);
    setDeleteError(null);
  }, [selectedPair?.frameId, selectedPair?.first.id, selectedPair?.second.id]);

  useEffect(() => {
    setTrimPreview(null);
    setConfirmDeleteId(null);
  }, [previewMaskA, previewMaskB, inlineHideA, inlineHideB]);

  const openPairInImageView = (pair: MaskOverlapPair) => {
    if (!onOpenPreview || !dataset) return;
    const frame = dataset.frames.find((item) => item.id === pair.frameId);
    const maskA = frame?.boxes.find((box) => box.id === pair.first.id);
    const maskB = frame?.boxes.find((box) => box.id === pair.second.id);
    if (frame && maskA && maskB) {
      onOpenPreview({ pair, frame, maskA, maskB });
    }
  };

  const handleInlineDeleteMask = async (box: CVATBox) => {
    if (!onDeleteShape || protectedMask(box) || (box === previewMaskA ? inlineHideA : inlineHideB)) return;
    setTrimPreview(null);
    if (confirmDeleteId !== box.id) {
      setConfirmDeleteId(box.id);
      setDeleteError(null);
      return;
    }
    setDeletingId(box.id);
    setDeleteError(null);
    try {
      await onDeleteShape(box);
      setConfirmDeleteId(null);
      setResults((prev) => (prev ? prev.filter((p) => p.first.id !== box.id && p.second.id !== box.id) : prev));
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : (en ? 'Failed to delete mask.' : 'Không thể xóa mask.'));
    } finally {
      setDeletingId(null);
    }
  };

  const handleTrimOverlap = async (targetMask: CVATBox, cutterMask: CVATBox, targetTag: 'A' | 'B', cutterTag: 'A' | 'B') => {
    if (!onUpdateShape || !previewFrame || inlineHideA || inlineHideB) return;
    setConfirmDeleteId(null);
    const width = Math.max(1, Math.round(preview.imageDimensions?.width ?? previewFrame.width));
    const height = Math.max(1, Math.round(preview.imageDimensions?.height ?? previewFrame.height));
    const result = subtractMaskFromMask(targetMask, cutterMask, width, height);
    if (!result) {
      setDeleteError(
        en
          ? `Cannot trim ${targetTag} (protected, invalid, no overlap or unsafe cut).`
          : `Không thể cắt ${targetTag} (mask được bảo vệ, dữ liệu thiếu, không giao hoặc vượt giới hạn cắt).`,
      );
      return;
    }
    if (trimPreview?.target !== targetMask || trimPreview.cutter !== cutterMask ||
        trimPreview.removed !== result.removedPixels || trimPreview.remaining !== result.remainingPixels) {
      setTrimPreview({ target: targetMask, cutter: cutterMask, removed: result.removedPixels, remaining: result.remainingPixels });
      setDeleteError(null);
      return;
    }
    setTrimPreview(null);
    setTrimmingTarget(targetMask.id);
    setDeleteError(null);
    try {
      const note = en
        ? `Trimmed ${result.removedPixels.toLocaleString()} px from ${targetMask.label} #${targetMask.serverShapeId} (kept ${cutterMask.label} #${cutterMask.serverShapeId}).`
        : `Đã trừ ${result.removedPixels.toLocaleString()} px khỏi ${targetMask.label} #${targetMask.serverShapeId} (giữ nguyên ${cutterMask.label} #${cutterMask.serverShapeId}).`;
      await onUpdateShape(targetMask, result.points, note);
      setResults((prev) => (prev ? prev.filter((p) => !(p.frameId === previewFrame.id && ((p.first.id === targetMask.id && p.second.id === cutterMask.id) || (p.first.id === cutterMask.id && p.second.id === targetMask.id)))) : prev));
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : (en ? 'Failed to trim mask.' : 'Không thể cắt phần giao mask.'));
    } finally {
      setTrimmingTarget(null);
    }
    void cutterTag;
  };

  useEffect(() => {
    const viewport = previewViewportRef.current;
    if (!viewport) return;
    const zoomPreviewAtPointer = (event: WheelEvent) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const current = previewZoom;
      const scale = Math.max(1, Math.min(8, current.scale * (event.deltaY < 0 ? 1.2 : 1 / 1.2)));
      const pointerX = event.clientX - rect.left;
      const pointerY = event.clientY - rect.top;
      const x = pointerX - (pointerX - current.x) / current.scale * scale;
      const y = pointerY - (pointerY - current.y) / current.scale * scale;
      setPreviewZoom({
        scale,
        x: Math.min(0, Math.max(rect.width * (1 - scale), x)),
        y: Math.min(0, Math.max(rect.height * (1 - scale), y)),
      });
    };
    viewport.addEventListener('wheel', zoomPreviewAtPointer, { passive: false });
    return () => viewport.removeEventListener('wheel', zoomPreviewAtPointer);
  }, [previewFrame, previewZoom]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !previewFrame || !previewMaskA || !previewMaskB) return;
    const width = Math.max(1, Math.round(preview.imageDimensions?.width ?? previewFrame.width));
    const height = Math.max(1, Math.round(preview.imageDimensions?.height ?? previewFrame.height));
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, width, height);
    const drawSolidMask = (box: CVATBox, color: string) => {
      context.save();
      context.globalAlpha = 0.5;
      context.fillStyle = color;
      for (const span of getMaskSpans(box, { width, height })) context.fillRect(span.x1, span.y, span.x2 - span.x1, 1);
      context.restore();
    };
    if (!inlineHideB) {
      drawSolidMask(previewMaskB, getLabelColor(previewMaskB.label, dataset));
    }
    if (!inlineHideA) {
      const hatchSpans = getMaskSpans(previewMaskA, { width, height });
      const hatchPath = new Path2D();
      for (const span of hatchSpans) hatchPath.rect(span.x1, span.y, span.x2 - span.x1, 1);
      context.save();
      context.clip(hatchPath);
      context.strokeStyle = 'rgba(255,255,255,0.95)';
      context.lineWidth = Math.max(1.5, width / 1200);
      const spacing = Math.max(8, width / 160);
      for (let x = -height; x < width + height; x += spacing) {
        context.beginPath();
        context.moveTo(x, 0);
        context.lineTo(x + height, height);
        context.stroke();
      }
      context.restore();
    }
  }, [selectedPair, previewFrame, previewMaskA, previewMaskB, preview.imageDimensions, dataset, inlineHideA, inlineHideB]);

  useEffect(() => {
    if (!scanRequest) return;
    const worker = new Worker(new URL('../workers/maskOverlap.worker.ts', import.meta.url), { type: 'module' });
    setIsScanning(true);
    setScanError('');
    worker.onmessage = (event: MessageEvent<{ type: string; completed?: number; total?: number; pairs?: MaskOverlapPair[]; message?: string }>) => {
      if (event.data.type === 'progress') setProgress({ completed: event.data.completed ?? 0, total: event.data.total ?? 0 });
      if (event.data.type === 'done') { setResults(event.data.pairs ?? []); setIsScanning(false); worker.terminate(); }
      if (event.data.type === 'error') { setScanError(event.data.message ?? 'Không thể giải mã mask.'); setIsScanning(false); worker.terminate(); }
    };
    worker.onerror = () => { setScanError(en ? 'Mask scan failed.' : 'Quét mask thất bại.'); setIsScanning(false); worker.terminate(); };
    worker.postMessage(scanRequest);
    return () => worker.terminate();
  }, [scanRequest, en]);

  const markFiltersDirty = () => {
    setFiltersDirty(true);
  };

  const runScanWithFrames = (targetFrames: CVATFrameData[]) => {
    if (!targetFrames.length) return;
    const maskFrames: MaskFrame[] = targetFrames.map((frame) => ({
      id: frame.id,
      name: frame.name,
      width: frame.width,
      height: frame.height,
      boxes: frame.boxes
        .filter((box) => box.shapeType === 'mask' && !box.outside)
        .map((box) => ({
          id: box.id,
          label: box.label,
          xtl: box.xtl,
          ytl: box.ytl,
          xbr: box.xbr,
          ybr: box.ybr,
          maskRle: box.maskRle,
        })),
    }));
    setResults(null);
    setSelectedPairKey('');
    setScanError('');
    setFiltersDirty(false);
    setProgress({ completed: 0, total: maskFrames.length });
    setScanRequest({
      frames: maskFrames,
      threshold: scanMode === 'pixels' ? 0 : threshold,
      minIntersectionPixels: scanMode === 'percent' ? 1 : minSharedPixels,
      sameLabelOnly,
    });
  };

  const runScan = () => {
    runScanWithFrames(frames);
  };

  const datasetKey = dataset
    ? `${dataset.filename}|${dataset.cvatContext?.taskId ?? ''}|${dataset.cvatContext?.jobId ?? ''}|${dataset.frames.length}`
    : '';

  // Auto-scan once when DPM/SSEG opens with a new dataset.
  // Keep previous results alive when switching tabs or editing manual frame/filter inputs.
  useEffect(() => {
    if (!dataset || !datasetKey) {
      autoScannedKeyRef.current = '';
      setScanRequest(null);
      setResults(null);
      setSelectedPairKey('');
      setScanError('');
      setIsScanning(false);
      setFiltersDirty(false);
      setProgress({ completed: 0, total: 0 });
      return;
    }
    if (autoScannedKeyRef.current === datasetKey) return;
    autoScannedKeyRef.current = datasetKey;
    setStart('');
    setEnd('');
    const totalMasks = dataset.frames.reduce((sum, frame) => sum + frame.boxes.filter((box) => box.shapeType === 'mask' && !box.outside).length, 0);
    if (totalMasks > 0) {
      runScanWithFrames(dataset.frames);
    } else {
      setResults([]);
      setSelectedPairKey('');
      setFiltersDirty(false);
    }
  }, [datasetKey]);

  const progressPct = progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0;

  return (
    <section className="flex flex-col gap-3">
      {/* Header + Scan Controls */}
      <div className="dt-panel overflow-hidden">
        <div className="dt-panel-header bg-[var(--bg-surface-elevated)]">
          <div>
            <span className="dt-mono text-[10px] font-semibold uppercase tracking-widest text-[var(--accent-text)]">
              PROJECT / DPM · SSEG
            </span>
            <h1 className="text-base font-bold text-[var(--text-primary)]">
              {en ? 'Mask overlap check' : 'Kiểm tra chồng lấn mask'}
            </h1>
          </div>
          <div className="dt-mono text-xs text-[var(--text-secondary)]" role="status">
            {isScanning
              ? en
                ? `Scanning ${progress.completed}/${progress.total} frames…`
                : `Đang quét ${progress.completed}/${progress.total} frame…`
              : results === null
                ? en
                  ? `${frames.length.toLocaleString()} frames · ${maskCount.toLocaleString()} masks`
                  : `${frames.length.toLocaleString()} frame · ${maskCount.toLocaleString()} mask`
                : en
                  ? `${results.length.toLocaleString()} overlapping pairs`
                  : `${results.length.toLocaleString()} cặp mask bị chồng lấn`}
          </div>
        </div>

        {!dataset ? (
          <div className="p-6 text-center text-xs text-[var(--text-secondary)]">
            {en ? 'Open a dataset in the Home tab first.' : 'Hãy mở dataset ở Trang chính trước.'}
          </div>
        ) : (
          <div className="space-y-3 p-3.5">
            <div className="flex flex-wrap items-center gap-2.5 text-xs">
              {/* Frame range group */}
              <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1.5">
                <span className="dt-mono text-[11px] font-medium text-[var(--text-secondary)]">
                  Frame {bounds.min}–{bounds.max}
                </span>
                <input
                  aria-label={en ? 'Start frame' : 'Frame bắt đầu'}
                  type="number"
                  min={bounds.min}
                  max={bounds.max}
                  value={start}
                  placeholder={String(bounds.min)}
                  onChange={(event) => {
                    setStart(event.target.value === '' ? '' : Number(event.target.value));
                    markFiltersDirty();
                  }}
                  className="dt-input dt-input-sm dt-mono w-20"
                />
                <span className="text-[var(--text-muted)]">→</span>
                <input
                  aria-label={en ? 'End frame' : 'Frame kết thúc'}
                  type="number"
                  min={bounds.min}
                  max={bounds.max}
                  value={end}
                  placeholder={String(bounds.max)}
                  onChange={(event) => {
                    setEnd(event.target.value === '' ? '' : Number(event.target.value));
                    markFiltersDirty();
                  }}
                  className="dt-input dt-input-sm dt-mono w-20"
                />
              </div>

              {/* Scan mode & thresholds */}
              <label className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                <span className="font-medium">{en ? 'Scan by' : 'Quét theo'}</span>
                <select
                  className="dt-select dt-select-sm"
                  value={scanMode}
                  onChange={(event) => {
                    setScanMode(event.target.value as typeof scanMode);
                    markFiltersDirty();
                  }}
                >
                  <option value="both">{en ? 'Both conditions' : 'Cả hai điều kiện'}</option>
                  <option value="pixels">{en ? 'Shared pixels only' : 'Chỉ số điểm ảnh'}</option>
                  <option value="percent">{en ? 'Overlap percentage only' : 'Chỉ tỷ lệ chồng lấn'}</option>
                </select>
              </label>

              <label className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                <input
                  type="number"
                  min="1"
                  disabled={scanMode === 'percent'}
                  value={minSharedPixels}
                  onChange={(event) => {
                    setMinSharedPixels(Math.max(1, Number(event.target.value)));
                    markFiltersDirty();
                  }}
                  className="dt-input dt-input-sm dt-mono w-18"
                />
                <span>{en ? 'shared px min' : 'điểm ảnh tối thiểu'}</span>
              </label>

              <label className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                <input
                  type="number"
                  min="0"
                  max="100"
                  disabled={scanMode === 'pixels'}
                  value={threshold}
                  onChange={(event) => {
                    setThreshold(Math.max(0, Math.min(100, Number(event.target.value))));
                    markFiltersDirty();
                  }}
                  className="dt-input dt-input-sm dt-mono w-16"
                />
                <span>% {en ? 'of smaller mask' : 'diện tích mask nhỏ'}</span>
              </label>

              <label className="flex cursor-pointer items-center gap-1.5 text-[var(--text-primary)]">
                <input
                  type="checkbox"
                  checked={sameLabelOnly}
                  onChange={(event) => {
                    setSameLabelOnly(event.target.checked);
                    markFiltersDirty();
                  }}
                  className="h-4 w-4 accent-[var(--accent-primary)]"
                />
                <span>{en ? 'Same label only' : 'Chỉ so sánh cùng nhãn'}</span>
              </label>

              <div className="ml-auto flex items-center gap-2">
                {filtersDirty && !isScanning && (
                  <span className="rounded-md border border-[var(--status-warning-border)] bg-[var(--status-warning-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--status-warning-text)]">
                    {en ? 'Filters changed — click Scan' : 'Đã đổi điều kiện — nhấn Scan lại'}
                  </span>
                )}
                <button
                  type="button"
                  onClick={runScan}
                  disabled={isScanning || !frames.length}
                  className={`dt-btn dt-btn-primary dt-btn-sm ${filtersDirty && !isScanning ? 'ring-2 ring-[var(--status-warning)]' : ''}`}
                >
                  {isScanning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="h-3.5 w-3.5" />}
                  {isScanning ? (en ? 'Scanning…' : 'Đang quét…') : en ? 'Scan' : 'Quét lỗi'}
                </button>
              </div>
            </div>

            {isScanning && (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-elevated)]">
                <div
                  className="h-full bg-[var(--accent-primary)] transition-all duration-150"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            )}

            {scanError && (
              <p
                role="alert"
                className="rounded-lg border border-[var(--status-danger-border)] bg-[var(--status-danger-subtle)] px-3 py-2 text-xs font-medium text-[var(--status-danger-text)]"
              >
                {scanError}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Results Split Pane */}
      {dataset && (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12 lg:items-start">
          {/* Left: Issues Table */}
          <section className="dt-panel flex flex-col overflow-hidden lg:col-span-5">
            <div className="dt-panel-header bg-[var(--bg-surface-elevated)]">
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                {en ? 'Issues' : 'Danh sách lỗi'} ({(results ?? []).length.toLocaleString()})
              </h3>
              {(results?.length ?? 0) > 1000 && (
                <span className="text-[11px] text-[var(--text-muted)]">
                  {en ? 'First 1,000 pairs shown.' : 'Hiển thị 1.000 cặp đầu.'}
                </span>
              )}
            </div>

            <div className="dt-table-wrap max-h-[62vh] rounded-none border-0">
              <table className="dt-table">
                <thead>
                  <tr>
                    <th>Frame</th>
                    <th>Mask A</th>
                    <th>Mask B</th>
                    <th className="text-right">{en ? 'Pixels' : 'Pixel giao'}</th>
                    <th className="text-right">{en ? 'Smaller' : 'Mask nhỏ'}</th>
                    <th className="text-right">IoU</th>
                  </tr>
                </thead>
                <tbody>
                  {(results ?? []).slice(0, 1000).map((pair, index) => {
                    const isSelected = pairKey(pair) === pairKey(selectedPair ?? pair);
                    return (
                      <tr
                        key={`${pair.frameId}-${pair.first.id}-${pair.second.id}-${index}`}
                        onClick={() => setSelectedPairKey(pairKey(pair))}
                        onDoubleClick={() => {
                          setSelectedPairKey(pairKey(pair));
                          openPairInImageView(pair);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            setSelectedPairKey(pairKey(pair));
                            openPairInImageView(pair);
                          } else if (event.key === ' ') {
                            event.preventDefault();
                            setSelectedPairKey(pairKey(pair));
                          }
                        }}
                        tabIndex={0}
                        aria-selected={isSelected}
                        className={`cursor-pointer ${isSelected ? 'is-selected' : ''}`}
                      >
                        <td className="dt-mono font-semibold">{pair.frameId}</td>
                        <td className="text-xs">
                          <span className="font-medium">{pair.first.label}</span>{' '}
                          <span className="dt-mono text-[10px] text-[var(--text-muted)]">#{pair.first.id}</span>
                        </td>
                        <td className="text-xs">
                          <span className="font-medium">{pair.second.label}</span>{' '}
                          <span className="dt-mono text-[10px] text-[var(--text-muted)]">#{pair.second.id}</span>
                        </td>
                        <td className="dt-mono text-right">{pair.intersectionPixels.toLocaleString()}</td>
                        <td className="dt-mono text-right font-semibold text-[var(--status-warning-text)]">
                          {pair.overlapOfSmaller.toFixed(2)}%
                        </td>
                        <td className="dt-mono text-right text-[var(--text-secondary)]">
                          {pair.iou.toFixed(2)}%
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {results?.length === 0 && (
                <p className="py-10 text-center text-xs text-[var(--text-muted)]">
                  {en
                    ? 'No mask overlaps found for the selected frames and rules.'
                    : 'Không có mask giao nhau theo frame và quy tắc đã chọn.'}
                </p>
              )}
              {results === null && !isScanning && (
                <p className="py-10 text-center text-xs text-[var(--text-muted)]">
                  {en ? 'Click Scan to inspect mask overlaps.' : 'Bấm Quét lỗi để kiểm tra chồng lấn mask.'}
                </p>
              )}
            </div>
          </section>

          {/* Right: Sticky Mask Canvas Preview */}
          <section className="dt-panel overflow-hidden lg:sticky lg:top-0 lg:col-span-7">
            {selectedPair && previewFrame ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3.5 py-2.5 text-xs">
                  <div className="flex items-center gap-2">
                    <strong className="dt-mono text-[var(--text-primary)]">{`Frame ${selectedPair.frameId}`}</strong>
                    <span className="dt-mono rounded border border-[var(--status-warning-border)] bg-[var(--status-warning-subtle)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--status-warning-text)]">
                      {selectedPair.intersectionPixels.toLocaleString()} px · {selectedPair.overlapOfSmaller.toFixed(1)}%
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setInlineHideA((v) => !v)}
                      title={inlineHideA ? (en ? 'Show Mask A' : 'Hiện Mask A') : (en ? 'Hide Mask A' : 'Ẩn Mask A')}
                      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] transition ${
                        inlineHideA
                          ? 'border-[var(--border-subtle)] bg-transparent text-[var(--text-muted)] line-through opacity-60'
                          : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)]'
                      }`}
                    >
                      <i
                        className="inline-block h-2.5 w-2.5 rounded-xs border border-[var(--text-primary)]"
                        style={{ backgroundImage: 'repeating-linear-gradient(135deg, transparent 0 2px, currentColor 2px 3px)' }}
                      />
                      {selectedPair.first.label}
                      {inlineHideA ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => setInlineHideB((v) => !v)}
                      title={inlineHideB ? (en ? 'Show Mask B' : 'Hiện Mask B') : (en ? 'Hide Mask B' : 'Ẩn Mask B')}
                      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] transition ${
                        inlineHideB
                          ? 'border-[var(--border-subtle)] bg-transparent text-[var(--text-muted)] line-through opacity-60'
                          : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)]'
                      }`}
                    >
                      <i
                        className="inline-block h-2.5 w-2.5 rounded-xs"
                        style={{ backgroundColor: getLabelColor(selectedPair.second.label, dataset) }}
                      />
                      {selectedPair.second.label}
                      {inlineHideB ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                    </button>
                    {previewZoom.scale > 1 && (
                      <button
                        type="button"
                        onClick={() => setPreviewZoom({ scale: 1, x: 0, y: 0 })}
                        className="dt-btn dt-btn-secondary dt-btn-sm h-6 px-2"
                      >
                        <RotateCcw className="h-3 w-3" /> {Math.round(previewZoom.scale * 100)}%
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => markPairReviewed(selectedPair)}
                      className="dt-btn dt-btn-secondary dt-btn-sm h-6 px-2"
                      title={en ? 'Mark as reviewed and hide (reappears only if changed and still overlapping)' : 'Đánh dấu đã kiểm tra và ẩn (chỉ hiện lại nếu thay đổi và vẫn còn lỗi)'}
                    >
                      <CheckCircle2 className="h-3 w-3 text-emerald-500" />
                      {en ? 'Reviewed' : 'Đã kiểm tra'}
                    </button>
                    {reviewedCount > 0 && (
                      <button
                        type="button"
                        onClick={resetReviewedPairs}
                        className="dt-btn dt-btn-secondary dt-btn-sm h-6 px-2 text-[11px]"
                        title={en ? `Show ${reviewedCount} reviewed items again` : `Hiện lại ${reviewedCount} mục đã kiểm tra`}
                      >
                        <RotateCcw className="h-3 w-3" />
                        {en ? `Restore (${reviewedCount})` : `Hiện lại (${reviewedCount})`}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => openPairInImageView(selectedPair)}
                      className="dt-btn dt-btn-primary dt-btn-sm h-6 px-2"
                      title={en ? 'Open in ImageView and zoom to mask overlap' : 'Mở trên ImageView và zoom đúng vị trí chồng lấn'}
                    >
                      <Maximize2 className="h-3 w-3" />
                      {en ? 'Preview' : 'Mở Preview'}
                    </button>
                  </div>
                </div>

                <div className="bg-[var(--bg-viewport)]">
                  <div
                    className="relative mx-auto w-full overflow-hidden"
                    ref={previewViewportRef}
                    onDoubleClick={() => setPreviewZoom({ scale: 1, x: 0, y: 0 })}
                    title={en ? 'Scroll to zoom; double-click to fit' : 'Cuộn chuột để zoom; nhấp đúp để vừa khung'}
                    style={{
                      aspectRatio: `${preview.imageDimensions?.width ?? previewFrame.width}/${preview.imageDimensions?.height ?? previewFrame.height}`,
                      maxHeight: '66vh',
                    }}
                  >
                    <div
                      className="absolute inset-0"
                      style={{
                        transform: `translate(${previewZoom.x}px, ${previewZoom.y}px) scale(${previewZoom.scale})`,
                        transformOrigin: 'top left',
                      }}
                    >
                      {preview.currentImageSrc ? (
                        <img
                          src={preview.currentImageSrc}
                          alt={`${en ? 'Frame' : 'Khung hình'} ${selectedPair.frameId}`}
                          className="absolute inset-0 h-full w-full object-fill"
                          style={{ imageRendering: 'pixelated' }}
                        />
                      ) : (
                        <div className="absolute inset-0 grid place-items-center text-xs text-slate-400">
                          {preview.imageLoading
                            ? en ? 'Loading frame…' : 'Đang tải frame…'
                            : preview.imageError ?? (en ? 'Frame image unavailable' : 'Không tải được ảnh frame')}
                        </div>
                      )}
                      <canvas
                        ref={canvasRef}
                        className="pointer-events-none absolute inset-0 h-full w-full"
                        style={{ imageRendering: 'pixelated' }}
                      />
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3.5 py-2 text-[11px] text-[var(--text-muted)]">
                  <span>
                    {en
                      ? 'Scroll to zoom; double-click to fit. Click Preview to open and zoom in ImageView.'
                      : 'Cuộn chuột để zoom; nhấp đúp để vừa khung. Nhấn Mở Preview để soi chi tiết trong ImageView.'}
                  </span>
                  {(onUpdateShape || onDeleteShape) && previewMaskA && previewMaskB && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {onUpdateShape &&
                        previewMaskA.annotationKind === 'shape' &&
                        previewMaskB.annotationKind === 'shape' &&
                        Number.isInteger(previewMaskA.serverShapeId) &&
                        Number.isInteger(previewMaskB.serverShapeId) && (
                          <>
                            <button
                              type="button"
                              disabled={inlineHideA || inlineHideB || deletingId !== null || trimmingTarget !== null}
                              onClick={() => void handleTrimOverlap(previewMaskA, previewMaskB, 'A', 'B')}
                              className="dt-btn dt-btn-secondary dt-btn-sm h-6 px-2 text-[10.5px]"
                              title={en ? 'Subtract Mask B pixels from Mask A (keep B intact)' : 'Trừ phần giao của B ra khỏi Mask A (giữ nguyên B)'}
                            >
                              {trimmingTarget === previewMaskA.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Scissors className="h-3 w-3" />}
                              {trimPreview?.target === previewMaskA ? (
                                (en ? 'Confirm removal · ' : 'Xác nhận bỏ · ') + trimPreview.removed + ' px'
                              ) : (en ? 'Trim A' : 'Trừ khỏi A')}
                            </button>
                            <button
                              type="button"
                              disabled={inlineHideA || inlineHideB || deletingId !== null || trimmingTarget !== null}
                              onClick={() => void handleTrimOverlap(previewMaskB, previewMaskA, 'B', 'A')}
                              className="dt-btn dt-btn-secondary dt-btn-sm h-6 px-2 text-[10.5px]"
                              title={en ? 'Subtract Mask A pixels from Mask B (keep A intact)' : 'Trừ phần giao của A ra khỏi Mask B (giữ nguyên A)'}
                            >
                              {trimmingTarget === previewMaskB.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Scissors className="h-3 w-3" />}
                              {trimPreview?.target === previewMaskB ? (
                                (en ? 'Confirm removal · ' : 'Xác nhận bỏ · ') + trimPreview.removed + ' px'
                              ) : (en ? 'Trim B' : 'Trừ khỏi B')}
                            </button>
                          </>
                        )}
                      {onDeleteShape && [previewMaskA, previewMaskB].map((box, idx) => {
                        const isConfirm = confirmDeleteId === box.id;
                        const isDeleting = deletingId === box.id;
                        const canDel = !protectedMask(box) && !(idx === 0 ? inlineHideA : inlineHideB) && box.annotationKind === 'shape' && Number.isInteger(box.serverShapeId);
                        if (!canDel) return null;
                        const tag = idx === 0 ? 'A' : 'B';
                        return (
                          <button
                            key={box.id}
                            type="button"
                            disabled={deletingId !== null || trimmingTarget !== null}
                            onClick={() => void handleInlineDeleteMask(box)}
                            className={`dt-btn dt-btn-sm h-6 px-2 text-[10.5px] ${isConfirm ? 'dt-btn-danger' : 'dt-btn-secondary'}`}
                            title={en ? `Delete Mask ${tag} (#${box.serverShapeId})` : `Xóa Mask ${tag} (#${box.serverShapeId})`}
                          >
                            {isDeleting ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                            {isConfirm
                              ? (en ? `Confirm delete ${tag}?` : `Xác nhận xóa ${tag}?`)
                              : (en ? `Delete ${tag} #${box.serverShapeId}` : `Xóa ${tag} #${box.serverShapeId}`)}
                          </button>
                        );
                      })}
                      {confirmDeleteId && !deletingId && (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="dt-btn dt-btn-secondary dt-btn-sm h-6 px-1.5 text-[10.5px]"
                        >
                          {en ? 'Cancel' : 'Hủy'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {deleteError && (
                  <p role="alert" className="border-t border-[var(--status-danger-border)] bg-[var(--status-danger-subtle)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--status-danger-text)]">
                    {deleteError}
                  </p>
                )}
              </>
            ) : (
              <div className="grid min-h-[280px] place-items-center p-6 text-center text-xs text-[var(--text-muted)]">
                {isScanning
                  ? en ? 'Results will appear after the scan.' : 'Preview sẽ hiện sau khi quét xong.'
                  : en ? 'Scan, then select an issue to preview.' : 'Quét rồi chọn lỗi để xem preview.'}
              </div>
            )}
          </section>
        </div>
      )}
    </section>
  );
}

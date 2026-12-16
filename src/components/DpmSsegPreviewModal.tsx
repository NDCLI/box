import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Layers,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Square,
  Target,
  Trash2,
  X,
} from 'lucide-react';
import CustomZoomPanPinch, { type ZoomControls } from './CustomZoomPanPinch';
import type { CVATBox, CVATDataset, CVATFrameData } from '../types';
import type { MaskOverlapPair } from '../utils/maskOverlap';
import { getMaskSpans } from '../utils/maskOverlap';
import { getLabelColor } from '../constants/colors';
import type { Locale } from '../i18n/LocaleProvider';

interface DpmSsegPreviewModalProps {
  pair: MaskOverlapPair;
  frame: CVATFrameData;
  dataset: CVATDataset;
  locale: Locale;
  currentImageSrc: string | null;
  imageLoading: boolean;
  imageError: string | null;
  imageDimensions: { width: number; height: number } | null;
  pairPosition: { index: number; total: number };
  onPrevPair?: () => void;
  onNextPair?: () => void;
  onDeleteShape?: (box: CVATBox) => Promise<void>;
  onClose: () => void;
}

export default function DpmSsegPreviewModal({
  pair,
  frame,
  dataset,
  locale,
  currentImageSrc,
  imageLoading,
  imageError,
  imageDimensions,
  pairPosition,
  onPrevPair,
  onNextPair,
  onDeleteShape,
  onClose,
}: DpmSsegPreviewModalProps) {
  const en = locale === 'en';
  const transformComponentRef = useRef<ZoomControls | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [hiddenBoxIds, setHiddenBoxIds] = useState<Set<string>>(() => new Set());
  const [showOtherObjects, setShowOtherObjects] = useState(false);
  const [showBoundingBoxes, setShowBoundingBoxes] = useState(true);
  const [showOverlapHighlight, setShowOverlapHighlight] = useState(true);
  const [showHatchOnA, setShowHatchOnA] = useState(false);
  const [maskOpacity, setMaskOpacity] = useState(0.5);
  const [hideAllTemporarily, setHideAllTemporarily] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const imageWidth = Math.max(1, Math.round(imageDimensions?.width ?? frame.width));
  const imageHeight = Math.max(1, Math.round(imageDimensions?.height ?? frame.height));

  const maskA = useMemo(
    () => frame.boxes.find((box) => box.id === pair.first.id),
    [frame.boxes, pair.first.id],
  );
  const maskB = useMemo(
    () => frame.boxes.find((box) => box.id === pair.second.id),
    [frame.boxes, pair.second.id],
  );
  const otherObjects = useMemo(
    () => frame.boxes.filter((box) => !box.outside && box.id !== pair.first.id && box.id !== pair.second.id),
    [frame.boxes, pair.first.id, pair.second.id],
  );

  // Reset per-pair hidden state when switching pairs
  useEffect(() => {
    setHiddenBoxIds(new Set());
    setConfirmDeleteId(null);
    setDeleteError(null);
  }, [pair.frameId, pair.first.id, pair.second.id]);

  const handleDeleteMask = async (box: CVATBox) => {
    if (!onDeleteShape) return;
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
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : (en ? 'Failed to delete mask.' : 'Không thể xóa mask.'));
    } finally {
      setDeletingId(null);
    }
  };

  const toggleBoxVisibility = (boxId: string) => {
    setHiddenBoxIds((prev) => {
      const next = new Set(prev);
      if (next.has(boxId)) next.delete(boxId);
      else next.add(boxId);
      return next;
    });
  };

  const pairBounds = useMemo(() => {
    const boxes = [maskA, maskB].filter((b): b is CVATBox => Boolean(b));
    if (boxes.length === 0) return null;
    const pad = 48;
    const minX = Math.min(...boxes.map((b) => b.xtl));
    const minY = Math.min(...boxes.map((b) => b.ytl));
    const maxX = Math.max(...boxes.map((b) => b.xbr));
    const maxY = Math.max(...boxes.map((b) => b.ybr));
    return {
      x: Math.max(0, minX - pad),
      y: Math.max(0, minY - pad),
      width: Math.min(imageWidth, maxX + pad) - Math.max(0, minX - pad),
      height: Math.min(imageHeight, maxY + pad) - Math.max(0, minY - pad),
    };
  }, [maskA, maskB, imageWidth, imageHeight]);

  const zoomToOverlap = () => {
    transformComponentRef.current?.zoomToElement('dpm-overlap-bounds', undefined, 400, 'easeOut');
  };

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;

      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'ArrowLeft' && onPrevPair) {
        event.preventDefault();
        onPrevPair();
      } else if (event.key === 'ArrowRight' && onNextPair) {
        event.preventDefault();
        onNextPair();
      } else if (event.key === '1' && maskA) {
        event.preventDefault();
        toggleBoxVisibility(maskA.id);
      } else if (event.key === '2' && maskB) {
        event.preventDefault();
        toggleBoxVisibility(maskB.id);
      } else if (event.key === '3') {
        event.preventDefault();
        setShowOverlapHighlight((v) => !v);
      } else if (event.key === '4') {
        event.preventDefault();
        setShowOtherObjects((v) => !v);
      } else if (event.key.toLowerCase() === 'z') {
        event.preventDefault();
        zoomToOverlap();
      } else if (event.code === 'Space') {
        event.preventDefault();
        setHideAllTemporarily(true);
      }
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') {
        setHideAllTemporarily(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [onClose, onPrevPair, onNextPair, maskA, maskB]);

  // Render masks onto canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = imageWidth;
    canvas.height = imageHeight;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, imageWidth, imageHeight);

    if (hideAllTemporarily) return;

    const dims = { width: imageWidth, height: imageHeight };

    const drawMaskFill = (box: CVATBox, color: string, alpha: number) => {
      context.save();
      context.globalAlpha = alpha;
      context.fillStyle = color;
      const spans = getMaskSpans(box, dims);
      for (const span of spans) {
        context.fillRect(span.x1, span.y, span.x2 - span.x1, 1);
      }
      context.restore();
      return spans;
    };

    // 1. Optional other masks in the frame
    if (showOtherObjects) {
      for (const obj of otherObjects) {
        if (obj.shapeType !== 'mask' || hiddenBoxIds.has(obj.id)) continue;
        drawMaskFill(obj, getLabelColor(obj.label, dataset), Math.max(0.15, maskOpacity * 0.55));
      }
    }

    const aVisible = Boolean(maskA && !hiddenBoxIds.has(maskA.id));
    const bVisible = Boolean(maskB && !hiddenBoxIds.has(maskB.id));

    // 2. Mask B
    const spansB = bVisible && maskB
      ? drawMaskFill(maskB, getLabelColor(maskB.label, dataset), maskOpacity)
      : null;

    // 3. Mask A
    let spansA: ReturnType<typeof getMaskSpans> | null = null;
    if (aVisible && maskA) {
      spansA = drawMaskFill(maskA, getLabelColor(maskA.label, dataset), maskOpacity);
      if (showHatchOnA && spansA.length > 0) {
        const hatchPath = new Path2D();
        for (const span of spansA) hatchPath.rect(span.x1, span.y, span.x2 - span.x1, 1);
        context.save();
        context.clip(hatchPath);
        context.strokeStyle = 'rgba(255,255,255,0.85)';
        context.lineWidth = Math.max(1.5, imageWidth / 1200);
        const spacing = Math.max(8, imageWidth / 160);
        for (let x = -imageHeight; x < imageWidth + imageHeight; x += spacing) {
          context.beginPath();
          context.moveTo(x, 0);
          context.lineTo(x + imageHeight, imageHeight);
          context.stroke();
        }
        context.restore();
      }
    }

    // 4. Exact overlap highlight (when both masks are visible or highlight is on)
    if (showOverlapHighlight && maskA && maskB && (aVisible || bVisible)) {
      const aSpans = spansA ?? getMaskSpans(maskA, dims);
      const bSpans = spansB ?? getMaskSpans(maskB, dims);
      const bByY = new Map<number, { x1: number; x2: number }[]>();
      for (const s of bSpans) {
        const list = bByY.get(s.y);
        if (list) list.push(s);
        else bByY.set(s.y, [s]);
      }
      context.save();
      context.fillStyle = 'rgba(244, 63, 94, 0.85)';
      for (const sa of aSpans) {
        const row = bByY.get(sa.y);
        if (!row) continue;
        for (const sb of row) {
          const x1 = Math.max(sa.x1, sb.x1);
          const x2 = Math.min(sa.x2, sb.x2);
          if (x2 > x1) {
            context.fillRect(x1, sa.y, x2 - x1, 1);
          }
        }
      }
      context.restore();
    }
  }, [
    imageWidth,
    imageHeight,
    maskA,
    maskB,
    otherObjects,
    hiddenBoxIds,
    showOtherObjects,
    showOverlapHighlight,
    showHatchOnA,
    maskOpacity,
    hideAllTemporarily,
    dataset,
  ]);

  const aHidden = Boolean(maskA && hiddenBoxIds.has(maskA.id));
  const bHidden = Boolean(maskB && hiddenBoxIds.has(maskB.id));

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-[#080d14]/95 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={en ? 'Mask overlap preview' : 'Xem trước chồng lấn mask'}
    >
      {/* Top Bar */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-950/95 px-4 py-2.5 text-xs text-slate-200">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 font-semibold text-white">
            <Layers className="h-4 w-4 text-sky-400" />
            <span className="dt-mono">Frame {pair.frameId}</span>
          </span>
          <span className="dt-mono rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-300">
            {pair.intersectionPixels.toLocaleString()} px · {pair.overlapOfSmaller.toFixed(1)}% · IoU {pair.iou.toFixed(1)}%
          </span>
          <span className="dt-mono text-[11px] text-slate-400">
            {pairPosition.index + 1} / {pairPosition.total}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onPrevPair}
            disabled={!onPrevPair}
            title={en ? 'Previous issue (←)' : 'Lỗi trước (←)'}
            className="dt-btn dt-btn-secondary dt-btn-sm"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            {en ? 'Prev' : 'Trước'}
          </button>
          <button
            type="button"
            onClick={onNextPair}
            disabled={!onNextPair}
            title={en ? 'Next issue (→)' : 'Lỗi sau (→)'}
            className="dt-btn dt-btn-secondary dt-btn-sm"
          >
            {en ? 'Next' : 'Sau'}
            <ChevronRight className="h-3.5 w-3.5" />
          </button>

          <span className="mx-1 h-4 w-px bg-slate-800" />

          <button
            type="button"
            onClick={zoomToOverlap}
            title={en ? 'Zoom to overlap (Z)' : 'Phóng to vùng chồng lấn (Z)'}
            className="dt-btn dt-btn-secondary dt-btn-sm"
          >
            <Target className="h-3.5 w-3.5" />
            {en ? 'Focus overlap' : 'Zoom vùng lỗi'}
          </button>

          <button
            type="button"
            onMouseDown={() => setHideAllTemporarily(true)}
            onMouseUp={() => setHideAllTemporarily(false)}
            onMouseLeave={() => setHideAllTemporarily(false)}
            title={en ? 'Hold Space to see raw image' : 'Giữ phím Space để xem ảnh gốc'}
            className={`dt-btn dt-btn-sm ${hideAllTemporarily ? 'dt-btn-primary' : 'dt-btn-secondary'}`}
          >
            {hideAllTemporarily ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            {en ? 'Raw (Space)' : 'Ảnh gốc (Space)'}
          </button>

          <button
            type="button"
            onClick={() => setInspectorOpen((v) => !v)}
            title={en ? 'Toggle inspector panel' : 'Ẩn/hiện bảng kiểm tra'}
            className="dt-btn dt-btn-secondary dt-btn-sm"
          >
            {inspectorOpen ? <PanelRightClose className="h-3.5 w-3.5" /> : <PanelRightOpen className="h-3.5 w-3.5" />}
          </button>

          <button
            type="button"
            onClick={onClose}
            title={en ? 'Close (Esc)' : 'Đóng (Esc)'}
            className="dt-btn dt-btn-secondary dt-btn-sm"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* Main Content */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Viewport */}
        <div className="relative flex-1 overflow-hidden bg-[#060a10]">
          {imageLoading && !currentImageSrc ? (
            <div className="grid h-full place-items-center text-sm text-slate-400">
              <div className="flex items-center gap-2">
                <Loader2 className="h-5 w-5 animate-spin text-sky-400" />
                {en ? 'Loading frame from server…' : 'Đang tải ảnh frame từ server…'}
              </div>
            </div>
          ) : imageError && !currentImageSrc ? (
            <div className="grid h-full place-items-center p-6 text-center text-sm text-rose-400">
              {imageError}
            </div>
          ) : (
            <CustomZoomPanPinch
              contentWidth={imageWidth}
              contentHeight={imageHeight}
              onZoomToElementRef={transformComponentRef}
            >
              {() => (
              <div
                className="relative select-none"
                style={{ width: imageWidth, height: imageHeight }}
              >
                {currentImageSrc && (
                  <img
                    src={currentImageSrc}
                    alt={`Frame ${pair.frameId}`}
                    draggable={false}
                    className="block h-full w-full"
                    style={{ width: imageWidth, height: imageHeight, imageRendering: 'pixelated' }}
                  />
                )}

                {/* Mask Pixel Canvas */}
                <canvas
                  ref={canvasRef}
                  className="pointer-events-none absolute inset-0 h-full w-full"
                  style={{ imageRendering: 'pixelated' }}
                />

                {/* SVG Bounding Boxes & Focus Target */}
                <svg
                  className="pointer-events-none absolute inset-0 h-full w-full"
                  viewBox={`0 0 ${imageWidth} ${imageHeight}`}
                >
                  {pairBounds && (
                    <rect
                      id="dpm-overlap-bounds"
                      x={pairBounds.x}
                      y={pairBounds.y}
                      width={pairBounds.width}
                      height={pairBounds.height}
                      fill="none"
                      stroke="none"
                    />
                  )}

                  {!hideAllTemporarily && showBoundingBoxes && showOtherObjects && otherObjects.map((box) => {
                    if (hiddenBoxIds.has(box.id)) return null;
                    const color = getLabelColor(box.label, dataset);
                    return (
                      <rect
                        key={box.id}
                        x={box.xtl}
                        y={box.ytl}
                        width={Math.max(1, box.xbr - box.xtl)}
                        height={Math.max(1, box.ybr - box.ytl)}
                        fill="none"
                        stroke={color}
                        strokeWidth={1}
                        vectorEffect="non-scaling-stroke"
                        strokeDasharray="4 3"
                        opacity={0.75}
                      />
                    );
                  })}

                  {!hideAllTemporarily && showBoundingBoxes && maskB && !bHidden && (
                    <g>
                      <rect
                        x={maskB.xtl}
                        y={maskB.ytl}
                        width={Math.max(1, maskB.xbr - maskB.xtl)}
                        height={Math.max(1, maskB.ybr - maskB.ytl)}
                        fill="none"
                        stroke={getLabelColor(maskB.label, dataset)}
                        strokeWidth={1.5}
                        vectorEffect="non-scaling-stroke"
                      />
                    </g>
                  )}

                  {!hideAllTemporarily && showBoundingBoxes && maskA && !aHidden && (
                    <g>
                      <rect
                        x={maskA.xtl}
                        y={maskA.ytl}
                        width={Math.max(1, maskA.xbr - maskA.xtl)}
                        height={Math.max(1, maskA.ybr - maskA.ytl)}
                        fill="none"
                        stroke="#ffffff"
                        strokeWidth={1.5}
                        vectorEffect="non-scaling-stroke"
                        strokeDasharray="5 3"
                      />
                    </g>
                  )}
                </svg>
              </div>
              )}
            </CustomZoomPanPinch>
          )}
        </div>

        {/* Right Inspector Sidebar */}
        {inspectorOpen && (
          <aside className="flex w-80 shrink-0 flex-col border-l border-slate-800 bg-slate-950/95 text-xs text-slate-200">
            {/* Overlapping Pair Controls */}
            <div className="space-y-2.5 border-b border-slate-800 p-3.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold uppercase tracking-wider text-slate-400 text-[10px]">
                  {en ? 'Overlapping Pair' : 'Cặp mask chồng lấn'}
                </span>
                <span className="dt-mono text-[10px] text-slate-500">
                  {en ? 'Keys 1 / 2' : 'Phím 1 / 2'}
                </span>
              </div>

              {/* Mask A Card */}
              {maskA && (
                <div
                  className={`flex items-center justify-between gap-2 rounded-lg border p-2.5 transition ${
                    aHidden
                      ? 'border-slate-800 bg-slate-900/40 opacity-55'
                      : 'border-slate-700 bg-slate-900'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className="inline-block h-3 w-3 shrink-0 rounded-xs border border-white"
                        style={{
                          backgroundColor: getLabelColor(maskA.label, dataset),
                          backgroundImage: showHatchOnA
                            ? 'repeating-linear-gradient(135deg, transparent 0 2px, rgba(255,255,255,0.85) 2px 3px)'
                            : undefined,
                        }}
                      />
                      <span className="truncate font-semibold text-white">A: {maskA.label}</span>
                      <span className="dt-mono text-[10px] text-slate-400">#{maskA.id}</span>
                    </div>
                    <div className="dt-mono mt-1 text-[10px] text-slate-400">
                      [{Math.round(maskA.xtl)}, {Math.round(maskA.ytl)}, {Math.round(maskA.xbr)}, {Math.round(maskA.ybr)}]
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => toggleBoxVisibility(maskA.id)}
                      className={`dt-btn dt-btn-sm h-7 px-2 ${aHidden ? 'dt-btn-secondary' : 'dt-btn-primary'}`}
                      title={aHidden ? (en ? 'Show Mask A (1)' : 'Hiện Mask A (1)') : (en ? 'Hide Mask A (1)' : 'Ẩn Mask A (1)')}
                    >
                      {aHidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                    {onDeleteShape && maskA.annotationKind === 'shape' && Number.isInteger(maskA.serverShapeId) && (
                      <button
                        type="button"
                        disabled={deletingId !== null}
                        onClick={() => void handleDeleteMask(maskA)}
                        className={`dt-btn dt-btn-sm h-7 px-2 ${
                          confirmDeleteId === maskA.id
                            ? 'bg-rose-600 text-white hover:bg-rose-500 border-rose-500'
                            : 'dt-btn-secondary text-rose-400 hover:text-rose-300'
                        }`}
                        title={confirmDeleteId === maskA.id ? (en ? 'Click again to confirm delete' : 'Bấm lại để xác nhận xóa') : (en ? 'Delete Mask A on CVAT' : 'Xóa Mask A trên CVAT')}
                      >
                        {deletingId === maskA.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                        {confirmDeleteId === maskA.id && <span className="text-[10px]">{en ? 'Confirm' : 'Xóa?'}</span>}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Mask B Card */}
              {maskB && (
                <div
                  className={`flex items-center justify-between gap-2 rounded-lg border p-2.5 transition ${
                    bHidden
                      ? 'border-slate-800 bg-slate-900/40 opacity-55'
                      : 'border-slate-700 bg-slate-900'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className="inline-block h-3 w-3 shrink-0 rounded-xs"
                        style={{ backgroundColor: getLabelColor(maskB.label, dataset) }}
                      />
                      <span className="truncate font-semibold text-white">B: {maskB.label}</span>
                      <span className="dt-mono text-[10px] text-slate-400">#{maskB.id}</span>
                    </div>
                    <div className="dt-mono mt-1 text-[10px] text-slate-400">
                      [{Math.round(maskB.xtl)}, {Math.round(maskB.ytl)}, {Math.round(maskB.xbr)}, {Math.round(maskB.ybr)}]
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => toggleBoxVisibility(maskB.id)}
                      className={`dt-btn dt-btn-sm h-7 px-2 ${bHidden ? 'dt-btn-secondary' : 'dt-btn-primary'}`}
                      title={bHidden ? (en ? 'Show Mask B (2)' : 'Hiện Mask B (2)') : (en ? 'Hide Mask B (2)' : 'Ẩn Mask B (2)')}
                    >
                      {bHidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                    {onDeleteShape && maskB.annotationKind === 'shape' && Number.isInteger(maskB.serverShapeId) && (
                      <button
                        type="button"
                        disabled={deletingId !== null}
                        onClick={() => void handleDeleteMask(maskB)}
                        className={`dt-btn dt-btn-sm h-7 px-2 ${
                          confirmDeleteId === maskB.id
                            ? 'bg-rose-600 text-white hover:bg-rose-500 border-rose-500'
                            : 'dt-btn-secondary text-rose-400 hover:text-rose-300'
                        }`}
                        title={confirmDeleteId === maskB.id ? (en ? 'Click again to confirm delete' : 'Bấm lại để xác nhận xóa') : (en ? 'Delete Mask B on CVAT' : 'Xóa Mask B trên CVAT')}
                      >
                        {deletingId === maskB.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                        {confirmDeleteId === maskB.id && <span className="text-[10px]">{en ? 'Confirm' : 'Xóa?'}</span>}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {deleteError && (
                <p className="rounded border border-rose-500/40 bg-rose-500/15 px-2.5 py-1.5 text-[11px] text-rose-300">
                  {deleteError}
                </p>
              )}
            </div>

            {/* Display Options */}
            <div className="space-y-2.5 border-b border-slate-800 p-3.5">
              <div className="font-semibold uppercase tracking-wider text-slate-400 text-[10px]">
                {en ? 'Display Controls' : 'Hiển thị'}
              </div>

              <label className="block space-y-1">
                <div className="flex justify-between text-[11px] text-slate-300">
                  <span>{en ? 'Mask opacity' : 'Độ mờ mask'}</span>
                  <span className="dt-mono">{Math.round(maskOpacity * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(maskOpacity * 100)}
                  onChange={(e) => setMaskOpacity(Number(e.target.value) / 100)}
                  className="w-full accent-sky-400"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between text-[11px] text-slate-300">
                <span className="flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-2.5 rounded-xs bg-rose-500" />
                  {en ? 'Highlight overlap pixels (3)' : 'Tô đỏ vùng giao nhau (3)'}
                </span>
                <input
                  type="checkbox"
                  checked={showOverlapHighlight}
                  onChange={(e) => setShowOverlapHighlight(e.target.checked)}
                  className="h-3.5 w-3.5 accent-rose-500"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between text-[11px] text-slate-300">
                <span className="flex items-center gap-1.5">
                  <Square className="h-3 w-3 text-slate-400" />
                  {en ? 'Show bounding boxes' : 'Hiện khung viền box'}
                </span>
                <input
                  type="checkbox"
                  checked={showBoundingBoxes}
                  onChange={(e) => setShowBoundingBoxes(e.target.checked)}
                  className="h-3.5 w-3.5 accent-sky-400"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between text-[11px] text-slate-300">
                <span>{en ? 'Hatch pattern on Mask A' : 'Kẻ sọc chéo Mask A'}</span>
                <input
                  type="checkbox"
                  checked={showHatchOnA}
                  onChange={(e) => setShowHatchOnA(e.target.checked)}
                  className="h-3.5 w-3.5 accent-sky-400"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between text-[11px] text-slate-300">
                <span>{en ? `Other objects in frame (${otherObjects.length}) (4)` : `Hiện các object khác (${otherObjects.length}) (4)`}</span>
                <input
                  type="checkbox"
                  checked={showOtherObjects}
                  onChange={(e) => setShowOtherObjects(e.target.checked)}
                  className="h-3.5 w-3.5 accent-sky-400"
                />
              </label>
            </div>

            {/* Other Objects List (CVAT-like) */}
            {showOtherObjects && otherObjects.length > 0 && (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-3.5">
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-semibold uppercase tracking-wider text-slate-400 text-[10px]">
                    {en ? 'Other Objects' : 'Các object khác trong frame'} ({otherObjects.length})
                  </span>
                </div>
                <div className="flex-1 space-y-1 overflow-y-auto pr-1">
                  {otherObjects.map((obj) => {
                    const hidden = hiddenBoxIds.has(obj.id);
                    return (
                      <div
                        key={obj.id}
                        className={`flex items-center justify-between gap-2 rounded border px-2 py-1.5 text-[11px] ${
                          hidden
                            ? 'border-slate-800/60 bg-slate-900/30 text-slate-500'
                            : 'border-slate-800 bg-slate-900/80 text-slate-200'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            className="inline-block h-2.5 w-2.5 shrink-0 rounded-xs"
                            style={{ backgroundColor: getLabelColor(obj.label, dataset) }}
                          />
                          <span className="truncate font-medium">{obj.label}</span>
                          <span className="dt-mono text-[10px] text-slate-500">#{obj.id}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => toggleBoxVisibility(obj.id)}
                          className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                          title={hidden ? (en ? 'Show' : 'Hiện') : (en ? 'Hide' : 'Ẩn')}
                        >
                          {hidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Footer Shortcuts Hint */}
            <div className="mt-auto border-t border-slate-800 bg-slate-900/60 px-3.5 py-2 text-[10px] text-slate-400">
              {en
                ? 'Shortcuts: ←/→ navigate · 1/2 toggle A/B · 3 overlap · 4 others · Z focus · Hold Space raw'
                : 'Phím tắt: ←/→ chuyển lỗi · 1/2 ẩn/hiện A/B · 3 vùng giao · 4 object khác · Z zoom · Giữ Space ảnh gốc'}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

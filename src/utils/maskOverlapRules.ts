import { decodeMaskToGrid, encodeGridToMaskRle, expandMaskToFrameBuffer } from './maskRle';

export type MaskOverlapMode = 'off' | 'clip_new' | 'cut_others';

export interface MaskOverlapSettings {
  fitHead?: boolean;
  rulesVersion?: number;
  mode: MaskOverlapMode;
  /** Normalized sorted label pairs, e.g. 'head|person' */
  allowedPairs: string[];
  /** Whether to also apply overlap clipping/cutting between masks of the same label */
  applySameLabel: boolean;
  /** Safety guard for every automatic operation: refuse cutting a mask if more than this % of its pixels would be removed */
  maxCutPercent: number;
}

export const MASK_OVERLAP_STORAGE_KEY = 'imageview-mask-overlap-settings';

const EXTRA_PAIRS = [
  'bus|person', 'person|truck', 'person|van',
  'bicycle|head', 'head|motorbike',
  'bus|licenseplate', 'licenseplate|truck', 'licenseplate|van',
];

export const DEFAULT_ALLOWED_OVERLAP_PAIRS: string[] = [
  'head|person',
  'bus|head',
  'car|head',
  'head|truck',
  'head|van',
  'head|vehicle',
  'licenseplate|vehicle',
  'car|licenseplate',
  'car|person',
  'person|vehicle',
  'bicycle|person',
  'motorbike|person',
  ...EXTRA_PAIRS,
];

export const DEFAULT_MASK_OVERLAP_SETTINGS: MaskOverlapSettings = {
  mode: 'clip_new',
  allowedPairs: [...DEFAULT_ALLOWED_OVERLAP_PAIRS],
  applySameLabel: false,
  maxCutPercent: 40,
  rulesVersion: 2,
};

export function normalizeLabelPair(labelA: string, labelB: string): string {
  return [labelA.trim().toLowerCase(), labelB.trim().toLowerCase()].sort().join('|');
}

export function isOverlapAllowed(
  labelA: string,
  labelB: string,
  settings: Pick<MaskOverlapSettings, 'allowedPairs' | 'applySameLabel'>,
): boolean {
  if (!knownLabel(labelA) || !knownLabel(labelB)) return true;
  const a = labelA.trim().toLowerCase();
  const b = labelB.trim().toLowerCase();
  if (a === b && !settings.applySameLabel) return true;
  const key = normalizeLabelPair(a, b);
  return key === 'head|person' || settings.allowedPairs.includes(key);
}

export function loadMaskOverlapSettings(): MaskOverlapSettings {
  try {
    const raw = localStorage.getItem(MASK_OVERLAP_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MASK_OVERLAP_SETTINGS, allowedPairs: [...DEFAULT_ALLOWED_OVERLAP_PAIRS] };
    const parsed = JSON.parse(raw) as Partial<MaskOverlapSettings>;
    const mode: MaskOverlapMode =
      parsed.mode === 'off' || parsed.mode === 'clip_new' || parsed.mode === 'cut_others'
        ? parsed.mode
        : DEFAULT_MASK_OVERLAP_SETTINGS.mode;
    const allowedPairs = Array.isArray(parsed.allowedPairs)
      ? [...new Set(parsed.allowedPairs.filter((p): p is string => typeof p === 'string' && p.includes('|')).map((p) => {
          const [x, y] = p.split('|');
          return normalizeLabelPair(x, y);
        }))]
      : [...DEFAULT_ALLOWED_OVERLAP_PAIRS];
    const applySameLabel = typeof parsed.applySameLabel === 'boolean' ? parsed.applySameLabel : false;
    const maxCutPercent =
      typeof parsed.maxCutPercent === 'number' && Number.isFinite(parsed.maxCutPercent)
        ? Math.max(5, Math.min(100, Math.round(parsed.maxCutPercent)))
        : DEFAULT_MASK_OVERLAP_SETTINGS.maxCutPercent;
    if (parsed.rulesVersion !== 2) allowedPairs.push(...EXTRA_PAIRS);
    allowedPairs.push('head|person');
    return { rulesVersion: 2, fitHead: parsed.fitHead === true, mode, allowedPairs: [...new Set(allowedPairs)], applySameLabel, maxCutPercent };
  } catch {
    return { ...DEFAULT_MASK_OVERLAP_SETTINGS, allowedPairs: [...DEFAULT_ALLOWED_OVERLAP_PAIRS] };
  }
}

export function saveMaskOverlapSettings(settings: MaskOverlapSettings): MaskOverlapSettings {
  try {
    localStorage.setItem(MASK_OVERLAP_STORAGE_KEY, JSON.stringify(settings));
  } catch { /* Storage is optional. */ }
  return settings;
}

export interface MaskLike {
  lock?: boolean;
  locked?: boolean;
  hidden?: boolean;
  outside?: boolean;
  group?: number;
  group_id?: number;
  serverPayload?: unknown;
  id?: string;
  localId?: string;
  serverShapeId?: number;
  shapeType?: string;
  label: string;
  xtl: number;
  ytl: number;
  xbr: number;
  ybr: number;
  maskRle?: number[];
}

function isSameMaskRef(a: MaskLike, b: MaskLike): boolean {
  if (a === b) return true;
  if (Number.isInteger(a.serverShapeId) && a.serverShapeId === b.serverShapeId) return true;
  if (typeof a.localId === 'string' && a.localId === b.localId) return true;
  if (typeof a.id === 'string' && a.id === b.id) return true;
  return false;
}

function knownLabel(label: string): boolean {
  return !!label?.trim() && !/^(unknown|label[\s_#-]*\d+|unlabeled)$/i.test(label.trim());
}

export function protectedMask(box: MaskLike): boolean {
  const payload = box.serverPayload as Partial<MaskLike> | undefined;
  return !!(box.lock || box.locked || box.hidden || box.outside ||
    payload?.lock || payload?.locked || payload?.hidden || payload?.outside);
}

export function validMask(box: MaskLike, width: number, height: number): boolean {
  const area = (box.xbr - box.xtl) * (box.ybr - box.ytl);
  return knownLabel(box.label) && [box.xtl, box.ytl, box.xbr, box.ybr].every(Number.isInteger) &&
    box.xtl >= 0 && box.ytl >= 0 && box.xbr <= width && box.ybr <= height &&
    box.xbr > box.xtl && box.ybr > box.ytl && area <= 40_000_000 &&
    !!box.maskRle?.length && box.maskRle.every(run => Number.isSafeInteger(run) && run >= 0) &&
    box.maskRle.reduce((sum, run) => sum + run, 0) === area;
}

export function safeRemoval(size: number, removed: number, limit: number): boolean {
  return removed > 0 && size - removed > 1 && removed * 100 <= size * Math.min(limit, 100);
}

export interface MaskReview { reasons: string[] }

function addedPixels(buffer: Uint8Array, width: number, height: number, active: MaskLike | null) {
  if (!active) return buffer;
  if (protectedMask(active) || !validMask(active, width, height)) return null;
  const original = expandMaskToFrameBuffer(active, width, height);
  for (let i = 0; i < original.length; i++) original[i] = buffer[i] && !original[i] ? 1 : 0;
  return original;
}

// Resolve the union first. Never trim a previously painted part of the active mask.
export function clipBufferAgainstOtherMasks(
  buffer: Uint8Array, frameWidth: number, frameHeight: number,
  activeLabel: string, activeMask: MaskLike | null, otherMasks: MaskLike[],
  settings: MaskOverlapSettings, review?: MaskReview,
): number {
  if (settings.mode !== 'clip_new' || !knownLabel(activeLabel)) return 0;
  const added = addedPixels(buffer, frameWidth, frameHeight, activeMask);
  if (!added) return 0;
  const remove = new Uint8Array(buffer.length);
  let pixels = 0;
  for (const other of otherMasks) {
    if (other.shapeType !== 'mask' || other.hidden || other.outside || !validMask(other, frameWidth, frameHeight)) continue;
    if (activeMask && isSameMaskRef(activeMask, other)) continue;
    if (isOverlapAllowed(activeLabel, other.label, settings)) continue;
    const grid = decodeMaskToGrid(other, frameWidth, frameHeight);
    if (!grid) continue;
    for (let y = 0; y < grid.height; y++) {
      const row = (grid.top + y) * frameWidth + grid.left;
      for (let x = 0; x < grid.width; x++) {
        if (added[row + x] && !remove[row + x] && grid.data[y * grid.width + x]) {
          remove[row + x] = 1;
          pixels++;
        }
      }
    }
  }
  if (!pixels) return 0;
  const size = buffer.reduce((sum, v) => sum + v, 0);
  if (!safeRemoval(size, pixels, settings.maxCutPercent)) {
    review?.reasons.push('Giữ nguyên vùng tô, phần giao ' + pixels + '/' + size + ' px vượt giới hạn an toàn');
    return 0;
  }
  for (let i = 0; i < buffer.length; i++) if (remove[i]) buffer[i] = 0;
  return pixels;
}

export interface MaskCutEntry<T extends MaskLike> {
  targetBox: T;
  nextBox: T;
  removedPixels: number;
}

export interface MaskCutSkipped<T extends MaskLike> {
  targetBox: T;
  reason: 'empty' | 'exceeds_threshold';
  removedPercent: number;
}

/**
 * In 'cut_others' mode: subtract pixels present in `buffer` from overlapping non-whitelisted masks,
 * refusing cuts that would wipe a mask or exceed `settings.maxCutPercent`.
 */
export function computeCutsForOtherMasks<T extends MaskLike>(
  buffer: Uint8Array,
  frameWidth: number,
  frameHeight: number,
  activeLabel: string,
  activeMask: T | null,
  otherMasks: T[],
  settings: MaskOverlapSettings,
  originalSizes?: WeakMap<T, number>,
): { cuts: MaskCutEntry<T>[]; skipped: MaskCutSkipped<T>[] } {
  const cuts: MaskCutEntry<T>[] = [];
  const skipped: MaskCutSkipped<T>[] = [];
  if (!knownLabel(activeLabel) || settings.mode !== 'cut_others' || frameWidth <= 0 || frameHeight <= 0) {
    return { cuts, skipped };
  }

  const added = addedPixels(buffer, frameWidth, frameHeight, activeMask);
  if (!added) return { cuts, skipped };
  for (let i = 0; i < otherMasks.length; i++) {
    const other = otherMasks[i];
    if (!other || other.shapeType !== 'mask' || protectedMask(other) || !validMask(other, frameWidth, frameHeight)) continue;
    if (activeMask && isSameMaskRef(activeMask, other)) continue;
    if (isOverlapAllowed(activeLabel, other.label, settings)) continue;

    const decoded = decodeMaskToGrid(other, frameWidth, frameHeight);
    if (!decoded) continue;

    let originalPixels = 0;
    let removedPixels = 0;
    for (let y = 0; y < decoded.height; y++) {
      const dstRow = (decoded.top + y) * frameWidth + decoded.left;
      const srcRow = y * decoded.width;
      for (let x = 0; x < decoded.width; x++) {
        const idx = srcRow + x;
        if (decoded.data[idx]) {
          originalPixels += 1;
          if (added[dstRow + x]) {
            decoded.data[idx] = 0;
            removedPixels += 1;
          }
        }
      }
    }

    if (removedPixels === 0) continue;

    // Carry a baseline through successive strokes of this mask editing session.
    // Undo restores the preceding box object and therefore its own baseline.
    const baseline = originalSizes?.get(other) ?? originalPixels;
    const cumulativeLoss = baseline - (originalPixels - removedPixels);
    const removedPercent = (cumulativeLoss / baseline) * 100;
    if (removedPixels >= originalPixels) {
      skipped.push({ targetBox: other, reason: 'empty', removedPercent: 100 });
      continue;
    }
    if (!safeRemoval(baseline, cumulativeLoss, settings.maxCutPercent)) {
      skipped.push({ targetBox: other, reason: 'exceeds_threshold', removedPercent });
      continue;
    }

    const encoded = encodeGridToMaskRle(decoded.data, decoded.width, decoded.height, decoded.left, decoded.top);
    if (!encoded) {
      skipped.push({ targetBox: other, reason: 'empty', removedPercent: 100 });
      continue;
    }

    const nextBox = {
      ...other,
      xtl: encoded.xtl,
      ytl: encoded.ytl,
      xbr: encoded.xbr,
      ybr: encoded.ybr,
      maskRle: encoded.maskRle,
    };
    originalSizes?.set(nextBox, baseline);
    cuts.push({ targetBox: other, nextBox, removedPixels });
  }

  return { cuts, skipped };
}

/**
 * Subtract `cutterMask` pixels from `targetMask` pixels (used by DPM/SSEG one-click trim).
 * Returns null if no overlap exists or if trimming would delete the entire target mask.
 */
export function subtractMaskFromMask(
  targetMask: MaskLike,
  cutterMask: MaskLike,
  frameWidth: number,
  frameHeight: number,
): { xtl: number; ytl: number; xbr: number; ybr: number; maskRle: number[]; points: number[]; removedPixels: number; remainingPixels: number } | null {
  if (protectedMask(targetMask) || cutterMask.hidden || cutterMask.outside ||
      !validMask(targetMask, frameWidth, frameHeight) || !validMask(cutterMask, frameWidth, frameHeight) ||
      normalizeLabelPair(targetMask.label, cutterMask.label) === 'head|person') return null;
  if (!targetMask.maskRle?.length || !cutterMask.maskRle?.length || frameWidth <= 0 || frameHeight <= 0) return null;

  const targetBuf = expandMaskToFrameBuffer(targetMask, frameWidth, frameHeight);
  const cutter = decodeMaskToGrid(cutterMask, frameWidth, frameHeight);
  if (!cutter) return null;

  let removedPixels = 0;
  for (let y = 0; y < cutter.height; y++) {
    const dstRow = (cutter.top + y) * frameWidth + cutter.left;
    const srcRow = y * cutter.width;
    for (let x = 0; x < cutter.width; x++) {
      if (cutter.data[srcRow + x] && targetBuf[dstRow + x]) {
        targetBuf[dstRow + x] = 0;
        removedPixels += 1;
      }
    }
  }
  if (removedPixels === 0) return null;

  const encoded = encodeGridToMaskRle(targetBuf, frameWidth, frameHeight, 0, 0);
  if (!encoded) return null;

  let remainingPixels = 0;
  for (let i = 0; i < targetBuf.length; i++) if (targetBuf[i]) remainingPixels += 1;

  if (!safeRemoval(remainingPixels + removedPixels, removedPixels, loadMaskOverlapSettings().maxCutPercent)) return null;
  return {
    ...encoded,
    removedPixels,
    remainingPixels,
  };
}


// Keep only the intersection with a clearly matching person.
export function fitHeadBuffer(buffer: Uint8Array, width: number, height: number, masks: MaskLike[],
  limit = 40, head: MaskLike | null = null, review?: MaskReview): number {
  if (head && (protectedMask(head) || !validMask(head, width, height))) return 0;
  const group = head?.group || head?.group_id || 0;
  let size = 0;
  for (const pixel of buffer) if (pixel) size++;
  if (!size) return 0;
  let best: ReturnType<typeof decodeMaskToGrid> = null;
  let score = 0, second = 0;
  for (const mask of masks) {
    if (mask.shapeType !== 'mask' || mask.hidden || mask.outside || mask.label?.trim().toLowerCase() !== 'person' || !validMask(mask, width, height) ||
        (group > 0 && group !== (mask.group || mask.group_id))) continue;
    const grid = decodeMaskToGrid(mask, width, height);
    if (!grid) continue;
    let overlap = 0;
    for (let y = 0; y < grid.height; y++) {
      const row = (grid.top + y) * width + grid.left;
      for (let x = 0; x < grid.width; x++) {
        if (buffer[row + x] && grid.data[y * grid.width + x]) overlap++;
      }
    }
    if (overlap > score) {
      second = score;
      score = overlap;
      best = grid;
    } else second = Math.max(second, overlap);
  }
  if (!best || score === size || score * 2 < size) return 0;
  if (score * 100 < size * 80 || second * 10 >= score * 9 || (score - second) * 100 < size * 15 ||
      !safeRemoval(size, size - score, limit)) {
    review?.reasons.push('Giữ đầu để kiểm tra: khớp ' + Math.round(score * 100 / size) + '%, ứng viên khác ' + Math.round(second * 100 / size) + '%');
    return 0;
  }
  for (let i = 0; i < buffer.length; i++) {
    if (!buffer[i]) continue;
    const x = i % width - best.left;
    const y = Math.floor(i / width) - best.top;
    if (x < 0 || y < 0 || x >= best.width || y >= best.height || !best.data[y * best.width + x]) buffer[i] = 0;
  }
  return size - score;
}

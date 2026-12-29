import { decodeMaskToGrid, encodeGridToMaskRle, expandMaskToFrameBuffer } from './maskRle';

export type MaskOverlapMode = 'off' | 'clip_new' | 'cut_others';

export interface MaskOverlapSettings {
  fitHead?: boolean;
  mode: MaskOverlapMode;
  /** Normalized sorted label pairs, e.g. 'head|person' */
  allowedPairs: string[];
  /** Whether to also apply overlap clipping/cutting between masks of the same label */
  applySameLabel: boolean;
  /** Safety guard for cut_others mode: refuse cutting a mask if more than this % of its pixels would be removed */
  maxCutPercent: number;
}

export const MASK_OVERLAP_STORAGE_KEY = 'imageview-mask-overlap-settings';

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
];

export const DEFAULT_MASK_OVERLAP_SETTINGS: MaskOverlapSettings = {
  mode: 'clip_new',
  allowedPairs: [...DEFAULT_ALLOWED_OVERLAP_PAIRS],
  applySameLabel: false,
  maxCutPercent: 40,
};

export function normalizeLabelPair(labelA: string, labelB: string): string {
  return [labelA.trim().toLowerCase(), labelB.trim().toLowerCase()].sort().join('|');
}

export function isOverlapAllowed(
  labelA: string,
  labelB: string,
  settings: Pick<MaskOverlapSettings, 'allowedPairs' | 'applySameLabel'>,
): boolean {
  const a = labelA.trim().toLowerCase();
  const b = labelB.trim().toLowerCase();
  if (a === b && !settings.applySameLabel) return true;
  const key = normalizeLabelPair(a, b);
  return settings.allowedPairs.includes(key);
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
    return { fitHead: parsed.fitHead === true, mode, allowedPairs, applySameLabel, maxCutPercent };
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

/**
 * In 'clip_new' mode: remove from `buffer` any pixel that belongs to another non-whitelisted mask.
 * Mutates `buffer` in place and returns the number of clipped pixels.
 */
export function clipBufferAgainstOtherMasks(
  buffer: Uint8Array,
  frameWidth: number,
  frameHeight: number,
  activeLabel: string,
  activeMask: MaskLike | null,
  otherMasks: MaskLike[],
  settings: MaskOverlapSettings,
): number {
  if (settings.mode !== 'clip_new' || frameWidth <= 0 || frameHeight <= 0) return 0;
  let clippedPixels = 0;

  for (let i = 0; i < otherMasks.length; i++) {
    const other = otherMasks[i];
    if (!other || other.shapeType !== 'mask' || !other.maskRle?.length) continue;
    if (activeMask && isSameMaskRef(activeMask, other)) continue;
    if (isOverlapAllowed(activeLabel, other.label, settings)) continue;

    const decoded = decodeMaskToGrid(other, frameWidth, frameHeight);
    if (!decoded) continue;

    for (let y = 0; y < decoded.height; y++) {
      const dstRow = (decoded.top + y) * frameWidth + decoded.left;
      const srcRow = y * decoded.width;
      for (let x = 0; x < decoded.width; x++) {
        if (decoded.data[srcRow + x] && buffer[dstRow + x]) {
          buffer[dstRow + x] = 0;
          clippedPixels += 1;
        }
      }
    }
  }

  return clippedPixels;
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
): { cuts: MaskCutEntry<T>[]; skipped: MaskCutSkipped<T>[] } {
  const cuts: MaskCutEntry<T>[] = [];
  const skipped: MaskCutSkipped<T>[] = [];
  if (settings.mode !== 'cut_others' || frameWidth <= 0 || frameHeight <= 0) {
    return { cuts, skipped };
  }

  for (let i = 0; i < otherMasks.length; i++) {
    const other = otherMasks[i];
    if (!other || other.shapeType !== 'mask' || !other.maskRle?.length) continue;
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
          if (buffer[dstRow + x]) {
            decoded.data[idx] = 0;
            removedPixels += 1;
          }
        }
      }
    }

    if (removedPixels === 0) continue;

    const removedPercent = originalPixels > 0 ? (removedPixels / originalPixels) * 100 : 100;
    if (removedPixels >= originalPixels) {
      skipped.push({ targetBox: other, reason: 'empty', removedPercent: 100 });
      continue;
    }
    if (removedPercent > settings.maxCutPercent) {
      skipped.push({ targetBox: other, reason: 'exceeds_threshold', removedPercent });
      continue;
    }

    const encoded = encodeGridToMaskRle(decoded.data, decoded.width, decoded.height, decoded.left, decoded.top);
    if (!encoded) {
      skipped.push({ targetBox: other, reason: 'empty', removedPercent: 100 });
      continue;
    }

    cuts.push({
      targetBox: other,
      nextBox: {
        ...other,
        xtl: encoded.xtl,
        ytl: encoded.ytl,
        xbr: encoded.xbr,
        ybr: encoded.ybr,
        maskRle: encoded.maskRle,
      },
      removedPixels,
    });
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

  return {
    ...encoded,
    removedPixels,
    remainingPixels,
  };
}


// Keep only the intersection with a clearly matching person.
export function fitHeadBuffer(buffer: Uint8Array, width: number, height: number, masks: MaskLike[]): number {
  let size = 0;
  for (const pixel of buffer) if (pixel) size++;
  if (!size) return 0;
  let best: ReturnType<typeof decodeMaskToGrid> = null;
  let score = 0, second = 0;
  for (const mask of masks) {
    if (mask.shapeType !== 'mask' || mask.label.trim().toLowerCase() !== 'person') continue;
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
  if (!best || score === size || score < size / 2 || second >= score * 0.9) return 0;
  for (let i = 0; i < buffer.length; i++) {
    if (!buffer[i]) continue;
    const x = i % width - best.left;
    const y = Math.floor(i / width) - best.top;
    if (x < 0 || y < 0 || x >= best.width || y >= best.height || !best.data[y * best.width + x]) buffer[i] = 0;
  }
  return size - score;
}

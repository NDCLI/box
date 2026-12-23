import type { CVATDataset, DuplicateGroup } from '../types';
import type { MaskOverlapPair } from './maskOverlap';

const STORAGE_PREFIX = 'cvat-tools-reviewed-v1:';

export function getReviewedStorageKey(scope: 'dup' | 'dpm', dataset?: CVATDataset | null): string {
  if (!dataset) return `${STORAGE_PREFIX}${scope}:default`;
  const ctx = dataset.cvatContext;
  if (ctx?.taskId) {
    return `${STORAGE_PREFIX}${scope}:${ctx.serverUrl}:t${ctx.taskId}${ctx.jobId ? `:j${ctx.jobId}` : ''}`;
  }
  return `${STORAGE_PREFIX}${scope}:file:${dataset.filename}`;
}

export function loadReviewedSignatures(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

export function saveReviewedSignatures(key: string, signatures: Set<string>): void {
  try {
    localStorage.setItem(key, JSON.stringify(Array.from(signatures)));
  } catch {
    // ignore storage quota errors
  }
}

export function getDuplicateGroupSignature(group: DuplicateGroup): string {
  const boxesSig = group.boxes
    .map((b) => {
      const id = b.serverShapeId ?? b.id;
      return `${id}:${b.label}:${Math.round(b.xtl)},${Math.round(b.ytl)},${Math.round(b.xbr)},${Math.round(b.ybr)}`;
    })
    .sort()
    .join('|');
  return `dup:${group.frameId}:${boxesSig}`;
}

export function getMaskPairSignature(pair: MaskOverlapPair): string {
  const ids = [pair.first.id, pair.second.id].sort().join('-');
  return `dpm:${pair.frameId}:${ids}:${pair.intersectionPixels}:${Math.round(pair.overlapOfSmaller * 10)}`;
}

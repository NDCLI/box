import type { CVATBox, CVATDataset, CVATFrameData } from '../types';
import type { CvatConnection } from './cvatApi';
import { calculateIoU } from './parser';

export type OverlapDiffType = 'overwritten' | 'modified' | 'added' | 'removed';

export type AttributionConfidence = 'high' | 'medium' | 'low' | 'unknown';

export interface CvatEventRecord {
  id?: number | string;
  scope?: string;
  timestamp?: string;
  user?: string;
  userId?: number;
  taskId?: number;
  jobId?: number;
  frame?: number;
  shapeId?: number;
  label?: string;
  payload?: Record<string, unknown>;
}

export interface BoxDiffItem {
  id: string;
  type: OverlapDiffType;
  frameId: string;
  frameName: string;
  frameNumber: number | null;
  label: string;
  beforeBox?: CVATBox;
  afterBox?: CVATBox;
  iou: number;
  suspectedUser?: string;
  confidence: AttributionConfidence;
  matchedEvents: CvatEventRecord[];
  reason: string;
}

export interface OverlapDiffSummary {
  totalDiffs: number;
  overwritten: number;
  modified: number;
  added: number;
  removed: number;
  attributed: number;
  items: BoxDiffItem[];
}

export interface OverlapAttributionOptions {
  /** IoU threshold (0..1) for matching overlapping boxes. Default: 0.5 */
  iouThreshold?: number;
  /** Minimum coordinate delta in px to consider a matched box modified. Default: 1 */
  coordinateTolerancePx?: number;
  /** If true, require same label when matching by IoU. Default: false */
  matchLabelOnly?: boolean;
}

export interface FetchCvatEventsParams {
  taskId?: number;
  jobId?: number;
  scope?: string;
  userId?: number;
  from?: string;
  to?: string;
  page?: number;
}

export function parseFrameNumber(frameId: string, frameName?: string): number | null {
  if (/^\d+$/.test(frameId.trim())) {
    return Number(frameId.trim());
  }
  if (frameName) {
    const match = frameName.match(/(\d+)/);
    if (match) return Number(match[1]);
  }
  return null;
}

function normalizeBox(box: CVATBox): { xtl: number; ytl: number; xbr: number; ybr: number } {
  return {
    xtl: Math.min(box.xtl, box.xbr),
    ytl: Math.min(box.ytl, box.ybr),
    xbr: Math.max(box.xtl, box.xbr),
    ybr: Math.max(box.ytl, box.ybr),
  };
}

function isBoxChanged(a: CVATBox, b: CVATBox, tolerancePx: number): boolean {
  if (a.label !== b.label) return true;
  if (a.occluded !== b.occluded) return true;
  return (
    Math.abs(a.xtl - b.xtl) > tolerancePx ||
    Math.abs(a.ytl - b.ytl) > tolerancePx ||
    Math.abs(a.xbr - b.xbr) > tolerancePx ||
    Math.abs(a.ybr - b.ybr) > tolerancePx
  );
}

function frameKey(frame: CVATFrameData): string {
  const num = parseFrameNumber(frame.id, frame.name);
  return num !== null ? `f:${num}` : `n:${frame.name}`;
}

/**
 * Computes Snapshot Diff between two CVAT datasets (before vs after)
 * using serverShapeId matching first, then IoU/frame matching to detect
 * overwritten, modified, added, and removed boxes.
 */
export function diffSnapshots(
  before: CVATDataset,
  after: CVATDataset,
  options: OverlapAttributionOptions = {}
): OverlapDiffSummary {
  const iouThreshold = options.iouThreshold ?? 0.5;
  const tolerancePx = options.coordinateTolerancePx ?? 1;
  const matchLabelOnly = options.matchLabelOnly ?? false;

  const beforeMap = new Map<string, CVATFrameData>();
  const afterMap = new Map<string, CVATFrameData>();
  for (const frame of before.frames) beforeMap.set(frameKey(frame), frame);
  for (const frame of after.frames) afterMap.set(frameKey(frame), frame);

  const allKeys = new Set([...beforeMap.keys(), ...afterMap.keys()]);
  const items: BoxDiffItem[] = [];
  let seq = 1;

  for (const key of allKeys) {
    const bFrame = beforeMap.get(key);
    const aFrame = afterMap.get(key);
    const frameId = aFrame?.id ?? bFrame?.id ?? key;
    const frameName = aFrame?.name ?? bFrame?.name ?? key;
    const frameNumber = parseFrameNumber(frameId, frameName);

    const beforeBoxes = bFrame?.boxes ?? [];
    const afterBoxes = aFrame?.boxes ?? [];

    const matchedBefore = new Set<number>();
    const matchedAfter = new Set<number>();

    // Pass 1: Match by serverShapeId if both have it
    for (let bi = 0; bi < beforeBoxes.length; bi++) {
      const b = beforeBoxes[bi];
      if (!b.serverShapeId) continue;
      const ai = afterBoxes.findIndex((a, idx) => !matchedAfter.has(idx) && a.serverShapeId === b.serverShapeId);
      if (ai !== -1) {
        matchedBefore.add(bi);
        matchedAfter.add(ai);
        const a = afterBoxes[ai];
        const iou = calculateIoU(normalizeBox(b), normalizeBox(a));
        if (isBoxChanged(b, a, tolerancePx)) {
          items.push({
            id: `diff-${seq++}`,
            type: 'modified',
            frameId,
            frameName,
            frameNumber,
            label: a.label,
            beforeBox: b,
            afterBox: a,
            iou,
            confidence: 'unknown',
            matchedEvents: [],
            reason: `Box #${b.serverShapeId} thay đổi tọa độ hoặc nhãn (IoU ${(iou * 100).toFixed(1)}%).`,
          });
        }
      }
    }

    // Pass 2: Match remaining boxes by IoU to detect overwritten boxes
    const candidatePairs: { bi: number; ai: number; iou: number }[] = [];
    for (let bi = 0; bi < beforeBoxes.length; bi++) {
      if (matchedBefore.has(bi)) continue;
      const b = beforeBoxes[bi];
      for (let ai = 0; ai < afterBoxes.length; ai++) {
        if (matchedAfter.has(ai)) continue;
        const a = afterBoxes[ai];
        if (matchLabelOnly && a.label !== b.label) continue;
        const iou = calculateIoU(normalizeBox(b), normalizeBox(a));
        if (iou >= iouThreshold) {
          candidatePairs.push({ bi, ai, iou });
        }
      }
    }

    candidatePairs.sort((x, y) => y.iou - x.iou);
    for (const pair of candidatePairs) {
      if (matchedBefore.has(pair.bi) || matchedAfter.has(pair.ai)) continue;
      matchedBefore.add(pair.bi);
      matchedAfter.add(pair.ai);
      const b = beforeBoxes[pair.bi];
      const a = afterBoxes[pair.ai];
      const sameId = b.serverShapeId && a.serverShapeId && b.serverShapeId === a.serverShapeId;
      const changed = isBoxChanged(b, a, tolerancePx);
      if (changed || !sameId) {
        const isOverwrite = !sameId && (Boolean(b.serverShapeId && a.serverShapeId) || b.id !== a.id || changed);
        if (isOverwrite) {
          items.push({
            id: `diff-${seq++}`,
            type: 'overwritten',
            frameId,
            frameName,
            frameNumber,
            label: a.label,
            beforeBox: b,
            afterBox: a,
            iou: pair.iou,
            confidence: 'unknown',
            matchedEvents: [],
            reason: `Box mới vẽ đè lên box cũ tại frame ${frameNumber ?? frameName} (IoU ${(pair.iou * 100).toFixed(1)}%).`,
          });
        }
      }
    }

    // Pass 3: Remaining unmatched after-boxes => added
    for (let ai = 0; ai < afterBoxes.length; ai++) {
      if (matchedAfter.has(ai)) continue;
      const a = afterBoxes[ai];
      // Check if it overlaps an ALREADY matched before-box (duplicate/overwrite draw-over)
      let bestOverlap = 0;
      let overlappedBox: CVATBox | undefined;
      for (const b of beforeBoxes) {
        if (matchLabelOnly && a.label !== b.label) continue;
        const iou = calculateIoU(normalizeBox(b), normalizeBox(a));
        if (iou > bestOverlap) {
          bestOverlap = iou;
          overlappedBox = b;
        }
      }
      if (overlappedBox && bestOverlap >= iouThreshold) {
        items.push({
          id: `diff-${seq++}`,
          type: 'overwritten',
          frameId,
          frameName,
          frameNumber,
          label: a.label,
          beforeBox: overlappedBox,
          afterBox: a,
          iou: bestOverlap,
          confidence: 'unknown',
          matchedEvents: [],
          reason: `Box mới được vẽ đè lên box đã tồn tại (IoU ${(bestOverlap * 100).toFixed(1)}%).`,
        });
      } else {
        items.push({
          id: `diff-${seq++}`,
          type: 'added',
          frameId,
          frameName,
          frameNumber,
          label: a.label,
          afterBox: a,
          iou: bestOverlap,
          confidence: 'unknown',
          matchedEvents: [],
          reason: `Box mới được thêm tại frame ${frameNumber ?? frameName}.`,
        });
      }
    }

    // Pass 4: Remaining unmatched before-boxes => removed
    for (let bi = 0; bi < beforeBoxes.length; bi++) {
      if (matchedBefore.has(bi)) continue;
      const b = beforeBoxes[bi];
      items.push({
        id: `diff-${seq++}`,
        type: 'removed',
        frameId,
        frameName,
        frameNumber,
        label: b.label,
        beforeBox: b,
        iou: 0,
        confidence: 'unknown',
        matchedEvents: [],
        reason: `Box bị xóa tại frame ${frameNumber ?? frameName}.`,
      });
    }
  }

  return summarizeDiffItems(items);
}

function summarizeDiffItems(items: BoxDiffItem[]): OverlapDiffSummary {
  let overwritten = 0;
  let modified = 0;
  let added = 0;
  let removed = 0;
  let attributed = 0;

  for (const item of items) {
    if (item.type === 'overwritten') overwritten++;
    else if (item.type === 'modified') modified++;
    else if (item.type === 'added') added++;
    else if (item.type === 'removed') removed++;
    if (item.suspectedUser) attributed++;
  }

  return {
    totalDiffs: items.length,
    overwritten,
    modified,
    added,
    removed,
    attributed,
    items,
  };
}

/**
 * Normalizes a raw CVAT /api/events item into CvatEventRecord.
 */
export function normalizeCvatEvent(raw: unknown): CvatEventRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const payload = obj.payload && typeof obj.payload === 'object' ? (obj.payload as Record<string, unknown>) : {};

  const user =
    typeof obj.user_name === 'string'
      ? obj.user_name
      : typeof obj.user === 'string'
        ? obj.user
        : typeof obj.username === 'string'
          ? obj.username
          : obj.user && typeof obj.user === 'object' && typeof (obj.user as { username?: unknown }).username === 'string'
            ? (obj.user as { username: string }).username
            : undefined;

  const userId =
    typeof obj.user_id === 'number'
      ? obj.user_id
      : obj.user && typeof obj.user === 'object' && typeof (obj.user as { id?: unknown }).id === 'number'
        ? (obj.user as { id: number }).id
        : undefined;

  const frameCandidate = obj.frame ?? payload.frame;
  const frame = typeof frameCandidate === 'number' && Number.isFinite(frameCandidate) ? frameCandidate : undefined;

  const shapeCandidate = obj.obj_id ?? payload.id ?? payload.obj_id ?? payload.shape_id;
  const shapeId = typeof shapeCandidate === 'number' && Number.isFinite(shapeCandidate) ? shapeCandidate : undefined;

  const labelCandidate = obj.label ?? payload.label;
  const label = typeof labelCandidate === 'string' ? labelCandidate : undefined;

  const scope = typeof obj.scope === 'string' ? obj.scope : undefined;
  const timestamp = typeof obj.timestamp === 'string' ? obj.timestamp : typeof obj.created_date === 'string' ? obj.created_date : undefined;

  return {
    id: typeof obj.id === 'number' || typeof obj.id === 'string' ? obj.id : undefined,
    scope,
    timestamp,
    user,
    userId,
    taskId: typeof obj.task_id === 'number' ? obj.task_id : undefined,
    jobId: typeof obj.job_id === 'number' ? obj.job_id : undefined,
    frame,
    shapeId,
    label,
    payload,
  };
}

/**
 * Fetches events from CVAT /api/events endpoint (direct or Vercel proxy).
 */
export async function fetchCvatEvents(
  connection: CvatConnection,
  params: FetchCvatEventsParams
): Promise<CvatEventRecord[]> {
  if (connection.mode === 'electron') {
    const bridge = window.cvatDesktop;
    if (!bridge) {
      throw new Error('Không tìm thấy cầu nối desktop để tra cứu /api/events.');
    }
    const response = await bridge.request({
      resource: 'events',
      serverUrl: connection.serverUrl,
      token: connection.token,
      taskId: params.taskId,
      jobId: params.jobId,
      page: params.page,
    });
    if (response.status < 200 || response.status >= 300) {
      const detail =
        response.data && typeof response.data === 'object'
          ? String(
              (response.data as { detail?: unknown; message?: unknown }).detail ??
                (response.data as { message?: unknown }).message ??
                ''
            )
          : '';
      if (response.status === 401 || response.status === 403) {
        throw new Error('Token không có quyền đọc /api/events trên CVAT server.');
      }
      throw new Error(`CVAT /api/events trả về lỗi ${response.status}${detail ? `: ${detail}` : '.'}`);
    }
    const data = response.data;
    const rawList = Array.isArray(data)
      ? data
      : data && typeof data === 'object' && Array.isArray((data as { results?: unknown }).results)
        ? (data as { results: unknown[] }).results
        : [];
    return rawList.map(normalizeCvatEvent).filter((e): e is CvatEventRecord => e !== null);
  }

  let url: string;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.cvat+json, application/json',
  };

  if (connection.mode === 'vercel') {
    const query = new URLSearchParams({ resource: 'events' });
    if (params.taskId) query.set('taskId', String(params.taskId));
    if (params.jobId) query.set('jobId', String(params.jobId));
    if (params.scope) query.set('scope', params.scope);
    if (params.userId) query.set('userId', String(params.userId));
    if (params.from) query.set('from', params.from);
    if (params.to) query.set('to', params.to);
    if (params.page && params.page > 1) query.set('page', String(params.page));
    url = `/api/cvat?${query.toString()}`;
  } else {
    const base = connection.serverUrl.trim().replace(/\/+$/, '');
    const apiBase = base.endsWith('/api') ? base : `${base}/api`;
    const query = new URLSearchParams({ page_size: '1000' });
    if (params.taskId) query.set('task_id', String(params.taskId));
    if (params.jobId) query.set('job_id', String(params.jobId));
    if (params.scope) query.set('scope', params.scope);
    if (params.userId) query.set('user_id', String(params.userId));
    if (params.from) query.set('from', params.from);
    if (params.to) query.set('to', params.to);
    if (params.page && params.page > 1) query.set('page', String(params.page));
    url = `${apiBase}/events?${query.toString()}`;
    headers.Authorization = `Bearer ${connection.token.trim()}`;
  }

  const response = await fetch(url, { headers });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error('Token không có quyền đọc /api/events trên CVAT server.');
    }
    throw new Error(`CVAT /api/events trả về lỗi ${response.status}.`);
  }

  const data = (await response.json()) as unknown;
  const rawList = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { results?: unknown }).results)
      ? (data as { results: unknown[] }).results
      : [];

  return rawList.map(normalizeCvatEvent).filter((e): e is CvatEventRecord => e !== null);
}

/**
 * Correlates Snapshot Diff items with CVAT /api/events records
 * to attribute suspected users who overwrote, modified, added, or removed boxes.
 */
export function attributeDiffWithEvents(
  summary: OverlapDiffSummary,
  events: CvatEventRecord[]
): OverlapDiffSummary {
  const updated = summary.items.map((item) => {
    const targetShapeIds = new Set<number>();
    if (item.afterBox?.serverShapeId) targetShapeIds.add(item.afterBox.serverShapeId);
    if (item.beforeBox?.serverShapeId) targetShapeIds.add(item.beforeBox.serverShapeId);

    const exactMatches: CvatEventRecord[] = [];
    const frameMatches: CvatEventRecord[] = [];
    const generalMatches: CvatEventRecord[] = [];

    for (const ev of events) {
      if (!ev.user) continue;
      const scopeOk = !ev.scope || /create|update|delete|shape|object|annotation/i.test(ev.scope);
      if (!scopeOk) continue;

      if (ev.shapeId !== undefined && targetShapeIds.has(ev.shapeId)) {
        exactMatches.push(ev);
      } else if (ev.frame !== undefined && item.frameNumber !== null && ev.frame === item.frameNumber) {
        frameMatches.push(ev);
      } else if (ev.scope && /update:annotations|create:annotations|delete:annotations/i.test(ev.scope)) {
        generalMatches.push(ev);
      }
    }

    const byNewest = (a: CvatEventRecord, b: CvatEventRecord) =>
      String(b.timestamp ?? '').localeCompare(String(a.timestamp ?? ''));

    if (exactMatches.length > 0) {
      exactMatches.sort(byNewest);
      return {
        ...item,
        suspectedUser: exactMatches[0].user,
        confidence: 'high' as const,
        matchedEvents: exactMatches.slice(0, 5),
      };
    }

    if (frameMatches.length > 0) {
      frameMatches.sort(byNewest);
      return {
        ...item,
        suspectedUser: frameMatches[0].user,
        confidence: 'medium' as const,
        matchedEvents: frameMatches.slice(0, 5),
      };
    }

    if (generalMatches.length > 0) {
      generalMatches.sort(byNewest);
      return {
        ...item,
        suspectedUser: generalMatches[0].user,
        confidence: 'low' as const,
        matchedEvents: generalMatches.slice(0, 3),
      };
    }

    return item;
  });

  return summarizeDiffItems(updated);
}

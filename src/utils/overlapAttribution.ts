import type { CVATBox, CVATDataset, CVATFrameData } from '../types';
import type { CvatConnection, CvatJobSummary } from './cvatApi';
import { calculateIoU } from './parser';

export type OverlapDiffType = 'overwritten' | 'modified' | 'added' | 'removed';

export type AttributionConfidence = 'high' | 'medium' | 'low' | 'assignee' | 'unknown';

export interface CvatEventsDiagnostics {
  status: number;
  format: 'csv' | 'json' | 'empty' | 'text' | 'async';
  rawCount: number;
  withUserCount: number;
  scopes: string[];
  queryId?: string;
  preview: string;
}

export interface CvatEventsResult {
  events: CvatEventRecord[];
  diagnostics: CvatEventsDiagnostics;
}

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
  shapeIds?: number[];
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
  extraBoxes?: CVATBox[];
  extraBoxIds?: number[];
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
  queryId?: string;
  action?: string;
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
function parseNumericValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

/**
 * RFC-4180 CSV parser for CVAT /api/events responses (which default to CSV).
 */
export function parseEventsCsv(csvText: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const text = csvText.replace(/^\uFEFF/, '');

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }

  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  const records: Record<string, string>[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      if (headers[c]) obj[headers[c]] = cols[c] ?? '';
    }
    records.push(obj);
  }
  return records;
}

/**
 * Extracts raw event objects from either JSON array, paginated JSON { results }, or CSV string.
 */
export function extractRawEvents(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object' && Array.isArray((data as { results?: unknown }).results)) {
    return (data as { results: unknown[] }).results;
  }
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        return extractRawEvents(JSON.parse(trimmed));
      } catch {
        // Fall through to CSV parser
      }
    }
    if (trimmed.includes(',') && (trimmed.includes('\n') || trimmed.includes('\r'))) {
      return parseEventsCsv(trimmed);
    }
  }
  return [];
}

/**
 * Normalizes a raw CVAT /api/events item (JSON or CSV row) into CvatEventRecord.
 */
export function normalizeCvatEvent(raw: unknown): CvatEventRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;

  let payload: Record<string, unknown> = {};
  if (obj.payload && typeof obj.payload === 'object') {
    payload = obj.payload as Record<string, unknown>;
  } else if (typeof obj.payload === 'string' && obj.payload.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(obj.payload);
      if (parsed && typeof parsed === 'object') {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
  }

  const userId =
    parseNumericValue(obj.user_id) ??
    (obj.user && typeof obj.user === 'object' ? parseNumericValue((obj.user as { id?: unknown }).id) : undefined);

  const nonEmptyStr = (v: unknown): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const t = v.trim();
    return t.length > 0 ? t : undefined;
  };

  const user =
    nonEmptyStr(obj.user_name) ??
    nonEmptyStr(obj.user_email) ??
    nonEmptyStr(obj.user) ??
    nonEmptyStr(obj.username) ??
    (obj.user && typeof obj.user === 'object' ? nonEmptyStr((obj.user as { username?: unknown }).username) : undefined) ??
    (userId !== undefined ? `User #${userId}` : undefined);

  const frame =
    parseNumericValue(obj.frame) ??
    parseNumericValue(payload.frame) ??
    parseNumericValue(payload.frame_id);

  const objName = nonEmptyStr(obj.obj_name)?.toLowerCase();
  const isContainerObj = objName === 'task' || objName === 'job' || objName === 'project' || objName === 'cloudstorage';

  // Collect all shape/object IDs (CVAT sends arrays like payload.shapes: [{ id: 21335194 }])
  const shapeIdSet = new Set<number>();
  let extractedFrame =
    parseNumericValue(obj.frame) ??
    parseNumericValue(payload.frame) ??
    parseNumericValue(payload.frame_id);
  let extractedLabel = nonEmptyStr(obj.label) ?? nonEmptyStr(payload.label);

  const collectFromList = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const directNum = parseNumericValue(item);
      if (directNum !== undefined) {
        shapeIdSet.add(directNum);
        continue;
      }
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const idNum =
          parseNumericValue(rec.id) ??
          parseNumericValue(rec.shape_id) ??
          parseNumericValue(rec.obj_id) ??
          parseNumericValue(rec.object_id);
        if (idNum !== undefined) shapeIdSet.add(idNum);
        if (extractedFrame === undefined) {
          extractedFrame = parseNumericValue(rec.frame) ?? parseNumericValue(rec.frame_id);
        }
        if (!extractedLabel) {
          extractedLabel = nonEmptyStr(rec.label);
        }
      }
    }
  };

  collectFromList(payload.shapes);
  collectFromList(payload.tracks);
  collectFromList(payload.tags);
  collectFromList(payload.ids);
  collectFromList(payload.shape_ids);
  collectFromList(payload.obj_ids);

  const singleShapeId =
    parseNumericValue(payload.id) ??
    parseNumericValue(payload.obj_id) ??
    parseNumericValue(payload.shape_id) ??
    parseNumericValue(payload.object_id) ??
    (!isContainerObj ? parseNumericValue(obj.obj_id) : undefined);
  if (singleShapeId !== undefined) shapeIdSet.add(singleShapeId);

  const shapeIds = Array.from(shapeIdSet);
  const shapeId = shapeIds[0];

  const scope = nonEmptyStr(obj.scope);
  const timestamp = nonEmptyStr(obj.timestamp) ?? nonEmptyStr(obj.created_date);

  return {
    id: typeof obj.id === 'number' || typeof obj.id === 'string' ? obj.id : undefined,
    scope,
    timestamp,
    user,
    userId,
    taskId: parseNumericValue(obj.task_id),
    jobId: parseNumericValue(obj.job_id),
    frame: extractedFrame,
    shapeId,
    shapeIds: shapeIds.length > 0 ? shapeIds : undefined,
    label: extractedLabel,
    payload,
  };
}

function detectEventsFormat(data: unknown): CvatEventsDiagnostics['format'] {
  if (data === null || data === undefined) return 'empty';
  if (Array.isArray(data)) return 'json';
  if (typeof data === 'object') return 'json';
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (!trimmed) return 'empty';
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) return 'json';
    if (trimmed.includes(',') && (trimmed.includes('\n') || trimmed.includes('\r'))) return 'csv';
    return 'text';
  }
  return 'text';
}

function buildPreview(data: unknown): string {
  if (data === null || data === undefined) return '(empty)';
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  const trimmed = text.trim();
  if (!trimmed) return '(empty)';
  return trimmed.length > 400 ? `${trimmed.slice(0, 400)}…` : trimmed;
}

function extractQueryId(data: unknown): string | undefined {
  let obj: unknown = data;
  if (typeof data === 'string' && data.trim().startsWith('{')) {
    try {
      obj = JSON.parse(data);
    } catch {
      return undefined;
    }
  }
  if (!obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  if (typeof rec.query_id === 'string' && rec.query_id.trim()) return rec.query_id.trim();
  if (typeof rec.rq_id === 'string' && rec.rq_id.trim()) return rec.rq_id.trim();
  return undefined;
}

async function rawFetchEventsOnce(
  connection: CvatConnection,
  params: FetchCvatEventsParams
): Promise<{ status: number; data: unknown }> {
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
      queryId: params.queryId,
      action: params.action,
    });
    return { status: response.status, data: response.data };
  }

  let url: string;
  const headers: Record<string, string> = {
    Accept: 'text/csv, application/json, */*',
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
    const query = new URLSearchParams();
    if (params.taskId) query.set('task_id', String(params.taskId));
    if (params.jobId) query.set('job_id', String(params.jobId));
    if (params.scope) query.set('scope', params.scope);
    if (params.userId) query.set('user_id', String(params.userId));
    if (params.from) query.set('from', params.from);
    if (params.to) query.set('to', params.to);
    if (params.page && params.page > 1) query.set('page', String(params.page));
    if (params.queryId) query.set('query_id', params.queryId);
    if (params.action) query.set('action', params.action);
    const qs = query.toString();
    url = `${apiBase}/events${qs ? `?${qs}` : ''}`;
    headers.Authorization = `Bearer ${connection.token.trim()}`;
  }

  const response = await fetch(url, { headers });
  const text = await response.text();
  return { status: response.status, data: text };
}

/**
 * Fetches events from CVAT /api/events with full diagnostics and automatic
 * polling when CVAT returns an async query_id (HTTP 202).
 */
export async function fetchCvatEventsWithDiagnostics(
  connection: CvatConnection,
  params: FetchCvatEventsParams
): Promise<CvatEventsResult> {
  let { status, data } = await rawFetchEventsOnce(connection, params);

  if (status < 200 || status >= 300) {
    const detail =
      data && typeof data === 'object'
        ? String(
            (data as { detail?: unknown; message?: unknown }).detail ??
              (data as { message?: unknown }).message ??
              ''
          )
        : typeof data === 'string' && data.trim().length > 0 && data.trim().length < 200
          ? data.trim()
          : '';
    if (status === 401 || status === 403) {
      throw new Error('Token không có quyền đọc /api/events trên CVAT server.');
    }
    throw new Error(`CVAT /api/events trả về lỗi ${status}${detail ? `: ${detail}` : '.'}`);
  }

  let queryId = extractQueryId(data);
  let events = extractRawEvents(data).map(normalizeCvatEvent).filter((e): e is CvatEventRecord => e !== null);

  // If CVAT returned async 202 / query_id without rows, poll briefly with query_id (+ action=download)
  if (events.length === 0 && queryId) {
    for (let attempt = 0; attempt < 4; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      const next = await rawFetchEventsOnce(connection, {
        ...params,
        queryId,
        action: attempt >= 1 ? 'download' : undefined,
      });
      status = next.status;
      data = next.data;
      if (status === 200) {
        const parsed = extractRawEvents(data).map(normalizeCvatEvent).filter((e): e is CvatEventRecord => e !== null);
        if (parsed.length > 0) {
          events = parsed;
          break;
        }
      }
      const nextQid = extractQueryId(data);
      if (nextQid) queryId = nextQid;
    }
  }

  // Fallback: if still empty and no queryId, try explicit action=download once on desktop/direct
  if (events.length === 0 && !params.action && !queryId && connection.mode !== 'vercel') {
    const dl = await rawFetchEventsOnce(connection, { ...params, action: 'download' });
    if (dl.status >= 200 && dl.status < 300) {
      const parsed = extractRawEvents(dl.data).map(normalizeCvatEvent).filter((e): e is CvatEventRecord => e !== null);
      if (parsed.length > 0) {
        status = dl.status;
        data = dl.data;
        events = parsed;
      }
    }
  }

  const scopes = Array.from(new Set(events.map((e) => e.scope).filter((s): s is string => Boolean(s)))).slice(0, 12);
  const format = events.length === 0 && queryId ? 'async' : detectEventsFormat(data);

  return {
    events,
    diagnostics: {
      status,
      format,
      rawCount: events.length,
      withUserCount: events.filter((e) => Boolean(e.user)).length,
      scopes,
      queryId,
      preview: buildPreview(data),
    },
  };
}

/**
 * Fetches events from CVAT /api/events endpoint (direct, Electron/Tauri, or Vercel proxy).
 */
export async function fetchCvatEvents(
  connection: CvatConnection,
  params: FetchCvatEventsParams
): Promise<CvatEventRecord[]> {
  const { events } = await fetchCvatEventsWithDiagnostics(connection, params);
  return events;
}

/**
 * Correlates Snapshot Diff items with CVAT /api/events records
 * to attribute users who overwrote, modified, added, or removed boxes.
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
      const scopeOk = !ev.scope || /add|create|update|delete|save|draw|paste|shape|object|annotation/i.test(ev.scope);
      if (!scopeOk) continue;

      if (ev.shapeId !== undefined && targetShapeIds.has(ev.shapeId)) {
        exactMatches.push(ev);
      } else if (ev.frame !== undefined && item.frameNumber !== null && ev.frame === item.frameNumber) {
        frameMatches.push(ev);
      } else if (ev.scope && /(add|create|update|delete|save):annotations/i.test(ev.scope)) {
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

/**
 * Fallback attribution using CVAT job assignees when /api/events does not
 * contain a matching event for a given frame.
 */
export function attributeDiffWithJobs(
  summary: OverlapDiffSummary,
  jobs: CvatJobSummary[]
): OverlapDiffSummary {
  if (jobs.length === 0) return summary;
  const updated = summary.items.map((item) => {
    if (item.suspectedUser || item.frameNumber === null) return item;
    const ownerJob = jobs.find(
      (job) =>
        typeof job.start_frame === 'number' &&
        typeof job.stop_frame === 'number' &&
        item.frameNumber! >= job.start_frame &&
        item.frameNumber! <= job.stop_frame &&
        job.assignee?.username
    );
    if (!ownerJob?.assignee?.username) return item;
    return {
      ...item,
      suspectedUser: ownerJob.assignee.username,
      confidence: 'assignee' as const,
      reason: `${item.reason} (Job #${ownerJob.id})`,
    };
  });
  return summarizeDiffItems(updated);
}

export interface ActivityLogEntry extends BoxDiffItem {
  /** ISO timestamp when this change was detected by snapshot diff */
  detectedAt: string;
}

export interface UserActivityStats {
  user: string;
  overwritten: number;
  modified: number;
  added: number;
  removed: number;
  total: number;
  lastActiveAt: string;
}

/**
 * Aggregates activity log entries per user for quick QA overview.
 */
export function summarizeActivityByUser(entries: ActivityLogEntry[]): UserActivityStats[] {
  const map = new Map<string, UserActivityStats>();
  for (const entry of entries) {
    const user = entry.suspectedUser?.trim() || 'Không xác định';
    let stat = map.get(user);
    if (!stat) {
      stat = {
        user,
        overwritten: 0,
        modified: 0,
        added: 0,
        removed: 0,
        total: 0,
        lastActiveAt: entry.detectedAt,
      };
      map.set(user, stat);
    }
    if (entry.type === 'overwritten') stat.overwritten++;
    else if (entry.type === 'modified') stat.modified++;
    else if (entry.type === 'added') stat.added++;
    else if (entry.type === 'removed') stat.removed++;
    stat.total++;
    if (entry.detectedAt.localeCompare(stat.lastActiveAt) > 0) {
      stat.lastActiveAt = entry.detectedAt;
    }
  }
  return Array.from(map.values()).sort((a, b) => b.total - a.total);
}

function csvCell(value: unknown): string {
  const str = String(value ?? '');
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

/**
 * Exports detailed CVAT activity entries to a CSV string (UTF-8 BOM ready for Excel).
 */
export function formatActivityCsv(entries: ActivityLogEntry[]): string {
  const header = ['Thời gian', 'Loại', 'Frame', 'Shape ID', 'Label', 'IoU (%)', 'User', 'Độ tin cậy', 'Tọa độ mới', 'Chi tiết'];
  const rows = entries.map((e) => {
    const shapeId = e.afterBox?.serverShapeId ?? e.beforeBox?.serverShapeId ?? '';
    const box = e.afterBox ?? e.beforeBox;
    const coords = box
      ? `${Math.round(box.xtl)},${Math.round(box.ytl)}-${Math.round(box.xbr)},${Math.round(box.ybr)}`
      : '';
    return [
      e.detectedAt,
      e.type,
      e.frameNumber ?? e.frameName,
      shapeId,
      e.label,
      (e.iou * 100).toFixed(1),
      e.suspectedUser ?? '',
      e.confidence,
      coords,
      e.reason,
    ].map(csvCell).join(',');
  });
  return `\uFEFF${header.map(csvCell).join(',')}\n${rows.join('\n')}`;
}

export interface ServerLogEntry extends CvatEventRecord {
  key: string;
  isAnnotation: boolean;
  /** Enriched box info when any shapeId matches a box in the open or fetched job datasets */
  matchedBox?: CVATBox;
  matchedBoxes?: CVATBox[];
  matchedFrameId?: string;
  matchedFrameName?: string;
}

const ANNOTATION_SCOPE_RE = /(add|create|update|delete|save|draw|paste|move|resize|merge|split|group).*(annotation|shape|track|object|label|tag)|^(add|create|update|delete|save):/i;

export function isAnnotationEventScope(scope?: string): boolean {
  if (!scope) return false;
  return ANNOTATION_SCOPE_RE.test(scope);
}

/**
 * Enriches server events from /api/events with box metadata (frame, label, coords)
 * from the currently open dataset and optional extra job datasets whenever shapeIds match.
 */
export function enrichServerEvents(
  events: CvatEventRecord[],
  dataset?: CVATDataset | null,
  extraDatasets: CVATDataset[] = []
): ServerLogEntry[] {
  const shapeIndex = new Map<number, { box: CVATBox; frameId: string; frameName: string; frameNumber: number | null }>();
  const allDatasets = [dataset, ...extraDatasets].filter((d): d is CVATDataset => Boolean(d));
  for (const ds of allDatasets) {
    for (const frame of ds.frames) {
      const fNum = parseFrameNumber(frame.id, frame.name);
      for (const box of frame.boxes) {
        if (typeof box.serverShapeId === 'number' && Number.isInteger(box.serverShapeId)) {
          shapeIndex.set(box.serverShapeId, {
            box,
            frameId: frame.id,
            frameName: frame.name,
            frameNumber: fNum,
          });
        }
      }
    }
  }

  return events
    .map((ev, idx) => {
      const ids = ev.shapeIds && ev.shapeIds.length > 0
        ? ev.shapeIds
        : ev.shapeId !== undefined
          ? [ev.shapeId]
          : [];
      const hits = ids
        .map((id) => shapeIndex.get(id))
        .filter((h): h is { box: CVATBox; frameId: string; frameName: string; frameNumber: number | null } => Boolean(h));
      const firstHit = hits[0];
      const uniqueLabels = Array.from(new Set(hits.map((h) => h.box.label).filter(Boolean)));
      return {
        ...ev,
        shapeId: ev.shapeId ?? ids[0],
        shapeIds: ids.length > 0 ? ids : undefined,
        key: String(ev.id ?? `${ev.timestamp ?? 't'}-${ev.scope ?? 's'}-${ids.join('-')}-${idx}`),
        frame: ev.frame ?? firstHit?.frameNumber ?? undefined,
        label: ev.label ?? (uniqueLabels.length > 0 ? uniqueLabels.join(', ') : undefined),
        isAnnotation: isAnnotationEventScope(ev.scope),
        matchedBox: firstHit?.box,
        matchedBoxes: hits.length > 0 ? hits.map((h) => h.box) : undefined,
        matchedFrameId: firstHit?.frameId,
        matchedFrameName: firstHit?.frameName,
      };
    })
    .sort((a, b) => String(b.timestamp ?? '').localeCompare(String(a.timestamp ?? '')));
}

/**
 * Exports CVAT server log entries to a CSV string (UTF-8 BOM ready for Excel).
 */
export function formatServerLogCsv(entries: ServerLogEntry[]): string {
  const header = ['Thời gian', 'Scope', 'User', 'Task ID', 'Job ID', 'Frame', 'Shape ID', 'Label', 'Payload'];
  const rows = entries.map((e) =>
    [
      e.timestamp ?? '',
      e.scope ?? '',
      e.user ?? '',
      e.taskId ?? '',
      e.jobId ?? '',
      e.frame ?? '',
      e.shapeIds && e.shapeIds.length > 0 ? e.shapeIds.join('; ') : (e.shapeId ?? ''),
      e.label ?? '',
      e.payload ? JSON.stringify(e.payload) : '',
    ]
      .map(csvCell)
      .join(',')
  );
  return `\uFEFF${header.map(csvCell).join(',')}\n${rows.join('\n')}`;
}

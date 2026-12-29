import { sortByImageName, type ViewerMeta, type ViewerPayload } from '../imageview/metadata';
import { escapeXml } from './cvatExport';
import type { CvatJobSummary } from './cvatApi';

export interface TaskFrameCatalogItem {
  frameId: number;
  dataFrame: number;
  name: string;
  width: number;
  height: number;
  jobId: number | null;
  jobAssignee?: string;
}

export interface NeighborSelectedFrame extends TaskFrameCatalogItem {
  sortedIndex: number;
  role: 'job' | 'before' | 'after' | 'between';
  /** Signed distance in name-sorted order from the nearest anchor Job image (0 for anchor Job frames, negative for before, positive for after). */
  distanceFromJob: number;
  nearestJobFrameId: number;
  nearestJobImageName: string;
}

export type DownloadScope = 'job_neighbors' | 'whole_task';

export interface NeighborSelectionSummary {
  scope: DownloadScope;
  anchorJobId: number | null;
  anchorJobStartFrame: number | null;
  anchorJobStopFrame: number | null;
  radius: number;
  totalTaskFrames: number;
  anchorJobFrameCount: number;
  neighborBeforeCount: number;
  neighborAfterCount: number;
  neighborTotalCount: number;
  totalSelectedCount: number;
  touchedJobIds: number[];
  selectedFrames: NeighborSelectedFrame[];
}

export interface NeighborExportManifest {
  format: 'cvat-tools-neighbor-dataset-v1';
  exportedAt: string;
  serverUrl: string;
  task: {
    id: number;
    name: string;
    mode: string;
    size: number;
    startFrame: number;
    stopFrame: number;
    frameStep: number;
    updatedDate?: string;
    chunksUpdatedDate?: string;
  };
  anchorJob: {
    id: number;
    startFrame: number;
    stopFrame: number;
    assignee?: string | null;
    updatedDate?: string;
  } | null;
  selection: {
    scope: DownloadScope;
    sortOrder: 'name-localeCompare';
    neighborRadius: number;
    includeNeighborAnnotations: boolean;
    totalTaskFrames: number;
    anchorJobFrames: number;
    neighborFrames: number;
    totalExportedFrames: number;
    touchedJobIds: number[];
  };
  jobs: {
    id: number;
    startFrame?: number;
    stopFrame?: number;
    assignee?: string | null;
    updatedDate?: string;
    isAnchorJob: boolean;
    exportedFrameCount: number;
  }[];
  labels: {
    id: number;
    name: string;
    color?: string;
    type?: string;
    attributes?: { id: number; name: string }[];
  }[];
  frames: {
    exportOrder: number;
    sortedTaskIndex: number;
    frameId: number;
    dataFrame: number;
    name: string;
    relativeImagePath: string;
    width: number;
    height: number;
    sourceJobId: number | null;
    sourceJobAssignee?: string | null;
    inAnchorJob: boolean;
    role: 'job' | 'before' | 'after' | 'between';
    distanceFromJob: number;
    nearestJobFrameId: number;
    nearestJobImageName: string;
    shapeCount: number;
  }[];
}

export function sanitizeRelativeImagePath(rawName: string, fallbackFrameId: number): string {
  const normalized = (rawName || '').replace(/\\/g, '/').trim();
  const rawSegments = normalized.split('/').filter(Boolean);
  const cleanSegments: string[] = [];

  for (const seg of rawSegments) {
    if (seg === '.' || seg === '..') continue;
    const cleaned = seg
      .replace(/[<>:"|?*\x00-\x1f]+/g, '_')
      .replace(/[. ]+$/g, '')
      .trim();
    if (cleaned && cleaned !== '.' && cleaned !== '..') {
      cleanSegments.push(cleaned);
    }
  }

  if (cleanSegments.length === 0) {
    return `images/frame_${String(fallbackFrameId).padStart(6, '0')}.jpg`;
  }
  return `images/${cleanSegments.join('/')}`;
}

export function extensionFromContentType(contentType: string | undefined): string {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('png')) return '.png';
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('bmp')) return '.bmp';
  if (ct.includes('gif')) return '.gif';
  if (ct.includes('tiff')) return '.tif';
  return '.jpg';
}

export function ensureImageExtension(relativePath: string, contentType?: string): string {
  if (/\.(png|jpe?g|webp|bmp|gif|tiff?)$/i.test(relativePath)) {
    return relativePath;
  }
  return `${relativePath}${extensionFromContentType(contentType)}`;
}

export function parseTaskFrameStep(frameFilter?: string): number {
  const step = Number(frameFilter?.match(/(?:^|[,\s])step\s*=\s*(\d+)/)?.[1] ?? 1);
  if (!Number.isSafeInteger(step) || step < 1) {
    throw new Error('Frame step CVAT không hợp lệ.');
  }
  return step;
}

/**
 * Builds the full active frame catalog of a CVAT Task from `meta` and `jobs`,
 * preserving exact frameId, dataFrame, image name, dimensions, and owning Job.
 */
export function buildTaskFrameCatalog(params: {
  task: { id: number; name: string; size?: number; mode?: string };
  meta: ViewerMeta;
  jobs: CvatJobSummary[];
  anchorJobMeta?: ViewerMeta;
}): TaskFrameCatalogItem[] {
  const { task, meta, jobs, anchorJobMeta } = params;
  const start = meta.start_frame ?? 0;
  const step = parseTaskFrameStep(meta.frame_filter);
  const deleted = new Set<number>([
    ...(meta.deleted_frames ?? []),
    ...(anchorJobMeta?.deleted_frames ?? []),
  ]);
  const video = task.mode === 'interpolation';
  const count = video ? (task.size ?? meta.size ?? 0) : (meta.frames?.length ?? 0);

  const validJobs = [...jobs]
    .filter((j) => Number.isInteger(j.start_frame) && Number.isInteger(j.stop_frame))
    .sort((a, b) => (a.start_frame! - b.start_frame!) || (a.id - b.id));

  const findOwningJob = (frameId: number): CvatJobSummary | undefined => {
    let lo = 0;
    let hi = validJobs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate = validJobs[mid];
      if (frameId < candidate.start_frame!) {
        hi = mid - 1;
      } else if (frameId > candidate.stop_frame!) {
        lo = mid + 1;
      } else {
        return candidate;
      }
    }
    return validJobs.find((j) => frameId >= j.start_frame! && frameId <= j.stop_frame!);
  };

  const catalog: TaskFrameCatalogItem[] = [];
  for (let index = 0; index < count; index++) {
    const dataFrame = meta.included_frames?.[index] ?? start + index * step;
    const frameId = (dataFrame - start) / step;
    if (!Number.isSafeInteger(frameId) || frameId < 0) continue;
    if (deleted.has(frameId)) continue;
    const info = meta.frames?.[video ? 0 : index];
    const name = video
      ? `frame_${String(frameId).padStart(9, '0')}.jpg`
      : (info?.name || `frame_${String(frameId).padStart(6, '0')}.jpg`);
    const owner = findOwningJob(frameId);
    catalog.push({
      frameId,
      dataFrame,
      name,
      width: info?.width ?? 0,
      height: info?.height ?? 0,
      jobId: owner?.id ?? null,
      jobAssignee: owner?.assignee?.username || undefined,
    });
  }

  return catalog;
}

/**
 * Sorts all Task frames by image name (matching ImageView's exact `sortByImageName` ordering)
 * and selects all frames belonging to `anchorJob` PLUS `±radius` neighbor frames before and after
 * every anchor Job frame in name-sorted order.
 */
export function selectJobAndNameNeighbors(
  catalog: TaskFrameCatalogItem[],
  anchorJob: { id: number; start_frame?: number; stop_frame?: number },
  radius: number,
): NeighborSelectionSummary {
  const safeRadius = Math.max(0, Math.floor(Number.isFinite(radius) ? radius : 0));
  const sorted = sortByImageName(catalog);
  const startFrame = anchorJob.start_frame ?? 0;
  const stopFrame = anchorJob.stop_frame ?? -1;

  const isAnchor = (item: TaskFrameCatalogItem): boolean => {
    if (item.jobId !== null) return item.jobId === anchorJob.id;
    return item.frameId >= startFrame && item.frameId <= stopFrame;
  };

  const anchorIndices: number[] = [];
  for (let i = 0; i < sorted.length; i++) {
    if (isAnchor(sorted[i])) {
      anchorIndices.push(i);
    }
  }

  if (anchorIndices.length === 0) {
    return {
      scope: 'job_neighbors',
      anchorJobId: anchorJob.id,
      anchorJobStartFrame: startFrame,
      anchorJobStopFrame: stopFrame,
      radius: safeRadius,
      totalTaskFrames: sorted.length,
      anchorJobFrameCount: 0,
      neighborBeforeCount: 0,
      neighborAfterCount: 0,
      neighborTotalCount: 0,
      totalSelectedCount: 0,
      touchedJobIds: [],
      selectedFrames: [],
    };
  }

  // O(N) two-pass nearest anchor distance in sorted order
  const n = sorted.length;
  const prevAnchor = new Int32Array(n).fill(-1);
  const nextAnchor = new Int32Array(n).fill(-1);

  let last = -1;
  for (let i = 0; i < n; i++) {
    if (isAnchor(sorted[i])) last = i;
    prevAnchor[i] = last;
  }
  last = -1;
  for (let i = n - 1; i >= 0; i--) {
    if (isAnchor(sorted[i])) last = i;
    nextAnchor[i] = last;
  }

  const selectedFrames: NeighborSelectedFrame[] = [];
  const touchedJobSet = new Set<number>();
  let anchorJobFrameCount = 0;
  let neighborBeforeCount = 0;
  let neighborAfterCount = 0;

  for (let i = 0; i < n; i++) {
    const item = sorted[i];
    if (isAnchor(item)) {
      anchorJobFrameCount++;
      if (item.jobId !== null) touchedJobSet.add(item.jobId);
      selectedFrames.push({
        ...item,
        sortedIndex: i,
        role: 'job',
        distanceFromJob: 0,
        nearestJobFrameId: item.frameId,
        nearestJobImageName: item.name,
      });
      continue;
    }

    if (safeRadius === 0) continue;

    const p = prevAnchor[i];
    const nx = nextAnchor[i];
    const distAfterPrev = p >= 0 ? i - p : Infinity; // item is AFTER prev anchor (+dist)
    const distBeforeNext = nx >= 0 ? nx - i : Infinity; // item is BEFORE next anchor (-dist)

    if (distAfterPrev > safeRadius && distBeforeNext > safeRadius) {
      continue;
    }

    let role: NeighborSelectedFrame['role'];
    let signedDistance: number;
    let nearestIdx: number;

    if (distAfterPrev <= safeRadius && distBeforeNext <= safeRadius) {
      role = 'between';
      if (distBeforeNext <= distAfterPrev) {
        signedDistance = -distBeforeNext;
        nearestIdx = nx;
      } else {
        signedDistance = distAfterPrev;
        nearestIdx = p;
      }
      if (signedDistance < 0) neighborBeforeCount++;
      else neighborAfterCount++;
    } else if (distBeforeNext <= safeRadius) {
      role = 'before';
      signedDistance = -distBeforeNext;
      nearestIdx = nx;
      neighborBeforeCount++;
    } else {
      role = 'after';
      signedDistance = distAfterPrev;
      nearestIdx = p;
      neighborAfterCount++;
    }

    if (item.jobId !== null) touchedJobSet.add(item.jobId);
    const nearestAnchor = sorted[nearestIdx];
    selectedFrames.push({
      ...item,
      sortedIndex: i,
      role,
      distanceFromJob: signedDistance,
      nearestJobFrameId: nearestAnchor.frameId,
      nearestJobImageName: nearestAnchor.name,
    });
  }

  return {
    scope: 'job_neighbors',
    anchorJobId: anchorJob.id,
    anchorJobStartFrame: startFrame,
    anchorJobStopFrame: stopFrame,
    radius: safeRadius,
    totalTaskFrames: sorted.length,
    anchorJobFrameCount,
    neighborBeforeCount,
    neighborAfterCount,
    neighborTotalCount: selectedFrames.length - anchorJobFrameCount,
    totalSelectedCount: selectedFrames.length,
    touchedJobIds: [...touchedJobSet].sort((a, b) => a - b),
    selectedFrames,
  };
}

/**
 * Sorts the entire active Task frame catalog by image name (matching ImageView's exact
 * `sortByImageName` ordering) and selects every frame in the Task.
 */
export function selectWholeTaskSorted(catalog: TaskFrameCatalogItem[]): NeighborSelectionSummary {
  const sorted = sortByImageName(catalog);
  const touchedJobSet = new Set<number>();
  const selectedFrames: NeighborSelectedFrame[] = sorted.map((item, i) => {
    if (item.jobId !== null) touchedJobSet.add(item.jobId);
    return {
      ...item,
      sortedIndex: i,
      role: 'job',
      distanceFromJob: 0,
      nearestJobFrameId: item.frameId,
      nearestJobImageName: item.name,
    };
  });

  return {
    scope: 'whole_task',
    anchorJobId: null,
    anchorJobStartFrame: null,
    anchorJobStopFrame: null,
    radius: 0,
    totalTaskFrames: sorted.length,
    anchorJobFrameCount: sorted.length,
    neighborBeforeCount: 0,
    neighborAfterCount: 0,
    neighborTotalCount: 0,
    totalSelectedCount: sorted.length,
    touchedJobIds: [...touchedJobSet].sort((a, b) => a - b),
    selectedFrames,
  };
}

type ExportShape = NonNullable<ViewerPayload['annotations']['shapes']>[number];
type ExportLabel = {
  id: number;
  name: string;
  color?: string;
  type?: string;
  attributes?: { id: number; name: string }[];
};

function formatCoord(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : '0.00';
}

function formatPointsPairs(points: number[]): string {
  const pairs: string[] = [];
  for (let i = 0; i + 1 < points.length; i += 2) {
    pairs.push(`${formatCoord(points[i])},${formatCoord(points[i + 1])}`);
  }
  return pairs.join(';');
}

function renderShapeXmlNode(
  shape: ExportShape,
  labelNames: Map<number, string>,
  attributeNames: Map<number, string>,
): string | null {
  if (shape.outside) return null;
  const points = Array.isArray(shape.points) ? shape.points : [];
  const label = escapeXml(labelNames.get(shape.label_id) ?? `label_${shape.label_id}`);
  const source = escapeXml(shape.source || 'manual');
  const occluded = shape.occluded ? '1' : '0';
  const zOrder = Number.isFinite(shape.z_order) ? String(shape.z_order) : '0';
  const groupAttr =
    Number.isInteger(shape.group) && (shape.group as number) > 0
      ? ` group_id="${shape.group}"`
      : '';

  let tagName = '';
  let geomAttrs = '';

  if (shape.type === 'rectangle') {
    if (points.length < 4 || !points.slice(0, 4).every(Number.isFinite)) return null;
    const [xtl, ytl, xbr, ybr] = points;
    tagName = 'box';
    geomAttrs = `xtl="${formatCoord(xtl)}" ytl="${formatCoord(ytl)}" xbr="${formatCoord(xbr)}" ybr="${formatCoord(ybr)}"`;
  } else if (shape.type === 'polygon' || shape.type === 'polyline' || shape.type === 'points') {
    if (points.length < 2 || !points.every(Number.isFinite)) return null;
    tagName = shape.type;
    geomAttrs = `points="${formatPointsPairs(points)}"`;
  } else if (shape.type === 'mask') {
    if (points.length < 5 || !points.every(Number.isFinite)) return null;
    const [left, top, right, bottom] = points.slice(-4);
    if (right < left || bottom < top) return null;
    const rle = points.slice(0, -4).map((v) => Math.trunc(v));
    const width = Math.trunc(right - left + 1);
    const height = Math.trunc(bottom - top + 1);
    tagName = 'mask';
    geomAttrs = `rle="${rle.join(', ')}" left="${Math.trunc(left)}" top="${Math.trunc(top)}" width="${width}" height="${height}"`;
  } else {
    return null;
  }

  const openAttrs = `label="${label}" source="${source}" occluded="${occluded}" ${geomAttrs} z_order="${zOrder}"${groupAttr}`;
  const attrLines = (shape.attributes ?? []).map((attr) => {
    const name = attributeNames.get(attr.spec_id) ?? `attribute_${attr.spec_id}`;
    return `      <attribute name="${escapeXml(name)}">${escapeXml(String(attr.value ?? ''))}</attribute>`;
  });

  if (attrLines.length === 0) {
    return `    <${tagName} ${openAttrs}/>`;
  }
  return [`    <${tagName} ${openAttrs}>`, ...attrLines, `    </${tagName}>`].join('\n');
}

/**
 * Builds a CVAT for images 1.1 `annotations.xml` specifically for the exported subset,
 * preserving original CVAT `frameId` (`id="..."`), image `name` (or relative path inside archive),
 * width/height, Job/Task metadata, segments, and shapes!
 */
export function buildNeighborSubsetCvatXml(params: {
  task: { id: number; name: string; mode?: string };
  anchorJob?: { id: number; start_frame?: number; stop_frame?: number; assignee?: { username?: string } | null } | null;
  jobs: CvatJobSummary[];
  labels: ExportLabel[];
  selectedFrames: NeighborSelectedFrame[];
  relativePathByFrameId: Map<number, string>;
  shapes: ExportShape[];
}): string {
  const { task, anchorJob, jobs, labels, selectedFrames, relativePathByFrameId, shapes } = params;
  const framesByIdOrder = [...selectedFrames].sort((a, b) => a.frameId - b.frameId);

  const labelNames = new Map<number, string>();
  const attributeNames = new Map<number, string>();
  for (const label of labels) {
    labelNames.set(label.id, label.name);
    for (const attr of label.attributes ?? []) {
      attributeNames.set(attr.id, attr.name);
    }
  }

  const selectedFrameSet = new Set(framesByIdOrder.map((f) => f.frameId));
  const shapesByFrame = new Map<number, ExportShape[]>();
  for (const shape of shapes) {
    if (shape.outside || !selectedFrameSet.has(shape.frame)) continue;
    const list = shapesByFrame.get(shape.frame);
    if (list) list.push(shape);
    else shapesByFrame.set(shape.frame, [shape]);
  }

  const touchedIds = new Set(
    framesByIdOrder.map((f) => f.jobId).filter((id): id is number => id !== null),
  );
  const segments = jobs
    .filter((j) => touchedIds.has(j.id))
    .sort((a, b) => (a.start_frame ?? 0) - (b.start_frame ?? 0));

  const metaTag = anchorJob ? 'job' : 'task';
  const lines: string[] = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<annotations>',
    '  <version>1.1</version>',
    '  <meta>',
    `    <${metaTag}>`,
  ];

  if (anchorJob) {
    lines.push(`      <id>${anchorJob.id}</id>`);
    lines.push(`      <task_id>${task.id}</task_id>`);
    lines.push(`      <name>${escapeXml(task.name || `task_${task.id}`)}</name>`);
    lines.push(`      <size>${framesByIdOrder.length}</size>`);
    lines.push(`      <mode>${escapeXml(task.mode || 'annotation')}</mode>`);
    lines.push(`      <start_frame>${anchorJob.start_frame ?? 0}</start_frame>`);
    lines.push(`      <stop_frame>${anchorJob.stop_frame ?? 0}</stop_frame>`);
    if (anchorJob.assignee?.username) {
      lines.push(`      <assignee>${escapeXml(anchorJob.assignee.username)}</assignee>`);
    }
  } else {
    lines.push(`      <id>${task.id}</id>`);
    lines.push(`      <name>${escapeXml(task.name || `task_${task.id}`)}</name>`);
    lines.push(`      <size>${framesByIdOrder.length}</size>`);
    lines.push(`      <mode>${escapeXml(task.mode || 'annotation')}</mode>`);
  }

  if (segments.length > 0) {
    lines.push('      <segments>');
    for (const seg of segments) {
      lines.push('        <segment>');
      lines.push(`          <id>${seg.id}</id>`);
      lines.push(`          <start>${seg.start_frame ?? 0}</start>`);
      lines.push(`          <stop>${seg.stop_frame ?? 0}</stop>`);
      if (seg.assignee?.username) {
        lines.push(`          <assignee>${escapeXml(seg.assignee.username)}</assignee>`);
      }
      lines.push('        </segment>');
    }
    lines.push('      </segments>');
  }

  lines.push('      <labels>');
  for (const label of labels) {
    lines.push('        <label>');
    lines.push(`          <name>${escapeXml(label.name)}</name>`);
    if (label.color) {
      lines.push(`          <color>${escapeXml(label.color)}</color>`);
    }
    lines.push(`          <type>${escapeXml(label.type || 'any')}</type>`);
    if (label.attributes && label.attributes.length > 0) {
      lines.push('          <attributes>');
      for (const attr of label.attributes) {
        lines.push('            <attribute>');
        lines.push(`              <name>${escapeXml(attr.name)}</name>`);
        lines.push('            </attribute>');
      }
      lines.push('          </attributes>');
    }
    lines.push('        </label>');
  }
  lines.push('      </labels>');
  lines.push(`    </${metaTag}>`);
  lines.push('  </meta>');

  for (const frame of framesByIdOrder) {
    const relPath = relativePathByFrameId.get(frame.frameId) ?? frame.name;
    const frameShapes = shapesByFrame.get(frame.frameId) ?? [];
    const rendered = frameShapes
      .map((s) => renderShapeXmlNode(s, labelNames, attributeNames))
      .filter((entry): entry is string => entry !== null);

    const extraAttrs = [
      `id="${frame.frameId}"`,
      `name="${escapeXml(relPath)}"`,
      `original_name="${escapeXml(frame.name)}"`,
      `width="${frame.width}"`,
      `height="${frame.height}"`,
      ...(frame.jobId !== null ? [`job_id="${frame.jobId}"`] : []),
      ...(anchorJob ? [`role="${frame.role}"`, `distance_from_job="${frame.distanceFromJob}"`] : []),
    ].join(' ');

    if (rendered.length === 0) {
      lines.push(`  <image ${extraAttrs}/>`);
    } else {
      lines.push(`  <image ${extraAttrs}>`);
      lines.push(...rendered);
      lines.push('  </image>');
    }
  }

  lines.push('</annotations>');
  return lines.join('\n') + '\n';
}

export function buildNeighborExportManifest(params: {
  serverUrl: string;
  task: { id: number; name: string; size?: number; mode?: string; updated_date?: string };
  meta: ViewerMeta;
  anchorJob?: CvatJobSummary | null;
  jobs: CvatJobSummary[];
  labels: ExportLabel[];
  summary: NeighborSelectionSummary;
  includeNeighborAnnotations: boolean;
  relativePathByFrameId: Map<number, string>;
  shapes: ExportShape[];
  exportedAt?: string;
}): NeighborExportManifest {
  const {
    serverUrl,
    task,
    meta,
    anchorJob,
    jobs,
    labels,
    summary,
    includeNeighborAnnotations,
    relativePathByFrameId,
    shapes,
    exportedAt = new Date().toISOString(),
  } = params;

  const shapeCountByFrame = new Map<number, number>();
  for (const s of shapes) {
    if (s.outside) continue;
    shapeCountByFrame.set(s.frame, (shapeCountByFrame.get(s.frame) ?? 0) + 1);
  }

  const countByJob = new Map<number, number>();
  for (const f of summary.selectedFrames) {
    if (f.jobId !== null) {
      countByJob.set(f.jobId, (countByJob.get(f.jobId) ?? 0) + 1);
    }
  }

  const step = parseTaskFrameStep(meta.frame_filter);

  return {
    format: 'cvat-tools-neighbor-dataset-v1',
    exportedAt,
    serverUrl,
    task: {
      id: task.id,
      name: task.name,
      mode: task.mode || 'annotation',
      size: task.size ?? meta.size ?? summary.totalTaskFrames,
      startFrame: meta.start_frame ?? 0,
      stopFrame: meta.stop_frame ?? Math.max(0, summary.totalTaskFrames - 1),
      frameStep: step,
      updatedDate: task.updated_date,
      chunksUpdatedDate: meta.chunks_updated_date,
    },
    anchorJob: anchorJob
      ? {
          id: anchorJob.id,
          startFrame: anchorJob.start_frame ?? 0,
          stopFrame: anchorJob.stop_frame ?? 0,
          assignee: anchorJob.assignee?.username ?? null,
          updatedDate: anchorJob.updated_date,
        }
      : null,
    selection: {
      scope: summary.scope,
      sortOrder: 'name-localeCompare',
      neighborRadius: summary.radius,
      includeNeighborAnnotations,
      totalTaskFrames: summary.totalTaskFrames,
      anchorJobFrames: summary.anchorJobFrameCount,
      neighborFrames: summary.neighborTotalCount,
      totalExportedFrames: summary.totalSelectedCount,
      touchedJobIds: summary.touchedJobIds,
    },
    jobs: jobs
      .filter((j) => countByJob.has(j.id) || (anchorJob != null && j.id === anchorJob.id))
      .sort((a, b) => (a.start_frame ?? 0) - (b.start_frame ?? 0))
      .map((j) => ({
        id: j.id,
        startFrame: j.start_frame,
        stopFrame: j.stop_frame,
        assignee: j.assignee?.username ?? null,
        updatedDate: j.updated_date,
        isAnchorJob: anchorJob != null && j.id === anchorJob.id,
        exportedFrameCount: countByJob.get(j.id) ?? 0,
      })),
    labels: labels.map((l) => ({
      id: l.id,
      name: l.name,
      ...(l.color ? { color: l.color } : {}),
      ...(l.type ? { type: l.type } : {}),
      ...(l.attributes ? { attributes: l.attributes } : {}),
    })),
    frames: summary.selectedFrames.map((f, idx) => ({
      exportOrder: idx + 1,
      sortedTaskIndex: f.sortedIndex,
      frameId: f.frameId,
      dataFrame: f.dataFrame,
      name: f.name,
      relativeImagePath:
        relativePathByFrameId.get(f.frameId) ?? sanitizeRelativeImagePath(f.name, f.frameId),
      width: f.width,
      height: f.height,
      sourceJobId: f.jobId,
      sourceJobAssignee: f.jobAssignee ?? null,
      inAnchorJob: anchorJob != null && f.role === 'job',
      role: f.role,
      distanceFromJob: f.distanceFromJob,
      nearestJobFrameId: f.nearestJobFrameId,
      nearestJobImageName: f.nearestJobImageName,
      shapeCount: shapeCountByFrame.get(f.frameId) ?? 0,
    })),
  };
}

export function buildNeighborExportBundleName(
  taskName: string | undefined,
  taskId: number,
  jobId?: number | null,
  radius?: number,
): string {
  const raw = (taskName || '').trim();
  const safeTask =
    raw
      .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^[._]+|[._]+$/g, '') || `task_${taskId}`;
  if (jobId == null) {
    return `${safeTask}_task_${taskId}_all_sorted`;
  }
  return `${safeTask}_job_${jobId}_sorted_neighbors_pm${Math.max(0, Math.floor(radius ?? 0))}`;
}

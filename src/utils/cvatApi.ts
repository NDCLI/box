import type { CVATAttribute, CVATBox, CVATDataset, CVATFrameData, CvatIssue, CvatIssueComment, CvatShapePayload } from '../types';
import type { ViewerPayload, ViewerMeta } from '../imageview/metadata';
import { mapViewerPayload } from '../imageview/metadata';

export interface DirectCvatConnection {
  mode: 'direct';
  serverUrl: string;
  token: string;
}

export interface VercelCvatConnection {
  mode: 'vercel';
}

export interface ElectronCvatConnection extends Omit<DirectCvatConnection, 'mode'> {
  mode: 'electron';
}

export type CvatConnection = DirectCvatConnection | VercelCvatConnection | ElectronCvatConnection;

type CvatResource = 'meta' | 'tasks' | 'task' | 'annotations' | 'taskAnnotationsCreate' | 'taskAnnotationsUpdate' | 'taskAnnotationsDelete' | 'frame' | 'jobs' | 'job' | 'jobMeta' | 'jobIssues' | 'jobAnnotations' | 'jobAnnotationsCreate' | 'jobAnnotationsUpdate' | 'jobAnnotationsDelete' | 'jobFrame' | 'labels' | 'issues' | 'issueComments' | 'events';

interface DesktopCvatResponse {
  status: number;
  contentType?: string;
  data: unknown;
}

export interface JobCacheProgress {
  state: 'idle' | 'running' | 'complete' | 'stopped' | 'error';
  total: number;
  completed: number;
  failed: number;
  message: string;
}

export interface GDriveStatus {
  configured: boolean;
  connected: boolean;
  userEmail: string;
  userName: string;
  clientId: string;
  hasClientSecret: boolean;
  defaultFolderUrl: string;
  defaultFolderId: string;
}

export interface GDriveSaveConfigInput {
  clientId: string;
  clientSecret?: string;
  defaultFolderUrl?: string;
}

export interface GDriveUploadZipInput {
  filename: string;
  data: Uint8Array;
  folderUrl?: string;
  overwrite?: boolean;
}

export interface GDriveUploadZipFileInput {
  filePath: string;
  filename: string;
  folderUrl?: string;
  overwrite?: boolean;
  deleteSourceAfter?: boolean;
  uploadId?: string;
}

export interface GDriveUploadProgress {
  uploadId: string;
  uploadedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface GDriveUploadResult {
  id: string;
  name: string;
  webViewLink: string;
  updated: boolean;
}

declare global {
  interface Window {
    cvatDesktop?: {
      getAppInfo?: () => Promise<{ version: string; executablePath: string; lastUpdate: { state: string; message: string; fromVersion: string; toVersion: string } | null; autoUpdate?: boolean }>;
      setAutoUpdate?: (enabled: boolean) => Promise<{ autoUpdate: boolean }>;
      checkForUpdates?: () => Promise<{ message?: string; available?: boolean; version?: string }>;
      installUpdate?: () => Promise<{ message?: string; available?: boolean }>;
      onUpdateProgress?: (callback: (progress: { percent: number; phase: 'download' | 'prepare' | 'restart' }) => void) => () => void;
      onUpdateAvailable?: (callback: (update: { version: string }) => void) => () => void;
      request: (request: { resource: CvatResource; serverUrl: string; token: string; taskId?: number; jobId?: number; frameId?: string; issueId?: number; page?: number; queryId?: string; action?: string; method?: 'GET' | 'PATCH'; body?: unknown }) => Promise<DesktopCvatResponse>;
      getStoredToken: (serverUrl?: string) => Promise<string | null>;
      saveToken: (token: string, serverUrl?: string) => Promise<void>;
      hasDefaultToken: () => Promise<boolean>;
      saveBackup?: (payload: unknown) => Promise<{ path: string }>;
      openBackupFolder?: () => Promise<void>;
      viewerOpen?: (request: { serverUrl: string; token: string; taskId: number; taskName?: string; jobId?: number; revision: string; frames: number[] }) => Promise<{ sessionId: string }>;
      viewerFrame?: (request: { sessionId: string; requestId: string; frameId: number; priority: boolean }) => Promise<{ data: Uint8Array; contentType: string }>;
      viewerFrameUrl?: (sessionId: string, frameId: number, priority: boolean, requestId: string) => string;
      directFrameUrl?: (request: { serverUrl: string; token: string; taskId: number; frameId: string | number; jobId?: number }) => string;
      viewerCancel?: (request: { sessionId: string; requestId: string }) => Promise<void>;
      viewerClose?: (sessionId: string) => Promise<void>;
      viewerCache?: (request: { action: 'info' | 'clear' | 'clear-task' | 'configure'; limitGB?: number; taskId?: number | null }) => Promise<{ bytes: number; entries: number; limitGB: number; tasks?: { taskId: number | null; taskName: string; bytes: number; entries: number }[] }>;
      viewerPreload?: (
        sessionId: string,
        options?: {
          frames?: number[];
          anchorFrame?: number;
          restart?: boolean;
          lockedJobRange?: { startFrame: number; stopFrame: number };
          clearLockedJobRange?: boolean;
          updatePriorityOnly?: boolean;
        },
      ) => Promise<JobCacheProgress>;
      viewerPreloadStatus?: (sessionId: string) => Promise<JobCacheProgress>;
      viewerPrefetchWindow?: (request: { serverUrl: string; token: string; taskId: number; jobId?: number; frameIds: number[] }) => Promise<void>;
      getDatasetCache?: <T = unknown>(key: string) => Promise<T | null>;
      setDatasetCache?: (key: string, data: unknown) => Promise<boolean>;
      gdriveStatus?: () => Promise<GDriveStatus>;
      gdriveSaveConfig?: (config: GDriveSaveConfigInput) => Promise<GDriveStatus>;
      gdriveSignIn?: () => Promise<GDriveStatus>;
      gdriveSignOut?: () => Promise<GDriveStatus>;
      gdriveEnsureValid?: () => Promise<GDriveStatus>;
      gdriveUploadZip?: (request: GDriveUploadZipInput) => Promise<GDriveUploadResult>;
      gdriveUploadZipFile?: (request: GDriveUploadZipFileInput) => Promise<GDriveUploadResult>;
      onGDriveUploadProgress?: (callback: (progress: GDriveUploadProgress) => void) => () => void;
      exportPickFolder?: (initialDir?: string) => Promise<string | null>;
      exportPickSaveZip?: (request?: { defaultName?: string; initialDir?: string }) => Promise<string | null>;
      exportWriteRelativeFile?: (request: { baseDir: string; relativePath: string; data: Uint8Array }) => Promise<{ path: string; bytes: number }>;
      exportSaveBinaryFile?: (request: { targetPath: string; data: Uint8Array; append?: boolean }) => Promise<{ path: string; bytes: number }>;
      exportOpenPath?: (path: string) => Promise<{ opened: string }>;
      exportAllocTempZipPath?: (filename?: string) => Promise<string>;
      exportOpenExternalUrl?: (url: string) => Promise<void>;
    };
  }
}

export interface CvatTaskSummary {
  id: number;
  name: string;
}

export interface CvatJobSummary {
  id: number;
  start_frame?: number;
  stop_frame?: number;
  updated_date?: string;
  assignee?: { username?: string } | null;
}

interface CvatAttributeSpec {
  id: number;
  name: string;
}

interface CvatLabel {
  id: number;
  name: string;
  color?: string;
  attributes?: CvatAttributeSpec[];
}

interface CvatTask extends CvatTaskSummary {
  mode?: string;
  updated_date?: string;
  size?: number;
  labels?: unknown;
}

interface CvatJob extends CvatJobSummary {
  task_id?: number;
  updated_date?: string;
}

export interface CvatShape extends Omit<CvatShapePayload, 'id'> {
  id?: number;
}

interface CvatTrack {
  id: number;
  label_id: number;
  attributes?: { spec_id: number; value: string }[];
  shapes?: CvatShape[];
}

interface CvatAnnotations {
  shapes?: CvatShape[];
  tracks?: CvatTrack[];
}

function normalizeLabels(value: unknown): CvatLabel[] {
  const candidates = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && Array.isArray((value as { results?: unknown }).results)
      ? (value as { results: unknown[] }).results
      : value && typeof value === 'object'
        ? Object.values(value)
        : [];

  return candidates.filter((label): label is CvatLabel => (
    Boolean(label) && typeof label === 'object' &&
    typeof (label as CvatLabel).id === 'number' &&
    typeof (label as CvatLabel).name === 'string'
  ));
}

function apiBaseUrl(serverUrl: string): string {
  const normalized = serverUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(normalized)) {
    throw new Error('URL CVAT phải bắt đầu bằng http:// hoặc https://.');
  }
  return normalized.endsWith('/api') ? normalized : `${normalized}/api`;
}

async function cvatFetch<T>(connection: CvatConnection, path: string, options?: { method?: 'GET' | 'PATCH'; body?: unknown }): Promise<T> {
  if (connection.mode === 'electron') {
    const response = await requestDesktop(connection, { ...requestFromPath(path), method: options?.method, body: options?.body });
    if (response.status < 200 || response.status >= 300) {
      const detail = response.data && typeof response.data === 'object'
        ? String((response.data as { detail?: unknown; message?: unknown }).detail ?? (response.data as { message?: unknown }).message ?? '')
        : '';
      throw new Error(response.status === 401 || response.status === 403
        ? 'PAT không hợp lệ, đã hết hạn hoặc không có quyền đọc/xóa CVAT.'
        : `CVAT trả về lỗi ${response.status}${detail ? `: ${detail}` : '.'}`);
    }
    return response.data as T;
  }

  if (options?.method && options.method !== 'GET') throw new Error('Xóa annotation CVAT chỉ được phép trên bản desktop.');
  const response = await fetch(connection.mode === 'vercel' ? proxyUrl(path) : `${apiBaseUrl(connection.serverUrl)}${path}`, {
    headers: {
      Accept: 'application/vnd.cvat+json, application/json',
      ...(connection.mode === 'direct' ? { Authorization: `Bearer ${connection.token.trim()}` } : {}),
    },
  });

  if (!response.ok) {
    const message = response.status === 401 || response.status === 403
      ? 'Token không có quyền đọc hoặc xóa dữ liệu CVAT này.'
      : `CVAT trả về lỗi ${response.status}.`;
    throw new Error(message);
  }

  return response.json() as Promise<T>;
}

function requestFromPath(path: string): { resource: Exclude<CvatResource, 'frame' | 'jobFrame'>; taskId?: number; jobId?: number; issueId?: number; page?: number } {
  const jobMetaMatch = path.match(/^\/jobs\/(\d+)\/data\/meta$/);
  if (jobMetaMatch) return { resource: 'jobMeta', jobId: Number(jobMetaMatch[1]) };
  if (path === '/tasks?page_size=1000') return { resource: 'tasks' };
  const jobsMatch = path.match(/^\/jobs\?task_id=(\d+)&page_size=1000$/);
  if (jobsMatch) return { resource: 'jobs', taskId: Number(jobsMatch[1]) };
  const labelsMatch = path.match(/^\/labels\?task_id=(\d+)&page_size=1000$/);
  if (labelsMatch) return { resource: 'labels', taskId: Number(labelsMatch[1]) };
  const taskIssuesMatch = path.match(/^\/issues\?task_id=(\d+)&page_size=1000(?:&page=(\d+))?$/);
  if (taskIssuesMatch) return { resource: 'issues', taskId: Number(taskIssuesMatch[1]), page: taskIssuesMatch[2] ? Number(taskIssuesMatch[2]) : undefined };
  const jobIssuesMatch = path.match(/^\/issues\?job_id=(\d+)&page_size=1000(?:&page=(\d+))?$/);
  if (jobIssuesMatch) return { resource: 'jobIssues', jobId: Number(jobIssuesMatch[1]), page: jobIssuesMatch[2] ? Number(jobIssuesMatch[2]) : undefined };
  const commentsMatch = path.match(/^\/comments\?issue_id=(\d+)&page_size=1000(?:&page=(\d+))?$/);
  if (commentsMatch) return { resource: 'issueComments', issueId: Number(commentsMatch[1]), page: commentsMatch[2] ? Number(commentsMatch[2]) : undefined };
  const jobCreateMatch = path.match(/^\/jobs\/(\d+)\/annotations\?action=create$/);
  if (jobCreateMatch) return { resource: 'jobAnnotationsCreate', jobId: Number(jobCreateMatch[1]) };
  const jobUpdateMatch = path.match(/^\/jobs\/(\d+)\/annotations\?action=update$/);
  if (jobUpdateMatch) return { resource: 'jobAnnotationsUpdate', jobId: Number(jobUpdateMatch[1]) };
  const jobDeleteMatch = path.match(/^\/jobs\/(\d+)\/annotations\?action=delete$/);
  if (jobDeleteMatch) return { resource: 'jobAnnotationsDelete', jobId: Number(jobDeleteMatch[1]) };
  const jobMatch = path.match(/^\/jobs\/(\d+)(\/annotations)?$/);
  if (jobMatch) return { resource: jobMatch[2] ? 'jobAnnotations' : 'job', jobId: Number(jobMatch[1]) };
  const metaMatch = path.match(/^\/tasks\/(\d+)\/data\/meta$/);
  if (metaMatch) return { resource: 'meta', taskId: Number(metaMatch[1]) };
  const taskCreateMatch = path.match(/^\/tasks\/(\d+)\/annotations\?action=create$/);
  if (taskCreateMatch) return { resource: 'taskAnnotationsCreate', taskId: Number(taskCreateMatch[1]) };
  const taskUpdateMatch = path.match(/^\/tasks\/(\d+)\/annotations\?action=update$/);
  if (taskUpdateMatch) return { resource: 'taskAnnotationsUpdate', taskId: Number(taskUpdateMatch[1]) };
  const taskDeleteMatch = path.match(/^\/tasks\/(\d+)\/annotations\?action=delete$/);
  if (taskDeleteMatch) return { resource: 'taskAnnotationsDelete', taskId: Number(taskDeleteMatch[1]) };
  const match = path.match(/^\/tasks\/(\d+)(\/annotations)?$/);
  if (!match) throw new Error('Yêu cầu CVAT không được hỗ trợ.');
  return { resource: match[2] ? 'annotations' : 'task', taskId: Number(match[1]) };
}

export async function loadCvatViewerPayload(connection: CvatConnection, taskId: number, jobId?: number): Promise<ViewerPayload> {
  const [task, meta, labels, annotations, job, jobMeta] = await Promise.all([
    cvatFetch<ViewerPayload['task']>(connection, `/tasks/${taskId}`),
    cvatFetch<ViewerMeta>(connection, `/tasks/${taskId}/data/meta`),
    listCvatTaskLabels(connection, taskId),
    cvatFetch<ViewerPayload['annotations']>(connection, jobId ? `/jobs/${jobId}/annotations` : `/tasks/${taskId}/annotations`),
    jobId ? cvatFetch<NonNullable<ViewerPayload['job']>>(connection, `/jobs/${jobId}`) : undefined,
    jobId ? cvatFetch<ViewerMeta>(connection, `/jobs/${jobId}/data/meta`) : undefined,
  ]);
  return { task, meta, labels, annotations, job, jobMeta };
}

export async function getCvatJobTaskId(connection: CvatConnection, jobId: number): Promise<number> {
  const job = await cvatFetch<CvatJob>(connection, `/jobs/${jobId}`);
  if (!Number.isSafeInteger(job.task_id) || job.task_id! < 1) throw new Error('Job không có Task ID hợp lệ.');
  return job.task_id!;
}

export interface CvatTaskMetadataBundle {
  task: CvatTask;
  meta: ViewerMeta;
  labels: CvatLabel[];
  jobs: CvatJobSummary[];
}

export async function loadCvatTaskMetadataBundle(
  connection: CvatConnection,
  taskId: number,
): Promise<CvatTaskMetadataBundle> {
  const scope = cacheScopePrefix(connection);
  const task = await cvatFetch<CvatTask>(connection, `/tasks/${taskId}`);
  const updated = task.updated_date ?? '';
  const sizeKey = task.size ?? '';

  const [meta, labels, jobs] = await Promise.all([
    cachedDesktopFetch(
      connection,
      scope ? `${scope}|task:${taskId}|meta|${sizeKey}` : null,
      () => cvatFetch<ViewerMeta>(connection, `/tasks/${taskId}/data/meta`),
    ),
    cachedDesktopFetch(
      connection,
      scope && updated ? `${scope}|task:${taskId}|labels|${updated}` : null,
      () => listCvatTaskLabels(connection, taskId),
    ),
    listCvatJobs(connection, taskId),
  ]);

  return {
    task,
    meta,
    labels: labels.length > 0 ? labels : normalizeLabels(task.labels),
    jobs,
  };
}

export async function loadCvatJobShapesCached(
  connection: CvatConnection,
  jobId: number,
  updatedDate?: string,
): Promise<CvatShape[]> {
  const scope = cacheScopePrefix(connection);
  const anns = await cachedDesktopFetch(
    connection,
    scope && updatedDate ? `${scope}|job:${jobId}|annotations|${updatedDate}` : null,
    () => cvatFetch<CvatAnnotations>(connection, `/jobs/${jobId}/annotations`),
  );
  return Array.isArray(anns.shapes) ? anns.shapes : [];
}

async function requestDesktop(
  connection: ElectronCvatConnection,
  request: { resource: CvatResource; taskId?: number; jobId?: number; frameId?: string; issueId?: number; page?: number; method?: 'GET' | 'PATCH'; body?: unknown },
): Promise<DesktopCvatResponse> {
  if (!window.cvatDesktop) throw new Error('Hãy chạy tính năng này trong app Windows.');
  return window.cvatDesktop.request({ ...request, serverUrl: connection.serverUrl.trim(), token: connection.token.trim() });
}

export async function listCvatTasks(connection: CvatConnection): Promise<CvatTaskSummary[]> {
  const data = await cvatFetch<CvatTaskSummary[] | { results?: CvatTaskSummary[] }>(connection, '/tasks?page_size=1000');
  return Array.isArray(data) ? data : data.results ?? [];
}

export async function listCvatJobs(connection: CvatConnection, taskId: number): Promise<CvatJobSummary[]> {
  const data = await cvatFetch<CvatJobSummary[] | { results?: CvatJobSummary[] }>(connection, `/jobs?task_id=${taskId}&page_size=1000`);
  return Array.isArray(data) ? data : data.results ?? [];
}

async function listCvatTaskLabels(connection: CvatConnection, taskId: number): Promise<CvatLabel[]> {
  try {
    const data = await cvatFetch<CvatLabel[] | { results?: CvatLabel[] }>(connection, `/labels?task_id=${taskId}&page_size=1000`);
    return normalizeLabels(Array.isArray(data) ? data : data.results);
  } catch {
    return [];
  }
}

function extractUserName(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    const user = value as { username?: unknown; first_name?: unknown; last_name?: unknown; name?: unknown };
    if (typeof user.username === 'string' && user.username.trim()) return user.username.trim();
    const full = [user.first_name, user.last_name].filter((part): part is string => typeof part === 'string' && part.trim().length > 0).join(' ').trim();
    if (full) return full;
    if (typeof user.name === 'string' && user.name.trim()) return user.name.trim();
  }
  return undefined;
}

function normalizeIssueComment(raw: unknown): CvatIssueComment | null {
  if (typeof raw === 'string' && raw.trim()) return { message: raw.trim() };
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const message = typeof item.message === 'string'
    ? item.message
    : typeof item.comment === 'string'
      ? item.comment
      : typeof item.text === 'string'
        ? item.text
        : '';
  if (!message.trim()) return null;
  return {
    id: typeof item.id === 'number' && Number.isInteger(item.id) ? item.id : undefined,
    message: message.trim(),
    owner: extractUserName(item.owner ?? item.author),
    createdDate: typeof item.created_date === 'string' ? item.created_date : undefined,
    updatedDate: typeof item.updated_date === 'string' ? item.updated_date : undefined,
  };
}

function parseIssuePosition(value: unknown): [number, number] | null {
  if (Array.isArray(value) && value.length >= 2) {
    const x = Number(value[0]);
    const y = Number(value[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) return [x, y];
  }
  if (value && typeof value === 'object') {
    const obj = value as { x?: unknown; y?: unknown };
    const x = Number(obj.x);
    const y = Number(obj.y);
    if (Number.isFinite(x) && Number.isFinite(y)) return [x, y];
  }
  return null;
}

function parseOptionalId(value: unknown): number | null {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function normalizeIssue(raw: unknown): CvatIssue | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const id = parseOptionalId(item.id);
  const frameRaw = Number(item.frame);
  if (id === null || !Number.isInteger(frameRaw) || frameRaw < 0) return null;

  let comments: CvatIssueComment[] = [];
  let commentCount: number | undefined;
  let commentsLoaded = false;

  if (Array.isArray(item.comments)) {
    comments = item.comments.map(normalizeIssueComment).filter((c): c is CvatIssueComment => c !== null);
    commentCount = comments.length;
    commentsLoaded = true;
  } else if (item.comments && typeof item.comments === 'object') {
    const meta = item.comments as { count?: unknown };
    if (typeof meta.count === 'number' && Number.isFinite(meta.count)) {
      commentCount = meta.count;
      if (meta.count === 0) commentsLoaded = true;
    }
  } else if (typeof item.comment === 'string' && item.comment.trim()) {
    comments = [{ message: item.comment.trim(), owner: extractUserName(item.owner), createdDate: typeof item.created_date === 'string' ? item.created_date : undefined }];
    commentCount = 1;
    commentsLoaded = true;
  } else if (typeof item.message === 'string' && item.message.trim()) {
    comments = [{ message: item.message.trim(), owner: extractUserName(item.owner), createdDate: typeof item.created_date === 'string' ? item.created_date : undefined }];
    commentCount = 1;
    commentsLoaded = true;
  }

  return {
    id,
    jobId: parseOptionalId(item.job ?? item.job_id) ?? undefined,
    frame: frameRaw,
    position: parseIssuePosition(item.position),
    resolved: Boolean(item.resolved),
    owner: extractUserName(item.owner ?? item.author),
    assignee: extractUserName(item.assignee),
    createdDate: typeof item.created_date === 'string' ? item.created_date : undefined,
    updatedDate: typeof item.updated_date === 'string' ? item.updated_date : undefined,
    shapeId: parseOptionalId(item.shape_id ?? item.box_id ?? item.object_id ?? item.annotation_id),
    comments,
    commentCount,
    commentsLoaded,
  };
}

interface CvatPaginatedResponse<T> {
  results?: T[];
  next?: string | null;
}

const MAX_ISSUE_PAGES = 20;

export async function listCvatIssues(
  connection: CvatConnection,
  taskId: number,
  jobId?: number,
): Promise<CvatIssue[]> {
  const baseQuery = jobId ? `/issues?job_id=${jobId}&page_size=1000` : `/issues?task_id=${taskId}&page_size=1000`;
  const issues: CvatIssue[] = [];
  const seenIds = new Set<number>();

  for (let page = 1; page <= MAX_ISSUE_PAGES; page++) {
    const path = page === 1 ? baseQuery : `${baseQuery}&page=${page}`;
    const data = await cvatFetch<unknown[] | CvatPaginatedResponse<unknown>>(connection, path);
    const results = Array.isArray(data) ? data : (Array.isArray(data?.results) ? data.results : []);
    for (const raw of results) {
      const normalized = normalizeIssue(raw);
      if (normalized && !seenIds.has(normalized.id)) {
        seenIds.add(normalized.id);
        issues.push(normalized);
      }
    }
    if (Array.isArray(data) || !data?.next || results.length === 0) break;
  }

  return issues;
}

export async function listCvatIssueComments(
  connection: CvatConnection,
  issueId: number,
): Promise<CvatIssueComment[]> {
  const baseQuery = `/comments?issue_id=${issueId}&page_size=1000`;
  const comments: CvatIssueComment[] = [];

  for (let page = 1; page <= 5; page++) {
    const path = page === 1 ? baseQuery : `${baseQuery}&page=${page}`;
    const data = await cvatFetch<unknown[] | CvatPaginatedResponse<unknown>>(connection, path);
    const results = Array.isArray(data) ? data : (Array.isArray(data?.results) ? data.results : []);
    for (const raw of results) {
      const normalized = normalizeIssueComment(raw);
      if (normalized) comments.push(normalized);
    }
    if (Array.isArray(data) || !data?.next || results.length === 0) break;
  }

  return comments;
}

function toAttributes(
  values: { spec_id: number; value: string }[] | undefined,
  attributeNames: Map<number, string>,
): CVATAttribute[] {
  return (values ?? []).map(value => ({
    name: attributeNames.get(value.spec_id) ?? `attribute_${value.spec_id}`,
    value: value.value,
  }));
}

export function toCvatDataset(task: CvatTask, annotations: CvatAnnotations, frameRange?: CvatJobSummary): CVATDataset {
  const labels = normalizeLabels(task.labels);
  const labelsById = new Map(labels.map(label => [label.id, label]));
  const attributeNames = new Map<number, string>();
  labels.forEach(label => label.attributes?.forEach(attribute => attributeNames.set(attribute.id, attribute.name)));

  const frameMap = new Map<number, CVATFrameData>();
  const getFrame = (frameId: number): CVATFrameData => {
    let frame = frameMap.get(frameId);
    if (!frame) {
      const id = String(frameId);
      frame = { id, name: `Frame ${id}`, width: 0, height: 0, boxes: [] };
      frameMap.set(frameId, frame);
    }
    return frame;
  };

  let globalIndex = 1;
  const addShape = (shape: CvatShape, trackId?: number, trackAttributes?: { spec_id: number; value: string }[]) => {
    const isMask = shape.type === 'mask';
    if ((!isMask && shape.type !== 'rectangle') || shape.outside || shape.points.length < (isMask ? 5 : 4)) return;
    const label = labelsById.get(shape.label_id)?.name ?? `label_${shape.label_id}`;
    const [xtl, ytl, right, bottom] = isMask ? shape.points.slice(-4) : shape.points;
    if (isMask && (![xtl, ytl, right, bottom].every(Number.isFinite) || right < xtl || bottom < ytl)) return;
    // CVAT masks store RLE followed by inclusive pixel bounds.
    const xbr = isMask ? right + 1 : right;
    const ybr = isMask ? bottom + 1 : bottom;
    const frame = getFrame(shape.frame);
    frame.width = Math.max(frame.width, Math.ceil(xbr));
    frame.height = Math.max(frame.height, Math.ceil(ybr));
    const box: CVATBox = {
      id: String(shape.id ?? `${trackId ?? 'shape'}-${shape.frame}-${globalIndex}`),
      label,
      shapeType: shape.type,
      maskRle: isMask ? shape.points.slice(0, -4) : undefined,
      labelId: shape.label_id,
      serverShapeId: trackId === undefined && Number.isInteger(shape.id) ? shape.id : undefined,
      annotationKind: trackId === undefined ? 'shape' : 'track',
      serverPayload: Number.isInteger(shape.id) ? { ...shape, id: shape.id!, attributes: shape.attributes ? [...shape.attributes] : undefined } : undefined,
      xtl,
      ytl,
      xbr,
      ybr,
      occluded: Boolean(shape.occluded),
      z_order: shape.z_order,
      group_id: shape.group,
      source: shape.source,
      outside: shape.outside,
      keyframe: shape.keyframe,
      trackId: trackId === undefined ? undefined : String(trackId),
      attributes: [...toAttributes(trackAttributes, attributeNames), ...toAttributes(shape.attributes, attributeNames)],
      originalIndex: frame.boxes.length,
      globalIndex: globalIndex++,
    };
    frame.boxes.push(box);
  };

  const shapes = Array.isArray(annotations.shapes) ? annotations.shapes : [];
  const tracks = Array.isArray(annotations.tracks) ? annotations.tracks : [];

  shapes.forEach(shape => addShape(shape));
  tracks.forEach(track => {
    (Array.isArray(track.shapes) ? track.shapes : []).forEach(shape => addShape(shape, track.id, track.attributes));
  });

  if (Number.isInteger(frameRange?.start_frame) && Number.isInteger(frameRange?.stop_frame)) {
    const startFrame = frameRange!.start_frame!;
    const stopFrame = frameRange!.stop_frame!;
    for (let frameId = startFrame; frameId <= stopFrame; frameId++) getFrame(frameId);
  } else {
    for (let frameId = 0; frameId < (task.size ?? 0); frameId++) getFrame(frameId);
  }

  return {
    filename: `cvat-task-${task.id}.json`,
    taskName: task.name,
    labels: labels.map(label => label.name),
    labelColors: Object.fromEntries(labels.filter(label => label.color).map(label => [label.name, label.color!])),
    type: tracks.length > 0 ? 'tracks' : 'images',
    frames: [...frameMap.entries()].sort((a, b) => a[0] - b[0]).map(([, frame]) => frame),
  };
}

type CvatImageMeta = ViewerMeta;
function applyViewerMetadata(dataset: CVATDataset, payload: ViewerPayload): CVATDataset {
  const records = new Map(mapViewerPayload(payload).images.map(image => [image.key, image]));
  dataset.frames = dataset.frames.filter(frame => records.has(frame.id));
  for (const frame of dataset.frames) {
    const image = records.get(frame.id)!;
    frame.name = image.name; frame.width = image.width; frame.height = image.height;
  }
  dataset.viewerPayload = payload;
  return dataset;
}

async function cachedDesktopFetch<T>(
  connection: CvatConnection,
  cacheKey: string | null,
  fetcher: () => Promise<T>,
): Promise<T> {
  const desktop = connection.mode === 'electron' ? window.cvatDesktop : undefined;
  if (cacheKey && desktop?.getDatasetCache) {
    try {
      const hit = await desktop.getDatasetCache<T>(cacheKey);
      if (hit !== null && hit !== undefined) return hit;
    } catch { /* Fall back to network fetch. */ }
  }
  const fresh = await fetcher();
  if (cacheKey && desktop?.setDatasetCache) {
    void desktop.setDatasetCache(cacheKey, fresh).catch(() => {});
  }
  return fresh;
}

function cacheScopePrefix(connection: CvatConnection): string | null {
  if (connection.mode !== 'electron') return null;
  return apiBaseUrl(connection.serverUrl);
}

export interface CvatTaskLoadProgress {
  phase: 'task' | 'meta' | 'jobs';
  current: number;
  total: number;
  jobId?: number;
  fromCache?: boolean;
}

function mergeAnnotationsList(list: CvatAnnotations[]): CvatAnnotations {
  const shapes: CvatShape[] = [];
  const seenShapeIds = new Set<number>();
  const tracks: CvatTrack[] = [];
  const seenTrackIds = new Set<number>();
  for (const item of list) {
    for (const shape of item.shapes ?? []) {
      if (Number.isInteger(shape.id)) {
        if (seenShapeIds.has(shape.id!)) continue;
        seenShapeIds.add(shape.id!);
      }
      shapes.push(shape);
    }
    for (const track of item.tracks ?? []) {
      if (Number.isInteger(track.id)) {
        if (seenTrackIds.has(track.id)) continue;
        seenTrackIds.add(track.id);
      }
      tracks.push(track);
    }
  }
  return { shapes, tracks };
}

async function loadCvatTaskAnnotationsPerJob(
  connection: CvatConnection,
  taskId: number,
  onProgress?: (progress: CvatTaskLoadProgress) => void,
): Promise<CvatAnnotations | null> {
  if (connection.mode !== 'electron') return null;
  const scope = cacheScopePrefix(connection);
  let taskJobs: CvatJobSummary[] = [];
  try {
    taskJobs = await listCvatJobs(connection, taskId);
  } catch {
    taskJobs = [];
  }
  if (taskJobs.length === 0) return null;

  const desktop = window.cvatDesktop;
  const jobAnnotationsList: CvatAnnotations[] = [];
  for (let i = 0; i < taskJobs.length; i++) {
    const job = taskJobs[i];
    const jobUpdated = job.updated_date ?? '';
    const cacheKey = scope && jobUpdated ? `${scope}|job:${job.id}|annotations|${jobUpdated}` : null;
    let hit: CvatAnnotations | null = null;
    if (cacheKey && desktop?.getDatasetCache) {
      try {
        hit = await desktop.getDatasetCache<CvatAnnotations>(cacheKey);
      } catch {
        hit = null;
      }
    }
    if (hit) {
      jobAnnotationsList.push(hit);
      onProgress?.({ phase: 'jobs', current: i + 1, total: taskJobs.length, jobId: job.id, fromCache: true });
    } else {
      onProgress?.({ phase: 'jobs', current: i + 1, total: taskJobs.length, jobId: job.id, fromCache: false });
      const fresh = await cvatFetch<CvatAnnotations>(connection, `/jobs/${job.id}/annotations`);
      jobAnnotationsList.push(fresh);
      if (cacheKey && desktop?.setDatasetCache) {
        void desktop.setDatasetCache(cacheKey, fresh).catch(() => {});
      }
      if (i + 1 < taskJobs.length) {
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    }
  }
  return mergeAnnotationsList(jobAnnotationsList);
}

export async function loadCvatTaskDataset(
  connection: CvatConnection,
  taskId: number,
  onProgress?: (progress: CvatTaskLoadProgress) => void,
): Promise<CVATDataset> {
  const scope = cacheScopePrefix(connection);
  onProgress?.({ phase: 'task', current: 0, total: 1 });
  const task = await cvatFetch<CvatTask>(connection, `/tasks/${taskId}`);
  const updated = task.updated_date ?? '';
  const sizeKey = task.size ?? '';

  onProgress?.({ phase: 'meta', current: 0, total: 2 });
  const labels = await cachedDesktopFetch(
    connection,
    scope && updated ? `${scope}|task:${taskId}|labels|${updated}` : null,
    () => listCvatTaskLabels(connection, taskId),
  );
  onProgress?.({ phase: 'meta', current: 1, total: 2 });
  const meta = await cachedDesktopFetch(
    connection,
    scope ? `${scope}|task:${taskId}|meta|${sizeKey}` : null,
    () => cvatFetch<CvatImageMeta>(connection, `/tasks/${taskId}/data/meta`),
  );

  let annotations = await loadCvatTaskAnnotationsPerJob(connection, taskId, onProgress);
  if (!annotations) {
    annotations = await cachedDesktopFetch(
      connection,
      scope && updated ? `${scope}|task:${taskId}|annotations|${updated}` : null,
      () => cvatFetch<CvatAnnotations>(connection, `/tasks/${taskId}/annotations`),
    );
  }

  return {
    ...applyViewerMetadata(toCvatDataset({ ...task, labels: labels.length > 0 ? labels : task.labels }, annotations), { task, meta, labels, annotations }),
    source: 'cvat',
    cvatContext: { serverUrl: connection.mode === 'electron' || connection.mode === 'direct' ? connection.serverUrl : '', taskId },
  };
}

export function rebuildCvatDatasetFromPayload(previous: CVATDataset, payload: ViewerPayload): CVATDataset {
  const taskInput: CvatTask = {
    ...payload.task,
    name: payload.job ? `${payload.task.name} — Job #${payload.job.id}` : payload.task.name,
    labels: payload.labels.length > 0 ? payload.labels : (payload.task as CvatTask).labels,
  };
  const rebuilt = applyViewerMetadata(toCvatDataset(taskInput, payload.annotations as CvatAnnotations, payload.job), payload);
  return {
    ...rebuilt,
    filename: previous.filename,
    taskName: previous.taskName ?? rebuilt.taskName,
    source: previous.source,
    cvatContext: previous.cvatContext,
  };
}

export async function refreshCvatAnnotations(
  connection: CvatConnection,
  previous: CVATDataset,
  taskId: number,
  jobId?: number,
  onProgress?: (progress: CvatTaskLoadProgress) => void,
): Promise<CVATDataset> {
  if (!previous.viewerPayload) {
    return jobId
      ? loadCvatJobDataset(connection, taskId, jobId)
      : loadCvatTaskDataset(connection, taskId, onProgress);
  }
  const annotations = jobId != null
    ? await getAnnotations(connection, taskId, jobId)
    : (await loadCvatTaskAnnotationsPerJob(connection, taskId, onProgress)) ?? await getAnnotations(connection, taskId);
  return rebuildCvatDatasetFromPayload(previous, {
    ...previous.viewerPayload,
    annotations,
  });
}

export async function loadCvatJobDataset(connection: CvatConnection, taskId: number, jobId: number): Promise<CVATDataset> {
  const scope = cacheScopePrefix(connection);
  const [task, job] = await Promise.all([
    cvatFetch<CvatTask>(connection, `/tasks/${taskId}`),
    cvatFetch<CvatJob>(connection, `/jobs/${jobId}`),
  ]);
  if (job.task_id !== undefined && job.task_id !== taskId) throw new Error('Job không thuộc Task đã chọn.');
  const taskUpdated = task.updated_date ?? '';
  const jobUpdated = job.updated_date ?? taskUpdated;
  const sizeKey = task.size ?? '';
  const jobRange = `${job.start_frame ?? ''}-${job.stop_frame ?? ''}`;
  const [annotations, labels, meta, jobMeta] = await Promise.all([
    cachedDesktopFetch(
      connection,
      scope && jobUpdated ? `${scope}|job:${jobId}|annotations|${jobUpdated}` : null,
      () => cvatFetch<CvatAnnotations>(connection, `/jobs/${jobId}/annotations`),
    ),
    cachedDesktopFetch(
      connection,
      scope && taskUpdated ? `${scope}|task:${taskId}|labels|${taskUpdated}` : null,
      () => listCvatTaskLabels(connection, taskId),
    ),
    cachedDesktopFetch(
      connection,
      scope ? `${scope}|task:${taskId}|meta|${sizeKey}` : null,
      () => cvatFetch<CvatImageMeta>(connection, `/tasks/${taskId}/data/meta`),
    ),
    connection.mode === 'electron'
      ? cachedDesktopFetch(
          connection,
          scope ? `${scope}|job:${jobId}|meta|${jobRange}` : null,
          () => cvatFetch<ViewerMeta>(connection, `/jobs/${jobId}/data/meta`),
        )
      : undefined,
  ]);
  return {
    ...applyViewerMetadata(toCvatDataset({ ...task, name: `${task.name} — Job #${jobId}`, labels: labels.length > 0 ? labels : task.labels }, annotations, job), { task, meta, labels, annotations, job: job as NonNullable<ViewerPayload['job']>, jobMeta }),
    source: 'cvat',
    viewerPayload: { task, meta, labels, annotations, job: job as NonNullable<ViewerPayload['job']>, jobMeta },
    cvatContext: { serverUrl: connection.mode === 'electron' || connection.mode === 'direct' ? connection.serverUrl : '', taskId, jobId },
  };
}

export interface CvatDeleteResult {
  backupPath: string;
  deletedShapeIds: number[];
}

function comparableShape(shape: CvatShapePayload | undefined): unknown {
  if (!shape) return null;
  return {
    id: shape.id,
    label_id: shape.label_id,
    frame: shape.frame,
    type: shape.type,
    points: shape.points,
    occluded: shape.occluded,
    z_order: shape.z_order,
    group: shape.group,
    source: shape.source,
    outside: shape.outside,
    keyframe: shape.keyframe,
    attributes: [...(shape.attributes ?? [])].sort((a, b) => a.spec_id - b.spec_id || a.value.localeCompare(b.value)),
  };
}

function shapeMatches(expected: CvatShapePayload | undefined, actual: CvatShape | undefined): boolean {
  return Boolean(expected && actual && Number.isInteger(actual.id) && JSON.stringify(comparableShape(expected)) === JSON.stringify(comparableShape(actual as CvatShapePayload)));
}

async function getAnnotations(connection: CvatConnection, taskId: number, jobId?: number): Promise<CvatAnnotations> {
  const path = jobId ? `/jobs/${jobId}/annotations` : `/tasks/${taskId}/annotations`;
  return cvatFetch<CvatAnnotations>(connection, path);
}

/**
 * Desktop-only, optimistic-but-verified deletion of selected Job or Task Shapes.
 * The server is re-read immediately before and after PATCH; no retry is made.
 */
export async function deleteCvatJobShapes(
  connection: CvatConnection,
  taskId: number,
  jobId: number | undefined,
  deleteBoxes: CVATBox[],
  keepBoxes: CVATBox[],
  options?: { skipVerification?: boolean },
): Promise<CvatDeleteResult> {
  if (connection.mode !== 'electron') throw new Error('Xóa annotation CVAT chỉ được phép trên bản desktop.');
  if (!window.cvatDesktop?.saveBackup) throw new Error('Bản desktop hiện không hỗ trợ lưu bản sao phục hồi.');
  if (deleteBoxes.length === 0) throw new Error('Chưa chọn box nào để xóa.');

  const allBoxes = [...deleteBoxes, ...keepBoxes];
  if (allBoxes.some(box => box.annotationKind !== 'shape' || !Number.isInteger(box.serverShapeId) || !box.serverPayload)) {
    throw new Error('Chỉ được xóa Shape có ID server từ một CVAT Job hoặc Task; Track và dữ liệu ZIP không được hỗ trợ.');
  }
  const uniqueDeleteIds = [...new Set(deleteBoxes.map(box => box.serverShapeId!))];
  const uniqueKeepIds = [...new Set(keepBoxes.map(box => box.serverShapeId!))];
  if (uniqueDeleteIds.some(id => uniqueKeepIds.includes(id))) {
    throw new Error('Một Shape đang vừa được chọn giữ vừa được chọn xóa. Hãy kiểm tra lại lựa chọn.');
  }

  if (!options?.skipVerification) {
    const before = await getAnnotations(connection, taskId, jobId);
    const beforeShapes = new Map((before.shapes ?? []).filter(shape => Number.isInteger(shape.id)).map(shape => [shape.id!, shape]));
    for (const box of allBoxes) {
      const current = beforeShapes.get(box.serverShapeId!);
      if (!current || !shapeMatches(box.serverPayload, current)) {
        throw new Error(`Dữ liệu Shape #${box.serverShapeId} đã thay đổi trên CVAT. Hãy tải lại trước khi xóa.`);
      }
    }
  }

  const backup = await window.cvatDesktop.saveBackup({
    savedAt: new Date().toISOString(),
    serverUrl: connection.serverUrl,
    taskId,
    jobId,
    deletedShapes: deleteBoxes.map(box => box.serverPayload),
    keptShapes: keepBoxes.map(box => box.serverPayload),
  });

  const patchPath = jobId ? `/jobs/${jobId}/annotations?action=delete` : `/tasks/${taskId}/annotations?action=delete`;
  if (options?.skipVerification) {
    await cvatFetch<unknown>(connection, patchPath, {
      method: 'PATCH',
      body: {
        shapes: deleteBoxes.map(box => box.serverPayload),
        tracks: [],
        tags: [],
      },
    });
    return { backupPath: backup.path, deletedShapeIds: uniqueDeleteIds };
  }

  let patchError: unknown = null;
  try {
    await cvatFetch<unknown>(connection, patchPath, {
      method: 'PATCH',
      body: {
        shapes: deleteBoxes.map(box => box.serverPayload),
        tracks: [],
        tags: [],
      },
    });
  } catch (error) {
    patchError = error;
  }

  const after = await getAnnotations(connection, taskId, jobId);
  const afterShapes = new Map((after.shapes ?? []).filter(shape => Number.isInteger(shape.id)).map(shape => [shape.id!, shape]));
  const remainingDeletes = uniqueDeleteIds.filter(id => afterShapes.has(id));
  const missingKeepers = uniqueKeepIds.filter(id => !afterShapes.has(id));
  const changedKeepers = keepBoxes.some(box => !shapeMatches(box.serverPayload, afterShapes.get(box.serverShapeId!)));
  if (remainingDeletes.length > 0 || missingKeepers.length > 0 || changedKeepers) {
    const detail = [
      patchError instanceof Error ? `API báo lỗi nhưng GET sau đó chưa xác nhận đầy đủ: ${patchError.message}` : '',
      remainingDeletes.length ? `chưa xóa: ${remainingDeletes.join(', ')}` : '',
      missingKeepers.length ? `box giữ đã mất: ${missingKeepers.join(', ')}` : '',
      changedKeepers ? 'box giữ đã thay đổi' : '',
    ].filter(Boolean).join('; ');
    throw new Error(`Không thể xác minh thao tác xóa (${detail || 'kết quả không rõ'}). Hãy tải lại Job; không tự gửi lại lệnh.`);
  }

  return { backupPath: backup.path, deletedShapeIds: uniqueDeleteIds };
}

export type CvatCreateShapeInput = Omit<CvatShapePayload, 'id'>;

/**
 * Desktop-only creation of new Job or Task Shapes (used for copying a box across frames).
 */
export async function createCvatJobShapes(
  connection: CvatConnection,
  taskId: number,
  jobId: number | undefined,
  shapes: CvatCreateShapeInput[],
): Promise<CvatShape[]> {
  if (connection.mode !== 'electron') throw new Error('Tạo annotation CVAT chỉ được phép trên bản desktop.');
  if (shapes.length === 0) return [];

  const path = jobId ? `/jobs/${jobId}/annotations?action=create` : `/tasks/${taskId}/annotations?action=create`;
  const result = await cvatFetch<{ shapes?: CvatShape[] }>(connection, path, {
    method: 'PATCH',
    body: {
      shapes,
      tracks: [],
      tags: [],
    },
  });

  const created = Array.isArray(result?.shapes) ? result.shapes : [];
  if (created.length !== shapes.length) {
    throw new Error(`CVAT chỉ tạo được ${created.length}/${shapes.length} box. Hãy tải lại để kiểm tra.`);
  }
  return created;
}

export type CvatUpdateShapeInput = CvatShapePayload;

/**
 * Desktop-only update of existing Job or Task Shapes (used for resizing a box).
 */
export async function updateCvatJobShapes(
  connection: CvatConnection,
  taskId: number,
  jobId: number | undefined,
  shapes: CvatUpdateShapeInput[],
): Promise<CvatShape[]> {
  if (connection.mode !== 'electron') throw new Error('Cập nhật annotation CVAT chỉ được phép trên bản desktop.');
  if (shapes.length === 0) return [];

  const path = jobId ? `/jobs/${jobId}/annotations?action=update` : `/tasks/${taskId}/annotations?action=update`;
  const result = await cvatFetch<{ shapes?: CvatShape[] }>(connection, path, {
    method: 'PATCH',
    body: {
      shapes,
      tracks: [],
      tags: [],
    },
  });

  const updated = Array.isArray(result?.shapes) ? result.shapes : [];
  if (updated.length !== shapes.length) {
    throw new Error(`CVAT chỉ cập nhật được ${updated.length}/${shapes.length} box. Hãy tải lại để kiểm tra.`);
  }
  return updated;
}

function proxyUrl(path: string): string {
  if (path === '/tasks?page_size=1000') return '/api/cvat?resource=tasks';
  const jobsMatch = path.match(/^\/jobs\?task_id=(\d+)&page_size=1000$/);
  if (jobsMatch) return `/api/cvat?resource=jobs&taskId=${jobsMatch[1]}`;
  const labelsMatch = path.match(/^\/labels\?task_id=(\d+)&page_size=1000$/);
  if (labelsMatch) return `/api/cvat?resource=labels&taskId=${labelsMatch[1]}`;
  const taskIssuesMatch = path.match(/^\/issues\?task_id=(\d+)&page_size=1000(?:&page=(\d+))?$/);
  if (taskIssuesMatch) return `/api/cvat?resource=issues&taskId=${taskIssuesMatch[1]}${taskIssuesMatch[2] ? `&page=${taskIssuesMatch[2]}` : ''}`;
  const jobIssuesMatch = path.match(/^\/issues\?job_id=(\d+)&page_size=1000(?:&page=(\d+))?$/);
  if (jobIssuesMatch) return `/api/cvat?resource=jobIssues&jobId=${jobIssuesMatch[1]}${jobIssuesMatch[2] ? `&page=${jobIssuesMatch[2]}` : ''}`;
  const commentsMatch = path.match(/^\/comments\?issue_id=(\d+)&page_size=1000(?:&page=(\d+))?$/);
  if (commentsMatch) return `/api/cvat?resource=issueComments&issueId=${commentsMatch[1]}${commentsMatch[2] ? `&page=${commentsMatch[2]}` : ''}`;
  const jobMatch = path.match(/^\/jobs\/(\d+)(\/annotations)?$/);
  if (jobMatch) return `/api/cvat?resource=${jobMatch[2] ? 'jobAnnotations' : 'job'}&jobId=${jobMatch[1]}`;
  const metaMatch = path.match(/^\/tasks\/(\d+)\/data\/meta$/);
  if (metaMatch) return `/api/cvat?resource=meta&taskId=${metaMatch[1]}`;
  const match = path.match(/^\/tasks\/(\d+)(\/annotations)?$/);
  if (!match) throw new Error('Yêu cầu CVAT không được hỗ trợ.');
  const resource = match[2] ? 'annotations' : 'task';
  return `/api/cvat?resource=${resource}&taskId=${match[1]}`;
}

export async function loadCvatFrameImage(connection: CvatConnection, taskId: number, frameId: string, jobId?: number): Promise<Blob> {
  if (connection.mode === 'electron') {
    const response = await requestDesktop(connection, jobId ? { resource: 'jobFrame', jobId, frameId } : { resource: 'frame', taskId, frameId });
    if (response.status < 200 || response.status >= 300) throw new Error(`Không thể tải ảnh Frame ${frameId} từ CVAT (${response.status}).`);
    return new Blob([response.data as Uint8Array], { type: response.contentType });
  }

  const response = await fetch(
    connection.mode === 'vercel'
      ? `/api/cvat?resource=${jobId ? 'jobFrame' : 'frame'}&${jobId ? `jobId=${jobId}` : `taskId=${taskId}`}&frameId=${encodeURIComponent(frameId)}`
      : `${apiBaseUrl(connection.serverUrl)}/${jobId ? `jobs/${jobId}` : `tasks/${taskId}`}/data?type=frame&number=${encodeURIComponent(frameId)}&quality=original`,
    {
      headers: {
        Accept: '*/*',
        ...(connection.mode === 'direct' ? { Authorization: `Bearer ${connection.token.trim()}` } : {}),
      },
    },
  );

  if (!response.ok) throw new Error(`Không thể tải ảnh Frame ${frameId} từ CVAT (${response.status}).`);
  return response.blob();
}

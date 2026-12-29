import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import {
  CheckCircle2,
  CloudUpload,
  Download,
  ExternalLink,
  Eye,
  FileArchive,
  FolderDown,
  FolderOpen,
  ListChecks,
  LoaderCircle,
  Lock,
  LogIn,
  PauseCircle,
  Search,
  Server,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import { useLocale } from '../i18n/LocaleProvider';
import type { CVATDataset } from '../types';
import {
  getCvatJobTaskId,
  listCvatTasks,
  loadCvatJobShapesCached,
  loadCvatTaskMetadataBundle,
  type CvatConnection,
  type CvatJobSummary,
  type CvatShape,
  type CvatTaskMetadataBundle,
  type CvatTaskSummary,
  type GDriveStatus,
  type GDriveUploadResult,
} from '../utils/cvatApi';
import {
  buildNeighborExportBundleName,
  buildNeighborExportManifest,
  buildNeighborSubsetCvatXml,
  buildTaskFrameCatalog,
  ensureImageExtension,
  sanitizeRelativeImagePath,
  selectJobAndNameNeighbors,
  selectWholeTaskSorted,
  type DownloadScope,
  type NeighborSelectedFrame,
} from '../utils/neighborImageDownloader';
import StatusPill from './ui/StatusPill';

const DEFAULT_SERVERS = [
  'http://10.43.2.147:8080',
  'http://10.43.2.12:8080',
];

const RADIUS_PRESETS = [0, 3, 5, 10, 20, 50];
const OUTPUT_MODE_STORAGE_KEY = 'cvat-neighbor-output-mode-v2';
const DOWNLOAD_SCOPE_STORAGE_KEY = 'cvat-neighbor-download-scope';

type OutputMode = 'drive' | 'zip' | 'folder' | 'both';

interface NeighborImageDownloaderPanelProps {
  currentDataset?: CVATDataset | null;
  cvatConnection?: CvatConnection | null;
  onOpenZipFileInApp?: (file: File) => Promise<void> | void;
  onOpenSettings?: () => void;
}

interface DownloadProgressState {
  phase: 'preparing' | 'annotations' | 'images' | 'packaging' | 'uploading' | 'done' | 'cancelled' | 'error';
  current: number;
  total: number;
  currentFrameName?: string;
  bytesDownloaded: number;
  savedFolderPath?: string;
  savedZipPath?: string;
  generatedZipFile?: File;
  driveResult?: GDriveUploadResult;
  message?: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function buildTaskRevisionString(meta: CvatTaskMetadataBundle['meta']): string {
  const framesMeta = Array.isArray(meta.frames) ? meta.frames : [];
  const first = framesMeta[0];
  const last = framesMeta[framesMeta.length - 1];
  return JSON.stringify([
    'images-v3',
    meta.size ?? framesMeta.length,
    meta.start_frame ?? 0,
    meta.stop_frame ?? 0,
    framesMeta.length,
    first ? [first.name, first.width, first.height] : null,
    last ? [last.name, last.width, last.height] : null,
  ]);
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export default function NeighborImageDownloaderPanel({
  currentDataset,
  cvatConnection,
  onOpenZipFileInApp,
  onOpenSettings,
}: NeighborImageDownloaderPanelProps) {
  const { locale } = useLocale();
  const vi = locale === 'vi';
  const desktop = typeof window !== 'undefined' ? window.cvatDesktop : undefined;
  const desktopAvailable = Boolean(desktop);

  // ── Server & PAT connection (shares saved defaults with CvatConnectPanel) ──
  const [serverUrl, setServerUrl] = useState(() => {
    if (cvatConnection && (cvatConnection.mode === 'electron' || cvatConnection.mode === 'direct')) {
      return cvatConnection.serverUrl;
    }
    try {
      return localStorage.getItem('cvat-connection-server') || DEFAULT_SERVERS[0];
    } catch {
      return DEFAULT_SERVERS[0];
    }
  });
  const [token, setToken] = useState(() =>
    cvatConnection && (cvatConnection.mode === 'electron' || cvatConnection.mode === 'direct')
      ? cvatConnection.token
      : '',
  );
  const [hasDefaultToken, setHasDefaultToken] = useState(false);
  const [isTokenRestoring, setIsTokenRestoring] = useState(false);

  // ── Task & Job selection ──
  const [tasks, setTasks] = useState<CvatTaskSummary[]>([]);
  const [taskIdInput, setTaskIdInput] = useState(() =>
    currentDataset?.cvatContext?.taskId ? String(currentDataset.cvatContext.taskId) : '',
  );
  const [jobIdInput, setJobIdInput] = useState(() =>
    currentDataset?.cvatContext?.jobId ? String(currentDataset.cvatContext.jobId) : '',
  );
  const [bundle, setBundle] = useState<CvatTaskMetadataBundle | null>(null);
  const [isLoadingMeta, setIsLoadingMeta] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // ── Neighbor selection & server-friendly throttling options ──
  const [downloadScope, setDownloadScope] = useState<DownloadScope>(() => {
    try {
      const saved = localStorage.getItem(DOWNLOAD_SCOPE_STORAGE_KEY);
      return saved === 'whole_task' ? 'whole_task' : 'job_neighbors';
    } catch {
      return 'job_neighbors';
    }
  });
  const [neighborRadius, setNeighborRadius] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('cvat-neighbor-radius'));
      return Number.isFinite(saved) && saved >= 0 ? Math.min(500, Math.floor(saved)) : 5;
    } catch {
      return 5;
    }
  });
  const [includeNeighborAnnotations, setIncludeNeighborAnnotations] = useState(true);
  const [outputMode, setOutputMode] = useState<OutputMode>(() => {
    try {
      const saved = localStorage.getItem(OUTPUT_MODE_STORAGE_KEY);
      return saved === 'folder' || saved === 'both' || saved === 'zip' || saved === 'drive' ? saved : 'drive';
    } catch {
      return 'drive';
    }
  });
  const [uploadToDriveAlso, setUploadToDriveAlso] = useState<boolean>(false);
  const [gdriveStatus, setGdriveStatus] = useState<GDriveStatus | null>(null);
  const [isDriveSigningIn, setIsDriveSigningIn] = useState<boolean>(false);
  const [driveFolderUrl, setDriveFolderUrl] = useState<string>('');
  const [driveFilenameInput, setDriveFilenameInput] = useState<string>('');
  const [driveOverwrite, setDriveOverwrite] = useState<boolean>(true);
  const [targetFolderDir, setTargetFolderDir] = useState<string>(() => {
    try {
      return localStorage.getItem('cvat-neighbor-export-dir') || '';
    } catch {
      return '';
    }
  });
  const [concurrency, setConcurrency] = useState<1 | 2 | 3>(2);
  const [requestDelayMs, setRequestDelayMs] = useState<number>(150);

  // ── Preview table filter ──
  const [previewFilterRole, setPreviewFilterRole] = useState<'all' | 'job' | 'neighbor'>('all');
  const [previewSearch, setPreviewSearch] = useState('');
  const [previewLimit, setPreviewLimit] = useState(120);

  // ── Download execution state ──
  const [downloadState, setDownloadState] = useState<DownloadProgressState | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Sync from active session if user opened a Job/Task in main workspace
  const syncedContextRef = useRef('');
  useEffect(() => {
    const ctx = currentDataset?.cvatContext;
    if (!ctx?.taskId) return;
    const key = `${ctx.serverUrl}:${ctx.taskId}:${ctx.jobId ?? ''}`;
    if (syncedContextRef.current === key) return;
    syncedContextRef.current = key;
    if (ctx.serverUrl) setServerUrl(ctx.serverUrl);
    setTaskIdInput(String(ctx.taskId));
    if (ctx.jobId) setJobIdInput(String(ctx.jobId));
  }, [currentDataset]);

  // Restore DPAPI stored PAT when serverUrl changes
  useEffect(() => {
    let active = true;
    try {
      const url = new URL(serverUrl);
      if (!['http:', 'https:'].includes(url.protocol)) return;
    } catch {
      setIsTokenRestoring(false);
      return;
    }
    if (desktopAvailable) setIsTokenRestoring(true);
    void desktop?.hasDefaultToken().then((hasTok) => {
      if (active) setHasDefaultToken(hasTok);
    });
    void desktop
      ?.getStoredToken(serverUrl)
      .then((stored) => {
        if (active && stored) setToken(stored);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setIsTokenRestoring(false);
      });
    return () => {
      active = false;
    };
  }, [desktop, desktopAvailable, serverUrl]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const refreshGDriveStatus = useCallback(() => {
    if (!desktop?.gdriveStatus) return;
    void desktop
      .gdriveStatus()
      .then((st) => {
        setGdriveStatus(st);
        setDriveFolderUrl((prev) => prev || st.defaultFolderUrl || '');
      })
      .catch(() => {});
  }, [desktop]);

  useEffect(() => {
    refreshGDriveStatus();
  }, [refreshGDriveStatus]);

  const getConnection = useCallback(
    (): CvatConnection => ({
      mode: 'electron',
      serverUrl: serverUrl.trim(),
      token: token.trim(),
    }),
    [serverUrl, token],
  );

  const parseNumericId = (raw: string, segment: 'tasks' | 'jobs'): number => {
    const trimmed = raw.trim();
    const match = trimmed.match(new RegExp(`/${segment}/(\\d+)(?:[/?#]|$)`));
    if (match) return Number(match[1]);
    const cleaned = trimmed.replace(/^#/, '');
    return /^\d+$/.test(cleaned) ? Number(cleaned) : NaN;
  };

  const handleListTasks = async () => {
    if (!serverUrl.trim() || (!token.trim() && !hasDefaultToken)) {
      setError(vi ? 'Nhập URL CVAT và PAT trước.' : 'Enter CVAT server URL and PAT first.');
      return;
    }
    setError(null);
    setIsLoadingMeta(true);
    try {
      await desktop?.saveToken(token, serverUrl);
      const list = await listCvatTasks(getConnection());
      setTasks(list);
      if (list.length > 0 && !taskIdInput.trim()) {
        setTaskIdInput(String(list[0].id));
      }
      if (list.length === 0) {
        setError(vi ? 'Không tìm thấy Task nào mà token có quyền đọc.' : 'No readable Tasks found.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoadingMeta(false);
    }
  };

  const handleAnalyzeMetadata = async () => {
    if (!desktopAvailable) {
      setError(vi ? 'Công cụ tải ảnh CVAT chỉ hoạt động trong app Windows.' : 'CVAT image downloader requires the Windows desktop app.');
      return;
    }
    let resolvedTaskId = parseNumericId(taskIdInput, 'tasks');
    const parsedJobId = parseNumericId(jobIdInput, 'jobs');

    if ((!Number.isInteger(resolvedTaskId) || resolvedTaskId < 1) && (!Number.isInteger(parsedJobId) || parsedJobId < 1)) {
      setError(vi ? 'Hãy nhập Job ID (hoặc link Job) hoặc Task ID hợp lệ.' : 'Enter a valid Job ID (or Job URL) or Task ID.');
      return;
    }

    setError(null);
    setIsLoadingMeta(true);
    try {
      const conn = getConnection();
      await desktop?.saveToken(token, serverUrl);
      if (!Number.isInteger(resolvedTaskId) || resolvedTaskId < 1) {
        resolvedTaskId = await getCvatJobTaskId(conn, parsedJobId);
        setTaskIdInput(String(resolvedTaskId));
      }
      let loaded = await loadCvatTaskMetadataBundle(conn, resolvedTaskId);
      if (
        Number.isInteger(parsedJobId) &&
        parsedJobId > 0 &&
        !loaded.jobs.some((j) => j.id === parsedJobId)
      ) {
        // User entered a Job ID belonging to a different Task — auto-resolve its owning Task!
        const actualTaskId = await getCvatJobTaskId(conn, parsedJobId);
        if (actualTaskId !== resolvedTaskId) {
          resolvedTaskId = actualTaskId;
          setTaskIdInput(String(actualTaskId));
          loaded = await loadCvatTaskMetadataBundle(conn, actualTaskId);
        }
      }
      setBundle(loaded);
      if (loaded.jobs.length > 0) {
        const matchJob = loaded.jobs.find((j) => j.id === parsedJobId) ?? loaded.jobs[0];
        setJobIdInput(String(matchJob.id));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoadingMeta(false);
    }
  };

  // Auto-populate from currentDataset.viewerPayload if it matches the typed Task ID and bundle isn't loaded yet
  useEffect(() => {
    if (bundle || !currentDataset?.viewerPayload || !cvatConnection) return;
    const payload = currentDataset.viewerPayload;
    const typedTid = Number(taskIdInput);
    if (payload.task?.id && (!typedTid || typedTid === payload.task.id)) {
      let cancelled = false;
      void loadCvatTaskMetadataBundle(cvatConnection, payload.task.id)
        .then((loaded) => {
          if (cancelled) return;
          setBundle(loaded);
          if (payload.job?.id) {
            setJobIdInput(String(payload.job.id));
          } else if (loaded.jobs[0]) {
            setJobIdInput(String(loaded.jobs[0].id));
          }
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }
  }, [bundle, currentDataset, cvatConnection, taskIdInput]);

  const catalog = useMemo(() => {
    if (!bundle) return [];
    return buildTaskFrameCatalog({
      task: bundle.task,
      meta: bundle.meta,
      jobs: bundle.jobs,
    });
  }, [bundle]);

  const selectedAnchorJob: CvatJobSummary | null = useMemo(() => {
    if (!bundle) return null;
    const jid = parseNumericId(jobIdInput, 'jobs');
    return bundle.jobs.find((j) => j.id === jid) ?? null;
  }, [bundle, jobIdInput]);

  const selectionSummary = useMemo(() => {
    if (!bundle || catalog.length === 0) return null;
    if (downloadScope === 'whole_task') {
      return selectWholeTaskSorted(catalog);
    }
    if (!selectedAnchorJob) return null;
    return selectJobAndNameNeighbors(catalog, selectedAnchorJob, neighborRadius);
  }, [bundle, downloadScope, selectedAnchorJob, catalog, neighborRadius]);

  const filteredPreviewFrames = useMemo(() => {
    if (!selectionSummary) return [];
    const q = previewSearch.trim().toLowerCase();
    return selectionSummary.selectedFrames.filter((f) => {
      if (previewFilterRole === 'job' && f.role !== 'job') return false;
      if (previewFilterRole === 'neighbor' && f.role === 'job') return false;
      if (q) {
        const hay = `${f.name} ${f.frameId} ${f.jobId ?? ''} ${f.jobAssignee ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [selectionSummary, previewFilterRole, previewSearch]);

  const handleScopeChange = (scope: DownloadScope) => {
    setDownloadScope(scope);
    if (scope === 'whole_task') {
      setPreviewFilterRole('all');
    }
    try {
      localStorage.setItem(DOWNLOAD_SCOPE_STORAGE_KEY, scope);
    } catch {}
  };

  const handleRadiusChange = (val: number) => {
    const clamped = Math.max(0, Math.min(500, Math.floor(Number.isFinite(val) ? val : 0)));
    setNeighborRadius(clamped);
    try {
      localStorage.setItem('cvat-neighbor-radius', String(clamped));
    } catch {}
  };

  const handleOutputModeChange = (mode: OutputMode) => {
    setOutputMode(mode);
    try {
      localStorage.setItem(OUTPUT_MODE_STORAGE_KEY, mode);
    } catch {}
  };

  const handleQuickDriveSignIn = async () => {
    if (!desktop?.gdriveSignIn || isDriveSigningIn) return;
    setIsDriveSigningIn(true);
    setError(null);
    try {
      const updated = await desktop.gdriveSignIn();
      setGdriveStatus(updated);
      setDriveFolderUrl((prev) => prev || updated.defaultFolderUrl || '');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      refreshGDriveStatus();
    } finally {
      setIsDriveSigningIn(false);
    }
  };

  const handlePickFolder = async () => {
    if (!desktop?.exportPickFolder) return;
    try {
      const picked = await desktop.exportPickFolder(targetFolderDir || undefined);
      if (picked) {
        setTargetFolderDir(picked);
        try {
          localStorage.setItem('cvat-neighbor-export-dir', picked);
        } catch {}
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const isRunning =
    downloadState?.phase === 'preparing' ||
    downloadState?.phase === 'annotations' ||
    downloadState?.phase === 'images' ||
    downloadState?.phase === 'packaging' ||
    downloadState?.phase === 'uploading';

  const openExternalLink = (url: string) => {
    if (desktop?.exportOpenExternalUrl) {
      void desktop.exportOpenExternalUrl(url).catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
      });
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  const handleCancelDownload = () => {
    abortControllerRef.current?.abort();
  };

  const wantsDriveUpload = outputMode === 'drive' || uploadToDriveAlso;
  const isDriveReady = Boolean(gdriveStatus?.configured && gdriveStatus?.connected);

  const handleStartDownload = async () => {
    if (isRunning || !bundle || !selectionSummary) return;
    if (downloadScope === 'job_neighbors' && !selectedAnchorJob) return;
    const effectiveAnchorJob = downloadScope === 'whole_task' ? null : selectedAnchorJob;
    if (selectionSummary.selectedFrames.length === 0) {
      setError(vi ? 'Không có ảnh nào trong phạm vi đã chọn.' : 'No images in the selected range.');
      return;
    }

    const needsFolder = outputMode === 'folder' || outputMode === 'both';
    const needsLocalZip = outputMode === 'zip' || outputMode === 'both';
    const needsDrive = outputMode === 'drive' || uploadToDriveAlso;
    const needsZipBuild = needsLocalZip || needsDrive;

    if (needsDrive) {
      let latestDrive = desktop?.gdriveStatus ? await desktop.gdriveStatus().catch(() => gdriveStatus) : gdriveStatus;
      if (latestDrive) setGdriveStatus(latestDrive);
      if (!latestDrive?.configured) {
        setError(
          vi
            ? 'Chưa cấu hình Google OAuth Client ID. Hãy bấm "Cài đặt Google Drive" để nhập Client ID trước.'
            : 'Google OAuth Client ID is not configured. Open Google Drive Settings first.',
        );
        return;
      }
      // Pre-validate & refresh Google Drive token BEFORE downloading any CVAT images so an expired token never wastes download time!
      if (desktop?.gdriveEnsureValid) {
        try {
          latestDrive = await desktop.gdriveEnsureValid();
          setGdriveStatus(latestDrive);
        } catch {
          // Token expired/revoked or not signed in -> trigger browser sign-in right away before fetching CVAT images
          if (desktop.gdriveSignIn) {
            try {
              setIsDriveSigningIn(true);
              latestDrive = await desktop.gdriveSignIn();
              setGdriveStatus(latestDrive);
            } catch (signInErr) {
              setIsDriveSigningIn(false);
              refreshGDriveStatus();
              setError(signInErr instanceof Error ? signInErr.message : String(signInErr));
              return;
            } finally {
              setIsDriveSigningIn(false);
            }
          } else {
            refreshGDriveStatus();
            setError(
              vi
                ? 'Phiên Google Drive đã hết hạn. Hãy đăng nhập lại Google Drive trước khi tải.'
                : 'Google Drive session expired. Please sign in to Google Drive again.',
            );
            return;
          }
        }
      } else if (!latestDrive?.connected) {
        setError(
          vi
            ? 'Chưa đăng nhập Google Drive. Hãy bấm "Đăng nhập Drive" trước khi tải lên.'
            : 'Not signed in to Google Drive. Click "Sign in Drive" first.',
        );
        return;
      }
    }

    let activeFolderBase = targetFolderDir.trim();
    if (needsFolder && !activeFolderBase) {
      if (desktop?.exportPickFolder) {
        const picked = await desktop.exportPickFolder();
        if (!picked) return;
        activeFolderBase = picked;
        setTargetFolderDir(picked);
        try {
          localStorage.setItem('cvat-neighbor-export-dir', picked);
        } catch {}
      } else {
        setError(vi ? 'Hãy chọn thư mục lưu ảnh trước.' : 'Please choose a destination folder first.');
        return;
      }
    }

    const bundleName = buildNeighborExportBundleName(
      bundle.task.name,
      bundle.task.id,
      effectiveAnchorJob?.id ?? null,
      selectionSummary.radius,
    );
    const customDriveName = driveFilenameInput.trim();
    const resolvedDriveFilename = customDriveName
      ? (customDriveName.toLowerCase().endsWith('.zip') ? customDriveName : `${customDriveName}.zip`)
      : `${bundleName}.zip`;

    let chosenZipTargetPath: string | null = null;
    let isTempZipForDriveOnly = false;
    if (needsLocalZip && desktop?.exportPickSaveZip) {
      const pickedZip = await desktop.exportPickSaveZip({
        defaultName: `${bundleName}.zip`,
        initialDir: activeFolderBase || undefined,
      });
      if (!pickedZip) return;
      chosenZipTargetPath = pickedZip;
    } else if (needsDrive && !needsLocalZip && desktop?.exportAllocTempZipPath) {
      chosenZipTargetPath = await desktop.exportAllocTempZipPath(resolvedDriveFilename);
      isTempZipForDriveOnly = true;
    }

    setError(null);
    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    const { signal } = abortController;

    const frames = selectionSummary.selectedFrames;
    const conn = getConnection();
    let sessionId: string | undefined;

    setDownloadState({
      phase: 'preparing',
      current: 0,
      total: frames.length,
      bytesDownloaded: 0,
    });

    try {
      // 1. Collect annotations (whole Task: all Jobs with active frames; neighbor mode: anchor Job + optionally touched neighbor Jobs)
      const jobsToFetchAnnotations =
        downloadScope === 'whole_task' || includeNeighborAnnotations
          ? bundle.jobs.filter((j) => selectionSummary.touchedJobIds.includes(j.id))
          : bundle.jobs.filter((j) => effectiveAnchorJob != null && j.id === effectiveAnchorJob.id);

      setDownloadState({
        phase: 'annotations',
        current: 0,
        total: jobsToFetchAnnotations.length,
        bytesDownloaded: 0,
      });

      const allShapes: CvatShape[] = [];
      const seenShapeIds = new Set<number>();

      for (let i = 0; i < jobsToFetchAnnotations.length; i++) {
        signal.throwIfAborted();
        const job = jobsToFetchAnnotations[i];
        const jobShapes = await loadCvatJobShapesCached(conn, job.id, job.updated_date);
        for (const s of jobShapes) {
          if (Number.isInteger(s.id)) {
            if (seenShapeIds.has(s.id!)) continue;
            seenShapeIds.add(s.id!);
          }
          allShapes.push(s);
        }
        setDownloadState((prev) =>
          prev
            ? {
                ...prev,
                phase: 'annotations',
                current: i + 1,
                total: jobsToFetchAnnotations.length,
              }
            : prev,
        );
        if (i + 1 < jobsToFetchAnnotations.length) {
          await sleepWithAbort(Math.max(80, requestDelayMs), signal);
        }
      }

      // 2. Open a Task-scoped viewer session for ONLY the selected frames:
      //    - Reuses Rust 2-tier (512MB RAM + Disk) cache so previously viewed images require 0 HTTP requests!
      //    - Strictly omits `jobId` so CVAT serves neighbor frames across any Job boundary cleanly.
      //    - Does NOT invoke `viewerPreload`, keeping 100% control over gentle concurrency & pacing!
      if (desktop?.viewerOpen && desktop?.viewerFrame) {
        const opened = await desktop.viewerOpen({
          serverUrl: serverUrl.trim(),
          token: token.trim(),
          taskId: bundle.task.id,
          taskName: bundle.task.name,
          revision: buildTaskRevisionString(bundle.meta),
          frames: frames.map((f) => f.frameId),
        });
        sessionId = opened.sessionId;
      }

      const folderBundleRoot = needsFolder
        ? `${activeFolderBase.replace(/[\\/]+$/, '')}\\${bundleName}`
        : undefined;

      const blobWriter = needsZipBuild ? new BlobWriter('application/zip') : null;
      const zipWriter = blobWriter ? new ZipWriter(blobWriter) : null;
      let zipWriteChain = Promise.resolve();

      const relativePathByFrameId = new Map<number, string>();
      const usedPaths = new Set<string>();
      const allocateUniqueRelPath = (frame: NeighborSelectedFrame, contentType?: string): string => {
        const base = ensureImageExtension(
          sanitizeRelativeImagePath(frame.name, frame.frameId),
          contentType,
        );
        if (!usedPaths.has(base.toLowerCase())) {
          usedPaths.add(base.toLowerCase());
          return base;
        }
        const dot = base.lastIndexOf('.');
        const stem = dot > 0 ? base.slice(0, dot) : base;
        const ext = dot > 0 ? base.slice(dot) : '';
        const disambiguated = `${stem}__f${frame.frameId}${ext}`;
        usedPaths.add(disambiguated.toLowerCase());
        return disambiguated;
      };

      let completedImages = 0;
      let totalBytes = 0;
      let nextCursor = 0;

      setDownloadState({
        phase: 'images',
        current: 0,
        total: frames.length,
        bytesDownloaded: 0,
      });

      const fetchSingleFrameBytes = async (
        frame: NeighborSelectedFrame,
      ): Promise<{ data: Uint8Array; contentType: string; fromFastCache: boolean }> => {
        const t0 = performance.now();
        let lastErr: unknown = null;

        for (let attempt = 0; attempt <= 2; attempt++) {
          signal.throwIfAborted();
          try {
            if (sessionId && desktop?.viewerFrame) {
              const requestId = `dl-${crypto.randomUUID()}`;
              const onAbort = () => {
                void desktop.viewerCancel?.({ sessionId: sessionId!, requestId }).catch(() => {});
              };
              signal.addEventListener('abort', onAbort, { once: true });
              try {
                const res = await desktop.viewerFrame({
                  sessionId,
                  requestId,
                  frameId: frame.frameId,
                  priority: false,
                });
                const elapsed = performance.now() - t0;
                return {
                  data: res.data,
                  contentType: res.contentType,
                  fromFastCache: elapsed < 25,
                };
              } finally {
                signal.removeEventListener('abort', onAbort);
              }
            } else if (desktop?.request) {
              const res = await desktop.request({
                resource: 'frame',
                serverUrl: serverUrl.trim(),
                token: token.trim(),
                taskId: bundle.task.id,
                frameId: String(frame.frameId),
              });
              if (res.status < 200 || res.status >= 300) {
                throw new Error(`HTTP ${res.status}`);
              }
              return {
                data: res.data as Uint8Array,
                contentType: res.contentType || 'image/jpeg',
                fromFastCache: false,
              };
            } else {
              throw new Error('Desktop runtime unavailable.');
            }
          } catch (err) {
            if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
              throw err;
            }
            lastErr = err;
            if (attempt < 2) {
              // Gentle exponential backoff (600ms -> 1500ms) so transient server hiccups never cause request storms
              await sleepWithAbort(attempt === 0 ? 600 : 1500, signal);
            }
          }
        }
        throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      };

      const workerCount = Math.max(1, Math.min(3, concurrency));
      const runWorker = async () => {
        while (!signal.aborted) {
          const idx = nextCursor++;
          if (idx >= frames.length) break;
          const frame = frames[idx];

          const { data, contentType, fromFastCache } = await fetchSingleFrameBytes(frame);
          signal.throwIfAborted();

          const relPath = allocateUniqueRelPath(frame, contentType);
          relativePathByFrameId.set(frame.frameId, relPath);

          if (needsFolder && folderBundleRoot && desktop?.exportWriteRelativeFile) {
            await desktop.exportWriteRelativeFile({
              baseDir: folderBundleRoot,
              relativePath: relPath,
              data,
            });
          }

          if (zipWriter) {
            const copyForZip = data;
            zipWriteChain = zipWriteChain.then(() =>
              zipWriter.add(relPath, new Uint8ArrayReader(copyForZip), { level: 0 }).then(() => {}),
            );
            await zipWriteChain;
          }

          completedImages += 1;
          totalBytes += data.byteLength;
          setDownloadState((prev) =>
            prev
              ? {
                  ...prev,
                  phase: 'images',
                  current: completedImages,
                  total: frames.length,
                  currentFrameName: frame.name,
                  bytesDownloaded: totalBytes,
                }
              : prev,
          );

          // Server protection: sleep gently between network downloads (skip artificial delay on local disk/RAM cache hits)
          if (!fromFastCache && requestDelayMs > 0 && nextCursor < frames.length) {
            await sleepWithAbort(requestDelayMs, signal);
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      signal.throwIfAborted();

      // 3. Write CVAT 1.1 `annotations.xml` + full `metadata.json` manifest & stream ZIP to disk with live % progress
      setDownloadState((prev) =>
        prev
          ? {
              ...prev,
              phase: 'packaging',
              current: 0,
              total: 100,
              currentFrameName: 'annotations.xml & metadata.json',
            }
          : prev,
      );

      const xmlText = buildNeighborSubsetCvatXml({
        task: bundle.task,
        anchorJob: effectiveAnchorJob,
        jobs: bundle.jobs,
        labels: bundle.labels,
        selectedFrames: frames,
        relativePathByFrameId,
        shapes: allShapes,
      });

      const manifest = buildNeighborExportManifest({
        serverUrl: serverUrl.trim(),
        task: bundle.task,
        meta: bundle.meta,
        anchorJob: effectiveAnchorJob,
        jobs: bundle.jobs,
        labels: bundle.labels,
        summary: selectionSummary,
        includeNeighborAnnotations: downloadScope === 'whole_task' ? true : includeNeighborAnnotations,
        relativePathByFrameId,
        shapes: allShapes,
      });
      const manifestJson = JSON.stringify(manifest, null, 2);

      const encoder = new TextEncoder();
      if (needsFolder && folderBundleRoot && desktop?.exportWriteRelativeFile) {
        setDownloadState((prev) =>
          prev
            ? {
                ...prev,
                phase: 'packaging',
                current: needsZipBuild ? 10 : 50,
                total: 100,
                currentFrameName: 'annotations.xml',
              }
            : prev,
        );
        await desktop.exportWriteRelativeFile({
          baseDir: folderBundleRoot,
          relativePath: 'annotations.xml',
          data: encoder.encode(xmlText),
        });
        setDownloadState((prev) =>
          prev
            ? {
                ...prev,
                phase: 'packaging',
                current: needsZipBuild ? 15 : 100,
                total: 100,
                currentFrameName: 'metadata.json',
              }
            : prev,
        );
        await desktop.exportWriteRelativeFile({
          baseDir: folderBundleRoot,
          relativePath: 'metadata.json',
          data: encoder.encode(manifestJson),
        });
      }

      let savedZipPath: string | undefined;
      let generatedZipFile: File | undefined;
      let driveResult: GDriveUploadResult | undefined;

      if (zipWriter && blobWriter) {
        await zipWriteChain;
        setDownloadState((prev) =>
          prev
            ? {
                ...prev,
                phase: 'packaging',
                current: 20,
                total: 100,
                currentFrameName: 'annotations.xml',
              }
            : prev,
        );
        await zipWriter.add('annotations.xml', new TextReader(xmlText), {
          onprogress: async (index, max) => {
            if (max > 0) {
              const pct = 20 + Math.round((index / max) * 10);
              setDownloadState((prev) => (prev ? { ...prev, phase: 'packaging', current: pct, total: 100 } : prev));
            }
          },
        });

        setDownloadState((prev) =>
          prev
            ? {
                ...prev,
                phase: 'packaging',
                current: 30,
                total: 100,
                currentFrameName: 'metadata.json',
              }
            : prev,
        );
        await zipWriter.add('metadata.json', new TextReader(manifestJson), {
          onprogress: async (index, max) => {
            if (max > 0) {
              const pct = 30 + Math.round((index / max) * 10);
              setDownloadState((prev) => (prev ? { ...prev, phase: 'packaging', current: pct, total: 100 } : prev));
            }
          },
        });

        setDownloadState((prev) =>
          prev
            ? {
                ...prev,
                phase: 'packaging',
                current: 45,
                total: 100,
                currentFrameName: `${bundleName}.zip`,
              }
            : prev,
        );
        const zipBlob = await zipWriter.close();
        generatedZipFile = new File([zipBlob], `${bundleName}.zip`, { type: 'application/zip' });

        if (chosenZipTargetPath && desktop?.exportSaveBinaryFile) {
          // Stream Blob to disk in 2 MiB chunks so UI progress updates smoothly (50% -> 100%) and IPC memory stays tiny
          const CHUNK_SIZE = 2 * 1024 * 1024;
          const totalZipSize = Math.max(1, zipBlob.size);
          let offset = 0;
          let firstChunk = true;
          setDownloadState((prev) =>
            prev
              ? {
                  ...prev,
                  phase: 'packaging',
                  current: 50,
                  total: 100,
                  currentFrameName: `${bundleName}.zip (0 / ${formatBytes(zipBlob.size)})`,
                }
              : prev,
          );
          while (offset < zipBlob.size) {
            signal.throwIfAborted();
            const slice = zipBlob.slice(offset, Math.min(offset + CHUNK_SIZE, zipBlob.size));
            const buf = new Uint8Array(await slice.arrayBuffer());
            await desktop.exportSaveBinaryFile({
              targetPath: chosenZipTargetPath,
              data: buf,
              append: !firstChunk,
            });
            firstChunk = false;
            offset += buf.byteLength;
            const savePct = Math.min(100, 50 + Math.round((offset / totalZipSize) * 50));
            setDownloadState((prev) =>
              prev
                ? {
                    ...prev,
                    phase: 'packaging',
                    current: savePct,
                    total: 100,
                    currentFrameName: `${bundleName}.zip (${formatBytes(offset)} / ${formatBytes(zipBlob.size)})`,
                  }
                : prev,
            );
          }
          if (!isTempZipForDriveOnly) {
            savedZipPath = chosenZipTargetPath;
          }
        } else if (needsLocalZip) {
          setDownloadState((prev) =>
            prev ? { ...prev, phase: 'packaging', current: 100, total: 100 } : prev,
          );
          // Browser download fallback
          const url = URL.createObjectURL(zipBlob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${bundleName}.zip`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(url), 5000);
        }

        // 4. Direct Google Drive upload (resumable 4 MiB chunks with live % progress)
        if (needsDrive) {
          signal.throwIfAborted();
          const uploadId = `drv-${crypto.randomUUID()}`;
          setDownloadState((prev) =>
            prev
              ? {
                  ...prev,
                  phase: 'uploading',
                  current: 0,
                  total: 100,
                  currentFrameName: `${resolvedDriveFilename} (0 / ${formatBytes(zipBlob.size)})`,
                }
              : prev,
          );

          if (chosenZipTargetPath && desktop?.gdriveUploadZipFile) {
            const unlisten = desktop.onGDriveUploadProgress?.((prog) => {
              if (prog.uploadId !== uploadId) return;
              setDownloadState((prev) =>
                prev
                  ? {
                      ...prev,
                      phase: 'uploading',
                      current: prog.percent,
                      total: 100,
                      currentFrameName: `${resolvedDriveFilename} (${formatBytes(prog.uploadedBytes)} / ${formatBytes(prog.totalBytes)})`,
                    }
                  : prev,
              );
            });
            try {
              driveResult = await desktop.gdriveUploadZipFile({
                filePath: chosenZipTargetPath,
                filename: resolvedDriveFilename,
                folderUrl: driveFolderUrl.trim() || undefined,
                overwrite: driveOverwrite,
                deleteSourceAfter: isTempZipForDriveOnly,
                uploadId,
              });
            } finally {
              unlisten?.();
            }
          } else if (desktop?.gdriveUploadZip) {
            const rawBytes = new Uint8Array(await zipBlob.arrayBuffer());
            driveResult = await desktop.gdriveUploadZip({
              filename: resolvedDriveFilename,
              data: rawBytes,
              folderUrl: driveFolderUrl.trim() || undefined,
              overwrite: driveOverwrite,
            });
          } else {
            throw new Error(
              vi
                ? 'Ứng dụng chưa hỗ trợ tải lên Google Drive trong môi trường này.'
                : 'Google Drive upload is unavailable in this environment.',
            );
          }
        }
      }

      setDownloadState({
        phase: 'done',
        current: frames.length,
        total: frames.length,
        bytesDownloaded: totalBytes,
        savedFolderPath: folderBundleRoot,
        savedZipPath,
        generatedZipFile,
        driveResult,
      });
    } catch (err) {
      const cancelled =
        signal.aborted || (err instanceof DOMException && err.name === 'AbortError');
      if (cancelled) {
        setDownloadState((prev) => ({
          phase: 'cancelled',
          current: prev?.current ?? 0,
          total: prev?.total ?? frames.length,
          bytesDownloaded: prev?.bytesDownloaded ?? 0,
          message: vi ? 'Đã dừng tải theo yêu cầu.' : 'Download stopped by user.',
        }));
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        setDownloadState((prev) => ({
          phase: 'error',
          current: prev?.current ?? 0,
          total: prev?.total ?? frames.length,
          bytesDownloaded: prev?.bytesDownloaded ?? 0,
          message: msg,
        }));
      }
    } finally {
      if (sessionId && desktop?.viewerClose) {
        void desktop.viewerClose(sessionId).catch(() => {});
      }
    }
  };

  const progressPercent = useMemo(() => {
    if (!downloadState || downloadState.total <= 0) return 0;
    return Math.min(100, Math.round((downloadState.current / downloadState.total) * 100));
  }, [downloadState]);

  const roleBadge = (frame: NeighborSelectedFrame) => {
    if (frame.role === 'job') {
      return (
        <span className="inline-flex items-center rounded border border-[var(--accent-border)] bg-[var(--accent-subtle)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent-text)]">
          Job #{frame.jobId}
        </span>
      );
    }
    const sign = frame.distanceFromJob > 0 ? `+${frame.distanceFromJob}` : String(frame.distanceFromJob);
    return (
      <span className="inline-flex items-center gap-1 rounded border border-[var(--status-warning-border)] bg-[var(--status-warning-subtle)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--status-warning-text)]">
        <span>{sign}</span>
        {frame.jobId !== null && <span className="opacity-80">· Job #{frame.jobId}</span>}
      </span>
    );
  };

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-3 text-left" data-testid="neighbor-downloader-panel">
      {/* Header Banner */}
      <div className="dt-panel overflow-hidden">
        <div className="dt-panel-header bg-[var(--bg-surface-elevated)]">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--accent-border)] bg-[var(--accent-subtle)] text-[var(--accent-primary)]">
              <FolderDown className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                {vi
                  ? 'Tải ảnh lân cận theo tên & giữ nguyên Metadata'
                  : 'Sorted Neighbor Image & Metadata Downloader'}
              </h2>
              <p className="text-xs text-[var(--text-secondary)]">
                {vi
                  ? 'Sắp xếp tên toàn bộ ảnh của Task trên máy. Hỗ trợ tải theo Job + ±N ảnh liền trước/sau hoặc tải cả Task (điều tiết tự động chống quá tải server).'
                  : 'Sorts Task filenames locally. Download either a selected Job + ±N before/after neighbors or the entire Task with full image & Job metadata.'}
              </p>
            </div>
          </div>

          <StatusPill tone="success" dot>
            <ShieldCheck className="h-3 w-3 shrink-0" />
            <span>
              {vi
                ? `Bảo vệ Server: ${concurrency} luồng · nghỉ ${requestDelayMs}ms`
                : `Server Safe: ${concurrency} workers · ${requestDelayMs}ms pacing`}
            </span>
          </StatusPill>
        </div>

        {/* Step 1: Connection + Task & Anchor Job */}
        <div className="space-y-4 p-4">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <label className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                <Server className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>{vi ? 'Server CVAT' : 'CVAT Server'}</span>
              </label>
              <div className="flex gap-2">
                <select
                  value={DEFAULT_SERVERS.includes(serverUrl) ? serverUrl : ''}
                  onChange={(e) => {
                    if (e.target.value) setServerUrl(e.target.value);
                  }}
                  disabled={isRunning}
                  className="dt-select w-44 shrink-0 dt-mono text-xs"
                >
                  {DEFAULT_SERVERS.map((srv) => (
                    <option key={srv} value={srv}>
                      {srv}
                    </option>
                  ))}
                  {!DEFAULT_SERVERS.includes(serverUrl) && (
                    <option value="">{vi ? 'Tùy chỉnh' : 'Custom'}</option>
                  )}
                </select>
                <input
                  value={serverUrl}
                  onChange={(e) => setServerUrl(e.target.value)}
                  disabled={isRunning}
                  placeholder="http://10.43.2.147:8080"
                  className="dt-input min-w-0 flex-1 dt-mono text-xs"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="flex items-center justify-between gap-2 text-xs font-semibold text-[var(--text-secondary)]">
                <span className="flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  <span>Personal Access Token</span>
                </span>
                <span className="dt-mono text-[11px] font-normal text-[var(--text-muted)]">
                  {isTokenRestoring
                    ? (vi ? 'Đang đọc PAT…' : 'Restoring PAT…')
                    : token
                      ? 'PAT DPAPI'
                      : hasDefaultToken
                        ? 'Default PAT'
                        : 'No PAT'}
                </span>
              </label>
              <input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                onBlur={() => void desktop?.saveToken(token, serverUrl).catch(() => {})}
                disabled={isRunning}
                placeholder={vi ? 'Dán token CVAT (tự động lưu mã hóa DPAPI)' : 'Paste CVAT PAT'}
                className="dt-input w-full dt-mono text-xs"
              />
            </div>
          </div>

          <div className="grid gap-3 border-t border-[var(--border-subtle)] pt-3 md:grid-cols-12">
            <div className="flex items-center gap-2 md:col-span-5">
              <button
                type="button"
                onClick={() => void handleListTasks()}
                disabled={isLoadingMeta || isRunning || !desktopAvailable}
                className="dt-btn dt-btn-secondary shrink-0"
              >
                {isLoadingMeta ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <ListChecks className="h-3.5 w-3.5" />}
                <span>{vi ? 'DS Task' : 'Tasks'}</span>
              </button>
              <input
                value={taskIdInput}
                onChange={(e) => {
                  setTaskIdInput(e.target.value);
                  setBundle(null);
                }}
                disabled={isLoadingMeta || isRunning}
                placeholder={vi ? 'Task ID / link' : 'Task ID / URL'}
                aria-label="Task ID"
                className="dt-input w-28 shrink-0 dt-mono text-xs"
              />
              {tasks.length > 0 && (
                <select
                  value={tasks.some((t) => String(t.id) === taskIdInput.trim()) ? taskIdInput.trim() : ''}
                  onChange={(e) => {
                    if (e.target.value) {
                      setTaskIdInput(e.target.value);
                      setBundle(null);
                    }
                  }}
                  disabled={isLoadingMeta || isRunning}
                  className="dt-select min-w-0 flex-1 text-xs"
                >
                  <option value="">{vi ? `-- Chọn Task (${tasks.length}) --` : `-- Select Task (${tasks.length}) --`}</option>
                  {tasks.map((t) => (
                    <option key={t.id} value={t.id}>
                      #{t.id} — {t.name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="flex items-center gap-2 md:col-span-5">
              <span className="shrink-0 text-xs font-semibold text-[var(--text-secondary)]">
                {vi ? 'Job gốc:' : 'Anchor Job:'}
              </span>
              <input
                value={jobIdInput}
                onChange={(e) => setJobIdInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleAnalyzeMetadata();
                  }
                }}
                disabled={isLoadingMeta || isRunning || downloadScope === 'whole_task'}
                placeholder={
                  downloadScope === 'whole_task'
                    ? (vi ? 'Không cần (tải cả Task)' : 'Not needed (Whole Task)')
                    : (vi ? 'Job ID hoặc dán link Job' : 'Job ID or Job URL')
                }
                aria-label="Job ID"
                className="dt-input w-40 shrink-0 dt-mono text-xs disabled:opacity-60"
              />
              {bundle && bundle.jobs.length > 0 && downloadScope === 'job_neighbors' && (
                <select
                  value={bundle.jobs.some((j) => String(j.id) === jobIdInput.trim()) ? jobIdInput.trim() : ''}
                  onChange={(e) => {
                    if (e.target.value) setJobIdInput(e.target.value);
                  }}
                  disabled={isLoadingMeta || isRunning}
                  className="dt-select min-w-0 flex-1 text-xs"
                >
                  {bundle.jobs.map((j) => (
                    <option key={j.id} value={j.id}>
                      #{j.id} ({j.start_frame ?? '?'}–{j.stop_frame ?? '?'})
                      {j.assignee?.username ? ` · ${j.assignee.username}` : ''}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="flex items-center justify-end md:col-span-2">
              <button
                type="button"
                onClick={() => void handleAnalyzeMetadata()}
                disabled={isLoadingMeta || isRunning || !desktopAvailable}
                className="dt-btn dt-btn-primary w-full justify-center"
              >
                {isLoadingMeta ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Search className="h-3.5 w-3.5" />
                )}
                <span>{vi ? 'Phân tích tên ảnh' : 'Analyze names'}</span>
              </button>
            </div>
          </div>

          {error && (
            <p
              role="alert"
              className="rounded-lg border border-[var(--status-danger-border)] bg-[var(--status-danger-subtle)] px-3 py-2 text-xs font-medium text-[var(--status-danger-text)]"
            >
              {error}
            </p>
          )}
        </div>
      </div>

      {/* Step 2: Neighbor Range, Output Format & Server Throttling */}
      <div className="dt-panel overflow-hidden">
        <div className="dt-panel-header bg-[var(--bg-surface-elevated)]">
          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
            <SlidersHorizontal className="h-4 w-4 text-[var(--accent-primary)]" />
            <span>
              {vi
                ? 'Cấu hình phạm vi lân cận theo tên, định dạng lưu & giới hạn tốc độ'
                : 'Name-Neighbor Radius, Output Format & Rate Limiting'}
            </span>
          </div>
        </div>

        <div className="grid gap-4 p-4 lg:grid-cols-3">
          {/* Column 1: Scope toggle (Job + ±N Neighbors vs Whole Task) */}
          <div className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-3">
            <div className="grid grid-cols-2 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1">
              {(
                [
                  { id: 'job_neighbors', label: vi ? 'Theo Job (±N)' : 'Job + Neighbors (±N)' },
                  { id: 'whole_task', label: vi ? 'Tải cả Task' : 'Whole Task' },
                ] as const
              ).map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  disabled={isRunning}
                  onClick={() => handleScopeChange(id)}
                  className={`rounded-md px-2 py-1.5 text-[11px] font-semibold transition-colors ${
                    downloadScope === id
                      ? 'bg-[var(--accent-primary)] text-white'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {downloadScope === 'job_neighbors' ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="neighbor-radius-input" className="text-xs font-semibold text-[var(--text-primary)]">
                    {vi ? 'Số ảnh trước & sau theo tên (±N)' : 'Before & after by name (±N)'}
                  </label>
                  <input
                    id="neighbor-radius-input"
                    type="number"
                    min={0}
                    max={500}
                    step={1}
                    disabled={isRunning}
                    value={neighborRadius}
                    onChange={(e) => handleRadiusChange(Number(e.target.value))}
                    className="dt-input dt-input-sm dt-mono w-20 text-right font-semibold"
                  />
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {RADIUS_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      disabled={isRunning}
                      onClick={() => handleRadiusChange(preset)}
                      className={`rounded-md px-2.5 py-1 font-mono text-xs font-semibold transition-colors ${
                        neighborRadius === preset
                          ? 'bg-[var(--accent-primary)] text-white'
                          : 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {preset === 0 ? (vi ? 'Chỉ Job (0)' : 'Job only (0)') : `±${preset}`}
                    </button>
                  ))}
                </div>

                <label className="flex items-start gap-2 pt-1 text-xs text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={includeNeighborAnnotations}
                    disabled={isRunning}
                    onChange={(e) => setIncludeNeighborAnnotations(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    {vi
                      ? 'Kèm cả box/annotation của các ảnh lân cận (chỉ đọc đúng các Job có chứa ảnh lân cận, không tải cả Task)'
                      : 'Include annotations of neighbor images (fetches only touched Jobs, never the whole Task)'}
                  </span>
                </label>
              </>
            ) : (
              <div className="space-y-2 pt-0.5 text-xs">
                <p className="text-[var(--text-secondary)]">
                  {vi
                    ? 'Tải toàn bộ ảnh của Task (sắp xếp theo tên) kèm đầy đủ annotation & metadata của tất cả các Job. Thích hợp cho các Task nhẹ.'
                    : 'Downloads every active frame of the Task (sorted by name) together with annotations & metadata from all Jobs. Ideal for lighter Tasks.'}
                </p>
                {selectionSummary && selectionSummary.totalSelectedCount > 3000 && (
                  <p className="rounded-md border border-[var(--status-warning-border)] bg-[var(--status-warning-subtle)] px-2.5 py-2 text-[11px] font-medium text-[var(--status-warning-text)]">
                    {vi
                      ? `Task này có ${selectionSummary.totalSelectedCount.toLocaleString()} ảnh (khá lớn). Nên giữ 1–2 luồng và độ trễ ≥150ms để tránh gây quá tải server CVAT.`
                      : `This Task has ${selectionSummary.totalSelectedCount.toLocaleString()} frames (large). Keep concurrency at 1–2 workers and delay ≥150ms to protect the CVAT server.`}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Column 2: Output Format (ZIP / Folder / Both / Google Drive) */}
          <div className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-3">
            <span className="block text-xs font-semibold text-[var(--text-primary)]">
              {vi ? 'Nơi lưu dữ liệu & metadata' : 'Destination & export format'}
            </span>

            <div className="grid grid-cols-2 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 sm:grid-cols-4">
              {(
                [
                  { id: 'drive', label: 'Google Drive', icon: CloudUpload },
                  { id: 'zip', label: vi ? '.ZIP máy' : 'Local .ZIP', icon: FileArchive },
                  { id: 'folder', label: vi ? 'Thư mục' : 'Folder', icon: FolderOpen },
                  { id: 'both', label: vi ? 'ZIP + Thư mục' : 'Both local', icon: FolderDown },
                ] as const
              ).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  disabled={isRunning}
                  onClick={() => handleOutputModeChange(id)}
                  className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-[11px] font-semibold transition-colors ${
                    outputMode === id
                      ? 'bg-[var(--accent-primary)] text-white'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{label}</span>
                </button>
              ))}
            </div>

            {outputMode !== 'drive' && (
              <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-xs text-[var(--text-primary)]">
                <input
                  type="checkbox"
                  checked={uploadToDriveAlso}
                  disabled={isRunning}
                  onChange={(e) => setUploadToDriveAlso(e.target.checked)}
                />
                <span className="flex items-center gap-1 font-medium">
                  <CloudUpload className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  {vi ? 'Đồng thời đẩy gói .ZIP lên Google Drive' : 'Also upload .ZIP directly to Google Drive'}
                </span>
              </label>
            )}

            {(outputMode === 'folder' || outputMode === 'both') && (
              <div className="space-y-1.5 pt-1">
                <div className="flex gap-1.5">
                  <input
                    value={targetFolderDir}
                    onChange={(e) => setTargetFolderDir(e.target.value)}
                    disabled={isRunning}
                    placeholder={vi ? 'Đường dẫn thư mục đích (VD: D:\\CVAT_Exports)' : 'Destination folder path'}
                    className="dt-input dt-input-sm min-w-0 flex-1 dt-mono text-[11px]"
                  />
                  <button
                    type="button"
                    disabled={isRunning || !desktop?.exportPickFolder}
                    onClick={() => void handlePickFolder()}
                    className="dt-btn dt-btn-secondary dt-btn-sm shrink-0"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    <span>{vi ? 'Chọn…' : 'Browse…'}</span>
                  </button>
                </div>
              </div>
            )}

            {wantsDriveUpload && (
              <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-[11px] font-semibold text-[var(--text-secondary)]">
                    Google Drive:{' '}
                    {isDriveReady ? (
                      <span className="text-[var(--status-success-text)]">
                        {gdriveStatus?.userEmail || gdriveStatus?.userName || (vi ? 'Đã kết nối' : 'Connected')}
                      </span>
                    ) : (
                      <span className="text-[var(--status-warning-text)]">
                        {vi ? 'Chưa kết nối' : 'Not connected'}
                      </span>
                    )}
                  </span>
                  <div className="flex items-center gap-2">
                    {gdriveStatus?.configured && !isDriveReady && desktop?.gdriveSignIn && (
                      <button
                        type="button"
                        disabled={isRunning || isDriveSigningIn}
                        onClick={() => void handleQuickDriveSignIn()}
                        className="inline-flex items-center gap-1 rounded bg-[var(--accent-primary)] px-2 py-0.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                      >
                        {isDriveSigningIn ? (
                          <LoaderCircle className="h-3 w-3 animate-spin" />
                        ) : (
                          <LogIn className="h-3 w-3" />
                        )}
                        <span>{isDriveSigningIn ? (vi ? 'Đang mở…' : 'Signing in…') : (vi ? 'Đăng nhập lại' : 'Sign in')}</span>
                      </button>
                    )}
                    {onOpenSettings && (
                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={onOpenSettings}
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--accent-text)] hover:underline"
                      >
                        <Settings className="h-3 w-3" />
                        <span>{isDriveReady ? (vi ? 'Cài đặt' : 'Settings') : (vi ? 'Cài đặt Drive' : 'Configure Drive')}</span>
                      </button>
                    )}
                  </div>
                </div>

                <input
                  value={driveFolderUrl}
                  onChange={(e) => setDriveFolderUrl(e.target.value)}
                  disabled={isRunning}
                  placeholder={
                    vi
                      ? 'Link hoặc ID thư mục Google Drive (trống = mặc định / My Drive)'
                      : 'Google Drive folder URL or ID (empty = default / My Drive)'
                  }
                  className="dt-input dt-input-sm w-full dt-mono text-[11px]"
                />

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <input
                    value={driveFilenameInput}
                    onChange={(e) => setDriveFilenameInput(e.target.value)}
                    disabled={isRunning}
                    placeholder={
                      downloadScope === 'whole_task'
                        ? (vi ? 'Tên file .zip trên Drive (trống = tự đặt theo Task)' : 'Custom .zip name (optional, defaults to Task)')
                        : (vi ? 'Tên file .zip trên Drive (trống = tự đặt theo Job)' : 'Custom .zip name (optional)')
                    }
                    className="dt-input dt-input-sm min-w-0 flex-1 dt-mono text-[11px]"
                  />
                  <label className="flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={driveOverwrite}
                      disabled={isRunning}
                      onChange={(e) => setDriveOverwrite(e.target.checked)}
                    />
                    <span>{vi ? 'Ghi đè tên trùng' : 'Overwrite'}</span>
                  </label>
                </div>
              </div>
            )}

            <p className="text-[11px] text-[var(--text-muted)]">
              {vi
                ? 'Luôn lưu kèm images/ (giữ tên & đường dẫn gốc), annotations.xml (CVAT 1.1 mở lại được ngay trong ImageView) và metadata.json (đầy đủ Frame ID, Job ID, Assignee).'
                : 'Always includes images/ (original paths), annotations.xml (CVAT 1.1 ready for ImageView), and metadata.json (Frame ID, Job ID, Assignee).'}
            </p>
          </div>

          {/* Column 3: Server Rate-Limit Protection */}
          <div className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-3">
            <span className="block text-xs font-semibold text-[var(--text-primary)]">
              {vi ? 'Điều tiết tải bảo vệ Server CVAT' : 'CVAT Server Rate-Limit Protection'}
            </span>

            <div className="grid grid-cols-2 gap-2 text-xs">
              <label className="space-y-1">
                <span className="block text-[11px] text-[var(--text-secondary)]">
                  {vi ? 'Số luồng tải đồng thời' : 'Max concurrent requests'}
                </span>
                <select
                  value={concurrency}
                  disabled={isRunning}
                  onChange={(e) => setConcurrency(Number(e.target.value) as 1 | 2 | 3)}
                  className="dt-select dt-select-sm w-full dt-mono"
                >
                  <option value={1}>{vi ? '1 luồng (Siêu êm)' : '1 worker (Ultra gentle)'}</option>
                  <option value={2}>{vi ? '2 luồng (Khuyên dùng)' : '2 workers (Recommended)'}</option>
                  <option value={3}>{vi ? '3 luồng (Tối đa an toàn)' : '3 workers (Safe max)'}</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="block text-[11px] text-[var(--text-secondary)]">
                  {vi ? 'Nghỉ giữa mỗi ảnh mạng' : 'Delay per network fetch'}
                </span>
                <select
                  value={requestDelayMs}
                  disabled={isRunning}
                  onChange={(e) => setRequestDelayMs(Number(e.target.value))}
                  className="dt-select dt-select-sm w-full dt-mono"
                >
                  <option value={80}>80 ms</option>
                  <option value={150}>{vi ? '150 ms (Khuyên dùng)' : '150 ms (Recommended)'}</option>
                  <option value={300}>300 ms</option>
                  <option value={500}>500 ms</option>
                </select>
              </label>
            </div>

            <p className="text-[11px] text-[var(--text-muted)]">
              {vi
                ? 'Ảnh đã có trong cache ổ cứng của app sẽ lấy tức thì (0 request mạng). Khi mạng chậm hoặc lỗi tạm thời sẽ tự backoff giảm tốc, không spam server.'
                : 'Images already in disk cache use 0 network requests. Automatic exponential backoff prevents request spikes.'}
            </p>
          </div>
        </div>
      </div>

      {/* Step 3: Summary Metrics + Download Action + Preview List */}
      {bundle && selectionSummary && (downloadScope === 'whole_task' || selectedAnchorJob) && (
        <div className="dt-panel overflow-hidden">
          <div className="dt-panel-header flex-wrap gap-2 bg-[var(--bg-surface-elevated)]">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-[var(--text-primary)]">
                Task #{bundle.task.id}: {bundle.task.name}
              </span>
              <span className="text-[var(--border-strong)]">·</span>
              {downloadScope === 'whole_task' ? (
                <span className="dt-mono rounded border border-[var(--accent-border)] bg-[var(--accent-subtle)] px-2 py-0.5 font-semibold text-[var(--accent-text)]">
                  {vi ? `Cả Task (${bundle.jobs.length} Jobs)` : `Whole Task (${bundle.jobs.length} Jobs)`}
                </span>
              ) : (
                <span className="dt-mono rounded border border-[var(--accent-border)] bg-[var(--accent-subtle)] px-2 py-0.5 font-semibold text-[var(--accent-text)]">
                  Job #{selectedAnchorJob!.id} (Frame {selectedAnchorJob!.start_frame}–{selectedAnchorJob!.stop_frame})
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isRunning ? (
                <button
                  type="button"
                  onClick={handleCancelDownload}
                  className="dt-btn dt-btn-warning"
                >
                  <PauseCircle className="h-4 w-4" />
                  <span>{vi ? 'Dừng tải' : 'Stop download'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleStartDownload()}
                  disabled={selectionSummary.totalSelectedCount === 0}
                  className="dt-btn dt-btn-primary"
                >
                  {outputMode === 'drive' ? <CloudUpload className="h-4 w-4" /> : <Download className="h-4 w-4" />}
                  <span>
                    {outputMode === 'drive'
                      ? (vi
                          ? `Tải & Đẩy thẳng ${selectionSummary.totalSelectedCount.toLocaleString()} ảnh lên Drive`
                          : `Fetch & Upload ${selectionSummary.totalSelectedCount.toLocaleString()} images to Drive`)
                      : wantsDriveUpload
                        ? (vi
                            ? `Tải ${selectionSummary.totalSelectedCount.toLocaleString()} ảnh + Đẩy lên Drive`
                            : `Download ${selectionSummary.totalSelectedCount.toLocaleString()} images + Upload Drive`)
                        : (vi
                            ? `Tải ${selectionSummary.totalSelectedCount.toLocaleString()} ảnh & Metadata`
                            : `Download ${selectionSummary.totalSelectedCount.toLocaleString()} images & Metadata`)}
                  </span>
                </button>
              )}
            </div>
          </div>

          <div className="space-y-4 p-4">
            {/* Stat cards */}
            {downloadScope === 'whole_task' ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-3">
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {vi ? 'Tổng ảnh cả Task' : 'Total Task frames'}
                  </div>
                  <div className="mt-0.5 dt-mono text-base font-bold text-[var(--text-primary)]">
                    {selectionSummary.totalTaskFrames.toLocaleString()}
                  </div>
                  <div className="text-[10px] text-[var(--text-muted)]">
                    {vi ? 'Đã sắp xếp theo tên ảnh' : 'Sorted by image name'}
                  </div>
                </div>

                <div className="rounded-lg border border-[var(--accent-border)] bg-[var(--accent-subtle)] p-3">
                  <div className="text-[11px] text-[var(--accent-text)]">
                    {vi ? 'Tổng số Job' : 'Total Jobs'}
                  </div>
                  <div className="mt-0.5 dt-mono text-base font-bold text-[var(--accent-text)]">
                    {bundle.jobs.length.toLocaleString()}
                  </div>
                  <div className="truncate dt-mono text-[10px] text-[var(--accent-text)] opacity-80" title={selectionSummary.touchedJobIds.map((id) => `#${id}`).join(', ')}>
                    {selectionSummary.touchedJobIds.map((id) => `#${id}`).join(', ')}
                  </div>
                </div>

                <div className="rounded-lg border border-[var(--status-success-border)] bg-[var(--status-success-subtle)] p-3">
                  <div className="text-[11px] text-[var(--status-success-text)]">
                    {vi ? 'Tổng cần tải' : 'Total to export'}
                  </div>
                  <div className="mt-0.5 dt-mono text-base font-bold text-[var(--status-success-text)]">
                    {selectionSummary.totalSelectedCount.toLocaleString()}
                  </div>
                  <div className="text-[10px] text-[var(--status-success-text)] opacity-85">
                    {vi ? '100% ảnh & annotation của Task' : '100% Task frames & annotations'}
                  </div>
                </div>

                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-3">
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {vi ? 'Điều tiết tải' : 'Rate limiting'}
                  </div>
                  <div className="mt-0.5 dt-mono text-base font-bold text-[var(--text-primary)]">
                    {concurrency}× · {requestDelayMs}ms
                  </div>
                  <div className="text-[10px] text-[var(--text-muted)]">
                    {vi ? 'Tái dùng cache RAM/đĩa' : 'Reuses RAM/disk cache'}
                  </div>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-3">
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {vi ? 'Tổng ảnh cả Task' : 'Total Task frames'}
                  </div>
                  <div className="mt-0.5 dt-mono text-base font-bold text-[var(--text-primary)]">
                    {selectionSummary.totalTaskFrames.toLocaleString()}
                  </div>
                  <div className="text-[10px] text-[var(--text-muted)]">
                    {vi
                      ? `Bỏ qua ${(selectionSummary.totalTaskFrames - selectionSummary.totalSelectedCount).toLocaleString()} ảnh không cần`
                      : `Skipping ${(selectionSummary.totalTaskFrames - selectionSummary.totalSelectedCount).toLocaleString()} unneeded frames`}
                  </div>
                </div>

                <div className="rounded-lg border border-[var(--accent-border)] bg-[var(--accent-subtle)] p-3">
                  <div className="text-[11px] text-[var(--accent-text)]">
                    {vi ? `Ảnh thuộc Job #${selectedAnchorJob!.id}` : `Anchor Job #${selectedAnchorJob!.id} frames`}
                  </div>
                  <div className="mt-0.5 dt-mono text-base font-bold text-[var(--accent-text)]">
                    {selectionSummary.anchorJobFrameCount.toLocaleString()}
                  </div>
                  <div className="text-[10px] text-[var(--accent-text)] opacity-80">
                    Frame {selectedAnchorJob!.start_frame} → {selectedAnchorJob!.stop_frame}
                  </div>
                </div>

                <div className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-subtle)] p-3">
                  <div className="text-[11px] text-[var(--status-warning-text)]">
                    {vi ? `Ảnh lân cận theo tên (±${selectionSummary.radius})` : `Name neighbors (±${selectionSummary.radius})`}
                  </div>
                  <div className="mt-0.5 dt-mono text-base font-bold text-[var(--status-warning-text)]">
                    +{selectionSummary.neighborTotalCount.toLocaleString()}
                  </div>
                  <div className="text-[10px] text-[var(--status-warning-text)] opacity-85">
                    {vi
                      ? `Trước: ${selectionSummary.neighborBeforeCount} · Sau: ${selectionSummary.neighborAfterCount}`
                      : `Before: ${selectionSummary.neighborBeforeCount} · After: ${selectionSummary.neighborAfterCount}`}
                  </div>
                </div>

                <div className="rounded-lg border border-[var(--status-success-border)] bg-[var(--status-success-subtle)] p-3">
                  <div className="text-[11px] text-[var(--status-success-text)]">
                    {vi ? 'Tổng cần tải / Số Job liên quan' : 'Total to export / Touched Jobs'}
                  </div>
                  <div className="mt-0.5 dt-mono text-base font-bold text-[var(--status-success-text)]">
                    {selectionSummary.totalSelectedCount.toLocaleString()}{' '}
                    <span className="text-xs font-normal">
                      ({selectionSummary.touchedJobIds.length} / {bundle.jobs.length} jobs)
                    </span>
                  </div>
                  <div className="truncate dt-mono text-[10px] text-[var(--status-success-text)] opacity-85" title={selectionSummary.touchedJobIds.map((id) => `#${id}`).join(', ')}>
                    {selectionSummary.touchedJobIds.map((id) => `#${id}`).join(', ')}
                  </div>
                </div>
              </div>
            )}

            {/* Live Progress / Completion Card */}
            {downloadState && (
              <div className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-3.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                    {isRunning ? (
                      <LoaderCircle className="h-4 w-4 animate-spin text-[var(--accent-primary)]" />
                    ) : downloadState.phase === 'done' ? (
                      <CheckCircle2 className="h-4 w-4 text-[var(--status-success-text)]" />
                    ) : null}
                    <span>
                      {downloadState.phase === 'annotations'
                        ? (vi
                            ? `Đang đọc metadata & annotation của ${downloadState.current}/${downloadState.total} Job liên quan…`
                            : `Reading annotations for ${downloadState.current}/${downloadState.total} touched Jobs…`)
                        : downloadState.phase === 'images'
                          ? (vi
                              ? `Đang tải ảnh an toàn (${downloadState.current}/${downloadState.total}) — ${formatBytes(downloadState.bytesDownloaded)}`
                              : `Downloading images safely (${downloadState.current}/${downloadState.total}) — ${formatBytes(downloadState.bytesDownloaded)}`)
                          : downloadState.phase === 'packaging'
                            ? (vi
                                ? `Đang nén & đóng gói file .ZIP (${progressPercent}%)…`
                                : `Compressing & writing .ZIP (${progressPercent}%)…`)
                            : downloadState.phase === 'uploading'
                              ? (vi
                                  ? `Đang tải gói .ZIP lên Google Drive (${progressPercent}%)…`
                                  : `Uploading .ZIP archive to Google Drive (${progressPercent}%)…`)
                              : downloadState.phase === 'done'
                                ? (downloadState.driveResult
                                    ? (vi
                                        ? `Hoàn tất xuất ${downloadState.total} ảnh & đã tải lên Google Drive (${formatBytes(downloadState.bytesDownloaded)})!`
                                        : `Exported ${downloadState.total} images & uploaded to Google Drive (${formatBytes(downloadState.bytesDownloaded)})!`)
                                    : (vi
                                        ? `Hoàn tất xuất ${downloadState.total} ảnh & đầy đủ metadata (${formatBytes(downloadState.bytesDownloaded)})!`
                                        : `Successfully exported ${downloadState.total} images & metadata (${formatBytes(downloadState.bytesDownloaded)})!`))
                                : downloadState.message || ''}
                    </span>
                  </div>
                  <span className="dt-mono font-semibold text-[var(--text-secondary)]">
                    {progressPercent}%
                  </span>
                </div>

                {downloadState.currentFrameName && isRunning && (
                  <div className="truncate dt-mono text-[11px] text-[var(--text-muted)]">
                    {downloadState.currentFrameName}
                  </div>
                )}

                <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-surface)]">
                  <div
                    className="h-full rounded-full bg-[var(--accent-primary)] transition-all duration-150"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>

                {downloadState.phase === 'done' && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {downloadState.driveResult?.webViewLink && (
                      <a
                        href={downloadState.driveResult.webViewLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => {
                          e.preventDefault();
                          openExternalLink(downloadState.driveResult!.webViewLink);
                        }}
                        className="dt-btn dt-btn-primary dt-btn-sm"
                      >
                        <CloudUpload className="h-3.5 w-3.5" />
                        <span>
                          {vi
                            ? `Mở "${downloadState.driveResult.name}" trên Google Drive`
                            : `Open "${downloadState.driveResult.name}" on Drive`}
                        </span>
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                    {downloadState.savedFolderPath && (
                      <button
                        type="button"
                        onClick={() => void desktop?.exportOpenPath?.(downloadState.savedFolderPath!)}
                        className="dt-btn dt-btn-secondary dt-btn-sm"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        <span>{vi ? 'Mở thư mục đã lưu' : 'Open saved folder'}</span>
                      </button>
                    )}
                    {downloadState.savedZipPath && (
                      <button
                        type="button"
                        onClick={() => void desktop?.exportOpenPath?.(downloadState.savedZipPath!)}
                        className="dt-btn dt-btn-secondary dt-btn-sm"
                      >
                        <FileArchive className="h-3.5 w-3.5" />
                        <span>{vi ? 'Hiện file .ZIP trong Explorer' : 'Reveal .ZIP in Explorer'}</span>
                      </button>
                    )}
                    {downloadState.generatedZipFile && onOpenZipFileInApp && (
                      <button
                        type="button"
                        onClick={() => void onOpenZipFileInApp(downloadState.generatedZipFile!)}
                        className="dt-btn dt-btn-primary dt-btn-sm"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        <span>{vi ? 'Mở ngay gói này trong ImageView' : 'Open directly in ImageView'}</span>
                      </button>
                    )}
                    {(downloadState.savedFolderPath || downloadState.savedZipPath) && (
                      <span className="truncate dt-mono text-[11px] text-[var(--text-muted)]">
                        {downloadState.savedZipPath || downloadState.savedFolderPath}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Preview Table of Name-Sorted Images */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs">
                  <span className="font-semibold text-[var(--text-secondary)]">
                    {vi ? 'Danh sách ảnh đã sắp theo tên:' : 'Name-sorted frame preview:'}
                  </span>
                  {(downloadScope === 'whole_task'
                    ? ([{ id: 'all', label: `${vi ? 'Tất cả' : 'All'} (${selectionSummary.totalSelectedCount})` }] as const)
                    : ([
                        { id: 'all', label: `${vi ? 'Tất cả' : 'All'} (${selectionSummary.totalSelectedCount})` },
                        { id: 'job', label: `Job #${selectedAnchorJob!.id} (${selectionSummary.anchorJobFrameCount})` },
                        { id: 'neighbor', label: `${vi ? 'Lân cận ngoài Job' : 'Neighbors'} (${selectionSummary.neighborTotalCount})` },
                      ] as const)
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => {
                        setPreviewFilterRole(tab.id);
                        setPreviewLimit(120);
                      }}
                      className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
                        previewFilterRole === tab.id
                          ? 'bg-[var(--accent-primary)] text-white'
                          : 'border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                <input
                  value={previewSearch}
                  onChange={(e) => {
                    setPreviewSearch(e.target.value);
                    setPreviewLimit(120);
                  }}
                  placeholder={vi ? 'Lọc theo tên ảnh, Frame ID, Job…' : 'Filter by image name, Frame ID, Job…'}
                  className="dt-input dt-input-sm w-60 text-xs"
                />
              </div>

              <div className="max-h-80 overflow-auto rounded-lg border border-[var(--border-subtle)]">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-[var(--bg-surface-elevated)] text-[11px] text-[var(--text-secondary)]">
                    <tr>
                      <th className="px-3 py-2"># (Tên)</th>
                      <th className="px-3 py-2">{vi ? 'Tên ảnh gốc' : 'Original image name'}</th>
                      <th className="px-3 py-2">Frame ID</th>
                      <th className="px-3 py-2">{vi ? 'Vai trò / Job nguồn' : 'Role / Source Job'}</th>
                      <th className="px-3 py-2">Assignee</th>
                      <th className="px-3 py-2">{vi ? 'Kích thước' : 'Dimensions'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {filteredPreviewFrames.slice(0, previewLimit).map((frame) => (
                      <tr
                        key={frame.frameId}
                        className={
                          frame.role === 'job'
                            ? 'bg-[var(--bg-surface)]'
                            : 'bg-[var(--status-warning-subtle)]/25'
                        }
                      >
                        <td className="px-3 py-1.5 dt-mono text-[11px] text-[var(--text-muted)]">
                          {frame.sortedIndex + 1}
                        </td>
                        <td className="px-3 py-1.5 dt-mono font-medium text-[var(--text-primary)]">
                          {frame.name}
                        </td>
                        <td className="px-3 py-1.5 dt-mono text-[var(--text-secondary)]">
                          {frame.frameId}
                        </td>
                        <td className="px-3 py-1.5">{roleBadge(frame)}</td>
                        <td className="px-3 py-1.5 text-[var(--text-secondary)]">
                          {frame.jobAssignee || '—'}
                        </td>
                        <td className="px-3 py-1.5 dt-mono text-[11px] text-[var(--text-muted)]">
                          {frame.width > 0 && frame.height > 0 ? `${frame.width}×${frame.height}` : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {filteredPreviewFrames.length > previewLimit && (
                <div className="flex justify-center pt-1">
                  <button
                    type="button"
                    onClick={() => setPreviewLimit((n) => n + 200)}
                    className="dt-btn dt-btn-secondary dt-btn-sm"
                  >
                    {vi
                      ? `Xem thêm (${filteredPreviewFrames.length - previewLimit} dòng còn lại)`
                      : `Show more (${filteredPreviewFrames.length - previewLimit} remaining)`}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

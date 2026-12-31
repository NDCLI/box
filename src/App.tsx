import { lazy, Suspense, useState, useCallback, useRef, useEffect, useMemo } from 'react';

// Hooks
import { useFileProcessor } from './hooks/useFileProcessor';
import { useDuplicateDetection } from './hooks/useDuplicateDetection';
import { useFrameImage, type CvatFrameSource } from './hooks/useFrameImage';
import JobCacheBadge from './components/JobCacheBadge';
import { useCvatIssues } from './hooks/useCvatIssues';

// Components
import Header from './components/Header';
import Footer from './components/Footer';
import StatusBanners from './components/StatusBanners';
import UploadZone from './components/UploadZone';
import FileInfoBar from './components/FileInfoBar';
import ConfigPanel from './components/ConfigPanel';
import StatsGrid from './components/StatsGrid';
import DuplicateList from './components/DuplicateList';
import ConfirmDialog, { type DeleteConfirmationState } from './components/ui/ConfirmDialog';

const ImageViewProject = lazy(() => import('./components/ImageViewProject'));

// Utils
import { removeDuplicatesFromXML, generateCSVReport } from './utils/parser';
import { deleteCvatJobShapes, loadCvatJobDataset, loadCvatTaskDataset, rebuildCvatDatasetFromPayload, refreshCvatAnnotations, updateCvatJobShapes } from './utils/cvatApi';
import { buildGroupIssueMap } from './utils/issueMatching';
import type { CVATBox, DuplicateGroup, IssueFilterMode } from './types';
import { useLocale } from './i18n/LocaleProvider';
import { AnprProject } from './components/AnprProject';
import { DpmSsegProject, type DpmPreviewRequest } from './components/DpmSsegProject';
import { getLabelColor } from './constants/colors';
import { LayoutDashboard, CarFront, Settings, Images, House, ChevronsLeft, ChevronsRight, ScanSearch, Download, Activity, FolderDown } from 'lucide-react';
import SettingsPanel from './components/SettingsPanel';
import OverlapAttributionPanel from './components/OverlapAttributionPanel';
import NeighborImageDownloaderPanel from './components/NeighborImageDownloaderPanel';
import type { BoxDiffItem } from './utils/overlapAttribution';
import DriveUploadModal from './components/DriveUploadModal';
import { createCvatSource, createZipSource } from './imageview/sources';
import type { ViewerFocusTarget, ViewerHandle } from './imageview/types';
import { getInitialWorkspaceState, IMAGEVIEW_ONLY_BUILD } from './imageview/edition';
import UnsavedChangesDialog from './components/ui/UnsavedChangesDialog';

type ViewerAction = 'close' | 'refresh';

interface PendingDeletePayload {
  confirmation: DeleteConfirmationState;
  deleteBoxes: CVATBox[];
  keepBoxes: CVATBox[];
}

export default function App() {
  const { locale } = useLocale();
  const initialWorkspace = getInitialWorkspaceState(IMAGEVIEW_ONLY_BUILD);
  const [project, setProject] = useState(initialWorkspace.project);
  const [imageViewVisited, setImageViewVisited] = useState(initialWorkspace.imageViewVisited);
  const [dpmVisited, setDpmVisited] = useState(false);
  const [overlapVisited, setOverlapVisited] = useState(false);
  const [downloaderVisited, setDownloaderVisited] = useState(false);
  const [availableUpdate, setAvailableUpdate] = useState<string | null>(null);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<{ percent: number; phase: 'download' | 'prepare' | 'restart' }>({ percent: 0, phase: 'download' });
  useEffect(() => window.cvatDesktop?.onUpdateProgress?.(setUpdateProgress), []);
  const [updateError, setUpdateError] = useState('');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return localStorage.getItem('cvat-sidebar-collapsed') !== 'false'; } catch { return true; }
  });

  // ── Exclude labels (persisted to localStorage) ──
  const [excludeLabels, setExcludeLabels] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('excludeLabels');
      return raw ? JSON.parse(raw) : [];
    } catch { return []; }
  });
  const [skipFrameFilterEnabled, setSkipFrameFilterEnabled] = useState(true);

  const saveExcludeLabels = useCallback((labels: string[]) => {
    setExcludeLabels(labels);
    try {
      localStorage.setItem('excludeLabels', JSON.stringify(labels));
    } catch { }
  }, []);

  // ── Manual images mapping & active CVAT session ──
  const [manualImages, setManualImages] = useState<Record<string, string>>({});
  const [cvatFrameSource, setCvatFrameSource] = useState<CvatFrameSource | null>(null);
  const [viewerFocusTarget, setViewerFocusTarget] = useState<ViewerFocusTarget | null>(null);
  const [issueFilter, setIssueFilter] = useState<IssueFilterMode>('all');
  const [isDriveUploadOpen, setIsDriveUploadOpen] = useState(false);
  const [isRefreshingJob, setIsRefreshingJob] = useState(false);
  const [refreshProgressLabel, setRefreshProgressLabel] = useState('');
  const [pendingDelete, setPendingDelete] = useState<PendingDeletePayload | null>(null);
  const [isDeletingShapes, setIsDeletingShapes] = useState(false);
  const [sourceRevision, setSourceRevision] = useState(0);
  const refreshRequest = useRef(0);
  const restorePreviewFrameRef = useRef<string | null>(null);
  const imageViewerRef = useRef<ViewerHandle | undefined>(undefined);
  const [pendingViewerAction, setPendingViewerAction] = useState<{
    action: ViewerAction; count: number;
  } | null>(null);
  const [savingBeforeAction, setSavingBeforeAction] = useState(false);
  const [viewerActionError, setViewerActionError] = useState('');
  const actionSavingRef = useRef(false);

  useEffect(() => window.cvatDesktop?.onUpdateAvailable?.(({ version }) => {
    setAvailableUpdate(version);
    setInstallingUpdate(true);
    setUpdateProgress({ percent: 0, phase: 'download' });
    setUpdateError('');
  }), []);

  const installAvailableUpdate = async () => {
    setInstallingUpdate(true);
    setUpdateProgress({ percent: 0, phase: 'download' });
    setUpdateError('');
    try {
      const result = await window.cvatDesktop?.installUpdate?.();
      if (result?.message) throw new Error(result.message);
      if (result?.available === false) {
        setAvailableUpdate(null);
        setInstallingUpdate(false);
      }
    } catch (error) {
      setInstallingUpdate(false);
      setUpdateError(error instanceof Error ? error.message : 'Không cài được bản cập nhật.');
    }
  };

  // ── Visualizer settings ──

  // ── File processing hook ──
  const fp = useFileProcessor({
    onDatasetParsed: (parsed) => {
      setSourceRevision((rev) => rev + 1);
      detection.setSelectedLabels(parsed.labels);
      if (!restorePreviewFrameRef.current) detection.setSelectedGroupId(null);
      detection.setCurrentPage(1);
    },
  });
  const projectRef = useRef(project);
  projectRef.current = project;
  const datasetRef = useRef(fp.dataset);
  datasetRef.current = fp.dataset;
  const fileRef = useRef(fp.file);
  fileRef.current = fp.file;
  const syncDatasetRef = useRef(fp.syncDataset);
  syncDatasetRef.current = fp.syncDataset;
  const pendingDatasetPayloadRef = useRef<Parameters<typeof rebuildCvatDatasetFromPayload>[1] | null>(null);
  const datasetSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushPendingDatasetSync = useCallback(() => {
    if (datasetSyncTimerRef.current !== null) {
      clearTimeout(datasetSyncTimerRef.current);
      datasetSyncTimerRef.current = null;
    }
    const pendingPayload = pendingDatasetPayloadRef.current;
    if (!pendingPayload) return;
    pendingDatasetPayloadRef.current = null;
    syncDatasetRef.current((prev) => (prev ? rebuildCvatDatasetFromPayload(prev, pendingPayload) : prev));
  }, []);

  useEffect(() => {
    if (project !== 'imageview') {
      flushPendingDatasetSync();
    }
  }, [project, flushPendingDatasetSync]);

  useEffect(() => {
    const handleBeforeUnload = () => {
      flushPendingDatasetSync();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      flushPendingDatasetSync();
    };
  }, [flushPendingDatasetSync]);

  // ── Duplicate detection hook ──

  const detection = useDuplicateDetection({
    dataset: fp.dataset,
    excludeLabels,
    skipFrameFilterEnabled,
  });

  // ── CVAT issues (loaded once per job/task) ──
  const cvatIssues = useCvatIssues(cvatFrameSource);
  const issuesEnabled = Boolean(cvatFrameSource?.taskId && fp.dataset?.source === 'cvat');

  const groupIssueMap = useMemo(
    () => buildGroupIssueMap(detection.duplicateGroups, cvatIssues.issuesByFrame),
    [detection.duplicateGroups, cvatIssues.issuesByFrame],
  );

  const issueCounts = useMemo(() => {
    const all = detection.filteredDuplicateGroups.length;
    if (groupIssueMap.size === 0) return { all, none: all, hasIssue: 0 };
    let hasIssue = 0;
    for (const group of detection.filteredDuplicateGroups) {
      const summary = groupIssueMap.get(group.id);
      if (summary && summary.status !== 'none') hasIssue++;
    }
    return { all, none: all - hasIssue, hasIssue };
  }, [detection.filteredDuplicateGroups, groupIssueMap]);

  const issueFilteredGroups = useMemo(() => {
    if (issueFilter === 'all') return detection.filteredDuplicateGroups;
    return detection.filteredDuplicateGroups.filter((group) => {
      const summary = groupIssueMap.get(group.id);
      const hasAny = Boolean(summary && summary.status !== 'none');
      return issueFilter === 'has_issue' ? hasAny : !hasAny;
    });
  }, [detection.filteredDuplicateGroups, groupIssueMap, issueFilter]);

  const issueTotalPages = Math.max(1, Math.ceil(issueFilteredGroups.length / detection.itemsPerPage));
  const effectiveCurrentPage = Math.min(detection.currentPage, issueTotalPages);
  const issuePaginatedGroups = useMemo(() => {
    const startIndex = (effectiveCurrentPage - 1) * detection.itemsPerPage;
    return issueFilteredGroups.slice(startIndex, startIndex + detection.itemsPerPage);
  }, [issueFilteredGroups, effectiveCurrentPage, detection.itemsPerPage]);

  const handleIssueFilterChange = useCallback((mode: IssueFilterMode) => {
    setIssueFilter(mode);
    detection.setCurrentPage(1);
    detection.setSelectedGroupId(null);
  }, [detection]);

  const handleSelectGroupsWithoutIssue = useCallback(() => {
    const unmarkedIds = issueFilteredGroups
      .filter((group) => {
        const summary = groupIssueMap.get(group.id);
        return !summary || summary.status === 'none';
      })
      .map((group) => group.id);
    detection.setSelectedGroupIds(unmarkedIds);
  }, [issueFilteredGroups, groupIssueMap, detection]);

  // ── Frame image loading hook ──
  const frameImage = useFrameImage({
    selectedFrameData: detection.selectedFrameData,
    zipEntries: fp.zipEntries,
    manualImages,
    cvatFrameSource,
  });

  useEffect(() => {
    const frameId = restorePreviewFrameRef.current;
    if (!frameId || !fp.dataset) return;
    const group = detection.duplicateGroups.find(candidate => candidate.frameId === frameId);
    if (group) {
      detection.setSelectedGroupId(group.id);
      restorePreviewFrameRef.current = null;
    }
  }, [detection.duplicateGroups, fp.dataset]);

  // ── Global desktop keyboard shortcuts ──
  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try { localStorage.setItem('cvat-sidebar-collapsed', String(next)); } catch { /* Optional preference. */ }
      return next;
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (IMAGEVIEW_ONLY_BUILD) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) return;

      const key = event.key.toLowerCase();
      if (key === 'b') {
        event.preventDefault();
        toggleSidebar();
      } else if (event.key === ',') {
        event.preventDefault();
        setProject((curr) => (curr === 'settings' ? 'count' : 'settings'));
      } else if (fp.dataset) {
        if (key === '1') { event.preventDefault(); setProject('count'); }
        else if (key === '2') { event.preventDefault(); setProject('anpr'); }
        else if (key === '3') { event.preventDefault(); setDpmVisited(true); setProject('dpm'); }
        else if (key === '4') { event.preventDefault(); setImageViewVisited(true); setProject('imageview'); }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fp.dataset, toggleSidebar]);

  const isDesktopJob = Boolean(cvatFrameSource?.taskId && fp.dataset?.source === 'cvat' && fp.dataset.cvatContext?.taskId);
  const canSaveToDrive = Boolean(window.cvatDesktop?.gdriveUploadZip && fp.dataset?.source === 'cvat' && fp.dataset.viewerPayload);

  const handleDeleteSingleMask = useCallback(async (box: CVATBox) => {
    if (!isDesktopJob || !cvatFrameSource?.taskId || !fp.dataset?.cvatContext) {
      throw new Error('Xóa mask chỉ dùng được khi mở Job hoặc Task CVAT trên bản desktop.');
    }
    if (box.annotationKind !== 'shape' || !Number.isInteger(box.serverShapeId) || !box.serverPayload) {
      throw new Error('Chỉ hỗ trợ xóa Shape có ID server từ CVAT (không hỗ trợ Track hoặc ZIP).');
    }
    const result = await deleteCvatJobShapes(
      cvatFrameSource.connection,
      cvatFrameSource.taskId,
      cvatFrameSource.jobId,
      [box],
      [],
      { skipVerification: true },
    );
    if (fp.dataset.viewerPayload) {
      const deletedIdSet = new Set(result.deletedShapeIds);
      const prevPayload = fp.dataset.viewerPayload;
      const nextAnnotations = {
        ...prevPayload.annotations,
        shapes: (prevPayload.annotations.shapes ?? []).filter(
          (shape) => !Number.isInteger(shape.id) || !deletedIdSet.has(shape.id!),
        ),
      };
      const rebuilt = rebuildCvatDatasetFromPayload(fp.dataset, {
        ...prevPayload,
        annotations: nextAnnotations,
      });
      fp.loadDataset(rebuilt);
    }
    fp.setSuccessMsg(`Đã xóa Mask #${box.serverShapeId} (${box.label}) trên CVAT. Bản sao đã lưu tại ${result.backupPath}.`);
  }, [cvatFrameSource, fp, isDesktopJob]);

  const handleUpdateSingleMask = useCallback(async (box: CVATBox, nextPoints: number[], note?: string) => {
    if (!isDesktopJob || !cvatFrameSource?.taskId || !fp.dataset?.cvatContext) {
      throw new Error('Chỉnh sửa mask chỉ dùng được khi mở Job hoặc Task CVAT trên bản desktop.');
    }
    if (box.annotationKind !== 'shape' || !Number.isInteger(box.serverShapeId) || !box.serverPayload) {
      throw new Error('Chỉ hỗ trợ chỉnh sửa Shape có ID server từ CVAT (không hỗ trợ Track hoặc ZIP).');
    }
    const updated = await updateCvatJobShapes(
      cvatFrameSource.connection,
      cvatFrameSource.taskId,
      cvatFrameSource.jobId,
      [{ ...box.serverPayload, points: nextPoints }],
    );
    const updatedShape = updated[0];
    if (fp.dataset.viewerPayload && updatedShape) {
      const prevPayload = fp.dataset.viewerPayload;
      const nextAnnotations = {
        ...prevPayload.annotations,
        shapes: (prevPayload.annotations.shapes ?? []).map((shape) =>
          shape.id === box.serverShapeId ? updatedShape : shape,
        ),
      };
      const rebuilt = rebuildCvatDatasetFromPayload(fp.dataset, {
        ...prevPayload,
        annotations: nextAnnotations,
      });
      fp.loadDataset(rebuilt);
    }
    fp.setSuccessMsg(note || `Đã cập nhật Mask #${box.serverShapeId} (${box.label}) trên CVAT.`);
  }, [cvatFrameSource, fp, isDesktopJob]);

  const handleDeleteGroups = useCallback((groups: DuplicateGroup[], source: 'list' | 'preview' = 'list') => {
    if (!isDesktopJob || !cvatFrameSource?.taskId || !fp.dataset?.cvatContext) {
      fp.setError('Xóa box chỉ dùng được khi mở một Job hoặc Task CVAT trên bản desktop.');
      return;
    }
    const deleteBoxes = groups.flatMap(group => group.boxes.filter(box => detection.selectionByBoxId[box.id] === 'delete'));
    // An unselected box is kept by default. Only explicitly marked boxes are deleted.
    const keepBoxes = groups.flatMap(group => group.boxes.filter(box => detection.selectionByBoxId[box.id] !== 'delete'));
    for (const group of groups) {
      const groupDelete = group.boxes.filter(box => detection.selectionByBoxId[box.id] === 'delete');
      if (groupDelete.length === group.boxes.length) {
        fp.setError(`Không thể xóa hết box trong nhóm Frame ${group.frameId}.`);
        return;
      }
      if (group.boxes.some(box => box.annotationKind === 'track') && groupDelete.length > 0) {
        fp.setError(`Nhóm Frame ${group.frameId} có Track; tính năng xóa Track chưa được hỗ trợ.`);
        return;
      }
    }
    const uniqueDelete = [...new Map(deleteBoxes.filter(box => Number.isInteger(box.serverShapeId)).map(box => [box.serverShapeId!, box])).values()];
    const uniqueKeep = [...new Map(keepBoxes.filter(box => Number.isInteger(box.serverShapeId)).map(box => [box.serverShapeId!, box])).values()];
    if (uniqueDelete.length === 0) {
      fp.setError('Hãy chọn box sẽ xóa trước.');
      return;
    }
    const frames = [...new Set(groups.map(group => group.frameId))].sort((a, b) => Number(a) - Number(b));
    let openDirectCount = 0;
    let openFrameCount = 0;
    const openIssueFrames = new Set<string>();
    for (const group of groups) {
      const summary = groupIssueMap.get(group.id);
      if (!summary) continue;
      if (summary.openDirectCount > 0) {
        openDirectCount += summary.openDirectCount;
        openIssueFrames.add(group.frameId);
      }
      if (summary.openFrameCount > 0) {
        openFrameCount += summary.openFrameCount;
        openIssueFrames.add(group.frameId);
      }
    }
    const openIssueWarning = openDirectCount > 0 || openFrameCount > 0
      ? {
          openDirectCount,
          openFrameCount,
          frames: [...openIssueFrames].sort((a, b) => Number(a) - Number(b)),
        }
      : undefined;
    setPendingDelete({
      confirmation: {
        taskId: cvatFrameSource.taskId,
        jobId: cvatFrameSource.jobId,
        frames,
        deleteCount: uniqueDelete.length,
        keepCount: uniqueKeep.length,
        source,
        openIssueWarning,
      },
      deleteBoxes: uniqueDelete,
      keepBoxes: uniqueKeep,
    });
  }, [cvatFrameSource, detection.selectionByBoxId, fp, groupIssueMap, isDesktopJob]);

  const executeConfirmedDelete = useCallback(async () => {
    if (!pendingDelete || !cvatFrameSource?.taskId) return;
    const { confirmation, deleteBoxes, keepBoxes } = pendingDelete;
    setIsDeletingShapes(true);
    fp.setError(null);
    fp.setSuccessMsg(null);
    try {
      const result = await deleteCvatJobShapes(
        cvatFrameSource.connection,
        cvatFrameSource.taskId,
        cvatFrameSource.jobId,
        deleteBoxes,
        keepBoxes,
        { skipVerification: true },
      );
      restorePreviewFrameRef.current = detection.selectedFrameData?.id ?? null;
      setPendingDelete(null);
      try {
        if (fp.dataset?.viewerPayload) {
          const deletedIdSet = new Set(result.deletedShapeIds);
          const prevPayload = fp.dataset.viewerPayload;
          const nextAnnotations = {
            ...prevPayload.annotations,
            shapes: (prevPayload.annotations.shapes ?? []).filter(
              shape => !Number.isInteger(shape.id) || !deletedIdSet.has(shape.id!),
            ),
          };
          const rebuilt = rebuildCvatDatasetFromPayload(fp.dataset, {
            ...prevPayload,
            annotations: nextAnnotations,
          });
          fp.loadDataset(rebuilt);
        } else {
          const refreshed = cvatFrameSource.jobId
            ? await loadCvatJobDataset(cvatFrameSource.connection, cvatFrameSource.taskId, cvatFrameSource.jobId)
            : await loadCvatTaskDataset(cvatFrameSource.connection, cvatFrameSource.taskId);
          fp.loadDataset(refreshed);
        }
        fp.setSuccessMsg(`Đã xóa ${result.deletedShapeIds.length} Shape trên CVAT. Bản sao đã lưu tại ${result.backupPath}${confirmation.source === 'preview' ? ' (nhóm đang xem).' : '.'}`);
      } catch (refreshError) {
        restorePreviewFrameRef.current = null;
        fp.setError(`Đã xóa ${result.deletedShapeIds.length} Shape trên CVAT nhưng chưa cập nhật được giao diện: ${refreshError instanceof Error ? refreshError.message : 'lỗi mạng'}. Hãy bấm Tải lại Job.`);
      }
    } catch (err) {
      setPendingDelete(null);
      fp.setError(err instanceof Error ? err.message : 'Không thể xóa Shape trên CVAT.');
    } finally {
      setIsDeletingShapes(false);
    }
  }, [cvatFrameSource, detection.selectedFrameData?.id, fp, pendingDelete]);

  // ── Extended reset (clean up manual images too) ──
  const handleReset = useCallback(() => {
    refreshRequest.current++;
    if (datasetSyncTimerRef.current !== null) {
      clearTimeout(datasetSyncTimerRef.current);
      datasetSyncTimerRef.current = null;
    }
    pendingDatasetPayloadRef.current = null;
    setProject(IMAGEVIEW_ONLY_BUILD ? 'imageview' : 'count');
    setImageViewVisited(IMAGEVIEW_ONLY_BUILD);
    setDpmVisited(false);
    setIsRefreshingJob(false);
    setRefreshProgressLabel('');
    setPendingDelete(null);
    fp.resetState();
    setCvatFrameSource(null);
    setViewerFocusTarget(null);
    setIssueFilter('all');
    setIsDriveUploadOpen(false);
    setManualImages((prev) => {
      Object.values(prev).forEach((url) => {
        if (url) URL.revokeObjectURL(url);
      });
      return {};
    });
    restorePreviewFrameRef.current = null;
  }, [fp]);

  const handleRefreshJob = async (discardedRevision?: object) => {
    if (!cvatFrameSource || isRefreshingJob) return;
    const requestId = ++refreshRequest.current;
    const { connection, taskId, jobId } = cvatFrameSource;
    setIsRefreshingJob(true);
    setRefreshProgressLabel('');
    fp.setError(null);
    fp.setSuccessMsg(null);
    try {
      const hasPayload = Boolean(fp.dataset?.viewerPayload);
      const onProgress = (progress: { phase: string; current: number; total: number }) => {
        if (refreshRequest.current !== requestId) return;
        if (progress.phase === 'jobs' && progress.total > 0) {
          setRefreshProgressLabel(locale === 'vi'
            ? `Đang tải lại (${progress.current}/${progress.total})…`
            : `Refreshing (${progress.current}/${progress.total})…`);
        }
      };
      const dataset = hasPayload
        ? await refreshCvatAnnotations(connection, fp.dataset!, taskId, jobId, onProgress)
        : jobId
          ? await loadCvatJobDataset(connection, taskId, jobId)
          : await loadCvatTaskDataset(connection, taskId, onProgress);
      if (refreshRequest.current !== requestId) return;
      const now = imageViewerRef.current?.getEditState?.();
      if (now && (now.saving || (now.count > 0 && now.revision !== discardedRevision))) {
        fp.setError(locale === 'vi'
          ? 'Đã dừng tải lại để giữ các thay đổi mới trong ImageView.'
          : 'Reload stopped to preserve new ImageView edits.');
        return;
      }
      if (hasPayload) {
        fp.syncDataset(dataset);
      } else {
        fp.loadDataset(dataset);
      }
      cvatIssues.reloadIssues();
    } catch (err) {
      if (refreshRequest.current === requestId) {
        fp.setError(err instanceof Error ? err.message : 'Không thể tải lại annotation từ CVAT.');
      }
    } finally {
      if (refreshRequest.current === requestId) {
        setIsRefreshingJob(false);
        setRefreshProgressLabel('');
      }
    }
  };

  // ── Label filter handlers ──
  const handleLabelToggle = useCallback((label: string) => {
    if (detection.selectedLabels.includes(label)) {
      if (detection.selectedLabels.length > 1) {
        detection.setSelectedLabels(detection.selectedLabels.filter(l => l !== label));
      } else {
        fp.setError('Bạn phải chọn ít nhất một nhãn để lọc.');
      }
    } else {
      detection.setSelectedLabels([...detection.selectedLabels, label]);
      fp.setError(null);
    }
  }, [detection, fp]);

  const handleSelectAllLabels = useCallback(() => {
    if (!fp.dataset) return;
    detection.setSelectedLabels(fp.dataset.labels);
  }, [fp.dataset, detection]);

  const applyViewerAction = (action: ViewerAction, discardedRevision?: object) => {
    if (action === 'close') handleReset();
    else void handleRefreshJob(discardedRevision);
  };

  const requestViewerAction = (action: ViewerAction) => {
    const state = imageViewerRef.current?.getEditState?.();
    if (pendingViewerAction || actionSavingRef.current) return;
    if (state?.saving) {
      fp.setError(locale === 'vi' ? 'ImageView đang lưu. Hãy đợi lưu xong rồi thử lại.' : 'ImageView is saving. Wait for it to finish and try again.');
      return;
    }
    if (!state?.count) {
      applyViewerAction(action);
      return;
    }
    setViewerActionError('');
    setPendingViewerAction({ action, count: state.count });
  };

  const resolveViewerAction = async (choice: 'cancel' | 'discard' | 'save') => {
    if (!pendingViewerAction || actionSavingRef.current) return;
    const { action } = pendingViewerAction;
    if (choice === 'cancel') {
      setPendingViewerAction(null);
      return;
    }
    const viewer = imageViewerRef.current;
    const state = viewer?.getEditState?.();
    if (state?.saving) {
      setViewerActionError(locale === 'vi' ? 'ImageView đang lưu. Hãy đợi lưu xong rồi thử lại.' : 'ImageView is saving. Wait for it to finish and try again.');
      return;
    }
    if (choice === 'save' && state?.count) {
      actionSavingRef.current = true;
      setSavingBeforeAction(true);
      setViewerActionError('');
      try {
        const saved = await viewer?.savePendingChanges?.();
        if (!saved || imageViewerRef.current !== viewer || viewer?.getEditState?.()?.count) {
          throw new Error('Unsaved ImageView edits');
        }
      } catch {
        setViewerActionError(locale === 'vi'
          ? 'Chưa lưu hết thay đổi. Hãy thử lưu lại hoặc chọn Hủy.'
          : 'Not all changes were saved. Try saving again or cancel.');
        return;
      } finally {
        actionSavingRef.current = false;
        setSavingBeforeAction(false);
      }
    }
    setPendingViewerAction(null);
    applyViewerAction(action, choice === 'discard' ? state?.revision : undefined);
  };

  // ── Download cleaned XML (preserved) ──
  const handleDownloadCleanedXML = useCallback(() => {
    if (!fp.dataset || !fp.xmlContent) return;
    try {
      const cleanedXml = removeDuplicatesFromXML(fp.xmlContent, fp.dataset, detection.duplicateGroups);
      const blob = new Blob([cleanedXml], { type: 'text/xml;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const baseName = fp.xmlFilename.substring(0, fp.xmlFilename.lastIndexOf('.')) || fp.xmlFilename;
      link.setAttribute('download', `${baseName}_cleaned.xml`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      fp.setSuccessMsg(`Đã tạo và tải xuống file XML đã làm sạch (đã xóa ${detection.stats.totalDuplicates} box trùng lặp)!`);
    } catch (err: any) {
      fp.setError('Lỗi khi tạo file XML đã làm sạch: ' + err.message);
    }
  }, [fp, detection]);

  // ── Download CSV report (preserved) ──
  const handleDownloadCSVReport = useCallback(() => {
    if (detection.duplicateGroups.length === 0) return;
    try {
      const csvContent = generateCSVReport(detection.duplicateGroups, locale);
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const baseName = fp.xmlFilename.substring(0, fp.xmlFilename.lastIndexOf('.')) || fp.xmlFilename;
      link.setAttribute('download', `${baseName}_duplicate_report.csv`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      fp.setSuccessMsg('Đã tạo và tải xuống báo cáo trùng lặp dạng CSV thành công!');
    } catch (err: any) {
      fp.setError('Lỗi khi xuất báo cáo CSV: ' + err.message);
    }
  }, [fp, detection, locale]);

  // Preserve download utilities without altering existing business behavior
  void handleDownloadCleanedXML;
  void handleDownloadCSVReport;

  const createSharedViewerSource = useCallback(async () => {
    const activeDataset = datasetRef.current;
    const activeFile = fileRef.current;
    if (cvatFrameSource && activeDataset?.source === 'cvat') {
      const source = await createCvatSource(
        cvatFrameSource.connection,
        cvatFrameSource.taskId,
        cvatFrameSource.jobId,
        activeDataset.viewerPayload,
        (updatedPayload) => {
          pendingDatasetPayloadRef.current = updatedPayload;
          if (projectRef.current !== 'imageview') {
            if (datasetSyncTimerRef.current !== null) {
              clearTimeout(datasetSyncTimerRef.current);
            }
            datasetSyncTimerRef.current = setTimeout(() => {
              flushPendingDatasetSync();
            }, 250);
          }
        },
      );
      const originalDispose = source.dispose;
      // Keep edits in the viewer until a consumer needs the shared dataset.
      // Navigation must never schedule a full rebuild on the interaction thread.
      return {
        ...source,
        dispose: () => {
          flushPendingDatasetSync();
          originalDispose();
        },
      };
    }
    if (activeFile?.name.toLowerCase().endsWith('.zip')) return createZipSource(activeFile, activeDataset || undefined);
    throw new Error(locale === 'vi' ? 'File XML chỉ có annotation, không chứa ảnh. Hãy chọn nguồn CVAT hoặc ZIP có ảnh tại Trang chính.' : 'XML contains annotations only. Choose CVAT or a ZIP with images on Home.');
  }, [cvatFrameSource, sourceRevision, locale, flushPendingDatasetSync]);

  const handleOpenDetailedReview = useCallback((group?: DuplicateGroup) => {
    const targetGroup = group ?? detection.selectedGroup;
    if (!targetGroup || targetGroup.boxes.length === 0) return;
    if (detection.selectedGroupId !== targetGroup.id) {
      detection.setSelectedGroupId(targetGroup.id);
    }
    const xtl = Math.min(...targetGroup.boxes.map((box) => box.xtl));
    const ytl = Math.min(...targetGroup.boxes.map((box) => box.ytl));
    const xbr = Math.max(...targetGroup.boxes.map((box) => box.xbr));
    const ybr = Math.max(...targetGroup.boxes.map((box) => box.ybr));
    const boxIds = targetGroup.boxes
      .map((box) => box.serverShapeId)
      .filter((id): id is number => Number.isInteger(id));

    setViewerFocusTarget({
      frameId: targetGroup.frameId,
      frameName: targetGroup.frameName,
      bounds: { xtl, ytl, xbr, ybr },
      boxIds,
    });
    setImageViewVisited(true);
    setProject('imageview');
  }, [detection]);

  const handleOpenDpmPreview = useCallback(({ pair, frame, maskA, maskB }: DpmPreviewRequest) => {
    const xtl = Math.min(maskA.xtl, maskB.xtl);
    const ytl = Math.min(maskA.ytl, maskB.ytl);
    const xbr = Math.max(maskA.xbr, maskB.xbr);
    const ybr = Math.max(maskA.ybr, maskB.ybr);
    setViewerFocusTarget({
      frameId: frame.id,
      frameName: frame.name,
      bounds: { xtl, ytl, xbr, ybr },
      summaryLabel: `${pair.intersectionPixels.toLocaleString()} px · ${pair.overlapOfSmaller.toFixed(1)}%`,
      maskOverlay: [
        {
          id: maskA.id,
          label: maskA.label,
          color: getLabelColor(maskA.label, fp.dataset),
          xtl: maskA.xtl,
          ytl: maskA.ytl,
          xbr: maskA.xbr,
          ybr: maskA.ybr,
          maskRle: maskA.maskRle,
          hatched: true,
        },
        {
          id: maskB.id,
          label: maskB.label,
          color: getLabelColor(maskB.label, fp.dataset),
          xtl: maskB.xtl,
          ytl: maskB.ytl,
          xbr: maskB.xbr,
          ybr: maskB.ybr,
          maskRle: maskB.maskRle,
          hatched: false,
        },
      ],
    });
    setImageViewVisited(true);
    setProject('imageview');
  }, [fp.dataset]);

  const handleOpenOverlapItem = useCallback((item: BoxDiffItem) => {
    const boxes = [
      ...(item.extraBoxes ?? []),
      item.afterBox,
      item.beforeBox,
    ].filter((b): b is CVATBox => Boolean(b));
    const xtl = boxes.length > 0 ? Math.min(...boxes.map((b) => Math.min(b.xtl, b.xbr))) : 0;
    const ytl = boxes.length > 0 ? Math.min(...boxes.map((b) => Math.min(b.ytl, b.ybr))) : 0;
    const xbr = boxes.length > 0 ? Math.max(...boxes.map((b) => Math.max(b.xtl, b.xbr))) : 0;
    const ybr = boxes.length > 0 ? Math.max(...boxes.map((b) => Math.max(b.ytl, b.ybr))) : 0;
    const boxIds = Array.from(
      new Set(
        [
          ...(item.extraBoxIds ?? []),
          ...boxes.map((b) => b.serverShapeId),
        ].filter((id): id is number => Number.isInteger(id))
      )
    );

    setViewerFocusTarget({
      frameId: item.frameNumber ?? item.frameId,
      frameName: item.frameName,
      bounds: { xtl, ytl, xbr, ybr },
      boxIds,
      paddingPx: 48,
    });
    setImageViewVisited(true);
    setProject('imageview');
  }, []);

  const duplicateBadge = detection.duplicateGroups.length > 0
    ? (detection.duplicateGroups.length > 999 ? '999+' : String(detection.duplicateGroups.length))
    : undefined;

  // ── Render ──
  return (
    <div className={`app-shell ${project === 'imageview' ? 'is-preview' : ''}`}>
      <Header dataset={fp.dataset} cvatFrameSource={cvatFrameSource} activeProject={project} imageViewOnly={IMAGEVIEW_ONLY_BUILD} />

      {availableUpdate && (
        <div
          className="fixed right-4 top-14 z-[120] flex max-w-md items-center gap-3 rounded-xl border border-[var(--status-info-border)] bg-[var(--bg-surface)] px-4 py-3 text-xs shadow-[var(--shadow-popover)]"
          role="status"
          aria-live="polite"
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--status-info-subtle)] text-[var(--status-info)]">
            <Download className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="font-semibold text-[var(--text-primary)]">
              {locale === 'vi' ? `Có bản cập nhật CVAT Tools ${availableUpdate}` : `CVAT Tools ${availableUpdate} is available`}
            </p>
            {installingUpdate ? (
              <>
                <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                  {updateProgress.phase === 'restart'
                    ? (locale === 'vi' ? 'Đang khởi động lại…' : 'Restarting…')
                    : updateProgress.phase === 'prepare'
                      ? (locale === 'vi' ? 'Đang kiểm tra và chuẩn bị bản vá…' : 'Verifying and preparing update…')
                      : `${locale === 'vi' ? 'Đang tải' : 'Downloading'} ${updateProgress.percent}%`}
                </p>
                <progress
                  className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full"
                  aria-label={locale === 'vi' ? 'Tiến trình tải bản cập nhật' : 'Update download progress'}
                  max={100}
                  value={updateProgress.percent}
                />
              </>
            ) : (
              <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                {updateError || (locale === 'vi' ? 'Bạn có thể cập nhật ngay hoặc để sau.' : 'Update now or do it later.')}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button disabled={installingUpdate} onClick={() => void installAvailableUpdate()} className="dt-btn dt-btn-primary dt-btn-sm">
              {locale === 'vi' ? 'Cập nhật' : 'Update'}
            </button>
            <button disabled={installingUpdate} onClick={() => { setAvailableUpdate(null); setUpdateError(''); }} className="dt-btn dt-btn-secondary dt-btn-sm">
              {locale === 'vi' ? 'Để sau' : 'Later'}
            </button>
          </div>
        </div>
      )}

      <div className="workspace-shell">
        <nav className={`project-sidebar ${sidebarCollapsed ? 'is-collapsed' : ''}`} aria-label="Projects">
          <button
            type="button"
            className="sidebar-toggle"
            aria-label={sidebarCollapsed ? 'Mở rộng thanh bên' : 'Thu gọn thanh bên'}
            title={sidebarCollapsed ? 'Mở rộng thanh bên (Ctrl+B)' : 'Thu gọn thanh bên (Ctrl+B)'}
            aria-expanded={!sidebarCollapsed}
            onClick={toggleSidebar}
          >
            {sidebarCollapsed ? <ChevronsRight /> : <ChevronsLeft />}
            <span>{locale === 'vi' ? 'Thu gọn' : 'Collapse'}</span>
          </button>

          {IMAGEVIEW_ONLY_BUILD ? (
            <>
              <div className="project-sidebar-group-label">Image View</div>
              <button type="button" title="ImageView" className="active" onClick={() => { setImageViewVisited(true); setProject('imageview'); }}>
                <Images />
                <span>ImageView</span>
              </button>
            </>
          ) : !fp.dataset ? (
            <>
              <div className="project-sidebar-group-label">{locale === 'vi' ? 'Nguồn dữ liệu' : 'Data Source'}</div>
              <button
                type="button"
                title={locale === 'vi' ? 'Trang chính' : 'Home'}
                className={project !== 'settings' && project !== 'overlap' && project !== 'downloader' ? 'active' : ''}
                onClick={() => setProject('count')}
              >
                <House />
                <span>{locale === 'vi' ? 'Trang chính' : 'Home'}</span>
              </button>
            </>
          ) : (
            <>
              <div className="project-sidebar-group-label">{locale === 'vi' ? 'Công cụ QA' : 'QA Workspace'}</div>
              <button
                type="button"
                title="Box & Trùng lặp (Ctrl+1)"
                data-badge={duplicateBadge}
                className={project === 'count' ? 'active' : ''}
                onClick={() => setProject('count')}
              >
                <LayoutDashboard />
                <span>Box &amp; Trùng lặp</span>
              </button>
              <button
                type="button"
                title="ANPR biển số (Ctrl+2)"
                className={project === 'anpr' ? 'active' : ''}
                onClick={() => setProject('anpr')}
              >
                <CarFront />
                <span>ANPR biển số</span>
              </button>
              <button
                type="button"
                title="DPM / SSEG (Ctrl+3)"
                className={project === 'dpm' ? 'active' : ''}
                onClick={() => { setDpmVisited(true); setProject('dpm'); }}
              >
                <ScanSearch />
                <span>DPM / SSEG</span>
              </button>
              <button
                type="button"
                title="ImageView (Ctrl+4)"
                className={project === 'imageview' ? 'active' : ''}
                onClick={() => { setImageViewVisited(true); setProject('imageview'); }}
              >
                <Images />
                <span>ImageView</span>
              </button>
            </>
          )}

          <div className="project-sidebar-spacer" />

          <div className="project-sidebar-group-label">{locale === 'vi' ? 'Hệ thống' : 'System'}</div>
          <button
            type="button"
            title={locale === 'vi' ? 'Tải ảnh lân cận theo tên & Metadata' : 'Sorted Neighbor Image Downloader'}
            className={project === 'downloader' ? 'active' : ''}
            onClick={() => { setDownloaderVisited(true); setProject(project === 'downloader' ? 'count' : 'downloader'); }}
          >
            <FolderDown />
            <span>{locale === 'vi' ? 'Tải ảnh theo tên' : 'Name Downloader'}</span>
          </button>
          <button
            type="button"
            title={locale === 'vi' ? 'Theo dõi hoạt động CVAT (Beta)' : 'CVAT Activity Monitor (Beta)'}
            className={project === 'overlap' ? 'active' : ''}
            onClick={() => { setOverlapVisited(true); setProject(project === 'overlap' ? 'count' : 'overlap'); }}
          >
            <Activity />
            <span>{locale === 'vi' ? 'Hoạt động (Beta)' : 'Activity (Beta)'}</span>
          </button>
          <button
            type="button"
            title={locale === 'vi' ? 'Cài đặt (Ctrl+,)' : 'Settings (Ctrl+,)'}
            data-dot={availableUpdate ? 'update' : undefined}
            className={project === 'settings' ? 'active' : ''}
            onClick={() => setProject(project === 'settings' ? 'count' : 'settings')}
          >
            <Settings />
            <span>{locale === 'vi' ? 'Cài đặt' : 'Settings'}</span>
          </button>
        </nav>

        <main className={`app-main ${project === 'imageview' ? 'app-main-preview' : ''}`}>
          {/* Upload Zone (kept mounted via hidden so CVAT task/job lists survive close) */}
          <div hidden={Boolean(fp.dataset) || project === 'settings' || project === 'overlap' || project === 'downloader'} data-testid="shared-source" className="w-full">
            <UploadZone
              isDragging={fp.isDragging}
              fileInputRef={fp.fileInputRef}
              onUploadClick={fp.handleUploadClick}
              onFileChange={(event) => { setCvatFrameSource(null); void fp.handleFileChange(event); }}
              onDragOver={fp.handleDragOver}
              onDragLeave={fp.handleDragLeave}
              onDrop={(event) => { setCvatFrameSource(null); void fp.handleDrop(event); }}
              onCvatDatasetLoaded={(dataset, connection, taskId, jobId) => {
                setCvatFrameSource({ connection, taskId, jobId });
                fp.loadDataset(dataset);
              }}
            />
          </div>

          {/* Status banners */}
          <StatusBanners
            isLoading={fp.isLoading}
            error={fp.error}
            successMsg={project === 'imageview' ? null : fp.successMsg}
            onDismissError={() => fp.setError(null)}
            onDismissSuccess={() => fp.setSuccessMsg(null)}
          />

          {fp.dataset && project !== 'settings' && project !== 'downloader' && (
            <FileInfoBar
              cacheBadge={<JobCacheBadge dataset={fp.dataset} source={cvatFrameSource} />}
              compact={project === 'imageview'}
              file={fp.file}
              dataset={fp.dataset}
              zipEntries={fp.zipEntries}
              xmlFilesInZip={fp.xmlFilesInZip}
              selectedXmlPath={fp.selectedXmlPath}
              onXmlPathChange={fp.handleXmlPathChange}
              onClose={() => requestViewerAction('close')}
              onRefreshJob={cvatFrameSource ? () => requestViewerAction('refresh') : undefined}
              cvatScope={cvatFrameSource?.jobId ? 'Job' : 'Task'}
              isRefreshingJob={isRefreshingJob}
              refreshProgressText={refreshProgressLabel}
              onSaveToDrive={canSaveToDrive ? () => { flushPendingDatasetSync(); setIsDriveUploadOpen(true); } : undefined}
              onOpenBackupFolder={project === 'count' && isDesktopJob ? () => void window.cvatDesktop?.openBackupFolder?.() : undefined}
            />
          )}

          {fp.dataset && imageViewVisited && (
            <div className="imageview-pane" hidden={project !== 'imageview'}>
              <Suspense fallback={<p className="text-xs text-[var(--text-secondary)]">Đang mở ImageView…</p>}>
                <ImageViewProject
                  createSource={createSharedViewerSource}
                  viewerPayload={fp.dataset?.viewerPayload}
                  viewerRef={imageViewerRef}
                  focusTarget={viewerFocusTarget}
                  onFocusHandled={() => setViewerFocusTarget(null)}
                  issuesByFrame={cvatIssues.issuesByFrame}
                />
              </Suspense>
            </div>
          )}

          {fp.dataset && dpmVisited && (
            <div hidden={project !== 'dpm'}>
              <DpmSsegProject
                locale={locale}
                dataset={fp.dataset}
                zipEntries={fp.zipEntries}
                manualImages={manualImages}
                cvatFrameSource={cvatFrameSource}
                onDeleteShape={isDesktopJob ? handleDeleteSingleMask : undefined}
                onUpdateShape={isDesktopJob ? handleUpdateSingleMask : undefined}
                onOpenPreview={handleOpenDpmPreview}
              />
            </div>
          )}

          {downloaderVisited && (
            <div hidden={project !== 'downloader'}>
              <NeighborImageDownloaderPanel
                currentDataset={fp.dataset}
                cvatConnection={cvatFrameSource?.connection ?? null}
                onOpenSettings={() => setProject('settings')}
                onOpenZipFileInApp={async (zipFile) => {
                  setCvatFrameSource(null);
                  await fp.loadUploadedFile(zipFile);
                  setImageViewVisited(true);
                  setProject('imageview');
                }}
              />
            </div>
          )}

          {overlapVisited && (
            <div hidden={project !== 'overlap'}>
              <OverlapAttributionPanel
                currentDataset={fp.dataset}
                cvatConnection={cvatFrameSource?.connection ?? null}
                onOpenInImageView={handleOpenOverlapItem}
              />
            </div>
          )}

          {project === 'imageview' || project === 'dpm' || project === 'overlap' || project === 'downloader' ? null : project === 'settings' ? (
            <SettingsPanel />
          ) : project === 'anpr' ? (
            <AnprProject locale={locale} dataset={fp.dataset} />
          ) : (
            fp.dataset && project === 'count' && (
              <div className="flex flex-col gap-3">
                <StatsGrid stats={detection.stats} />

                <ConfigPanel
                  frameRange={detection.frameRange}
                  frameRangeStart={detection.frameRangeStart}
                  frameRangeEnd={detection.frameRangeEnd}
                  onFrameRangeStartChange={(v) => detection.setFrameRangeStart(v)}
                  onFrameRangeEndChange={(v) => detection.setFrameRangeEnd(v)}
                  excludeLabels={excludeLabels}
                  onSaveExcludeLabels={saveExcludeLabels}
                  skipFrameFilterEnabled={skipFrameFilterEnabled}
                  onSkipFrameFilterEnabledChange={setSkipFrameFilterEnabled}
                  settings={detection.settings}
                  onSettingsChange={detection.setSettings}
                />

                <DuplicateList
                  dataset={fp.dataset}
                  duplicateGroups={detection.duplicateGroups}
                  filteredDuplicateGroups={issueFilteredGroups}
                  baseFilteredGroups={detection.baseFilteredGroups}
                  paginatedGroups={issuePaginatedGroups}
                  searchTerm={detection.searchTerm}
                  onSearchTermChange={(v) => detection.setSearchTerm(v)}
                  selectedLabels={detection.selectedLabels}
                  onLabelToggle={handleLabelToggle}
                  onSelectAllLabels={handleSelectAllLabels}
                  selectedGroupId={detection.selectedGroupId}
                  onSelectGroup={(id) => detection.setSelectedGroupId(id)}
                  selectedGroupIds={detection.selectedGroupIds}
                  onToggleGroup={(id) => detection.setSelectedGroupIds(ids => ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id])}
                  selectionByBoxId={detection.selectionByBoxId}
                  onBoxSelection={detection.setBoxSelection}
                  onDeleteSelected={() => handleDeleteGroups(detection.duplicateGroups.filter(group =>
                    detection.selectedGroupIds.includes(group.id) ||
                    group.boxes.some(box => detection.selectionByBoxId[box.id] === 'delete')
                  ))}
                  onDeleteGroup={(group) => handleDeleteGroups([group], 'list')}
                  canDelete={isDesktopJob}
                  currentPage={effectiveCurrentPage}
                  totalPages={Math.ceil(issueFilteredGroups.length / detection.itemsPerPage)}
                  onPageChange={(p) => detection.setCurrentPage(p)}
                  itemsPerPage={detection.itemsPerPage}
                  settings={detection.settings}
                  quickReviewGroup={detection.selectedGroup}
                  quickReviewFrameData={detection.selectedFrameData}
                  quickReviewImageSrc={frameImage.currentImageSrc}
                  quickReviewImageLoading={frameImage.imageLoading}
                  quickReviewImageError={frameImage.imageError}
                  quickReviewImageDimensions={frameImage.imageDimensions}
                  onOpenPreview={handleOpenDetailedReview}
                  issuesEnabled={issuesEnabled}
                  groupIssueMap={groupIssueMap}
                  issuesLoading={cvatIssues.loading}
                  issuesError={cvatIssues.error}
                  issueFilter={issueFilter}
                  onIssueFilterChange={handleIssueFilterChange}
                  issueCounts={issueCounts}
                  loadingCommentIds={cvatIssues.loadingCommentIds}
                  onRequestIssueComments={cvatIssues.ensureIssueComments}
                  onSelectGroupsWithoutIssue={handleSelectGroupsWithoutIssue}
                  onReloadIssues={cvatIssues.reloadIssues}
                />
              </div>
            )
          )}
        </main>
      </div>

      {/* Desktop Destructive Confirmation Dialog */}
      {pendingViewerAction && (
        <UnsavedChangesDialog
          locale={locale}
          action={pendingViewerAction.action}
          count={pendingViewerAction.count}
          saving={savingBeforeAction}
          error={viewerActionError}
          onChoose={(choice) => void resolveViewerAction(choice)}
        />
      )}

      <ConfirmDialog
        confirmation={pendingDelete?.confirmation ?? null}
        locale={locale}
        isSubmitting={isDeletingShapes}
        onCancel={() => { if (!isDeletingShapes) setPendingDelete(null); }}
        onConfirm={() => void executeConfirmedDelete()}
      />

      {/* Google Drive Export Modal */}
      <DriveUploadModal
        isOpen={isDriveUploadOpen}
        payload={fp.dataset?.viewerPayload ?? null}
        onClose={() => setIsDriveUploadOpen(false)}
        onOpenSettings={() => {
          setIsDriveUploadOpen(false);
          setProject('settings');
        }}
      />

      {project !== 'imageview' && <Footer dataset={fp.dataset} totalDuplicates={detection.stats.totalDuplicates} />}
    </div>
  );
}

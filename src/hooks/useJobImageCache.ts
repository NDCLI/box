import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CVATDataset } from '../types';
import type { CvatFrameSource } from './useFrameImage';
import type { JobCacheProgress } from '../utils/cvatApi';
import { cvatSessionRequest } from '../imageview/sources';

export function useJobImageCache(dataset: CVATDataset | null, source: CvatFrameSource | null) {
  const [progress, setProgress] = useState<JobCacheProgress | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const latestRef = useRef({ dataset, source });
  latestRef.current = { dataset, source };
  const sessionIdRef = useRef<string | undefined>(undefined);

  const sessionKey = useMemo(
    () =>
      source?.connection.mode === 'electron' && dataset?.viewerPayload
        ? JSON.stringify([
            source.connection.serverUrl,
            source.taskId,
            source.jobId,
            cvatSessionRequest(
              source.connection as Extract<typeof source.connection, { mode: 'electron' }>,
              source.taskId,
              source.jobId,
              dataset.viewerPayload,
            ).revision,
          ])
        : '',
    [source, dataset?.viewerPayload],
  );

  const retry = useCallback(() => {
    setReloadNonce(n => n + 1);
  }, []);

  useEffect(() => {
    setProgress(null);
    sessionIdRef.current = undefined;
    const desktop = window.cvatDesktop;
    const { dataset: activeDataset, source: activeSource } = latestRef.current;
    if (!sessionKey || activeSource?.connection.mode !== 'electron' || !activeDataset?.viewerPayload || !desktop?.viewerOpen || !desktop.viewerPreload || !desktop.viewerPreloadStatus) return;
    let disposed = false;
    let sessionId: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reportError = (error: unknown) => {
      if (!disposed) setProgress(current => ({ state: 'error', total: current?.total || 0, completed: current?.completed || 0,
        failed: Math.max(1, current?.failed || 0), message: error instanceof Error ? error.message : String(error) }));
    };
    const updateIfChanged = (next: JobCacheProgress) => {
      setProgress((prev) => {
        if (
          prev &&
          prev.state === next.state &&
          prev.completed === next.completed &&
          prev.total === next.total &&
          prev.failed === next.failed &&
          prev.message === next.message
        ) {
          return prev;
        }
        return next;
      });
    };
    const poll = async () => {
      try {
        const next = await desktop.viewerPreloadStatus!(sessionId!);
        if (disposed) return;
        updateIfChanged(next);
        if (next.state === 'running') timer = setTimeout(() => void poll(), 2000);
      } catch (error) { reportError(error); }
    };
    void (async () => {
      const request = cvatSessionRequest(activeSource.connection as Extract<typeof activeSource.connection, { mode: 'electron' }>, activeSource.taskId, activeSource.jobId, activeDataset.viewerPayload!);
      const result = await desktop.viewerOpen!(request);
      sessionId = result.sessionId;
      sessionIdRef.current = sessionId;
      if (disposed) { await desktop.viewerClose?.(sessionId); return; }
      const initial = await desktop.viewerPreload!(sessionId, reloadNonce > 0 ? { restart: true } : undefined);
      if (disposed) return;
      updateIfChanged(initial);
      await poll();
    })().catch(reportError);
    return () => {
      disposed = true;
      sessionIdRef.current = undefined;
      clearTimeout(timer);
      if (sessionId) void desktop.viewerClose?.(sessionId).catch(() => {});
    };
  }, [sessionKey, reloadNonce]);
  return { progress, retry };
}

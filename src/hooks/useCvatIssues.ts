import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CvatFrameSource } from './useFrameImage';
import type { CvatIssue, CvatIssueComment } from '../types';
import { listCvatIssueComments, listCvatIssues } from '../utils/cvatApi';
import { groupIssuesByFrame } from '../utils/issueMatching';

export interface UseCvatIssuesResult {
  issues: CvatIssue[];
  issuesByFrame: Map<string, CvatIssue[]>;
  loading: boolean;
  error: string | null;
  loaded: boolean;
  loadingCommentIds: Set<number>;
  ensureIssueComments: (issueIds: number[]) => void;
  reloadIssues: () => void;
}

export function useCvatIssues(cvatFrameSource: CvatFrameSource | null): UseCvatIssuesResult {
  const [issues, setIssues] = useState<CvatIssue[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [commentsByIssueId, setCommentsByIssueId] = useState<Map<number, CvatIssueComment[]>>(() => new Map());
  const [loadingCommentIds, setLoadingCommentIds] = useState<Set<number>>(() => new Set());

  const requestIdRef = useRef(0);
  const fetchedCommentIdsRef = useRef<Set<number>>(new Set());
  const inFlightCommentIdsRef = useRef<Set<number>>(new Set());

  const connection = cvatFrameSource?.connection;
  const taskId = cvatFrameSource?.taskId;
  const jobId = cvatFrameSource?.jobId;

  useEffect(() => {
    const reqId = ++requestIdRef.current;
    fetchedCommentIdsRef.current.clear();
    inFlightCommentIdsRef.current.clear();
    setCommentsByIssueId(new Map());
    setLoadingCommentIds(new Set());

    if (!connection || !taskId) {
      setIssues([]);
      setLoading(false);
      setError(null);
      setLoaded(false);
      return;
    }

    setLoading(true);
    setError(null);

    void listCvatIssues(connection, taskId, jobId)
      .then((result) => {
        if (requestIdRef.current !== reqId) return;
        setIssues(result);
        setLoaded(true);
        setError(null);
      })
      .catch((err) => {
        if (requestIdRef.current !== reqId) return;
        setIssues([]);
        setLoaded(true);
        setError(err instanceof Error ? err.message : 'Không tải được danh sách issue từ CVAT.');
      })
      .finally(() => {
        if (requestIdRef.current === reqId) {
          setLoading(false);
        }
      });
  }, [connection, taskId, jobId, reloadNonce]);

  const hydratedIssues = useMemo(() => {
    if (commentsByIssueId.size === 0) return issues;
    return issues.map((issue) => {
      const fetched = commentsByIssueId.get(issue.id);
      if (!fetched) return issue;
      return {
        ...issue,
        comments: fetched,
        commentCount: fetched.length,
        commentsLoaded: true,
      };
    });
  }, [issues, commentsByIssueId]);

  const issuesByFrame = useMemo(() => groupIssuesByFrame(hydratedIssues), [hydratedIssues]);

  const ensureIssueComments = useCallback((issueIds: number[]) => {
    if (!connection || issueIds.length === 0) return;
    const reqId = requestIdRef.current;
    const toFetch = issueIds.filter((id) => {
      if (fetchedCommentIdsRef.current.has(id) || inFlightCommentIdsRef.current.has(id)) return false;
      const issue = issues.find((item) => item.id === id);
      if (!issue || issue.commentsLoaded) return false;
      return true;
    });
    if (toFetch.length === 0) return;

    toFetch.forEach((id) => inFlightCommentIdsRef.current.add(id));
    setLoadingCommentIds((prev) => {
      const next = new Set(prev);
      toFetch.forEach((id) => next.add(id));
      return next;
    });

    for (const issueId of toFetch) {
      void listCvatIssueComments(connection, issueId)
        .then((comments) => {
          if (requestIdRef.current !== reqId) return;
          fetchedCommentIdsRef.current.add(issueId);
          setCommentsByIssueId((prev) => {
            const next = new Map(prev);
            next.set(issueId, comments);
            return next;
          });
        })
        .catch(() => {
          if (requestIdRef.current !== reqId) return;
          fetchedCommentIdsRef.current.add(issueId);
          setCommentsByIssueId((prev) => {
            const next = new Map(prev);
            next.set(issueId, []);
            return next;
          });
        })
        .finally(() => {
          inFlightCommentIdsRef.current.delete(issueId);
          if (requestIdRef.current === reqId) {
            setLoadingCommentIds((prev) => {
              if (!prev.has(issueId)) return prev;
              const next = new Set(prev);
              next.delete(issueId);
              return next;
            });
          }
        });
    }
  }, [connection, issues]);

  const reloadIssues = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  return {
    issues: hydratedIssues,
    issuesByFrame,
    loading,
    error,
    loaded,
    loadingCommentIds,
    ensureIssueComments,
    reloadIssues,
  };
}

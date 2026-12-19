import { useEffect, useRef, useState, type RefObject } from 'react';
import { Loader2 } from 'lucide-react';
import type { ViewerFocusTarget, ViewerHandle, ViewerSource } from '../imageview/types';
import type { ViewerPayload } from '../imageview/metadata';
import { translate, useLocale } from '../i18n/LocaleProvider';

type ViewerRef = RefObject<ViewerHandle | undefined>;

function Viewer({ source, viewerPayload, viewerRef, focusTarget, onFocusHandled, issuesByFrame }: {
  source: ViewerSource;
  viewerPayload?: ViewerPayload;
  viewerRef: ViewerRef;
  focusTarget?: ViewerFocusTarget | null;
  onFocusHandled?: () => void;
  issuesByFrame?: Map<string, unknown[]>;
}) {
  const { locale } = useLocale();
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const host = useRef<HTMLDivElement>(null);
  const latestPayloadRef = useRef<ViewerPayload | undefined>(viewerPayload);
  latestPayloadRef.current = viewerPayload;
  const appliedPayloadRef = useRef<ViewerPayload | undefined>(viewerPayload);
  const latestFocusRef = useRef<ViewerFocusTarget | null | undefined>(focusTarget);
  latestFocusRef.current = focusTarget;
  const onFocusHandledRef = useRef(onFocusHandled);
  onFocusHandledRef.current = onFocusHandled;
  const latestIssuesRef = useRef(issuesByFrame);
  latestIssuesRef.current = issuesByFrame;
  const [error, setError] = useState('');

  useEffect(() => {
    let disposed = false;
    let viewer: ViewerHandle | undefined;
    appliedPayloadRef.current = latestPayloadRef.current;
    void import('../imageview/solid/entry.jsx')
      .then(({ mountViewer }) => {
        if (disposed || !host.current) return;
        const currentLocale = localeRef.current;
        viewer = mountViewer(
          host.current,
          source,
          currentLocale === 'vi' ? undefined : (text: string) => translate(text, currentLocale),
        );
        viewerRef.current = viewer;
        const latest = latestPayloadRef.current;
        if (latest && latest !== appliedPayloadRef.current && source.updatePayload && viewer.updateAnnotations) {
          appliedPayloadRef.current = latest;
          const nextAnnotations = source.updatePayload(latest);
          if (nextAnnotations) viewer.updateAnnotations(nextAnnotations);
        }
        const pendingFocus = latestFocusRef.current;
        if (pendingFocus && viewer.focusTarget) {
          viewer.focusTarget(pendingFocus);
          onFocusHandledRef.current?.();
        }
        if (latestIssuesRef.current) {
          (viewer as ViewerHandle & { setIssues?: (m: Map<string, unknown[]>) => void }).setIssues?.(latestIssuesRef.current);
        }
      })
      .catch((err) => setError(err.message));
    return () => {
      disposed = true;
      viewerRef.current = undefined;
      viewer?.dispose();
    };
  }, [source]);

  useEffect(() => {
    if (!focusTarget || !viewerRef.current?.focusTarget) return;
    viewerRef.current.focusTarget(focusTarget);
    onFocusHandledRef.current?.();
  }, [focusTarget, viewerRef]);

  useEffect(() => {
    viewerRef.current?.setTranslate?.(
      locale === 'vi' ? undefined : (text: string) => translate(text, locale),
    );
  }, [locale]);

  useEffect(() => {
    (viewerRef.current as (ViewerHandle & { setIssues?: (m?: Map<string, unknown[]>) => void }) | undefined)?.setIssues?.(issuesByFrame);
  }, [issuesByFrame, viewerRef]);

  useEffect(() => {
    if (!viewerPayload || viewerPayload === appliedPayloadRef.current) return;
    appliedPayloadRef.current = viewerPayload;
    if (source.updatePayload && viewerRef.current?.updateAnnotations) {
      const nextAnnotations = source.updatePayload(viewerPayload);
      if (nextAnnotations) {
        viewerRef.current.updateAnnotations(nextAnnotations);
      }
    }
  }, [source, viewerPayload]);

  return (
    <>
      {error && (
        <p
          role="alert"
          className="mb-2 rounded-lg border border-[var(--status-danger-border)] bg-[var(--status-danger-subtle)] px-3 py-2 text-xs text-[var(--status-danger-text)]"
        >
          {error}
        </p>
      )}
      <div ref={host} className="imageview-host" data-testid="imageview-host" />
    </>
  );
}

export default function ImageViewProject({
  createSource,
  viewerPayload,
  viewerRef,
  focusTarget,
  onFocusHandled,
  issuesByFrame,
}: {
  createSource: () => Promise<ViewerSource>;
  viewerPayload?: ViewerPayload;
  viewerRef: ViewerRef;
  focusTarget?: ViewerFocusTarget | null;
  onFocusHandled?: () => void;
  issuesByFrame?: Map<string, unknown[]>;
}) {
  const { locale } = useLocale();
  const [source, setSource] = useState<ViewerSource | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let disposed = false;
    let current: ViewerSource | undefined;
    setSource(null);
    setError('');
    void createSource()
      .then((next) => {
        if (disposed) { next.dispose(); return; }
        current = next;
        if (!next.images.length) {
          setError(locale === 'vi' ? 'Nguồn dữ liệu không có ảnh.' : 'No images in this data source.');
          return;
        }
        setSource(next);
      })
      .catch((err) => {
        if (!disposed) setError(err instanceof Error ? err.message : String(err));
      });
    return () => { disposed = true; current?.dispose(); };
  }, [createSource]);

  return (
    <section className="imageview-project" aria-label="ImageView">
      {error && (
        <p
          role="alert"
          className="mb-2 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-subtle)] px-3 py-2 text-xs font-medium text-[var(--status-warning-text)]"
        >
          {error}
        </p>
      )}
      {source?.warning && (
        <p className="mb-2 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-subtle)] px-3 py-1.5 text-xs text-[var(--status-warning-text)]">
          {source.warning}
        </p>
      )}
      {source ? (
        <Viewer
          source={source}
          viewerPayload={viewerPayload}
          viewerRef={viewerRef}
          focusTarget={focusTarget}
          onFocusHandled={onFocusHandled}
          issuesByFrame={issuesByFrame}
        />
      ) : (
        !error && (
          <div
            role="status"
            className="dt-panel flex flex-1 items-center justify-center gap-2 text-xs text-[var(--text-secondary)]"
          >
            <Loader2 className="h-4 w-4 animate-spin text-[var(--accent-primary)]" />
            <span>
              {locale === 'vi' ? 'Đang chuẩn bị ảnh từ nguồn dữ liệu chung…' : 'Preparing images from the shared data source…'}
            </span>
          </div>
        )
      )}
    </section>
  );
}

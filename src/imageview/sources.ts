import {
  createCvatJobShapes,
  deleteCvatJobShapes,
  listCvatJobs,
  loadCvatViewerPayload,
  updateCvatJobShapes,
  type CvatConnection,
  type CvatCreateShapeInput,
  type CvatShape,
  type CvatUpdateShapeInput,
} from '../utils/cvatApi';
import { mapViewerPayload, sortByImageName, type ViewerPayload } from './metadata';
import { buildCvatMaskPoints } from '../utils/maskRle';
import type { CVATBox, CVATDataset } from '../types';
import { createImageQueue } from './queue';
import type {
  ViewerSource,
  ViewerImage,
  ViewerAnnotation,
  ViewerBox,
  ViewerJobRange,
  CreateBoxRequest,
  CreateBoxResult,
  UpdateBoxRequest,
  UpdateBoxResult,
  UpdateBoxesRequest,
  UpdateBoxesResult,
  RestoreBoxesRequest,
  RestoreBoxesResult,
  DeleteBoxesRequest,
  DeleteBoxesResult,
} from './types';

declare module './types' {
  interface ViewerSource {
    getImageUrl?: (key: string, options: { signal: AbortSignal; priority: boolean }) => string;
    setLockedJobRange?: (range: { startFrame: number; stopFrame: number } | null, anchorFrame?: number) => void;
  }
}
import { openZip } from './solid/lib/zip-loader.js';
import { parseAnnotations } from './solid/lib/annotations.js';

function resume(source: ViewerSource, id: string): ViewerSource {
  const storageKey = `imageview-position:${id}`;
  try {
    const key = localStorage.getItem(storageKey);
    source.initialIndex = Math.max(0, source.images.findIndex(image => image.key === key));
  } catch { /* Storage is optional. */ }
  let pendingKey: string | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const flushSavedIndex = () => {
    if (saveTimer !== undefined) {
      clearTimeout(saveTimer);
      saveTimer = undefined;
    }
    if (pendingKey !== null) {
      const keyToSave = pendingKey;
      pendingKey = null;
      try { localStorage.setItem(storageKey, keyToSave); } catch { /* Storage is optional. */ }
    }
  };
  source.onIndexChange = index => {
    source.initialIndex = index;
    const key = source.images[index]?.key;
    if (!key) return;
    pendingKey = key;
    if (saveTimer !== undefined) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSavedIndex, 300);
  };
  const originalDispose = source.dispose;
  source.dispose = () => {
    flushSavedIndex();
    originalDispose();
  };
  return source;
}

export async function createZipSource(file: File, dataset?: CVATDataset): Promise<ViewerSource> {
  const zip = await openZip(file);
  try {
    const parsed = (zip.annotationsText ? parseAnnotations(zip.annotationsText) : { labels: {}, images: {}, jobId: '' }) as {
      labels: Record<string, string>; images: Record<string, ViewerAnnotation>; jobId?: string;
    };
    const images = sortByImageName<ViewerImage>((zip.paths as string[]).filter(name => /\.(png|jpe?g|gif|webp|bmp)$/i.test(name)).map(name => {
      const annotation = parsed.images[name] ?? parsed.images[name.split('/').pop()!];
      return { id: name, key: name, name, frameId: annotation?.id != null ? Number(annotation.id) : undefined,
        width: annotation?.width || 0, height: annotation?.height || 0 };
    }));
    if (dataset) {
      const shared: Record<string, ViewerAnnotation> = Object.create(null);
      for (const image of images) {
        const matches = dataset.frames.filter(frame => image.name === frame.name || image.name.endsWith(`/${frame.name}`));
        const frame = matches.length === 1 ? matches[0] : undefined;
        if (!frame) continue;
        image.frameId = Number(frame.id);
        image.width = frame.width; image.height = frame.height;
        shared[image.key] = { id: frame.id, width: frame.width, height: frame.height, boxes: frame.boxes.filter(box => !box.outside && box.serverPayload?.type !== 'mask') };
      }
      parsed.images = shared;
      parsed.labels = dataset.labelColors || parsed.labels;
    }
    const queue = createImageQueue(1);
    return resume({ title: file.name, images, annotations: { ...parsed, jobId: parsed.jobId ? Number(parsed.jobId) : undefined },
      getImage: (key, options) => queue.run(async () => {
        const blob = await zip.getBlob(key, { priority: options.priority });
        options.signal.throwIfAborted();
        return blob;
      }, options.priority, options.signal), dispose: () => zip.terminate() }, `zip:${file.name}:${file.size}:${file.lastModified}`);
  } catch (error) { zip.terminate(); throw error; }
}

export function cvatSessionRequest(connection: Extract<CvatConnection, { mode: 'electron' }>, taskId: number, jobId: number | undefined, payload: ViewerPayload) {
  const mapped = mapViewerPayload(payload);
  // Annotation edits do not invalidate image bytes.
  // Use task-level metadata (not job-sliced images) so Job and Task sessions share the exact same disk cache keys.
  const meta = payload.meta;
  const framesMeta = Array.isArray(meta.frames) ? meta.frames : [];
  const first = framesMeta[0];
  const last = framesMeta[framesMeta.length - 1];
  const revision = JSON.stringify([
    'images-v3',
    meta.size ?? framesMeta.length,
    meta.start_frame ?? 0,
    meta.stop_frame ?? 0,
    framesMeta.length,
    first ? [first.name, first.width, first.height] : null,
    last ? [last.name, last.width, last.height] : null,
  ]);
  return {
    serverUrl: connection.serverUrl,
    token: connection.token,
    taskId,
    taskName: payload.task?.name || '',
    jobId,
    revision,
    frames: mapped.images.map(image => image.frameId!),
  };
}

function shapeToViewerBox(shape: CvatShape, labelName: string): ViewerBox {
  const isMask = shape.type === 'mask' && Array.isArray(shape.points) && shape.points.length >= 5;
  const [xtl = 0, ytl = 0, right = 0, bottom = 0] = isMask ? shape.points.slice(-4) : (shape.points ?? []);
  const xbr = isMask ? right + 1 : right;
  const ybr = isMask ? bottom + 1 : bottom;
  const id = Number.isInteger(shape.id) ? shape.id : undefined;
  return {
    serverShapeId: id,
    shapeType: isMask ? 'mask' : 'rectangle',
    maskRle: isMask ? shape.points.slice(0, -4) : undefined,
    label: labelName,
    labelId: shape.label_id,
    xtl,
    ytl,
    xbr,
    ybr,
    occluded: shape.occluded,
    zOrder: shape.z_order,
    group: shape.group,
    source: shape.source,
    serverAttributes: shape.attributes ? [...shape.attributes] : undefined,
    serverPayload: id !== undefined
      ? {
          ...shape,
          id,
          attributes: shape.attributes ? [...shape.attributes] : undefined,
        }
      : undefined,
  };
}

function buildShapeTypeAndPoints(input: {
  shapeType?: string;
  maskRle?: number[];
  xtl: number;
  ytl: number;
  xbr: number;
  ybr: number;
}): { type: string; points: number[] } {
  if (input.shapeType === 'mask' && Array.isArray(input.maskRle) && input.maskRle.length > 0) {
    return {
      type: 'mask',
      points: buildCvatMaskPoints({
        xtl: input.xtl,
        ytl: input.ytl,
        xbr: input.xbr,
        ybr: input.ybr,
        maskRle: input.maskRle,
      }),
    };
  }
  return {
    type: 'rectangle',
    points: [input.xtl, input.ytl, input.xbr, input.ybr],
  };
}

function viewerBoxToCvatBox(box: ViewerBox, index = 0): CVATBox {
  return {
    id: String(box.serverShapeId ?? `viewer-${index}`),
    label: box.label,
    shapeType: box.shapeType ?? 'rectangle',
    maskRle: box.maskRle,
    labelId: box.labelId,
    serverShapeId: box.serverShapeId,
    annotationKind: 'shape',
    serverPayload: box.serverPayload,
    xtl: box.xtl,
    ytl: box.ytl,
    xbr: box.xbr,
    ybr: box.ybr,
    occluded: Boolean(box.occluded),
    z_order: box.zOrder,
    group_id: box.group,
    source: box.source,
    attributes: [],
    originalIndex: index,
    globalIndex: index + 1,
  };
}

export async function createCvatSource(
  connection: CvatConnection,
  taskId: number,
  jobId?: number,
  sharedPayload?: ViewerPayload,
  onAnnotationsChanged?: (payload: ViewerPayload) => void,
): Promise<ViewerSource> {
  if (connection.mode !== 'electron' || !window.cvatDesktop?.viewerOpen || !window.cvatDesktop.viewerFrame) {
    throw new Error('Hãy mở bản desktop CVAT Tools có ImageView.');
  }
  const payload = sharedPayload ?? await loadCvatViewerPayload(connection, taskId, jobId);
  const mapped = mapViewerPayload(payload);
  const rawJobs = !jobId ? await listCvatJobs(connection, taskId).catch(() => []) : [];
  const jobs: ViewerJobRange[] | undefined = !jobId
    ? rawJobs
        .filter(job => Number.isInteger(job.start_frame) && Number.isInteger(job.stop_frame))
        .map(job => ({
          id: job.id,
          startFrame: job.start_frame!,
          stopFrame: job.stop_frame!,
          assignee: job.assignee?.username || undefined,
        }))
        .sort((a, b) => a.startFrame - b.startFrame || a.id - b.id)
    : undefined;
  const desktop = window.cvatDesktop;
  const { sessionId } = await desktop.viewerOpen!(cvatSessionRequest(connection, taskId, jobId, payload));
  const queue = createImageQueue();
  const liveRequests = new Map<string, AbortController>();
  let disposed = false;
  const labelIdByName = new Map(mapped.labelOptions.map(label => [label.name, label.id]));
  const copyBoxToFrames = async ({ box, targetImages }: { box: ViewerBox; targetImages: ViewerImage[] }) => {
    const labelId = box.labelId ?? labelIdByName.get(box.label);
    if (!Number.isInteger(labelId)) {
      throw new Error(`Không tìm thấy Label ID cho nhãn "${box.label}".`);
    }
    const validTargets = targetImages.filter(img => Number.isInteger(img.frameId) && img.frameId! >= 0);
    if (validTargets.length === 0) {
      return { createdCount: 0, createdBoxesByKey: {} };
    }
    const shapeGeom = buildShapeTypeAndPoints(box);
    const shapes: CvatCreateShapeInput[] = validTargets.map(target => ({
      label_id: labelId!,
      frame: target.frameId!,
      type: shapeGeom.type,
      points: [...shapeGeom.points],
      occluded: box.occluded ?? false,
      z_order: box.zOrder ?? 0,
      group: box.group ?? 0,
      source: box.source ?? 'manual',
      attributes: box.serverAttributes ?? [],
    }));
    const created = await createCvatJobShapes(connection, taskId, jobId, shapes);
    payload.annotations.shapes = [...(payload.annotations.shapes ?? []), ...created];
    const createdBoxesByKey: Record<string, ViewerBox> = {};
    validTargets.forEach((target, index) => {
      const createdShape = created[index];
      createdBoxesByKey[target.key] = createdShape
        ? shapeToViewerBox(createdShape, box.label)
        : { ...box, labelId: labelId! };
    });
    onAnnotationsChanged?.(payload);
    return { createdCount: created.length, createdBoxesByKey };
  };

  const createBox = async ({ targetImage, label, labelId, shapeType, maskRle, xtl, ytl, xbr, ybr }: CreateBoxRequest): Promise<CreateBoxResult> => {
    if (!Number.isInteger(targetImage.frameId) || targetImage.frameId! < 0) {
      throw new Error('Frame hiện tại không có Frame ID CVAT hợp lệ.');
    }
    if (!Number.isInteger(labelId)) {
      throw new Error(`Không tìm thấy Label ID cho nhãn "${label}".`);
    }
    if (![xtl, ytl, xbr, ybr].every(Number.isFinite) || xbr <= xtl || ybr <= ytl) {
      throw new Error('Tọa độ box vừa vẽ không hợp lệ.');
    }
    const shapeGeom = buildShapeTypeAndPoints({ shapeType, maskRle, xtl, ytl, xbr, ybr });
    const shapes: CvatCreateShapeInput[] = [{
      label_id: labelId,
      frame: targetImage.frameId!,
      type: shapeGeom.type,
      points: shapeGeom.points,
      occluded: false,
      z_order: 0,
      group: 0,
      source: 'manual',
      attributes: [],
    }];
    const created = await createCvatJobShapes(connection, taskId, jobId, shapes);
    payload.annotations.shapes = [...(payload.annotations.shapes ?? []), ...created];
    onAnnotationsChanged?.(payload);
    return { box: shapeToViewerBox(created[0], label) };
  };

  const updateBox = async ({ image, box, label, labelId, shapeType, maskRle, xtl, ytl, xbr, ybr }: UpdateBoxRequest): Promise<UpdateBoxResult> => {
    if (!Number.isInteger(image.frameId) || image.frameId! < 0) {
      throw new Error(`Frame "${image.name}" không có Frame ID CVAT hợp lệ.`);
    }
    const shapeId = box.serverShapeId ?? box.serverPayload?.id;
    if (!Number.isInteger(shapeId) || shapeId! < 1) {
      throw new Error('Box chưa có Shape ID CVAT hợp lệ để cập nhật.');
    }
    const nextLabel = label ?? box.label;
    const nextLabelId =
      labelId ??
      (label && label !== box.label ? labelIdByName.get(nextLabel) : undefined) ??
      box.labelId ??
      box.serverPayload?.label_id ??
      labelIdByName.get(nextLabel);
    if (!Number.isInteger(nextLabelId)) {
      throw new Error(`Không tìm thấy Label ID cho nhãn "${nextLabel}".`);
    }
    if (![xtl, ytl, xbr, ybr].every(Number.isFinite) || xbr <= xtl || ybr <= ytl) {
      throw new Error('Tọa độ box cập nhật không hợp lệ.');
    }
    const shapeGeom = buildShapeTypeAndPoints({
      shapeType: shapeType ?? box.shapeType,
      maskRle: maskRle ?? box.maskRle,
      xtl,
      ytl,
      xbr,
      ybr,
    });
    const shapeInput: CvatUpdateShapeInput = {
      id: shapeId!,
      label_id: nextLabelId!,
      frame: image.frameId!,
      type: shapeGeom.type,
      points: shapeGeom.points,
      occluded: box.occluded ?? box.serverPayload?.occluded ?? false,
      z_order: box.zOrder ?? box.serverPayload?.z_order ?? 0,
      group: box.group ?? box.serverPayload?.group ?? 0,
      source: box.source ?? box.serverPayload?.source ?? 'manual',
      attributes: box.serverAttributes ?? box.serverPayload?.attributes ?? [],
    };
    const updated = await updateCvatJobShapes(connection, taskId, jobId, [shapeInput]);
    const updatedShape = updated[0];
    payload.annotations.shapes = (payload.annotations.shapes ?? []).map(shape =>
      shape.id === shapeId ? updatedShape : shape,
    );
    onAnnotationsChanged?.(payload);
    return { box: shapeToViewerBox(updatedShape, nextLabel) };
  };

  const updateBoxes = async ({ items }: UpdateBoxesRequest): Promise<UpdateBoxesResult> => {
    if (items.length === 0) return { updated: [] };
    const resolvedLabels: string[] = [];
    const shapeInputs: CvatUpdateShapeInput[] = items.map(({ image, box, label, labelId, shapeType, maskRle, xtl, ytl, xbr, ybr }) => {
      if (!Number.isInteger(image.frameId) || image.frameId! < 0) {
        throw new Error(`Frame "${image.name}" không có Frame ID CVAT hợp lệ.`);
      }
      const shapeId = box.serverShapeId ?? box.serverPayload?.id;
      if (!Number.isInteger(shapeId) || shapeId! < 1) {
        throw new Error('Box chưa có Shape ID CVAT hợp lệ để cập nhật.');
      }
      const nextLabel = label ?? box.label;
      const nextLabelId =
        labelId ??
        (label && label !== box.label ? labelIdByName.get(nextLabel) : undefined) ??
        box.labelId ??
        box.serverPayload?.label_id ??
        labelIdByName.get(nextLabel);
      if (!Number.isInteger(nextLabelId)) {
        throw new Error(`Không tìm thấy Label ID cho nhãn "${nextLabel}".`);
      }
      if (![xtl, ytl, xbr, ybr].every(Number.isFinite) || xbr <= xtl || ybr <= ytl) {
        throw new Error('Tọa độ box cập nhật không hợp lệ.');
      }
      resolvedLabels.push(nextLabel);
      const shapeGeom = buildShapeTypeAndPoints({
        shapeType: shapeType ?? box.shapeType,
        maskRle: maskRle ?? box.maskRle,
        xtl,
        ytl,
        xbr,
        ybr,
      });
      return {
        id: shapeId!,
        label_id: nextLabelId!,
        frame: image.frameId!,
        type: shapeGeom.type,
        points: shapeGeom.points,
        occluded: box.occluded ?? box.serverPayload?.occluded ?? false,
        z_order: box.zOrder ?? box.serverPayload?.z_order ?? 0,
        group: box.group ?? box.serverPayload?.group ?? 0,
        source: box.source ?? box.serverPayload?.source ?? 'manual',
        attributes: box.serverAttributes ?? box.serverPayload?.attributes ?? [],
      };
    });
    const updatedShapes = await updateCvatJobShapes(connection, taskId, jobId, shapeInputs);
    const updatedById = new Map<number, CvatShape>();
    for (const shape of updatedShapes) {
      if (Number.isInteger(shape.id)) {
        updatedById.set(shape.id!, shape);
      }
    }
    payload.annotations.shapes = (payload.annotations.shapes ?? []).map(shape =>
      Number.isInteger(shape.id) && updatedById.has(shape.id!) ? updatedById.get(shape.id!)! : shape,
    );
    onAnnotationsChanged?.(payload);
    return {
      updated: items.map((item, idx) => {
        const shape = updatedShapes[idx];
        const nextLabel = resolvedLabels[idx];
        return {
          key: item.image.key,
          box: shape ? shapeToViewerBox(shape, nextLabel) : { ...item.box, label: nextLabel, xtl: item.xtl, ytl: item.ytl, xbr: item.xbr, ybr: item.ybr },
        };
      }),
    };
  };

  const restoreBoxes = async ({ items }: RestoreBoxesRequest): Promise<RestoreBoxesResult> => {
    if (items.length === 0) return { restored: [] };
    const shapes: CvatCreateShapeInput[] = items.map(({ image, box }) => {
      if (!Number.isInteger(image.frameId) || image.frameId! < 0) {
        throw new Error(`Frame "${image.name}" không có Frame ID CVAT hợp lệ.`);
      }
      const labelId = box.labelId ?? box.serverPayload?.label_id ?? labelIdByName.get(box.label);
      if (!Number.isInteger(labelId)) {
        throw new Error(`Không tìm thấy Label ID cho nhãn "${box.label}".`);
      }
      const shapeGeom = buildShapeTypeAndPoints(box);
      return {
        label_id: labelId!,
        frame: image.frameId!,
        type: shapeGeom.type,
        points: shapeGeom.points,
        occluded: box.occluded ?? box.serverPayload?.occluded ?? false,
        z_order: box.zOrder ?? box.serverPayload?.z_order ?? 0,
        group: box.group ?? box.serverPayload?.group ?? 0,
        source: box.source ?? box.serverPayload?.source ?? 'manual',
        attributes: box.serverAttributes ?? box.serverPayload?.attributes ?? [],
      };
    });
    const created = await createCvatJobShapes(connection, taskId, jobId, shapes);
    payload.annotations.shapes = [...(payload.annotations.shapes ?? []), ...created];
    onAnnotationsChanged?.(payload);
    return {
      restored: items.map((item, index) => ({
        key: item.image.key,
        box: shapeToViewerBox(created[index], item.box.label),
      })),
    };
  };

  const deleteBoxes = async ({ items, keepBoxes }: DeleteBoxesRequest): Promise<DeleteBoxesResult> => {
    if (items.length === 0) return { deletedShapeIds: [], backupPath: '' };
    const deleteCvatBoxes = items.map(({ box }, index) => viewerBoxToCvatBox(box, index));
    const deleteIds = new Set(
      deleteCvatBoxes.map(b => b.serverShapeId).filter((id): id is number => Number.isInteger(id)),
    );
    const keepCvatBoxes = [...new Map(
      keepBoxes
        .filter(b => Number.isInteger(b.serverShapeId) && b.serverPayload && !deleteIds.has(b.serverShapeId!))
        .map((b, index) => [b.serverShapeId!, viewerBoxToCvatBox(b, index)]),
    ).values()];
    const result = await deleteCvatJobShapes(connection, taskId, jobId, deleteCvatBoxes, keepCvatBoxes, {
      skipVerification: true,
    });
    const removedSet = new Set(result.deletedShapeIds);
    payload.annotations.shapes = (payload.annotations.shapes ?? []).filter(
      shape => !Number.isInteger(shape.id) || !removedSet.has(shape.id!),
    );
    onAnnotationsChanged?.(payload);
    return { deletedShapeIds: result.deletedShapeIds, backupPath: result.backupPath };
  };

  return resume({ ...mapped, title: `${payload.task.name}${jobId ? ` — Job #${jobId}` : ` — Task #${taskId}`}`,
    ...(jobs && jobs.length > 0 ? { jobs } : {}),
    copyBoxToFrames,
    createBox,
    updateBox,
    updateBoxes,
    restoreBoxes,
    deleteBoxes,
    preloadFrames: async (frames?: number[]) => {
      if (disposed) return;
      await desktop.viewerPreload?.(sessionId, frames ? { frames } : undefined);
    },
    setLockedJobRange: (range: { startFrame: number; stopFrame: number } | null, anchorFrame?: number) => {
      if (disposed) return;
      void desktop.viewerPreload?.(sessionId, {
        ...(range ? { lockedJobRange: range } : { clearLockedJobRange: true }),
        ...(Number.isInteger(anchorFrame) && anchorFrame! >= 0 ? { anchorFrame } : {}),
        updatePriorityOnly: true,
      }).catch(() => {});
    },
    updatePayload: (nextPayload: ViewerPayload) => {
      if (nextPayload.annotations === payload.annotations) {
        return null;
      }
      payload.annotations = nextPayload.annotations;
      return mapViewerPayload(payload).annotations;
    },
    ...(desktop.viewerFrameUrl
      ? {
          getImageUrl: (key: string, options: { signal: AbortSignal; priority: boolean }) => {
            if (disposed) throw new DOMException('Session closed', 'AbortError');
            const requestId = crypto.randomUUID();
            const abort = () => {
              void desktop.viewerCancel?.({ sessionId, requestId }).catch(() => {});
            };
            options.signal.addEventListener('abort', abort, { once: true });
            if (options.signal.aborted) abort();
            return desktop.viewerFrameUrl!(sessionId, Number(key), options.priority, requestId);
          },
        }
      : {}),
    getImage: (key, options) => {
      if (disposed) return Promise.reject(new DOMException('Session closed', 'AbortError'));
      const requestId = crypto.randomUUID();
      const controller = new AbortController();
      const abort = () => { controller.abort(); void desktop.viewerCancel?.({ sessionId, requestId }).catch(() => {}); };
      options.signal.addEventListener('abort', abort, { once: true });
      if (options.signal.aborted) abort();
      liveRequests.set(requestId, controller);
      return queue.run(async () => {
        const result = await desktop.viewerFrame!({ sessionId, requestId, frameId: Number(key), priority: options.priority });
        controller.signal.throwIfAborted();
        return new Blob([result.data as Uint8Array<ArrayBuffer>], { type: result.contentType });
      }, options.priority, controller.signal).finally(() => {
        options.signal.removeEventListener('abort', abort);
        liveRequests.delete(requestId);
      });
    },
    dispose: () => {
      disposed = true;
      for (const controller of liveRequests.values()) controller.abort();
      liveRequests.clear();
      void desktop.viewerClose?.(sessionId).catch(() => {});
    },
  }, `cvat:${connection.serverUrl}:${taskId}:${jobId ?? 'task'}`);
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCvatSource, cvatSessionRequest } from './sources';
import { createCvatJobShapes, deleteCvatJobShapes, loadCvatViewerPayload, updateCvatJobShapes } from '../utils/cvatApi';
import type { ViewerPayload } from './metadata';
vi.mock('../utils/cvatApi', () => ({
  loadCvatViewerPayload: vi.fn(),
  listCvatJobs: vi.fn().mockResolvedValue([]),
  createCvatJobShapes: vi.fn(),
  updateCvatJobShapes: vi.fn(),
  deleteCvatJobShapes: vi.fn(),
}));
afterEach(() => { delete window.cvatDesktop; localStorage.clear(); vi.clearAllMocks(); });

describe('shared ImageView source', () => {
  it('keeps the image cache identity when only annotations change', () => {
    const payload: ViewerPayload = { task: { id: 10, name: 'Shared', updated_date: 'old', size: 1 },
      job: { id: 20, start_frame: 0, stop_frame: 0, updated_date: 'old' },
      meta: { frames: [{ name: 'a.jpg', width: 20, height: 20 }] }, labels: [], annotations: {} };
    const connection = { mode: 'electron' as const, serverUrl: 'http://cvat.test', token: 'test' };
    const original = cvatSessionRequest(connection, 10, 20, payload).revision;
    payload.task.updated_date = 'new'; payload.job!.updated_date = 'new';
    expect(cvatSessionRequest(connection, 10, 20, payload).revision).toBe(original);
    payload.meta.chunks_updated_date = 'images-updated';
    expect(cvatSessionRequest(connection, 10, 20, payload).revision).toBe(original);
  });
  it('uses Home metadata and annotations without fetching another snapshot per tab', async () => {
    const open = vi.fn().mockResolvedValue({ sessionId: 'test-session' });
    const close = vi.fn().mockResolvedValue(undefined);
    window.cvatDesktop = { viewerOpen: open, viewerClose: close, viewerFrame: vi.fn(),
      request: vi.fn(), getStoredToken: vi.fn(), saveToken: vi.fn(), hasDefaultToken: vi.fn() };
    const payload: ViewerPayload = { task: { id: 10, name: 'Shared', size: 2 },
      meta: { frames: [{ name: 'b.jpg', width: 20, height: 20 }, { name: 'a.jpg', width: 20, height: 20 }] },
      labels: [{ id: 3, name: 'car' }], annotations: { shapes: [{ frame: 1, type: 'rectangle', label_id: 3, points: [1, 2, 10, 12] }] } };
    const source = await createCvatSource({ mode: 'electron', serverUrl: 'http://cvat.test', token: 'test' }, 10, undefined, payload);
    expect(loadCvatViewerPayload).not.toHaveBeenCalled();
    expect(source.images.map(image => image.frameId)).toEqual([1, 0]);
    expect(source.annotations.images['1'].boxes[0].label).toBe('car');
    source.dispose();
    expect(close).toHaveBeenCalledWith('test-session');
  });

  it('creates, deletes, and restores boxes while syncing shared payload', async () => {
    const open = vi.fn().mockResolvedValue({ sessionId: 'edit-session' });
    const close = vi.fn().mockResolvedValue(undefined);
    window.cvatDesktop = { viewerOpen: open, viewerClose: close, viewerFrame: vi.fn(),
      request: vi.fn(), getStoredToken: vi.fn(), saveToken: vi.fn(), hasDefaultToken: vi.fn() };
    const initialShape = { id: 11, frame: 0, type: 'rectangle', label_id: 3, points: [1, 2, 10, 12] };
    const createdShape = { id: 12, frame: 0, type: 'rectangle', label_id: 3, points: [20, 30, 50, 60] };
    const restoredShape = { id: 13, frame: 0, type: 'rectangle', label_id: 3, points: [20, 30, 50, 60] };
    vi.mocked(createCvatJobShapes)
      .mockResolvedValueOnce([createdShape])
      .mockResolvedValueOnce([restoredShape]);
    vi.mocked(deleteCvatJobShapes).mockResolvedValueOnce({ backupPath: 'C:/b.json', deletedShapeIds: [12] });

    const onChanged = vi.fn();
    const payload: ViewerPayload = {
      task: { id: 10, name: 'Edit', size: 1 },
      meta: { frames: [{ name: 'a.jpg', width: 100, height: 100 }] },
      labels: [{ id: 3, name: 'car', color: '#00ff00' }],
      annotations: { shapes: [initialShape] },
    };

    const source = await createCvatSource(
      { mode: 'electron', serverUrl: 'http://cvat.test', token: 'test' },
      10,
      20,
      payload,
      onChanged,
    );

    const targetImage = source.images[0];
    const created = await source.createBox!({ targetImage, label: 'car', labelId: 3, xtl: 20, ytl: 30, xbr: 50, ybr: 60 });
    expect(created.box.serverShapeId).toBe(12);
    expect(payload.annotations.shapes).toHaveLength(2);
    expect(onChanged).toHaveBeenCalledTimes(1);

    const existingBox = source.annotations.images['0'].boxes[0];
    await source.deleteBoxes!({ items: [{ image: targetImage, box: created.box }], keepBoxes: [existingBox] });
    expect(deleteCvatJobShapes).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'electron' }),
      10,
      20,
      [expect.objectContaining({ serverShapeId: 12 })],
      [expect.objectContaining({ serverShapeId: 11 })],
      { skipVerification: true },
    );
    expect(payload.annotations.shapes).toHaveLength(1);

    const restored = await source.restoreBoxes!({ items: [{ image: targetImage, box: created.box }] });
    expect(restored.restored[0].box.serverShapeId).toBe(13);
    expect(payload.annotations.shapes).toHaveLength(2);

    const updatedShape = {
      id: 11,
      frame: 0,
      type: 'rectangle',
      label_id: 3,
      points: [5, 6, 80, 90],
      occluded: false,
      z_order: 0,
      group: 0,
      source: 'manual',
      attributes: [],
    };
    vi.mocked(updateCvatJobShapes).mockResolvedValueOnce([updatedShape]);
    const updated = await source.updateBox!({
      image: targetImage,
      box: existingBox,
      xtl: 5,
      ytl: 6,
      xbr: 80,
      ybr: 90,
    });
    expect(updateCvatJobShapes).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'electron' }),
      10,
      20,
      [expect.objectContaining({ id: 11, frame: 0, label_id: 3, type: 'rectangle', points: [5, 6, 80, 90] })],
    );
    expect(updated.box.xtl).toBe(5);
    expect(updated.box.xbr).toBe(80);
    expect(payload.annotations.shapes?.find(s => s.id === 11)?.points).toEqual([5, 6, 80, 90]);

    const relabeledShape = {
      ...updatedShape,
      label_id: 4,
    };
    vi.mocked(updateCvatJobShapes).mockResolvedValueOnce([relabeledShape]);
    const relabeled = await source.updateBox!({
      image: targetImage,
      box: updated.box,
      label: 'person',
      labelId: 4,
      xtl: 5,
      ytl: 6,
      xbr: 80,
      ybr: 90,
    });
    expect(updateCvatJobShapes).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: 'electron' }),
      10,
      20,
      [expect.objectContaining({ id: 11, frame: 0, label_id: 4, type: 'rectangle', points: [5, 6, 80, 90] })],
    );
    expect(relabeled.box.label).toBe('person');
    expect(relabeled.box.labelId).toBe(4);
    source.dispose();
  });

  it('skips GET /annotations roundtrips when deleteCvatJobShapes is called with skipVerification: true', async () => {
    const actualCvatApi = await vi.importActual<typeof import('../utils/cvatApi')>('../utils/cvatApi');
    const request = vi.fn().mockResolvedValue({ status: 200, data: {} });
    const saveBackup = vi.fn().mockResolvedValue({ path: 'C:/backup.json' });
    window.cvatDesktop = {
      viewerOpen: vi.fn(),
      viewerClose: vi.fn(),
      viewerFrame: vi.fn(),
      request,
      saveBackup,
      getStoredToken: vi.fn(),
      saveToken: vi.fn(),
      hasDefaultToken: vi.fn(),
    };

    const deleteBox = {
      id: 'box-12',
      label: 'car',
      labelId: 3,
      xtl: 20,
      ytl: 30,
      xbr: 50,
      ybr: 60,
      occluded: false,
      attributes: [],
      originalIndex: 0,
      globalIndex: 0,
      annotationKind: 'shape' as const,
      serverShapeId: 12,
      serverPayload: { id: 12, frame: 0, type: 'rectangle' as const, label_id: 3, points: [20, 30, 50, 60] },
    };
    const keepBox = {
      id: 'box-11',
      label: 'car',
      labelId: 3,
      xtl: 1,
      ytl: 2,
      xbr: 10,
      ybr: 12,
      occluded: false,
      attributes: [],
      originalIndex: 1,
      globalIndex: 1,
      annotationKind: 'shape' as const,
      serverShapeId: 11,
      serverPayload: { id: 11, frame: 0, type: 'rectangle' as const, label_id: 3, points: [1, 2, 10, 12] },
    };

    const result = await actualCvatApi.deleteCvatJobShapes(
      { mode: 'electron', serverUrl: 'http://cvat.test', token: 'test' },
      10,
      20,
      [deleteBox],
      [keepBox],
      { skipVerification: true },
    );

    expect(saveBackup).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: 'jobAnnotationsDelete',
        jobId: 20,
        method: 'PATCH',
        body: {
          shapes: [deleteBox.serverPayload],
          tracks: [],
          tags: [],
        },
      }),
    );
    expect(result).toEqual({ backupPath: 'C:/backup.json', deletedShapeIds: [12] });
  });
});

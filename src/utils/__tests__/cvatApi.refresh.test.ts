// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { refreshCvatAnnotations } from '../cvatApi';
import type { CVATDataset } from '../../types';

describe('refreshCvatAnnotations', () => {
  afterEach(() => {
    delete (window as unknown as { cvatDesktop?: unknown }).cvatDesktop;
  });

  it('refreshes whole Task per-Job using updated_date disk cache and only fetches changed Jobs', async () => {
    const request = vi.fn(async (req: { resource: string; taskId?: number; jobId?: number }) => {
      if (req.resource === 'jobs') {
        return {
          status: 200,
          data: [
            { id: 101, start_frame: 0, stop_frame: 0, updated_date: '2026-12-18T10:00:00Z' },
            { id: 102, start_frame: 1, stop_frame: 1, updated_date: '2026-12-18T11:00:00Z' },
          ],
        };
      }
      if (req.resource === 'jobAnnotations' && req.jobId === 102) {
        return {
          status: 200,
          data: {
            shapes: [{ id: 202, label_id: 1, frame: 1, type: 'rectangle', points: [20, 20, 60, 60] }],
            tracks: [],
          },
        };
      }
      throw new Error(`Unexpected request: ${req.resource}`);
    });

    const getDatasetCache = vi.fn(async (key: string) => {
      if (key.includes('job:101|annotations|2026-12-18T10:00:00Z')) {
        return {
          shapes: [{ id: 101, label_id: 1, frame: 0, type: 'rectangle', points: [10, 10, 40, 40] }],
          tracks: [],
        };
      }
      return null;
    });
    const setDatasetCache = vi.fn(async () => true);

    (window as unknown as { cvatDesktop?: Record<string, unknown> }).cvatDesktop = {
      request,
      getDatasetCache,
      setDatasetCache,
    };

    const previous: CVATDataset = {
      filename: 'cvat-task-10.json',
      taskName: 'Highway',
      labels: ['car'],
      labelColors: { car: '#ff0000' },
      type: 'images',
      frames: [],
      source: 'cvat',
      viewerPayload: {
        task: { id: 10, name: 'Highway', size: 2 },
        meta: {
          size: 2,
          frames: [
            { name: '000.png', width: 100, height: 100 },
            { name: '001.png', width: 100, height: 100 },
          ],
        },
        labels: [{ id: 1, name: 'car', color: '#ff0000' }],
        annotations: { shapes: [], tracks: [] },
      },
    };

    const progressEvents: { current: number; total: number; fromCache?: boolean }[] = [];
    const refreshed = await refreshCvatAnnotations(
      { mode: 'electron', serverUrl: 'http://cvat.test', token: 'pat' },
      previous,
      10,
      undefined,
      (p) => progressEvents.push({ current: p.current, total: p.total, fromCache: p.fromCache }),
    );

    // Never calls bulk /tasks/10/annotations
    expect(request.mock.calls.some(([r]) => r.resource === 'annotations')).toBe(false);
    // Only job 102 (cache miss) is fetched; job 101 comes from disk cache
    expect(request.mock.calls.filter(([r]) => r.resource === 'jobAnnotations').map(([r]) => r.jobId)).toEqual([102]);
    expect(setDatasetCache).toHaveBeenCalledWith(
      'http://cvat.test/api|job:102|annotations|2026-12-18T11:00:00Z',
      expect.objectContaining({ shapes: [expect.objectContaining({ id: 202 })] }),
    );
    expect(progressEvents).toEqual([
      { current: 1, total: 2, fromCache: true },
      { current: 2, total: 2, fromCache: false },
    ]);
    expect(refreshed.frames[0].boxes).toHaveLength(1);
    expect(refreshed.frames[0].boxes[0].serverShapeId).toBe(101);
    expect(refreshed.frames[1].boxes).toHaveLength(1);
    expect(refreshed.frames[1].boxes[0].serverShapeId).toBe(202);
  });
});

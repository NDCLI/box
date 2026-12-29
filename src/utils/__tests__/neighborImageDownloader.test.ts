import { describe, expect, it } from 'vitest';
import {
  buildNeighborExportBundleName,
  buildNeighborExportManifest,
  buildNeighborSubsetCvatXml,
  buildTaskFrameCatalog,
  ensureImageExtension,
  sanitizeRelativeImagePath,
  selectJobAndNameNeighbors,
  selectWholeTaskSorted,
} from '../neighborImageDownloader';

describe('neighborImageDownloader', () => {
  const mockJobs = [
    { id: 101, start_frame: 0, stop_frame: 2, assignee: { username: 'alice' } },
    { id: 102, start_frame: 3, stop_frame: 5, assignee: { username: 'bob' } },
    { id: 103, start_frame: 6, stop_frame: 8, assignee: { username: 'charlie' } },
  ];

  // Frames uploaded in scrambled server frame order, but belong to sequential camera names!
  // Sorted by name:
  // idx 0: cam_01.jpg (frame 6, job 103)
  // idx 1: cam_02.jpg (frame 0, job 101)
  // idx 2: cam_03.jpg (frame 3, job 102) <-- anchor job 102
  // idx 3: cam_04.jpg (frame 7, job 103)
  // idx 4: cam_05.jpg (frame 4, job 102) <-- anchor job 102
  // idx 5: cam_06.jpg (frame 1, job 101)
  // idx 6: cam_07.jpg (frame 8, job 103)
  // idx 7: cam_08.jpg (frame 5, job 102) <-- anchor job 102
  // idx 8: cam_09.jpg (frame 2, job 101)
  const mockMeta = {
    size: 9,
    start_frame: 0,
    stop_frame: 8,
    frames: [
      { name: 'sub/cam_02.jpg', width: 1920, height: 1080 }, // frame 0 (job 101)
      { name: 'sub/cam_06.jpg', width: 1920, height: 1080 }, // frame 1 (job 101)
      { name: 'sub/cam_09.jpg', width: 1920, height: 1080 }, // frame 2 (job 101)
      { name: 'sub/cam_03.jpg', width: 1920, height: 1080 }, // frame 3 (job 102)
      { name: 'sub/cam_05.jpg', width: 1920, height: 1080 }, // frame 4 (job 102)
      { name: 'sub/cam_08.jpg', width: 1920, height: 1080 }, // frame 5 (job 102)
      { name: 'sub/cam_01.jpg', width: 1920, height: 1080 }, // frame 6 (job 103)
      { name: 'sub/cam_04.jpg', width: 1920, height: 1080 }, // frame 7 (job 103)
      { name: 'sub/cam_07.jpg', width: 1920, height: 1080 }, // frame 8 (job 103)
    ],
  };

  it('builds task catalog with owning job metadata and selects ±N neighbors in name-sorted order', () => {
    const catalog = buildTaskFrameCatalog({
      task: { id: 10, name: 'Traffic Cam', size: 9, mode: 'annotation' },
      meta: mockMeta,
      jobs: mockJobs,
    });
    expect(catalog).toHaveLength(9);
    expect(catalog[0]).toMatchObject({ frameId: 0, jobId: 101, jobAssignee: 'alice' });
    expect(catalog[4]).toMatchObject({ frameId: 4, jobId: 102, jobAssignee: 'bob' });
    expect(catalog[7]).toMatchObject({ frameId: 7, jobId: 103, jobAssignee: 'charlie' });

    // Radius = 1 around Job #102 (cam_03, cam_05, cam_08):
    // cam_01 (idx 0): dist 2 before cam_03 -> EXCLUDED!
    // cam_02 (idx 1): dist 1 before cam_03 -> INCLUDED (before, -1)
    // cam_03 (idx 2): Job 102 -> INCLUDED (job, 0)
    // cam_04 (idx 3): between cam_03 (+1) and cam_05 (-1) -> INCLUDED (between)
    // cam_05 (idx 4): Job 102 -> INCLUDED (job, 0)
    // cam_06 (idx 5): dist 1 after cam_05 -> INCLUDED (after, +1)
    // cam_07 (idx 6): dist 1 before cam_08 -> INCLUDED (before, -1)
    // cam_08 (idx 7): Job 102 -> INCLUDED (job, 0)
    // cam_09 (idx 8): dist 1 after cam_08 -> INCLUDED (after, +1)
    const sel1 = selectJobAndNameNeighbors(catalog, mockJobs[1], 1);
    expect(sel1.totalTaskFrames).toBe(9);
    expect(sel1.anchorJobFrameCount).toBe(3);
    expect(sel1.neighborTotalCount).toBe(5);
    expect(sel1.totalSelectedCount).toBe(8);
    expect(sel1.touchedJobIds).toEqual([101, 102, 103]);
    expect(sel1.selectedFrames.map((f) => f.name)).toEqual([
      'sub/cam_02.jpg',
      'sub/cam_03.jpg',
      'sub/cam_04.jpg',
      'sub/cam_05.jpg',
      'sub/cam_06.jpg',
      'sub/cam_07.jpg',
      'sub/cam_08.jpg',
      'sub/cam_09.jpg',
    ]);
    expect(sel1.selectedFrames[0]).toMatchObject({
      frameId: 0,
      jobId: 101,
      role: 'before',
      distanceFromJob: -1,
      nearestJobFrameId: 3,
    });
    expect(sel1.selectedFrames[2]).toMatchObject({
      frameId: 7,
      jobId: 103,
      role: 'between',
    });

    // Radius = 0 -> only Job #102 frames
    const sel0 = selectJobAndNameNeighbors(catalog, mockJobs[1], 0);
    expect(sel0.totalSelectedCount).toBe(3);
    expect(sel0.neighborTotalCount).toBe(0);
    expect(sel0.touchedJobIds).toEqual([102]);
  });

  it('preserves frame metadata, job segments, and annotations in CVAT 1.1 XML and JSON manifest', () => {
    const catalog = buildTaskFrameCatalog({
      task: { id: 10, name: 'Traffic Cam', size: 9, mode: 'annotation' },
      meta: mockMeta,
      jobs: mockJobs,
    });
    const summary = selectJobAndNameNeighbors(catalog, mockJobs[1], 1);
    const relPaths = new Map(
      summary.selectedFrames.map((f) => [
        f.frameId,
        ensureImageExtension(sanitizeRelativeImagePath(f.name, f.frameId), 'image/jpeg'),
      ]),
    );
    const shapes = [
      { id: 500, frame: 3, label_id: 1, type: 'rectangle', points: [10, 20, 100, 200] },
      { id: 501, frame: 0, label_id: 1, type: 'rectangle', points: [15, 25, 110, 210] },
    ];
    const labels = [{ id: 1, name: 'car', color: '#ff0000' }];

    const xml = buildNeighborSubsetCvatXml({
      task: { id: 10, name: 'Traffic Cam', mode: 'annotation' },
      anchorJob: mockJobs[1],
      jobs: mockJobs,
      labels,
      selectedFrames: summary.selectedFrames,
      relativePathByFrameId: relPaths,
      shapes,
    });

    expect(xml).toContain('<id>102</id>');
    expect(xml).toContain('<task_id>10</task_id>');
    expect(xml).toContain('<segment>');
    expect(xml).toContain('id="0" name="images/sub/cam_02.jpg" original_name="sub/cam_02.jpg"');
    expect(xml).toContain('job_id="101" role="before" distance_from_job="-1"');
    expect(xml).toContain('<box label="car"');

    const manifest = buildNeighborExportManifest({
      serverUrl: 'http://10.43.2.147:8080',
      task: { id: 10, name: 'Traffic Cam', size: 9, mode: 'annotation' },
      meta: mockMeta,
      anchorJob: mockJobs[1],
      jobs: mockJobs,
      labels,
      summary,
      includeNeighborAnnotations: true,
      relativePathByFrameId: relPaths,
      shapes,
      exportedAt: '2026-12-28T10:00:00.000Z',
    });

    expect(manifest.format).toBe('cvat-tools-neighbor-dataset-v1');
    expect(manifest.anchorJob?.id).toBe(102);
    expect(manifest.selection.totalExportedFrames).toBe(8);
    expect(manifest.jobs).toHaveLength(3);
    expect(manifest.frames[0]).toMatchObject({
      frameId: 0,
      sourceJobId: 101,
      inAnchorJob: false,
      shapeCount: 1,
    });
  });

  it('selects whole task sorted by name and emits <task> metadata when anchorJob is null', () => {
    const catalog = buildTaskFrameCatalog({
      task: { id: 10, name: 'Traffic Cam', size: 9, mode: 'annotation' },
      meta: mockMeta,
      jobs: mockJobs,
    });
    const summary = selectWholeTaskSorted(catalog);
    expect(summary.scope).toBe('whole_task');
    expect(summary.anchorJobId).toBeNull();
    expect(summary.totalSelectedCount).toBe(9);
    expect(summary.touchedJobIds).toEqual([101, 102, 103]);
    expect(summary.selectedFrames.map((f) => f.name)).toEqual([
      'sub/cam_01.jpg',
      'sub/cam_02.jpg',
      'sub/cam_03.jpg',
      'sub/cam_04.jpg',
      'sub/cam_05.jpg',
      'sub/cam_06.jpg',
      'sub/cam_07.jpg',
      'sub/cam_08.jpg',
      'sub/cam_09.jpg',
    ]);

    const relPaths = new Map(
      summary.selectedFrames.map((f) => [
        f.frameId,
        ensureImageExtension(sanitizeRelativeImagePath(f.name, f.frameId), 'image/jpeg'),
      ]),
    );
    const labels = [{ id: 1, name: 'car', color: '#ff0000' }];
    const shapes = [
      { id: 500, frame: 3, label_id: 1, type: 'rectangle', points: [10, 20, 100, 200] },
    ];

    const xml = buildNeighborSubsetCvatXml({
      task: { id: 10, name: 'Traffic Cam', mode: 'annotation' },
      anchorJob: null,
      jobs: mockJobs,
      labels,
      selectedFrames: summary.selectedFrames,
      relativePathByFrameId: relPaths,
      shapes,
    });
    expect(xml).toContain('<task>');
    expect(xml).toContain('<id>10</id>');
    expect(xml).toContain('<segments>');
    expect(xml).not.toContain('distance_from_job=');

    const manifest = buildNeighborExportManifest({
      serverUrl: 'http://10.43.2.147:8080',
      task: { id: 10, name: 'Traffic Cam', size: 9, mode: 'annotation' },
      meta: mockMeta,
      anchorJob: null,
      jobs: mockJobs,
      labels,
      summary,
      includeNeighborAnnotations: true,
      relativePathByFrameId: relPaths,
      shapes,
      exportedAt: '2026-12-28T10:00:00.000Z',
    });
    expect(manifest.anchorJob).toBeNull();
    expect(manifest.selection.scope).toBe('whole_task');
    expect(manifest.selection.totalExportedFrames).toBe(9);
    expect(manifest.jobs.every((j) => !j.isAnchorJob)).toBe(true);
    expect(manifest.frames.every((f) => !f.inAnchorJob)).toBe(true);
  });

  it('sanitizes relative paths safely against directory traversal', () => {
    expect(sanitizeRelativeImagePath('../../etc/passwd', 5)).toBe('images/etc/passwd');
    expect(sanitizeRelativeImagePath('camA\\2026:12\\001.png', 1)).toBe('images/camA/2026_12/001.png');
    expect(buildNeighborExportBundleName('Task: Highway / North', 10, 102, 5)).toBe(
      'Task_Highway_North_job_102_sorted_neighbors_pm5',
    );
    expect(buildNeighborExportBundleName('Task: Highway / North', 10, null)).toBe(
      'Task_Highway_North_task_10_all_sorted',
    );
  });
});

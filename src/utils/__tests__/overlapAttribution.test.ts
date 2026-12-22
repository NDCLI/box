import { describe, expect, it } from 'vitest';
import type { CVATBox, CVATDataset } from '../../types';
import {
  attributeDiffWithEvents,
  attributeDiffWithJobs,
  diffSnapshots,
  enrichServerEvents,
  extractRawEvents,
  formatActivityCsv,
  formatServerLogCsv,
  normalizeCvatEvent,
  parseEventsCsv,
  summarizeActivityByUser,
  type ActivityLogEntry,
  type CvatEventRecord,
} from '../overlapAttribution';

function makeBox(partial: Partial<CVATBox> & Pick<CVATBox, 'id' | 'label' | 'xtl' | 'ytl' | 'xbr' | 'ybr'>): CVATBox {
  return {
    occluded: false,
    attributes: [],
    originalIndex: 0,
    globalIndex: 1,
    ...partial,
  };
}

function makeDataset(boxes: CVATBox[], frameId = '0', frameName = 'frame_000.jpg'): CVATDataset {
  return {
    filename: 'test.xml',
    labels: ['car', 'person'],
    type: 'images',
    frames: [
      {
        id: frameId,
        name: frameName,
        width: 1920,
        height: 1080,
        boxes,
      },
    ],
  };
}

describe('overlapAttribution', () => {
  it('detects overwritten box by IoU when a new box is drawn on top of an existing box', () => {
    const before = makeDataset([
      makeBox({ id: 'b1', serverShapeId: 101, label: 'car', xtl: 100, ytl: 100, xbr: 300, ybr: 300 }),
    ]);
    const after = makeDataset([
      makeBox({ id: 'b1', serverShapeId: 101, label: 'car', xtl: 100, ytl: 100, xbr: 300, ybr: 300 }),
      makeBox({ id: 'b2', serverShapeId: 202, label: 'car', xtl: 105, ytl: 105, xbr: 305, ybr: 305 }),
    ]);

    const diff = diffSnapshots(before, after, { iouThreshold: 0.5 });
    expect(diff.overwritten).toBe(1);
    expect(diff.items[0].type).toBe('overwritten');
    expect(diff.items[0].iou).toBeGreaterThan(0.8);
    expect(diff.items[0].afterBox?.serverShapeId).toBe(202);
  });

  it('detects modified, added, and removed boxes', () => {
    const before = makeDataset([
      makeBox({ id: 'b1', serverShapeId: 1, label: 'car', xtl: 10, ytl: 10, xbr: 110, ybr: 110 }),
      makeBox({ id: 'b2', serverShapeId: 2, label: 'person', xtl: 500, ytl: 100, xbr: 560, ybr: 220 }),
    ]);
    const after = makeDataset([
      makeBox({ id: 'b1', serverShapeId: 1, label: 'car', xtl: 30, ytl: 10, xbr: 130, ybr: 110 }),
      makeBox({ id: 'b3', serverShapeId: 3, label: 'car', xtl: 900, ytl: 50, xbr: 1000, ybr: 150 }),
    ]);

    const diff = diffSnapshots(before, after, { iouThreshold: 0.5, coordinateTolerancePx: 1 });
    expect(diff.modified).toBe(1);
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
    expect(diff.totalDiffs).toBe(3);
  });

  it('attributes diffs with high/medium/low confidence from /api/events', () => {
    const before = makeDataset([
      makeBox({ id: 'b1', serverShapeId: 10, label: 'car', xtl: 10, ytl: 10, xbr: 100, ybr: 100 }),
    ]);
    const after = makeDataset([
      makeBox({ id: 'b1', serverShapeId: 10, label: 'car', xtl: 25, ytl: 10, xbr: 115, ybr: 100 }),
    ]);

    const diff = diffSnapshots(before, after);
    const events: CvatEventRecord[] = [
      {
        scope: 'update:annotations',
        timestamp: '2026-12-22T03:00:00Z',
        user: 'alice',
        frame: 0,
        shapeId: 10,
      },
    ];

    const attributed = attributeDiffWithEvents(diff, events);
    expect(attributed.attributed).toBe(1);
    expect(attributed.items[0].suspectedUser).toBe('alice');
    expect(attributed.items[0].confidence).toBe('high');
  });

  it('normalizes raw CVAT event payloads safely', () => {
    const normalized = normalizeCvatEvent({
      id: 99,
      scope: 'create:shape',
      user_name: 'bob',
      timestamp: '2026-12-22T04:00:00Z',
      payload: { frame: 12, id: 456, label: 'car' },
    });
    expect(normalized).toMatchObject({
      id: 99,
      scope: 'create:shape',
      user: 'bob',
      frame: 12,
      shapeId: 456,
      label: 'car',
    });
  });

  it('parses CVAT /api/events CSV format with quoted JSON payloads and attributes add:annotations', () => {
    const csv = [
      'scope,obj_name,obj_id,timestamp,user_id,user_name,task_id,job_id,payload',
      'add:annotations,job,55,2026-12-22T07:00:00Z,7,hoa_annotator,731,55,"{""frame"":43895,""id"":999}"',
      'update:annotations,task,731,2026-12-22T06:50:00Z,3,reviewer_a,731,,""',
    ].join('\n');

    const rows = parseEventsCsv(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0].user_name).toBe('hoa_annotator');

    const extracted = extractRawEvents(csv).map(normalizeCvatEvent).filter((e): e is CvatEventRecord => e !== null);
    expect(extracted[0]).toMatchObject({
      scope: 'add:annotations',
      user: 'hoa_annotator',
      userId: 7,
      taskId: 731,
      jobId: 55,
      frame: 43895,
      shapeId: 999,
    });
    // Container obj_id (task 731) should NOT be treated as shapeId
    expect(extracted[1].shapeId).toBeUndefined();

    const before = makeDataset([], '43895', 'frame_43895.jpg');
    const after = makeDataset([
      makeBox({ id: 'b9', serverShapeId: 999, label: 'person', xtl: 10, ytl: 10, xbr: 50, ybr: 100 }),
    ], '43895', 'frame_43895.jpg');

    const diff = diffSnapshots(before, after);
    const attributed = attributeDiffWithEvents(diff, extracted);
    expect(attributed.items[0].suspectedUser).toBe('hoa_annotator');
    expect(attributed.items[0].confidence).toBe('high');
  });

  it('falls back to job assignee when no /api/events match exists for a frame', () => {
    const before = makeDataset([], '43895', 'frame_43895.jpg');
    const after = makeDataset([
      makeBox({ id: 'b10', serverShapeId: 1000, label: 'person', xtl: 10, ytl: 10, xbr: 50, ybr: 100 }),
    ], '43895', 'frame_43895.jpg');

    const diff = diffSnapshots(before, after);
    const attributed = attributeDiffWithJobs(diff, [
      { id: 12, start_frame: 43800, stop_frame: 43900, assignee: { username: 'nguyen_van_a' } },
      { id: 13, start_frame: 43901, stop_frame: 44000, assignee: { username: 'other_user' } },
    ]);

    expect(attributed.attributed).toBe(1);
    expect(attributed.items[0].suspectedUser).toBe('nguyen_van_a');
    expect(attributed.items[0].confidence).toBe('assignee');
    expect(attributed.items[0].reason).toContain('Job #12');
  });

  it('summarizes activity log entries per user and exports CSV safely', () => {
    const entries: ActivityLogEntry[] = [
      {
        id: 'a1',
        type: 'added',
        frameId: '10',
        frameName: 'frame_10.jpg',
        frameNumber: 10,
        label: 'car',
        afterBox: makeBox({ id: 'b1', serverShapeId: 101, label: 'car', xtl: 10, ytl: 20, xbr: 50, ybr: 60 }),
        iou: 0,
        suspectedUser: 'alice',
        confidence: 'high',
        matchedEvents: [],
        reason: 'Box mới được thêm tại frame 10.',
        detectedAt: '2026-12-22T08:00:00Z',
      },
      {
        id: 'a2',
        type: 'overwritten',
        frameId: '10',
        frameName: 'frame_10.jpg',
        frameNumber: 10,
        label: 'car',
        afterBox: makeBox({ id: 'b2', serverShapeId: 102, label: 'car', xtl: 12, ytl: 22, xbr: 52, ybr: 62 }),
        iou: 0.9,
        suspectedUser: 'alice',
        confidence: 'assignee',
        matchedEvents: [],
        reason: 'Vẽ đè box cũ',
        detectedAt: '2026-12-22T08:01:00Z',
      },
    ];

    const stats = summarizeActivityByUser(entries);
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({ user: 'alice', added: 1, overwritten: 1, total: 2 });

    const csv = formatActivityCsv(entries);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('alice');
    expect(csv).toContain('101');
    expect(csv).toContain('10,20-50,60');
  });

  it('enriches server events with matching box metadata from dataset and exports server log CSV', () => {
    const dataset = makeDataset(
      [makeBox({ id: 'b5', serverShapeId: 777, label: 'person', xtl: 100, ytl: 120, xbr: 200, ybr: 320 })],
      '43895',
      'frame_43895.jpg'
    );
    const events: CvatEventRecord[] = [
      { id: 'e1', scope: 'update:annotations', user: 'alice', timestamp: '2026-12-22T08:05:00Z', shapeId: 777 },
      { id: 'e2', scope: 'load:job', user: 'bob', timestamp: '2026-12-22T08:00:00Z', jobId: 12 },
    ];
    const enriched = enrichServerEvents(events, dataset);
    expect(enriched[0].frame).toBe(43895);
    expect(enriched[0].label).toBe('person');
    expect(enriched[0].matchedBox?.serverShapeId).toBe(777);
    expect(enriched[0].isAnnotation).toBe(true);
    expect(enriched[1].isAnnotation).toBe(false);

    const csv = formatServerLogCsv(enriched);
    expect(csv).toContain('update:annotations');
    expect(csv).toContain('777');
    expect(csv).toContain('person');
  });

  it('extracts multiple shapeIds from CVAT create:shapes payload.shapes array and matches all boxes', () => {
    const raw = {
      scope: 'create:shapes',
      user_name: 'HOA',
      job_id: 4266,
      timestamp: '2026-12-22T09:22:12Z',
      payload: JSON.stringify({
        shapes: [{ id: 21335192 }, { id: 21335193 }],
        request: { id: '027ea0b2-7cfd-4405-9eea-e000' },
      }),
    };
    const ev = normalizeCvatEvent(raw);
    expect(ev).not.toBeNull();
    expect(ev?.shapeId).toBe(21335192);
    expect(ev?.shapeIds).toEqual([21335192, 21335193]);

    const dataset = makeDataset(
      [
        makeBox({ id: 'a', serverShapeId: 21335192, label: 'person', xtl: 10, ytl: 10, xbr: 40, ybr: 80 }),
        makeBox({ id: 'b', serverShapeId: 21335193, label: 'car', xtl: 100, ytl: 100, xbr: 200, ybr: 220 }),
      ],
      '43895',
      'frame_43895.jpg'
    );

    const enriched = enrichServerEvents([ev!], dataset);
    expect(enriched[0].frame).toBe(43895);
    expect(enriched[0].label).toBe('person, car');
    expect(enriched[0].matchedBoxes).toHaveLength(2);
    expect(enriched[0].isAnnotation).toBe(true);
    expect(formatServerLogCsv(enriched)).toContain('21335192; 21335193');
  });
});

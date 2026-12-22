import { describe, expect, it } from 'vitest';
import type { CVATBox, CVATDataset } from '../../types';
import {
  attributeDiffWithEvents,
  diffSnapshots,
  normalizeCvatEvent,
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
});

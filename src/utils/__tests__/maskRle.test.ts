import { describe, expect, it } from 'vitest';
import {
  buildCvatMaskPoints,
  decodeMaskToGrid,
  encodeGridToMaskRle,
  expandMaskToFrameBuffer,
  isPointInsideMask,
  paintStrokeOnBuffer,
  rasterizePolygonToBuffer,
} from '../maskRle';

describe('maskRle codec', () => {
  it('round-trips a mask tightly with CVAT inclusive bounds', () => {
    const grid = new Uint8Array(6 * 6);
    // Paint a 2x2 square at (2, 1) -> (3, 2)
    grid[1 * 6 + 2] = 1;
    grid[1 * 6 + 3] = 1;
    grid[2 * 6 + 2] = 1;
    grid[2 * 6 + 3] = 1;

    const encoded = encodeGridToMaskRle(grid, 6, 6, 10, 20);
    expect(encoded).not.toBeNull();
    expect(encoded!.xtl).toBe(12);
    expect(encoded!.ytl).toBe(21);
    expect(encoded!.xbr).toBe(14);
    expect(encoded!.ybr).toBe(23);
    expect(encoded!.maskRle).toEqual([0, 4]);
    expect(encoded!.points).toEqual([0, 4, 12, 21, 13, 22]);

    const decoded = decodeMaskToGrid(encoded!);
    expect(decoded).toMatchObject({ left: 12, top: 21, width: 2, height: 2 });
    expect([...decoded!.data]).toEqual([1, 1, 1, 1]);
  });

  it('returns null when encoding an empty buffer', () => {
    expect(encodeGridToMaskRle(new Uint8Array(100), 10, 10)).toBeNull();
  });

  it('paints strokes, expands mask buffer, and supports pixel-accurate hit testing', () => {
    const buf = new Uint8Array(50 * 50);
    paintStrokeOnBuffer(buf, 50, 50, 10, 10, 20, 10, 4, 'circle', 1);
    const encoded = encodeGridToMaskRle(buf, 50, 50);
    expect(encoded).not.toBeNull();
    expect(isPointInsideMask(15, 10, encoded!)).toBe(true);
    expect(isPointInsideMask(2, 2, encoded!)).toBe(false);

    // Erase the middle using value=0
    const expanded = expandMaskToFrameBuffer(encoded!, 50, 50);
    paintStrokeOnBuffer(expanded, 50, 50, 15, 10, 15, 10, 6, 'square', 0);
    const afterErase = encodeGridToMaskRle(expanded, 50, 50);
    expect(afterErase).not.toBeNull();
    expect(isPointInsideMask(15, 10, afterErase!)).toBe(false);
    expect(isPointInsideMask(10, 10, afterErase!)).toBe(true);
    expect(isPointInsideMask(20, 10, afterErase!)).toBe(true);

    expect(buildCvatMaskPoints({ xtl: 10, ytl: 12, xbr: 12, ybr: 14, maskRle: [0, 4] })).toEqual([0, 4, 10, 12, 11, 13]);
  });

  it('rasterizes polygons to add and subtract mask regions accurately', () => {
    const buf = new Uint8Array(40 * 40);
    // Add 10x10 square polygon from (5,5) to (15,15)
    const added = rasterizePolygonToBuffer(buf, 40, 40, [
      { x: 5, y: 5 },
      { x: 15, y: 5 },
      { x: 15, y: 15 },
      { x: 5, y: 15 },
    ], 1);
    expect(added).toBe(true);
    const created = encodeGridToMaskRle(buf, 40, 40)!;
    expect(created).toMatchObject({ xtl: 5, ytl: 5, xbr: 15, ybr: 15 });
    expect(isPointInsideMask(10, 10, created)).toBe(true);
    expect(isPointInsideMask(2, 2, created)).toBe(false);

    // Subtract 4x4 hole in the middle from (8,8) to (12,12)
    rasterizePolygonToBuffer(buf, 40, 40, [
      { x: 8, y: 8 },
      { x: 12, y: 8 },
      { x: 12, y: 12 },
      { x: 8, y: 12 },
    ], 0);
    const carved = encodeGridToMaskRle(buf, 40, 40)!;
    expect(isPointInsideMask(10, 10, carved)).toBe(false);
    expect(isPointInsideMask(6, 6, carved)).toBe(true);
    expect(isPointInsideMask(14, 14, carved)).toBe(true);
  });
});

it('paints exact square widths and continuous single-pixel strokes', () => {
  for (const shape of ['circle', 'square'] as const) {
    const buf = new Uint8Array(100);
    paintStrokeOnBuffer(buf, 10, 10, 0, 4, 9, 4, 1, shape, 1);
    expect(buf.reduce((sum, v) => sum + v, 0)).toBe(10);
    expect(buf.slice(40, 50).every(Boolean)).toBe(true);
  }
  const square = new Uint8Array(100);
  paintStrokeOnBuffer(square, 10, 10, 5, 5, 5, 5, 4, 'square', 1);
  expect(square.reduce((sum, v) => sum + v, 0)).toBe(16);
});

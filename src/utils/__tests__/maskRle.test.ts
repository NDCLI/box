import { describe, expect, it } from 'vitest';
import {
  buildCvatMaskPoints,
  decodeMaskToGrid,
  encodeGridToMaskRle,
  expandMaskToFrameBuffer,
  isPointInsideMask,
  paintStrokeOnBuffer,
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
});

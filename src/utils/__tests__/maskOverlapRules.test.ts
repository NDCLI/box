import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MASK_OVERLAP_SETTINGS,
  clipBufferAgainstOtherMasks,
  computeCutsForOtherMasks,
  isOverlapAllowed,
  normalizeLabelPair,
  subtractMaskFromMask,
} from '../maskOverlapRules';
import { encodeGridToMaskRle, expandMaskToFrameBuffer } from '../maskRle';

function rectMask(label: string, id: number, x1: number, y1: number, x2: number, y2: number, fw = 20, fh = 20) {
  const buf = new Uint8Array(fw * fh);
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      buf[y * fw + x] = 1;
    }
  }
  const enc = encodeGridToMaskRle(buf, fw, fh)!;
  return {
    id: String(id),
    serverShapeId: id,
    shapeType: 'mask',
    label,
    xtl: enc.xtl,
    ytl: enc.ytl,
    xbr: enc.xbr,
    ybr: enc.ybr,
    maskRle: enc.maskRle,
  };
}

describe('maskOverlapRules', () => {
  it('respects whitelist pairs and same-label protection by default', () => {
    expect(normalizeLabelPair('Person', 'head')).toBe('head|person');
    expect(isOverlapAllowed('head', 'person', DEFAULT_MASK_OVERLAP_SETTINGS)).toBe(true);
    expect(isOverlapAllowed('person', 'car', DEFAULT_MASK_OVERLAP_SETTINGS)).toBe(true);
    expect(isOverlapAllowed('person', 'bicycle', DEFAULT_MASK_OVERLAP_SETTINGS)).toBe(true);
    expect(isOverlapAllowed('ground', 'car', DEFAULT_MASK_OVERLAP_SETTINGS)).toBe(false);
    expect(isOverlapAllowed('car', 'car', DEFAULT_MASK_OVERLAP_SETTINGS)).toBe(true);
    expect(isOverlapAllowed('car', 'car', { ...DEFAULT_MASK_OVERLAP_SETTINGS, applySameLabel: true })).toBe(false);
  });

  it('clips newly painted ground pixels against car mask in clip_new mode', () => {
    const car = rectMask('car', 1, 2, 2, 6, 6);
    const groundBuf = new Uint8Array(20 * 20);
    for (let y = 0; y < 6; y++) for (let x = 0; x < 6; x++) groundBuf[y * 20 + x] = 1;

    const clipped = clipBufferAgainstOtherMasks(
      groundBuf,
      20,
      20,
      'ground',
      null,
      [car],
      { ...DEFAULT_MASK_OVERLAP_SETTINGS, mode: 'clip_new' },
    );
    expect(clipped).toBe(16);
    expect(groundBuf[3 * 20 + 3]).toBe(0);
    expect(groundBuf[0 * 20 + 0]).toBe(1);
  });

  it('cuts overlapping pixels from other masks in cut_others mode while guarding maxCutPercent', () => {
    // Ground is 10x10 (100 px), car cuts 2x2 (4 px = 4% <= 40%)
    const ground = rectMask('ground', 10, 0, 0, 10, 10);
    const tiny = rectMask('structure', 11, 0, 0, 2, 2); // 4 px, 100% covered -> skipped!
    const carBuf = expandMaskToFrameBuffer(rectMask('car', 12, 0, 0, 2, 2), 20, 20);

    const { cuts, skipped } = computeCutsForOtherMasks(
      carBuf,
      20,
      20,
      'car',
      null,
      [ground, tiny],
      { ...DEFAULT_MASK_OVERLAP_SETTINGS, mode: 'cut_others', maxCutPercent: 40 },
    );
    expect(cuts).toHaveLength(1);
    expect(cuts[0].targetBox.serverShapeId).toBe(10);
    expect(cuts[0].removedPixels).toBe(4);
    expect(skipped).toHaveLength(1);
    expect(skipped[0].targetBox.serverShapeId).toBe(11);
    expect(skipped[0].reason).toBe('empty');
  });

  it('does not clip allowed pairs like head over person', () => {
    const person = rectMask('person', 1, 0, 0, 10, 10);
    const headBuf = expandMaskToFrameBuffer(rectMask('head', 2, 2, 2, 5, 5), 20, 20);
    const clipped = clipBufferAgainstOtherMasks(
      headBuf,
      20,
      20,
      'head',
      null,
      [person],
      { ...DEFAULT_MASK_OVERLAP_SETTINGS, mode: 'clip_new' },
    );
    expect(clipped).toBe(0);
    expect(headBuf[3 * 20 + 3]).toBe(1);
  });

  it('subtracts one mask from another for DPM/SSEG one-click trim', () => {
    const ground = rectMask('ground', 1, 0, 0, 8, 8);
    const car = rectMask('car', 2, 2, 2, 5, 5);
    const result = subtractMaskFromMask(ground, car, 20, 20);
    expect(result).not.toBeNull();
    expect(result!.removedPixels).toBe(9);
    expect(result!.remainingPixels).toBe(55);
  });
});

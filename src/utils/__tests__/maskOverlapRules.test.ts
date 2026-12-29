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
      { ...DEFAULT_MASK_OVERLAP_SETTINGS, mode: 'clip_new', maxCutPercent: 45 },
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

describe('mask loss regressions', () => {
  const cfg = DEFAULT_MASK_OVERLAP_SETTINGS;
  const road = rectMask('road', 1, 0, 0, 10, 10);
  const car = rectMask('car', 2, 0, 0, 4, 10);
  const truck = rectMask('truck', 3, 4, 0, 8, 6);
  const cut = { ...cfg, mode: 'cut_others' as const };

  it('protects vehicle pairs and mandatory head/person even without a configured pair', () => {
    for (const vehicle of ['car', 'bus', 'truck', 'van', 'vehicle']) {
      for (const name of ['person', 'head', 'licenseplate']) expect(isOverlapAllowed(name, vehicle, cfg)).toBe(true);
    }
    for (const name of ['bicycle', 'motorbike']) expect(isOverlapAllowed(name, 'head', cfg)).toBe(true);
    expect(isOverlapAllowed('person', 'head', { ...cfg, allowedPairs: [] })).toBe(true);
  });

  it('checks the entire union before writing, including complete overlap', () => {
    for (const others of [[car, truck], [rectMask('bus', 4, 0, 0, 10, 10)]]) {
      const buf = expandMaskToFrameBuffer(road, 20, 20);
      expect(clipBufferAgainstOtherMasks(buf, 20, 20, 'road', null, others, cfg)).toBe(0);
      expect(buf).toEqual(expandMaskToFrameBuffer(road, 20, 20));
    }
    const buf = expandMaskToFrameBuffer(road, 20, 20);
    expect(clipBufferAgainstOtherMasks(buf, 20, 20, 'road', null, [car, car], cfg)).toBe(40);
  });

  it('uses only newly added pixels in both overlap modes', () => {
    const buf = expandMaskToFrameBuffer(road, 20, 20);
    expect(clipBufferAgainstOtherMasks(buf, 20, 20, 'road', road, [car], cfg)).toBe(0);
    const paint = expandMaskToFrameBuffer(car, 20, 20);
    paint[4] = 1;
    const result = computeCutsForOtherMasks(paint, 20, 20, 'car', car, [road], cut);
    expect(result.cuts[0].removedPixels).toBe(1);
  });

  it('limits the cumulative loss across separate strokes before finishing a mask', () => {
    const baseline = new WeakMap<typeof road, number>();
    const first = computeCutsForOtherMasks(expandMaskToFrameBuffer(car, 20, 20), 20, 20,
      'car', null, [road], cut, baseline);
    const second = computeCutsForOtherMasks(expandMaskToFrameBuffer(truck, 20, 20), 20, 20,
      'car', null, [first.cuts[0].nextBox], cut, baseline);
    expect(first.cuts[0].removedPixels).toBe(40);
    expect(second.cuts).toHaveLength(0);
    expect(second.skipped[0].removedPercent).toBe(64);
  });

  it('does not cut hidden, locked, malformed or unknown masks', () => {
    for (const mask of [{ ...road, hidden: true }, { ...road, lock: true }, { ...road, outside: true },
      { ...road, serverPayload: { locked: true } }, { ...road, maskRle: [0, 99] }, { ...road, label: 'label_12' }]) {
      expect(computeCutsForOtherMasks(expandMaskToFrameBuffer(car, 20, 20), 20, 20, 'car', null, [mask], cut).cuts).toHaveLength(0);
      expect(subtractMaskFromMask(mask, car, 20, 20)).toBeNull();
    }
  });
});

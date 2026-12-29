import { expect, it } from 'vitest';
import { fitHeadBuffer } from './maskOverlapRules';
import { encodeGridToMaskRle } from './maskRle';

const person = (bits: number[]) => ({
  ...encodeGridToMaskRle(Uint8Array.from(bits), 3, 2, 1, 0)!,
  label: 'Person', shapeType: 'mask',
});

it('clips against actual person pixels including holes and offsets', () => {
  const head = new Uint8Array(8).fill(1);
  const body = person([1, 0, 1, 0, 1, 1]);
  expect(fitHeadBuffer(head, 4, 2, [body])).toBe(4);
  expect([...head]).toEqual([0, 1, 0, 1, 0, 0, 1, 1]);
  expect(fitHeadBuffer(head, 4, 2, [body])).toBe(0);
});

it('preserves heads with missing, ambiguous or weak matches', () => {
  const body = person([1, 0, 1, 0, 1, 1]);
  for (const masks of [[], [body, body], [person([1, 0, 0, 0, 0, 0])]]) {
    const head = new Uint8Array(8).fill(1);
    expect(fitHeadBuffer(head, 4, 2, masks)).toBe(0);
    expect(head.every(Boolean)).toBe(true);
  }
});

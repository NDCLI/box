import { expect, it } from 'vitest';
import { fitHeadBuffer } from './maskOverlapRules';
import { encodeGridToMaskRle } from './maskRle';

const person = (bits: number[]) => ({
  ...encodeGridToMaskRle(Uint8Array.from(bits), 3, 2, 1, 0)!,
  label: 'Person', shapeType: 'mask',
});

it('clips at 80% coverage with offsets and never changes the person', () => {
  const head = Uint8Array.from([1, 1, 0, 1, 0, 0, 1, 1]);
  const body = person([1, 0, 1, 0, 1, 1]);
  const original = [...body.maskRle];
  expect(fitHeadBuffer(head, 4, 2, [body])).toBe(1);
  expect([...head]).toEqual([0, 1, 0, 1, 0, 0, 1, 1]);
  expect(body.maskRle).toEqual(original);
  expect(fitHeadBuffer(head, 4, 2, [body])).toBe(0);
});

it('refuses close competitors, hidden people, group mismatch and cuts above limit', () => {
  const a = person([1, 1, 1, 1, 1, 0]);
  for (const masks of [[a, a], [{ ...a, hidden: true }]]) {
    const buf = new Uint8Array(8).fill(1);
    buf[0] = buf[4] = 0;
    expect(fitHeadBuffer(buf, 4, 2, masks)).toBe(0);
  }
  const buf = Uint8Array.from([0, 1, 1, 1, 0, 1, 1, 1]);
  expect(fitHeadBuffer(buf, 4, 2, [a], 10)).toBe(0);
  const head = { ...person([1, 1, 1, 1, 1, 1]), label: 'head', group: 2 };
  expect(fitHeadBuffer(buf, 4, 2, [{ ...a, group: 1 }], 40, head)).toBe(0);
});

it('preserves heads with missing, ambiguous or weak matches', () => {
  const body = person([1, 0, 1, 0, 1, 1]);
  for (const masks of [[], [body, body], [person([1, 0, 0, 0, 0, 0])]]) {
    const head = new Uint8Array(8).fill(1);
    expect(fitHeadBuffer(head, 4, 2, masks)).toBe(0);
    expect(head.every(Boolean)).toBe(true);
  }
});

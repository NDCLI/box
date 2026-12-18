// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_IMAGEVIEW_AUTOSAVE_MINUTES,
  IMAGEVIEW_AUTOSAVE_CHANGED_EVENT,
  IMAGEVIEW_AUTOSAVE_STORAGE_KEY,
  MAX_IMAGEVIEW_AUTOSAVE_MINUTES,
  MIN_IMAGEVIEW_AUTOSAVE_MINUTES,
  loadImageViewAutoSaveMinutes,
  normalizeAutoSaveMinutes,
  saveImageViewAutoSaveMinutes,
} from './autosave';

describe('ImageView autosave config', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('defaults to 15 minutes when unset or invalid', () => {
    expect(DEFAULT_IMAGEVIEW_AUTOSAVE_MINUTES).toBe(15);
    expect(loadImageViewAutoSaveMinutes()).toBe(15);
    expect(normalizeAutoSaveMinutes(null)).toBe(15);
    expect(normalizeAutoSaveMinutes('abc')).toBe(15);
    expect(normalizeAutoSaveMinutes(NaN)).toBe(15);
  });

  it('clamps values to [0, 120] and truncates decimals', () => {
    expect(normalizeAutoSaveMinutes(-5)).toBe(MIN_IMAGEVIEW_AUTOSAVE_MINUTES);
    expect(normalizeAutoSaveMinutes(0)).toBe(0);
    expect(normalizeAutoSaveMinutes(7.9)).toBe(7);
    expect(normalizeAutoSaveMinutes(500)).toBe(MAX_IMAGEVIEW_AUTOSAVE_MINUTES);
  });

  it('persists to localStorage and dispatches change event', () => {
    const listener = vi.fn();
    window.addEventListener(IMAGEVIEW_AUTOSAVE_CHANGED_EVENT, listener);

    const saved = saveImageViewAutoSaveMinutes(25);
    expect(saved).toBe(25);
    expect(localStorage.getItem(IMAGEVIEW_AUTOSAVE_STORAGE_KEY)).toBe('25');
    expect(loadImageViewAutoSaveMinutes()).toBe(25);
    expect(listener).toHaveBeenCalledTimes(1);
    expect((listener.mock.calls[0][0] as CustomEvent).detail).toBe(25);

    window.removeEventListener(IMAGEVIEW_AUTOSAVE_CHANGED_EVENT, listener);
  });
});

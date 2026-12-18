export const IMAGEVIEW_AUTOSAVE_STORAGE_KEY = 'imageview:autosave-minutes:v1';
export const IMAGEVIEW_AUTOSAVE_CHANGED_EVENT = 'imageview-autosave-changed';

export const DEFAULT_IMAGEVIEW_AUTOSAVE_MINUTES = 15;
export const MIN_IMAGEVIEW_AUTOSAVE_MINUTES = 0;
export const MAX_IMAGEVIEW_AUTOSAVE_MINUTES = 120;

export function normalizeAutoSaveMinutes(raw: unknown): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(num)) {
    return DEFAULT_IMAGEVIEW_AUTOSAVE_MINUTES;
  }
  const intVal = Math.trunc(num);
  if (intVal < MIN_IMAGEVIEW_AUTOSAVE_MINUTES) return MIN_IMAGEVIEW_AUTOSAVE_MINUTES;
  if (intVal > MAX_IMAGEVIEW_AUTOSAVE_MINUTES) return MAX_IMAGEVIEW_AUTOSAVE_MINUTES;
  return intVal;
}

export function loadImageViewAutoSaveMinutes(): number {
  try {
    const raw = localStorage.getItem(IMAGEVIEW_AUTOSAVE_STORAGE_KEY);
    if (raw == null) return DEFAULT_IMAGEVIEW_AUTOSAVE_MINUTES;
    return normalizeAutoSaveMinutes(raw);
  } catch {
    return DEFAULT_IMAGEVIEW_AUTOSAVE_MINUTES;
  }
}

export function saveImageViewAutoSaveMinutes(minutes: number): number {
  const normalized = normalizeAutoSaveMinutes(minutes);
  try {
    localStorage.setItem(IMAGEVIEW_AUTOSAVE_STORAGE_KEY, String(normalized));
  } catch {
    // Storage is optional.
  }
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(IMAGEVIEW_AUTOSAVE_CHANGED_EVENT, { detail: normalized }));
    }
  } catch {
    // Event dispatch is optional.
  }
  return normalized;
}

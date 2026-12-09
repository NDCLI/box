export const IMAGEVIEW_SHORTCUTS_STORAGE_KEY = 'imageview:shortcuts:v1';
export const IMAGEVIEW_SHORTCUTS_CHANGED_EVENT = 'imageview-shortcuts-changed';

export interface ImageViewShortcuts {
  drawBox: string;
  spaceToDraw: boolean;
  hideBox: string;
  toggleAllBoxes: string;
  prevImage: string;
  nextImage: string;
}

export type ImageViewShortcutAction =
  | 'drawBox'
  | 'hideBox'
  | 'toggleAllBoxes'
  | 'prevImage'
  | 'nextImage';

export const DEFAULT_IMAGEVIEW_SHORTCUTS: ImageViewShortcuts = {
  drawBox: 'n',
  spaceToDraw: false,
  hideBox: 'h',
  toggleAllBoxes: 't+h',
  prevImage: 'd',
  nextImage: 'f',
};

function normalizeSingleShortcutKey(rawKey: string, fallback: string): string {
  if (rawKey === ' ' || rawKey === 'Spacebar' || rawKey.toLowerCase() === 'space') {
    return ' ';
  }
  const trimmed = rawKey.trim();
  if (!trimmed) return fallback;
  if (trimmed.length === 1) return trimmed.toLowerCase();
  return trimmed;
}

/**
 * Parses a two-key chord shortcut like `'t+h'` into `[firstKey, secondKey]`, or returns null.
 */
export function parseChordShortcut(configuredKey: string): [string, string] | null {
  if (typeof configuredKey !== 'string' || !configuredKey.includes('+') || configuredKey.trim().length <= 1) {
    return null;
  }
  const parts = configuredKey.split('+');
  if (parts.length !== 2) return null;
  const first = normalizeSingleShortcutKey(parts[0], '');
  const second = normalizeSingleShortcutKey(parts[1], '');
  if (!first || !second || first === second) return null;
  return [first, second];
}

/**
 * Normalizes a keyboard key string (single key or `a+b` chord) for consistent shortcut storage and matching.
 */
export function normalizeShortcutKey(rawKey: unknown, fallback: string): string {
  if (typeof rawKey !== 'string') return fallback;
  if (rawKey === ' ' || rawKey === 'Spacebar' || rawKey.toLowerCase() === 'space') {
    return ' ';
  }
  const chord = parseChordShortcut(rawKey);
  if (chord) {
    return `${chord[0]}+${chord[1]}`;
  }
  return normalizeSingleShortcutKey(rawKey, fallback);
}

/**
 * Normalizes a partial shortcuts object against DEFAULT_IMAGEVIEW_SHORTCUTS.
 */
export function normalizeImageViewShortcuts(
  candidate?: Partial<ImageViewShortcuts> | null,
): ImageViewShortcuts {
  return {
    drawBox: normalizeShortcutKey(candidate?.drawBox, DEFAULT_IMAGEVIEW_SHORTCUTS.drawBox),
    spaceToDraw:
      typeof candidate?.spaceToDraw === 'boolean'
        ? candidate.spaceToDraw
        : DEFAULT_IMAGEVIEW_SHORTCUTS.spaceToDraw,
    hideBox: normalizeShortcutKey(candidate?.hideBox, DEFAULT_IMAGEVIEW_SHORTCUTS.hideBox),
    toggleAllBoxes: normalizeShortcutKey(
      candidate?.toggleAllBoxes,
      DEFAULT_IMAGEVIEW_SHORTCUTS.toggleAllBoxes,
    ),
    prevImage: normalizeShortcutKey(candidate?.prevImage, DEFAULT_IMAGEVIEW_SHORTCUTS.prevImage),
    nextImage: normalizeShortcutKey(candidate?.nextImage, DEFAULT_IMAGEVIEW_SHORTCUTS.nextImage),
  };
}

/**
 * Loads ImageView shortcuts from localStorage, falling back to defaults on missing or invalid data.
 */
export function loadImageViewShortcuts(): ImageViewShortcuts {
  try {
    const raw = localStorage.getItem(IMAGEVIEW_SHORTCUTS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_IMAGEVIEW_SHORTCUTS };
    const parsed = JSON.parse(raw) as Partial<ImageViewShortcuts> | null;
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_IMAGEVIEW_SHORTCUTS };
    }
    return normalizeImageViewShortcuts(parsed);
  } catch {
    return { ...DEFAULT_IMAGEVIEW_SHORTCUTS };
  }
}

/**
 * Persists ImageView shortcuts to localStorage and notifies active viewers.
 */
export function saveImageViewShortcuts(next: Partial<ImageViewShortcuts>): ImageViewShortcuts {
  const normalized = normalizeImageViewShortcuts(next);
  try {
    localStorage.setItem(IMAGEVIEW_SHORTCUTS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage quota / privacy mode errors; event still updates live listeners.
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent<ImageViewShortcuts>(IMAGEVIEW_SHORTCUTS_CHANGED_EVENT, {
        detail: normalized,
      }),
    );
  }
  return normalized;
}

/**
 * Resets ImageView shortcuts to defaults, persists them, and notifies active viewers.
 */
export function resetImageViewShortcuts(): ImageViewShortcuts {
  return saveImageViewShortcuts({ ...DEFAULT_IMAGEVIEW_SHORTCUTS });
}

function formatSingleShortcutKey(key: string): string {
  if (key === ' ' || key === 'Spacebar' || key.toLowerCase() === 'space') {
    return 'Space';
  }
  if (key === 'ArrowRight') return '→';
  if (key === 'ArrowLeft') return '←';
  if (key === 'ArrowUp') return '↑';
  if (key === 'ArrowDown') return '↓';
  if (key.length === 1) return key.toUpperCase();
  return key;
}

/**
 * Formats a normalized shortcut key or chord (`t+h` -> `T + H`) for display in UI badges and hints.
 */
export function formatShortcutKey(key: string): string {
  const chord = parseChordShortcut(key);
  if (chord) {
    return `${formatSingleShortcutKey(chord[0])} + ${formatSingleShortcutKey(chord[1])}`;
  }
  return formatSingleShortcutKey(key);
}

/**
 * Returns true if a KeyboardEvent matches the configured shortcut key.
 */
export function matchesShortcutEvent(event: KeyboardEvent, configuredKey: string): boolean {
  if (!configuredKey) return false;
  if (configuredKey === ' ') {
    return event.code === 'Space' || event.key === ' ' || event.key === 'Spacebar';
  }
  if (configuredKey.length === 1) {
    return event.key.toLowerCase() === configuredKey.toLowerCase();
  }
  return event.key === configuredKey;
}

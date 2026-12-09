export const IMAGEVIEW_SHORTCUTS_STORAGE_KEY = 'imageview:shortcuts:v1';
export const IMAGEVIEW_SHORTCUTS_CHANGED_EVENT = 'imageview-shortcuts-changed';

export interface ImageViewShortcuts {
  drawBox: string;
  spaceToDraw: boolean;
  deleteBox: string;
  hideBox: string;
  toggleAllBoxes: string;
  prevImage: string;
  nextImage: string;
  toggleFrameSort: string;
  copyConsecutive: string;
  rememberBox: string;
}

export type ImageViewShortcutAction =
  | 'drawBox'
  | 'deleteBox'
  | 'hideBox'
  | 'toggleAllBoxes'
  | 'prevImage'
  | 'nextImage'
  | 'toggleFrameSort'
  | 'copyConsecutive'
  | 'rememberBox';

export const DEFAULT_IMAGEVIEW_SHORTCUTS: ImageViewShortcuts = {
  drawBox: 'n',
  spaceToDraw: false,
  deleteBox: 'Delete',
  hideBox: 'h',
  toggleAllBoxes: 't+h',
  prevImage: 'd',
  nextImage: 'f',
  toggleFrameSort: 's',
  copyConsecutive: 'ctrl+b',
  rememberBox: 'ctrl+c',
};

function normalizeSingleShortcutKey(rawKey: string, fallback: string): string {
  if (rawKey === ' ' || rawKey === 'Spacebar' || rawKey.toLowerCase() === 'space') {
    return ' ';
  }
  const trimmed = rawKey.trim();
  if (!trimmed) return fallback;
  const lower = trimmed.toLowerCase();
  if (lower === 'delete' || lower === 'del') return 'Delete';
  if (lower === 'backspace') return 'Backspace';
  if (trimmed.length === 1) return lower;
  return trimmed;
}

/**
 * Parses a ctrl-modified shortcut like `'ctrl+b'` into its normalized base key, or returns null.
 */
export function parseCtrlShortcut(configuredKey: string): string | null {
  if (typeof configuredKey !== 'string') return null;
  const match = configuredKey.match(/^\s*ctrl\+(.+)$/i);
  if (!match) return null;
  const inner = normalizeSingleShortcutKey(match[1], '');
  const lower = inner.toLowerCase();
  if (!inner || lower === 'ctrl' || lower === 'control' || lower === 'shift' || lower === 'alt' || lower === 'meta') {
    return null;
  }
  return inner;
}

/**
 * Parses a shift-modified shortcut like `'shift+h'` into its normalized base key, or returns null.
 */
export function parseShiftShortcut(configuredKey: string): string | null {
  if (typeof configuredKey !== 'string') return null;
  const match = configuredKey.match(/^\s*shift\+(.+)$/i);
  if (!match) return null;
  const inner = normalizeSingleShortcutKey(match[1], '');
  if (!inner || inner.toLowerCase() === 'shift') return null;
  return inner;
}

/**
 * Parses a two-key chord shortcut like `'t+h'` into `[firstKey, secondKey]`, or returns null.
 */
export function parseChordShortcut(configuredKey: string): [string, string] | null {
  if (typeof configuredKey !== 'string' || !configuredKey.includes('+') || configuredKey.trim().length <= 1) {
    return null;
  }
  if (parseCtrlShortcut(configuredKey) || parseShiftShortcut(configuredKey)) {
    return null;
  }
  const parts = configuredKey.split('+');
  if (parts.length !== 2) return null;
  const first = normalizeSingleShortcutKey(parts[0], '');
  const second = normalizeSingleShortcutKey(parts[1], '');
  const firstLower = first.toLowerCase();
  if (!first || !second || first === second || firstLower === 'shift' || firstLower === 'ctrl' || firstLower === 'control') {
    return null;
  }
  return [first, second];
}

/**
 * Normalizes a keyboard key string (single key, `ctrl+<key>`, `shift+<key>`, or `a+b` chord) for consistent shortcut storage and matching.
 */
export function normalizeShortcutKey(rawKey: unknown, fallback: string): string {
  if (typeof rawKey !== 'string') return fallback;
  if (rawKey === ' ' || rawKey === 'Spacebar' || rawKey.toLowerCase() === 'space') {
    return ' ';
  }
  const ctrlTarget = parseCtrlShortcut(rawKey);
  if (ctrlTarget) {
    return `ctrl+${ctrlTarget}`;
  }
  const shiftTarget = parseShiftShortcut(rawKey);
  if (shiftTarget) {
    return `shift+${shiftTarget}`;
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
    deleteBox: normalizeShortcutKey(candidate?.deleteBox, DEFAULT_IMAGEVIEW_SHORTCUTS.deleteBox),
    hideBox: normalizeShortcutKey(candidate?.hideBox, DEFAULT_IMAGEVIEW_SHORTCUTS.hideBox),
    toggleAllBoxes: normalizeShortcutKey(
      candidate?.toggleAllBoxes,
      DEFAULT_IMAGEVIEW_SHORTCUTS.toggleAllBoxes,
    ),
    prevImage: normalizeShortcutKey(candidate?.prevImage, DEFAULT_IMAGEVIEW_SHORTCUTS.prevImage),
    nextImage: normalizeShortcutKey(candidate?.nextImage, DEFAULT_IMAGEVIEW_SHORTCUTS.nextImage),
    toggleFrameSort: normalizeShortcutKey(
      candidate?.toggleFrameSort,
      DEFAULT_IMAGEVIEW_SHORTCUTS.toggleFrameSort,
    ),
    copyConsecutive: normalizeShortcutKey(
      candidate?.copyConsecutive,
      DEFAULT_IMAGEVIEW_SHORTCUTS.copyConsecutive,
    ),
    rememberBox: normalizeShortcutKey(
      candidate?.rememberBox,
      DEFAULT_IMAGEVIEW_SHORTCUTS.rememberBox,
    ),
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
  if (key === 'Delete') return 'Del';
  if (key === 'Backspace') return 'Backspace';
  if (key === 'ArrowRight') return '→';
  if (key === 'ArrowLeft') return '←';
  if (key === 'ArrowUp') return '↑';
  if (key === 'ArrowDown') return '↓';
  if (key.length === 1) return key.toUpperCase();
  return key;
}

/**
 * Formats a normalized shortcut key, ctrl combination (`ctrl+b` -> `Ctrl + B`), shift combination (`shift+h` -> `Shift + H`), or chord (`t+h` -> `T + H`) for display.
 */
export function formatShortcutKey(key: string): string {
  const ctrlTarget = parseCtrlShortcut(key);
  if (ctrlTarget) {
    return `Ctrl + ${formatSingleShortcutKey(ctrlTarget)}`;
  }
  const shiftTarget = parseShiftShortcut(key);
  if (shiftTarget) {
    return `Shift + ${formatSingleShortcutKey(shiftTarget)}`;
  }
  const chord = parseChordShortcut(key);
  if (chord) {
    return `${formatSingleShortcutKey(chord[0])} + ${formatSingleShortcutKey(chord[1])}`;
  }
  return formatSingleShortcutKey(key);
}

function matchesSingleShortcutKey(event: KeyboardEvent, key: string): boolean {
  if (key === ' ') {
    return event.code === 'Space' || event.key === ' ' || event.key === 'Spacebar';
  }
  if (key === 'Delete') {
    return event.key === 'Delete' || event.key === 'Del';
  }
  if (key === 'Backspace') {
    return event.key === 'Backspace';
  }
  if (key.length === 1) {
    return event.key.toLowerCase() === key.toLowerCase();
  }
  return event.key === key;
}

/**
 * Returns true if a KeyboardEvent matches the configured shortcut key.
 */
export function matchesShortcutEvent(event: KeyboardEvent, configuredKey: string): boolean {
  if (!configuredKey) return false;
  const ctrlTarget = parseCtrlShortcut(configuredKey);
  if (ctrlTarget) {
    return (
      Boolean(event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      matchesSingleShortcutKey(event, ctrlTarget)
    );
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  const shiftTarget = parseShiftShortcut(configuredKey);
  if (shiftTarget) {
    return Boolean(event.shiftKey) && matchesSingleShortcutKey(event, shiftTarget);
  }
  if (event.shiftKey) return false;
  return matchesSingleShortcutKey(event, configuredKey);
}

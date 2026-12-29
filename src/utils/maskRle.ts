export interface MaskBoundsAndRle {
  xtl: number;
  ytl: number;
  xbr: number;
  ybr: number;
  maskRle: number[];
  /** CVAT API shape points: [...rle, left, top, right, bottom] (inclusive pixel bounds) */
  points: number[];
}

export interface DecodedMaskGrid {
  left: number;
  top: number;
  width: number;
  height: number;
  data: Uint8Array;
}

const MAX_MASK_PIXELS = 40_000_000;

/**
 * Decode a CVAT RLE mask into a tight 0/1 Uint8Array grid.
 */
export function decodeMaskToGrid(
  box: { xtl: number; ytl: number; xbr: number; ybr: number; maskRle?: number[] },
  frameWidth?: number,
  frameHeight?: number,
): DecodedMaskGrid | null {
  if (!Array.isArray(box.maskRle) || box.maskRle.length === 0) return null;
  const left = Math.round(box.xtl);
  const top = Math.round(box.ytl);
  const width = Math.round(box.xbr - box.xtl);
  const height = Math.round(box.ybr - box.ytl);
  const total = width * height;
  if (width <= 0 || height <= 0 || total > MAX_MASK_PIXELS) return null;

  const data = new Uint8Array(total);
  let offset = 0;
  let foreground = false;
  for (let i = 0; i < box.maskRle.length; i++) {
    const run = Math.max(0, Math.floor(box.maskRle[i]));
    const stop = Math.min(total, offset + run);
    if (foreground && stop > offset) {
      data.fill(1, offset, stop);
    }
    offset = stop;
    foreground = !foreground;
    if (offset >= total) break;
  }

  // Optional clip to frame bounds
  if (frameWidth && frameHeight && frameWidth > 0 && frameHeight > 0) {
    if (left < 0 || top < 0 || left + width > frameWidth || top + height > frameHeight) {
      const clippedLeft = Math.max(0, left);
      const clippedTop = Math.max(0, top);
      const clippedRight = Math.min(frameWidth, left + width);
      const clippedBottom = Math.min(frameHeight, top + height);
      const cw = clippedRight - clippedLeft;
      const ch = clippedBottom - clippedTop;
      if (cw <= 0 || ch <= 0) return null;
      const clipped = new Uint8Array(cw * ch);
      for (let y = 0; y < ch; y++) {
        const srcRow = (y + clippedTop - top) * width + (clippedLeft - left);
        clipped.set(data.subarray(srcRow, srcRow + cw), y * cw);
      }
      return { left: clippedLeft, top: clippedTop, width: cw, height: ch, data: clipped };
    }
  }

  return { left, top, width, height, data };
}

/**
 * Compute tight bounding box and CVAT row-major alternating RLE from a 0/1 pixel buffer.
 * Returns null if no foreground pixels are set.
 */
export function encodeGridToMaskRle(
  data: Uint8Array,
  gridWidth: number,
  gridHeight: number,
  offsetLeft = 0,
  offsetTop = 0,
): MaskBoundsAndRle | null {
  if (gridWidth <= 0 || gridHeight <= 0 || data.length < gridWidth * gridHeight) return null;

  let minX = gridWidth;
  let minY = gridHeight;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < gridHeight; y++) {
    const rowStart = y * gridWidth;
    for (let x = 0; x < gridWidth; x++) {
      if (data[rowStart + x]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) return null;

  const tightW = maxX - minX + 1;
  const tightH = maxY - minY + 1;
  const maskRle: number[] = [];
  let currentVal = 0; // CVAT RLE always begins with background count (can be 0)
  let runLen = 0;

  for (let y = minY; y <= maxY; y++) {
    const rowStart = y * gridWidth;
    for (let x = minX; x <= maxX; x++) {
      const val = data[rowStart + x] ? 1 : 0;
      if (val === currentVal) {
        runLen += 1;
      } else {
        maskRle.push(runLen);
        currentVal = val;
        runLen = 1;
      }
    }
  }
  maskRle.push(runLen);

  const left = offsetLeft + minX;
  const top = offsetTop + minY;
  const right = left + tightW - 1;
  const bottom = top + tightH - 1;

  return {
    xtl: left,
    ytl: top,
    xbr: left + tightW,
    ybr: top + tightH,
    maskRle,
    points: [...maskRle, left, top, right, bottom],
  };
}

/**
 * Copy a tight decoded mask into a full-frame 0/1 buffer for fast painting/erasing.
 */
export function expandMaskToFrameBuffer(
  box: { xtl: number; ytl: number; xbr: number; ybr: number; maskRle?: number[] },
  frameWidth: number,
  frameHeight: number,
): Uint8Array {
  const buf = new Uint8Array(Math.max(0, frameWidth * frameHeight));
  const decoded = decodeMaskToGrid(box, frameWidth, frameHeight);
  if (!decoded) return buf;
  for (let y = 0; y < decoded.height; y++) {
    const dstY = decoded.top + y;
    if (dstY < 0 || dstY >= frameHeight) continue;
    const dstRow = dstY * frameWidth + decoded.left;
    const srcRow = y * decoded.width;
    buf.set(decoded.data.subarray(srcRow, srcRow + decoded.width), dstRow);
  }
  return buf;
}

/**
 * Stamp a circular or square brush stroke onto a full-frame 0/1 buffer.
 * Returns the dirty rectangle { minX, minY, maxX, maxY } or null if nothing was in bounds.
 */
export function stampBrushOnBuffer(
  buffer: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  brushSize: number,
  shape: 'circle' | 'square',
  value: 0 | 1,
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const size = Math.max(1, Math.round(brushSize));
  const radius = size / 2;
  const rSq = radius * radius;
  // Align the footprint to pixel centres: a 1 px circle must always paint one pixel.
  const left = Math.round(cx - radius);
  const top = Math.round(cy - radius);
  const minX = Math.max(0, left);
  const maxX = Math.min(width - 1, left + size - 1);
  const minY = Math.max(0, top);
  const maxY = Math.min(height - 1, top + size - 1);
  cx = left + radius;
  cy = top + radius;
  if (minX > maxX || minY > maxY) return null;

  for (let y = minY; y <= maxY; y++) {
    const rowStart = y * width;
    const dy = y + 0.5 - cy;
    for (let x = minX; x <= maxX; x++) {
      if (shape === 'circle') {
        const dx = x + 0.5 - cx;
        if (dx * dx + dy * dy > rSq) continue;
      }
      buffer[rowStart + x] = value;
    }
  }

  return { minX, minY, maxX, maxY };
}

/**
 * Paint a smooth continuous stroke from (x0, y0) to (x1, y1).
 */
export function paintStrokeOnBuffer(
  buffer: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  brushSize: number,
  shape: 'circle' | 'square',
  value: 0 | 1,
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  const step = Math.max(1, brushSize * 0.25);
  const steps = Math.ceil(dist / step);

  let accMinX = width;
  let accMinY = height;
  let accMaxX = -1;
  let accMaxY = -1;

  for (let i = 0; i <= steps; i++) {
    const t = steps === 0 ? 0 : i / steps;
    const dirty = stampBrushOnBuffer(buffer, width, height, x0 + dx * t, y0 + dy * t, brushSize, shape, value);
    if (dirty) {
      if (dirty.minX < accMinX) accMinX = dirty.minX;
      if (dirty.minY < accMinY) accMinY = dirty.minY;
      if (dirty.maxX > accMaxX) accMaxX = dirty.maxX;
      if (dirty.maxY > accMaxY) accMaxY = dirty.maxY;
    }
  }

  if (accMaxX < accMinX || accMaxY < accMinY) return null;
  return { minX: accMinX, minY: accMinY, maxX: accMaxX, maxY: accMaxY };
}

/**
 * Pixel-accurate hit test against a CVAT RLE mask.
 */
export function isPointInsideMask(
  px: number,
  py: number,
  box: { xtl: number; ytl: number; xbr: number; ybr: number; maskRle?: number[] },
): boolean {
  const x = Math.floor(px);
  const y = Math.floor(py);
  const left = Math.round(box.xtl);
  const top = Math.round(box.ytl);
  const right = Math.round(box.xbr);
  const bottom = Math.round(box.ybr);
  if (x < left || x >= right || y < top || y >= bottom) return false;
  if (!Array.isArray(box.maskRle) || box.maskRle.length === 0) return true;

  const width = right - left;
  const targetOffset = (y - top) * width + (x - left);
  let offset = 0;
  let foreground = false;
  for (let i = 0; i < box.maskRle.length; i++) {
    const run = Math.max(0, Math.floor(box.maskRle[i]));
    if (targetOffset < offset + run) return foreground;
    offset += run;
    foreground = !foreground;
  }
  return false;
}

/**
 * Fill or clear a polygon region in a full-frame 0/1 buffer using scanline even-odd rasterization.
 * Returns true if at least one pixel inside frame bounds was updated.
 */
export function rasterizePolygonToBuffer(
  buffer: Uint8Array,
  width: number,
  height: number,
  vertices: { x: number; y: number }[],
  value: 0 | 1,
): boolean {
  if (width <= 0 || height <= 0 || !Array.isArray(vertices) || vertices.length < 3) return false;
  let minY = height;
  let maxY = -1;
  for (let i = 0; i < vertices.length; i++) {
    const vy = vertices[i].y;
    if (vy < minY) minY = vy;
    if (vy > maxY) maxY = vy;
  }
  const startY = Math.max(0, Math.floor(minY));
  const endY = Math.min(height - 1, Math.ceil(maxY));
  if (startY > endY) return false;

  const n = vertices.length;
  const intersections: number[] = [];
  let touched = false;

  for (let y = startY; y <= endY; y++) {
    const py = y + 0.5;
    intersections.length = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = vertices[i].x;
      const yi = vertices[i].y;
      const xj = vertices[j].x;
      const yj = vertices[j].y;
      if ((yi > py) !== (yj > py)) {
        const ix = xi + ((py - yi) * (xj - xi)) / (yj - yi);
        intersections.push(ix);
      }
    }
    if (intersections.length < 2) continue;
    intersections.sort((a, b) => a - b);
    const rowStart = y * width;
    for (let k = 0; k + 1 < intersections.length; k += 2) {
      const xStart = Math.max(0, Math.ceil(intersections[k] - 0.5));
      const xEnd = Math.min(width - 1, Math.floor(intersections[k + 1] - 0.5));
      if (xStart > xEnd) continue;
      buffer.fill(value, rowStart + xStart, rowStart + xEnd + 1);
      touched = true;
    }
  }

  return touched;
}

/**
 * Build CVAT API `points` array for a mask box.
 */
export function buildCvatMaskPoints(box: { xtl: number; ytl: number; xbr: number; ybr: number; maskRle: number[] }): number[] {
  const left = Math.round(box.xtl);
  const top = Math.round(box.ytl);
  const right = Math.max(left, Math.round(box.xbr) - 1);
  const bottom = Math.max(top, Math.round(box.ybr) - 1);
  return [...box.maskRle, left, top, right, bottom];
}

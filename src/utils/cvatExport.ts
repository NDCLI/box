import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { mapViewerPayload, type ViewerPayload } from '../imageview/metadata';

type ExportLabel = {
  id: number;
  name: string;
  color?: string;
  attributes?: { id: number; name: string }[];
};

type ExportShape = NonNullable<ViewerPayload['annotations']['shapes']>[number];

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatCoord(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : '0.00';
}

function formatPointsPairs(points: number[]): string {
  const pairs: string[] = [];
  for (let i = 0; i + 1 < points.length; i += 2) {
    pairs.push(`${formatCoord(points[i])},${formatCoord(points[i + 1])}`);
  }
  return pairs.join(';');
}

function resolveLabels(payload: ViewerPayload): ExportLabel[] {
  if (Array.isArray(payload.labels) && payload.labels.length > 0) {
    return payload.labels as ExportLabel[];
  }
  const taskLabels = (payload.task as { labels?: unknown }).labels;
  if (Array.isArray(taskLabels)) {
    return taskLabels as ExportLabel[];
  }
  return [];
}

function renderAttributes(
  attributes: { spec_id: number; value: string }[] | undefined,
  attributeNames: Map<number, string>,
): string[] {
  if (!attributes || attributes.length === 0) return [];
  return attributes.map((attr) => {
    const name = attributeNames.get(attr.spec_id) ?? `attribute_${attr.spec_id}`;
    return `      <attribute name="${escapeXml(name)}">${escapeXml(String(attr.value ?? ''))}</attribute>`;
  });
}

function renderShapeXml(
  shape: ExportShape,
  labelNames: Map<number, string>,
  attributeNames: Map<number, string>,
): string | null {
  if (shape.outside) return null;
  const points = Array.isArray(shape.points) ? shape.points : [];
  const label = escapeXml(labelNames.get(shape.label_id) ?? `label_${shape.label_id}`);
  const source = escapeXml(shape.source || 'manual');
  const occluded = shape.occluded ? '1' : '0';
  const zOrder = Number.isFinite(shape.z_order) ? String(shape.z_order) : '0';
  const groupAttr = Number.isInteger(shape.group) && (shape.group as number) > 0
    ? ` group_id="${shape.group}"`
    : '';

  let tagName = '';
  let geomAttrs = '';

  if (shape.type === 'rectangle') {
    if (points.length < 4 || !points.slice(0, 4).every(Number.isFinite)) return null;
    const [xtl, ytl, xbr, ybr] = points;
    tagName = 'box';
    geomAttrs = `xtl="${formatCoord(xtl)}" ytl="${formatCoord(ytl)}" xbr="${formatCoord(xbr)}" ybr="${formatCoord(ybr)}"`;
  } else if (shape.type === 'polygon' || shape.type === 'polyline' || shape.type === 'points') {
    if (points.length < 2 || !points.every(Number.isFinite)) return null;
    tagName = shape.type;
    geomAttrs = `points="${formatPointsPairs(points)}"`;
  } else if (shape.type === 'mask') {
    if (points.length < 5 || !points.every(Number.isFinite)) return null;
    const [left, top, right, bottom] = points.slice(-4);
    if (right < left || bottom < top) return null;
    const rle = points.slice(0, -4).map((v) => Math.trunc(v));
    const width = Math.trunc(right - left + 1);
    const height = Math.trunc(bottom - top + 1);
    tagName = 'mask';
    geomAttrs = `rle="${rle.join(', ')}" left="${Math.trunc(left)}" top="${Math.trunc(top)}" width="${width}" height="${height}"`;
  } else {
    return null;
  }

  const openAttrs = `label="${label}" source="${source}" occluded="${occluded}" ${geomAttrs} z_order="${zOrder}"${groupAttr}`;
  const attrLines = renderAttributes(shape.attributes, attributeNames);
  if (attrLines.length === 0) {
    return `    <${tagName} ${openAttrs}/>`;
  }
  return [
    `    <${tagName} ${openAttrs}>`,
    ...attrLines,
    `    </${tagName}>`,
  ].join('\n');
}

/**
 * Builds a CVAT for images 1.1 `annotations.xml` string from a ViewerPayload.
 */
export function buildCvatImages11Xml(payload: ViewerPayload): string {
  const mapped = mapViewerPayload(payload);
  const frames = [...mapped.images].sort(
    (a, b) => (a.frameId ?? Number(a.id)) - (b.frameId ?? Number(b.id)),
  );

  const labels = resolveLabels(payload);
  const labelNames = new Map<number, string>();
  const attributeNames = new Map<number, string>();
  for (const label of labels) {
    labelNames.set(label.id, label.name);
    for (const attr of label.attributes ?? []) {
      attributeNames.set(attr.id, attr.name);
    }
  }

  const shapesByFrame = new Map<number, ExportShape[]>();
  for (const shape of payload.annotations?.shapes ?? []) {
    if (shape.outside) continue;
    const list = shapesByFrame.get(shape.frame);
    if (list) list.push(shape);
    else shapesByFrame.set(shape.frame, [shape]);
  }

  const metaTag = payload.job ? 'job' : 'task';
  const metaId = payload.job ? payload.job.id : payload.task.id;
  const metaMode = payload.task.mode || 'annotation';

  const lines: string[] = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<annotations>',
    '  <version>1.1</version>',
    '  <meta>',
    `    <${metaTag}>`,
    `      <id>${metaId}</id>`,
    `      <name>${escapeXml(payload.task.name || `task_${payload.task.id}`)}</name>`,
    `      <size>${frames.length}</size>`,
    `      <mode>${escapeXml(metaMode)}</mode>`,
    '      <labels>',
  ];

  for (const label of labels) {
    lines.push('        <label>');
    lines.push(`          <name>${escapeXml(label.name)}</name>`);
    if (label.color) {
      lines.push(`          <color>${escapeXml(label.color)}</color>`);
    }
    lines.push('          <type>any</type>');
    lines.push('        </label>');
  }

  lines.push('      </labels>');
  lines.push(`    </${metaTag}>`);
  lines.push('  </meta>');

  for (const frame of frames) {
    const frameId = frame.frameId ?? Number(frame.id);
    const frameShapes = shapesByFrame.get(frameId) ?? [];
    const renderedShapes = frameShapes
      .map((shape) => renderShapeXml(shape, labelNames, attributeNames))
      .filter((entry): entry is string => entry !== null);

    const imageAttrs = `id="${frameId}" name="${escapeXml(frame.name)}" width="${frame.width}" height="${frame.height}"`;
    if (renderedShapes.length === 0) {
      lines.push(`  <image ${imageAttrs}/>`);
    } else {
      lines.push(`  <image ${imageAttrs}>`);
      lines.push(...renderedShapes);
      lines.push('  </image>');
    }
  }

  lines.push('</annotations>');
  return lines.join('\n') + '\n';
}

export function buildCvatExportFilename(payload: ViewerPayload): string {
  const rawName = (payload.task?.name || '').trim();
  const safeTaskName = rawName
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '') || `task_${payload.task?.id ?? 'cvat'}`;
  const jobId = payload.job?.id;
  return `${safeTaskName}${jobId ? `_job_${jobId}` : ''}_cvat_1.1.zip`;
}

/**
 * Packs `annotations.xml` (CVAT for images 1.1, no images) into a `.zip` Uint8Array.
 */
export async function buildCvatAnnotationsZip(
  payload: ViewerPayload,
): Promise<{ filename: string; bytes: Uint8Array }> {
  const xml = buildCvatImages11Xml(payload);
  const filename = buildCvatExportFilename(payload);

  const blobWriter = new BlobWriter('application/zip');
  const zipWriter = new ZipWriter(blobWriter);
  await zipWriter.add('annotations.xml', new TextReader(xml));
  const zipBlob = await zipWriter.close();

  const arrayBuffer = typeof zipBlob.arrayBuffer === 'function'
    ? await zipBlob.arrayBuffer()
    : await new Response(zipBlob).arrayBuffer();

  return {
    filename,
    bytes: new Uint8Array(arrayBuffer),
  };
}

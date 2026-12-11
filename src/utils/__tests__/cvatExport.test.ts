import { describe, expect, it } from 'vitest';
import { TextWriter, Uint8ArrayReader, ZipReader } from '@zip.js/zip.js';
import type { ViewerPayload } from '../../imageview/metadata';
import { parseCVATXML } from '../parser';
import {
  buildCvatAnnotationsZip,
  buildCvatExportFilename,
  buildCvatImages11Xml,
} from '../cvatExport';

function makePayload(overrides?: Partial<ViewerPayload>): ViewerPayload {
  return {
    task: {
      id: 42,
      name: 'Traffic & Road <2026> "A/B"',
      size: 3,
      mode: 'annotation',
    },
    meta: {
      size: 3,
      start_frame: 0,
      frames: [
        { name: 'z_frame_0.jpg', width: 1920, height: 1080 },
        { name: 'a_frame_1 & "test".jpg', width: 1280, height: 720 },
        { name: 'm_frame_2.jpg', width: 800, height: 600 },
      ],
    },
    labels: [
      {
        id: 1,
        name: 'car & truck',
        color: '#ff0000',
        attributes: [{ id: 10, name: 'plate<"id">' }],
      } as ViewerPayload['labels'][number],
      {
        id: 2,
        name: 'person',
        color: '#00ff00',
      },
    ],
    annotations: {
      shapes: [
        {
          id: 101,
          frame: 0,
          type: 'rectangle',
          label_id: 1,
          points: [10.5, 20.25, 110.75, 220.5],
          occluded: true,
          z_order: 3,
          group: 7,
          source: 'manual',
          attributes: [{ spec_id: 10, value: '51A <123&45>' }],
        },
        {
          id: 102,
          frame: 0,
          type: 'rectangle',
          label_id: 2,
          points: [1, 2, 30, 40],
          outside: true,
        },
        {
          id: 103,
          frame: 1,
          type: 'polygon',
          label_id: 2,
          points: [10, 10, 50, 10, 50, 50],
          occluded: false,
          z_order: 1,
        },
        {
          id: 104,
          frame: 1,
          type: 'polyline',
          label_id: 2,
          points: [5, 5, 15, 25],
        },
        {
          id: 105,
          frame: 1,
          type: 'points',
          label_id: 2,
          points: [100, 200],
        },
        {
          id: 106,
          frame: 1,
          type: 'mask',
          label_id: 1,
          points: [0, 4, 2, 10, 20, 12, 21],
          occluded: false,
          z_order: 2,
        },
      ],
    },
    ...overrides,
  };
}

describe('cvatExport', () => {
  it('builds valid XML-escaped CVAT 1.1 annotations ordered by frameId and round-trips through parseCVATXML', () => {
    const payload = makePayload();
    const xml = buildCvatImages11Xml(payload);

    expect(xml.startsWith('<?xml version="1.0" encoding="utf-8"?>')).toBe(true);
    expect(xml).toContain('<version>1.1</version>');
    expect(xml).toContain('<task>');
    expect(xml).toContain('<id>42</id>');
    expect(xml).toContain('<name>Traffic &amp; Road &lt;2026&gt; &quot;A/B&quot;</name>');
    expect(xml).toContain('<size>3</size>');
    expect(xml).toContain('<mode>annotation</mode>');
    expect(xml).toContain('<name>car &amp; truck</name>');
    expect(xml).toContain('<color>#ff0000</color>');
    expect(xml).toContain('<type>any</type>');

    // Verify frameId ascending order (frame 0 before frame 1 before frame 2 despite names z_, a_, m_)
    const idx0 = xml.indexOf('<image id="0"');
    const idx1 = xml.indexOf('<image id="1"');
    const idx2 = xml.indexOf('<image id="2"');
    expect(idx0).toBeGreaterThan(-1);
    expect(idx1).toBeGreaterThan(idx0);
    expect(idx2).toBeGreaterThan(idx1);

    // Verify polygon, polyline, points, mask, and attributes are present
    expect(xml).toContain('<polygon label="person" source="manual" occluded="0" points="10.00,10.00;50.00,10.00;50.00,50.00" z_order="1"/>');
    expect(xml).toContain('<polyline label="person" source="manual" occluded="0" points="5.00,5.00;15.00,25.00" z_order="0"/>');
    expect(xml).toContain('<points label="person" source="manual" occluded="0" points="100.00,200.00" z_order="0"/>');
    expect(xml).toContain('<mask label="car &amp; truck" source="manual" occluded="0" rle="0, 4, 2" left="10" top="20" width="3" height="2" z_order="2"/>');
    expect(xml).toContain('<attribute name="plate&lt;&quot;id&quot;&gt;">51A &lt;123&amp;45&gt;</attribute>');

    // Round-trip through parseCVATXML
    const parsed = parseCVATXML(xml, 'annotations.xml');
    expect(parsed.type).toBe('images');
    expect(parsed.taskName).toBe('Traffic & Road <2026> "A/B"');
    expect(parsed.labels).toEqual(['car & truck', 'person']);
    expect(parsed.labelColors).toEqual({
      'car & truck': '#ff0000',
      person: '#00ff00',
    });
    expect(parsed.frames).toHaveLength(3);
    expect(parsed.frames.map((f) => f.id)).toEqual(['0', '1', '2']);
    expect(parsed.frames[1].name).toBe('a_frame_1 & "test".jpg');

    // Frame 0 should have ONLY box 101 (shape 102 had outside: true and must be skipped)
    expect(parsed.frames[0].boxes).toHaveLength(1);
    const box = parsed.frames[0].boxes[0];
    expect(box.label).toBe('car & truck');
    expect(box.xtl).toBeCloseTo(10.5);
    expect(box.ytl).toBeCloseTo(20.25);
    expect(box.xbr).toBeCloseTo(110.75);
    expect(box.ybr).toBeCloseTo(220.5);
    expect(box.occluded).toBe(true);
    expect(box.z_order).toBe(3);
    expect(box.group_id).toBe(7);
    expect(box.source).toBe('manual');
    expect(box.attributes).toEqual([{ name: 'plate<"id">', value: '51A <123&45>' }]);

    // Frame 1 mask box round-trip (left=10, top=20, width=3, height=2 => xbr=13, ybr=22)
    expect(parsed.frames[1].boxes).toHaveLength(1);
    const mask = parsed.frames[1].boxes[0];
    expect(mask.shapeType).toBe('mask');
    expect(mask.maskRle).toEqual([0, 4, 2]);
    expect(mask.xtl).toBe(10);
    expect(mask.ytl).toBe(20);
    expect(mask.xbr).toBe(13);
    expect(mask.ybr).toBe(22);

    // Frame 2 has no shapes
    expect(parsed.frames[2].boxes).toHaveLength(0);
  });

  it('uses <job> metadata and scopes frames when payload.job is set', () => {
    const payload = makePayload({
      job: { id: 99, start_frame: 1, stop_frame: 2 },
    });
    const xml = buildCvatImages11Xml(payload);

    expect(xml).toContain('<job>');
    expect(xml).toContain('<id>99</id>');
    expect(xml).toContain('<size>2</size>');
    expect(xml).not.toContain('<image id="0"');
    expect(xml).toContain('<image id="1"');
    expect(xml).toContain('<image id="2"');

    const parsed = parseCVATXML(xml, 'annotations.xml');
    expect(parsed.frames.map((f) => f.id)).toEqual(['1', '2']);
  });

  it('builds a clean safe filename for tasks and jobs', () => {
    expect(buildCvatExportFilename(makePayload())).toBe('Traffic_&_Road_2026_A_B_cvat_1.1.zip');
    expect(
      buildCvatExportFilename(
        makePayload({
          task: { id: 7, name: '  My Task: v1/v2  ' },
          job: { id: 105, start_frame: 0, stop_frame: 2 },
        }),
      ),
    ).toBe('My_Task_v1_v2_job_105_cvat_1.1.zip');
  });

  it('packs annotations.xml (and no images) into a valid .zip Uint8Array', async () => {
    const payload = makePayload({
      task: { id: 15, name: 'Highway Cam 01', size: 3, mode: 'annotation' },
      job: { id: 204, start_frame: 0, stop_frame: 2 },
    });

    const { filename, bytes } = await buildCvatAnnotationsZip(payload);
    expect(filename).toBe('Highway_Cam_01_job_204_cvat_1.1.zip');
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteLength).toBeGreaterThan(0);

    // Verify ZIP contents contain only annotations.xml and parse back identically
    const reader = new ZipReader(new Uint8ArrayReader(bytes));
    const entries = await reader.getEntries();
    expect(entries.map((e) => e.filename)).toEqual(['annotations.xml']);

    const entry = entries[0];
    expect(entry.directory).toBe(false);
    const xmlContent = !entry.directory ? await entry.getData(new TextWriter()) : '';
    await reader.close();

    const parsed = parseCVATXML(xmlContent, 'annotations.xml');
    expect(parsed.frames).toHaveLength(3);
    expect(parsed.frames[0].boxes).toHaveLength(1);
    expect(parsed.frames[0].boxes[0].label).toBe('car & truck');
  });
});

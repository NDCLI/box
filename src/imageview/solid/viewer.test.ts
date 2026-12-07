import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountViewer } from './entry.jsx';
import type { ViewerHandle, ViewerSource } from '../types';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('ImageView draw, delete, and undo/redo interactions', () => {
  let pane: HTMLDivElement;
  let host: HTMLDivElement;
  let handle: ViewerHandle | undefined;

  beforeEach(() => {
    localStorage.clear();
    pane = document.createElement('div');
    pane.className = 'imageview-pane';
    host = document.createElement('div');
    host.className = 'imageview-host';
    pane.appendChild(host);
    document.body.appendChild(pane);

    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:mock-frame'),
      revokeObjectURL: vi.fn(),
    });
  });

  afterEach(() => {
    handle?.dispose();
    pane.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function createMockSource() {
    const createBox = vi.fn(async ({ label, labelId, xtl, ytl, xbr, ybr }) => ({
      box: {
        serverShapeId: 101,
        label,
        labelId,
        xtl,
        ytl,
        xbr,
        ybr,
        serverPayload: { id: 101, label_id: labelId, frame: 0, type: 'rectangle', points: [xtl, ytl, xbr, ybr] },
      },
    }));
    const deleteBoxes = vi.fn(async ({ items }) => ({
      deletedShapeIds: items.map((item: { box: { serverShapeId?: number } }) => item.box.serverShapeId ?? 0),
      backupPath: 'C:/backup.json',
    }));
    let nextRestoredId = 200;
    const restoreBoxes = vi.fn(async ({ items }) => ({
      restored: items.map((item: { image: { key: string }; box: Record<string, unknown> }) => {
        const assignedId = nextRestoredId++;
        return {
          key: item.image.key,
          box: {
            ...item.box,
            serverShapeId: assignedId,
            serverPayload: { id: assignedId, label_id: 2, frame: 0, type: 'rectangle', points: [10, 20, 60, 70] },
          },
        };
      }),
    }));

    const source: ViewerSource = {
      title: 'Test Job',
      images: [{ id: '0', key: '0', name: '000.png', frameId: 0, width: 200, height: 200 }],
      annotations: {
        labels: { car: '#ff0000', person: '#00ff00' },
        images: {
          '0': {
            id: 0,
            width: 200,
            height: 200,
            boxes: [{
              serverShapeId: 50,
              label: 'car',
              labelId: 1,
              xtl: 10,
              ytl: 10,
              xbr: 50,
              ybr: 50,
              serverPayload: { id: 50, label_id: 1, frame: 0, type: 'rectangle', points: [10, 10, 50, 50] },
            }],
          },
        },
      },
      labelOptions: [
        { id: 1, name: 'car', color: '#ff0000' },
        { id: 2, name: 'person', color: '#00ff00' },
      ],
      copyBoxToFrames: vi.fn(),
      createBox,
      deleteBoxes,
      restoreBoxes,
      getImage: vi.fn(() => createDeferred<Blob>().promise),
      dispose: vi.fn(),
    };

    return { source, createBox, deleteBoxes, restoreBoxes };
  }

  it('draws a box with the selected label, supports undo/redo, and deletes selected boxes immediately', async () => {
    const { source, createBox, deleteBoxes, restoreBoxes } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = shadow.querySelector('.viewer-stage') as HTMLDivElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200, x: 0, y: 0, toJSON: () => ({}),
    });

    // Activate Draw Box mode
    const drawBtn = shadow.querySelector('.box-draw-btn') as HTMLButtonElement;
    expect(drawBtn).not.toBeNull();
    drawBtn.click();
    await flush();

    // Select 'person' label and verify it persists to localStorage
    const select = shadow.querySelector('.viewer-label-select') as HTMLSelectElement;
    expect(select).not.toBeNull();
    select.value = 'person';
    select.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    await flush();
    expect(localStorage.getItem('imageview-last-draw-label')).toBe('person');

    // Drag to draw a box from (20, 30) to (120, 140)
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 120, clientY: 140, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mouseup', { clientX: 120, clientY: 140, bubbles: true, composed: true }));
    await flush();

    expect(createBox).toHaveBeenCalledTimes(1);
    expect(createBox).toHaveBeenCalledWith(expect.objectContaining({
      label: 'person',
      labelId: 2,
      xtl: 20,
      ytl: 30,
      xbr: 120,
      ybr: 140,
    }));
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);

    // Undo draw via Ctrl+Z -> deletes the drawn box (#101)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(deleteBoxes).toHaveBeenCalledTimes(1);
    expect(deleteBoxes.mock.calls[0][0].items[0].box.serverShapeId).toBe(101);
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);

    // Redo draw via Ctrl+Y -> restores the drawn box (#200)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(restoreBoxes).toHaveBeenCalledTimes(1);
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);

    // Switch back to Select mode via Esc, select the first box, and delete it immediately via Delete button
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    const firstBoxRect = shadow.querySelector('svg rect') as SVGRectElement;
    firstBoxRect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();

    const deleteBtn = shadow.querySelector('.box-delete-btn') as HTMLButtonElement;
    expect(deleteBtn.disabled).toBe(false);
    deleteBtn.click();
    await flush();

    expect(deleteBoxes).toHaveBeenCalledTimes(2);
    expect(deleteBoxes.mock.calls[1][0].items[0].box.serverShapeId).toBe(50);
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);

    // Undo the delete -> restores box #50 as new server shape (#201)
    const undoBtn = shadow.querySelectorAll('.box-history-btn')[0] as HTMLButtonElement;
    undoBtn.click();
    await flush();
    expect(restoreBoxes).toHaveBeenCalledTimes(2);
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);

    // Select the restored box (#201) and delete via Delete key, then undo with Ctrl+Z and redo with Ctrl+Shift+Z
    const restoredRect = shadow.querySelectorAll('svg rect')[1] as SVGRectElement;
    restoredRect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, composed: true }));
    await flush();
    expect(deleteBoxes).toHaveBeenCalledTimes(3);
    expect(deleteBoxes.mock.calls[2][0].items[0].box.serverShapeId).toBe(201);
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(restoreBoxes).toHaveBeenCalledTimes(3);
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Z', ctrlKey: true, shiftKey: true, bubbles: true, composed: true }));
    await flush();
    expect(deleteBoxes).toHaveBeenCalledTimes(4);
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);

    // Toggle Draw mode with B key
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, composed: true }));
    await flush();
    expect(drawBtn.getAttribute('aria-pressed')).toBe('true');
  });
});

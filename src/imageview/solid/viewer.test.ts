import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountViewer } from './entry.jsx';
import { translate } from '../../i18n/LocaleProvider';
import { saveImageViewShortcuts, resetImageViewShortcuts } from '../shortcuts';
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
    (host.shadowRoot?.activeElement as HTMLElement | null)?.blur?.();
    (document.activeElement as HTMLElement | null)?.blur?.();
    handle?.dispose();
    pane.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function createMockSource(frameCount = 1) {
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
    const updateBox = vi.fn(async ({ image, box, label, labelId, xtl, ytl, xbr, ybr }) => {
      const nextLabel = label ?? box.label;
      const nextLabelId = labelId ?? box.labelId ?? 1;
      return {
        box: {
          ...box,
          label: nextLabel,
          labelId: nextLabelId,
          xtl,
          ytl,
          xbr,
          ybr,
          serverPayload: {
            ...(box.serverPayload ?? {}),
            id: box.serverShapeId ?? 50,
            label_id: nextLabelId,
            frame: image.frameId ?? 0,
            type: 'rectangle',
            points: [xtl, ytl, xbr, ybr],
          },
        },
      };
    });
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

    const images = Array.from({ length: frameCount }, (_, idx) => ({
      id: String(idx),
      key: String(idx),
      name: `${String(idx).padStart(3, '0')}.png`,
      frameId: idx,
      width: 200,
      height: 200,
    }));

    const annotationImages = Object.fromEntries(images.map((img, idx) => [
      img.key,
      {
        id: idx,
        width: 200,
        height: 200,
        boxes: idx === 0
          ? [{
              serverShapeId: 50,
              label: 'car',
              labelId: 1,
              xtl: 10,
              ytl: 10,
              xbr: 50,
              ybr: 50,
              serverPayload: { id: 50, label_id: 1, frame: 0, type: 'rectangle', points: [10, 10, 50, 50] },
            }]
          : [],
      },
    ]));

    const source: ViewerSource = {
      title: 'Test Job',
      images,
      annotations: {
        labels: { car: '#ff0000', person: '#00ff00' },
        images: annotationImages,
      },
      labelOptions: [
        { id: 1, name: 'car', color: '#ff0000' },
        { id: 2, name: 'person', color: '#00ff00' },
      ],
      copyBoxToFrames: vi.fn(),
      createBox,
      updateBox,
      deleteBoxes,
      restoreBoxes,
      getImage: vi.fn(() => createDeferred<Blob>().promise),
      dispose: vi.fn(),
    };

    return { source, createBox, updateBox, deleteBoxes, restoreBoxes };
  }

  function mockStageBounds(shadow: ShadowRoot) {
    const stage = shadow.querySelector('.viewer-stage') as HTMLDivElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200, x: 0, y: 0, toJSON: () => ({}),
    });
    return stage;
  }

  async function pressCtrlS() {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
  }

  it('draws a box with the selected label locally, supports local undo/redo/delete, and syncs on Ctrl+S', async () => {
    const { source, createBox, deleteBoxes } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = shadow.querySelector('.viewer-stage') as HTMLDivElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200, x: 0, y: 0, toJSON: () => ({}),
    });

    // Redundant top-toolbar Draw Box button is removed
    expect(shadow.querySelector('.box-draw-btn')).toBeNull();

    // Enter Edit mode and activate Draw Box mode
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();
    const drawBtn = shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement;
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

    // CVAT-style 2-click draw: click start (20, 30), move cursor to (120, 140), click end (120, 140)
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    expect(createBox).not.toHaveBeenCalled();

    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 120, clientY: 140, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(2); // existing + live preview draft

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 120, clientY: 140, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 120, clientY: 140, bubbles: true, composed: true }));
    await flush();

    // Drawn box appears immediately in UI with 0 server calls until Ctrl+S
    expect(createBox).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect').length).toBe(2); // 2 boxes (no auto-select)
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Lưu (1)');

    expect(handle?.getEditState?.()).toMatchObject({ count: 1, saving: false });
    const dirtyUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);

    // Undo draw via Ctrl+Z -> removes local drawn box without calling server
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(deleteBoxes).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);
    expect(handle?.getEditState?.()?.count).toBe(0);
    const cleanUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);

    // Redo draw via Ctrl+Y -> restores local drawn box without calling server
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);

    // Switch back to Select mode via Esc, select the first box (#50), and delete it locally via Delete button
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    const firstBoxRect = shadow.querySelector('svg rect') as SVGRectElement;
    firstBoxRect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();

    const deleteBtn = shadow.querySelector('.box-delete-btn') as HTMLButtonElement;
    expect(deleteBtn.disabled).toBe(false);
    deleteBtn.click();
    await flush();

    expect(deleteBoxes).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);

    // Undo the delete -> restores box #50 locally
    const undoBtn = shadow.querySelectorAll('.box-history-btn')[0] as HTMLButtonElement;
    undoBtn.click();
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);

    // Select the restored box (#50) and delete via Delete key, then undo with Ctrl+Z and redo with Ctrl+Shift+Z
    const restoredRect = shadow.querySelectorAll('svg rect')[1] as SVGRectElement;
    restoredRect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Z', ctrlKey: true, shiftKey: true, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);

    // Press Ctrl+S -> syncs net changes: 1 created ('person') + 1 deleted (#50)
    await pressCtrlS();
    expect(createBox).toHaveBeenCalledTimes(1);
    expect(createBox).toHaveBeenCalledWith(expect.objectContaining({
      label: 'person',
      labelId: 2,
      xtl: 20,
      ytl: 30,
      xbr: 120,
      ybr: 140,
    }));
    expect(deleteBoxes).toHaveBeenCalledTimes(1);
    expect(deleteBoxes.mock.calls[0][0].items[0].box.serverShapeId).toBe(50);

    // Toggle Draw mode with B key
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, composed: true }));
    await flush();
    expect(drawBtn.getAttribute('aria-pressed')).toBe('true');

    // Start 2-click draft then cancel with Esc without creating
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 10, clientY: 10, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 60, clientY: 60, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    expect(createBox).toHaveBeenCalledTimes(1);
    expect(drawBtn.getAttribute('aria-pressed')).toBe('true');

    // Open Color settings popover and adjust sliders without stealing stage layout space
    const colorBtn = shadow.querySelector('.box-color-btn') as HTMLButtonElement;
    expect(colorBtn).not.toBeNull();
    colorBtn.click();
    await flush();
    const colorPopover = shadow.querySelector('.color-settings-popover');
    expect(colorPopover).not.toBeNull();

    const sliders = shadow.querySelectorAll('.color-slider-input') as NodeListOf<HTMLInputElement>;
    expect(sliders.length).toBe(6);
    sliders[0].value = '140';
    sliders[0].dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    sliders[1].value = '175';
    sliders[1].dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    sliders[3].value = '150';
    sliders[3].dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    await flush();

    const imgEl = shadow.querySelector('.viewer-image') as HTMLImageElement;
    expect(imgEl.style.filter).toContain('url(#viewer-color-gamma)');
    expect(imgEl.style.filter).toContain('brightness(140%)');
    expect(imgEl.style.filter).toContain('contrast(175%)');
    expect(shadow.querySelector('#viewer-color-gamma')).not.toBeNull();
    expect(JSON.parse(localStorage.getItem('imageview-color-settings') || '{}')).toMatchObject({
      brightness: 140,
      contrast: 175,
      gamma: 150,
    });

    const resetColorBtn = shadow.querySelector('.color-settings-reset') as HTMLButtonElement;
    resetColorBtn.click();
    await flush();
    expect(imgEl.style.filter).toBe('none');
  });

  it('closes color and copy popovers on Esc while inputs are focused and keeps searchInput Esc behavior', async () => {
    const { source } = createMockSource(2);
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    const colorBtn = shadow.querySelector('.box-color-btn') as HTMLButtonElement;
    colorBtn.click();
    await flush();

    const slider = shadow.querySelector('.color-slider-input') as HTMLInputElement;
    slider.focus();
    expect(shadow.activeElement).toBe(slider);

    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.color-settings-popover')).toBeNull();
    expect(shadow.activeElement).toBe(stage);

    colorBtn.click();
    await flush();
    const searchInput = shadow.querySelector('.viewer-search-input') as HTMLInputElement;
    searchInput.focus();
    expect(shadow.activeElement).toBe(searchInput);

    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    expect(shadow.activeElement).not.toBe(searchInput);
    expect(shadow.querySelector('.color-settings-popover')).not.toBeNull();

    (shadow.querySelector('.color-settings-close') as HTMLButtonElement).click();
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    (shadow.querySelector('svg rect') as SVGRectElement).dispatchEvent(
      new MouseEvent('click', { bubbles: true, composed: true }),
    );
    await flush();
    (shadow.querySelector('.box-copy-btn') as HTMLButtonElement).click();
    await flush();

    const copyInput = shadow.querySelector('#copy-frame-count') as HTMLInputElement;
    copyInput.focus();
    expect(shadow.activeElement).toBe(copyInput);

    copyInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.copy-box-popover')).toBeNull();
    expect(shadow.activeElement).toBe(stage);
  });

  it('cancels active 2-click draw draft on right-click and calls preventDefault on contextmenu', async () => {
    const { source, createBox } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();
    const drawBtn = shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement;
    drawBtn.click();
    await flush();

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 100, clientY: 120, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 2, clientX: 100, clientY: 120, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 2, clientX: 100, clientY: 120, bubbles: true, composed: true }));
    await flush();

    expect(createBox).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);
    expect(drawBtn.getAttribute('aria-pressed')).toBe('true');

    const draftContextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, composed: true });
    stage.dispatchEvent(draftContextMenu);
    expect(draftContextMenu.defaultPrevented).toBe(true);

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 2, clientX: 100, clientY: 120, bubbles: true, composed: true }));
    const normalContextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, composed: true });
    stage.dispatchEvent(normalContextMenu);
    expect(normalContextMenu.defaultPrevented).toBe(false);
  });

  it('preserves active 2-click draw draft across wheel zoom and Space+drag pan', async () => {
    const { source, createBox } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();
    (shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement).click();
    await flush();

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 100, clientY: 100, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);

    const wheelEvent = new WheelEvent('wheel', {
      deltaY: -100, clientX: 50, clientY: 50, bubbles: true, cancelable: true, composed: true,
    });
    stage.dispatchEvent(wheelEvent);
    await flush();
    expect(wheelEvent.defaultPrevented).toBe(true);
    expect(createBox).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);
    expect((shadow.querySelector('.viewer-zoom-value') as HTMLButtonElement).textContent).toBe('110%');

    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, composed: true }));
    await flush();
    expect(stage.style.cursor).toBe('grab');

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 102, clientY: 91, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 102, clientY: 91, bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true, composed: true }));
    await flush();

    expect(createBox).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);
    const container = shadow.querySelector('.viewer-image-container') as HTMLDivElement;
    const transformMatch = container.style.transform.match(
      /translate\(([-0-9.]+)px,\s*([-0-9.]+)px\)\s*scale\(([-0-9.]+)\)/,
    );
    expect(transformMatch).not.toBeNull();
    expect(Number(transformMatch![1])).toBeCloseTo(17, 5);
    expect(Number(transformMatch![2])).toBeCloseTo(6, 5);
    expect(Number(transformMatch![3])).toBeCloseTo(1.1, 5);

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 127, clientY: 138, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 127, clientY: 138, bubbles: true, composed: true }));
    await flush();

    expect(createBox).not.toHaveBeenCalled();
    await pressCtrlS();
    expect(createBox).toHaveBeenCalledTimes(1);
    expect(createBox).toHaveBeenCalledWith(expect.objectContaining({
      xtl: 20,
      ytl: 30,
      xbr: 100,
      ybr: 120,
    }));
  });

  it('cleans up active draw draft, listeners, and space-pan state when pane becomes hidden', async () => {
    const { source, createBox } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();
    (shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement).click();
    await flush();

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 80, clientY: 90, bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);
    expect(stage.style.cursor).toBe('grab');

    const removeSpy = vi.spyOn(window, 'removeEventListener');
    pane.hidden = true;
    await flush();

    expect(removeSpy).toHaveBeenCalledWith('mousemove', expect.any(Function));
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);
    expect(createBox).not.toHaveBeenCalled();

    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 150, clientY: 150, bubbles: true, composed: true }));
    pane.hidden = false;
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);
    expect(stage.style.cursor).toBe('crosshair');
  });

  it('exits drawMode synchronously on commit so user can immediately press N and draw Box 2 while Box 1 is syncing', async () => {
    const { source, createBox } = createMockSource();
    let resolveBox1!: () => void;
    const box1Gate = new Promise<void>((resolve) => {
      resolveBox1 = resolve;
    });
    let callCount = 0;
    createBox.mockImplementation(async ({ label, labelId, xtl, ytl, xbr, ybr }) => {
      callCount += 1;
      const id = 100 + callCount;
      if (callCount === 1) {
        await box1Gate;
      }
      return {
        box: {
          serverShapeId: id,
          label,
          labelId,
          xtl,
          ytl,
          xbr,
          ybr,
          serverPayload: { id, label_id: labelId, frame: 0, type: 'rectangle', points: [xtl, ytl, xbr, ybr] },
        },
      };
    });

    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    const drawBtn = shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement;
    drawBtn.click();
    await flush();
    expect(drawBtn.getAttribute('aria-pressed')).toBe('true');

    // Draw Box 1 while createBox for Box 1 remains unresolved
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 10, clientY: 10, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 10, clientY: 10, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 60, clientY: 60, bubbles: true, composed: true }));
    await flush();
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 60, clientY: 60, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 60, clientY: 60, bubbles: true, composed: true }));

    // drawMode must exit synchronously with 0 server calls
    expect(drawBtn.getAttribute('aria-pressed')).toBe('false');
    await flush();
    expect(createBox).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect').length).toBe(2); // existing + Box 1

    // Immediately press N to start Box 2 without waiting for any server sync
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
    await flush();
    expect(drawBtn.getAttribute('aria-pressed')).toBe('true');

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 140, clientY: 140, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(3); // existing + Box 1 + Box 2 draft

    // Finish Box 2
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 140, clientY: 140, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 140, clientY: 140, bubbles: true, composed: true }));
    expect(drawBtn.getAttribute('aria-pressed')).toBe('false');
    await flush();
    expect(createBox).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect').length).toBe(3); // existing + Box 1 + Box 2

    // Pressing Ctrl+S while Box 1 sync is still pending does not interfere; resolving sync completes cleanly
    await pressCtrlS();
    resolveBox1();
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(3); // existing + Box 1 + Box 2
  });

  it('persists saturation=0, falls back on malformed null/empty values, and resets on slider dblclick', async () => {
    const { source } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    let shadow = host.shadowRoot!;
    (shadow.querySelector('.box-color-btn') as HTMLButtonElement).click();
    await flush();

    let sliders = shadow.querySelectorAll('.color-slider-input') as NodeListOf<HTMLInputElement>;
    sliders[0].value = '140';
    sliders[0].dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    sliders[2].value = '0';
    sliders[2].dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    await flush();

    let imgEl = shadow.querySelector('.viewer-image') as HTMLImageElement;
    expect(imgEl.style.filter).toContain('brightness(140%)');
    expect(imgEl.style.filter).toContain('saturate(0%)');
    expect(JSON.parse(localStorage.getItem('imageview-color-settings') || '{}')).toEqual({
      brightness: 140,
      contrast: 100,
      saturation: 0,
      gamma: 100,
    });

    handle.dispose();
    handle = mountViewer(host, source);
    await flush();

    shadow = host.shadowRoot!;
    imgEl = shadow.querySelector('.viewer-image') as HTMLImageElement;
    expect(imgEl.style.filter).toContain('brightness(140%)');
    expect(imgEl.style.filter).toContain('saturate(0%)');

    (shadow.querySelector('.box-color-btn') as HTMLButtonElement).click();
    await flush();
    sliders = shadow.querySelectorAll('.color-slider-input') as NodeListOf<HTMLInputElement>;
    expect(sliders[2].value).toBe('0');

    sliders[2].dispatchEvent(new MouseEvent('dblclick', { bubbles: true, composed: true }));
    await flush();
    expect(sliders[2].value).toBe('100');
    expect(sliders[0].value).toBe('140');
    expect(imgEl.style.filter).toBe('brightness(140%)');

    handle.dispose();
    localStorage.setItem(
      'imageview-color-settings',
      JSON.stringify({ brightness: null, contrast: '', saturation: false, gamma: 150 }),
    );
    handle = mountViewer(host, source);
    await flush();

    shadow = host.shadowRoot!;
    imgEl = shadow.querySelector('.viewer-image') as HTMLImageElement;
    expect(imgEl.style.filter).toMatch(/^url\((["']?)#viewer-color-gamma\1\)$/);
    (shadow.querySelector('.box-color-btn') as HTMLButtonElement).click();
    await flush();
    sliders = shadow.querySelectorAll('.color-slider-input') as NodeListOf<HTMLInputElement>;
    expect(sliders[0].value).toBe('100');
    expect(sliders[1].value).toBe('100');
    expect(sliders[2].value).toBe('100');
    expect(sliders[3].value).toBe('150');
  });

  it('renders crisp non-scaling-stroke borders and 12px screen-space labels outside .viewer-image-container at high zoom', async () => {
    const { source } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    const container = shadow.querySelector('.viewer-image-container') as HTMLDivElement;

    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    // Zoom in 25 steps (1.1^25 ≈ 10.835 -> 1083% zoom) around (100, 100)
    for (let i = 0; i < 25; i++) {
      stage.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -100, clientX: 100, clientY: 100, bubbles: true, cancelable: true, composed: true,
      }));
    }
    await new Promise(requestAnimationFrame);
    await flush();

    expect((shadow.querySelector('.viewer-zoom-value') as HTMLButtonElement).textContent).toBe('1083%');

    const containerMatch = container.style.transform.match(
      /translate\(([-0-9.]+)px,\s*([-0-9.]+)px\)\s*scale\(([-0-9.]+)\)/,
    );
    expect(containerMatch).not.toBeNull();
    const panX = Number(containerMatch![1]);
    const panY = Number(containerMatch![2]);
    const scale = Number(containerMatch![3]);
    expect(scale).toBeGreaterThan(10);

    const svg = shadow.querySelector('svg.viewer-annotations') as SVGSVGElement;
    expect(svg).not.toBeNull();
    expect(svg.parentElement).toBe(stage);
    expect(container.contains(svg)).toBe(false);
    expect(svg.getAttribute('viewBox')).toBeNull();
    expect(svg.style.transform).toBe('');
    expect(svg.style.position).toBe('absolute');
    expect(svg.style.zIndex).toBe('3');
    expect(svg.style.pointerEvents).toBe('none');
    expect(svg.style.filter).toBe('');

    const groups = Array.from(svg.children).filter((el) => el.tagName.toLowerCase() === 'g');
    expect(groups.length).toBe(2);
    const geomGroup = groups[0] as SVGGElement;
    const labelGroup = groups[1] as SVGGElement;
    expect(labelGroup.getAttribute('transform')).toBeNull();

    const gMatch = (geomGroup.getAttribute('transform') || '').match(
      /translate\(([-0-9.]+),\s*([-0-9.]+)\)\s*scale\(([-0-9.]+),\s*([-0-9.]+)\)/,
    );
    expect(gMatch).not.toBeNull();
    expect(Number(gMatch![1])).toBeCloseTo(panX, 5);
    expect(Number(gMatch![2])).toBeCloseTo(panY, 5);
    expect(Number(gMatch![3])).toBeCloseTo(scale, 5);
    expect(Number(gMatch![4])).toBeCloseTo(scale, 5);

    const boxRect = geomGroup.querySelector('rect') as SVGRectElement;
    expect(boxRect.getAttribute('x')).toBe('10');
    expect(boxRect.getAttribute('y')).toBe('10');
    expect(boxRect.getAttribute('width')).toBe('40');
    expect(boxRect.getAttribute('height')).toBe('40');
    expect(boxRect.getAttribute('vector-effect')).toBe('non-scaling-stroke');
    expect(boxRect.getAttribute('stroke-width')).toBe('0.75');

    const boxLabel = labelGroup.querySelector('text') as SVGTextElement;
    expect(boxLabel.textContent).toBe('car');
    expect(boxLabel.style.fontSize).toBe('11px');
    expect(boxLabel.style.strokeWidth).toBe('2.25px');
    expect(Number(boxLabel.getAttribute('x'))).toBeCloseTo(panX + 10 * scale, 5);
    expect(Number(boxLabel.getAttribute('y'))).toBeCloseTo(panY + 10 * scale - 3, 5);

    // Selecting the box updates stroke-width to 1.25 and keeps dashed overlay crisp in screen pixels
    boxRect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();

    const rectsAfterSelect = geomGroup.querySelectorAll('rect');
    expect(rectsAfterSelect.length).toBe(2);
    expect(rectsAfterSelect[0].getAttribute('stroke-width')).toBe('1.25');
    expect(rectsAfterSelect[0].getAttribute('vector-effect')).toBe('non-scaling-stroke');
    expect(rectsAfterSelect[1].getAttribute('vector-effect')).toBe('non-scaling-stroke');
    expect(rectsAfterSelect[1].getAttribute('stroke-width')).toBe('0.75');
    expect(rectsAfterSelect[1].getAttribute('stroke-dasharray')).toBe('6 4');

    // Crosshair lines and drawDraft also stay in geomGroup with non-scaling-stroke
    (shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement).click();
    await flush();
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 110, clientY: 120, bubbles: true, composed: true }));
    await flush();

    const crosshairs = geomGroup.querySelectorAll('line');
    expect(crosshairs.length).toBe(2);
    expect(shadow.querySelectorAll('svg line').length).toBe(2);
    expect(crosshairs[0].getAttribute('vector-effect')).toBe('non-scaling-stroke');
    expect(crosshairs[0].getAttribute('stroke-width')).toBe('0.75');
    expect(crosshairs[0].getAttribute('stroke')).toBe('#ef4444');
    expect(crosshairs[1].getAttribute('vector-effect')).toBe('non-scaling-stroke');
    expect(crosshairs[1].getAttribute('stroke-width')).toBe('0.75');
    expect(crosshairs[1].getAttribute('stroke')).toBe('#ef4444');

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 110, clientY: 120, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 110, clientY: 120, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 164, clientY: 174, bubbles: true, composed: true }));
    await flush();

    const draftRect = geomGroup.querySelectorAll('rect')[1] as SVGRectElement;
    expect(draftRect.getAttribute('vector-effect')).toBe('non-scaling-stroke');
    expect(draftRect.getAttribute('stroke-width')).toBe('1');
    expect(draftRect.getAttribute('stroke-dasharray')).toBe('6 3');
    const draftLabel = labelGroup.querySelectorAll('text')[1] as SVGTextElement;
    expect(draftLabel.style.fontSize).toBe('11px');
    expect(draftLabel.style.strokeWidth).toBe('2.25px');
  });

  it('scales annotation <g> by containerW/viewW and containerH/viewH when preview size differs from annotation size', async () => {
    const { source } = createMockSource();
    source.images[0].width = 100;
    source.images[0].height = 100;
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    for (let i = 0; i < 25; i++) {
      stage.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -100, clientX: 100, clientY: 100, bubbles: true, cancelable: true, composed: true,
      }));
    }
    await new Promise(requestAnimationFrame);
    await flush();

    const container = shadow.querySelector('.viewer-image-container') as HTMLDivElement;
    const containerMatch = container.style.transform.match(
      /translate\(([-0-9.]+)px,\s*([-0-9.]+)px\)\s*scale\(([-0-9.]+)\)/,
    );
    const panX = Number(containerMatch![1]);
    const panY = Number(containerMatch![2]);
    const scale = Number(containerMatch![3]);

    const svg = shadow.querySelector('svg.viewer-annotations') as SVGSVGElement;
    const geomGroup = Array.from(svg.children).find((el) => el.tagName.toLowerCase() === 'g') as SVGGElement;
    const gMatch = (geomGroup.getAttribute('transform') || '').match(
      /translate\(([-0-9.]+),\s*([-0-9.]+)\)\s*scale\(([-0-9.]+),\s*([-0-9.]+)\)/,
    );
    expect(gMatch).not.toBeNull();
    expect(Number(gMatch![1])).toBeCloseTo(panX, 5);
    expect(Number(gMatch![2])).toBeCloseTo(panY, 5);
    expect(Number(gMatch![3])).toBeCloseTo(scale * 0.5, 5);
    expect(Number(gMatch![4])).toBeCloseTo(scale * 0.5, 5);

    const label = svg.querySelector('text') as SVGTextElement;
    expect(Number(label.getAttribute('x'))).toBeCloseTo(panX + 10 * (scale * 0.5), 5);
    expect(Number(label.getAttribute('y'))).toBeCloseTo(panY + 10 * (scale * 0.5) - 3, 5);
  });

  it('renders 8 resize handles on selection, resizes with live preview and bounds clamping, supports Esc cancel and Ctrl+Z/Ctrl+Y', async () => {
    const { source, updateBox } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    mockStageBounds(shadow);

    // Show boxes
    const toggleBtn = shadow.querySelector('.box-toggle-btn') as HTMLButtonElement;
    toggleBtn.click();
    await flush();

    // No handles before selecting a box
    expect(shadow.querySelectorAll('svg rect.resize-handle').length).toBe(0);

    // Select the box (10, 10, 50, 50)
    const boxRect = shadow.querySelector('svg rect') as SVGRectElement;
    boxRect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();

    const handles = shadow.querySelectorAll('svg rect.resize-handle');
    expect(handles.length).toBe(8);
    expect(Array.from(handles).map((el) => el.getAttribute('data-handle'))).toEqual([
      'nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w',
    ]);

    // 1. Start dragging SE handle and cancel with Esc -> updateBox NOT called
    const seHandle = shadow.querySelector('svg rect.resize-handle[data-handle="se"]') as SVGRectElement;
    seHandle.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 50, clientY: 50, bubbles: true, composed: true }));
    await flush();

    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 120, clientY: 130, bubbles: true }));
    await flush();
    expect(shadow.textContent).toContain('car · 110×120');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    expect(updateBox).not.toHaveBeenCalled();

    // 2. Drag SE handle beyond image bounds (250, 260) -> clamps to (200, 200) and commits on mouseup
    seHandle.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 50, clientY: 50, bubbles: true, composed: true }));
    await flush();
    // Release before the next paint must commit the last queued sample.
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 70, clientY: 80, bubbles: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 250, clientY: 260, bubbles: true }));
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 250, clientY: 260, bubbles: true }));
    await flush();

    expect(updateBox).not.toHaveBeenCalled();
    const updatedRect = shadow.querySelector('svg rect') as SVGRectElement;
    expect(updatedRect.getAttribute('width')).toBe('190');
    expect(updatedRect.getAttribute('height')).toBe('190');

    // 3. Undo with Ctrl+Z -> reverts locally to (10, 10, 50, 50)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(updateBox).not.toHaveBeenCalled();
    expect((shadow.querySelector('svg rect') as SVGRectElement).getAttribute('width')).toBe('40');

    // 4. Redo with Ctrl+Y -> re-applies (10, 10, 200, 200) locally, then Ctrl+S syncs
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(updateBox).not.toHaveBeenCalled();
    expect((shadow.querySelector('svg rect') as SVGRectElement).getAttribute('width')).toBe('190');

    await pressCtrlS();
    expect(updateBox).toHaveBeenCalledTimes(1);
    expect(updateBox.mock.calls[0][0]).toMatchObject({
      xtl: 10,
      ytl: 10,
      xbr: 200,
      ybr: 200,
    });
  });

  it('auto-exits draw mode after 1 box drawn via N shortcut without auto-selecting it, and shows handles on hover for resizing', async () => {
    const { source, createBox, updateBox } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);

    // Activate Draw Box mode with N key
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
    await flush();
    const drawBtn = shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement;
    expect(drawBtn.getAttribute('aria-pressed')).toBe('true');

    // Draw a box from (20, 30) to (100, 110)
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 100, clientY: 110, bubbles: true, composed: true }));
    await flush();
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 100, clientY: 110, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 100, clientY: 110, bubbles: true, composed: true }));
    await flush();

    expect(createBox).not.toHaveBeenCalled();
    // Auto-exits drawMode after 1 box and does NOT auto-select the box
    expect(drawBtn.getAttribute('aria-pressed')).toBe('false');
    expect(shadow.querySelectorAll('svg rect.resize-handle').length).toBe(0);

    // Hovering over the newly drawn box (20, 30, 100, 110) shows its 8 resize handles
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 60, clientY: 70, bubbles: true, composed: true }));
    await flush();

    const handles = shadow.querySelectorAll('svg rect.resize-handle');
    expect(handles.length).toBe(8);

    // Drag SE handle from (100, 110) to (150, 160) immediately with 0 server calls
    const seHandle = shadow.querySelector('svg rect.resize-handle[data-handle="se"]') as SVGRectElement;
    seHandle.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 100, clientY: 110, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 150, clientY: 160, bubbles: true }));
    await flush();
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 150, clientY: 160, bubbles: true }));
    await flush();

    expect(updateBox).not.toHaveBeenCalled();
    const drawnRect = shadow.querySelectorAll('svg rect')[1] as SVGRectElement;
    expect(drawnRect.getAttribute('width')).toBe('130');
    expect(drawnRect.getAttribute('height')).toBe('130');

    // Ctrl+S syncs the final resized coordinates as 1 created box
    await pressCtrlS();
    expect(createBox).toHaveBeenCalledTimes(1);
    expect(createBox.mock.calls[0][0]).toMatchObject({
      xtl: 20,
      ytl: 30,
      xbr: 150,
      ybr: 160,
    });
  });

  it('shows 8 resize handles on hover without selecting and resizes directly on handle drag', async () => {
    const { source, updateBox } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);

    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();
    expect(shadow.querySelectorAll('svg rect.resize-handle').length).toBe(0);

    // Hover over box (10, 10, 50, 50) without clicking
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 30, clientY: 30, bubbles: true, composed: true }));
    await flush();

    const handles = shadow.querySelectorAll('svg rect.resize-handle');
    expect(handles.length).toBe(8);

    // Drag SE handle directly from hovered state
    const seHandle = shadow.querySelector('svg rect.resize-handle[data-handle="se"]') as SVGRectElement;
    seHandle.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 50, clientY: 50, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 90, clientY: 80, bubbles: true }));
    await flush();
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 90, clientY: 80, bubbles: true }));
    await flush();

    expect(updateBox).not.toHaveBeenCalled();
    await pressCtrlS();
    expect(updateBox).toHaveBeenCalledTimes(1);
    expect(updateBox.mock.calls[0][0]).toMatchObject({
      xtl: 10,
      ytl: 10,
      xbr: 90,
      ybr: 80,
    });
  });

  it('moves box by dragging body with clamping and supports Undo/Redo', async () => {
    const { source, updateBox } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    mockStageBounds(shadow);

    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    const boxRect = shadow.querySelector('svg rect') as SVGRectElement;
    // Drag box (10, 10, 50, 50) by (+180, +170) -> clamped to (160, 160, 200, 200) preserving 40x40 size
    boxRect.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 25, clientY: 25, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 205, clientY: 195, bubbles: true }));
    await flush();
    expect(shadow.textContent).toContain('car · 40×40');

    window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 205, clientY: 195, bubbles: true }));
    await flush();

    expect(updateBox).not.toHaveBeenCalled();
    expect((shadow.querySelector('svg rect') as SVGRectElement).getAttribute('x')).toBe('160');

    // Undo move via Ctrl+Z -> reverts locally to (10, 10, 50, 50)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(updateBox).not.toHaveBeenCalled();
    expect((shadow.querySelector('svg rect') as SVGRectElement).getAttribute('x')).toBe('10');

    // Redo move via Ctrl+Y -> re-applies (160, 160, 200, 200) locally, then Ctrl+S syncs
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(updateBox).not.toHaveBeenCalled();
    expect((shadow.querySelector('svg rect') as SVGRectElement).getAttribute('x')).toBe('160');

    await pressCtrlS();
    expect(updateBox).toHaveBeenCalledTimes(1);
    expect(updateBox.mock.calls[0][0]).toMatchObject({
      xtl: 160,
      ytl: 160,
      xbr: 200,
      ybr: 200,
    });
  });

  it('allows drawing a box outside image bounds and clamps to image edges on commit', async () => {
    const { source, createBox } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
    await flush();

    // Start outside top-left (-20, -10) and drag outside bottom-right (240, 230)
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: -20, clientY: -10, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: -20, clientY: -10, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 240, clientY: 230, bubbles: true, composed: true }));
    await flush();

    // Preview rect extends beyond the 200x200 image bounds while drawing
    const previewRect = Array.from(shadow.querySelectorAll('svg rect')).find((r) =>
      r.getAttribute('stroke-dasharray') === '6 3',
    ) as SVGRectElement;
    expect(previewRect).toBeTruthy();
    expect(previewRect.getAttribute('x')).toBe('-20');
    expect(previewRect.getAttribute('y')).toBe('-10');
    expect(previewRect.getAttribute('width')).toBe('260');
    expect(previewRect.getAttribute('height')).toBe('240');

    // Second click commits and snaps to [0, 200] x [0, 200]
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 240, clientY: 230, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 240, clientY: 230, bubbles: true, composed: true }));
    await flush();

    expect(createBox).not.toHaveBeenCalled();
    await pressCtrlS();
    expect(createBox).toHaveBeenCalledTimes(1);
    expect(createBox.mock.calls[0][0]).toMatchObject({
      xtl: 0,
      ytl: 0,
      xbr: 200,
      ybr: 200,
    });
  });

  it('allows dragging resize handle outside image bounds and clamps to image edges on release', async () => {
    const { source, updateBox } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);

    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    // Hover over box (10, 10, 50, 50) to show resize handles
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 30, clientY: 30, bubbles: true, composed: true }));
    await flush();

    const seHandle = shadow.querySelector('svg rect.resize-handle[data-handle="se"]') as SVGRectElement;
    seHandle.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 50, clientY: 50, bubbles: true, composed: true }));
    await flush();

    // Drag SE handle outside the 200x200 image bounds to (250, 260)
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 250, clientY: 260, bubbles: true }));
    await flush();
    expect(shadow.textContent).toContain('car · 240×250');

    // Release clamps back to (10, 10, 200, 200)
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 250, clientY: 260, bubbles: true }));
    await flush();

    expect(updateBox).not.toHaveBeenCalled();
    await pressCtrlS();
    expect(updateBox).toHaveBeenCalledTimes(1);
    expect(updateBox.mock.calls[0][0]).toMatchObject({
      xtl: 10,
      ytl: 10,
      xbr: 200,
      ybr: 200,
    });
  });

  it('deletes hovered box with Delete key without prior click selection', async () => {
    const { source, deleteBoxes } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);

    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    // Hover over box (10, 10, 50, 50)
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    await flush();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, composed: true }));
    await flush();

    expect(deleteBoxes).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect').length).toBe(0);

    await pressCtrlS();
    expect(deleteBoxes).toHaveBeenCalledTimes(1);
    expect(deleteBoxes.mock.calls[0][0].items[0].box.serverShapeId).toBe(50);
  });

  it('toggles fullscreen via .viewer-fullscreen-btn and syncs aria-pressed on fullscreenchange', async () => {
    const { source } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const viewerShell = shadow.querySelector('.viewer-shell') as HTMLElement;
    const fullscreenBtn = shadow.querySelector('.viewer-fullscreen-btn') as HTMLButtonElement;
    expect(fullscreenBtn).toBeTruthy();
    expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('false');
    expect(fullscreenBtn.getAttribute('aria-label')).toBe('Toàn màn hình');

    let currentFullscreenElement: Element | null = null;
    const requestFullscreen = vi.fn(async () => {
      currentFullscreenElement = viewerShell;
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    const exitFullscreen = vi.fn(async () => {
      currentFullscreenElement = null;
      document.dispatchEvent(new Event('fullscreenchange'));
    });

    Object.defineProperty(viewerShell, 'requestFullscreen', {
      configurable: true,
      value: requestFullscreen,
    });
    const originalFullscreenDesc = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    const originalExitFullscreenDesc = Object.getOwnPropertyDescriptor(document, 'exitFullscreen');
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => currentFullscreenElement,
    });
    Object.defineProperty(document, 'exitFullscreen', {
      configurable: true,
      value: exitFullscreen,
    });

    try {
      fullscreenBtn.click();
      await flush();

      expect(requestFullscreen).toHaveBeenCalledTimes(1);
      expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('true');
      expect(fullscreenBtn.getAttribute('aria-label')).toBe('Thoát toàn màn hình');

      fullscreenBtn.click();
      await flush();

      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('false');
      expect(fullscreenBtn.getAttribute('aria-label')).toBe('Toàn màn hình');
    } finally {
      if (originalFullscreenDesc) {
        Object.defineProperty(document, 'fullscreenElement', originalFullscreenDesc);
      } else {
        delete (document as unknown as Record<string, unknown>).fullscreenElement;
      }
      if (originalExitFullscreenDesc) {
        Object.defineProperty(document, 'exitFullscreen', originalExitFullscreenDesc);
      } else {
        delete (document as unknown as Record<string, unknown>).exitFullscreen;
      }
    }
  });

  it('locks Escape key on fullscreen enter, unlocks on exit, cancels drawDraft before exiting fullscreen, and exits fullscreen when idle', async () => {
    const { source } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const viewerShell = shadow.querySelector('.viewer-shell') as HTMLElement;
    const stage = shadow.querySelector('.viewer-stage') as HTMLDivElement;
    const fullscreenBtn = shadow.querySelector('.viewer-fullscreen-btn') as HTMLButtonElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200, x: 0, y: 0, toJSON: () => ({}),
    });

    let currentFullscreenElement: Element | null = null;
    const requestFullscreen = vi.fn(async () => {
      currentFullscreenElement = viewerShell;
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    const exitFullscreen = vi.fn(async () => {
      currentFullscreenElement = null;
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    const keyboardLock = vi.fn(async () => undefined);
    const keyboardUnlock = vi.fn();

    Object.defineProperty(viewerShell, 'requestFullscreen', {
      configurable: true,
      value: requestFullscreen,
    });
    const originalFullscreenDesc = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    const originalExitFullscreenDesc = Object.getOwnPropertyDescriptor(document, 'exitFullscreen');
    const originalKeyboardDesc = Object.getOwnPropertyDescriptor(navigator, 'keyboard');
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => currentFullscreenElement,
    });
    Object.defineProperty(document, 'exitFullscreen', {
      configurable: true,
      value: exitFullscreen,
    });
    Object.defineProperty(navigator, 'keyboard', {
      configurable: true,
      value: { lock: keyboardLock, unlock: keyboardUnlock },
    });

    try {
      fullscreenBtn.click();
      await flush();

      expect(requestFullscreen).toHaveBeenCalledTimes(1);
      expect(keyboardLock).toHaveBeenCalledWith(['Escape']);
      expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('true');

      // Enter Edit mode and Draw mode, start a 2-click drawDraft
      (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
      await flush();
      (shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement).click();
      await flush();

      stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 120, clientY: 140, bubbles: true, composed: true }));
      await flush();
      expect(shadow.querySelectorAll('svg rect').length).toBe(2); // existing + drawDraft

      // First Escape cancels drawDraft only and does NOT exit fullscreen
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
      await flush();
      expect(shadow.querySelectorAll('svg rect').length).toBe(1);
      expect(exitFullscreen).not.toHaveBeenCalled();
      expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('true');

      // Second Escape exits drawMode and still does NOT exit fullscreen
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
      await flush();
      expect(exitFullscreen).not.toHaveBeenCalled();
      expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('true');

      // Third Escape when idle exits fullscreen and unlocks keyboard
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
      await flush();
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(keyboardUnlock).toHaveBeenCalled();
      expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('false');
    } finally {
      if (originalFullscreenDesc) {
        Object.defineProperty(document, 'fullscreenElement', originalFullscreenDesc);
      } else {
        delete (document as unknown as Record<string, unknown>).fullscreenElement;
      }
      if (originalExitFullscreenDesc) {
        Object.defineProperty(document, 'exitFullscreen', originalExitFullscreenDesc);
      } else {
        delete (document as unknown as Record<string, unknown>).exitFullscreen;
      }
      if (originalKeyboardDesc) {
        Object.defineProperty(navigator, 'keyboard', originalKeyboardDesc);
      } else {
        delete (navigator as unknown as Record<string, unknown>).keyboard;
      }
    }
  });

  it('hides only hovered or selected box with H key and restores with T+H or .box-unhide-btn', async () => {
    const { source, deleteBoxes } = createMockSource();
    source.annotations.images['0'].boxes.push({
      serverShapeId: 51,
      label: 'person',
      labelId: 2,
      xtl: 100,
      ytl: 100,
      xbr: 150,
      ybr: 150,
      serverPayload: { id: 51, label_id: 2, frame: 0, type: 'rectangle', points: [100, 100, 150, 150] },
    });

    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);

    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(2);
    expect(Array.from(shadow.querySelectorAll('svg text')).map((el) => el.textContent)).toEqual(['car', 'person']);

    // Hover over 'car' (10, 10, 50, 50) and press 'h' -> hides ONLY 'car'
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);
    expect(Array.from(shadow.querySelectorAll('svg text')).map((el) => el.textContent)).toEqual(['person']);
    const unhideBtn = shadow.querySelector('.box-unhide-btn') as HTMLButtonElement;
    expect(unhideBtn).toBeTruthy();
    expect(unhideBtn.textContent).toContain('Hiện 1 box ẩn (T + H)');

    // Hidden box must not be hovered or deleted at (25, 25)
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, composed: true }));
    await flush();
    expect(deleteBoxes).not.toHaveBeenCalled();

    // Move cursor to empty area and press plain 'h' -> must NOT unhide hidden boxes
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 180, clientY: 180, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);
    expect(Array.from(shadow.querySelectorAll('svg text')).map((el) => el.textContent)).toEqual(['person']);
    expect(shadow.querySelector('.box-unhide-btn')).toBeTruthy();

    // Press T+H twice (hide remaining, then reveal all) with no box hovered -> restores all hidden boxes on frame
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(0);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(2);
    expect(Array.from(shadow.querySelectorAll('svg text')).map((el) => el.textContent)).toEqual(['car', 'person']);
    expect(shadow.querySelector('.box-unhide-btn')).toBeNull();

    // Click to select 'person' (second rect), press 'h' -> hides ONLY 'person'
    const rects = shadow.querySelectorAll('svg rect:not(.resize-handle)');
    (rects[1] as SVGRectElement).dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);
    expect(Array.from(shadow.querySelectorAll('svg text')).map((el) => el.textContent)).toEqual(['car']);
    expect(shadow.querySelector('.box-unhide-btn')).toBeTruthy();

    // Press T+H twice -> restores all hidden boxes even if another box is hovered
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(2);
    expect(shadow.querySelector('.box-unhide-btn')).toBeNull();

    // Hide 'car' again and click .box-unhide-btn -> restores all hidden boxes
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    // Repeated pointer moves are sampled on the next animation frame.
    await vi.waitFor(() => {
      expect(shadow.querySelector('.viewer-object.is-hovered .viewer-object-label')?.textContent).toBe('car');
    });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);

    (shadow.querySelector('.box-unhide-btn') as HTMLButtonElement).click();
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(2);
    expect(shadow.querySelector('.box-unhide-btn')).toBeNull();
  });

  it('toggles Hide/Show All Boxes with T+H (held or sequential) while keeping H strictly for individual boxes and preserving draw mode/draft', async () => {
    const { source } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    const toggleBtn = shadow.querySelector('.box-toggle-btn') as HTMLButtonElement;

    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
    expect(toggleBtn.textContent?.trim()).toBe('Chỉnh sửa');
    expect(toggleBtn.title).toBe('Bật chế độ chỉnh sửa & hiện các box annotation');

    // Sequential T then H (keydown t -> keyup t -> keydown h) turns Edit mode ON when it was OFF
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    await flush();

    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(toggleBtn.textContent?.trim()).toBe('Đang chỉnh sửa');
    expect(toggleBtn.title).toBe('Thoát chế độ chỉnh sửa & ẩn các box annotation');
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);

    // Pressing H alone while hovering a box hides ONLY that individual box and does NOT toggle showBoxes
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    await flush();

    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(0);
    expect(shadow.querySelector('.box-unhide-btn')).toBeTruthy();

    // Pressing H alone on empty area does NOT restore the individual box and does NOT toggle showBoxes
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 180, clientY: 180, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    await flush();

    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(0);
    expect(shadow.querySelector('.box-unhide-btn')).toBeTruthy();

    // Pressing T+H restores the individual box and still does NOT toggle showBoxes
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();

    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);
    expect(shadow.querySelector('.box-unhide-btn')).toBeNull();

    // Activate drawMode (N) and start a drawDraft before pressing T+H
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
    await flush();
    const drawBtn = shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement;
    expect(drawBtn.classList.contains('active')).toBe(true);
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 130, clientY: 130, bubbles: true, composed: true }));
    await flush();
    // 1 existing box + 1 drawDraft preview rect
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(2);

    // Holding T + pressing H hides all existing boxes while keeping Edit mode, drawMode, and drawDraft active
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();

    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(toggleBtn.textContent?.trim()).toBe('Đang chỉnh sửa');
    expect(drawBtn.classList.contains('active')).toBe(true);
    // Existing box is hidden, drawDraft preview rect remains rendered
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);
    const unhideAllBtn = shadow.querySelector('.box-unhide-btn') as HTMLButtonElement;
    expect(unhideAllBtn).toBeTruthy();
    expect(unhideAllBtn.textContent).toContain('Hiện 1 box ẩn (T + H)');

    // Finish drawing (Escape cancels draft & drawMode for clean state check)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(0);

    // Pressing T+H again restores all existing boxes
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();

    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);
    expect(shadow.querySelector('.box-unhide-btn')).toBeNull();

    // Pressing T+H to hide again, then clicking .box-unhide-btn restores all boxes
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(0);
    (shadow.querySelector('.box-unhide-btn') as HTMLButtonElement).click();
    await flush();
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);
    expect(shadow.querySelector('.box-unhide-btn')).toBeNull();
  });

  it('keeps newly drawn boxes visible when T+H hide-all is active and reveals all boxes on next T+H', async () => {
    const { source, createBox } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);

    // Press T+H to hide existing box ('car')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(0);
    expect(shadow.querySelector('.box-unhide-btn')?.textContent).toContain('Hiện 1 box ẩn (T + H)');

    // Activate Draw Box mode (N) and draw a new box while T+H hide-all is active
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
    await flush();
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 140, clientY: 140, bubbles: true, composed: true }));
    await flush();
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 140, clientY: 140, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 140, clientY: 140, bubbles: true, composed: true }));
    await flush();

    expect(createBox).not.toHaveBeenCalled();
    // Newly drawn box is immediately visible while old box ('car') remains hidden
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);
    expect(shadow.querySelector('.box-unhide-btn')?.textContent).toContain('Hiện 1 box ẩn (T + H)');

    await pressCtrlS();
    expect(createBox).toHaveBeenCalledTimes(1);

    // Press T+H again -> reveals all boxes (both old and newly drawn)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(2);
    expect(shadow.querySelector('.box-unhide-btn')).toBeNull();
  });

  it('unifies T+H Show All with individually H-hidden boxes', async () => {
    const { source } = createMockSource();
    source.annotations.images['0'].boxes.push({
      serverShapeId: 51,
      label: 'person',
      labelId: 2,
      xtl: 100,
      ytl: 100,
      xbr: 150,
      ybr: 150,
      serverPayload: { id: 51, label_id: 2, frame: 0, type: 'rectangle', points: [100, 100, 150, 150] },
    });

    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(2);

    // Hide Box 1 ('car') individually with H
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);
    expect(Array.from(shadow.querySelectorAll('svg text')).map((el) => el.textContent)).toEqual(['person']);
    expect(shadow.querySelector('.box-unhide-btn')?.textContent).toContain('Hiện 1 box ẩn (T + H)');

    // Press T+H -> hides remaining box ('person') too
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(0);
    expect(shadow.querySelector('.box-unhide-btn')?.textContent).toContain('Hiện 2 box ẩn (T + H)');

    // Press T+H again -> reveals ALL boxes including individually H-hidden Box 1 (without Shift+H)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(2);
    expect(Array.from(shadow.querySelectorAll('svg text')).map((el) => el.textContent)).toEqual(['car', 'person']);
    expect(shadow.querySelector('.box-unhide-btn')).toBeNull();
  });

  it('scrubs by display index and keeps the frame slider in sync with previous/next navigation', async () => {
    const { source } = createMockSource(3);
    source.onIndexChange = vi.fn();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const slider = shadow.querySelector<HTMLInputElement>('.viewer-frame-slider')!;
    const previous = shadow.querySelector<HTMLButtonElement>('[aria-label="Ảnh trước"]')!;
    const next = shadow.querySelector<HTMLButtonElement>('[aria-label="Ảnh tiếp theo"]')!;
    expect(slider.type).toBe('range');
    expect([slider.min, slider.max, slider.value]).toEqual(['0', '2', '0']);

    slider.value = '2';
    slider.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    await flush();
    expect(source.onIndexChange).toHaveBeenLastCalledWith(2);
    expect(source.getImage).toHaveBeenCalledWith('2', expect.objectContaining({ priority: true }));
    expect(next.disabled).toBe(true);

    previous.click();
    await flush();
    expect(slider.value).toBe('1');
    expect(next.disabled).toBe(false);
    next.click();
    await flush();
    expect(slider.value).toBe('2');
  });

  it('toggles server sort order, keeps active image selected, and restores source order', async () => {
    const { source } = createMockSource(3);
    const onIndexChange = vi.fn();
    source.onIndexChange = onIndexChange;
    source.images = [
      { id: 'b', key: 'b', name: 'b.png', frameId: 2, width: 200, height: 200 },
      { id: 'a', key: 'a', name: 'a.png', frameId: 0, width: 200, height: 200 },
      { id: 'c', key: 'c', name: 'c.png', frameId: 1, width: 200, height: 200 },
    ];
    source.annotations = {
      labels: { car: '#ff0000', person: '#00ff00' },
      images: {
        b: { id: 2, width: 200, height: 200, boxes: [] },
        a: { id: 0, width: 200, height: 200, boxes: [] },
        c: { id: 1, width: 200, height: 200, boxes: [] },
      },
    };

    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const sortBtn = shadow.querySelector('.viewer-sort-btn') as HTMLButtonElement;
    const prevBtn = shadow.querySelector('[aria-label="Ảnh trước"]') as HTMLButtonElement;
    const nextBtn = shadow.querySelector('[aria-label="Ảnh tiếp theo"]') as HTMLButtonElement;
    const getFilename = () => shadow.querySelector('.viewer-filename')?.textContent?.trim();
    const getCounter = () => shadow.querySelector('.viewer-counter')?.textContent?.replace(/\s+/g, ' ').trim();
    const getImageMock = source.getImage as ReturnType<typeof vi.fn>;

    expect(sortBtn).toBeTruthy();
    expect(sortBtn.getAttribute('aria-pressed')).toBe('false');
    expect(sortBtn.classList.contains('active')).toBe(false);
    expect(getFilename()).toBe('b.png');
    expect(getCounter()).toBe('1 / 3');
    expect(getImageMock).toHaveBeenCalledWith('b', expect.objectContaining({ priority: true }));

    // Default source order navigation: b.png (0) -> a.png (1) -> b.png (0)
    getImageMock.mockClear();
    onIndexChange.mockClear();
    nextBtn.click();
    await flush();
    expect(getCounter()).toBe('2 / 3');
    expect(onIndexChange).toHaveBeenLastCalledWith(1);
    expect(getImageMock).toHaveBeenCalledWith('a', expect.objectContaining({ priority: true }));

    prevBtn.click();
    await flush();
    expect(getCounter()).toBe('1 / 3');
    expect(onIndexChange).toHaveBeenLastCalledWith(0);

    // Toggle server sort ON -> [a.png (0), c.png (1), b.png (2)], keeping b.png active at index 2 (3 / 3)
    onIndexChange.mockClear();
    sortBtn.click();
    await flush();
    expect(sortBtn.getAttribute('aria-pressed')).toBe('true');
    expect(sortBtn.classList.contains('active')).toBe(true);
    expect(getFilename()).toBe('b.png');
    expect(getCounter()).toBe('3 / 3');
    expect(onIndexChange).toHaveBeenLastCalledWith(2);

    // Navigate in server order: b.png (2) -> c.png (1) -> a.png (0)
    getImageMock.mockClear();
    prevBtn.click();
    await flush();
    expect(getCounter()).toBe('2 / 3');
    expect(onIndexChange).toHaveBeenLastCalledWith(1);
    expect(getImageMock).toHaveBeenCalledWith('c', expect.objectContaining({ priority: true }));

    getImageMock.mockClear();
    prevBtn.click();
    await flush();
    expect(getCounter()).toBe('1 / 3');
    expect(onIndexChange).toHaveBeenLastCalledWith(0);
    expect(getImageMock).toHaveBeenCalledWith('a', expect.objectContaining({ priority: true }));

    // Toggle server sort OFF -> restores [b.png, a.png, c.png], keeping a.png active at index 1 (2 / 3)
    onIndexChange.mockClear();
    sortBtn.click();
    await flush();
    expect(sortBtn.getAttribute('aria-pressed')).toBe('false');
    expect(sortBtn.classList.contains('active')).toBe(false);
    expect(getCounter()).toBe('2 / 3');
    expect(onIndexChange.mock.calls.at(-1)?.[0]).toBe(1);
  });

  it('toggles Theo Frame sorting with toggleFrameSort shortcut and supports rebinding', async () => {
    const { source } = createMockSource(3);
    source.images = [
      { id: 'b', key: 'b', name: 'b.png', frameId: 2, width: 200, height: 200 },
      { id: 'a', key: 'a', name: 'a.png', frameId: 0, width: 200, height: 200 },
      { id: 'c', key: 'c', name: 'c.png', frameId: 1, width: 200, height: 200 },
    ];
    source.annotations = {
      labels: { car: '#ff0000', person: '#00ff00' },
      images: {
        b: { id: 2, width: 200, height: 200, boxes: [] },
        a: { id: 0, width: 200, height: 200, boxes: [] },
        c: { id: 1, width: 200, height: 200, boxes: [] },
      },
    };

    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const sortBtn = shadow.querySelector('.viewer-sort-btn') as HTMLButtonElement;
    const getCounter = () => shadow.querySelector('.viewer-counter')?.textContent?.replace(/\s+/g, ' ').trim();

    expect(sortBtn.getAttribute('aria-pressed')).toBe('false');
    expect(sortBtn.getAttribute('title')).toContain('(S)');
    expect(getCounter()).toBe('1 / 3');

    // Pressing 's' turns Theo Frame sort ON and reorders frames (b.png moves from 1/3 to 3/3)
    const sKeyDown1 = new KeyboardEvent('keydown', { key: 's', bubbles: true, composed: true, cancelable: true });
    window.dispatchEvent(sKeyDown1);
    await flush();
    expect(sKeyDown1.defaultPrevented).toBe(true);
    expect(sortBtn.getAttribute('aria-pressed')).toBe('true');
    expect(getCounter()).toBe('3 / 3');

    // Pressing 's' again turns Theo Frame sort OFF (b.png returns to 1/3)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, composed: true, cancelable: true }));
    await flush();
    expect(sortBtn.getAttribute('aria-pressed')).toBe('false');
    expect(getCounter()).toBe('1 / 3');

    // Rebind toggleFrameSort to 'o' via shortcuts popover
    (shadow.querySelector('.viewer-shortcuts-btn') as HTMLButtonElement).click();
    await flush();
    const popover = shadow.querySelector('.shortcuts-settings-popover')!;
    expect(popover.textContent).toContain('Sắp xếp theo Frame');
    const sortKeyBtn = popover.querySelector('[data-shortcut-action="toggleFrameSort"]') as HTMLButtonElement;
    expect(sortKeyBtn.textContent?.trim()).toBe('S');
    sortKeyBtn.click();
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', bubbles: true, composed: true }));
    await flush();
    expect(sortKeyBtn.textContent?.trim()).toBe('O');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();

    expect(sortBtn.getAttribute('title')).toContain('(O)');

    // Old key 's' no longer toggles sort; new key 'o' toggles immediately
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, composed: true, cancelable: true }));
    await flush();
    expect(sortBtn.getAttribute('aria-pressed')).toBe('false');

    const oKeyDown = new KeyboardEvent('keydown', { key: 'o', bubbles: true, composed: true, cancelable: true });
    window.dispatchEvent(oKeyDown);
    await flush();
    expect(oKeyDown.defaultPrevented).toBe(true);
    expect(sortBtn.getAttribute('aria-pressed')).toBe('true');
    expect(getCounter()).toBe('3 / 3');

    resetImageViewShortcuts();
  });

  it('changes selected box label via .box-label-change-select and supports Ctrl+Z / Ctrl+Y undo/redo', async () => {
    const { source, updateBox } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    mockStageBounds(shadow);

    // Show boxes
    const toggleBtn = shadow.querySelector('.box-toggle-btn') as HTMLButtonElement;
    toggleBtn.click();
    await flush();

    // Dropdown should not appear before selecting a box
    expect(shadow.querySelector('.box-label-change-select')).toBeNull();

    // Select box #50 ('car', labelId: 1)
    const boxRect = shadow.querySelector('svg rect') as SVGRectElement;
    boxRect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();

    const labelSelect = shadow.querySelector('.box-label-change-select') as HTMLSelectElement;
    expect(labelSelect).toBeTruthy();
    expect(labelSelect.getAttribute('aria-label')).toBe('Đổi nhãn box đang chọn');
    expect(labelSelect.value).toBe('1');

    // Change label to 'person' (id: 2)
    labelSelect.value = '2';
    labelSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    expect(updateBox).not.toHaveBeenCalled();
    expect(localStorage.getItem('imageview-last-draw-label')).toBeNull();
    expect((shadow.querySelector('svg text') as SVGTextElement).textContent).toBe('person');

    // Undo via Ctrl+Z -> reverts locally to 'car' (labelId: 1)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(updateBox).not.toHaveBeenCalled();
    expect((shadow.querySelector('svg text') as SVGTextElement).textContent).toBe('car');

    // Redo via Ctrl+Y -> reapplies 'person' (labelId: 2) locally, then Ctrl+S syncs
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(updateBox).not.toHaveBeenCalled();
    expect((shadow.querySelector('svg text') as SVGTextElement).textContent).toBe('person');

    await pressCtrlS();
    expect(updateBox).toHaveBeenCalledTimes(1);
    expect(updateBox.mock.calls[0][0]).toMatchObject({
      label: 'person',
      labelId: 2,
      xtl: 10,
      ytl: 10,
      xbr: 50,
      ybr: 50,
    });
  });

  it('changes hovered or selected box label with number keys 1-9 and updates draw label when no box is targeted', async () => {
    const { source, updateBox } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    mockStageBounds(shadow);

    // Show boxes
    const toggleBtn = shadow.querySelector('.box-toggle-btn') as HTMLButtonElement;
    toggleBtn.click();
    await flush();

    // No box hovered or selected -> pressing '2' updates draw label to 'person' without calling updateBox
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, composed: true }));
    await flush();
    expect(updateBox).not.toHaveBeenCalled();
    expect(localStorage.getItem('imageview-last-draw-label')).toBe('person');

    // Set draw label back to 'car' with '1' while no box is targeted
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, composed: true }));
    await flush();
    expect(updateBox).not.toHaveBeenCalled();
    expect(localStorage.getItem('imageview-last-draw-label')).toBe('car');

    // Hover over box #50 (10, 10, 50, 50)
    const stage = shadow.querySelector('.viewer-stage') as HTMLElement;
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 30, clientY: 30, bubbles: true, composed: true }));
    await flush();

    // Press '2' while hovered -> updates hovered box #50 locally to 'person' (id: 2) without changing draw label
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, composed: true }));
    await flush();
    expect(updateBox).not.toHaveBeenCalled();
    expect((shadow.querySelector('svg text') as SVGTextElement).textContent).toBe('person');
    expect(localStorage.getItem('imageview-last-draw-label')).toBe('car');

    // Move mouse away and press '2' -> updates draw label to 'person'
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 190, clientY: 190, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, composed: true }));
    await flush();
    expect(localStorage.getItem('imageview-last-draw-label')).toBe('person');

    // Select box and press '1' -> updates selected box locally to 'car' (id: 1) without changing draw label
    const boxRect = shadow.querySelector('svg rect') as SVGRectElement;
    boxRect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, composed: true }));
    await flush();
    expect(updateBox).not.toHaveBeenCalled();
    expect((shadow.querySelector('svg text') as SVGTextElement).textContent).toBe('car');
    expect(localStorage.getItem('imageview-last-draw-label')).toBe('person');

    // Change back to 'person' and sync via Ctrl+S
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, composed: true }));
    await flush();
    await pressCtrlS();
    expect(updateBox).toHaveBeenCalledTimes(1);
    expect(updateBox.mock.calls[0][0]).toMatchObject({
      label: 'person',
      labelId: 2,
    });
  });

  it('closes .color-settings-popover when clicking outside and keeps it open when clicking inside', async () => {
    const { source } = createMockSource(2);
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    const colorBtn = shadow.querySelector('.box-color-btn') as HTMLButtonElement;

    colorBtn.click();
    await flush();
    const popover = shadow.querySelector('.color-settings-popover') as HTMLElement;
    expect(popover).not.toBeNull();

    // Clicking inside the popover keeps it open
    const header = popover.querySelector('.color-settings-header') as HTMLElement;
    header.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.color-settings-popover')).not.toBeNull();

    // Clicking outside on .viewer-stage closes it
    stage.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.color-settings-popover')).toBeNull();

    // Re-open and click outside on document.body -> closes it
    colorBtn.click();
    await flush();
    expect(shadow.querySelector('.color-settings-popover')).not.toBeNull();
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.color-settings-popover')).toBeNull();
  });

  it('closes .shortcuts-settings-popover when clicking outside and keeps it open when clicking inside', async () => {
    const { source } = createMockSource(2);
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    const shortcutsBtn = shadow.querySelector('.viewer-shortcuts-btn') as HTMLButtonElement;

    shortcutsBtn.click();
    await flush();
    const popover = shadow.querySelector('.shortcuts-settings-popover') as HTMLElement;
    expect(popover).not.toBeNull();

    // Clicking inside multiple elements in the popover keeps it open
    const insideTargets = [
      popover.querySelector('.shortcuts-settings-header') as HTMLElement,
      popover.querySelector('.shortcuts-space-checkbox') as HTMLElement,
      popover.querySelector('[data-shortcut-action="drawBox"]') as HTMLElement,
      popover.querySelector('.shortcuts-settings-reset') as HTMLElement,
    ];
    for (const target of insideTargets) {
      expect(target).not.toBeNull();
      target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));
      await flush();
      expect(shadow.querySelector('.shortcuts-settings-popover')).not.toBeNull();
    }

    // Clicking outside on .viewer-stage closes it
    stage.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.shortcuts-settings-popover')).toBeNull();

    // Re-open and click outside on document.body -> closes it
    shortcutsBtn.click();
    await flush();
    expect(shadow.querySelector('.shortcuts-settings-popover')).not.toBeNull();
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.shortcuts-settings-popover')).toBeNull();
  });

  it('supports Space to draw when spaceToDraw is enabled, keeps Space panning during draw, and applies custom shortcuts live', async () => {
    const { source } = createMockSource(2);
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);

    // By default spaceToDraw is false: Space does not enter draw mode
    const defaultSpaceEv = new KeyboardEvent('keydown', {
      code: 'Space',
      key: ' ',
      bubbles: true,
      composed: true,
      cancelable: true,
    });
    window.dispatchEvent(defaultSpaceEv);
    await flush();
    expect(shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]')).toBeNull();

    // Enable spaceToDraw live via saveImageViewShortcuts
    saveImageViewShortcuts({ spaceToDraw: true });
    await flush();

    // Hint text updates dynamically to include Space / N vẽ
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();
    const drawBtn = shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement;
    expect(drawBtn.getAttribute('aria-pressed')).toBe('false');
    expect(shadow.querySelector('.viewer-annot-hint')?.textContent).toContain('Space / N vẽ');

    // Pressing Space enters draw mode and calls preventDefault()
    const spaceDrawEv = new KeyboardEvent('keydown', {
      code: 'Space',
      key: ' ',
      bubbles: true,
      composed: true,
      cancelable: true,
    });
    window.dispatchEvent(spaceDrawEv);
    await flush();
    expect(spaceDrawEv.defaultPrevented).toBe(true);
    expect(drawBtn.getAttribute('aria-pressed')).toBe('true');

    // Pressing Space again with !drawDraft() exits draw mode instead of panning
    const spaceExitEv = new KeyboardEvent('keydown', {
      code: 'Space',
      key: ' ',
      bubbles: true,
      composed: true,
      cancelable: true,
    });
    window.dispatchEvent(spaceExitEv);
    await flush();
    expect(spaceExitEv.defaultPrevented).toBe(true);
    expect(drawBtn.getAttribute('aria-pressed')).toBe('false');
    expect(stage.style.cursor).not.toBe('grab');
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true, composed: true }));
    await flush();

    // Pressing Space again enters draw mode
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, composed: true, cancelable: true }));
    await flush();
    expect(drawBtn.getAttribute('aria-pressed')).toBe('true');

    // Start 2-click draw draft and hold Space -> still pans instead of exiting draw mode
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
    await flush();

    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, composed: true, cancelable: true }));
    await flush();
    expect(drawBtn.getAttribute('aria-pressed')).toBe('true');
    expect(stage.style.cursor).toBe('grab');
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true, composed: true }));
    await flush();

    // Esc cancels draw draft, then exits draw mode
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    expect(drawBtn.getAttribute('aria-pressed')).toBe('false');

    // Reassign shortcuts live: drawBox -> 'q', hideBox -> 'v', prevImage -> 'j', nextImage -> 'k'
    saveImageViewShortcuts({
      drawBox: 'q',
      spaceToDraw: false,
      hideBox: 'v',
      toggleAllBoxes: 'shift+v',
      prevImage: 'j',
      nextImage: 'k',
    });
    await flush();

    // Custom drawBox 'q' toggles draw mode
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true, composed: true }));
    await flush();
    expect(drawBtn.getAttribute('aria-pressed')).toBe('true');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true, composed: true }));
    await flush();
    expect(drawBtn.getAttribute('aria-pressed')).toBe('false');

    // Custom hideBox 'v' hides hovered box and Shift+V restores it
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 30, clientY: 30, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(0);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'V', shiftKey: true, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);

    // Custom nextImage 'k' and prevImage 'j' navigate frames
    expect(shadow.textContent).toContain('1 / 2');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true, composed: true }));
    await flush();
    expect(shadow.textContent).toContain('2 / 2');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, composed: true }));
    await flush();
    expect(shadow.textContent).toContain('1 / 2');

    resetImageViewShortcuts();
  });

  it('opens shortcuts popover from toolbar, toggles spaceToDraw, captures custom keys, and resets defaults', async () => {
    const { source } = createMockSource(2);
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const shortcutsBtn = shadow.querySelector('.viewer-shortcuts-btn') as HTMLButtonElement;
    expect(shortcutsBtn).not.toBeNull();
    expect(shadow.querySelector('.shortcuts-settings-popover')).toBeNull();

    // Open shortcuts popover
    shortcutsBtn.click();
    await flush();
    const popover = shadow.querySelector('.shortcuts-settings-popover');
    expect(popover).not.toBeNull();
    expect(shortcutsBtn.getAttribute('aria-pressed')).toBe('true');
    expect(popover!.textContent).toContain('Ẩn box lẻ');
    expect(popover!.textContent).toContain('Xóa box');
    expect(popover!.textContent).not.toContain('Hiện box ẩn');
    expect(popover!.textContent).toContain('Ẩn/hiện tất cả box');
    expect(popover!.textContent).toContain('Sắp xếp theo Frame');
    expect(popover!.textContent).toContain('Copy liên tiếp');
    expect(popover!.textContent).toContain('Ghi nhớ box');
    expect(popover!.textContent).toContain('Ctrl+Z Hoàn tác · Ctrl+Y Làm lại · Ctrl+V Dán · Ctrl+A Chọn tất cả · Esc Hủy');

    // Toggle "Dùng phím Space để vẽ box"
    const spaceCheckbox = popover!.querySelector('.shortcuts-space-checkbox') as HTMLInputElement;
    expect(spaceCheckbox.checked).toBe(false);
    spaceCheckbox.checked = true;
    spaceCheckbox.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    await flush();
    expect(JSON.parse(localStorage.getItem('imageview:shortcuts:v1') || '{}').spaceToDraw).toBe(true);

    // Click drawBox key-capture button -> shows "Nhấn phím…" -> Esc cancels capture without closing popover
    const drawKeyBtn = popover!.querySelector('[data-shortcut-action="drawBox"]') as HTMLButtonElement;
    expect(drawKeyBtn.textContent?.trim()).toBe('N');
    drawKeyBtn.click();
    await flush();
    expect(drawKeyBtn.textContent?.trim()).toBe('Nhấn phím…');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.shortcuts-settings-popover')).not.toBeNull();
    expect(drawKeyBtn.textContent?.trim()).toBe('N');

    // Capture a custom key 'q' for drawBox
    drawKeyBtn.click();
    await flush();
    expect(drawKeyBtn.textContent?.trim()).toBe('Nhấn phím…');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true, composed: true }));
    await flush();
    expect(drawKeyBtn.textContent?.trim()).toBe('Q');
    expect(JSON.parse(localStorage.getItem('imageview:shortcuts:v1') || '{}').drawBox).toBe('q');

    // Capture Space (' ') for hideBox
    const hideKeyBtn = popover!.querySelector('[data-shortcut-action="hideBox"]') as HTMLButtonElement;
    hideKeyBtn.click();
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, composed: true }));
    await flush();
    expect(hideKeyBtn.textContent?.trim()).toBe('Space');
    expect(JSON.parse(localStorage.getItem('imageview:shortcuts:v1') || '{}').hideBox).toBe(' ');

    // Capture chord 'g+b' and single key 'x' for toggleAllBoxes
    const toggleAllBtn = popover!.querySelector('[data-shortcut-action="toggleAllBoxes"]') as HTMLButtonElement;
    expect(toggleAllBtn.textContent?.trim()).toBe('T + H');
    toggleAllBtn.click();
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, composed: true }));
    await flush();
    expect(toggleAllBtn.textContent?.trim()).toBe('G + B');
    expect(JSON.parse(localStorage.getItem('imageview:shortcuts:v1') || '{}').toggleAllBoxes).toBe('g+b');

    toggleAllBtn.click();
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'x', bubbles: true, composed: true }));
    await flush();
    expect(toggleAllBtn.textContent?.trim()).toBe('X');
    expect(JSON.parse(localStorage.getItem('imageview:shortcuts:v1') || '{}').toggleAllBoxes).toBe('x');

    // Capture Backspace / Delete for deleteBox and verify unhideBoxes row is removed
    expect(popover!.querySelector('[data-shortcut-action="unhideBoxes"]')).toBeNull();
    const deleteBoxBtn = popover!.querySelector('[data-shortcut-action="deleteBox"]') as HTMLButtonElement;
    expect(deleteBoxBtn.textContent?.trim()).toBe('Del');
    deleteBoxBtn.click();
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, composed: true }));
    await flush();
    expect(deleteBoxBtn.textContent?.trim()).toBe('Backspace');
    expect(JSON.parse(localStorage.getItem('imageview:shortcuts:v1') || '{}').deleteBox).toBe('Backspace');

    // Capture Ctrl+M for copyConsecutive and Ctrl+R for rememberBox
    const copyConsecutiveBtn = popover!.querySelector('[data-shortcut-action="copyConsecutive"]') as HTMLButtonElement;
    const rememberBoxBtn = popover!.querySelector('[data-shortcut-action="rememberBox"]') as HTMLButtonElement;
    expect(copyConsecutiveBtn.textContent?.trim()).toBe('Ctrl + B');
    expect(rememberBoxBtn.textContent?.trim()).toBe('Ctrl + C');

    copyConsecutiveBtn.click();
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(copyConsecutiveBtn.textContent?.trim()).toBe('Ctrl + M');
    expect(JSON.parse(localStorage.getItem('imageview:shortcuts:v1') || '{}').copyConsecutive).toBe('ctrl+m');

    rememberBoxBtn.click();
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(rememberBoxBtn.textContent?.trim()).toBe('Ctrl + R');
    expect(JSON.parse(localStorage.getItem('imageview:shortcuts:v1') || '{}').rememberBox).toBe('ctrl+r');

    // Reset defaults via "Mặc định" button
    const resetBtn = popover!.querySelector('.shortcuts-settings-reset') as HTMLButtonElement;
    resetBtn.click();
    await flush();
    expect(spaceCheckbox.checked).toBe(false);
    expect(drawKeyBtn.textContent?.trim()).toBe('N');
    expect(deleteBoxBtn.textContent?.trim()).toBe('Del');
    expect(hideKeyBtn.textContent?.trim()).toBe('H');
    expect(toggleAllBtn.textContent?.trim()).toBe('T + H');
    expect((popover!.querySelector('[data-shortcut-action="toggleFrameSort"]') as HTMLButtonElement).textContent?.trim()).toBe('S');
    expect(copyConsecutiveBtn.textContent?.trim()).toBe('Ctrl + B');
    expect(rememberBoxBtn.textContent?.trim()).toBe('Ctrl + C');
    expect(JSON.parse(localStorage.getItem('imageview:shortcuts:v1') || '{}')).toMatchObject({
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
    });

    // Pressing Esc when not capturing closes the popover
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.shortcuts-settings-popover')).toBeNull();

    // Re-open and click outside to dismiss
    shortcutsBtn.click();
    await flush();
    expect(shadow.querySelector('.shortcuts-settings-popover')).not.toBeNull();
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.shortcuts-settings-popover')).toBeNull();
  });

  it('supports custom toggleAllBoxes chord and single-key shortcuts in ViewerPage', async () => {
    const { source } = createMockSource(2);
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const boxToggleBtn = shadow.querySelector('.box-toggle-btn') as HTMLButtonElement;
    expect(boxToggleBtn.getAttribute('aria-pressed')).toBe('false');

    // Custom chord 'g+b'
    saveImageViewShortcuts({ toggleAllBoxes: 'g+b' });
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'b', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'g', bubbles: true, composed: true }));
    await flush();
    expect(boxToggleBtn.getAttribute('aria-pressed')).toBe('true');

    // Custom single key 'v' hides all existing boxes while keeping Show Boxes active
    saveImageViewShortcuts({ toggleAllBoxes: 'v' });
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true, composed: true }));
    await flush();
    expect(boxToggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(0);
    expect(shadow.querySelector('.box-unhide-btn')?.textContent).toContain('(V)');

    // Pressing 'v' again restores all boxes
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true, composed: true }));
    await flush();
    expect(boxToggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);
    expect(shadow.querySelector('.box-unhide-btn')).toBeNull();

    resetImageViewShortcuts();
  });

  it('supports Ctrl+C rememberBox, Ctrl+B copyConsecutive, hovered fallback, and custom rebinding', async () => {
    const { source, restoreBoxes } = createMockSource(3);
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    const boxToggleBtn = shadow.querySelector('.box-toggle-btn') as HTMLButtonElement;
    boxToggleBtn.click();
    await flush();

    const copyBtn = shadow.querySelector('.box-copy-btn') as HTMLButtonElement;
    const rememberBtn = shadow.querySelector('.box-remember-btn') as HTMLButtonElement;
    expect(copyBtn.getAttribute('title')).toContain('(Ctrl + B)');
    expect(rememberBtn.getAttribute('title')).toContain('(Ctrl + C)');

    // Hover box 0 without selecting it -> Ctrl+C remembers it, Ctrl+V pastes on frame 1
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    await flush();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    const pasteBtn = shadow.querySelector('.box-paste-btn') as HTMLButtonElement;
    expect(pasteBtn.getAttribute('aria-label')).toBe('Dán "car"');
    expect(pasteBtn.querySelector('svg')).not.toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(restoreBoxes).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);

    await pressCtrlS();
    expect(source.createBox).toHaveBeenCalledTimes(1);
    expect((source.createBox as ReturnType<typeof vi.fn>).mock.calls[0][0].targetImage.key).toBe('1');

    // Go back to frame 0, hover box 0 without selection -> Ctrl+B selects it and opens Copy liên tiếp dialog
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, composed: true }));
    await flush();
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    await flush();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.copy-box-popover')).not.toBeNull();

    // Close dialog via Esc
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.copy-box-popover')).toBeNull();

    // Rebind copyConsecutive -> 'ctrl+m' and rememberBox -> 'ctrl+r'
    saveImageViewShortcuts({ copyConsecutive: 'ctrl+m', rememberBox: 'ctrl+r' });
    await flush();
    expect(copyBtn.getAttribute('title')).toContain('(Ctrl + M)');
    expect(rememberBtn.getAttribute('title')).toContain('(Ctrl + R)');

    // Old Ctrl+B no longer opens copy dialog
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.copy-box-popover')).toBeNull();

    // New Ctrl+M opens copy dialog
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.copy-box-popover')).not.toBeNull();

    resetImageViewShortcuts();
  });

  it('supports custom deleteBox and toggleAllBoxes shortcuts in ViewerPage', async () => {
    const { source, deleteBoxes } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    // Rebind deleteBox to 'x' and toggleAllBoxes to 'shift+u' via popover
    (shadow.querySelector('.viewer-shortcuts-btn') as HTMLButtonElement).click();
    await flush();
    const popover = shadow.querySelector('.shortcuts-settings-popover')!;
    (popover.querySelector('[data-shortcut-action="deleteBox"]') as HTMLButtonElement).click();
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, composed: true }));
    await flush();
    (popover.querySelector('[data-shortcut-action="toggleAllBoxes"]') as HTMLButtonElement).click();
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'U', shiftKey: true, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    await flush();

    // Hide hovered box with 'h', verify T+H does not unhide, Shift+U does unhide
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(0);
    expect(shadow.querySelector('.box-unhide-btn')?.textContent).toContain('(Shift + U)');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'h', bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(0);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'U', shiftKey: true, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);

    // Delete hovered box with 'x', verify Delete key no longer deletes
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, composed: true }));
    await flush();
    expect(deleteBoxes).not.toHaveBeenCalled();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, composed: true }));
    await flush();
    expect(deleteBoxes).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(0);

    await pressCtrlS();
    expect(deleteBoxes).toHaveBeenCalledTimes(1);
    expect(deleteBoxes.mock.calls[0][0].items[0].box.serverShapeId).toBe(50);

    resetImageViewShortcuts();
  });

  it('supports Ctrl+Click and Ctrl+A multi-select, multi-box memorize/paste, multi-box Copy liên tiếp, and Ctrl+Z undo', async () => {
    const { source, restoreBoxes, deleteBoxes } = createMockSource(3);
    // Add a second box on frame 0 and a duplicate of box 0 on frame 1
    source.annotations.images['0'].boxes.push({
      serverShapeId: 11,
      label: 'person',
      labelId: 2,
      xtl: 80,
      ytl: 80,
      xbr: 140,
      ybr: 140,
      serverPayload: { id: 11, label_id: 2, frame: 0, type: 'rectangle', points: [80, 80, 140, 140] },
    });
    source.annotations.images['1'] = {
      id: 1,
      width: 200,
      height: 200,
      boxes: [
        {
          serverShapeId: 12,
          label: 'car',
          labelId: 1,
          xtl: 10,
          ytl: 10,
          xbr: 50,
          ybr: 50,
          serverPayload: { id: 12, label_id: 1, frame: 1, type: 'rectangle', points: [10, 10, 50, 50] },
        },
      ],
    };

    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const boxToggleBtn = shadow.querySelector('.box-toggle-btn') as HTMLButtonElement;
    boxToggleBtn.click();
    await flush();

    const rects = () => Array.from(shadow.querySelectorAll('svg.viewer-annotations g > rect:not([fill="none"])')) as SVGRectElement[];
    expect(rects().length).toBe(2);

    // Ctrl+Click both boxes -> 2 selected
    const [box0Rect, box1Rect] = rects();
    box0Rect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, ctrlKey: true }));
    await flush();
    box1Rect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, ctrlKey: true }));
    await flush();
    expect(shadow.querySelector('.viewer-annot-hint')?.textContent).toContain('Đã chọn 2 box');
    // Multiple selected and not hovered -> resize handles hidden
    expect(shadow.querySelectorAll('.resize-handle').length).toBe(0);

    // Memorize 2 boxes
    const rememberBtn = shadow.querySelector('.box-remember-btn') as HTMLButtonElement;
    expect(rememberBtn.getAttribute('aria-label')).toBe('Ghi nhớ 2 box');
    expect(rememberBtn.querySelector('svg')).not.toBeNull();
    rememberBtn.click();
    await flush();

    // Navigate to frame 1 where 'person' box already exists -> Paste skips duplicate and pastes only 'car'
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true }));
    await flush();
    expect(shadow.textContent).toContain('2 / 3');
    const pasteBtn = shadow.querySelector('.box-paste-btn') as HTMLButtonElement;
    expect(pasteBtn.getAttribute('aria-label')).toBe('Dán 2 box');
    expect(pasteBtn.querySelector('.box-paste-count')?.textContent?.trim()).toBe('2');
    pasteBtn.click();
    await flush();

    expect(restoreBoxes).not.toHaveBeenCalled();
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Lưu (1)');

    // Ctrl+Z undoes the pasted box locally
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(deleteBoxes).not.toHaveBeenCalled();
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toBe('Lưu');

    // Go back to frame 0, use Ctrl+A to select all 2 boxes, and Copy liên tiếp to next 2 frames
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.viewer-annot-hint')?.textContent).toContain('Đã chọn 2 box');

    const copyBtn = shadow.querySelector('.box-copy-btn') as HTMLButtonElement;
    copyBtn.click();
    await flush();
    const countInput = shadow.querySelector('#copy-frame-count') as HTMLInputElement;
    countInput.value = '2';
    countInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    await flush();
    const copyForm = shadow.querySelector('.copy-box-popover') as HTMLFormElement;
    copyForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true, composed: true }));
    await flush();

    // Frame 1 had 'car' (skipped), so 1 box on frame 1 + 2 boxes on frame 2 = 3 local pending items
    expect(restoreBoxes).not.toHaveBeenCalled();
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Lưu (3)');

    // Ctrl+S syncs all 3 copied boxes in one batch
    await pressCtrlS();
    expect(restoreBoxes).toHaveBeenCalledTimes(1);
    expect(restoreBoxes.mock.calls[0][0].items).toHaveLength(3);
    expect(restoreBoxes.mock.calls[0][0].items.map((i: { image: { key: string } }) => i.image.key)).toEqual(['1', '2', '2']);

    // Ctrl+Z undoes the entire multi-box copy batch locally, then Ctrl+S deletes them on server
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(deleteBoxes).not.toHaveBeenCalled();

    await pressCtrlS();
    expect(deleteBoxes).toHaveBeenCalledTimes(1);
    expect(deleteBoxes.mock.calls[0][0].items).toHaveLength(3);
    expect(deleteBoxes.mock.calls[0][0].items.map((i: { box: { serverShapeId?: number } }) => i.box.serverShapeId)).toEqual([200, 201, 202]);
  });

  it('allows starting a 2-click box draw on Frame 0 and finishing it on Frame 1', async () => {
    const origDecode = HTMLImageElement.prototype.decode;
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      value: vi.fn(async () => {}),
      configurable: true,
    });
    try {
      const { source, createBox } = createMockSource(2);
      source.getImage = vi.fn(async () => new Blob(['img'], { type: 'image/png' }));
      handle = mountViewer(host, source);
      await flush();

      const shadow = host.shadowRoot!;
      const stage = mockStageBounds(shadow);

      // Enter Draw mode via N shortcut
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
      await flush();
      const drawBtn = shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement;
      expect(drawBtn.getAttribute('aria-pressed')).toBe('true');

      // Click point 1 on Frame 0 at (25, 35) and move to (80, 90)
      stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 25, clientY: 35, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 25, clientY: 35, bubbles: true, composed: true }));
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 80, clientY: 90, bubbles: true, composed: true }));
      await flush();

      // Frame 0 has 1 existing box + 1 drawDraft preview rect
      expect(shadow.querySelectorAll('svg rect').length).toBe(2);
      expect(createBox).not.toHaveBeenCalled();

      // Navigate to Frame 1 via ArrowRight
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true }));
      await flush();

      // drawMode and drawDraft preview rect stay active on Frame 1 with same startX/startY
      expect(drawBtn.getAttribute('aria-pressed')).toBe('true');
      const previewRects = shadow.querySelectorAll('svg rect');
      expect(previewRects.length).toBe(1);
      expect(previewRects[0].getAttribute('x')).toBe('25');
      expect(previewRects[0].getAttribute('y')).toBe('35');

      // Move & click point 2 on Frame 1 at (130, 145)
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 130, clientY: 145, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 130, clientY: 145, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 130, clientY: 145, bubbles: true, composed: true }));
      await flush();

      expect(createBox).not.toHaveBeenCalled();

      // Box appears on Frame 1 immediately
      const frame1Rects = shadow.querySelectorAll('svg rect');
      expect(frame1Rects.length).toBe(1);
      expect(frame1Rects[0].getAttribute('x')).toBe('25');
      expect(frame1Rects[0].getAttribute('y')).toBe('35');
      expect(frame1Rects[0].getAttribute('width')).toBe('105');
      expect(frame1Rects[0].getAttribute('height')).toBe('110');

      await pressCtrlS();
      expect(createBox).toHaveBeenCalledTimes(1);
      expect(createBox).toHaveBeenCalledWith(expect.objectContaining({
        targetImage: expect.objectContaining({ key: '1', frameId: 1 }),
        xtl: 25,
        ytl: 35,
        xbr: 130,
        ybr: 145,
      }));
    } finally {
      Object.defineProperty(HTMLImageElement.prototype, 'decode', {
        value: origDecode,
        configurable: true,
      });
    }
  });

  it('removes deleted box locally and preserves unsaved state for retry if Ctrl+S sync rejects', async () => {
    let rejectDelete!: (err: Error) => void;
    const { source, deleteBoxes } = createMockSource();
    deleteBoxes.mockImplementationOnce(
      () => new Promise((_, reject) => { rejectDelete = reject; }),
    );

    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    mockStageBounds(shadow);
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);

    // Select the box and click Delete -> removed immediately in UI with 0 server calls
    const firstBoxRect = shadow.querySelector('svg rect') as SVGRectElement;
    firstBoxRect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();

    const deleteBtn = shadow.querySelector('.box-delete-btn') as HTMLButtonElement;
    expect(deleteBtn.disabled).toBe(false);
    deleteBtn.click();
    await flush();

    expect(deleteBoxes).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect').length).toBe(0);
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Lưu (1)');

    // Press Ctrl+S -> triggers deleteBoxes; reject shows error notice and keeps dirty state for retry
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(deleteBoxes).toHaveBeenCalledTimes(1);

    rejectDelete(new Error('Network timeout'));
    await flush();

    expect(shadow.querySelectorAll('svg rect').length).toBe(0);
    expect(shadow.textContent).toContain('Network timeout');
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Lưu (1)');

    // Retry Ctrl+S -> succeeds and clears dirty state
    await pressCtrlS();
    expect(deleteBoxes).toHaveBeenCalledTimes(2);
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toBe('Lưu');
  });

  it('commits resized box locally and keeps unsaved state for retry if Ctrl+S sync rejects', async () => {
    let resolveUpdate!: (val: { box: unknown }) => void;
    let rejectUpdate!: (err: Error) => void;
    const { source, updateBox } = createMockSource();
    updateBox
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveUpdate = resolve; }),
      )
      .mockImplementationOnce(
        () => new Promise((_, reject) => { rejectUpdate = reject; }),
      );

    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    mockStageBounds(shadow);
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    const boxRect = shadow.querySelector('svg rect:not(.resize-handle)') as SVGRectElement;
    boxRect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();

    // 1. Resize SE handle from (50, 50) to (80, 90) -> immediate UI update, 0 server calls
    const seHandle = shadow.querySelector('.resize-handle[data-handle="se"]') as SVGRectElement;
    seHandle.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 50, clientY: 50, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 80, clientY: 90, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 80, clientY: 90, bubbles: true, composed: true }));
    await flush();

    expect(updateBox).not.toHaveBeenCalled();
    const updatedRect = shadow.querySelector('svg rect:not(.resize-handle)') as SVGRectElement;
    expect(Number(updatedRect.getAttribute('width'))).toBeCloseTo(70, 1);
    expect(Number(updatedRect.getAttribute('height'))).toBeCloseTo(80, 1);

    // Sync via Ctrl+S
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(updateBox).toHaveBeenCalledTimes(1);

    resolveUpdate({
      box: {
        serverShapeId: 50,
        label: 'car',
        labelId: 1,
        xtl: 10,
        ytl: 10,
        xbr: 80,
        ybr: 90,
        serverPayload: { id: 50, label_id: 1, frame: 0, type: 'rectangle', points: [10, 10, 80, 90] },
      },
    });
    await flush();
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toBe('Lưu');

    // 2. Resize SE handle again from (80, 90) to (110, 120), then Ctrl+S and reject
    const seHandle2 = shadow.querySelector('.resize-handle[data-handle="se"]') as SVGRectElement;
    seHandle2.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 80, clientY: 90, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 110, clientY: 120, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 110, clientY: 120, bubbles: true, composed: true }));
    await flush();

    const optimisticRect2 = shadow.querySelector('svg rect:not(.resize-handle)') as SVGRectElement;
    expect(Number(optimisticRect2.getAttribute('width'))).toBeCloseTo(100, 1);
    expect(Number(optimisticRect2.getAttribute('height'))).toBeCloseTo(110, 1);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(updateBox).toHaveBeenCalledTimes(2);

    rejectUpdate(new Error('Patch failed'));
    await flush();

    // Local edit is preserved and still marked unsaved so user can retry
    const preservedRect = shadow.querySelector('svg rect:not(.resize-handle)') as SVGRectElement;
    expect(Number(preservedRect.getAttribute('width'))).toBeCloseTo(100, 1);
    expect(Number(preservedRect.getAttribute('height'))).toBeCloseTo(110, 1);
    expect(shadow.textContent).toContain('Patch failed');
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Lưu (1)');
  });

  it('renders compact CVAT-style icon buttons in .viewer-annotation-bar with accessible labels and tooltips', async () => {
    const { source } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    const modeBtns = shadow.querySelectorAll('.viewer-mode-btn');
    expect(modeBtns.length).toBe(3);
    expect(modeBtns[0].getAttribute('aria-label')).toBe('Chọn');
    expect(modeBtns[0].getAttribute('title')).toContain('(Esc)');
    expect(modeBtns[0].querySelector('svg')).not.toBeNull();
    expect(modeBtns[1].getAttribute('aria-label')).toBe('Chọn vùng nhiều box');
    expect(modeBtns[1].getAttribute('title')).toContain('Shift + kéo');
    expect(modeBtns[1].querySelector('svg')).not.toBeNull();
    expect(modeBtns[2].getAttribute('aria-label')).toBe('Vẽ box');
    expect(modeBtns[2].querySelector('svg')).not.toBeNull();

    const copyBtn = shadow.querySelector('.box-copy-btn') as HTMLButtonElement;
    const rememberBtn = shadow.querySelector('.box-remember-btn') as HTMLButtonElement;
    const deleteBtn = shadow.querySelector('.box-delete-btn') as HTMLButtonElement;
    expect(copyBtn.getAttribute('aria-label')).toBe('Copy liên tiếp');
    expect(copyBtn.querySelector('svg')).not.toBeNull();
    expect(rememberBtn.getAttribute('aria-label')).toBe('Ghi nhớ box');
    expect(rememberBtn.querySelector('svg')).not.toBeNull();
    expect(deleteBtn.getAttribute('aria-label')).toBe('Xóa box');
    expect(deleteBtn.querySelector('svg')).not.toBeNull();
    // Redundant "Nhãn vẽ:" prefix removed from label picker
    expect(shadow.querySelector('.viewer-label-picker')?.textContent?.trim()).not.toContain('Nhãn vẽ:');
  });

  it('shares selection between the canvas and object inspector and preserves it when collapsed', async () => {
    const { source } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    const button = (selector: string) => shadow.querySelector<HTMLButtonElement>(selector)!;
    button('.box-toggle-btn').click();
    await flush();
    expect(shadow.querySelector('.viewer-rail .viewer-mode-btn[aria-label="Vẽ box"]')).not.toBeNull();
    const inspector = shadow.querySelector<HTMLElement>('.viewer-inspector')!;
    const toggle = button('.viewer-inspector-toggle');
    const object = () => button('.viewer-inspector .viewer-object-select');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(object().getAttribute('aria-pressed')).toBe('false');

    const box = stage.querySelector('svg.viewer-annotations rect')!;
    box.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();
    expect(object().getAttribute('aria-pressed')).toBe('true');
    toggle.click();
    await flush();
    expect(inspector.hidden).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(shadow.querySelector('.viewer-stage')).toBe(stage);
    toggle.click();
    await flush();
    expect(inspector.hidden).toBe(false);
    expect(object().getAttribute('aria-pressed')).toBe('true');

    box.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();
    expect(button('.box-delete-btn').disabled).toBe(true);
    object().click();
    await flush();
    expect(button('.box-delete-btn').disabled).toBe(false);
    expect(stage.querySelector('.resize-handle')).not.toBeNull();
    expect(handle.getEditState?.()?.count).toBe(0);
  });

  it('shows the empty Issues controls instead of the drawing settings and restores the chosen tab', async () => {
    const { source } = createMockSource();
    handle = mountViewer(host, source, (text: string) => translate(text, 'en'));
    await flush();
    const root = host.shadowRoot!;
    const button = (cls: string) => root.querySelector<HTMLButtonElement>(cls)!;
    button('.box-toggle-btn').click();
    button('.viewer-issues-tab').click();
    await flush();
    expect(root.querySelector('.viewer-issue-count')?.textContent).toBe('Items: 0');
    expect(root.querySelector('.viewer-issue-list')?.textContent).toBe('');
    expect(root.querySelector<HTMLElement>('.viewer-tool-settings')?.hidden).toBe(true);
    expect(button('.viewer-issue-prev').disabled).toBe(true);
    expect(button('.viewer-issue-next').disabled).toBe(true);
    button('.viewer-issue-collapse').click();
    expect(button('.viewer-inspector-toggle').hidden).toBe(false);
    button('.viewer-inspector-toggle').click();
    expect(button('.viewer-issues-tab').getAttribute('aria-pressed')).toBe('true');
    button('.viewer-objects-tab').click();
    expect(root.querySelector<HTMLElement>('.viewer-tool-settings')?.hidden).toBe(false);
  });

  it('filters resolved issues in both the list and pins, skipping resolved-only frames during navigation', async () => {
    const { source } = createMockSource(3);
    const viewer = mountViewer(host, source);
    handle = viewer;
    viewer.setIssues(new Map([
      ['0', [{ id: 1, resolved: false }, { id: 2, resolved: true }]],
      ['1', [{ id: 3, resolved: true }]],
      ['2', [{ id: 4, resolved: false }]],
    ]));
    await flush();
    const root = host.shadowRoot!;
    const button = (cls: string) => root.querySelector<HTMLButtonElement>(cls)!;
    button('.viewer-issues-tab').click();
    expect(root.querySelectorAll('.viewer-issue-row')).toHaveLength(2);
    expect(button('.viewer-issue-prev').disabled).toBe(true);
    button('.viewer-issue-resolved').click();
    expect(root.querySelectorAll('.viewer-issue-row')).toHaveLength(1);
    expect(root.querySelectorAll('.viewer-issues-overlay button')).toHaveLength(1);
    button('.viewer-issue-visibility').click();
    expect(button('.viewer-issues-btn').getAttribute('aria-pressed')).toBe('false');
    expect(root.querySelector('.viewer-issues-overlay')).toBeNull();
    button('.viewer-issue-next').click();
    await flush();
    expect(root.querySelector<HTMLInputElement>('.viewer-frame-slider')?.value).toBe('2');
    expect(button('.viewer-issue-next').disabled).toBe(true);
    expect(button('.viewer-issues-btn').getAttribute('aria-pressed')).toBe('true');
    button('.viewer-issue-resolved').click();
    button('.viewer-issue-prev').click();
    await flush();
    expect(root.querySelector<HTMLInputElement>('.viewer-frame-slider')?.value).toBe('1');
    expect(handle.getEditState?.()?.count).toBe(0);
  });

  it('uses the same issue details in the side panel and the image pin without making edits', async () => {
    const { source } = createMockSource();
    const viewer = mountViewer(host, source);
    handle = viewer;
    viewer.setIssues(new Map([['0', [{
      id: 14, owner: 'Reviewer A', position: [40, 40], comments: [], commentCount: 2,
    }]]]));
    await flush();

    const shadow = host.shadowRoot!;
    shadow.querySelector<HTMLButtonElement>('.viewer-issues-tab')!.click();
    const issue = shadow.querySelector<HTMLButtonElement>('.viewer-issue-row')!;
    expect(issue.textContent).toContain('Reviewer A');
    expect(issue.textContent).toContain('Chưa tải bình luận');
    issue.click();
    await flush();
    expect(issue.getAttribute('aria-pressed')).toBe('true');
    expect(shadow.querySelector('.viewer-issues-overlay')?.textContent).toContain('Reviewer A');
    shadow.querySelector<HTMLButtonElement>('.viewer-issues-btn')!.click();
    await flush();
    expect(shadow.querySelector('.viewer-issues-overlay')).toBeNull();
    expect(issue.disabled).toBe(true);
    expect(handle.getEditState?.()?.count).toBe(0);
  });

  it('keeps a single object hidden while toggling its shared label in the inspector', async () => {
    const { source } = createMockSource();
    source.annotations.images['0'].boxes.push({
      label: 'car', labelId: 1, serverShapeId: 51, xtl: 70, ytl: 70, xbr: 110, ybr: 120,
    });
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const click = async (selector: string) => {
      const control = shadow.querySelector<HTMLButtonElement>(selector)!;
      expect(control.closest('[hidden]')).toBeNull();
      control.click();
      await flush();
    };
    const visibleLabels = () => shadow.querySelectorAll('svg.viewer-annotations text').length;
    await click('.box-toggle-btn');
    expect(shadow.querySelectorAll('.viewer-object-select')).toHaveLength(2);
    expect(visibleLabels()).toBe(2);
    await click('.viewer-object-visibility');
    expect(visibleLabels()).toBe(1);

    await click('.viewer-labels-tab');
    const filter = '.viewer-label-filter-group .viewer-label-filter-chip[aria-label*="car"]';
    await click(filter);
    expect(visibleLabels()).toBe(0);
    await click(filter);
    expect(visibleLabels()).toBe(1);

    await click('.viewer-objects-tab');
    await click('.viewer-object-visibility');
    expect(visibleLabels()).toBe(2);
    expect(shadow.querySelector('.box-unhide-btn')).toBeNull();
    expect(handle.getEditState?.()?.count).toBe(0);
  });

  it('supports natural left-drag pan in default Select mode, Shift/Ctrl+Drag marquee, and Marquee mode button', async () => {
    const { source } = createMockSource();
    source.annotations.images['0'].boxes = [
      {
        serverShapeId: 10,
        label: 'car',
        labelId: 1,
        xtl: 20,
        ytl: 20,
        xbr: 60,
        ybr: 60,
        serverPayload: { id: 10, label_id: 1, frame: 0, type: 'rectangle', points: [20, 20, 60, 60] },
      },
      {
        serverShapeId: 11,
        label: 'person',
        labelId: 2,
        xtl: 120,
        ytl: 120,
        xbr: 160,
        ybr: 160,
        serverPayload: { id: 11, label_id: 2, frame: 0, type: 'rectangle', points: [120, 120, 160, 160] },
      },
    ];
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    // 1. Plain left-drag in default Select mode pans the image (when zoomed) without drawing marquee
    const zoomInBtn = shadow.querySelector('[aria-label="Phóng to"]') as HTMLButtonElement;
    zoomInBtn.click();
    await flush();

    const container = shadow.querySelector('.viewer-image-container') as HTMLDivElement;
    const beforePanTransform = container.style.transform;

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 50, clientY: 50, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 80, clientY: 70, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.viewer-marquee-rect')).toBeNull();
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 80, clientY: 70, bubbles: true, composed: true }));
    await flush();
    expect(container.style.transform).not.toBe(beforePanTransform);

    // Reset zoom so box coordinates match client coordinates 1:1 for marquee tests
    const resetZoomBtn = shadow.querySelector('[aria-label="Đưa ảnh về vừa khung"]') as HTMLButtonElement;
    resetZoomBtn.click();
    await flush();

    // 2. Shift+Drag marquee from (10,10) to (70,70) selects box 0
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, shiftKey: true, clientX: 10, clientY: 10, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new MouseEvent('mousemove', { shiftKey: true, clientX: 70, clientY: 70, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.viewer-marquee-rect')).not.toBeNull();
    expect(shadow.querySelectorAll('svg rect.viewer-marquee-rect').length).toBe(1);
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0, shiftKey: true, clientX: 70, clientY: 70, bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelector('.viewer-marquee-rect')).toBeNull();
    expect(shadow.querySelector('.viewer-annot-hint')?.textContent).toContain('car · 40×40px');

    // 3. Ctrl+Drag marquee from (110,110) to (170,170) adds box 1 into selection -> 2 selected
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 110, clientY: 110, ctrlKey: true, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 170, clientY: 170, ctrlKey: true, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 170, clientY: 170, ctrlKey: true, bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelector('.viewer-annot-hint')?.textContent).toContain('Đã chọn 2 box');

    // 4. Plain <3px click on empty canvas clears selection
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 5, clientY: 5, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 6, clientY: 6, bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelector('.viewer-annot-hint')?.textContent).toContain('Kéo ảnh tự do');

    // 5. Clicking "Chọn vùng nhiều box" button enables Marquee mode: plain left-drag draws 1 marquee rect and selects box 0
    const marqueeBtn = shadow.querySelector('[aria-label="Chọn vùng nhiều box"]') as HTMLButtonElement;
    marqueeBtn.click();
    await flush();
    expect(marqueeBtn.classList.contains('active')).toBe(true);

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 10, clientY: 10, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 70, clientY: 70, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg rect.viewer-marquee-rect').length).toBe(1);
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 70, clientY: 70, bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelector('.viewer-marquee-rect')).toBeNull();
    expect(shadow.querySelector('.viewer-annot-hint')?.textContent).toContain('car · 40×40px');

    // Esc exits Marquee mode back to normal Select
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flush();
    expect(marqueeBtn.classList.contains('active')).toBe(false);
    expect((shadow.querySelector('[aria-label="Chọn"]') as HTMLButtonElement).classList.contains('active')).toBe(true);
  });

  it('clears remembered boxes when a new box is drawn', async () => {
    const { source, createBox, restoreBoxes } = createMockSource(2);
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    // Hover box 0 and remember it with Ctrl+C -> .box-paste-btn appears enabled
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, composed: true }));
    await flush();

    const pasteBtn = shadow.querySelector('.box-paste-btn') as HTMLButtonElement | null;
    expect(pasteBtn).not.toBeNull();
    expect(pasteBtn!.disabled).toBe(false);

    // Draw a new box via N -> click 1 -> click 2
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
    await flush();
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 130, clientY: 130, bubbles: true, composed: true }));
    await flush();
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 130, clientY: 130, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 130, clientY: 130, bubbles: true, composed: true }));
    await flush();

    expect(createBox).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);
    expect(shadow.querySelector('.box-paste-btn')).toBeNull();

    // Pressing Ctrl+V does not paste the old remembered box
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(restoreBoxes).not.toHaveBeenCalled();
  });

  it('toggles individual label visibility quickly from the toolbar label filter', async () => {
    const { source } = createMockSource(2);
    const firstKey = source.images[0].key;
    source.annotations.images[firstKey].boxes = [
      { label: 'car', xtl: 10, ytl: 10, xbr: 50, ybr: 50, serverShapeId: 50, labelId: 1 },
      { label: 'person', xtl: 70, ytl: 70, xbr: 110, ybr: 120, serverShapeId: 51, labelId: 2 },
    ];
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    expect(shadow.querySelectorAll('svg rect').length).toBe(2);

    const carChip = shadow.querySelector('.viewer-label-filter-chip[aria-label*="car"]') as HTMLButtonElement;
    const personChip = shadow.querySelector('.viewer-label-filter-chip[aria-label*="person"]') as HTMLButtonElement;
    expect(carChip).toBeTruthy();
    expect(personChip).toBeTruthy();
    expect(carChip.getAttribute('aria-pressed')).toBe('false');

    // Hide "car" -> only "person" box remains visible
    carChip.click();
    await flush();
    expect(carChip.getAttribute('aria-pressed')).toBe('true');
    expect(carChip.classList.contains('is-hidden')).toBe(true);
    expect(shadow.querySelectorAll('svg rect').length).toBe(1);
    expect(shadow.textContent).not.toContain('car50');

    // Reset all hidden labels via "Hiện hết"
    const resetBtn = shadow.querySelector('.viewer-label-filter-reset') as HTMLButtonElement;
    expect(resetBtn).toBeTruthy();
    resetBtn.click();
    await flush();

    expect(carChip.getAttribute('aria-pressed')).toBe('false');
    expect(shadow.querySelectorAll('svg rect').length).toBe(2);
    expect(shadow.querySelector('.viewer-label-filter-reset')).toBeNull();
  });

  it('locks editing outside the selected working job and prevents Copy liên tiếp from spilling into other jobs', async () => {
    const { source, createBox, updateBox, deleteBoxes, restoreBoxes } = createMockSource(4);
    source.jobs = [
      { id: 101, startFrame: 0, stopFrame: 1, assignee: 'alice' },
      { id: 102, startFrame: 2, stopFrame: 3 },
    ];
    source.annotations.images['1'].boxes = [
      {
        serverShapeId: 60,
        label: 'car',
        labelId: 1,
        xtl: 15,
        ytl: 15,
        xbr: 55,
        ybr: 55,
        serverPayload: { id: 60, label_id: 1, frame: 1, type: 'rectangle', points: [15, 15, 55, 55] },
      },
    ];
    source.annotations.images['2'].boxes = [
      {
        serverShapeId: 70,
        label: 'car',
        labelId: 1,
        xtl: 20,
        ytl: 20,
        xbr: 60,
        ybr: 60,
        serverPayload: { id: 70, label_id: 1, frame: 2, type: 'rectangle', points: [20, 20, 60, 60] },
      },
    ];
    const copyBoxToFrames = vi.fn(async ({ box, targetImages }: { box: Record<string, unknown>; targetImages: { key: string; frameId?: number }[] }) => ({
      createdCount: targetImages.length,
      createdBoxesByKey: Object.fromEntries(
        targetImages.map((img, i) => [img.key, { ...box, serverShapeId: 300 + i }]),
      ),
    }));
    source.copyBoxToFrames = copyBoxToFrames as unknown as ViewerSource['copyBoxToFrames'];

    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);

    // 1. Default state: selector renders with value="" (unlocked) and no locked badge
    const jobSelect = shadow.querySelector('.viewer-job-lock-select') as HTMLSelectElement | null;
    expect(jobSelect).not.toBeNull();
    expect(jobSelect!.value).toBe('');
    expect(jobSelect!.options[0].textContent).toBe('Khóa Job: Không chọn');
    expect(jobSelect!.options[1].textContent).toBe('Job #101 (0–1) · alice');
    expect(jobSelect!.options[2].textContent).toBe('Job #102 (2–3)');
    expect(shadow.querySelector('.viewer-job-locked-badge')).toBeNull();

    // Turn on edit mode
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();

    // 2. Select Job #101 (0–1)
    jobSelect!.value = '101';
    jobSelect!.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    await flush();

    expect(jobSelect!.value).toBe('101');
    expect(shadow.querySelector('.viewer-job-locked-badge')).toBeNull();

    // On Frame 0 (inside Job #101): drawing works
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
    await flush();
    const drawBtn = shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement;
    expect(drawBtn.classList.contains('active')).toBe(true);
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 130, clientY: 130, bubbles: true, composed: true }));
    await flush();
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 130, clientY: 130, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 130, clientY: 130, bubbles: true, composed: true }));
    await flush();
    expect(createBox).not.toHaveBeenCalled();
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(2);

    // Remember box on Frame 0 so we have a clipboard box for Ctrl+V test on Frame 2
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 25, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.box-paste-btn')).not.toBeNull();

    // Copy liên tiếp from Frame 0: max is 1 (only Frame 1, must NOT spill onto Frame 2 or 3)
    const firstRect = shadow.querySelector('svg rect:not(.resize-handle)') as SVGRectElement;
    firstRect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();
    const copyBtn = shadow.querySelector('.box-copy-btn') as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(false);
    copyBtn.click();
    await flush();
    const copyInput = shadow.querySelector('#copy-frame-count') as HTMLInputElement;
    expect(copyInput.max).toBe('1');
    (shadow.querySelector('.copy-box-confirm') as HTMLButtonElement).click();
    await flush();
    expect(copyBoxToFrames).not.toHaveBeenCalled();
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Lưu (2)');

    // 3. Navigate to Frame 1 (last frame inside Job #101): Copy liên tiếp must NOT spill onto Frame 2
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.viewer-job-locked-badge')).toBeNull();
    // Frame 1 now has 2 boxes (original #60 + copied from Frame 0)
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(2);
    const copyBtnOnFrame1 = shadow.querySelector('.box-copy-btn') as HTMLButtonElement;
    expect(copyBtnOnFrame1.disabled).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', shiftKey: true, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.copy-box-popover')).toBeNull();
    expect(copyBoxToFrames).not.toHaveBeenCalled();

    // 4. Navigate to Frame 2 (outside Job #101): badge shown and ALL edits blocked
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true }));
    await flush();

    const lockedBadge = shadow.querySelector('.viewer-job-locked-badge') as HTMLElement | null;
    expect(lockedBadge).not.toBeNull();
    expect(lockedBadge!.textContent).toBe('Khóa · Ngoài Job #101');
    expect((shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement).disabled).toBe(true);
    expect((shadow.querySelector('.viewer-mode-btn[aria-label="Chọn vùng nhiều box"]') as HTMLButtonElement).disabled).toBe(true);
    expect((shadow.querySelector('.box-paste-btn') as HTMLButtonElement).disabled).toBe(true);
    expect((shadow.querySelector('.box-delete-btn') as HTMLButtonElement).disabled).toBe(true);

    // Block draw (N)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
    await flush();
    expect((shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement).classList.contains('active')).toBe(false);
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 130, clientY: 130, bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Lưu (2)');

    // Block delete (Delete)
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 30, clientY: 30, bubbles: true, composed: true }));
    await flush();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, composed: true }));
    await flush();
    expect(deleteBoxes).not.toHaveBeenCalled();

    // Block paste (Ctrl+V)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, composed: true }));
    await flush();
    expect(restoreBoxes).not.toHaveBeenCalled();

    // Block resize (no resize handles and box mousedown/drag does not update)
    expect(shadow.querySelectorAll('.resize-handle').length).toBe(0);
    const lockedRect = shadow.querySelector('svg rect:not(.resize-handle)') as SVGRectElement | null;
    if (lockedRect) {
      lockedRect.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 30, clientY: 30, bubbles: true, composed: true }));
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 60, clientY: 60, bubbles: true, composed: true }));
      window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 60, clientY: 60, bubbles: true, composed: true }));
      await flush();
    }
    expect(updateBox).not.toHaveBeenCalled();

    // 5. Unlocking (back to "") removes badge and re-enables editing
    jobSelect!.value = '';
    jobSelect!.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.viewer-job-locked-badge')).toBeNull();
    expect((shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it('preserves drawMode and drawDraft across a locked frame for comparison, blocks corner 2 on locked frame, and commits cleanly back in working job', async () => {
    const origDecode = HTMLImageElement.prototype.decode;
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      value: vi.fn(async () => {}),
      configurable: true,
    });
    try {
      const { source, createBox } = createMockSource(4);
      source.getImage = vi.fn(async () => new Blob(['img'], { type: 'image/png' }));
      source.jobs = [
        { id: 101, startFrame: 0, stopFrame: 1, assignee: 'alice' },
        { id: 102, startFrame: 2, stopFrame: 3 },
      ];
      handle = mountViewer(host, source);
      await flush();

      const shadow = host.shadowRoot!;
      const stage = mockStageBounds(shadow);

      // Select Job #101 (0–1)
      const jobSelect = shadow.querySelector('.viewer-job-lock-select') as HTMLSelectElement;
      jobSelect.value = '101';
      jobSelect.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      await flush();

      // Navigate to Frame 1 (inside Job #101)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true }));
      await flush();
      expect(shadow.querySelector('.viewer-job-locked-badge')).toBeNull();

      // Enter Draw mode (N) and click corner 1 at (25, 35)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
      await flush();
      const drawBtn = shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement;
      expect(drawBtn.getAttribute('aria-pressed')).toBe('true');

      stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 25, clientY: 35, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 25, clientY: 35, bubbles: true, composed: true }));
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 80, clientY: 90, bubbles: true, composed: true }));
      await flush();

      const findDraftRect = () =>
        Array.from(shadow.querySelectorAll('svg rect')).find(
          (r) => r.getAttribute('stroke-dasharray') === '6 3',
        ) as SVGRectElement | undefined;

      expect(findDraftRect()).toBeTruthy();
      expect(findDraftRect()!.getAttribute('x')).toBe('25');
      expect(findDraftRect()!.getAttribute('y')).toBe('35');

      // Navigate to locked Frame 2 -> drawDraft preview rect stays visible
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true }));
      await flush();

      expect(shadow.querySelector('.viewer-job-locked-badge')?.textContent).toBe('Khóa · Ngoài Job #101');
      expect(drawBtn.getAttribute('aria-pressed')).toBe('true');
      expect(findDraftRect()).toBeTruthy();
      expect(findDraftRect()!.getAttribute('x')).toBe('25');
      expect(findDraftRect()!.getAttribute('y')).toBe('35');

      // Clicking on locked Frame 2 does NOT call source.createBox and does NOT erase drawDraft
      const lockedClick = new MouseEvent('mousedown', {
        button: 0, clientX: 110, clientY: 120, bubbles: true, cancelable: true, composed: true,
      });
      stage.dispatchEvent(lockedClick);
      stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 110, clientY: 120, bubbles: true, composed: true }));
      await flush();

      expect(lockedClick.defaultPrevented).toBe(true);
      expect(createBox).not.toHaveBeenCalled();
      expect(findDraftRect()).toBeTruthy();
      expect(shadow.querySelector('.copy-box-notice')?.textContent).toContain(
        'Frame này nằm ngoài Job #101, không thể đặt điểm vẽ tại đây.',
      );

      // Navigate back to Frame 1 and click corner 2 at (130, 145) -> commits on Frame 1 cleanly
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, composed: true }));
      await flush();
      expect(shadow.querySelector('.viewer-job-locked-badge')).toBeNull();
      expect(findDraftRect()).toBeTruthy();

      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 130, clientY: 145, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 130, clientY: 145, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 130, clientY: 145, bubbles: true, composed: true }));
      await flush();

      expect(createBox).not.toHaveBeenCalled();
      expect(findDraftRect()).toBeUndefined();
      expect(drawBtn.getAttribute('aria-pressed')).toBe('false');
      expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);

      await pressCtrlS();
      expect(createBox).toHaveBeenCalledTimes(1);
      expect(createBox).toHaveBeenCalledWith(expect.objectContaining({
        targetImage: expect.objectContaining({ key: '1', frameId: 1 }),
        xtl: 25,
        ytl: 35,
        xbr: 130,
        ybr: 145,
      }));
    } finally {
      Object.defineProperty(HTMLImageElement.prototype, 'decode', {
        value: origDecode,
        configurable: true,
      });
    }
  });

  it('auto-dismisses copyNotice after 3000ms for info/success and 5000ms for error', async () => {
    vi.useFakeTimers();
    try {
      const { source, deleteBoxes } = createMockSource(2);
      deleteBoxes.mockRejectedValueOnce(new Error('Không thể xóa box'));

      handle = mountViewer(host, source);
      await vi.advanceTimersByTimeAsync(0);

      const shadow = host.shadowRoot!;
      const stage = mockStageBounds(shadow);

      // Show boxes and select box #50
      (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(0);
      (shadow.querySelector('svg rect') as SVGRectElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true, composed: true }),
      );
      await vi.advanceTimersByTimeAsync(0);

      // 1. Info notice (hide box via 'h') auto-dismisses after 3000ms
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, composed: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(shadow.querySelector('.copy-box-notice-info')).not.toBeNull();

      await vi.advanceTimersByTimeAsync(2999);
      expect(shadow.querySelector('.copy-box-notice-info')).not.toBeNull();

      await vi.advanceTimersByTimeAsync(1);
      expect(shadow.querySelector('.copy-box-notice')).toBeNull();

      // 2. Success notice (draw box) auto-dismisses after 3000ms
      (shadow.querySelector('.viewer-mode-btn[aria-label="Vẽ box"]') as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(0);
      stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 20, clientY: 30, bubbles: true, composed: true }));
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 90, clientY: 100, bubbles: true, composed: true }));
      await vi.advanceTimersByTimeAsync(0);
      stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 90, clientY: 100, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 90, clientY: 100, bubbles: true, composed: true }));
      await vi.advanceTimersByTimeAsync(0);

      expect(shadow.querySelector('.copy-box-notice-success')).not.toBeNull();

      await vi.advanceTimersByTimeAsync(2999);
      expect(shadow.querySelector('.copy-box-notice-success')).not.toBeNull();

      await vi.advanceTimersByTimeAsync(1);
      expect(shadow.querySelector('.copy-box-notice')).toBeNull();

      // 3. Error notice (failed Ctrl+S sync) auto-dismisses after 5000ms
      (shadow.querySelector('.box-unhide-btn') as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(0);
      const box50Rect = shadow.querySelector('svg rect') as SVGRectElement;
      box50Rect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
      await vi.advanceTimersByTimeAsync(0);
      (shadow.querySelector('.box-delete-btn') as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(0);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, composed: true }));
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }
      await vi.advanceTimersByTimeAsync(0);

      expect(shadow.querySelector('.copy-box-notice-error')?.textContent).toContain('Không thể xóa box');

      await vi.advanceTimersByTimeAsync(4999);
      expect(shadow.querySelector('.copy-box-notice-error')).not.toBeNull();

      await vi.advanceTimersByTimeAsync(1);
      expect(shadow.querySelector('.copy-box-notice')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows drawing a box and immediately resizing, moving, changing label, and deleting it with 0 server calls', async () => {
    const { source, createBox, updateBox, deleteBoxes, restoreBoxes } = createMockSource();
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);

    // Draw a new box from (20, 20) to (80, 80)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
    await flush();
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 20, clientY: 20, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 20, clientY: 20, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 80, clientY: 80, bubbles: true, composed: true }));
    await flush();
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    await flush();

    // Immediately hover inside the new box (65, 65) — outside box #50 — and resize SE from (80, 80) to (100, 100)
    stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 65, clientY: 65, bubbles: true, composed: true }));
    await flush();
    const seHandle = shadow.querySelector('svg rect.resize-handle[data-handle="se"]') as SVGRectElement;
    expect(seHandle).not.toBeNull();
    seHandle.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 100, clientY: 100, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 100, clientY: 100, bubbles: true, composed: true }));
    await flush();

    // New box is already selected from resize; immediately change label to 'person' using '2'
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('svg text')[1]?.textContent).toBe('person');

    // Immediately delete the newly drawn local box without ever syncing
    const deleteBtn = shadow.querySelector('.box-delete-btn') as HTMLButtonElement;
    expect(deleteBtn.disabled).toBe(false);
    deleteBtn.click();
    await flush();

    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);
    expect(createBox).not.toHaveBeenCalled();
    expect(updateBox).not.toHaveBeenCalled();
    expect(deleteBoxes).not.toHaveBeenCalled();
    expect(restoreBoxes).not.toHaveBeenCalled();
    // Net diff is 0 since the box was created and deleted locally before saving
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toBe('Lưu');
  });

  it('batches creates, updates, and deletes on Ctrl+S and clears the unsaved counter', async () => {
    const origDecode = HTMLImageElement.prototype.decode;
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      value: vi.fn(async () => {}),
      configurable: true,
    });
    try {
      const { source, createBox, updateBox, deleteBoxes, restoreBoxes } = createMockSource(2);
      source.getImage = vi.fn(async () => new Blob(['img'], { type: 'image/png' }));
      source.annotations.images['1'] = {
        id: 1,
        width: 200,
        height: 200,
        boxes: [
          {
            serverShapeId: 60,
            label: 'car',
            labelId: 1,
            xtl: 15,
            ytl: 15,
            xbr: 55,
            ybr: 55,
            serverPayload: { id: 60, label_id: 1, frame: 1, type: 'rectangle', points: [15, 15, 55, 55] },
          },
        ],
      };
      const updateBoxes = vi.fn(async ({ items }: { items: { image: { key: string }; box: Record<string, unknown>; label?: string; labelId?: number; xtl: number; ytl: number; xbr: number; ybr: number }[] }) => ({
        updated: items.map((item) => ({
          key: item.image.key,
          box: {
            ...item.box,
            label: item.label ?? item.box.label,
            labelId: item.labelId ?? item.box.labelId,
            xtl: item.xtl,
            ytl: item.ytl,
            xbr: item.xbr,
            ybr: item.ybr,
          },
        })),
      }));
      source.updateBoxes = updateBoxes as unknown as ViewerSource['updateBoxes'];

      handle = mountViewer(host, source);
      await flush();

      const shadow = host.shadowRoot!;
      const stage = mockStageBounds(shadow);
      (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
      await flush();

      // 1. Update existing box #50 on Frame 0 (change label to 'person')
      const box50Rect = shadow.querySelector('svg rect:not(.resize-handle)') as SVGRectElement;
      box50Rect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
      await flush();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, composed: true }));
      await flush();

      // 2. Draw 2 new boxes on Frame 0
      for (const [x1, y1, x2, y2] of [[80, 80, 110, 110], [120, 120, 160, 160]]) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
        await flush();
        stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: x1, clientY: y1, bubbles: true, composed: true }));
        stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: x1, clientY: y1, bubbles: true, composed: true }));
        window.dispatchEvent(new MouseEvent('mousemove', { clientX: x2, clientY: y2, bubbles: true, composed: true }));
        await flush();
        stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: x2, clientY: y2, bubbles: true, composed: true }));
        stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: x2, clientY: y2, bubbles: true, composed: true }));
        await flush();
      }

      // 3. Navigate to Frame 1 and delete box #60
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true }));
      await flush();
      const box60Rect = shadow.querySelector('svg rect:not(.resize-handle)') as SVGRectElement;
      box60Rect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
      await flush();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, composed: true }));
      await flush();

      // Before Ctrl+S: 0 server calls, dirty counter shows 4 (2 creates + 1 update + 1 delete)
      expect(createBox).not.toHaveBeenCalled();
      expect(restoreBoxes).not.toHaveBeenCalled();
      expect(updateBox).not.toHaveBeenCalled();
      expect(updateBoxes).not.toHaveBeenCalled();
      expect(deleteBoxes).not.toHaveBeenCalled();
      expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Lưu (4)');

      // Press Ctrl+S -> batches creates, updates, and deletes
      await pressCtrlS();
      expect(restoreBoxes).toHaveBeenCalledTimes(1);
      expect(restoreBoxes.mock.calls[0][0].items).toHaveLength(2);
      expect(updateBoxes).toHaveBeenCalledTimes(1);
      expect(updateBoxes.mock.calls[0][0].items[0]).toMatchObject({ label: 'person', labelId: 2 });
      expect(deleteBoxes).toHaveBeenCalledTimes(1);
      expect(deleteBoxes.mock.calls[0][0].items[0].box.serverShapeId).toBe(60);
      expect(shadow.querySelector('.viewer-save-btn')?.textContent).toBe('Lưu');
    } finally {
      Object.defineProperty(HTMLImageElement.prototype, 'decode', {
        value: origDecode,
        configurable: true,
      });
    }
  });

  it('auto-saves pending edits after the configured interval and respects 0 to disable auto-save', async () => {
    vi.useFakeTimers();
    try {
      const { source, createBox } = createMockSource();
      handle = mountViewer(host, source);
      await vi.advanceTimersByTimeAsync(0);

      const shadow = host.shadowRoot!;
      const stage = mockStageBounds(shadow);

      // Default auto-save interval is 15 minutes
      (shadow.querySelector('.viewer-shortcuts-btn') as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(0);
      const autoSaveInput = shadow.querySelector('#viewer-autosave-minutes') as HTMLInputElement;
      expect(autoSaveInput).not.toBeNull();
      expect(autoSaveInput.value).toBe('15');

      // Change auto-save interval to 2 minutes via popover
      autoSaveInput.value = '2';
      autoSaveInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(localStorage.getItem('imageview:autosave-minutes:v1')).toBe('2');

      // Draw a box locally
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
      await vi.advanceTimersByTimeAsync(0);
      stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 20, clientY: 20, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 20, clientY: 20, bubbles: true, composed: true }));
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 80, clientY: 80, bubbles: true, composed: true }));
      await vi.advanceTimersByTimeAsync(0);
      stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
      await vi.advanceTimersByTimeAsync(0);

      expect(createBox).not.toHaveBeenCalled();

      // Advance 1m 59s -> still not synced
      await vi.advanceTimersByTimeAsync(119_000);
      expect(createBox).not.toHaveBeenCalled();

      // Advance remaining 1s -> auto-save triggers sync!
      await vi.advanceTimersByTimeAsync(1_000);
      expect(createBox).toHaveBeenCalledTimes(1);
      expect(shadow.querySelector('.viewer-save-btn')?.textContent).toBe('Lưu');

      // Set auto-save to 0 (disabled) and draw another box -> does not auto-save even after 20 minutes
      autoSaveInput.value = '0';
      autoSaveInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      await vi.advanceTimersByTimeAsync(0);

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
      await vi.advanceTimersByTimeAsync(0);
      stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 100, clientY: 100, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 100, clientY: 100, bubbles: true, composed: true }));
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 150, clientY: 150, bubbles: true, composed: true }));
      await vi.advanceTimersByTimeAsync(0);
      stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 150, clientY: 150, bubbles: true, composed: true }));
      stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 150, clientY: 150, bubbles: true, composed: true }));
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
      expect(createBox).toHaveBeenCalledTimes(1);
      expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Lưu (1)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('prioritizes locked Working Job frames plus adjacent comparison neighbors', async () => {
    const { source } = createMockSource(4);
    source.jobs = [
      { id: 101, startFrame: 0, stopFrame: 1, assignee: 'alice' },
      { id: 102, startFrame: 2, stopFrame: 3 },
    ];
    const preloadFrames = vi.fn(async () => {});
    source.preloadFrames = preloadFrames;

    handle = mountViewer(host, source);
    await flush();
    expect(preloadFrames).not.toHaveBeenCalled();

    const shadow = host.shadowRoot!;
    const jobSelect = shadow.querySelector('.viewer-job-lock-select') as HTMLSelectElement;
    jobSelect.value = '102';
    jobSelect.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    await flush();

    expect(preloadFrames).toHaveBeenCalledTimes(1);
    expect(preloadFrames).toHaveBeenCalledWith([0, 1, 2, 3]);
  });

  it('uses setLockedJobRange when available instead of spawning a duplicate preloadFrames run', async () => {
    const { source } = createMockSource(4);
    source.jobs = [
      { id: 101, startFrame: 0, stopFrame: 1, assignee: 'alice' },
      { id: 102, startFrame: 2, stopFrame: 3 },
    ];
    const preloadFrames = vi.fn(async () => {});
    const setLockedJobRange = vi.fn();
    source.preloadFrames = preloadFrames;
    source.setLockedJobRange = setLockedJobRange;

    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    const jobSelect = shadow.querySelector('.viewer-job-lock-select') as HTMLSelectElement;
    jobSelect.value = '102';
    jobSelect.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    await flush();

    expect(preloadFrames).not.toHaveBeenCalled();
    expect(setLockedJobRange).toHaveBeenLastCalledWith({ startFrame: 2, stopFrame: 3 }, 0);
  });

  it('updates annotations in-place via handle.updateAnnotations without reloading images or resetting zoom/index', async () => {
    const { source } = createMockSource(2);
    handle = mountViewer(host, source);
    await flush();

    const shadow = host.shadowRoot!;
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    (shadow.querySelector('[aria-label="Phóng to"]') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await flush();

    const zoomBefore = (shadow.querySelector('.viewer-zoom-value') as HTMLButtonElement).textContent;
    const getImageCallsBefore = (source.getImage as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(shadow.querySelectorAll('svg rect:not(.resize-handle)').length).toBe(1);
    expect((shadow.querySelector('svg text') as SVGTextElement).textContent).toBe('car');

    handle.updateAnnotations?.({
      labels: source.annotations.labels,
      images: {
        '0': {
          id: 0,
          width: 200,
          height: 200,
          boxes: [
            {
              serverShapeId: 99,
              label: 'person',
              labelId: 2,
              xtl: 30,
              ytl: 30,
              xbr: 90,
              ybr: 90,
              serverPayload: { id: 99, label_id: 2, frame: 0, type: 'rectangle', points: [30, 30, 90, 90] },
            },
          ],
        },
        '1': { id: 1, width: 200, height: 200, boxes: [] },
      },
    });
    await flush();

    expect((source.getImage as ReturnType<typeof vi.fn>).mock.calls.length).toBe(getImageCallsBefore);
    expect((shadow.querySelector('.viewer-zoom-value') as HTMLButtonElement).textContent).toBe(zoomBefore);
    expect(shadow.textContent).toContain('1 / 2');
    expect((shadow.querySelector('svg text') as SVGTextElement).textContent).toBe('person');
    const updatedRect = shadow.querySelector('svg rect:not(.resize-handle)') as SVGRectElement;
    expect(updatedRect.getAttribute('width')).toBe('60');
    expect(updatedRect.getAttribute('height')).toBe('60');
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toBe('Lưu');
  });

  it('switches ImageView Shadow DOM language live via handle.setTranslate without remounting or losing unsaved edits', async () => {
    const { source } = createMockSource(2);
    handle = mountViewer(host, source, (text: string) => translate(text, 'en'));
    await flush();

    const shadow = host.shadowRoot!;
    const stage = mockStageBounds(shadow);
    const editBtn = shadow.querySelector('.box-toggle-btn') as HTMLButtonElement;
    expect(editBtn.textContent).toBe('Edit');
    editBtn.click();
    await flush();
    expect(editBtn.textContent).toBe('Editing');
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toBe('Save');

    // Draw a local unsaved box while in English
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, composed: true }));
    await flush();
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 80, clientY: 80, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 130, clientY: 130, bubbles: true, composed: true }));
    await flush();
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 130, clientY: 130, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 130, clientY: 130, bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Save (1)');
    expect(shadow.querySelector('.copy-box-notice')?.textContent).toContain('Drew "car" box on Frame 0 (press Ctrl+S to save).');

    // Switch live to Vietnamese without remounting
    handle.setTranslate?.(undefined);
    await flush();
    expect(editBtn.textContent).toBe('Đang chỉnh sửa');
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Lưu (1)');
    expect(handle.getEditState?.()?.count).toBe(1);

    // Switch back to English live
    handle.setTranslate?.((text: string) => translate(text, 'en'));
    await flush();
    expect(editBtn.textContent).toBe('Editing');
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Save (1)');
    expect(handle.getEditState?.()?.count).toBe(1);
  });

  it('navigates to the requested frame, shows boxes, selects matched shape IDs, and zooms to bounds via handle.focusTarget', async () => {
    const { source } = createMockSource(2);
    source.images[1].frameId = 42;
    source.annotations.images['1'] = {
      id: 1,
      width: 1000,
      height: 1000,
      boxes: [
        {
          serverShapeId: 501,
          label: 'car',
          labelId: 1,
          xtl: 400,
          ytl: 400,
          xbr: 480,
          ybr: 480,
          serverPayload: { id: 501, label_id: 1, frame: 42, type: 'rectangle', points: [400, 400, 480, 480] },
        },
        {
          serverShapeId: 502,
          label: 'car',
          labelId: 1,
          xtl: 405,
          ytl: 405,
          xbr: 485,
          ybr: 485,
          serverPayload: { id: 502, label_id: 1, frame: 42, type: 'rectangle', points: [405, 405, 485, 485] },
        },
      ],
    };
    source.images[1].width = 1000;
    source.images[1].height = 1000;

    handle = mountViewer(host, source);
    await flush();
    const shadow = host.shadowRoot!;
    const stage = shadow.querySelector('.viewer-stage') as HTMLElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      width: 800,
      height: 600,
      top: 0,
      left: 0,
      right: 800,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    expect(shadow.textContent).toContain('1 / 2');

    const ok = handle.focusTarget?.({
      frameId: 42,
      frameName: source.images[1].name,
      bounds: { xtl: 400, ytl: 400, xbr: 485, ybr: 485 },
      boxIds: [501, 502],
    });
    await flush();

    expect(ok).toBe(true);
    expect(shadow.textContent).toContain('2 / 2');
    // Boxes are automatically turned on
    const rects = shadow.querySelectorAll('svg rect:not(.resize-handle)');
    expect(rects.length).toBeGreaterThanOrEqual(2);
    // Zoomed in substantially past fit scale (fit on 1000x1000 in 800x600 is 60%)
    const zoomText = (shadow.querySelector('.viewer-zoom-value') as HTMLButtonElement).textContent || '0%';
    const zoomPercent = parseInt(zoomText.replace('%', ''), 10);
    expect(zoomPercent).toBeGreaterThan(150);
  });

  it('renders a dismissible mask overlay bar and zooms to mask bounds when focusTarget includes maskOverlay', async () => {
    const { source } = createMockSource(2);
    source.images[1].frameId = 201;
    source.images[1].width = 1000;
    source.images[1].height = 1000;

    handle = mountViewer(host, source);
    await flush();
    const shadow = host.shadowRoot!;
    const stage = shadow.querySelector('.viewer-stage') as HTMLElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      width: 800,
      height: 600,
      top: 0,
      left: 0,
      right: 800,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const ok = handle.focusTarget?.({
      frameId: 201,
      bounds: { xtl: 300, ytl: 300, xbr: 360, ybr: 360 },
      summaryLabel: '22 px · 100.0%',
      maskOverlay: [
        { id: '20805599', label: 'person', color: '#c06060', xtl: 300, ytl: 300, xbr: 340, ybr: 340, maskRle: [0, 1600], hatched: true },
        { id: '20805598', label: 'person', color: '#f59e0b', xtl: 320, ytl: 320, xbr: 360, ybr: 360, maskRle: [0, 1600], hatched: false },
      ],
    });
    await flush();

    expect(ok).toBe(true);
    expect(shadow.textContent).toContain('2 / 2');
    const bar = shadow.querySelector('.viewer-mask-overlay-bar');
    expect(bar).not.toBeNull();
    expect(bar?.textContent).toContain('22 px · 100.0%');
    expect(bar?.textContent).toContain('person #20805599');
    expect(bar?.textContent).toContain('person #20805598');
    expect(shadow.querySelector('.viewer-focus-mask-canvas')).not.toBeNull();

    // Toggle mask visibility and dismiss overlay
    const toggleBtn = bar!.querySelector('.viewer-mask-toggle-btn') as HTMLButtonElement;
    toggleBtn.click();
    await flush();
    expect(toggleBtn.classList.contains('is-hidden')).toBe(true);

    const closeBtn = bar!.querySelector('.viewer-mask-close-btn') as HTMLButtonElement;
    closeBtn.click();
    await flush();
    expect(shadow.querySelector('.viewer-mask-overlay-bar')).toBeNull();
  });

  it('renders mask bounding boxes, labels, and pixel layer canvas when Show boxes is enabled', async () => {
    const { source } = createMockSource(1);
    source.images[0].width = 200;
    source.images[0].height = 200;
    source.annotations.images['0'] = {
      id: 0,
      width: 200,
      height: 200,
      boxes: [
        {
          serverShapeId: 888,
          shapeType: 'mask',
          maskRle: [0, 400],
          label: 'person',
          labelId: 1,
          xtl: 10,
          ytl: 20,
          xbr: 30,
          ybr: 40,
          serverPayload: { id: 888, label_id: 1, frame: 0, type: 'mask', points: [0, 400, 10, 20, 29, 39] },
        },
      ],
    };

    handle = mountViewer(host, source);
    await flush();
    const shadow = host.shadowRoot!;
    const boxToggle = shadow.querySelector('.box-toggle-btn') as HTMLButtonElement;
    boxToggle.click();
    await flush();

    // Dashed bbox rect + label badge + read-only mask pixel canvas
    const maskRect = shadow.querySelector('svg rect:not(.resize-handle)') as SVGRectElement;
    expect(maskRect).not.toBeNull();
    expect(maskRect.getAttribute('stroke-dasharray')).toBe('4 2');
    expect((shadow.querySelector('svg text') as SVGTextElement).textContent).toBe('person');
    expect(shadow.querySelector('.viewer-masks-canvas')).not.toBeNull();

    // Clicking the mask does not show rectangle resize handles
    maskRect.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelectorAll('.resize-handle')).toHaveLength(0);
  });

  it('hides Brush and Eraser on rectangle-only tasks and enables mask drawing/editing on mask tasks', async () => {
    // 1. Rectangle-only task: mask tools are hidden
    const rectOnly = createMockSource(1);
    handle = mountViewer(host, rectOnly.source);
    await flush();
    let shadow = host.shadowRoot!;
    expect(shadow.querySelector('.viewer-mask-brush-btn')).toBeNull();
    expect(shadow.querySelector('.viewer-mask-eraser-btn')).toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, composed: true }));
    await flush();
    expect(shadow.querySelector('.viewer-brush-controls')).toBeNull();
    handle.dispose();

    // 2. Mask-enabled task: Brush and Eraser are shown and painting creates a mask saved with RLE
    const maskTask = createMockSource(1);
    maskTask.source.supportsMask = true;
    maskTask.source.images[0].width = 100;
    maskTask.source.images[0].height = 100;
    maskTask.source.annotations.images['0'] = { id: 0, width: 100, height: 100, boxes: [] };

    handle = mountViewer(host, maskTask.source);
    await flush();
    shadow = host.shadowRoot!;
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();
    const brushBtn = shadow.querySelector('.viewer-mask-brush-btn') as HTMLButtonElement;
    const eraserBtn = shadow.querySelector('.viewer-mask-eraser-btn') as HTMLButtonElement;
    expect(brushBtn).not.toBeNull();
    expect(eraserBtn).not.toBeNull();

    brushBtn.click();
    await flush();
    expect(shadow.querySelector('.viewer-brush-controls')).not.toBeNull();

    const stage = shadow.querySelector('.viewer-stage') as HTMLElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      width: 100,
      height: 100,
      top: 0,
      left: 0,
      right: 100,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 40, clientY: 40, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 55, clientY: 40, bubbles: true, composed: true }));
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, composed: true }));
    await flush();

    expect(handle.getEditState?.()?.count).toBe(1);
    expect(shadow.querySelector('.viewer-save-btn')?.textContent).toContain('Lưu (1)');
    expect(await handle.savePendingChanges?.()).toBe(true);
    expect(maskTask.source.createBox).toHaveBeenCalledTimes(1);
    expect(vi.mocked(maskTask.source.createBox!).mock.calls[0][0]).toMatchObject({
      shapeType: 'mask',
      maskRle: expect.any(Array),
    });
  });

  it('supports CVAT Appearance controls (Color by, Opacity, Selected opacity) and mask overlap rule popover', async () => {
    const maskTask = createMockSource(1);
    maskTask.source.supportsMask = true;
    maskTask.source.images[0].width = 100;
    maskTask.source.images[0].height = 100;
    handle = mountViewer(host, maskTask.source);
    await flush();
    const shadow = host.shadowRoot!;

    // Open Color/Appearance popover
    (shadow.querySelector('.box-color-btn') as HTMLButtonElement).click();
    await flush();
    const colorByButtons = [...shadow.querySelectorAll('.appearance-color-by button')] as HTMLButtonElement[];
    expect(colorByButtons.map((b) => b.textContent?.trim())).toEqual(['Label', 'Instance', 'Group']);
    colorByButtons[1].click();
    await flush();
    expect(colorByButtons[1].classList.contains('active')).toBe(true);

    const opacitySlider = shadow.querySelector('.viewer-opacity-slider') as HTMLInputElement;
    opacitySlider.value = '65';
    opacitySlider.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    await flush();
    expect(opacitySlider.value).toBe('65');

    // Open Show boxes & Brush -> Overlap mode & Rules popover
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();
    (shadow.querySelector('.viewer-mask-brush-btn') as HTMLButtonElement).click();
    await flush();
    const modeBtns = [...shadow.querySelectorAll('.viewer-overlap-mode-btn')] as HTMLButtonElement[];
    expect(modeBtns.map((b) => b.textContent?.trim())).toEqual(['Tắt', 'Tách biên', 'Ghi đè']);
    expect(modeBtns[1].classList.contains('active')).toBe(true);

    modeBtns[2].click();
    await flush();
    expect(modeBtns[2].classList.contains('active')).toBe(true);

    // Open rules popover
    const rulesBtn = [...shadow.querySelectorAll('.viewer-brush-controls button')].find((b) => b.textContent?.trim() === 'Quy tắc') as HTMLButtonElement;
    rulesBtn.click();
    await flush();
    expect(shadow.querySelector('.mask-rules-popover')).not.toBeNull();
    expect(shadow.querySelector('.mask-rules-popover')?.textContent).toContain('head ↔ person');
  });

  it('previews head clipping without writing and undoes the batch without touching person', async () => {
    const task = createMockSource(1);
    task.source.supportsMask = true;
    task.source.images[0].width = task.source.images[0].height = 100;
    task.source.annotations.images['0'] = {
      id: 0, width: 100, height: 100,
      boxes: ['head', 'person'].map((label, i) => ({
        serverShapeId: i + 1, label, labelId: i + 1, shapeType: 'mask' as const,
        xtl: i * 2, ytl: 0, xbr: 10, ybr: 10, maskRle: [0, i ? 80 : 100],
      })),
    };
    handle = mountViewer(host, task.source);
    await flush();
    const shadow = host.shadowRoot!;
    function clickText(label: string) {
      const btn = [...shadow.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
      expect(btn).toBeTruthy();
      btn!.click();
    }
    (shadow.querySelector('.box-toggle-btn') as HTMLButtonElement).click();
    await flush();
    (shadow.querySelector('.viewer-mask-brush-btn') as HTMLButtonElement).click();
    await flush();
    clickText('Quy tắc');
    clickText('Xem trước cắt đầu · frame này');
    await flush();
    expect(shadow.querySelector('.mask-rules-popover')?.textContent).toContain('20 px');
    expect(handle.getEditState?.()?.count).toBe(0);
    clickText('Áp dụng');
    await flush();
    expect(handle.getEditState?.()?.count).toBe(1);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true }));
    await flush();
    expect(handle.getEditState?.()?.count).toBe(0);
    expect(task.source.updateBox).not.toHaveBeenCalled();
  });

  it('enters mask edit mode on Shift+Double-Click with CVAT floating toolbar and supports Polygon + drawing', async () => {
    const maskTask = createMockSource(1);
    maskTask.source.supportsMask = true;
    maskTask.source.images[0].width = 100;
    maskTask.source.images[0].height = 100;
    maskTask.source.annotations.images['0'] = {
      id: 0,
      width: 100,
      height: 100,
      boxes: [
        {
          serverShapeId: 777,
          shapeType: 'mask',
          maskRle: [0, 400],
          label: 'car',
          labelId: 1,
          xtl: 10,
          ytl: 10,
          xbr: 30,
          ybr: 30,
          serverPayload: { id: 777, label_id: 1, frame: 0, type: 'mask', points: [0, 400, 10, 10, 29, 29] },
        },
      ],
    };

    handle = mountViewer(host, maskTask.source);
    await flush();
    const shadow = host.shadowRoot!;
    const stage = shadow.querySelector('.viewer-stage') as HTMLElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      width: 100,
      height: 100,
      top: 0,
      left: 0,
      right: 100,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Shift + Double-Click directly on the mask at (20, 20)
    stage.dispatchEvent(new MouseEvent('dblclick', { shiftKey: true, clientX: 20, clientY: 20, bubbles: true, composed: true }));
    await flush();

    const floatingBar = shadow.querySelector('.viewer-mask-floating-toolbar');
    expect(floatingBar).not.toBeNull();
    expect(floatingBar!.querySelectorAll('.viewer-mask-ft-btn')).toHaveLength(9);
    expect(floatingBar!.querySelector('.is-continue')).not.toBeNull();
    expect(floatingBar!.querySelector('.is-handle')).not.toBeNull();
    const brushSize = floatingBar!.querySelector('.viewer-mask-ft-size') as HTMLInputElement;
    const initialSize = Number(brushSize.value);
    stage.dispatchEvent(new WheelEvent('wheel', { shiftKey: true, deltaY: -100, bubbles: true, cancelable: true }));
    await flush();
    expect(Number(brushSize.value)).toBe(initialSize + 2);

    // Switch to Polygon + and click 4 corners to expand the mask
    (floatingBar!.querySelector('[aria-label="Thêm bằng Polygon"]') as HTMLButtonElement).click();
    await flush();
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 40, clientY: 40, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 60, clientY: 40, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 60, clientY: 60, bubbles: true, composed: true }));
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 40, clientY: 60, bubbles: true, composed: true }));
    await flush();

    expect(shadow.querySelector('.viewer-mask-poly-draft')).not.toBeNull();
    // A polygon in progress consumes Ctrl+Z without rolling back saved objects.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    await flush();
    expect(shadow.querySelector('.viewer-mask-poly-draft')).not.toBeNull();
    expect(handle.getEditState?.()?.count).toBe(0);
    stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 40, clientY: 60, bubbles: true, composed: true }));
    await flush();
    // Commit via Done ✓ button
    (floatingBar!.querySelector('.viewer-mask-ft-btn.is-done') as HTMLButtonElement).click();
    await flush();

    expect(handle.getEditState?.()?.count).toBe(1);
    expect(shadow.querySelector('.viewer-mask-poly-draft')).toBeNull();

    // Shift+N starts another object, plain N exits editing.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'N', shiftKey: true, bubbles: true }));
    await flush();
    expect(shadow.querySelector('.viewer-mask-brush-btn.active')).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
    await flush();
    expect(shadow.querySelector('.viewer-mask-floating-toolbar')).toBeNull();
  });
});

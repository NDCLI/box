import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../i18n/LocaleProvider';
import { useDuplicateDetection, type UseDuplicateDetectionReturn } from '../hooks/useDuplicateDetection';
import type { CVATBox, CVATDataset, DetectionSettings } from '../types';
import ConfigPanel, { type ConfigPanelProps } from './ConfigPanel';

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('useDuplicateDetection defaults', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('defaults overlapThreshold to 70% with useIoU enabled', () => {
    let capturedSettings: DetectionSettings | null = null;

    function Probe() {
      const detection = useDuplicateDetection({
        dataset: null,
        excludeLabels: [],
        skipFrameFilterEnabled: false,
      });
      capturedSettings = detection.settings;
      return null;
    }

    act(() => {
      root.render(<Probe />);
    });

    expect(capturedSettings).toEqual({
      matchLabelOnly: true,
      tolerancePx: 0,
      overlapThreshold: 70,
      useIoU: true,
    });
  });

  it('computes stats accurately via frameSummaries across frame ranges, skipFrameFilterEnabled, excludeLabels, and pass attributes', () => {
    const makeBox = (
      id: string,
      globalIndex: number,
      label: string,
      coords: [number, number, number, number],
      attributes: { name: string; value: string }[] = [],
    ): CVATBox => ({
      id,
      label,
      xtl: coords[0],
      ytl: coords[1],
      xbr: coords[2],
      ybr: coords[3],
      occluded: false,
      attributes,
      originalIndex: globalIndex,
      globalIndex,
    });

    const dataset: CVATDataset = {
      filename: 'test.xml',
      labels: ['car', '_excl', 'CustomIgnore', 'SKIP_FRAME', '_exclude', 'truck', 'person'],
      type: 'images',
      frames: [
        {
          id: '10',
          name: 'frame_0010.jpg',
          width: 1000,
          height: 1000,
          boxes: [
            makeBox('b1', 101, 'car', [10, 10, 110, 110]),
            makeBox('b2', 102, 'car', [10, 10, 110, 110]),
            makeBox('b3', 103, '_excl', [200, 200, 250, 250]),
            makeBox('b4', 104, 'CustomIgnore', [300, 300, 350, 350]),
          ],
        },
        {
          id: '11',
          name: 'frame_0011.jpg',
          width: 1000,
          height: 1000,
          boxes: [],
        },
        {
          id: '12',
          name: 'frame_0012.jpg',
          width: 1000,
          height: 1000,
          boxes: [
            makeBox('b5', 201, 'SKIP_FRAME', [0, 0, 50, 50]),
            makeBox('b6', 202, 'car', [10, 10, 110, 110]),
            makeBox('b7', 203, 'car', [10, 10, 110, 110]),
            makeBox('b8', 204, '_exclude', [150, 150, 200, 200]),
            makeBox('b9', 205, 'CustomIgnore', [250, 250, 300, 300]),
          ],
        },
        {
          id: '13',
          name: 'frame_0013.jpg',
          width: 1000,
          height: 1000,
          boxes: [
            makeBox('b10', 301, 'truck', [0, 0, 40, 40], [{ name: 'Pass', value: ' YES ' }]),
            makeBox('b11', 302, 'car', [50, 50, 100, 100]),
          ],
        },
        {
          id: '14',
          name: 'frame_0014.jpg',
          width: 1000,
          height: 1000,
          boxes: [
            makeBox('b12', 401, 'person', [0, 0, 20, 20], [{ name: 'pass', value: 'false' }]),
            makeBox('b13', 402, 'car', [100, 100, 150, 150]),
          ],
        },
        {
          id: 'not-a-number',
          name: 'invalid.jpg',
          width: 1000,
          height: 1000,
          boxes: [makeBox('b14', 999, 'ghost', [0, 0, 10, 10])],
        },
      ],
    };

    let latest!: UseDuplicateDetectionReturn;

    function Probe({
      excludeLabels,
      skipFrameFilterEnabled,
    }: {
      excludeLabels: string[];
      skipFrameFilterEnabled: boolean;
    }) {
      latest = useDuplicateDetection({
        dataset,
        excludeLabels,
        skipFrameFilterEnabled,
      });
      return null;
    }

    // 1. Full range (10..14), skipFrameFilterEnabled=true, excludeLabels=['customignore']
    act(() => {
      root.render(<Probe excludeLabels={['customignore']} skipFrameFilterEnabled={true} />);
    });

    expect(latest.frameRange).toEqual({ min: 10, max: 14 });
    expect(latest.stats).toEqual({
      totalFrames: 5,
      totalBoxes: 13,
      totalDuplicates: 1,
      affectedFramesCount: 1,
      duplicatePercent: 7.69,
      firstBoxId: '101',
      lastBoxId: '402',
      labelBreakdown: [
        { label: 'car', count: 6 },
        { label: 'CustomIgnore', count: 2 },
        { label: '_excl', count: 1 },
        { label: 'SKIP_FRAME', count: 1 },
        { label: '_exclude', count: 1 },
        { label: 'truck', count: 1 },
        { label: 'person', count: 1 },
      ],
      totalValidBoxes: 12,
      excludeCount: 7,
      framesWithSkipCount: 3,
      finalCount: 4,
      frameRange: { min: 10, max: 14 },
    });

    // 2. Full range (10..14), skipFrameFilterEnabled=false, excludeLabels=[]
    act(() => {
      root.render(<Probe excludeLabels={[]} skipFrameFilterEnabled={false} />);
    });

    expect(latest.stats.totalFrames).toBe(5);
    expect(latest.stats.totalBoxes).toBe(13);
    expect(latest.stats.totalDuplicates).toBe(2);
    expect(latest.stats.affectedFramesCount).toBe(2);
    expect(latest.stats.duplicatePercent).toBe(15.38);
    expect(latest.stats.totalValidBoxes).toBe(11);
    expect(latest.stats.excludeCount).toBe(8);
    expect(latest.stats.framesWithSkipCount).toBe(3);
    expect(latest.stats.finalCount).toBe(5);
    expect(latest.stats.firstBoxId).toBe('101');
    expect(latest.stats.lastBoxId).toBe('402');

    // 3. Narrow frame range (12..13) with skipFrameFilterEnabled=true, excludeLabels=['customignore']
    act(() => {
      root.render(<Probe excludeLabels={['customignore']} skipFrameFilterEnabled={true} />);
    });
    act(() => {
      latest.setFrameRangeStart('12');
      latest.setFrameRangeEnd('13');
    });

    expect(latest.stats).toEqual({
      totalFrames: 2,
      totalBoxes: 7,
      totalDuplicates: 0,
      affectedFramesCount: 0,
      duplicatePercent: 0,
      firstBoxId: '201',
      lastBoxId: '302',
      labelBreakdown: [
        { label: 'car', count: 3 },
        { label: 'SKIP_FRAME', count: 1 },
        { label: '_exclude', count: 1 },
        { label: 'CustomIgnore', count: 1 },
        { label: 'truck', count: 1 },
      ],
      totalValidBoxes: 7,
      excludeCount: 5,
      framesWithSkipCount: 2,
      finalCount: 0,
      frameRange: { min: 10, max: 14 },
    });
    expect(latest.baseFilteredGroups).toHaveLength(0);

    // 4. Same frame range (12..13) with skipFrameFilterEnabled=false -> frame 12 duplicates included
    act(() => {
      root.render(<Probe excludeLabels={['customignore']} skipFrameFilterEnabled={false} />);
    });

    expect(latest.stats.totalFrames).toBe(2);
    expect(latest.stats.totalBoxes).toBe(7);
    expect(latest.stats.excludeCount).toBe(7);
    expect(latest.stats.framesWithSkipCount).toBe(2);
    expect(latest.stats.finalCount).toBe(0);
    expect(latest.stats.totalDuplicates).toBe(1);
    expect(latest.stats.affectedFramesCount).toBe(1);
    expect(latest.baseFilteredGroups).toHaveLength(1);
    expect(latest.baseFilteredGroups[0].frameId).toBe('12');

    // 5. Empty-only frame range (11..11) -> em-dash box IDs and skip counted for no-box frame
    act(() => {
      latest.setFrameRangeStart('11');
      latest.setFrameRangeEnd('11');
    });

    expect(latest.stats.totalFrames).toBe(1);
    expect(latest.stats.totalBoxes).toBe(0);
    expect(latest.stats.firstBoxId).toBe('—');
    expect(latest.stats.lastBoxId).toBe('—');
    expect(latest.stats.excludeCount).toBe(0);
    expect(latest.stats.framesWithSkipCount).toBe(1);
    expect(latest.stats.finalCount).toBe(0);
    expect(latest.stats.totalDuplicates).toBe(0);
    expect(latest.stats.labelBreakdown).toEqual([]);
  });
});

describe('ConfigPanel frame range debouncing', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  const defaultSettings: DetectionSettings = {
    matchLabelOnly: true,
    tolerancePx: 0,
    overlapThreshold: 70,
    useIoU: true,
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function renderPanel(overrides?: Partial<ConfigPanelProps>) {
    const props = {
      frameRange: { min: 0, max: 8000 },
      frameRangeStart: '0',
      frameRangeEnd: '8000',
      onFrameRangeStartChange: vi.fn(),
      onFrameRangeEndChange: vi.fn(),
      excludeLabels: [],
      onSaveExcludeLabels: vi.fn(),
      skipFrameFilterEnabled: false,
      onSkipFrameFilterEnabledChange: vi.fn(),
      settings: defaultSettings,
      onSettingsChange: vi.fn(),
      ...overrides,
    };

    act(() => {
      root.render(
        <LocaleProvider>
          <ConfigPanel {...props} />
        </LocaleProvider>,
      );
    });

    const inputs = container.querySelectorAll<HTMLInputElement>('input[type="number"]');
    return {
      props,
      startInput: inputs[0],
      endInput: inputs[1],
    };
  }

  it('debounces rapid frame-range typing by 250ms without calling parent on every keystroke', () => {
    const { props, startInput, endInput } = renderPanel();

    act(() => {
      setInputValue(startInput, '1');
      setInputValue(startInput, '12');
      setInputValue(startInput, '125');
    });

    expect(startInput.value).toBe('125');
    expect(props.onFrameRangeStartChange).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(249);
    });
    expect(props.onFrameRangeStartChange).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(props.onFrameRangeStartChange).toHaveBeenCalledTimes(1);
    expect(props.onFrameRangeStartChange).toHaveBeenCalledWith('125');

    act(() => {
      setInputValue(endInput, '4000');
      setInputValue(endInput, '4500');
    });
    expect(endInput.value).toBe('4500');
    expect(props.onFrameRangeEndChange).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(249);
    });
    expect(props.onFrameRangeEndChange).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(props.onFrameRangeEndChange).toHaveBeenCalledTimes(1);
    expect(props.onFrameRangeEndChange).toHaveBeenCalledWith('4500');
  });

  it('flushes immediately on Enter and onBlur without firing twice after debounce', () => {
    const { props, startInput, endInput } = renderPanel();

    act(() => {
      setInputValue(startInput, '250');
    });
    expect(props.onFrameRangeStartChange).not.toHaveBeenCalled();

    act(() => {
      startInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(props.onFrameRangeStartChange).toHaveBeenCalledTimes(1);
    expect(props.onFrameRangeStartChange).toHaveBeenCalledWith('250');

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(props.onFrameRangeStartChange).toHaveBeenCalledTimes(1);

    act(() => {
      setInputValue(endInput, '5000');
    });
    expect(props.onFrameRangeEndChange).not.toHaveBeenCalled();

    act(() => {
      endInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(props.onFrameRangeEndChange).toHaveBeenCalledTimes(1);
    expect(props.onFrameRangeEndChange).toHaveBeenCalledWith('5000');

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(props.onFrameRangeEndChange).toHaveBeenCalledTimes(1);
  });

  it('clears immediately on × button click and cancels pending debounce timers', () => {
    const { props, startInput, endInput } = renderPanel();

    act(() => {
      setInputValue(startInput, '300');
      setInputValue(endInput, '700');
    });
    expect(props.onFrameRangeStartChange).not.toHaveBeenCalled();
    expect(props.onFrameRangeEndChange).not.toHaveBeenCalled();

    const clearBtn = container.querySelector<HTMLButtonElement>('button[title="Xóa bộ lọc vùng frame"]');
    expect(clearBtn).not.toBeNull();

    act(() => {
      clearBtn!.click();
    });

    expect(startInput.value).toBe('0');
    expect(endInput.value).toBe('8000');
    expect(props.onFrameRangeStartChange).toHaveBeenCalledTimes(1);
    expect(props.onFrameRangeStartChange).toHaveBeenCalledWith('0');
    expect(props.onFrameRangeEndChange).toHaveBeenCalledTimes(1);
    expect(props.onFrameRangeEndChange).toHaveBeenCalledWith('8000');

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(props.onFrameRangeStartChange).toHaveBeenCalledTimes(1);
    expect(props.onFrameRangeEndChange).toHaveBeenCalledTimes(1);
  });

  it('syncs drafts when props change externally and clears pending timers on unmount', () => {
    const { props, startInput } = renderPanel();

    act(() => {
      setInputValue(startInput, '999');
    });
    expect(startInput.value).toBe('999');

    renderPanel({
      ...props,
      frameRangeStart: '50',
      frameRangeEnd: '6000',
    });

    expect(startInput.value).toBe('50');

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(props.onFrameRangeStartChange).not.toHaveBeenCalled();

    act(() => {
      setInputValue(startInput, '1234');
    });
    act(() => {
      root.unmount();
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(props.onFrameRangeStartChange).not.toHaveBeenCalled();

    // Recreate root so afterEach unmount is a clean no-op
    root = createRoot(container);
  });
});

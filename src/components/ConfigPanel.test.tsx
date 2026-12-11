import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../i18n/LocaleProvider';
import { useDuplicateDetection } from '../hooks/useDuplicateDetection';
import type { DetectionSettings } from '../types';
import ConfigPanel from './ConfigPanel';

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

  function renderPanel(overrides?: Partial<Parameters<typeof ConfigPanel>[0]>) {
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

  it('debounces rapid frame-range typing by 180ms without calling parent on every keystroke', () => {
    const { props, startInput, endInput } = renderPanel();

    act(() => {
      setInputValue(startInput, '1');
      setInputValue(startInput, '12');
      setInputValue(startInput, '125');
    });

    expect(startInput.value).toBe('125');
    expect(props.onFrameRangeStartChange).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(179);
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
      vi.advanceTimersByTime(180);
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
      vi.advanceTimersByTime(250);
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
      vi.advanceTimersByTime(250);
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
      vi.advanceTimersByTime(250);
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
      vi.advanceTimersByTime(250);
    });
    expect(props.onFrameRangeStartChange).not.toHaveBeenCalled();

    act(() => {
      setInputValue(startInput, '1234');
    });
    act(() => {
      root.unmount();
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(props.onFrameRangeStartChange).not.toHaveBeenCalled();

    // Recreate root so afterEach unmount is a clean no-op
    root = createRoot(container);
  });
});

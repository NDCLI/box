import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import StatusBanners from './StatusBanners';

interface RenderProps {
  isLoading?: boolean;
  error?: string | null;
  successMsg?: string | null;
  onDismissError?: () => void;
  onDismissSuccess?: () => void;
}

function mountStatusBanners(initialProps: RenderProps = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const onDismissError = initialProps.onDismissError ?? vi.fn();
  const onDismissSuccess = initialProps.onDismissSuccess ?? vi.fn();

  const render = (props: RenderProps = {}) => {
    act(() => {
      root.render(
        <StatusBanners
          isLoading={props.isLoading ?? false}
          error={props.error ?? null}
          successMsg={props.successMsg ?? null}
          onDismissError={props.onDismissError ?? onDismissError}
          onDismissSuccess={props.onDismissSuccess ?? onDismissSuccess}
        />,
      );
    });
  };

  render(initialProps);

  return { container, root, render, onDismissError, onDismissSuccess };
}

describe('StatusBanners auto-dismiss', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('auto-dismisses successMsg after 3500ms', () => {
    vi.useFakeTimers();
    const onDismissSuccess = vi.fn();
    const { container, root } = mountStatusBanners({
      successMsg: 'Đã xuất file thành công.',
      onDismissSuccess,
    });

    expect(container.textContent).toContain('Đã xuất file thành công.');

    act(() => {
      vi.advanceTimersByTime(3499);
    });
    expect(onDismissSuccess).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismissSuccess).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it('auto-dismisses error after 6000ms', () => {
    vi.useFakeTimers();
    const onDismissError = vi.fn();
    const { container, root } = mountStatusBanners({
      error: 'Không thể tải tệp lên.',
      onDismissError,
    });

    expect(container.textContent).toContain('Không thể tải tệp lên.');

    act(() => {
      vi.advanceTimersByTime(5999);
    });
    expect(onDismissError).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismissError).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it('resets timers on message change, does not reset on unrelated callback re-renders, and cleans up on unmount', () => {
    vi.useFakeTimers();
    const onDismissSuccess1 = vi.fn();
    const onDismissSuccess2 = vi.fn();
    const { render, root } = mountStatusBanners({
      successMsg: 'First success',
      onDismissSuccess: onDismissSuccess1,
    });

    act(() => {
      vi.advanceTimersByTime(2000);
    });

    // Re-render with same message and a new callback identity should keep original timer
    render({
      successMsg: 'First success',
      onDismissSuccess: onDismissSuccess2,
    });

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(onDismissSuccess1).not.toHaveBeenCalled();
    expect(onDismissSuccess2).toHaveBeenCalledTimes(1);

    // New message starts a fresh 3500ms timer, cancelled on unmount
    const onDismissSuccess3 = vi.fn();
    render({
      successMsg: 'Second success',
      onDismissSuccess: onDismissSuccess3,
    });

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    act(() => root.unmount());

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(onDismissSuccess3).not.toHaveBeenCalled();
  });

  it('keeps manual close buttons working for success and error banners', () => {
    const onDismissSuccess = vi.fn();
    const onDismissError = vi.fn();
    const { container, root } = mountStatusBanners({
      error: 'Err',
      successMsg: 'Ok',
      onDismissError,
      onDismissSuccess,
    });

    const closeButtons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Đóng"]');
    expect(closeButtons.length).toBe(2);

    act(() => {
      closeButtons[0].click();
      closeButtons[1].click();
    });
    expect(onDismissError).toHaveBeenCalledTimes(1);
    expect(onDismissSuccess).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });
});

import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../i18n/LocaleProvider';
import { ThemeProvider } from '../theme/ThemeProvider';
import SettingsPanel from './SettingsPanel';

type ProgressCallback = (progress: { percent: number; phase: 'download' | 'prepare' | 'restart' }) => void;

function renderSettingsPanel() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  act(() => {
    root.render(
      <ThemeProvider>
        <LocaleProvider>
          <SettingsPanel />
        </LocaleProvider>
      </ThemeProvider>,
    );
  });

  return { container, root };
}

describe('SettingsPanel updates', () => {
  const originalDesktop = window.cvatDesktop;

  afterEach(() => {
    window.cvatDesktop = originalDesktop;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('subscribes to onUpdateProgress and renders download, prepare, and restart phases', async () => {
    let progressHandler: ProgressCallback | undefined;
    const unsubscribe = vi.fn();

    window.cvatDesktop = {
      getAppInfo: vi.fn().mockResolvedValue({
        version: '1.2.15',
        executablePath: 'C:\\CVAT Tools.exe',
        lastUpdate: null,
      }),
      onUpdateProgress: vi.fn((cb: ProgressCallback) => {
        progressHandler = cb;
        return unsubscribe;
      }),
      checkForUpdates: vi.fn().mockResolvedValue({
        available: true,
        updating: true,
        version: '1.2.16',
        message: 'Đang tải và cài đặt phiên bản 1.2.16, ứng dụng sẽ tự khởi động lại…',
      } as { available?: boolean; version?: string; message?: string }),
      request: vi.fn(),
      getStoredToken: vi.fn(),
      saveToken: vi.fn(),
      hasDefaultToken: vi.fn(),
    };

    const { container, root } = renderSettingsPanel();
    await act(async () => {
      await Promise.resolve();
    });

    expect(progressHandler).toBeTypeOf('function');

    act(() => {
      progressHandler?.({ percent: 42, phase: 'download' });
    });
    expect(container.textContent).toContain('42%');

    act(() => {
      progressHandler?.({ percent: 100, phase: 'prepare' });
    });
    expect(container.textContent).toContain('100%');

    act(() => {
      progressHandler?.({ percent: 100, phase: 'restart' });
    });
    expect(container.textContent).toContain('Restarting application');

    const checkButton = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Check for updates'),
    )!;
    await act(async () => {
      checkButton.click();
      await Promise.resolve();
    });

    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toBe('Đang tải và cài đặt phiên bản 1.2.16, ứng dụng sẽ tự khởi động lại…');
    expect(status?.textContent).not.toContain('Hãy mở bản Portable Windows');

    act(() => {
      root.unmount();
    });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../i18n/LocaleProvider';
import { ThemeProvider } from '../theme/ThemeProvider';
import { IMAGEVIEW_SHORTCUTS_STORAGE_KEY, loadImageViewShortcuts } from '../imageview/shortcuts';
import { loadImageViewAutoSaveMinutes } from '../imageview/autosave';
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
    localStorage.clear();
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
    expect(status?.textContent).toBe('Downloading and installing version 1.2.16, the app will restart automatically…');
    expect(status?.textContent).not.toContain('Open the Windows Portable app');

    act(() => {
      root.unmount();
    });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['vi', 'Kiểm tra cập nhật', 'Không kiểm tra được cập nhật (HTTP 403).'],
    ['en', 'Check for updates', 'Unable to check for updates (HTTP 403).'],
  ])('shows the Tauri update error in %s', async (locale, label, expected) => {
    localStorage.setItem('cvat-tools-locale', locale);
    window.cvatDesktop = {
      checkForUpdates: vi.fn().mockRejectedValue('Không kiểm tra được cập nhật (HTTP 403).'),
      request: vi.fn(),
      getStoredToken: vi.fn(),
      saveToken: vi.fn(),
      hasDefaultToken: vi.fn(),
    };
    const { container, root } = renderSettingsPanel();
    const button = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes(label),
    )!;
    await act(async () => button.click());
    expect(container.querySelector('[role="status"]')?.textContent).toBe(expected);
    act(() => root.unmount());
  });

  it('configures ImageView shortcuts, toggles spaceToDraw, captures Space/Q keys, and resets defaults', async () => {
    localStorage.setItem('cvat-tools-locale', 'vi');
    const { container, root } = renderSettingsPanel();
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Phím tắt ImageView');
    expect(container.textContent).toContain('Dùng phím Space để vẽ box');

    // Toggle spaceToDraw on
    expect(container.textContent).toContain('Ẩn box lẻ');
    expect(container.textContent).toContain('Xóa box');
    expect(container.textContent).not.toContain('Hiện box ẩn');
    expect(container.textContent).toContain('Ẩn/hiện tất cả box');
    expect(container.textContent).toContain('Ctrl+Z Hoàn tác · Ctrl+Y Làm lại · Ctrl+V Dán · Ctrl+A Chọn tất cả · Esc Hủy');

    const spaceSwitch = container.querySelector('[role="switch"]') as HTMLButtonElement;
    expect(spaceSwitch).not.toBeNull();
    expect(spaceSwitch.getAttribute('aria-checked')).toBe('false');
    act(() => {
      spaceSwitch.click();
    });
    expect(spaceSwitch.getAttribute('aria-checked')).toBe('true');
    expect(loadImageViewShortcuts().spaceToDraw).toBe(true);

    // Click "Vẽ box" shortcut button to enter listening state and capture 'Q'
    const drawShortcutBtn = container.querySelector('[data-shortcut-action="drawBox"]') as HTMLButtonElement;
    expect(drawShortcutBtn.textContent).toBe('N');
    act(() => {
      drawShortcutBtn.click();
    });
    expect(drawShortcutBtn.textContent).toBe('Nhấn phím mới… (Esc để hủy)');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Q', bubbles: true, cancelable: true }));
    });
    expect(drawShortcutBtn.textContent).toBe('Q');
    expect(loadImageViewShortcuts().drawBox).toBe('q');

    // Capture Space for "Ẩn box"
    const hideShortcutBtn = container.querySelector('[data-shortcut-action="hideBox"]') as HTMLButtonElement;
    act(() => {
      hideShortcutBtn.click();
    });
    expect(hideShortcutBtn.textContent).toBe('Nhấn phím mới… (Esc để hủy)');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true }));
    });
    expect(hideShortcutBtn.textContent).toBe('Space');
    expect(loadImageViewShortcuts().hideBox).toBe(' ');

    // Esc cancels listening without changing the key
    act(() => {
      hideShortcutBtn.click();
    });
    expect(hideShortcutBtn.textContent).toBe('Nhấn phím mới… (Esc để hủy)');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(hideShortcutBtn.textContent).toBe('Space');

    // Capture chord and single key for "Ẩn/hiện tất cả box"
    expect(container.textContent).toContain('Ẩn/hiện tất cả box');
    const toggleAllBtn = container.querySelector('[data-shortcut-action="toggleAllBoxes"]') as HTMLButtonElement;
    expect(toggleAllBtn.textContent).toBe('T + H');
    act(() => {
      toggleAllBtn.click();
    });
    expect(toggleAllBtn.textContent).toBe('Nhấn phím mới… (Esc để hủy)');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, cancelable: true }));
    });
    expect(toggleAllBtn.textContent).toBe('G + B');
    expect(loadImageViewShortcuts().toggleAllBoxes).toBe('g+b');

    act(() => {
      toggleAllBtn.click();
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'x', bubbles: true, cancelable: true }));
    });
    expect(toggleAllBtn.textContent).toBe('X');
    expect(loadImageViewShortcuts().toggleAllBoxes).toBe('x');

    // Capture Backspace / Delete for "Xóa box" and verify unhideBoxes row is removed
    expect(container.querySelector('[data-shortcut-action="unhideBoxes"]')).toBeNull();
    const deleteBoxBtn = container.querySelector('[data-shortcut-action="deleteBox"]') as HTMLButtonElement;
    expect(deleteBoxBtn.textContent).toBe('Del');
    act(() => {
      deleteBoxBtn.click();
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    });
    expect(deleteBoxBtn.textContent).toBe('Backspace');
    expect(loadImageViewShortcuts().deleteBox).toBe('Backspace');

    act(() => {
      deleteBoxBtn.click();
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    });
    expect(deleteBoxBtn.textContent).toBe('Del');
    expect(loadImageViewShortcuts().deleteBox).toBe('Delete');

    expect(container.textContent).toContain('Sắp xếp theo Frame');
    const toggleFrameSortBtn = container.querySelector('[data-shortcut-action="toggleFrameSort"]') as HTMLButtonElement;
    expect(toggleFrameSortBtn.textContent).toBe('S');
    act(() => {
      toggleFrameSortBtn.click();
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', bubbles: true, cancelable: true }));
    });
    expect(toggleFrameSortBtn.textContent).toBe('O');
    expect(loadImageViewShortcuts().toggleFrameSort).toBe('o');

    // Verify and rebind "Copy liên tiếp" (Ctrl + B) and "Ghi nhớ box" (Ctrl + C)
    expect(container.textContent).toContain('Copy liên tiếp');
    expect(container.textContent).toContain('Ghi nhớ box');
    const copyConsecutiveBtn = container.querySelector('[data-shortcut-action="copyConsecutive"]') as HTMLButtonElement;
    const rememberBoxBtn = container.querySelector('[data-shortcut-action="rememberBox"]') as HTMLButtonElement;
    expect(copyConsecutiveBtn.textContent).toBe('Ctrl + B');
    expect(rememberBoxBtn.textContent).toBe('Ctrl + C');

    act(() => {
      copyConsecutiveBtn.click();
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(copyConsecutiveBtn.textContent).toBe('Ctrl + M');
    expect(loadImageViewShortcuts().copyConsecutive).toBe('ctrl+m');

    act(() => {
      rememberBoxBtn.click();
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(rememberBoxBtn.textContent).toBe('Ctrl + R');
    expect(loadImageViewShortcuts().rememberBox).toBe('ctrl+r');

    // Reset defaults
    const resetBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Mặc định'),
    )!;
    act(() => {
      resetBtn.click();
    });
    expect(spaceSwitch.getAttribute('aria-checked')).toBe('false');
    expect(drawShortcutBtn.textContent).toBe('N');
    expect(deleteBoxBtn.textContent).toBe('Del');
    expect(hideShortcutBtn.textContent).toBe('H');
    expect(toggleAllBtn.textContent).toBe('T + H');
    expect(toggleFrameSortBtn.textContent).toBe('S');
    expect(copyConsecutiveBtn.textContent).toBe('Ctrl + B');
    expect(rememberBoxBtn.textContent).toBe('Ctrl + C');
    expect(JSON.parse(localStorage.getItem(IMAGEVIEW_SHORTCUTS_STORAGE_KEY)!)).toEqual({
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

    act(() => {
      root.unmount();
    });
  });

  it('defaults Auto-Update toggle to ON and calls setAutoUpdate when toggled OFF/ON', async () => {
    localStorage.setItem('cvat-tools-locale', 'vi');
    const setAutoUpdate = vi.fn().mockImplementation(async (enabled: boolean) => ({ autoUpdate: enabled }));

    window.cvatDesktop = {
      getAppInfo: vi.fn().mockResolvedValue({
        version: '1.2.15',
        executablePath: 'C:\\CVAT Tools.exe',
        lastUpdate: null,
      }),
      setAutoUpdate,
      request: vi.fn(),
      getStoredToken: vi.fn(),
      saveToken: vi.fn(),
      hasDefaultToken: vi.fn(),
    };

    const { container, root } = renderSettingsPanel();
    await act(async () => {
      await Promise.resolve();
    });

    const toggleBtn = container.querySelector('button[aria-label="Tự động cập nhật khi mở app"]') as HTMLButtonElement;
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(toggleBtn.textContent).toBe('Đang bật');

    await act(async () => {
      toggleBtn.click();
      await Promise.resolve();
    });
    expect(setAutoUpdate).toHaveBeenNthCalledWith(1, false);
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
    expect(toggleBtn.textContent).toBe('Đang tắt');

    await act(async () => {
      toggleBtn.click();
      await Promise.resolve();
    });
    expect(setAutoUpdate).toHaveBeenNthCalledWith(2, true);
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(toggleBtn.textContent).toBe('Đang bật');

    act(() => {
      root.unmount();
    });
  });

  it('manages Google Drive config, sign-in, and sign-out in SettingsPanel', async () => {
    localStorage.setItem('cvat-tools-locale', 'vi');
    const gdriveStatus = vi.fn().mockResolvedValue({
      configured: false,
      connected: false,
      userEmail: '',
      userName: '',
      clientId: '',
      hasClientSecret: false,
      defaultFolderUrl: '',
      defaultFolderId: '',
    });
    const gdriveSaveConfig = vi.fn().mockResolvedValue({
      configured: true,
      connected: false,
      userEmail: '',
      userName: '',
      clientId: 'my-client-id.apps.googleusercontent.com',
      hasClientSecret: true,
      defaultFolderUrl: 'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMn',
      defaultFolderId: '1AbCdEfGhIjKlMn',
    });
    const gdriveSignIn = vi.fn().mockResolvedValue({
      configured: true,
      connected: true,
      userEmail: 'tester@example.com',
      userName: 'QA Tester',
      clientId: 'my-client-id.apps.googleusercontent.com',
      hasClientSecret: true,
      defaultFolderUrl: 'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMn',
      defaultFolderId: '1AbCdEfGhIjKlMn',
    });
    const gdriveSignOut = vi.fn().mockResolvedValue({
      configured: true,
      connected: false,
      userEmail: '',
      userName: '',
      clientId: 'my-client-id.apps.googleusercontent.com',
      hasClientSecret: true,
      defaultFolderUrl: 'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMn',
      defaultFolderId: '1AbCdEfGhIjKlMn',
    });

    window.cvatDesktop = {
      getAppInfo: vi.fn().mockResolvedValue({
        version: '1.2.50',
        executablePath: 'C:\\CVAT Tools.exe',
        lastUpdate: null,
      }),
      gdriveStatus,
      gdriveSaveConfig,
      gdriveSignIn,
      gdriveSignOut,
      request: vi.fn(),
      getStoredToken: vi.fn(),
      saveToken: vi.fn(),
      hasDefaultToken: vi.fn(),
    };

    const { container, root } = renderSettingsPanel();
    await act(async () => {
      await Promise.resolve();
    });

    const card = container.querySelector('[data-testid="gdrive-settings-card"]')!;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain('Google Drive');
    expect(card.textContent).toContain('Hướng dẫn thiết lập nhanh (3 bước)');

    const clientIdInput = container.querySelector('#gdrive-client-id') as HTMLInputElement;
    const secretInput = container.querySelector('#gdrive-client-secret') as HTMLInputElement;
    const folderInput = container.querySelector('#gdrive-folder-url') as HTMLInputElement;

    const setInputValue = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };

    act(() => {
      setInputValue(clientIdInput, 'my-client-id.apps.googleusercontent.com');
      setInputValue(secretInput, 'super-secret');
      setInputValue(folderInput, 'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMn');
    });

    const saveBtn = Array.from(card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Lưu cấu hình'),
    )!;
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });

    expect(gdriveSaveConfig).toHaveBeenCalledWith({
      clientId: 'my-client-id.apps.googleusercontent.com',
      clientSecret: 'super-secret',
      defaultFolderUrl: 'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMn',
    });
    expect(secretInput.placeholder).toBe('••••••••');
    expect(secretInput.value).toBe('');

    const signInBtn = Array.from(card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Đăng nhập Google Drive'),
    )!;
    expect(signInBtn.disabled).toBe(false);
    await act(async () => {
      signInBtn.click();
      await Promise.resolve();
    });

    expect(gdriveSignIn).toHaveBeenCalledTimes(1);
    expect(card.textContent).toContain('QA Tester');
    expect(card.textContent).toContain('tester@example.com');

    const signOutBtn = Array.from(card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Đăng xuất'),
    )!;
    await act(async () => {
      signOutBtn.click();
      await Promise.resolve();
    });

    expect(gdriveSignOut).toHaveBeenCalledTimes(1);
    expect(card.textContent).toContain('Đăng nhập Google Drive');

    act(() => {
      root.unmount();
    });
  });

  it('auto-dismisses update message, gdriveMessage, and cache message after 4000ms', async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem('cvat-tools-locale', 'vi');
      window.cvatDesktop = {
        getAppInfo: vi.fn().mockResolvedValue({
          version: '1.2.53',
          executablePath: 'C:\\CVAT Tools.exe',
          lastUpdate: null,
        }),
        checkForUpdates: vi.fn().mockResolvedValue({
          available: false,
          message: 'Bạn đang dùng phiên bản mới nhất.',
        }),
        gdriveStatus: vi.fn().mockResolvedValue({
          configured: true,
          connected: false,
          userEmail: '',
          userName: '',
          clientId: 'client-123',
          hasClientSecret: false,
          defaultFolderUrl: '',
          defaultFolderId: '',
        }),
        gdriveSaveConfig: vi.fn().mockResolvedValue({
          configured: true,
          connected: false,
          userEmail: '',
          userName: '',
          clientId: 'client-123',
          hasClientSecret: false,
          defaultFolderUrl: '',
          defaultFolderId: '',
        }),
        viewerCache: vi.fn().mockResolvedValue({ bytes: 1024, entries: 2, limitGB: 5 }),
        request: vi.fn(),
        getStoredToken: vi.fn(),
        saveToken: vi.fn(),
        hasDefaultToken: vi.fn(),
      };

      const { container, root } = renderSettingsPanel();
      await act(async () => {
        await Promise.resolve();
      });

      const checkButton = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Kiểm tra cập nhật'),
      )!;
      const saveGdriveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Lưu cấu hình'),
      )!;
      const saveCacheBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Lưu giới hạn'),
      )!;

      await act(async () => {
        checkButton.click();
        saveGdriveBtn.click();
        saveCacheBtn.click();
        await Promise.resolve();
      });

      expect(container.textContent).toContain('Bạn đang dùng phiên bản mới nhất.');
      expect(container.textContent).toContain('Đã lưu cấu hình Google Drive.');
      expect(container.textContent).toContain('Đã cập nhật cache.');

      await act(async () => {
        vi.advanceTimersByTime(3999);
      });
      expect(container.textContent).toContain('Bạn đang dùng phiên bản mới nhất.');
      expect(container.textContent).toContain('Đã lưu cấu hình Google Drive.');
      expect(container.textContent).toContain('Đã cập nhật cache.');

      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(container.textContent).not.toContain('Bạn đang dùng phiên bản mới nhất.');
      expect(container.textContent).not.toContain('Đã lưu cấu hình Google Drive.');
      expect(container.textContent).not.toContain('Đã cập nhật cache.');

      act(() => {
        root.unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('defaults ImageView auto-save interval to 15 minutes and persists updates', async () => {
    localStorage.setItem('cvat-tools-locale', 'vi');
    const { container, root } = renderSettingsPanel();
    await act(async () => {
      await Promise.resolve();
    });

    const input = container.querySelector('#imageview-autosave-minutes') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe('15');
    expect(loadImageViewAutoSaveMinutes()).toBe(15);

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, '30');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(input.value).toBe('30');
    expect(loadImageViewAutoSaveMinutes()).toBe(30);

    act(() => {
      setter.call(input, '0');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(input.value).toBe('0');
    expect(loadImageViewAutoSaveMinutes()).toBe(0);

    act(() => {
      root.unmount();
    });
  });

  it('shows ImageView cache limit up to 150 GB, per-Task breakdown, and clears individual Task cache', async () => {
    localStorage.setItem('cvat-tools-locale', 'vi');
    const viewerCache = vi.fn()
      .mockResolvedValueOnce({
        bytes: 2 * 1024 ** 3,
        entries: 120,
        limitGB: 100,
        tasks: [
          { taskId: 10, taskName: 'Highway', bytes: 1.5 * 1024 ** 3, entries: 90 },
          { taskId: 20, taskName: 'City', bytes: 0.5 * 1024 ** 3, entries: 30 },
        ],
      })
      .mockResolvedValueOnce({
        bytes: 0.5 * 1024 ** 3,
        entries: 30,
        limitGB: 100,
        tasks: [{ taskId: 20, taskName: 'City', bytes: 0.5 * 1024 ** 3, entries: 30 }],
      });

    (window as unknown as { cvatDesktop?: Record<string, unknown> }).cvatDesktop = {
      viewerCache,
    };

    const { container, root } = renderSettingsPanel();
    await act(async () => {
      await Promise.resolve();
    });

    const limitInput = container.querySelector('input[aria-label="ImageView cache GB"]') as HTMLInputElement;
    expect(limitInput).not.toBeNull();
    expect(limitInput.max).toBe('150');
    expect(limitInput.value).toBe('100');

    const taskList = container.querySelector('[data-testid="imageview-cache-tasks"]')!;
    expect(taskList).not.toBeNull();
    expect(taskList.textContent).toContain('Task #10 — Highway');
    expect(taskList.textContent).toContain('Task #20 — City');

    const clearTask10Btn = container.querySelector('button[aria-label="Xóa cache Task #10 — Highway"]') as HTMLButtonElement;
    expect(clearTask10Btn).not.toBeNull();

    await act(async () => {
      clearTask10Btn.click();
      await Promise.resolve();
    });

    expect(viewerCache).toHaveBeenLastCalledWith({ action: 'clear-task', limitGB: 100, taskId: 10 });
    expect(container.textContent).not.toContain('Task #10 — Highway');
    expect(container.textContent).toContain('Task #20 — City');

    act(() => {
      root.unmount();
    });
  });
});

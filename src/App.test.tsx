import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { LocaleProvider } from './i18n/LocaleProvider';
import { listCvatIssueComments, listCvatIssues, listCvatJobs, listCvatTasks, loadCvatJobDataset, loadCvatTaskDataset } from './utils/cvatApi';
import type { CVATDataset } from './types';
import type { ViewerHandle } from './imageview/types';
import { useEffect, type RefObject } from 'react';

// jsdom does not implement native modal dialog methods.
Object.defineProperties(HTMLDialogElement.prototype, {
  showModal: { configurable: true, value(this: HTMLDialogElement) { this.setAttribute('open', ''); } },
  close: { configurable: true, value(this: HTMLDialogElement) { this.removeAttribute('open'); } },
});

const viewer = vi.hoisted(() => ({ getEditState: vi.fn(), savePendingChanges: vi.fn(), dispose: vi.fn() }));

vi.mock('./components/ImageViewProject', () => ({
  default: ({ viewerRef }: { viewerRef: RefObject<ViewerHandle | undefined> }) => {
    useEffect(() => {
      viewerRef.current = viewer;
      return () => { viewerRef.current = undefined; };
    }, [viewerRef]);
    return <section aria-label="ImageView">Shared viewer</section>;
  },
}));

vi.mock('./utils/cvatApi', () => ({
  listCvatTasks: vi.fn(),
  listCvatJobs: vi.fn(),
  listCvatIssues: vi.fn().mockResolvedValue([]),
  listCvatIssueComments: vi.fn().mockResolvedValue([]),
  loadCvatJobDataset: vi.fn(),
  loadCvatTaskDataset: vi.fn(),
  loadCvatFrameImage: vi.fn(),
  getCvatJobTaskId: vi.fn(),
  loadCvatTaskMetadataBundle: vi.fn(),
  loadCvatJobShapesCached: vi.fn(),
  deleteCvatJobShapes: vi.fn(),
  updateCvatJobShapes: vi.fn(),
  rebuildCvatDatasetFromPayload: vi.fn((prev) => prev),
}));

const dataset = (filename: string): CVATDataset => ({
  filename, type: 'images', labels: ['car'],
  frames: [{ id: '0', name: 'image.jpg', width: 100, height: 100, boxes: [] }],
});

describe('CVAT Job session', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.resetAllMocks();
    window.cvatDesktop = {
      request: vi.fn(), getStoredToken: vi.fn().mockResolvedValue('test-token'),
      saveToken: vi.fn().mockResolvedValue(undefined), hasDefaultToken: vi.fn().mockResolvedValue(false),
    };
    vi.mocked(listCvatTasks).mockResolvedValue([{ id: 10, name: 'Task 10' }]);
    vi.mocked(listCvatJobs).mockResolvedValue([{ id: 101 }, { id: 102 }]);
    vi.mocked(listCvatIssues).mockResolvedValue([]);
    vi.mocked(listCvatIssueComments).mockResolvedValue([]);
    vi.mocked(loadCvatJobDataset).mockResolvedValue(dataset('job-101.json'));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<LocaleProvider><App /></LocaleProvider>));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete window.cvatDesktop;
    vi.unstubAllGlobals();
  });

  async function click(text: string) {
    const button = [...container.querySelectorAll('button')].find(button => button.textContent?.trim() === text);
    expect(button, text).toBeDefined();
    await act(async () => button!.click());
  }

  async function openJob() {
    await click('Lấy danh sách Task');
    await click('Mở Job');
  }

  it('opens data once on Home, then reveals Box, ANPR and ImageView', async () => {
    expect(container.querySelector('.project-sidebar')?.textContent).not.toContain('ImageView');
    expect(container.querySelector('.project-sidebar')?.textContent).not.toContain('ANPR');
    await openJob();
    const labels = [...container.querySelectorAll('.project-sidebar button')].map(button => button.textContent?.trim());
    expect(labels).toEqual(expect.arrayContaining(['Box & Trùng lặp', 'ANPR biển số', 'ImageView']));
  });

  it('shares one source picker and one close action across all three tools', async () => {
    await openJob();
    await click('ANPR biển số');
    expect(container.querySelector('.app-file-bar')).not.toBeNull();
    expect(container.querySelectorAll('.app-upload-stage')).toHaveLength(1);
    expect(container.querySelector('[data-testid="shared-source"]')?.hasAttribute('hidden')).toBe(true);
    await click('ImageView');
    expect(container.querySelectorAll('.app-file-bar')).toHaveLength(1);
    expect(container.querySelector('[aria-label="ImageView"] input')).toBeNull();
    expect(listCvatTasks).toHaveBeenCalledTimes(1);
    expect(loadCvatJobDataset).toHaveBeenCalledTimes(1);
    await click('Đóng Job');
    expect(container.querySelector('.project-sidebar')?.textContent).not.toContain('ImageView');
    expect(container.querySelector('[data-testid="shared-source"]')?.hasAttribute('hidden')).toBe(false);
  });

  it('keeps loaded Task/Job choices after closing and opens another Job without listing again', async () => {
    await openJob();
    expect(container.querySelector('.app-upload-stage')?.closest('[hidden]')).not.toBeNull();
    await click('Đóng Job');
    expect(container.querySelector('.app-upload-stage')?.closest('[hidden]')).toBeNull();
    const jobSelect = [...container.querySelectorAll('select')].find(select => select.value === '101')!;
    expect(jobSelect.options.length).toBe(2);
    await act(async () => {
      jobSelect.value = '102';
      jobSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('Mở Job');
    expect(loadCvatJobDataset).toHaveBeenLastCalledWith(expect.objectContaining({ token: 'test-token' }), 10, 102);
    expect(listCvatTasks).toHaveBeenCalledTimes(1);
    expect(listCvatJobs).toHaveBeenCalledTimes(1);
  });

  it('refreshes the open Job, retains data on failure, and ignores a response after closing', async () => {
    await openJob();
    vi.mocked(loadCvatJobDataset).mockResolvedValueOnce(dataset('updated-job.json'));
    await click('Tải lại Job');
    expect(container.querySelector('.app-file-bar')?.textContent).toContain('updated-job.json');
    expect(listCvatTasks).toHaveBeenCalledTimes(1);
    expect(listCvatJobs).toHaveBeenCalledTimes(1);

    vi.mocked(loadCvatJobDataset).mockRejectedValueOnce(new Error('Server unavailable'));
    await click('Tải lại Job');
    expect(container.textContent).toContain('Server unavailable');
    expect(container.querySelector('.app-file-bar')?.textContent).toContain('updated-job.json');

    let finish!: (value: CVATDataset) => void;
    vi.mocked(loadCvatJobDataset).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await click('Tải lại Job');
    const loadingButton = [...container.querySelectorAll('button')].find(button => button.textContent === 'Đang tải lại…');
    expect(loadingButton?.disabled).toBe(true);
    await click('Đóng Job');
    await act(async () => finish(dataset('late-response.json')));
    expect(container.querySelector('.app-file-bar')).toBeNull();
    expect(container.querySelector('.app-upload-stage')?.closest('[hidden]')).toBeNull();
  });

  it('opens and refreshes the whole Task without a Job, then keeps the selection on close', async () => {
    vi.mocked(listCvatJobs).mockResolvedValueOnce([]);
    vi.mocked(loadCvatTaskDataset).mockResolvedValue(dataset('task-10.json'));
    await click('Lấy danh sách Task');
    await click('Mở Task');
    expect(container.querySelector('.app-file-bar')?.textContent).toContain('task-10.json');
    await click('Tải lại Task');
    expect(loadCvatTaskDataset).toHaveBeenCalledTimes(2);
    expect(loadCvatTaskDataset).toHaveBeenLastCalledWith(expect.objectContaining({ token: 'test-token' }), 10, expect.any(Function));
    expect(loadCvatJobDataset).not.toHaveBeenCalled();
    await click('Đóng Task');
    expect([...container.querySelectorAll('select')].some(select => select.value === '10')).toBe(true);
    expect(listCvatTasks).toHaveBeenCalledTimes(1);
    expect(listCvatJobs).toHaveBeenCalledTimes(1);
  });

  it('warns before refreshing or closing a dirty Job and keeps it open on cancel', async () => {
    await openJob();
    await click('ImageView');
    viewer.getEditState.mockReturnValue({ count: 2, saving: false, revision: {} });

    await click('Tải lại Job');
    expect(container.querySelector('dialog[open]')?.textContent).toContain('2 unsaved changes');
    await click('Cancel');
    expect(loadCvatJobDataset).toHaveBeenCalledTimes(1);

    await click('Đóng Job');
    expect(container.querySelector('dialog[open]')).not.toBeNull();
    await click('Cancel');
    expect(container.querySelector('.app-file-bar')).not.toBeNull();
    expect(viewer.savePendingChanges).not.toHaveBeenCalled();

    await click('Đóng Job');
    await click('Continue without saving');
    expect(container.querySelector('.app-file-bar')).toBeNull();
    expect(viewer.savePendingChanges).not.toHaveBeenCalled();
  });

  it('does not reload after a failed save and reloads only after saving successfully', async () => {
    await openJob();
    await click('ImageView');
    viewer.getEditState.mockReturnValue({ count: 1, saving: false, revision: {} });
    viewer.savePendingChanges.mockResolvedValueOnce(false);

    await click('Tải lại Job');
    await click('Save and reload');
    expect(container.querySelector('dialog[open] [role=alert]')?.textContent).toContain('Not all changes were saved');
    expect(loadCvatJobDataset).toHaveBeenCalledTimes(1);

    viewer.savePendingChanges.mockImplementationOnce(async () => {
      viewer.getEditState.mockReturnValue({ count: 0, saving: false, revision: {} });
      return true;
    });
    await click('Save and reload');
    expect(container.querySelector('dialog')).toBeNull();
    expect(loadCvatJobDataset).toHaveBeenCalledTimes(2);
  });

  it('keeps edits made while a refresh is loading, even after discarding older edits', async () => {
    await openJob();
    await click('ImageView');
    viewer.getEditState.mockReturnValue({ count: 1, saving: false, revision: {} });
    let finish!: (value: CVATDataset) => void;
    vi.mocked(loadCvatJobDataset).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await click('Tải lại Job');
    await click('Continue without saving');

    viewer.getEditState.mockReturnValue({ count: 2, saving: false, revision: {} });
    await act(async () => finish(dataset('late-job.json')));
    expect(container.querySelector('.app-file-bar')?.textContent).toContain('job-101.json');
    expect(container.textContent).toContain('Reload stopped');
  });

  it('does not close or refresh a Job while ImageView is saving', async () => {
    await openJob();
    await click('ImageView');
    viewer.getEditState.mockReturnValue({ count: 1, saving: true, revision: {} });
    await click('Tải lại Job');
    await click('Đóng Job');
    expect(container.querySelector('dialog')).toBeNull();
    expect(container.textContent).toContain('ImageView is saving');
    expect(container.querySelector('.app-file-bar')).not.toBeNull();
    expect(loadCvatJobDataset).toHaveBeenCalledTimes(1);
  });

  it('opens DriveUploadModal from FileInfoBar and uploads CVAT 1.1 zip to Google Drive', async () => {
    const gdriveStatus = vi.fn().mockResolvedValue({
      configured: true,
      connected: true,
      userEmail: 'drive@example.com',
      userName: 'Drive User',
      clientId: 'cid',
      hasClientSecret: true,
      defaultFolderUrl: 'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMn',
      defaultFolderId: '1AbCdEfGhIjKlMn',
    });
    const gdriveUploadZip = vi.fn().mockResolvedValue({
      id: 'file-123',
      name: 'Task_10_job_101_cvat_1.1.zip',
      webViewLink: 'https://drive.google.com/file/d/file-123/view',
      updated: false,
    });
    window.cvatDesktop = {
      ...window.cvatDesktop!,
      gdriveStatus,
      gdriveUploadZip,
    };

    vi.mocked(loadCvatJobDataset).mockResolvedValue({
      ...dataset('job-101.json'),
      source: 'cvat',
      taskName: 'Task 10 — Job #101',
      cvatContext: { serverUrl: 'https://cvat.example.com', taskId: 10, jobId: 101 },
      viewerPayload: {
        task: { id: 10, name: 'Task 10', size: 1, mode: 'annotation' },
        job: { id: 101, start_frame: 0, stop_frame: 0 },
        meta: { size: 1, start_frame: 0, frames: [{ name: 'frame_0.jpg', width: 640, height: 480 }] },
        labels: [{ id: 1, name: 'car', color: '#ff0000' }],
        annotations: {
          shapes: [
            { id: 1, frame: 0, type: 'rectangle', label_id: 1, points: [10, 20, 100, 120] },
          ],
        },
      },
    });

    await openJob();
    await click('Save to Drive');

    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(container.textContent).toContain('Drive User');

    const uploadBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Upload to Drive'),
    )!;
    expect(uploadBtn).toBeDefined();
    await act(async () => {
      uploadBtn.click();
    });

    await vi.waitFor(() => {
      expect(gdriveUploadZip).toHaveBeenCalledTimes(1);
    });
    const callArg = gdriveUploadZip.mock.calls[0][0];
    expect(callArg.filename).toBe('Task_10_job_101_cvat_1.1.zip');
    expect(callArg.data).toBeInstanceOf(Uint8Array);
    expect(callArg.data.byteLength).toBeGreaterThan(0);
    expect(callArg.folderUrl).toBe('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMn');
    expect(callArg.overwrite).toBe(true);

    await vi.waitFor(() => {
      const link = container.querySelector('a[href="https://drive.google.com/file/d/file-123/view"]');
      expect(link).not.toBeNull();
    });
  });
});

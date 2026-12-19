import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocaleProvider, translate, useLocale } from './LocaleProvider';

describe('LocaleProvider', () => {
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    container.id = 'root';
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
  });

  it('defaults to English and restores Vietnamese when selected', () => {
    act(() => root.render(<LocaleProvider><p title="Đã xảy ra lỗi">Đã xảy ra lỗi</p></LocaleProvider>));
    expect(container.textContent).toContain('Something went wrong');
    expect(container.querySelector('p')?.getAttribute('title')).toBe('Something went wrong');

    act(() => localStorage.setItem('cvat-tools-locale', 'vi'));
    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(<LocaleProvider><p>Đã xảy ra lỗi</p></LocaleProvider>));
    expect(container.textContent).toContain('Đã xảy ra lỗi');
  });

  it('translates dynamic deletion confirmation text', () => {
    expect(translate('Job #101\nFrame: 2\nSẽ xóa 3 Shape.\n\nTiếp tục?', 'en')).toContain('Will delete 3 Shape.');
    expect(translate('Job #101\nFrame: 2\nSẽ xóa 3 Shape.\n\nTiếp tục?', 'en')).toContain('Continue?');
  });

  it('keeps translated dynamic values in sync after React updates them', async () => {
    function DynamicValue() {
      const [value, setValue] = useState(50);
      return <><button onClick={() => setValue(60)}>change</button><p>{`${value}% trùng nhau`}</p></>;
    }

    await act(async () => {
      root.render(<LocaleProvider><DynamicValue /></LocaleProvider>);
      await Promise.resolve();
    });
    expect(container.textContent).toContain('50% overlap');
    await act(async () => {
      container.querySelector('button')?.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('60% overlap');
  });

  it('translates ImageView draw, delete, and undo/redo labels and notices', () => {
    expect(translate('Vẽ box', 'en')).toBe('Draw Box');
    expect(translate('Xóa box', 'en')).toBe('Delete box');
    expect(translate('Ánh sáng', 'en')).toBe('Color');
    expect(translate('Chỉnh màu & ánh sáng', 'en')).toBe('Color settings');
    expect(translate('Tương phản', 'en')).toBe('Contrast');
    expect(translate('Đã tạo box "car" trên Frame 5.', 'en')).toBe('Created "car" box on Frame 5.');
    expect(translate('Đã xóa "car" trên Frame 5.', 'en')).toBe('Deleted "car" on Frame 5.');
    expect(translate('Đã hoàn tác: vẽ "car" (Frame 5).', 'en')).toBe('Undid: draw "car" (Frame 5).');
    expect(translate('Làm lại: xóa "car" (Frame 5) (Ctrl+Y)', 'en')).toBe('Redo: delete "car" (Frame 5) (Ctrl+Y)');
  });

  it('translates ImageView toolbar, shortcuts, hints, and dynamic patterns cleanly between en and vi', () => {
    expect(translate('Show Boxes', 'en')).toBe('Show boxes');
    expect(translate('Hide Boxes', 'en')).toBe('Hide boxes');
    expect(translate('Show Boxes', 'vi')).toBe('Hiện box');
    expect(translate('Hide Boxes', 'vi')).toBe('Ẩn box');
    expect(translate('Chỉnh sửa', 'en')).toBe('Edit');
    expect(translate('Đang chỉnh sửa', 'en')).toBe('Editing');
    expect(translate('Chỉnh sửa', 'vi')).toBe('Chỉnh sửa');
    expect(translate('Đang chỉnh sửa', 'vi')).toBe('Đang chỉnh sửa');
    expect(translate('Bật chế độ chỉnh sửa & hiện các box annotation', 'en')).toBe(
      'Enable edit mode & show annotation boxes',
    );
    expect(translate('Thoát chế độ chỉnh sửa & ẩn các box annotation', 'en')).toBe(
      'Exit edit mode & hide boxes',
    );
    expect(translate('Bật chế độ chỉnh sửa & hiện các box annotation', 'vi')).toBe(
      'Bật chế độ chỉnh sửa & hiện các box annotation',
    );
    expect(translate('Thoát chế độ chỉnh sửa & ẩn các box annotation', 'vi')).toBe(
      'Thoát chế độ chỉnh sửa & ẩn các box annotation',
    );

    expect(translate('Theo Frame', 'en')).toBe('By Frame');
    expect(translate('Phím tắt', 'en')).toBe('Shortcuts');
    expect(translate('Toàn màn hình', 'en')).toBe('Fullscreen');
    expect(translate('Thoát toàn màn hình', 'en')).toBe('Exit fullscreen');
    expect(translate('Sắp xếp theo Frame', 'en')).toBe('Sort by frame');
    expect(translate('Ẩn box lẻ', 'en')).toBe('Hide box');
    expect(translate('Ẩn/hiện tất cả box', 'en')).toBe('Toggle all boxes');
    expect(translate('Dùng phím Space để vẽ box', 'en')).toBe('Use Space to draw box');
    expect(translate('Phím tắt ImageView', 'en')).toBe('ImageView Shortcuts');
    expect(translate('Nhấn phím…', 'en')).toBe('Press a key…');
    expect(translate('Mặc định', 'en')).toBe('Reset defaults');
    expect(
      translate('Ctrl+Z Hoàn tác · Ctrl+Y Làm lại · Ctrl+V Dán · Ctrl+A Chọn tất cả · Esc Hủy', 'en'),
    ).toBe('Ctrl+Z Undo · Ctrl+Y Redo · Ctrl+V Paste · Ctrl+A Select all · Esc Cancel');

    expect(translate('Vẽ box mới (Space / N)', 'en')).toBe('Draw new box (Space / N)');
    expect(translate('Hiện 2 box ẩn (T + H)', 'en')).toBe('Show 2 hidden boxes (T + H)');
    expect(translate('Hiện 1 box ẩn (T + H)', 'en')).toBe('Show 1 hidden box (T + H)');
    expect(translate('Đã ẩn box "car" (nhấn T + H để hiện lại).', 'en')).toBe(
      'Hid box "car" (press T + H to show again).',
    );
    expect(
      translate('Kéo chọn nhiều box · Giữ chuột giữa/Alt kéo ảnh · Space / N vẽ · Del xóa', 'en'),
    ).toBe('Drag to select multiple boxes · Hold middle-click/Alt to pan · Space / N draw · Del delete');
    expect(translate('Đã chọn 3 box · Ctrl+A chọn hết · Ctrl/Shift+kéo chọn thêm', 'en')).toBe(
      'Selected 3 boxes · Ctrl+A select all · Ctrl/Shift+drag to add',
    );
    expect(translate('Từ vị trí 2/10 (Frame 5)', 'en')).toBe('From position 2/10 (Frame 5)');
    expect(translate('Đổi phím tắt cho Ẩn box lẻ', 'en')).toBe('Change shortcut for Hide box');
    expect(translate('Đã hoàn tác: Di chuyển box "car".', 'en')).toBe('Undid: move box "car".');
    expect(translate('Khóa Job: Không chọn', 'en')).toBe('Lock Job: None');
    expect(translate('Khóa chỉnh sửa theo Job', 'en')).toBe('Lock editing to Job');
    expect(translate('Khóa · Ngoài Job #101', 'en')).toBe('Locked · Outside Job #101');
    expect(translate('Khóa · Ngoài Job #101', 'vi')).toBe('Khóa · Ngoài Job #101');

    // Save / Auto-save / Label filter / CvatConnect / DuplicateList / ConfigPanel / Desktop sync strings
    expect(translate('Lưu', 'en')).toBe('Save');
    expect(translate('Lưu (3)', 'en')).toBe('Save (3)');
    expect(translate('Lưu 3 thay đổi lên CVAT (Ctrl+S)', 'en')).toBe('Save 3 changes to CVAT (Ctrl+S)');
    expect(translate('Có 2 thay đổi chưa lưu lên CVAT · Nhấn Ctrl+S để lưu (tự động lưu mỗi 15 phút)', 'en')).toBe(
      'You have 2 unsaved changes · Press Ctrl+S to save (auto-save every 15 min)',
    );
    expect(translate('Đã đồng bộ 4 thay đổi lên CVAT.', 'en')).toBe('Synced 4 changes to CVAT.');
    expect(translate('Tự động lưu: đã đồng bộ 1 thay đổi lên CVAT.', 'en')).toBe('Auto-save: synced 1 change to CVAT.');
    expect(translate('Đã vẽ box "car" trên Frame 12 (nhấn Ctrl+S để lưu).', 'en')).toBe(
      'Drew "car" box on Frame 12 (press Ctrl+S to save).',
    );
    expect(translate('Tự động lưu (phút)', 'en')).toBe('Auto-save (minutes)');
    expect(translate('Nhãn:', 'en')).toBe('Labels:');
    expect(translate('Hiện hết', 'en')).toBe('Show all');
    expect(translate('Ẩn nhãn car', 'en')).toBe('Hide label car');
    expect(translate('Bấm để hiện lại nhãn "car"', 'en')).toBe('Click to show label "car"');
    expect(translate('Đang tải Job 2/10 (#401) (từ cache)...', 'en')).toBe('Loading Job 2/10 (#401) (cached)...');
    expect(translate('-- Chọn từ danh sách (15) --', 'en')).toBe('-- Select from list (15) --');
    expect(translate('Lọc theo vùng Frame (Giới hạn: 0 - 99)', 'en')).toBe('Filter by frame range (limits: 0–99)');
    expect(translate('Danh sách trùng lặp (12)', 'en')).toBe('Duplicate list (12)');
    expect(translate('Xóa box đã chọn (4)', 'en')).toBe('Delete selected boxes (4)');
    expect(translate('Trang 2 / 5', 'en')).toBe('Page 2 / 5');
    expect(translate('Exclude: 3', 'vi')).toBe('Loại trừ: 3');
    expect(translate('Desktop only', 'vi')).toBe('Chỉ bản Desktop');
  });

  it('incrementally translates dynamic elements, characterData updates, and title/aria-label attributes in en and vi and toggles cleanly', async () => {
    function IncrementalDemo() {
      const { locale, setLocale } = useLocale();
      const [showEnDynamic, setShowEnDynamic] = useState(false);
      const [showViDynamic, setShowViDynamic] = useState(false);
      const [statusText, setStatusText] = useState('Đang tải ảnh…');
      const [viText, setViText] = useState('Hide Boxes');
      const [attrs, setAttrs] = useState({ title: 'Cài đặt', ariaLabel: 'Show Boxes' });

      return (
        <div>
          <span data-testid="locale">{locale}</span>
          <button data-testid="to-vi" onClick={() => setLocale('vi')}>vi</button>
          <button data-testid="to-en" onClick={() => setLocale('en')}>en</button>
          <button data-testid="add-en" onClick={() => setShowEnDynamic(true)}>add-en</button>
          <button data-testid="add-vi" onClick={() => setShowViDynamic(true)}>add-vi</button>
          <button data-testid="update-en-text" onClick={() => setStatusText('60% trùng nhau')}>update-en-text</button>
          <button data-testid="update-vi-text" onClick={() => setViText('Show Boxes')}>update-vi-text</button>
          <button
            data-testid="update-en-attrs"
            onClick={() => setAttrs({ title: 'Mở Job', ariaLabel: 'Hide Boxes' })}
          >
            update-en-attrs
          </button>
          <button
            data-testid="update-vi-attrs"
            onClick={() => setAttrs({ title: 'Language', ariaLabel: 'ZIP archive' })}
          >
            update-vi-attrs
          </button>

          <p data-testid="attr-target" title={attrs.title} aria-label={attrs.ariaLabel}>
            <span />
            {statusText}
          </p>
          <p data-testid="vi-text-target">
            <span />
            {viText}
          </p>

          {showEnDynamic && (
            <div data-testid="en-dynamic" title="Thử lại" aria-label="Đóng">
              <span data-testid="en-dynamic-text">Đã xảy ra lỗi</span>
              <input data-testid="en-dynamic-input" placeholder="Nhập Task ID" />
            </div>
          )}

          {showViDynamic && (
            <div data-testid="vi-dynamic" title="CVAT Online" aria-label="Show Boxes">
              <span data-testid="vi-dynamic-text">Hide Boxes</span>
            </div>
          )}
        </div>
      );
    }

    const clickAndFlush = async (testId: string) => {
      await act(async () => {
        container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)?.click();
        await Promise.resolve();
      });
    };

    await act(async () => {
      root.render(<LocaleProvider><IncrementalDemo /></LocaleProvider>);
      await Promise.resolve();
    });

    const attrTarget = container.querySelector('[data-testid="attr-target"]')!;
    const viTextTarget = container.querySelector('[data-testid="vi-text-target"]')!;
    const initialEnTextNode = attrTarget.lastChild as Text;
    const initialViTextNode = viTextTarget.lastChild as Text;

    // Initial EN mount
    expect(attrTarget.getAttribute('title')).toBe('Settings');
    expect(attrTarget.getAttribute('aria-label')).toBe('Show boxes');
    expect(initialEnTextNode.nodeValue).toBe('Loading image…');

    // Dynamically add element under EN (childList -> Element + own attrs + descendants)
    await clickAndFlush('add-en');
    const enDynamic = container.querySelector('[data-testid="en-dynamic"]')!;
    expect(enDynamic.getAttribute('title')).toBe('Retry');
    expect(enDynamic.getAttribute('aria-label')).toBe('Close');
    expect(container.querySelector('[data-testid="en-dynamic-text"]')?.textContent).toBe('Something went wrong');
    expect(container.querySelector('[data-testid="en-dynamic-input"]')?.getAttribute('placeholder')).toBe('Enter Task ID');

    // Update existing Text node in place (characterData) and attributes (title/aria-label) under EN
    await clickAndFlush('update-en-text');
    expect(attrTarget.lastChild).toBe(initialEnTextNode);
    expect(initialEnTextNode.nodeValue).toBe('60% overlap');

    await clickAndFlush('update-en-attrs');
    expect(attrTarget.getAttribute('title')).toBe('Open Job');
    expect(attrTarget.getAttribute('aria-label')).toBe('Hide boxes');

    // Toggle to VI: all dynamically added & incrementally updated nodes/attrs switch cleanly
    await clickAndFlush('to-vi');
    expect(attrTarget.getAttribute('title')).toBe('Mở Job');
    expect(attrTarget.getAttribute('aria-label')).toBe('Ẩn box');
    expect(initialEnTextNode.nodeValue).toBe('60% trùng nhau');
    expect(enDynamic.getAttribute('title')).toBe('Thử lại');
    expect(enDynamic.getAttribute('aria-label')).toBe('Đóng');
    expect(container.querySelector('[data-testid="en-dynamic-text"]')?.textContent).toBe('Đã xảy ra lỗi');
    expect(container.querySelector('[data-testid="en-dynamic-input"]')?.getAttribute('placeholder')).toBe('Nhập Task ID');
    expect(initialViTextNode.nodeValue).toBe('Ẩn box');

    // Dynamically add element, update Text node (characterData), and update attributes under VI
    await clickAndFlush('add-vi');
    const viDynamic = container.querySelector('[data-testid="vi-dynamic"]')!;
    expect(viDynamic.getAttribute('title')).toBe('CVAT trực tuyến');
    expect(viDynamic.getAttribute('aria-label')).toBe('Hiện box');
    expect(container.querySelector('[data-testid="vi-dynamic-text"]')?.textContent).toBe('Ẩn box');

    await clickAndFlush('update-vi-text');
    expect(viTextTarget.lastChild).toBe(initialViTextNode);
    expect(initialViTextNode.nodeValue).toBe('Hiện box');

    await clickAndFlush('update-vi-attrs');
    expect(attrTarget.getAttribute('title')).toBe('Ngôn ngữ');
    expect(attrTarget.getAttribute('aria-label')).toBe('Tệp nén ZIP');

    // Toggle back to EN: nodes/attrs added and updated under VI switch cleanly to EN
    await clickAndFlush('to-en');
    expect(attrTarget.getAttribute('title')).toBe('Language');
    expect(attrTarget.getAttribute('aria-label')).toBe('ZIP archive');
    expect(initialEnTextNode.nodeValue).toBe('60% overlap');
    expect(initialViTextNode.nodeValue).toBe('Show boxes');
    expect(viDynamic.getAttribute('title')).toBe('CVAT Online');
    expect(viDynamic.getAttribute('aria-label')).toBe('Show boxes');
    expect(container.querySelector('[data-testid="vi-dynamic-text"]')?.textContent).toBe('Hide boxes');
    expect(enDynamic.getAttribute('title')).toBe('Retry');
    expect(enDynamic.getAttribute('aria-label')).toBe('Close');
    expect(container.querySelector('[data-testid="en-dynamic-text"]')?.textContent).toBe('Something went wrong');
  });
});

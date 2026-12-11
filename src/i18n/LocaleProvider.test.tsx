import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocaleProvider, translate } from './LocaleProvider';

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
  });
});

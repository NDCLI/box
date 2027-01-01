import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

export type Locale = 'en' | 'vi';

const STORAGE_KEY = 'cvat-tools-locale';

const english: Record<string, string> = {
  'Tải ảnh theo tên': 'Name Downloader',
  'Tải ảnh lân cận theo tên': 'Sorted Image Downloader',
  'Tải ảnh lân cận theo tên & Metadata': 'Sorted Neighbor Image Downloader',
  'Tải ảnh lân cận theo tên & giữ nguyên Metadata': 'Sorted Neighbor Image & Metadata Downloader',
  'Mở rộng thanh bên': 'Expand sidebar',
  'Điều hướng Issue': 'Issue navigation',
  'Frame có issue trước đó': 'Previous frame with issue',
  'Frame có issue tiếp theo': 'Next frame with issue',
  'Ẩn ghim issue trên ảnh': 'Hide issue pins on image',
  'Hiện ghim issue trên ảnh': 'Show issue pins on image',
  'Đã kiểm tra': 'Reviewed',
  'Log hoạt động CVAT Server': 'CVAT Server Activity Log',
  'Làm mới log server': 'Refresh server log',
  'Đang tải log...': 'Loading log...',
  'Chỉ thao tác box / annotation': 'Box / annotation actions only',
  'Xuất CSV': 'Export CSV',
  'Xem phản hồi gốc': 'View raw response',
  'Ẩn phản hồi gốc': 'Hide raw response',
  'Tự làm mới 15s': 'Auto-refresh 15s',
  'Tự làm mới 30s': 'Auto-refresh 30s',
  'Tự làm mới 60s': 'Auto-refresh 60s',
  'Tự làm mới 2 phút': 'Auto-refresh 2m',
  'Thủ công': 'Manual',
  'Chưa giao': 'Unassigned',
  'Không xác định': 'Unknown',
  'Cả Task (Job ID)': 'Whole Task (Job ID)',
  'Thêm annotation': 'Add annotation',
  'Tạo annotation': 'Create annotation',
  'Sửa annotation': 'Update annotation',
  'Xóa annotation': 'Delete annotation',
  'Lưu annotation': 'Save annotation',
  'Sửa box': 'Update shape',
  'Tạo track': 'Create track',
  'Sửa track': 'Update track',
  'Xóa track': 'Delete track',
  'Gắn tag': 'Create tag',
  'Sửa tag': 'Update tag',
  'Xóa tag': 'Delete tag',
  'Lưu job': 'Save job',
  'Chuyển frame': 'Change frame',
  'Mở job': 'Load job',
  'Đổi assignee': 'Update assignee',
  'Đổi stage': 'Update stage',
  'Đổi trạng thái': 'Update state',
  'Thời gian': 'Time',
  'Hành động': 'Action',
  'Chi tiết': 'Details',
  'Xem': 'View',
  'Mở': 'Open',
  'Từ': 'From',
  'Đến': 'To',
  'Tìm user, scope, frame, #box...': 'Search user, scope, frame, #box...',
  'Thu gọn thanh bên': 'Collapse sidebar',
  'Trang chính': 'Home',
  'Cài đặt': 'Settings',
  'Personal Access Token (chỉ cần quyền đọc)': 'Personal Access Token (read access only)',
  'Sẵn sàng': 'Ready',
  'Đang tải ảnh…': 'Loading image…',
  'Đang tải: ': 'Loading: ',
  'Vừa khung': 'Fit',
  'Kích thước': 'Resolution',
  'Phím tắt': 'Shortcuts',
  'Thử lại': 'Retry',
  'Kiểm tra annotation nhanh, trực quan và bảo mật': 'Fast, visual, and secure annotation checks',
  'Đang đọc và xử lý tệp dữ liệu...': 'Reading and processing the data file...',
  'Quá trình này có thể mất vài giây tùy thuộc vào dung lượng file.': 'This may take a few seconds depending on the file size.',
  'Đã xảy ra lỗi': 'Something went wrong',
  'Nguồn dữ liệu': 'Data source',
  'Chọn nguồn dữ liệu để kiểm tra box trùng, rà soát nhãn và xem thống kê.': 'Choose a data source to inspect duplicate boxes, review labels, and view statistics.',
  'Bắt đầu từ file annotation': 'Start with an annotation file',
  'Chọn file XML hoặc ZIP': 'Choose an XML or ZIP file',
  'Hoặc kéo thả file vào đây': 'Or drag and drop a file here',
  'File được phân tích ngay trên trình duyệt, không rời khỏi thiết bị.': 'Files are analyzed in your browser and never leave your device.',
  'Tính năng chính': 'Key features',
  'Xử lý hoàn toàn cục bộ': 'Processed entirely on your device',
  'Tìm box trùng và sai nhãn': 'Find duplicate boxes and label issues',
  'Có kết quả trong vài giây': 'Results in seconds',
  'Đọc trực tiếp từ CVAT': 'Read directly from CVAT',
  'Mở một Job hoặc cả Task để kiểm tra annotation từ CVAT.': 'Open a Job or an entire Task to inspect annotations from CVAT.',
  'Server CVAT mặc định': 'Default CVAT server',
  'URL tùy chỉnh': 'Custom URL',
  'Hoặc nhập URL tùy chỉnh:': 'Or enter a custom URL:',
  'Personal Access Token (đọc và xóa Shape trong Job)': 'Personal Access Token (read and delete Job Shapes)',
  'Dán token CVAT': 'Paste CVAT token',
  'PAT được mã hóa theo tài khoản Windows trên thiết bị này; không lưu trong mã nguồn hoặc Vercel.': 'The PAT is encrypted for this Windows account and is not stored in source code or Vercel.',
  'Đang dùng PAT mặc định của bản app. Nhập PAT vào ô trên để ghi đè.': 'Using this app build’s default PAT. Enter a PAT above to override it.',
  'Kết nối CVAT chỉ dùng trong app Windows.': 'CVAT connection is available only in the Windows app.',
  'Đang khôi phục PAT đã lưu…': 'Restoring saved PAT…',
  'Lấy danh sách Task': 'Get Task list',
  'Nhập Task ID': 'Enter Task ID',
  'Lấy danh sách hoặc nhập Job ID': 'Get the list or enter a Job ID',
  'Job ID hoặc link Job trên server đang chọn': 'Job ID or Job URL on selected server',
  'Không khôi phục được PAT cho server này.': 'Unable to restore the saved PAT for this server.',
  'Box & Trùng lặp': 'Box & Duplicates',
  'ANPR biển số': 'ANPR Plates',
  'Đóng Preview (Esc)': 'Close preview (Esc)',
  'Di chuyển đến vị trí lỗi trên ảnh (G)': 'Move to the issue location in the image (G)',
  'Mở Job': 'Open Job',
  'Mở Task': 'Open Task',
  'Cấu hình Kiểm tra & Loại trừ Box': 'Inspection and box exclusion settings',
  'Xóa bộ lọc vùng frame': 'Clear frame-range filter',
  'Nhập tên nhãn (Vd: _corrupt) và Enter...': 'Enter a label name (for example, _corrupt) and press Enter…',
  'Bỏ qua box trong Frame Skip': 'Exclude boxes in Skip frames',
  'Đếm tất cả box': 'Count all boxes',
  'Cấu hình quét trùng lặp (Thử cả 2 tiêu chí để tránh bỏ sót)': 'Duplicate scan settings (try both criteria to avoid missing matches)',
  'TIÊU CHÍ SO KHỚP TỌA ĐỘ': 'COORDINATE MATCH CRITERIA',
  'Chỉ số IoU (Mức chồng đè)': 'IoU score (overlap)',
  'Sai lệch pixel (Cạnh trùng)': 'Pixel tolerance (matching edges)',
  'MỨC SAI LỆCH TOẠ ĐỘ CHO PHÉP (PIXEL)': 'ALLOWED COORDINATE TOLERANCE (PIXELS)',
  'Khớp Tuyệt Đối': 'Exact match',
  'Sai lệch 10px': '10 px tolerance',
  'HỆ SỐ TRÙNG NHAU TỐI THIỂU (IoU)': 'MINIMUM OVERLAP RATIO (IoU)',
  'Cài đặt nhãn': 'Label settings',
  'Chỉ tính trùng khi cùng Nhãn (Label)': 'Only match duplicates with the same label',
  'Cùng toạ độ & cùng nhãn': 'Same coordinates and label',
  'Trùng toạ độ kể cả khác nhãn': 'Same coordinates even with different labels',
  'Box Bị Loại Trừ': 'Excluded boxes',
  'Box Trùng Lặp': 'Duplicate boxes',
  'Tổng Số Box': 'Total boxes',
  'Tổng số Frame': 'Total frames',
  'Kiểu CVAT:': 'CVAT type:',
  'Bộ sưu tập ảnh (Images)': 'Image collection',
  'Chuỗi khung hình video (Tracks)': 'Video frame sequence (Tracks)',
  'Tên nhiệm vụ:': 'Task name:',
  'Chọn file XML:': 'Choose XML file:',
  'Đang tải lại…': 'Refreshing…',
  'Mở thư mục backup': 'Open backup folder',
  'Đóng file': 'Close file',
  'Danh sách trùng lặp': 'Duplicate list',
  'Lọc từ': 'Filtered from',
  'Xóa box đã chọn': 'Delete selected boxes',
  'Tìm theo tên ảnh hoặc ID frame...': 'Search by image name or frame ID…',
  'LỌC THEO NHÃN (LABELS)': 'FILTER BY LABEL',
  'Chọn tất cả': 'Select all',
  'box trùng': 'duplicate boxes',
  'Chọn box xóa:': 'Select boxes to delete:',
  'Cuộn chuột để zoom vào cạnh box': 'Use the mouse wheel to zoom near the box edge',
  'Đang tải ảnh frame…': 'Loading frame image…',
  'Không có ảnh, chỉ hiển thị khung tọa độ': 'No image available; showing coordinate boxes only',
  'Cuộn để zoom cạnh box · Chưa chọn = giữ · Đỏ = xóa': 'Scroll to zoom near the box · Unselected = keep · Red = delete',
  'Đặt lại': 'Reset',
  'Mở kiểm tra chi tiết': 'Open detailed review',
  'Bỏ xóa': 'Keep',
  'Xóa': 'Delete',
  'Không tìm thấy trùng lặp nào': 'No duplicates found',
  'Không có kết quả khớp với bộ lọc tìm kiếm và nhãn của bạn.': 'No results match your search and label filters.',
  'Không có lỗi trùng lặp nào được phát hiện trong file dữ liệu này!': 'No duplicate issues were found in this data file.',
  'Di chuyển đến vị trí lỗi trên ảnh': 'Move to the issue location in the image',
  'Đến vị trí lỗi': 'Go to issue',
  'Kéo về trái để zoom siêu gần sát đối tượng nhỏ (giảm khoảng đệm)': 'Drag left to zoom very close to small objects (reduce padding)',
  'Khoảng cách lề bao quanh đối tượng (px). Càng nhỏ thì zoom càng cận!': 'Padding around the object (px). Smaller values zoom closer.',
  'Đóng Preview': 'Close preview',
  'Kích thước:': 'Size:',
  'Đã tải ảnh thực tế': 'Actual image loaded',
  'Chỉ có file XML (Vẽ mô phỏng)': 'XML only (simulated drawing)',
  'Mặc định giữ; chỉ chọn box cần xóa': 'Keep by default; select only boxes to delete',
  'Hiện': 'Show',
  'Ẩn': 'Hide',
  'Đang tải ảnh...': 'Loading image...',
  'Chọn một tệp trùng lặp bên trái': 'Select a duplicate entry on the left',
  'Nhấp chọn bất kỳ cặp trùng lặp nào trong danh mục bên trái để soi tọa độ cận cảnh trực quan.': 'Select any duplicate group on the left to inspect its coordinates up close.',
  'Đang mở trình xem ảnh…': 'Opening image viewer…',
  'Tiếng Việt': 'Vietnamese',
  'English': 'English',
  'Ngôn ngữ': 'Language',
  'Chọn hoặc kéo thả tệp CVAT XML hay ZIP': 'Choose or drag and drop a CVAT XML or ZIP file',
  '2. Các Nhãn loại trừ khỏi tổng số đếm': '2. Labels excluded from the total count',
  'Đã nhập:': 'Entered:',
  'ký tự': 'characters',
  'Tải lại': 'Refresh',
  'Đóng': 'Close',
  'Sẽ xóa': 'Will delete',
  'Tiếp tục?': 'Continue?',
  '(nhóm đang xem).': '(current group).',
  'lỗi mạng': 'network error',
  'Job': 'Job',
  'Task': 'Task',
  'Xóa box chỉ dùng được khi mở một Job CVAT trên bản desktop.': 'Box deletion is available only for an open CVAT Job in the desktop app.',
  'Hãy chọn box sẽ xóa trước.': 'Select boxes to delete first.',
  'Không thể xóa Shape trên CVAT.': 'Unable to delete Shapes in CVAT.',
  'Không thể tải lại annotation từ CVAT.': 'Unable to reload annotations from CVAT.',
  'Bạn phải chọn ít nhất một nhãn để lọc.': 'Select at least one label to filter.',
  'Đã tạo và tải xuống báo cáo trùng lặp dạng CSV thành công!': 'The duplicate CSV report was created and downloaded.',
  'Không thể lưu PAT đã mã hóa.': 'Unable to save the encrypted PAT.',
  'Task này không có Job nào mà token có quyền đọc.': 'This Task has no Jobs that this token can read.',
  'Nhập URL CVAT và Personal Access Token trước.': 'Enter a CVAT URL and Personal Access Token first.',
  'Không tìm thấy Task nào mà token có quyền đọc.': 'No Tasks were found that this token can read.',
  'Không thể kết nối tới CVAT. Kiểm tra cấu hình Vercel hoặc CORS.': 'Unable to connect to CVAT. Check the Vercel or CORS configuration.',
  'Không thể tải danh sách Job từ CVAT.': 'Unable to load the Job list from CVAT.',
  'Chọn Task hợp lệ.': 'Choose a valid Task.',
  'Chọn Task và Job hợp lệ.': 'Choose a valid Task and Job.',
  'Không thể tải annotation từ CVAT.': 'Unable to load annotations from CVAT.',
  'URL CVAT phải bắt đầu bằng http:// hoặc https://.': 'The CVAT URL must start with http:// or https://.',
  'PAT không hợp lệ, đã hết hạn hoặc không có quyền đọc/xóa CVAT.': 'The PAT is invalid, expired, or lacks CVAT read/delete permissions.',
  'Xóa annotation CVAT chỉ được phép trên bản desktop.': 'CVAT annotation deletion is allowed only in the desktop app.',
  'Token không có quyền đọc hoặc xóa dữ liệu CVAT này.': 'The token cannot read or delete this CVAT data.',
  'Yêu cầu CVAT không được hỗ trợ.': 'The CVAT request is not supported.',
  'Hãy chạy tính năng này trong app Windows.': 'Run this feature in the Windows app.',
  'Bản desktop hiện không hỗ trợ lưu bản sao phục hồi.': 'This desktop build does not support saving recovery backups.',
  'Chưa chọn box nào để xóa.': 'No boxes are selected for deletion.',
  'Chỉ được xóa Shape có ID server từ một CVAT Job; Track và dữ liệu ZIP không được hỗ trợ.': 'Only Shapes with server IDs from a CVAT Job can be deleted; Tracks and ZIP data are not supported.',
  'Một Shape đang vừa được chọn giữ vừa được chọn xóa. Hãy kiểm tra lại lựa chọn.': 'A Shape is selected both to keep and delete. Check the selection again.',
  'Không thể đọc file XML trong ZIP.': 'Unable to read the XML file in the ZIP archive.',
  'Không thể đọc tệp XML này.': 'Unable to read this XML file.',
  'Không tìm thấy tệp tin XML nào trong tệp ZIP đã tải lên.': 'No XML files were found in the uploaded ZIP archive.',
  'Định dạng tệp không được hỗ trợ. Vui lòng tải lên tệp .XML hoặc .ZIP.': 'Unsupported file format. Upload an .XML or .ZIP file.',
  'Lỗi không xác định khi tải tệp lên.': 'An unknown error occurred while uploading the file.',
  'Không thể tải ảnh từ CVAT.': 'Unable to load the image from CVAT.',
  'Windows không hỗ trợ mã hóa token trên thiết bị này.': 'Windows does not support token encryption on this device.',
  'URL CVAT không hợp lệ.': 'Invalid CVAT URL.',
  'Task ID không hợp lệ.': 'Invalid Task ID.',
  'Thiếu URL CVAT hoặc token.': 'CVAT URL or token is missing.',
  'Phương thức CVAT không được phép.': 'The CVAT method is not allowed.',
  'Chỉ cho phép PATCH xóa Shape trong Job.': 'Only PATCH deletion of Job Shapes is allowed.',
  'Chỉ cho phép PATCH tạo hoặc xóa Shape trong Job hoặc Task.': 'Only PATCH creation or deletion of Job or Task Shapes is allowed.',
  'Endpoint xóa Shape chỉ nhận PATCH.': 'The Shape deletion endpoint accepts only PATCH.',
  'Endpoint tạo/xóa Shape chỉ nhận PATCH.': 'The Shape create/delete endpoint accepts only PATCH.',
  'Dữ liệu backup không hợp lệ.': 'Invalid backup data.',
  'Vẽ box': 'Draw Box',
  'Đang vẽ': 'Drawing',
  'Thoát chế độ vẽ box (Esc)': 'Exit draw mode (Esc)',
  'Vẽ box mới (B)': 'Draw new box (B)',
  'Hoàn tác và làm lại': 'Undo and redo',
  'Hoàn tác (Ctrl+Z)': 'Undo (Ctrl+Z)',
  'Hoàn tác': 'Undo',
  'Làm lại (Ctrl+Y)': 'Redo (Ctrl+Y)',
  'Làm lại': 'Redo',
  'Chưa tải bình luận': 'Comments not loaded',
  'Khóa Job': 'Lock job',
  'Click để thêm điểm · Enter khép vùng · Esc hủy': 'Click to add points · Enter to close · Esc to cancel',
  '[ ] đổi cỡ cọ · Alt+Q đổi hình cọ · N hoàn tất': '[ ] resize brush · Alt+Q change shape · N finish',
  'Bảng đối tượng': 'Object sidebar',
  'Thu gọn bảng đối tượng': 'Collapse object sidebar',
  'Mở bảng đối tượng': 'Expand object sidebar',
  'Đối tượng': 'Objects',
  'Nhãn': 'Labels',
  'Nhãn vẽ': 'Draw label',
  'Nhãn đang ẩn': 'Label hidden',
  'Ẩn đối tượng': 'Hide object',
  'Hiện đối tượng': 'Show object',
  'Hiển thị': 'Appearance',
  'Phân màu theo': 'Color by',
  'Độ đậm nền': 'Opacity',
  'Khi chọn': 'Selected opacity',
  'Ảnh này chưa có đối tượng.': 'No objects in this frame.',
  'Không có nhãn.': 'No labels.',
  'Số mục:': 'Items:',
  'Ẩn issue đã giải quyết': 'Hide resolved issues',
  'Hiện issue đã giải quyết': 'Show resolved issues',
  'Chưa có nội dung': 'No comment yet',
  'Công cụ chỉnh sửa box': 'Box editing tools',
  'Chế độ chuột': 'Pointer mode',
  'Chọn': 'Select',
  'Chế độ chọn box & kéo ảnh (Esc)': 'Select boxes & pan image (Esc)',
  'Chọn vùng nhiều box': 'Marquee select boxes',
  'Khoanh vùng chọn nhiều box (hoặc giữ Shift + kéo)': 'Marquee select multiple boxes (or hold Shift + drag)',
  'Khoanh vùng chọn nhiều box · Giữ Ctrl/Shift chọn thêm · Esc thoát': 'Drag to select multiple boxes · Hold Ctrl/Shift to add · Esc exit',
  'Chế độ vẽ box mới (B)': 'Draw new box mode (B)',
  'Nhãn sẽ dùng khi vẽ box mới': 'Label used when drawing a new box',
  'Nhãn vẽ:': 'Draw label:',
  'Chọn nhãn vẽ box': 'Choose draw box label',
  'Copy liên tiếp': 'Copy consecutive',
  'Ghi nhớ box': 'Remember box',
  'Xóa box': 'Delete box',
  'Click chọn 1 box trên ảnh để xóa (Delete)': 'Click a box on the image to delete it (Delete)',
  'Xóa box đang chọn trên CVAT (Delete)': 'Delete selected box in CVAT (Delete)',
  'Đang xử lý…': 'Processing…',
  'Đang đồng bộ CVAT…': 'Syncing CVAT…',
  'Click box để chọn · B vẽ · Del xóa · Ctrl+Z hoàn tác': 'Click box to select · B draw · Del delete · Ctrl+Z undo',
  'Click điểm đầu để vẽ · Giữ Space kéo ảnh · Esc thoát': 'Click start point to draw · Hold Space to pan · Esc exit',
  'Di chuyển chuột và click điểm cuối · Chuột phải hoặc Esc hủy': 'Move cursor and click end point · Right-click or Esc cancel',
  'Chỉnh màu & ánh sáng': 'Color settings',
  'Ánh sáng': 'Color',
  'Chỉnh độ sáng và độ tương phản ảnh': 'Adjust image brightness and contrast',
  'Độ sáng': 'Brightness',
  'Tương phản': 'Contrast',
  'Bão hòa': 'Saturation',
  'Gamma': 'Gamma',
  'Đặt lại mặc định': 'Reset to default',
  'Kéo để chỉnh (Double click để đặt lại)': 'Drag to adjust (Double click to reset)',
  'Đóng (Esc)': 'Close (Esc)',
  'Click chọn 1 box trên ảnh trước khi copy': 'Click a box on the image before copying',
  'Đang ở frame cuối cùng trong danh sách': 'Already at the last frame in the list',
  'Copy box đang chọn sang nhiều frame kế tiếp': 'Copy selected box to consecutive next frames',
  'Click chọn 1 box trên ảnh để ghi nhớ': 'Click a box on the image to remember it',
  'Ghi nhớ box đang chọn để dán thủ công sang các ảnh bất kỳ': 'Remember selected box to paste manually onto any frame',
  'Bỏ ghi nhớ box': 'Clear remembered box',
  'Ẩn các box annotation': 'Hide annotation boxes',
  'Hiện các box annotation': 'Show annotation boxes',
  'Ảnh trước': 'Previous image',
  'Ảnh trước (←)': 'Previous image (←)',
  'Ảnh tiếp theo': 'Next image',
  'Ảnh tiếp theo (→)': 'Next image (→)',
  'Thu nhỏ': 'Zoom out',
  'Phóng to': 'Zoom in',
  'Đưa ảnh về vừa khung': 'Fit image to view',
  'Vừa khung (double click trên ảnh)': 'Fit to view (double click on image)',
  'Đóng thông báo': 'Close notice',
  'Số frame kế tiếp:': 'Next frames:',
  'Bỏ qua frame đã có box giống hệt': 'Skip frames that already have an identical box',
  'Hủy': 'Cancel',
  'Box này chưa có ID server từ CVAT, hãy tải lại trước khi xóa.': 'This box does not have a CVAT server ID yet; reload before deleting.',
  'Frame hiện tại không có Frame ID CVAT hợp lệ.': 'The current frame does not have a valid CVAT Frame ID.',
  'Tọa độ box vừa vẽ không hợp lệ.': 'Drawn box coordinates are invalid.',
  'Show Boxes': 'Show boxes',
  'Hide Boxes': 'Hide boxes',
  'Chỉnh sửa': 'Edit',
  'Đang chỉnh sửa': 'Editing',
  'Bật chế độ chỉnh sửa & hiện các box annotation': 'Enable edit mode & show annotation boxes',
  'Thoát chế độ chỉnh sửa & ẩn các box annotation': 'Exit edit mode & hide boxes',
  'Theo Frame': 'By Frame',
  'Ẩn box lẻ': 'Hide box',
  'Ẩn/hiện tất cả box': 'Toggle all boxes',
  'Ảnh sau': 'Next image',
  'Sắp xếp theo Frame': 'Sort by frame',
  'Toàn màn hình': 'Fullscreen',
  'Thoát toàn màn hình': 'Exit fullscreen',
  'Thoát toàn màn hình (Esc)': 'Exit fullscreen (Esc)',
  'Cài đặt phím tắt ImageView': 'ImageView Shortcuts',
  'Phím tắt ImageView': 'ImageView Shortcuts',
  'Khôi phục phím tắt mặc định': 'Reset default shortcuts',
  'Mặc định': 'Reset defaults',
  'Dùng phím Space để vẽ box': 'Use Space to draw box',
  'Nhấn phím…': 'Press a key…',
  'Nhấn phím mới (Esc để hủy)': 'Press a key (Esc to cancel)',
  'Ctrl+Z Hoàn tác · Ctrl+Y Làm lại · Ctrl+V Dán · Ctrl+A Chọn tất cả · Esc Hủy': 'Ctrl+Z Undo · Ctrl+Y Redo · Ctrl+V Paste · Ctrl+A Select all · Esc Cancel',
  'Ctrl+S Lưu CVAT · Ctrl+Z Hoàn tác · Ctrl+Y Làm lại · Ctrl+V Dán · Ctrl+A Chọn tất cả · Esc Hủy': 'Ctrl+S Save CVAT · Ctrl+Z Undo · Ctrl+Y Redo · Ctrl+V Paste · Ctrl+A Select all · Esc Cancel',
  'Thanh công cụ xem ảnh': 'Image viewer toolbar',
  'Điều hướng ảnh': 'Image navigation',
  'Thu phóng': 'Zoom controls',
  'Tab preview chưa có dữ liệu ảnh': 'No image data in preview tab',
  'Quay lại tab chính và bấm vào một ảnh để nạp danh sách vào đây.': 'Go back to the main tab and click an image to load the list here.',
  'Đổi nhãn box đang chọn': 'Change selected box label',
  'Đổi nhãn box đang chọn (hoặc nhấn phím 1-9)': 'Change selected box label (or press keys 1-9)',
  'Đang copy…': 'Copying…',
  'Tìm kiếm ảnh theo tên hoặc ID annotation': 'Search images by name or annotation ID',
  'Dán hoặc nhập tên ảnh để tìm...': 'Paste or enter image name to search...',
  'Tìm kiếm tên ảnh': 'Search image name',
  'Không tải được ảnh.': 'Unable to load image.',
  'Khóa Job: Không chọn': 'Lock Job: None',
  'Khóa chỉnh sửa theo Job': 'Lock editing to Job',
  'Lưu': 'Save',
  'Đang lưu…': 'Saving…',
  'Đang lưu lên CVAT': 'Saving to CVAT',
  'Đang đồng bộ lên CVAT…': 'Syncing to CVAT…',
  'Lưu thay đổi lên CVAT (Ctrl+S)': 'Save changes to CVAT (Ctrl+S)',
  'Không có thay đổi chưa lưu.': 'No unsaved changes.',
  'Đã cập nhật annotation mới từ CVAT.': 'Updated latest annotations from CVAT.',
  'Tự động lưu (phút)': 'Auto-save (minutes)',
  'Khoảng thời gian tự động đồng bộ lên CVAT (0 = chỉ lưu khi nhấn Ctrl+S)': 'Auto-sync interval to CVAT (0 = manual Ctrl+S only)',
  'Lọc ẩn nhanh theo nhãn': 'Quick label visibility filter',
  'Nhãn:': 'Labels:',
  'Hiện hết': 'Show all',
  'Hiện lại tất cả nhãn đang ẩn': 'Show all hidden labels',
  'Hiện tất cả nhãn': 'Show all labels',
  'Frame này đang bị khóa, không thể đặt điểm vẽ tại đây.': 'This frame is locked; cannot place draw point here.',
  'Mở rộng thanh bên (Ctrl+B)': 'Expand sidebar (Ctrl+B)',
  'Thu gọn thanh bên (Ctrl+B)': 'Collapse sidebar (Ctrl+B)',
  'Box & Trùng lặp (Ctrl+1)': 'Box & Duplicates (Ctrl+1)',
  'ANPR biển số (Ctrl+2)': 'ANPR Plates (Ctrl+2)',
  'ImageView (Ctrl+4)': 'ImageView (Ctrl+4)',
  'Đang mở ImageView…': 'Opening ImageView…',
  'Không cài được bản cập nhật.': 'Unable to install the update.',
  'Nhập nhanh Task ID': 'Quick Task ID input',
  'ID / link Task': 'Task ID / URL',
  'Chọn Task từ danh sách': 'Choose Task from list',
  'Nhập nhanh Job ID': 'Quick Job ID input',
  'ID hoặc link Job': 'Job ID or URL',
  'Chọn Job từ danh sách': 'Choose Job from list',
  'Nhập hoặc chọn Task ID hợp lệ.': 'Enter or choose a valid Task ID.',
  'Nhập hoặc chọn Job ID hợp lệ.': 'Enter or choose a valid Job ID.',
  'Đang lấy thông tin Task...': 'Fetching Task info...',
  'Đang tải Job...': 'Loading Job...',
  'Cấu hình Loại trừ Box': 'Box exclusion settings',
  'Các Nhãn loại trừ khỏi tổng số đếm': 'Labels excluded from total count',
  'Cuộn để zoom · Kéo để di chuyển · Chưa chọn = giữ · Đỏ = xóa': 'Scroll to zoom · Drag to pan · Unselected = keep · Red = delete',
  'Cuộn chuột để zoom, kéo để di chuyển khi đang zoom': 'Scroll to zoom, drag to pan while zoomed',
  'Xóa mask chỉ dùng được khi mở Job hoặc Task CVAT trên bản desktop.': 'Mask deletion is available only for an open CVAT Job or Task in the desktop app.',
  'Xóa box chỉ dùng được khi mở một Job hoặc Task CVAT trên bản desktop.': 'Box deletion is available only for an open CVAT Job or Task in the desktop app.',
  'Chỉ hỗ trợ xóa Shape có ID server từ CVAT (không hỗ trợ Track hoặc ZIP).': 'Only Shapes with CVAT server IDs can be deleted (Tracks and ZIP are not supported).',
  'Chỉ được xóa Shape có ID server từ một CVAT Job hoặc Task; Track và dữ liệu ZIP không được hỗ trợ.': 'Only Shapes with server IDs from a CVAT Job or Task can be deleted; Tracks and ZIP data are not supported.',
  'Tạo annotation CVAT chỉ được phép trên bản desktop.': 'Creating CVAT annotations is allowed only in the desktop app.',
  'Cập nhật annotation CVAT chỉ được phép trên bản desktop.': 'Updating CVAT annotations is allowed only in the desktop app.',
  'Job không có Task ID hợp lệ.': 'Job does not have a valid Task ID.',
  'Job không thuộc Task đã chọn.': 'Job does not belong to the selected Task.',
  'Hãy mở bản desktop CVAT Tools có ImageView.': 'Open the CVAT Tools desktop app with ImageView.',
  'Box chưa có Shape ID CVAT hợp lệ để cập nhật.': 'Box does not have a valid CVAT Shape ID to update.',
  'Tọa độ box cập nhật không hợp lệ.': 'Updated box coordinates are invalid.',
  'ZIP không có XML hoặc ảnh được hỗ trợ.': 'The ZIP archive contains no supported XML or image files.',
  'ZIP không có annotation XML; có thể xem ảnh trong ImageView.': 'The ZIP archive has no XML annotations; you can view images in ImageView.',
  'Phiên ImageView đã đóng. Hãy mở lại Job.': 'ImageView session is closed. Reopen the Job.',
  'Thiếu PAT CVAT.': 'Missing CVAT PAT.',
  'Task/Job ID không hợp lệ.': 'Invalid Task/Job ID.',
  'Danh sách frame không hợp lệ.': 'Invalid frame list.',
  'Revision không hợp lệ.': 'Invalid revision.',
  'Request ID không hợp lệ.': 'Invalid request ID.',
  'Frame không thuộc phiên đang xem.': 'Frame does not belong to the active session.',
  'Frame ngoài phạm vi Job.': 'Frame is outside the Job range.',
  'CVAT không trả về dữ liệu ảnh hợp lệ.': 'CVAT did not return valid image data.',
  'CVAT trả ảnh rỗng.': 'CVAT returned an empty image.',
  'Cache đầy. Tăng giới hạn cache trong Cài đặt để lưu đủ Job.': 'Cache is full. Increase the cache limit in Settings to store the entire Job.',
  'Cache phải từ 0.1 đến 150 GB.': 'Cache limit must be between 0.1 and 150 GB.',
  'Thao tác cache không hợp lệ.': 'Invalid cache action.',
  'Yêu cầu CVAT không hợp lệ.': 'Invalid CVAT request.',
  'Chỉ cho phép PATCH tạo, cập nhật hoặc xóa Shape trong Job hoặc Task.': 'Only PATCH create, update, or delete of Shapes in a Job or Task is allowed.',
  'Endpoint tạo/cập nhật/xóa Shape chỉ nhận PATCH.': 'The Shape create/update/delete endpoint accepts only PATCH.',
  'Đang kiểm tra cập nhật…': 'Checking for updates…',
  'Kiểm tra cập nhật chỉ dùng trong bản Windows chạy độc lập.': 'Update checks are available only in the standalone Windows app.',
  'Tag phiên bản trên GitHub không hợp lệ.': 'Invalid version tag on GitHub.',
  'Không tìm thấy bản phát hành CVAT Tools ổn định trên GitHub.': 'No stable CVAT Tools release was found on GitHub.',
  'Bản phát hành chưa có đủ gói cập nhật và checksum.': 'The release is missing update packages or checksums.',
  'Không tải được bản cập nhật.': 'Unable to download the update.',
  'Gói cập nhật không hợp lệ.': 'Invalid update package.',
  'Gói cập nhật vượt kích thước dự kiến.': 'Update package exceeds expected size.',
  'Checksum bản cập nhật không khớp.': 'Update checksum mismatch.',
  'Thư mục app không hợp lệ.': 'Invalid application directory.',
  'Đã tải bản vá; đang khởi động trình cập nhật.': 'Update downloaded; starting updater.',
  'Không thể giải mã mask.': 'Unable to decode mask.',
  'Chưa cấu hình Google OAuth Client ID.': 'Google OAuth Client ID is not configured.',
  'Chưa đăng nhập Google Drive hoặc phiên đăng nhập đã hết hạn.': 'Not signed in to Google Drive or session expired.',
  'Google OAuth không trả về access token hợp lệ.': 'Google OAuth did not return a valid access token.',
  'Google OAuth không trả về access token.': 'Google OAuth did not return an access token.',
  'Đang có một phiên đăng nhập Google Drive khác đang chờ xác nhận.': 'Another Google Drive sign-in is already waiting for confirmation.',
  'Xác thực OAuth không hợp lệ (state hoặc code không khớp).': 'Invalid OAuth response (state or code mismatch).',
  'Hết thời gian chờ đăng nhập Google Drive (3 phút).': 'Google Drive sign-in timed out (3 minutes).',
  'Link hoặc ID thư mục Google Drive mặc định không hợp lệ.': 'Invalid default Google Drive folder URL or ID.',
  'Link hoặc ID thư mục Google Drive không hợp lệ.': 'Invalid Google Drive folder URL or ID.',
  'Tên file upload phải hợp lệ và kết thúc bằng .zip.': 'Upload filename must be valid and end with .zip.',
  'Dữ liệu file .zip không hợp lệ hoặc trống.': 'ZIP file data is invalid or empty.',
  'Windows không hỗ trợ mã hóa thông tin Google Drive trên thiết bị này.': 'Windows does not support Google Drive credential encryption on this device.',
};

const vietnamese: Record<string, string> = {
  'Show Boxes': 'Hiện box',
  'Hide Boxes': 'Ẩn box',
  'Chỉnh sửa': 'Chỉnh sửa',
  'Đang chỉnh sửa': 'Đang chỉnh sửa',
  'Bật chế độ chỉnh sửa & hiện các box annotation': 'Bật chế độ chỉnh sửa & hiện các box annotation',
  'Thoát chế độ chỉnh sửa & ẩn các box annotation': 'Thoát chế độ chỉnh sửa & ẩn các box annotation',
  'First ID': 'ID đầu tiên', 'Last ID': 'ID cuối cùng', '(Exclude)': '(Loại trừ)',
  '(Duplicate)': '(Trùng lặp)', '(Total Box)': '(Tổng box)', 'frames': 'khung hình',
  'Frame Skip': 'Frame Skip', '(Passed Frame)': '(Frame được bỏ qua)',
  'CVAT Online': 'CVAT trực tuyến', 'Offline': 'Ngoại tuyến', 'ZIP archive': 'Tệp nén ZIP',
  'Fast, visual, and secure annotation checks': 'Kiểm tra annotation nhanh, trực quan và bảo mật',
  'Language': 'Ngôn ngữ',
  'Built using React 19 + TypeScript + zip.js + Tailwind CSS': 'Xây dựng bằng React 19 + TypeScript + zip.js + Tailwind CSS',
  'Desktop only': 'Chỉ bản Desktop',
  'Default PAT': 'PAT mặc định',
  'No PAT': 'Chưa có PAT',
  'Offline ZIP': 'ZIP ngoại tuyến',
  'Offline XML': 'XML ngoại tuyến',
  '50% Overlap': '50% trùng nhau',
  'SYSTEM / PREFERENCES': 'HỆ THỐNG / TÙY CHỌN',
  'CVAT ANNOTATION QA': 'KIỂM TRA ANNOTATION CVAT',
  'PROJECT / ANPR': 'DỰ ÁN / ANPR',
  'PROJECT / DPM · SSEG': 'DỰ ÁN / DPM · SSEG',
  'Projects': 'Danh mục công cụ',
};

function translateHistoryActionLabel(label: string): string {
  return label
    .replace(/^vẽ "/, 'draw "')
    .replace(/^xóa "/, 'delete "')
    .replace(/^xóa (\d+) box\b/, 'delete $1 boxes')
    .replace(/^dán "/, 'paste "')
    .replace(/^dán (\d+) box\b/, 'paste $1 boxes')
    .replace(/^copy "/, 'copy "')
    .replace(/^copy (\d+) box\b/, 'copy $1 boxes')
    .replace(/^Di chuyển box "/, 'move box "')
    .replace(/^Đổi kích thước box "/, 'resize box "')
    .replace(/^Đổi nhãn "/, 'change label "')
    .replace(/\((\d+) frame\)$/, (_, n) => `(${n} ${n === '1' ? 'frame' : 'frames'})`);
}

const TRANSLATABLE_ATTRS = ['title', 'placeholder', 'aria-label', 'alt'] as const;
const TRANSLATABLE_ATTR_SELECTOR = '[title], [placeholder], [aria-label], [alt]';
const TRANSLATE_CACHE_MAX_SIZE = 10_000;
const translateCaches: Record<Locale, Map<string, string>> = {
  en: new Map<string, string>(),
  vi: new Map<string, string>(),
};
const SORTED_ENGLISH_ENTRIES = Object.entries(english).sort(([a], [b]) => b.length - a.length);
const DYNAMIC_PATTERN_RULES: Array<[RegExp, (...args: string[]) => string]> = [
  [/^Vẽ box mới \((.+)\)$/, (_, k) => `Draw new box (${k})`],
  [/^Chế độ vẽ box mới \((.+)\)$/, (_, k) => `Draw new box mode (${k})`],
  [/^Đang sắp xếp theo thứ tự mặc định của server CVAT \(bấm để tắt\) \((.+)\)$/, (_, k) => `Sorting by CVAT server frame order (click to turn off) (${k})`],
  [/^Đang sắp xếp theo thứ tự hiện tại \(bấm để bật thứ tự mặc định của server CVAT\) \((.+)\)$/, (_, k) => `Sorting by current order (click to sort by CVAT server frame order) (${k})`],
  [/^Đổi phím tắt cho (.+)$/, (_, label) => `Change shortcut for ${translate(label, 'en')}`],
  [/^Hiện (\d+) box ẩn \((.+)\)$/, (_, n, k) => `Show ${n} hidden ${n === '1' ? 'box' : 'boxes'} (${k})`],
  [/^Hiện lại tất cả box đang ẩn trên frame này \((.+)\)$/, (_, k) => `Show all hidden boxes on this frame (${k})`],
  [/^Đã ẩn box "(.+)" \(nhấn (.+) để hiện lại\)\.$/, (_, label, k) => `Hid box "${label}" (press ${k} to show again).`],
  [/^Đã ẩn (\d+) box \(nhấn (.+) để hiện lại\)\.$/, (_, n, k) => `Hid ${n} boxes (press ${k} to show again).`],
  [/^Đã hiện lại (\d+) box ẩn trên frame này\.$/, (_, n) => `Restored ${n} hidden ${n === '1' ? 'box' : 'boxes'} on this frame.`],
  [/^Copy liên tiếp (\d+) box$/, (_, n) => `Copy ${n} boxes consecutively`],
  [/^Click chọn 1 hoặc nhiều box trên ảnh trước khi copy \((.+)\)$/, (_, k) => `Click to select 1 or more boxes on the image before copying (${k})`],
  [/^Copy (\d+) box đang chọn sang nhiều frame kế tiếp \((.+)\)$/, (_, n, k) => `Copy ${n} selected boxes to consecutive next frames (${k})`],
  [/^Copy box đang chọn sang nhiều frame kế tiếp \((.+)\)$/, (_, k) => `Copy selected box to consecutive next frames (${k})`],
  [/^Ghi nhớ (\d+) box$/, (_, n) => `Remember ${n} boxes`],
  [/^Click chọn 1 hoặc nhiều box trên ảnh để ghi nhớ \((.+)\)$/, (_, k) => `Click to select 1 or more boxes on the image to remember (${k})`],
  [/^Ghi nhớ (\d+) box đang chọn để dán thủ công sang các ảnh bất kỳ \((.+)\)$/, (_, n, k) => `Remember ${n} selected boxes to paste manually onto any frame (${k})`],
  [/^Ghi nhớ box đang chọn để dán thủ công sang các ảnh bất kỳ \((.+)\)$/, (_, k) => `Remember selected box to paste manually onto any frame (${k})`],
  [/^Xóa (\d+) box$/, (_, n) => `Delete ${n} boxes`],
  [/^Click chọn 1 hoặc nhiều box trên ảnh để xóa \((.+)\)$/, (_, k) => `Click to select 1 or more boxes on the image to delete (${k})`],
  [/^Xóa (\d+) box đang chọn trên CVAT \((.+)\)$/, (_, n, k) => `Delete ${n} selected boxes in CVAT (${k})`],
  [/^Xóa box đang chọn trên CVAT \((.+)\)$/, (_, k) => `Delete selected box in CVAT (${k})`],
  [/^Dán (\d+) box$/, (_, n) => `Paste ${n} boxes`],
  [/^Dán (\d+) box vào ảnh đang xem \(Ctrl\+V\)$/, (_, n) => `Paste ${n} boxes into current image (Ctrl+V)`],
  [/^Đã ghi nhớ (\d+) box\. Chuyển tới ảnh cần dán rồi bấm "Dán \d+ box"\.$/, (_, n) => `Remembered ${n} boxes. Go to target frame and press Paste.`],
  [/^Kéo ảnh tự do · Shift\+kéo hoặc nút Khoanh vùng chọn nhiều box · (.+) vẽ · (.+) xóa$/, (_, drawKey, delKey) => `Drag to pan · Shift+drag or Marquee button to select multiple boxes · ${drawKey} draw · ${delKey} delete`],
  [/^Kéo chọn nhiều box · Giữ chuột giữa\/Alt kéo ảnh · (.+) vẽ · (.+) xóa$/, (_, drawKey, delKey) => `Drag to select multiple boxes · Hold middle-click/Alt to pan · ${drawKey} draw · ${delKey} delete`],
  [/^Đã chọn (\d+) box · Ctrl\+A chọn hết · Ctrl\/Shift\+kéo chọn thêm$/, (_, n) => `Selected ${n} boxes · Ctrl+A select all · Ctrl/Shift+drag to add`],
  [/^Đã di chuyển box "(.+)"\.$/, (_, label) => `Moved box "${label}".`],
  [/^Đã cập nhật kích thước box "(.+)"\.$/, (_, label) => `Resized box "${label}".`],
  [/^Đã đổi nhãn box thành "(.+)"\.$/, (_, label) => `Changed box label to "${label}".`],
  [/^Đã xóa (\d+) box trên Frame (.+)\.$/, (_, n, frame) => `Deleted ${n} boxes on Frame ${frame}.`],
  [/^Frame (.+) đã có box giống hệt\.$/, (_, frame) => `Frame ${frame} already has an identical box.`],
  [/^Frame (.+) đã có tất cả (\d+) box giống hệt\.$/, (_, frame, n) => `Frame ${frame} already has all ${n} identical boxes.`],
  [/^Đã dán (\d+) box vào Frame (.+) \(bỏ qua (\d+) box trùng\)\.$/, (_, n, frame, skipped) => `Pasted ${n} boxes into Frame ${frame} (skipped ${skipped} duplicates).`],
  [/^Đã dán (\d+) box vào Frame (.+)\.$/, (_, n, frame) => `Pasted ${n} boxes into Frame ${frame}.`],
  [/^Cả (\d+) frame kế tiếp đã có box giống hệt\.$/, (_, n) => `All ${n} next frames already have an identical box.`],
  [/^Cả (\d+) frame kế tiếp đã có tất cả (\d+) box giống hệt\.$/, (_, n, b) => `All ${n} next frames already have all ${b} identical boxes.`],
  [/^Đã copy (\d+) box sang (\d+) frame \(bỏ qua (\d+) box trùng\)\.$/, (_, n, f, skipped) => `Copied ${n} boxes to ${f} frames (skipped ${skipped} duplicates).`],
  [/^Đã copy (\d+) box sang (\d+) frame kế tiếp \((\d+) box\)\.$/, (_, b, f, n) => `Copied ${b} boxes to next ${f} frames (${n} boxes).`],
  [/^Copy (\d+) box$/, (_, n) => `Copy ${n} boxes`],
  [/^Từ vị trí (\d+)\/(\d+) \(Frame (.+)\)$/, (_, i, total, f) => `From position ${i}/${total} (Frame ${f})`],
  [/^\/ tối đa (\d+)$/, (_, n) => `/ max ${n}`],
  [/^Thứ tự app: vị trí (\d+) → (\d+) \((.+)\)$/, (_, a, b, frames) => `App order: position ${a} → ${b} (${frames})`],
  [/^Copy sang (\d+) frame$/, (_, n) => `Copy to ${n} ${n === '1' ? 'frame' : 'frames'}`],
  [/^Đang tải Frame (.+)…$/, (_, f) => `Loading Frame ${f}…`],
  [/^Xem ảnh (.*)\. Dùng mũi tên trái và phải để chuyển ảnh\.$/, (_, name) => `Viewing image ${name}. Use left and right arrows to switch images.`],
  [/^Khóa · Ngoài Job #(\d+)$/, (_, id) => `Locked · Outside Job #${id}`],
  [/^Lưu \((\d+)\)$/, (_, n) => `Save (${n})`],
  [/^Lưu (\d+) thay đổi lên CVAT \(Ctrl\+S\)$/, (_, n) => `Save ${n} ${n === '1' ? 'change' : 'changes'} to CVAT (Ctrl+S)`],
  [/^Có (\d+) thay đổi chưa lưu lên CVAT · Nhấn Ctrl\+S để lưu(?: \(tự động lưu mỗi (\d+) phút\))?$/, (_, n, mins) =>
    `You have ${n} unsaved ${n === '1' ? 'change' : 'changes'} · Press Ctrl+S to save${mins ? ` (auto-save every ${mins} min)` : ''}`],
  [/^Đã đồng bộ · Nhấn Ctrl\+S để lưu thủ công(?: \(tự động lưu mỗi (\d+) phút\))?$/, (_, mins) =>
    `All changes synced · Press Ctrl+S to save manually${mins ? ` (auto-save every ${mins} min)` : ''}`],
  [/^Đã đồng bộ (\d+) thay đổi lên CVAT\.$/, (_, n) => `Synced ${n} ${n === '1' ? 'change' : 'changes'} to CVAT.`],
  [/^Tự động lưu: đã đồng bộ (\d+) thay đổi lên CVAT\.$/, (_, n) => `Auto-save: synced ${n} ${n === '1' ? 'change' : 'changes'} to CVAT.`],
  [/^Đã vẽ box "(.+)" trên Frame (.+) \(nhấn Ctrl\+S để lưu\)\.$/, (_, label, f) => `Drew "${label}" box on Frame ${f} (press Ctrl+S to save).`],
  [/^Frame này nằm ngoài Job #(\d+), không thể đặt điểm vẽ tại đây\.$/, (_, id) => `This frame is outside Job #${id}; cannot place draw point here.`],
  [/^(Hiện|Ẩn) nhãn (.+)$/, (_, action, name) => `${action === 'Hiện' ? 'Show' : 'Hide'} label ${name}`],
  [/^Bấm để (hiện lại|ẩn nhanh) nhãn "(.+)"$/, (_, action, name) => `Click to ${action === 'hiện lại' ? 'show' : 'hide'} label "${name}"`],
  [/^-- Chọn từ danh sách \((\d+)\) --$/, (_, n) => `-- Select from list (${n}) --`],
  [/^Đang tải metadata Task \((\d+)\/(\d+)\)\.\.\.$/, (_, a, b) => `Loading Task metadata (${a}/${b})...`],
  [/^Đang tải Job (\d+)\/(\d+) \(#(\d+)\)( \(từ cache\))?\.\.\.$/, (_, a, b, id, cached) => `Loading Job ${a}/${b} (#${id})${cached ? ' (cached)' : ''}...`],
  [/^Lọc theo vùng Frame \(Giới hạn: (.+) - (.+)\)$/, (_, a, b) => `Filter by frame range (limits: ${a}–${b})`],
  [/^Danh sách trùng lặp \((\d+)\)$/, (_, n) => `Duplicate list (${n})`],
  [/^Lọc từ (\d+)$/, (_, n) => `Filtered from ${n}`],
  [/^Xóa box đã chọn \((\d+)\)$/, (_, n) => `Delete selected boxes (${n})`],
  [/^(\d+) box trùng$/, (_, n) => `${n} duplicate ${n === '1' ? 'box' : 'boxes'}`],
  [/^Trang (\d+) \/ (\d+)$/, (_, a, b) => `Page ${a} / ${b}`],
  [/^Preview: Frame (.+)$/, (_, f) => `Preview: Frame ${f}`],
  [/^Preview Frame (.+)$/, (_, f) => `Preview Frame ${f}`],
  [/^Kích thước: (.+) × (.+) px$/, (_, w, h) => `Resolution: ${w} × ${h} px`],
  [/^Đã xóa (\d+) Shape trên CVAT\. Bản sao đã lưu tại (.+?)( \(nhóm đang xem\))?\.$/, (_, n, p, grp) =>
    `Deleted ${n} ${n === '1' ? 'Shape' : 'Shapes'} in CVAT. Backup saved at ${p}${grp ? ' (current group)' : ''}.`],
  [/^Đã xóa (\d+) Shape trên CVAT nhưng chưa cập nhật được giao diện: (.+)\. Hãy bấm Tải lại Job\.$/, (_, n, err) =>
    `Deleted ${n} ${n === '1' ? 'Shape' : 'Shapes'} in CVAT, but failed to refresh UI: ${translate(err, 'en')}. Click Refresh Job.`],
  [/^Đã xóa Mask #(\d+) \((.+)\) trên CVAT\. Bản sao đã lưu tại (.+)\.$/, (_, id, lbl, p) =>
    `Deleted Mask #${id} (${lbl}) in CVAT. Backup saved at ${p}.`],
  [/^Dữ liệu Shape #(\d+) đã thay đổi trên CVAT\. Hãy tải lại trước khi xóa\.$/, (_, id) =>
    `Shape #${id} changed on CVAT. Reload before deleting.`],
  [/^CVAT chỉ tạo được (\d+)\/(\d+) box\. Hãy tải lại để kiểm tra\.$/, (_, a, b) =>
    `CVAT created only ${a}/${b} boxes. Reload to verify.`],
  [/^CVAT chỉ cập nhật được (\d+)\/(\d+) box\. Hãy tải lại để kiểm tra\.$/, (_, a, b) =>
    `CVAT updated only ${a}/${b} boxes. Reload to verify.`],
  [/^Frame "(.+)" không có Frame ID CVAT hợp lệ\.$/, (_, name) => `Frame "${name}" does not have a valid CVAT Frame ID.`],
  [/^File XML không hợp lệ hoặc bị lỗi cú pháp: ([\s\S]+)$/, (_, err) => `Invalid XML file or syntax error: ${err}`],
  [/^Không thể đọc tệp ZIP \(Lỗi: ([\s\S]+)\)\.\s*💡 Mẹo: Tệp tin ZIP có thể bị hỏng\.$/, (_, err) =>
    `Unable to read ZIP archive (Error: ${err}).\n💡 Tip: The ZIP file may be corrupted.`],
  [/^Không xác thực được quyền đọc CVAT \((\d+)\)\.$/, (_, code) => `Unable to verify CVAT read permission (${code}).`],
  [/^Không tải được ảnh CVAT \((\d+)\)\.$/, (_, code) => `Unable to load CVAT image (${code}).`],
  [/^Không kiểm tra được cập nhật \(HTTP (\d+)\)\.$/, (_, code) => `Unable to check for updates (HTTP ${code}).`],
  [/^Không kiểm tra được cập nhật: (.+)$/, (_, reason) => `Unable to check for updates: ${reason}`],
  [/^Phản hồi GitHub Releases không hợp lệ: (.+)$/, (_, reason) => `Invalid GitHub Releases response: ${reason}`],
  [/^Bạn đang dùng phiên bản mới nhất \((.+)\)\.$/, (_, v) => `You are on the latest version (${v}).`],
  [/^Bạn đang dùng phiên bản mới nhất\.$/, () => 'You are on the latest version.'],
  [/^Đang tải và cài đặt phiên bản (.+), ứng dụng sẽ tự khởi động lại…$/, (_, v) =>
    `Downloading and installing version ${v}, the app will restart automatically…`],
  [/^Không khởi động được trình cập nhật\. Nhật ký: (.+)$/, (_, p) => `Unable to launch updater. Log: ${p}`],
  [/^Đăng nhập Google Drive thất bại: (.+)$/, (_, d) => `Google Drive sign-in failed: ${d}`],
  [/^Không thể làm mới token Google Drive(?:: (.+)| \(HTTP (\d+)\)\.)?$/, (_, d, c) =>
    d ? `Unable to refresh Google Drive token: ${d}` : c ? `Unable to refresh Google Drive token (HTTP ${c}).` : 'Unable to refresh Google Drive token.'],
  [/^Không thể đổi mã xác thực Google(?:: (.+)| \(HTTP (\d+)\)\.)?$/, (_, d, c) =>
    d ? `Unable to exchange Google auth code: ${d}` : c ? `Unable to exchange Google auth code (HTTP ${c}).` : 'Unable to exchange Google auth code.'],
  [/^Không thể kiểm tra file trùng trên Google Drive(?:: (.+)| \(HTTP (\d+)\)\.)?$/, (_, d, c) =>
    d ? `Unable to check existing file on Google Drive: ${d}` : c ? `Unable to check existing file on Google Drive (HTTP ${c}).` : 'Unable to check existing file on Google Drive.'],
  [/^Không thể tải file lên Google Drive(?:: (.+)| \(HTTP (\d+)\)\.)?$/, (_, d, c) =>
    d ? `Unable to upload file to Google Drive: ${d}` : c ? `Unable to upload file to Google Drive (HTTP ${c}).` : 'Unable to upload file to Google Drive.'],
];

function translateDynamic(source: string): string {
  if (english[source]) return english[source];
  for (const [pattern, formatter] of DYNAMIC_PATTERN_RULES) {
    const match = source.match(pattern);
    if (match) return formatter(...match);
  }
  const historyTooltipMatch = source.match(/^(Hoàn tác|Làm lại): (.+) \((Ctrl\+[ZY])\)$/);
  if (historyTooltipMatch) {
    const verb = historyTooltipMatch[1] === 'Hoàn tác' ? 'Undo' : 'Redo';
    return `${verb}: ${translateHistoryActionLabel(historyTooltipMatch[2])} (${historyTooltipMatch[3]})`;
  }
  const historyNoticeMatch = source.match(/^Đã (hoàn tác|làm lại): (.+)\.$/);
  if (historyNoticeMatch) {
    const verb = historyNoticeMatch[1] === 'hoàn tác' ? 'Undid' : 'Redid';
    return `${verb}: ${translateHistoryActionLabel(historyNoticeMatch[2])}.`;
  }
  const createdBoxMatch = source.match(/^Đã tạo box "(.+)" trên Frame (.+)\.$/);
  if (createdBoxMatch) return `Created "${createdBoxMatch[1]}" box on Frame ${createdBoxMatch[2]}.`;
  const deletedBoxMatch = source.match(/^Đã xóa "(.+)" trên Frame (.+)\.$/);
  if (deletedBoxMatch) return `Deleted "${deletedBoxMatch[1]}" on Frame ${deletedBoxMatch[2]}.`;
  const pasteTitleMatch = source.match(/^Dán "(.+)" vào ảnh đang xem \(Ctrl\+V\)$/);
  if (pasteTitleMatch) return `Paste "${pasteTitleMatch[1]}" into current image (Ctrl+V)`;
  const pasteBtnMatch = source.match(/^Dán "(.+)"$/);
  if (pasteBtnMatch) return `Paste "${pasteBtnMatch[1]}"`;
  const rememberedMatch = source.match(/^Đã ghi nhớ "(.+)"\. Chuyển tới ảnh cần dán rồi bấm "Dán box"\.$/);
  if (rememberedMatch) return `Remembered "${rememberedMatch[1]}". Go to target frame and press Paste.`;
  const pastedMatch = source.match(/^Đã dán "(.+)" vào Frame (.+)\.$/);
  if (pastedMatch) return `Pasted "${pastedMatch[1]}" into Frame ${pastedMatch[2]}.`;
  const copiedSkipMatch = source.match(/^Đã copy "(.+)" sang (\d+) frame \(bỏ qua (\d+) frame đã có\)\.$/);
  if (copiedSkipMatch) return `Copied "${copiedSkipMatch[1]}" to ${copiedSkipMatch[2]} frames (skipped ${copiedSkipMatch[3]} existing).`;
  const copiedMatch = source.match(/^Đã copy "(.+)" sang (\d+) frame kế tiếp\.$/);
  if (copiedMatch) return `Copied "${copiedMatch[1]}" to next ${copiedMatch[2]} frames.`;
  const labelMissingMatch = source.match(/^Không tìm thấy Label ID cho nhãn "(.+)"\.$/);
  if (labelMissingMatch) return `Label ID not found for "${labelMissingMatch[1]}".`;

  const translated = SORTED_ENGLISH_ENTRIES
    .reduce((value, [vietnamese, valueInEnglish]) => value.replaceAll(vietnamese, valueInEnglish), source);
  return translated
    .replace(/^Start: /, 'Start: ')
    .replace(/^End: /, 'End: ')
    .replace(/^(\d+(?:\.\d+)?) px \(Trùng khớp 100%\)$/, '$1 px (100% match)')
    .replace(/^(\d+)% trùng nhau$/, '$1% overlap')
    .replace(/^Tải lại (Job|Task)$/, 'Refresh $1')
    .replace(/^Đóng (Job|Task)$/, 'Close $1')
    .replace(/^Chọn nhóm Frame (.+)$/, 'Select Frame $1 group')
    .replace(/^Box ([A-Z]): bỏ đánh dấu xóa$/, 'Box $1: keep')
    .replace(/^Box ([A-Z]): đánh dấu xóa$/, 'Box $1: mark for deletion')
    .replace(/^Không thể xóa hết box trong nhóm Frame (.+)\.$/, 'Cannot delete every box in Frame $1 group.')
    .replace(/^Nhóm Frame (.+) có Track; tính năng xóa Track chưa được hỗ trợ\.$/, 'Frame $1 group contains a Track; Track deletion is not supported.')
    .replace(/^Không thể tải ảnh Frame (.+) từ CVAT \((.+)\)\.$/, 'Unable to load Frame $1 image from CVAT ($2).')
    .replace(/^CVAT trả về lỗi (\d+)\.$/, 'CVAT returned error $1.')
    .replace(/^CVAT trả về lỗi (\d+): (.+)$/, 'CVAT returned error $1: $2')
    .replace(/^Đã tải annotation của (.+) từ CVAT\.$/, 'Loaded annotations for $1 from CVAT.')
    .replace(/^Lỗi khi phân tích XML: (.+)$/, 'XML parsing error: $1')
    .replace(/^Lỗi khi tải file XML\.?(.*)$/, 'XML loading error.$1')
    .replace(/^Lỗi khi tạo file XML đã làm sạch: (.+)$/, 'Error creating cleaned XML: $1')
    .replace(/^Lỗi khi xuất báo cáo CSV: (.+)$/, 'CSV export error: $1')
    .replace(/^Đã tạo và tải xuống file XML đã làm sạch \(đã xóa (\d+) box trùng lặp\)!$/, 'The cleaned XML was created and downloaded ($1 duplicate boxes removed).')
    .replace(/^Đã xác minh xóa (\d+) Shape trên CVAT\. Bản sao đã lưu tại (.+)$/, 'Verified deletion of $1 Shapes in CVAT. Backup saved at $2')
    .replace(/^Đã xác minh xóa (\d+) Shape trên CVAT nhưng chưa tải lại được giao diện: (.+)\. Hãy bấm Tải lại Job\.$/, 'Verified deletion of $1 Shapes in CVAT, but the interface could not be reloaded: $2. Select Refresh Job.')
    .replace(/^1\. Lọc theo vùng Frame \(Giới hạn: (.+) - (.+)\)$/, '1. Filter by frame range (limits: $1–$2)')
    .replace(/^Sẽ xóa (\d+) Shape\.$/, 'Will delete $1 Shapes.')
    .replace(/^Tiếp tục\?$/, 'Continue?')
    .replace(/^API báo lỗi nhưng GET sau đó chưa xác nhận đầy đủ: (.+)$/, 'The API reported an error and the following GET did not fully verify it: $1')
    .replace(/^chưa xóa: (.+)$/, 'not deleted: $1')
    .replace(/^box giữ đã mất: (.+)$/, 'kept boxes missing: $1')
    .replace(/^box giữ đã thay đổi$/, 'kept boxes changed')
    .replace(/^Dữ liệu Shape #(\d+) đã thay đổi trên CVAT\. Hãy tải lại Job trước khi xóa\.$/, 'Shape #$1 changed in CVAT. Reload the Job before deleting.')
    .replace(/^Không thể xác minh thao tác xóa \((.+)\)\. Hãy tải lại Job; không tự gửi lại lệnh\.$/, 'Unable to verify the deletion ($1). Reload the Job; the request was not retried.');
}

function translateVietnamese(source: string): string {
  if (vietnamese[source]) return vietnamese[source];
  const excludeMatch = source.match(/^Exclude: (\d+)$/);
  if (excludeMatch) return `Loại trừ: ${excludeMatch[1]}`;
  const removeMatch = source.match(/^Remove (.+)$/);
  if (removeMatch) return `Xóa ${removeMatch[1]}`;
  return source;
}

export function translate(source: string, locale: Locale): string {
  const cache = translateCaches[locale];
  const cached = cache.get(source);
  if (cached !== undefined) return cached;
  const result = locale === 'en' ? translateDynamic(source) : translateVietnamese(source);
  if (cache.size >= TRANSLATE_CACHE_MAX_SIZE) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(source, result);
  return result;
}

interface LocaleContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: (source: string) => string;
}

const LocaleContext = createContext<LocaleContextValue | null>(null);

export function LocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => {
    try { return localStorage.getItem(STORAGE_KEY) === 'vi' ? 'vi' : 'en'; } catch { return 'en'; }
  });
  const textSources = useRef(new WeakMap<Text, string>());
  const attrSources = useRef(new WeakMap<Element, Map<string, string>>());
  const prevLocaleRef = useRef<Locale>(locale);
  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    try { localStorage.setItem(STORAGE_KEY, next); } catch { }
  }, []);
  const translateTextNode = useCallback((
    node: Text,
    targetLocale: Locale,
    prevLocale: Locale,
    reconcileReactUpdates: boolean,
  ) => {
    const previous = textSources.current.get(node);
    const current = node.nodeValue ?? '';
    const reactUpdatedOnLocaleSwitch =
      !reconcileReactUpdates &&
      previous !== undefined &&
      current !== translate(previous, prevLocale) &&
      current !== previous;
    const original =
      reactUpdatedOnLocaleSwitch ||
      (reconcileReactUpdates && previous !== undefined && current !== translate(previous, targetLocale))
        ? current
        : (previous ?? current);
    textSources.current.set(node, original);
    const value = translate(original, targetLocale);
    if (node.nodeValue !== value) node.nodeValue = value;
  }, []);

  const translateElementAttrs = useCallback((
    element: Element,
    targetLocale: Locale,
    prevLocale: Locale,
    reconcileReactUpdates: boolean,
    attrNames: readonly string[] = TRANSLATABLE_ATTRS,
  ) => {
    let saved = attrSources.current.get(element);
    for (const name of attrNames) {
      if (!element.hasAttribute(name)) {
        saved?.delete(name);
        continue;
      }
      if (!saved) {
        saved = new Map<string, string>();
        attrSources.current.set(element, saved);
      }
      const current = element.getAttribute(name) ?? '';
      const previous = saved.get(name);
      const reactUpdatedOnLocaleSwitch =
        !reconcileReactUpdates &&
        previous !== undefined &&
        current !== translate(previous, prevLocale) &&
        current !== previous;
      const original =
        reactUpdatedOnLocaleSwitch ||
        (reconcileReactUpdates && previous !== undefined && current !== translate(previous, targetLocale))
          ? current
          : (previous ?? current);
      saved.set(name, original);
      const value = translate(original, targetLocale);
      if (element.getAttribute(name) !== value) element.setAttribute(name, value);
    }
  }, []);

  const translateSubtree = useCallback((
    container: Element,
    targetLocale: Locale,
    prevLocale: Locale,
    reconcileReactUpdates: boolean,
  ) => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      translateTextNode(node, targetLocale, prevLocale, reconcileReactUpdates);
    }
    translateElementAttrs(container, targetLocale, prevLocale, reconcileReactUpdates);
    container.querySelectorAll(TRANSLATABLE_ATTR_SELECTOR).forEach((element) => {
      translateElementAttrs(element, targetLocale, prevLocale, reconcileReactUpdates);
    });
  }, [translateElementAttrs, translateTextNode]);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = locale === 'en' ? 'CVAT Tools' : 'Công cụ CVAT';
    const root = document.getElementById('root');
    if (!root) return;
    const prevLocale = prevLocaleRef.current;
    translateSubtree(root, locale, prevLocale, false);
    prevLocaleRef.current = locale;

    const observer = new MutationObserver((records) => {
      try {
        const currentPrevLocale = prevLocaleRef.current;
        for (const record of records) {
          if (record.type === 'characterData') {
            if (record.target.nodeType === Node.TEXT_NODE && record.target.isConnected) {
              translateTextNode(record.target as Text, locale, currentPrevLocale, true);
            }
          } else if (record.type === 'attributes') {
            if (record.target instanceof Element && record.attributeName && record.target.isConnected) {
              translateElementAttrs(record.target, locale, currentPrevLocale, true, [record.attributeName]);
            }
          } else if (record.type === 'childList') {
            for (const added of record.addedNodes) {
              if (!added.isConnected) continue;
              if (added.nodeType === Node.TEXT_NODE) {
                translateTextNode(added as Text, locale, currentPrevLocale, true);
              } else if (added instanceof Element) {
                translateSubtree(added, locale, currentPrevLocale, true);
              }
            }
          }
        }
      } finally {
        observer.takeRecords();
      }
    });
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...TRANSLATABLE_ATTRS],
    });
    return () => observer.disconnect();
  }, [locale, translateElementAttrs, translateSubtree, translateTextNode]);
  const value = useMemo(() => ({ locale, setLocale, t: (source: string) => translate(source, locale) }), [locale, setLocale]);
  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

export function useLocale() {
  const context = useContext(LocaleContext);
  if (!context) throw new Error('useLocale must be used inside LocaleProvider');
  return context;
}

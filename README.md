# CVAT Box Counter & Duplicate Inspector

Ứng dụng web dùng để đọc annotation CVAT, thống kê bounding box và phát hiện các box trùng lặp theo tọa độ hoặc IoU.

## Cách lấy PAT trên CVAT

**[▶ Xem video Full HD có nhạc (50 giây)][pat-video]** · Bản hướng dẫn bên dưới tự phát không tiếng.

[![Hướng dẫn tạo mã truy cập cá nhân (PAT) trên CVAT, chọn thời hạn, cấp quyền và sao chép mã](video/Huong-dan-lay-PAT-CVAT-v3.webp)][pat-video]

- [00:18 · Xóa ngày hết hạn][pat-date] — Bấm dấu **×** trong ô **Expiration Date** để PAT không hết hạn.
- [00:30 · Sao chép PAT][pat-copy] — Bấm **Copy**. Nếu cửa sổ nhỏ hiện ra với mã đã được chọn, nhấn **Ctrl + C** rồi bấm **OK**.

[pat-video]: https://cdn.jsdelivr.net/gh/NDCLI/box@affa67e16b81490b9ef115c44efac50ebfea0479/video/Huong-dan-lay-PAT-CVAT-v3.mp4
[pat-date]: https://cdn.jsdelivr.net/gh/NDCLI/box@affa67e16b81490b9ef115c44efac50ebfea0479/video/Huong-dan-lay-PAT-CVAT-v3.mp4#t=18
[pat-copy]: https://cdn.jsdelivr.net/gh/NDCLI/box@affa67e16b81490b9ef115c44efac50ebfea0479/video/Huong-dan-lay-PAT-CVAT-v3.mp4#t=30

## Chạy trên máy local

Yêu cầu: Node.js.

```bash
npm install
npm run dev
```

Ứng dụng mặc định chạy tại `http://localhost:3000`.

## Chạy ứng dụng Windows

Từ bản 1.1.0, Trang chính chọn một nguồn CVAT/XML/ZIP dùng chung. Sau khi mở dữ liệu, ba tab Box & Trùng lặp, ANPR biển số và ImageView cùng dùng phiên đó. Thanh tải lại/đóng nguồn nằm chung phía trên. Xem [hướng dẫn ImageView](docs/IMAGEVIEW_IMPLEMENTATION.md).

Để sử dụng ngay, tải bản Portable Windows x64 (`.exe` hoặc `.zip`) từ [GitHub Releases](https://github.com/NDCLI/box/releases). Các tệp `.sha256` đi kèm dùng để kiểm tra tính toàn vẹn của bản tải về.

Để phát triển trên Windows x64, cần Node.js, Rust và môi trường build Tauri cho Windows. GitHub Actions đang dùng Node.js 22 và Rust stable.

```powershell
npm ci
npm run tauri:dev
```

### Đóng gói bản Portable

Để tạo bản Portable từ mã nguồn:

```powershell
npm ci
npm run tauri:release
```

Lệnh trên build ứng dụng Tauri và xuất `CVAT-Tools-<version>-portable-win-x64.exe` cùng tệp checksum `.sha256` vào thư mục `release/`. Nếu chỉ cần build ứng dụng, dùng `npm run tauri:build`; nếu chỉ cần build renderer, dùng `npm run desktop:build`.

Bản phát hành hiện chưa được ký mã nên Windows SmartScreen có thể hiển thị cảnh báo. Các script hiện tại không cung cấp lệnh đóng gói Microsoft Store (MSIX/MSIXUPLOAD).

### Cập nhật bản Portable

Bản Portable đầy đủ có thể kèm PAT mặc định. Khi chạy lần đầu, ứng dụng lưu PAT bằng Windows Data Protection API (DPAPI) trong thư mục dữ liệu người dùng. Các bản vá Portable phát hành trên GitHub không chứa PAT; updater kiểm tra GitHub Releases, xác minh SHA-256, rồi thay file Portable và khởi động lại ứng dụng. Mỗi máy cần cài bản đầy đủ có updater một lần; sau đó có thể cập nhật bằng các bản vá.

Để phát hành một bản vá, cập nhật phiên bản trong `package.json`, `package-lock.json` và `src-tauri/tauri.conf.json`, commit/push mã nguồn, rồi đẩy tag tương ứng. GitHub Actions sẽ kiểm tra mã nguồn, build Portable không PAT và tạo GitHub Release chứa EXE, ZIP và checksum tương ứng.

Đối với bản nội bộ, có thể đóng gói PAT mặc định bằng biến môi trường `CVAT_DEFAULT_PAT`. PAT có thể nằm trong file thực thi, vì vậy chỉ dùng token read-only có thể thu hồi, không phân phối công khai:

```powershell
$env:CVAT_DEFAULT_PAT = 'PAT-CVAT-CUA-BAN'
npm run tauri:release
Remove-Item Env:CVAT_DEFAULT_PAT
```

Không đưa `token.txt`, `access_tokens.csv`, PAT thật hoặc bản Portable có PAT lên repo công khai.

### Ghi chú bản phát hành v1.3.2

- Ẩn các nhóm box trùng đã duyệt trước khi phân trang, để các nhóm chưa duyệt tự dồn lên và không để lại khoảng trống.
- Tự điều chỉnh số trang khi số nhóm chưa duyệt giảm.
- Hiển thị nhãn `Trang` hoặc `Page` theo ngôn ngữ giao diện.

[Tải v1.3.2 cho Windows x64](https://github.com/NDCLI/box/releases/tag/v1.3.2).

## Bản CVAT Image View riêng

Bản Image View riêng khởi động trực tiếp vào ImageView, chỉ hiển thị mục ImageView trong thanh điều hướng và dùng giao diện hiện tại. Bản này có mã ứng dụng và thư mục dữ liệu riêng nên có thể cài cạnh CVAT Tools. Tạo gói Windows bằng `npm run tauri:imageview:build`.

## Đọc trực tiếp từ CVAT

Ngoài XML/ZIP, màn hình mở file có thể kết nối trực tiếp tới CVAT bằng Task ID. Khi deploy trên Vercel, đặt `CVAT_BASE_URL` và `CVAT_PAT` trong Project Settings; hai biến này không dùng tiền tố `VITE_`, chỉ được Vercel Function đọc và không đi xuống trình duyệt. Proxy chỉ cho phép đọc Task, annotation và ảnh Frame.

Chế độ `Dán PAT tạm thời` vẫn dành cho chạy local/Desktop; token chỉ giữ trong bộ nhớ phiên. Kết nối trực tiếp cần CVAT cho phép CORS từ địa chỉ chạy ứng dụng.

## Kiểm tra mã nguồn

```bash
npm run lint
npm test
npm run build
npm run desktop:build
```

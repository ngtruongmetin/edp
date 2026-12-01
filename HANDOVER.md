# Đổi phân công cờ đỏ giữa tuần

Nhánh triển khai: `feat/duty-schedule-handover`, tạo từ `main`. Merge mã vào `main` không tự triển khai lên hệ thống đang dùng.

## Hành vi

- Trong Quản lý lịch trực, chỉnh các phân công rồi lưu. Với tuần đang diễn ra, thay đổi có hiệu lực từ ngày kế tiếp; tuần chưa bắt đầu áp dụng từ ngày đầu tuần.
- Có thể đổi nhiều cặp và đổi nhiều lần. Lịch sử lưu người thực hiện, thời điểm, ngày hiệu lực và phân công trước/sau. Lần lưu cuối cùng cho cùng ngày hiệu lực được áp dụng.
- Phiếu đã có giữ nguyên lớp cờ đỏ thực tế ghi nhận. Lớp nhận bàn giao xem được lịch sử, nhật ký chỉnh sửa và minh chứng của lớp được trực trong tuần; phiếu lớp khác ghi là chỉ đọc. Lớp ghi phiếu vẫn xem/sửa phiếu của mình theo quy tắc khóa tuần hiện hành.
- Từ chối phân công trùng, tự trực, dữ liệu lỗi, tuần đã khóa, bản lịch đã cũ khi UI gửi `expected_assignments`, hoặc ngày hiệu lực đã có phiếu. Không cho xóa tuần/lớp làm mất lịch sử bàn giao.

## Chạy và test FE

Mở thư mục `C:\Users\DDEVT\Desktop\edp-duty-handover`. Worktree không có `.env` của dự án gốc; tạo cấu hình môi trường thử nghiệm riêng trước khi chạy Docker. Docker Compose hiện dùng các tên container cố định `edp-*`, nên không chạy đồng thời hai worktree bằng cùng cấu hình Compose.

Sau khi chuẩn bị môi trường: `docker compose up -d --build`.

Backend khởi động chạy schema idempotent: thêm bảng lịch sử và hàm tra lịch theo ngày, giữ nguyên lịch cũ làm dữ liệu nền. Không xóa phiếu hay chuyển người ghi. Cần cập nhật cả backend và frontend cùng phiên bản.

Test FE: đăng nhập admin, chọn tuần đang diễn ra, đổi A trực B sang C trực B (giải phóng phân công B ở A trước nếu cần), lưu và xem lịch sử/ngày hiệu lực. Trước ngày hiệu lực A vẫn trực B; từ ngày hiệu lực C trực B. C xem phiếu cũ có nhãn A và chỉ đọc; A vẫn xem được phiếu do A ghi.

## Kiểm chứng API

- `node backend/scripts/qa-schedule-handover.js`: chạy trên PostgreSQL thử nghiệm riêng với `DB_NAME` chứa `test` và `QA_BASE_URL` trỏ đúng backend của database đó. Bao gồm đổi lịch, xung đột, danh tính phiếu, quyền sở hữu, ảnh minh chứng thực, AI context, GVCN/BCS, schema chạy lại và lịch rỗng.
- Backend `npm run test:online`: tạo/sửa/xóa vi phạm, ký phiếu, nhật ký.
- Frontend `npm run build`; `git diff --check`.

Các kiểm thử trên đã đạt ở môi trường riêng. FE do người dùng nghiệm thu. Ngoại tuyến tạm ngoài phạm vi nghiệm thu theo yêu cầu; các thay đổi hỗ trợ ngoại tuyến đi kèm chưa được coi là đã nghiệm thu toàn bộ.

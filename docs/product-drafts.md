# Bản nháp từ ảnh sản phẩm

Trong **Lấy deal → Sản phẩm** (hoặc link trực tiếp `?page=deals`), nhập link rồi bấm **Lấy deal**. Trang `get-deal-test.html` vẫn hoạt động và dùng chung giao diện, mã xử lý với tab mới. Chọn 1–30 ảnh, kiểm tra tên sản phẩm, nhập nội dung và giá bán shop nếu có. Bấm **Lưu bản nháp**, hoặc **Đăng bài** để lưu rồi mở popup chọn kênh.

Server tải ảnh từ URL HTTPS công khai của các website/CDN vào kho ảnh Xeko, không cần bổ sung danh sách tên miền khi có website mới. Tất cả ảnh được chọn được lưu kèm nội dung đã nhập trong **Kho content**; bước lưu không gọi AI viết lại. Giá đọc từ web chỉ là giá tham khảo. Thao tác lưu nháp không tạo lịch hay gọi hàng đợi đăng bài.

Lưu nháp và nút Đăng bài hỗ trợ URL ảnh HTTPS công khai (JPEG, PNG, WebP); chặn thông tin đăng nhập trong URL, cổng riêng, IP nội bộ/dành riêng và tên miền trỏ về các IP này. DNS được kiểm tra ngay khi kết nối; không theo redirect. Giới hạn 12 MB/ảnh. Nếu CDN chặn tải từ server, chưa lưu bản nháp. Nếu mất kết nối khi lưu, kiểm tra Kho content trước khi thử lại để tránh trùng bài. Chưa có cơ chế duyệt nhiều cấp; việc duyệt là người dùng kiểm tra và chọn đăng/lên lịch trong Xeko.

Kiểm thử không gọi AI/CDN thật:

```
node --test server/test-product-draft.js server/test-product-images.js server/test-product-images-dom.js
```

Cần thử trên môi trường triển khai để xác nhận kết nối CDN, Gemini và ảnh được dùng lại khi mở bài trong Kho content.

Sau khi **Lưu bản nháp**, hiện “Mở bản nháp” và “Chuyển sang trang đăng bài”. **Đăng bài** mở ngay popup chọn nơi đăng, không hiện hai thao tác phụ này; nếu popup không mở được, hiện lại các thao tác với bản đã lưu để tiếp tục mà không tạo lại. Nút “Mở bản nháp” mở `?page=drafts&draft=<id>` và hiển thị trình sửa đúng bài sau khi tải danh sách. Trong Kho content, chọn tab “Bản nháp / Bài mẫu” để xem lại bài đã lưu; chọn tab “Kho content” để trở về lịch sử đăng bài. Hai tab Kho content và Bản nháp / Bài mẫu nằm dưới tiêu đề, phía trên bộ lọc và không hiển thị ở Dashboard. Lấy deal là mục riêng trên menu, gồm tab Sản phẩm và Lịch sử lấy deal. Chuyển tab giữ nguyên dữ liệu sản phẩm đang nhập. Chức năng Bài viết Facebook tạm ẩn. Kho content mặc định vẫn hiển thị lịch sử đăng bài.

## Lấy theo category (bản thử Macy’s)

Vào **Lấy deal → Theo category**, dán link category HTTPS thuộc `www.macys.com/shop/` rồi bấm **Lấy danh sách**. Giao diện hiển thị thumbnail, tên, giá đọc được từ thẻ sản phẩm; chưa đọc được giá sẽ báo rõ. Cài đặt proxy/trình duyệt dùng chung với tab Theo sản phẩm.

Mỗi lượt cuộn có giới hạn và trả tối đa 120 sản phẩm tìm được, không đảm bảo quét hết danh mục. **Tải trang tiếp** chỉ xuất hiện khi tìm thấy link phân trang; kết quả nối thêm và bỏ trùng ID. Nếu trang chỉ dùng nút JavaScript/infinite scroll, có thể cần dán link trang khác. Đổi tab giữ nguyên kết quả và ảnh đã chọn. **Lấy deal** trên thẻ chuyển sang luồng sản phẩm hiện có và bắt đầu lấy chi tiết.

**Tải ảnh đã chọn** tải thumbnail (không phải bộ ảnh lớn của sản phẩm). Trình duyệt có thể hỏi cho phép tải nhiều file; nếu CDN/CORS chặn, mở thumbnail rồi lưu thủ công. Access Denied được hiển thị để người dùng thử lại sau, không tự lặp tải liên tục.

Kiểm thử bằng dữ liệu giả, không truy cập Macy’s hay dịch vụ đang chạy:

```
node --test server/test-category-deal.js server/test-product-deal-ui.js server/test-deal-history-log.js
```

Cần thử link category thật sau triển khai để xác nhận markup Macy’s, ảnh và phân trang hiện tại.

## Lấy và đăng bài

Chọn link, màu, profile và nơi đăng rồi bấm Lấy và đăng bài. Tự tải toàn bộ ảnh tìm được (1–30 ảnh), AI viết caption theo tên sản phẩm và tối đa 5 ảnh mẫu, rồi gửi tới các nơi đã chọn. Không tự cắt ảnh khi quá giới hạn. Thiếu ảnh hoặc AI lỗi thì chưa đăng. Giữ trang mở đến khi gửi xong.

Theo dõi kết quả thật tại Dashboard / Kho content. Mất kết nối khi gửi: dừng các nơi còn lại, không tự gửi lại. Kiểm tra bài thực tế trước khi tải lại trang để gửi lại. Nhập link khác để bắt đầu lượt mới. Bộ quét không bảo đảm tìm đủ ảnh trên mọi website. Caption giữ ở ô nội dung; không tự lưu nháp.

Kiểm thử: node --test server/test-deal-quick-post.js server/test-product-deal-ui.js

Đăng nhanh nhận diện danh mục trước khi gửi bài. Với link danh mục Macy’s (kể cả chỉ tìm được một sản phẩm), dùng thumbnail của các sản phẩm có giá đọc được, bỏ trùng ảnh và bỏ qua lựa chọn màu. AI nhận riêng tên danh mục và website để viết bài tổng quan. Link `/shop/product/` Macy’s vẫn dùng bộ quét sản phẩm và lựa chọn màu. Các website khác dùng kết quả quét danh mục (ít nhất hai sản phẩm) để phân loại; lỗi quét sẽ dừng để người dùng kiểm tra, không tự coi lỗi mạng là link sản phẩm.

Mỗi lượt danh mục chỉ dùng kết quả lần quét hiện tại, chưa tự lấy trang tiếp. Nếu quá 30 ảnh, hãy dùng “Lấy deal” để chọn ảnh thủ công; đăng nhanh không tự cắt bớt. Lỗi tải ảnh hoặc AI sẽ dừng trước khi gửi tới bất kỳ kênh nào. Kiểm thử bằng mock, chưa xác nhận CDN/AI hoặc đăng thật.

## Lịch sử lấy deal

Trong trang Lấy deal, tab **Lịch sử lấy deal** gộp cả tab Đang chạy trước đây. Bộ lọc Tất cả / Đang xử lý / Hoàn tất / Có lỗi áp dụng trước phân trang (20 lượt/trang). Job đang xử lý được xếp trước; bảng tự cập nhật khi mở tab. Lấy deal xong chưa đồng nghĩa với Đã đăng. Mở Chi tiết để xem sản phẩm, giá, ảnh, log và thời gian đăng. Bảng có đủ cột giá như màn Lấy deal (Giá sale, % Sale off, Giá gốc, Brand, Loại khách, Tỷ giá, Giá VNĐ); tỷ giá được lưu theo lượt; lượt cũ chưa lưu thì hiện “—”.

Lịch sử category của job Đăng nhanh mới được liên kết bằng `log.quickPostJobId`, chỉ hiển thị một dòng cùng job. Không đoán liên kết theo URL/thời gian cho lịch sử cũ vì cùng URL có thể được quét nhiều lần. Các lượt lấy deal thông thường xuất hiện khi quét hoàn tất; job Đăng nhanh xuất hiện ngay khi bắt đầu. Trang thử `get-deal-test.html` vẫn dùng lịch sử cũ.

Kiểm thử: `node --test server/test-deal-activity.js server/test-deal-history-log.js server/test-deal-quick-post.js server/test-quick-post-scan-job.js server/test-product-deal-ui.js server/test-category-deal.js`.

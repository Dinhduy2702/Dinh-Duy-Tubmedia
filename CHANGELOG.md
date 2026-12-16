# Tubmedia 1.8.3

- Chia CPU thông minh và kìm trần cứng ở tầng nhân Windows khi ghép nhiều video cùng lúc để máy vẫn mượt khi xem YouTube, edit CapCut hoặc chạy máy ảo/giả lập:
  - Bổ sung nhóm giới hạn CPU cứng riêng ở tầng hệ điều hành Windows (`JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP`) cho toàn bộ tiến trình FFmpeg ghép, chuẩn hóa và cắt đoạn (tách biệt hoàn toàn với nhóm mã hóa nền CapCut).
  - Chế độ mặc định **Tự động nhường máy** tự đo tải của các ứng dụng bạn đang sử dụng và co giãn trần CPU của bước ghép (tối đa 60% khi máy rảnh, tự hạ xuống 20–40% khi bạn đang xem YouTube, edit CapCut hoặc chạy Virtual) để máy không bao giờ bị kéo lên 100% CPU gây giật.
  - Khi chạy ghép từ 2 video trở lên cùng lúc, ứng dụng tự giới hạn mỗi quy trình chỉ chạy 1 bước chuẩn hóa/đóng gói mỗi lúc và chia đều số luồng FFmpeg trong ngân sách an toàn để chống nghẽn CPU và ổ đĩa.
  - Thêm mục **Giới hạn CPU khi ghép video** ngay trong **Cài đặt** (*Tự động nhường máy* / *Siêu nhẹ 30%* / *Cân bằng 50%* / *Nhanh 70%* / *Không giới hạn*) có hiệu lực tức thì ngay cả khi video đang ghép.

# Tubmedia 1.8.2

- Tải video Google Drive riêng tư ổn định bằng khóa Tài khoản dịch vụ (Service Account JSON) và báo lỗi đúng nguyên nhân:
  - Thêm mục **Google Drive (tải tệp riêng tư)** ngay trong **Cài đặt** (chọn tệp `.json` hoặc dán trực tiếp, mã hóa khóa riêng tư bằng bảo mật Windows DPAPI, nút sao chép email chia sẻ, kiểm tra kết nối và xóa khóa).
  - Tự động ưu tiên tải trực tiếp tệp gốc qua **Google Drive API chính chủ** (có nối tiếp khi rớt mạng, không dính màn hình quét virus hay lỗi 403), tự chuyển về cách tải công khai với liên kết của bên thứ ba và dự phòng thử lại kèm Cookies an toàn mà không làm ảnh hưởng hàng đợi YouTube.
  - Phân loại riêng lỗi Google Drive chưa mở chia sẻ công khai (`HTTP 403/401`) kèm hướng dẫn đổi quyền chia sẻ rõ ràng thay vì báo lỗi `.part` gây hiểu nhầm.
- Vá lỗi `EPERM` khi ghép, lọc link hoặc hoàn tác tệp vào thư mục gốc ổ đĩa Windows (ví dụ `E:\`):
  - Kiểm tra thư mục gốc tồn tại trước khi tạo thư mục thành phẩm riêng để không còn bị Windows từ chối quyền ở giây cuối sau khi đã ghép xong video.
- Cải thiện độ ổn định khi tải hàng loạt YouTube & Cookies:
  - Tối ưu ngắt mạch khi cookies hết hạn, phục hồi giới hạn tốc độ, thử trình phát công khai dự phòng + giãn nhịp cho lô lớn.
  - Lưu thay đổi Cookies ngay trong trang **Cài đặt** nay tự tiếp tục các video đang bị chặn cookies giống như khung Quản lý cookies.
  - Thông báo lỗi dây chuyền khi ghép (`DEPENDENCY_FAILED`) nay ghi rõ vị trí và lý do của video nguồn đầu tiên bị lỗi để tra cứu ngay.
- Thêm Cầu nối Thư mục Nhận Lệnh (`TubMedia Bridge`) cho hệ thống điều phối tự động (chỉ kích hoạt khi có thư mục cầu nối, không ảnh hưởng máy edit thường).

# Tubmedia 1.8.1

- Sửa triệt để lỗi tải YouTube trên các máy đã cài bản cũ từ trước:
  - Tự so sánh phiên bản và luôn ưu tiên dùng bản công cụ tải `yt-dlp` **mới hơn** giữa bản đi kèm bộ cài và bản tự cập nhật cũ trong thư mục dữ liệu máy (tránh kẹt ở bản cũ gây lỗi giải mã trình phát mới của YouTube).
  - Bật sẵn chế độ cho công cụ tải tự lấy bộ giải mã YouTube mới nhất cùng bộ chạy JavaScript đi kèm để hạn chế lỗi đứt định dạng khi YouTube đổi trình phát giữa chừng.
  - Nhận diện lỗi YouTube *"The page needs to be reloaded"* vào nhóm chống chặn tự động để hàng đợi tự nghỉ ngắn / thử gắn cookies thay vì dừng với *"Lỗi của ứng dụng"*.
- Báo lỗi công cụ rõ đúng nguyên nhân thực tế và chống báo lỗi oan khi máy đang bận:
  - Nâng mức ưu tiên và tăng thời gian chờ kiểm tra công cụ tải từ 15 giây lên 35 giây để không bị ngắt nhầm khi CPU đang cao.
  - Tách rõ 4 nguyên nhân thật sự khi công cụ gặp sự cố (**CPU quá tải / phản hồi chậm** kèm % CPU và số công việc đang chạy, **bị Windows hoặc phần mềm diệt virus chặn**, **có tệp nhưng chạy lỗi**, hoặc **thật sự thiếu tệp**), kèm các bước xử lý đánh số và nút mở nhanh **Cài đặt** ngay trên từng thẻ Công cụ và ở Hàng đợi.
- Sửa lỗi dính hồ sơ trình duyệt khi đổi Cookies sang Firefox:
  - Tự xóa trắng ô *Hồ sơ trình duyệt* khi đổi trình duyệt trong **Cài đặt** và khung **Cookies** (và tự bỏ qua tên hồ sơ kiểu Chrome/Edge cũ như `Default` nếu cấu hình cũ còn dính lại khi dùng Firefox).
  - Phân loại lỗi không tìm thấy kho cookies của trình duyệt thành thẻ hướng dẫn cụ thể có nút **Mở Cài đặt**, không báo nhầm là *"Lỗi của ứng dụng"*.

# Tubmedia 1.8.0

- Tải YouTube ổn định hơn trên mọi máy, không còn lỗi thiếu bản 1080p–4K và chế độ CapCut linh hoạt hơn:
  - Đóng gói sẵn bộ chạy JavaScript Deno đi kèm công cụ tải để mọi máy (kể cả máy chưa cài thêm gì) đều lấy đủ định dạng chất lượng cao từ YouTube.
  - Chế độ **CapCut trực tiếp 1080p/2K** nay tôn trọng ô *"Cho phép tải chất lượng thấp hơn"* (nguồn chỉ có 720p vẫn tải được kèm cảnh báo vàng trên dòng tác vụ, không phóng to giả) và hỗ trợ đầy đủ video dọc 9:16 lẫn khung siêu rộng 21:9.
  - Khi lỗi *"không có định dạng khớp"*, màn hình báo rõ nguồn chỉ có tối đa bao nhiêu p / FPS hay máy đang bị giới hạn ở mức nào kèm phiên bản công cụ tải.
- Hiển thị lỗi trực quan toàn ứng dụng & tự lưu báo cáo lỗi ứng dụng:
  - Mọi lỗi người dùng tự xử lý được (cài đặt quá chặt, cookie Chrome/Edge mới bị khóa, YouTube chặn tạm 429, ổ đầy, đường dẫn dài...) đều hiện tiêu đề ngắn gọn, các bước làm đánh số và nút mở thẳng đúng trang cần chỉnh.
  - Các lỗi bất thường do ứng dụng sẽ tự lưu báo cáo kỹ thuật vào thư mục chẩn đoán để sửa sau (không đổ cho người dùng, phần chi tiết kỹ thuật thu gọn mặc định).
- Toàn bộ 30 ô nhập số trong trang **Cài đặt** được chuyển sang ô xổ xuống chọn sẵn theo mức chuẩn tiếng Việt (vẫn giữ hiển thị giá trị cũ nếu máy đang lưu trước đó), kèm thanh nhắc chưa lưu và hỏi xác nhận trước khi chuyển trang để không mất thay đổi.
- Khắc phục trọn bộ 50 lỗi từ đợt tổng rà soát 1.7.8 trên cả 3 mảng:
  - **Hệ thống, cập nhật & hàng đợi tải:** sửa nút *"Cập nhật tất cả"* không báo bản mới giả cho aria2; gia cố bộ cài chống ghi đè dở dang và kích hoạt cập nhật vi sai; chống khóa cơ sở dữ liệu; gom đủ việc bận để không tắt nhầm khi đang cắt/lọc/dọn rác; bảo toàn dữ liệu khi khôi phục sao lưu; bỏ qua 1 video bị gỡ vẫn ghép phần hợp lệ; bấm Tiếp tục/Thử lại tự mở khóa và khôi phục tác vụ phụ thuộc; tạm dừng không làm kẹt danh sách khác; dừng đồng bộ các danh sách cùng ổ khi đầy ổ.
  - **Cắt đoạn, chuẩn hóa, ghép & xuất 9:16:** tách bộ đệm chuẩn hóa theo đúng bộ mã hóa và tự đồng bộ CPU khi GPU rơi về CPU để không đứng ghép ở 65%; cắt video không tiếng không báo lỗi; xuất 9:16 vào đúng thư mục thành phẩm kèm kiểm tệp thật và chuyển màu HDR về SDR; bảo vệ tuyệt đối nguồn của danh sách tải độc lập/chỉ xuất timeline khỏi bị dọn nhầm; kẹp đường dẫn tạm ≤ 250 ký tự; chẵn hóa kích thước lẻ và nhận diện video lật/xoay.
  - **Giao diện & lưu nháp:** giữ nháp không mất link khi chuyển trang; nút *"Mở thư mục"* báo đúng khi thư mục chưa tạo; giữ dòng ghi chú khi kéo-thả; hỏi xác nhận khi ẩn danh sách còn dữ liệu; tối ưu tốc độ trang Nhật ký, Việt hóa 100% nhãn và đồng bộ trạng thái Tải nhanh lên thanh trên.

# Tubmedia 1.7.8

- Khắc phục tận gốc lỗi báo *"Các file vẫn chưa tương thích concat: Video extradata..."* ở cuối bước ghép video:
  - Khi ghép danh sách trộn nhiều video từ các phần mềm hoặc thiết bị khác nhau (như trộn video H.264 và H.265, video quay màn hình/điện thoại hệ màu mở rộng, video thiếu nhãn màu gốc, video có tốc độ khung hình biến thiên nhẹ hoặc dùng lại bản chuẩn hóa tạm tạo ở mức luồng CPU khác), bước chuẩn hóa nay tự đồng nhất trọn bộ thông số nhận diện đầu tệp cho cả H.264 lẫn H.265 để nối mượt ngay lượt đầu, không còn bị chặn ở 65% sau khi đã chờ chuẩn hóa xong.
  - Giữ nguyên chất lượng hình ảnh và không gian màu gốc cho cả video thường (SDR) lẫn video dải tương phản cao (HDR), đồng thời vẫn tương thích an toàn với các máy dùng card đồ họa rời (NVIDIA NVENC) cũng như máy chạy bằng CPU.

# Tubmedia 1.7.7

- Máy ít nhân (2–4 luồng) và máy dùng ổ cứng cơ (HDD) chạy nhẹ, êm hơn hẳn khi vừa mở CapCut vừa dùng Tubmedia:
  - Khi tạo bản dựng cho CapCut ở nền trên máy ít nhân, ứng dụng tự điều chỉnh trần CPU linh hoạt theo mức bận thực tế của máy để nhường tài nguyên cho CapCut và các phần mềm bạn đang thao tác, mà vẫn giữ tốc độ xử lý ổn định (không bị chậm quá 2 lần).
  - Khi ghép video, chuẩn hóa, cắt đoạn có sẵn, đổi tỉ lệ khung hình (9:16, 1:1, 16:9) hoặc kiểm tra tệp trên máy ít nhân và ổ cứng cơ, ứng dụng tự giảm về xử lý tuần tự từng bước và giới hạn số luồng hợp lý để máy không bị vọt 100% CPU hay khựng ổ đĩa.
- Nâng cấp bộ xử lý video đi kèm lên bản phát hành ổn định chính thức:
  - Chữa tận gốc lỗi đứng im khi mã hoá âm thanh ở các video có đoạn im lặng cuối — video được xử lý mượt ngay từ lượt đầu mà không cần chờ 5 phút để tự cứu lại như trước, đồng thời giữ nguyên chất lượng hình ảnh và màu sắc (cả video HDR, SDR, cảnh chuyển động nhanh và cảnh tối).
- Thêm nút "🧹 Dọn video nguồn của danh sách này" sau khi ghép xong:
  - Ngay trên khung quy trình đã ghép hoàn tất (và trong trang Dự án), bạn có thể bấm dọn gọn các video nguồn lẻ vào Thùng rác của Windows sau khi xem trước rõ số tệp và dung lượng sẽ giải phóng.
  - Tự động bảo vệ an toàn 100%: không bao giờ đụng tới video thành phẩm vừa ghép, giữ nguyên các tệp bạn tự chép vào từ bên ngoài, giữ nguyên video đang dùng chung với danh sách khác chưa hoàn tất hoặc đang nằm trong bản nháp CapCut, và kiểm tra sức chứa Thùng rác trước khi chuyển (tuyệt đối không tự xoá vĩnh viễn).
  - Trong **Cài đặt → Lưu trữ**, bạn có thể chọn **Luôn hỏi (mặc định)**, **Luôn tự dọn (vào Thùng rác)** hoặc **Luôn giữ**.
- Tự dọn sạch tiến trình ngầm ngay cả khi ứng dụng bị tắt đột ngột:
  - Nếu ứng dụng bị đóng ngang bằng Trình quản lý tác vụ (End Task) hoặc mất điện đột ngột, Windows tự đóng trọn vẹn các tiến trình tải và xử lý video con trong vài giây (không để sót tiến trình chạy ngầm ngốn máy), vẫn giữ nguyên các tệp tải dở (`.part`) để lần mở sau tải tiếp và không ảnh hưởng tới bộ cài đặt nâng cấp ứng dụng.
- Kiểm tra dung lượng ổ trống thông minh hơn và không làm mất công ghép khi ổ đầy giữa chừng:
  - Bỏ mức đòi cứng 15–25 GB ổ trống gây chặn oan trên các laptop ổ nhỏ: Tải nhanh và tải lẻ nay chỉ cần từ 3 GB (hoặc gấp đôi dung lượng video ước tính); Ghép và Cắt tệp có sẵn tính sát theo tổng dung lượng các video nguồn (tối thiểu 5 GB) và báo rõ số GB hiện còn so với số GB cần có; công cụ "Cắt tệp có sẵn" nay cũng kiểm tra ổ trống trước khi chạy.
  - Nếu ổ đĩa chẳng may đầy đúng lúc đang chuẩn hóa, cắt đoạn hoặc ghép danh sách lớn, ứng dụng tự chuyển sang **Tạm dừng** và giữ nguyên toàn bộ các đoạn đã chuẩn hóa xong — bạn chỉ cần dọn bớt ổ đĩa là ứng dụng tự chạy tiếp, không còn bị báo thất bại mất lượt.
- Máy 4–8 GB RAM đang mở kèm CapCut và trình duyệt không còn bị đứng chờ im lặng:
  - Khi chưa có tác vụ nào đang chạy, ứng dụng vẫn cho phép bắt đầu tối thiểu 1 việc miễn máy còn trên mức RAM an toàn tối thiểu (chỉ giữ chờ từ việc song song thứ 2 trở đi); nếu RAM trống xuống quá thấp đến mức có nguy cơ đơ máy, màn hình sẽ hiện thông báo tiếng Việt rõ ràng để bạn biết lý do.
- Mục "Tải nhanh" (1 video) bền bỉ và êm máy ngang với Hàng đợi tải danh sách:
  - Tự giảm số mảnh tải trên ổ cứng cơ (HDD), áp dụng đúng giới hạn tốc độ mạng và Proxy bạn đặt trong Cài đặt, tự thử lại khi tệp tạm bị khoá ngắn, và dùng chung cổng tự chờ khi YouTube/nền tảng tạm giới hạn yêu cầu (HTTP 429).
  - Khi rớt mạng tạm thời hoặc tắt mở lại ứng dụng giữa chừng, Tải nhanh giữ lại phần đã tải dở (`.part`) trong tối đa 7 ngày để bạn bấm Tải lại là nối tiếp ngay thay vì tải lại từ đầu (tự dọn sạch khi tải xong hoặc bấm Huỷ).
- Hoàn thiện chế độ "Chỉ tạo timeline (không ghép video)":
  - Ô "Chỉ tạo timeline" không còn tự nhớ ngầm qua lần mở ứng dụng mới hoặc sau khi bạn xoá quy trình cũ, kèm bảng nhắc nổi bật ngay trên nút bấm chính để tránh chạy nhầm khi bạn muốn xuất video MP4; nếu danh sách có mốc cắt đoạn hoặc tắt tiếng, màn hình ghi chú rõ độ chênh nhỏ có thể có (~0,1–0,5 giây) so với ghép thật.
  - Hiển thị tốc độ kiểm tra và thời gian ước tính còn lại thực tế (không còn đứng ở `--:--`), phát hiện sớm tệp nguồn bị cụt hoặc báo sai thời lượng, dừng ngay các nhánh kiểm tra song song nếu một tệp lỗi sớm, và cảnh báo rõ nếu trong danh sách có video nguồn không có tiếng.
- Nhận diện rõ lỗi video bị chủ kênh chặn theo quốc gia / vùng lãnh thổ (YouTube): báo đúng nguyên nhân bằng tiếng Việt thay vì "lỗi chưa xác định".

Giới hạn đã biết của 1.7.7:
- Trên các máy 6–16 luồng, mức bận CPU khi vừa tải vừa tạo bản dựng CapCut chưa được đo thực tế như cấu hình 2 và 4 luồng.
- Số đo CPU khi vừa tải vừa tạo bản dựng CapCut trên cấu hình 2 và 4 luồng được lấy trên lượt đo 7 phút (9 mẫu lúc đang mã hoá).
- Một số hạng mục hoàn thiện nhỏ (hậu kiểm kênh tiếng 5.1 khi trộn clip không tiếng, giới hạn hàng chờ mã hoá CapCut và tự dò lại ổ đĩa khi lần đầu quá giờ, chia giới hạn băng thông theo tổng luồng tải, làm mới nóng bộ điều tiết khi đổi Cài đặt) được để sang đợt kế tiếp.

# Tubmedia 1.7.6

- Nút "Theo máy", "Chuẩn 1080p" và các mẫu chọn nhanh không còn tự đổi chế độ CapCut của bạn:
  - Bấm "Theo máy" hay đổi mẫu chất lượng giờ chỉ chỉnh tốc độ và độ phân giải, không còn tự bật lại ô "Tạo thêm bản dựng cho
    CapCut" (sinh 2 tệp cho mỗi video) ngoài ý muốn.
  - Khi nâng cấp lên 1.7.6, nếu máy đang mang đúng bộ cài đặt do nút "Theo máy" của bản cũ tự bật thêm bản thứ hai, Tubmedia tự
    chuyển gọn về chế độ 1 tệp "CapCut trực tiếp"; nếu bạn đã tự chỉnh tay thì giữ nguyên lựa chọn của bạn.
- Máy ít nhân đỡ nặng hơn khi xử lý và chuyển đổi video:
  - Toàn bộ các bước lọc hình và xử lý hiệu ứng video giờ cũng tự giới hạn số luồng theo đúng sức máy của bạn (tối đa một nửa số
    luồng của máy), thay vì chỉ giới hạn bước giải mã/mã hoá chính như trước; số bạn đã tự chỉnh tay trong hồ sơ vẫn được giữ.
  - Dòng chữ hiển thị số luồng xử lý trên màn hình giờ hiện đúng con số thực tế máy đang dùng.
- Thông báo về Cookies và chặn tạm từ YouTube rõ ràng, chính xác hơn:
  - Khi cookies YouTube bị trình duyệt tự làm mới làm mất hiệu lực dù chưa hết hạn ngày, Tubmedia báo rõ nguyên nhân "cookies đã
    bị trình duyệt xoay mới" (không còn gộp chung vào "cookies hết hạn") và hướng dẫn từng bước lấy lại cookies từ cửa sổ ẩn danh
    để dùng bền hơn.
  - Ở mục Tải nhanh (1 video), khi YouTube tạm chặn kiểm tra tự động ("Sign in to confirm you're not a bot"), Tubmedia báo đúng
    là YouTube đang tạm giới hạn kèm ghi chú "Lỗi này không phải do cookies" — không còn báo nhầm hỏng cookies và không làm mất
    cookies bạn đã lưu. Nếu bạn đã cài sẵn cookies mà lượt đầu chưa gắn, ứng dụng tự gắn thử lại một lần.
- Không còn báo lỗi oan ở giây cuối khi phần mềm diệt virus đang quét tệp vừa tạo:
  - Lúc video vừa tải xong, cắt đoạn xong hoặc chuẩn bị ghép xong mà Windows Defender hay phần mềm diệt virus tạm giữ tệp trong
    chốc lát, Tubmedia tự chờ vài nhịp ngắn (tối đa khoảng 2 giây) rồi hoàn tất lưu tệp thay vì báo thất bại ngay; nhật ký có ghi
    lại nếu phải chờ để dễ kiểm tra.
- Tải danh sách bị rớt mạng giữ lại phần đã tải dở để tải tiếp:
  - Khi video tải lỗi do mạng chập chờn hoặc máy chủ nguồn trục trặc tạm thời qua hết các lượt tự thử, Tubmedia giữ nguyên tệp
    tải dở (.part) đúng như thông báo hướng dẫn — bấm "Thử lại" sẽ tải nối tiếp phần còn lại thay vì tải lại từ 0%, kể cả sau
    hơn 1 giờ hay sau khi tắt mở lại ứng dụng.
  - Khi tải xong, bấm Huỷ, bấm Xoá video/danh sách, gặp lỗi không thể tải tiếp (như video riêng tư hoặc đã bị xoá), hoặc bỏ quên
    quá 14 ngày, tệp tải dở vẫn được tự dọn sạch để không làm đầy ổ.
- Ghép xong, video và Timeline được lưu chung trong một thư mục mang tên thành phẩm — kéo cả thư mục lên Drive là đủ (nếu trùng tên thư mục đã có, ứng dụng tự đánh số `(2)`, `(3)`… cho cả thư mục lẫn 2 tệp bên trong để không bao giờ ghi đè).
- Ghép không còn treo vô hạn ở video có đoạn im lặng cuối; app tự cứu bằng cách mã hoá lại tiếng:
  - Khi đang chuẩn hóa video, tạo bản dựng CapCut, cắt đoạn, đổi tỉ lệ hoặc xử lý tiếng mà bộ mã hoá âm thanh bị đứng im ở các đoạn im lặng, Tubmedia tự dừng tiến trình bị kẹt, xoá tệp ghi dở và tự chạy lại một lần bằng chế độ mã hoá tiếng nhanh để đưa quy trình về đích mà không làm giảm chất lượng tiếng của các video bình thường.
  - Ở mọi bước xử lý dài khác, nếu tiến trình đứng yên không nhích thêm giây hình nào quá 5 phút (hoặc quá 15 phút ở bước hoàn tất tệp lớn trên ổ cứng cơ), ứng dụng tự dừng an toàn và báo rõ tên video, bước xử lý cùng mốc thời gian bị kẹt (kèm hướng dẫn thay video nguồn khác nếu vẫn không qua được) thay vì chờ tới 48 giờ; thời gian bạn bấm Tạm dừng không bị tính vào thời gian đứng im.
- Chỉ tạo Timeline giờ tự lưu tệp timeline và có nút Sao chép tất cả:
  - Khi chạy chế độ "Chỉ tạo timeline (không ghép video)", ứng dụng tự tạo thư mục mang tên thành phẩm và lưu sẵn tệp `.timeline.txt` vào đó (đánh số `(2)`, `(3)`… nếu trùng tên, không tạo video MP4) để bạn kéo thẳng lên Drive đúng như luồng ghép video.
  - Trên khung kết quả Timeline nay có thêm nút "Sao chép tất cả" để chép trọn bộ các dòng mốc thời gian vào bộ nhớ tạm chỉ bằng một lần bấm, cùng nút "Lưu TXT" hiển thị chữ rõ ràng.
- Bấm Huỷ hoặc gặp lỗi giữa lúc đang ghép vẫn giữ nguyên các video đã chuẩn hóa xong:
  - Nếu danh sách ghép dở ở các video cuối mà bạn bấm Huỷ hoặc gặp sự cố, toàn bộ các video đã chuẩn hóa và đóng gói xong trước đó vẫn được giữ lại — khi bấm Ghép lại, ứng dụng dùng lại ngay các bản này thay vì phải chờ mã hóa lại từ đầu (nếu bỏ quên quá 14 ngày không dùng tới, ứng dụng vẫn tự dọn sạch để không tốn ổ đĩa).
- Video Google Drive có chất lượng cao hơn mức đã chọn (vd 4K) không còn bị chặn và chuyển vào khu cách ly; Tubmedia giữ nguyên tệp gốc và ghi chú rõ (áp dụng tương tự cho liên kết tệp trực tiếp không cho chọn chất lượng).
- Ứng dụng ổn định hơn khi đóng cửa sổ lúc đang dọn tệp tạm ngầm, khi vừa mở màn hình chính hoặc khi bấm mở liên kết trang web
  bên ngoài: nếu gặp trục trặc, lỗi được ghi gọn vào nhật ký thay vì phát sinh lỗi ngầm.

Giới hạn đã biết của 1.7.6:
- Trên máy ít nhân (2–4 luồng), dù đã giới hạn thêm luồng lọc hình, mức bận CPU khi tạo bản dựng cho CapCut (nhất là video 4K
  hoặc HDR dài) chưa được đo lại ở bản 1.7.6; việc đo lại thực tế và bổ sung cơ chế tự kìm trần CPU linh hoạt sẽ được thực hiện
  ở bản 1.7.7.
- Video bị kẹt bộ mã hoá tiếng ở đoạn im lặng cần chờ bộ canh đứng tiến độ khoảng 5 phút trước khi ứng dụng tự ngắt và cứu lại bằng
  chế độ mã hoá tiếng nhanh; bản `ffmpeg` đi kèm ứng dụng hiện tại sẽ được thay bằng bản phát hành ổn định chính thức ở bản 1.7.7.
- Trên ổ đĩa còn ít chỗ trống (chỉ còn vài GB), nếu nhiều video lớn cùng rớt mạng và giữ lại tệp tải dở (.part) chờ thử lại, dung
  lượng trống có thể giảm nhanh cho tới khi bạn bấm Thử lại hoặc Xoá mục lỗi; bước kiểm dung lượng trống sát kích thước thật sẽ
  được bổ sung ở bản 1.7.7.

# Tubmedia 1.7.5

- Mỗi video chỉ một tệp với chế độ "CapCut trực tiếp" (Cài đặt › Tải danh sách › Chế độ tương thích video), không còn hai
  video giống nhau chiếm ổ:
  - Tệp tải về đã dùng được trong CapCut (H.264, SDR, tối đa 1080p/2K, tối đa 60 FPS) thì giữ nguyên, không mã hoá lại — nhanh
    và gần như không tốn CPU.
  - Tệp chưa dùng được (ví dụ VP9/AV1, HDR, 4K) thì được chuyển một lần rồi thay luôn tệp gốc.
  - Chế độ giữ bản gốc kèm thêm bản CapCut vẫn còn cho ai cần cả hai.
- Máy bớt lag và danh sách không còn đứng khi tạo bản CapCut:
  - Video tải xong đang chờ tạo bản CapCut không còn giữ chỗ tải — video khác vẫn tải tiếp.
  - Số bản CapCut tạo cùng lúc tự tính theo số nhân CPU của máy (chỉ dùng khoảng một nửa máy) và chỉ mở thêm khi máy còn rảnh.
  - Số luồng xử lý video tự theo máy (tối đa một nửa số luồng của máy), không còn cố định 6 luồng cho mọi máy. Nếu bạn đã tự
    chỉnh số luồng trong hồ sơ thì giữ nguyên số bạn chọn.
  - Máy ít nhân: việc tạo bản CapCut chạy nền không còn làm dừng việc tải — trước đây có lúc 18 phút không video nào tải; giờ
    nếu còn video chờ mà không video nào đang tải thì sau tối đa 30 giây sẽ có 1 video bắt đầu.
  - Video HDR tạo bản CapCut nhanh hơn khoảng 2,5–4 lần (đo trên 2 clip HDR mẫu), hình gần như không đổi so với cách cũ.
- Thông báo "Cần thêm Cookies" chỉ hiện 1 lần cho cả app, không còn bật lên lặp lại theo từng danh sách và kéo cửa sổ lên liên
  tục. Thông báo hiện lại khi bạn lưu cookies mới hoặc tự bấm Tiếp tục mà vẫn cần cookies.
- Tệp tạo dở bị bỏ lại khi tắt app giữa chừng (….pending.mp4) được tự dọn.
- Tải nhanh: lỗi khi lưu trạng thái (ví dụ thư mục trạng thái vừa bị xoá) chỉ ghi vào nhật ký, không còn thành lỗi không ai xử lý.
- Dán lại link của video mà chỉ còn bản CapCut (bản gốc đã xoá) không còn bị tải lại.

Giới hạn đã biết của 1.7.5:
- Trên máy ít nhân (đo giả lập máy 2 và 4 luồng), khi đang tạo bản CapCut, CPU vẫn bận khoảng 83–84% (mục tiêu dưới 60% chưa
  đạt). Việc này chạy ở mức ưu tiên thấp để nhường máy cho việc bạn đang làm, nhưng độ mượt thật trên máy yếu chưa đo được.
  Máy 6–16 luồng chưa đo. Sẽ giảm tiếp ở bản 1.7.6.

# Tubmedia 1.7.4

- Sửa lỗi của bản 1.7.3: khi bật chế độ tương thích CapCut, danh sách tải có thể đứng yên ("cứ xoay, không tải"). Các video
  đã tải xong phải xếp hàng tạo bản dựng CapCut từng cái một, trong lúc chờ vẫn giữ chỗ tải nên không video mới nào được tải.
  Giờ bản dựng CapCut được tạo ngay khi video tải xong, số bản cùng lúc theo số chỗ tải tự tính theo máy của bạn; việc tạo bản
  dựng vẫn chạy ở mức ưu tiên thấp để nhường máy cho việc bạn đang làm.

# Tubmedia 1.7.3

- Máy bớt lag khi tải vào ổ cứng cơ (HDD). Mọi mức đều tự dò theo máy của bạn (loại ổ thật, độ bận đo thật, số nhân CPU):
  - Ổ HDD được coi là "bận" sớm hơn SSD, nên Tubmedia giảm số video tải cùng lúc trước khi máy bắt đầu khựng.
  - Ổ cứ bận lại sau mỗi lần thử tăng tốc thì lần thử sau chờ lâu hơn (5, 10, 20, 40, tối đa 60 phút) thay vì 5 phút một lần.
  - Bản dựng cho CapCut chỉ tạo 1 bản mỗi lúc trên ổ HDD (SSD theo số nhân CPU, tối đa 4), video đang chờ hiện "đang chờ
    lượt"; việc tạo bản dựng chạy ở mức ưu tiên thấp để nhường máy cho việc bạn đang làm.
- Dán lại link đã tải không còn tải lại:
  - Tubmedia nhận ra video có sẵn theo mã video trong tên tệp hiện tại ("[mã video] [LINK_…].mp4").
  - Tải danh sách nhớ video gốc thay vì bản dựng CapCut; tệp đã nhớ bị xoá hoặc dời đi thì Tubmedia tìm lại trong thư mục
    lưu trước, chỉ tải lại khi thật sự không còn.
  - Bản dựng CapCut có sẵn và còn hợp lệ thì được dùng lại, không mã hoá lại và không sinh thêm tệp lớn.
- Thông báo lỗi nói rõ nguyên nhân hơn:
  - "Video đã bị xoá khỏi YouTube", video giới hạn độ tuổi (cần đăng nhập), video đang phát trực tiếp, định dạng không có,
    lỗi ghi tệp, lỗi kết nối bảo mật… thay vì "chưa xác định". Nhiều video lỗi thì gộp theo lý do chung.
  - "Sign in to confirm you're not a bot" là YouTube chặn tạm theo lượng tải: Tubmedia chờ rồi tự tiếp tục, không còn báo
    nhầm "cookie hết hạn".
- Cookies:
  - Kiểm cookie YouTube ngay lúc thêm: "Cookie hoạt động / không hoạt động" kèm lý do, tên tài khoản/kênh và ngày hết hạn.
  - Nhiều video tải song song không còn ghi đè cookie của nhau; cookie mới bạn vừa lưu không bị video vừa tải xong ghi đè.
  - Tệp cookie được ghi an toàn, tắt máy đột ngột không làm hỏng tệp.
- Bớt thông báo bật lên trùng lặp: "Đã giữ bản cũ" chỉ hiện một lần cho mỗi danh sách trong 30 phút; bỏ thông báo "Cookies
  đã được lưu" và "Có video không có tiếng" (vẫn có huy hiệu trên từng video ở trang Hàng đợi).
- Tải nhanh không còn bị kẹt chờ lượt sau khi một lượt vừa kết thúc.

# Tubmedia 1.7.2

- Video có tên dài (thường gặp ở Facebook) không còn bị lỗi "không lưu được tệp". Trước đây đường dẫn tệp vượt giới hạn 260
  ký tự của Windows nên tải thất bại:
  - Tên tệp tự rút ngắn theo độ dài thư mục lưu, vẫn giữ mã video và mã liên kết ở cuối tên.
  - Nếu vẫn quá dài, Tubmedia tự rút ngắn thêm rồi thử lại; thư mục lưu quá sâu thì thông báo nói rõ và gợi ý chọn thư mục
    gần gốc ổ đĩa (ví dụ E:\Video).
  - Tệp đang tải dở giờ nằm đúng trong thư mục tạm của danh sách, tải xong mới chuyển sang thư mục lưu.
- Bước kiểm dung lượng trước và trong khi tải giờ xem cả ổ chứa thư mục tạm, không chỉ ổ chứa thư mục lưu video.
- Tốc độ tải tự điều chỉnh theo đúng máy và mạng của bạn:
  - Khi mạng và ổ lưu còn trống, Tubmedia tăng dần số video tải cùng lúc và số mảnh tải mỗi video, không vượt mức máy chịu
    được. Tăng mà không nhanh hơn, ổ lưu bận liên tục, hoặc nền tảng báo giới hạn thì tự lùi lại. Tắt được ở Cài đặt › Tải
    danh sách › "Tự tận dụng mạng còn trống".
  - Số mảnh tải mỗi video mặc định "Tự động theo máy" (dùng cho cả Tải nhanh): máy rất yếu dùng 1, các máy khác 2. Số bạn
    đã tự chọn trước đây được giữ nguyên.
  - Tổng số video tải cùng lúc toàn ứng dụng có mức trần tự tính theo máy, để máy yếu không bị quá tải.
  - Cài đặt › Cấu hình máy hiện loại từng ổ đĩa (SSD/HDD).
- Cập nhật ứng dụng:
  - Nút trong thông báo "bản cập nhật đã sẵn sàng" giờ là "Cài đặt & khởi động lại" và cài ngay, giống nút ở trang Cập nhật
    (trước đây chỉ mở trang Cập nhật). Nếu đang có việc chạy, Tubmedia hỏi lại trước; chọn "Vẫn khởi động lại" thì các tác
    vụ được giữ ở trạng thái dở dang để tiếp tục sau khi mở lại.
  - Đã mở trang Cập nhật thì thông báo cập nhật không hiện lại nữa cho tới lần mở ứng dụng sau.
  - Tubmedia dò bản mới mỗi giờ trong lúc mở (trước đây 6 giờ một lần), và dò thêm khi bạn mở trang Cập nhật.
- Tubmedia luôn tự dọn tệp tạm, không cần xoá tay; thư mục tạm không còn phình to dần theo thời gian:
  - Video tải xong, tải lỗi hẳn hoặc bị huỷ: tệp tạm của video đó được xoá ngay. Trước đây tệp tải dở của video lỗi hoặc bị
    huỷ nằm lại mãi. Video đang chờ thử lại hoặc tạm dừng vẫn giữ phần đã tải để tải tiếp.
  - Danh sách kết thúc thì thư mục tải dở của nó được xoá. Bản đệm của quy trình ghép được xoá khi không còn danh sách nào
    dùng chung thư mục tạm đó (quy trình lỗi giữ tối đa 14 ngày để ghép lại nhanh).
  - Tải nhanh bị lỗi cũng xoá thư mục tạm của lượt đó.
  - Mỗi lần mở ứng dụng và cứ 6 giờ một lần, Tubmedia quét tệp tạm còn sót khi app bị tắt đột ngột hoặc mất điện, của danh
    sách đã xoá, hoặc của danh sách tạm dừng bị bỏ quên quá 14 ngày. Chỉ xoá trong thư mục tạm do Tubmedia tạo, không đụng
    thư mục bạn chọn hay video thành phẩm.

# Tubmedia 1.7.1

- Ghép video phát hiện sớm video nguồn bị hỏng tiếng hoặc hỏng hình, ngay ở bước chuẩn bị, thay vì ghép xong mới báo lỗi:
  - Bản sao nhanh (remux) của từng video giờ được kiểm toàn bộ cả hình lẫn tiếng ngay khi vừa tạo. Trước đây một số video
    nguồn hỏng tiếng lọt qua bước này, tới khi đã ghép xong cả thành phẩm mới bị chặn, mà câu lỗi chỉ nêu thời điểm trong
    thành phẩm chứ không nói video nào hỏng.
  - Giờ thông báo nói rõ tên video nguồn bị hỏng; tệp lỗi được chuyển vào khu cách ly và không được lưu lại để dùng lần sau.
  - Tạm dừng hoặc huỷ đúng lúc đang kiểm không còn bị coi nhầm là video hỏng.
- Trang Lịch sử có nút "Xuất báo cáo lỗi" trên dòng "Có lỗi" hoặc "Bị gián đoạn", để gửi cho bên hỗ trợ khi cần:
  - Bấm nút, chọn nơi lưu (mặc định thư mục Tài liệu) → Tubmedia gom vào một tệp .zip: câu lỗi, nhật ký của tác vụ và của
    danh sách, phiên bản ứng dụng và công cụ, và kết quả kiểm lại từng video (sạch / hỏng hình / hỏng tiếng / không còn
    trên ổ). Với tác vụ ghép, mọi video của danh sách và các bản chuẩn bị của chúng đều được kiểm lại toàn bộ.
  - Chạy nền, có tiến độ và nút Huỷ; xong bấm "Mở thư mục" để thấy tệp. Báo cáo không kèm video, và cookies hay mã đăng
    nhập đều được che.
- Nút thu nhỏ (—) giờ luôn thu nhỏ cửa sổ xuống thanh tác vụ như mọi ứng dụng khác. Trước đây, khi bật công tắc khay hệ
  thống, bấm "—" làm cửa sổ biến mất khỏi thanh tác vụ, dễ tưởng Tubmedia đã tắt trong khi vẫn chạy ẩn:
  - Công tắc đổi tên thành "Hiện biểu tượng ở khay hệ thống khi thu nhỏ (—)": khi bật, có thêm biểu tượng Tubmedia ở khay
    (bấm để mở lại, chuột phải → "Thoát an toàn"). Lựa chọn bạn đã đặt được giữ nguyên.
  - Chỉ nút X mới ẩn hẳn ứng dụng xuống khay, và chỉ khi "Khi đóng ứng dụng" được chọn là "Thu nhỏ xuống khay hệ thống".
- Video tải về bị mất một đoạn hình không còn bị coi là tải thành công. Trước đây, đôi khi một đoạn hình bị rớt trong lúc
  tải (ví dụ video 10:41 chỉ còn 9:47 hình, từ phút 1:21 hình chạy trước tiếng) mà tiếng vẫn đủ, nên Tubmedia vẫn cho qua:
  - Sau khi tải, Tubmedia so độ dài phần hình với phần tiếng; hình ngắn hơn tiếng quá 3 giây thì coi là tải hỏng, chuyển
    tệp lỗi vào khu cách ly và tự tải lại video đó.
  - Video đã tải trước đó mà bị hụt hình cũng không còn được dùng lại cho danh sách khác.
  - Nhật ký của danh sách giờ ghi lại cả cảnh báo của công cụ tải khi tải thành công, để dễ tìm nguyên nhân nếu có sự cố.

# Tubmedia 1.7.0

- Số danh sách tải chạy cùng lúc giờ được tự chọn theo đúng sức máy của bạn (6 mức), thay vì để mọi danh sách chạy dồn một
  lúc như trước:
  - Khi để "Tự động theo máy" (mặc định), Tubmedia xem số lõi CPU và RAM còn trống, rồi chọn từ 1 đến 6 danh sách: máy yếu
    chạy 1–2 danh sách cho mượt, máy trung bình 3–4, máy mạnh tới 6. RAM trống được đo lại mỗi phút: khi máy đang bận
    việc khác, danh sách mới sẽ chờ thay vì làm máy chậm thêm.
  - Máy mạnh vẫn tải nhanh như trước, nhưng ứng dụng mượt hơn hẳn khi chạy nhiều danh sách. Số đang dùng hiện ngay trong
    Cài đặt › Tải danh sách, ở dòng "Tự động theo máy (N)". Vẫn có thể tự chọn 1–6 danh sách.
  - Danh sách vượt quá số đó sẽ hiện "Đang chờ lượt" và tự chạy tiếp ngay khi có chỗ trống, không cần bấm gì.
- Chạy nhiều danh sách cùng lúc không còn làm ứng dụng giật, đứng hình:
  - Mỗi danh sách vẫn tải đủ số video cùng lúc theo hồ sơ, nhưng các video được bắt đầu dần dần thay vì mở tất cả trong
    cùng một lúc.
  - Thêm, sửa tên, tạm dừng, tiếp tục hay xoá video trong lúc đang tải đều phản hồi ngay.
- YouTube báo "quá nhiều yêu cầu" (lỗi 429) giờ được xử lý tự động, không còn treo chờ bạn bấm tay:
  - Khi một video dính giới hạn, cả ứng dụng tạm nghỉ với riêng YouTube (danh sách TikTok, Facebook… vẫn tải bình thường).
    Thanh trên cùng hiện "Đang chờ do giới hạn YouTube" kèm đồng hồ đếm ngược.
  - Hết giờ nghỉ, Tubmedia tự tải tiếp: thử trước một video rồi tăng dần. Nếu vẫn bị chặn thì nghỉ lâu hơn (khoảng 2, 5
    rồi 15 phút); sau ba lần mới dừng hẳn và báo cho bạn.
  - Để ít bị chặn hơn ngay từ đầu: tối đa 6 video YouTube tải cùng lúc trên toàn ứng dụng, và khi nhiều video cùng nguồn
    đang tải (hoặc nguồn vừa báo giới hạn), Tubmedia giãn nhịp giữa các lần gửi yêu cầu.
  - Cài đặt › Tải danh sách bỏ ô "Dùng aria2c" và "Kết nối aria2c mỗi video" vì hai ô này thực ra không có tác dụng. Thay vào
    đó là một ghi chú nói rõ: video được tải bằng bộ tải có sẵn của yt-dlp.
- Lịch sử công việc ghi rõ lý do video bị lỗi:
  - Bảng Lịch sử hiện câu lỗi cụ thể ngay trên dòng của video lỗi, không chỉ nhãn "Có lỗi"; rê chuột vào nhãn trạng thái để
    xem đầy đủ.
  - Tệp CSV xuất ra có thêm cột "Mã lỗi" và "Chi tiết lỗi".
- Ghép video không còn bị chặn nhầm vì lỗi âm thanh của công cụ FFmpeg cũ:
  - Máy từng tự chép một bản FFmpeg khác vào thư mục công cụ của Tubmedia (ví dụ FFmpeg 8.0 tải từ gyan.dev) sẽ được
    chuyển sang dùng FFmpeg đi kèm bộ cài. Bản FFmpeg 8.0 đó có lỗi làm hỏng âm thanh của một số video khi ghép. Cài đè bản
    mới là đủ, không phải làm gì thêm.
  - Sau khi chuẩn hoá từng video, Tubmedia kiểm toàn bộ phần âm thanh (khoảng 1 giây cho một video 8 phút). Nếu phát hiện
    hỏng, Tubmedia tự mã hoá lại riêng phần âm thanh rồi ghép tiếp, thay vì chặn cả thành phẩm.
  - Bản chuẩn hoá lưu sẵn để dùng lại được kiểm tra đầy đủ cả hình và tiếng trước khi dùng. Bản hỏng sẽ tự được làm lại từ
    video gốc, không còn bị dùng lại ở mọi lần ghép.
  - Thông báo chặn thành phẩm nói đúng lỗi nằm ở âm thanh hay hình ảnh, và nhật ký ghi lại nguyên văn câu báo lỗi để bên
    hỗ trợ tra cứu nhanh.
- Video đang tải mà bị dừng ngang (tắt máy đột ngột, tắt ứng dụng bằng Task Manager, hoặc phần mềm diệt virus chặn công cụ
  tải) không còn bị báo nhầm là "Video không khả dụng" và bỏ luôn. Tubmedia nhận ra đó là lần tải bị gián đoạn: video được
  giữ lại ở trạng thái dở dang và tự tải lại. Những lỗi khác chưa rõ nguyên nhân giờ được ghi đúng là "lỗi không xác định".
- Tubmedia không còn để lại các thư mục tạm "_MEI…" (mỗi thư mục khoảng 20 MB) trong thư mục Temp của Windows mỗi khi một
  video bị tạm dừng, huỷ hoặc ứng dụng bị đóng giữa chừng. Trước đây các thư mục này tích dần, có máy lên tới hàng chục GB,
  làm đầy ổ C. Thư mục tạm của công cụ tải giờ được dọn ngay khi xong việc, và phần còn sót được dọn ở lần mở ứng dụng kế
  tiếp. Các thư mục cũ đã tích từ bản trước có thể dọn bằng Tubmedia → Dọn dẹp máy, mục "Tệp tạm của người dùng".
- Khi một danh sách tải hoặc quy trình ghép đang chạy, đang tạm dừng hay còn dở dang, Tubmedia không cho đổi tên, thư mục
  lưu hay danh sách link của nó cho tới khi xong, tránh việc các video đang chờ bị lưu sai chỗ hoặc lỗi giữa chừng. Muốn sửa
  thì chờ tải xong, hoặc huỷ các video còn lại trước.
- Hai quy trình ghép dùng chung một video nguồn không còn làm hỏng nhau: trước đây khi một quy trình đang ghép mà quy trình
  kia cần làm lại bản chuẩn hoá của cùng video, quy trình sau có thể báo lỗi "tệp đang bị khoá" và dừng. Giờ mỗi quy trình
  dùng tệp tạm riêng và cả hai đều ghép xong.

# Tubmedia 1.6.3

- Ghép theo Timeline không còn lỗi "ENOENT" vì mất tệp nguồn giữa chừng khi nhiều danh sách dùng chung một thư mục nguồn:
  - Video đã có sẵn trong thư mục (cùng link) giờ được dùng lại thật sự, không còn bị chuyển vào khu cách ly rồi tải lại từ đầu.
  - Tubmedia không bao giờ dời hay xóa một tệp đang là nguồn của danh sách khác. Nếu danh sách này buộc phải tải lại (ví dụ vì vừa đổi cài đặt chất lượng), bản mới được lưu thành tệp riêng (tên có "[ban-rieng-…]"), tệp đang được dùng giữ nguyên chỗ.
  - Lúc bắt đầu ghép mà thiếu tệp nguồn, Tubmedia tự tải lại đúng video đó rồi ghép tiếp, thay vì báo lỗi. Tải lại 2 lần vẫn không có thì báo lỗi tiếng Việt nêu rõ tên tệp và vị trí video.
- Video không có tiếng được báo rõ ngay khi gặp:
  - Sau khi tải, Tubmedia đo tiếng của từng video. Video mà nguồn không có tiếng hoặc âm thanh im lặng hoàn toàn có huy hiệu "Không có tiếng" / "Tiếng im lặng" ở trang Hàng đợi, dòng "N video không có tiếng từ nguồn" trên thẻ danh sách và thẻ ghép (rê chuột để xem tên video), kèm một thông báo.
  - Quy trình ghép báo trước những đoạn sẽ không có tiếng (vị trí và tên video) và ghi rõ trong kết quả thành phẩm.
  - Trường hợp này do nguồn (người đăng tải video lên không có tiếng) — tải lại cũng không có tiếng; Tubmedia không chặn tải hay ghép.
- Video tải về bị mất luồng âm thanh dù định dạng của nguồn có tiếng giờ được coi là tải lỗi: Tubmedia giữ tệp lỗi trong khu cách ly và tự tải lại.
- Chế độ tải "nguồn cao nhất" ưu tiên tiếng AAC. Video MP4 mang tiếng Opus (nhiều phần mềm dựng và trình phát trên Windows không phát được, nên tưởng là "không có tiếng") được tự chuyển riêng phần tiếng sang AAC, hình giữ nguyên. Chế độ CapCut ưu tiên bản có tiếng trước bản chỉ có hình.

# Tubmedia 1.6.2

- Mở ứng dụng rồi tải ngay không còn bị chặn nhầm: tác vụ bạn vừa tạo (hoặc vừa bấm Tiếp tục / Thử lại) trong lúc ứng dụng còn đang kết nối công cụ không còn bị giữ lại với lời báo "Ứng dụng bị đóng giữa chừng", và không bị đếm vào hộp "Có N tác vụ chưa xong". Tác vụ dở thật từ lần mở trước vẫn được hỏi Tiếp tục / Để sau như cũ.
- Trang "Xem trước & Cắt" liệt kê các video tải xong gần đây (mới nhất trước), không còn báo "Chưa có video nào tải xong" chỉ vì lần tải gần nhất đã bị hủy. Mỗi video có nút "Cắt đoạn này" và "Mở vị trí file"; video đã bị xóa khỏi máy không hiện trong danh sách.
- Ghép theo Timeline: "Bớt quy trình" chỉ ẩn quy trình, dữ liệu vẫn giữ nguyên — giờ ứng dụng nói rõ điều đó:
  - Bớt một quy trình còn dữ liệu thì ứng dụng hỏi xác nhận trước, nêu tên quy trình sẽ ẩn.
  - Khi có quy trình đang ẩn mà còn dữ liệu, đầu trang có ghi chú nêu tên quy trình đó và cách hiện lại.
  - Bấm "Thêm quy trình" để hiện lại thì quy trình giữ đúng thư mục và thiết lập đã lưu của nó (trước đây có thể bị thay bằng thư mục của quy trình khác).
- Link không phải trang video (ví dụ trang chủ, trang tìm kiếm, trang không có video) giờ được báo đúng là "Liên kết không phải trang video" kèm gợi ý dùng link của chính video, thay vì báo chung chung "video không khả dụng".
- Trang Chẩn đoán: mục "Lỗi gần nhất" nêu đúng nguyên nhân lỗi tải (ví dụ link không phải trang video, cần đăng nhập hoặc cookies, video đã bị xóa) và xếp lỗi mới nhất lên trước.
- Ô chú thích ⓘ và ⚠ tự chọn phía còn đủ chỗ, luôn nằm gọn trong cửa sổ (kể cả cửa sổ nhỏ), không che chữ đang được giải thích, và tự ẩn khi rê chuột ra khỏi biểu tượng.
- Nhãn Sáng/Tối ở thanh trên luôn khớp với giao diện đang hiện (kể cả khi để "theo Windows" và Windows đổi chế độ).
- Thẻ Danh sách tải và Quy trình ghép chưa có tác vụ ghi "Chưa bắt đầu" thay vì chữ tiếng Anh "idle".
- Trang Giới thiệu, Chẩn đoán và gói chẩn đoán xuất ra có ghi mã bản build (mã commit), giúp hỗ trợ biết chính xác bạn đang dùng bản nào.

# Tubmedia 1.6.1

- Thoát ứng dụng không bao giờ bị treo nữa: bấm X (hoặc "Thoát an toàn" ở khay hệ thống) thì ứng dụng tắt hẳn trong tối đa khoảng 15 giây, kể cả khi một bước dọn dẹp bị kẹt — không còn phải vào Task Manager để tắt. Mỗi lần thoát được ghi lại trong tệp logs\shutdown.log để dễ kiểm tra nếu có sự cố.
- Lần đầu bấm nút thu nhỏ (—) khi đã bật "ẩn xuống khay hệ thống", Windows hiện lời nhắc "Tubmedia vẫn đang chạy" kèm cách mở lại và cách tắt hẳn, để bạn không tưởng ứng dụng đã đóng. Lời nhắc chỉ hiện một lần.
- Thông báo không còn dồn dập:
  - Cùng một vấn đề (ví dụ cookies hết hạn, ổ đĩa đầy) chỉ hiện một thông báo, thông báo mới thay cho thông báo cũ thay vì xếp chồng nhiều cái giống nhau.
  - Đã bấm X tắt một vấn đề thì ứng dụng không bật lại vấn đề đó nữa (cho tới khi vấn đề được giải quyết rồi xảy ra lần mới). Thông báo vẫn được lưu trong chuông.
  - Mọi thông báo tự ẩn sau vài giây, không còn thông báo đứng cố định che giao diện.
  - Lỗi của từng video trong danh sách được gộp vào một thông báo "Có N video gặp lỗi…", không hiện thêm ở góc chẩn đoán.
  - Lỗi cũ không còn bật lại khi mở ứng dụng hoặc khi xem lại Nhật ký — chỉ sự kiện mới phát sinh mới hiện thông báo.
- Giao diện gọn hơn:
  - Các đoạn chữ giải thích dài được thay bằng biểu tượng ⓘ nhỏ — rê chuột (hoặc dùng phím Tab) để đọc đầy đủ.
  - Cảnh báo "thư mục tạm dùng chung" (Downloads, Desktop…) không còn là khung lớn ở đầu mọi trang: chỉ còn biểu tượng ⚠ nhỏ cạnh tên ô Thư mục tạm, rê chuột để xem giải thích. Các ô cấu hình không còn bị lệch hàng.
  - Lời nhắc về khu cách ly lúc mở ứng dụng được chuyển vào chuông thông báo.
  - Trang Tổng quan ghi đúng "tối đa 6 danh sách".
- Mới: nút "Áp dụng thư mục tạm cho tất cả danh sách" ngay cạnh nút Chọn của ô Thư mục tạm (Tải danh sách) và Thư mục xử lý tạm (Ghép theo Timeline).
  - Trước khi đổi, ứng dụng liệt kê từng danh sách sẽ đổi từ thư mục nào sang thư mục nào để bạn xác nhận.
  - Danh sách đang chạy hoặc tạm dừng được bỏ qua, không bị đổi giữa chừng. Thư mục lưu video và thư mục thành phẩm không bị đụng tới.
  - Chỉ áp dụng trong trang đang thao tác: đổi ở Tải danh sách không ảnh hưởng Ghép theo Timeline và ngược lại.
  - Có ô "Đặt làm mặc định cho danh sách mới của trang này" — danh sách mới tạo sau đó dùng luôn thư mục này.
- Nhật ký:
  - Trang Nhật ký hiện lịch sử ngay khi mở, không cần bấm "Làm mới".
  - Lọc theo mức (ví dụ chỉ "Lỗi") giờ tìm trong toàn bộ nhật ký, không còn sót lỗi cũ khi có nhiều dòng khác.
  - Ô "Thành phần" lọc được bằng tên tiếng Việt như gợi ý trong ô (ví dụ gõ "tải xuống", "hàng đợi").
  - Xóa nhật ký giờ luôn hỏi xác nhận trước (ở trang Nhật ký và ở nút xóa nhật ký của từng danh sách tải/quy trình ghép), nêu rõ phạm vi sẽ xóa và không thể hoàn tác.
  - Khung "Nhật ký riêng" của từng danh sách đếm đúng số sự kiện ngay cả khi chưa mở, hiện đủ lịch sử, và không còn hiện dòng cũ sau khi đã xóa.
- An toàn: ứng dụng chỉ dùng các công cụ tải/xử lý video (yt-dlp, aria2c, FFmpeg) đi kèm bộ cài, bản cập nhật công cụ của chính ứng dụng hoặc đường dẫn bạn tự chọn trong Cài đặt — không bao giờ chạy một tệp công cụ lạ chỉ vì tệp đó nằm trong thư mục mà ứng dụng được mở từ đó.

# Tubmedia 1.6.0

- Mới: Gợi ý điểm cắt tự động ở trang "Xem trước & Cắt" — bấm một nút, ứng dụng tìm các khoảng lặng và chỗ chuyển cảnh trong video rồi đưa ra tối đa 8 đoạn nên cắt; bấm "Dùng đoạn này" để điền sẵn mốc bắt đầu/kết thúc.
- Mở ứng dụng không còn tự chạy lại các tác vụ đang dở: ứng dụng hỏi "Có N tác vụ chưa xong — Tiếp tục / Để sau". Muốn tự tiếp tục như trước, bật "Tự tiếp tục tác vụ dở khi mở app" trong Cài đặt.
- Sửa bộ đếm "Lần thử" hiện sai kiểu "4/3": giờ chỉ đếm những lần thất bại thật; bấm "Thử lại" thì tác vụ được tính lại từ đầu.
- Sửa lỗi cookies cứ báo "hết hạn" rồi tự chạy lại rồi lại hết hạn: tệp cookies của bạn không còn bị nhiều lượt tải ghi đè lẫn nhau.
- Dọn thư mục tạm an toàn tuyệt đối: ứng dụng không bao giờ xóa thư mục hay tệp của bạn (kể cả Downloads hoặc thư mục bạn tự tạo), chỉ xóa đúng tệp tạm do chính ứng dụng tạo ra. Nếu một danh sách đang dùng thư mục chung như Downloads/Desktop làm thư mục tạm, ứng dụng sẽ nhắc (có nút "Không nhắc lại cho danh sách này").
- Khu cách ly mới, gom về một chỗ trên từng ổ đĩa: Tubmedia\quarantine (ví dụ E:\Tubmedia\quarantine), chia theo tên danh sách, có tệp README.txt giải thích.
  - Khi tải bản mới thay cho video đã có, bản cũ được GIỮ LẠI trong khu cách ly thay vì bị xóa, và ứng dụng báo "Đã giữ bản cũ". Ứng dụng không bao giờ tự xóa các bản này.
  - Xem và xóa có chọn lọc tại Dọn dẹp máy → "Khu cách ly của danh sách": tổng dung lượng, từng tệp, ngày, nút "Xóa các bản cũ đã chọn".
  - Cảnh báo khi khu cách ly vượt 20 GB hoặc ổ đĩa còn dưới 10% dung lượng trống.
  - Thư mục "_quarantine" kiểu cũ được để nguyên, không di chuyển, không xóa; nếu còn tệp, ứng dụng nhắc kèm nút "Mở thư mục".
  - Khu cách ly 14 ngày của Dọn dẹp máy: tệp nằm cùng ổ với tệp gốc (không chép sang ổ C:), nhắc trước 2 ngày khi sắp tới hạn xóa, và mỗi lần xóa vĩnh viễn đều ghi lại tên tệp và dung lượng vào Nhật ký.
- Cắt tệp có sẵn không bao giờ ghi đè đoạn đã cắt trước đó: nếu trùng tên, tệp mới tự lưu thành "(2)", "(3)"… và ứng dụng báo rõ tệp cũ được giữ nguyên.
- Cắt tệp có sẵn: chọn mốc kết thúc vượt quá độ dài video giờ được báo ngay bằng lời dễ hiểu (ví dụ "Mốc kết thúc 01:00 vượt quá thời lượng của tệp (00:20)") thay vì chạy rồi mới báo lỗi kỹ thuật; tên tệp giữ đúng mốc đã chọn, ví dụ "[5.5-9.25]" thay vì làm tròn thành "[6-9]".
- Nút X đóng cửa sổ giờ luôn làm theo lựa chọn "Khi đóng ứng dụng" trong Cài đặt (trước đây công tắc khay hệ thống lấn át, khiến ứng dụng chạy ẩn dù đã chọn "Luôn hỏi"). Công tắc khay hệ thống giờ chỉ áp dụng cho nút thu nhỏ (—).
- Nói rõ vì sao không dùng được mã hóa bằng card NVIDIA (ví dụ driver quá cũ, cần bản bao nhiêu) ở trang Công cụ và Chẩn đoán, kèm nút "Tải driver NVIDIA".
- Nhận đúng số luồng xử lý trên máy có 2 CPU (ví dụ 72 thay vì 36).
- Không còn sinh nhiều hồ sơ trùng tên "Tự động theo máy": áp dụng đề xuất lại chỉ cập nhật một hồ sơ duy nhất. Các hồ sơ trùng cũ được đổi tên kèm ngày lưu, ví dụ "Tự động theo máy (cũ, 03/10/2026 14:32)", và xếp theo thời gian; không hồ sơ nào bị xóa.
- Nhãn "Thiết lập tải đang dùng" ở Tải danh sách hiện đúng số video tải cùng lúc thật của các danh sách, không còn hiện nhầm con số đề xuất.
- Thông báo thiếu dung lượng không còn hiện hai con số giống nhau khó hiểu (kiểu "còn 20.0 GB, thấp hơn mức an toàn 20.0 GB").
- Thông báo lỗi trong Trung tâm thông báo nêu rõ tên danh sách (ví dụ: Có 1 video gặp lỗi trong "Danh sách tải 2") thay vì "danh sách này"; thông báo bắt đầu/tạm dừng/tiếp tục/hủy cũng dùng đúng tên danh sách của bạn.
- Các nút trên thẻ công cụ (Mở thư mục, Kiểm tra lại, Khôi phục, Mới nhất) hiện đủ chữ, không còn bị cắt "Mở th…", và có chú thích khi rê chuột.

# Tubmedia 1.5.0

- Chọn đúng hồ sơ Chrome/Edge khi lấy cookies tự động: liệt kê thật các hồ sơ có trên máy theo tên tài khoản (không còn phải tự gõ tên thư mục kỹ thuật như "Profile 1"), hiển thị rõ đang dùng hồ sơ/tài khoản nào cả trước lẫn sau khi lấy — tránh lấy nhầm cookies của tài khoản không mong muốn khi máy có nhiều hồ sơ Chrome.
- Thông báo lỗi rõ ràng, dễ hiểu hơn trên toàn ứng dụng: không còn hiện mã lỗi kỹ thuật (ENOENT, log FFmpeg thô, tên lớp lỗi lập trình...) làm nội dung chính — mọi thông báo giờ giải thích cụ thể chuyện gì xảy ra và nên làm gì tiếp theo.
- Thêm khung "Chi tiết kỹ thuật" ẩn/thu gọn trên thông báo lỗi — bấm mở mới thấy, kèm nút Sao chép, dùng khi cần gửi thông tin cho hỗ trợ mà không làm rối giao diện chính.
- Sửa thông báo phát hiện cập nhật mới — hiển thị rõ ràng hơn kèm nút Cập nhật ngay, thay vì tự ẩn quá nhanh.
- Sửa thông báo khi Chrome/Edge khóa dữ liệu đăng nhập — hướng dẫn cụ thể cách mở Task Manager kết thúc tiến trình trình duyệt còn chạy ngầm, thay vì chỉ nói chung chung "đóng hoàn toàn".

# Tubmedia 1.4.0

- Nhận diện thương hiệu mới: tích hợp logo TUB MEDIA chính thức vào thanh bên, trang Giới thiệu và icon taskbar/khay hệ thống/bộ cài (.exe).
- Giao diện làm mới toàn bộ: điều hướng 3 bước (Tải / Xem trước & Cắt / Ghép & Xuất), bộ màu ngữ nghĩa theo logo, chế độ sáng đồng nhất toàn ứng dụng kể cả thanh bên, thông báo có kiểu riêng theo mức độ, kéo-thả sắp thứ tự đoạn trong Ghép theo Timeline.
- Thêm cắt tệp có sẵn trên máy (không cần tải lại), hỗ trợ cả cắt nhanh và cắt chính xác.
- Thêm đổi tỉ lệ khung hình 9:16/1:1/16:9 (nền mờ kiểu CapCut) cho cả Ghép theo Timeline lẫn Cắt tệp có sẵn, cùng preset xuất sẵn theo nền tảng (Shorts/TikTok/Reels, Instagram/Facebook, YouTube/Facebook).
- Thêm xem thông tin chi tiết tệp video: độ phân giải, khung hình/giây, codec, HDR, bitrate...
- Thêm ghi credit (tên kênh, URL nguồn, ngày tải, đoạn đã cắt nếu có) vào metadata ẩn của tệp Tải nhanh, không chèn chữ lên hình, mặc định bật; chạy ngầm sau khi báo hoàn tất nên không làm treo giao diện.
- Thêm mẫu đặt tên tệp tùy chỉnh cho Tải nhanh, cấu hình trong Cài đặt.
- Tải theo khoảng: thêm xem trước khung hình đầu/cuối đoạn trước khi tải.
- Viết lại hoàn toàn Dọn dẹp máy: bỏ hẳn PowerShell/quyền quản trị; xóa qua khu cách ly riêng, có thể hoàn tác trong 14 ngày thay vì xóa thẳng.
- Thêm bộ điều tiết tự động tạm hoãn tác vụ mới khi CPU máy đang bận, không ảnh hưởng tác vụ đang chạy dở; đề xuất hồ sơ hiệu năng theo đúng RAM còn trống thay vì RAM tổng máy.
- Ghi chú phát hành trong bản cập nhật giờ lấy trực tiếp từ CHANGELOG.md cho cả hai quy trình phát hành, tránh lệch nội dung giữa hai nơi.
- Rà soát toàn diện logic tải/ghép: sửa vài trường hợp hủy giữa chừng bị báo nhầm "thất bại" thay vì "đã hủy" ở bước xác minh; gộp logic dựng tham số cookie yt-dlp dùng chung cho mọi luồng tải để tránh lệch hành vi giữa các luồng.
- Tăng giới hạn quy trình song song từ 4 lên 6 cho cả Tải danh sách và Ghép theo Timeline (không đổi giới hạn ghép chạy đồng thời thật, vẫn tối đa 4 theo khuyến nghị phần cứng).
- Thay số thứ tự trần bằng icon đúng chức năng ở các bước điều hướng và tiến trình ghép, dễ nhận diện bằng mắt hơn.
- Gọn giao diện: bỏ vài chỗ hiển thị trùng lặp (số % CPU ở trang Chẩn đoán, nút Tiếp tục tất cả ở Trung tâm tiến trình) và làm rõ hơn khác biệt giữa "Tải 1 video" và "Tải danh sách".
- Xác nhận thêm độ tin cậy: nếu máy tắt đột ngột giữa lúc đang ghép, mở lại ứng dụng sẽ tự động tiếp tục đúng tiến trình, không mất dữ liệu đã xử lý.

# Tubmedia 1.3.7

- Sửa lỗi ghép video bị chặn sai khi FFprobe báo 30,000 FPS và 29,996 FPS dù chênh lệch chỉ 0,004 FPS.
- Đồng bộ ngưỡng tương thích concat với ngưỡng normalize 0,01 FPS để tránh mã hóa lại không cần thiết.
- Giữ nguyên kiểm tra nghiêm ngặt nominal FPS, time base, codec, profile, extradata và audio layout.
- Bổ sung kiểm thử hồi quy cho sai số FPS vô hại và khác biệt chuẩn FPS thực sự.

# Tubmedia 1.3.6

- Tự hòa giải lỗi giả `Không thể chuyển tác vụ từ merging sang skipped` do dữ liệu còn lại từ 1.3.4 khi thành phẩm đã được hậu kiểm hợp lệ.
- Chỉ khôi phục bản ghi có đủ dấu xác minh `verified-final`, đầu ra đã ghi nhận và đúng mã lỗi chuyển trạng thái; không che giấu lỗi ghép thật.
- Xóa thông báo tác vụ đã hết hiệu lực khỏi Trung tâm thông báo khi khởi động, nhưng vẫn giữ thông báo được ghim và toàn bộ nhật ký kiểm toán.
- Đồng bộ lại trạng thái dự án hoàn tất mà không xóa hoặc ghép lại video thành phẩm hiện có.

# Tubmedia 1.3.5

- Phục hồi tải YouTube HTTP 403/fragment an toàn hơn: làm mới metadata ở lần thử lại, giữ tệp `.part`, giảm còn một fragment song song và không ép client `web_safari` dễ lỗi.
- Chỉ mở circuit breaker sau khi ba tác vụ thực sự cạn retry; gom cảnh báo có thể phục hồi theo danh sách và không hiển thị chúng như lỗi nghiêm trọng lặp lại.
- Sửa chuyển trạng thái hợp lệ từ `merging` sang `skipped` khi đầu ra đã được xác minh hoặc nguồn phụ thuộc được bỏ qua an toàn.
- Hợp nhất updater thành một luồng trong app: hiển thị tiến độ, chặn cài khi còn tác vụ, sao lưu dữ liệu và cập nhật silent không chạy lại wizard cài mới.
- Làm cứng Update Center để không tải/cài nhầm bản cũ hơn; sửa toàn bộ cổng phát hành chạy ổn định trên Windows CRLF và cho phép build lại an toàn sau một lần dừng giữa chừng.
- Kiểm tra dung lượng trước và trong khi tải/ghép, tự tạm dừng trước khi đầy ổ; bổ sung ngưỡng RAM thích ứng cho máy user cấu hình thấp.
- Nâng cấp dọn dẹp với ba lớp `có thể xóa / cần xem lại / được bảo vệ`; kiểm kê toàn máy chỉ báo cáo và không tự ý xóa dữ liệu ngoài allowlist.

# Tubmedia 1.3.4

- Nhận diện riêng video YouTube đã bị xóa/removed và hiển thị thông báo chính xác.
- Video đã bị xóa được bỏ qua an toàn, không retry và không tạo JOB_FAILED giả.
- Tác vụ cắt/ghép phụ thuộc vào nguồn đã bị xóa cũng được bỏ qua để tránh lỗi dây chuyền.
- Tải nhanh hỗ trợ trạng thái bỏ qua cho nguồn đã bị xóa.
- Giữ R18, R34, R49, R31N và toàn bộ cơ chế phục hồi/cập nhật hiện có.
- Giao diện Nhật ký responsive, không che icon/ký tự và nội dung tự co theo cửa sổ.

# Tubmedia 1.3.3

- Cập nhật ngay: tải bản mới với tiến độ hiển thị trực tiếp trong Tubmedia.
- Cài đặt silent và tự khởi động lại; không hiện wizard Next / Install / Finish.
- Differential blockmap: ưu tiên tải các block thay đổi giữa 1.3.2 và 1.3.3.
- Nếu differential không khả dụng, electron-updater fallback an toàn sang full installer.
- Sửa kiểm tra cập nhật có thể làm giao diện bị kẹt.
- Sửa Pause khi job đã Skipped/Completed.
- Dead socket tải video được giới hạn khoảng 30 giây, giữ nguyên R49 retry/resume.
- Giữ R18 adaptive YouTube fallback và toàn bộ hardening hiện có.

# Tubmedia 1.3.2

- Cải thiện khả năng tải YouTube với default client trước và web_safari fallback, không ép HLS toàn cục.
- Giữ nguyên lựa chọn chất lượng, R49 retry/resume và final media verification.
- Gom lỗi video theo danh sách để giảm spam thông báo.
- Sửa race condition khi tạm dừng đúng lúc tác vụ vừa hoàn thành.
- Sửa metadata cập nhật latest.yml để tương thích electron-updater.

# Tubmedia 1.3.1

- Phát hành updater thực sự cho user đang dùng 1.3.0.
- Bao gồm toàn bộ hardening R38: Smart Merge an toàn theo source, full decode, A/V integrity, Quick Download recovery, queue/DISK_FULL recovery, notification center và typography thống nhất.
- Không thay đổi appId/productName/installer identity; nâng cấp tại chỗ và giữ dữ liệu người dùng.

# Tubmedia 1.3.0

- Thiết kế lại không gian làm việc theo mô hình Editor Studio, nhóm điều hướng rõ ràng và giảm khối giao diện cố định không tương tác.
- Thêm trang Tổng quan Editor với số liệu thật từ hàng đợi, công cụ, ổ đĩa và lối tắt tới các workflow đang hoạt động.
- Thêm Lịch sử chuyên dụng có tìm kiếm, lọc trạng thái và xuất CSV/JSON cục bộ.
- Thêm Chẩn đoán chuyên dụng tổng hợp công cụ, tài nguyên máy, lỗi gần nhất và thao tác kiểm tra lại.
- Nâng cấp nhập nguồn TXT/CSV, kéo thả, chuẩn hóa dữ liệu và loại liên kết trùng trước khi đưa vào dự án.
- Nâng cấp hàng đợi với tìm kiếm, lọc trạng thái, chọn nhiều, thao tác hàng loạt và cửa sổ hóa danh sách lớn.
- Giữ nguyên cơ chế Quick Download, chống ghi đè, xác minh media, Smart Merge, ProcessManager và các lớp bảo mật đang hoạt động tốt.
- Sửa quality gate để phân biệt source sạch với workspace đã sinh .tsbuildinfo.

# Tubmedia 1.2.8

- Khôi phục đầy đủ source Tải nhanh và bộ cài đã bị công cụ nén loại nhầm.
- Tải nhanh dùng chung ProcessManager, ToolManager và FileVerifier; hỗ trợ pause/resume/cancel cây tiến trình thật.
- Tác vụ Tải nhanh chỉ hoàn thành sau khi file đầu ra vượt qua xác minh media.
- Chặn hai yêu cầu Tải nhanh đồng thời và giữ lịch sử tác vụ bị gián đoạn sau khi ứng dụng khởi động lại.
- Thêm source completeness gate để chặn thiếu import, installer, asset, dependency, secret và version không đồng bộ.
- Thêm script nén source 1.2.8 không loại nhầm thư mục installer hoặc src/main/download.

- Sửa lỗi thêm link làm mốc thời lượng Tải nhanh bị đặt lại; hai mốc hiện được tự động lưu.

- Đổi ô giờ trong ngày thành ô nhập mốc thời lượng video HH:MM:SS.
- Loại bỏ AM/PM và giới hạn 24 giờ của input type=time.
- Cho phép nhập số giờ lớn hơn 23 cho video dài.
- Giữ nguyên state bắt đầu, kết thúc và quy trình cắt yt-dlp hiện tại.

# Tubmedia 1.2.7

- Sửa lỗi HTTP 403 khi kiểm tra bản phát hành aria2 và các công cụ trên GitHub.
- Thêm User-Agent, Accept và phiên bản GitHub API đúng chuẩn.
- Gộp các yêu cầu kiểm tra đang chạy và cache kết quả trong 30 phút để tránh gọi API lặp lại.
- Tôn trọng Retry-After và X-RateLimit-Reset khi GitHub giới hạn yêu cầu.
- Dùng trang phát hành GitHub làm nguồn dự phòng khi REST API bị giới hạn.
- Không lưu token trong ứng dụng; chỉ dùng GITHUB_TOKEN hoặc GH_TOKEN khi người dùng đã tự cấu hình môi trường.

# Tubmedia 1.2.5

- Thêm mục Dọn dẹp máy riêng trên thanh menu trái.
- Hiển thị dung lượng file rác theo từng hạng mục sau khi quét.
- Phân loại mức độ an toàn: Rất an toàn, An toàn, Cần kiểm tra và Thay đổi hệ thống.
- Đánh giá mức độ cần dọn dựa trên dung lượng tìm thấy.
- Khóa nút xóa cho đến khi hoàn tất một lần quét đúng với phạm vi và hạng mục đang chọn.
- Hiển thị dung lượng ổ đĩa trước/sau, số mục đã xử lý, bị khóa và lỗi.
- Giữ danh sách đường dẫn cho phép và bảo vệ Desktop, Documents, Downloads, Videos, Zalo Received Files cùng dữ liệu dự án.

# Tubmedia 1.2.4

- Đổi hai ô bắt đầu và kết thúc sang bộ chọn thời gian trực quan có giờ, phút và giây.
- Thêm Quét thông minh toàn bộ máy cho các vị trí Temp, cache, crash report và Thùng rác được cho phép.
- Phạm vi toàn máy quét nhiều hồ sơ Windows và ổ đĩa cố định nhưng chỉ thống kê trước khi người dùng xác nhận dọn.
- Giữ hàng rào an toàn: không quét xóa tùy tiện Desktop, Documents, Downloads, Pictures, Videos, Zalo Received Files hoặc dữ liệu dự án.
- Bổ sung kiểm thử và verifier cho time picker, phạm vi wholeMachine và PowerShell helper.

# Tubmedia 1.2.3

- Sửa Trung tâm cập nhật: ghi chú phát hành dễ đọc và nút đúng trạng thái.
- Tích hợp Dọn dẹp an toàn ổ hệ thống.
- Tích hợp Tải nhanh 1 video và tải theo khoảng thời gian.

# Tubmedia 1.2.0

## Hardening audit 27/07/2026

- Chế độ tải **nguồn cao nhất** mặc định không còn giới hạn 1080p, H.264 hoặc MP4.
- Remux/CapCut không còn xóa tệp MP4 trùng tên; tự tạo tên đầu ra không xung đột.
- Mute-only dùng stream copy, không mã hóa lại video.
- `allowUpscale=false` thực sự không phóng video; mặc định fit + padding và không crop mất nội dung.
- Cleanup chỉ xóa thư mục cache có ownership marker hợp lệ; giữ quarantine và tệp lạ của người dùng.
- Restore bị chặn khi còn queue/process, kiểm tra schema, integrity và foreign key trước commit rồi relaunch.
- State machine backend chặn transition trái phép và không cho job thiếu executor hoàn tất giả.
- Phân tích media phân biệt 10-bit SDR với HDR, bổ sung rotation, SAR/DAR và VFR.
- Tool update từ chối binary không có SHA-256.
- Khôi phục đầy đủ identity/NSIS assets để release gates tự chứa và có thể kiểm tra.

## FIX11 — retry yên lặng, ổ gốc Windows và nhớ đường dẫn

- `JOB_RETRY_SCHEDULED` và `COOKIE_RETRY_SCHEDULED` là trạng thái tự thử lại, chỉ còn trong nhật ký thông tin và không chiếm Trung tâm lỗi cố định.
- Lỗi thật sau khi hết số lần thử vẫn hiện bằng `JOB_FAILED` với toàn bộ chi tiết kỹ thuật.
- Không gọi `mkdir` lên ổ gốc Windows đã tồn tại, sửa `EPERM: operation not permitted, mkdir 'E:\'` khi chọn trực tiếp ổ đĩa.
- Hộp chọn thư mục mở lại tại đúng đường dẫn đang hiển thị trong trường.
- Ghi nhớ riêng đường dẫn tải, tạm, nguồn ghép và thành phẩm giữa các lần mở ứng dụng.
- Danh sách hoặc quy trình mới kế thừa đường dẫn vừa chọn gần nhất thay vì quay về Downloads.

## FIX10 — tự sửa timestamp ghép và hiển thị chi tiết lỗi trong đúng quy trình

- Sửa trường hợp MP4 ghép bằng stream-copy báo thời lượng phi thực tế như 1.507.876 giây dù tổng nguồn chỉ khoảng 4.004 giây.
- Khi xác minh phát hiện timestamp/container bất thường, Tubmedia không quarantine ngay mà remux từng nguồn để đưa timeline về 0, concat lại đúng một lần rồi mới kiểm tra lần cuối.
- Danh sách concat ghi rõ thời lượng dự kiến của từng video để không cộng dồn sai mốc thời gian.
- Bộ phân tích ưu tiên thời lượng luồng video khi duration của container lớn bất hợp lý.
- Kiểm tra mẫu đầu/giữa/cuối dùng thời lượng dự kiến khi metadata đầu ra bị phóng đại, tránh seek đến vị trí không tồn tại.
- JOB_FAILED nay lưu metadata đầy đủ: mã lỗi, giai đoạn, thời lượng dự kiến/thực tế, đường dẫn pending/quarantine và thông tin từng video nguồn.
- Thêm khung “Chi tiết lỗi của quy trình” ngay trong đúng thẻ ghép, luôn hiện thời gian, mã lỗi, mã sự kiện, job ID, nội dung, JSON kỹ thuật và nút sao chép/mở nhật ký.

## FIX6 — lỗi cố định, cookies yên lặng và ghép ổn định

- Thêm Trung tâm lỗi cố định ở góc dưới: luôn giữ lỗi mới nhất, có mã sự kiện, sao chép chi tiết và mở Nhật ký.
- Hiển thị nguyên nhân xác minh thành phẩm chính xác trước khi chuyển tệp vào quarantine.
- Kiểm tra đầu/giữa/cuối bằng ffprobe riêng từng điểm và tự giải mã một frame bằng FFmpeg khi seek packet không ổn định; thử xác minh lại sau khi file được flush.
- GitHub Release API HTTP 403 tự chuyển sang URL chính thức và chỉ ghi log thông tin, không spam cảnh báo.
- Tắt kiểm tra cập nhật ứng dụng tự động mặc định; biểu tượng cập nhật không còn xoay nền, vẫn giữ nút kiểm tra thủ công.
- Mỗi trạng thái có màu riêng; mục Mức xử lý song song dùng tông xanh khi hợp lý.
- Cookies chỉ cảnh báo khi một lần tải thực sự bị chặn; lưu thành công thì đóng yên lặng, không lặp thông báo.
- Gộp thư mục/cấu hình hiệu năng thành 1–2 hàng nhỏ ở cả tải và ghép.
- Thanh cuộn chính giữ lớn; thanh cuộn con ẩn và chỉ hiện khi rê chuột hoặc focus.

## FIX4 – Bundled FFmpeg payload

- Sửa cổng chuẩn bị công cụ chỉ kiểm tra FFmpeg trong PATH nhưng không sao chép vào payload installer.
- Bắt buộc yt-dlp, FFmpeg và FFprobe tồn tại vật lý trong thư mục `tool` trước khi đóng gói.
- Thêm kiểm tra payload và unit test chống tái diễn.

## Tối ưu ghép và chuẩn hóa

- Chuyển sang pipeline chuẩn hóa thông minh: phân tích nguồn song song, chỉ mã hóa clip lệch chuẩn.
- Ghép trực tiếp bằng stream copy khi nguồn tương thích.
- Khi chỉ khác container/timestamp, remux nhanh rồi ghép lại thay vì mã hóa toàn bộ.
- Chuẩn hóa và remux song song theo giới hạn tài nguyên; có cache bền vững theo dấu vân tay tệp.
- Tự chọn NVENC khi FFmpeg đã xác minh encoder, tự quay về CPU nếu runtime GPU lỗi.
- Sửa preset CPU/NVENC để không truyền preset không hợp lệ.
- Giữ đúng tỷ lệ, SAR 1:1 và không tạo viền đen ngoài ý muốn.

## Giao diện và tiến trình

- Thiết kế lại thẻ nhận diện “Phát triển bởi Đình Duy · Tubmedia” với hệ chữ rõ, khoảng cách cân đối và responsive sạch.
- Giữ toàn bộ sửa lỗi tiến trình, tab danh sách/quy trình, tooltip, trạng thái công cụ và nhớ đường dẫn từ 1.1.0.
- Mọi hàng tiến trình đều có icon xóa cố định và hai lựa chọn: chỉ xóa khỏi danh sách hoặc xóa đúng tệp đầu ra.
- Backend từ chối xóa thư mục khi người dùng chọn xóa tệp, tránh thao tác nguy hiểm ngoài ý muốn.

## Phát hành và cập nhật

- Mặc định 2 quy trình ghép đồng thời; cấu hình tài nguyên vẫn cho phép giảm về 1 trên máy yếu.
- Build kiểm tra thực thi yt-dlp, FFmpeg và FFprobe ngay trong payload cài đặt.
- NSIS tự đóng ứng dụng cũ trước khi ghi đè và hỗ trợ `--force-run` từ updater.
- Đóng gói `app-update.yml`; build chính thức tạo `latest.yml` chứa SHA-512 và kích thước installer cho GitHub Releases.

# Tubmedia 1.1.0 — Cập nhật tổng hợp giao diện, tiến trình và hệ thống cập nhật

- Sửa đồng bộ trạng thái hoàn tất, tốc độ không xác định và thứ tự tác vụ.
- Thêm tab riêng cho từng danh sách tải và quy trình tải–ghép.
- Thêm mở rộng chi tiết, nút xóa nhất quán, đường dẫn rút gọn và responsive layout.
- Kế thừa đường dẫn gần nhất khi tạo danh sách hoặc quy trình mới.
- Chỉ hiện nút cập nhật công cụ khi phát hiện phiên bản mới.
- Cấu hình GitHub updater để tạo metadata cập nhật cho các bản sau.
- Giữ toàn bộ hotfix tỷ lệ khung hình của 1.0.1.

# Tubmedia 1.0.1 — Hotfix tỷ lệ khung hình khi ghép

- Sửa lỗi video nguồn đúng tỷ lệ nhưng video ghép bị thu nhỏ và xuất hiện viền đen bốn phía.
- Clip cùng tỷ lệ nhưng khác độ phân giải nay được scale lấp đầy đúng canvas đích, không giữ kích thước nhỏ rồi pad nền đen.
- Clip khác tỷ lệ được scale-to-fill và crop cân giữa thay vì đóng viền đen vào thành phẩm.
- Bổ sung kiểm thử hồi quy cho nguồn 720p ghép vào canvas 1080p và nguồn 4:3 ghép vào canvas 16:9.

# Tubmedia 1.0.0 — Bản ổn định chính thức

- Đồng bộ bài kiểm thử phát hành: `npm run dist` tạo installer chính thức cục bộ qua `dist:official`, còn `release:windows` dành riêng cho gói cập nhật có máy chủ HTTPS, YML và blockmap.
- Chuyển phiên bản từ Release Candidate sang bản ổn định `1.0.0`.
- Giữ nguyên toàn bộ sửa lỗi đã được xác nhận ở RC9: kiểm tra cập nhật phản hồi nhanh, giao diện tiến trình/nhật ký gọn, công cụ tự sửa và installer nâng cấp tại chỗ.
- Installer chính thức dùng tên `Download video Tubmedia-Setup-1.0.0-x64.exe`.
- Gỡ cài đặt chỉ xóa thư mục chương trình, không xóa video thành phẩm hoặc thư mục đầu ra do người dùng chọn.
- Dọn sạch hai cảnh báo NSIS: bổ sung thông tin bản quyền và loại biến Start Menu không dùng.
- Thêm cổng `verify:stable` và lệnh `npm.cmd run dist:official` để build bản phát hành ổn định theo một quy trình duy nhất.
- Khi chưa cấu hình máy chủ HTTPS, Trung tâm cập nhật phản hồi ngay và không giữ giao diện ở trạng thái chờ.

# Tubmedia 1.0.0-rc.9

- Kiểm tra cập nhật của installer thử nghiệm không còn chờ mạng khi chưa có `app-update.yml` hoặc URL máy chủ.
- Giới hạn kiểm tra thủ công tối đa 8 giây và kiểm tra nền tối đa 5 giây.
- Gộp các lượt kiểm tra đồng thời để không gửi nhiều yêu cầu cập nhật trùng nhau.
- Dịch vụ `electron-updater` được nạp lười, chỉ khi thực sự có nguồn cập nhật hợp lệ.
- Nếu máy chủ phản hồi muộn, giao diện thoát trạng thái chờ và kết quả vẫn được theo dõi ở nền.

# Changelog

## 1.0.0-rc.8 — Windows installer version fix

- Chuyển phiên bản SemVer có hậu tố RC sang `VIProductVersion` bốn nhóm số hợp lệ cho NSIS.
- Ví dụ `1.0.0-rc.8` được ghi vào Windows file metadata dưới dạng `1.0.0.8`, trong khi tên installer và phiên bản hiển thị vẫn giữ `1.0.0-rc.8`.
- Thêm kiểm thử và release gate để bản beta/RC sau này không thể làm NSIS lỗi `invalid VIProductVersion format`.
- `dist:nsis-safe` tự sửa và xác nhận bộ công cụ bắt buộc ở chế độ nghiêm ngặt trước khi tạo `win-unpacked`, tránh installer thiếu FFmpeg khi build từ source sạch.

# 1.0.0-rc.6

- Dọn sạch 7 lỗi ESLint còn lại: URL globals, require-await, unused import và consistent type imports.
- Không thay đổi logic tải, ghép, updater, database hay giao diện.

## 1.0.0-rc.4 — Đồng bộ kiểm thử bootstrap công cụ

- Cập nhật bài test khởi động theo API mới `ensureRequiredReady()`.
- Kiểm tra đúng thứ tự: công cụ bắt buộc được kiểm tra/tự sửa trước, công cụ tùy chọn được kiểm tra sau.
- Không thay đổi logic runtime tải, ghép, cập nhật hoặc dữ liệu người dùng.

## 1.0.0-rc.3 — Tự cài công cụ bắt buộc và đóng gói đầy đủ

- `npm run dev` tự kiểm tra và tải `yt-dlp`, `ffmpeg`, `ffprobe` vào thư mục `tool` nếu máy chưa có.
- Mọi thao tác tải/ghép sẽ chờ một lượt sửa công cụ duy nhất thay vì báo lỗi ENOENT ngay.
- Bộ cập nhật công cụ có đường tải trực tiếp chính thức khi GitHub Release API lỗi hoặc bị giới hạn.
- Tải gói công cụ tự thử lại tối đa 3 lần và dọn file tải dở giữa các lần.
- Build installer bắt buộc xác minh `yt-dlp.exe`, `ffmpeg.exe`, `ffprobe.exe` đã được đóng gói; không thể phát hành installer thiếu công cụ.
- PowerShell nhận diện cả công cụ trong `tool` và công cụ đã cài trong PATH.

## 1.0.0-rc.2 — Sửa tương thích Electron Updater ESM/CommonJS

- Sửa lỗi main process không khởi động do named import `autoUpdater` từ gói CommonJS `electron-updater`.
- Chuyển sang cầu `createRequire(import.meta.url)` tương thích ổn định với main process ESM.
- Chỉ nạp updater trong bản đã đóng gói; dev mode không còn tải dependency cập nhật lúc khởi động.
- Nếu updater không thể nạp, ứng dụng vẫn mở bình thường và Trung tâm cập nhật hiển thị trạng thái vô hiệu hóa thay vì làm sập app.
- Bổ sung unit test và release verification chống tái phát lỗi module interop.

# Changelog

## 0.10.1 — Hoàn thiện source test và giữ đúng bitrate khi chuẩn hóa

- Khôi phục đầy đủ `installer/identity.json` và `installer/video-studio-pro.nsi` trong source để kiểm thử nâng cấp và quy trình tạo installer không còn thiếu tệp.
- Giữ nguyên định danh Tubmedia, khóa Registry và cơ chế tự tìm `InstallLocation` khi cập nhật tại chỗ.
- Khi cấu hình giữ dung lượng phải mã hóa lại, dùng bitrate trung bình đã tính từ toàn bộ nguồn ghép thay vì bị tụt về bitrate riêng thấp hơn của một video.
- Bổ sung kiểm tra `verify:v0101` cho định danh installer và chính sách bitrate.

# v0.10.0 — Tải đa nền tảng, giao diện gọn và tự dọn dữ liệu tạm

- Thêm biểu tượng xuất timeline TXT; user tự chọn tên và vị trí bằng hộp thoại Save As.
- Bỏ cơ chế tự sinh timeline phụ trong thư mục thành phẩm.
- Thu gọn thông tin cố định vào disclosure; chuyển thao tác phụ phù hợp thành icon có tooltip/aria-label.
- Mở rộng nhận diện YouTube, Google Drive, TikTok, Facebook, Instagram, X/Twitter, Vimeo, Reddit, Dailymotion, Twitch, SoundCloud và URL generic do yt-dlp hỗ trợ.
- Đánh dấu file bằng mã `[LINK_XXXXXXXXXXXX]`, kiểm tra ffprobe trước khi skip; video trùng tiêu đề nhưng khác link vẫn tải đủ.
- Thêm preset Tải danh sách khuyên dùng bám code tham chiếu: MP4/H.264, 720p–1080p, fallback, aria2c 16 kết nối, 2 fragment và 2 video tải đồng thời toàn app.
- Tách hoàn toàn thiết lập Tải danh sách khỏi nguồn Tải & Ghép.
- Di chuyển `_normalized`, `_quarantine` và concat sang thư mục tạm; thành phẩm MP4 luôn nằm trực tiếp trong output folder user chọn.
- Tự dọn `_normalized`, `_quarantine`, `_yt_tmp`, pending, concat và tệp tải dở sau khi hoàn tất/hủy; khi lỗi giữ clip hợp lệ để thử lại nhanh.
- Dọn thư mục tạm còn sót trong output từ phiên bản cũ ngay khi app khởi động.
- Xóa backup tạm sau khi thay thế thành phẩm atomically thành công.
- Mỗi preset thành phẩm có mục tiêu riêng: ghép nhanh, đồng nhất 1080p, 1440p, 4K/HEVC, theo nguồn, mã hóa nền hoặc CPU tối đa.

# v0.9.8 — Progress Database Crash Fix

- Chặn NaN/Infinity trước khi ghi `queue_jobs.progress`, tránh lỗi `NOT NULL constraint failed`.
- QueueRepository có lớp bảo vệ cuối cùng để progress luôn là số hữu hạn từ 0 đến 100.
- Bỏ qua dòng tiến trình FFmpeg không hợp lệ trong Normalize và Clip.
- Cô lập lỗi callback stdout/stderr để tiến trình media tiếp tục, không làm Electron main process văng.
- Bổ sung test hồi quy database, FFmpeg tracker và callback tiến trình.

# Changelog

## 0.9.7

- Sửa lỗi ghép dừng ở 65% với thông báo `Profile: Main ≠ High`.
- Không còn coi H.264 Profile/Level là điều kiện chặn concat stream-copy.
- Vẫn kiểm tra nghiêm codec, kích thước, FPS, time base, pixel format và cấu trúc âm thanh.
- Trường hợp chỉ khác Main/High sẽ bỏ qua bước mã hóa lại và ghép nhanh bằng `-c copy`.
- Thêm unit test chống tái phát lỗi profile Main/High.

## 0.9.5 — Google Drive tải đúng tệp gốc, không lấy bản preview 200 MB

- Tải & Ghép nhận diện link Google Drive và bắt buộc chọn `format_id=source`, là tệp gốc đã được tải lên Drive.
- Không áp dụng codec, bitrate, độ phân giải hoặc format-sort của Tải danh sách sang Tải & Ghép.
- Nếu Drive không cho phép tải bản gốc, ứng dụng dừng và báo quyền truy cập thay vì âm thầm lấy bản xem trước đã chuyển mã.
- Chính sách cache mới `merge-google-drive-original-source-v5` tự vô hiệu hóa nguồn preview từ các bản cũ.
- Giao diện khuyên dùng cấu hình `Tệp gốc Google Drive · giữ gần dung lượng nguồn`.

## 0.9.3 — Tải H.264/AAC như code tham chiếu và chống 500 MB còn 200 MB

- Tải & Ghép ưu tiên video-only AVC1/H.264 + audio M4A/AAC theo đúng nguyên tắc của code tham chiếu; không lấy nhầm luồng muxed dung lượng thấp.
- Ép container nguồn ghép về MP4 và chỉ remux bằng stream copy, không mã hóa lại sau tải.
- Nâng phiên bản chính sách cache lên `merge-reference-avc-aac-v3`; nguồn cũ chưa đúng chuẩn tự bị loại để tải lại sạch.
- Bổ sung ước lượng dung lượng từ bitrate × thời lượng khi yt-dlp không công bố `filesize`, giúp phát hiện tệp tải nhỏ bất thường.
- Khi buộc phải chuẩn hóa, mỗi video giữ bitrate suy ra từ dung lượng thật của chính nó thay vì dùng một bitrate trung bình thấp áp cho toàn bộ danh sách.
- Đổi cấu hình khuyên dùng thành **Nguyên bản H.264/AAC · giữ gần dung lượng nguồn** và cảnh báo rõ cấu hình 1080p CRF 18 có thể làm tệp nhẹ hơn nhiều.

## 0.9.2 — Giao diện tập trung và thu gọn thông tin cố định

- Thêm một hệ thống hiển thị thông tin thu gọn dùng chung cho trạng thái công cụ, thiết lập tải, khuyến nghị hiệu năng và chất lượng thành phẩm.
- Giữ các nút thao tác quan trọng luôn nhìn thấy; chỉ ẩn phần mô tả, thông số chi tiết và giải thích dài.
- Tự mở chi tiết khi công cụ lỗi hoặc cấu hình có nguy cơ hạ độ nét.
- Bỏ mô tả phụ lặp lại ở sidebar, chân sidebar, topbar và tiêu đề từng danh sách/quy trình.
- Gộp ba thẻ chất lượng trong mỗi quy trình ghép thành một khu duy nhất.
- Cân lại khoảng cách, chiều cao topbar, sidebar, khu tiến trình và bố cục responsive.

## 0.9.1 — Chặn giảm dung lượng nguồn và cân lại logo góc trái dưới

- Tách bộ chọn nguồn cao nhất thành `bv+ba/b` và ưu tiên rõ độ phân giải, FPS, dung lượng, bitrate.
- Xác minh dung lượng thực sau tải với format mà yt-dlp đã chọn.
- Vô hiệu cache chất lượng cũ của cả Tải danh sách và Tải & Ghép.
- Chặn thành phẩm giữ nguồn khi dung lượng giảm bất thường.
- Chuyển thiết lập tải danh sách mặc định sang cao nhất theo nguồn, không giới hạn.
- Thiết kế lại thẻ nhận diện nhà phát triển ở chân sidebar với logo và chữ lớn, cân đối hơn.

## 0.9.0 — Nguồn ghép nguyên chất lượng, mở giao diện nhanh và cập nhật ghi đè

- Tách chính sách tải video nguồn của **Tải & Ghép** khỏi thiết lập tải danh sách toàn cục; chế độ CapCut, giới hạn codec, độ phân giải và bitrate không còn làm giảm nguồn trước khi ghép.
- Tách khóa nguồn/cache theo từng danh sách và từng quy trình trong SQLite. Cùng một link ở **Tải danh sách** và **Tải & Ghép** không còn trỏ vào cùng một bản video; từng lane cũng giữ lịch sử và tệp nguồn riêng.
- Tách rõ hai khu cài đặt thành **Tải danh sách** và **Tải & Ghép**. Cấu hình đầu ra, nhận diện tệp có sẵn và dấu chất lượng không được dùng chéo; chỉ cookies, mạng và các executable yt-dlp/FFmpeg dùng chung.
- Video nguồn cho quy trình ghép luôn chọn bản tốt nhất theo thứ tự độ phân giải, FPS, bitrate và kích thước; giữ video/audio nguồn rồi chỉ chuẩn hóa một lần ở bước ghép khi thật sự cần.
- Lưu dấu `merge-best-source-v1` trong SQLite. Cache từ bản cũ chưa có dấu này được giữ an toàn trong khu cách ly trong lúc tải lại; khi nguồn mới hợp lệ, bản cũ tự được dọn để không chiếm thêm dung lượng.
- Đổi mặc định thành **Giữ nét và dung lượng gần nguồn**; giao diện nói rõ cấu hình chất lượng tại trang Tải & Ghép chỉ áp dụng cho thành phẩm cuối.
- Bootstrap không còn chờ sửa công cụ, đọc 300 dòng log và dò phần cứng Windows đầy đủ mới mở giao diện. Dữ liệu local và cấu hình máy cơ bản hiển thị trước; lịch sử, phần cứng đầy đủ và kiểm tra công cụ tiếp tục ở nền.
- Kiểm tra ba công cụ bắt buộc trước để mở hàng đợi; ffplay và aria2c được kết nối tiếp ở nền.
- Cố định app ID, product name và khóa Registry của installer. Khi phát hiện Tubmedia đã cài, installer tự dùng `InstallLocation` cũ, bỏ trang chọn thư mục và ghi đè đúng ứng dụng cũ.
- Hỗ trợ chuyển tại chỗ từ định danh cũ `com.duyy.video-download-merge-studio-pro`; Windows chỉ còn một mục gỡ cài đặt Tubmedia.
- Thêm `npm.cmd run dist:source-update` để tạo ZIP cập nhật có `package.json`, `src` và các thư mục code ngay ở gốc, không bọc trong thư mục tên phiên bản.

## 0.8.9 — Tạm dừng Windows an toàn khi PID đang kết thúc

- Nhận diện NTSTATUS `-1073741558` (`0xC000010A`, `STATUS_PROCESS_IS_TERMINATING`) và `-1073741813` (`STATUS_INVALID_CID`) là xung đột thời điểm khi tiến trình vừa tự kết thúc, không còn làm IPC `workbench:pause` báo lỗi.
- Tiếp tục bỏ qua an toàn lỗi mở PID Windows `87/1168`.
- Nếu tiến trình cha biến mất sau khi tiến trình con vừa bị suspend, tự resume các tiến trình con đã điều khiển để không để lại FFmpeg/aria2c treo mồ côi.
- Xếp hàng tuần tự lệnh pause/resume cho từng tiến trình và bỏ qua lệnh trùng trạng thái, tránh suspend-count bị cộng nhiều lần khi thao tác nhanh.
- Thêm kiểm thử hồi quy cho đúng PID `42624`, mã lỗi thực tế và script điều khiển cây tiến trình.

## 0.8.8 — Copy từng mốc, theo dõi dung lượng và chống nén thành phẩm quá mạnh

- Mỗi dòng timeline có nút Copy riêng đặt trước mốc; clipboard chỉ nhận đúng `00:00 Ph`, không kèm `Video_001`.
- Bỏ nút copy toàn bộ timeline để user chủ động lấy đúng mốc cần dùng.
- Thêm bảng dung lượng trực tiếp cho từng quy trình: video nguồn đã tải, dữ liệu xử lý tạm hiện còn, video thành phẩm và tổng ba giai đoạn.
- Tự cảnh báo khi thành phẩm nhỏ hơn 55% tổng video nguồn, giúp phát hiện cấu hình đang nén lại quá mạnh.
- Thêm cấu hình **Giữ nét và dung lượng gần nguồn**: stream-copy khi tương thích; khi phải mã hóa lại, dùng bitrate trung bình có trọng số theo thời lượng của toàn bộ nguồn.
- Thêm nút chọn nhanh cấu hình giữ dung lượng khi ứng dụng phát hiện tệp 6–7 GB bị nén xuống khoảng 1–2 GB.
- Cho phép cấu hình tùy chỉnh chọn giữa CRF/CQ và bitrate trung bình nguồn.

## 0.8.7 — CapCut SDR 1080p–2K, timeline gọn và chống giảm nét

- Thêm chế độ tải trực tiếp cho CapCut ở 1080p hoặc 1080p–2K/1440p, MP4 H.264 High, AAC 48 kHz, yuv420p 8-bit, SDR BT.709 và tối đa 60 FPS.
- Nhận diện HDR/10-bit/BT.2020/PQ/HLG và tone-map bằng zscale + Hable chỉ khi user chủ động chọn chế độ CapCut; không tạo tệp Proxy.
- Dùng lại được cache nguồn 4K rồi hạ đúng xuống 2K thay vì tải lại; nguồn dưới 1080p bị báo rõ và không phóng lớn giả.
- Timeline mặc định được lưu trong tiến trình để xem/copy trên giao diện; chỉ tạo `.timeline.txt` khi user bật lựa chọn và loại bỏ hoàn toàn đầu ra CSV/JSON.
- Nút copy chỉ sao chép các dòng `00:00 Ph Video_001`, không kèm tiêu đề, ghi chú hoặc đường dẫn.
- Sửa chuẩn hóa merge để quyết định stream-copy riêng cho video/audio; chỉ audio lệch thì không mã hóa lại video.
- Bổ sung preset 1080p đúng thông số hình của `DownloadAndConcat(2).ts` và hướng dẫn trực tiếp khi cấu hình có nguy cơ hạ độ nét.
- Dọn tệp trung gian do Tubmedia/yt-dlp/aria2/FFmpeg tạo sau khi hoàn tất, nhưng không xóa tệp tùy ý của user trong thư mục tạm.

## 0.8.6 — Luồng ghép độc lập, tiến trình đầy đủ và khôi phục tải cookies

- Tách lane tải danh sách khỏi lane tải–ghép; nguồn của quy trình ghép có worker và giới hạn riêng nên vẫn tải song song khi các danh sách tải đang bận.
- Bổ sung thanh tiến trình ghép riêng với giai đoạn phân tích, đối chiếu tương thích, chuẩn hóa, ghép FFmpeg, kiểm tra thành phẩm và xuất timeline.
- Tiến trình ghép hiển thị phần trăm, tốc độ `x`/FPS, thời gian đã chạy, ETA, thời lượng đã xử lý và vị trí video hiện tại.
- Giữ thanh hoàn tất đứng yên ở 100%; chỉ trạng thái thực sự xử lý mới có vệt sáng.
- Tối ưu tải theo bản code tham chiếu: aria2c 16 kết nối, 2 fragment đồng thời, chunk 10 MB, retry 60/60/30, fallback yt-dlp thường và cập nhật giao diện 300 ms.
- Dùng kiểm tra FFprobe tiêu chuẩn mặc định thay cho giải mã toàn bộ video để giữ tốc độ; kiểm tra chuyên sâu vẫn có thể bật thủ công.
- Một video cần cookies không còn tạm dừng hoặc gán lỗi cho toàn bộ link phía sau; các video khác vẫn tiếp tục tải.
- Tự gỡ trạng thái cookies bị sao chép hàng loạt từ dữ liệu v0.8.5, nhưng giữ nguyên video đã được xác nhận thật sự cần xác thực.
- Phân biệt cookies chưa có với cookies đã hết hạn/không còn được chấp nhận và thông báo rõ cho user.
- Hỗ trợ cookies Netscape, JSON xuất từ trình duyệt và chuỗi Cookie `name=value; ...`; tệp được chuẩn hóa trước khi truyền cho yt-dlp.
- Bỏ qua an toàn lỗi Windows PID 87 khi tiến trình vừa kết thúc trước lệnh tạm dừng; không còn Promise rejection không được xử lý.
- Mọi lỗi cuối cùng của tải, xử lý hoặc ghép đều phát thông báo 3 giây và giữ chi tiết tại trang Tiến trình/nhật ký.

## 0.8.5 — Dừng hiệu ứng thanh tiến trình đã hoàn tất

- Chỉ chạy vệt sáng khi video thực sự đang phân tích, tải, xác minh, xử lý hoặc ghép.
- Video `Đã hoàn tất` và `Đã tải trước đó – đã bỏ qua` giữ thanh tiến trình đứng yên ở 100%.
- Thanh tạm dừng, chờ, lỗi và đã hủy cũng đứng yên để trạng thái trên giao diện phản ánh đúng hoạt động nền.
- Áp dụng đồng nhất tại trang Tiến trình, chi tiết Dự án, danh sách tải và quy trình tải–ghép.

## 0.8.4 — Cookies tự đóng và thông báo 3 giây

- Mọi thông báo nổi, gồm thông tin, thành công, cảnh báo và lỗi, tự đóng sau đúng 3 giây.
- Sau khi xác nhận một trong ba cách thêm cookies, hộp Cookies luôn đóng dù bước tiếp tục hàng đợi phát sinh lỗi riêng.
- Xóa thông báo lỗi xác thực cũ ngay khi cookies đã được xác nhận.
- Bảng hướng dẫn cookies chỉ còn hiện khi tác vụ thực sự đang bị chặn.
- Khi tác vụ chuyển sang chờ chạy lại, mã xác thực nội bộ vẫn được giữ để yt-dlp gắn cookies nhưng bảng cảnh báo cũ biến mất ngay.
- Hành vi được áp dụng giống nhau cho danh sách tải và quy trình tải–ghép.

## 0.8.3 — Bỏ qua video đã tải, UTF-8 và tiến trình gọn

- Ép yt-dlp xuất UTF-8 bằng đối số chính thức và môi trường Python UTF-8 để giữ nguyên tiêu đề, uploader và đường dẫn tiếng Việt.
- Dọn metadata/tên tiến trình chứa ký tự thay thế Unicode do phiên bản cũ lưu sai.
- Tự khôi phục tác vụ `TOOL_NOT_FOUND`/`TOOL_HEALTH_CHECK_FAILED` khi ba công cụ bắt buộc đã sẵn sàng; giữ nguyên các lỗi không liên quan.
- Nhận diện tệp có sẵn theo source/link và media ID; luôn xác minh file trước khi bỏ qua.
- Tệp hỏng hoặc tải dở không được đánh dấu bỏ qua; ứng dụng đưa tệp vào khu cách ly rồi tải lại.
- Lưu trạng thái `skipped`, thông báo `Đã tải trước đó – đã bỏ qua` và đường dẫn đầu ra vào đúng dòng tiến trình.
- Màn hình danh sách chỉ giữ một thanh tổng; trang Tiến trình hiển thị chi tiết các video chạy song song.

## 0.8.2 — Đồng bộ trạng thái công cụ và khóa hàng đợi an toàn

- Chỉ khôi phục hàng đợi sau khi bước tự dò/tự sửa công cụ lúc khởi động hoàn tất.
- Thêm cổng thực thi dùng chung: tác vụ nền chưa được phép chạy khi yt-dlp, FFmpeg hoặc ffprobe chưa sẵn sàng.
- Tuần tự hóa mọi health check để loại bỏ tình trạng nhiều phép kiểm tra đồng thời ghi đè trạng thái tốt.
- Giảm kiểm tra thừa trước khi tải và chỉ quét lại ba công cụ bắt buộc khi cần.
- Chuẩn hóa đường dẫn executable được nhập có dấu ngoặc kép.
- Nhận diện khả năng riêng cho yt-dlp, ffprobe, ffplay và aria2c bằng lệnh an toàn của từng công cụ.
- Sửa nội dung cảnh báo để nêu đúng công cụ lỗi và trạng thái hàng đợi.

## 0.8.1 — Sửa PNG cũ và timeline đúng định dạng dựng

- Bổ sung lại `tubmedia-app-icon.png` hợp lệ để ghi đè tệp hỏng còn sót khi người dùng giải nén source mới vào thư mục phiên bản cũ.
- Timeline TXT dùng đúng mẫu `00:00 Ph Video_001` của quy trình ghép gốc.
- Lưu toàn bộ mốc timeline thực vào tác vụ ghép và xuất chúng trực tiếp trên giao diện sau khi hoàn tất.
- Giao diện phân biệt rõ timeline xem trước (`--:--`) với thời gian thực đã đo bằng ffprobe.
- CSV/JSON giữ metadata đầy đủ trong khi TXT vẫn gọn, tương thích với quy trình dựng hiện tại.

## 0.8.0 — Logo vector, tiến trình thật và đầu ra sản phẩm

- Loại bỏ asset logo giao diện bị hỏng; dùng một hệ logo SVG/vector cho loading, sidebar, thông tin và chữ ký.
- Sửa luồng yt-dlp để không bị `--print` làm mất tải thật hoặc luồng tiến trình.
- Tự sửa công cụ bắt buộc lúc khởi động trên Windows x64.
- Tên video lấy từ metadata nguồn; tiến trình từng video và đường dẫn tệp được lưu vào hàng đợi.
- Tách đầu ra timeline theo tên sản phẩm, tránh ghi đè giữa nhiều quy trình.
- Bỏ trường tên quy trình ghép khỏi giao diện; tên sản phẩm là nguồn tên duy nhất.
- Throttle cập nhật tiến trình để giảm ghi SQLite và giảm giật giao diện.

## 0.7.0 — Nhận diện Tubmedia và giao diện chuyên nghiệp

- Thay icon Desktop, cửa sổ, taskbar, khay hệ thống và trình cài đặt bằng biểu tượng Tubmedia đỏ–trắng nền trong suốt; loại bỏ hoàn toàn viền đen và tạo đủ kích thước ICO cho Windows.
- Thiết kế lại toàn bộ giao diện theo hệ màu Tubmedia đỏ, trắng và trung tính; phân cấp nội dung, khoảng cách, card, biểu mẫu, bảng dữ liệu và trạng thái rõ ràng hơn.
- Sắp xếp lại nhóm nút theo hành động chính, hành động hỗ trợ và thao tác nguy hiểm; các nút xóa được tách màu để giảm bấm nhầm.
- Bổ sung thanh điều hướng dạng dock ở đáy cho cửa sổ hẹp, bố cục thích ứng cho máy tính bảng/cửa sổ nhỏ và vùng chạm tối thiểu phù hợp.
- Thêm chuyển cảnh trang, hiệu ứng trạng thái, tiến trình và hover mượt; tự động tắt chuyển động khi Windows bật chế độ giảm chuyển động.
- Sửa Tạm dừng/Tiếp tục trên Windows bằng điều khiển trực tiếp cả cây tiến trình yt-dlp/FFmpeg; chỉ đổi trạng thái giao diện sau khi hệ điều hành xác nhận thành công.
- Tạm dừng/Tiếp tục từng danh sách và toàn ứng dụng nay chờ kết quả thật, cập nhật theo lô và tránh phát sự kiện giao diện lặp lại.
- Xóa toàn bộ dọn cả dự án ẩn, dữ liệu con, tác vụ không gắn dự án và nhật ký cũ trong SQLite; bổ sung kiểm thử hồi quy.
- Hoàn thiện thêm các nhãn tiếng Việt và sửa nhận diện sai chế độ cookies dán trực tiếp.

## 0.6.3 — Tự kết nối, lưu bền vững và điều khiển toàn ứng dụng

- Tự động nhận diện, kiểm tra và kết nối yt-dlp, FFmpeg, ffprobe, ffplay và aria2c ngay khi mở ứng dụng; giao diện khởi động chờ kết quả thật trước khi báo sẵn sàng.
- Đồng bộ trạng thái công cụ từ tiến trình chính sang toàn bộ giao diện; nút kiểm tra thủ công chỉ còn là lựa chọn kiểm tra lại.
- Tự động lưu cấu hình và nội dung liên kết của từng danh sách tải/quy trình ghép sau khi chỉnh sửa.
- Chế độ nhập thay thế xóa cả mục liên kết và lô nhập cũ trước khi ghi dữ liệu mới, ngăn dữ liệu đã xóa quay lại sau khi mở ứng dụng.
- Xóa từng khu vực sẽ dọn mọi bản ghi cũ/trùng mã từ các phiên bản trước; xóa toàn bộ sẽ xóa cả dự án đang hoạt động, ẩn và đã lưu trữ trong cơ sở dữ liệu nhưng giữ nguyên video trên ổ đĩa.
- Thêm Tạm dừng tất cả, Tiếp tục tất cả và Dừng rồi xóa toàn bộ; các lệnh áp dụng đồng thời cho mọi danh sách tải và mọi quy trình tải–ghép.
- queue:remove chuyển thành thao tác bảo vệ không phát sinh exception khi tác vụ chưa đủ điều kiện xóa, chấm dứt spam log Electron.
- Tiếp tục giữ cookies theo yêu cầu: không đọc hoặc gắn cookies khi mở ứng dụng hay khi tải video công khai.
- Việt hóa các thông báo, trạng thái, nguồn công cụ, nhãn điều khiển và trình cài đặt NSIS.

## 0.6.2

- Thay icon cửa sổ, taskbar, tray và installer bằng biểu tượng Play đỏ lấy từ logo Tubmedia do người dùng cung cấp.
- Sidebar và trang Thông tin dùng đúng wordmark Tubmedia, có biến thể sáng/tối theo giao diện Windows.
- Giữ nguyên cơ chế cookies on-demand của 0.6.1 và toàn bộ backend tải/ghép.

## 0.6.1

- Cookies chuyển sang chính sách on-demand: tải công khai trước, chỉ gắn cookies khi video thật sự yêu cầu xác thực.
- Không tự hiện thông báo cookies khi mở ứng dụng.
- Tự retry kín đáo bằng cookies đã cấu hình trước khi yêu cầu người dùng thao tác.
- Giữ marker cần cookies khi Resume để đúng job tiếp tục bằng thông tin đăng nhập mới.

## 0.6.0 — Tubmedia Red/White Responsive UI

- Đổi tên sản phẩm và file cài đặt thành **Download video Tubmedia**.
- Logo Tubmedia đỏ/trắng trở thành nhận diện chính của cửa sổ, sidebar, About, tray và installer.
- Giao diện sáng/tối tự động theo Windows; vẫn cho phép chọn thủ công trong Cài đặt.
- Thiết kế lại shell, sidebar, topbar, button, form, card, progress, dialog và toàn bộ workflow.
- Sửa tràn/vỡ layout bằng grid tự co giãn, min-width an toàn và breakpoint mới.
- Thiết kế lại Trung tâm công cụ với card gọn, path không tràn, action 2x2 và trạng thái CPU/NVENC riêng.
- Thiết kế lại chữ ký **Đình Duy / Tubmedia** theo phong cách đỏ sang trọng.
- Giữ nguyên backend tải, ghép, cookies, queue, database và CPU fallback của 0.5.1.
- Giữ quy trình NSIS an toàn cho Windows PowerShell 5.1 và sửa UninstallString.

## 0.5.1

- Đặt CPU tự động làm encoder mặc định an toàn.
- H.264 dùng libx264, HEVC dùng libx265.
- Health Check giữ lại trạng thái NVENC runtime không khả dụng để giao diện giải thích rõ.
- Ép NVENC nhưng không khả dụng sẽ tự fallback CPU.
- NVENC lỗi giữa tác vụ sẽ tự retry một lần bằng CPU.
- Resource Profile mặc định và đề xuất theo máy dùng GPU jobs = 0.
- Thêm unit test cho bộ chọn encoder.

## 0.5.0

- Thiết kế giao diện Aurora sáng, hiện đại, responsive; bổ sung animation và vẫn tôn trọng Reduce Motion.
- Thêm Tool Readiness dùng chung trên cả màn hình Tải nhiều danh sách và Tải & Ghép.
- Xác nhận backend hai workflow dùng cùng một ToolManager và đều chạy preflight yt-dlp/FFmpeg/ffprobe trước khi bắt đầu.
- Thêm xóa hoàn toàn từng danh sách hoặc pipeline khỏi ứng dụng, giữ nguyên media/thành phẩm trên ổ đĩa.
- Thêm xóa từng dòng tiến trình và dọn hàng loạt lịch sử Completed/Skipped/Cancelled/Failed an toàn.
- Bảo vệ tác vụ đang chạy và dependency chưa kết thúc khỏi thao tác dọn lịch sử.
- Thêm hộp xác nhận có trạng thái xử lý cho các thao tác xóa.
- Làm mới Sidebar, Topbar, Trung tâm công cụ và trang Giới thiệu.
- Hiển thị nhà phát triển Đình Duy Tubmedia trong ứng dụng và metadata package.
- Đổi theme mặc định của cài đặt mới sang Light; người dùng cũ vẫn giữ theme đã lưu.

## 0.4.0

- Tách hoàn toàn 1–4 danh sách tải và 1–4 pipeline tải-ghép.
- Mỗi khu vực có form, nút theo trạng thái, progress, lỗi và log riêng.
- Bổ sung xóa lịch sử tiến trình và nhật ký theo từng khu vực hoặc toàn ứng dụng.
- Thêm Attention Center nổi bật, spinner/loading state và thông báo thành công cho các thao tác chính.
- Thêm ba cách cookies: trình duyệt, dán trực tiếp Netscape và file TXT.
- Chuyển lỗi Chrome/Edge cookie database lock thành thông báo tiếng Việt có bước xử lý.
- Khóa trường cấu hình của job đang chạy/tạm dừng để tránh hiểu nhầm khi Resume.
- Tách 1–4 pipeline ghép, mỗi pipeline nhận số video tùy ý và Quality Profile độc lập.
- Gỡ menu native File/Edit/View/Window, ẩn menu bar và hoàn thiện animation/responsive/reduced-motion.
- Bổ sung feedback cho lưu cài đặt, kiểm tra máy, tạo/áp dụng khuyến nghị và chọn thư mục.

## 0.3.0

- Chuyển màn hình tải từ hai lane cố định sang 1–4 danh sách động.
- Tách riêng output, temp, queue, progress, lỗi và log cho từng danh sách.
- Thêm scheduler round-robin công bằng giữa các danh sách và giới hạn worker toàn ứng dụng.
- Thêm đề xuất worker theo CPU, RAM, loại ổ đĩa, số list và trạng thái Deep verification.
- Thêm giới hạn chất lượng tải min/max cho resolution, FPS, video bitrate và audio bitrate.
- Thêm codec/container preference và tùy chọn strict/fallback khi nguồn dưới mức tối thiểu.
- Thêm kiểm tra chất lượng bằng ffprobe sau tải và kiểm tra toàn bộ file bằng FFmpeg từ đầu đến cuối.
- File lỗi hoặc không đạt giới hạn bắt buộc được đưa vào quarantine.
- Thêm UI cookies.txt/Chrome/Edge/Firefox tại Settings, Preflight và thẻ lỗi của từng list.
- Lỗi cookies, tool, ổ đĩa hoặc quyền truy cập chỉ Pause list liên quan.
- Thêm circuit breaker cho lỗi mạng/CDN lặp lại để tránh spam hàng loạt lỗi.
- Ghi log vật lý riêng theo project/list và thêm bộ lọc list trong trang Nhật ký.
- Diagnostic bundle bao gồm log, phần cứng, tool, cấu hình đã làm sạch, project và job.
- Giữ Portable Tool Manager, cập nhật/repair/rollback tool từ v0.2.2.

## 0.2.2

- Tự nhận thư mục portable `tool` cạnh source/app.
- Thêm Health Check cho `ffplay`.
- Thêm Sửa chữa tất cả, Cập nhật tất cả, mở folder tool và rollback theo package.
- Cập nhật FFmpeg/ffprobe/ffplay đồng bộ cùng một bộ.
- Backup, kiểm tra file mới, Health Check sau cài và rollback tự động.
- Đóng gói folder `tool` vào installer.

## 0.2.1

- Thêm phát hiện cookies và Pause queue theo danh sách.
- Thêm worker tổng toàn ứng dụng, fragment và aria2c connections.
- Thêm kiểm tra cấu hình máy và đề xuất hiệu năng.

## 0.2.0

- Thay UX project-first bằng hai workflow trực tiếp.
- Thêm hai lane download A/B chạy song song, output độc lập.
- Thêm WorkbenchService và IPC contract chuyên biệt.
- Thêm fair scheduler theo lane và per-lane worker limit.
- Thêm source cache materialization giữa hai folder.
- Thêm remux MP4 không giảm chất lượng khi khả dụng.
- Smart Merge chọn source canvas thật lớn nhất và FPS cao nhất, không tạo canvas giả.
- Thêm Renderer Error Boundary và màn hình bootstrap error.

## 1.0.0-rc.1 — Release candidate chuyên nghiệp

- Tối ưu renderer bằng batching tiến trình/log/queue, lazy route, bỏ StrictMode trong dev và giảm polling khi cửa sổ ẩn.
- Thiết kế lại thông báo với enter/exit hai frame, thời gian theo mức độ, pause khi hover và lỗi quan trọng không tự biến mất.
- Hoàn thiện giao diện nền đen ánh đỏ và trắng ánh đỏ; giảm backdrop-filter/animation nặng khi xử lý media.
- Thêm Trung tâm cập nhật dùng electron-updater: kiểm tra định kỳ, tải nền, chặn cài khi đang chạy tác vụ và sao lưu trước nâng cấp.
- Chuyển release production sang electron-builder NSIS có latest/beta metadata và blockmap cập nhật vi sai.
- Giữ nguyên appId/GUID để nâng cấp tại chỗ và giữ userData.
- Queue dùng scheduler không chồng tick, giảm polling khi rảnh và bỏ thông báo DISK_FULL trùng lặp.
- Ngăn Windows ngủ trong lúc có tác vụ thực sự chạy; tự trả chế độ ngủ khi hàng đợi rảnh.
- Dọn file log theo retention và chỉ giữ 5 backup tự động gần nhất trước cập nhật.
- Tăng cường sandbox: từ chối permission web và chặn webview.

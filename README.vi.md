# SketchUp MCP

[English](README.md) | **Tiếng Việt**

![SketchUp MCP: hỏi bằng ngôn ngữ tự nhiên, AI làm việc trực tiếp trong mô hình SketchUp](docs/images/hero.png)

SketchUp MCP cho phép Claude làm việc trực tiếp trên mô hình SketchUp đang mở. Bạn hỏi bằng ngôn ngữ tự nhiên (tiếng Việt, tiếng Anh hay ngôn ngữ nào cũng được), Claude sẽ đọc mô hình, bóc khối lượng theo tag hoặc vật liệu, dựng hình, gán vật liệu và tag, chụp ảnh để tự kiểm tra, xuất ảnh và xuất file. Gồm hai phần: một extension cho Claude Desktop (`.mcpb`, chạy bằng Node.js có sẵn trong Claude Desktop) và một plugin Ruby nhỏ cho SketchUp (**SU MCP Bridge**). Không cần cài Python hay Node.js.

Phiên bản 1.10.0 (menu, thông báo và mô tả công cụ bằng tiếng Anh). Bản đầy đủ và cập nhật nhất của tài liệu này là [README.md](README.md) (tiếng Anh). Dự án có trên [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.2ez4gcx/sketchup-mcp) chính thức với tên `io.github.2ez4gcx/sketchup-mcp`.

## Tính năng

40 công cụ, đơn vị chiều dài là mm (diện tích m², thể tích m³, góc theo độ, trục Z hướng lên):

| Nhóm | Công cụ |
|---|---|
| Đọc & thống kê | `ping`, `model_info`, `list_tags`, `list_components`, `list_materials`, `selection_info`, `quantity_takeoff`, `interior_takeoff`, `check_model`, `check_design` |
| Dựng hình & chỉnh sửa | `create_box`, `create_shape` (đa giác + pushpull), `create_lines`, `insert_component`, `insert_furniture`, `furnish_room`, `transform_entities`, `set_material`, `set_tag`, `setup_tags`, `make_group`, `create_room`, `purge_unused`, `delete_entities`, `select_entities`, `undo` |
| Góc nhìn, ảnh & file | `set_view`, `create_scenes`, `screenshot`, `export_png`, `export_file`, `export_for_render`, `export_web_walk`, `plan_symbols`, `elevation_symbols`, `save_model`, `open_model`, `new_model` |
| Chạy Ruby | `run_ruby` |
| Cài đặt | `install_sketchup_bridge` |

- **Đặt tag chuyên nghiệp**: Claude đặt tag như bảng vật liệu hoàn thiện, dạng `MÃ-số mô tả` (vd `FL-01 Sàn gỗ kỹ thuật sồi 12mm`, `WL-02 Ốp gỗ veneer óc chó`, `CL-01 Trần thạch cao phẳng`): mỗi quy cách một tag, nên mỗi tag là một dòng trong bảng khối lượng. Bộ mã gồm sàn (`FL`), len chân tường (`SK`), tường hoàn thiện (`WL`), vách ngăn (`PA`), trần (`CL`), phào chỉ (`CO`), cửa đi (`DR`), cửa sổ (`WN`), vách kính (`GL`), đồ gỗ đóng tại chỗ (`JN`), nội thất rời (`FN`), đèn (`LT`), thiết bị vệ sinh (`SN`), thiết bị (`EQ`), rèm (`CU`), trang trí (`DE`), kết cấu hiện trạng (`EX`) và tham chiếu (`RF`). Mỗi tag nằm trong folder theo hạng mục (SketchUp 2021 trở lên) và có màu theo hạng mục, xem bằng nút *Color by tag* trong bảng Tags. Nếu mô hình đã có quy ước tag riêng thì Claude làm theo quy ước đó.
- **Bảng khối lượng nội thất** (`interior_takeoff`): mỗi tag một dòng, đúng đơn vị của hạng mục, đo trên bề mặt thật của mô hình. Sàn: các mặt nhìn lên cộng cổ bậc và thành bục giữa chúng (cầu thang gồm mặt bậc và cổ bậc). Trần: mặt dưới cộng thành giật cấp và mặt lộ ra của hộp trần, phần dốc tính theo diện tích thật. Tường hoàn thiện: một mặt của từng tấm tường cộng cạnh quay và má cửa (thành hốc, tấm ốp quay vào ô cửa, đầu và bậu cửa); vách ngăn và kính: một mặt. Len và phào tính mét dài theo chiều dài thật (đoạn có cạnh quay hoặc dựng bằng Follow Me, len chạy theo cầu thang). Rèm tính rộng x cao, kết cấu hiện trạng tính m³, còn lại đếm số cái. Mỗi dòng diện tích có phần diễn giải: tổng trước khi trừ, các ô mở đã trừ, phần mặt đứng hoặc má cửa cộng thêm. `rules: "vn"` áp dụng cách đo ở Việt Nam (ô mở dưới 0,25 m² không trừ, ba chữ số thập phân); ngưỡng và số chữ số cũng đặt riêng được, và `surfaces: "main"` bỏ phần mặt đứng và má cửa. Khối lượng các phòng cộng lại đúng bằng dòng tổng. Cảnh báo: phần hình chưa nằm trong vật thể có tag, cả phòng vẽ thành một khối, vật thể trên tag đang ẩn, lớp hoàn thiện vẽ hai lần cùng chỗ, cửa đứng trong tường chưa khoét. Phần đối chiếu so sàn với trần từng phòng, và so số `create_room` đã dựng với số đo hiện tại. Có thể lưu ra file CSV để mở bằng Excel. `compare_with` nhận file CSV của lần bóc trước và liệt kê những gì đã thay đổi: dòng thêm, dòng mất, dòng tăng, dòng giảm, theo từng dòng và từng phòng, kèm các cột so sánh trong file CSV mới.
- **Khối lượng theo phòng**: gom vật thể của mỗi phòng vào một group đặt tên phòng và không gắn tag (vd `Phòng khách`; group lồng nhau cho ra `Tầng 2 / Phòng ngủ 1`), rồi dùng `by_room` để chia mỗi dòng theo phòng. File CSV khi đó có thêm một cột cho mỗi phòng cạnh cột tổng. `make_group` dùng để tạo group phòng.
- **Dựng phòng một lần** (`create_room`): cho đường bao phòng (mặt trong của tường thô), chiều cao và vật liệu hoàn thiện, Claude dựng lớp sàn, mỗi đoạn tường một tấm hoàn thiện có khoét cửa đi và cửa sổ, tấm trần, len chân tường (ngắt ở cửa), cánh cửa và kính, tất cả đều có tag và tên, gom trong group phòng. Mỗi tấm tường bám theo tường của nó, nên phòng có tường xiên vẫn đo và kiểm tra đúng. Một bức tường điểm nhấn có thể dùng vật liệu khác, một cạnh mở có thể bỏ trống không dựng tường, và ô mở có thể có chiều sâu má cửa: khi đó hai má, đầu và bậu cửa được ốp bằng lớp hoàn thiện của tường.
- **Kiểm tra sức khỏe mô hình** (`check_model`, `purge_unused`): phần hình nằm ngoài group hoặc chưa có tag, mặt thô bị gắn tag, khối bị lộn mặt hoặc mặt quay lẫn lộn, bản sao chồng lên nhau (làm khối lượng gấp đôi), cạnh thừa và cạnh quá ngắn, component/vật liệu/tag không dùng, texture và component nặng, vật thể bị ẩn, tag không theo mã chuẩn. `purge_unused` dọn dẹp nhưng giữ lại các tag chuẩn còn trống đã tạo bằng `setup_tags`.
- **Scene hồ sơ** (`create_scenes`): mặt bằng bố trí, mặt bằng trần (cùng hướng với mặt bằng, có tường và cửa làm mốc), mặt bằng lát sàn, 4 mặt đứng và một phối cảnh tầm mắt cho mỗi phòng, và mặt bằng theo tầng khi các phòng được gom theo tầng. Các mặt cắt nằm trên một tag ẩn riêng (vẫn cắt bình thường) và mặt bằng trần có style riêng với thiết lập hiển thị của bạn và bật X-ray. Chạy lại thì thay thế các scene nó đã tạo cho cùng loại và cùng phòng; scene riêng của bạn, góc nhìn, style và tag giữ nguyên. Tên scene đặt được bằng bất kỳ ngôn ngữ nào.
- **Bố trí nội thất cả phòng trong một bước** (`furnish_room`), dành cho người không chuyên: nói đó là phòng gì (khách, ăn, bếp, ngủ, ngủ master, tắm, làm việc), cho 4 góc phòng, vị trí cửa đi và cửa sổ; đồ đạc được chọn, định kích thước và đặt theo quy tắc bố trí — đầu giường tựa tường không có cửa nếu có tường phù hợp, sofa đối diện TV, chừa 1 m trước mỗi cửa, không đặt đồ cao trước cửa sổ, rèm ở cửa sổ. Công cụ đưa ra phương án kèm các giả định trước, bạn đồng ý rồi mới dựng. Có 5 phong cách màu: hiện đại ấm, Bắc Âu, Japandi, sang trọng tông tối, Đông Dương.
- **Nội thất chi tiết** (`insert_furniture`, 23 món): giường, tab đầu giường, tủ áo, bàn ghế ăn, tủ bếp có chậu rửa, bếp và tủ lạnh, đảo bếp, kệ TV, thảm, đèn, bồn cầu, tủ lavabo, buồng tắm, bàn làm việc, rèm, tranh; và từ bản 1.5: sofa tay vuông có nệm và gối, ghế xoay vỏ cong, bàn trà kính tròn, cây ficus trong chậu và gối tựa, dựng bằng lưới mềm theo kích thước bạn cho, mỗi món là một vật thể có tag.
- **Xuất để render** (`export_for_render`): file OBJ kèm texture (giữ cả vật liệu mà mặt kế thừa từ group), camera của các scene và các đèn (tag LT) dạng JSON, cùng một script dựng cảnh trong Blender với Cycles.
- **Đồ nội thất thành ký hiệu mặt bằng 2D** (`plan_symbols`): các món đồ trong mô hình thành block CAD, mỗi loại món một ký hiệu và mỗi món một lần chèn (điểm chèn, góc xoay, có lật hay không), ghi ra DXF hoặc JSON cho [AutoCAD MCP](https://github.com/2ez4gcx/autocad-mcp). Mỗi ký hiệu là hình chiếu bằng thật: đường bao (không phải hình chữ nhật bao), các cạnh nhìn thấy từ trên xuống, và nét cắt của món cao hơn cao độ cắt mặt bằng. Lệnh chỉ đọc mô hình và không cần tag hay tên, nên dùng được cả với mô hình do người khác dựng: một chiếc ghế gồm nhiều group đặt tên theo vật liệu vẫn là một món, các bản sao đã tách thành definition riêng vẫn chung một ký hiệu kể cả khi bị xoay hoặc lật, và các món chỉ lệch nhau vài milimét cũng vậy. Hình xem trước của kết quả hiện ngay trong khung chat. Món chưa có tên được đoán tên theo các phần bên trong hoặc theo hình dạng, có ghi rõ là đoán, và bạn đặt lại tên được mà không phải sửa mô hình. `building: true` thêm tường, cột, cửa và kính cắt ở cao độ mặt bằng, kèm vị trí và bề rộng từng cửa; các tường chạm nhau thành một đường bao kín, tô hatch được ngay.
- **Mặt bằng trần** (`plan_symbols` với `ceiling: true`): đèn, miệng gió, đầu phun, đầu báo và các thiết bị khác trên trần thành block kèm số lượng, xếp vào layer CAD theo hệ (đèn, thông gió, chữa cháy, báo cháy), cùng đường bao và nét giật cấp của trần và cao độ từng phần trần. Các món khác loại hoặc khác tag không bao giờ chung một block. Phòng không có trần riêng thì vẽ mặt dưới của sàn tầng trên. Bản vẽ nằm trùng với mặt bằng (không lật gương).
- **Mặt đứng nội thất** (`elevation_symbols`): cũng các món đó nhìn từ một phía, thành block và lần chèn đặt dọc theo tường và đúng cao độ, xếp từ sau ra trước. Nét bị món phía trước che được bỏ đi: món bị che một phần có block riêng chỉ gồm các nét nhìn thấy (`trim_hidden: false` giữ nguyên cả món). Vách kính và vách tắm kính không che gì; các loại kính khác, như cánh kính của tủ, được coi là đặc.
- **Trang web đi dạo trong mô hình** (`export_web_walk`): một thư mục gồm mô hình dạng glTF và trình xem (three.js), người xem không phải cài gì. Người xem đi lại ở góc nhìn thứ nhất trên máy tính hoặc điện thoại, bị tường và đồ đạc cản lại, mở được cửa, và nhảy tới các góc nhìn bạn đã tạo thành scene. Nếu máy có Blender, `bake: true` thêm bóng mềm và ánh sáng phản xạ. Trang phải chạy qua http, và ai mở được trang thì tải được mô hình.
- **Kiểm tra thiết kế** (`check_design`): chiều cao thông thủy từng phòng và dưới chỗ hạ trần, kích thước tổng của cửa, đồ đạc lấn vào tường, lối đi hẹp, đồ chắn vùng mở cửa (bỏ qua cửa lùa) và tam giác bếp. Các ngưỡng là giá trị tham khảo chung, không phải kiểm tra theo quy chuẩn: hãy đặt theo quy định của dự án.
- **Bóc khối lượng theo tag hoặc vật liệu**: cả mô hình hoặc chỉ phần đang chọn; tổng diện tích mặt, số mặt, chiều dài cạnh, thể tích khối đặc, số lượng component. Lưu ý `face_area_m2` là tổng MỌI mặt (khối đặc gồm mặt trên, dưới, cạnh), không phải diện tích sàn.
- **Chụp ảnh giữ nguyên góc nhìn**: Claude xem ảnh viewport trực tiếp; nếu chụp ở góc khác (iso, top, front...), camera chỉ đổi tạm và được trả lại góc nhìn của bạn sau khi chụp.
- **`run_ruby` là một bước Undo**: khi không có công cụ phù hợp, Claude chạy code Ruby API; cả đoạn code là một bước Undo, lỗi thì thay đổi dở dang được hủy và thông báo chỉ ra dòng bị lỗi.
- **Mỗi lần sửa mô hình là một bước Undo**, tên `MCP: ...` trong menu Edit của SketchUp.
- **`install_sketchup_bridge`**: Claude tự cài/cập nhật plugin vào thư mục Plugins của mọi bản SketchUp đã từng mở (`dry_run` chỉ báo sẽ làm gì).
- **Mặc định an toàn**: vật liệu đã có giữ nguyên màu trừ khi dùng `update_existing=true`; `delete_entities` chỉ xóa theo id; khi quá thời gian chờ, thông báo cho biết lệnh có thể đã chạy để tránh làm lại gây trùng hình.
- **Menu SketchUp** (*Extensions > SU MCP Bridge*): `Start server`, `Stop server`, `Status`, `Open log file`, `Change port...`.

## Demo

![Pavilion dựng từng bước bằng các tool SketchUp MCP](docs/images/demo.gif)

Pavilion demo này được dựng hoàn toàn bằng các tool MCP (`create_box`, `create_shape`, `run_ruby`, `set_material`, `set_tag`), sau đó kiểm tra bằng `screenshot` và `quantity_takeoff` - tổng cộng 82 lần gọi tool.

## Cách hoạt động

```
Claude Desktop
    |  MCP qua stdio
    v
sketchup-mcp-1.10.0.mcpb        MCP server Node.js, chạy bằng Node có sẵn trong Claude Desktop
    |  TCP 127.0.0.1:9876 (chỉ trong máy)
    v
SU MCP Bridge                  plugin Ruby trong SketchUp, tự bật khi mở SketchUp
    |  SketchUp Ruby API
    v
mô hình SketchUp đang mở
```

## Yêu cầu

- **Claude Desktop** (bản hiện hành, có mục *Settings > Extensions*), đã đăng nhập tài khoản Claude.
- **SketchUp 2017 trở lên** (bản desktop), đã chạy thử trên SketchUp 2021 và 2023. Mỗi bản SketchUp phải được mở ít nhất 1 lần trước khi cài plugin.
- **Windows 10/11**: đã chạy thử. **macOS**: chưa chạy thử.
- Chỉ khi build từ mã nguồn: Node.js 18 trở lên và npm.

## Tải về

Tải từ [bản phát hành mới nhất](https://github.com/2ez4gcx/sketchup-mcp/releases/latest):

| File | Là gì |
|---|---|
| `sketchup-mcp-1.10.0.mcpb` | Extension cho Claude Desktop (file chính) |
| `su_mcp-1.10.0.rbz` | Plugin SketchUp (SU MCP Bridge), chỉ cần khi cài tay |
| `SketchUpMCP_v1.10.0.zip` | Trọn bộ: extension, plugin, hướng dẫn (HTML + PDF, tiếng Anh và tiếng Việt), câu lệnh mẫu, changelog, giấy phép |
| `SketchUp-MCP-Guide-1.10.0.pdf` | Riêng hướng dẫn tiếng Anh |

## Cài đặt

1. **Cài extension vào Claude Desktop**: *Settings > Extensions* → kéo thả `sketchup-mcp-1.10.0.mcpb` vào cửa sổ, hoặc *Advanced settings > Install Extension...* rồi chọn file → *Install*. Bản này chưa ký số nên Claude có thể cảnh báo *unsigned*: chỉ cài file lấy từ bản phát hành của dự án hoặc tự build. Bản Claude từ Microsoft Store không mở được file `.mcpb` bằng nhấp đúp, hãy cài qua Settings.
2. **Cài SU MCP Bridge vào SketchUp**: trong chat mới, gõ *"Cài SU MCP Bridge vào SketchUp"* (Claude gọi `install_sketchup_bridge`, bấm *Allow*). Hoặc cài tay: *Extensions > Extension Manager > Install Extension* (SketchUp 2017-2020: *Window > Extension Manager*) → chọn `su_mcp.rbz`. Nếu SketchUp không nạp plugin chưa ký số, chọn *Approve Unidentified Extensions* trong Extension Loading Policy (nếu quy định IT cho phép).
3. **Thoát hẳn SketchUp rồi mở lại**, vào *Extensions > SU MCP Bridge > Status* phải thấy `SU MCP Bridge v1.10.0: RUNNING on 127.0.0.1:9876`. Sau đó gõ "Ping SketchUp" trong Claude.

Tùy chọn trong *Settings > Extensions > SketchUp MCP > Configure*: cổng (mặc định 9876) và thời gian chờ mỗi lệnh (mặc định 120 giây). Đổi cổng thì phải đổi cả trong SketchUp (*Extensions > SU MCP Bridge > Change port...*) và khởi động lại SketchUp. Khi cập nhật, luôn cập nhật **cả hai** phần.

Câu lệnh mẫu: [`mcpb/release-docs/vi/CAU_LENH_MAU.txt`](mcpb/release-docs/vi/CAU_LENH_MAU.txt). Hướng dẫn đầy đủ (HTML và PDF) nằm trong file zip của bản phát hành (`vi/HUONG_DAN_SU_DUNG.html` / `.pdf`); mã nguồn: [`mcpb/release-docs/vi/HUONG_DAN_SU_DUNG.html`](mcpb/release-docs/vi/HUONG_DAN_SU_DUNG.html).

## Ứng dụng AI khác (MCP client)

Cài một chạm bằng file `.mcpb` chỉ có trên Claude Desktop. Server là MCP chuẩn (stdio) nên ứng dụng nào chạy được MCP server trên máy đều dùng được, nhưng cần cài **Node.js 18+**.

1. Giải nén file `.mcpb` (thực chất là file zip): `mkdir C:\Tools\sketchup-mcp` rồi `tar -xf sketchup-mcp-1.10.0.mcpb -C C:\Tools\sketchup-mcp` (chạy trong Command Prompt/PowerShell, không dùng Git Bash; hoặc đổi đuôi file thành `.zip` rồi *Extract All*). Server nằm ở `C:/Tools/sketchup-mcp/server/index.mjs`.
2. Khai báo server trong ứng dụng (lệnh `node`, đối số là đường dẫn trên). Cấu hình mẫu cho từng ứng dụng: xem mục **Other MCP clients** trong [README.md](README.md#other-mcp-clients).
3. Cài bridge vào SketchUp như bước 2–3 ở trên, rồi khởi động lại SketchUp.

| Ứng dụng | Trạng thái |
|---|---|
| Claude Desktop | Đã test |
| Claude Code | Đã test (gọi tool, model nhìn thấy ảnh screenshot) |
| Cursor, VS Code (Copilot), Windsurf/Devin Desktop, Codex CLI, ChatGPT desktop (chế độ Codex), Gemini CLI | Cấu hình theo tài liệu chính thức, chưa test |
| ChatGPT bản web | **Không hỗ trợ** (chỉ kết nối MCP server từ xa qua internet) |

Biến môi trường tùy chọn: `SKETCHUP_MCP_PORT` (mặc định 9876) và `SKETCHUP_MCP_TIMEOUT` (giây mỗi lệnh, mặc định 120); nếu ứng dụng có giới hạn thời gian riêng cho mỗi tool, đặt lớn hơn `SKETCHUP_MCP_TIMEOUT`.

Screenshot cần model đọc được ảnh. Nếu máy đã có một SketchUp MCP server khác tên `sketchup`, đặt tên khác cho server này (vd `sketchup-node`) để không bị trùng tool.

## Giới hạn đã biết của bảng khối lượng

Phần mềm đo đúng những gì được vẽ. Nó không biết phần nào bị vẽ thiếu hay vẽ sai chỗ, nên cần đối chiếu khối lượng với bản vẽ trước khi dùng. Các giới hạn đã biết:

- **Ô mở** được nhận ra từ đường bao của tấm. Một mảng vá ở mép tường, hoặc hai phần nhô ra trên cùng một cạnh, có thể bị hiểu là ô mở. Ô mở bị đường nối tấm cắt ngang không hiện trong phần diễn giải (khối lượng vẫn đúng).
- **Mặt bên lộ ra** (mặt bên hộp trần, thành bục) được tính khi không có gì nằm trong 50 mm phía trước và khoảng trống phía trước nằm trên một mặt sàn. Cạnh của lớp sàn dày đến 100 mm (lớp hoàn thiện dày, bục thấp) chỉ được tính khi nằm trên sàn hoàn thiện (tag có mã FL). Mỗi lần bóc thử tối đa 4000 mặt; kết quả cho biết số mặt bị bỏ qua.
- **Tường đổi hướng** (cong, gãy khúc, chữ L, chữ U) vẽ thành một khối đặc có bề dày đều được đo theo hai mặt dài của nó: lớp hoàn thiện lấy mặt nhìn vào phòng, vách ngăn lấy trung bình hai mặt. Khi không phân biệt được hai mặt, khối đó được đo bằng một nửa tổng mặt đứng, hoặc không đo nếu dày như cả căn phòng; dòng đó có ghi chú.
- **Các phòng trùng tên** là một phòng khi các group của chúng chồng lên nhau; sàn, trần hoặc một bức tường nằm trong group riêng được tính vào đúng phòng của nó. Nếu nằm ở chỗ khác nhau hoặc khác tầng thì được tách thành `Phòng ngủ` và `Phòng ngủ (2)`, kèm cảnh báo.
- **So sánh hai lần bóc** (`compare_with`) tìm lại một dòng theo tag, rồi theo mã số (`LT-05` đổi phần mô tả). Hãy bóc cả hai lần với cùng quy tắc; kết quả có cảnh báo khi quy tắc khác nhau, và liệt kê các ô khối lượng không đọc được nếu file đã bị sửa.
- Bộ máy đo mới chỉ được thử trên SketchUp 2023 cho Windows.

## Lưu ý an toàn

- **Chỉ trong máy**: bridge chỉ nghe trên `127.0.0.1`, máy khác trong mạng không kết nối được. Từ bản 1.7, mọi lệnh phải kèm mã truy cập mà bridge ghi ra lúc khởi động trong thư mục plugin (`token_<port>.txt`), chỉ tài khoản Windows hoặc macOS của bạn đọc được, nên tài khoản khác trên cùng máy không gửi lệnh được. Chương trình chạy bằng chính tài khoản của bạn thì đọc được file đó, cũng như các file khác của bạn. Muốn tắt bridge trong phiên làm việc này, dùng *Extensions > SU MCP Bridge > Stop server* (lần mở SketchUp sau sẽ tự bật lại). Bridge 1.7 cần server 1.7: luôn cập nhật cả hai phần.
- **Có thể tắt `run_ruby`**: trong Claude Desktop, *Settings > Extensions > SketchUp MCP > Allow run_ruby* (công cụ biến mất; ứng dụng khác: đặt `SKETCHUP_MCP_RUN_RUBY=false`). Trong SketchUp: *Extensions > SU MCP Bridge > Allow Ruby code (run_ruby)*. Nên tắt khi mở mô hình của người lạ: tên đối tượng trong mô hình là văn bản mà AI đọc.
- **Giữ chế độ hỏi xin phép**: không chọn "Always allow" cho `run_ruby`, `delete_entities`, `undo`, `save_model`, `open_model`, `new_model`, `export_file`, `export_png`, `export_for_render`, `interior_takeoff`, `purge_unused`, `create_scenes` (các lệnh này ghi file; file có sẵn chỉ bị thay khi gọi với `overwrite=true`).
- **`run_ruby` chạy code Ruby bất kỳ** trong SketchUp, không giới hạn thời gian. Đọc kỹ code trước khi cho phép; vòng lặp vô hạn sẽ làm SketchUp đứng và phải đóng bằng Task Manager.
- **Mỗi lần sửa là một bước Undo**: sai thì <kbd>Ctrl</kbd>+<kbd>Z</kbd> hoặc nhờ Claude undo.
- **Làm việc trên bản sao** của file dự án; `save_model` không có đường dẫn sẽ ghi đè file hiện tại.
- **Dữ liệu mô hình được gửi cho Claude**: khi bạn hỏi, Claude đọc thông tin mô hình (tên đối tượng, khối lượng, ảnh chụp...) và gửi lên dịch vụ Claude của Anthropic để xử lý. Tuân thủ quy định của tổ chức và khách hàng với dự án cần bảo mật.
- **File log** (*Extensions > SU MCP Bridge > Open log file*) ghi tên lệnh, thời gian và thông báo lỗi, không ghi hình học hay toàn bộ code; nhưng thông báo lỗi có thể trích một phần code `run_ruby`, tên file hoặc tên đối tượng, hãy xem lại trước khi gửi cho người khác.

## Xử lý lỗi thường gặp

| Thông báo (trích nguyên văn) | Nguyên nhân | Cách xử lý |
|---|---|---|
| `Cannot connect to SketchUp at 127.0.0.1:9876. ...` | SketchUp chưa mở, plugin chưa cài hoặc đang tắt. | Mở SketchUp, xem *Status*; chưa có menu *SU MCP Bridge* thì làm lại bước 2; báo `STOPPED` thì bấm *Start server*. |
| `SketchUp did not respond within 120s (command '...'). ... MAY HAVE ALREADY RUN` | Lệnh sửa mô hình chạy quá thời gian chờ, có thể đã chạy xong. | Đừng làm lại ngay. Kiểm tra mô hình, bị trùng thì undo (sau `save_model`, `open_model`, `new_model`, `export_*` hoặc chính `undo` thì kiểm tra file/mô hình, đừng undo). Tăng Timeout trong *Configure* (ứng dụng khác: `SKETCHUP_MCP_TIMEOUT`). |
| `SketchUp did not respond within 120s (command '...'). This command does not modify the model and can be retried` | Lệnh đọc (vd bóc khối lượng mô hình lớn) chưa xong. | Tăng Timeout trước (*Configure*, hoặc `SKETCHUP_MCP_TIMEOUT` ở ứng dụng khác), đợi SketchUp hết bận rồi hỏi lại. |
| `Unsupported command: ...` hoặc `ping` có dòng `warning` | Plugin trong SketchUp cũ hơn extension. | Chạy lại `install_sketchup_bridge`, thoát hẳn và mở lại SketchUp. |
| `Port 9876 is used by another SketchUp window (or another program).` | Đang mở 2 cửa sổ SketchUp. | Đóng cửa sổ kia, bấm *Extensions > SU MCP Bridge > Start server*. |
| `Windows does not allow port 9876 ...` | Cổng nằm trong dải Windows/Hyper-V giữ riêng. | *Extensions > SU MCP Bridge > Change port...*, khởi động lại SketchUp, đặt cùng cổng trong *Configure* (ứng dụng khác: `SKETCHUP_MCP_PORT`). |
| `run_ruby must not call exit/abort (SystemExit) - changes were rolled back` | Code Ruby gọi `exit`/`abort`. | Thay đổi đã được hủy; yêu cầu Claude viết lại không dùng `exit`. |
| `Command '...' HAS RUN in SketchUp but its result could not be sent ...` | Lệnh đã chạy nhưng không gửi được kết quả. | Đừng chạy lại; nhờ Claude kiểm tra bằng `model_info`/`selection_info`. |
| `No SketchUp version that has been opened at least once was found on this machine.` | Chưa tìm thấy thư mục người dùng của SketchUp. | Mở SketchUp một lần rồi đóng, sau đó cài lại, hoặc cài tay `su_mcp.rbz`. |
| Mỗi công cụ SketchUp xuất hiện 2 lần | Còn cấu hình SketchUp MCP cũ (vd mục `"sketchup"`) trong `claude_desktop_config.json`. | Xóa mục đó (*Settings > Developer > Edit Config*) rồi khởi động lại Claude Desktop. |

## Build từ mã nguồn

```bash
cd mcpb
npm install
npm run build     # esbuild + tạo su_mcp.rbz từ ../extension + đóng gói dist/sketchup-mcp-<version>.mcpb
npm test          # smoke test + unit test với bridge giả lập (không cần SketchUp)
npm run release   # build + unit test + ../release/SketchUpMCP_v<version>/ và file .zip (bản PDF cần Microsoft Edge)
```

Phiên bản phải trùng ở 4 chỗ (`mcpb/package.json`, `mcpb/manifest.json`, `extension/su_mcp/main.rb`, `extension/su_mcp.rb`); bridge Ruby giữ cú pháp Ruby 2.2 để chạy trên SketchUp 2017 trở lên. Chi tiết xem [README.md](README.md#build-from-source).

## Cấu trúc thư mục

- `extension/`: bridge Ruby (SU MCP Bridge): `su_mcp.rb` (loader), `su_mcp/main.rb` (server TCP, lệnh, menu, log).
- `mcpb/`: MCP server Node.js đóng gói thành extension Claude Desktop: `src/index.mjs`, `manifest.json`, `scripts/` (build, test, release), `release-docs/en` và `release-docs/vi` (hướng dẫn và câu lệnh mẫu).
- `docs/images/`: ảnh minh họa cho README (ảnh chính, GIF demo, ảnh xem trước khi chia sẻ link).
- `server.json`: thông tin đăng ký trên MCP Registry chính thức.
- `.github/workflows/ci.yml`: build và test trên Windows.
- `.github/workflows/publish-mcp-registry.yml`: publish `server.json` lên MCP Registry (chạy thủ công).

## Ghi công

Một số ý tưởng tham khảo từ [zinin/sketchup-mcp2](https://github.com/zinin/sketchup-mcp2) (MIT); không sao chép mã nguồn. Thư viện bên thứ ba đóng gói trong server được liệt kê trong `THIRD_PARTY_NOTICES.txt` (tạo ra khi build).

SketchUp là thương hiệu của Trimble Inc., Claude là thương hiệu của Anthropic. Dự án này không liên kết và không được hai công ty bảo trợ.

## Giấy phép

Phát hành theo [giấy phép MIT](LICENSE). Copyright (c) 2026 Khuong Doan.

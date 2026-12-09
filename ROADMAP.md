# Lộ trình phát triển SVNEX — SVN Source Control Extension (VS Code & Antigravity)

> Extension tích hợp **Apache Subversion (SVN)** trực tiếp vào panel **Source Control (`Ctrl+Shift+G`)** của **VS Code** và **Antigravity IDE**, mang lại trải nghiệm tương tự Git mặc định, tích hợp **Auto Generate Commit (ưu tiên Gemini)** và **nút mở nhanh TortoiseSVN**.

---

## 1. Mục tiêu & Phạm vi sản phẩm

- **Tương thích đa IDE:** Chạy trên cả **VS Code** và **Antigravity IDE** từ một codebase TypeScript duy nhất (đóng gói `.vsix`, phát hành qua VS Code Marketplace & Open VSX Registry).
- **Trải nghiệm chuẩn Source Control (`Ctrl+Shift+G`):**
  - Giao diện, thao tác Stage/Unstage (`+`/`-`), Diff, Quick Diff ở gutter, File Decorations (`M/A/D/U/C`), Timeline lịch sử file, Status Bar và Input Box commit giống Git nhất có thể.
- **Auto Generate Commit (ưu tiên Gemini):**
  - Nút `✨` ngay trong ô nhập commit message (`scm/inputBox`).
  - Dùng **Gemini** làm provider chính (lưu API Key an toàn qua VS Code `SecretStorage`), kèm fallback tùy chọn qua `vscode.lm` nếu IDE có cung cấp model.
- **Nút mở nhanh TortoiseSVN:**
  - Tích hợp nút mở nhanh các hộp thoại TortoiseSVN (`TortoiseProc.exe`) ngay từ thanh tiêu đề Source Control và menu chuột phải (bao gồm truyền sẵn commit message đã nhập/generate sang hộp thoại Commit của TortoiseSVN).
- **Tinh gọn phạm vi:**
  - Không đưa **Changelists**, **Externals**, hoặc **File Locking** vào các phase cốt lõi (giữ ở Backlog mở rộng nếu sau này cần) để giao diện và codebase sạch, nhanh, dễ bảo trì.

---

## 2. Tech Stack & Công cụ tối ưu

| Thành phần | Lựa chọn | Lý do |
| :--- | :--- | :--- |
| **Ngôn ngữ** | **TypeScript (`strict: true`)** | Chuẩn tối ưu cho VS Code Extension API (`@types/vscode`), kiểm soát chặt kiểu dữ liệu XML và bất đồng bộ. |
| **UI Layer** | **100% Native VS Code API** *(Phase 1–3)* | Dùng `vscode.scm`, `QuickDiffProvider`, `FileDecorationProvider`, `TimelineProvider`, `TreeView`, `StatusBarItem` giúp extension nhẹ, khởi động nhanh, tự đồng bộ theme & shortcut của VS Code/Antigravity. *(Chỉ cân nhắc Webview + Preact/Vite ở phase nâng cao nếu cần đồ thị nhánh trực quan).* |
| **Bundler** | **`esbuild`** | Compile và tree-shake toàn bộ mã nguồn + dependencies thành bundle gọn nhẹ (`dist/extension.js`), tối ưu thời gian kích hoạt và dung lượng `.vsix`. |
| **AI SDK** | **`@google/genai`** | SDK hợp nhất chính thức hiện tại của Google cho Gemini API (thay thế `@google/generative-ai` đã deprecated). Bọc sau interface `AiProvider` để dễ mở rộng fallback. |
| **XML Parser** | **`fast-xml-parser`** | Parse output `--xml` từ `svn status`, `svn info`, `svn log`, `svn blame` nhanh, thuần JS, không phụ thuộc native C++ bindings. |
| **Testing** | **`vitest`** + **`@vscode/test-electron`** | `vitest` test nhanh các module thuần (XML parser, command queue, diff filter, prompt builder); `@vscode/test-electron` chạy integration test với repo SVN tạo thật bằng `svnadmin create`. |
| **Lint & Format** | **ESLint** + **Prettier** | Giữ chất lượng code đồng nhất, sẵn sàng cho cộng tác và open-source. |
| **Packaging & Publish** | **`@vscode/vsce`** + **`ovsx`** | Build `.vsix` và phát hành song song lên **VS Code Marketplace** (`vsce`) và **Open VSX Registry** (`ovsx` cho Antigravity). |

---

## 3. Kiến trúc hệ thống đề xuất

```text
src/
├── extension.ts                 # Entry point: khởi tạo container, đăng ký providers & commands
├── svn/
│   ├── svnFinder.ts             # Tự động dò tìm svn.exe & TortoiseProc.exe trên hệ thống
│   ├── svnRunner.ts             # Thực thi SVN CLI có Write Mutex Queue, UTF-8 temp file & logging
│   ├── svnParser.ts             # Parse XML (status, info, log, blame)
│   └── tortoiseLauncher.ts      # Mở nhanh TortoiseSVN (Commit kèm /logmsgfile, Log, Update, Repo-Browser...)
├── scm/
│   ├── repository.ts            # Quản lý state từng Working Copy, FileSystemWatcher + debounce, Stage state
│   ├── scmProvider.ts             # ResourceGroups: Conflicts, Staged Changes, Changes, Unversioned, Missing
│   ├── contentProvider.ts       # TextDocumentContentProvider (scheme svn-base://) phục vụ Diff View
│   ├── quickDiffProvider.ts     # QuickDiffProvider cho gutter indicator trong editor
│   └── decorationProvider.ts    # FileDecorationProvider (badge M/A/D/U/C + màu trên Explorer/Tabs)
├── ai/
│   ├── aiService.ts             # Điều phối generate commit + CancellationToken + progress
│   ├── geminiProvider.ts        # Tích hợp @google/genai + đọc/ghi API Key qua SecretStorage
│   ├── vscodeLmProvider.ts      # Fallback tùy chọn qua vscode.lm.selectChatModels()
│   └── diffPreparer.ts          # Lọc binary/lockfile/minified, cắt diff theo token budget, giữ full status
├── views/
│   ├── historyTreeProvider.ts   # TreeView SVN History / Log trong Source Control
│   ├── timelineProvider.ts      # TimelineProvider cho lịch sử từng file trong Explorer
│   └── statusBarController.ts   # Hiển thị nhánh hiện tại & nút Update/Sync trên Status Bar
└── commands/                    # Handlers cho Commit, Update, Revert, Stage, Resolve Conflict, Quick Launch...
```

### Các nguyên tắc kỹ thuật bắt buộc (tránh lỗi đặc thù của SVN)
1. **Write Mutex Queue (Chống khóa `.svn/wc.db`):** Không bao giờ chạy song song nhiều lệnh ghi SVN (`add`, `commit`, `update`, `revert`, `delete`, `propset`). Mọi lệnh ghi phải đi qua hàng đợi tuần tự; lệnh đọc (`status`, `diff`, `info`) được debounce hợp lý.
2. **UTF-8 an toàn trên Windows khi Commit:** Ghi commit message ra file tạm UTF-8 và chạy `svn commit -F <tempFile> --encoding UTF-8`, tránh truyền trực tiếp qua CLI argument để không lỗi tiếng Việt, xuống dòng hoặc ký tự đặc biệt.
3. **Auth & Error Handling rõ ràng:** Chạy `svn` với `--non-interactive`; phát hiện lỗi credential/SSL từ `stderr` để nhắc nhập thông tin xác thực hoặc hướng dẫn xử lý thay vì treo tiến trình ngầm.
4. **Hạn chế spam mạng:** `svn status --xml` chạy local khi lưu/đổi file (debounce 300–500ms); còn `svn status -u` (kiểm tra thay đổi trên server) chỉ chạy theo chu kỳ cấu hình hoặc khi người dùng bấm kiểm tra.

---

## 4. Lộ trình triển khai chi tiết theo Phase

### Phase 0 — Nền móng kỹ thuật & Test Harness
- [x] Khởi tạo dự án TypeScript (`package.json`, `tsconfig.json`, `esbuild` build script, `.vscodeignore`, ESLint, Prettier).
- [x] Cấu hình `.vscode/launch.json` và `tasks.json` để debug (`F5`) trực tiếp trên VS Code và Antigravity.
- [x] Xây dựng `SvnExecutableFinder`: tự tìm `svn.exe` và `TortoiseProc.exe` (PATH, thư mục cài đặt mặc định của TortoiseSVN/SlikSVN/VisualSVN, plus setting custom path).
- [x] Xây dựng `SvnRunner`:
  - Hỗ trợ `CancellationToken`, timeout, Output Channel log sạch sẽ.
  - Write Mutex Queue chống SQLite lock.
- [x] Xây dựng `SvnXmlParser` (`fast-xml-parser`) cho `status` và `info`.
- [x] Thiết lập bộ test `vitest` + helper tạo repo SVN thật cục bộ (`svnadmin create` + `svn checkout`) để test tự động.

**Tiêu chí hoàn thành Phase 0:** Chạy được `npm run build`, `npm test` pass 100% với repo SVN tạm cục bộ và khởi chạy Extension Development Host thành công.

---

### Phase 1 — Core Source Control (`Ctrl+Shift+G`) & Nút mở nhanh (MVP)
- [x] **Phát hiện Working Copy:** Tự nhận diện repo SVN khi mở workspace (hỗ trợ multi-root workspace và nested folder).
- [x] **Panel Source Control (`Ctrl+Shift+G`):**
  - Ô nhập Commit Message + shortcut `Ctrl+Enter` để commit.
  - Phân nhóm file: **`Conflicts`**, **`Staged Changes`**, **`Changes`**, **`Unversioned`**, **`Missing`**.
  - Cơ chế **Stage (`+`) / Unstage (`-`)** mô phỏng trải nghiệm Git:
    - File Unversioned (`?`) khi bấm `+` sẽ tự `svn add` và vào `Staged Changes`.
    - File đã theo dõi được quản lý danh sách stage trong extension state; khi Commit chỉ truyền danh sách file đang staged vào `svn commit` (hỗ trợ tùy chọn commit tất cả nếu chưa stage file nào).
- [x] **Diff & Trình soạn thảo:**
  - Click file mở Diff View (`svn-base://` so với file working copy).
  - `QuickDiffProvider` hiển thị vạch thêm/sửa/xóa ở gutter editor.
  - `FileDecorationProvider` gắn badge (`M`, `A`, `D`, `U`, `C`) và màu sắc lên Explorer + Tab.
- [x] **Các lệnh cốt lõi:** `Commit`, `Update`, `Revert` (có hộp thoại xác nhận), `Add`, `Delete`, `Cleanup`, `Refresh`.
- [x] **Hỗ trợ `.svnignore` cục bộ:** Đọc rule kiểu `.gitignore` từ `<wcRoot>/.svnignore` để lọc nhóm `Unversioned`, kèm lệnh `Add to .svnignore` và `Open / Create .svnignore`.
- [x] **Bộ nút mở nhanh TortoiseSVN (`TortoiseLauncher`):**
  - Nút trên thanh tiêu đề Source Control (`scm/title`), menu ngữ cảnh file (`scm/resourceState/context` & `explorer/context`):
    - **TortoiseSVN: Commit** — truyền sẵn nội dung đang có trong ô input vào `/logmsgfile` (UTF-8) cùng danh sách file đang chọn/stage (hỗ trợ `/pathfile` khi danh sách dài).
    - **TortoiseSVN: Update**, **Show Log**, **Repo-Browser**, **Diff**, **Resolve / Merge**.

**Tiêu chí hoàn thành Phase 1:** Có thể dùng thay thế thao tác commit/diff/update/revert hằng ngày ngay trong `Ctrl+Shift+G`, đồng thời mở nhanh TortoiseSVN chỉ bằng 1 click khi cần.

---

### Phase 2 — Auto Generate Commit (Ưu tiên Gemini) & Hoàn thiện UX
- [x] **Nút `✨` trên `scm/inputBox`:**
  - Bấm để tự sinh commit message điền thẳng vào ô nhập, có trạng thái loading và hỗ trợ hủy ngang (`CancellationToken`).
- [x] **Tích hợp Gemini (`@google/genai`):**
  - Command thiết lập/xóa **Gemini API Key** lưu bảo mật trong `context.secrets` (`SecretStorage`).
  - Settings: chọn Gemini model (mặc định nhanh/chi phí thấp như `gemini-3.5-flash-lite`, cho phép chọn/nhập model khác), chọn ngôn ngữ commit (Tiếng Việt / Tiếng Anh), format (Conventional Commits `feat`, `fix`, `refactor`... hoặc plain summary), và `customInstructions`.
  - Xử lý thông minh khi thiếu key / sai key / hết quota / mất mạng (hiện thông báo kèm nút mở nhanh hộp thoại nhập key).
  - Optional fallback: tự thử `vscode.lm.selectChatModels()` nếu người dùng chưa cấu hình Gemini Key nhưng IDE đang chạy có sẵn model.
- [x] **Tiền xử lý Diff (`DiffPreparer`):**
  - Ưu tiên lấy diff của `Staged Changes` (nếu rỗng thì lấy `Changes`).
  - Lọc bỏ file binary, lockfile (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`...), file build/minified.
  - Cắt ngắn diff theo token/line budget nhưng luôn đính kèm danh sách đầy đủ từ `svn status` để Gemini không thiếu ngữ cảnh.
- [x] **Cải thiện UX:**
  - Lưu lịch sử các commit message gần đây để chọn lại nhanh.
  - Xử lý prompt nhập thông tin đăng nhập nếu SVN báo lỗi auth ở chế độ `--non-interactive`.

**Tiêu chí hoàn thành Phase 2:** Bấm `✨` trên cả VS Code và Antigravity đều sinh được commit message chính xác từ diff đang stage bằng Gemini, tốc độ nhanh, không bị treo khi diff lớn.

---

### Phase 3 — Full Source Control Parity (History, Conflicts, Branch/Merge)
- [x] **Status Bar:**
  - Hiển thị nhánh/vị trí tương đối (`trunk`, `branches/<name>`, `tags/<name>`) từ `svn info`.
  - Nút Sync/Update kèm tùy chọn kiểm tra incoming revisions từ server định kỳ (`svn status -u`).
- [x] **Xử lý Conflict trực quan:**
  - Hỗ trợ `Accept Mine`, `Accept Theirs`, mở 3-way Merge Editor của VS Code (hoặc mở TortoiseMerge qua nút mở nhanh).
- [x] **Lịch sử & Timeline:**
  - `TimelineProvider`: xem lịch sử revision của file đang mở ngay trong Explorer -> Timeline.
  - `SVN History` (`Graph` view trong panel Source Control): xem `svn log --xml -v`, tìm kiếm theo từ khóa/author/revision, xem danh sách file bị sửa trong từng revision và click để mở Diff `r(N-1)` vs `rN`.
- [x] **Các nghiệp vụ SVN bổ sung:**
  - `Checkout`, `Switch`, `Create Branch / Tag`, `Merge` (có lựa chọn chuyển sang TortoiseSVN Merge cho case phức tạp).
  - `Add to svn:ignore` (chuột phải từ file Unversioned).
  - `Blame / Annotate` nhẹ (hiển thị revision/author của dòng hiện tại trên Status Bar hoặc hover/inline).

**Tiêu chí hoàn thành Phase 3:** Đạt mức tương đương đầy đủ các luồng làm việc phổ biến của Source Control Git ngay trong IDE mà hiếm khi phải thoát ra ngoài.

---

### Phase 4 — Đóng gói, Kiểm thử & Phát hành
- [ ] Hoàn thiện `README.md`, `CHANGELOG.md`, icon extension, ảnh/GIF hướng dẫn cấu hình Gemini Key và phím tắt.
- [ ] Thiết lập GitHub Actions CI: chạy lint + `vitest` + integration tests trên Windows/Linux/macOS + build `.vsix` artifact.
- [ ] Cấu hình pipeline release:
  - Publish lên **VS Code Marketplace** qua `@vscode/vsce`.
  - Publish lên **Open VSX Registry** qua `ovsx` để cài trực tiếp trên **Antigravity IDE**.

---

## 5. Backlog mở rộng (Ngoài phạm vi chính hiện tại)

- Hỗ trợ SVN **Changelists**, **Externals**, **File Locking (`svn lock`/`unlock`)** (bật qua setting nâng cao để không làm rối UI mặc định).
- Thêm AI provider phụ (OpenAI-compatible / Ollama local).
- Webview Commit Graph trực quan nếu cần xem cây phân nhánh nhiều tầng.

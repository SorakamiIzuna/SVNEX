# SVNEX for Visual Studio (Native C# / WPF VSIX)

Phiên bản **SVNEX** viết bằng **C# (.NET Framework 4.8 + WPF + VSSDK / Community.VisualStudio.Toolkit)** dành cho **Visual Studio 2022 (`17.x`)** và **Visual Studio 2026 (`18.x`)**.

> Trang mô tả tiếng Anh chuẩn để đăng lên Visual Studio Marketplace xem tại [OVERVIEW.md](OVERVIEW.md).

## Cấu trúc Solution (`SVNEX.VisualStudio.sln`)

- `src/SVNEX.Core`: Thư viện lõi thuần C# (zero dependency với VS SDK):
  - `Svn/`: `SvnExecutableFinder`, `SvnRunner` (Write Mutex Queue, UTF-8 temp file, BOM-aware `svn cat`, auth retry), `SvnXmlParser`, `SvnAuthManager`, `TortoiseLauncher`.
  - `Scm/`: `RepositoryModel`, `SvnConflictParser`, `SvnIgnoreMatcher`, `TreeBuilder`, `SvnRepositoryService`, `SvnRepositoryManagerService`.
  - `Ai/`: `DiffPreparer`, `GeminiProvider` (REST `v1beta`), `CommitHistoryStore`, `AiCommitService`.
  - `Security/`: `DpapiSecretStore` (mã hóa API key & SVN credentials bằng Windows DPAPI), `JsonStateStore`.
- `src/SVNEX.Vsix`: Extension Visual Studio Native WPF:
  - `ToolWindows/WorkingCopyToolWindow`: Giao diện Working Copy (Stage/Unstage, Tree/List, AI Commit, TortoiseSVN, Conflict actions, Branch/Tag/Merge).
  - `ToolWindows/MergeEditorToolWindow`: Cửa sổ **3-Way Merge Editor** (Mine / Theirs / Result) mở dạng tab editor trong VS.
  - `ToolWindows/CommitGraphToolWindow`: Giao diện Commit Graph & History, tìm kiếm local/server, mở Diff `r(N-1)` vs `rN`.
  - `Services/VsDiffService`: Mở tab Diff 2 bên native bằng `IVsDifferenceService`.
  - `Editor/SvnBlameAdornment`: MEF Editor Adornment hiển thị SVN Blame cuối dòng hiện tại + Status Bar.
  - `Editor/SvnConflictEditorAdornment` & `SvnConflictEditorMargin`: Nút bấm **`Accept Mine | Accept Theirs | Accept Both | 3-Way Merge Editor`** và banner conflict ngay trong trình soạn thảo.
  - `Options/SvnOptions`: Cấu hình trong **Tools → Options → SVNEX**.
  - `VSCommandTable.vsct`: Menu **Tools → SVNEX**, **View → Other Windows**, phím tắt `Ctrl+Shift+Alt+G` và context menu trong **Solution Explorer**.
- `tests/SVNEX.Core.Tests`: Bộ kiểm thử xUnit (unit test + integration test với `svnadmin create` thật).

## Build & Chạy Test

```powershell
# Chạy unit & integration tests (cần svn.exe và svnadmin.exe trong PATH / TortoiseSVN)
dotnet test vs\tests\SVNEX.Core.Tests\SVNEX.Core.Tests.csproj --configuration Release

# Build file .vsix bằng MSBuild của Visual Studio
& "C:\Program Files\Microsoft Visual Studio\18\Enterprise\MSBuild\Current\Bin\MSBuild.exe" vs\SVNEX.VisualStudio.sln /t:Restore,Rebuild /p:Configuration=Release /m
```

File cài đặt được tạo tại: `vs\src\SVNEX.Vsix\bin\Release\SVNEX.Vsix.vsix`.

## Cài đặt vào Visual Studio (Local)

1. Đóng toàn bộ cửa sổ Visual Studio đang mở.
2. Double-click vào `vs\src\SVNEX.Vsix\bin\Release\SVNEX.Vsix.vsix` hoặc chạy:
   ```powershell
   & "C:\Program Files\Microsoft Visual Studio\18\Enterprise\Common7\IDE\VSIXInstaller.exe" "e:\SVNEX\vs\src\SVNEX.Vsix\bin\Release\SVNEX.Vsix.vsix"
   ```
3. Mở Visual Studio → vào **View → Other Windows → SVNEX Working Copy** (hoặc nhấn `Ctrl+Shift+Alt+G`).

## Publish lên Visual Studio Marketplace

1. Tạo Publisher trên `https://marketplace.visualstudio.com/manage` với ID khớp `Publisher` trong `vs\src\SVNEX.Vsix\source.extension.vsixmanifest` (mặc định `Zafkiel`).
2. Mỗi lần phát hành bản mới, tăng `Version` trong `source.extension.vsixmanifest` và `SVNEXPackage.cs`, sau đó rebuild `Release`.
3. Upload theo 1 trong 2 cách:
   - **Web UI:** Vào `https://marketplace.visualstudio.com/manage` → **+ New extension → Visual Studio** → tải lên `vs\src\SVNEX.Vsix\bin\Release\SVNEX.Vsix.vsix` và dán nội dung từ `vs\OVERVIEW.md` vào mục **Overview**.
   - **CLI (`VsixPublisher.exe`):** Dùng `vs\publishManifest.json` kèm Azure DevOps PAT (quyền **Marketplace → Publish**):
     ```powershell
     & "$env:USERPROFILE\.nuget\packages\microsoft.vssdk.buildtools\17.14.2142\tools\vssdk\bin\VsixPublisher.exe" publish -payload "vs\src\SVNEX.Vsix\bin\Release\SVNEX.Vsix.vsix" -publishManifest "vs\publishManifest.json" -personalAccessToken "<PAT>"
     ```

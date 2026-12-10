# SVNEX for Visual Studio (Native C# / WPF VSIX)

Phiên bản **SVNEX** viết bằng **C# (.NET Framework 4.8 + WPF + VSSDK / Community.VisualStudio.Toolkit)** dành cho **Visual Studio 2022 (`17.x`)** và **Visual Studio 2026 (`18.x`)**.

## Cấu trúc Solution (`SVNEX.VisualStudio.sln`)

- `src/SVNEX.Core`: Thư viện lõi thuần C# (zero dependency với VS SDK):
  - `Svn/`: `SvnExecutableFinder`, `SvnRunner` (Write Mutex Queue, UTF-8 temp file, BOM-aware `svn cat`, auth retry), `SvnXmlParser`, `SvnAuthManager`, `TortoiseLauncher`.
  - `Scm/`: `RepositoryModel`, `SvnIgnoreMatcher`, `TreeBuilder`, `SvnRepositoryService`, `SvnRepositoryManagerService`.
  - `Ai/`: `DiffPreparer`, `GeminiProvider` (REST `v1beta`), `CommitHistoryStore`, `AiCommitService`.
  - `Security/`: `DpapiSecretStore` (mã hóa API key & SVN credentials bằng Windows DPAPI), `JsonStateStore`.
- `src/SVNEX.Vsix`: Extension Visual Studio Native WPF:
  - `ToolWindows/WorkingCopyToolWindow`: Giao diện Working Copy (Stage/Unstage, Tree/List, AI Commit, TortoiseSVN, Conflict actions, Branch/Tag/Merge).
  - `ToolWindows/CommitGraphToolWindow`: Giao diện Commit Graph & History, tìm kiếm local/server, mở Diff `r(N-1)` vs `rN`.
  - `Services/VsDiffService`: Mở tab Diff 2 bên native bằng `IVsDifferenceService`.
  - `Editor/SvnBlameAdornment`: MEF Editor Adornment hiển thị SVN Blame cuối dòng hiện tại + Status Bar.
  - `Options/SvnOptions`: Cấu hình trong **Tools → Options → SVNEX**.
  - `VSCommandTable.vsct`: Menu **Tools → SVNEX**, **View → Other Windows**, phím tắt `Ctrl+Shift+Alt+G` và context menu trong **Solution Explorer**.
- `tests/SVNEX.Core.Tests`: Bộ kiểm thử xUnit (unit test + integration test với `svnadmin create` thật).

## Build & Chạy Test

```powershell
# Chạy unit & integration tests (cần svn.exe và svnadmin.exe trong PATH / TortoiseSVN)
dotnet test vs\tests\SVNEX.Core.Tests\SVNEX.Core.Tests.csproj --configuration Release

# Build file .vsix bằng MSBuild của Visual Studio
& "C:\Program Files\Microsoft Visual Studio\18\Enterprise\MSBuild\Current\Bin\MSBuild.exe" vs\SVNEX.VisualStudio.sln /t:Restore,Build /p:Configuration=Release /m
```

File cài đặt được tạo tại: `vs\src\SVNEX.Vsix\bin\Release\SVNEX.Vsix.vsix`.

## Cài đặt vào Visual Studio (VS tím)

1. Đóng toàn bộ cửa sổ Visual Studio đang mở.
2. Chạy double-click vào `vs\src\SVNEX.Vsix\bin\Release\SVNEX.Vsix.vsix` hoặc chạy:
   ```powershell
   & "C:\Program Files\Microsoft Visual Studio\18\Enterprise\Common7\IDE\VSIXInstaller.exe" "e:\SVNEX\vs\src\SVNEX.Vsix\bin\Release\SVNEX.Vsix.vsix"
   ```
3. Mở Visual Studio → vào **View → Other Windows → SVNEX Working Copy** (hoặc nhấn `Ctrl+Shift+Alt+G`).

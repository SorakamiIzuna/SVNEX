# SVNEX — Modern Apache Subversion (SVN) Source Control

SVNEX integrates **Apache Subversion (SVN)**, **Git-style staging**, **Gemini AI commit message generation**, **Commit Graph / Blame**, and **TortoiseSVN quick actions** into both **VS Code / Antigravity IDE** and **Visual Studio IDE (VS 2022 / VS 2026)**.

## Repository Structure

| Folder | Target IDE | Tech Stack | Documentation |
| :--- | :--- | :--- | :--- |
| [`vsc/`](vsc/) | **VS Code** & **Antigravity IDE** | TypeScript + esbuild + Webview/SCM API | [vsc/README.md](vsc/README.md) |
| [`vs/`](vs/) | **Visual Studio 2022 / 2026** | C# (.NET Framework 4.8) + Native WPF + VSSDK | [vs/README.md](vs/README.md) |

## Quick Build & Test

### VS Code / Antigravity (`vsc/`)
```bash
cd vsc
npm ci
npm test
npm run package
```

### Visual Studio (`vs/`)
```powershell
dotnet test vs\tests\SVNEX.Core.Tests\SVNEX.Core.Tests.csproj --configuration Release
& "C:\Program Files\Microsoft Visual Studio\18\Enterprise\MSBuild\Current\Bin\MSBuild.exe" vs\SVNEX.VisualStudio.sln /t:Restore,Build /p:Configuration=Release /m
```

Or run targets from the root [Makefile](Makefile) (`make build-vsc`, `make build-vs`, `make test-vsc`, `make test-vs`, `make build`, `make check`).

## License

See [LICENSE](LICENSE).

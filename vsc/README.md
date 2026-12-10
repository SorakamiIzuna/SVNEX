# SVNEX — SVN Source Control for VS Code & Antigravity

Modern **Apache Subversion (SVN)** Source Control sidebar and workflow integration for **Visual Studio Code** and **Antigravity IDE**, featuring Git-style staging, a visual commit graph, inline blame, Gemini AI commit message generation, and one-click TortoiseSVN quick actions.

---

## Features

### 1. Dedicated SVN Activity Bar & Git-Style Staging
- **Unified Working Copy Sidebar (`svnex.mainView`)**: Open directly from the Activity Bar or with `Ctrl+Shift+Alt+G` (`Cmd+Shift+Alt+G` on macOS).
- **Stage (`+`) / Unstage (`-`) Workflow**:
  - Staging an unversioned file automatically runs `svn add` and moves it into **Staged Changes**.
  - Committing sends only staged paths (with configurable **Smart Commit** behavior when nothing is staged).
  - Commit messages are passed via a temporary UTF-8 file (`svn commit -F ... --encoding UTF-8`), preserving multiline text and Unicode/Vietnamese characters cleanly on Windows.
- **Status Grouping & View Modes**:
  - Organizes working copy items into **Conflicts**, **Staged Changes**, **Changes**, **Unversioned**, **Missing**, and optionally **Ignored (`.svnignore`)**.
  - Switch between compact **Tree** view and flat **List** view (`svnex.toggleViewMode`), with active IDE file icon theme support and multi-repository collapsing.
- **Optional Built-in Source Control Integration**:
  - Enable `svnex.showInSourceControlView` to also register SVN repositories in the built-in Source Control (`Ctrl+Shift+G`) panel alongside Git and enable editor gutter **QuickDiff** bars.
- **Auto-Discovery & Linking**:
  - Automatically detects SVN working copies in workspace folders (including parent and nested working copies) and supports linking external folders (**Select SVN Working Copy Folder...**) or running **Checkout...** directly.

### 2. AI-Powered Commit Message Generation (`✨`)
- **Primary Gemini Integration (`@google/genai`)**:
  - Click the `✨` button inside the commit box (or run `SVN: Generate Commit Message with AI`) to draft a commit message from your staged changes (or all pending changes if nothing is staged).
  - Supports cancellation mid-generation (`Cancel Commit Message Generation`).
  - Stores your Gemini API key securely in VS Code `SecretStorage` (`SVNEX AI: Set Gemini API Key` / `Clear Gemini API Key`).
  - Pick from curated models (`gemini-3.5-flash-lite` default, `gemini-3.8-flash`, `gemini-flash-latest`, `gemini-flash-lite-latest`, `gemini-4-argon`, `gemini-4-carbon`, `gemini-4-hydrogen`) or enter/browse any compatible Gemini model via `SVNEX AI: Select Gemini Model...`.
- **IDE Language Model Fallback (`vscode.lm`)**:
  - Optionally falls back to IDE-provided chat models when no Gemini API key is configured (`svnex.ai.enableVscodeLmFallback`).
- **Smart Diff Preprocessing**:
  - Automatically filters out binary files, lockfiles (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, etc.), build/minified artifacts, and files larger than 512 KB, while keeping the full `svn status` summary within the configured `svnex.ai.maxDiffChars` budget.
- **Customizable Output & History**:
  - Choose commit language (**English** or **Vietnamese**), style (**Conventional Commits** or plain **Summary**), and custom prompt instructions.
  - Reuse past commit messages or fetch the last 15 repository commits from `svn log` via **Select Recent Commit Message**.

### 3. Visual Commit Graph, Timeline & Line Blame
- **SVN Commit Graph (`svnex.graphView`)**:
  - Displays commit history rails with revision badges (`r123`), author, timestamp, and a live **Working Copy** node when local changes exist.
  - Expand any revision to inspect changed paths (`A` / `M` / `D` / `R`) and click any file to open a native `r(N-1)` vs `rN` side-by-side diff.
  - Filter loaded commits instantaneously or press `Enter` / click **Find** to search server history (`svn log --search` or by revision `r<rev>`), plus **Load More** pagination.
- **Explorer Timeline Integration**:
  - Inspect per-file SVN revision history directly inside VS Code's **Explorer → Timeline** view with pagination and click-to-diff.
- **Lightweight Line Blame / Annotate**:
  - Displays the active line's SVN author, revision, and relative timestamp in the Status Bar and as subtle inline editor annotations (`svn blame --xml`), with toggle and full-commit popup commands (`SVN: Toggle Line Blame`, `SVN: Annotate / Show Line Commit`).

### 4. Diff, File Decorations, Conflicts & Branching
- **Native Diff & File Badges**:
  - Click changed items to compare working copy edits against `BASE` (`svn-base://`).
  - Shows SVN status badges (`M`, `A`, `D`, `R`, `G`, `!`, `U`, `C`) and colors on Explorer files, folders, and editor tabs.
- **Status Bar & Remote Incoming Checks**:
  - Displays the active branch/path (`trunk`, `branches/<name>`, `tags/<name>`), working revision, and visible change count (`$(git-branch)`).
  - Sync button (`$(sync)`) checks incoming revisions on the server (`svn status -u`) on demand or periodically (`svnex.remoteCheckIntervalSeconds`).
- **Branch, Tag & Merge Operations**:
  - Run **Checkout...**, **Switch Branch / Tag...**, **Create Branch / Tag...** (`svn copy --parents`), and **Merge...** right from the command palette, view menu, or Status Bar quick menu.
- **Conflict Resolution**:
  - Launch the **3-Way Merge Editor** (`Open 3-Way Merge Editor`) using SVN's base/mine/theirs conflict artifacts, or resolve directly via **Accept Mine**, **Accept Theirs**, and **Mark as Resolved**.

### 5. `.svnignore` & `svn:ignore` Support
- Supports gitignore-compatible rules in a root `.svnignore` file (`svnex.useSvnIgnoreFile`).
- Can also filter legacy tracked build artifacts (e.g., `bin/`, `obj/`, `.vs/`, `Output/`) matching `.svnignore` (`svnex.applySvnIgnoreToTracked`), with an optional **Ignored (`.svnignore`)** group (`svnex.showIgnoredFiles`).
- Includes context menu actions for **Add to `.svnignore`**, **Open / Create `.svnignore`**, and **Add to `svn:ignore` (SVN Property)**.

### 6. TortoiseSVN Quick Actions (Windows)
- Auto-detects `TortoiseProc.exe` (or configure `svnex.tortoiseProcPath`).
- One-click launch for **Commit**, **Update**, **Show Log**, **Repo-Browser**, **Diff**, **Resolve**, and **Merge** from the sidebar toolbar, Source Control menu, Explorer context submenu, or `TortoiseSVN: Quick Actions...`.
- **TortoiseSVN Commit** automatically forwards your drafted or AI-generated commit message (via UTF-8 `/logmsgfile`) and selected/staged paths (via `/path` or UTF-16LE `/pathfile`).

### 7. Reliability & Security
- **Write Mutex Queue**: Serializes SVN write operations (`add`, `commit`, `update`, `revert`, `delete`, `propset`) per working copy so concurrent actions never hit `.svn/wc.db` SQLite lock errors.
- **Non-Interactive Auth Handling**: Runs `svn` with `--non-interactive`, detects authentication realms on demand, and optionally caches SVN credentials in VS Code `SecretStorage` (`SVNEX: Clear Saved SVN Credentials`).

---

## Requirements

- **IDE**: Visual Studio Code `^1.107.0` or **Antigravity IDE**.
- **Apache Subversion CLI (`svn` / `svn.exe`)**: Available on `PATH`, installed in standard locations (TortoiseSVN, SlikSVN, VisualSVN Server, Homebrew, `/usr/bin/svn`), or set explicitly via `svnex.svnPath`.
- **TortoiseSVN *(Optional, Windows only)***: Required only for TortoiseSVN GUI quick actions (`TortoiseProc.exe`).
- **Gemini API Key *(Optional)***: Required for primary Gemini AI commit generation (stored securely in `SecretStorage`), unless using IDE chat models via `vscode.lm`.

To verify your setup at any time, run **`SVNEX: Check SVN & TortoiseSVN Environment`** from the Command Palette (`Ctrl+Shift+P`).

---

## Quick Start

1. Open a folder containing an SVN working copy (`.svn`) — or click **SVN: Select SVN Working Copy Folder...** / **SVN: Checkout...** in the SVNEX sidebar.
2. Open the **SVN (SVNEX)** view in the Activity Bar (or press `Ctrl+Shift+Alt+G` / `Cmd+Shift+Alt+G`).
3. Stage files with `+`, type a commit message (or click `✨` to generate one with AI), and press `Ctrl+Enter` (or click **Commit**).
4. *(Optional)* Configure Gemini AI by running **`SVNEX AI: Set Gemini API Key`** from the Command Palette or the sidebar menu.

---

## Shortcuts & Key Commands

| Shortcut / Action | Description |
| :--- | :--- |
| `Ctrl+Shift+Alt+G` (`Cmd+Shift+Alt+G` on macOS) | Open / focus the SVNEX sidebar (`svnex.focusSidebar`) |
| `Ctrl+Enter` (`Cmd+Enter` on macOS) | Commit staged changes from the Working Copy message box |
| `SVN: Generate Commit Message with AI` | Generate a commit message from staged/pending diff |
| `SVN: Select Recent Commit Message` | Pick from local commit history or recent `svn log` entries |
| `SVN: Sync / Update` | Update when incoming changes exist, or check `svn status -u` |
| `SVN: Toggle Line Blame` | Toggle Status Bar and inline line blame display |
| `SVNEX: Check SVN & TortoiseSVN Environment` | Inspect detected `svn`, `TortoiseProc.exe`, and working copies |
| `SVNEX: Show Output Log` | Open the `SVNEX` diagnostic output channel |

---

## Configuration

| Setting | Default | Description |
| :--- | :--- | :--- |
| `svnex.svnPath` | `""` | Custom path to `svn` / `svn.exe` executable (auto-detected when empty). |
| `svnex.tortoiseProcPath` | `""` | Custom path to `TortoiseProc.exe` on Windows (auto-detected when empty). |
| `svnex.showInSourceControlView` | `false` | Also register SVN repositories in built-in Source Control (`Ctrl+Shift+G`) and enable gutter QuickDiff bars. |
| `svnex.enableSmartCommit` | `"prompt"` | Commit behavior when nothing is staged (`"prompt"`, `"all"`, or `"off"`). |
| `svnex.remoteCheckIntervalSeconds` | `300` | Interval in seconds for background `svn status -u` checks (`0` disables polling). |
| `svnex.commandTimeoutMs` | `60000` | Default timeout (ms) for SVN CLI commands (minimum `5000`). |
| `svnex.enableDebugLogging` | `false` | Log verbose SVN CLI execution details to the `SVNEX` Output channel. |
| `svnex.useSvnIgnoreFile` | `true` | Apply gitignore-compatible rules from root `.svnignore`. |
| `svnex.applySvnIgnoreToTracked` | `true` | Also hide tracked changes/conflicts matching `.svnignore` rules. |
| `svnex.showIgnoredFiles` | `false` | Show `.svnignore`-filtered items in a separate **Ignored (`.svnignore`)** group. |
| `svnex.blame.enabled` | `true` | Enable active-line SVN Blame / Annotate. |
| `svnex.blame.statusBar` | `true` | Show current line author & revision in the Status Bar. |
| `svnex.blame.inline` | `true` | Show inline blame annotation at the end of the active line. |
| `svnex.ai.geminiModel` | `"gemini-3.5-flash-lite"` | Gemini model ID used for AI commit message generation. |
| `svnex.ai.commitLanguage` | `"english"` | Language for AI-generated commit messages (`"english"` or `"vietnamese"`). |
| `svnex.ai.commitFormat` | `"conventional"` | Format for AI-generated commit messages (`"conventional"` or `"summary"`). |
| `svnex.ai.customInstructions` | `""` | Custom instructions appended to the AI commit prompt. |
| `svnex.ai.enableVscodeLmFallback` | `true` | Fall back to IDE-provided models (`vscode.lm`) when no Gemini API key is set. |
| `svnex.ai.maxDiffChars` | `24000` | Max filtered unified diff characters sent to AI (`2000`–`120000`). |

---

## Development

### Prerequisites
- Node.js `22+`
- `svn` and `svnadmin` on `PATH` (required for integration tests against temporary local SVN repositories)

### Common Commands

```bash
npm ci                 # Install dependencies
npm run build:dev      # Fast dev bundle with sourcemaps (build/extension.js)
npm run watch          # Rebuild automatically when src/ changes
npm run build          # Production minified bundle
npm test               # Run Vitest unit & integration test suite
npm run typecheck      # Run TypeScript compiler check (tsc --noEmit)
npm run lint           # Run ESLint on src/ and test/
npm run format         # Format src/ and test/ with Prettier
npm run package        # Package extension into build/svnex-<version>.vsix
```

Or use the included [Makefile](Makefile) shortcuts (`make dev`, `make test`, `make check`, `make package`, `make install`, `make clean`).

To debug in an Extension Development Host, open the project in VS Code / Antigravity and press `F5` (configured via `.vscode/launch.json`).

---

## License

Proprietary End-User Extension License — see [LICENSE](LICENSE) for full terms.

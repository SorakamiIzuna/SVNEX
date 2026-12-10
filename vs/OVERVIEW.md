# SVNEX - SVN Source Control for Visual Studio

Modern **Apache Subversion (SVN)** Source Control integration for **Visual Studio 2022 (`17.x`)** and **Visual Studio 2026 (`18.x`)**, featuring Git-style staging, a native 3-way merge editor with inline conflict actions, a WPF commit graph, lightweight line blame, Gemini AI commit message generation, and one-click TortoiseSVN quick actions.

---

## Features

### 1. Working Copy Tool Window & Git-Style Staging
- **SVNEX Working Copy (`Ctrl+Shift+Alt+G`)**: Access from **View → Other Windows → SVNEX Working Copy**, **Tools → SVNEX**, or via keyboard shortcut `Ctrl+Shift+Alt+G`.
- **Stage (`+`) / Unstage (`−`) Workflow**:
  - Staging an unversioned file automatically runs `svn add` and moves it into **Staged Changes**.
  - Committing sends only staged paths (with configurable **Smart Commit** behavior: `Prompt`, `All`, or `Off`).
  - Commit messages are passed through a temporary UTF-8 file (`svn commit -F ... --encoding UTF-8`), preserving multiline text and Unicode characters cleanly on Windows.
- **Status Grouping & View Modes**:
  - Organizes working copy entries into **Merge / Conflicts**, **Staged Changes**, **Changes**, **Unversioned**, **Missing**, and optionally **Ignored (`.svnignore`)**.
  - Switch between compact **Tree** view and flat **List** view with native Visual Studio theme & shell icon integration.
- **Auto-Discovery, Linking & Checkout**:
  - Automatically discovers `.svn` working copies inside the active solution or opened folder, and lets you link external working copies (**Select SVN Working Copy Folder...**) or run **Checkout...**.

### 2. 3-Way Merge Editor & Inline Conflict Resolution
- **Native 3-Way Merge Editor**:
  - Double-click any conflicted file (or click **Merge** / **Open 3-Way Merge Editor**) to open a dedicated 3-pane editor tab inside Visual Studio: **MINE (Local)** on the top-left, **THEIRS (Incoming)** on the top-right, and an editable **RESULT (Merged Output)** pane below.
  - Per-hunk checkboxes let you toggle **Mine**, **Theirs**, or check both to combine changes, alongside **`Accept Mine`**, **`Accept Theirs`**, **`Accept Both`**, **`Reset Hunk`**, conflict navigation (`◀ Prev` / `Next ▶`), bulk resolution (`All Mine`, `All Theirs`, `All Both`), and **`Complete Merge & Mark Resolved ✓`**.
- **Inline Editor Conflict Actions**:
  - Opening any conflicted file directly in the Visual Studio code editor displays clickable **`Accept Mine | Accept Theirs | Accept Both | 3-Way Merge Editor`** bars right above `<<<<<<<` markers, color-highlighted conflict regions, and a top editor banner with **`Save & Mark Resolved`**.
- **Context Menu & TortoiseMerge**:
  - Right-click conflicted items in **SVNEX Working Copy** for **Open 3-Way Merge Editor**, **Compare Conflict (Theirs vs Mine)**, **Accept Mine (Keep Local)**, **Accept Theirs (Take Incoming)**, **Mark as Resolved**, or **TortoiseSVN: Resolve**.

### 3. Gemini AI Commit Message Generation (`✨`)
- **Gemini API Integration (`v1beta`)**:
  - Click **`✨`** in the Working Copy panel (or run **Tools → SVNEX → Generate Commit Message with Gemini AI**) to draft a commit message from staged changes (or pending changes if nothing is staged), with mid-flight cancellation support.
  - Stores your Gemini API key encrypted with **Windows DPAPI**.
  - Pick from curated Gemini models or enter any compatible model ID via **Select Gemini Model...**.
- **Smart Diff Preprocessing**:
  - Automatically skips binary files, lockfiles, build/minified artifacts, and oversized files while keeping full `svn status` context within the configured `MaxDiffChars` budget (`2,000` – `120,000`).
- **Customizable Format & History**:
  - Configure **Commit Language** (`English` or `Vietnamese`), **Commit Format** (`Conventional` or `Summary`), and **Custom Instructions**, or pick past commits with **Select Recent Commit Message (`↺`)**.

### 4. Visual Commit Graph, Native Diff & Line Blame
- **SVNEX Commit Graph**:
  - Displays commit history rails with revision badges (`r123`), author, relative timestamp, and a live **Working Copy** node when local modifications exist.
  - Expand any revision to inspect changed paths (`A` / `M` / `D` / `R`) and click any file to open a native Visual Studio `r(N-1)` vs `rN` side-by-side Diff (`IVsDifferenceService`).
  - Filter loaded commits instantly or press `Enter` / **Find** to search server history (`svn log --search` or by `r<rev>`), with **Load More** pagination.
- **Lightweight Line Blame / Annotate**:
  - Displays the active line's SVN author, revision, and relative timestamp in the Visual Studio Status Bar and as subtle inline end-of-line editor annotations (`svn blame --xml`), plus **Annotate / Show Line Commit** details dialog.

### 5. Branching, Merging, `.svnignore` & TortoiseSVN Quick Actions
- **Branch / Tag / Merge & Sync**:
  - Check incoming server changes (`svn status -u`), **Switch Branch / Tag...**, **Create Branch / Tag...**, **Merge...** (including dry-run), and **Cleanup Working Copy**.
- **`.svnignore` & `svn:ignore`**:
  - Supports gitignore-compatible rules in a root `.svnignore` file (including optionally hiding legacy tracked build outputs) plus **Add to `.svnignore`** and **Add to `svn:ignore` (SVN Property)** from Working Copy and Solution Explorer context menus.
- **TortoiseSVN Integration**:
  - Auto-detects `TortoiseProc.exe` for one-click **Commit** (pre-filled with your drafted/AI message and staged files), **Update**, **Show Log**, **Repo-Browser**, **Diff**, **Resolve**, and **Merge** from toolbars and Solution Explorer.

### 6. Reliability & Security
- **Write Mutex Queue**: Serializes SVN write operations (`add`, `commit`, `update`, `revert`, `delete`, `propset`) per working copy so concurrent actions never hit `.svn/wc.db` SQLite lock errors.
- **Encrypted Storage**: Uses Windows **DPAPI** for saved SVN credentials and Gemini API keys, and runs `svn` with `--non-interactive` authentication prompts when needed.

---

## Requirements

- **IDE**: Visual Studio 2022 (`17.0+`) or Visual Studio 2026 (`18.x`) (`amd64` / `arm64`).
- **Apache Subversion CLI (`svn.exe`)**: Available on `PATH`, installed via TortoiseSVN / SlikSVN / VisualSVN, or configured under **Tools → Options → SVNEX → General → SVN CLI Path**.
- **TortoiseSVN *(Optional)***: Required only for TortoiseSVN GUI quick actions (`TortoiseProc.exe`).
- **Gemini API Key *(Optional)***: Required only for Gemini AI commit message generation.

To verify your setup anytime, run **Tools → SVNEX → Check SVN & TortoiseSVN Environment**.

---

## Quick Start

1. Open a solution or folder inside an SVN working copy (`.svn`) — or open **SVNEX Working Copy** (`Ctrl+Shift+Alt+G`) and click **Select SVN Working Copy Folder...** / **SVN Checkout...**.
2. Stage changes with **`+`**, type a commit message (or click **`✨`** to generate with Gemini AI), and press **`Ctrl+Enter`** or click **Commit**.
3. For conflicts, double-click any conflicted file in **Merge / Conflicts** to open the **3-Way Merge Editor**, or click **`Accept Mine` / `Accept Theirs` / `Accept Both`** directly above the conflict markers in the code editor.

---

## Configuration (`Tools → Options → SVNEX`)

### General
| Option | Default | Description |
| :--- | :--- | :--- |
| **SVN CLI Path** | `""` | Custom path to `svn.exe` (auto-detected when empty). |
| **TortoiseProc.exe Path** | `""` | Custom path to `TortoiseProc.exe` (auto-detected when empty). |
| **Command Timeout (ms)** | `60000` | Default timeout for SVN CLI commands (minimum `5000`). |
| **Enable Debug Logging** | `false` | Log verbose SVN CLI output to the SVNEX output pane. |
| **Use `.svnignore` File** | `true` | Apply gitignore-compatible rules from `.svnignore` at the working copy root. |
| **Apply `.svnignore` to Tracked Files** | `true` | Filter tracked changes matching `.svnignore`. |
| **Show Ignored Files Group** | `false` | Display ignored items under **Ignored (`.svnignore`)**. |
| **Smart Commit Mode** | `Prompt` | Behavior when committing with nothing staged (`Prompt`, `All`, `Off`). |
| **Remote Check Interval (seconds)** | `300` | Interval for background `svn status -u` polling (`0` disables). |
| **Enable Line Blame** | `true` | Show SVN blame for the active line. |
| **Show Blame in Status Bar** | `true` | Show blame author/revision in the VS Status Bar. |
| **Show Inline Editor Blame** | `true` | Show subtle inline blame at the end of the active line. |

### AI Commit
| Option | Default | Description |
| :--- | :--- | :--- |
| **Gemini Model ID** | `gemini-3.5-flash-lite` | Gemini model used for commit generation. |
| **Commit Language** | `English` | Language of generated commit messages (`English` or `Vietnamese`). |
| **Commit Format** | `Conventional` | Style (`Conventional` or `Summary`). |
| **Custom Instructions** | `""` | Additional instructions appended to the AI prompt. |
| **Max Diff Characters** | `24000` | Maximum filtered diff characters sent to Gemini (`2000` – `120000`). |

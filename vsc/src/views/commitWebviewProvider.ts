import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SvnRepositoryManager } from '../scm/repositoryManager';
import type { SvnRepository } from '../scm/svnRepository';

interface CommitViewState {
  repos: Array<{
    wcRoot: string;
    name: string;
    branch: string;
    revision?: number;
  }>;
  activeWcRoot?: string;
  message: string;
  branch: string;
  revision?: number;
  isRefreshing: boolean;
  hasLoadedStatus: boolean;
  error?: string;
  counts: {
    conflicts: number;
    staged: number;
    changes: number;
    unversioned: number;
    missing: number;
  };
}

type WebviewInboundMessage =
  | { type: 'ready' }
  | { type: 'messageChanged'; value: string }
  | { type: 'selectRepo'; wcRoot: string }
  | { type: 'commit' }
  | { type: 'linkFolder' }
  | { type: 'refresh' };

/**
 * Provides the Commit Message input box, Commit button, and quick actions
 * at the top of the dedicated SVNEX Activity Bar sidebar.
 */
export class CommitWebviewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = 'svnex.commitView';

  private view: vscode.WebviewView | undefined;
  private activeRepoSubscriptions: vscode.Disposable[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly manager: SvnRepositoryManager) {
    this.disposables.push(
      manager.onDidChangeRepositories(() => {
        this.bindActiveRepoEvents();
        this.postState();
      }),
      manager.onDidChangeActiveRepository(() => {
        this.bindActiveRepoEvents();
        this.postState();
      }),
    );
    this.bindActiveRepoEvents();
  }

  private bindActiveRepoEvents(): void {
    for (const d of this.activeRepoSubscriptions) {
      d.dispose();
    }
    this.activeRepoSubscriptions = [];
    const active = this.manager.getActiveRepository();
    if (active) {
      this.activeRepoSubscriptions.push(
        active.onDidChangeCommitMessage((msg) => {
          this.postMessageOnly(msg);
        }),
        active.onDidRefresh(() => {
          this.postState();
        }),
        active.onDidStageChange(() => {
          this.postState();
        }),
      );
    }
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
    };
    webviewView.webview.html = this.buildHtml(webviewView.webview);

    webviewView.onDidDispose(
      () => {
        if (this.view === webviewView) {
          this.view = undefined;
        }
      },
      undefined,
      this.disposables,
    );

    webviewView.onDidChangeVisibility(
      () => {
        if (webviewView.visible) {
          this.postState();
        }
      },
      undefined,
      this.disposables,
    );

    webviewView.webview.onDidReceiveMessage(
      (msg: WebviewInboundMessage) => {
        void this.handleMessage(msg);
      },
      undefined,
      this.disposables,
    );

    this.postState();
  }

  private async handleMessage(msg: WebviewInboundMessage): Promise<void> {
    const active = this.manager.getActiveRepository();

    switch (msg.type) {
      case 'ready':
        this.postState();
        break;
      case 'messageChanged':
        if (active && active.getCommitMessage() !== msg.value) {
          active.setCommitMessage(msg.value);
        }
        break;
      case 'selectRepo':
        this.manager.setActiveRepository(msg.wcRoot);
        break;
      case 'commit':
        await vscode.commands.executeCommand('svnex.commit', active);
        break;
      case 'linkFolder':
        await vscode.commands.executeCommand('svnex.linkSvnFolder');
        break;
      case 'refresh':
        await vscode.commands.executeCommand('svnex.refresh');
        break;
    }
  }

  private buildState(): CommitViewState {
    const repos = this.manager.getRepositories();
    const active: SvnRepository | undefined = this.manager.getActiveRepository();

    if (!active) {
      return {
        repos: [],
        message: '',
        branch: 'SVN',
        isRefreshing: false,
        hasLoadedStatus: false,
        counts: { conflicts: 0, staged: 0, changes: 0, unversioned: 0, missing: 0 },
      };
    }

    const grouped = active.getGroupedSnapshot();
    return {
      repos: repos.map((r) => ({
        wcRoot: r.wcRoot,
        name: path.basename(r.wcRoot),
        branch: r.getBranchLabel(),
        revision: r.getRevision(),
      })),
      activeWcRoot: active.wcRoot,
      message: active.getCommitMessage(),
      branch: active.getBranchLabel(),
      revision: active.getRevision(),
      isRefreshing: active.isRefreshing(),
      hasLoadedStatus: active.hasLoadedStatus(),
      error: active.getLastError(),
      counts: {
        conflicts: grouped.conflicts.length,
        staged: grouped.staged.length,
        changes: grouped.changes.length,
        unversioned: grouped.unversioned.length,
        missing: grouped.missing.length,
      },
    };
  }

  private postState(): void {
    if (!this.view) {
      return;
    }
    const repos = this.manager.getRepositories();
    const active = this.manager.getActiveRepository();
    if (active) {
      const rootName = path.basename(active.wcRoot) || active.wcRoot;
      this.view.title = repos.length > 1 ? `${rootName} (${repos.length})` : rootName;
      const rev = active.getRevision();
      const branch = active.getBranchLabel();
      this.view.description = rev !== undefined ? `${branch} • r${rev}` : branch;
    } else {
      this.view.title = 'Working Copy';
      this.view.description = undefined;
    }

    void this.view.webview.postMessage({
      type: 'state',
      state: this.buildState(),
    });
  }

  private postMessageOnly(value: string): void {
    if (!this.view) {
      return;
    }
    void this.view.webview.postMessage({
      type: 'syncMessage',
      value,
    });
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('base64');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 8px 12px 10px;
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }
    .row {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 6px;
    }
    .repo-header {
      justify-content: space-between;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
    }
    select {
      width: 100%;
      padding: 3px 6px;
      background: var(--vscode-dropdown-background);
      color: var(--vscode-dropdown-foreground);
      border: 1px solid var(--vscode-dropdown-border);
      border-radius: 2px;
      font-family: inherit;
      font-size: 12px;
    }
    textarea {
      width: 100%;
      min-height: 58px;
      max-height: 160px;
      resize: vertical;
      padding: 6px 8px;
      border-radius: 2px;
      border: 1px solid var(--vscode-input-border, transparent);
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font-family: inherit;
      font-size: var(--vscode-font-size);
      line-height: 1.4;
      outline: none;
    }
    textarea:focus, select:focus {
      border-color: var(--vscode-focusBorder);
    }
    textarea::placeholder {
      color: var(--vscode-input-placeholderForeground);
    }
    button {
      border: none;
      border-radius: 2px;
      padding: 5px 10px;
      cursor: pointer;
      font-family: inherit;
      font-size: 12px;
      line-height: 1.4;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
    }
    button.primary {
      width: 100%;
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      font-weight: 500;
    }
    button.primary:hover {
      background: var(--vscode-button-hoverBackground);
    }
    .status-line {
      margin-top: 6px;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      display: flex;
      justify-content: space-between;
      gap: 8px;
    }
    .conflict-warn {
      color: var(--vscode-errorForeground);
      font-weight: 500;
    }
    .hidden { display: none; }
    .empty-box {
      display: flex;
      flex-direction: column;
      gap: 8px;
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
    }
    .empty-actions {
      display: flex;
      gap: 6px;
    }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button.secondary:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }
  </style>
</head>
<body>
  <div id="emptyState" class="empty-box hidden">
    <div>No SVN working copy detected in this workspace.</div>
    <div class="empty-actions">
      <button id="linkFolderBtn" class="primary" type="button">Select SVN Folder...</button>
      <button id="emptyRefreshBtn" class="secondary" type="button">Refresh</button>
    </div>
  </div>
  <div id="repoContent">
    <div id="repoSelectRow" class="row hidden">
      <select id="repoSelect" title="Select SVN Working Copy"></select>
    </div>
    <div id="singleRepoRow" class="row repo-header hidden">
      <span id="branchBadge">SVN</span>
      <span id="revBadge"></span>
    </div>
    <div class="row" style="margin-bottom: 6px;">
      <textarea id="msgInput" placeholder="Message (Ctrl+Enter to commit)"></textarea>
    </div>
    <button id="commitBtn" class="primary" type="button">Commit</button>
    <div class="status-line">
      <span id="summaryText"></span>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const emptyState = document.getElementById('emptyState');
    const repoContent = document.getElementById('repoContent');
    const linkFolderBtn = document.getElementById('linkFolderBtn');
    const emptyRefreshBtn = document.getElementById('emptyRefreshBtn');
    const repoSelectRow = document.getElementById('repoSelectRow');
    const repoSelect = document.getElementById('repoSelect');
    const singleRepoRow = document.getElementById('singleRepoRow');
    const branchBadge = document.getElementById('branchBadge');
    const revBadge = document.getElementById('revBadge');
    const msgInput = document.getElementById('msgInput');
    const commitBtn = document.getElementById('commitBtn');
    const summaryText = document.getElementById('summaryText');

    msgInput.addEventListener('input', () => {
      vscode.postMessage({ type: 'messageChanged', value: msgInput.value });
    });

    msgInput.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        vscode.postMessage({ type: 'commit' });
      }
    });

    repoSelect.addEventListener('change', () => {
      vscode.postMessage({ type: 'selectRepo', wcRoot: repoSelect.value });
    });

    commitBtn.addEventListener('click', () => vscode.postMessage({ type: 'commit' }));
    linkFolderBtn.addEventListener('click', () => vscode.postMessage({ type: 'linkFolder' }));
    emptyRefreshBtn.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));

    window.addEventListener('message', (event) => {
      const payload = event.data;
      if (payload.type === 'syncMessage') {
        if (msgInput.value !== payload.value) {
          msgInput.value = payload.value;
        }
        return;
      }

      if (payload.type !== 'state') {
        return;
      }

      const state = payload.state;
      if (!state.repos || state.repos.length === 0) {
        emptyState.classList.remove('hidden');
        repoContent.classList.add('hidden');
        return;
      }
      emptyState.classList.add('hidden');
      repoContent.classList.remove('hidden');

      if (msgInput.value !== state.message && document.activeElement !== msgInput) {
        msgInput.value = state.message;
      }

      if (state.repos.length > 1) {
        repoSelectRow.classList.remove('hidden');
        singleRepoRow.classList.add('hidden');
        repoSelect.innerHTML = '';
        for (const repo of state.repos) {
          const opt = document.createElement('option');
          opt.value = repo.wcRoot;
          const rev = repo.revision !== undefined ? ' r' + repo.revision : '';
          opt.textContent = repo.name + ' (' + repo.branch + rev + ')';
          if (repo.wcRoot === state.activeWcRoot) {
            opt.selected = true;
          }
          repoSelect.appendChild(opt);
        }
      } else {
        repoSelectRow.classList.add('hidden');
        singleRepoRow.classList.add('hidden');
      }

      msgInput.placeholder = 'Message (Ctrl+Enter to commit on ' + state.branch + ')';

      const c = state.counts;
      if (c.staged > 0) {
        commitBtn.textContent = 'Commit (' + c.staged + ' staged)';
      } else if (c.changes > 0) {
        commitBtn.textContent = 'Commit (' + c.changes + ')';
      } else {
        commitBtn.textContent = 'Commit';
      }

      const parts = [];
      if (state.error) {
        summaryText.className = 'conflict-warn';
        summaryText.textContent = state.error;
      } else if (c.conflicts > 0) {
        summaryText.className = 'conflict-warn';
        summaryText.textContent = c.conflicts + ' conflict(s) — resolve before commit';
      } else {
        summaryText.className = '';
        if (c.staged > 0) parts.push(c.staged + ' staged');
        if (c.changes > 0) parts.push(c.changes + ' changes');
        if (c.unversioned > 0) parts.push(c.unversioned + ' unversioned');
        if (c.missing > 0) parts.push(c.missing + ' missing');
        if (parts.length > 0) {
          summaryText.textContent = parts.join(' · ');
        } else if (state.isRefreshing && !state.hasLoadedStatus) {
          summaryText.textContent = 'Scanning SVN status...';
        } else {
          summaryText.textContent = 'Working copy clean';
        }
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }

  dispose(): void {
    for (const d of this.activeRepoSubscriptions) {
      d.dispose();
    }
    this.activeRepoSubscriptions = [];
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

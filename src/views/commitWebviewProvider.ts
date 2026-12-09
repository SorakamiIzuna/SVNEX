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
  | { type: 'update' }
  | { type: 'refresh' }
  | { type: 'tortoiseCommit' };

/**
 * Provides the Commit Message input box, Commit button, and quick actions
 * at the top of the dedicated SVNEX Activity Bar sidebar.
 */
export class CommitWebviewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = 'svnex.commitView';

  private view: vscode.WebviewView | undefined;
  private activeRepoSubscription: vscode.Disposable | undefined;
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
    this.activeRepoSubscription?.dispose();
    const active = this.manager.getActiveRepository();
    if (active) {
      this.activeRepoSubscription = active.onDidChangeCommitMessage((msg) => {
        this.postMessageOnly(msg);
      });
    } else {
      this.activeRepoSubscription = undefined;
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
      case 'update':
        await vscode.commands.executeCommand('svnex.update', active);
        break;
      case 'refresh':
        await vscode.commands.executeCommand('svnex.refresh', active);
        break;
      case 'tortoiseCommit':
        await vscode.commands.executeCommand('svnex.tortoiseCommit', active);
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
    button.secondary {
      flex: 1;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      font-size: 11px;
      padding: 4px 6px;
    }
    button.secondary:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    .actions-secondary {
      display: flex;
      gap: 6px;
      margin-top: 6px;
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
  </style>
</head>
<body>
  <div id="repoSelectRow" class="row hidden">
    <select id="repoSelect" title="Select SVN Working Copy"></select>
  </div>
  <div id="singleRepoRow" class="row repo-header">
    <span id="branchBadge">SVN</span>
    <span id="revBadge"></span>
  </div>
  <div class="row" style="margin-bottom: 6px;">
    <textarea id="msgInput" placeholder="Message (Ctrl+Enter to commit)"></textarea>
  </div>
  <button id="commitBtn" class="primary" type="button">Commit</button>
  <div class="actions-secondary">
    <button id="updateBtn" class="secondary" type="button" title="Run svn update">Update</button>
    <button id="tortoiseBtn" class="secondary" type="button" title="Open TortoiseSVN Commit with current message">TortoiseSVN</button>
    <button id="refreshBtn" class="secondary" type="button" title="Refresh SVN status">Refresh</button>
  </div>
  <div class="status-line">
    <span id="summaryText"></span>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const repoSelectRow = document.getElementById('repoSelectRow');
    const repoSelect = document.getElementById('repoSelect');
    const singleRepoRow = document.getElementById('singleRepoRow');
    const branchBadge = document.getElementById('branchBadge');
    const revBadge = document.getElementById('revBadge');
    const msgInput = document.getElementById('msgInput');
    const commitBtn = document.getElementById('commitBtn');
    const updateBtn = document.getElementById('updateBtn');
    const tortoiseBtn = document.getElementById('tortoiseBtn');
    const refreshBtn = document.getElementById('refreshBtn');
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
    updateBtn.addEventListener('click', () => vscode.postMessage({ type: 'update' }));
    tortoiseBtn.addEventListener('click', () => vscode.postMessage({ type: 'tortoiseCommit' }));
    refreshBtn.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));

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
        singleRepoRow.classList.remove('hidden');
        const single = state.repos[0];
        branchBadge.textContent = single ? single.name + ' · ' + state.branch : state.branch;
        revBadge.textContent = state.revision !== undefined ? 'r' + state.revision : '';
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
    this.activeRepoSubscription?.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

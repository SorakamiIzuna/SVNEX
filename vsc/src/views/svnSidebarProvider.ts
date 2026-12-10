import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AiCommitService } from '../ai/aiService';
import type { SvnRepositoryManager } from '../scm/repositoryManager';
import type { NormalizedSvnEntry } from '../scm/repositoryModel';
import { buildCompactFolderTree, type TreeEntryNode } from '../scm/treeBuilder';
import {
  type LoadedIconTheme,
  type ResolvedFileIcon,
  collectIconThemeResourceRoots,
  loadActiveIconTheme,
} from './fileIconResolver';

export type SidebarViewMode = 'tree' | 'list';
export type SvnGroupKind =
  'conflicts' | 'staged' | 'changes' | 'unversioned' | 'missing' | 'ignored';

interface SerializedFileItem {
  kind: 'file';
  name: string;
  fsPath: string;
  relativePath: string;
  relativeDir: string;
  itemStatus: string;
  badge: string;
  badgeClass: string;
  strikeThrough: boolean;
  icon?: ResolvedFileIcon;
}

interface SerializedFolderItem {
  kind: 'folder';
  id: string;
  name: string;
  relativePath: string;
  fsPath: string;
  fileCount: number;
  filePaths: string[];
  icon?: ResolvedFileIcon | null;
  expandedIcon?: ResolvedFileIcon | null;
  children: Array<SerializedFolderItem | SerializedFileItem>;
}

type SerializedTreeItem = SerializedFolderItem | SerializedFileItem;

interface SerializedGroup {
  kind: SvnGroupKind;
  label: string;
  count: number;
  filePaths: string[];
  items: SerializedTreeItem[];
}

interface SerializedRepository {
  wcRoot: string;
  name: string;
  branch: string;
  revision?: number;
  message: string;
  isRefreshing: boolean;
  isGeneratingCommit: boolean;
  hasLoadedStatus: boolean;
  error?: string;
  totalCount: number;
  incomingCount: number;
  remoteHeadRevision?: number;
  counts: {
    conflicts: number;
    staged: number;
    changes: number;
    unversioned: number;
    missing: number;
    ignored: number;
  };
  groups: SerializedGroup[];
}

interface SidebarState {
  viewMode: SidebarViewMode;
  fontFaceCss?: string;
  repos: SerializedRepository[];
  activeWcRoot?: string;
}

type WebviewInboundMessage =
  | { type: 'ready' }
  | { type: 'messageChanged'; wcRoot: string; value: string }
  | { type: 'commit'; wcRoot: string }
  | { type: 'generateCommit'; wcRoot: string }
  | { type: 'cancelGenerateCommit'; wcRoot: string }
  | { type: 'selectRecentCommit'; wcRoot: string }
  | { type: 'selectRepo'; wcRoot: string }
  | { type: 'openItem'; wcRoot: string; fsPath: string; groupKind: SvnGroupKind }
  | { type: 'openFile'; fsPath: string }
  | {
      type: 'action';
      action:
        | 'stage'
        | 'unstage'
        | 'revert'
        | 'delete'
        | 'ignore'
        | 'resolve'
        | 'openMergeEditor'
        | 'acceptMine'
        | 'acceptTheirs'
        | 'acceptWorking';
      wcRoot: string;
      paths: string[];
    }
  | {
      type: 'groupAction';
      action: 'stageAll' | 'unstageAll' | 'revertAll';
      wcRoot: string;
      paths: string[];
    }
  | { type: 'welcomeCommand'; command: string };

const VIEW_MODE_STATE_KEY = 'svnex.sidebarViewModeV2';

const GROUP_LABELS: Record<SvnGroupKind, string> = {
  conflicts: 'Merge / Conflicts',
  staged: 'Staged Changes',
  changes: 'Changes',
  unversioned: 'Unversioned',
  missing: 'Missing',
  ignored: 'Ignored (.svnignore)',
};

function statusBadgeInfo(entry: NormalizedSvnEntry): {
  badge: string;
  badgeClass: string;
  strikeThrough: boolean;
} {
  if (
    entry.itemStatus === 'conflicted' ||
    entry.propsStatus === 'conflicted' ||
    entry.treeConflicted
  ) {
    return { badge: 'C', badgeClass: 'st-conflict', strikeThrough: false };
  }
  switch (entry.itemStatus) {
    case 'modified':
      return { badge: 'M', badgeClass: 'st-modified', strikeThrough: false };
    case 'added':
      return { badge: 'A', badgeClass: 'st-added', strikeThrough: false };
    case 'deleted':
      return { badge: 'D', badgeClass: 'st-deleted', strikeThrough: true };
    case 'replaced':
      return { badge: 'R', badgeClass: 'st-modified', strikeThrough: false };
    case 'merged':
      return { badge: 'G', badgeClass: 'st-modified', strikeThrough: false };
    case 'missing':
      return { badge: '!', badgeClass: 'st-deleted', strikeThrough: true };
    case 'unversioned':
      return { badge: 'U', badgeClass: 'st-untracked', strikeThrough: false };
    default:
      return { badge: 'M', badgeClass: 'st-modified', strikeThrough: false };
  }
}

function serializeFile(entry: NormalizedSvnEntry, iconTheme?: LoadedIconTheme): SerializedFileItem {
  const { badge, badgeClass, strikeThrough } = statusBadgeInfo(entry);
  const name = path.basename(entry.fsPath);
  const relDir = path.posix.dirname(entry.relativePath);
  return {
    kind: 'file',
    name,
    fsPath: entry.fsPath,
    relativePath: entry.relativePath,
    relativeDir: relDir === '.' ? '' : relDir,
    itemStatus: entry.itemStatus,
    badge,
    badgeClass,
    strikeThrough,
    icon: iconTheme?.resolveFile(name),
  };
}

function serializeTreeNodes(
  wcRoot: string,
  groupKind: SvnGroupKind,
  nodes: TreeEntryNode[],
  iconTheme?: LoadedIconTheme,
): SerializedTreeItem[] {
  return nodes.map((node) => {
    if (node.kind === 'file') {
      return serializeFile(node.entry, iconTheme);
    }
    return {
      kind: 'folder',
      id: `${wcRoot}::${groupKind}::${node.relativePath}`,
      name: node.name,
      relativePath: node.relativePath,
      fsPath: node.fsPath,
      fileCount: node.fileCount,
      filePaths: node.filePaths,
      icon: iconTheme?.resolveFolder(node.name, false) ?? null,
      expandedIcon: iconTheme?.resolveFolder(node.name, true) ?? null,
      children: serializeTreeNodes(wcRoot, groupKind, node.children, iconTheme),
    };
  });
}

/**
 * Unified single-panel SVN Source Control WebviewView: renders the working directory root(s),
 * integrated Commit Box, and hierarchical Folder Tree / Flat List for all change groups.
 */
export class SvnSidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = 'svnex.mainView';

  private view: vscode.WebviewView | undefined;
  private viewMode: SidebarViewMode;
  private iconTheme: LoadedIconTheme | undefined;
  private repoMessageSubs: vscode.Disposable[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly manager: SvnRepositoryManager,
    private readonly workspaceState: vscode.Memento,
    private readonly aiService?: AiCommitService,
  ) {
    this.viewMode = this.workspaceState.get<SidebarViewMode>(VIEW_MODE_STATE_KEY, 'list');
    void vscode.commands.executeCommand('setContext', 'svnex.viewMode', this.viewMode);

    this.disposables.push(
      manager.onDidChangeRepositories(() => {
        this.bindRepoMessageEvents();
        this.updateViewMetadata();
        this.postState();
      }),
      manager.onDidChangeActiveRepository(() => {
        this.updateViewMetadata();
        this.postState();
      }),
      ...(aiService
        ? [
            aiService.onDidChangeGeneratingState(() => {
              this.postState();
            }),
          ]
        : []),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('svnex.showIgnoredFiles')) {
          this.postState();
        }
        if (e.affectsConfiguration('workbench.iconTheme')) {
          void this.reloadIconTheme();
        }
      }),
      vscode.window.onDidChangeActiveColorTheme(() => {
        void this.reloadIconTheme();
      }),
    );
    this.bindRepoMessageEvents();
  }

  private async reloadIconTheme(): Promise<void> {
    if (!this.view) {
      return;
    }
    this.view.webview.options = {
      enableScripts: true,
      localResourceRoots: collectIconThemeResourceRoots(),
    };
    this.iconTheme = await loadActiveIconTheme(this.view.webview);
    this.postState();
  }

  getViewMode(): SidebarViewMode {
    return this.viewMode;
  }

  async setViewMode(mode: SidebarViewMode): Promise<void> {
    if (this.viewMode === mode) {
      return;
    }
    this.viewMode = mode;
    await this.workspaceState.update(VIEW_MODE_STATE_KEY, this.viewMode);
    await vscode.commands.executeCommand('setContext', 'svnex.viewMode', this.viewMode);
    this.postState();
  }

  async toggleViewMode(): Promise<void> {
    await this.setViewMode(this.viewMode === 'tree' ? 'list' : 'tree');
  }

  private bindRepoMessageEvents(): void {
    for (const sub of this.repoMessageSubs) {
      sub.dispose();
    }
    this.repoMessageSubs = [];

    for (const repo of this.manager.getRepositories()) {
      this.repoMessageSubs.push(
        repo.onDidChangeCommitMessage((msg) => {
          this.postMessageSync(repo.wcRoot, msg);
        }),
      );
    }
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: collectIconThemeResourceRoots(),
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
          this.updateViewMetadata();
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

    this.updateViewMetadata();
    this.postState();
    void this.reloadIconTheme();
  }

  private updateViewMetadata(): void {
    if (!this.view) {
      return;
    }

    const repos = this.manager.getRepositories();
    const totalCount = repos.reduce((sum, repo) => sum + repo.getTotalVisibleCount(), 0);

    this.view.badge =
      totalCount > 0
        ? { value: totalCount, tooltip: `${totalCount} pending SVN change(s)` }
        : undefined;

    if (repos.length === 0) {
      this.view.title = 'SVN';
      this.view.description = undefined;
    } else if (repos.length === 1) {
      const single = repos[0]!;
      const rev = single.getRevision();
      const revText = rev !== undefined ? ` • r${rev}` : '';
      this.view.title = path.basename(single.wcRoot);
      this.view.description = `${single.getBranchLabel()}${revText}`;
    } else {
      this.view.title = 'Repositories';
      this.view.description = `${repos.length} working copies`;
    }
  }

  private async handleMessage(msg: WebviewInboundMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.updateViewMetadata();
        this.postState();
        return;

      case 'selectRepo':
        this.manager.setActiveRepository(msg.wcRoot);
        return;

      case 'messageChanged': {
        const repo = this.manager.getRepositoryForPath(msg.wcRoot);
        if (repo && repo.getCommitMessage() !== msg.value) {
          repo.setCommitMessage(msg.value);
        }
        return;
      }

      case 'commit': {
        const repo = this.manager.getRepositoryForPath(msg.wcRoot);
        if (repo && repo.getStagedPaths().length > 0) {
          this.manager.setActiveRepository(repo.wcRoot);
          await vscode.commands.executeCommand('svnex.commit', repo);
        }
        return;
      }

      case 'generateCommit': {
        const repo = this.manager.getRepositoryForPath(msg.wcRoot);
        if (repo) {
          this.manager.setActiveRepository(repo.wcRoot);
          await vscode.commands.executeCommand('svnex.generateCommitMessage', repo);
        }
        return;
      }

      case 'cancelGenerateCommit': {
        const repo = this.manager.getRepositoryForPath(msg.wcRoot);
        await vscode.commands.executeCommand('svnex.cancelGenerateCommitMessage', repo);
        return;
      }

      case 'selectRecentCommit': {
        const repo = this.manager.getRepositoryForPath(msg.wcRoot);
        if (repo) {
          this.manager.setActiveRepository(repo.wcRoot);
          await vscode.commands.executeCommand('svnex.selectRecentCommitMessage', repo);
        }
        return;
      }

      case 'openItem': {
        const repo = this.manager.getRepositoryForPath(msg.wcRoot);
        const fileUri = vscode.Uri.file(msg.fsPath);
        if (msg.groupKind === 'conflicts') {
          await vscode.commands.executeCommand('svnex.openMergeEditor', fileUri, repo);
        } else if (!repo || msg.groupKind === 'unversioned' || msg.groupKind === 'ignored') {
          await vscode.commands.executeCommand('vscode.open', fileUri);
        } else {
          await repo.openDiffForUri(fileUri);
        }
        return;
      }

      case 'openFile': {
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(msg.fsPath));
        return;
      }

      case 'action': {
        const uris = msg.paths.map((p) => vscode.Uri.file(p));
        if (uris.length === 0) {
          return;
        }
        const cmdMap: Record<typeof msg.action, string> = {
          stage: 'svnex.stage',
          unstage: 'svnex.unstage',
          revert: 'svnex.revert',
          delete: 'svnex.delete',
          ignore: 'svnex.addToSvnIgnore',
          resolve: 'svnex.tortoiseResolve',
          openMergeEditor: 'svnex.openMergeEditor',
          acceptMine: 'svnex.resolveAcceptMine',
          acceptTheirs: 'svnex.resolveAcceptTheirs',
          acceptWorking: 'svnex.resolveAcceptWorking',
        };
        await vscode.commands.executeCommand(cmdMap[msg.action], uris[0], uris);
        return;
      }

      case 'groupAction': {
        const repo = this.manager.getRepositoryForPath(msg.wcRoot);
        if (!repo) {
          return;
        }
        if (msg.action === 'stageAll') {
          await repo.stage(msg.paths);
        } else if (msg.action === 'unstageAll') {
          await repo.unstage(msg.paths);
        } else if (msg.action === 'revertAll') {
          const uris = msg.paths.map((p) => vscode.Uri.file(p));
          if (uris.length > 0) {
            await vscode.commands.executeCommand('svnex.revert', uris[0], uris);
          }
        }
        return;
      }

      case 'welcomeCommand': {
        const allowed = new Set([
          'svnex.linkSvnFolder',
          'svnex.checkout',
          'svnex.refresh',
          'svnex.checkEnvironment',
          'svnex.tortoiseRepoBrowser',
        ]);
        if (allowed.has(msg.command)) {
          await vscode.commands.executeCommand(msg.command);
        }
        return;
      }
    }
  }

  private buildState(): SidebarState {
    const repos = this.manager.getRepositories();
    const active = this.manager.getActiveRepository();
    const showIgnored = vscode.workspace
      .getConfiguration('svnex')
      .get<boolean>('showIgnoredFiles', false);

    const order: SvnGroupKind[] = showIgnored
      ? ['conflicts', 'staged', 'changes', 'unversioned', 'missing', 'ignored']
      : ['conflicts', 'staged', 'changes', 'unversioned', 'missing'];

    return {
      viewMode: this.viewMode,
      fontFaceCss: this.iconTheme?.fontFaceCss,
      activeWcRoot: active?.wcRoot,
      repos: repos.map((repo) => {
        const grouped = repo.getGroupedSnapshot();
        const groups: SerializedGroup[] = [];

        for (const kind of order) {
          const entries = grouped[kind];
          if (entries.length === 0 && kind !== 'changes') {
            continue;
          }

          const items: SerializedTreeItem[] =
            this.viewMode === 'tree'
              ? serializeTreeNodes(
                  repo.wcRoot,
                  kind,
                  buildCompactFolderTree(repo.wcRoot, entries),
                  this.iconTheme,
                )
              : entries.map((e) => serializeFile(e, this.iconTheme));

          groups.push({
            kind,
            label: GROUP_LABELS[kind],
            count: entries.length,
            filePaths: entries.map((e) => e.fsPath),
            items,
          });
        }

        return {
          wcRoot: repo.wcRoot,
          name: path.basename(repo.wcRoot),
          branch: repo.getBranchLabel(),
          revision: repo.getRevision(),
          message: repo.getCommitMessage(),
          isRefreshing: repo.isRefreshing(),
          isGeneratingCommit: this.aiService?.isGenerating(repo.wcRoot) ?? false,
          hasLoadedStatus: repo.hasLoadedStatus(),
          error: repo.getLastError(),
          totalCount: repo.getTotalVisibleCount(),
          incomingCount: repo.getIncomingCount(),
          remoteHeadRevision: repo.getRemoteHeadRevision(),
          counts: {
            conflicts: grouped.conflicts.length,
            staged: grouped.staged.length,
            changes: grouped.changes.length,
            unversioned: grouped.unversioned.length,
            missing: grouped.missing.length,
            ignored: grouped.ignored.length,
          },
          groups,
        };
      }),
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

  private postMessageSync(wcRoot: string, value: string): void {
    if (!this.view) {
      return;
    }
    void this.view.webview.postMessage({
      type: 'syncMessage',
      wcRoot,
      value,
    });
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('base64');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style id="themeFontStyles"></style>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0;
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      user-select: none;
    }
    .welcome {
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      font-size: 13px;
      color: var(--vscode-descriptionForeground);
    }
    .welcome p { margin: 0 0 6px; line-height: 1.45; }
    .btn-primary {
      width: 100%;
      border: none;
      border-radius: 2px;
      padding: 5px 10px;
      cursor: pointer;
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    .btn-primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
    .btn-primary:disabled {
      background: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.25));
      color: var(--vscode-disabledForeground, rgba(128, 128, 128, 0.75));
      opacity: 0.6;
      cursor: not-allowed;
    }
    .btn-secondary {
      width: 100%;
      border: none;
      border-radius: 2px;
      padding: 5px 10px;
      cursor: pointer;
      font-family: inherit;
      font-size: 12px;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    .btn-secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }

    .repo-section {
      border-bottom: 1px solid var(--vscode-sideBarSectionHeader-border, transparent);
    }
    .repo-root-header {
      display: flex;
      align-items: center;
      gap: 4px;
      height: 24px;
      padding: 0 8px;
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      cursor: pointer;
      background: var(--vscode-sideBarSectionHeader-background, transparent);
      color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-foreground));
    }
    .repo-root-header:hover { background: var(--vscode-list-hoverBackground); }
    .repo-meta {
      margin-left: auto;
      font-weight: 400;
      text-transform: none;
      letter-spacing: normal;
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
    }
    .commit-box {
      padding: 8px 10px 6px;
    }
    .input-wrapper {
      position: relative;
      margin-bottom: 6px;
    }
    textarea {
      width: 100%;
      min-height: 54px;
      max-height: 150px;
      resize: vertical;
      padding: 5px 52px 5px 8px;
      margin-bottom: 0;
      border-radius: 2px;
      border: 1px solid var(--vscode-input-border, transparent);
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font-family: inherit;
      font-size: var(--vscode-font-size);
      line-height: 1.4;
      outline: none;
    }
    textarea:focus { border-color: var(--vscode-focusBorder); }
    textarea::placeholder { color: var(--vscode-input-placeholderForeground); }
    .input-inline-actions {
      position: absolute;
      top: 4px;
      right: 5px;
      display: flex;
      align-items: center;
      gap: 2px;
      background: var(--vscode-input-background);
      border-radius: 3px;
      padding: 1px;
    }
    .inline-action-btn {
      width: 20px;
      height: 20px;
      padding: 0;
      border: none;
      border-radius: 3px;
      background: transparent;
      color: var(--vscode-input-foreground);
      opacity: 0.78;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .inline-action-btn:hover:not(:disabled) {
      opacity: 1;
      background: var(--vscode-toolbar-hoverBackground);
    }
    .inline-action-btn:disabled {
      opacity: 0.35;
      cursor: not-allowed;
    }
    .inline-action-btn.generating {
      opacity: 1;
      color: var(--vscode-progressBar-background, var(--vscode-focusBorder));
    }
    @keyframes svnex-spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    .spin {
      animation: svnex-spin 1s linear infinite;
    }

    .status-banner {
      margin-top: 5px;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
    }
    .status-banner.error { color: var(--vscode-errorForeground); font-weight: 500; }
    .status-banner.generating {
      color: var(--vscode-progressBar-background, var(--vscode-focusBorder));
      font-weight: 500;
    }

    .tree-container {
      padding-bottom: 6px;
    }
    .row {
      display: flex;
      align-items: center;
      height: 22px;
      padding-right: 6px;
      cursor: pointer;
      position: relative;
    }
    .row:hover { background: var(--vscode-list-hoverBackground); }
    .row.selected {
      background: var(--vscode-list-activeSelectionBackground);
      color: var(--vscode-list-activeSelectionForeground);
    }
    .group-row {
      font-weight: 600;
      font-size: 12px;
    }
    .chevron {
      width: 16px;
      height: 16px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      opacity: 0.85;
    }
    .icon-slot {
      width: 16px;
      height: 16px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-right: 5px;
      flex-shrink: 0;
      overflow: visible;
    }
    .theme-font-icon {
      font-style: normal;
      font-weight: normal;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      -webkit-font-smoothing: antialiased;
    }
    .theme-img-icon {
      width: 15px;
      height: 15px;
      object-fit: contain;
    }
    .badge-icon {
      font-size: 9px;
      font-weight: 800;
      letter-spacing: -0.04em;
      line-height: 1;
      font-family: var(--vscode-editor-font-family, monospace);
    }
    .row-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 13px;
    }
    .row-label.strike { text-decoration: line-through; opacity: 0.8; }
    .row-sub {
      margin-left: 6px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      flex: 1;
    }
    .row.selected .row-sub { color: inherit; opacity: 0.85; }
    .row-spacer { flex: 1; }
    .count-badge {
      margin-left: 6px;
      padding: 0 5px;
      min-width: 16px;
      height: 16px;
      line-height: 16px;
      border-radius: 8px;
      font-size: 11px;
      font-weight: 600;
      text-align: center;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      flex-shrink: 0;
    }
    .row-actions {
      display: none;
      align-items: center;
      gap: 2px;
      margin-left: 4px;
      flex-shrink: 0;
    }
    .row:hover .row-actions,
    .row:focus-within .row-actions {
      display: inline-flex;
    }
    .icon-btn {
      width: 20px;
      height: 20px;
      padding: 0;
      border: none;
      border-radius: 3px;
      background: transparent;
      color: inherit;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .icon-btn:hover { background: var(--vscode-toolbar-hoverBackground); }

    .st-badge {
      width: 14px;
      text-align: center;
      font-size: 11px;
      font-weight: 700;
      margin-left: 4px;
      flex-shrink: 0;
    }
    .st-modified { color: var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d); }
    .st-added { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); }
    .st-deleted { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
    .st-untracked { color: var(--vscode-gitDecoration-untrackedResourceForeground, #73c991); }
    .st-conflict { color: var(--vscode-gitDecoration-conflictingResourceForeground, #e4676b); }
  </style>
</head>
<body>
  <div id="root"></div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const persisted = vscode.getState() || {};
    const collapsedGroups = new Set(persisted.collapsedGroups || []);
    const collapsedFolders = new Set(persisted.collapsedFolders || []);
    const collapsedRepos = new Set(persisted.collapsedRepos || []);
    const selectedKeys = new Set();
    let lastClickedKey = null;
    let currentState = null;

    function saveUiState() {
      vscode.setState({
        collapsedGroups: Array.from(collapsedGroups),
        collapsedFolders: Array.from(collapsedFolders),
        collapsedRepos: Array.from(collapsedRepos),
      });
    }

    function svgEl(pathD, viewBox = '0 0 16 16') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      svg.setAttribute('viewBox', viewBox);
      svg.setAttribute('fill', 'none');
      for (const d of Array.isArray(pathD) ? pathD : [pathD]) {
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        p.setAttribute('d', d);
        p.setAttribute('stroke', 'currentColor');
        p.setAttribute('stroke-width', '1.35');
        p.setAttribute('stroke-linecap', 'round');
        p.setAttribute('stroke-linejoin', 'round');
        svg.appendChild(p);
      }
      return svg;
    }

    const ICONS = {
      chevronDown: () => svgEl('M4 6l4 4 4-4'),
      chevronRight: () => svgEl('M6 4l4 4-4 4'),
      folder: () => svgEl('M1.5 3.5h4.2l1.3 1.5h7.5v7.5h-13z'),
      file: () => svgEl(['M3.5 1.8h6l3 3v9.4h-9z', 'M9.5 1.8v3h3']),
      add: () => svgEl(['M8 3v10', 'M3 8h10']),
      remove: () => svgEl('M3 8h10'),
      revert: () => svgEl(['M4.5 5.5H2.2V3.2', 'M2.5 5.5A5.5 5.5 0 1 1 3 11']),
      trash: () => svgEl(['M3 4.2h10', 'M6 4.2V2.8h4v1.4', 'M4.5 4.2l.6 9h5.8l.6-9']),
      ignore: () => svgEl(['M2 8s2.3-4 6-4 6 4 6 4-2.3 4-6 4-6-4-6-4z', 'M2.5 2.5l11 11']),
      resolve: () => svgEl(['M9.8 2.8a3 3 0 0 0-3.6 3.6L2.6 10l1.4 1.4 3.6-3.6a3 3 0 0 0 3.6-3.6L9.8 5.6 8.4 4.2z']),
      mergeEditor: () => svgEl(['M4 3v10', 'M12 3v5c0 2-4 2-4 5', 'M4 8c0 2 4 2 4 5']),
      acceptMine: () => svgEl(['M3 8h7', 'M7 4l4 4-4 4', 'M13 3v10']),
      acceptTheirs: () => svgEl(['M13 8H6', 'M9 4L5 8l4 4', 'M3 3v10']),
      check: () => svgEl('M3 8.5l3.2 3.2L13 4.8'),
      openFile: () => svgEl(['M4 2.5h5.2L12.5 5.8v7.7H4z', 'M9 2.5v3.5h3.5']),
      sparkle: () =>
        svgEl([
          'M8 2l1.2 3.6L12.8 6.8l-3.6 1.2L8 11.6 6.8 8 3.2 6.8l3.6-1.2z',
          'M12.6 10.6l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5z',
        ]),
      spinner: () => {
        const s = svgEl('M8 2.5A5.5 5.5 0 1 1 2.7 9.5');
        s.classList.add('spin');
        return s;
      },
      history: () =>
        svgEl([
          'M3.2 5.2H1.6V3.6',
          'M2.1 5.2A6 6 0 1 1 2.9 11.4',
          'M8 4.8V8l2.2 1.4',
        ]),
    };

    function makeIconSlot(iconMeta, fallbackFactory) {
      const slot = document.createElement('span');
      slot.className = 'icon-slot';
      if (iconMeta && iconMeta.kind === 'font') {
        const sp = document.createElement('span');
        sp.className = 'theme-font-icon';
        sp.style.fontFamily = '"' + iconMeta.fontFamily + '"';
        sp.style.fontSize = iconMeta.fontSize || '150%';
        if (iconMeta.color) sp.style.color = iconMeta.color;
        sp.textContent = iconMeta.char;
        slot.appendChild(sp);
        return slot;
      }
      if (iconMeta && iconMeta.kind === 'image') {
        const img = document.createElement('img');
        img.className = 'theme-img-icon';
        img.alt = '';
        img.src = iconMeta.src;
        slot.appendChild(img);
        return slot;
      }
      if (iconMeta && iconMeta.kind === 'badge' && iconMeta.label) {
        const badge = document.createElement('span');
        badge.className = 'badge-icon';
        badge.style.color = iconMeta.color || 'currentColor';
        badge.textContent = iconMeta.label;
        slot.appendChild(badge);
        return slot;
      }
      slot.appendChild(fallbackFactory());
      return slot;
    }

    function makeActionButton(iconFactory, title, onClick) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'icon-btn';
      btn.title = title;
      btn.appendChild(iconFactory());
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        selectedKeys.clear();
        onClick(e);
      });
      return btn;
    }

    function renderWelcome(root) {
      const wrap = document.createElement('div');
      wrap.className = 'welcome';
      const p = document.createElement('p');
      p.textContent = 'No SVN working copy detected in this workspace.';
      wrap.appendChild(p);

      const buttons = [
        { label: 'Select SVN Folder', cmd: 'svnex.linkSvnFolder', primary: true },
        { label: 'Checkout from SVN...', cmd: 'svnex.checkout', primary: false },
        { label: 'Refresh Working Copies', cmd: 'svnex.refresh', primary: false },
        { label: 'Check SVN Environment', cmd: 'svnex.checkEnvironment', primary: false },
        { label: 'Open TortoiseSVN Repo-Browser', cmd: 'svnex.tortoiseRepoBrowser', primary: false },
      ];
      for (const b of buttons) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = b.primary ? 'btn-primary' : 'btn-secondary';
        btn.textContent = b.label;
        btn.addEventListener('click', () => {
          vscode.postMessage({ type: 'welcomeCommand', command: b.cmd });
        });
        wrap.appendChild(btn);
      }
      root.appendChild(wrap);
    }

    function buildVisibleFlatKeys(container) {
      return Array.from(container.querySelectorAll('.row[data-select-key]')).map((el) =>
        el.getAttribute('data-select-key'),
      );
    }

    function renderFileActions(actionsEl, repo, groupKind, paths, isFileRow) {
      if (
        isFileRow &&
        paths.length === 1 &&
        (groupKind === 'changes' || groupKind === 'staged' || groupKind === 'conflicts')
      ) {
        actionsEl.appendChild(
          makeActionButton(ICONS.openFile, 'Open File', () => {
            vscode.postMessage({ type: 'openFile', fsPath: paths[0] });
          }),
        );
      }
      if (groupKind === 'changes') {
        actionsEl.appendChild(
          makeActionButton(ICONS.revert, 'Revert Changes', () => {
            vscode.postMessage({ type: 'action', action: 'revert', wcRoot: repo.wcRoot, paths });
          }),
        );
        actionsEl.appendChild(
          makeActionButton(ICONS.add, 'Stage Changes', () => {
            vscode.postMessage({ type: 'action', action: 'stage', wcRoot: repo.wcRoot, paths });
          }),
        );
      } else if (groupKind === 'unversioned') {
        actionsEl.appendChild(
          makeActionButton(ICONS.ignore, 'Add to .svnignore', () => {
            vscode.postMessage({ type: 'action', action: 'ignore', wcRoot: repo.wcRoot, paths });
          }),
        );
        actionsEl.appendChild(
          makeActionButton(ICONS.add, 'Add & Stage', () => {
            vscode.postMessage({ type: 'action', action: 'stage', wcRoot: repo.wcRoot, paths });
          }),
        );
      } else if (groupKind === 'staged') {
        actionsEl.appendChild(
          makeActionButton(ICONS.remove, 'Unstage Changes', () => {
            vscode.postMessage({ type: 'action', action: 'unstage', wcRoot: repo.wcRoot, paths });
          }),
        );
      } else if (groupKind === 'missing') {
        actionsEl.appendChild(
          makeActionButton(ICONS.revert, 'Restore Missing', () => {
            vscode.postMessage({ type: 'action', action: 'revert', wcRoot: repo.wcRoot, paths });
          }),
        );
        actionsEl.appendChild(
          makeActionButton(ICONS.trash, 'Delete from SVN', () => {
            vscode.postMessage({ type: 'action', action: 'delete', wcRoot: repo.wcRoot, paths });
          }),
        );
      } else if (groupKind === 'conflicts') {
        if (isFileRow && paths.length === 1) {
          actionsEl.appendChild(
            makeActionButton(ICONS.mergeEditor, 'Open 3-Way Merge Editor', () => {
              vscode.postMessage({ type: 'action', action: 'openMergeEditor', wcRoot: repo.wcRoot, paths });
            }),
          );
        }
        actionsEl.appendChild(
          makeActionButton(ICONS.acceptMine, 'Accept Mine (Keep Local)', () => {
            vscode.postMessage({ type: 'action', action: 'acceptMine', wcRoot: repo.wcRoot, paths });
          }),
        );
        actionsEl.appendChild(
          makeActionButton(ICONS.acceptTheirs, 'Accept Theirs (Take Incoming)', () => {
            vscode.postMessage({ type: 'action', action: 'acceptTheirs', wcRoot: repo.wcRoot, paths });
          }),
        );
        actionsEl.appendChild(
          makeActionButton(ICONS.check, 'Mark as Resolved', () => {
            vscode.postMessage({ type: 'action', action: 'acceptWorking', wcRoot: repo.wcRoot, paths });
          }),
        );
        actionsEl.appendChild(
          makeActionButton(ICONS.resolve, 'TortoiseSVN Resolve', () => {
            vscode.postMessage({ type: 'action', action: 'resolve', wcRoot: repo.wcRoot, paths });
          }),
        );
      }
    }

    function renderTreeItems(parentEl, repo, groupKind, items, depth, treeRootEl) {
      for (const item of items) {
        if (item.kind === 'folder') {
          const isCollapsed = collapsedFolders.has(item.id);
          const row = document.createElement('div');
          row.className = 'row';
          row.style.paddingLeft = depth * 12 + 6 + 'px';
          row.setAttribute(
            'data-vscode-context',
            JSON.stringify({
              webviewSection: 'folder',
              groupKind,
              wcRoot: repo.wcRoot,
              fsPath: item.fsPath,
              files: item.filePaths,
              preventDefaultContextMenuItems: true,
            }),
          );

          const chev = document.createElement('span');
          chev.className = 'chevron';
          chev.appendChild(isCollapsed ? ICONS.chevronRight() : ICONS.chevronDown());
          row.appendChild(chev);

          const icon = makeIconSlot(
            isCollapsed ? item.icon : (item.expandedIcon || item.icon),
            ICONS.folder,
          );
          row.appendChild(icon);

          const label = document.createElement('span');
          label.className = 'row-label';
          label.textContent = item.name;
          label.title = item.relativePath;
          row.appendChild(label);

          const spacer = document.createElement('span');
          spacer.className = 'row-spacer';
          row.appendChild(spacer);

          const actions = document.createElement('span');
          actions.className = 'row-actions';
          renderFileActions(actions, repo, groupKind, item.filePaths, false);
          row.appendChild(actions);

          const count = document.createElement('span');
          count.className = 'count-badge';
          count.textContent = String(item.fileCount);
          row.appendChild(count);

          row.addEventListener('click', () => {
            if (collapsedFolders.has(item.id)) collapsedFolders.delete(item.id);
            else collapsedFolders.add(item.id);
            saveUiState();
            renderState(currentState);
          });

          parentEl.appendChild(row);
          if (!isCollapsed) {
            renderTreeItems(parentEl, repo, groupKind, item.children, depth + 1, treeRootEl);
          }
          continue;
        }

        const selectKey = repo.wcRoot + '::' + groupKind + '::' + item.fsPath;
        const row = document.createElement('div');
        row.className = 'row' + (selectedKeys.has(selectKey) ? ' selected' : '');
        row.style.paddingLeft = depth * 12 + 18 + 'px';
        row.setAttribute('data-select-key', selectKey);
        row.setAttribute('data-fs-path', item.fsPath);
        row.setAttribute(
          'data-vscode-context',
          JSON.stringify({
            webviewSection: 'file',
            groupKind,
            wcRoot: repo.wcRoot,
            fsPath: item.fsPath,
            preventDefaultContextMenuItems: true,
          }),
        );

        const icon = makeIconSlot(item.icon, ICONS.file);
        row.appendChild(icon);

        const label = document.createElement('span');
        label.className = 'row-label ' + item.badgeClass + (item.strikeThrough ? ' strike' : '');
        label.textContent = item.name;
        label.title = item.relativePath + ' (' + item.itemStatus + ')';
        row.appendChild(label);

        if (currentState.viewMode === 'list' && item.relativeDir) {
          const sub = document.createElement('span');
          sub.className = 'row-sub';
          sub.textContent = item.relativeDir;
          row.appendChild(sub);
        } else {
          const spacer = document.createElement('span');
          spacer.className = 'row-spacer';
          row.appendChild(spacer);
        }

        const actions = document.createElement('span');
        actions.className = 'row-actions';
        const targetPaths =
          selectedKeys.has(selectKey) && selectedKeys.size > 1
            ? Array.from(treeRootEl.querySelectorAll('.row.selected[data-fs-path]')).map((el) =>
                el.getAttribute('data-fs-path'),
              )
            : [item.fsPath];
        renderFileActions(actions, repo, groupKind, targetPaths, true);
        row.appendChild(actions);

        const badge = document.createElement('span');
        badge.className = 'st-badge ' + item.badgeClass;
        badge.textContent = item.badge;
        row.appendChild(badge);

        row.addEventListener('click', (e) => {
          if (e.ctrlKey || e.metaKey) {
            if (selectedKeys.has(selectKey)) selectedKeys.delete(selectKey);
            else selectedKeys.add(selectKey);
            lastClickedKey = selectKey;
            renderState(currentState);
            return;
          }
          if (e.shiftKey && lastClickedKey) {
            const allKeys = buildVisibleFlatKeys(treeRootEl);
            const i1 = allKeys.indexOf(lastClickedKey);
            const i2 = allKeys.indexOf(selectKey);
            if (i1 !== -1 && i2 !== -1) {
              selectedKeys.clear();
              const [lo, hi] = i1 < i2 ? [i1, i2] : [i2, i1];
              for (let k = lo; k <= hi; k++) selectedKeys.add(allKeys[k]);
              renderState(currentState);
              return;
            }
          }

          selectedKeys.clear();
          selectedKeys.add(selectKey);
          lastClickedKey = selectKey;
          renderState(currentState);
          vscode.postMessage({
            type: 'openItem',
            wcRoot: repo.wcRoot,
            fsPath: item.fsPath,
            groupKind,
          });
        });

        parentEl.appendChild(row);
      }
    }

    function renderState(state) {
      if (!state) return;
      currentState = state;

      const themeStyleEl = document.getElementById('themeFontStyles');
      if (
        themeStyleEl &&
        state.fontFaceCss !== undefined &&
        themeStyleEl.textContent !== state.fontFaceCss
      ) {
        themeStyleEl.textContent = state.fontFaceCss;
      }

      // Preserve active textarea text & focus if user is currently typing.
      const activeEl = document.activeElement;
      const focusedWcRoot =
        activeEl && activeEl.tagName === 'TEXTAREA' ? activeEl.getAttribute('data-wc-root') : null;
      const focusedDraft = focusedWcRoot ? activeEl.value : null;
      const selStart = focusedWcRoot ? activeEl.selectionStart : null;
      const selEnd = focusedWcRoot ? activeEl.selectionEnd : null;

      const root = document.getElementById('root');
      root.innerHTML = '';

      if (state.repos.length === 0) {
        renderWelcome(root);
        return;
      }

      const multiRepo = state.repos.length > 1;

      for (const repo of state.repos) {
        const section = document.createElement('div');
        section.className = 'repo-section';
        const isRepoCollapsed = multiRepo && collapsedRepos.has(repo.wcRoot);

        if (multiRepo) {
          const repoHeader = document.createElement('div');
          repoHeader.className = 'repo-root-header';
          const chev = document.createElement('span');
          chev.className = 'chevron';
          chev.appendChild(isRepoCollapsed ? ICONS.chevronRight() : ICONS.chevronDown());
          repoHeader.appendChild(chev);

          const title = document.createElement('span');
          title.textContent = repo.name;
          repoHeader.appendChild(title);

          const meta = document.createElement('span');
          meta.className = 'repo-meta';
          meta.textContent =
            repo.branch + (repo.revision !== undefined ? ' • r' + repo.revision : '');
          repoHeader.appendChild(meta);

          repoHeader.addEventListener('click', () => {
            vscode.postMessage({ type: 'selectRepo', wcRoot: repo.wcRoot });
            if (collapsedRepos.has(repo.wcRoot)) collapsedRepos.delete(repo.wcRoot);
            else collapsedRepos.add(repo.wcRoot);
            saveUiState();
            renderState(currentState);
          });
          section.appendChild(repoHeader);
        }

        if (!isRepoCollapsed) {
          const commitBox = document.createElement('div');
          commitBox.className = 'commit-box';

          const c = repo.counts;
          const canCommit = c.staged > 0 && c.conflicts === 0;
          const hasAnyPending =
            c.staged > 0 || c.changes > 0 || c.conflicts > 0 || c.unversioned > 0 || c.missing > 0;

          const inputWrap = document.createElement('div');
          inputWrap.className = 'input-wrapper';

          const ta = document.createElement('textarea');
          ta.setAttribute('data-wc-root', repo.wcRoot);
          ta.placeholder = 'Message (Ctrl+Enter to commit on ' + repo.branch + ')';
          ta.value =
            focusedDraft !== null && focusedWcRoot === repo.wcRoot ? focusedDraft : repo.message;
          ta.addEventListener('focus', () => {
            vscode.postMessage({ type: 'selectRepo', wcRoot: repo.wcRoot });
          });
          ta.addEventListener('input', () => {
            repo.message = ta.value;
            vscode.postMessage({ type: 'messageChanged', wcRoot: repo.wcRoot, value: ta.value });
          });
          ta.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              if (!canCommit) {
                return;
              }
              vscode.postMessage({ type: 'commit', wcRoot: repo.wcRoot });
            }
          });
          inputWrap.appendChild(ta);

          const inlineActions = document.createElement('div');
          inlineActions.className = 'input-inline-actions';

          const genBtn = document.createElement('button');
          genBtn.type = 'button';
          genBtn.className = 'inline-action-btn' + (repo.isGeneratingCommit ? ' generating' : '');
          if (repo.isGeneratingCommit) {
            genBtn.title = 'Generating commit message... Click to cancel';
            genBtn.appendChild(ICONS.spinner());
            genBtn.addEventListener('click', () => {
              vscode.postMessage({ type: 'cancelGenerateCommit', wcRoot: repo.wcRoot });
            });
          } else {
            genBtn.disabled = !hasAnyPending;
            genBtn.title = hasAnyPending
              ? 'Generate Commit Message with AI (Gemini)'
              : 'No pending changes to generate commit message';
            genBtn.appendChild(ICONS.sparkle());
            genBtn.addEventListener('click', () => {
              if (!hasAnyPending) {
                return;
              }
              vscode.postMessage({ type: 'generateCommit', wcRoot: repo.wcRoot });
            });
          }
          inlineActions.appendChild(genBtn);

          const historyBtn = document.createElement('button');
          historyBtn.type = 'button';
          historyBtn.className = 'inline-action-btn';
          historyBtn.title = 'Select Recent Commit Message';
          historyBtn.appendChild(ICONS.history());
          historyBtn.addEventListener('click', () => {
            vscode.postMessage({ type: 'selectRecentCommit', wcRoot: repo.wcRoot });
          });
          inlineActions.appendChild(historyBtn);

          inputWrap.appendChild(inlineActions);
          commitBox.appendChild(inputWrap);

          const commitBtn = document.createElement('button');
          commitBtn.type = 'button';
          commitBtn.className = 'btn-primary';
          commitBtn.disabled = !canCommit;
          commitBtn.textContent = '✓ Commit (' + c.staged + ')';
          if (c.conflicts > 0) {
            commitBtn.title = 'Resolve conflicts before committing';
          } else if (c.staged === 0) {
            commitBtn.title = 'Stage at least one file (+) to commit';
          } else {
            commitBtn.title = 'Commit ' + c.staged + ' staged change(s) (Ctrl+Enter)';
          }
          commitBtn.addEventListener('click', () => {
            if (!canCommit) {
              return;
            }
            vscode.postMessage({ type: 'commit', wcRoot: repo.wcRoot });
          });
          commitBox.appendChild(commitBtn);

          const banner = document.createElement('div');
          banner.className =
            'status-banner' +
            (repo.error || c.conflicts > 0 ? ' error' : repo.isGeneratingCommit ? ' generating' : '');
          if (repo.isGeneratingCommit) {
            banner.textContent = 'Generating commit message...';
          } else if (repo.error) {
            banner.textContent = 'SVN error: ' + repo.error;
          } else if (c.conflicts > 0) {
            banner.textContent = c.conflicts + ' conflict(s) — resolve before commit';
          } else if (repo.isRefreshing && !repo.hasLoadedStatus) {
            banner.textContent = 'Scanning SVN working copy...';
          } else {
            const parts = [];
            if (c.staged > 0) parts.push(c.staged + ' staged');
            if (c.changes > 0) parts.push(c.changes + ' changes');
            if (c.unversioned > 0) parts.push(c.unversioned + ' unversioned');
            if (c.missing > 0) parts.push(c.missing + ' missing');
            if (repo.incomingCount > 0) parts.push(repo.incomingCount + ' incoming');
            banner.textContent = parts.length > 0 ? parts.join(' · ') : 'Working copy clean';
          }
          commitBox.appendChild(banner);
          section.appendChild(commitBox);

          const treeContainer = document.createElement('div');
          treeContainer.className = 'tree-container';

          for (const group of repo.groups) {
            const groupId = repo.wcRoot + '::' + group.kind;
            const isCollapsed = collapsedGroups.has(groupId);

            const groupRow = document.createElement('div');
            groupRow.className = 'row group-row';
            groupRow.style.paddingLeft = '6px';

            const chev = document.createElement('span');
            chev.className = 'chevron';
            chev.appendChild(isCollapsed ? ICONS.chevronRight() : ICONS.chevronDown());
            groupRow.appendChild(chev);

            const label = document.createElement('span');
            label.className = 'row-label';
            label.textContent = group.label;
            groupRow.appendChild(label);

            const spacer = document.createElement('span');
            spacer.className = 'row-spacer';
            groupRow.appendChild(spacer);

            if (group.count > 0) {
              const actions = document.createElement('span');
              actions.className = 'row-actions';
              if (group.kind === 'changes') {
                actions.appendChild(
                  makeActionButton(ICONS.revert, 'Revert All Changes', () => {
                    vscode.postMessage({
                      type: 'groupAction',
                      action: 'revertAll',
                      wcRoot: repo.wcRoot,
                      paths: group.filePaths,
                    });
                  }),
                );
                actions.appendChild(
                  makeActionButton(ICONS.add, 'Stage All Changes', () => {
                    vscode.postMessage({
                      type: 'groupAction',
                      action: 'stageAll',
                      wcRoot: repo.wcRoot,
                      paths: group.filePaths,
                    });
                  }),
                );
              } else if (group.kind === 'unversioned') {
                actions.appendChild(
                  makeActionButton(ICONS.add, 'Add & Stage All', () => {
                    vscode.postMessage({
                      type: 'groupAction',
                      action: 'stageAll',
                      wcRoot: repo.wcRoot,
                      paths: group.filePaths,
                    });
                  }),
                );
              } else if (group.kind === 'staged') {
                actions.appendChild(
                  makeActionButton(ICONS.remove, 'Unstage All', () => {
                    vscode.postMessage({
                      type: 'groupAction',
                      action: 'unstageAll',
                      wcRoot: repo.wcRoot,
                      paths: group.filePaths,
                    });
                  }),
                );
              }
              groupRow.appendChild(actions);
            }

            const count = document.createElement('span');
            count.className = 'count-badge';
            count.textContent = String(group.count);
            groupRow.appendChild(count);

            groupRow.addEventListener('click', () => {
              if (collapsedGroups.has(groupId)) collapsedGroups.delete(groupId);
              else collapsedGroups.add(groupId);
              saveUiState();
              renderState(currentState);
            });

            treeContainer.appendChild(groupRow);
            if (!isCollapsed && group.items.length > 0) {
              renderTreeItems(treeContainer, repo, group.kind, group.items, 1, treeContainer);
            }
          }

          section.appendChild(treeContainer);
        }

        root.appendChild(section);
      }

      if (focusedWcRoot) {
        const nextTa = root.querySelector('textarea[data-wc-root]');
        const matchingTa = Array.from(root.querySelectorAll('textarea[data-wc-root]')).find(
          (el) => el.getAttribute('data-wc-root') === focusedWcRoot,
        );
        const target = matchingTa || nextTa;
        if (target) {
          target.focus();
          if (selStart !== null && selEnd !== null) {
            target.setSelectionRange(selStart, selEnd);
          }
        }
      }
    }

    window.addEventListener('message', (event) => {
      const payload = event.data;
      if (payload.type === 'syncMessage') {
        if (currentState && Array.isArray(currentState.repos)) {
          const targetRepo = currentState.repos.find((r) => r.wcRoot === payload.wcRoot);
          if (targetRepo) {
            targetRepo.message = payload.value;
          }
        }
        const matchingTa = Array.from(document.querySelectorAll('textarea[data-wc-root]')).find(
          (el) => el.getAttribute('data-wc-root') === payload.wcRoot,
        );
        if (matchingTa && matchingTa.value !== payload.value) {
          matchingTa.value = payload.value;
        }
        return;
      }
      if (payload.type === 'state') {
        renderState(payload.state);
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }

  dispose(): void {
    for (const sub of this.repoMessageSubs) {
      sub.dispose();
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

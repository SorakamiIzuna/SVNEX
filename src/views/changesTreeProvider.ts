import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SvnRepositoryManager } from '../scm/repositoryManager';
import type { NormalizedSvnEntry } from '../scm/repositoryModel';
import type { SvnRepository } from '../scm/svnRepository';

export type SvnGroupKind =
  'conflicts' | 'staged' | 'changes' | 'unversioned' | 'missing' | 'ignored';

export interface SvnRepoNode {
  kind: 'repo';
  repo: SvnRepository;
}

export interface SvnGroupNode {
  kind: 'group';
  groupKind: SvnGroupKind;
  label: string;
  repo: SvnRepository;
  entries: NormalizedSvnEntry[];
}

export interface SvnFileNode {
  kind: 'file';
  groupKind: SvnGroupKind;
  repo: SvnRepository;
  entry: NormalizedSvnEntry;
  resourceUri: vscode.Uri;
}

export type SvnTreeNode = SvnRepoNode | SvnGroupNode | SvnFileNode;

const GROUP_LABELS: Record<SvnGroupKind, string> = {
  conflicts: 'Merge / Conflicts',
  staged: 'Staged Changes',
  changes: 'Changes',
  unversioned: 'Unversioned',
  missing: 'Missing',
  ignored: 'Ignored (.svnignore)',
};

/**
 * Native TreeView displaying SVN Changes (`Conflicts`, `Staged Changes`, `Changes`,
 * `Unversioned`, `Missing`) inside the dedicated SVNEX Activity Bar sidebar, including
 * live Activity Bar count badge and inline Stage/Unstage/Revert actions.
 */
export class ChangesTreeProvider
  implements vscode.TreeDataProvider<SvnTreeNode>, vscode.Disposable
{
  static readonly viewId = 'svnex.changesView';

  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<
    SvnTreeNode | undefined | void
  >();
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private treeView: vscode.TreeView<SvnTreeNode> | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly manager: SvnRepositoryManager) {
    this.disposables.push(
      this.onDidChangeTreeDataEmitter,
      manager.onDidChangeRepositories(() => {
        this.refreshView();
      }),
    );
  }

  attachTreeView(treeView: vscode.TreeView<SvnTreeNode>): void {
    this.treeView = treeView;
    this.disposables.push(
      treeView,
      treeView.onDidChangeSelection((e) => {
        const selected = e.selection[0];
        if (selected) {
          this.manager.setActiveRepository(selected.repo.wcRoot);
        }
      }),
    );
    this.updateViewMetadata();
  }

  refreshView(): void {
    this.updateViewMetadata();
    this.onDidChangeTreeDataEmitter.fire();
  }

  private updateViewMetadata(): void {
    if (!this.treeView) {
      return;
    }

    const repos = this.manager.getRepositories();
    const totalCount = repos.reduce((sum, repo) => sum + repo.getTotalVisibleCount(), 0);

    this.treeView.badge =
      totalCount > 0
        ? { value: totalCount, tooltip: `${totalCount} pending SVN change(s)` }
        : undefined;

    if (repos.length === 1) {
      const single = repos[0]!;
      const rev = single.getRevision();
      const revText = rev !== undefined ? ` • r${rev}` : '';
      this.treeView.description = `${single.getBranchLabel()}${revText}`;
    } else if (repos.length > 1) {
      this.treeView.description = `${repos.length} repositories`;
    } else {
      this.treeView.description = undefined;
    }

    const erroredRepo = repos.find((r) => r.getLastError());
    const refreshingRepo = repos.find((r) => r.isRefreshing());
    if (erroredRepo) {
      this.treeView.message = `SVN error: ${erroredRepo.getLastError()}`;
    } else if (refreshingRepo && !refreshingRepo.hasLoadedStatus()) {
      this.treeView.message = 'Scanning SVN working copy...';
    } else {
      this.treeView.message = undefined;
    }
  }

  getTreeItem(element: SvnTreeNode): vscode.TreeItem {
    if (element.kind === 'repo') {
      const rev = element.repo.getRevision();
      const revText = rev !== undefined ? ` • r${rev}` : '';
      const count = element.repo.getTotalVisibleCount();
      const item = new vscode.TreeItem(
        path.basename(element.repo.wcRoot),
        vscode.TreeItemCollapsibleState.Expanded,
      );
      item.id = `repo:${element.repo.wcRoot}`;
      item.description = `${element.repo.getBranchLabel()}${revText} (${count})`;
      item.tooltip = element.repo.wcRoot;
      item.iconPath = new vscode.ThemeIcon('repo');
      item.contextValue = 'svnRepo';
      return item;
    }

    if (element.kind === 'group') {
      const item = new vscode.TreeItem(
        element.label,
        element.entries.length > 0
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `group:${element.repo.wcRoot}:${element.groupKind}`;
      item.description = String(element.entries.length);
      item.contextValue = `svnGroup:${element.groupKind}`;
      return item;
    }

    const item = new vscode.TreeItem(element.resourceUri, vscode.TreeItemCollapsibleState.None);
    item.id = `file:${element.repo.wcRoot}:${element.groupKind}:${element.entry.key}`;
    const relDir = path.posix.dirname(element.entry.relativePath);
    item.description = relDir === '.' ? '' : relDir;
    item.tooltip = `${element.entry.relativePath} (${element.entry.itemStatus})`;
    item.contextValue = `svnState:${element.groupKind}`;

    if (
      element.groupKind === 'unversioned' ||
      element.groupKind === 'conflicts' ||
      element.groupKind === 'ignored'
    ) {
      item.command = {
        command: 'vscode.open',
        title: 'Open File',
        arguments: [element.resourceUri],
      };
    } else {
      item.command = {
        command: 'svnex.openChanges',
        title: 'Open Changes',
        arguments: [element.resourceUri, element.repo],
      };
    }

    return item;
  }

  getChildren(element?: SvnTreeNode): SvnTreeNode[] {
    if (!element) {
      const repos = this.manager.getRepositories();
      if (repos.length === 0) {
        return [];
      }
      if (repos.length === 1) {
        return this.buildGroupNodes(repos[0]!);
      }
      return repos.map((repo) => ({ kind: 'repo', repo }));
    }

    if (element.kind === 'repo') {
      return this.buildGroupNodes(element.repo);
    }

    if (element.kind === 'group') {
      return element.entries.map((entry) => ({
        kind: 'file',
        groupKind: element.groupKind,
        repo: element.repo,
        entry,
        resourceUri: vscode.Uri.file(entry.fsPath),
      }));
    }

    return [];
  }

  private buildGroupNodes(repo: SvnRepository): SvnGroupNode[] {
    const grouped = repo.getGroupedSnapshot();
    const showIgnored = vscode.workspace
      .getConfiguration('svnex')
      .get<boolean>('showIgnoredFiles', false);

    const order: SvnGroupKind[] = showIgnored
      ? ['conflicts', 'staged', 'changes', 'unversioned', 'missing', 'ignored']
      : ['conflicts', 'staged', 'changes', 'unversioned', 'missing'];
    const nodes: SvnGroupNode[] = [];

    for (const groupKind of order) {
      const entries = grouped[groupKind];
      if (entries.length === 0 && groupKind !== 'changes') {
        continue;
      }
      nodes.push({
        kind: 'group',
        groupKind,
        label: GROUP_LABELS[groupKind],
        repo,
        entries,
      });
    }

    return nodes;
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

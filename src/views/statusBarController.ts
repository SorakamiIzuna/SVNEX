import * as vscode from 'vscode';
import type { SvnRepositoryManager } from '../scm/repositoryManager';

function formatRelativeTime(timestampMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) {
    return 'just now';
  }
  const min = Math.floor(diffSec / 60);
  if (min < 60) {
    return `${min}m ago`;
  }
  const hrs = Math.floor(min / 60);
  if (hrs < 24) {
    return `${hrs}h ago`;
  }
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

/**
 * Displays the active SVN working copy branch/revision and remote Sync/Incoming status
 * in the editor Status Bar.
 */
export class StatusBarController implements vscode.Disposable {
  private readonly branchItem: vscode.StatusBarItem;
  private readonly syncItem: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly manager: SvnRepositoryManager) {
    this.branchItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.branchItem.command = 'svnex.branchQuickActions';

    this.syncItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
    this.syncItem.command = 'svnex.sync';

    this.disposables.push(
      this.branchItem,
      this.syncItem,
      manager.onDidChangeRepositories(() => this.update()),
      manager.onDidChangeActiveRepository(() => this.update()),
    );
    this.update();
  }

  update(): void {
    const active = this.manager.getActiveRepository();
    if (!active) {
      this.branchItem.hide();
      this.syncItem.hide();
      return;
    }

    const branch = active.getBranchLabel();
    const rev = active.getRevision();
    const count = active.getTotalVisibleCount();
    const revText = rev !== undefined ? ` r${rev}` : '';
    const countText = count > 0 ? ` (${count})` : '';

    this.branchItem.text = `$(git-branch) SVN: ${branch}${revText}${countText}`;
    this.branchItem.tooltip =
      `SVNEX Working Copy: ${active.wcRoot}\n` +
      `Branch: ${branch}${revText}\n` +
      `Click for Switch / Branch / Merge / Sidebar actions`;
    this.branchItem.show();

    const incomingCount = active.getIncomingCount();
    const remoteHead = active.getRemoteHeadRevision();
    const isChecking = active.isCheckingRemote();
    const lastChecked = active.getLastRemoteCheckAt();
    const remoteErr = active.getRemoteCheckError();

    if (isChecking) {
      this.syncItem.text = '$(sync~spin)';
      this.syncItem.tooltip = 'Checking SVN server for incoming changes...';
    } else if (incomingCount > 0) {
      this.syncItem.text = `$(cloud-download) ${incomingCount}↓`;
      const headLabel = remoteHead !== undefined ? ` (server HEAD r${remoteHead})` : '';
      this.syncItem.tooltip =
        `${incomingCount} incoming change(s) from SVN server${headLabel}\n` +
        `Click to run SVN Update`;
    } else {
      this.syncItem.text = '$(sync)';
      const lines = [`SVN Sync (${branch}${revText})`];
      if (remoteHead !== undefined) {
        lines.push(`Server HEAD: r${remoteHead} (up to date)`);
      }
      if (lastChecked !== undefined) {
        lines.push(`Last checked: ${formatRelativeTime(lastChecked)}`);
      }
      if (remoteErr) {
        if (/E170001|E215004|Authentication failed|Authentication realm/i.test(remoteErr)) {
          lines.push('Authentication required — click Sync to sign in');
        } else {
          lines.push(`Last check failed: ${remoteErr}`);
        }
      }
      lines.push('Click to check incoming revisions (`svn status -u`)');
      this.syncItem.tooltip = lines.join('\n');
    }
    this.syncItem.show();
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

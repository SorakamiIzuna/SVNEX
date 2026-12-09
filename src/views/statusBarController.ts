import * as vscode from 'vscode';
import type { SvnRepositoryManager } from '../scm/repositoryManager';

/**
 * Displays the active SVN working copy branch and revision in the editor Status Bar.
 * Clicking it opens/focuses the dedicated SVNEX sidebar.
 */
export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly manager: SvnRepositoryManager) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
    this.item.command = 'svnex.focusSidebar';

    this.disposables.push(
      this.item,
      manager.onDidChangeRepositories(() => this.update()),
      manager.onDidChangeActiveRepository(() => this.update()),
    );
    this.update();
  }

  update(): void {
    const active = this.manager.getActiveRepository();
    if (!active) {
      this.item.hide();
      return;
    }

    const branch = active.getBranchLabel();
    const rev = active.getRevision();
    const count = active.getTotalVisibleCount();
    const revText = rev !== undefined ? ` r${rev}` : '';
    const countText = count > 0 ? ` (${count})` : '';

    this.item.text = `$(git-branch) SVN: ${branch}${revText}${countText}`;
    this.item.tooltip = `SVNEX Working Copy: ${active.wcRoot}\nClick to open SVN Sidebar`;
    this.item.show();
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

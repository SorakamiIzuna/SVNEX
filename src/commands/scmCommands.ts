import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SvnRepositoryManager } from '../scm/repositoryManager';
import type { SmartCommitMode } from '../scm/repositoryModel';
import {
  SVN_IGNORE_FILENAME,
  appendToSvnIgnoreFile,
  formatSvnIgnorePattern,
} from '../scm/svnIgnore';
import { SvnRepository } from '../scm/svnRepository';
import type { TortoiseCommand, TortoiseLauncher } from '../svn/tortoiseLauncher';
import { SvnCommandError } from '../svn/types';

function extractResourceUris(firstArg: unknown, restArgs: unknown[]): vscode.Uri[] {
  const uris: vscode.Uri[] = [];
  const seen = new Set<string>();

  const pushUri = (uri: vscode.Uri) => {
    if (uri.scheme !== 'file') {
      return;
    }
    const key = uri.toString();
    if (!seen.has(key)) {
      seen.add(key);
      uris.push(uri);
    }
  };

  const inspect = (value: unknown) => {
    if (!value) {
      return;
    }
    if (value instanceof vscode.Uri) {
      pushUri(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        inspect(item);
      }
      return;
    }
    if (typeof value === 'object') {
      if ('resourceUri' in value && value.resourceUri instanceof vscode.Uri) {
        pushUri(value.resourceUri);
        return;
      }
      if ('resourceStates' in value && Array.isArray(value.resourceStates)) {
        for (const state of value.resourceStates) {
          inspect(state);
        }
        return;
      }
      if ('entries' in value && Array.isArray(value.entries)) {
        for (const entry of value.entries) {
          if (
            entry &&
            typeof entry === 'object' &&
            'fsPath' in entry &&
            typeof entry.fsPath === 'string'
          ) {
            pushUri(vscode.Uri.file(entry.fsPath));
          }
        }
        return;
      }
      if ('files' in value && Array.isArray(value.files)) {
        for (const filePath of value.files) {
          if (typeof filePath === 'string') {
            pushUri(vscode.Uri.file(filePath));
          }
        }
        return;
      }
      if ('fsPath' in value && typeof value.fsPath === 'string') {
        pushUri(vscode.Uri.file(value.fsPath));
      }
    }
  };

  inspect(firstArg);
  // VS Code explorer/context passes (clickedUri, selectedUris[]) while scm/resourceState/context
  // passes (clickedResourceState, ...otherSelectedResourceStates).
  for (const arg of restArgs) {
    inspect(arg);
  }

  return uris;
}

function groupUrisByRepository(
  manager: SvnRepositoryManager,
  uris: vscode.Uri[],
): Map<SvnRepository, string[]> {
  const grouped = new Map<SvnRepository, string[]>();
  for (const uri of uris) {
    const repo = manager.getRepositoryForPath(uri.fsPath);
    if (!repo) {
      continue;
    }
    const list = grouped.get(repo) ?? [];
    list.push(uri.fsPath);
    grouped.set(repo, list);
  }
  return grouped;
}

async function handleCommandError(
  error: unknown,
  repo?: SvnRepository,
  output?: vscode.OutputChannel,
): Promise<void> {
  if (error instanceof SvnCommandError) {
    if (error.code === 'CANCELLED') {
      return;
    }

    if (error.code === 'SVN_NOT_FOUND') {
      const action = await vscode.window.showWarningMessage(
        error.message,
        'Open Settings',
        'Show Output',
      );
      if (action === 'Open Settings') {
        await vscode.commands.executeCommand('workbench.action.openSettings', 'svnex');
      } else if (action === 'Show Output') {
        output?.show(true);
      }
      return;
    }

    if (error.code === 'WC_LOCKED' && repo) {
      const action = await vscode.window.showErrorMessage(
        'SVN working copy is locked. Run Cleanup to unlock it.',
        'Run SVN Cleanup',
        'Show Output',
      );
      if (action === 'Run SVN Cleanup') {
        await vscode.commands.executeCommand('svnex.cleanup', repo);
      } else if (action === 'Show Output') {
        output?.show(true);
      }
      return;
    }

    if (/out of date|E155011|E160028/i.test(error.stderr) && repo) {
      const action = await vscode.window.showErrorMessage(
        'SVN commit failed because the working copy is out of date.',
        'Run SVN Update',
        'Show Output',
      );
      if (action === 'Run SVN Update') {
        await vscode.commands.executeCommand('svnex.update', repo);
      } else if (action === 'Show Output') {
        output?.show(true);
      }
      return;
    }

    const action = await vscode.window.showErrorMessage(
      `SVN Error: ${error.message}`,
      'Show Output',
    );
    if (action === 'Show Output') {
      output?.show(true);
    }
    return;
  }

  const message = error instanceof Error ? error.message : String(error);
  await vscode.window.showErrorMessage(`SVNEX Error: ${message}`);
}

function getSmartCommitMode(): SmartCommitMode {
  return vscode.workspace
    .getConfiguration('svnex')
    .get<SmartCommitMode>('enableSmartCommit', 'prompt');
}

/**
 * Registers all Phase 1 Source Control and TortoiseSVN quick-launch commands.
 */
export function registerScmCommands(
  context: vscode.ExtensionContext,
  manager: SvnRepositoryManager,
  tortoiseLauncher: TortoiseLauncher,
  output: vscode.OutputChannel,
): void {
  const register = (id: string, handler: (...args: unknown[]) => unknown) => {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  };

  register('svnex.focusSidebar', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.svnex');
  });

  register('svnex.linkSvnFolder', async () => {
    const selected = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Select SVN Working Copy Folder',
    });
    const folder = selected?.[0];
    if (!folder) {
      return;
    }

    const repo = await manager.addLinkedFolder(folder.fsPath);
    if (!repo) {
      await vscode.window.showWarningMessage(
        `"${folder.fsPath}" is not inside an SVN working copy (no .svn directory found).`,
      );
      return;
    }

    await vscode.commands.executeCommand('workbench.view.extension.svnex');
    void vscode.window.showInformationMessage(`SVNEX: Linked "${path.basename(repo.wcRoot)}"`);
  });

  register('svnex.openChanges', async (uriArg?: unknown, repoArg?: unknown) => {
    const uri = uriArg instanceof vscode.Uri ? uriArg : extractResourceUris(uriArg, [])[0];
    if (!uri) {
      return;
    }
    const repo =
      repoArg instanceof SvnRepository ? repoArg : manager.getRepositoryForPath(uri.fsPath);
    if (!repo) {
      await vscode.commands.executeCommand('vscode.open', uri);
      return;
    }
    await repo.openDiffForUri(uri);
  });

  register('svnex.openFile', async (firstArg?: unknown, ...restArgs: unknown[]) => {
    const uris = extractResourceUris(firstArg, restArgs);
    for (const uri of uris) {
      await vscode.commands.executeCommand('vscode.open', uri);
    }
  });

  register('svnex.refresh', async (arg?: unknown) => {
    const repo = manager.resolveFromContext(arg);
    if (repo) {
      await repo.refresh();
      return;
    }
    await manager.scanWorkspaceFolders();
    await Promise.all(manager.getRepositories().map((r) => r.refresh()));
  });

  register('svnex.stage', async (firstArg?: unknown, ...restArgs: unknown[]) => {
    const uris = extractResourceUris(firstArg, restArgs);
    const grouped = groupUrisByRepository(manager, uris);
    for (const [repo, paths] of grouped.entries()) {
      try {
        await repo.stage(paths);
      } catch (error) {
        await handleCommandError(error, repo, output);
      }
    }
  });

  register('svnex.unstage', async (firstArg?: unknown, ...restArgs: unknown[]) => {
    const uris = extractResourceUris(firstArg, restArgs);
    const grouped = groupUrisByRepository(manager, uris);
    for (const [repo, paths] of grouped.entries()) {
      try {
        await repo.unstage(paths);
      } catch (error) {
        await handleCommandError(error, repo, output);
      }
    }
  });

  register('svnex.stageAll', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      return;
    }
    try {
      // If invoked inline on a specific group (e.g. `Changes` or `Unversioned`), stage only that group.
      const groupEntries =
        arg &&
        typeof arg === 'object' &&
        'kind' in arg &&
        arg.kind === 'group' &&
        'entries' in arg &&
        Array.isArray(arg.entries)
          ? arg.entries
              .map((entry) =>
                entry &&
                typeof entry === 'object' &&
                'fsPath' in entry &&
                typeof entry.fsPath === 'string'
                  ? entry.fsPath
                  : undefined,
              )
              .filter((p): p is string => Boolean(p))
          : null;

      if (groupEntries) {
        await repo.stage(groupEntries);
      } else {
        await repo.stageAll();
      }
    } catch (error) {
      await handleCommandError(error, repo, output);
    }
  });

  register('svnex.unstageAll', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      return;
    }
    try {
      await repo.unstageAll();
    } catch (error) {
      await handleCommandError(error, repo, output);
    }
  });

  register('svnex.addToSvnIgnore', async (firstArg?: unknown, ...restArgs: unknown[]) => {
    const uris = extractResourceUris(firstArg, restArgs);
    if (uris.length === 0) {
      return;
    }

    const grouped = groupUrisByRepository(manager, uris);
    for (const [repo, paths] of grouped.entries()) {
      try {
        const patterns = await Promise.all(
          paths.map((targetPath) => formatSvnIgnorePattern(repo.wcRoot, targetPath)),
        );
        const result = await appendToSvnIgnoreFile(repo.wcRoot, patterns);
        await repo.reloadSvnIgnore();

        const summary =
          result.added.length > 0
            ? `Added ${result.added.length} pattern(s) to .svnignore.`
            : 'Selected pattern(s) already exist in .svnignore.';
        const action = await vscode.window.showInformationMessage(summary, 'Open .svnignore');
        if (action === 'Open .svnignore') {
          const doc = await vscode.workspace.openTextDocument(result.filePath);
          await vscode.window.showTextDocument(doc);
        }
      } catch (error) {
        await handleCommandError(error, repo, output);
      }
    }
  });

  register('svnex.openSvnIgnore', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      await vscode.window.showInformationMessage('No SVN working copy found in workspace.');
      return;
    }

    const ignoreFilePath = path.join(repo.wcRoot, SVN_IGNORE_FILENAME);
    try {
      await fs.access(ignoreFilePath);
    } catch {
      await fs.writeFile(
        ignoreFilePath,
        '# Local SVN ignore patterns (gitignore syntax, used by SVNEX)\n',
        'utf8',
      );
      await repo.reloadSvnIgnore();
    }

    const doc = await vscode.workspace.openTextDocument(ignoreFilePath);
    await vscode.window.showTextDocument(doc);
  });

  register('svnex.add', async (firstArg?: unknown, ...restArgs: unknown[]) => {
    const uris = extractResourceUris(firstArg, restArgs);
    const grouped = groupUrisByRepository(manager, uris);
    for (const [repo, paths] of grouped.entries()) {
      try {
        await repo.add(paths);
      } catch (error) {
        await handleCommandError(error, repo, output);
      }
    }
  });

  register('svnex.delete', async (firstArg?: unknown, ...restArgs: unknown[]) => {
    const uris = extractResourceUris(firstArg, restArgs);
    const grouped = groupUrisByRepository(manager, uris);

    for (const [repo, paths] of grouped.entries()) {
      const groupedSnapshot = repo.getGroupedSnapshot();
      const missingSet = new Set(groupedSnapshot.missing.map((e) => e.fsPath));
      const allMissing = paths.every((p) => missingSet.has(p));

      if (!allMissing) {
        const label =
          paths.length === 1
            ? `Mark "${path.basename(paths[0]!)}" as deleted in SVN?`
            : `Mark ${paths.length} selected items as deleted in SVN?`;
        const confirmed = await vscode.window.showWarningMessage(
          label,
          { modal: true },
          'Delete from SVN',
        );
        if (confirmed !== 'Delete from SVN') {
          continue;
        }
      }

      try {
        await repo.delete(paths);
      } catch (error) {
        await handleCommandError(error, repo, output);
      }
    }
  });

  register('svnex.revert', async (firstArg?: unknown, ...restArgs: unknown[]) => {
    const uris = extractResourceUris(firstArg, restArgs);
    if (uris.length === 0) {
      return;
    }

    const promptText =
      uris.length === 1
        ? `Are you sure you want to revert changes in "${path.basename(uris[0]!.fsPath)}"?`
        : `Are you sure you want to revert changes in ${uris.length} selected files?`;
    const confirmed = await vscode.window.showWarningMessage(
      promptText,
      { modal: true },
      'Revert Changes',
    );
    if (confirmed !== 'Revert Changes') {
      return;
    }

    const grouped = groupUrisByRepository(manager, uris);
    for (const [repo, paths] of grouped.entries()) {
      try {
        await repo.revert(paths);
      } catch (error) {
        await handleCommandError(error, repo, output);
      }
    }
  });

  register('svnex.revertAll', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      return;
    }

    const groupEntries =
      arg &&
      typeof arg === 'object' &&
      'kind' in arg &&
      arg.kind === 'group' &&
      'entries' in arg &&
      Array.isArray(arg.entries)
        ? arg.entries
            .map((entry) =>
              entry &&
              typeof entry === 'object' &&
              'fsPath' in entry &&
              typeof entry.fsPath === 'string'
                ? entry.fsPath
                : undefined,
            )
            .filter((p): p is string => Boolean(p))
        : null;

    if (groupEntries && groupEntries.length === 0) {
      return;
    }

    const confirmMessage = groupEntries
      ? `Discard ${groupEntries.length} unstaged change(s) in "${path.basename(repo.wcRoot)}"?`
      : `Discard ALL local SVN changes in "${path.basename(repo.wcRoot)}"?`;
    const confirmed = await vscode.window.showWarningMessage(
      confirmMessage,
      { modal: true },
      'Revert All',
    );
    if (confirmed !== 'Revert All') {
      return;
    }

    try {
      if (groupEntries) {
        await repo.revert(groupEntries);
      } else {
        await repo.revertAll();
      }
    } catch (error) {
      await handleCommandError(error, repo, output);
    }
  });

  register('svnex.commit', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      await vscode.window.showInformationMessage('No SVN working copy found in workspace.');
      return;
    }

    const resolution = repo.resolveCommitTargets(getSmartCommitMode());
    if (resolution.kind === 'blocked-conflicts') {
      const action = await vscode.window.showWarningMessage(
        `Cannot commit: ${resolution.conflictCount} conflicted file(s) must be resolved first.`,
        'TortoiseSVN Resolve',
      );
      if (action === 'TortoiseSVN Resolve') {
        await vscode.commands.executeCommand('svnex.tortoiseResolve', repo);
      }
      return;
    }

    if (resolution.kind === 'nothing-to-commit') {
      const hint = resolution.hasUnversionedOrMissing
        ? 'No tracked changes to commit. Stage (+) unversioned files or delete missing files first.'
        : 'There are no changes to commit.';
      await vscode.window.showInformationMessage(hint);
      return;
    }

    let targets: string[];
    if (resolution.kind === 'needs-confirmation') {
      const answer = await vscode.window.showInformationMessage(
        `There are no staged changes. Would you like to commit all ${resolution.paths.length} tracked change(s)?`,
        { modal: true },
        'Yes',
        'Always',
      );
      if (answer === 'Always') {
        await vscode.workspace
          .getConfiguration('svnex')
          .update('enableSmartCommit', 'all', vscode.ConfigurationTarget.Global);
        targets = resolution.paths;
      } else if (answer === 'Yes') {
        targets = resolution.paths;
      } else {
        return;
      }
    } else {
      targets = resolution.paths;
    }

    let message = repo.getCommitMessage().trim();
    if (!message) {
      const prompted = await vscode.window.showInputBox({
        title: 'SVN Commit',
        prompt: 'Enter commit message',
        placeHolder: 'feat: describe your changes...',
        ignoreFocusOut: true,
      });
      if (!prompted?.trim()) {
        return;
      }
      message = prompted.trim();
      repo.setCommitMessage(message);
    }

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.SourceControl,
          title: `SVN: Committing ${targets.length} item(s)...`,
          cancellable: true,
        },
        async (_progress, token) => {
          await repo.commit(message, targets, token);
        },
      );
      void vscode.window.showInformationMessage(`SVN: Committed ${targets.length} item(s).`);
    } catch (error) {
      await handleCommandError(error, repo, output);
    }
  });

  register('svnex.update', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      await vscode.window.showInformationMessage('No SVN working copy found in workspace.');
      return;
    }

    try {
      const summary = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.SourceControl,
          title: `SVN: Updating "${path.basename(repo.wcRoot)}"...`,
          cancellable: true,
        },
        async (_progress, token) => repo.update(token),
      );

      const grouped = repo.getGroupedSnapshot();
      if (grouped.conflicts.length > 0) {
        const action = await vscode.window.showWarningMessage(
          `SVN Update finished with ${grouped.conflicts.length} conflict(s).`,
          'TortoiseSVN Resolve',
        );
        if (action === 'TortoiseSVN Resolve') {
          await vscode.commands.executeCommand('svnex.tortoiseResolve', repo);
        }
      } else {
        const lastLine = summary.split(/\r?\n/).filter(Boolean).pop() ?? 'Update complete.';
        void vscode.window.showInformationMessage(`SVN: ${lastLine}`);
      }
    } catch (error) {
      await handleCommandError(error, repo, output);
    }
  });

  register('svnex.cleanup', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      return;
    }

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.SourceControl,
          title: 'SVN: Running Cleanup...',
          cancellable: false,
        },
        async () => {
          await repo.cleanup();
        },
      );
      void vscode.window.showInformationMessage('SVN: Cleanup completed.');
    } catch (error) {
      await handleCommandError(error, repo, output);
    }
  });

  const launchTortoise = async (
    command: TortoiseCommand,
    firstArg?: unknown,
    restArgs: unknown[] = [],
  ) => {
    const uris = extractResourceUris(firstArg, restArgs);
    const repo =
      uris.length > 0
        ? manager.getRepositoryForPath(uris[0]!.fsPath)
        : await manager.pickRepository(firstArg);

    if (!repo && uris.length === 0 && command !== 'repobrowser') {
      await vscode.window.showInformationMessage('No SVN working copy found in workspace.');
      return;
    }

    let targets: string[];
    if (uris.length > 0) {
      targets = uris.map((u) => u.fsPath);
    } else if (command === 'commit' && repo) {
      const staged = repo.getStagedPaths();
      targets = staged.length > 0 ? staged : [repo.wcRoot];
    } else if (repo) {
      targets = [repo.wcRoot];
    } else {
      targets = [];
    }

    const commitMessage = command === 'commit' && repo ? repo.getCommitMessage() : undefined;

    try {
      await tortoiseLauncher.launch({
        command,
        targets,
        commitMessage,
        cwd: repo?.wcRoot,
      });
    } catch (error) {
      await handleCommandError(error, repo, output);
    }
  };

  register('svnex.tortoiseCommit', (firstArg?: unknown, ...restArgs: unknown[]) =>
    launchTortoise('commit', firstArg, restArgs),
  );
  register('svnex.tortoiseUpdate', (firstArg?: unknown, ...restArgs: unknown[]) =>
    launchTortoise('update', firstArg, restArgs),
  );
  register('svnex.tortoiseLog', (firstArg?: unknown, ...restArgs: unknown[]) =>
    launchTortoise('log', firstArg, restArgs),
  );
  register('svnex.tortoiseRepoBrowser', (firstArg?: unknown, ...restArgs: unknown[]) =>
    launchTortoise('repobrowser', firstArg, restArgs),
  );
  register('svnex.tortoiseDiff', (firstArg?: unknown, ...restArgs: unknown[]) =>
    launchTortoise('diff', firstArg, restArgs),
  );
  register('svnex.tortoiseResolve', (firstArg?: unknown, ...restArgs: unknown[]) =>
    launchTortoise('resolve', firstArg, restArgs),
  );
  register('svnex.tortoiseMerge', (firstArg?: unknown, ...restArgs: unknown[]) =>
    launchTortoise('merge', firstArg, restArgs),
  );

  register('svnex.tortoiseQuickMenu', async (firstArg?: unknown, ...restArgs: unknown[]) => {
    const items: Array<vscode.QuickPickItem & { cmd: TortoiseCommand }> = [
      {
        label: '$(check) TortoiseSVN: Commit',
        description: 'Open Commit dialog (pre-fills message from Source Control box)',
        cmd: 'commit',
      },
      {
        label: '$(cloud-download) TortoiseSVN: Update',
        description: 'Open Update dialog',
        cmd: 'update',
      },
      {
        label: '$(history) TortoiseSVN: Show Log',
        description: 'Inspect repository revision history',
        cmd: 'log',
      },
      {
        label: '$(folder-library) TortoiseSVN: Repo-Browser',
        description: 'Browse remote SVN repository tree',
        cmd: 'repobrowser',
      },
      {
        label: '$(git-merge) TortoiseSVN: Merge',
        description: 'Open Merge wizard',
        cmd: 'merge',
      },
      {
        label: '$(tools) TortoiseSVN: Resolve',
        description: 'Resolve conflicted files',
        cmd: 'resolve',
      },
    ];

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Quick-open TortoiseSVN dialog...',
    });
    if (picked) {
      await launchTortoise(picked.cmd, firstArg, restArgs);
    }
  });
}

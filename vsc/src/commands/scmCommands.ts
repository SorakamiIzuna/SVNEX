import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AiCommitService } from '../ai/aiService';
import type { CommitHistoryStore } from '../ai/commitHistory';
import type { GeminiProvider } from '../ai/geminiProvider';
import { AiGenerationError } from '../ai/types';
import type { SvnRepositoryManager } from '../scm/repositoryManager';
import {
  type SmartCommitMode,
  buildBranchOrTagUrl,
  parseRevisionRangeInput,
} from '../scm/repositoryModel';
import {
  SVN_IGNORE_FILENAME,
  appendToSvnIgnoreFile,
  formatSvnIgnorePattern,
} from '../scm/svnIgnore';
import { SvnRepository } from '../scm/svnRepository';
import type { SvnAuthManager } from '../svn/svnAuth';
import { extractSvnAuthRealm } from '../svn/svnRunner';
import type { TortoiseCommand, TortoiseLauncher } from '../svn/tortoiseLauncher';
import { SvnCommandError, type SvnResolveAccept } from '../svn/types';

export interface ScmCommandServices {
  aiService: AiCommitService;
  geminiProvider: GeminiProvider;
  commitHistory: CommitHistoryStore;
  authManager: SvnAuthManager;
}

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
  authManager?: SvnAuthManager,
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

    if (error.code === 'AUTH_REQUIRED') {
      const action = await vscode.window.showErrorMessage(
        'SVN authentication required or failed.',
        ...(authManager ? ['Enter Credentials'] : []),
        'Show Output',
      );
      if (action === 'Enter Credentials' && authManager) {
        const realm = extractSvnAuthRealm(error.stderr);
        await authManager.promptUserForCredentials(repo?.wcRoot ?? 'svn', realm, true);
      } else if (action === 'Show Output') {
        output?.show(true);
      }
      return;
    }

    if (error.code === 'SSL_UNTRUSTED') {
      const tortoiseOption = process.platform === 'win32' && repo ? ['Open TortoiseSVN Log'] : [];
      const action = await vscode.window.showErrorMessage(
        'SVN server SSL certificate verification failed. Accept the certificate via TortoiseSVN or svn CLI first.',
        ...tortoiseOption,
        'Show Output',
      );
      if (action === 'Open TortoiseSVN Log' && repo) {
        await vscode.commands.executeCommand('svnex.tortoiseLog', repo);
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

function encodeRepoUrlSubpath(repoRoot: string, subpath: string): string {
  const root = repoRoot.replace(/\/+$/, '');
  const segments = subpath
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s));
  return `${root}/${segments.join('/')}`;
}

async function promptConflictActions(repo: SvnRepository, title: string): Promise<void> {
  const grouped = repo.getGroupedSnapshot();
  if (grouped.conflicts.length === 0) {
    return;
  }

  const firstConflict = grouped.conflicts[0]!;
  const action = await vscode.window.showWarningMessage(
    `${title} (${grouped.conflicts.length} conflict(s))`,
    'Open 3-Way Merge Editor',
    'TortoiseSVN Resolve',
  );
  if (action === 'Open 3-Way Merge Editor') {
    await vscode.commands.executeCommand(
      'svnex.openMergeEditor',
      vscode.Uri.file(firstConflict.fsPath),
      repo,
    );
  } else if (action === 'TortoiseSVN Resolve') {
    await vscode.commands.executeCommand('svnex.tortoiseResolve', repo);
  }
}

async function pickBranchOrTagUrl(
  repo: SvnRepository,
  title: string,
  placeHolder: string,
): Promise<{ url: string; label: string } | undefined> {
  const listing = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: 'SVN: Loading repository branches & tags...',
    },
    () => repo.listBranchesAndTags(),
  );

  const repoRoot = listing.repoRoot;
  type BranchPickItem = vscode.QuickPickItem & { url?: string; isCustom?: boolean };
  const items: BranchPickItem[] = [];

  if (repoRoot) {
    if (listing.hasTrunk) {
      const trunkUrl = encodeRepoUrlSubpath(repoRoot, 'trunk');
      items.push({
        label: '$(git-branch) trunk',
        description: listing.currentUrl === trunkUrl ? '(current)' : trunkUrl,
        url: trunkUrl,
      });
    }
    for (const branch of listing.branches) {
      const branchUrl = encodeRepoUrlSubpath(repoRoot, `branches/${branch}`);
      items.push({
        label: `$(git-branch) branches/${branch}`,
        description: listing.currentUrl === branchUrl ? '(current)' : branchUrl,
        url: branchUrl,
      });
    }
    for (const tag of listing.tags) {
      const tagUrl = encodeRepoUrlSubpath(repoRoot, `tags/${tag}`);
      items.push({
        label: `$(tag) tags/${tag}`,
        description: listing.currentUrl === tagUrl ? '(current)' : tagUrl,
        url: tagUrl,
      });
    }
  }

  items.push({
    label: '$(edit) Enter custom SVN URL...',
    description: listing.currentUrl ?? repoRoot ?? '',
    isCustom: true,
  });

  const picked = await vscode.window.showQuickPick(items, { title, placeHolder });
  if (!picked) {
    return undefined;
  }

  if (picked.isCustom) {
    const entered = await vscode.window.showInputBox({
      title,
      prompt: 'Enter target SVN repository URL (or ^/relative path)',
      value: listing.currentUrl ?? repoRoot ?? '',
      ignoreFocusOut: true,
      validateInput: (val) => (val.trim() ? null : 'URL is required'),
    });
    const clean = entered?.trim();
    if (!clean) {
      return undefined;
    }
    if (clean.startsWith('^/') && repoRoot) {
      const expanded = encodeRepoUrlSubpath(repoRoot, clean.slice(2));
      return { url: expanded, label: clean };
    }
    return { url: clean, label: clean };
  }

  return picked.url
    ? { url: picked.url, label: picked.label.replace(/^\$\([^)]+\)\s*/, '') }
    : undefined;
}

/**
 * Registers Source Control, AI Commit Generation, Auth, and TortoiseSVN quick-launch commands.
 */
export function registerScmCommands(
  context: vscode.ExtensionContext,
  manager: SvnRepositoryManager,
  tortoiseLauncher: TortoiseLauncher,
  output: vscode.OutputChannel,
  services: ScmCommandServices,
): void {
  const register = (id: string, handler: (...args: unknown[]) => unknown) => {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  };

  const showError = (error: unknown, repo?: SvnRepository) =>
    handleCommandError(error, repo, output, services.authManager);

  const handleAiGenerationError = async (error: unknown, repo: SvnRepository): Promise<void> => {
    if (error instanceof AiGenerationError) {
      if (error.code === 'CANCELLED') {
        return;
      }
      if (error.code === 'NO_CHANGES') {
        void vscode.window.showInformationMessage(error.message);
        return;
      }
      if (error.code === 'MISSING_API_KEY') {
        const action = await vscode.window.showWarningMessage(
          error.message,
          'Set Gemini API Key',
          'Open AI Settings',
        );
        if (action === 'Set Gemini API Key') {
          const saved = await vscode.commands.executeCommand<boolean>('svnex.setGeminiApiKey');
          if (saved) {
            await vscode.commands.executeCommand('svnex.generateCommitMessage', repo);
          }
        } else if (action === 'Open AI Settings') {
          await vscode.commands.executeCommand('workbench.action.openSettings', 'svnex.ai');
        }
        return;
      }
      if (error.code === 'INVALID_API_KEY') {
        const action = await vscode.window.showErrorMessage(
          error.message,
          'Set Gemini API Key',
          'Clear Key',
          'Open AI Settings',
        );
        if (action === 'Set Gemini API Key') {
          const saved = await vscode.commands.executeCommand<boolean>('svnex.setGeminiApiKey');
          if (saved) {
            await vscode.commands.executeCommand('svnex.generateCommitMessage', repo);
          }
        } else if (action === 'Clear Key') {
          await vscode.commands.executeCommand('svnex.clearGeminiApiKey');
        } else if (action === 'Open AI Settings') {
          await vscode.commands.executeCommand('workbench.action.openSettings', 'svnex.ai');
        }
        return;
      }
      if (error.code === 'QUOTA_EXCEEDED') {
        const action = await vscode.window.showWarningMessage(
          error.message,
          'Select Model',
          'Open AI Settings',
          'Set Gemini API Key',
        );
        if (action === 'Select Model') {
          const nextModel = await vscode.commands.executeCommand<string | undefined>(
            'svnex.selectGeminiModel',
          );
          if (nextModel) {
            await vscode.commands.executeCommand('svnex.generateCommitMessage', repo);
          }
        } else if (action === 'Open AI Settings') {
          await vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'svnex.ai.geminiModel',
          );
        } else if (action === 'Set Gemini API Key') {
          await vscode.commands.executeCommand('svnex.setGeminiApiKey');
        }
        return;
      }
      if (error.code === 'MODEL_NOT_FOUND') {
        const action = await vscode.window.showErrorMessage(
          error.message,
          'Select Model',
          'Open AI Settings',
        );
        if (action === 'Select Model') {
          const nextModel = await vscode.commands.executeCommand<string | undefined>(
            'svnex.selectGeminiModel',
          );
          if (nextModel) {
            await vscode.commands.executeCommand('svnex.generateCommitMessage', repo);
          }
        } else if (action === 'Open AI Settings') {
          await vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'svnex.ai.geminiModel',
          );
        }
        return;
      }
      if (error.code === 'NETWORK_ERROR') {
        const action = await vscode.window.showErrorMessage(error.message, 'Retry', 'Show Output');
        if (action === 'Retry') {
          await vscode.commands.executeCommand('svnex.generateCommitMessage', repo);
        } else if (action === 'Show Output') {
          output.show(true);
        }
        return;
      }

      const action = await vscode.window.showErrorMessage(error.message, 'Show Output');
      if (action === 'Show Output') {
        output.show(true);
      }
      return;
    }

    const msg = error instanceof Error ? error.message : String(error);
    const action = await vscode.window.showErrorMessage(`AI Error: ${msg}`, 'Show Output');
    if (action === 'Show Output') {
      output.show(true);
    }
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
        await showError(error, repo);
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
        await showError(error, repo);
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
      await showError(error, repo);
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
      await showError(error, repo);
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
        await showError(error, repo);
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
        await showError(error, repo);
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
        await showError(error, repo);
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
        await showError(error, repo);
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
      await showError(error, repo);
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
      await services.commitHistory.recordMessage(repo.wcRoot, message);
      void vscode.window.showInformationMessage(`SVN: Committed ${targets.length} item(s).`);
    } catch (error) {
      await showError(error, repo);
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
        await promptConflictActions(repo, 'SVN Update finished with conflicts');
      } else {
        const lastLine = summary.split(/\r?\n/).filter(Boolean).pop() ?? 'Update complete.';
        void vscode.window.showInformationMessage(`SVN: ${lastLine}`);
      }
    } catch (error) {
      await showError(error, repo);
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
      await showError(error, repo);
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
      await showError(error, repo);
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

  // ---------------------------------------------------------------------------
  // Phase 3 Commands: Sync/Incoming, Conflicts, History Diff, Branch/Merge, svn:ignore
  // ---------------------------------------------------------------------------

  register('svnex.checkIncoming', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      await vscode.window.showInformationMessage('No SVN working copy found in workspace.');
      return;
    }

    try {
      const summary = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Window,
          title: `SVN: Checking incoming changes for "${path.basename(repo.wcRoot)}"...`,
          cancellable: true,
        },
        (_progress, token) => repo.checkRemoteStatus({ silent: false, token }),
      );

      if (summary.incomingCount > 0) {
        const headText =
          summary.remoteHeadRevision !== undefined
            ? ` (server r${summary.remoteHeadRevision})`
            : '';
        const action = await vscode.window.showInformationMessage(
          `SVN: ${summary.incomingCount} incoming change(s) available${headText}.`,
          'Update Now',
        );
        if (action === 'Update Now') {
          await vscode.commands.executeCommand('svnex.update', repo);
        }
      } else {
        const headText =
          summary.remoteHeadRevision !== undefined
            ? ` (server HEAD r${summary.remoteHeadRevision})`
            : '';
        void vscode.window.showInformationMessage(`SVN: Working copy is up to date${headText}.`);
      }
    } catch (error) {
      await showError(error, repo);
    }
  });

  register('svnex.sync', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      await vscode.window.showInformationMessage('No SVN working copy found in workspace.');
      return;
    }

    if (repo.getIncomingCount() > 0) {
      await vscode.commands.executeCommand('svnex.update', repo);
      return;
    }
    await vscode.commands.executeCommand('svnex.checkIncoming', repo);
  });

  register('svnex.branchQuickActions', async (arg?: unknown) => {
    const repo = manager.resolveFromContext(arg);
    if (!repo) {
      await vscode.commands.executeCommand('svnex.focusSidebar');
      return;
    }

    const branch = repo.getBranchLabel();
    const rev = repo.getRevision();
    type QuickActionItem = vscode.QuickPickItem & { command: string; passRepo?: boolean };
    const items: QuickActionItem[] = [
      {
        label: '$(git-branch) Switch Branch / Tag...',
        description: `Current: ${branch}${rev !== undefined ? ` (r${rev})` : ''}`,
        command: 'svnex.switch',
        passRepo: true,
      },
      {
        label: '$(plus) Create Branch / Tag...',
        description: 'Copy current branch/working copy to branches/ or tags/',
        command: 'svnex.createBranchOrTag',
        passRepo: true,
      },
      {
        label: '$(git-merge) Merge...',
        description: 'Merge revisions from another branch or open TortoiseSVN Merge',
        command: 'svnex.merge',
        passRepo: true,
      },
      {
        label: '$(cloud-download) Check Incoming Changes',
        description: 'Run svn status -u against server',
        command: 'svnex.checkIncoming',
        passRepo: true,
      },
      {
        label: '$(repo-clone) Checkout from SVN...',
        description: 'Checkout an SVN repository URL into a folder',
        command: 'svnex.checkout',
      },
      {
        label: '$(layout-sidebar-left) Open SVNEX Sidebar',
        description: repo.wcRoot,
        command: 'svnex.focusSidebar',
      },
    ];

    const picked = await vscode.window.showQuickPick(items, {
      title: `SVN (${path.basename(repo.wcRoot)})`,
      placeHolder: 'Select an SVN action...',
    });
    if (picked) {
      if (picked.passRepo) {
        await vscode.commands.executeCommand(picked.command, repo);
      } else {
        await vscode.commands.executeCommand(picked.command);
      }
    }
  });

  register('svnex.openMergeEditor', async (firstArg?: unknown, secondArg?: unknown) => {
    const uris = extractResourceUris(firstArg, secondArg !== undefined ? [secondArg] : []);
    const fileUri = uris[0];
    if (!fileUri) {
      return;
    }

    const repo =
      secondArg instanceof SvnRepository ? secondArg : manager.getRepositoryForPath(fileUri.fsPath);
    if (!repo) {
      await vscode.commands.executeCommand('vscode.open', fileUri);
      return;
    }

    const artifacts = await repo.getConflictArtifacts(fileUri.fsPath);
    if (artifacts?.mineFile && artifacts?.theirsFile) {
      const baseUri = artifacts.baseFile
        ? vscode.Uri.file(artifacts.baseFile)
        : vscode.Uri.file(artifacts.mineFile);

      try {
        await vscode.commands.executeCommand('_open.mergeEditor', {
          base: baseUri,
          input1: {
            uri: vscode.Uri.file(artifacts.mineFile),
            title: 'Mine (Working Copy)',
            description: 'Local',
          },
          input2: {
            uri: vscode.Uri.file(artifacts.theirsFile),
            title: 'Theirs (Incoming)',
            description:
              artifacts.theirsRevision !== undefined ? `r${artifacts.theirsRevision}` : 'Server',
          },
          output: fileUri,
        });
        return;
      } catch {
        // Host does not support `_open.mergeEditor` or failed to open it; fall back below.
      }
    }

    await vscode.commands.executeCommand('vscode.open', fileUri);
    const choice = await vscode.window.showInformationMessage(
      `Opened "${path.basename(fileUri.fsPath)}" in editor. Choose a conflict action when ready:`,
      'Accept Mine',
      'Accept Theirs',
      'Mark Resolved',
      'TortoiseSVN Resolve',
    );
    if (choice === 'Accept Mine') {
      await vscode.commands.executeCommand('svnex.resolveAcceptMine', fileUri);
    } else if (choice === 'Accept Theirs') {
      await vscode.commands.executeCommand('svnex.resolveAcceptTheirs', fileUri);
    } else if (choice === 'Mark Resolved') {
      await vscode.commands.executeCommand('svnex.resolveAcceptWorking', fileUri);
    } else if (choice === 'TortoiseSVN Resolve') {
      await vscode.commands.executeCommand('svnex.tortoiseResolve', fileUri);
    }
  });

  const runResolveCommand = async (
    accept: SvnResolveAccept,
    confirmActionLabel: string,
    description: string,
    firstArg?: unknown,
    restArgs: unknown[] = [],
  ) => {
    const uris = extractResourceUris(firstArg, restArgs);
    if (uris.length === 0) {
      return;
    }

    if (accept === 'mine-full' || accept === 'theirs-full') {
      const targetText =
        uris.length === 1
          ? `"${path.basename(uris[0]!.fsPath)}"`
          : `${uris.length} conflicted files`;
      const confirmed = await vscode.window.showWarningMessage(
        `${description} for ${targetText}?`,
        { modal: true },
        confirmActionLabel,
      );
      if (confirmed !== confirmActionLabel) {
        return;
      }
    }

    const grouped = groupUrisByRepository(manager, uris);
    for (const [repo, paths] of grouped.entries()) {
      try {
        await repo.resolveConflicts(paths, accept);
        void vscode.window.showInformationMessage(
          `SVN: Resolved ${paths.length} item(s) (${accept}).`,
        );
      } catch (error) {
        await showError(error, repo);
      }
    }
  };

  register('svnex.resolveAcceptMine', (firstArg?: unknown, ...restArgs: unknown[]) =>
    runResolveCommand(
      'mine-full',
      'Accept Mine',
      'Accept Mine (keep local version and discard incoming changes)',
      firstArg,
      restArgs,
    ),
  );

  register('svnex.resolveAcceptTheirs', (firstArg?: unknown, ...restArgs: unknown[]) =>
    runResolveCommand(
      'theirs-full',
      'Accept Theirs',
      'Accept Theirs (take incoming version and discard local changes)',
      firstArg,
      restArgs,
    ),
  );

  register('svnex.resolveAcceptWorking', (firstArg?: unknown, ...restArgs: unknown[]) =>
    runResolveCommand(
      'working',
      'Mark Resolved',
      'Mark working file as resolved',
      firstArg,
      restArgs,
    ),
  );

  register('svnex.addToSvnPropertyIgnore', async (firstArg?: unknown, ...restArgs: unknown[]) => {
    const uris = extractResourceUris(firstArg, restArgs);
    if (uris.length === 0) {
      return;
    }

    const grouped = groupUrisByRepository(manager, uris);
    for (const [repo, paths] of grouped.entries()) {
      try {
        const updated = await repo.addToSvnPropertyIgnore(paths);
        const totalAdded = updated.reduce((sum, item) => sum + item.added.length, 0);
        if (totalAdded > 0) {
          void vscode.window.showInformationMessage(
            `SVN: Added ${totalAdded} pattern(s) to svn:ignore property.`,
          );
        } else {
          void vscode.window.showInformationMessage(
            'Selected pattern(s) are already in svn:ignore property.',
          );
        }
      } catch (error) {
        await showError(error, repo);
      }
    }
  });

  register(
    'svnex.openFileRevisionDiff',
    async (
      uriArg?: unknown,
      revisionArg?: unknown,
      repoPathArg?: unknown,
      copyFromPathArg?: unknown,
      copyFromRevArg?: unknown,
    ) => {
      if (!(uriArg instanceof vscode.Uri) || typeof revisionArg !== 'number') {
        return;
      }
      const repo = manager.getRepositoryForPath(uriArg.fsPath);
      if (!repo) {
        return;
      }
      try {
        await repo.openFileRevisionDiff(uriArg.fsPath, revisionArg, {
          path: typeof repoPathArg === 'string' ? repoPathArg : undefined,
          copyFromPath: typeof copyFromPathArg === 'string' ? copyFromPathArg : undefined,
          copyFromRev: typeof copyFromRevArg === 'number' ? copyFromRevArg : undefined,
        });
      } catch (error) {
        await showError(error, repo);
      }
    },
  );

  register('svnex.checkout', async () => {
    const urlInput = await vscode.window.showInputBox({
      title: 'SVN Checkout',
      prompt: 'Enter the SVN repository URL to checkout',
      placeHolder: 'https://svn.example.com/repo/trunk',
      ignoreFocusOut: true,
      validateInput: (val) => (val.trim() ? null : 'Repository URL is required'),
    });
    const repoUrl = urlInput?.trim();
    if (!repoUrl) {
      return;
    }

    const parentSelection = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Select Parent Destination Folder',
    });
    const parentUri = parentSelection?.[0];
    if (!parentUri) {
      return;
    }

    const urlSegments = repoUrl.replace(/\/+$/, '').split('/').filter(Boolean);
    const defaultFolderName = decodeURIComponent(urlSegments[urlSegments.length - 1] ?? 'checkout');
    const folderNameInput = await vscode.window.showInputBox({
      title: 'SVN Checkout — Folder Name',
      prompt: `Subfolder name inside "${parentUri.fsPath}"`,
      value: defaultFolderName,
      ignoreFocusOut: true,
      validateInput: (val) => {
        const trimmed = val.trim();
        if (!trimmed || trimmed === '.' || trimmed === '..' || /[\\/:*?"<>|]/.test(trimmed)) {
          return 'Enter a valid folder name';
        }
        return null;
      },
    });
    const folderName = folderNameInput?.trim();
    if (!folderName) {
      return;
    }

    const targetDir = path.join(parentUri.fsPath, folderName);
    try {
      await fs.mkdir(parentUri.fsPath, { recursive: true });
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `SVN: Checking out into "${folderName}"...`,
          cancellable: true,
        },
        (_progress, token) => manager.checkoutRepository(repoUrl, targetDir, token),
      );

      const action = await vscode.window.showInformationMessage(
        `SVN: Checked out "${repoUrl}" to "${targetDir}".`,
        'Open Folder',
        'Add to Workspace',
        'Link in SVNEX',
      );
      if (action === 'Open Folder') {
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(targetDir));
      } else if (action === 'Add to Workspace') {
        vscode.workspace.updateWorkspaceFolders(vscode.workspace.workspaceFolders?.length ?? 0, 0, {
          uri: vscode.Uri.file(targetDir),
        });
      } else if (action === 'Link in SVNEX') {
        await manager.addLinkedFolder(targetDir);
        await vscode.commands.executeCommand('workbench.view.extension.svnex');
      }
    } catch (error) {
      await showError(error);
    }
  });

  register('svnex.switch', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      await vscode.window.showInformationMessage('No SVN working copy found in workspace.');
      return;
    }

    const picked = await pickBranchOrTagUrl(
      repo,
      'SVN Switch Branch / Tag',
      `Switch "${path.basename(repo.wcRoot)}" (currently ${repo.getBranchLabel()}) to...`,
    );
    if (!picked) {
      return;
    }

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.SourceControl,
          title: `SVN: Switching to ${picked.label}...`,
          cancellable: true,
        },
        (_progress, token) => repo.switchBranch(picked.url, token),
      );

      const grouped = repo.getGroupedSnapshot();
      if (grouped.conflicts.length > 0) {
        await promptConflictActions(repo, `Switched to ${picked.label} with conflicts`);
      } else {
        void vscode.window.showInformationMessage(`SVN: Switched to ${picked.label}.`);
      }
    } catch (error) {
      await showError(error, repo);
    }
  });

  register('svnex.createBranchOrTag', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      await vscode.window.showInformationMessage('No SVN working copy found in workspace.');
      return;
    }

    const info = repo.getRepositoryInfo();
    const repoRoot = info?.repositoryRoot;
    const currentUrl = info?.url;
    if (!repoRoot || !currentUrl) {
      await vscode.window.showWarningMessage(
        'Cannot resolve SVN repository root URL for this working copy.',
      );
      return;
    }

    const kindPick = await vscode.window.showQuickPick(
      [
        {
          label: '$(git-branch) Branch',
          description: 'Create under ^/branches/<name>',
          targetKind: 'branch' as const,
        },
        {
          label: '$(tag) Tag',
          description: 'Create under ^/tags/<name>',
          targetKind: 'tag' as const,
        },
      ],
      { title: 'SVN: Create Branch / Tag', placeHolder: 'Choose what to create' },
    );
    if (!kindPick) {
      return;
    }

    const nameInput = await vscode.window.showInputBox({
      title: `SVN: Create ${kindPick.targetKind === 'branch' ? 'Branch' : 'Tag'}`,
      prompt: `Enter ${kindPick.targetKind} name (will be created at ${kindPick.targetKind === 'branch' ? 'branches' : 'tags'}/<name>)`,
      placeHolder: kindPick.targetKind === 'branch' ? 'feature/my-feature' : 'v1.0.0',
      ignoreFocusOut: true,
      validateInput: (val) => {
        try {
          buildBranchOrTagUrl(repoRoot, kindPick.targetKind, val);
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : 'Invalid name';
        }
      },
    });
    if (!nameInput) {
      return;
    }

    const destUrl = buildBranchOrTagUrl(repoRoot, kindPick.targetKind, nameInput);
    const branchLabel = repo.getBranchLabel();
    const currentRev = repo.getRevision();

    const sourceOptions: Array<vscode.QuickPickItem & { source: string; revision?: number }> = [
      {
        label: `$(cloud) Repository HEAD (${branchLabel})`,
        description: currentUrl,
        source: currentUrl,
      },
    ];
    if (currentRev !== undefined) {
      sourceOptions.push({
        label: `$(history) Working Copy Revision (${branchLabel} @ r${currentRev})`,
        description: `${currentUrl}@${currentRev}`,
        source: currentUrl,
        revision: currentRev,
      });
    }
    sourceOptions.push({
      label: '$(folder) Working Copy (including local uncommitted changes)',
      description: repo.wcRoot,
      source: repo.wcRoot,
    });

    const sourcePick = await vscode.window.showQuickPick(sourceOptions, {
      title: 'Select Copy Source',
      placeHolder: 'Choose the source to branch/tag from',
    });
    if (!sourcePick) {
      return;
    }

    const msgInput = await vscode.window.showInputBox({
      title: `Commit Message for New ${kindPick.targetKind === 'branch' ? 'Branch' : 'Tag'}`,
      value: `Create ${kindPick.targetKind} ${nameInput.trim()} from ${branchLabel}`,
      ignoreFocusOut: true,
      validateInput: (val) => (val.trim() ? null : 'Commit message is required'),
    });
    if (!msgInput?.trim()) {
      return;
    }

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.SourceControl,
          title: `SVN: Creating ${kindPick.targetKind} "${nameInput.trim()}"...`,
          cancellable: true,
        },
        (_progress, token) =>
          repo.createBranchOrTag({
            source: sourcePick.source,
            destUrl,
            message: msgInput.trim(),
            revision: sourcePick.revision,
            token,
          }),
      );

      const action = await vscode.window.showInformationMessage(
        `SVN: Created ${kindPick.targetKind} "${nameInput.trim()}".`,
        'Switch to It',
      );
      if (action === 'Switch to It') {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.SourceControl,
            title: `SVN: Switching to ${nameInput.trim()}...`,
            cancellable: true,
          },
          (_progress, token) => repo.switchBranch(destUrl, token),
        );
      }
    } catch (error) {
      await showError(error, repo);
    }
  });

  register('svnex.merge', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      await vscode.window.showInformationMessage('No SVN working copy found in workspace.');
      return;
    }

    const modePick = await vscode.window.showQuickPick(
      [
        {
          label: '$(git-merge) Merge from Branch / URL (SVN CLI)',
          description: 'Sync all eligible revisions or cherry-pick specific revision(s)',
          mode: 'cli' as const,
        },
        {
          label: '$(link-external) Open TortoiseSVN Merge Wizard...',
          description: 'Recommended for complex tree/2-URL merges',
          mode: 'tortoise' as const,
        },
      ],
      {
        title: 'SVN Merge',
        placeHolder: `Merge into "${path.basename(repo.wcRoot)}" (${repo.getBranchLabel()})`,
      },
    );
    if (!modePick) {
      return;
    }
    if (modePick.mode === 'tortoise') {
      await launchTortoise('merge', repo);
      return;
    }

    const sourcePicked = await pickBranchOrTagUrl(
      repo,
      'SVN Merge — Source Branch / URL',
      'Select source branch/URL to merge from',
    );
    if (!sourcePicked) {
      return;
    }

    const revInput = await vscode.window.showInputBox({
      title: 'SVN Merge — Revision Range (Optional)',
      prompt:
        'Leave empty to merge all eligible revisions, or enter revision(s) e.g. 120, 120,125, 115-120, or 114:120',
      placeHolder: '(leave empty for all eligible revisions)',
      ignoreFocusOut: true,
      validateInput: (val) => {
        try {
          parseRevisionRangeInput(val);
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : 'Invalid revision range';
        }
      },
    });
    if (revInput === undefined) {
      return;
    }

    const revisionArgs = parseRevisionRangeInput(revInput);
    const runMode = await vscode.window.showQuickPick(
      [
        {
          label: '$(check) Merge Now',
          description: `Run svn merge into ${repo.getBranchLabel()}`,
          dryRun: false,
        },
        {
          label: '$(beaker) Dry Run Preview (--dry-run)',
          description: 'Preview merge changes in Output Log without modifying working copy',
          dryRun: true,
        },
      ],
      { title: `Merge ${sourcePicked.label}`, placeHolder: 'Select merge execution mode' },
    );
    if (!runMode) {
      return;
    }

    try {
      const stdout = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.SourceControl,
          title: `SVN: ${runMode.dryRun ? 'Dry-run merging' : 'Merging'} from ${sourcePicked.label}...`,
          cancellable: true,
        },
        (_progress, token) =>
          repo.merge({
            sourceUrl: sourcePicked.url,
            revisionArgs,
            dryRun: runMode.dryRun,
            token,
          }),
      );

      if (runMode.dryRun) {
        output.appendLine(`[merge --dry-run] Source: ${sourcePicked.url}`);
        output.appendLine(stdout || '(no changes would be merged)');
        output.show(true);
        void vscode.window.showInformationMessage(
          'SVN Merge dry run finished. Preview printed to SVNEX Output.',
        );
        return;
      }

      const grouped = repo.getGroupedSnapshot();
      if (grouped.conflicts.length > 0) {
        await promptConflictActions(repo, `Merge from ${sourcePicked.label} produced conflicts`);
      } else {
        const action = await vscode.window.showInformationMessage(
          `SVN: Merged changes from ${sourcePicked.label}. Review and commit when ready.`,
          'Show Output',
        );
        if (action === 'Show Output') {
          output.appendLine(stdout || '(merge completed with no output)');
          output.show(true);
        }
      }
    } catch (error) {
      await showError(error, repo);
    }
  });

  // ---------------------------------------------------------------------------
  // Phase 2 Commands: AI Commit Generation, Gemini Key, History & Auth
  // ---------------------------------------------------------------------------

  register('svnex.setGeminiApiKey', async (): Promise<boolean> => {
    const hasExisting = await services.geminiProvider.hasApiKey();
    const entered = await vscode.window.showInputBox({
      title: 'SVNEX: Set Gemini API Key',
      prompt: hasExisting
        ? 'Enter a new Google Gemini API Key to replace the stored key (saved in SecretStorage).'
        : 'Enter your Google Gemini API Key (from Google AI Studio). Stored securely in VS Code SecretStorage.',
      placeHolder: 'AIza...',
      password: true,
      ignoreFocusOut: true,
      validateInput: (val) =>
        val.trim()
          ? null
          : 'API key cannot be empty (use "SVNEX AI: Clear Gemini API Key" to remove)',
    });

    if (entered === undefined || !entered.trim()) {
      return false;
    }

    await services.geminiProvider.setApiKey(entered.trim());
    void vscode.window.showInformationMessage(
      'SVNEX: Gemini API Key saved securely in SecretStorage.',
    );
    return true;
  });

  register('svnex.clearGeminiApiKey', async () => {
    await services.geminiProvider.clearApiKey();
    void vscode.window.showInformationMessage('SVNEX: Gemini API Key cleared from SecretStorage.');
  });

  register('svnex.selectGeminiModel', async (): Promise<string | undefined> => {
    const cfg = vscode.workspace.getConfiguration('svnex.ai');
    const currentModel = cfg.get<string>('geminiModel', 'gemini-3.5-flash-lite').trim();

    const { models, fromApi } = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: 'SVNEX: Loading available Gemini models...',
      },
      () => services.geminiProvider.listAvailableModels(),
    );

    type ModelPickItem = vscode.QuickPickItem & { modelId?: string; isCustom?: boolean };
    const items: ModelPickItem[] = models.map((m) => ({
      label: m.id === currentModel ? `$(check) ${m.label}` : m.label,
      description:
        m.id === currentModel
          ? `${m.description ? `${m.description} · ` : ''}(current)`
          : m.description,
      modelId: m.id,
    }));

    items.push({
      label: '$(edit) Enter custom Gemini model ID...',
      description: `Current: ${currentModel}`,
      isCustom: true,
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: fromApi ? 'Select Gemini Model (Live from API Key)' : 'Select Gemini Model',
      placeHolder: `Current model: ${currentModel}`,
    });

    if (!picked) {
      return undefined;
    }

    let nextModel = picked.modelId;
    if (picked.isCustom) {
      const entered = await vscode.window.showInputBox({
        title: 'SVNEX: Custom Gemini Model ID',
        prompt: 'Enter the Gemini model ID (e.g. gemini-3.5-flash-lite, gemini-3.8-flash)',
        value: currentModel,
        ignoreFocusOut: true,
        validateInput: (val) => (val.trim() ? null : 'Model ID is required'),
      });
      nextModel = entered?.trim();
    }

    if (!nextModel) {
      return undefined;
    }

    await cfg.update('geminiModel', nextModel, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage(`SVNEX: Gemini model set to "${nextModel}".`);
    return nextModel;
  });

  register('svnex.clearSvnCredentials', async () => {
    const cleared = await services.authManager.clearAllStoredCredentials();
    void vscode.window.showInformationMessage(
      cleared > 0
        ? `SVNEX: Cleared ${cleared} saved SVN credential(s).`
        : 'SVNEX: No saved SVN credentials to clear.',
    );
  });

  register('svnex.cancelGenerateCommitMessage', (arg?: unknown) => {
    const repo = manager.resolveFromContext(arg);
    services.aiService.cancelGeneration(repo?.wcRoot);
  });

  register('svnex.generateCommitMessage', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      await vscode.window.showInformationMessage('No SVN working copy found in workspace.');
      return;
    }

    manager.setActiveRepository(repo.wcRoot);

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.SourceControl,
          title: `SVNEX: Generating commit message (${path.basename(repo.wcRoot)})...`,
          cancellable: true,
        },
        async (_progress, token) => {
          const outcome = await services.aiService.generateForRepository(repo, token);
          if (!token.isCancellationRequested) {
            repo.setCommitMessage(outcome.message);
          }
        },
      );
    } catch (error) {
      await handleAiGenerationError(error, repo);
    }
  });

  register('svnex.selectRecentCommitMessage', async (arg?: unknown) => {
    const repo = await manager.pickRepository(arg);
    if (!repo) {
      await vscode.window.showInformationMessage('No SVN working copy found in workspace.');
      return;
    }

    type HistoryPickItem = vscode.QuickPickItem & {
      message?: string;
      action?: 'loadLog' | 'clear';
    };

    const recent = services.commitHistory.getMessages(repo.wcRoot);
    const items: HistoryPickItem[] = recent.map((msg) => {
      const lines = msg.split(/\r?\n/);
      const firstLine = lines[0] ?? msg;
      const isMultiline = lines.length > 1;
      return {
        label: firstLine,
        description: isMultiline ? `(${lines.length} lines)` : undefined,
        detail: isMultiline ? msg : undefined,
        message: msg,
      };
    });

    items.push({
      label: '$(cloud-download) Load recent messages from SVN log...',
      description: 'Fetch last 15 repository commits',
      action: 'loadLog',
    });

    if (recent.length > 0) {
      items.push({
        label: '$(trash) Clear recent commit history',
        action: 'clear',
      });
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: `Recent Commit Messages (${path.basename(repo.wcRoot)})`,
      placeHolder:
        recent.length > 0
          ? 'Select a previous commit message to insert into the Commit box'
          : 'No local commits recorded yet — you can load messages from SVN log',
    });

    if (!picked) {
      return;
    }

    if (picked.action === 'clear') {
      await services.commitHistory.clearMessages(repo.wcRoot);
      void vscode.window.showInformationMessage('SVNEX: Cleared recent commit message history.');
      return;
    }

    if (picked.action === 'loadLog') {
      try {
        const { entries } = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Window,
            title: 'SVN: Loading recent commit messages...',
          },
          () => repo.getLog(15),
        );
        const logItems = entries
          .map((e) => ({ entry: e, msg: e.message.trim() }))
          .filter((item) => item.msg.length > 0)
          .map((item) => {
            const firstLine = item.msg.split(/\r?\n/)[0] ?? item.msg;
            return {
              label: firstLine,
              description: `r${item.entry.revision}${item.entry.author ? ` • ${item.entry.author}` : ''}`,
              detail: item.msg.includes('\n') ? item.msg : undefined,
              message: item.msg,
            };
          });

        if (logItems.length === 0) {
          void vscode.window.showInformationMessage(
            'No non-empty commit messages found in SVN log.',
          );
          return;
        }

        const chosen = await vscode.window.showQuickPick(logItems, {
          title: `SVN Log Messages (${path.basename(repo.wcRoot)})`,
          placeHolder: 'Select a commit message to reuse',
        });
        if (chosen) {
          repo.setCommitMessage(chosen.message);
        }
      } catch (error) {
        await showError(error, repo);
      }
      return;
    }

    if (picked.message) {
      repo.setCommitMessage(picked.message);
    }
  });
}

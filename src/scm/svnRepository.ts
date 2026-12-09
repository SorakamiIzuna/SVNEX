import * as path from 'node:path';
import * as vscode from 'vscode';
import { parseSingleSvnInfoXml, parseSvnLogXml, parseSvnStatusXml } from '../svn/svnParser';
import type { SvnRunner } from '../svn/svnRunner';
import type { SvnInfoResult, SvnItemStatus, SvnLogEntry, SvnLogPathChange } from '../svn/types';
import type { SvnContentProvider } from './contentProvider';
import { toSvnBaseUri, toSvnEmptyUri, toSvnRevisionUri } from './contentProvider';
import type {
  CommitTargetResolution,
  NormalizedSvnEntry,
  SmartCommitMode,
} from './repositoryModel';
import { RepositoryModel } from './repositoryModel';
import { SVN_IGNORE_FILENAME, SvnIgnoreMatcher, loadSvnIgnoreMatcher } from './svnIgnore';

const STAGED_STATE_KEY_PREFIX = 'svnex.stagedPaths:';
const REFRESH_DEBOUNCE_MS = 1200;
const STATUS_TIMEOUT_MS = 120_000;
const IGNORED_WATCH_SEGMENTS = new Set([
  '.svn',
  '.git',
  '.vs',
  '.codegraph',
  '.agents',
  '.codex',
  'node_modules',
  'packages',
  'bin',
  'obj',
  'build',
  'dist',
  'out',
  'TestResults',
]);

function getResourceDecorations(
  entry: NormalizedSvnEntry,
): vscode.SourceControlResourceDecorations {
  const isConflicted =
    entry.itemStatus === 'conflicted' || entry.propsStatus === 'conflicted' || entry.treeConflicted;

  if (isConflicted) {
    return {
      tooltip: 'Conflicted',
      iconPath: new vscode.ThemeIcon(
        'warning',
        new vscode.ThemeColor('gitDecoration.conflictingResourceForeground'),
      ),
    };
  }

  const iconByStatus: Partial<
    Record<SvnItemStatus, { icon: string; color: string; label: string }>
  > = {
    modified: {
      icon: 'diff-modified',
      color: 'gitDecoration.modifiedResourceForeground',
      label: 'Modified',
    },
    added: {
      icon: 'diff-added',
      color: 'gitDecoration.addedResourceForeground',
      label: 'Added',
    },
    deleted: {
      icon: 'diff-removed',
      color: 'gitDecoration.deletedResourceForeground',
      label: 'Deleted',
    },
    replaced: {
      icon: 'diff-renamed',
      color: 'gitDecoration.modifiedResourceForeground',
      label: 'Replaced',
    },
    merged: {
      icon: 'diff-modified',
      color: 'gitDecoration.modifiedResourceForeground',
      label: 'Merged',
    },
    unversioned: {
      icon: 'question',
      color: 'gitDecoration.untrackedResourceForeground',
      label: 'Unversioned',
    },
    missing: {
      icon: 'alert',
      color: 'gitDecoration.deletedResourceForeground',
      label: 'Missing',
    },
  };

  const meta = iconByStatus[entry.itemStatus] ?? {
    icon: 'diff-modified',
    color: 'gitDecoration.modifiedResourceForeground',
    label: entry.propsStatus !== 'none' ? 'Properties Modified' : entry.itemStatus,
  };

  return {
    tooltip: meta.label,
    strikeThrough: entry.itemStatus === 'deleted' || entry.itemStatus === 'missing',
    faded: entry.itemStatus === 'unversioned',
    iconPath: new vscode.ThemeIcon(meta.icon, new vscode.ThemeColor(meta.color)),
  };
}

function shouldIgnoreWatchedPath(fsPath: string, wcRoot: string): boolean {
  const relative = path.relative(wcRoot, fsPath);
  if (!relative || relative.startsWith('..')) {
    return false;
  }
  const segments = relative.split(/[\\/]/);
  return segments.some((segment) => IGNORED_WATCH_SEGMENTS.has(segment));
}

function isRootSvnIgnoreFile(fsPath: string, wcRoot: string): boolean {
  const target = path.resolve(fsPath);
  const expected = path.resolve(wcRoot, SVN_IGNORE_FILENAME);
  return process.platform === 'win32'
    ? target.toLowerCase() === expected.toLowerCase()
    : target === expected;
}

function isUseSvnIgnoreEnabled(): boolean {
  return vscode.workspace.getConfiguration('svnex').get<boolean>('useSvnIgnoreFile', true);
}

function encodeRepoSubpath(repoRoot: string, repoRelPath: string): string {
  const trimmedRoot = repoRoot.replace(/\/+$/, '');
  const segments = repoRelPath
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg));
  return `${trimmedRoot}/${segments.join('/')}`;
}

function isApplySvnIgnoreToTrackedEnabled(): boolean {
  return vscode.workspace.getConfiguration('svnex').get<boolean>('applySvnIgnoreToTracked', true);
}

function isPathWithinRoot(fsPath: string, wcRoot: string): boolean {
  const normalizedTarget =
    process.platform === 'win32' ? path.resolve(fsPath).toLowerCase() : path.resolve(fsPath);
  const normalizedRoot =
    process.platform === 'win32' ? path.resolve(wcRoot).toLowerCase() : path.resolve(wcRoot);
  return (
    normalizedTarget === normalizedRoot ||
    normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`)
  );
}

/**
 * Connects an SVN working copy (`RepositoryModel` + `SvnRunner`) to VS Code's
 * Source Control UI (`vscode.SourceControl`), QuickDiff, FileSystemWatcher, and SCM actions.
 */
export class SvnRepository implements vscode.QuickDiffProvider, vscode.Disposable {
  readonly wcRoot: string;
  readonly rootUri: vscode.Uri;
  readonly label: string;

  sourceControl: vscode.SourceControl | undefined;
  conflictsGroup: vscode.SourceControlResourceGroup | undefined;
  stagedGroup: vscode.SourceControlResourceGroup | undefined;
  changesGroup: vscode.SourceControlResourceGroup | undefined;
  unversionedGroup: vscode.SourceControlResourceGroup | undefined;
  missingGroup: vscode.SourceControlResourceGroup | undefined;

  private readonly model: RepositoryModel;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly scmDisposables: vscode.Disposable[] = [];
  private readonly onDidRefreshEmitter = new vscode.EventEmitter<void>();
  readonly onDidRefresh = this.onDidRefreshEmitter.event;
  private readonly onDidStageChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidStageChange = this.onDidStageChangeEmitter.event;
  private readonly onDidCommitOrUpdateEmitter = new vscode.EventEmitter<void>();
  readonly onDidCommitOrUpdate = this.onDidCommitOrUpdateEmitter.event;
  private readonly onDidChangeCommitMessageEmitter = new vscode.EventEmitter<string>();
  readonly onDidChangeCommitMessage = this.onDidChangeCommitMessageEmitter.event;

  private commitMessage = '';
  private refreshing = false;
  private hasLoadedOnce = false;
  private lastErrorMessage: string | undefined;
  private readonly pendingAddKeys = new Set<string>();
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshInFlight: Promise<void> | undefined;
  private refreshQueued = false;
  private disposed = false;

  constructor(
    wcRoot: string,
    label: string,
    private readonly runner: SvnRunner,
    private readonly contentProvider: SvnContentProvider,
    private readonly workspaceState: vscode.Memento,
    enableScmIntegration = false,
  ) {
    this.wcRoot = path.resolve(wcRoot);
    this.rootUri = vscode.Uri.file(this.wcRoot);
    this.label = label;

    const savedStaged = this.workspaceState.get<string[]>(
      `${STAGED_STATE_KEY_PREFIX}${this.wcRoot}`,
      [],
    );
    this.model = new RepositoryModel(this.wcRoot, { initialStagedPaths: savedStaged });

    if (enableScmIntegration) {
      this.enableScmView();
    }

    this.setupWatchers();
    this.disposables.push(
      this.onDidRefreshEmitter,
      this.onDidStageChangeEmitter,
      this.onDidCommitOrUpdateEmitter,
      this.onDidChangeCommitMessageEmitter,
    );
  }

  setScmIntegrationEnabled(enabled: boolean): void {
    if (enabled && !this.sourceControl) {
      this.enableScmView();
      this.syncUiState();
    } else if (!enabled && this.sourceControl) {
      this.disableScmView();
    }
  }

  private enableScmView(): void {
    if (this.sourceControl) {
      return;
    }

    this.sourceControl = vscode.scm.createSourceControl('svnex', this.label, this.rootUri);
    this.sourceControl.quickDiffProvider = this;
    this.sourceControl.acceptInputCommand = {
      command: 'svnex.commit',
      title: 'Commit',
      arguments: [this],
    };
    this.sourceControl.inputBox.value = this.commitMessage;
    this.sourceControl.inputBox.placeholder = `Message (Ctrl+Enter to commit on "${this.label}")`;

    this.conflictsGroup = this.sourceControl.createResourceGroup('conflicts', 'Merge / Conflicts');
    this.conflictsGroup.hideWhenEmpty = true;

    this.stagedGroup = this.sourceControl.createResourceGroup('staged', 'Staged Changes');
    this.stagedGroup.hideWhenEmpty = true;

    this.changesGroup = this.sourceControl.createResourceGroup('changes', 'Changes');
    this.changesGroup.hideWhenEmpty = false;

    this.unversionedGroup = this.sourceControl.createResourceGroup('unversioned', 'Unversioned');
    this.unversionedGroup.hideWhenEmpty = true;

    this.missingGroup = this.sourceControl.createResourceGroup('missing', 'Missing');
    this.missingGroup.hideWhenEmpty = true;

    this.scmDisposables.push(
      this.sourceControl,
      this.conflictsGroup,
      this.stagedGroup,
      this.changesGroup,
      this.unversionedGroup,
      this.missingGroup,
    );
  }

  private disableScmView(): void {
    for (const d of this.scmDisposables) {
      d.dispose();
    }
    this.scmDisposables.length = 0;
    this.sourceControl = undefined;
    this.conflictsGroup = undefined;
    this.stagedGroup = undefined;
    this.changesGroup = undefined;
    this.unversionedGroup = undefined;
    this.missingGroup = undefined;
  }

  getCommitMessage(): string {
    if (this.sourceControl && this.sourceControl.inputBox.value !== this.commitMessage) {
      return this.sourceControl.inputBox.value;
    }
    return this.commitMessage;
  }

  setCommitMessage(value: string): void {
    this.commitMessage = value;
    if (this.sourceControl && this.sourceControl.inputBox.value !== value) {
      this.sourceControl.inputBox.value = value;
    }
    this.onDidChangeCommitMessageEmitter.fire(value);
  }

  getBranchLabel(): string {
    return this.model.getBranchLabel();
  }

  getRevision(): number | undefined {
    return this.model.getInfo()?.revision;
  }

  getTotalVisibleCount(): number {
    return this.model.getTotalVisibleCount();
  }

  isRefreshing(): boolean {
    return this.refreshing;
  }

  hasLoadedStatus(): boolean {
    return this.hasLoadedOnce;
  }

  getLastError(): string | undefined {
    return this.lastErrorMessage;
  }

  private shouldSkipWatchedUri(fsPath: string): boolean {
    if (shouldIgnoreWatchedPath(fsPath, this.wcRoot)) {
      return true;
    }
    const rel = path.relative(this.wcRoot, fsPath).split(path.sep).join('/');
    if (rel && !rel.startsWith('..') && this.model.getIgnoreMatcher().isIgnored(rel)) {
      return true;
    }
    return false;
  }

  private setupWatchers(): void {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(this.wcRoot, '**/*'),
    );

    const scheduleIfRelevant = (uri: vscode.Uri) => {
      if (uri.scheme !== 'file') {
        return;
      }
      if (isRootSvnIgnoreFile(uri.fsPath, this.wcRoot)) {
        if (this.hasLoadedOnce) {
          void this.reloadSvnIgnore();
        } else {
          this.scheduleRefresh();
        }
        return;
      }
      if (this.shouldSkipWatchedUri(uri.fsPath)) {
        return;
      }
      this.scheduleRefresh();
    };

    this.disposables.push(
      watcher,
      watcher.onDidChange(scheduleIfRelevant),
      watcher.onDidCreate(scheduleIfRelevant),
      watcher.onDidDelete(scheduleIfRelevant),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme !== 'file' || !isPathWithinRoot(doc.uri.fsPath, this.wcRoot)) {
          return;
        }
        if (isRootSvnIgnoreFile(doc.uri.fsPath, this.wcRoot)) {
          if (this.hasLoadedOnce) {
            void this.reloadSvnIgnore();
          } else {
            this.scheduleRefresh();
          }
          return;
        }
        if (!this.shouldSkipWatchedUri(doc.uri.fsPath)) {
          this.scheduleRefresh();
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration('svnex.useSvnIgnoreFile') ||
          e.affectsConfiguration('svnex.applySvnIgnoreToTracked') ||
          e.affectsConfiguration('svnex.showIgnoredFiles')
        ) {
          void this.reloadSvnIgnore();
        }
      }),
    );
  }

  scheduleRefresh(delayMs = REFRESH_DEBOUNCE_MS): void {
    if (this.disposed) {
      return;
    }
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, delayMs);
  }

  async refresh(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.refreshInFlight) {
      this.refreshQueued = true;
      return this.refreshInFlight;
    }

    this.refreshInFlight = (async () => {
      do {
        this.refreshQueued = false;
        await this.performRefresh();
      } while (this.refreshQueued && !this.disposed);
    })().finally(() => {
      this.refreshInFlight = undefined;
    });

    return this.refreshInFlight;
  }

  private async performRefresh(): Promise<void> {
    this.refreshing = true;
    this.lastErrorMessage = undefined;
    this.onDidRefreshEmitter.fire();

    try {
      // Query fast local `svn info` and `.svnignore` first so branch/revision and ignore rules apply immediately.
      const [infoResult, ignoreMatcher] = await Promise.all([
        this.runner
          .run(['info', '--xml', this.wcRoot], { cwd: this.wcRoot, mode: 'read' })
          .catch(() => null),
        this.loadActiveIgnoreMatcher(),
      ]);

      if (this.disposed) {
        return;
      }

      this.model.setIgnoreMatcher(ignoreMatcher, isApplySvnIgnoreToTrackedEnabled());
      if (infoResult) {
        this.model.updateInfo(parseSingleSvnInfoXml(infoResult.stdout));
        this.syncUiState();
        this.onDidRefreshEmitter.fire();
      }

      const runStatus = () =>
        this.runner.run(['status', '--xml'], {
          cwd: this.wcRoot,
          mode: 'read',
          timeoutMs: STATUS_TIMEOUT_MS,
        });

      const statusResult = !this.hasLoadedOnce
        ? await vscode.window.withProgress({ location: { viewId: 'svnex.mainView' } }, runStatus)
        : await runStatus();

      if (this.disposed) {
        return;
      }

      const parsedStatus = parseSvnStatusXml(statusResult.stdout);
      const allEntries = parsedStatus.flatMap((group) => group.entries);
      this.model.updateEntries(allEntries);
      this.hasLoadedOnce = true;

      await this.persistStagedPaths();
      this.syncUiState();
    } catch (error) {
      this.lastErrorMessage = error instanceof Error ? error.message : String(error);
    } finally {
      this.refreshing = false;
      if (!this.disposed) {
        this.onDidRefreshEmitter.fire();
      }
    }
  }

  private syncUiState(): void {
    if (
      !this.sourceControl ||
      !this.conflictsGroup ||
      !this.stagedGroup ||
      !this.changesGroup ||
      !this.unversionedGroup ||
      !this.missingGroup
    ) {
      return;
    }

    const grouped = this.model.classifyEntries();

    this.conflictsGroup.resourceStates = grouped.conflicts.map((entry) =>
      this.toResourceState(entry, 'conflicted'),
    );
    this.stagedGroup.resourceStates = grouped.staged.map((entry) =>
      this.toResourceState(entry, `staged:${entry.itemStatus}`),
    );
    this.changesGroup.resourceStates = grouped.changes.map((entry) =>
      this.toResourceState(entry, entry.itemStatus),
    );
    this.unversionedGroup.resourceStates = grouped.unversioned.map((entry) =>
      this.toResourceState(entry, 'unversioned'),
    );
    this.missingGroup.resourceStates = grouped.missing.map((entry) =>
      this.toResourceState(entry, 'missing'),
    );

    this.sourceControl.count = this.model.getTotalVisibleCount();

    const branch = this.model.getBranchLabel();
    const rev = this.model.getInfo()?.revision;
    const revLabel = rev !== undefined ? ` (r${rev})` : '';
    this.sourceControl.inputBox.placeholder = `Message (Ctrl+Enter to commit on ${branch})`;
    this.sourceControl.statusBarCommands = [
      {
        command: 'svnex.update',
        title: `$(git-branch) ${branch}${revLabel}`,
        tooltip: `SVN Working Copy: ${this.wcRoot}\nClick to Update Working Copy`,
        arguments: [this],
      },
      {
        command: 'svnex.tortoiseCommit',
        title: '$(link-external) TortoiseSVN',
        tooltip: 'Quick Open TortoiseSVN Commit',
        arguments: [this],
      },
    ];
  }

  private toResourceState(
    entry: NormalizedSvnEntry,
    contextValue: string,
  ): vscode.SourceControlResourceState {
    const resourceUri = vscode.Uri.file(entry.fsPath);
    const command = this.buildOpenResourceCommand(entry, resourceUri);

    return {
      resourceUri,
      command,
      decorations: getResourceDecorations(entry),
      contextValue,
    };
  }

  private buildOpenResourceCommand(
    entry: NormalizedSvnEntry,
    resourceUri: vscode.Uri,
  ): vscode.Command {
    if (
      entry.itemStatus === 'unversioned' ||
      entry.itemStatus === 'conflicted' ||
      entry.treeConflicted
    ) {
      return {
        command: 'vscode.open',
        title: 'Open File',
        arguments: [resourceUri],
      };
    }

    return {
      command: 'svnex.openChanges',
      title: 'Open Changes',
      arguments: [resourceUri, this],
    };
  }

  openDiffForUri(fileUri: vscode.Uri): Thenable<unknown> {
    const entry = this.model.findEntryByPath(fileUri.fsPath);
    const rel = entry?.relativePath ?? path.basename(fileUri.fsPath);

    if (!entry || entry.itemStatus === 'unversioned') {
      return vscode.commands.executeCommand('vscode.open', fileUri);
    }

    if (entry.itemStatus === 'added') {
      return vscode.commands.executeCommand(
        'vscode.diff',
        toSvnEmptyUri(fileUri),
        fileUri,
        `${rel} (Added)`,
      );
    }

    if (entry.itemStatus === 'deleted' || entry.itemStatus === 'missing') {
      return vscode.commands.executeCommand(
        'vscode.diff',
        toSvnBaseUri(fileUri, this.wcRoot),
        toSvnEmptyUri(fileUri),
        `${rel} (Deleted)`,
      );
    }

    return vscode.commands.executeCommand(
      'vscode.diff',
      toSvnBaseUri(fileUri, this.wcRoot),
      fileUri,
      `${rel} (BASE ↔ Working Copy)`,
    );
  }

  provideOriginalResource(uri: vscode.Uri): vscode.Uri | undefined {
    if (uri.scheme !== 'file' || !isPathWithinRoot(uri.fsPath, this.wcRoot)) {
      return undefined;
    }

    const entry = this.model.findEntryByPath(uri.fsPath);
    if (entry && (entry.itemStatus === 'unversioned' || entry.itemStatus === 'added')) {
      return undefined;
    }

    return toSvnBaseUri(uri, this.wcRoot);
  }

  private async loadActiveIgnoreMatcher(): Promise<SvnIgnoreMatcher> {
    if (!isUseSvnIgnoreEnabled()) {
      return SvnIgnoreMatcher.empty();
    }
    return loadSvnIgnoreMatcher(this.wcRoot);
  }

  async reloadSvnIgnore(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const matcher = await this.loadActiveIgnoreMatcher();
    this.model.setIgnoreMatcher(matcher, isApplySvnIgnoreToTrackedEnabled());
    this.syncUiState();
    this.onDidRefreshEmitter.fire();
  }

  getAllEntries(): readonly NormalizedSvnEntry[] {
    return this.model.getAllEntries();
  }

  getVisibleEntries(): NormalizedSvnEntry[] {
    return this.model.getVisibleEntries();
  }

  getStagedPaths(): string[] {
    return this.model.getStagedPaths();
  }

  getGroupedSnapshot() {
    return this.model.classifyEntries();
  }

  resolveCommitTargets(smartCommit: SmartCommitMode): CommitTargetResolution {
    return this.model.resolveCommitTargets(smartCommit);
  }

  getRepositoryInfo(): SvnInfoResult | null {
    return this.model.getInfo();
  }

  async getLog(
    limit = 30,
    startRevision?: number,
  ): Promise<{ entries: SvnLogEntry[]; info: SvnInfoResult | null }> {
    if (!this.model.getInfo()) {
      try {
        const infoRes = await this.runner.run(['info', '--xml', this.wcRoot], {
          cwd: this.wcRoot,
          mode: 'read',
        });
        this.model.updateInfo(parseSingleSvnInfoXml(infoRes.stdout));
      } catch {
        // Proceed anyway; svn log might still return history if root is valid.
      }
    }

    const revRange = startRevision !== undefined ? `${startRevision}:1` : 'HEAD:1';
    const result = await this.runner.run(
      ['log', '--xml', '-v', '-r', revRange, '-l', String(limit), this.wcRoot],
      {
        cwd: this.wcRoot,
        mode: 'read',
        timeoutMs: STATUS_TIMEOUT_MS,
      },
    );

    return {
      entries: parseSvnLogXml(result.stdout),
      info: this.model.getInfo(),
    };
  }

  async openRevisionDiff(change: SvnLogPathChange, revision: number): Promise<void> {
    if (change.kind === 'dir') {
      void vscode.window.showInformationMessage(
        `SVNEX: Directory ${change.action} at r${revision}: ${change.path}`,
      );
      return;
    }

    let info = this.model.getInfo();
    if (!info) {
      const infoRes = await this.runner.run(['info', '--xml', this.wcRoot], {
        cwd: this.wcRoot,
        mode: 'read',
      });
      info = parseSingleSvnInfoXml(infoRes.stdout);
      this.model.updateInfo(info);
    }

    const repoRoot = info?.repositoryRoot ?? info?.url;
    if (!repoRoot) {
      return;
    }

    let relInsideWc = change.path.replace(/^\/+/, '');
    if (info?.url && info.url.startsWith(repoRoot)) {
      const branchPrefix = info.url.slice(repoRoot.length).replace(/\/+$/, '');
      if (branchPrefix && change.path.startsWith(`${branchPrefix}/`)) {
        relInsideWc = change.path.slice(branchPrefix.length + 1);
      }
    }
    const virtualUri = vscode.Uri.file(path.join(this.wcRoot, ...relInsideWc.split('/')));
    const targetUrl = encodeRepoSubpath(repoRoot, change.path);
    const prevRev = change.copyFromRev ?? Math.max(1, revision - 1);
    const fileName = path.posix.basename(change.path);

    let leftUri: vscode.Uri;
    let rightUri: vscode.Uri;
    let title: string;

    if (change.action === 'A' && !change.copyFromPath) {
      leftUri = toSvnEmptyUri(virtualUri);
      rightUri = toSvnRevisionUri(virtualUri, this.wcRoot, revision, targetUrl);
      title = `${fileName} (Added in r${revision})`;
    } else if (change.action === 'D') {
      leftUri = toSvnRevisionUri(virtualUri, this.wcRoot, Math.max(1, revision - 1), targetUrl);
      rightUri = toSvnEmptyUri(virtualUri);
      title = `${fileName} (Deleted in r${revision})`;
    } else if (revision <= 1 && !change.copyFromPath) {
      leftUri = toSvnEmptyUri(virtualUri);
      rightUri = toSvnRevisionUri(virtualUri, this.wcRoot, revision, targetUrl);
      title = `${fileName} (r${revision})`;
    } else {
      const prevUrl = encodeRepoSubpath(repoRoot, change.copyFromPath ?? change.path);
      leftUri = toSvnRevisionUri(virtualUri, this.wcRoot, prevRev, prevUrl);
      rightUri = toSvnRevisionUri(virtualUri, this.wcRoot, revision, targetUrl);
      title = `${fileName} (r${prevRev} ↔ r${revision})`;
    }

    await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
  }

  containsPath(fsPath: string): boolean {
    return isPathWithinRoot(fsPath, this.wcRoot);
  }

  private async refreshTargeted(targetPaths: string[], includeInfo = false): Promise<void> {
    if (this.disposed || targetPaths.length === 0) {
      return;
    }

    try {
      const [statusResult, infoResult] = await Promise.all([
        this.runner.runWithTargets(['status', '--xml'], targetPaths, {
          cwd: this.wcRoot,
          mode: 'read',
        }),
        includeInfo
          ? this.runner
              .run(['info', '--xml', this.wcRoot], { cwd: this.wcRoot, mode: 'read' })
              .catch(() => null)
          : Promise.resolve(null),
      ]);

      if (this.disposed) {
        return;
      }

      if (infoResult) {
        this.model.updateInfo(parseSingleSvnInfoXml(infoResult.stdout));
      }

      const parsedStatus = parseSvnStatusXml(statusResult.stdout);
      const freshEntries = parsedStatus.flatMap((group) => group.entries);
      this.model.mergeTargetedEntries(targetPaths, freshEntries);
      await this.persistStagedPaths();
      this.syncUiState();
      this.onDidRefreshEmitter.fire();

      if (this.refreshInFlight) {
        this.refreshQueued = true;
      }
    } catch {
      // Fallback to full refresh if targeted status fails for any path.
      await this.refresh();
    }
  }

  async stage(fsPaths: string[]): Promise<void> {
    if (fsPaths.length === 0) {
      return;
    }

    const trackedPaths: string[] = [];
    const toAdd: string[] = [];

    for (const p of fsPaths) {
      const entry = this.model.findEntryByPath(p);
      if (entry?.itemStatus === 'unversioned') {
        if (!this.pendingAddKeys.has(entry.key)) {
          this.pendingAddKeys.add(entry.key);
          toAdd.push(entry.fsPath);
        }
      } else {
        trackedPaths.push(entry?.fsPath ?? p);
      }
    }

    if (trackedPaths.length > 0) {
      this.model.stagePaths(trackedPaths);
      this.syncUiState();
      this.onDidStageChangeEmitter.fire();
      await this.persistStagedPaths();
    }

    if (toAdd.length > 0) {
      try {
        await this.runner.runWithTargets(['add', '--parents'], toAdd, {
          cwd: this.wcRoot,
          mode: 'write',
        });

        try {
          const statusResult = await this.runner.runWithTargets(['status', '--xml'], toAdd, {
            cwd: this.wcRoot,
            mode: 'read',
          });
          const freshEntries = parseSvnStatusXml(statusResult.stdout).flatMap((g) => g.entries);
          this.model.mergeTargetedEntries(toAdd, freshEntries);
          const addedPaths = freshEntries
            .filter((entry) => entry.itemStatus !== 'normal')
            .map((entry) => entry.path);
          this.model.stagePaths([...toAdd, ...addedPaths]);
          this.syncUiState();
          this.onDidRefreshEmitter.fire();
          await this.persistStagedPaths();

          if (this.refreshInFlight) {
            this.refreshQueued = true;
          }
        } catch {
          this.model.stagePaths(toAdd);
          await this.persistStagedPaths();
          await this.refresh();
        }
      } finally {
        for (const addedPath of toAdd) {
          const entry = this.model.findEntryByPath(addedPath);
          if (entry) {
            this.pendingAddKeys.delete(entry.key);
          } else {
            this.pendingAddKeys.clear();
          }
        }
      }
    }
  }

  async stageAll(): Promise<void> {
    const grouped = this.model.classifyEntries();
    const targets = [
      ...grouped.changes.map((e) => e.fsPath),
      ...grouped.unversioned.map((e) => e.fsPath),
    ];
    await this.stage(targets);
  }

  async unstage(fsPaths: string[]): Promise<void> {
    if (fsPaths.length === 0) {
      return;
    }
    this.model.unstagePaths(fsPaths);
    this.syncUiState();
    this.onDidStageChangeEmitter.fire();
    await this.persistStagedPaths();
  }

  async unstageAll(): Promise<void> {
    this.model.unstageAll();
    this.syncUiState();
    this.onDidStageChangeEmitter.fire();
    await this.persistStagedPaths();
  }

  async add(fsPaths: string[]): Promise<void> {
    if (fsPaths.length === 0) {
      return;
    }
    await this.runner.runWithTargets(['add', '--parents'], fsPaths, {
      cwd: this.wcRoot,
      mode: 'write',
    });
    await this.refreshTargeted(fsPaths);
  }

  async delete(fsPaths: string[], force = false): Promise<void> {
    if (fsPaths.length === 0) {
      return;
    }
    const baseArgs = force ? ['delete', '--force'] : ['delete'];
    await this.runner.runWithTargets(baseArgs, fsPaths, {
      cwd: this.wcRoot,
      mode: 'write',
    });
    this.model.unstagePaths(fsPaths);
    await this.refreshTargeted(fsPaths);
  }

  async revert(fsPaths: string[]): Promise<void> {
    if (fsPaths.length === 0) {
      return;
    }
    await this.runner.runWithTargets(['revert'], fsPaths, {
      cwd: this.wcRoot,
      mode: 'write',
    });
    this.model.unstagePaths(fsPaths);
    this.contentProvider.invalidateMany(
      fsPaths.map((p) => vscode.Uri.file(p)),
      this.wcRoot,
    );
    await this.refreshTargeted(fsPaths);
  }

  async revertAll(): Promise<void> {
    await this.runner.run(['revert', '-R', this.wcRoot], {
      cwd: this.wcRoot,
      mode: 'write',
    });
    this.model.unstageAll();
    await this.persistStagedPaths();
    await this.refresh();
  }

  async commit(
    message: string,
    targets: string[],
    token?: vscode.CancellationToken,
  ): Promise<void> {
    await this.runner.commit({
      cwd: this.wcRoot,
      message,
      targets,
      token,
    });
    this.model.unstagePaths(targets);
    this.contentProvider.invalidateMany(
      targets.map((p) => vscode.Uri.file(p)),
      this.wcRoot,
    );
    this.setCommitMessage('');
    await this.refreshTargeted(targets, true);
    this.onDidCommitOrUpdateEmitter.fire();
  }

  async update(token?: vscode.CancellationToken): Promise<string> {
    const result = await this.runner.run(['update', '--accept', 'postpone', this.wcRoot], {
      cwd: this.wcRoot,
      mode: 'write',
      token,
    });
    this.contentProvider.invalidateMany(
      this.model.getAllEntries().map((e) => vscode.Uri.file(e.fsPath)),
      this.wcRoot,
    );
    await this.refresh();
    this.onDidCommitOrUpdateEmitter.fire();
    return result.stdout.trim();
  }

  async cleanup(): Promise<void> {
    await this.runner.run(['cleanup', this.wcRoot], {
      cwd: this.wcRoot,
      mode: 'write',
    });
    await this.refresh();
  }

  private async persistStagedPaths(): Promise<void> {
    await this.workspaceState.update(
      `${STAGED_STATE_KEY_PREFIX}${this.wcRoot}`,
      this.model.getStagedPaths(),
    );
  }

  dispose(): void {
    this.disposed = true;
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
    }
    this.disableScmView();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

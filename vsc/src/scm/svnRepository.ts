import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  parseSingleSvnInfoXml,
  parseSvnBlameXml,
  parseSvnConflictInfoXml,
  parseSvnListXml,
  parseSvnLogXml,
  parseSvnPropertiesXml,
  parseSvnStatusXml,
} from '../svn/svnParser';
import { escapeSvnPegPath, type SvnRunner } from '../svn/svnRunner';
import {
  type SvnBlameLine,
  SvnCommandError,
  type SvnConflictArtifacts,
  type SvnInfoResult,
  type SvnItemStatus,
  type SvnListEntry,
  type SvnLogEntry,
  type SvnLogPathChange,
  type SvnResolveAccept,
  type SvnStatusEntry,
} from '../svn/types';
import type { SvnContentProvider } from './contentProvider';
import { toSvnBaseUri, toSvnEmptyUri, toSvnRevisionUri } from './contentProvider';
import {
  type CommitTargetResolution,
  type IncomingStatusSummary,
  type NormalizedSvnEntry,
  RepositoryModel,
  type SmartCommitMode,
  extractIncomingEntries,
  mergeSvnPropertyIgnoreValue,
  parseSearchRevisionQuery,
} from './repositoryModel';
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
  private readonly onDidRemoteStatusChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidRemoteStatusChange = this.onDidRemoteStatusChangeEmitter.event;

  private commitMessage = '';
  private refreshing = false;
  private hasLoadedOnce = false;
  private lastErrorMessage: string | undefined;
  private incomingEntries: SvnStatusEntry[] = [];
  private remoteHeadRevision: number | undefined;
  private checkingRemote = false;
  private lastRemoteCheckAt: number | undefined;
  private remoteCheckError: string | undefined;
  private remoteInitialTimer: ReturnType<typeof setTimeout> | undefined;
  private remotePollTimer: ReturnType<typeof setInterval> | undefined;
  private remoteCheckInFlight: Promise<IncomingStatusSummary> | undefined;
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
    this.configureRemotePolling();
    this.disposables.push(
      this.onDidRefreshEmitter,
      this.onDidStageChangeEmitter,
      this.onDidCommitOrUpdateEmitter,
      this.onDidChangeCommitMessageEmitter,
      this.onDidRemoteStatusChangeEmitter,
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
        if (e.affectsConfiguration('svnex.remoteCheckIntervalSeconds')) {
          this.configureRemotePolling();
        }
      }),
    );
  }

  private clearRemotePollingTimers(): void {
    if (this.remoteInitialTimer !== undefined) {
      clearTimeout(this.remoteInitialTimer);
      this.remoteInitialTimer = undefined;
    }
    if (this.remotePollTimer !== undefined) {
      clearInterval(this.remotePollTimer);
      this.remotePollTimer = undefined;
    }
  }

  private configureRemotePolling(): void {
    this.clearRemotePollingTimers();
    if (this.disposed) {
      return;
    }

    const intervalSec = vscode.workspace
      .getConfiguration('svnex')
      .get<number>('remoteCheckIntervalSeconds', 300);

    if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
      return;
    }

    const clampedMs = Math.max(30, intervalSec) * 1000;
    this.remoteInitialTimer = setTimeout(() => {
      this.remoteInitialTimer = undefined;
      if (!this.disposed) {
        void this.checkRemoteStatus({ silent: true });
      }
    }, 5_000);

    this.remotePollTimer = setInterval(() => {
      if (!this.disposed) {
        void this.checkRemoteStatus({ silent: true });
      }
    }, clampedMs);
  }

  getIncomingCount(): number {
    return this.incomingEntries.length;
  }

  getIncomingEntries(): readonly SvnStatusEntry[] {
    return this.incomingEntries;
  }

  getRemoteHeadRevision(): number | undefined {
    return this.remoteHeadRevision;
  }

  isCheckingRemote(): boolean {
    return this.checkingRemote;
  }

  getLastRemoteCheckAt(): number | undefined {
    return this.lastRemoteCheckAt;
  }

  getRemoteCheckError(): string | undefined {
    return this.remoteCheckError;
  }

  async checkRemoteStatus(options?: {
    silent?: boolean;
    token?: vscode.CancellationToken;
  }): Promise<IncomingStatusSummary> {
    if (this.remoteCheckInFlight) {
      return this.remoteCheckInFlight;
    }

    const promise = (async (): Promise<IncomingStatusSummary> => {
      this.checkingRemote = true;
      this.onDidRemoteStatusChangeEmitter.fire();

      try {
        const result = await this.runner.run(['status', '-u', '--xml', this.wcRoot], {
          cwd: this.wcRoot,
          mode: 'read',
          timeoutMs: STATUS_TIMEOUT_MS,
          token: options?.token,
          allowAuthPrompt: options?.silent ? false : true,
        });
        const parsed = parseSvnStatusXml(result.stdout);
        const summary = extractIncomingEntries(parsed);
        this.incomingEntries = summary.incomingEntries;
        this.remoteHeadRevision = summary.remoteHeadRevision;
        this.lastRemoteCheckAt = Date.now();
        this.remoteCheckError = undefined;
        return summary;
      } catch (error) {
        this.remoteCheckError = error instanceof Error ? error.message : String(error);
        if (options?.silent) {
          return {
            incomingEntries: this.incomingEntries,
            incomingCount: this.incomingEntries.length,
            remoteHeadRevision: this.remoteHeadRevision,
          };
        }
        throw error;
      } finally {
        this.checkingRemote = false;
        this.remoteCheckInFlight = undefined;
        if (!this.disposed) {
          this.onDidRemoteStatusChangeEmitter.fire();
        }
      }
    })();

    this.remoteCheckInFlight = promise;
    return promise;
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

  findEntryByPath(fsPath: string): NormalizedSvnEntry | undefined {
    return this.model.findEntryByPath(fsPath);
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

  async getFileLog(
    fsPath: string,
    limit = 25,
    startRevision?: number,
    token?: vscode.CancellationToken,
    allowAuthPrompt = true,
  ): Promise<{ entries: SvnLogEntry[]; info: SvnInfoResult | null }> {
    if (!this.model.getInfo()) {
      try {
        const infoRes = await this.runner.run(['info', '--xml', this.wcRoot], {
          cwd: this.wcRoot,
          mode: 'read',
          token,
          allowAuthPrompt,
        });
        this.model.updateInfo(parseSingleSvnInfoXml(infoRes.stdout));
      } catch {
        // Proceed anyway.
      }
    }

    const revRange = startRevision !== undefined ? `${startRevision}:1` : 'HEAD:1';
    const result = await this.runner.run(
      ['log', '--xml', '-v', '-r', revRange, '-l', String(limit), escapeSvnPegPath(fsPath)],
      {
        cwd: this.wcRoot,
        mode: 'read',
        timeoutMs: STATUS_TIMEOUT_MS,
        token,
        allowAuthPrompt,
      },
    );

    return {
      entries: parseSvnLogXml(result.stdout),
      info: this.model.getInfo(),
    };
  }

  async getRevisionLogEntry(
    revision: number,
    token?: vscode.CancellationToken,
  ): Promise<SvnLogEntry | null> {
    const result = await this.runner.run(
      ['log', '--xml', '-v', '-r', String(revision), this.wcRoot],
      {
        cwd: this.wcRoot,
        mode: 'read',
        timeoutMs: STATUS_TIMEOUT_MS,
        token,
      },
    );
    return parseSvnLogXml(result.stdout)[0] ?? null;
  }

  async searchLog(
    query: string,
    scanLimit = 200,
    token?: vscode.CancellationToken,
  ): Promise<{ entries: SvnLogEntry[]; info: SvnInfoResult | null }> {
    const trimmed = query.trim();
    if (!trimmed) {
      return this.getLog(30);
    }

    const revQuery = parseSearchRevisionQuery(trimmed);
    if (revQuery !== null) {
      try {
        const result = await this.runner.run(
          ['log', '--xml', '-v', '-r', String(revQuery), this.wcRoot],
          {
            cwd: this.wcRoot,
            mode: 'read',
            timeoutMs: STATUS_TIMEOUT_MS,
            token,
          },
        );
        return {
          entries: parseSvnLogXml(result.stdout),
          info: this.model.getInfo(),
        };
      } catch (error) {
        if (error instanceof SvnCommandError && /E160006|No such revision/i.test(error.stderr)) {
          return { entries: [], info: this.model.getInfo() };
        }
        throw error;
      }
    }

    const globPattern = /[*?]/.test(trimmed) ? trimmed : `*${trimmed}*`;
    const result = await this.runner.run(
      [
        'log',
        '--xml',
        '-v',
        '-r',
        'HEAD:1',
        '--search',
        globPattern,
        '-l',
        String(scanLimit),
        this.wcRoot,
      ],
      {
        cwd: this.wcRoot,
        mode: 'read',
        timeoutMs: STATUS_TIMEOUT_MS,
        token,
      },
    );

    return {
      entries: parseSvnLogXml(result.stdout),
      info: this.model.getInfo(),
    };
  }

  async blameFile(
    fsPath: string,
    token ?: vscode.CancellationToken,
    allowAuthPrompt = true,
  ): Promise < SvnBlameLine[] > {
    const result = await this.runner.run(['blame', '--xml', escapeSvnPegPath(fsPath)], {
      cwd: this.wcRoot,
      mode: 'read',
      timeoutMs: 15_000,
      token,
      allowAuthPrompt,
    });
    return parseSvnBlameXml(result.stdout);
  }

  async getFileRepoPath(fsPath: string): Promise < string | null > {
      let info = this.model.getInfo();
      if(!info) {
        const infoRes = await this.runner.run(['info', '--xml', this.wcRoot], {
          cwd: this.wcRoot,
          mode: 'read',
        });
        info = parseSingleSvnInfoXml(infoRes.stdout);
        this.model.updateInfo(info);
      }

    const repoRoot = info?.repositoryRoot;
      const wcUrl = info?.url;
      if(!repoRoot || !wcUrl || !wcUrl.startsWith(repoRoot)) {
      return null;
    }

    const branchPrefix = wcUrl.slice(repoRoot.length).replace(/\/+$/, '');
    const rel = path.relative(this.wcRoot, fsPath).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) {
      return null;
    }
    return `${branchPrefix}/${rel}`.replace(/\/+/g, '/');
  }

  async openFileRevisionDiff(
    fsPath: string,
    revision: number,
    change?: Partial<SvnLogPathChange>,
  ): Promise<void> {
    const repoPath = change?.path ?? (await this.getFileRepoPath(fsPath));
    if (!repoPath) {
      return;
    }
    await this.openRevisionDiff(
      {
        action: change?.action ?? 'M',
        kind: change?.kind ?? 'file',
        path: repoPath,
        copyFromPath: change?.copyFromPath,
        copyFromRev: change?.copyFromRev,
      },
      revision,
    );
  }

  async resolveConflicts(fsPaths: string[], accept: SvnResolveAccept): Promise<void> {
    if (fsPaths.length === 0) {
      return;
    }
    await this.runner.runWithTargets(['resolve', '--accept', accept], fsPaths, {
      cwd: this.wcRoot,
      mode: 'write',
    });
    this.contentProvider.invalidateMany(
      fsPaths.map((p) => vscode.Uri.file(p)),
      this.wcRoot,
    );
    await this.refreshTargeted(fsPaths);
  }

  private async resolveExistingPath(
    candidates: Array<string | undefined>,
  ): Promise<string | undefined> {
    for (const candidate of candidates) {
      if (!candidate) {
        continue;
      }
      try {
        await fs.access(candidate);
        return candidate;
      } catch {
        // Keep checking next candidate.
      }
    }
    return undefined;
  }

  async getConflictArtifacts(fsPath: string): Promise<SvnConflictArtifacts | null> {
    const absPath = path.resolve(fsPath);
    const parentDir = path.dirname(absPath);
    const fileName = path.basename(absPath);

    let xmlArtifacts: SvnConflictArtifacts | null = null;
    try {
      const infoRes = await this.runner.run(['info', '--xml', escapeSvnPegPath(absPath)], {
        cwd: this.wcRoot,
        mode: 'read',
      });
      xmlArtifacts = parseSvnConflictInfoXml(infoRes.stdout);
    } catch {
      // Fall back to conflict sidecar file scan below.
    }

    const resolveFromXml = (relOrAbs?: string): Promise<string | undefined> => {
      if (!relOrAbs) {
        return Promise.resolve(undefined);
      }
      if (path.isAbsolute(relOrAbs)) {
        return this.resolveExistingPath([relOrAbs]);
      }
      return this.resolveExistingPath([
        path.resolve(parentDir, relOrAbs),
        path.resolve(this.wcRoot, relOrAbs),
      ]);
    };

    let baseFile = await resolveFromXml(xmlArtifacts?.baseFile);
    let mineFile = await resolveFromXml(xmlArtifacts?.mineFile);
    let theirsFile = await resolveFromXml(xmlArtifacts?.theirsFile);
    let baseRevision: number | undefined;
    let theirsRevision: number | undefined;

    // Also inspect SVN working-dir conflict sidecar files (`<name>.mine`, `<name>.r<REV>`).
    try {
      const dirEntries = await fs.readdir(parentDir);
      const revFiles: Array<{ rev: number; filePath: string }> = [];
      const mineCandidateName = `${fileName}.mine`;

      for (const entryName of dirEntries) {
        if (entryName === mineCandidateName && !mineFile) {
          mineFile = path.join(parentDir, entryName);
          continue;
        }
        if (entryName.startsWith(`${fileName}.r`)) {
          const revStr = entryName.slice(fileName.length + 2);
          if (/^\d+$/.test(revStr)) {
            revFiles.push({
              rev: Number.parseInt(revStr, 10),
              filePath: path.join(parentDir, entryName),
            });
          }
        }
      }

      revFiles.sort((a, b) => a.rev - b.rev);
      if (revFiles.length >= 2) {
        const oldest = revFiles[0]!;
        const newest = revFiles[revFiles.length - 1]!;
        baseRevision = oldest.rev;
        theirsRevision = newest.rev;
        baseFile = oldest.filePath;
        theirsFile = newest.filePath;
      } else if (revFiles.length === 1) {
        theirsRevision = revFiles[0]!.rev;
        theirsFile ??= revFiles[0]!.filePath;
      }
    } catch {
      // Directory scan fallback is best-effort.
    }

    if (!baseFile && !mineFile && !theirsFile) {
      return null;
    }

    return {
      baseFile,
      mineFile,
      theirsFile,
      baseRevision,
      theirsRevision,
      kind: xmlArtifacts?.kind ?? 'text',
    };
  }

  async listRemote(repoSubpath: string): Promise<SvnListEntry[]> {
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
      return [];
    }

    const cleaned = repoSubpath.replace(/^\/+/, '');
    const targetUrl = cleaned ? encodeRepoSubpath(repoRoot, cleaned) : repoRoot.replace(/\/+$/, '');
    try {
      const res = await this.runner.run(['list', '--xml', targetUrl], {
        cwd: this.wcRoot,
        mode: 'read',
      });
      return parseSvnListXml(res.stdout);
    } catch (error) {
      if (
        error instanceof SvnCommandError &&
        /E160013|W160013|E200009|non-existent in revision/i.test(error.stderr)
      ) {
        return [];
      }
      throw error;
    }
  }

  async listBranchesAndTags(): Promise<{
    hasTrunk: boolean;
    branches: string[];
    tags: string[];
    repoRoot?: string;
    currentUrl?: string;
  }> {
    let info = this.model.getInfo();
    if (!info) {
      try {
        const infoRes = await this.runner.run(['info', '--xml', this.wcRoot], {
          cwd: this.wcRoot,
          mode: 'read',
        });
        info = parseSingleSvnInfoXml(infoRes.stdout);
        this.model.updateInfo(info);
      } catch {
        info = null;
      }
    }

    const [rootEntries, branchEntries, tagEntries] = await Promise.all([
      this.listRemote('').catch(() => []),
      this.listRemote('branches').catch(() => []),
      this.listRemote('tags').catch(() => []),
    ]);

    return {
      hasTrunk: rootEntries.some((e) => e.kind === 'dir' && e.name === 'trunk'),
      branches: branchEntries.filter((e) => e.kind === 'dir').map((e) => e.name),
      tags: tagEntries.filter((e) => e.kind === 'dir').map((e) => e.name),
      repoRoot: info?.repositoryRoot,
      currentUrl: info?.url,
    };
  }

  async switchBranch(targetUrl: string, token?: vscode.CancellationToken): Promise<string> {
    const result = await this.runner.run(
      ['switch', '--accept', 'postpone', targetUrl, this.wcRoot],
      {
        cwd: this.wcRoot,
        mode: 'write',
        token,
      },
    );
    this.incomingEntries = [];
    this.remoteHeadRevision = undefined;
    this.contentProvider.invalidateMany(
      this.model.getAllEntries().map((e) => vscode.Uri.file(e.fsPath)),
      this.wcRoot,
    );
    await this.refresh();
    this.onDidRemoteStatusChangeEmitter.fire();
    this.onDidCommitOrUpdateEmitter.fire();
    return result.stdout.trim();
  }

  async createBranchOrTag(options: {
    source: string;
    destUrl: string;
    message: string;
    revision?: number;
    token?: vscode.CancellationToken;
  }): Promise<void> {
    await this.runner.copy({
      cwd: this.wcRoot,
      source: options.source,
      destUrl: options.destUrl,
      message: options.message,
      revision: options.revision,
      token: options.token,
    });
  }

  async merge(options: {
    sourceUrl: string;
    revisionArgs?: string[];
    dryRun?: boolean;
    token?: vscode.CancellationToken;
  }): Promise<string> {
    const args = ['merge'];
    if (options.dryRun) {
      args.push('--dry-run');
    } else {
      args.push('--accept', 'postpone');
    }
    if (options.revisionArgs && options.revisionArgs.length > 0) {
      args.push(...options.revisionArgs);
    }
    args.push(options.sourceUrl, this.wcRoot);

    const result = await this.runner.run(args, {
      cwd: this.wcRoot,
      mode: options.dryRun ? 'read' : 'write',
      timeoutMs: STATUS_TIMEOUT_MS,
      token: options.token,
    });

    if (!options.dryRun) {
      this.contentProvider.invalidateMany(
        this.model.getAllEntries().map((e) => vscode.Uri.file(e.fsPath)),
        this.wcRoot,
      );
      await this.refresh();
      this.onDidCommitOrUpdateEmitter.fire();
    }

    return result.stdout.trim();
  }

  async addToSvnPropertyIgnore(
    fsPaths: string[],
  ): Promise<Array<{ dirPath: string; added: string[] }>> {
    const groupedByDir = new Map<string, string[]>();
    for (const target of fsPaths) {
      const absTarget = path.resolve(target);
      const parentDir = path.dirname(absTarget);
      const basename = path.basename(absTarget);
      if (!basename || !this.containsPath(parentDir)) {
        continue;
      }
      const list = groupedByDir.get(parentDir) ?? [];
      list.push(basename);
      groupedByDir.set(parentDir, list);
    }

    const updatedDirs: Array<{ dirPath: string; added: string[] }> = [];

    for (const [parentDir, patterns] of groupedByDir.entries()) {
      // Ensure parent directory itself is under SVN version control.
      try {
        await this.runner.run(['info', '--xml', escapeSvnPegPath(parentDir)], {
          cwd: this.wcRoot,
          mode: 'read',
        });
      } catch {
        throw new SvnCommandError(
          `Cannot set svn:ignore on "${path.basename(parentDir)}": parent directory is not under SVN version control.`,
          { code: 'COMMAND_FAILED' },
        );
      }

      let existingIgnore: string | undefined;
      try {
        const propRes = await this.runner.run(
          ['proplist', '--xml', '-v', '--depth', 'empty', escapeSvnPegPath(parentDir)],
          {
            cwd: this.wcRoot,
            mode: 'read',
          },
        );
        const props = parseSvnPropertiesXml(propRes.stdout);
        existingIgnore = props['svn:ignore'];
      } catch {
        existingIgnore = undefined;
      }

      const { nextValue, added } = mergeSvnPropertyIgnoreValue(existingIgnore, patterns);
      if (added.length > 0) {
        await this.runner.setPropertyFromFile({
          cwd: this.wcRoot,
          propName: 'svn:ignore',
          value: nextValue,
          targetPath: parentDir,
        });
      }
      updatedDirs.push({ dirPath: parentDir, added });
    }

    if (updatedDirs.some((item) => item.added.length > 0)) {
      await this.refresh();
    }

    return updatedDirs;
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
    this.incomingEntries = [];
    this.remoteHeadRevision = undefined;
    this.remoteCheckError = undefined;
    this.contentProvider.invalidateMany(
      this.model.getAllEntries().map((e) => vscode.Uri.file(e.fsPath)),
      this.wcRoot,
    );
    await this.refresh();
    this.onDidRemoteStatusChangeEmitter.fire();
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
    this.clearRemotePollingTimers();
    this.disableScmView();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

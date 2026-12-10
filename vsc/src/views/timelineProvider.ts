import * as path from 'node:path';
import * as vscode from 'vscode';
import { toSvnRevisionUri } from '../scm/contentProvider';
import type { SvnRepositoryManager } from '../scm/repositoryManager';
import type { SvnRepository } from '../scm/svnRepository';
import type { LoggerLike, SvnLogPathChange } from '../svn/types';

interface VscodeTimelineItemLike {
  timestamp: number;
  label?: string;
  id?: string;
  iconPath?: vscode.ThemeIcon | vscode.Uri | { light: vscode.Uri; dark: vscode.Uri };
  description?: string;
  tooltip?: string | vscode.MarkdownString;
  command?: vscode.Command;
  resourceUri?: vscode.Uri;
  contextValue?: string;
}

interface VscodeTimelineOptionsLike {
  readonly cursor?: string;
  readonly limit?: number;
  readonly triggerKind: number;
}

interface VscodeTimelineLike {
  readonly items: readonly VscodeTimelineItemLike[];
  readonly cursor?: string;
}

interface VscodeTimelineProviderLike {
  readonly onDidChangeTimeline?: vscode.Event<vscode.Uri | vscode.Uri[] | undefined>;
  provideTimeline(
    uri: vscode.Uri,
    options: VscodeTimelineOptionsLike,
    token: vscode.CancellationToken,
  ): vscode.ProviderResult<VscodeTimelineLike>;
}

type TimelineItemConstructor = new (label: string, timestamp: number) => VscodeTimelineItemLike;

function encodeRepoSubpath(repoRoot: string, repoRelPath: string): string {
  const trimmedRoot = repoRoot.replace(/\/+$/, '');
  const segments = repoRelPath
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg));
  return `${trimmedRoot}/${segments.join('/')}`;
}

function firstLine(message: string): string {
  const trimmed = message.trim();
  if (!trimmed) {
    return '';
  }
  return trimmed.split(/\r?\n/)[0] ?? '';
}

function findMatchingPathChange(
  paths: SvnLogPathChange[],
  trackedRepoPath: string | null,
  fileName: string,
): SvnLogPathChange | undefined {
  if (trackedRepoPath) {
    const exact = paths.find((p) => p.path === trackedRepoPath);
    if (exact) {
      return exact;
    }
  }
  return paths.find((p) => p.kind === 'file' && path.posix.basename(p.path) === fileName);
}

/**
 * Integrates SVN file revision history into VS Code's built-in Explorer -> Timeline view,
 * supporting pagination, revision-vs-revision compare (`resourceUri`), and click-to-diff.
 */
export class SvnTimelineProvider implements VscodeTimelineProviderLike, vscode.Disposable {
  readonly id = 'svnex.timeline';
  readonly label = 'SVN';

  private readonly onDidChangeTimelineEmitter = new vscode.EventEmitter<
    vscode.Uri | vscode.Uri[] | undefined
  >();
  readonly onDidChangeTimeline = this.onDidChangeTimelineEmitter.event;

  private readonly repoSubs: vscode.Disposable[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly manager: SvnRepositoryManager,
    private readonly TimelineItemCtor: TimelineItemConstructor,
  ) {
    this.disposables.push(
      this.onDidChangeTimelineEmitter,
      manager.onDidChangeRepositories(() => {
        this.bindRepoListeners();
        this.onDidChangeTimelineEmitter.fire(undefined);
      }),
    );
    this.bindRepoListeners();
  }

  private bindRepoListeners(): void {
    for (const sub of this.repoSubs) {
      sub.dispose();
    }
    this.repoSubs.length = 0;

    for (const repo of this.manager.getRepositories()) {
      this.repoSubs.push(
        repo.onDidCommitOrUpdate(() => {
          this.onDidChangeTimelineEmitter.fire(undefined);
        }),
      );
    }
  }

  async provideTimeline(
    uri: vscode.Uri,
    options: VscodeTimelineOptionsLike,
    token: vscode.CancellationToken,
  ): Promise<VscodeTimelineLike> {
    if (uri.scheme !== 'file') {
      return { items: [] };
    }

    const repo: SvnRepository | undefined = this.manager.getRepositoryForPath(uri.fsPath);
    if (!repo) {
      return { items: [] };
    }

    const statusEntry = repo.findEntryByPath(uri.fsPath);
    if (
      statusEntry &&
      (statusEntry.itemStatus === 'unversioned' ||
        statusEntry.itemStatus === 'added' ||
        statusEntry.itemStatus === 'ignored')
    ) {
      return { items: [] };
    }

    const limit =
      typeof options.limit === 'number' && options.limit > 0 ? Math.min(options.limit, 50) : 25;
    const parsedCursor = options.cursor ? Number.parseInt(options.cursor, 10) : undefined;
    const startRevision =
      parsedCursor !== undefined && Number.isFinite(parsedCursor) && parsedCursor > 0
        ? parsedCursor
        : undefined;

    try {
      const [{ entries, info }, initialRepoPath] = await Promise.all([
        repo.getFileLog(uri.fsPath, limit, startRevision, token, false),
        repo.getFileRepoPath(uri.fsPath),
      ]);

      if (token.isCancellationRequested) {
        return { items: [] };
      }

      const repoRoot = info?.repositoryRoot ?? info?.url;
      const fileName = path.basename(uri.fsPath);
      let trackedRepoPath = initialRepoPath;

      const items: VscodeTimelineItemLike[] = entries.map((entry) => {
        const matchedChange = findMatchingPathChange(entry.paths, trackedRepoPath, fileName);
        const pathAtRevision = matchedChange?.path ?? trackedRepoPath;

        if (matchedChange?.copyFromPath) {
          trackedRepoPath = matchedChange.copyFromPath;
        }

        const timestamp = Date.parse(entry.date) || Date.now();
        const subject = firstLine(entry.message) || `Revision r${entry.revision}`;
        const item = new this.TimelineItemCtor(subject, timestamp);

        item.id = `svnex:${repo.wcRoot}:${entry.revision}`;
        item.description = `r${entry.revision}${entry.author ? ` • ${entry.author}` : ''}`;
        item.iconPath = new vscode.ThemeIcon('git-commit');
        item.contextValue = 'svnCommit';

        const md = new vscode.MarkdownString();
        md.appendMarkdown(`**r${entry.revision}**`);
        if (entry.author) {
          md.appendMarkdown(` · ${entry.author}`);
        }
        if (entry.date) {
          md.appendMarkdown(` · ${entry.date}`);
        }
        if (entry.message.trim()) {
          md.appendMarkdown(`\n\n${entry.message.trim()}`);
        }
        item.tooltip = md;

        if (repoRoot && pathAtRevision) {
          const targetUrl = encodeRepoSubpath(repoRoot, pathAtRevision);
          item.resourceUri = toSvnRevisionUri(uri, repo.wcRoot, entry.revision, targetUrl);
        }

        item.command = {
          command: 'svnex.openFileRevisionDiff',
          title: 'Open Revision Diff',
          arguments: [
            uri,
            entry.revision,
            pathAtRevision ?? undefined,
            matchedChange?.copyFromPath,
            matchedChange?.copyFromRev,
          ],
        };

        return item;
      });

      const lastRev = entries[entries.length - 1]?.revision;
      const cursor =
        entries.length >= limit && lastRev && lastRev > 1 ? String(lastRev - 1) : undefined;

      return { items, cursor };
    } catch {
      return { items: [] };
    }
  }

  dispose(): void {
    for (const sub of this.repoSubs) {
      sub.dispose();
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

/**
 * Registers the SVN `TimelineProvider` when running on a VS Code / Antigravity host
 * that exposes `vscode.workspace.registerTimelineProvider` without requiring a proposed API.
 */
export function registerSvnTimelineProvider(
  manager: SvnRepositoryManager,
  logger?: LoggerLike,
): vscode.Disposable {
  const workspaceApi = vscode.workspace as unknown as {
    registerTimelineProvider?: (...args: unknown[]) => vscode.Disposable;
  };
  const vscodeModule = vscode as unknown as {
    TimelineItem?: TimelineItemConstructor;
  };

  if (
    typeof workspaceApi.registerTimelineProvider !== 'function' ||
    typeof vscodeModule.TimelineItem !== 'function'
  ) {
    return new vscode.Disposable(() => {});
  }

  const provider = new SvnTimelineProvider(manager, vscodeModule.TimelineItem);
  try {
    const fn = workspaceApi.registerTimelineProvider;
    const registration =
      fn.length === 2 ? fn('file', provider) : fn('svnex.timeline', 'SVN', 'file', provider);
    return vscode.Disposable.from(registration, provider);
  } catch (error) {
    provider.dispose();
    const message = error instanceof Error ? error.message : String(error);
    logger?.appendLine(`[timeline] TimelineProvider unavailable on this host: ${message}`);
    return new vscode.Disposable(() => {});
  }
}

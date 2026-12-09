import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SvnRepositoryManager } from '../scm/repositoryManager';
import type { SvnRepository } from '../scm/svnRepository';
import type { SvnBlameLine } from '../svn/types';

interface BlameCacheEntry {
  fsPath: string;
  wcRevision?: number;
  linesByNumber: Map<number, SvnBlameLine>;
}

const MAX_CACHE_ENTRIES = 40;
const BLAME_DEBOUNCE_MS = 350;
const MAX_BLAME_LINE_COUNT = 10_000;

function formatRelativeDate(isoDate?: string): string {
  if (!isoDate) {
    return '';
  }
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) {
    return isoDate;
  }
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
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
  if (days < 30) {
    return `${days}d ago`;
  }
  const months = Math.floor(days / 30);
  if (months < 12) {
    return `${months}mo ago`;
  }
  const years = Math.floor(days / 365);
  return `${years}y ago`;
}

function readBlameSettings(): { enabled: boolean; inline: boolean; statusBar: boolean } {
  const cfg = vscode.workspace.getConfiguration('svnex');
  return {
    enabled: cfg.get<boolean>('blame.enabled', true),
    inline: cfg.get<boolean>('blame.inline', true),
    statusBar: cfg.get<boolean>('blame.statusBar', true),
  };
}

/**
 * Provides lightweight current-line SVN Blame / Annotate on the Status Bar
 * and subtle inline editor annotation (`svn blame --xml`), with caching and debouncing.
 */
export class SvnBlameController implements vscode.Disposable {
  private readonly statusBarItem: vscode.StatusBarItem;
  private readonly inlineDecoration: vscode.TextEditorDecorationType;
  private readonly cache = new Map<string, BlameCacheEntry>();
  private readonly repoSubs: vscode.Disposable[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlightCts: vscode.CancellationTokenSource | undefined;
  private currentLineContext:
    { repo: SvnRepository; fsPath: string; line: SvnBlameLine } | undefined;
  private disposed = false;

  constructor(private readonly manager: SvnRepositoryManager) {
    this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBarItem.command = 'svnex.showBlameCommit';

    this.inlineDecoration = vscode.window.createTextEditorDecorationType({
      after: {
        margin: '0 0 0 2.5em',
        color: new vscode.ThemeColor('editorCodeLens.foreground'),
      },
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });

    this.disposables.push(
      this.statusBarItem,
      this.inlineDecoration,
      vscode.window.onDidChangeActiveTextEditor(() => this.scheduleUpdate(BLAME_DEBOUNCE_MS)),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (e.textEditor === vscode.window.activeTextEditor) {
          this.scheduleUpdate(80);
        }
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme === 'file') {
          this.cache.delete(this.getCacheKey(doc.uri.fsPath));
          if (vscode.window.activeTextEditor?.document === doc) {
            this.scheduleUpdate(BLAME_DEBOUNCE_MS);
          }
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('svnex.blame')) {
          this.scheduleUpdate(0);
        }
      }),
      manager.onDidChangeRepositories(() => {
        this.bindRepoListeners();
        this.scheduleUpdate(BLAME_DEBOUNCE_MS);
      }),
    );

    this.bindRepoListeners();
    this.scheduleUpdate(BLAME_DEBOUNCE_MS);
  }

  private bindRepoListeners(): void {
    for (const sub of this.repoSubs) {
      sub.dispose();
    }
    this.repoSubs.length = 0;

    for (const repo of this.manager.getRepositories()) {
      this.repoSubs.push(
        repo.onDidCommitOrUpdate(() => {
          this.invalidateRepoCache(repo);
          this.scheduleUpdate(BLAME_DEBOUNCE_MS);
        }),
      );
    }
  }

  private getCacheKey(fsPath: string): string {
    const resolved = path.resolve(fsPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  private invalidateRepoCache(repo: SvnRepository): void {
    for (const [key, entry] of Array.from(this.cache.entries())) {
      if (repo.containsPath(entry.fsPath)) {
        this.cache.delete(key);
      }
    }
  }

  private clearDisplay(editor?: vscode.TextEditor): void {
    this.currentLineContext = undefined;
    this.statusBarItem.hide();
    if (editor) {
      editor.setDecorations(this.inlineDecoration, []);
    } else {
      for (const visible of vscode.window.visibleTextEditors) {
        visible.setDecorations(this.inlineDecoration, []);
      }
    }
  }

  private scheduleUpdate(delayMs: number): void {
    if (this.disposed) {
      return;
    }
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.updateActiveEditor();
    }, delayMs);
  }

  private setCacheEntry(cacheKey: string, entry: BlameCacheEntry): void {
    if (this.cache.has(cacheKey)) {
      this.cache.delete(cacheKey);
    } else if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(cacheKey, entry);
  }

  private async getOrLoadBlame(
    repo: SvnRepository,
    fsPath: string,
    token: vscode.CancellationToken,
  ): Promise<Map<number, SvnBlameLine> | null> {
    const wcRevision = repo.getRevision();
    const cacheKey = this.getCacheKey(fsPath);
    const cached = this.cache.get(cacheKey);
    if (cached && cached.wcRevision === wcRevision) {
      return cached.linesByNumber;
    }

    try {
      const lines = await repo.blameFile(fsPath, token, false);
      if (token.isCancellationRequested) {
        return null;
      }
      const linesByNumber = new Map<number, SvnBlameLine>();
      for (const line of lines) {
        linesByNumber.set(line.lineNumber, line);
      }
      this.setCacheEntry(cacheKey, { fsPath, wcRevision, linesByNumber });
      return linesByNumber;
    } catch {
      return null;
    }
  }

  private isBlameEligible(repo: SvnRepository, doc: vscode.TextDocument): boolean {
    if (doc.uri.scheme !== 'file' || doc.lineCount > MAX_BLAME_LINE_COUNT) {
      return false;
    }
    const entry = repo.findEntryByPath(doc.uri.fsPath);
    if (
      entry &&
      (entry.itemStatus === 'unversioned' ||
        entry.itemStatus === 'ignored' ||
        entry.itemStatus === 'missing' ||
        entry.itemStatus === 'added' ||
        entry.itemStatus === 'deleted')
    ) {
      return false;
    }
    return true;
  }

  private async updateActiveEditor(): Promise<void> {
    const settings = readBlameSettings();
    const editor = vscode.window.activeTextEditor;

    if (!settings.enabled || (!settings.inline && !settings.statusBar) || !editor) {
      this.clearDisplay(editor);
      return;
    }

    const doc = editor.document;
    const repo =
      doc.uri.scheme === 'file' ? this.manager.getRepositoryForPath(doc.uri.fsPath) : undefined;
    if (!repo || !this.isBlameEligible(repo, doc)) {
      this.clearDisplay(editor);
      return;
    }

    this.inFlightCts?.cancel();
    this.inFlightCts?.dispose();
    const cts = new vscode.CancellationTokenSource();
    this.inFlightCts = cts;

    const fsPath = doc.uri.fsPath;
    const lineIndex = editor.selection.active.line;
    const lineNumber = lineIndex + 1;

    const linesByNumber = await this.getOrLoadBlame(repo, fsPath, cts.token);
    if (cts.token.isCancellationRequested || this.disposed) {
      return;
    }
    if (vscode.window.activeTextEditor !== editor || editor.selection.active.line !== lineIndex) {
      return;
    }
    if (!linesByNumber) {
      this.clearDisplay(editor);
      return;
    }

    const lineInfo = linesByNumber.get(lineNumber);
    if (!lineInfo) {
      if (doc.isDirty) {
        this.renderUncommitted(editor, lineIndex, settings);
      } else {
        this.clearDisplay(editor);
      }
      return;
    }

    if (lineInfo.revision === undefined) {
      this.renderUncommitted(editor, lineIndex, settings);
      return;
    }

    this.currentLineContext = { repo, fsPath, line: lineInfo };
    const author = lineInfo.author || 'unknown';
    const relDate = formatRelativeDate(lineInfo.date);
    const revTag = `r${lineInfo.revision}`;
    const summaryText = relDate ? `${author}, ${relDate} (${revTag})` : `${author} (${revTag})`;

    if (settings.statusBar) {
      this.statusBarItem.text = `$(person) ${summaryText}`;
      this.statusBarItem.tooltip =
        `SVN Blame — Line ${lineNumber}\n` +
        `Revision: ${revTag}\n` +
        `Author: ${author}\n` +
        (lineInfo.date ? `Date: ${lineInfo.date}\n` : '') +
        `Click to inspect commit ${revTag}`;
      this.statusBarItem.show();
    } else {
      this.statusBarItem.hide();
    }

    if (settings.inline) {
      const lineLength = doc.lineAt(lineIndex).text.length;
      const range = new vscode.Range(lineIndex, lineLength, lineIndex, lineLength);
      const hover = new vscode.MarkdownString(
        `**SVN Blame** · ${revTag}\n\n` +
          `- **Author:** ${author}\n` +
          (lineInfo.date ? `- **Date:** ${relDate} (${lineInfo.date})\n` : '') +
          `- **Line:** ${lineNumber}`,
      );
      editor.setDecorations(this.inlineDecoration, [
        {
          range,
          hoverMessage: hover,
          renderOptions: {
            after: {
              contentText: `   ${summaryText}`,
            },
          },
        },
      ]);
    } else {
      editor.setDecorations(this.inlineDecoration, []);
    }
  }

  private renderUncommitted(
    editor: vscode.TextEditor,
    lineIndex: number,
    settings: { inline: boolean; statusBar: boolean },
  ): void {
    this.currentLineContext = undefined;
    if (settings.statusBar) {
      this.statusBarItem.text = '$(person) Uncommitted';
      this.statusBarItem.tooltip = `Line ${lineIndex + 1} has uncommitted local changes`;
      this.statusBarItem.show();
    } else {
      this.statusBarItem.hide();
    }

    if (settings.inline) {
      const lineLength = editor.document.lineAt(lineIndex).text.length;
      const range = new vscode.Range(lineIndex, lineLength, lineIndex, lineLength);
      editor.setDecorations(this.inlineDecoration, [
        {
          range,
          renderOptions: {
            after: {
              contentText: '   Not committed yet',
            },
          },
        },
      ]);
    } else {
      editor.setDecorations(this.inlineDecoration, []);
    }
  }

  async toggle(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('svnex');
    const next = !cfg.get<boolean>('blame.enabled', true);
    await cfg.update('blame.enabled', next, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage(
      `SVNEX: Line Blame ${next ? 'enabled' : 'disabled'}.`,
    );
  }

  async showCurrentLineCommit(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== 'file') {
      return;
    }

    const fsPath = editor.document.uri.fsPath;
    const repo = this.manager.getRepositoryForPath(fsPath);
    if (!repo) {
      void vscode.window.showInformationMessage('Current file is not inside an SVN working copy.');
      return;
    }

    const lineNumber = editor.selection.active.line + 1;
    let lineInfo =
      this.currentLineContext?.fsPath === fsPath &&
      this.currentLineContext.line.lineNumber === lineNumber
        ? this.currentLineContext.line
        : undefined;

    if (!lineInfo) {
      const cts = new vscode.CancellationTokenSource();
      try {
        const lines = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Window,
            title: `SVN: Loading blame for ${path.basename(fsPath)}...`,
          },
          () => repo.blameFile(fsPath, cts.token),
        );
        lineInfo = lines.find((l) => l.lineNumber === lineNumber);
      } finally {
        cts.dispose();
      }
    }

    if (!lineInfo || lineInfo.revision === undefined) {
      void vscode.window.showInformationMessage(
        `Line ${lineNumber} in "${path.basename(fsPath)}" is not committed yet.`,
      );
      return;
    }

    const revision = lineInfo.revision;
    const logEntry = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: `SVN: Fetching commit r${revision}...`,
      },
      () => repo.getRevisionLogEntry(revision),
    );

    const headerLabel = logEntry
      ? `r${revision} • ${logEntry.author || 'unknown'} • ${formatRelativeDate(logEntry.date)}`
      : `r${revision} • ${lineInfo.author || 'unknown'}`;
    const firstMsgLine = logEntry?.message.trim().split(/\r?\n/)[0] || '(no commit message)';

    type BlamePickItem = vscode.QuickPickItem & {
      run: () => Promise<void>;
    };

    const items: BlamePickItem[] = [
      {
        label: `$(diff) Diff "${path.basename(fsPath)}" at r${revision}`,
        description: firstMsgLine,
        detail: headerLabel,
        run: () => repo.openFileRevisionDiff(fsPath, revision),
      },
    ];

    if (logEntry) {
      for (const ch of logEntry.paths.slice(0, 25)) {
        if (ch.kind === 'dir') {
          continue;
        }
        items.push({
          label: `$(file) [${ch.action}] ${path.posix.basename(ch.path)}`,
          description: ch.path,
          run: () => repo.openRevisionDiff(ch, revision),
        });
      }
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: `SVN Commit r${revision}: ${firstMsgLine}`,
      placeHolder: logEntry?.message.trim() || `Commit r${revision}`,
    });

    if (picked) {
      await picked.run();
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    this.inFlightCts?.cancel();
    this.inFlightCts?.dispose();
    for (const sub of this.repoSubs) {
      sub.dispose();
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SvnRepositoryManager } from '../scm/repositoryManager';
import type { SvnRepository } from '../scm/svnRepository';
import type { SvnLogEntry, SvnLogPathChange } from '../svn/types';

const DEFAULT_PAGE_SIZE = 30;

interface GraphStatePayload {
  repoName: string;
  wcRoot?: string;
  branch?: string;
  currentRevision?: number;
  dirtyCount: number;
  entries: SvnLogEntry[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error?: string;
  expandedRevision?: number;
  searchQuery: string;
  searchMode: boolean;
  searching: boolean;
  searchError?: string;
  totalLoadedCount: number;
}

type GraphInboundMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'loadMore' }
  | { type: 'toggleExpand'; revision: number }
  | { type: 'openDiff'; revision: number; change: SvnLogPathChange }
  | { type: 'openTortoiseLog' }
  | { type: 'focusChanges' }
  | { type: 'searchChanged'; query: string }
  | { type: 'searchSubmit'; query: string }
  | { type: 'clearSearch' };

function matchesLogQuery(entry: SvnLogEntry, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) {
    return true;
  }
  const revToken = `r${entry.revision}`;
  if (revToken === q || String(entry.revision) === q || revToken.includes(q)) {
    return true;
  }
  if (entry.author.toLowerCase().includes(q)) {
    return true;
  }
  if (entry.message.toLowerCase().includes(q)) {
    return true;
  }
  return entry.paths.some((p) => p.path.toLowerCase().includes(q));
}

/**
 * Provides the SVN Commit Graph panel in the SVNEX Activity Bar sidebar,
 * rendering commit history rails, revision badges, expandable changed file lists,
 * and native side-by-side diffs for historical revisions.
 */
export class GraphWebviewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = 'svnex.graphView';

  private view: vscode.WebviewView | undefined;
  private repoSubs: vscode.Disposable[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  private readonly cacheByRoot = new Map<
    string,
    {
      entries: SvnLogEntry[];
      hasMore: boolean;
      lastWcRevision?: number;
      stale?: boolean;
      error?: string;
    }
  >();
  private readonly searchQueryByRoot = new Map<string, string>();
  private readonly serverSearchByRoot = new Map<
    string,
    { query: string; entries: SvnLogEntry[]; error?: string }
  >();
  private loadingRoot: string | undefined;
  private loadingMoreRoot: string | undefined;
  private searchingRoot: string | undefined;
  private expandedRevision: number | undefined;
  private fetchSeq = 0;
  private searchSeq = 0;

  constructor(private readonly manager: SvnRepositoryManager) {
    this.disposables.push(
      manager.onDidChangeRepositories(() => {
        this.bindRepoListeners();
        void this.ensureLoadedIfVisible(false);
        this.postState();
      }),
      manager.onDidChangeActiveRepository(() => {
        this.expandedRevision = undefined;
        this.bindRepoListeners();
        void this.ensureLoadedIfVisible(false);
        this.postState();
      }),
    );
    this.bindRepoListeners();
  }

  private bindRepoListeners(): void {
    for (const sub of this.repoSubs) {
      sub.dispose();
    }
    this.repoSubs = [];

    for (const repo of this.manager.getRepositories()) {
      this.repoSubs.push(
        repo.onDidCommitOrUpdate(() => {
          const cached = this.cacheByRoot.get(repo.wcRoot);
          const isCurrentActive = this.manager.getActiveRepository()?.wcRoot === repo.wcRoot;
          if (isCurrentActive && this.view?.visible) {
            if (this.loadingRoot !== repo.wcRoot) {
              void this.fetchLog(repo, false);
            }
          } else if (cached) {
            cached.stale = true;
          }
        }),
        repo.onDidRefresh(() => {
          if (this.manager.getActiveRepository()?.wcRoot !== repo.wcRoot) {
            return;
          }
          const cached = this.cacheByRoot.get(repo.wcRoot);
          const rev = repo.getRevision();
          if (cached && rev !== undefined && cached.lastWcRevision !== rev) {
            cached.lastWcRevision = rev;
            cached.stale = true;
            void this.ensureLoadedIfVisible(true);
          }
          this.postState();
        }),
      );
    }
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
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
          void this.ensureLoadedIfVisible(false);
          this.postState();
        }
      },
      undefined,
      this.disposables,
    );

    webviewView.webview.onDidReceiveMessage(
      (msg: GraphInboundMessage) => {
        void this.handleMessage(msg);
      },
      undefined,
      this.disposables,
    );

    this.postState();
    if (webviewView.visible) {
      void this.ensureLoadedIfVisible(false);
    }
  }

  async refresh(): Promise<void> {
    const active = this.manager.getActiveRepository();
    if (!active) {
      return;
    }
    const query = (this.searchQueryByRoot.get(active.wcRoot) ?? '').trim();
    if (query && this.serverSearchByRoot.get(active.wcRoot)?.query === query) {
      await this.runServerSearch(active, query);
      return;
    }
    await this.fetchLog(active, false);
  }

  async focusSearch(): Promise<void> {
    await vscode.commands.executeCommand('svnex.graphView.focus');
    void this.view?.webview.postMessage({ type: 'focusSearch' });
  }

  private async ensureLoadedIfVisible(forceRefresh: boolean): Promise<void> {
    if (!this.view?.visible) {
      return;
    }
    const active = this.manager.getActiveRepository();
    if (!active) {
      return;
    }
    const existing = this.cacheByRoot.get(active.wcRoot);
    if (!forceRefresh && existing && existing.entries.length > 0 && !existing.stale) {
      return;
    }
    await this.fetchLog(active, false);
  }

  private async handleMessage(msg: GraphInboundMessage): Promise<void> {
    const active = this.manager.getActiveRepository();

    switch (msg.type) {
      case 'ready':
        this.postState();
        if (active) {
          const cached = this.cacheByRoot.get(active.wcRoot);
          if (!cached || cached.stale) {
            await this.fetchLog(active, false);
          }
        }
        break;
      case 'refresh':
        if (active) {
          await this.fetchLog(active, false);
        }
        break;
      case 'loadMore':
        if (active) {
          await this.fetchLog(active, true);
        }
        break;
      case 'toggleExpand':
        this.expandedRevision = this.expandedRevision === msg.revision ? undefined : msg.revision;
        this.postState();
        break;
      case 'openDiff':
        if (active) {
          await active.openRevisionDiff(msg.change, msg.revision);
        }
        break;
      case 'openTortoiseLog':
        await vscode.commands.executeCommand('svnex.tortoiseLog', active);
        break;
      case 'focusChanges':
        await vscode.commands.executeCommand('svnex.mainView.focus');
        break;
      case 'searchChanged':
        if (active) {
          this.searchQueryByRoot.set(active.wcRoot, msg.query);
          if (!msg.query.trim()) {
            this.serverSearchByRoot.delete(active.wcRoot);
          }
          this.postState();
        }
        break;
      case 'searchSubmit':
        if (active) {
          this.searchQueryByRoot.set(active.wcRoot, msg.query);
          const trimmed = msg.query.trim();
          if (!trimmed) {
            this.serverSearchByRoot.delete(active.wcRoot);
            this.postState();
          } else {
            await this.runServerSearch(active, trimmed);
          }
        }
        break;
      case 'clearSearch':
        if (active) {
          this.searchQueryByRoot.delete(active.wcRoot);
          this.serverSearchByRoot.delete(active.wcRoot);
          this.postState();
        }
        break;
    }
  }

  private async runServerSearch(repo: SvnRepository, query: string): Promise<void> {
    const wcRoot = repo.wcRoot;
    const seq = ++this.searchSeq;
    this.searchingRoot = wcRoot;
    this.postState();

    try {
      const { entries } = await repo.searchLog(query, 200);
      if (seq !== this.searchSeq) {
        return;
      }
      this.serverSearchByRoot.set(wcRoot, { query, entries });
    } catch (error) {
      if (seq !== this.searchSeq) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.serverSearchByRoot.set(wcRoot, { query, entries: [], error: message });
    } finally {
      if (this.searchingRoot === wcRoot) {
        this.searchingRoot = undefined;
      }
      this.postState();
    }
  }

  private async fetchLog(repo: SvnRepository, loadMore: boolean): Promise<void> {
    const wcRoot = repo.wcRoot;
    if (!loadMore && this.loadingRoot === wcRoot) {
      return;
    }
    const seq = ++this.fetchSeq;
    const existing = this.cacheByRoot.get(wcRoot);

    let startRevision: number | undefined;
    if (loadMore) {
      const oldest = existing?.entries[existing.entries.length - 1];
      if (!oldest || oldest.revision <= 1) {
        return;
      }
      startRevision = oldest.revision - 1;
      this.loadingMoreRoot = wcRoot;
    } else {
      this.loadingRoot = wcRoot;
    }
    this.postState();

    try {
      const { entries, info } = await repo.getLog(DEFAULT_PAGE_SIZE, startRevision);
      if (
        seq !== this.fetchSeq &&
        this.manager.getActiveRepository()?.wcRoot === wcRoot &&
        !loadMore
      ) {
        return;
      }

      const combinedEntries = loadMore && existing ? [...existing.entries] : [];
      const seenRevs = new Set(combinedEntries.map((e) => e.revision));
      for (const entry of entries) {
        if (!seenRevs.has(entry.revision)) {
          seenRevs.add(entry.revision);
          combinedEntries.push(entry);
        }
      }

      const lastRev = combinedEntries[combinedEntries.length - 1]?.revision;
      const hasMore = entries.length >= DEFAULT_PAGE_SIZE && (lastRev ?? 1) > 1;

      this.cacheByRoot.set(wcRoot, {
        entries: combinedEntries,
        hasMore,
        lastWcRevision: info?.revision ?? repo.getRevision(),
        stale: false,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.cacheByRoot.set(wcRoot, {
        entries: existing?.entries ?? [],
        hasMore: existing?.hasMore ?? false,
        lastWcRevision: existing?.lastWcRevision ?? repo.getRevision(),
        error: message,
      });
    } finally {
      if (this.loadingRoot === wcRoot) {
        this.loadingRoot = undefined;
      }
      if (this.loadingMoreRoot === wcRoot) {
        this.loadingMoreRoot = undefined;
      }
      this.postState();
    }
  }

  private buildState(): GraphStatePayload {
    const active = this.manager.getActiveRepository();
    if (!active) {
      return {
        repoName: 'SVN',
        dirtyCount: 0,
        entries: [],
        loading: false,
        loadingMore: false,
        hasMore: false,
        searchQuery: '',
        searchMode: false,
        searching: false,
        totalLoadedCount: 0,
      };
    }

    const cached = this.cacheByRoot.get(active.wcRoot);
    const baseEntries = cached?.entries ?? [];
    const searchQuery = this.searchQueryByRoot.get(active.wcRoot) ?? '';
    const trimmedQuery = searchQuery.trim();
    const serverSearch = this.serverSearchByRoot.get(active.wcRoot);
    const useServerResults = Boolean(
      trimmedQuery && serverSearch && serverSearch.query === trimmedQuery,
    );

    let entries = baseEntries;
    if (useServerResults && serverSearch) {
      entries = serverSearch.entries;
    } else if (trimmedQuery) {
      entries = baseEntries.filter((entry) => matchesLogQuery(entry, trimmedQuery));
    }

    return {
      repoName: path.basename(active.wcRoot) || active.wcRoot,
      wcRoot: active.wcRoot,
      branch: active.getBranchLabel(),
      currentRevision: active.getRevision(),
      dirtyCount: active.getTotalVisibleCount(),
      entries,
      loading: this.loadingRoot === active.wcRoot,
      loadingMore: this.loadingMoreRoot === active.wcRoot,
      hasMore: trimmedQuery ? false : (cached?.hasMore ?? false),
      error: cached?.error,
      expandedRevision: this.expandedRevision,
      searchQuery,
      searchMode: trimmedQuery.length > 0,
      searching: this.searchingRoot === active.wcRoot,
      searchError: useServerResults ? serverSearch?.error : undefined,
      totalLoadedCount: baseEntries.length,
    };
  }

  private postState(): void {
    if (!this.view) {
      return;
    }
    const active = this.manager.getActiveRepository();
    if (active) {
      this.view.description = `${path.basename(active.wcRoot)} • ${active.getBranchLabel()}`;
    } else {
      this.view.description = undefined;
    }
    void this.view.webview.postMessage({
      type: 'state',
      state: this.buildState(),
    });
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('base64');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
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
    .state-banner {
      padding: 10px 12px;
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .error-text {
      color: var(--vscode-errorForeground);
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 11px;
    }
    .actions-row {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }
    button.btn-secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      border: none;
      border-radius: 2px;
      padding: 4px 8px;
      cursor: pointer;
      font-family: inherit;
      font-size: 11px;
    }
    button.btn-secondary:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    .graph-list {
      display: flex;
      flex-direction: column;
    }
    .commit-wrapper {
      display: flex;
      flex-direction: column;
    }
    .commit-row {
      display: flex;
      align-items: center;
      height: 24px;
      padding-right: 10px;
      cursor: pointer;
      gap: 6px;
    }
    .commit-row:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .commit-row.expanded {
      background: var(--vscode-list-inactiveSelectionBackground);
    }
    .rail-col {
      position: relative;
      width: 24px;
      min-width: 24px;
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .rail-line {
      position: absolute;
      width: 2px;
      left: 50%;
      transform: translateX(-50%);
      background: var(--vscode-charts-blue, #3794ff);
      opacity: 0.85;
    }
    .rail-line.top { top: 0; height: 50%; }
    .rail-line.bottom { top: 50%; height: 50%; }
    .rail-line.full { top: 0; bottom: 0; }
    .rail-dot {
      position: relative;
      z-index: 1;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--vscode-charts-blue, #3794ff);
      border: 1.5px solid var(--vscode-sideBar-background);
    }
    .rail-dot.working {
      width: 9px;
      height: 9px;
      background: var(--vscode-sideBar-background);
      border: 2px solid var(--vscode-charts-blue, #3794ff);
    }
    .rail-dot.head {
      width: 10px;
      height: 10px;
      box-shadow: 0 0 0 2px var(--vscode-focusBorder);
    }
    .subject {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 12px;
    }
    .commit-row.working-row .subject {
      color: var(--vscode-descriptionForeground);
      font-style: italic;
    }
    .ref-pill {
      flex-shrink: 0;
      font-size: 10px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .rev-tag {
      flex-shrink: 0;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      font-family: var(--vscode-editor-font-family, monospace);
    }
    .details-drawer {
      display: flex;
      padding-right: 8px;
      background: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.06));
      border-top: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.15));
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.15));
    }
    .details-body {
      flex: 1;
      min-width: 0;
      padding: 6px 6px 8px 2px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .meta-line {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      display: flex;
      justify-content: space-between;
      gap: 8px;
    }
    .full-msg {
      font-size: 12px;
      white-space: pre-wrap;
      word-break: break-word;
      user-select: text;
      line-height: 1.35;
    }
    .path-list {
      display: flex;
      flex-direction: column;
      gap: 1px;
    }
    .path-item {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 2px 4px;
      border-radius: 2px;
      cursor: pointer;
      font-size: 11.5px;
    }
    .path-item:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .act-badge {
      width: 14px;
      text-align: center;
      font-weight: 700;
      font-size: 10.5px;
      flex-shrink: 0;
    }
    .act-M { color: var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d); }
    .act-A { color: var(--vscode-gitDecoration-addedResourceForeground, #73c991); }
    .act-D { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
    .act-R { color: var(--vscode-charts-blue, #3794ff); }
    .path-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
      min-width: 0;
    }
    .path-dir {
      font-size: 10.5px;
      color: var(--vscode-descriptionForeground);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 45%;
    }
    .load-more-wrap {
      padding: 6px 10px 10px 24px;
    }
    .load-more-btn {
      width: 100%;
    }
    .search-bar {
      position: sticky;
      top: 0;
      z-index: 10;
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 6px 8px;
      background: var(--vscode-sideBar-background);
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.18));
    }
    .search-input-wrap {
      position: relative;
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
    }
    .search-input {
      width: 100%;
      padding: 3px 22px 3px 7px;
      border-radius: 2px;
      border: 1px solid var(--vscode-input-border, transparent);
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font-family: inherit;
      font-size: 12px;
      outline: none;
    }
    .search-input:focus {
      border-color: var(--vscode-focusBorder);
    }
    .search-input::placeholder {
      color: var(--vscode-input-placeholderForeground);
    }
    .search-clear {
      position: absolute;
      right: 3px;
      border: none;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
      padding: 0 4px;
      font-size: 13px;
      line-height: 1;
      display: none;
    }
    .search-clear.visible {
      display: inline-block;
    }
    .search-clear:hover {
      color: var(--vscode-foreground);
    }
    .search-hint {
      padding: 4px 10px;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
  </style>
</head>
<body>
  <div class="search-bar">
    <div class="search-input-wrap">
      <input id="searchInput" class="search-input" type="text" placeholder="Filter or Enter to search server (msg, author, r123)..." />
      <button id="searchClearBtn" class="search-clear" type="button" title="Clear search">×</button>
    </div>
    <button id="searchSubmitBtn" class="btn-secondary" type="button" title="Search SVN server history (svn log --search)">Find</button>
  </div>
  <div id="root"></div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const root = document.getElementById('root');
    const searchInput = document.getElementById('searchInput');
    const searchClearBtn = document.getElementById('searchClearBtn');
    const searchSubmitBtn = document.getElementById('searchSubmitBtn');

    searchInput.addEventListener('input', () => {
      searchClearBtn.classList.toggle('visible', searchInput.value.length > 0);
      vscode.postMessage({ type: 'searchChanged', query: searchInput.value });
    });
    searchInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        vscode.postMessage({ type: 'searchSubmit', query: searchInput.value });
      } else if (ev.key === 'Escape' && searchInput.value) {
        ev.preventDefault();
        searchInput.value = '';
        searchClearBtn.classList.remove('visible');
        vscode.postMessage({ type: 'clearSearch' });
      }
    });
    searchClearBtn.addEventListener('click', () => {
      searchInput.value = '';
      searchClearBtn.classList.remove('visible');
      vscode.postMessage({ type: 'clearSearch' });
      searchInput.focus();
    });
    searchSubmitBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'searchSubmit', query: searchInput.value });
    });

    function formatRelativeDate(iso) {
      if (!iso) return '';
      const ts = Date.parse(iso);
      if (Number.isNaN(ts)) return iso;
      const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
      if (diffSec < 60) return diffSec + 's ago';
      const min = Math.floor(diffSec / 60);
      if (min < 60) return min + 'm ago';
      const hrs = Math.floor(min / 60);
      if (hrs < 24) return hrs + 'h ago';
      const days = Math.floor(hrs / 24);
      if (days < 30) return days + 'd ago';
      const months = Math.floor(days / 30);
      if (months < 12) return months + 'mo ago';
      const years = Math.floor(days / 365);
      return years + 'y ago';
    }

    function firstLine(msg) {
      if (!msg) return '(no commit message)';
      const line = msg.trim().split(/\\r?\\n/)[0];
      return line || '(no commit message)';
    }

    function makeRailCol(hasTop, hasBottom, dotClass) {
      const col = document.createElement('div');
      col.className = 'rail-col';
      if (hasTop) {
        const t = document.createElement('div');
        t.className = 'rail-line top';
        col.appendChild(t);
      }
      if (hasBottom) {
        const b = document.createElement('div');
        b.className = 'rail-line bottom';
        col.appendChild(b);
      }
      const dot = document.createElement('div');
      dot.className = 'rail-dot' + (dotClass ? ' ' + dotClass : '');
      col.appendChild(dot);
      return col;
    }

    function render(state) {
      if (document.activeElement !== searchInput && searchInput.value !== (state.searchQuery || '')) {
        searchInput.value = state.searchQuery || '';
      }
      searchClearBtn.classList.toggle('visible', (searchInput.value || '').length > 0);
      searchSubmitBtn.disabled = !!state.searching;
      searchSubmitBtn.textContent = state.searching ? '...' : 'Find';

      root.innerHTML = '';

      if (state.searching && state.entries.length === 0) {
        const box = document.createElement('div');
        box.className = 'state-banner';
        box.textContent = 'Searching SVN repository history...';
        root.appendChild(box);
        return;
      }

      if (state.searchError) {
        const box = document.createElement('div');
        box.className = 'state-banner';
        const err = document.createElement('div');
        err.className = 'error-text';
        err.textContent = state.searchError;
        box.appendChild(err);
        root.appendChild(box);
        return;
      }

      if (state.loading && state.entries.length === 0) {
        const box = document.createElement('div');
        box.className = 'state-banner';
        box.textContent = 'Loading SVN commit history...';
        root.appendChild(box);
        return;
      }

      if (state.error && state.entries.length === 0) {
        const box = document.createElement('div');
        box.className = 'state-banner';
        const title = document.createElement('div');
        title.textContent = 'Could not load SVN commit history.';
        const err = document.createElement('div');
        err.className = 'error-text';
        err.textContent = state.error;
        const actions = document.createElement('div');
        actions.className = 'actions-row';

        const retry = document.createElement('button');
        retry.className = 'btn-secondary';
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));

        const tsvn = document.createElement('button');
        tsvn.className = 'btn-secondary';
        tsvn.textContent = 'TortoiseSVN Log';
        tsvn.addEventListener('click', () => vscode.postMessage({ type: 'openTortoiseLog' }));

        actions.appendChild(retry);
        actions.appendChild(tsvn);
        box.appendChild(title);
        box.appendChild(err);
        box.appendChild(actions);
        root.appendChild(box);
        return;
      }

      if (state.searchMode) {
        const hint = document.createElement('div');
        hint.className = 'search-hint';
        const txt = document.createElement('span');
        txt.textContent = state.searching
          ? 'Searching server...'
          : state.entries.length + ' match(es) for "' + state.searchQuery.trim() + '"';
        hint.appendChild(txt);
        if (state.entries.length === 0 && !state.searching) {
          const srvBtn = document.createElement('button');
          srvBtn.className = 'btn-secondary';
          srvBtn.textContent = 'Search Server';
          srvBtn.addEventListener('click', () =>
            vscode.postMessage({ type: 'searchSubmit', query: state.searchQuery }),
          );
          hint.appendChild(srvBtn);
        }
        root.appendChild(hint);
      }

      if (state.entries.length === 0) {
        const box = document.createElement('div');
        box.className = 'state-banner';
        const text = document.createElement('div');
        text.textContent = state.searchMode
          ? 'No loaded commits matched. Press Enter or "Search Server" to query older revisions.'
          : 'No commits found in SVN history.';
        box.appendChild(text);
        if (!state.searchMode) {
          const retry = document.createElement('button');
          retry.className = 'btn-secondary';
          retry.textContent = 'Load History';
          retry.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
          box.appendChild(retry);
        }
        root.appendChild(box);
        return;
      }

      const list = document.createElement('div');
      list.className = 'graph-list';

      const hasDirtyNode = !state.searchMode && state.dirtyCount > 0;
      if (hasDirtyNode) {
        const wRow = document.createElement('div');
        wRow.className = 'commit-row working-row';
        wRow.title = state.dirtyCount + ' uncommitted local change(s)';
        wRow.appendChild(makeRailCol(false, state.entries.length > 0, 'working'));
        const sub = document.createElement('span');
        sub.className = 'subject';
        sub.textContent = 'Working Changes (' + state.dirtyCount + ')';
        wRow.appendChild(sub);
        wRow.addEventListener('click', () => vscode.postMessage({ type: 'focusChanges' }));
        list.appendChild(wRow);
      }

      state.entries.forEach((entry, index) => {
        const isFirst = !hasDirtyNode && index === 0;
        const isLast = index === state.entries.length - 1 && !state.hasMore;
        const isCurrentBase =
          state.currentRevision !== undefined && entry.revision === state.currentRevision;
        const isExpanded = state.expandedRevision === entry.revision;

        const wrap = document.createElement('div');
        wrap.className = 'commit-wrapper';

        const row = document.createElement('div');
        row.className = 'commit-row' + (isExpanded ? ' expanded' : '');
        const relDate = formatRelativeDate(entry.date);
        row.title =
          'r' +
          entry.revision +
          (entry.author ? ' • ' + entry.author : '') +
          (relDate ? ' • ' + relDate : '') +
          '\\n' +
          (entry.message || '(no message)');

        row.appendChild(
          makeRailCol(!isFirst, !isLast || isExpanded, isCurrentBase ? 'head' : ''),
        );

        const subject = document.createElement('span');
        subject.className = 'subject';
        subject.textContent = firstLine(entry.message);
        row.appendChild(subject);

        if (isCurrentBase && state.branch) {
          const pill = document.createElement('span');
          pill.className = 'ref-pill';
          pill.textContent = 'WC';
          pill.title = 'Current Working Copy revision';
          row.appendChild(pill);
        }

        const rev = document.createElement('span');
        rev.className = 'rev-tag';
        rev.textContent = 'r' + entry.revision;
        row.appendChild(rev);

        row.addEventListener('click', () => {
          vscode.postMessage({ type: 'toggleExpand', revision: entry.revision });
        });
        wrap.appendChild(row);

        if (isExpanded) {
          const drawer = document.createElement('div');
          drawer.className = 'details-drawer';

          const railCont = document.createElement('div');
          railCont.className = 'rail-col';
          if (!isLast) {
            const fullLine = document.createElement('div');
            fullLine.className = 'rail-line full';
            railCont.appendChild(fullLine);
          }
          drawer.appendChild(railCont);

          const body = document.createElement('div');
          body.className = 'details-body';

          const meta = document.createElement('div');
          meta.className = 'meta-line';
          const who = document.createElement('span');
          who.textContent = entry.author ? '@' + entry.author : 'unknown';
          const when = document.createElement('span');
          when.textContent = relDate || entry.date;
          meta.appendChild(who);
          meta.appendChild(when);
          body.appendChild(meta);

          const fullMsg = document.createElement('div');
          fullMsg.className = 'full-msg';
          fullMsg.textContent = entry.message || '(no commit message)';
          body.appendChild(fullMsg);

          if (entry.paths && entry.paths.length > 0) {
            const pathList = document.createElement('div');
            pathList.className = 'path-list';

            for (const ch of entry.paths) {
              const item = document.createElement('div');
              item.className = 'path-item';
              item.title =
                ch.action +
                ' ' +
                ch.path +
                (ch.copyFromPath
                  ? ' (from ' + ch.copyFromPath + '@r' + ch.copyFromRev + ')'
                  : '');

              const badge = document.createElement('span');
              badge.className = 'act-badge act-' + ch.action;
              badge.textContent = ch.action;

              const cleanPath = ch.path.replace(/^\\/+/, '');
              const slashIdx = cleanPath.lastIndexOf('/');
              const fileName = slashIdx >= 0 ? cleanPath.slice(slashIdx + 1) : cleanPath;
              const dirPart = slashIdx >= 0 ? cleanPath.slice(0, slashIdx) : '';

              const nameEl = document.createElement('span');
              nameEl.className = 'path-name';
              nameEl.textContent = fileName;

              item.appendChild(badge);
              item.appendChild(nameEl);
              if (dirPart) {
                const dirEl = document.createElement('span');
                dirEl.className = 'path-dir';
                dirEl.textContent = dirPart;
                item.appendChild(dirEl);
              }

              item.addEventListener('click', (ev) => {
                ev.stopPropagation();
                vscode.postMessage({
                  type: 'openDiff',
                  revision: entry.revision,
                  change: ch,
                });
              });

              pathList.appendChild(item);
            }
            body.appendChild(pathList);
          }

          drawer.appendChild(body);
          wrap.appendChild(drawer);
        }

        list.appendChild(wrap);
      });

      root.appendChild(list);

      if (state.hasMore) {
        const wrap = document.createElement('div');
        wrap.className = 'load-more-wrap';
        const btn = document.createElement('button');
        btn.className = 'btn-secondary load-more-btn';
        btn.textContent = state.loadingMore ? 'Loading more...' : 'Load More';
        btn.disabled = !!state.loadingMore;
        btn.addEventListener('click', () => vscode.postMessage({ type: 'loadMore' }));
        wrap.appendChild(btn);
        root.appendChild(wrap);
      }
    }

    window.addEventListener('message', (event) => {
      const payload = event.data;
      if (payload && payload.type === 'state') {
        render(payload.state);
      } else if (payload && payload.type === 'focusSearch') {
        searchInput.focus();
        searchInput.select();
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }

  dispose(): void {
    for (const sub of this.repoSubs) {
      sub.dispose();
    }
    this.repoSubs = [];
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

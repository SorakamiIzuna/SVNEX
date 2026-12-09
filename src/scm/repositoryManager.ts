import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { findWorkingCopyRoot } from '../svn/svnFinder';
import type { SvnRunner } from '../svn/svnRunner';
import type { SvnContentProvider } from './contentProvider';
import type { SvnFileDecorationProvider } from './decorationProvider';
import { normalizePathKey } from './repositoryModel';
import { SvnRepository } from './svnRepository';

const SKIPPED_SCAN_DIRS = new Set([
  '.git',
  '.svn',
  'node_modules',
  'dist',
  'out',
  '.vscode',
  '.vs',
  'bin',
  'obj',
]);

async function discoverNestedWorkingCopies(folderPath: string, maxDepth = 2): Promise<string[]> {
  const discovered: string[] = [];

  const enclosing = await findWorkingCopyRoot(folderPath);
  if (enclosing) {
    discovered.push(enclosing);
    return discovered;
  }

  async function scan(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) {
      return;
    }

    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    if (entries.some((e) => e.isDirectory() && e.name === '.svn')) {
      discovered.push(path.resolve(dir));
      return;
    }

    if (depth === maxDepth) {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || SKIPPED_SCAN_DIRS.has(entry.name)) {
        continue;
      }
      await scan(path.join(dir, entry.name), depth + 1);
    }
  }

  await scan(path.resolve(folderPath), 0);
  return discovered;
}

/**
 * Discovers and manages all active SVN working copies across workspace folders,
 * keeping Source Control repositories and File Decorations synchronized.
 */
export class SvnRepositoryManager implements vscode.Disposable {
  private readonly repositories = new Map<string, SvnRepository>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly onDidChangeRepositoriesEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeRepositories = this.onDidChangeRepositoriesEmitter.event;

  constructor(
    private readonly runner: SvnRunner,
    private readonly contentProvider: SvnContentProvider,
    private readonly decorationProvider: SvnFileDecorationProvider,
    private readonly workspaceState: vscode.Memento,
  ) {
    this.disposables.push(
      this.onDidChangeRepositoriesEmitter,
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.scanWorkspaceFolders();
      }),
    );
  }

  getRepositories(): SvnRepository[] {
    return Array.from(this.repositories.values());
  }

  getRepositoryForPath(fsPath: string): SvnRepository | undefined {
    let bestMatch: SvnRepository | undefined;
    for (const repo of this.repositories.values()) {
      if (repo.containsPath(fsPath)) {
        if (!bestMatch || repo.wcRoot.length > bestMatch.wcRoot.length) {
          bestMatch = repo;
        }
      }
    }
    return bestMatch;
  }

  resolveFromContext(arg?: unknown): SvnRepository | undefined {
    if (arg instanceof SvnRepository) {
      return arg;
    }

    if (arg && typeof arg === 'object') {
      for (const repo of this.repositories.values()) {
        if (
          repo.sourceControl === arg ||
          repo.conflictsGroup === arg ||
          repo.stagedGroup === arg ||
          repo.changesGroup === arg ||
          repo.unversionedGroup === arg ||
          repo.missingGroup === arg
        ) {
          return repo;
        }
      }

      if ('rootUri' in arg && arg.rootUri instanceof vscode.Uri) {
        const repo = this.getRepositoryForPath(arg.rootUri.fsPath);
        if (repo) {
          return repo;
        }
      }

      if ('resourceUri' in arg && arg.resourceUri instanceof vscode.Uri) {
        const repo = this.getRepositoryForPath(arg.resourceUri.fsPath);
        if (repo) {
          return repo;
        }
      }

      if (
        'resourceStates' in arg &&
        Array.isArray(arg.resourceStates) &&
        arg.resourceStates[0]?.resourceUri instanceof vscode.Uri
      ) {
        const repo = this.getRepositoryForPath(arg.resourceStates[0].resourceUri.fsPath);
        if (repo) {
          return repo;
        }
      }
    }

    if (arg instanceof vscode.Uri) {
      const repo = this.getRepositoryForPath(arg.fsPath);
      if (repo) {
        return repo;
      }
    }

    const activeUri = vscode.window.activeTextEditor?.document.uri;
    if (activeUri?.scheme === 'file') {
      const repo = this.getRepositoryForPath(activeUri.fsPath);
      if (repo) {
        return repo;
      }
    }

    const all = this.getRepositories();
    return all.length === 1 ? all[0] : undefined;
  }

  async pickRepository(arg?: unknown): Promise<SvnRepository | undefined> {
    const direct = this.resolveFromContext(arg);
    if (direct) {
      return direct;
    }

    const all = this.getRepositories();
    if (all.length === 0) {
      return undefined;
    }

    const picked = await vscode.window.showQuickPick(
      all.map((repo) => ({
        label: path.basename(repo.wcRoot),
        description: repo.wcRoot,
        repo,
      })),
      { placeHolder: 'Select an SVN Working Copy' },
    );

    return picked?.repo;
  }

  async scanWorkspaceFolders(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const discoveredRoots = new Map<string, string>();

    for (const folder of folders) {
      if (folder.uri.scheme !== 'file') {
        continue;
      }
      const roots = await discoverNestedWorkingCopies(folder.uri.fsPath);
      for (const root of roots) {
        discoveredRoots.set(normalizePathKey(root), root);
      }
    }

    let changed = false;

    for (const [key, repo] of this.repositories.entries()) {
      if (!discoveredRoots.has(key)) {
        repo.dispose();
        this.repositories.delete(key);
        changed = true;
      }
    }

    const multiRepo = discoveredRoots.size > 1;
    const newRepos: SvnRepository[] = [];

    for (const [key, wcRoot] of discoveredRoots.entries()) {
      if (this.repositories.has(key)) {
        continue;
      }
      const label = multiRepo ? `SVN (${path.basename(wcRoot)})` : 'SVN';
      const repo = new SvnRepository(
        wcRoot,
        label,
        this.runner,
        this.contentProvider,
        this.workspaceState,
      );
      repo.onDidRefresh(() => this.syncGlobalDecorations());
      this.repositories.set(key, repo);
      newRepos.push(repo);
      changed = true;
    }

    await Promise.all(newRepos.map((repo) => repo.refresh()));

    if (changed) {
      await vscode.commands.executeCommand(
        'setContext',
        'svnex.hasRepositories',
        this.repositories.size > 0,
      );
      this.syncGlobalDecorations();
      this.onDidChangeRepositoriesEmitter.fire();
    }
  }

  private syncGlobalDecorations(): void {
    const merged = this.getRepositories().flatMap((repo) => [...repo.getAllEntries()]);
    this.decorationProvider.updateFromRepositories(merged);
  }

  dispose(): void {
    for (const repo of this.repositories.values()) {
      repo.dispose();
    }
    this.repositories.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

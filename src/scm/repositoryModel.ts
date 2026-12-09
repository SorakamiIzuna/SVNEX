import * as path from 'node:path';
import type { SvnInfoResult, SvnItemStatus, SvnStatusEntry } from '../svn/types';
import { SvnIgnoreMatcher } from './svnIgnore';

export interface NormalizedSvnEntry extends SvnStatusEntry {
  /** Absolute filesystem path resolved from `wcRoot`. */
  fsPath: string;
  /** Canonical path key used for deduplication and staging lookups (lowercased on Windows). */
  key: string;
  /** Workspace-relative display path using forward slashes. */
  relativePath: string;
}

export interface ClassifiedSvnEntries {
  conflicts: NormalizedSvnEntry[];
  staged: NormalizedSvnEntry[];
  changes: NormalizedSvnEntry[];
  unversioned: NormalizedSvnEntry[];
  missing: NormalizedSvnEntry[];
  ignored: NormalizedSvnEntry[];
}

export type SmartCommitMode = 'prompt' | 'all' | 'off';

export type CommitTargetResolution =
  | { kind: 'blocked-conflicts'; conflictCount: number }
  | { kind: 'targets'; paths: string[]; source: 'staged' | 'all-changes' }
  | { kind: 'needs-confirmation'; paths: string[] }
  | { kind: 'nothing-to-commit'; hasUnversionedOrMissing: boolean };

const TRACKED_DIRTY_STATUSES = new Set<SvnItemStatus>([
  'modified',
  'added',
  'deleted',
  'replaced',
  'merged',
  'incomplete',
  'obstructed',
]);

export function normalizePathKey(
  fsPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = path.resolve(fsPath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function extractBranchLabel(
  info: Pick<SvnInfoResult, 'relativeUrl' | 'url'> | null,
): string {
  if (!info) {
    return 'SVN';
  }

  const candidate = info.relativeUrl?.replace(/^\^\//, '') ?? '';
  if (candidate) {
    const parts = candidate.split('/').filter(Boolean);
    if (parts[0] === 'trunk') {
      return 'trunk';
    }
    if ((parts[0] === 'branches' || parts[0] === 'tags') && parts[1]) {
      return `${parts[0]}/${parts[1]}`;
    }
    return candidate;
  }

  const url = info.url ?? '';
  const match = url.match(/\/(trunk|(?:branches|tags)\/[^/]+)(?:\/|$)/);
  if (match?.[1]) {
    return match[1];
  }

  return path.posix.basename(url) || 'SVN';
}

/**
 * Pure state container for an SVN working copy: maps raw `svn status --xml` entries
 * into Source Control groups (`conflicts`, `staged`, `changes`, `unversioned`, `missing`)
 * and tracks virtual staging state cleanly without requiring `vscode`.
 */
export class RepositoryModel {
  readonly wcRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly stagedKeys = new Set<string>();
  private entries: NormalizedSvnEntry[] = [];
  private info: SvnInfoResult | null = null;
  private ignoreMatcher: SvnIgnoreMatcher = SvnIgnoreMatcher.empty();
  private applyIgnoreToTracked = false;
  private classifiedCache: ClassifiedSvnEntries | null = null;

  constructor(
    wcRoot: string,
    options?: {
      initialStagedPaths?: string[];
      platform?: NodeJS.Platform;
    },
  ) {
    this.wcRoot = path.resolve(wcRoot);
    this.platform = options?.platform ?? process.platform;
    for (const p of options?.initialStagedPaths ?? []) {
      this.stagedKeys.add(this.toKey(p));
    }
  }

  private toKey(fsPath: string): string {
    const absPath = path.isAbsolute(fsPath) ? fsPath : path.resolve(this.wcRoot, fsPath);
    return normalizePathKey(absPath, this.platform);
  }

  updateInfo(info: SvnInfoResult | null): void {
    this.info = info;
  }

  getInfo(): SvnInfoResult | null {
    return this.info;
  }

  getBranchLabel(): string {
    return extractBranchLabel(this.info);
  }

  setIgnoreMatcher(matcher: SvnIgnoreMatcher, applyToTracked = this.applyIgnoreToTracked): void {
    this.ignoreMatcher = matcher;
    this.applyIgnoreToTracked = applyToTracked;
    this.classifiedCache = null;
  }

  getIgnoreMatcher(): SvnIgnoreMatcher {
    return this.ignoreMatcher;
  }

  private normalizeEntry(entry: SvnStatusEntry): NormalizedSvnEntry {
    const fsPath = path.isAbsolute(entry.path)
      ? path.resolve(entry.path)
      : path.resolve(this.wcRoot, entry.path);
    const key = normalizePathKey(fsPath, this.platform);
    const relativePath = path.relative(this.wcRoot, fsPath).split(path.sep).join('/') || '.';

    return {
      ...entry,
      fsPath,
      key,
      relativePath,
    };
  }

  updateEntries(rawEntries: SvnStatusEntry[]): void {
    const normalized: NormalizedSvnEntry[] = [];
    const stageableKeys = new Set<string>();

    for (const entry of rawEntries) {
      const item = this.normalizeEntry(entry);
      normalized.push(item);

      if (this.isStageableEntry(item)) {
        stageableKeys.add(item.key);
      }
    }

    // Prune staged items that were reverted, committed, or became conflicted/normal.
    for (const key of Array.from(this.stagedKeys)) {
      if (!stageableKeys.has(key)) {
        this.stagedKeys.delete(key);
      }
      this.classifiedCache = null;
    }

    normalized.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    this.entries = normalized;
    this.classifiedCache = null;
  }

  /**
   * Incrementally updates entries for specific target paths (e.g. after `svn add`, `revert`,
   * `delete`, or `commit`) without rescanning the whole working copy.
   */
  mergeTargetedEntries(targetPaths: string[], freshEntries: SvnStatusEntry[]): void {
    const targetKeys = new Set(targetPaths.map((p) => this.toKey(p)));
    const matchesTarget = (entryKey: string): boolean => {
      if (targetKeys.has(entryKey)) {
        return true;
      }
      for (const tKey of targetKeys) {
        if (entryKey.startsWith(`${tKey}${path.sep}`)) {
          return true;
        }
      }
      return false;
    };

    const freshByKey = new Map<string, NormalizedSvnEntry>();
    for (const entry of freshEntries) {
      const item = this.normalizeEntry(entry);
      if (item.itemStatus !== 'normal' || item.propsStatus !== 'none') {
        freshByKey.set(item.key, item);
      }
    }

    const nextEntries = this.entries.filter(
      (entry) => !matchesTarget(entry.key) && !freshByKey.has(entry.key),
    );
    nextEntries.push(...freshByKey.values());
    nextEntries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    this.entries = nextEntries;

    for (const key of Array.from(this.stagedKeys)) {
      if (matchesTarget(key)) {
        const updated = freshByKey.get(key);
        if (!updated || !this.isStageableEntry(updated)) {
          this.stagedKeys.delete(key);
        }
      }
    }
    this.classifiedCache = null;
  }

  private isConflicted(entry: SvnStatusEntry): boolean {
    return (
      entry.itemStatus === 'conflicted' ||
      entry.propsStatus === 'conflicted' ||
      entry.treeConflicted
    );
  }

  private isStageableEntry(entry: SvnStatusEntry): boolean {
    if (this.isConflicted(entry)) {
      return false;
    }
    return TRACKED_DIRTY_STATUSES.has(entry.itemStatus) || entry.propsStatus !== 'none';
  }

  classifyEntries(): ClassifiedSvnEntries {
    if (this.classifiedCache) {
      return this.classifiedCache;
    }

    const result: ClassifiedSvnEntries = {
      conflicts: [],
      staged: [],
      changes: [],
      unversioned: [],
      missing: [],
      ignored: [],
    };

    for (const entry of this.entries) {
      if (entry.itemStatus === 'unversioned') {
        if (this.ignoreMatcher.isIgnored(entry.relativePath)) {
          result.ignored.push(entry);
        } else {
          result.unversioned.push(entry);
        }
        continue;
      }

      if (this.applyIgnoreToTracked && this.ignoreMatcher.isIgnored(entry.relativePath)) {
        result.ignored.push(entry);
        continue;
      }

      if (this.isConflicted(entry)) {
        result.conflicts.push(entry);
        continue;
      }

      if (entry.itemStatus === 'missing') {
        result.missing.push(entry);
        continue;
      }

      if (this.isStageableEntry(entry)) {
        if (this.stagedKeys.has(entry.key)) {
          result.staged.push(entry);
        } else {
          result.changes.push(entry);
        }
      }
    }

    this.classifiedCache = result;
    return result;
  }

  getAllEntries(): readonly NormalizedSvnEntry[] {
    return this.entries;
  }

  getVisibleEntries(): NormalizedSvnEntry[] {
    const grouped = this.classifyEntries();
    return [
      ...grouped.conflicts,
      ...grouped.staged,
      ...grouped.changes,
      ...grouped.unversioned,
      ...grouped.missing,
    ];
  }

  findEntryByPath(fsPath: string): NormalizedSvnEntry | undefined {
    const key = this.toKey(fsPath);
    return this.entries.find((entry) => entry.key === key);
  }

  stagePaths(paths: string[]): void {
    for (const fsPath of paths) {
      this.stagedKeys.add(this.toKey(fsPath));
    }
    this.classifiedCache = null;
  }

  unstagePaths(paths: string[]): void {
    for (const fsPath of paths) {
      this.stagedKeys.delete(this.toKey(fsPath));
    }
    this.classifiedCache = null;
  }

  unstageAll(): void {
    this.stagedKeys.clear();
    this.classifiedCache = null;
  }

  getStagedPaths(): string[] {
    return this.classifyEntries().staged.map((entry) => entry.fsPath);
  }

  getTotalVisibleCount(): number {
    const grouped = this.classifyEntries();
    return (
      grouped.conflicts.length +
      grouped.staged.length +
      grouped.changes.length +
      grouped.unversioned.length +
      grouped.missing.length
    );
  }

  resolveCommitTargets(smartCommit: SmartCommitMode): CommitTargetResolution {
    const grouped = this.classifyEntries();

    if (grouped.conflicts.length > 0) {
      return {
        kind: 'blocked-conflicts',
        conflictCount: grouped.conflicts.length,
      };
    }

    if (grouped.staged.length > 0) {
      return {
        kind: 'targets',
        paths: grouped.staged.map((e) => e.fsPath),
        source: 'staged',
      };
    }

    if (grouped.changes.length > 0) {
      const changePaths = grouped.changes.map((e) => e.fsPath);
      if (smartCommit === 'all') {
        return { kind: 'targets', paths: changePaths, source: 'all-changes' };
      }
      if (smartCommit === 'prompt') {
        return { kind: 'needs-confirmation', paths: changePaths };
      }
    }

    return {
      kind: 'nothing-to-commit',
      hasUnversionedOrMissing: grouped.unversioned.length > 0 || grouped.missing.length > 0,
    };
  }
}

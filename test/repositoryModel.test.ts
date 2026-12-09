import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RepositoryModel,
  buildBranchOrTagUrl,
  extractBranchLabel,
  extractIncomingEntries,
  mergeSvnPropertyIgnoreValue,
  parseRevisionRangeInput,
  parseSearchRevisionQuery,
} from '../src/scm/repositoryModel';
import { SvnIgnoreMatcher } from '../src/scm/svnIgnore';
import type { SvnStatusEntry } from '../src/svn/types';

function makeEntry(
  entryPath: string,
  itemStatus: SvnStatusEntry['itemStatus'],
  overrides: Partial<SvnStatusEntry> = {},
): SvnStatusEntry {
  return {
    path: entryPath,
    itemStatus,
    propsStatus: 'none',
    wcLocked: false,
    copied: false,
    treeConflicted: false,
    ...overrides,
  };
}

describe('extractBranchLabel', () => {
  it('parses trunk, branches, and tags from relativeUrl and full URL', () => {
    expect(extractBranchLabel({ relativeUrl: '^/trunk', url: '' })).toBe('trunk');
    expect(extractBranchLabel({ relativeUrl: '^/trunk/sub/dir', url: '' })).toBe('trunk');
    expect(extractBranchLabel({ relativeUrl: '^/branches/feat-login/src', url: '' })).toBe(
      'branches/feat-login',
    );
    expect(extractBranchLabel({ relativeUrl: '^/tags/v1.2.0', url: '' })).toBe('tags/v1.2.0');
    expect(
      extractBranchLabel({ url: 'https://svn.example.com/repos/app/branches/release-2' }),
    ).toBe('branches/release-2');
    expect(extractBranchLabel(null)).toBe('SVN');
  });
});

describe('RepositoryModel', () => {
  const wcRoot = path.resolve('E:/workspace/app');

  it('classifies entries into conflicts, staged, changes, unversioned, and missing', () => {
    const model = new RepositoryModel(wcRoot, {
      platform: 'win32',
      initialStagedPaths: [path.join(wcRoot, 'src', 'Staged.ts')],
    });

    model.updateEntries([
      makeEntry('src/staged.ts', 'modified'),
      makeEntry('src/unstaged.ts', 'modified'),
      makeEntry('src/new.ts', 'added'),
      makeEntry('src/conflict.ts', 'conflicted'),
      makeEntry('src/tree-conflict.ts', 'normal', { treeConflicted: true }),
      makeEntry('src/untracked.ts', 'unversioned'),
      makeEntry('src/gone.ts', 'missing'),
      makeEntry('src/dir-props', 'normal', { propsStatus: 'modified' }),
    ]);

    const grouped = model.classifyEntries();
    expect(grouped.conflicts.map((e) => e.relativePath)).toEqual([
      'src/conflict.ts',
      'src/tree-conflict.ts',
    ]);
    expect(grouped.staged.map((e) => e.relativePath)).toEqual(['src/staged.ts']);
    expect(grouped.changes.map((e) => e.relativePath)).toEqual([
      'src/dir-props',
      'src/new.ts',
      'src/unstaged.ts',
    ]);
    expect(grouped.unversioned.map((e) => e.relativePath)).toEqual(['src/untracked.ts']);
    expect(grouped.missing.map((e) => e.relativePath)).toEqual(['src/gone.ts']);
    expect(model.getTotalVisibleCount()).toBe(8);
  });

  it('prunes staged entries that are no longer dirty or became conflicted', () => {
    const model = new RepositoryModel(wcRoot);
    const fileA = path.join(wcRoot, 'a.ts');
    const fileB = path.join(wcRoot, 'b.ts');

    model.updateEntries([makeEntry('a.ts', 'modified'), makeEntry('b.ts', 'modified')]);
    model.stagePaths([fileA, fileB]);
    expect(model.getStagedPaths()).toHaveLength(2);

    model.updateEntries([makeEntry('a.ts', 'conflicted')]);
    expect(model.getStagedPaths()).toEqual([]);
  });

  it('resolves commit targets according to staged state and smartCommit mode', () => {
    const model = new RepositoryModel(wcRoot);
    const fileA = path.join(wcRoot, 'a.ts');
    const fileB = path.join(wcRoot, 'b.ts');

    model.updateEntries([
      makeEntry('a.ts', 'modified'),
      makeEntry('b.ts', 'added'),
      makeEntry('u.ts', 'unversioned'),
    ]);

    expect(model.resolveCommitTargets('prompt')).toEqual({
      kind: 'needs-confirmation',
      paths: [fileA, fileB],
    });
    expect(model.resolveCommitTargets('all')).toEqual({
      kind: 'targets',
      paths: [fileA, fileB],
      source: 'all-changes',
    });
    expect(model.resolveCommitTargets('off')).toEqual({
      kind: 'nothing-to-commit',
      hasUnversionedOrMissing: true,
    });

    model.stagePaths([fileA]);
    expect(model.resolveCommitTargets('prompt')).toEqual({
      kind: 'targets',
      paths: [fileA],
      source: 'staged',
    });

    model.updateEntries([makeEntry('a.ts', 'modified'), makeEntry('c.ts', 'conflicted')]);
    expect(model.resolveCommitTargets('all')).toEqual({
      kind: 'blocked-conflicts',
      conflictCount: 1,
    });
  });

  it('filters only unversioned entries matching .svnignore and never hides tracked changes', () => {
    const model = new RepositoryModel(wcRoot, { platform: 'win32' });
    model.setIgnoreMatcher(new SvnIgnoreMatcher('.git/\n*.log\nsrc/tracked.ts\n', 'win32'));

    model.updateEntries([
      makeEntry('.git', 'unversioned'),
      makeEntry('build.log', 'unversioned'),
      makeEntry('keep.ts', 'unversioned'),
      makeEntry('src/tracked.ts', 'modified'),
    ]);

    const grouped = model.classifyEntries();
    expect(grouped.ignored.map((e) => e.relativePath)).toEqual(['.git', 'build.log']);
    expect(grouped.unversioned.map((e) => e.relativePath)).toEqual(['keep.ts']);
    expect(grouped.changes.map((e) => e.relativePath)).toEqual(['src/tracked.ts']);
    expect(model.getVisibleEntries().map((e) => e.relativePath)).toEqual([
      'src/tracked.ts',
      'keep.ts',
    ]);
    expect(model.getTotalVisibleCount()).toBe(2);
  });

  it('filters tracked build/cache items when applyToTracked is true and unblocks source commits', () => {
    const model = new RepositoryModel(wcRoot, { platform: 'win32' });
    model.setIgnoreMatcher(new SvnIgnoreMatcher('bin/\nobj/\n*.cache\n', 'win32'), true);

    model.updateEntries([
      makeEntry('src/Form1.cs', 'modified'),
      makeEntry('obj/Debug/App.dll', 'conflicted'),
      makeEntry('obj/Debug/App.cache', 'modified'),
      makeEntry('bin/Release/App.exe', 'added'),
      makeEntry('.git', 'unversioned'),
    ]);

    const grouped = model.classifyEntries();
    expect(grouped.changes.map((e) => e.relativePath)).toEqual(['src/Form1.cs']);
    expect(grouped.conflicts).toEqual([]);
    expect(grouped.ignored.map((e) => e.relativePath)).toEqual([
      'bin/Release/App.exe',
      'obj/Debug/App.cache',
      'obj/Debug/App.dll',
    ]);
    expect(grouped.unversioned.map((e) => e.relativePath)).toEqual(['.git']);
    expect(model.resolveCommitTargets('all')).toEqual({
      kind: 'targets',
      paths: [path.join(wcRoot, 'src', 'Form1.cs')],
      source: 'all-changes',
    });
  });

  it('merges targeted status updates incrementally without wiping unrelated entries', () => {
    const model = new RepositoryModel(wcRoot, { platform: 'win32' });
    model.updateEntries([
      makeEntry('a.cs', 'modified'),
      makeEntry('b.cs', 'unversioned'),
      makeEntry('c.cs', 'modified'),
    ]);
    model.stagePaths([path.join(wcRoot, 'a.cs')]);

    // Simulate `svn add b.cs` + targeted `svn status --xml b.cs`
    model.mergeTargetedEntries([path.join(wcRoot, 'b.cs')], [makeEntry('b.cs', 'added')]);
    model.stagePaths([path.join(wcRoot, 'b.cs')]);

    let grouped = model.classifyEntries();
    expect(grouped.staged.map((e) => e.relativePath)).toEqual(['a.cs', 'b.cs']);
    expect(grouped.changes.map((e) => e.relativePath)).toEqual(['c.cs']);
    expect(grouped.unversioned).toEqual([]);

    // Simulate `svn revert c.cs` -> empty targeted status removes `c.cs`
    model.mergeTargetedEntries([path.join(wcRoot, 'c.cs')], []);
    grouped = model.classifyEntries();
    expect(grouped.staged.map((e) => e.relativePath)).toEqual(['a.cs', 'b.cs']);
    expect(grouped.changes).toEqual([]);
  });
});

describe('Phase 3 pure helpers', () => {
  it('extracts incoming remote entries and server HEAD revision from status -u', () => {
    const summary = extractIncomingEntries([
      {
        targetPath: '.',
        againstRevision: 48,
        entries: [
          makeEntry('local-only.ts', 'modified'),
          makeEntry('remote-mod.ts', 'normal', {
            reposStatus: { itemStatus: 'modified', propsStatus: 'none' },
          }),
          makeEntry('remote-props.ts', 'normal', {
            reposStatus: { itemStatus: 'none', propsStatus: 'modified' },
          }),
          makeEntry('unchanged.ts', 'normal', {
            reposStatus: { itemStatus: 'none', propsStatus: 'none' },
          }),
        ],
      },
    ]);

    expect(summary.remoteHeadRevision).toBe(48);
    expect(summary.incomingCount).toBe(2);
    expect(summary.incomingEntries.map((e) => e.path)).toEqual([
      'remote-mod.ts',
      'remote-props.ts',
    ]);
  });

  it('merges svn:ignore property lines without overwriting or duplicating', () => {
    expect(mergeSvnPropertyIgnoreValue('*.tmp\r\nbin\r\n', ['bin', 'dist', '*.log'])).toEqual({
      nextValue: '*.tmp\nbin\ndist\n*.log\n',
      added: ['dist', '*.log'],
    });
    expect(mergeSvnPropertyIgnoreValue(undefined, ['temp.txt'])).toEqual({
      nextValue: 'temp.txt\n',
      added: ['temp.txt'],
    });
  });

  it('builds encoded branch and tag URLs and rejects invalid names', () => {
    expect(buildBranchOrTagUrl('https://svn.example.com/repo/', 'branch', 'feat/my feature')).toBe(
      'https://svn.example.com/repo/branches/feat/my%20feature',
    );
    expect(buildBranchOrTagUrl('https://svn.example.com/repo', 'tag', 'v1.0.0')).toBe(
      'https://svn.example.com/repo/tags/v1.0.0',
    );
    expect(() => buildBranchOrTagUrl('https://svn.example.com/repo', 'branch', '  ')).toThrow();
  });

  it('parses merge revision ranges and search revision queries', () => {
    expect(parseRevisionRangeInput('')).toEqual([]);
    expect(parseRevisionRangeInput('r120')).toEqual(['-c', '120']);
    expect(parseRevisionRangeInput('120, r125')).toEqual(['-c', '120,125']);
    expect(parseRevisionRangeInput('115-120')).toEqual(['-c', '115-120']);
    expect(parseRevisionRangeInput('114:120')).toEqual(['-r', '114:120']);
    expect(() => parseRevisionRangeInput('abc')).toThrow();

    expect(parseSearchRevisionQuery('r42')).toBe(42);
    expect(parseSearchRevisionQuery('#108')).toBe(108);
    expect(parseSearchRevisionQuery('7')).toBe(7);
    expect(parseSearchRevisionQuery('fix login')).toBeNull();
  });
});

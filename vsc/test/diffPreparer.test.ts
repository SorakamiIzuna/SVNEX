import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCommitPrompt,
  buildPreparedDiff,
  classifyDiffPath,
  cleanGeneratedCommitMessage,
  selectDiffScope,
  splitUnifiedDiffByFile,
} from '../src/ai/diffPreparer';
import { type NormalizedSvnEntry, RepositoryModel } from '../src/scm/repositoryModel';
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

describe('DiffPreparer', () => {
  const wcRoot = path.resolve('E:/workspace/app');

  it('classifies lockfiles, build/minified outputs, binaries, and diffable source files', () => {
    expect(classifyDiffPath('package-lock.json')).toBe('lockfile');
    expect(classifyDiffPath('frontend/yarn.lock')).toBe('lockfile');
    expect(classifyDiffPath('pnpm-lock.yaml')).toBe('lockfile');
    expect(classifyDiffPath('Cargo.lock')).toBe('lockfile');

    expect(classifyDiffPath('public/app.min.js')).toBe('build-or-minified');
    expect(classifyDiffPath('styles/site.min.css')).toBe('build-or-minified');
    expect(classifyDiffPath('dist/bundle.js')).toBe('build-or-minified');
    expect(classifyDiffPath('bin/Release/App.cs')).toBe('build-or-minified');
    expect(classifyDiffPath('obj/Debug/Temp.txt')).toBe('build-or-minified');

    expect(classifyDiffPath('assets/logo.png')).toBe('binary');
    expect(classifyDiffPath('libs/core.dll')).toBe('binary');
    expect(classifyDiffPath('docs/manual.pdf')).toBe('binary');

    expect(classifyDiffPath('src/ai/aiService.ts')).toBe('diffable');
    expect(classifyDiffPath('Forms/FormMain.cs')).toBe('diffable');
    expect(classifyDiffPath('README.md')).toBe('diffable');
  });

  it('selects staged changes first and falls back to changes when nothing is staged', () => {
    const model = new RepositoryModel(wcRoot, { platform: 'win32' });
    model.updateEntries([
      makeEntry('src/a.ts', 'modified'),
      makeEntry('src/b.ts', 'modified'),
      makeEntry('notes.txt', 'unversioned'),
    ]);

    let selection = selectDiffScope(model.classifyEntries());
    expect(selection.scope).toBe('changes');
    expect(selection.entries.map((e) => e.relativePath)).toEqual(['src/a.ts', 'src/b.ts']);

    model.stagePaths([path.join(wcRoot, 'src', 'a.ts')]);
    selection = selectDiffScope(model.classifyEntries());
    expect(selection.scope).toBe('staged');
    expect(selection.entries.map((e) => e.relativePath)).toEqual(['src/a.ts']);
    expect(selection.otherSummary).toContain('1 unstaged change(s)');
    expect(selection.otherSummary).toContain('1 unversioned file(s)');
  });

  it('splits SVN unified diff output accurately and flags binary/minified diffs', () => {
    const rawDiff = [
      `Index: ${path.join(wcRoot, 'src', 'app.ts')}`,
      '===================================================================',
      '--- src/app.ts\t(revision 10)',
      '+++ src/app.ts\t(working copy)',
      '@@ -1,2 +1,3 @@',
      ' export const a = 1;',
      '+export const b = 2;',
      '+// Index: fake header inside hunk should not split',
      'Index: assets/logo.png',
      '===================================================================',
      'Cannot display: file marked as a binary type.',
      'svn:mime-type = application/octet-stream',
      'Index: web/vendor.js',
      '===================================================================',
      '--- web/vendor.js\t(revision 10)',
      '+++ web/vendor.js\t(working copy)',
      '@@ -1 +1 @@',
      `+${'x'.repeat(1300)}`,
    ].join('\n');

    const parsed = splitUnifiedDiffByFile(rawDiff, wcRoot);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({
      relativePath: 'src/app.ts',
      skippedReason: undefined,
    });
    expect(parsed[0]!.content).toContain('+export const b = 2;');
    expect(parsed[0]!.content).toContain('Index: fake header');

    expect(parsed[1]).toMatchObject({
      relativePath: 'assets/logo.png',
      skippedReason: 'binary',
      content: '',
    });

    expect(parsed[2]).toMatchObject({
      relativePath: 'web/vendor.js',
      skippedReason: 'minified',
      content: '',
    });
  });

  it('keeps full svn status context while skipping filtered files and truncating large diffs fairly', () => {
    const model = new RepositoryModel(wcRoot, { platform: 'win32' });
    model.updateEntries([
      makeEntry('src/huge.ts', 'modified'),
      makeEntry('src/small.ts', 'modified'),
      makeEntry('package-lock.json', 'modified'),
      makeEntry('assets/banner.png', 'added'),
      makeEntry('dist/app.min.js', 'modified'),
      makeEntry('src/old.ts', 'deleted'),
    ]);

    const entries: NormalizedSvnEntry[] = model.classifyEntries().changes;
    const hugeLines = Array.from({ length: 120 }, (_, i) => `+const line${i} = ${i};`).join('\n');
    const parsedDiffs = [
      {
        relativePath: 'src/huge.ts',
        content: `--- src/huge.ts\n+++ src/huge.ts\n@@ -1 +1,120 @@\n${hugeLines}`,
      },
      {
        relativePath: 'src/small.ts',
        content: `--- src/small.ts\n+++ src/small.ts\n@@ -1 +1,2 @@\n+export const ok = true;`,
      },
    ];

    const prepared = buildPreparedDiff({
      scope: 'changes',
      entries,
      parsedDiffs,
      maxDiffChars: 2_600,
      maxLinesPerFile: 40,
    });

    expect(prepared.stats).toMatchObject({
      scope: 'changes',
      totalFiles: 6,
      diffedFiles: 2,
      skippedBinary: 1,
      skippedLockfile: 1,
      skippedBuildOrMinified: 1,
      skippedDeleted: 1,
      truncatedFiles: 1,
    });

    expect(prepared.statusSummary).toContain('M package-lock.json [lockfile skipped]');
    expect(prepared.statusSummary).toContain('A assets/banner.png [binary skipped]');
    expect(prepared.statusSummary).toContain('M dist/app.min.js [build/minified skipped]');
    expect(prepared.statusSummary).toContain('D src/old.ts [deleted - content omitted]');
    expect(prepared.statusSummary).toContain('M src/huge.ts [diff truncated]');
    expect(prepared.diffText).toContain('### src/small.ts');
    expect(prepared.diffText).toContain('+export const ok = true;');
    expect(prepared.diffText).toContain('... [truncated');
  });

  it('builds prompts for Vietnamese/English and Conventional/Summary modes and cleans fences', () => {
    const model = new RepositoryModel(wcRoot);
    model.updateEntries([makeEntry('src/auth.ts', 'modified')]);
    const prepared = buildPreparedDiff({
      scope: 'staged',
      entries: model.classifyEntries().changes,
      parsedDiffs: [
        {
          relativePath: 'src/auth.ts',
          content: '@@ -1 +1 @@\n+validateToken();',
        },
      ],
    });

    const viConventional = buildCommitPrompt(
      prepared,
      {
        commitLanguage: 'vietnamese',
        commitFormat: 'conventional',
        customInstructions: 'Always mention ticket ID if present.',
      },
      'branches/feat-auth',
    );
    expect(viConventional.systemInstruction).toContain('Conventional Commits format');
    expect(viConventional.systemInstruction).toContain('Tiếng Việt');
    expect(viConventional.systemInstruction).toContain('Always mention ticket ID if present.');
    expect(viConventional.userPrompt).toContain('Branch/Path: branches/feat-auth');

    const enSummary = buildCommitPrompt(prepared, {
      commitLanguage: 'english',
      commitFormat: 'summary',
      customInstructions: '',
    });
    expect(enSummary.systemInstruction).toContain('without Conventional Commit type prefixes');

    expect(
      cleanGeneratedCommitMessage('```\n"feat(auth): validate token\n\n\n- Check expiry"\n```'),
    ).toBe('feat(auth): validate token\n\n- Check expiry');
    expect(cleanGeneratedCommitMessage('```text\nfeat: add button\n```')).toBe('feat: add button');
    expect(cleanGeneratedCommitMessage('"fix: handle null"')).toBe('fix: handle null');
  });
});

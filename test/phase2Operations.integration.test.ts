import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPreparedDiff, selectDiffScope, splitUnifiedDiffByFile } from '../src/ai/diffPreparer';
import { RepositoryModel } from '../src/scm/repositoryModel';
import { parseSvnStatusXml } from '../src/svn/svnParser';
import { createTempSvnSandbox, type TempSvnSandbox } from './helpers/svnTestHarness';

const sandboxes: TempSvnSandbox[] = [];

afterEach(async () => {
  while (sandboxes.length > 0) {
    const sb = sandboxes.pop();
    if (sb) {
      await sb.cleanup();
    }
  }
});

describe('Phase 2 SVN diff & prompt preparation integration', () => {
  it('prepares real svn diff across modified, added, deleted, binary, and lockfile changes', async () => {
    const sb = await createTempSvnSandbox();
    sandboxes.push(sb);

    const modFile = path.join(sb.wcDir, 'service.ts');
    const delFile = path.join(sb.wcDir, 'legacy.ts');
    const lockFile = path.join(sb.wcDir, 'package-lock.json');
    await fs.writeFile(modFile, 'export function greet() {\n  return "hi";\n}\n', 'utf8');
    await fs.writeFile(delFile, 'export const deprecated = true;\n', 'utf8');
    await fs.writeFile(lockFile, '{"lockfileVersion": 3}\n', 'utf8');

    await sb.runner.run(['add', modFile, delFile, lockFile], { cwd: sb.wcDir, mode: 'write' });
    await sb.runner.commit({
      cwd: sb.wcDir,
      message: 'chore: seed initial files',
      targets: [modFile, delFile, lockFile],
    });

    // Apply mixed changes: modified source, added source, deleted source, lockfile edit, binary png.
    await fs.writeFile(
      modFile,
      'export function greet(name: string) {\n  return `Hello ${name}`;\n}\n',
      'utf8',
    );
    const addedFile = path.join(sb.wcDir, 'helper.ts');
    await fs.writeFile(addedFile, 'export const trim = (s: string) => s.trim();\n', 'utf8');
    await sb.runner.run(['add', addedFile], { cwd: sb.wcDir, mode: 'write' });
    await sb.runner.run(['delete', delFile], { cwd: sb.wcDir, mode: 'write' });
    await fs.writeFile(lockFile, '{"lockfileVersion": 3, "updated": true}\n', 'utf8');

    const pngFile = path.join(sb.wcDir, 'icon.png');
    await fs.writeFile(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await sb.runner.run(['add', pngFile], { cwd: sb.wcDir, mode: 'write' });

    const statusRes = await sb.runner.run(['status', '--xml'], { cwd: sb.wcDir, mode: 'read' });
    const parsedEntries = parseSvnStatusXml(statusRes.stdout).flatMap((g) => g.entries);

    const model = new RepositoryModel(sb.wcDir);
    model.updateEntries(parsedEntries);

    const selection = selectDiffScope(model.classifyEntries());
    expect(selection.scope).toBe('changes');
    expect(selection.entries.map((e) => e.relativePath)).toEqual([
      'helper.ts',
      'icon.png',
      'legacy.ts',
      'package-lock.json',
      'service.ts',
    ]);

    const diffRes = await sb.runner.runWithTargets(
      ['diff', '--no-diff-deleted'],
      [addedFile, modFile],
      { cwd: sb.wcDir, mode: 'read' },
    );
    const parsedDiffs = splitUnifiedDiffByFile(diffRes.stdout, sb.wcDir);
    const prepared = buildPreparedDiff({
      scope: selection.scope,
      entries: selection.entries,
      parsedDiffs,
    });

    expect(prepared.stats).toMatchObject({
      totalFiles: 5,
      diffedFiles: 2,
      skippedBinary: 1,
      skippedLockfile: 1,
      skippedDeleted: 1,
    });
    expect(prepared.statusSummary).toContain('A helper.ts');
    expect(prepared.statusSummary).toContain('A icon.png [binary skipped]');
    expect(prepared.statusSummary).toContain('D legacy.ts [deleted - content omitted]');
    expect(prepared.statusSummary).toContain('M package-lock.json [lockfile skipped]');
    expect(prepared.statusSummary).toContain('M service.ts');
    expect(prepared.diffText).toContain('### service.ts');
    expect(prepared.diffText).toContain('return `Hello ${name}`;');
    expect(prepared.diffText).toContain('### helper.ts');
    expect(prepared.diffText).toContain('+export const trim');
  });
});

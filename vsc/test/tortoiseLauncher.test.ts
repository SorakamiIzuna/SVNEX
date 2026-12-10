import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTortoiseLaunchSpec } from '../src/svn/tortoiseLauncher';

describe('buildTortoiseLaunchSpec', () => {
  it('builds /command:commit with /path and UTF-8 /logmsgfile', () => {
    const tempDir = path.resolve('E:/temp');
    const fileA = path.resolve('E:/repo/src/index.ts');
    const fileB = path.resolve('E:/repo/src/app.ts');

    const spec = buildTortoiseLaunchSpec(
      {
        command: 'commit',
        targets: [fileA, fileB],
        commitMessage: 'feat: thêm nút mở nhanh TortoiseSVN',
      },
      tempDir,
      'test-id',
    );

    expect(spec.args).toEqual([
      '/command:commit',
      `/path:"${fileA}*${fileB}"`,
      `/logmsgfile:"${path.join(tempDir, 'svnex-tortoise-msg-test-id.txt')}"`,
    ]);
    expect(spec.tempFiles).toEqual([
      {
        path: path.join(tempDir, 'svnex-tortoise-msg-test-id.txt'),
        content: 'feat: thêm nút mở nhanh TortoiseSVN',
        encoding: 'utf8',
      },
    ]);
  });

  it('switches to UTF-16LE /pathfile when joined paths exceed 4000 characters', () => {
    const tempDir = path.resolve('E:/temp');
    const manyTargets = Array.from({ length: 120 }, (_, idx) =>
      path.resolve(`E:/repo/very/deep/nested/folder/structure/module-${idx}/component-${idx}.ts`),
    );

    const spec = buildTortoiseLaunchSpec(
      {
        command: 'log',
        targets: manyTargets,
        commitMessage: 'ignored for non-commit commands',
      },
      tempDir,
      'long-id',
    );

    const expectedPathFile = path.join(tempDir, 'svnex-tortoise-paths-long-id.txt');
    expect(spec.args).toEqual(['/command:log', `/pathfile:"${expectedPathFile}"`]);
    expect(spec.tempFiles).toEqual([
      {
        path: expectedPathFile,
        content: manyTargets.join('\r\n'),
        encoding: 'utf16le',
      },
    ]);
  });
});

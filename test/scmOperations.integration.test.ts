import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseSvnStatusXml } from '../src/svn/svnParser';
import { createTempSvnSandbox, type TempSvnSandbox } from './helpers/svnTestHarness';

const sandboxes: TempSvnSandbox[] = [];
const extraDirs: string[] = [];

afterEach(async () => {
  while (sandboxes.length > 0) {
    const sb = sandboxes.pop();
    if (sb) {
      await sb.cleanup();
    }
  }
  while (extraDirs.length > 0) {
    const dir = extraDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase 1 SVN operations integration', () => {
  it('supports cat -r BASE for diff, revert on modified/missing files, delete, and cleanup', async () => {
    const sb = await createTempSvnSandbox();
    sandboxes.push(sb);

    const targetFile = path.join(sb.wcDir, 'app.ts');
    await fs.writeFile(targetFile, 'export const version = 1;\n', 'utf8');
    await sb.runner.run(['add', targetFile], { cwd: sb.wcDir, mode: 'write' });
    await sb.runner.commit({
      cwd: sb.wcDir,
      message: 'feat: initial app.ts',
      targets: [targetFile],
    });

    await fs.writeFile(targetFile, 'export const version = 2;\n', 'utf8');

    const baseCat = await sb.runner.run(['cat', '-r', 'BASE', targetFile], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    expect(baseCat.stdout).toBe('export const version = 1;\n');

    await sb.runner.run(['revert', targetFile], { cwd: sb.wcDir, mode: 'write' });
    expect(await fs.readFile(targetFile, 'utf8')).toBe('export const version = 1;\n');

    // Delete on disk -> missing ('!') -> revert restores it.
    await fs.unlink(targetFile);
    const missingStatus = await sb.runner.run(['status', '--xml'], { cwd: sb.wcDir, mode: 'read' });
    expect(parseSvnStatusXml(missingStatus.stdout)[0]?.entries[0]?.itemStatus).toBe('missing');

    await sb.runner.run(['revert', targetFile], { cwd: sb.wcDir, mode: 'write' });
    expect(await fs.readFile(targetFile, 'utf8')).toBe('export const version = 1;\n');

    // Mark deleted via `svn delete` and commit.
    await sb.runner.run(['delete', targetFile], { cwd: sb.wcDir, mode: 'write' });
    const deletedStatus = await sb.runner.run(['status', '--xml'], { cwd: sb.wcDir, mode: 'read' });
    expect(parseSvnStatusXml(deletedStatus.stdout)[0]?.entries[0]?.itemStatus).toBe('deleted');

    await sb.runner.commit({
      cwd: sb.wcDir,
      message: 'chore: remove app.ts',
      targets: [targetFile],
    });
    await sb.runner.run(['cleanup', sb.wcDir], { cwd: sb.wcDir, mode: 'write' });
  });

  it('updates from remote revisions and reports conflicts cleanly on overlapping edits', async () => {
    const sb = await createTempSvnSandbox();
    sandboxes.push(sb);

    const wc2 = path.join(sb.baseDir, 'wc2');
    extraDirs.push(wc2);
    await sb.runner.run(['checkout', `${sb.repoUrl}/trunk`, wc2], {
      cwd: sb.baseDir,
      mode: 'write',
    });

    const fileInWc1 = path.join(sb.wcDir, 'shared.txt');
    await fs.writeFile(fileInWc1, 'line 1\n', 'utf8');
    await sb.runner.run(['add', fileInWc1], { cwd: sb.wcDir, mode: 'write' });
    await sb.runner.commit({ cwd: sb.wcDir, message: 'add shared.txt', targets: [fileInWc1] });

    await sb.runner.run(['update', wc2], { cwd: wc2, mode: 'write' });
    const fileInWc2 = path.join(wc2, 'shared.txt');
    await fs.writeFile(fileInWc2, 'line 1 from wc2\n', 'utf8');
    await sb.runner.commit({ cwd: wc2, message: 'edit from wc2', targets: [fileInWc2] });

    // Local conflicting edit in wc1, then update with postpone so conflict state appears.
    await fs.writeFile(fileInWc1, 'line 1 from wc1\n', 'utf8');
    await sb.runner.run(['update', '--accept', 'postpone', sb.wcDir], {
      cwd: sb.wcDir,
      mode: 'write',
    });

    const conflictStatus = await sb.runner.run(['status', '--xml'], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    const entries = parseSvnStatusXml(conflictStatus.stdout)[0]?.entries ?? [];
    expect(entries.some((e) => e.path === 'shared.txt' && e.itemStatus === 'conflicted')).toBe(
      true,
    );
  });
});

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBranchOrTagUrl,
  extractIncomingEntries,
  mergeSvnPropertyIgnoreValue,
} from '../src/scm/repositoryModel';
import {
  parseSingleSvnInfoXml,
  parseSvnBlameXml,
  parseSvnConflictInfoXml,
  parseSvnListXml,
  parseSvnLogXml,
  parseSvnPropertiesXml,
  parseSvnStatusXml,
} from '../src/svn/svnParser';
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

describe('Phase 3 SVN operations integration', () => {
  it('detects incoming remote changes via svn status -u --xml and parses conflict artifacts + resolve mine/theirs', async () => {
    const sb = await createTempSvnSandbox();
    sandboxes.push(sb);

    const wc2 = path.join(sb.baseDir, 'wc2');
    extraDirs.push(wc2);
    await sb.runner.run(['checkout', `${sb.repoUrl}/trunk`, wc2], {
      cwd: sb.baseDir,
      mode: 'write',
    });

    const f1 = path.join(sb.wcDir, 'note.txt');
    await fs.writeFile(f1, 'base line\n', 'utf8');
    await sb.runner.run(['add', f1], { cwd: sb.wcDir, mode: 'write' });
    await sb.runner.commit({ cwd: sb.wcDir, message: 'add note.txt', targets: [f1] });

    await sb.runner.run(['update', wc2], { cwd: wc2, mode: 'write' });
    const f2 = path.join(wc2, 'note.txt');
    await fs.writeFile(f2, 'server edit\n', 'utf8');
    await sb.runner.commit({ cwd: wc2, message: 'server edit', targets: [f2] });

    // Before updating wc1, `svn status -u --xml` should detect incoming modification.
    const remoteStatus = await sb.runner.run(['status', '-u', '--xml', sb.wcDir], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    const incoming = extractIncomingEntries(parseSvnStatusXml(remoteStatus.stdout));
    expect(incoming.incomingCount).toBe(1);
    expect(incoming.remoteHeadRevision).toBeGreaterThanOrEqual(3);
    expect(incoming.incomingEntries[0]?.reposStatus?.itemStatus).toBe('modified');

    // Create a local conflicting edit and update with postpone.
    await fs.writeFile(f1, 'local edit\n', 'utf8');
    await sb.runner.run(['update', '--accept', 'postpone', sb.wcDir], {
      cwd: sb.wcDir,
      mode: 'write',
    });

    const conflictInfo = await sb.runner.run(['info', '--xml', f1], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    const parsedConflict = parseSvnConflictInfoXml(conflictInfo.stdout);
    expect(parsedConflict?.mineFile).toBeTruthy();

    // Verify conflict sidecar files exist on disk (.mine and .r<rev>) and resolve with mine-full.
    const dirFiles = await fs.readdir(sb.wcDir);
    expect(dirFiles.some((name) => name === 'note.txt.mine')).toBe(true);
    expect(dirFiles.filter((name) => /^note\.txt\.r\d+$/.test(name)).length).toBeGreaterThanOrEqual(
      2,
    );

    await sb.runner.run(['resolve', '--accept', 'mine-full', f1], {
      cwd: sb.wcDir,
      mode: 'write',
    });
    expect(await fs.readFile(f1, 'utf8')).toBe('local edit\n');

    const postStatus = await sb.runner.run(['status', '--xml', f1], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    const postEntries = parseSvnStatusXml(postStatus.stdout)[0]?.entries ?? [];
    expect(postEntries.some((e) => e.itemStatus === 'conflicted')).toBe(false);
  });

  it('creates branches/tags with svn copy --parents, lists them, switches, and merges', async () => {
    const sb = await createTempSvnSandbox();
    sandboxes.push(sb);

    const mainFile = path.join(sb.wcDir, 'main.txt');
    await fs.writeFile(mainFile, 'v1\n', 'utf8');
    await sb.runner.run(['add', mainFile], { cwd: sb.wcDir, mode: 'write' });
    await sb.runner.commit({ cwd: sb.wcDir, message: 'init main', targets: [mainFile] });

    const branchUrl = buildBranchOrTagUrl(sb.repoUrl, 'branch', 'feat-alpha');
    const tagUrl = buildBranchOrTagUrl(sb.repoUrl, 'tag', 'v1.0.0');

    await sb.runner.copy({
      cwd: sb.wcDir,
      source: `${sb.repoUrl}/trunk`,
      destUrl: branchUrl,
      message: 'create feat-alpha branch',
    });
    await sb.runner.copy({
      cwd: sb.wcDir,
      source: `${sb.repoUrl}/trunk`,
      destUrl: tagUrl,
      message: 'create v1.0.0 tag',
    });

    const branchList = await sb.runner.run(['list', '--xml', `${sb.repoUrl}/branches`], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    expect(parseSvnListXml(branchList.stdout).map((e) => e.name)).toContain('feat-alpha');

    // Switch to branch, add a new file, commit, switch back to trunk, dry-run & merge.
    await sb.runner.run(['switch', '--accept', 'postpone', branchUrl, sb.wcDir], {
      cwd: sb.wcDir,
      mode: 'write',
    });
    const infoAfterSwitch = parseSingleSvnInfoXml(
      (await sb.runner.run(['info', '--xml', sb.wcDir], { cwd: sb.wcDir, mode: 'read' })).stdout,
    );
    expect(infoAfterSwitch?.relativeUrl).toBe('^/branches/feat-alpha');

    const featureFile = path.join(sb.wcDir, 'feature.txt');
    await fs.writeFile(featureFile, 'hello branch\n', 'utf8');
    await sb.runner.run(['add', featureFile], { cwd: sb.wcDir, mode: 'write' });
    await sb.runner.commit({
      cwd: sb.wcDir,
      message: 'feat: add feature.txt on branch',
      targets: [featureFile],
    });

    await sb.runner.run(['switch', '--accept', 'postpone', `${sb.repoUrl}/trunk`, sb.wcDir], {
      cwd: sb.wcDir,
      mode: 'write',
    });

    const dryRun = await sb.runner.run(['merge', '--dry-run', branchUrl, sb.wcDir], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    expect(dryRun.stdout).toContain('feature.txt');

    await sb.runner.run(['merge', '--accept', 'postpone', branchUrl, sb.wcDir], {
      cwd: sb.wcDir,
      mode: 'write',
    });
    expect(await fs.readFile(path.join(sb.wcDir, 'feature.txt'), 'utf8')).toBe('hello branch\n');
  });

  it('adds patterns to svn:ignore property preserving existing ignores, runs blame --xml, and searches log', async () => {
    const sb = await createTempSvnSandbox();
    sandboxes.push(sb);

    // Seed initial svn:ignore property on wcDir
    await sb.runner.setPropertyFromFile({
      cwd: sb.wcDir,
      propName: 'svn:ignore',
      value: '*.tmp\n',
      targetPath: sb.wcDir,
    });

    // Read existing property via proplist --xml -v and append new pattern
    const propRes = await sb.runner.run(['proplist', '--xml', '-v', '--depth', 'empty', sb.wcDir], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    const props = parseSvnPropertiesXml(propRes.stdout);
    const merged = mergeSvnPropertyIgnoreValue(props['svn:ignore'], ['secret.env']);
    expect(merged.added).toEqual(['secret.env']);

    await sb.runner.setPropertyFromFile({
      cwd: sb.wcDir,
      propName: 'svn:ignore',
      value: merged.nextValue,
      targetPath: sb.wcDir,
    });

    await fs.writeFile(path.join(sb.wcDir, 'a.tmp'), 'tmp\n', 'utf8');
    await fs.writeFile(path.join(sb.wcDir, 'secret.env'), 'KEY=1\n', 'utf8');
    const st = parseSvnStatusXml(
      (await sb.runner.run(['status', '--xml', sb.wcDir], { cwd: sb.wcDir, mode: 'read' })).stdout,
    );
    const unversioned = st[0]?.entries.filter((e) => e.itemStatus === 'unversioned') ?? [];
    expect(unversioned).toEqual([]);

    // Test svn blame --xml with committed line and locally added uncommitted line
    const codeFile = path.join(sb.wcDir, 'blame.ts');
    await fs.writeFile(codeFile, 'const a = 1;\n', 'utf8');
    await sb.runner.run(['add', codeFile], { cwd: sb.wcDir, mode: 'write' });
    await sb.runner.commit({
      cwd: sb.wcDir,
      message: 'feat: searchable blame commit',
      targets: [codeFile],
    });

    await fs.writeFile(codeFile, 'const a = 1;\nconst b = 2;\n', 'utf8');
    const blameRes = await sb.runner.run(['blame', '--xml', codeFile], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    const blameLines = parseSvnBlameXml(blameRes.stdout);
    expect(blameLines).toHaveLength(2);
    expect(blameLines[0]?.revision).toBeGreaterThanOrEqual(2);
    expect(blameLines[1]?.revision).toBeUndefined();

    // Test svn log --xml --search (and empty <log> response when nothing matches)
    const searchRes = await sb.runner.run(
      ['log', '--xml', '-v', '-r', 'HEAD:1', '--search', '*searchable*', sb.wcDir],
      { cwd: sb.wcDir, mode: 'read' },
    );
    const found = parseSvnLogXml(searchRes.stdout);
    expect(found.some((entry) => entry.message === 'feat: searchable blame commit')).toBe(true);

    const emptySearchRes = await sb.runner.run(
      ['log', '--xml', '-v', '-r', 'HEAD:1', '--search', '*does-not-exist-xyz*', sb.wcDir],
      { cwd: sb.wcDir, mode: 'read' },
    );
    expect(parseSvnLogXml(emptySearchRes.stdout)).toEqual([]);
  });
});

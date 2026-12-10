import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SVN_IGNORE_FILENAME,
  SvnIgnoreMatcher,
  appendToSvnIgnoreFile,
  formatSvnIgnorePattern,
  loadSvnIgnoreMatcher,
} from '../src/scm/svnIgnore';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('SvnIgnoreMatcher', () => {
  it('matches directory, wildcard, anchored, and negation rules', () => {
    const matcher = new SvnIgnoreMatcher(
      [
        '# Ignore local tools and logs',
        '.git/',
        '.agents/',
        '.env',
        '*.log',
        '!important.log',
        '/root-only.txt',
        '03.PresentionTier/bin/',
        '**/*.tmp',
      ].join('\n'),
      'win32',
    );

    expect(matcher.isIgnored('.git')).toBe(true);
    expect(matcher.isIgnored('.git/HEAD')).toBe(true);
    expect(matcher.isIgnored('.AGENTS')).toBe(true);
    expect(matcher.isIgnored('.env')).toBe(true);
    expect(matcher.isIgnored('build.log')).toBe(true);
    expect(matcher.isIgnored('logs/debug.log')).toBe(true);
    expect(matcher.isIgnored('important.log')).toBe(false);
    expect(matcher.isIgnored('root-only.txt')).toBe(true);
    expect(matcher.isIgnored('sub/root-only.txt')).toBe(false);
    expect(matcher.isIgnored('03.PresentionTier/bin')).toBe(true);
    expect(matcher.isIgnored('03.PresentionTier/bin/Debug/app.exe')).toBe(true);
    expect(matcher.isIgnored('a/b/cache.tmp')).toBe(true);
    expect(matcher.isIgnored('src/Program.cs')).toBe(false);
  });

  it('matches SVN conflict backups and cache patterns without false positives on .resx or .cs', () => {
    const matcher = new SvnIgnoreMatcher(
      ['bin/', 'obj/', '*.cache', '*.r[0-9]*', '*.mine'].join('\n'),
      'win32',
    );

    expect(matcher.isIgnored('Output/BLL.BanHang.dll.r654')).toBe(true);
    expect(matcher.isIgnored('Output/BLL.BanHang.xml.mine')).toBe(true);
    expect(matcher.isIgnored('02.MiddleTier/DAL/obj/Debug/DesignTime.cache')).toBe(true);
    expect(matcher.isIgnored('02.MiddleTier/DAL/bin/Release/DAL.dll')).toBe(true);
    expect(matcher.isIgnored('03.PresentionTier/CtlBH_XepTuyenXeGH_v2.resx')).toBe(false);
    expect(matcher.isIgnored('02.MiddleTier/DAL/Report_2026.cs')).toBe(false);
  });

  it('respects case sensitivity on POSIX platforms', () => {
    const matcher = new SvnIgnoreMatcher('Build.log\n', 'linux');
    expect(matcher.isIgnored('Build.log')).toBe(true);
    expect(matcher.isIgnored('build.log')).toBe(false);
  });
});

describe('.svnignore file helpers', () => {
  it('formats file and directory patterns cleanly and appends without duplicates', async () => {
    const wcRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'svnex-ignore-'));
    tempDirs.push(wcRoot);

    const gitDir = path.join(wcRoot, '.git');
    const nestedDir = path.join(wcRoot, 'src', 'bin');
    const logFile = path.join(wcRoot, 'build.log');
    await fs.mkdir(gitDir, { recursive: true });
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.writeFile(logFile, 'log', 'utf8');

    expect(await formatSvnIgnorePattern(wcRoot, gitDir)).toBe('.git/');
    expect(await formatSvnIgnorePattern(wcRoot, nestedDir)).toBe('/src/bin/');
    expect(await formatSvnIgnorePattern(wcRoot, logFile)).toBe('build.log');

    const first = await appendToSvnIgnoreFile(wcRoot, ['.git/', 'build.log']);
    expect(first.added).toEqual(['.git/', 'build.log']);

    const second = await appendToSvnIgnoreFile(wcRoot, ['.git/', '.env']);
    expect(second.added).toEqual(['.env']);

    const content = await fs.readFile(path.join(wcRoot, SVN_IGNORE_FILENAME), 'utf8');
    expect(content).toContain('.git/');
    expect(content).toContain('build.log');
    expect(content).toContain('.env');

    const loaded = await loadSvnIgnoreMatcher(wcRoot);
    expect(loaded.isIgnored('.git')).toBe(true);
    expect(loaded.isIgnored('build.log')).toBe(true);
    expect(loaded.isIgnored('.env')).toBe(true);
  });
});

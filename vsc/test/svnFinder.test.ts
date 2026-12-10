import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SvnExecutableFinder, findWorkingCopyRoot } from '../src/svn/svnFinder';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('SvnExecutableFinder', () => {
  it('prefers valid custom executable path over PATH and standard directories', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'svnex-finder-'));
    tempDirs.push(tempDir);

    const fakeTortoise = path.join(tempDir, 'TortoiseProc.exe');
    await fs.writeFile(fakeTortoise, 'placeholder', 'utf8');

    const finder = new SvnExecutableFinder();
    const detected = await finder.findTortoiseProc({
      customTortoiseProcPath: fakeTortoise,
      platform: 'win32',
      env: {},
    });

    expect(detected).toEqual({
      path: path.resolve(fakeTortoise),
      version: null,
      source: 'custom',
    });
  });

  it('finds executable in PATH when custom path is invalid or missing', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'svnex-path-'));
    tempDirs.push(tempDir);

    const fakeSvn = path.join(tempDir, process.platform === 'win32' ? 'svn.exe' : 'svn');
    await fs.writeFile(fakeSvn, '', { mode: 0o755 });

    const finder = new SvnExecutableFinder();
    const detected = await finder.findSvn({
      customSvnPath: path.join(tempDir, 'does-not-exist.exe'),
      env: { PATH: tempDir },
    });

    expect(detected?.path).toBe(fakeSvn);
    expect(detected?.source).toBe('path');
  });

  it('returns null when no binary exists in custom path, PATH, or standard folders', async () => {
    const finder = new SvnExecutableFinder();
    const detected = await finder.findTortoiseProc({
      platform: 'linux',
      env: { PATH: '' },
    });
    expect(detected).toBeNull();
  });
});

describe('findWorkingCopyRoot', () => {
  it('locates enclosing .svn directory from nested subdirectories and files', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'svnex-wc-'));
    tempDirs.push(tempDir);

    const svnDir = path.join(tempDir, '.svn');
    const nestedDir = path.join(tempDir, 'src', 'nested');
    const nestedFile = path.join(nestedDir, 'index.ts');
    await fs.mkdir(svnDir, { recursive: true });
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.writeFile(nestedFile, 'export {};\n', 'utf8');

    expect(await findWorkingCopyRoot(nestedDir)).toBe(tempDir);
    expect(await findWorkingCopyRoot(nestedFile)).toBe(tempDir);
  });

  it('returns null outside any working copy', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'svnex-nowc-'));
    tempDirs.push(tempDir);

    expect(await findWorkingCopyRoot(tempDir)).toBeNull();
  });
});

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { SvnExecutableFinder } from '../../src/svn/svnFinder';
import { SvnRunner } from '../../src/svn/svnRunner';
import type { LoggerLike } from '../../src/svn/types';

const execFileAsync = promisify(execFile);

export interface TempSvnSandbox {
  baseDir: string;
  repoDir: string;
  repoUrl: string;
  wcDir: string;
  svnPath: string;
  svnadminPath: string;
  runner: SvnRunner;
  logs: string[];
  cleanup: () => Promise<void>;
}

async function resolveSvnBinaries(): Promise<{ svnPath: string; svnadminPath: string }> {
  const finder = new SvnExecutableFinder();
  const svnInfo = await finder.findSvn();
  if (!svnInfo) {
    throw new Error('SVN CLI (svn) is required to run integration tests.');
  }

  const svnDir = path.dirname(svnInfo.path);
  const svnadminName = process.platform === 'win32' ? 'svnadmin.exe' : 'svnadmin';
  const siblingSvnadmin = path.join(svnDir, svnadminName);

  let svnadminPath = siblingSvnadmin;
  try {
    await fs.access(siblingSvnadmin);
  } catch {
    svnadminPath = svnadminName;
  }

  return { svnPath: svnInfo.path, svnadminPath };
}

/**
 * Creates a self-contained local SVN repository (`svnadmin create`) and checked-out
 * working copy inside a temporary folder for realistic integration testing.
 */
export async function createTempSvnSandbox(): Promise<TempSvnSandbox> {
  const { svnPath, svnadminPath } = await resolveSvnBinaries();
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'svnex-test-'));
  const repoDir = path.join(baseDir, 'repo');
  const wcDir = path.join(baseDir, 'wc');
  const logs: string[] = [];

  const logger: LoggerLike = {
    appendLine: (line: string) => logs.push(line),
  };

  try {
    await execFileAsync(svnadminPath, ['create', repoDir], { windowsHide: true });

    const repoUrl = pathToFileURL(repoDir).href;
    const runner = new SvnRunner({
      getSvnPath: () => svnPath,
      logger,
      debugLogging: () => true,
    });

    await runner.run(['mkdir', `${repoUrl}/trunk`, '-m', 'chore: initialize trunk'], {
      cwd: baseDir,
      mode: 'write',
    });

    await runner.run(['checkout', `${repoUrl}/trunk`, wcDir], {
      cwd: baseDir,
      mode: 'write',
    });

    return {
      baseDir,
      repoDir,
      repoUrl,
      wcDir,
      svnPath,
      svnadminPath,
      runner,
      logs,
      cleanup: async () => {
        await fs.rm(baseDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await fs.rm(baseDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ExecutableInfo, ExecutableSource, SvnEnvironmentInfo } from './types';

const execFileAsync = promisify(execFile);

export interface SvnFinderOptions {
  customSvnPath?: string;
  customTortoiseProcPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  if (!filePath) {
    return false;
  }

  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      return false;
    }

    if (process.platform !== 'win32') {
      await fs.access(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function getStandardSvnCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    return [
      path.join(programFiles, 'TortoiseSVN', 'bin', 'svn.exe'),
      path.join(programFilesX86, 'TortoiseSVN', 'bin', 'svn.exe'),
      path.join(programFiles, 'SlikSvn', 'bin', 'svn.exe'),
      path.join(programFilesX86, 'SlikSvn', 'bin', 'svn.exe'),
      path.join(programFiles, 'VisualSVN Server', 'bin', 'svn.exe'),
    ];
  }

  if (platform === 'darwin') {
    return ['/opt/homebrew/bin/svn', '/usr/local/bin/svn', '/usr/bin/svn'];
  }

  return ['/usr/local/bin/svn', '/usr/bin/svn'];
}

function getStandardTortoiseProcCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string[] {
  if (platform !== 'win32') {
    return [];
  }

  const programFiles = env.ProgramFiles ?? 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  return [
    path.join(programFiles, 'TortoiseSVN', 'bin', 'TortoiseProc.exe'),
    path.join(programFilesX86, 'TortoiseSVN', 'bin', 'TortoiseProc.exe'),
  ];
}

function getPathEnv(env: NodeJS.ProcessEnv): string {
  if (env.PATH) {
    return env.PATH;
  }
  if (env.Path) {
    return env.Path;
  }
  const entry = Object.entries(env).find(([key]) => key.toLowerCase() === 'path');
  return entry?.[1] ?? '';
}

async function findInPath(
  binaryNames: string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const pathEnv = getPathEnv(env);
  if (!pathEnv) {
    return null;
  }

  const delimiter = platform === 'win32' ? ';' : ':';
  const directories = pathEnv
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  for (const dir of directories) {
    for (const name of binaryNames) {
      const candidate = path.join(dir, name);
      if (await isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

async function resolveExecutable(options: {
  customPath?: string;
  pathNames: string[];
  standardCandidates: string[];
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
}): Promise<{ path: string; source: ExecutableSource } | null> {
  const trimmedCustom = options.customPath?.trim();
  if (trimmedCustom && (await isExecutableFile(trimmedCustom))) {
    return { path: path.resolve(trimmedCustom), source: 'custom' };
  }

  const fromPath = await findInPath(options.pathNames, options.platform, options.env);
  if (fromPath) {
    return { path: fromPath, source: 'path' };
  }

  for (const candidate of options.standardCandidates) {
    if (await isExecutableFile(candidate)) {
      return { path: candidate, source: 'standard' };
    }
  }

  return null;
}

/**
 * Probes `svn --version --quiet` for the discovered SVN binary.
 */
export async function probeSvnVersion(svnPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(svnPath, ['--version', '--quiet'], {
      timeout: 5000,
      windowsHide: true,
    });
    const version = stdout.trim();
    return version || null;
  } catch {
    return null;
  }
}

/**
 * Discovers `svn` CLI and Windows `TortoiseProc.exe` binaries using custom config,
 * system PATH, and standard installation directories.
 */
export class SvnExecutableFinder {
  async findSvn(options: SvnFinderOptions = {}): Promise<ExecutableInfo | null> {
    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    const pathNames = platform === 'win32' ? ['svn.exe', 'svn'] : ['svn'];

    const resolved = await resolveExecutable({
      customPath: options.customSvnPath,
      pathNames,
      standardCandidates: getStandardSvnCandidates(platform, env),
      platform,
      env,
    });

    if (!resolved) {
      return null;
    }

    const version = await probeSvnVersion(resolved.path);
    return {
      path: resolved.path,
      version,
      source: resolved.source,
    };
  }

  async findTortoiseProc(options: SvnFinderOptions = {}): Promise<ExecutableInfo | null> {
    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;

    if (platform !== 'win32' && !options.customTortoiseProcPath?.trim()) {
      return null;
    }

    const resolved = await resolveExecutable({
      customPath: options.customTortoiseProcPath,
      pathNames: ['TortoiseProc.exe'],
      standardCandidates: getStandardTortoiseProcCandidates(platform, env),
      platform,
      env,
    });

    if (!resolved) {
      return null;
    }

    return {
      path: resolved.path,
      version: null,
      source: resolved.source,
    };
  }

  async detectEnvironment(options: SvnFinderOptions = {}): Promise<SvnEnvironmentInfo> {
    const [svn, tortoiseProc] = await Promise.all([
      this.findSvn(options),
      this.findTortoiseProc(options),
    ]);

    return { svn, tortoiseProc };
  }
}

/**
 * Walks upward from `startPath` to locate the nearest enclosing `.svn` working copy directory.
 * Returns `null` if `startPath` is not inside an SVN working copy.
 */
export async function findWorkingCopyRoot(startPath: string): Promise<string | null> {
  let current: string;
  try {
    const resolved = path.resolve(startPath);
    const stat = await fs.stat(resolved);
    current = stat.isFile() ? path.dirname(resolved) : resolved;
  } catch {
    return null;
  }

  // Note: SVN 1.7+ uses a single `.svn` at the working copy root; older formats nested `.svn`.
  // Walking up until the nearest `.svn` exists works reliably for modern WC-NG repositories.
  let highestOrNearest: string | null = null;
  while (current) {
    const svnDir = path.join(current, '.svn');
    try {
      const stat = await fs.stat(svnDir);
      if (stat.isDirectory()) {
        highestOrNearest = current;
      }
    } catch {
      // `.svn` not present at this level; keep checking parent directories.
    }

    const parent = path.dirname(current);
    if (!parent || parent === current) {
      break;
    }
    current = parent;
  }

  return highestOrNearest;
}

import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LoggerLike } from './types';
import { SvnCommandError } from './types';

export type TortoiseCommand =
  'commit' | 'update' | 'log' | 'repobrowser' | 'diff' | 'resolve' | 'merge' | 'revert';

export interface TortoiseLaunchOptions {
  command: TortoiseCommand;
  targets: string[];
  commitMessage?: string;
  cwd?: string;
}

export interface TortoiseLaunchSpec {
  args: string[];
  tempFiles: Array<{ path: string; content: string; encoding: 'utf8' | 'utf16le' }>;
}

const PATH_JOIN_CHAR_LIMIT = 4_000;

function quoteWinArg(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

/**
 * Builds TortoiseProc.exe CLI arguments and any temporary UTF-8 / UTF-16LE files needed
 * for long path lists or pre-filled commit messages.
 */
export function buildTortoiseLaunchSpec(
  options: TortoiseLaunchOptions,
  tempDir = os.tmpdir(),
  uniqueId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
): TortoiseLaunchSpec {
  const args: string[] = [`/command:${options.command}`];
  const tempFiles: TortoiseLaunchSpec['tempFiles'] = [];

  const targets = options.targets.map((target) => path.resolve(target)).filter(Boolean);
  if (targets.length > 0) {
    const joinedPaths = targets.join('*');
    if (joinedPaths.length <= PATH_JOIN_CHAR_LIMIT) {
      args.push(`/path:${quoteWinArg(joinedPaths)}`);
    } else {
      const pathFile = path.join(tempDir, `svnex-tortoise-paths-${uniqueId}.txt`);
      tempFiles.push({
        path: pathFile,
        content: targets.join('\r\n'),
        encoding: 'utf16le',
      });
      args.push(`/pathfile:${quoteWinArg(pathFile)}`);
    }
  }

  if (options.command === 'commit' && options.commitMessage && options.commitMessage.trim()) {
    const logMsgFile = path.join(tempDir, `svnex-tortoise-msg-${uniqueId}.txt`);
    tempFiles.push({
      path: logMsgFile,
      content: options.commitMessage,
      encoding: 'utf8',
    });
    args.push(`/logmsgfile:${quoteWinArg(logMsgFile)}`);
  }

  return { args, tempFiles };
}

/**
 * Launches TortoiseSVN GUI dialogs (`TortoiseProc.exe`) from VS Code / Antigravity
 * and cleans up temporary message/path files after the dialog exits.
 */
export class TortoiseLauncher {
  constructor(
    private readonly getTortoiseProcPath: () => Promise<string | null> | string | null,
    private readonly logger?: LoggerLike,
  ) {}

  async launch(options: TortoiseLaunchOptions): Promise<void> {
    if (process.platform !== 'win32') {
      throw new SvnCommandError('TortoiseSVN quick actions are only supported on Windows.', {
        code: 'COMMAND_FAILED',
      });
    }

    const tortoisePath = await this.getTortoiseProcPath();
    if (!tortoisePath) {
      throw new SvnCommandError(
        'TortoiseProc.exe was not found. Install TortoiseSVN or set svnex.tortoiseProcPath.',
        { code: 'SVN_NOT_FOUND' },
      );
    }

    const spec = buildTortoiseLaunchSpec(options);
    await Promise.all(
      spec.tempFiles.map((file) =>
        fs.writeFile(file.path, file.content, { encoding: file.encoding }),
      ),
    );

    const cwd = options.cwd ?? (options.targets[0] ? path.dirname(options.targets[0]) : undefined);
    this.logger?.appendLine(`[tortoise] ${tortoisePath} ${spec.args.join(' ')}`);

    await new Promise<void>((resolve, reject) => {
      const child = spawn(tortoisePath, spec.args, {
        cwd,
        shell: false,
        stdio: 'ignore',
        windowsHide: false,
        windowsVerbatimArguments: true,
      });

      let started = false;
      const cleanupTempFiles = () => {
        for (const file of spec.tempFiles) {
          void fs.unlink(file.path).catch(() => {});
        }
      };

      child.once('spawn', () => {
        started = true;
        resolve();
      });

      child.once('error', (err) => {
        cleanupTempFiles();
        if (!started) {
          reject(
            new SvnCommandError(`Failed to launch TortoiseSVN: ${err.message}`, {
              code: 'COMMAND_FAILED',
              cause: err,
            }),
          );
        }
      });

      child.once('exit', () => {
        cleanupTempFiles();
      });
    });
  }
}

import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  CancellationTokenLike,
  LoggerLike,
  SvnErrorCode,
  SvnRunOptions,
  SvnRunResult,
} from './types';
import { SvnCommandError } from './types';

export interface SvnRunnerConfig {
  getSvnPath: () => Promise<string | null> | string | null;
  defaultTimeoutMs?: number;
  logger?: LoggerLike;
  debugLogging?: () => boolean;
}

export interface SvnCommitOptions {
  cwd: string;
  message: string;
  targets?: string[];
  timeoutMs?: number;
  token?: CancellationTokenLike;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const TARGETS_FILE_THRESHOLD = 20;
const COMMAND_LINE_CHAR_THRESHOLD = 4_000;

/**
 * Serializes asynchronous operations sharing the same key so concurrent SVN write commands
 * never collide on `.svn/wc.db` SQLite locks.
 */
export class KeyedMutexQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });

    const chained = previous.then(() => current);
    this.tails.set(key, chained);

    await previous;
    try {
      return await task();
    } finally {
      releaseCurrent();
      if (this.tails.get(key) === chained) {
        this.tails.delete(key);
      }
    }
  }

  get activeQueueCount(): number {
    return this.tails.size;
  }
}

function classifySvnError(stderr: string): SvnErrorCode {
  if (/E155004|Working copy .* locked/i.test(stderr)) {
    return 'WC_LOCKED';
  }
  if (/E155007|is not a working copy/i.test(stderr)) {
    return 'NOT_WORKING_COPY';
  }
  if (
    /E170001|E215004|Authentication failed|authorization failed|Unable to connect.*credentials/i.test(
      stderr,
    )
  ) {
    return 'AUTH_REQUIRED';
  }
  return 'COMMAND_FAILED';
}

function formatCommandDisplay(args: string[]): string {
  const rendered = args.map((arg) => (/[\s"]/.test(arg) ? `"${arg}"` : arg));
  return `svn ${rendered.join(' ')}`;
}

/**
 * Escapes SVN peg-revision `@` characters in local filesystem paths by appending a trailing `@`.
 */
export function escapeSvnPegPath(targetPath: string): string {
  return targetPath.includes('@') && !targetPath.endsWith('@') ? `${targetPath}@` : targetPath;
}

/**
 * Executes SVN CLI commands safely with UTF-8 output, cancellation, timeout handling,
 * and serialized write queues to prevent `.svn/wc.db` lock collisions.
 */
export class SvnRunner {
  private readonly writeQueue = new KeyedMutexQueue();

  constructor(private readonly config: SvnRunnerConfig) {}

  async run(args: string[], options: SvnRunOptions): Promise<SvnRunResult> {
    const mode = options.mode ?? 'read';
    if (mode === 'write') {
      const queueKey = path.resolve(options.queueKey ?? options.cwd);
      return this.writeQueue.run(queueKey, () => this.execute(args, options));
    }
    return this.execute(args, options);
  }

  /**
   * Executes an SVN command targeting `targets`, automatically switching to a temporary
   * UTF-8 `--targets` file when the list is large so Windows command-line limits are never hit.
   */
  async runWithTargets(
    baseArgs: string[],
    targets: string[],
    options: SvnRunOptions,
  ): Promise<SvnRunResult> {
    const cleanTargets = targets.filter(Boolean).map(escapeSvnPegPath);
    if (cleanTargets.length === 0) {
      return this.run(baseArgs, options);
    }

    const joinedLength = cleanTargets.reduce((sum, item) => sum + item.length + 3, 0);
    if (
      cleanTargets.length <= TARGETS_FILE_THRESHOLD &&
      joinedLength <= COMMAND_LINE_CHAR_THRESHOLD
    ) {
      return this.run([...baseArgs, ...cleanTargets], options);
    }

    const uniqueSuffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const targetsFile = path.join(os.tmpdir(), `svnex-targets-${uniqueSuffix}.txt`);
    try {
      await fs.writeFile(targetsFile, cleanTargets.join('\n'), { encoding: 'utf8' });
      return await this.run([...baseArgs, '--targets', targetsFile], options);
    } finally {
      await fs.unlink(targetsFile).catch(() => {});
    }
  }

  /**
   * Commits local modifications using a temporary UTF-8 message file (`-F ... --encoding UTF-8`)
   * so multiline messages, quotes, and non-ASCII characters work reliably across Windows codepages.
   */
  async commit(options: SvnCommitOptions): Promise<SvnRunResult> {
    const uniqueSuffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const messageFile = path.join(os.tmpdir(), `svnex-commit-msg-${uniqueSuffix}.txt`);

    try {
      await fs.writeFile(messageFile, options.message, { encoding: 'utf8' });
      const targets = options.targets?.filter(Boolean) ?? [];
      return await this.runWithTargets(
        ['commit', '-F', messageFile, '--encoding', 'UTF-8'],
        targets,
        {
          cwd: options.cwd,
          mode: 'write',
          timeoutMs: options.timeoutMs,
          token: options.token,
        },
      );
    } finally {
      await fs.unlink(messageFile).catch(() => {
        // Best-effort cleanup of temp file.
      });
    }
  }

  get activeWriteQueues(): number {
    return this.writeQueue.activeQueueCount;
  }

  private async execute(args: string[], options: SvnRunOptions): Promise<SvnRunResult> {
    if (options.token?.isCancellationRequested) {
      throw new SvnCommandError('SVN command cancelled before execution.', {
        code: 'CANCELLED',
        command: formatCommandDisplay(args),
      });
    }

    const svnPath = await this.config.getSvnPath();
    if (!svnPath) {
      throw new SvnCommandError(
        'SVN CLI executable (svn) was not found. Install SVN command-line tools or configure svnex.svnPath.',
        {
          code: 'SVN_NOT_FOUND',
          command: formatCommandDisplay(args),
        },
      );
    }

    const finalArgs = [...args];
    if (options.nonInteractive !== false && !finalArgs.includes('--non-interactive')) {
      finalArgs.push('--non-interactive');
    }

    const commandDisplay = formatCommandDisplay(finalArgs);
    const timeoutMs = options.timeoutMs ?? this.config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    const startTime = Date.now();

    return new Promise<SvnRunResult>((resolve, reject) => {
      const child = spawn(svnPath, finalArgs, {
        cwd: options.cwd,
        shell: false,
        windowsHide: true,
        env: {
          ...process.env,
          LC_ALL: 'C.UTF-8',
          LANG: 'C.UTF-8',
          ...options.env,
        },
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let cancelReason: 'CANCELLED' | 'TIMEOUT' | null = null;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let cancelSubscription: { dispose(): void } | undefined;

      const cleanup = () => {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
        cancelSubscription?.dispose();
      };

      const terminateChild = (reason: 'CANCELLED' | 'TIMEOUT') => {
        if (settled || cancelReason !== null) {
          return;
        }
        cancelReason = reason;
        child.kill();
      };

      if (timeoutMs > 0) {
        timeoutHandle = setTimeout(() => terminateChild('TIMEOUT'), timeoutMs);
      }

      if (options.token) {
        cancelSubscription = options.token.onCancellationRequested(() => {
          terminateChild('CANCELLED');
        });
      }

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutChunks.push(chunk);
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });

      if (options.input !== undefined) {
        child.stdin.write(options.input, 'utf8');
      }
      child.stdin.end();

      child.on('error', (err) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        this.logResult(commandDisplay, null, Date.now() - startTime, '', err.message);
        reject(
          new SvnCommandError(`Failed to spawn SVN process: ${err.message}`, {
            code: 'COMMAND_FAILED',
            command: commandDisplay,
            cause: err,
          }),
        );
      });

      child.on('close', (exitCode) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();

        const durationMs = Date.now() - startTime;
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');

        this.logResult(commandDisplay, exitCode, durationMs, stdout, stderr);

        if (cancelReason === 'CANCELLED') {
          reject(
            new SvnCommandError(`SVN command cancelled: ${commandDisplay}`, {
              code: 'CANCELLED',
              exitCode,
              stdout,
              stderr,
              command: commandDisplay,
            }),
          );
          return;
        }

        if (cancelReason === 'TIMEOUT') {
          reject(
            new SvnCommandError(`SVN command timed out after ${timeoutMs}ms: ${commandDisplay}`, {
              code: 'TIMEOUT',
              exitCode,
              stdout,
              stderr,
              command: commandDisplay,
            }),
          );
          return;
        }

        const code = exitCode ?? -1;
        if (code !== 0) {
          const errorCode = classifySvnError(stderr);
          const summary = stderr.trim() || `SVN exited with code ${code}`;
          reject(
            new SvnCommandError(summary, {
              code: errorCode,
              exitCode: code,
              stdout,
              stderr,
              command: commandDisplay,
            }),
          );
          return;
        }

        resolve({
          exitCode: code,
          stdout,
          stderr,
          command: commandDisplay,
          durationMs,
        });
      });
    });
  }

  private logResult(
    command: string,
    exitCode: number | null,
    durationMs: number,
    stdout: string,
    stderr: string,
  ): void {
    const logger = this.config.logger;
    if (!logger) {
      return;
    }

    const codeText = exitCode === null ? 'error' : String(exitCode);
    logger.appendLine(`[svn] ${command} -> exit ${codeText} (${durationMs}ms)`);

    const isDebug = this.config.debugLogging?.() ?? false;
    if (isDebug && stdout.trim()) {
      logger.appendLine(`[svn stdout] ${stdout.trimEnd()}`);
    }
    if ((isDebug || (exitCode !== null && exitCode !== 0)) && stderr.trim()) {
      logger.appendLine(`[svn stderr] ${stderr.trimEnd()}`);
    }
  }
}

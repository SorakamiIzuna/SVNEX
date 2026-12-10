import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  CancellationTokenLike,
  LoggerLike,
  SvnAuthChallenge,
  SvnBufferResult,
  SvnCredentials,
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
  onAuthRequired?: (challenge: SvnAuthChallenge) => Promise<SvnCredentials | null>;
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

/**
 * Extracts the SVN authentication realm label from stderr if reported by Subversion.
 */
export function extractSvnAuthRealm(stderr: string): string | undefined {
  const match = stderr.match(/Authentication realm:\s*(.+)/i);
  const realm = match?.[1]?.trim();
  return realm || undefined;
}

function classifySvnError(stderr: string): SvnErrorCode {
  if (/E155004|Working copy .* locked/i.test(stderr)) {
    return 'WC_LOCKED';
  }
  if (/E155007|is not a working copy/i.test(stderr)) {
    return 'NOT_WORKING_COPY';
  }
  if (/E230001|Server SSL certificate verification failed/i.test(stderr)) {
    return 'SSL_UNTRUSTED';
  }
  if (
    /E170001|E215004|Authentication failed|authorization failed|Authentication realm|No more credentials|Could not authenticate|Unable to connect.*credentials/i.test(
      stderr,
    )
  ) {
    return 'AUTH_REQUIRED';
  }
  return 'COMMAND_FAILED';
}

function formatCommandDisplay(args: string[]): string {
  const sanitized: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    sanitized.push(arg);
    if (arg === '--password' && i + 1 < args.length) {
      sanitized.push('******');
      i += 1;
    }
  }
  const rendered = sanitized.map((arg) => (/[\s"]/.test(arg) ? `"${arg}"` : arg));
  return `svn ${rendered.join(' ')}`;
}

/**
 * Escapes SVN peg-revision `@` characters in local filesystem paths by appending a trailing `@`.
 */
export function escapeSvnPegPath(targetPath: string): string {
  return targetPath.includes('@') && !targetPath.endsWith('@') ? `${targetPath}@` : targetPath;
}

function stripLeadingBomChar(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Decodes file content bytes from `svn cat` using BOM detection (UTF-8 BOM, UTF-16 LE/BE),
 * BOM-less UTF-16 null-byte heuristics, strict UTF-8, and Windows-1252 fallback.
 */
export function decodeSvnTextBuffer(buffer: Buffer): string {
  if (buffer.length === 0) {
    return '';
  }

  // UTF-8 BOM (EF BB BF)
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8');
  }

  // UTF-16 LE BOM (FF FE)
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    const body = buffer.subarray(2);
    const evenLen = body.length - (body.length % 2);
    return stripLeadingBomChar(body.subarray(0, evenLen).toString('utf16le'));
  }

  // UTF-16 BE BOM (FE FF)
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const body = buffer.subarray(2);
    const evenLen = body.length - (body.length % 2);
    const swapped = Buffer.from(body.subarray(0, evenLen));
    swapped.swap16();
    return stripLeadingBomChar(swapped.toString('utf16le'));
  }

  // Heuristic for BOM-less UTF-16 files
  const sampleLen = Math.min(buffer.length, 1024);
  const sample = buffer.subarray(0, sampleLen);
  if (sample.includes(0) && buffer.length >= 2) {
    const pairs = Math.floor(sample.length / 2);
    let evenZeros = 0;
    let oddZeros = 0;
    for (let i = 0; i < pairs * 2; i += 2) {
      if (sample[i] === 0) evenZeros += 1;
      if (sample[i + 1] === 0) oddZeros += 1;
    }
    if (pairs > 0 && oddZeros >= pairs * 0.35 && evenZeros < pairs * 0.1) {
      const evenLen = buffer.length - (buffer.length % 2);
      return stripLeadingBomChar(buffer.subarray(0, evenLen).toString('utf16le'));
    }
    if (pairs > 0 && evenZeros >= pairs * 0.35 && oddZeros < pairs * 0.1) {
      const evenLen = buffer.length - (buffer.length % 2);
      const swapped = Buffer.from(buffer.subarray(0, evenLen));
      swapped.swap16();
      return stripLeadingBomChar(swapped.toString('utf16le'));
    }
  }

  try {
    return stripLeadingBomChar(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  } catch {
    try {
      return stripLeadingBomChar(new TextDecoder('windows-1252').decode(buffer));
    } catch {
      return stripLeadingBomChar(buffer.toString('latin1'));
    }
  }
}

/**
 * Executes SVN CLI commands safely with UTF-8 output, cancellation, timeout handling,
 * and serialized write queues to prevent `.svn/wc.db` lock collisions.
 */
export class SvnRunner {
  private readonly writeQueue = new KeyedMutexQueue();

  constructor(private readonly config: SvnRunnerConfig) {}

  async run(args: string[], options: SvnRunOptions): Promise<SvnRunResult> {
    const res = await this.executeQueued(args, options, true);
    return {
      exitCode: res.exitCode,
      stdout: res.stdoutBuffer.toString('utf8'),
      stderr: res.stderr,
      command: res.command,
      durationMs: res.durationMs,
    };
  }

  /**
   * Executes an SVN command and preserves the raw `stdoutBuffer` without forcing UTF-8 decoding
   * (used by `svn cat` so UTF-16/ANSI files diff accurately without `\0` byte corruption).
   */
  async runBuffer(args: string[], options: SvnRunOptions): Promise<SvnBufferResult> {
    return this.executeQueued(args, options, false);
  }

  private async executeQueued(
    args: string[],
    options: SvnRunOptions,
    logTextStdout: boolean,
  ): Promise<SvnBufferResult> {
    const runWithAuthRetry = async (): Promise<SvnBufferResult> => {
      let currentArgs = args;
      let currentOptions = options;
      let attempt = 0;

      while (true) {
        try {
          return await this.execute(currentArgs, currentOptions, logTextStdout);
        } catch (error) {
          const canHandleAuth =
            error instanceof SvnCommandError &&
            error.code === 'AUTH_REQUIRED' &&
            options.allowAuthPrompt !== false &&
            options.input === undefined &&
            this.config.onAuthRequired !== undefined &&
            attempt < 2;

          if (!canHandleAuth) {
            throw error;
          }

          const creds = await this.config.onAuthRequired!({
            command: error.command,
            cwd: options.cwd,
            stderr: error.stderr,
            realm: extractSvnAuthRealm(error.stderr),
            attempt,
          });

          if (!creds) {
            throw error;
          }

          attempt += 1;
          currentArgs = [
            ...args,
            '--username',
            creds.username,
            '--password-from-stdin',
            ...(creds.saveCredentials === false ? ['--no-auth-cache'] : []),
          ];
          currentOptions = {
            ...options,
            input: `${creds.password}\n`,
          };
        }
      }
    };

    const mode = options.mode ?? 'read';
    if (mode === 'write') {
      const queueKey = path.resolve(options.queueKey ?? options.cwd);
      return this.writeQueue.run(queueKey, runWithAuthRetry);
    }
    return runWithAuthRetry();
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

  private async withTempUtf8File<T>(
    prefix: string,
    content: string,
    fn: (filePath: string) => Promise<T>,
  ): Promise<T> {
    const uniqueSuffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const filePath = path.join(os.tmpdir(), `${prefix}-${uniqueSuffix}.txt`);
    try {
      await fs.writeFile(filePath, content, { encoding: 'utf8' });
      return await fn(filePath);
    } finally {
      await fs.unlink(filePath).catch(() => {
        // Best-effort cleanup of temp file.
      });
    }
  }

  /**
   * Commits local modifications using a temporary UTF-8 message file (`-F ... --encoding UTF-8`)
   * so multiline messages, quotes, and non-ASCII characters work reliably across Windows codepages.
   */
  async commit(options: SvnCommitOptions): Promise<SvnRunResult> {
    const targets = options.targets?.filter(Boolean) ?? [];
    return this.withTempUtf8File('svnex-commit-msg', options.message, (messageFile) =>
      this.runWithTargets(['commit', '-F', messageFile, '--encoding', 'UTF-8'], targets, {
        cwd: options.cwd,
        mode: 'write',
        timeoutMs: options.timeoutMs,
        token: options.token,
      }),
    );
  }

  /**
   * Executes `svn copy --parents` (for creating branches/tags) using a UTF-8 message file.
   */
  async copy(options: {
    cwd: string;
    source: string;
    destUrl: string;
    message: string;
    revision?: number;
    timeoutMs?: number;
    token?: CancellationTokenLike;
  }): Promise<SvnRunResult> {
    return this.withTempUtf8File('svnex-copy-msg', options.message, (messageFile) => {
      const args = ['copy', '--parents'];
      if (options.revision !== undefined) {
        args.push('-r', String(options.revision));
      }
      args.push(options.source, options.destUrl, '-F', messageFile, '--encoding', 'UTF-8');
      return this.run(args, {
        cwd: options.cwd,
        mode: 'write',
        timeoutMs: options.timeoutMs,
        token: options.token,
      });
    });
  }

  /**
   * Sets an SVN property on a target using a temporary UTF-8 file (`-F ... --encoding UTF-8`)
   * so multi-line values such as `svn:ignore` are written safely on Windows.
   */
  async setPropertyFromFile(options: {
    cwd: string;
    propName: string;
    value: string;
    targetPath: string;
    timeoutMs?: number;
    token?: CancellationTokenLike;
  }): Promise<SvnRunResult> {
    return this.withTempUtf8File('svnex-prop', options.value, (propFile) =>
      this.run(
        [
          'propset',
          options.propName,
          '-F',
          propFile,
          '--encoding',
          'UTF-8',
          escapeSvnPegPath(options.targetPath),
        ],
        {
          cwd: options.cwd,
          mode: 'write',
          timeoutMs: options.timeoutMs,
          token: options.token,
        },
      ),
    );
  }

  get activeWriteQueues(): number {
    return this.writeQueue.activeQueueCount;
  }

  private async execute(
    args: string[],
    options: SvnRunOptions,
    logTextStdout: boolean,
  ): Promise<SvnBufferResult> {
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

    return new Promise<SvnBufferResult>((resolve, reject) => {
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
        const stdoutBuffer = Buffer.concat(stdoutChunks);
        const stdout = logTextStdout
          ? stdoutBuffer.toString('utf8')
          : `[binary ${stdoutBuffer.length} bytes]`;
        const stderr = Buffer.concat(stderrChunks).toString('utf8');

        this.logResult(commandDisplay, exitCode, durationMs, stdout, stderr);

        if (cancelReason === 'CANCELLED') {
          reject(
            new SvnCommandError(`SVN command cancelled: ${commandDisplay}`, {
              code: 'CANCELLED',
              exitCode,
              stdout: stdoutBuffer.toString('utf8'),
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
              stdout: stdoutBuffer.toString('utf8'),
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
              stdout: stdoutBuffer.toString('utf8'),
              stderr,
              command: commandDisplay,
            }),
          );
          return;
        }

        resolve({
          exitCode: code,
          stdoutBuffer,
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

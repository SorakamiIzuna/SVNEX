/**
 * Minimal logger interface compatible with VS Code OutputChannel and test mocks.
 */
export interface LoggerLike {
  appendLine(value: string): void;
}

/**
 * Minimal cancellation token interface structurally compatible with vscode.CancellationToken.
 */
export interface CancellationTokenLike {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

export type ExecutableSource = 'custom' | 'path' | 'standard';

export interface ExecutableInfo {
  path: string;
  version: string | null;
  source: ExecutableSource;
}

export interface SvnEnvironmentInfo {
  svn: ExecutableInfo | null;
  tortoiseProc: ExecutableInfo | null;
}

export type SvnCommandMode = 'read' | 'write';

export interface SvnCredentials {
  username: string;
  password: string;
  saveCredentials?: boolean;
}

export interface SvnAuthChallenge {
  command: string;
  cwd: string;
  stderr: string;
  realm?: string;
  attempt: number;
}

export interface SvnRunOptions {
  cwd: string;
  mode?: SvnCommandMode;
  queueKey?: string;
  timeoutMs?: number;
  token?: CancellationTokenLike;
  env?: Record<string, string>;
  nonInteractive?: boolean;
  allowAuthPrompt?: boolean;
  input?: string;
}

export interface SvnRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  command: string;
  durationMs: number;
}

export interface SvnBufferResult {
  exitCode: number;
  stdoutBuffer: Buffer;
  stderr: string;
  command: string;
  durationMs: number;
}

export type SvnErrorCode =
  | 'SVN_NOT_FOUND'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'AUTH_REQUIRED'
  | 'SSL_UNTRUSTED'
  | 'WC_LOCKED'
  | 'NOT_WORKING_COPY'
  | 'COMMAND_FAILED';

/**
 * Structured error thrown when an SVN CLI invocation fails or is interrupted.
 */
export class SvnCommandError extends Error {
  readonly code: SvnErrorCode;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly command: string;

  constructor(
    message: string,
    options: {
      code: SvnErrorCode;
      exitCode?: number | null;
      stdout?: string;
      stderr?: string;
      command?: string;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = 'SvnCommandError';
    this.code = options.code;
    this.exitCode = options.exitCode ?? null;
    this.stdout = options.stdout ?? '';
    this.stderr = options.stderr ?? '';
    this.command = options.command ?? '';
  }
}

export type SvnItemStatus =
  | 'added'
  | 'conflicted'
  | 'deleted'
  | 'external'
  | 'ignored'
  | 'incomplete'
  | 'merged'
  | 'missing'
  | 'modified'
  | 'none'
  | 'normal'
  | 'obstructed'
  | 'replaced'
  | 'unversioned';

export interface SvnStatusEntry {
  /** Path exactly as reported by `svn status --xml` (relative to target or absolute). */
  path: string;
  /** Working copy item status (`wc-status/@item`). */
  itemStatus: SvnItemStatus;
  /** Property status (`wc-status/@props`). */
  propsStatus: SvnItemStatus;
  /** Working copy revision if tracked. */
  revision?: number;
  /** Whether the working copy item carries a directory lock (`wc-status/@wc-locked`). */
  wcLocked: boolean;
  /** Whether the file was copied with history (`wc-status/@copied`). */
  copied: boolean;
  /** Whether a tree conflict exists (`wc-status/@tree-conflicted`). */
  treeConflicted: boolean;
  /** Associated changelist name, if any. */
  changelist?: string;
  /** Last committed revision, author, and ISO timestamp when present. */
  commit?: {
    revision: number;
    author?: string;
    date?: string;
  };
  /** Remote repository status (`repos-status`) when queried with `svn status -u`. */
  reposStatus?: {
    itemStatus: SvnItemStatus;
    propsStatus: SvnItemStatus;
  };
}

export interface SvnStatusResult {
  targetPath: string;
  entries: SvnStatusEntry[];
  againstRevision?: number;
}

export interface SvnInfoResult {
  path: string;
  kind: 'file' | 'dir' | 'unknown';
  revision: number;
  url: string;
  relativeUrl?: string;
  repositoryRoot?: string;
  repositoryUuid?: string;
  workingCopyRoot?: string;
  lastChangedRevision?: number;
  lastChangedAuthor?: string;
  lastChangedDate?: string;
}

export type SvnLogPathAction = 'A' | 'D' | 'M' | 'R';

export interface SvnLogPathChange {
  action: SvnLogPathAction;
  kind: 'file' | 'dir' | 'unknown';
  path: string;
  copyFromPath?: string;
  copyFromRev?: number;
}

export interface SvnLogEntry {
  revision: number;
  author: string;
  date: string;
  message: string;
  paths: SvnLogPathChange[];
}

export type SvnResolveAccept = 'mine-full' | 'theirs-full' | 'working' | 'base';

export interface SvnConflictArtifacts {
  baseFile?: string;
  mineFile?: string;
  theirsFile?: string;
  baseRevision?: number;
  theirsRevision?: number;
  kind?: 'text' | 'property' | 'tree';
}

export interface SvnBlameLine {
  lineNumber: number;
  revision?: number;
  author?: string;
  date?: string;
}

export interface SvnListEntry {
  kind: 'file' | 'dir';
  name: string;
  size?: number;
  commit?: {
    revision: number;
    author?: string;
    date?: string;
  };
}

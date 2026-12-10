import * as path from 'node:path';
import type { ClassifiedSvnEntries, NormalizedSvnEntry } from '../scm/repositoryModel';
import type { SvnItemStatus } from '../svn/types';
import type { AiGenerationConfig } from './types';

export type DiffScope = 'staged' | 'changes' | 'status-only' | 'empty';
export type DiffPathKind = 'diffable' | 'binary' | 'lockfile' | 'build-or-minified';

export interface DiffScopeSelection {
  scope: DiffScope;
  entries: NormalizedSvnEntry[];
  otherSummary?: string;
}

export interface ParsedFileDiff {
  relativePath: string;
  content: string;
  skippedReason?: 'binary' | 'minified';
}

export interface PreparedDiffStats {
  scope: DiffScope;
  totalFiles: number;
  diffedFiles: number;
  skippedBinary: number;
  skippedLockfile: number;
  skippedBuildOrMinified: number;
  skippedLarge: number;
  skippedDeleted: number;
  truncatedFiles: number;
  totalDiffChars: number;
}

export interface PreparedDiffContext {
  scope: DiffScope;
  statusSummary: string;
  diffText: string;
  otherSummary?: string;
  stats: PreparedDiffStats;
}

const DEFAULT_MAX_DIFF_CHARS = 24_000;
const DEFAULT_MAX_LINES_PER_FILE = 180;
const MIN_PER_FILE_CHAR_BUDGET = 1_200;
const MAX_LINE_LENGTH_BEFORE_MINIFIED = 600;
const SVN_INDEX_SEPARATOR = '===================================================================';

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'composer.lock',
  'gemfile.lock',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'uv.lock',
  'pdm.lock',
  'packages.lock.json',
  'paket.lock',
  'go.sum',
  'flake.lock',
  'pubspec.lock',
  'podfile.lock',
  'mix.lock',
  'gradle.lockfile',
]);

const BUILD_OR_MINIFIED_SUFFIXES = [
  '.min.js',
  '.min.mjs',
  '.min.cjs',
  '.min.css',
  '.bundle.js',
  '.bundle.css',
  '.chunk.js',
  '.chunk.css',
  '.js.map',
  '.mjs.map',
  '.cjs.map',
  '.css.map',
  '.d.ts.map',
];

const BUILD_OUTPUT_DIR_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'bin',
  'obj',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'coverage',
  'target',
  'packages',
  '.vs',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.icns',
  '.bmp',
  '.tif',
  '.tiff',
  '.psd',
  '.ai',
  '.eps',
  '.raw',
  '.heic',
  '.avif',
  '.mp3',
  '.mp4',
  '.wav',
  '.flac',
  '.ogg',
  '.avi',
  '.mov',
  '.mkv',
  '.webm',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.vsix',
  '.nupkg',
  '.whl',
  '.jar',
  '.war',
  '.ear',
  '.apk',
  '.ipa',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.pdb',
  '.lib',
  '.a',
  '.o',
  '.obj',
  '.class',
  '.pyc',
  '.pyo',
  '.pyd',
  '.wasm',
  '.node',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.mdb',
  '.accdb',
  '.ldf',
  '.mdf',
  '.bak',
  '.bin',
  '.dat',
  '.snk',
  '.pfx',
  '.p12',
  '.cer',
  '.der',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.xlsm',
  '.ppt',
  '.pptx',
  '.odt',
  '.ods',
]);

/**
 * Classifies a workspace-relative path to exclude lockfiles, binaries, and minified/build outputs
 * from expensive `svn diff` generation while preserving them in status summaries.
 */
export function classifyDiffPath(relativePath: string): DiffPathKind {
  const normalized = relativePath.replace(/\\/g, '/');
  const lower = normalized.toLowerCase();
  const baseName = path.posix.basename(lower);

  if (LOCKFILE_NAMES.has(baseName)) {
    return 'lockfile';
  }

  for (const suffix of BUILD_OR_MINIFIED_SUFFIXES) {
    if (baseName.endsWith(suffix)) {
      return 'build-or-minified';
    }
  }

  const segments = lower.split('/').filter(Boolean);
  // Check parent directory segments (exclude the filename itself).
  for (let i = 0; i < segments.length - 1; i++) {
    if (BUILD_OUTPUT_DIR_SEGMENTS.has(segments[i]!)) {
      return 'build-or-minified';
    }
  }

  const ext = path.posix.extname(baseName);
  if (ext && BINARY_EXTENSIONS.has(ext)) {
    return 'binary';
  }

  return 'diffable';
}

/**
 * Selects which SVN resource group should feed AI commit message generation,
 * prioritizing Staged Changes and falling back to unstaged Changes.
 */
export function selectDiffScope(grouped: ClassifiedSvnEntries): DiffScopeSelection {
  if (grouped.staged.length > 0) {
    const unstagedParts: string[] = [];
    if (grouped.changes.length > 0) {
      unstagedParts.push(`${grouped.changes.length} unstaged change(s)`);
    }
    if (grouped.unversioned.length > 0) {
      unstagedParts.push(`${grouped.unversioned.length} unversioned file(s)`);
    }
    if (grouped.missing.length > 0) {
      unstagedParts.push(`${grouped.missing.length} missing file(s)`);
    }
    return {
      scope: 'staged',
      entries: grouped.staged,
      otherSummary:
        unstagedParts.length > 0
          ? `Note: ${unstagedParts.join(', ')} are NOT staged and will not be part of this commit.`
          : undefined,
    };
  }

  if (grouped.changes.length > 0) {
    return {
      scope: 'changes',
      entries: grouped.changes,
    };
  }

  const fallbackEntries = [...grouped.conflicts, ...grouped.missing, ...grouped.unversioned];
  if (fallbackEntries.length > 0) {
    return {
      scope: 'status-only',
      entries: fallbackEntries,
    };
  }

  return {
    scope: 'empty',
    entries: [],
  };
}

function toRelativeForwardPath(headerPath: string, wcRoot?: string): string {
  const trimmed = headerPath.trim();
  if (wcRoot) {
    const resolvedRoot = path.resolve(wcRoot);
    const resolvedTarget = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(resolvedRoot, trimmed);
    const rel = path.relative(resolvedRoot, resolvedTarget).split(path.sep).join('/');
    if (!rel.startsWith('..')) {
      return rel || '.';
    }
  }
  return trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Checks raw per-file unified diff text for SVN binary markers, NUL bytes, or minified long lines.
 */
export function isMinifiedOrBinaryDiff(content: string): 'binary' | 'minified' | null {
  if (content.includes('\0') || /Cannot display:\s*file marked as a binary type\./i.test(content)) {
    return 'binary';
  }

  const lines = content.split(/\r?\n/);
  let longLinesCount = 0;
  for (const line of lines) {
    if (!line.startsWith('+') && !line.startsWith('-')) {
      continue;
    }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      continue;
    }
    if (line.length > MAX_LINE_LENGTH_BEFORE_MINIFIED) {
      longLinesCount += 1;
      if (line.length > 1200 || longLinesCount >= 2) {
        return 'minified';
      }
    }
  }

  return null;
}

/**
 * Splits unified `svn diff` output into per-file sections keyed by workspace-relative path.
 */
export function splitUnifiedDiffByFile(rawDiff: string, wcRoot?: string): ParsedFileDiff[] {
  if (!rawDiff.trim()) {
    return [];
  }

  const lines = rawDiff.split(/\r?\n/);
  const sections: Array<{ headerPath: string; bodyLines: string[] }> = [];
  let current: { headerPath: string; bodyLines: string[] } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const nextLine = lines[i + 1];

    if (
      line.startsWith('Index: ') &&
      typeof nextLine === 'string' &&
      nextLine.startsWith(SVN_INDEX_SEPARATOR)
    ) {
      if (current) {
        sections.push(current);
      }
      current = {
        headerPath: line.slice('Index: '.length),
        bodyLines: [],
      };
      i += 1; // Skip `===...` separator line.
      continue;
    }

    if (current) {
      current.bodyLines.push(line);
    }
  }

  if (current) {
    sections.push(current);
  }

  return sections.map((section) => {
    const relativePath = toRelativeForwardPath(section.headerPath, wcRoot);
    const content = section.bodyLines.join('\n').trim();
    const skippedReason = isMinifiedOrBinaryDiff(content) ?? undefined;
    return {
      relativePath,
      content: skippedReason ? '' : content,
      skippedReason,
    };
  });
}

function statusShortCode(entry: NormalizedSvnEntry): string {
  if (
    entry.itemStatus === 'conflicted' ||
    entry.propsStatus === 'conflicted' ||
    entry.treeConflicted
  ) {
    return 'C';
  }
  const map: Partial<Record<SvnItemStatus, string>> = {
    added: 'A',
    deleted: 'D',
    modified: 'M',
    replaced: 'R',
    merged: 'G',
    missing: '!',
    unversioned: '?',
    incomplete: 'I',
    obstructed: '~',
    normal: entry.propsStatus !== 'none' ? ' M' : ' ',
  };
  const code = map[entry.itemStatus] ?? 'M';
  if (entry.propsStatus !== 'none' && entry.itemStatus !== 'normal') {
    return `${code}+P`;
  }
  return code;
}

function truncateDiffText(
  content: string,
  maxChars: number,
  maxLines: number,
): { text: string; truncated: boolean } {
  const lines = content.split('\n');
  let truncated = false;
  let keptLines = lines;

  if (lines.length > maxLines) {
    keptLines = lines.slice(0, maxLines);
    truncated = true;
  }

  let joined = keptLines.join('\n');
  if (joined.length > maxChars) {
    const slice = joined.slice(0, Math.max(200, maxChars));
    const lastNewline = slice.lastIndexOf('\n');
    joined = lastNewline > 200 ? slice.slice(0, lastNewline) : slice;
    truncated = true;
  }

  if (truncated) {
    const shownLines = joined ? joined.split('\n').length : 0;
    const omittedLines = Math.max(1, lines.length - shownLines);
    joined = `${joined}\n... [truncated ${omittedLines} more line(s)]`;
  }

  return { text: joined, truncated };
}

/**
 * Builds the final prompt-ready status list and fairly budgeted diff sections
 * without dropping any changed file from context.
 */
export function buildPreparedDiff(options: {
  scope: DiffScope;
  entries: NormalizedSvnEntry[];
  otherSummary?: string;
  parsedDiffs: ParsedFileDiff[];
  skippedLargePaths?: Set<string>;
  maxDiffChars?: number;
  maxLinesPerFile?: number;
}): PreparedDiffContext {
  const maxDiffChars = Math.max(1_000, options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS);
  const maxLinesPerFile = Math.max(20, options.maxLinesPerFile ?? DEFAULT_MAX_LINES_PER_FILE);

  const diffByRelPath = new Map<string, ParsedFileDiff>();
  for (const parsed of options.parsedDiffs) {
    diffByRelPath.set(parsed.relativePath.toLowerCase(), parsed);
  }

  const stats: PreparedDiffStats = {
    scope: options.scope,
    totalFiles: options.entries.length,
    diffedFiles: 0,
    skippedBinary: 0,
    skippedLockfile: 0,
    skippedBuildOrMinified: 0,
    skippedLarge: 0,
    skippedDeleted: 0,
    truncatedFiles: 0,
    totalDiffChars: 0,
  };

  type FilePlan = {
    entry: NormalizedSvnEntry;
    annotation?: string;
    rawDiff?: string;
  };

  const plans: FilePlan[] = [];
  const diffCandidates: FilePlan[] = [];

  for (const entry of options.entries) {
    const pathKind = classifyDiffPath(entry.relativePath);
    if (pathKind === 'binary') {
      stats.skippedBinary += 1;
      plans.push({ entry, annotation: '[binary skipped]' });
      continue;
    }
    if (pathKind === 'lockfile') {
      stats.skippedLockfile += 1;
      plans.push({ entry, annotation: '[lockfile skipped]' });
      continue;
    }
    if (pathKind === 'build-or-minified') {
      stats.skippedBuildOrMinified += 1;
      plans.push({ entry, annotation: '[build/minified skipped]' });
      continue;
    }

    if (entry.itemStatus === 'deleted' || entry.itemStatus === 'missing') {
      stats.skippedDeleted += 1;
      plans.push({ entry, annotation: '[deleted - content omitted]' });
      continue;
    }

    if (entry.itemStatus === 'unversioned' || entry.itemStatus === 'conflicted') {
      plans.push({ entry, annotation: `[${entry.itemStatus}]` });
      continue;
    }

    if (options.skippedLargePaths?.has(entry.key) || options.skippedLargePaths?.has(entry.fsPath)) {
      stats.skippedLarge += 1;
      plans.push({ entry, annotation: '[large file diff skipped]' });
      continue;
    }

    const parsed = diffByRelPath.get(entry.relativePath.toLowerCase());
    if (parsed?.skippedReason === 'binary') {
      stats.skippedBinary += 1;
      plans.push({ entry, annotation: '[binary skipped]' });
      continue;
    }
    if (parsed?.skippedReason === 'minified') {
      stats.skippedBuildOrMinified += 1;
      plans.push({ entry, annotation: '[minified content skipped]' });
      continue;
    }

    if (!parsed || !parsed.content) {
      plans.push({ entry, annotation: '[no text diff]' });
      continue;
    }

    const plan: FilePlan = { entry, rawDiff: parsed.content };
    plans.push(plan);
    diffCandidates.push(plan);
  }

  const diffChunks: string[] = [];
  let remainingBudget = maxDiffChars;

  for (let idx = 0; idx < diffCandidates.length; idx++) {
    const plan = diffCandidates[idx]!;
    const remainingFiles = diffCandidates.length - idx;
    if (remainingBudget < 250) {
      plan.annotation = '[diff omitted: budget reached]';
      stats.truncatedFiles += 1;
      continue;
    }

    const perFileBudget = Math.max(
      MIN_PER_FILE_CHAR_BUDGET,
      Math.floor(remainingBudget / remainingFiles),
    );
    const effectiveBudget = Math.min(remainingBudget, perFileBudget);
    const { text, truncated } = truncateDiffText(plan.rawDiff!, effectiveBudget, maxLinesPerFile);

    const chunk = `### ${plan.entry.relativePath}\n${text}`;
    diffChunks.push(chunk);
    remainingBudget -= chunk.length + 2;
    stats.diffedFiles += 1;
    if (truncated) {
      plan.annotation = '[diff truncated]';
      stats.truncatedFiles += 1;
    }
  }

  const statusLines = plans.map((plan) => {
    const code = statusShortCode(plan.entry);
    const suffix = plan.annotation ? ` ${plan.annotation}` : '';
    return `${code} ${plan.entry.relativePath}${suffix}`;
  });

  const diffText = diffChunks.join('\n\n');
  stats.totalDiffChars = diffText.length;

  return {
    scope: options.scope,
    statusSummary: statusLines.join('\n'),
    diffText,
    otherSummary: options.otherSummary,
    stats,
  };
}

/**
 * Builds deterministic system and user prompts tailored to Conventional/Summary format,
 * target language (English / Vietnamese), and optional custom user instructions.
 */
export function buildCommitPrompt(
  prepared: PreparedDiffContext,
  config: Pick<AiGenerationConfig, 'commitLanguage' | 'commitFormat' | 'customInstructions'>,
  branchLabel?: string,
): { systemInstruction: string; userPrompt: string } {
  const formatInstruction =
    config.commitFormat === 'conventional'
      ? [
          'Use Conventional Commits format: `<type>(<optional-scope>): <short summary>`.',
          'Valid types: feat, fix, refactor, perf, docs, style, test, build, ci, chore.',
          'Keep the first subject line imperative, specific, and <= 72 characters without a trailing period.',
          'When multiple distinct changes exist, add a blank line followed by 2-5 concise bullet points (`- ...`).',
        ].join('\n')
      : [
          'Write a plain concise commit message without Conventional Commit type prefixes.',
          'Keep the first subject line imperative, specific, and <= 72 characters without a trailing period.',
          'When multiple distinct changes exist, add a blank line followed by 2-5 concise bullet points (`- ...`).',
        ].join('\n');

  const languageInstruction =
    config.commitLanguage === 'vietnamese'
      ? config.commitFormat === 'conventional'
        ? 'Keep the Conventional Commit type prefix (`feat`, `fix`, etc.) in English, and write the summary, optional scope/description, and bullet points in natural Vietnamese (Tiếng Việt có dấu).'
        : 'Write the entire commit message in natural, concise Vietnamese (Tiếng Việt có dấu).'
      : 'Write the commit message in clear, concise English.';

  const customPart = config.customInstructions.trim()
    ? `\nAdditional repository instructions:\n${config.customInstructions.trim()}`
    : '';

  const systemInstruction = [
    'You are an expert software engineer writing an Apache Subversion (SVN) commit message from a changeset.',
    'Output ONLY the raw commit message text.',
    'Do NOT wrap the response in markdown code blocks (```), quotes, or explanations.',
    'Base your summary strictly on the provided SVN status list and diff; never invent files or behaviors not shown.',
    formatInstruction,
    languageInstruction,
    customPart,
  ]
    .filter(Boolean)
    .join('\n\n');

  const scopeTitle =
    prepared.scope === 'staged'
      ? 'Staged Changes (to be committed)'
      : prepared.scope === 'changes'
        ? 'Working Copy Changes'
        : 'Working Copy Status';

  const userParts: string[] = [];
  if (branchLabel) {
    userParts.push(`Branch/Path: ${branchLabel}`);
  }
  userParts.push(
    `## Full SVN Status (${scopeTitle}, ${prepared.stats.totalFiles} file(s))\n${prepared.statusSummary}`,
  );
  if (prepared.otherSummary) {
    userParts.push(prepared.otherSummary);
  }
  if (prepared.diffText.trim()) {
    userParts.push(`## Filtered Unified Diff\n${prepared.diffText}`);
  } else {
    userParts.push(
      '## Filtered Unified Diff\n(No text diff available — summarize accurately from the full SVN status list above.)',
    );
  }

  return {
    systemInstruction,
    userPrompt: userParts.join('\n\n'),
  };
}

/**
 * Strips markdown fences, accidental wrapping quotes, and redundant whitespace from LLM output.
 */
export function cleanGeneratedCommitMessage(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n').trim();

  // Strip surrounding ```...``` code fence if present.
  const fencedMatch = text.match(/^```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n```$/);
  if (fencedMatch?.[1] !== undefined) {
    text = fencedMatch[1].trim();
  }

  // Strip matching outer single or double quotes when wrapping the entire output.
  if (
    (text.startsWith('"') && text.endsWith('"') && text.length >= 2) ||
    (text.startsWith("'") && text.endsWith("'") && text.length >= 2)
  ) {
    text = text.slice(1, -1).trim();
  }

  // Collapse 3+ consecutive blank lines down to 2.
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

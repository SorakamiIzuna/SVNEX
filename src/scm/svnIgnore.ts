import * as fs from 'node:fs/promises';
import * as path from 'node:path';

interface IgnoreRule {
  negated: boolean;
  regex: RegExp;
}

function unescapeIgnoreLine(rawLine: string): string {
  // Trim trailing unescaped spaces while keeping escaped trailing `\ ` intact.
  let line = rawLine.replace(/\r$/, '');
  line = line.replace(/(?<!\\)\s+$/, '');
  return line;
}

function globToRegexSource(glob: string): string {
  let out = '';
  let i = 0;

  while (i < glob.length) {
    const ch = glob[i]!;

    if (ch === '\\' && i + 1 < glob.length) {
      out += escapeRegexChar(glob[i + 1]!);
      i += 2;
      continue;
    }

    if (ch === '*') {
      if (glob[i + 1] === '*') {
        const prevIsSlash = i === 0 || glob[i - 1] === '/';
        const nextIsSlash = i + 2 >= glob.length || glob[i + 2] === '/';
        if (prevIsSlash && nextIsSlash) {
          if (i + 2 < glob.length && glob[i + 2] === '/') {
            out += '(?:.+/)?';
            i += 3;
          } else {
            out += '.*';
            i += 2;
          }
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }

    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }

    if (ch === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end !== -1) {
        const body = glob.slice(i + 1, end).replace(/^!/, '^');
        out += `[${body}]`;
        i = end + 1;
        continue;
      }
    }

    out += escapeRegexChar(ch);
    i += 1;
  }

  return out;
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileRule(rawLine: string, caseInsensitive: boolean): IgnoreRule | null {
  const line = unescapeIgnoreLine(rawLine);
  if (!line || line.startsWith('#')) {
    return null;
  }

  let pattern = line;
  let negated = false;
  if (pattern.startsWith('!')) {
    negated = true;
    pattern = pattern.slice(1);
  } else if (pattern.startsWith('\\#') || pattern.startsWith('\\!')) {
    pattern = pattern.slice(1);
  }

  if (!pattern) {
    return null;
  }

  if (pattern.endsWith('/')) {
    pattern = pattern.slice(0, -1);
  }

  if (!pattern) {
    return null;
  }

  let anchored = false;
  if (pattern.startsWith('/')) {
    anchored = true;
    pattern = pattern.slice(1);
  } else if (pattern.includes('/')) {
    anchored = true;
  }

  if (!pattern) {
    return null;
  }

  const body = globToRegexSource(pattern);
  const flags = caseInsensitive ? 'i' : '';
  // Note: For SVN, `svn status` reports an unversioned directory path itself (e.g. `.git`)
  // as well as any files beneath it if traversed; both `.git` and `.git/...` must match `.git/`.
  const prefix = anchored ? '^' : '(?:^|.*/)';
  const regex = new RegExp(`${prefix}${body}(?:/.*)?$`, flags);

  return {
    negated,
    regex,
  };
}

/**
 * Matches workspace-relative paths against `.svnignore` rules using gitignore-compatible syntax
 * (`#` comments, `!` negation, trailing `/` for folders, `*`, `**`, `?`, leading `/` anchoring).
 */
export class SvnIgnoreMatcher {
  private readonly rules: IgnoreRule[];

  constructor(content: string, platform: NodeJS.Platform = process.platform) {
    const caseInsensitive = platform === 'win32';
    this.rules = content
      .split(/\r?\n/)
      .map((line) => compileRule(line, caseInsensitive))
      .filter((rule): rule is IgnoreRule => rule !== null);
  }

  static empty(): SvnIgnoreMatcher {
    return new SvnIgnoreMatcher('');
  }

  get ruleCount(): number {
    return this.rules.length;
  }

  isIgnored(relativePath: string): boolean {
    if (this.rules.length === 0) {
      return false;
    }

    const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!normalized || normalized === '.') {
      return false;
    }

    let ignored = false;
    for (const rule of this.rules) {
      if (rule.regex.test(normalized)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  }
}

export const SVN_IGNORE_FILENAME = '.svnignore';

export async function loadSvnIgnoreMatcher(
  wcRoot: string,
  platform: NodeJS.Platform = process.platform,
): Promise<SvnIgnoreMatcher> {
  const ignorePath = path.join(wcRoot, SVN_IGNORE_FILENAME);
  try {
    const content = await fs.readFile(ignorePath, 'utf8');
    return new SvnIgnoreMatcher(content, platform);
  } catch {
    return SvnIgnoreMatcher.empty();
  }
}

/**
 * Formats a target filesystem path as a clean `.svnignore` pattern relative to `wcRoot`.
 */
export async function formatSvnIgnorePattern(wcRoot: string, targetPath: string): Promise<string> {
  const rel = path.relative(wcRoot, targetPath).split(path.sep).join('/');
  if (!rel || rel === '.' || rel.startsWith('..')) {
    return path.basename(targetPath);
  }

  let isDir: boolean;
  try {
    const stat = await fs.stat(targetPath);
    isDir = stat.isDirectory();
  } catch {
    isDir = false;
  }

  const needsLeadingSlash = rel.includes('/');
  const base = needsLeadingSlash ? `/${rel}` : rel;
  return isDir ? `${base}/` : base;
}

/**
 * Appends patterns to `<wcRoot>/.svnignore` (creating the file if missing) without duplicating
 * existing identical lines.
 */
export async function appendToSvnIgnoreFile(
  wcRoot: string,
  patterns: string[],
): Promise<{ filePath: string; added: string[] }> {
  const filePath = path.join(wcRoot, SVN_IGNORE_FILENAME);
  let existingContent = '';
  let fileExists: boolean;

  try {
    existingContent = await fs.readFile(filePath, 'utf8');
    fileExists = true;
  } catch {
    fileExists = false;
  }

  const existingLines = new Set(
    existingContent
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );

  const added: string[] = [];
  for (const pattern of patterns) {
    const trimmed = pattern.trim();
    if (trimmed && !existingLines.has(trimmed)) {
      existingLines.add(trimmed);
      added.push(trimmed);
    }
  }

  if (added.length === 0 && fileExists) {
    return { filePath, added: [] };
  }

  const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';
  let nextContent = existingContent;
  if (!fileExists) {
    nextContent = `# Local SVN ignore patterns (used by SVNEX)${eol}`;
  } else if (nextContent.length > 0 && !nextContent.endsWith('\n')) {
    nextContent += eol;
  }

  if (added.length > 0) {
    nextContent += added.join(eol) + eol;
  }

  await fs.writeFile(filePath, nextContent, 'utf8');
  return { filePath, added };
}

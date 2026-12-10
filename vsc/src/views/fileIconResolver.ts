import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

export type ResolvedFileIcon =
  | {
      kind: 'font';
      fontFamily: string;
      char: string;
      color?: string;
      fontSize?: string;
    }
  | {
      kind: 'image';
      src: string;
    }
  | {
      kind: 'badge';
      label: string;
      color: string;
    };

interface RawFontSrc {
  path?: string;
  format?: string;
}

interface RawFontDef {
  id?: string;
  src?: RawFontSrc[];
  weight?: string;
  style?: string;
  size?: string;
}

interface RawIconDef {
  iconPath?: string;
  fontCharacter?: string;
  fontColor?: string;
  fontSize?: string;
  fontId?: string;
}

interface RawThemeSection {
  file?: string;
  folder?: string;
  folderExpanded?: string;
  fileExtensions?: Record<string, string>;
  fileNames?: Record<string, string>;
  folderNames?: Record<string, string>;
  folderNamesExpanded?: Record<string, string>;
  languageIds?: Record<string, string>;
}

interface RawIconThemeJson extends RawThemeSection {
  fonts?: RawFontDef[];
  iconDefinitions?: Record<string, RawIconDef>;
  light?: RawThemeSection;
  highContrast?: RawThemeSection;
}

interface ContributedIconTheme {
  id?: string;
  label?: string;
  path?: string;
}

export interface LoadedIconTheme {
  fontFaceCss: string;
  resolveFile(fileName: string): ResolvedFileIcon;
  resolveFolder(folderName: string, expanded?: boolean): ResolvedFileIcon | null;
}

const EXTENSION_TO_LANGUAGE_ID: Record<string, string> = {
  bat: 'bat',
  c: 'c',
  cc: 'cpp',
  cmd: 'bat',
  cpp: 'cpp',
  cs: 'csharp',
  cshtml: 'razor',
  csproj: 'xml',
  css: 'css',
  cxx: 'cpp',
  fs: 'fsharp',
  fsproj: 'xml',
  go: 'go',
  h: 'c',
  hpp: 'cpp',
  htm: 'html',
  html: 'html',
  ini: 'ini',
  java: 'java',
  js: 'javascript',
  json: 'json',
  jsonc: 'jsonc',
  jsx: 'javascriptreact',
  less: 'less',
  md: 'markdown',
  mjs: 'javascript',
  cjs: 'javascript',
  mts: 'typescript',
  cts: 'typescript',
  php: 'php',
  props: 'xml',
  ps1: 'powershell',
  psd1: 'powershell',
  psm1: 'powershell',
  py: 'python',
  razor: 'razor',
  rb: 'ruby',
  rdlc: 'xml',
  resx: 'xml',
  rs: 'rust',
  scss: 'scss',
  sh: 'shellscript',
  sql: 'sql',
  targets: 'xml',
  ts: 'typescript',
  tsx: 'typescriptreact',
  vb: 'vb',
  vbproj: 'xml',
  vue: 'vue',
  xaml: 'xml',
  xml: 'xml',
  config: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
};

const FALLBACK_BADGES: Record<string, { label: string; color: string }> = {
  cs: { label: 'C#', color: '#519aba' },
  csproj: { label: 'C#', color: '#9b4f96' },
  sln: { label: 'SLN', color: '#9b4f96' },
  vb: { label: 'VB', color: '#519aba' },
  vbproj: { label: 'VB', color: '#9b4f96' },
  ts: { label: 'TS', color: '#519aba' },
  tsx: { label: 'TSX', color: '#519aba' },
  js: { label: 'JS', color: '#cbcb41' },
  jsx: { label: 'JSX', color: '#cbcb41' },
  json: { label: '{}', color: '#cbcb41' },
  xml: { label: '<>', color: '#e37933' },
  config: { label: '<>', color: '#e37933' },
  resx: { label: 'RX', color: '#e37933' },
  rdlc: { label: 'RD', color: '#e37933' },
  xaml: { label: 'XA', color: '#519aba' },
  sql: { label: 'DB', color: '#f55385' },
  html: { label: '<>', color: '#e37933' },
  css: { label: '#', color: '#519aba' },
  scss: { label: 'S', color: '#f55385' },
  md: { label: 'M', color: '#519aba' },
  ps1: { label: 'PS', color: '#4273ca' },
  bat: { label: '>_', color: '#8dc149' },
  cmd: { label: '>_', color: '#8dc149' },
  py: { label: 'PY', color: '#519aba' },
  svg: { label: 'SV', color: '#a074c4' },
  png: { label: 'IM', color: '#a074c4' },
  jpg: { label: 'IM', color: '#a074c4' },
  jpeg: { label: 'IM', color: '#a074c4' },
  ico: { label: 'IC', color: '#a074c4' },
  svnignore: { label: 'IG', color: '#6d8086' },
  gitignore: { label: 'IG', color: '#6d8086' },
};

const SAFE_CSS_TOKEN = /^[a-zA-Z0-9.%_-]+$/;

function sanitizeCssValue(value: string | undefined, fallback: string): string {
  if (!value) {
    return fallback;
  }
  const trimmed = value.trim();
  return SAFE_CSS_TOKEN.test(trimmed) ? trimmed : fallback;
}

/**
 * Decodes Seti/Material JSON `\E01C`-style escape sequences into UTF-16 characters.
 */
export function decodeFontCharacter(raw: string): string {
  const match = /^\\([0-9a-fA-F]{1,6})$/.exec(raw.trim());
  if (match?.[1]) {
    return String.fromCodePoint(Number.parseInt(match[1], 16));
  }
  return raw;
}

function stripJsonCommentsAndTrailingCommas(input: string): string {
  // Strip BOM if present.
  const noBom = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < noBom.length) {
    const ch = noBom[i]!;
    const next = noBom[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < noBom.length && noBom[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < noBom.length - 1 && !(noBom[i] === '*' && noBom[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out.replace(/,\s*([\]}])/g, '$1');
}

function toLowerRecord(rec: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rec) {
    return out;
  }
  for (const [k, v] of Object.entries(rec)) {
    out[k.toLowerCase()] = v;
  }
  return out;
}

function resolveFallbackIcon(fileName: string): Extract<ResolvedFileIcon, { kind: 'badge' }> {
  const lower = fileName.toLowerCase();
  if (lower === '.svnignore') {
    return { kind: 'badge', label: 'IG', color: '#6d8086' };
  }
  const dotIdx = lower.lastIndexOf('.');
  const ext = dotIdx >= 0 ? lower.slice(dotIdx + 1) : '';
  const preset = ext ? FALLBACK_BADGES[ext] : undefined;
  if (preset) {
    return { kind: 'badge', label: preset.label, color: preset.color };
  }
  return { kind: 'badge', label: '', color: 'currentColor' };
}

/**
 * Compiles a parsed VS Code File Icon Theme JSON into an in-memory icon lookup table
 * ready for use inside a VS Code Webview.
 */
export function buildLoadedIconTheme(
  rawJson: RawIconThemeJson,
  themeDirPath: string,
  colorThemeKind: vscode.ColorThemeKind,
  toWebviewUri: (fsPath: string) => string,
): LoadedIconTheme {
  const isLight =
    colorThemeKind === vscode.ColorThemeKind.Light ||
    colorThemeKind === vscode.ColorThemeKind.HighContrastLight;
  const isHighContrast =
    colorThemeKind === vscode.ColorThemeKind.HighContrast ||
    colorThemeKind === vscode.ColorThemeKind.HighContrastLight;

  const variant = isHighContrast ? rawJson.highContrast : isLight ? rawJson.light : undefined;

  const fileDefaultId = variant?.file ?? rawJson.file;
  const folderDefaultId = variant?.folder ?? rawJson.folder;
  const folderExpandedId = variant?.folderExpanded ?? rawJson.folderExpanded;

  const fileNamesExact: Record<string, string> = {
    ...(rawJson.fileNames ?? {}),
    ...(variant?.fileNames ?? {}),
  };
  const fileNamesLower: Record<string, string> = {
    ...toLowerRecord(rawJson.fileNames),
    ...toLowerRecord(variant?.fileNames),
  };
  const fileExtensionsLower: Record<string, string> = {
    ...toLowerRecord(rawJson.fileExtensions),
    ...toLowerRecord(variant?.fileExtensions),
  };
  const languageIdsLower: Record<string, string> = {
    ...toLowerRecord(rawJson.languageIds),
    ...toLowerRecord(variant?.languageIds),
  };
  const folderNamesLower: Record<string, string> = {
    ...toLowerRecord(rawJson.folderNames),
    ...toLowerRecord(variant?.folderNames),
  };
  const folderNamesExpandedLower: Record<string, string> = {
    ...toLowerRecord(rawJson.folderNamesExpanded),
    ...toLowerRecord(variant?.folderNamesExpanded),
  };

  const iconDefs = rawJson.iconDefinitions ?? {};
  const fontDefs = rawJson.fonts ?? [];
  const fontFamilyById = new Map<string, { family: string; defaultSize?: string }>();
  const cssBlocks: string[] = [];

  fontDefs.forEach((font, idx) => {
    const id = font.id ?? `font-${idx}`;
    const safeFamily = `svnex-theme-font-${id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    const srcParts: string[] = [];

    for (const srcItem of font.src ?? []) {
      if (!srcItem.path) {
        continue;
      }
      const absFontPath = path.resolve(themeDirPath, srcItem.path);
      const uriStr = toWebviewUri(absFontPath);
      const format = sanitizeCssValue(srcItem.format, 'woff');
      srcParts.push(`url("${uriStr}") format("${format}")`);
    }

    if (srcParts.length > 0) {
      const weight = sanitizeCssValue(font.weight, 'normal');
      const style = sanitizeCssValue(font.style, 'normal');
      cssBlocks.push(
        `@font-face { font-family: "${safeFamily}"; src: ${srcParts.join(', ')}; font-weight: ${weight}; font-style: ${style}; font-display: block; }`,
      );
      fontFamilyById.set(id, {
        family: safeFamily,
        defaultSize: font.size ? sanitizeCssValue(font.size, '150%') : undefined,
      });
    }
  });

  const defaultFontEntry =
    fontDefs[0]?.id !== undefined
      ? fontFamilyById.get(fontDefs[0].id)
      : fontFamilyById.values().next().value;

  const materializeIconDef = (defId: string | undefined): ResolvedFileIcon | null => {
    if (!defId) {
      return null;
    }
    const def = iconDefs[defId];
    if (!def) {
      return null;
    }

    if (def.iconPath) {
      const absIconPath = path.resolve(themeDirPath, def.iconPath);
      return { kind: 'image', src: toWebviewUri(absIconPath) };
    }

    if (def.fontCharacter) {
      const fontMeta =
        (def.fontId ? fontFamilyById.get(def.fontId) : undefined) ?? defaultFontEntry;
      if (fontMeta) {
        return {
          kind: 'font',
          fontFamily: fontMeta.family,
          char: decodeFontCharacter(def.fontCharacter),
          color: def.fontColor,
          fontSize: def.fontSize ? sanitizeCssValue(def.fontSize, '150%') : fontMeta.defaultSize,
        };
      }
    }

    return null;
  };

  return {
    fontFaceCss: cssBlocks.join('\n'),
    resolveFile(fileName: string): ResolvedFileIcon {
      const lower = fileName.toLowerCase();

      // 1. Exact file name (case-sensitive then case-insensitive)
      let defId: string | undefined = fileNamesExact[fileName] ?? fileNamesLower[lower];

      // 2. Custom mapping for .svnignore -> .gitignore when theme lacks .svnignore
      if (!defId && lower === '.svnignore') {
        defId = fileNamesLower['.gitignore'] ?? fileExtensionsLower['gitignore'];
      }

      // 3. Extension matching (longest multi-dot suffix first, e.g. `test.ts`, `d.ts`, `ts`)
      if (!defId) {
        let dotIdx = lower.indexOf('.');
        while (dotIdx !== -1 && dotIdx < lower.length - 1) {
          const extCandidate = lower.slice(dotIdx + 1);
          if (fileExtensionsLower[extCandidate]) {
            defId = fileExtensionsLower[extCandidate];
            break;
          }
          dotIdx = lower.indexOf('.', dotIdx + 1);
        }
      }

      // 4. Language ID fallback (for extensions like .cs / .csproj / .sql covered under languageIds)
      if (!defId) {
        const lastDot = lower.lastIndexOf('.');
        if (lastDot >= 0 && lastDot < lower.length - 1) {
          const simpleExt = lower.slice(lastDot + 1);
          const langId = EXTENSION_TO_LANGUAGE_ID[simpleExt];
          if (langId && languageIdsLower[langId]) {
            defId = languageIdsLower[langId];
          }
        }
      }

      // 5. Fallback to extension badge before generic blank page if theme is minimal (no ext match)
      const resolvedSpecific = materializeIconDef(defId);
      if (resolvedSpecific) {
        return resolvedSpecific;
      }

      const fallbackBadge = resolveFallbackIcon(fileName);
      if (fallbackBadge.label) {
        return fallbackBadge;
      }

      return materializeIconDef(fileDefaultId) ?? fallbackBadge;
    },
    resolveFolder(folderName: string, expanded = false): ResolvedFileIcon | null {
      const lower = folderName.toLowerCase();
      const defId = expanded
        ? (folderNamesExpandedLower[lower] ??
          folderNamesLower[lower] ??
          folderExpandedId ??
          folderDefaultId)
        : (folderNamesLower[lower] ?? folderDefaultId);
      return materializeIconDef(defId);
    },
  };
}

/**
 * Returns the `extensionUri`s of all extensions contributing `iconThemes` so a Webview can
 * safely whitelist them in `localResourceRoots`.
 */
export function collectIconThemeResourceRoots(): vscode.Uri[] {
  const roots: vscode.Uri[] = [];
  const seen = new Set<string>();
  for (const ext of vscode.extensions.all) {
    const contributes = (
      ext.packageJSON as { contributes?: { iconThemes?: ContributedIconTheme[] } }
    )?.contributes;
    if (Array.isArray(contributes?.iconThemes) && contributes.iconThemes.length > 0) {
      const key = ext.extensionUri.toString();
      if (!seen.has(key)) {
        seen.add(key);
        roots.push(ext.extensionUri);
      }
    }
  }
  return roots;
}

/**
 * Loads the currently active VS Code / Antigravity File Icon Theme (e.g. Seti, Material,
 * or vs-minimal), falling back cleanly to crisp built-in extension badges if none applies.
 */
export async function loadActiveIconTheme(webview: vscode.Webview): Promise<LoadedIconTheme> {
  const emptyFallback: LoadedIconTheme = {
    fontFaceCss: '',
    resolveFile: (fileName) => resolveFallbackIcon(fileName),
    resolveFolder: () => null,
  };

  const configuredTheme = vscode.workspace
    .getConfiguration('workbench')
    .get<string | null>('iconTheme');

  if (configuredTheme === null) {
    return emptyFallback;
  }

  const candidateIds = configuredTheme ? [configuredTheme, 'vs-seti'] : ['vs-seti'];

  let matchedExt: vscode.Extension<unknown> | undefined;
  let matchedPath: string | undefined;

  for (const targetId of candidateIds) {
    for (const ext of vscode.extensions.all) {
      const themes = (ext.packageJSON as { contributes?: { iconThemes?: ContributedIconTheme[] } })
        ?.contributes?.iconThemes;
      if (!Array.isArray(themes)) {
        continue;
      }
      const found = themes.find((t) => t.id === targetId && typeof t.path === 'string');
      if (found?.path) {
        matchedExt = ext;
        matchedPath = path.resolve(ext.extensionPath, found.path);
        break;
      }
    }
    if (matchedExt && matchedPath) {
      break;
    }
  }

  if (!matchedExt || !matchedPath) {
    return emptyFallback;
  }

  try {
    const rawText = await fs.readFile(matchedPath, 'utf8');
    const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(rawText)) as RawIconThemeJson;
    const themeDir = path.dirname(matchedPath);
    return buildLoadedIconTheme(parsed, themeDir, vscode.window.activeColorTheme.kind, (fsPath) =>
      webview.asWebviewUri(vscode.Uri.file(fsPath)).toString(),
    );
  } catch {
    return emptyFallback;
  }
}

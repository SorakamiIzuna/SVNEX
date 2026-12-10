import { XMLParser } from 'fast-xml-parser';
import type {
  SvnBlameLine,
  SvnConflictArtifacts,
  SvnInfoResult,
  SvnItemStatus,
  SvnListEntry,
  SvnLogEntry,
  SvnLogPathAction,
  SvnLogPathChange,
  SvnStatusEntry,
  SvnStatusResult,
} from './types';

const VALID_ITEM_STATUSES = new Set<SvnItemStatus>([
  'added',
  'conflicted',
  'deleted',
  'external',
  'ignored',
  'incomplete',
  'merged',
  'missing',
  'modified',
  'none',
  'normal',
  'obstructed',
  'replaced',
  'unversioned',
]);

const ARRAY_TAGS = new Set([
  'entry',
  'target',
  'changelist',
  'logentry',
  'path',
  'list',
  'property',
  'conflict',
]);

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  htmlEntities: true,
  isArray: (tagName) => ARRAY_TAGS.has(tagName),
});

type XmlRecord = Record<string, unknown>;

function asRecord(value: unknown): XmlRecord | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as XmlRecord;
  }
  return undefined;
}

function extractRootElement(
  doc: XmlRecord | undefined,
  rootTag: string,
  label: string,
): XmlRecord | null {
  if (!doc || !(rootTag in doc)) {
    throw new Error(`Invalid SVN ${label} XML: missing <${rootTag}> root element.`);
  }
  const value = doc[rootTag];
  if (typeof value === 'string') {
    // Valid empty root element such as `<log>\n</log>` or `<lists/>`.
    return null;
  }
  const rec = asRecord(value);
  if (!rec) {
    throw new Error(`Invalid SVN ${label} XML: missing <${rootTag}> root element.`);
  }
  return rec;
}

function asArray<T = unknown>(value: unknown): T[] {
  if (Array.isArray(value)) {
    return value as T[];
  }
  return value === undefined || value === null ? [] : [value as T];
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return undefined;
}

function parseOptionalInt(value: unknown): number | undefined {
  const str = asString(value);
  if (!str) {
    return undefined;
  }
  const parsed = Number.parseInt(str, 10);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function parseBooleanAttr(value: unknown): boolean {
  return asString(value) === 'true';
}

function normalizeStatus(value: unknown): SvnItemStatus {
  const str = asString(value);
  if (str && VALID_ITEM_STATUSES.has(str as SvnItemStatus)) {
    return str as SvnItemStatus;
  }
  return 'none';
}

function parseCommitElement(commitNode: unknown): SvnStatusEntry['commit'] | undefined {
  const commit = asRecord(commitNode);
  if (!commit) {
    return undefined;
  }
  const revision = parseOptionalInt(commit['@_revision']);
  if (revision === undefined) {
    return undefined;
  }
  return {
    revision,
    author: asString(commit.author),
    date: asString(commit.date),
  };
}

function parseStatusEntry(rawEntry: unknown, changelistName?: string): SvnStatusEntry | null {
  const entry = asRecord(rawEntry);
  if (!entry) {
    return null;
  }

  const entryPath = asString(entry['@_path']);
  const wcStatus = asRecord(entry['wc-status']);
  if (entryPath === undefined || !wcStatus) {
    return null;
  }

  const parsed: SvnStatusEntry = {
    path: entryPath,
    itemStatus: normalizeStatus(wcStatus['@_item']),
    propsStatus: normalizeStatus(wcStatus['@_props']),
    wcLocked: parseBooleanAttr(wcStatus['@_wc-locked']),
    copied: parseBooleanAttr(wcStatus['@_copied']),
    treeConflicted: parseBooleanAttr(wcStatus['@_tree-conflicted']),
  };

  const revision = parseOptionalInt(wcStatus['@_revision']);
  if (revision !== undefined) {
    parsed.revision = revision;
  }

  if (changelistName) {
    parsed.changelist = changelistName;
  }

  const commit = parseCommitElement(wcStatus.commit);
  if (commit) {
    parsed.commit = commit;
  }

  const reposStatus = asRecord(entry['repos-status']);
  if (reposStatus) {
    parsed.reposStatus = {
      itemStatus: normalizeStatus(reposStatus['@_item']),
      propsStatus: normalizeStatus(reposStatus['@_props']),
    };
  }

  return parsed;
}

/**
 * Parses the XML output of `svn status --xml` (and optional `-u` / `--no-ignore`).
 */
export function parseSvnStatusXml(xml: string): SvnStatusResult[] {
  const trimmed = xml.trim();
  if (!trimmed) {
    return [];
  }

  const doc = asRecord(xmlParser.parse(trimmed));
  const statusNode = extractRootElement(doc, 'status', 'status');
  if (!statusNode) {
    return [];
  }

  const results: SvnStatusResult[] = [];
  const targets = asArray(statusNode.target);

  for (const rawTarget of targets) {
    const target = asRecord(rawTarget);
    if (!target) {
      continue;
    }

    const entries: SvnStatusEntry[] = [];
    for (const rawEntry of asArray(target.entry)) {
      const parsedEntry = parseStatusEntry(rawEntry);
      if (parsedEntry) {
        entries.push(parsedEntry);
      }
    }

    const against = asRecord(target.against);
    const againstRevision = parseOptionalInt(against?.['@_revision']);

    const targetResult: SvnStatusResult = {
      targetPath: asString(target['@_path']) ?? '.',
      entries,
    };
    if (againstRevision !== undefined) {
      targetResult.againstRevision = againstRevision;
    }
    results.push(targetResult);
  }

  const changelists = asArray(statusNode.changelist);
  if (changelists.length > 0) {
    const fallbackTarget = results[0] ?? { targetPath: '.', entries: [] };
    if (results.length === 0) {
      results.push(fallbackTarget);
    }

    for (const rawChangelist of changelists) {
      const cl = asRecord(rawChangelist);
      if (!cl) {
        continue;
      }
      const clName = asString(cl['@_name']);
      for (const rawEntry of asArray(cl.entry)) {
        const parsedEntry = parseStatusEntry(rawEntry, clName);
        if (parsedEntry) {
          fallbackTarget.entries.push(parsedEntry);
        }
      }
    }
  }

  return results;
}

/**
 * Parses the XML output of `svn info --xml`.
 */
export function parseSvnInfoXml(xml: string): SvnInfoResult[] {
  const trimmed = xml.trim();
  if (!trimmed) {
    return [];
  }

  const doc = asRecord(xmlParser.parse(trimmed));
  const infoNode = extractRootElement(doc, 'info', 'info');
  if (!infoNode) {
    return [];
  }

  const results: SvnInfoResult[] = [];
  for (const rawEntry of asArray(infoNode.entry)) {
    const entry = asRecord(rawEntry);
    if (!entry) {
      continue;
    }

    const rawKind = asString(entry['@_kind']);
    const kind: SvnInfoResult['kind'] =
      rawKind === 'file' || rawKind === 'dir' ? rawKind : 'unknown';

    const repository = asRecord(entry.repository);
    const wcInfo = asRecord(entry['wc-info']);
    const commit = parseCommitElement(entry.commit);

    const info: SvnInfoResult = {
      path: asString(entry['@_path']) ?? '.',
      kind,
      revision: parseOptionalInt(entry['@_revision']) ?? 0,
      url: asString(entry.url) ?? '',
    };

    const relativeUrl = asString(entry['relative-url']);
    if (relativeUrl) {
      info.relativeUrl = relativeUrl;
    }

    const repositoryRoot = asString(repository?.root);
    if (repositoryRoot) {
      info.repositoryRoot = repositoryRoot;
    }

    const repositoryUuid = asString(repository?.uuid);
    if (repositoryUuid) {
      info.repositoryUuid = repositoryUuid;
    }

    const workingCopyRoot = asString(wcInfo?.['wcroot-abspath']);
    if (workingCopyRoot) {
      info.workingCopyRoot = workingCopyRoot;
    }

    if (commit) {
      info.lastChangedRevision = commit.revision;
      if (commit.author) {
        info.lastChangedAuthor = commit.author;
      }
      if (commit.date) {
        info.lastChangedDate = commit.date;
      }
    }

    results.push(info);
  }

  return results;
}

export function parseSingleSvnInfoXml(xml: string): SvnInfoResult | null {
  const items = parseSvnInfoXml(xml);
  return items[0] ?? null;
}

function normalizeLogAction(value: unknown): SvnLogPathAction {
  const str = asString(value);
  if (str === 'A' || str === 'D' || str === 'M' || str === 'R') {
    return str;
  }
  return 'M';
}

function normalizeLogKind(value: unknown): SvnLogPathChange['kind'] {
  const str = asString(value);
  if (str === 'file' || str === 'dir') {
    return str;
  }
  return 'unknown';
}

function extractXmlText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    return String(node);
  }
  const rec = asRecord(node);
  if (!rec) {
    return '';
  }
  return asString(rec['#text']) ?? '';
}

/**
 * Parses the XML output of `svn log --xml` (with optional `-v` paths).
 */
export function parseSvnLogXml(xml: string): SvnLogEntry[] {
  const trimmed = xml.trim();
  if (!trimmed) {
    return [];
  }

  const doc = asRecord(xmlParser.parse(trimmed));
  const logNode = extractRootElement(doc, 'log', 'log');
  if (!logNode) {
    return [];
  }

  const entries: SvnLogEntry[] = [];
  for (const rawEntry of asArray(logNode.logentry)) {
    const entry = asRecord(rawEntry);
    if (!entry) {
      continue;
    }

    const revision = parseOptionalInt(entry['@_revision']);
    if (revision === undefined) {
      continue;
    }

    const pathsContainer = asRecord(entry.paths);
    const paths: SvnLogPathChange[] = [];
    if (pathsContainer) {
      for (const rawPath of asArray(pathsContainer.path)) {
        const pathRec = asRecord(rawPath);
        if (pathRec) {
          const pathText = extractXmlText(pathRec).trim();
          if (!pathText) {
            continue;
          }
          const change: SvnLogPathChange = {
            action: normalizeLogAction(pathRec['@_action']),
            kind: normalizeLogKind(pathRec['@_kind']),
            path: pathText,
          };
          const copyFromPath = asString(pathRec['@_copyfrom-path']);
          if (copyFromPath) {
            change.copyFromPath = copyFromPath;
          }
          const copyFromRev = parseOptionalInt(pathRec['@_copyfrom-rev']);
          if (copyFromRev !== undefined) {
            change.copyFromRev = copyFromRev;
          }
          paths.push(change);
        } else {
          const pathText = extractXmlText(rawPath).trim();
          if (pathText) {
            paths.push({
              action: 'M',
              kind: 'unknown',
              path: pathText,
            });
          }
        }
      }
    }

    entries.push({
      revision,
      author: asString(entry.author) ?? '',
      date: asString(entry.date) ?? '',
      message: extractXmlText(entry.msg),
      paths,
    });
  }

  return entries;
}

/**
 * Parses the XML output of `svn blame --xml`.
 */
export function parseSvnBlameXml(xml: string): SvnBlameLine[] {
  const trimmed = xml.trim();
  if (!trimmed) {
    return [];
  }

  const doc = asRecord(xmlParser.parse(trimmed));
  const blameNode = extractRootElement(doc, 'blame', 'blame');
  if (!blameNode) {
    return [];
  }

  const lines: SvnBlameLine[] = [];
  for (const rawTarget of asArray(blameNode.target)) {
    const target = asRecord(rawTarget);
    if (!target) {
      continue;
    }

    for (const rawEntry of asArray(target.entry)) {
      const entry = asRecord(rawEntry);
      if (!entry) {
        continue;
      }

      const lineNumber = parseOptionalInt(entry['@_line-number']);
      if (lineNumber === undefined) {
        continue;
      }

      const commit = parseCommitElement(entry.commit);
      const line: SvnBlameLine = { lineNumber };
      if (commit) {
        line.revision = commit.revision;
        if (commit.author !== undefined) {
          line.author = commit.author;
        }
        if (commit.date !== undefined) {
          line.date = commit.date;
        }
      }
      lines.push(line);
    }
  }

  return lines;
}

/**
 * Parses the XML output of `svn list --xml`.
 */
export function parseSvnListXml(xml: string): SvnListEntry[] {
  const trimmed = xml.trim();
  if (!trimmed) {
    return [];
  }

  const doc = asRecord(xmlParser.parse(trimmed));
  const listsNode = extractRootElement(doc, 'lists', 'list');
  if (!listsNode) {
    return [];
  }

  const results: SvnListEntry[] = [];
  for (const rawList of asArray(listsNode.list)) {
    const listNode = asRecord(rawList);
    if (!listNode) {
      continue;
    }

    for (const rawEntry of asArray(listNode.entry)) {
      const entry = asRecord(rawEntry);
      if (!entry) {
        continue;
      }

      const name = extractXmlText(entry.name).trim();
      if (!name) {
        continue;
      }

      const kind = asString(entry['@_kind']) === 'dir' ? 'dir' : 'file';
      const item: SvnListEntry = { kind, name };

      const size = parseOptionalInt(entry.size);
      if (size !== undefined) {
        item.size = size;
      }

      const commit = parseCommitElement(entry.commit);
      if (commit) {
        item.commit = commit;
      }

      results.push(item);
    }
  }

  return results;
}

/**
 * Parses the XML output of `svn proplist --xml -v` into a map of property name -> value.
 */
export function parseSvnPropertiesXml(xml: string): Record<string, string> {
  const trimmed = xml.trim();
  if (!trimmed) {
    return {};
  }

  const doc = asRecord(xmlParser.parse(trimmed));
  const propertiesNode = extractRootElement(doc, 'properties', 'properties');
  if (!propertiesNode) {
    return {};
  }

  const result: Record<string, string> = {};
  for (const rawTarget of asArray(propertiesNode.target)) {
    const target = asRecord(rawTarget);
    if (!target) {
      continue;
    }

    for (const rawProp of asArray(target.property)) {
      const prop = asRecord(rawProp);
      if (!prop) {
        continue;
      }
      const name = asString(prop['@_name']);
      if (!name) {
        continue;
      }
      result[name] = extractXmlText(prop);
    }
  }

  return result;
}

/**
 * Parses `<conflict>` artifact metadata from `svn info --xml` for a conflicted working copy item.
 */
export function parseSvnConflictInfoXml(xml: string): SvnConflictArtifacts | null {
  const trimmed = xml.trim();
  if (!trimmed) {
    return null;
  }

  const doc = asRecord(xmlParser.parse(trimmed));
  const infoNode = asRecord(doc?.info);
  if (!infoNode) {
    return null;
  }

  for (const rawEntry of asArray(infoNode.entry)) {
    const entry = asRecord(rawEntry);
    if (!entry) {
      continue;
    }

    const rawConflicts = asArray(entry.conflict);
    const nestedConflicts = asRecord(entry.conflicts);
    if (nestedConflicts) {
      rawConflicts.push(...asArray(nestedConflicts.conflict));
    }

    for (const rawConflict of rawConflicts) {
      const conflict = asRecord(rawConflict);
      if (!conflict) {
        continue;
      }

      const baseFile = extractXmlText(conflict['prev-base-file']).trim() || undefined;
      const mineFile = extractXmlText(conflict['prev-wc-file']).trim() || undefined;
      const theirsFile = extractXmlText(conflict['cur-base-file']).trim() || undefined;
      const rawType = asString(conflict['@_type']);
      const kind: SvnConflictArtifacts['kind'] =
        rawType === 'text' || rawType === 'property' || rawType === 'tree' ? rawType : undefined;

      if (baseFile || mineFile || theirsFile || kind) {
        return {
          baseFile,
          mineFile,
          theirsFile,
          kind,
        };
      }
    }
  }

  return null;
}

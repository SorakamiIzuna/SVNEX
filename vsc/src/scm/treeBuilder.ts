import * as path from 'node:path';
import type { NormalizedSvnEntry } from './repositoryModel';

export interface FolderTreeNode {
  kind: 'folder';
  name: string;
  relativePath: string;
  fsPath: string;
  children: TreeEntryNode[];
  filePaths: string[];
  fileCount: number;
}

export interface FileTreeNode {
  kind: 'file';
  name: string;
  entry: NormalizedSvnEntry;
}

export type TreeEntryNode = FolderTreeNode | FileTreeNode;

interface MutableFolder {
  name: string;
  relativePath: string;
  folders: Map<string, MutableFolder>;
  files: FileTreeNode[];
}

function finalizeNode(wcRoot: string, folder: MutableFolder): FolderTreeNode {
  const folderChildren: FolderTreeNode[] = [];
  for (const sub of folder.folders.values()) {
    folderChildren.push(finalizeNode(wcRoot, sub));
  }

  folderChildren.sort((a, b) => a.name.localeCompare(b.name));
  folder.files.sort((a, b) => a.name.localeCompare(b.name));

  // Compact single-child folder chains (e.g. `02.MiddleTier/01.DataAccessLayer`)
  // just like VS Code Explorer and Git Source Control Tree View.
  if (folder.relativePath && folderChildren.length === 1 && folder.files.length === 0) {
    const onlyChild = folderChildren[0]!;
    return {
      kind: 'folder',
      name: `${folder.name}/${onlyChild.name}`,
      relativePath: onlyChild.relativePath,
      fsPath: onlyChild.fsPath,
      children: onlyChild.children,
      filePaths: onlyChild.filePaths,
      fileCount: onlyChild.fileCount,
    };
  }

  const children: TreeEntryNode[] = [...folderChildren, ...folder.files];
  const filePaths: string[] = [];
  for (const sub of folderChildren) {
    filePaths.push(...sub.filePaths);
  }
  for (const file of folder.files) {
    filePaths.push(file.entry.fsPath);
  }

  return {
    kind: 'folder',
    name: folder.name,
    relativePath: folder.relativePath,
    fsPath: folder.relativePath ? path.join(wcRoot, folder.relativePath) : wcRoot,
    children,
    filePaths,
    fileCount: filePaths.length,
  };
}

/**
 * Builds a compact folder-and-file hierarchy from flat `NormalizedSvnEntry[]` items,
 * sorting folders before files at each level.
 */
export function buildCompactFolderTree(
  wcRoot: string,
  entries: NormalizedSvnEntry[],
): TreeEntryNode[] {
  const root: MutableFolder = {
    name: '',
    relativePath: '',
    folders: new Map(),
    files: [],
  };

  for (const entry of entries) {
    const cleanRel = entry.relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleanRel || cleanRel === '.') {
      root.files.push({
        kind: 'file',
        name: path.basename(wcRoot) || '.',
        entry,
      });
      continue;
    }

    const parts = cleanRel.split('/').filter(Boolean);
    let current = root;
    let accumRel = '';

    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      accumRel = accumRel ? `${accumRel}/${seg}` : seg;
      let next = current.folders.get(seg);
      if (!next) {
        next = {
          name: seg,
          relativePath: accumRel,
          folders: new Map(),
          files: [],
        };
        current.folders.set(seg, next);
      }
      current = next;
    }

    const fileName = parts[parts.length - 1]!;
    current.files.push({
      kind: 'file',
      name: fileName,
      entry,
    });
  }

  return finalizeNode(wcRoot, root).children;
}

import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NormalizedSvnEntry } from '../src/scm/repositoryModel';
import { buildCompactFolderTree, type FolderTreeNode } from '../src/scm/treeBuilder';

function makeNormalized(wcRoot: string, rel: string): NormalizedSvnEntry {
  const fsPath = path.join(wcRoot, ...rel.split('/'));
  return {
    path: fsPath,
    fsPath,
    key: fsPath.toLowerCase(),
    relativePath: rel,
    itemStatus: 'modified',
    propsStatus: 'none',
    wcLocked: false,
    copied: false,
    treeConflicted: false,
  };
}

describe('buildCompactFolderTree', () => {
  const wcRoot = path.resolve('E:/Repo');

  it('compacts single-child folders and sorts folders before files', () => {
    const tree = buildCompactFolderTree(wcRoot, [
      makeNormalized(wcRoot, 'PharMaSoft_UV.sln'),
      makeNormalized(wcRoot, '02.MiddleTier/01.DataAccessLayer/DAL.BanHang/A.cs'),
      makeNormalized(wcRoot, '02.MiddleTier/01.DataAccessLayer/DAL.BanHang/B.cs'),
      makeNormalized(wcRoot, '02.MiddleTier/01.DataAccessLayer/DAL.Kho/K.cs'),
    ]);

    expect(tree).toHaveLength(2);
    const tierFolder = tree[0] as FolderTreeNode;
    expect(tierFolder.kind).toBe('folder');
    expect(tierFolder.name).toBe('02.MiddleTier/01.DataAccessLayer');
    expect(tierFolder.fileCount).toBe(3);
    expect(tierFolder.children.map((c) => c.name)).toEqual(['DAL.BanHang', 'DAL.Kho']);

    const banHang = tierFolder.children[0] as FolderTreeNode;
    expect(banHang.filePaths).toHaveLength(2);
    expect(banHang.children.map((c) => c.name)).toEqual(['A.cs', 'B.cs']);

    expect(tree[1]?.kind).toBe('file');
    expect(tree[1]?.name).toBe('PharMaSoft_UV.sln');
  });
});

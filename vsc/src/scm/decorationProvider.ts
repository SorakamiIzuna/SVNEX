import * as vscode from 'vscode';
import type { SvnItemStatus } from '../svn/types';
import type { NormalizedSvnEntry } from './repositoryModel';

export interface DecorationDescriptor {
  badge: string;
  tooltip: string;
  colorId: string;
  propagate: boolean;
}

export function getDecorationDescriptor(
  itemStatus: SvnItemStatus,
  propsStatus: SvnItemStatus,
  treeConflicted: boolean,
): DecorationDescriptor | undefined {
  if (itemStatus === 'conflicted' || propsStatus === 'conflicted' || treeConflicted) {
    return {
      badge: 'C',
      tooltip: 'Conflicted (SVN)',
      colorId: 'gitDecoration.conflictingResourceForeground',
      propagate: true,
    };
  }

  switch (itemStatus) {
    case 'modified':
      return {
        badge: 'M',
        tooltip: 'Modified (SVN)',
        colorId: 'gitDecoration.modifiedResourceForeground',
        propagate: true,
      };
    case 'added':
      return {
        badge: 'A',
        tooltip: 'Added (SVN)',
        colorId: 'gitDecoration.addedResourceForeground',
        propagate: true,
      };
    case 'deleted':
      return {
        badge: 'D',
        tooltip: 'Deleted (SVN)',
        colorId: 'gitDecoration.deletedResourceForeground',
        propagate: true,
      };
    case 'replaced':
      return {
        badge: 'R',
        tooltip: 'Replaced (SVN)',
        colorId: 'gitDecoration.modifiedResourceForeground',
        propagate: true,
      };
    case 'merged':
      return {
        badge: 'G',
        tooltip: 'Merged (SVN)',
        colorId: 'gitDecoration.modifiedResourceForeground',
        propagate: true,
      };
    case 'missing':
      return {
        badge: '!',
        tooltip: 'Missing (SVN)',
        colorId: 'gitDecoration.deletedResourceForeground',
        propagate: true,
      };
    case 'unversioned':
      return {
        badge: 'U',
        tooltip: 'Unversioned (SVN)',
        colorId: 'gitDecoration.untrackedResourceForeground',
        propagate: true,
      };
    default:
      if (propsStatus !== 'none' && propsStatus !== 'normal') {
        return {
          badge: 'M',
          tooltip: 'Properties Modified (SVN)',
          colorId: 'gitDecoration.modifiedResourceForeground',
          propagate: true,
        };
      }
      return undefined;
  }
}

/**
 * Provides Explorer & Editor Tab badges (`M`, `A`, `D`, `U`, `C`, `!`) across all SVN repositories.
 */
export class SvnFileDecorationProvider implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<
    undefined | vscode.Uri | vscode.Uri[]
  >();
  readonly onDidChangeFileDecorations = this.onDidChangeEmitter.event;

  private readonly entriesByUri = new Map<string, NormalizedSvnEntry>();

  updateFromRepositories(allEntries: NormalizedSvnEntry[]): void {
    this.entriesByUri.clear();
    for (const entry of allEntries) {
      const key = vscode.Uri.file(entry.fsPath).toString();
      this.entriesByUri.set(key, entry);
    }
    this.onDidChangeEmitter.fire(undefined);
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== 'file') {
      return undefined;
    }

    const entry = this.entriesByUri.get(uri.toString());
    if (!entry) {
      return undefined;
    }

    const descriptor = getDecorationDescriptor(
      entry.itemStatus,
      entry.propsStatus,
      entry.treeConflicted,
    );
    if (!descriptor) {
      return undefined;
    }

    const decoration = new vscode.FileDecoration(
      descriptor.badge,
      descriptor.tooltip,
      new vscode.ThemeColor(descriptor.colorId),
    );
    decoration.propagate = descriptor.propagate;
    return decoration;
  }

  dispose(): void {
    this.onDidChangeEmitter.dispose();
  }
}

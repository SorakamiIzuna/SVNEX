import * as vscode from 'vscode';
import { findWorkingCopyRoot } from '../svn/svnFinder';
import { type SvnRunner, decodeSvnTextBuffer, escapeSvnPegPath } from '../svn/svnRunner';

export const SVN_BASE_SCHEME = 'svn-base';
export const SVN_EMPTY_SCHEME = 'svn-empty';

export function toSvnBaseUri(fileUri: vscode.Uri, wcRoot: string): vscode.Uri {
  const query = new URLSearchParams({ wcRoot }).toString();
  return fileUri.with({ scheme: SVN_BASE_SCHEME, query });
}

export function toSvnRevisionUri(
  virtualUri: vscode.Uri,
  wcRoot: string,
  revision: number,
  targetUrl: string,
): vscode.Uri {
  const query = new URLSearchParams({
    wcRoot,
    rev: String(revision),
    targetUrl,
  }).toString();
  return virtualUri.with({ scheme: SVN_BASE_SCHEME, query });
}

export function toSvnEmptyUri(fileUri: vscode.Uri): vscode.Uri {
  return fileUri.with({ scheme: SVN_EMPTY_SCHEME, query: 'empty=1' });
}

/**
 * Provides virtual document content for `svn-base://` (using `svn cat -r BASE`)
 * and `svn-empty://` URIs so Diff views and QuickDiff gutter indicators work seamlessly.
 */
export class SvnContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.onDidChangeEmitter.event;

  constructor(private readonly runner: SvnRunner) {}

  invalidate(fileUri: vscode.Uri, wcRoot: string): void {
    this.onDidChangeEmitter.fire(toSvnBaseUri(fileUri, wcRoot));
  }

  invalidateMany(fileUris: vscode.Uri[], wcRoot: string): void {
    for (const uri of fileUris) {
      this.invalidate(uri, wcRoot);
    }
  }

  async provideTextDocumentContent(
    uri: vscode.Uri,
    token: vscode.CancellationToken,
  ): Promise<string> {
    if (uri.scheme === SVN_EMPTY_SCHEME) {
      return '';
    }

    const fileUri = uri.with({ scheme: 'file', query: '' });
    const fsPath = fileUri.fsPath;
    const params = new URLSearchParams(uri.query);
    const rev = params.get('rev');
    const targetUrl = params.get('targetUrl');
    const wcRoot = params.get('wcRoot') ?? (await findWorkingCopyRoot(fsPath));

    if (!wcRoot) {
      return '';
    }

    try {
      const catTarget = rev && targetUrl ? `${targetUrl}@${rev}` : escapeSvnPegPath(fsPath);
      const result = await this.runner.runBuffer(['cat', '-r', rev ?? 'BASE', catTarget], {
        cwd: wcRoot,
        mode: 'read',
        token,
      });
      return decodeSvnTextBuffer(result.stdoutBuffer);
    } catch {
      // Unversioned, newly added, or non-text entries have no BASE/revision content.
      return '';
    }
  }

  dispose(): void {
    this.onDidChangeEmitter.dispose();
  }
}

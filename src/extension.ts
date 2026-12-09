import * as vscode from 'vscode';
import { registerScmCommands } from './commands/scmCommands';
import { SVN_BASE_SCHEME, SVN_EMPTY_SCHEME, SvnContentProvider } from './scm/contentProvider';
import { SvnFileDecorationProvider } from './scm/decorationProvider';
import { SvnRepositoryManager } from './scm/repositoryManager';
import { SvnExecutableFinder, findWorkingCopyRoot } from './svn/svnFinder';
import { parseSingleSvnInfoXml } from './svn/svnParser';
import { SvnRunner } from './svn/svnRunner';
import { TortoiseLauncher } from './svn/tortoiseLauncher';
import { ChangesTreeProvider } from './views/changesTreeProvider';
import { CommitWebviewProvider } from './views/commitWebviewProvider';
import { GraphWebviewProvider } from './views/graphWebviewProvider';
import { StatusBarController } from './views/statusBarController';

interface ExtensionConfiguration {
  svnPath: string;
  tortoiseProcPath: string;
  commandTimeoutMs: number;
  enableDebugLogging: boolean;
}

function readConfiguration(): ExtensionConfiguration {
  const cfg = vscode.workspace.getConfiguration('svnex');
  return {
    svnPath: cfg.get<string>('svnPath', ''),
    tortoiseProcPath: cfg.get<string>('tortoiseProcPath', ''),
    commandTimeoutMs: cfg.get<number>('commandTimeoutMs', 60_000),
    enableDebugLogging: cfg.get<boolean>('enableDebugLogging', false),
  };
}

/**
 * Activates the SVNEX extension: initializes SVN runner, Activity Bar sidebar
 * (Working Copy commit box, native Changes TreeView, and SVN Commit Graph),
 * Status Bar, Diff/Decorations, and TortoiseSVN quick actions.
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel('SVNEX');
  const finder = new SvnExecutableFinder();

  let cachedSvnPath: string | null | undefined;
  let cachedTortoisePath: string | null | undefined;

  const configWatcher = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('svnex.svnPath')) {
      cachedSvnPath = undefined;
    }
    if (e.affectsConfiguration('svnex.tortoiseProcPath')) {
      cachedTortoisePath = undefined;
    }
  });

  const runner = new SvnRunner({
    getSvnPath: async () => {
      if (cachedSvnPath !== undefined) {
        return cachedSvnPath;
      }
      const cfg = readConfiguration();
      const found = await finder.findSvn({ customSvnPath: cfg.svnPath });
      cachedSvnPath = found?.path ?? null;
      return cachedSvnPath;
    },
    defaultTimeoutMs: readConfiguration().commandTimeoutMs,
    logger: output,
    debugLogging: () => readConfiguration().enableDebugLogging,
  });

  const tortoiseLauncher = new TortoiseLauncher(async () => {
    if (cachedTortoisePath !== undefined) {
      return cachedTortoisePath;
    }
    const cfg = readConfiguration();
    const found = await finder.findTortoiseProc({
      customTortoiseProcPath: cfg.tortoiseProcPath,
    });
    cachedTortoisePath = found?.path ?? null;
    return cachedTortoisePath;
  }, output);

  const contentProvider = new SvnContentProvider(runner);
  const decorationProvider = new SvnFileDecorationProvider();
  const repositoryManager = new SvnRepositoryManager(
    runner,
    contentProvider,
    decorationProvider,
    context.workspaceState,
    output,
  );

  const commitViewProvider = new CommitWebviewProvider(repositoryManager);
  const changesTreeProvider = new ChangesTreeProvider(repositoryManager);
  const changesTreeView = vscode.window.createTreeView(ChangesTreeProvider.viewId, {
    treeDataProvider: changesTreeProvider,
    showCollapseAll: true,
    canSelectMany: true,
  });
  changesTreeProvider.attachTreeView(changesTreeView);

  const graphViewProvider = new GraphWebviewProvider(repositoryManager);
  const statusBarController = new StatusBarController(repositoryManager);

  registerScmCommands(context, repositoryManager, tortoiseLauncher, output);

  const refreshGraphCmd = vscode.commands.registerCommand('svnex.refreshGraph', () =>
    graphViewProvider.refresh(),
  );

  const checkEnvironmentCmd = vscode.commands.registerCommand(
    'svnex.checkEnvironment',
    async () => {
      const cfg = readConfiguration();
      const env = await finder.detectEnvironment({
        customSvnPath: cfg.svnPath,
        customTortoiseProcPath: cfg.tortoiseProcPath,
      });

      const svnSummary = env.svn
        ? `svn ${env.svn.version ?? '(unknown version)'} [${env.svn.source}: ${env.svn.path}]`
        : 'NOT FOUND';
      const tortoiseSummary = env.tortoiseProc
        ? `TortoiseProc [${env.tortoiseProc.source}: ${env.tortoiseProc.path}]`
        : 'NOT FOUND';

      output.appendLine(`[env] ${svnSummary}`);
      output.appendLine(`[env] ${tortoiseSummary}`);

      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const wcRoot = await findWorkingCopyRoot(folder.uri.fsPath);
        if (wcRoot && env.svn) {
          try {
            const infoRes = await runner.run(['info', '--xml', wcRoot], {
              cwd: wcRoot,
              mode: 'read',
            });
            const info = parseSingleSvnInfoXml(infoRes.stdout);
            output.appendLine(
              `[wc] ${wcRoot} -> ${info?.relativeUrl ?? info?.url ?? '(unknown)'} (r${info?.revision ?? '?'})`,
            );
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            output.appendLine(`[wc] ${wcRoot} -> info error: ${msg}`);
          }
        } else {
          output.appendLine(`[wc] ${folder.uri.fsPath} -> not an SVN working copy`);
        }
      }

      if (!env.svn) {
        const action = await vscode.window.showWarningMessage(
          'SVNEX: svn CLI was not found. Configure svnex.svnPath or enable SVN command-line tools.',
          'Show Output',
          'Open Settings',
        );
        if (action === 'Show Output') {
          output.show(true);
        } else if (action === 'Open Settings') {
          await vscode.commands.executeCommand('workbench.action.openSettings', 'svnex.svnPath');
        }
        return;
      }

      vscode.window.showInformationMessage(
        `SVNEX Ready: ${svnSummary}${env.tortoiseProc ? ' + TortoiseSVN' : ''}`,
      );
    },
  );

  const showOutputCmd = vscode.commands.registerCommand('svnex.showOutput', () => {
    output.show(true);
  });

  context.subscriptions.push(
    configWatcher,
    output,
    contentProvider,
    decorationProvider,
    repositoryManager,
    commitViewProvider,
    changesTreeProvider,
    graphViewProvider,
    statusBarController,
    refreshGraphCmd,
    vscode.window.registerWebviewViewProvider(CommitWebviewProvider.viewType, commitViewProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerWebviewViewProvider(GraphWebviewProvider.viewType, graphViewProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.registerTextDocumentContentProvider(SVN_BASE_SCHEME, contentProvider),
    vscode.workspace.registerTextDocumentContentProvider(SVN_EMPTY_SCHEME, contentProvider),
    vscode.window.registerFileDecorationProvider(decorationProvider),
    checkEnvironmentCmd,
    showOutputCmd,
  );

  await repositoryManager.scanWorkspaceFolders();
}

export function deactivate(): void {
  // All subscriptions are disposed automatically via ExtensionContext.
}

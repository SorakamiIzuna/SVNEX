import * as vscode from 'vscode';
import { AiCommitService } from './ai/aiService';
import { CommitHistoryStore } from './ai/commitHistory';
import { DEFAULT_GEMINI_MODEL, GeminiProvider } from './ai/geminiProvider';
import { VscodeLmProvider } from './ai/vscodeLmProvider';
import { registerScmCommands } from './commands/scmCommands';
import { SVN_BASE_SCHEME, SVN_EMPTY_SCHEME, SvnContentProvider } from './scm/contentProvider';
import { SvnFileDecorationProvider } from './scm/decorationProvider';
import { SvnRepositoryManager } from './scm/repositoryManager';
import { SvnAuthManager } from './svn/svnAuth';
import { SvnExecutableFinder, findWorkingCopyRoot } from './svn/svnFinder';
import { parseSingleSvnInfoXml } from './svn/svnParser';
import { SvnRunner } from './svn/svnRunner';
import { TortoiseLauncher } from './svn/tortoiseLauncher';
import { GraphWebviewProvider } from './views/graphWebviewProvider';
import { SvnBlameController } from './views/blameController';
import { StatusBarController } from './views/statusBarController';
import { SvnSidebarProvider } from './views/svnSidebarProvider';
import { registerSvnTimelineProvider } from './views/timelineProvider';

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
 * Activates the SVNEX extension: initializes SVN runner, the Activity Bar sidebar
 * (unified Working Copy commit + changes view, and SVN Commit Graph),
 * Status Bar, Diff/Decorations, and TortoiseSVN quick actions.
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel('SVNEX');
  const finder = new SvnExecutableFinder();
  const authManager = new SvnAuthManager(context.secrets, context.workspaceState, output);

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
    onAuthRequired: (challenge) => authManager.handleAuthChallenge(challenge),
  });

  const geminiProvider = new GeminiProvider(context.secrets, () =>
    vscode.workspace.getConfiguration('svnex.ai').get<string>('geminiModel', DEFAULT_GEMINI_MODEL),
  );
  const vscodeLmProvider = new VscodeLmProvider();
  const aiService = new AiCommitService(runner, geminiProvider, vscodeLmProvider, output);
  const commitHistory = new CommitHistoryStore(context.workspaceState);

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

  const sidebarProvider = new SvnSidebarProvider(
    repositoryManager,
    context.workspaceState,
    aiService,
  );
  const graphViewProvider = new GraphWebviewProvider(repositoryManager);

  // Register sidebar webview providers immediately so UI views are never left blank
  // even if an optional editor integration is unavailable on the current IDE host.
  const sidebarViewRegistration = vscode.window.registerWebviewViewProvider(
    SvnSidebarProvider.viewType,
    sidebarProvider,
    { webviewOptions: { retainContextWhenHidden: true } },
  );
  const graphViewRegistration = vscode.window.registerWebviewViewProvider(
    GraphWebviewProvider.viewType,
    graphViewProvider,
    { webviewOptions: { retainContextWhenHidden: true } },
  );

  const statusBarController = new StatusBarController(repositoryManager);
  let blameController: SvnBlameController | undefined;
  try {
    blameController = new SvnBlameController(repositoryManager);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    output.appendLine(`[blame] BlameController initialization skipped: ${msg}`);
  }
  const timelineDisposable = registerSvnTimelineProvider(repositoryManager, output);

  void vscode.commands.executeCommand('setContext', 'svnex.generatingCommit', false);
  registerScmCommands(context, repositoryManager, tortoiseLauncher, output, {
    aiService,
    geminiProvider,
    commitHistory,
    authManager,
  });

  const setListCmd = vscode.commands.registerCommand('svnex.setViewAsList', () =>
    sidebarProvider.setViewMode('list'),
  );
  const setTreeCmd = vscode.commands.registerCommand('svnex.setViewAsTree', () =>
    sidebarProvider.setViewMode('tree'),
  );
  const toggleViewCmd = vscode.commands.registerCommand('svnex.toggleViewMode', () =>
    sidebarProvider.toggleViewMode(),
  );
  const refreshGraphCmd = vscode.commands.registerCommand('svnex.refreshGraph', () =>
    graphViewProvider.refresh(),
  );
  const searchHistoryCmd = vscode.commands.registerCommand('svnex.searchHistory', () =>
    graphViewProvider.focusSearch(),
  );
  const toggleBlameCmd = vscode.commands.registerCommand('svnex.toggleBlame', () =>
    blameController?.toggle(),
  );
  const showBlameCommitCmd = vscode.commands.registerCommand('svnex.showBlameCommit', () =>
    blameController?.showCurrentLineCommit(),
  );
  const annotateFileCmd = vscode.commands.registerCommand('svnex.annotateFile', () =>
    blameController?.showCurrentLineCommit(),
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
    aiService,
    sidebarProvider,
    graphViewProvider,
    sidebarViewRegistration,
    graphViewRegistration,
    statusBarController,
    ...(blameController ? [blameController] : []),
    timelineDisposable,
    setListCmd,
    setTreeCmd,
    toggleViewCmd,
    refreshGraphCmd,
    searchHistoryCmd,
    toggleBlameCmd,
    showBlameCommitCmd,
    annotateFileCmd,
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

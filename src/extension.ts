import * as vscode from 'vscode';
import { SvnExecutableFinder, findWorkingCopyRoot } from './svn/svnFinder';
import { parseSingleSvnInfoXml } from './svn/svnParser';
import { SvnRunner } from './svn/svnRunner';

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
 * Activates the SVNEX extension (Phase 0 foundation: environment discovery,
 * output logging, and core SVN CLI runner).
 */
export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('SVNEX');
  const finder = new SvnExecutableFinder();

  const runner = new SvnRunner({
    getSvnPath: async () => {
      const cfg = readConfiguration();
      const found = await finder.findSvn({ customSvnPath: cfg.svnPath });
      return found?.path ?? null;
    },
    defaultTimeoutMs: readConfiguration().commandTimeoutMs,
    logger: output,
    debugLogging: () => readConfiguration().enableDebugLogging,
  });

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

  context.subscriptions.push(output, checkEnvironmentCmd, showOutputCmd);
  output.appendLine('[svnex] Extension activated (Phase 0 foundation).');
}

export function deactivate(): void {
  // Cleanup handled via context.subscriptions.
}

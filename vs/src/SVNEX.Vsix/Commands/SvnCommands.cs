using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.Shell;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;
using SVNEX.Vsix.Editor;
using SVNEX.Vsix.Services;
using SVNEX.Vsix.ToolWindows;

namespace SVNEX.Vsix.Commands
{
    internal static class CommandSelectionHelper
    {
        public static async Task<IReadOnlyList<string>> GetSelectedSolutionExplorerPathsAsync()
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var items = await VS.Solutions.GetActiveItemsAsync();
            var paths = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (var item in items)
            {
                var p = item?.FullPath;
                if (!string.IsNullOrWhiteSpace(p) && seen.Add(p!))
                {
                    paths.Add(p!);
                }
            }

            if (paths.Count == 0)
            {
                var doc = await VS.Documents.GetActiveDocumentViewAsync();
                if (!string.IsNullOrWhiteSpace(doc?.FilePath))
                {
                    paths.Add(doc!.FilePath!);
                }
            }

            return paths;
        }

        public static SvnRepositoryService? ResolveRepository(IReadOnlyList<string> paths)
        {
            var mgr = SvnExtensionHost.Instance.RepositoryManager;
            foreach (var p in paths)
            {
                var found = mgr.GetRepositoryForPath(p);
                if (found != null) return found;
            }
            return mgr.GetActiveRepository();
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.OpenWorkingCopyCommandId)]
    internal sealed class OpenWorkingCopyCommand : BaseCommand<OpenWorkingCopyCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            try
            {
                await WorkingCopyToolWindow.ShowAsync();
            }
            catch (System.Exception ex)
            {
                await Community.VisualStudio.Toolkit.VS.MessageBox.ShowErrorAsync("SVNEX: Working Copy Error", ex.ToString());
            }
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.OpenCommitGraphCommandId)]
    internal sealed class OpenCommitGraphCommand : BaseCommand<OpenCommitGraphCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            try
            {
                await CommitGraphToolWindow.ShowAsync();
            }
            catch (System.Exception ex)
            {
                await Community.VisualStudio.Toolkit.VS.MessageBox.ShowErrorAsync("SVNEX: Commit Graph Error", ex.ToString());
            }
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.RefreshCommandId)]
    internal sealed class RefreshCommand : BaseCommand<RefreshCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var repo = SvnExtensionHost.Instance.RepositoryManager.GetActiveRepository();
            if (repo != null) await repo.RefreshAsync();
            else await SvnExtensionHost.Instance.ScanActiveSolutionFoldersAsync();
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.UpdateCommandId)]
    internal sealed class UpdateCommand : BaseCommand<UpdateCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var repo = SvnExtensionHost.Instance.RepositoryManager.GetActiveRepository();
            if (repo == null) return;
            try
            {
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Updating {repo.Label}...");
                await repo.UpdateAsync();
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Updated {repo.Label}.");
            }
            catch (Exception ex)
            {
                await SvnExtensionHost.Instance.HandleErrorAsync(ex, repo);
            }
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.GenerateAiCommitCommandId)]
    internal sealed class GenerateAiCommitCommand : BaseCommand<GenerateAiCommitCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var repo = SvnExtensionHost.Instance.RepositoryManager.GetActiveRepository();
            if (repo == null) return;
            try
            {
                await WorkingCopyToolWindow.ShowAsync();
                var outcome = await SvnExtensionHost.Instance.AiService.GenerateForRepositoryAsync(repo);
                repo.CommitMessage = outcome.Message;
                await VS.StatusBar.ShowMessageAsync($"SVNEX AI: Generated via {outcome.Model}.");
            }
            catch (Exception ex)
            {
                await SvnExtensionHost.Instance.HandleErrorAsync(ex, repo);
            }
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.LinkFolderCommandId)]
    internal sealed class LinkFolderCommand : BaseCommand<LinkFolderCommand>
    {
        protected override Task ExecuteAsync(OleMenuCmdEventArgs e)
            => SvnExtensionHost.Instance.LinkWorkingCopyFlowAsync();
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.CheckoutCommandId)]
    internal sealed class CheckoutCommand : BaseCommand<CheckoutCommand>
    {
        protected override Task ExecuteAsync(OleMenuCmdEventArgs e)
            => SvnExtensionHost.Instance.CheckoutFlowAsync();
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.SwitchBranchCommandId)]
    internal sealed class SwitchBranchCommand : BaseCommand<SwitchBranchCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var repo = SvnExtensionHost.Instance.RepositoryManager.GetActiveRepository();
            if (repo != null) await SvnExtensionHost.Instance.SwitchBranchFlowAsync(repo);
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.CreateBranchOrTagCommandId)]
    internal sealed class CreateBranchOrTagCommand : BaseCommand<CreateBranchOrTagCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var repo = SvnExtensionHost.Instance.RepositoryManager.GetActiveRepository();
            if (repo != null) await SvnExtensionHost.Instance.CreateBranchOrTagFlowAsync(repo);
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.MergeCommandId)]
    internal sealed class MergeCommand : BaseCommand<MergeCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var repo = SvnExtensionHost.Instance.RepositoryManager.GetActiveRepository();
            if (repo != null) await SvnExtensionHost.Instance.MergeFlowAsync(repo);
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ToggleBlameCommandId)]
    internal sealed class ToggleBlameCommand : BaseCommand<ToggleBlameCommand>
    {
        protected override Task ExecuteAsync(OleMenuCmdEventArgs e)
            => SvnBlameState.ToggleBlameAsync();
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.AnnotateLineCommandId)]
    internal sealed class AnnotateLineCommand : BaseCommand<AnnotateLineCommand>
    {
        protected override Task ExecuteAsync(OleMenuCmdEventArgs e)
            => SvnBlameState.ShowCurrentLineCommitAsync();
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.SetGeminiApiKeyCommandId)]
    internal sealed class SetGeminiApiKeyCommand : BaseCommand<SetGeminiApiKeyCommand>
    {
        protected override Task ExecuteAsync(OleMenuCmdEventArgs e)
            => SvnExtensionHost.Instance.SetGeminiApiKeyFlowAsync();
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.SelectGeminiModelCommandId)]
    internal sealed class SelectGeminiModelCommand : BaseCommand<SelectGeminiModelCommand>
    {
        protected override Task ExecuteAsync(OleMenuCmdEventArgs e)
            => SvnExtensionHost.Instance.SelectGeminiModelFlowAsync();
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.CheckEnvironmentCommandId)]
    internal sealed class CheckEnvironmentCommand : BaseCommand<CheckEnvironmentCommand>
    {
        protected override Task ExecuteAsync(OleMenuCmdEventArgs e)
            => SvnExtensionHost.Instance.CheckEnvironmentAsync();
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ShowOutputCommandId)]
    internal sealed class ShowOutputCommand : BaseCommand<ShowOutputCommand>
    {
        protected override Task ExecuteAsync(OleMenuCmdEventArgs e)
            => SvnExtensionHost.Instance.Logger.ShowAsync();
    }

    // Solution Explorer context commands
    [Command(PackageGuids.CommandSetGuidString, PackageIds.ExplorerDiffCommandId)]
    internal sealed class ExplorerDiffCommand : BaseCommand<ExplorerDiffCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var paths = await CommandSelectionHelper.GetSelectedSolutionExplorerPathsAsync();
            var repo = CommandSelectionHelper.ResolveRepository(paths);
            if (repo == null || paths.Count == 0) return;
            await SvnExtensionHost.Instance.DiffService.OpenWorkingCopyDiffAsync(repo, paths[0]);
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ExplorerStageCommandId)]
    internal sealed class ExplorerStageCommand : BaseCommand<ExplorerStageCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var paths = await CommandSelectionHelper.GetSelectedSolutionExplorerPathsAsync();
            var repo = CommandSelectionHelper.ResolveRepository(paths);
            if (repo != null && paths.Count > 0)
            {
                await repo.StageAsync(paths);
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Staged {paths.Count} item(s).");
            }
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ExplorerRevertCommandId)]
    internal sealed class ExplorerRevertCommand : BaseCommand<ExplorerRevertCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var paths = await CommandSelectionHelper.GetSelectedSolutionExplorerPathsAsync();
            var repo = CommandSelectionHelper.ResolveRepository(paths);
            if (repo == null || paths.Count == 0) return;

            var ok = await VS.MessageBox.ShowConfirmAsync("SVNEX — Revert Changes", $"Discard local SVN changes for {paths.Count} selected item(s)?");
            if (ok) await repo.RevertAsync(paths);
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ExplorerAddSvnIgnoreCommandId)]
    internal sealed class ExplorerAddSvnIgnoreCommand : BaseCommand<ExplorerAddSvnIgnoreCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var paths = await CommandSelectionHelper.GetSelectedSolutionExplorerPathsAsync();
            var repo = CommandSelectionHelper.ResolveRepository(paths);
            if (repo == null || paths.Count == 0) return;

            var patterns = paths.Select(p => SvnIgnoreMatcher.FormatSvnIgnorePattern(repo.WcRoot, p));
            var (_, added) = SvnIgnoreMatcher.AppendToSvnIgnoreFile(repo.WcRoot, patterns);
            await repo.ReloadSvnIgnoreAsync();
            await VS.StatusBar.ShowMessageAsync($"SVNEX: Added {added.Count} pattern(s) to .svnignore.");
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ExplorerAddSvnPropIgnoreCommandId)]
    internal sealed class ExplorerAddSvnPropIgnoreCommand : BaseCommand<ExplorerAddSvnPropIgnoreCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var paths = await CommandSelectionHelper.GetSelectedSolutionExplorerPathsAsync();
            var repo = CommandSelectionHelper.ResolveRepository(paths);
            if (repo == null || paths.Count == 0) return;

            try
            {
                var updated = await repo.AddToSvnPropertyIgnoreAsync(paths);
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Updated svn:ignore on {updated.Count} folder(s).");
            }
            catch (Exception ex)
            {
                await SvnExtensionHost.Instance.HandleErrorAsync(ex, repo);
            }
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ExplorerTortoiseCommitCommandId)]
    internal sealed class ExplorerTortoiseCommitCommand : BaseCommand<ExplorerTortoiseCommitCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var paths = await CommandSelectionHelper.GetSelectedSolutionExplorerPathsAsync();
            var repo = CommandSelectionHelper.ResolveRepository(paths);
            await SvnExtensionHost.Instance.LaunchTortoiseAsync(TortoiseCommand.Commit, paths, repo, repo?.CommitMessage);
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ExplorerTortoiseUpdateCommandId)]
    internal sealed class ExplorerTortoiseUpdateCommand : BaseCommand<ExplorerTortoiseUpdateCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var paths = await CommandSelectionHelper.GetSelectedSolutionExplorerPathsAsync();
            var repo = CommandSelectionHelper.ResolveRepository(paths);
            await SvnExtensionHost.Instance.LaunchTortoiseAsync(TortoiseCommand.Update, paths, repo);
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ExplorerTortoiseLogCommandId)]
    internal sealed class ExplorerTortoiseLogCommand : BaseCommand<ExplorerTortoiseLogCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var paths = await CommandSelectionHelper.GetSelectedSolutionExplorerPathsAsync();
            var repo = CommandSelectionHelper.ResolveRepository(paths);
            await SvnExtensionHost.Instance.LaunchTortoiseAsync(TortoiseCommand.Log, paths, repo);
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ExplorerTortoiseDiffCommandId)]
    internal sealed class ExplorerTortoiseDiffCommand : BaseCommand<ExplorerTortoiseDiffCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var paths = await CommandSelectionHelper.GetSelectedSolutionExplorerPathsAsync();
            var repo = CommandSelectionHelper.ResolveRepository(paths);
            await SvnExtensionHost.Instance.LaunchTortoiseAsync(TortoiseCommand.Diff, paths, repo);
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ExplorerTortoiseResolveCommandId)]
    internal sealed class ExplorerTortoiseResolveCommand : BaseCommand<ExplorerTortoiseResolveCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var paths = await CommandSelectionHelper.GetSelectedSolutionExplorerPathsAsync();
            var repo = CommandSelectionHelper.ResolveRepository(paths);
            await SvnExtensionHost.Instance.LaunchTortoiseAsync(TortoiseCommand.Resolve, paths, repo);
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ExplorerTortoiseMergeCommandId)]
    internal sealed class ExplorerTortoiseMergeCommand : BaseCommand<ExplorerTortoiseMergeCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var paths = await CommandSelectionHelper.GetSelectedSolutionExplorerPathsAsync();
            var repo = CommandSelectionHelper.ResolveRepository(paths);
            await SvnExtensionHost.Instance.LaunchTortoiseAsync(TortoiseCommand.Merge, paths, repo);
        }
    }

    [Command(PackageGuids.CommandSetGuidString, PackageIds.ExplorerTortoiseRepoBrowserCommandId)]
    internal sealed class ExplorerTortoiseRepoBrowserCommand : BaseCommand<ExplorerTortoiseRepoBrowserCommand>
    {
        protected override async Task ExecuteAsync(OleMenuCmdEventArgs e)
        {
            var paths = await CommandSelectionHelper.GetSelectedSolutionExplorerPathsAsync();
            var repo = CommandSelectionHelper.ResolveRepository(paths);
            var target = repo?.GetRepositoryInfo()?.Url ?? (paths.Count > 0 ? paths[0] : repo?.WcRoot);
            if (target != null)
            {
                await SvnExtensionHost.Instance.LaunchTortoiseAsync(TortoiseCommand.RepoBrowser, new[] { target }, repo);
            }
        }
    }
}

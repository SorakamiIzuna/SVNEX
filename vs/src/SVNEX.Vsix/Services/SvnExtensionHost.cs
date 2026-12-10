using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using SVNEX.Core.Ai;
using SVNEX.Core.Scm;
using SVNEX.Core.Security;
using SVNEX.Core.Svn;
using SVNEX.Vsix.Dialogs;
using SVNEX.Vsix.Options;

namespace SVNEX.Vsix.Services
{
    /// <summary>
    /// Central singleton orchestrating all SVNEX services inside Visual Studio:
    /// repository discovery, runner, AI commit generation, TortoiseSVN launcher, Diff, and Blame.
    /// </summary>
    public sealed class SvnExtensionHost : IDisposable
    {
        private static readonly Lazy<SvnExtensionHost> LazyInstance = new(() => new SvnExtensionHost());
        public static SvnExtensionHost Instance => LazyInstance.Value;

        private string? _cachedSvnPath;
        private string? _cachedTortoisePath;
        private bool _initialized;

        public VsOutputLogger Logger { get; }
        public DpapiSecretStore SecretStore { get; }
        public JsonStateStore StateStore { get; }
        public SvnExecutableFinder Finder { get; }
        public VsDialogService Dialogs { get; }
        public SvnAuthManager AuthManager { get; }
        public SvnRunner Runner { get; }
        public TortoiseLauncher Tortoise { get; }
        public GeminiProvider Gemini { get; }
        public CommitHistoryStore CommitHistory { get; }
        public AiCommitService AiService { get; }
        public SvnRepositoryManagerService RepositoryManager { get; }
        public VsDiffService DiffService { get; }

        private SvnExtensionHost()
        {
            Logger = new VsOutputLogger();
            SecretStore = new DpapiSecretStore();
            StateStore = new JsonStateStore();
            Finder = new SvnExecutableFinder();
            Dialogs = new VsDialogService();

            AuthManager = new SvnAuthManager(
                SecretStore,
                StateStore,
                Logger,
                Dialogs.PromptCredentialsAsync);

            Runner = new SvnRunner(new SvnRunnerConfig
            {
                GetSvnPathAsync = async token =>
                {
                    if (_cachedSvnPath != null) return _cachedSvnPath;
                    var snap = OptionsProvider.CreateSnapshot();
                    var found = await Finder.FindSvnAsync(new SvnFinderOptions { CustomSvnPath = snap.SvnPath }, token);
                    _cachedSvnPath = found?.Path;
                    return _cachedSvnPath;
                },
                DefaultTimeoutMs = () => OptionsProvider.CreateSnapshot().CommandTimeoutMs,
                Logger = Logger,
                DebugLogging = () => OptionsProvider.CreateSnapshot().EnableDebugLogging,
                OnAuthRequiredAsync = AuthManager.HandleAuthChallengeAsync
            });

            Tortoise = new TortoiseLauncher(async _ =>
            {
                if (_cachedTortoisePath != null) return _cachedTortoisePath;
                var snap = OptionsProvider.CreateSnapshot();
                var found = await Finder.FindTortoiseProcAsync(new SvnFinderOptions { CustomTortoiseProcPath = snap.TortoiseProcPath });
                _cachedTortoisePath = found?.Path;
                return _cachedTortoisePath;
            }, Logger);

            Gemini = new GeminiProvider(
                SecretStore,
                () => OptionsProvider.CreateSnapshot().Ai.GeminiModel);

            CommitHistory = new CommitHistoryStore(StateStore);

            AiService = new AiCommitService(
                Runner,
                Gemini,
                () => OptionsProvider.CreateSnapshot().Ai,
                Logger);

            RepositoryManager = new SvnRepositoryManagerService(
                Runner,
                StateStore,
                OptionsProvider.CreateSnapshot,
                Logger);

            DiffService = new VsDiffService();
        }

        public Task InitializeAsync()
        {
            if (_initialized) return Task.CompletedTask;
            _initialized = true;

            SvnGeneralOptions.Saved += _ =>
            {
                _cachedSvnPath = null;
                _cachedTortoisePath = null;
                RepositoryManager.NotifySettingsChanged();
            };

            VS.Events.SolutionEvents.OnAfterOpenSolution += sln => { _ = ScanActiveSolutionFoldersAsync(); };
            VS.Events.SolutionEvents.OnAfterOpenFolder += folder => { _ = ScanActiveSolutionFoldersAsync(); };
            VS.Events.SolutionEvents.OnAfterCloseSolution += () => { _ = RepositoryManager.ScanFoldersAsync(Array.Empty<string>()); };
            VS.Events.SolutionEvents.OnAfterBackgroundSolutionLoadComplete += () => { _ = ScanActiveSolutionFoldersAsync(); };

            _ = ScanActiveSolutionFoldersAsync();
            return Task.CompletedTask;
        }

        public async Task ScanActiveSolutionFoldersAsync()
        {
            try
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                var folders = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

                var solution = await VS.Solutions.GetCurrentSolutionAsync();
                if (solution != null && !string.IsNullOrWhiteSpace(solution.FullPath))
                {
                    var full = solution.FullPath!;
                    var dir = Directory.Exists(full) ? full : Path.GetDirectoryName(full);
                    if (!string.IsNullOrWhiteSpace(dir))
                    {
                        folders.Add(dir!);
                    }
                }

                var projects = await VS.Solutions.GetAllProjectsAsync();
                foreach (var proj in projects)
                {
                    if (!string.IsNullOrWhiteSpace(proj.FullPath))
                    {
                        var dir = Path.GetDirectoryName(proj.FullPath);
                        if (!string.IsNullOrWhiteSpace(dir))
                        {
                            folders.Add(dir!);
                        }
                    }
                }

                await RepositoryManager.ScanFoldersAsync(folders);
            }
            catch (Exception ex)
            {
                Logger.AppendLine($"[discovery] Scan error: {ex.Message}");
            }
        }

        public async Task CheckEnvironmentAsync()
        {
            var snap = OptionsProvider.CreateSnapshot();
            var env = await Finder.DetectEnvironmentAsync(new SvnFinderOptions
            {
                CustomSvnPath = snap.SvnPath,
                CustomTortoiseProcPath = snap.TortoiseProcPath
            });

            var svnSummary = env.Svn != null
                ? $"svn {env.Svn.Version ?? "(unknown)"} [{env.Svn.Source}: {env.Svn.Path}]"
                : "NOT FOUND";
            var tortoiseSummary = env.TortoiseProc != null
                ? $"TortoiseProc [{env.TortoiseProc.Source}: {env.TortoiseProc.Path}]"
                : "NOT FOUND";

            Logger.AppendLine($"[env] {svnSummary}");
            Logger.AppendLine($"[env] {tortoiseSummary}");

            if (env.Svn == null)
            {
                await VS.MessageBox.ShowWarningAsync(
                    "SVNEX Environment Check",
                    "svn.exe was not found. Install TortoiseSVN/SlikSVN CLI tools or set SVN CLI Path under Tools -> Options -> SVNEX.");
                await Logger.ShowAsync();
                return;
            }

            await VS.MessageBox.ShowAsync(
                "SVNEX Environment Check",
                $"SVNEX Ready!\n\nSVN: {svnSummary}\nTortoiseSVN: {tortoiseSummary}\nActive Working Copies: {RepositoryManager.GetRepositories().Count}");
        }

        public async Task HandleErrorAsync(Exception ex, SvnRepositoryService? repo = null)
        {
            if (ex is SvnCommandError svnErr)
            {
                if (svnErr.Code == SvnErrorCode.Cancelled) return;

                if (svnErr.Code == SvnErrorCode.WcLocked && repo != null)
                {
                    var confirmed = await VS.MessageBox.ShowConfirmAsync(
                        "SVNEX — Working Copy Locked",
                        "SVN working copy is locked. Run SVN Cleanup now?");
                    if (confirmed)
                    {
                        await repo.CleanupAsync();
                    }
                    return;
                }

                if (svnErr.Code == SvnErrorCode.AuthRequired)
                {
                    var realm = SvnRunner.ExtractSvnAuthRealm(svnErr.Stderr);
                    var retryCreds = await AuthManager.PromptUserForCredentialsAsync(repo?.WcRoot ?? "svn", realm, afterFailure: true);
                    if (retryCreds != null && repo != null)
                    {
                        await repo.RefreshAsync();
                    }
                    return;
                }

                if (svnErr.Code == SvnErrorCode.SslUntrusted && repo != null)
                {
                    var openTortoise = await VS.MessageBox.ShowConfirmAsync(
                        "SVNEX — SSL Certificate",
                        "SVN server SSL certificate verification failed. Open TortoiseSVN Log to accept the certificate?");
                    if (openTortoise)
                    {
                        await LaunchTortoiseAsync(TortoiseCommand.Log, new[] { repo.WcRoot }, repo);
                    }
                    return;
                }

                if (repo != null && (svnErr.Stderr.IndexOf("out of date", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                     svnErr.Stderr.Contains("E155011") || svnErr.Stderr.Contains("E160028")))
                {
                    var runUpdate = await VS.MessageBox.ShowConfirmAsync(
                        "SVNEX — Working Copy Out of Date",
                        "Commit failed because the working copy is out of date. Run SVN Update now?");
                    if (runUpdate)
                    {
                        await repo.UpdateAsync();
                    }
                    return;
                }

                Logger.AppendLine($"[error] {svnErr.Message}");
                await VS.MessageBox.ShowErrorAsync("SVNEX Error", svnErr.Message);
                return;
            }

            if (ex is AiGenerationError aiErr)
            {
                if (aiErr.Code == AiErrorCode.Cancelled) return;

                if (aiErr.Code == AiErrorCode.MissingApiKey || aiErr.Code == AiErrorCode.InvalidApiKey)
                {
                    var setNow = await VS.MessageBox.ShowConfirmAsync(
                        "SVNEX AI",
                        $"{aiErr.Message}\n\nDo you want to enter your Gemini API Key now?");
                    if (setNow)
                    {
                        await SetGeminiApiKeyFlowAsync();
                    }
                    return;
                }

                Logger.AppendLine($"[ai error] {aiErr.Message}");
                await VS.MessageBox.ShowErrorAsync("SVNEX AI Error", aiErr.Message);
                return;
            }

            Logger.AppendLine($"[error] {ex.Message}");
            await VS.MessageBox.ShowErrorAsync("SVNEX Error", ex.Message);
        }

        public async Task<bool> SetGeminiApiKeyFlowAsync()
        {
            var existing = Gemini.GetApiKey();
            var entered = await Dialogs.PromptGeminiApiKeyAsync(existing);
            if (entered == null) return false;
            Gemini.SetApiKey(entered);
            await VS.StatusBar.ShowMessageAsync("SVNEX: Gemini API Key saved securely.");
            return true;
        }

        public async Task SelectGeminiModelFlowAsync()
        {
            var current = OptionsProvider.CreateSnapshot().Ai.GeminiModel;
            var picked = await Dialogs.PickGeminiModelAsync(Gemini, current);
            if (picked == null) return;
            var opts = await SvnAiOptions.GetLiveInstanceAsync();
            opts.GeminiModel = picked;
            await opts.SaveAsync();
            await VS.StatusBar.ShowMessageAsync($"SVNEX: Gemini model set to {picked}");
        }

        public async Task LaunchTortoiseAsync(TortoiseCommand command, IReadOnlyList<string> targets, SvnRepositoryService? repo = null, string? commitMsg = null)
        {
            try
            {
                var list = targets.Count > 0 ? targets : (repo != null ? new[] { repo.WcRoot } : Array.Empty<string>());
                await Tortoise.LaunchAsync(new TortoiseLaunchOptions
                {
                    Command = command,
                    Targets = list,
                    CommitMessage = commitMsg ?? repo?.CommitMessage,
                    Cwd = repo?.WcRoot
                });
            }
            catch (Exception ex)
            {
                await HandleErrorAsync(ex, repo);
            }
        }

        public async Task LinkWorkingCopyFlowAsync()
        {
            var folder = await Dialogs.PromptFolderBrowserAsync("Select an SVN Working Copy folder (contains .svn)");
            if (string.IsNullOrWhiteSpace(folder)) return;

            var repo = await RepositoryManager.AddLinkedFolderAsync(folder!);
            if (repo == null)
            {
                await VS.MessageBox.ShowWarningAsync("SVNEX", $"No SVN working copy (.svn) found in:\n{folder}");
                return;
            }
            await VS.StatusBar.ShowMessageAsync($"SVNEX: Linked {repo.Label}");
        }

        public async Task CheckoutFlowAsync()
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var initialDir = RepositoryManager.GetActiveRepository()?.WcRoot is string activeRoot
                ? Path.GetDirectoryName(activeRoot) ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
                : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

            var dlg = new SvnCheckoutDialog(initialDir);
            if (dlg.ShowModal() != true) return;

            try
            {
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Checking out {dlg.RepositoryUrl}...");
                await RepositoryManager.CheckoutRepositoryAsync(dlg.RepositoryUrl, dlg.TargetDirectory);
                await RepositoryManager.AddLinkedFolderAsync(dlg.TargetDirectory);
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Checked out to {dlg.TargetDirectory}");
            }
            catch (Exception ex)
            {
                await HandleErrorAsync(ex);
            }
        }

        public async Task SwitchBranchFlowAsync(SvnRepositoryService repo)
        {
            try
            {
                var url = await Dialogs.PickBranchOrTagUrlAsync(repo, "SVN Switch Branch / Tag");
                if (string.IsNullOrWhiteSpace(url)) return;

                await VS.StatusBar.ShowMessageAsync($"SVNEX: Switching to {url}...");
                await repo.SwitchBranchAsync(url!);
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Switched to {repo.GetBranchLabel()}");
            }
            catch (Exception ex)
            {
                await HandleErrorAsync(ex, repo);
            }
        }

        public async Task CreateBranchOrTagFlowAsync(SvnRepositoryService repo)
        {
            var info = repo.GetRepositoryInfo();
            if (info == null || string.IsNullOrWhiteSpace(info.RepositoryRoot) || string.IsNullOrWhiteSpace(info.Url))
            {
                await VS.MessageBox.ShowWarningAsync("SVNEX", "Repository URL info is not available yet. Try refreshing first.");
                return;
            }

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var dlg = new SvnCreateBranchOrTagDialog(repo.GetBranchLabel());
            if (dlg.ShowModal() != true) return;

            try
            {
                var destUrl = RepositoryModel.BuildBranchOrTagUrl(info.RepositoryRoot!, dlg.IsTag, dlg.BranchOrTagName);
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Creating {(dlg.IsTag ? "tag" : "branch")} {dlg.BranchOrTagName}...");
                await repo.CreateBranchOrTagAsync(info.Url, destUrl, dlg.CommitMessage);
                await VS.MessageBox.ShowAsync("SVNEX", $"Created {(dlg.IsTag ? "tag" : "branch")}:\n{destUrl}");
            }
            catch (Exception ex)
            {
                await HandleErrorAsync(ex, repo);
            }
        }

        public async Task MergeFlowAsync(SvnRepositoryService repo)
        {
            try
            {
                var sourceUrl = await Dialogs.PickBranchOrTagUrlAsync(repo, "SVN Merge — Select Source Branch / Tag");
                if (string.IsNullOrWhiteSpace(sourceUrl)) return;

                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                var dlg = new SvnMergeOptionsDialog(sourceUrl!);
                if (dlg.ShowModal() != true) return;

                var revArgs = RepositoryModel.ParseRevisionRangeInput(dlg.RevisionInput);
                await VS.StatusBar.ShowMessageAsync("SVNEX: Running svn merge...");
                var output = await repo.MergeAsync(sourceUrl!, revArgs, dlg.DryRun);
                Logger.AppendLine($"[merge{(dlg.DryRun ? " dry-run" : "")}] {sourceUrl}\n{output}");

                var summary = string.IsNullOrWhiteSpace(output) ? "Merge completed with no textual changes." : output;
                await VS.MessageBox.ShowAsync("SVN Merge Result", summary);
            }
            catch (Exception ex)
            {
                await HandleErrorAsync(ex, repo);
            }
        }

        public Task OpenThreeWayMergeAsync(SvnRepositoryService? repo, string fsPath)
            => ToolWindows.MergeEditorToolWindow.OpenAsync(repo, fsPath);

        public void Dispose()
        {
            AiService.Dispose();
            RepositoryManager.Dispose();
            DiffService.Dispose();
        }
    }
}

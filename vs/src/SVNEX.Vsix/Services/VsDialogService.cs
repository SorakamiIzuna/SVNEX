using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.Shell;
using SVNEX.Core.Ai;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;
using SVNEX.Vsix.Dialogs;
using SVNEX.Vsix.Options;

namespace SVNEX.Vsix.Services
{
    public sealed class VsDialogService
    {
        public async Task<SvnCredentials?> PromptCredentialsAsync(
            string cwd,
            string? realm,
            string defaultUsername,
            bool afterFailure,
            CancellationToken token)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(token);
            var title = string.IsNullOrWhiteSpace(realm) ? "SVN Authentication Required" : $"SVN Sign In — {realm}";
            var prompt = afterFailure
                ? "Authentication failed. Enter your SVN credentials:"
                : "Enter your SVN credentials:";

            var dlg = new SvnCredentialsDialog(title, prompt, defaultUsername);
            return dlg.ShowModal() == true ? dlg.ResultCredentials : null;
        }

        public async Task<string?> PromptFolderBrowserAsync(string description, string? initialPath = null)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            using var dlg = new System.Windows.Forms.FolderBrowserDialog
            {
                Description = description,
                SelectedPath = !string.IsNullOrEmpty(initialPath) && Directory.Exists(initialPath)
                    ? initialPath
                    : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
            };
            return dlg.ShowDialog() == System.Windows.Forms.DialogResult.OK ? dlg.SelectedPath : null;
        }

        public async Task<string?> PromptGeminiApiKeyAsync(string? existingKey)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var prompt = existingKey != null
                ? "Enter a new Google Gemini API Key (leave empty to keep current or use Clear API Key):"
                : "Enter your Google Gemini API Key (stored encrypted via Windows DPAPI):";
            var dlg = new SvnTextInputDialog("SVNEX AI — Set Gemini API Key", prompt, isPassword: true);
            if (dlg.ShowModal() != true)
            {
                return null;
            }
            return string.IsNullOrWhiteSpace(dlg.InputValue) ? null : dlg.InputValue.Trim();
        }

        public async Task<string?> PickGeminiModelAsync(GeminiProvider provider, string currentModel)
        {
            var (models, fromApi) = await provider.ListAvailableModelsAsync();
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();

            var choices = models.Select(m =>
                new PickerChoice<string>(
                    m.Id == currentModel ? $"{m.Label} (current)" : m.Label,
                    m.Description ?? string.Empty,
                    m.Id)).ToList();

            var sourceHint = fromApi ? "Live models from Gemini API" : "Curated Gemini models";
            var dlg = new SvnPickerDialog<string>(
                "Select Gemini Model",
                $"{sourceHint} — double-click a model or enter a custom model ID below:",
                choices,
                allowFilter: true,
                customInputLabel: "Or enter custom Gemini model ID:",
                initialCustomInput: string.Empty);

            if (dlg.ShowModal() != true)
            {
                return null;
            }

            if (!string.IsNullOrWhiteSpace(dlg.CustomText))
            {
                return dlg.CustomText!.Trim();
            }

            return dlg.SelectedChoice?.Value;
        }

        public async Task<string?> PickRecentCommitMessageAsync(SvnRepositoryService repo, CommitHistoryStore historyStore)
        {
            var localMessages = historyStore.GetMessages(repo.WcRoot);
            var remoteMessages = new List<SvnLogEntry>();
            try
            {
                var (entries, _) = await repo.GetLogAsync(15);
                remoteMessages.AddRange(entries.Where(e => !string.IsNullOrWhiteSpace(e.Message)));
            }
            catch
            {
                // Local history still available when offline.
            }

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var choices = new List<PickerChoice<string>>();
            var seen = new HashSet<string>(StringComparer.Ordinal);

            foreach (var msg in localMessages)
            {
                if (seen.Add(msg))
                {
                    var firstLine = msg.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? msg;
                    choices.Add(new PickerChoice<string>(firstLine, "Recent local commit", msg));
                }
            }

            foreach (var entry in remoteMessages)
            {
                var trimmed = entry.Message.Trim();
                if (seen.Add(trimmed))
                {
                    var firstLine = trimmed.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? trimmed;
                    choices.Add(new PickerChoice<string>(firstLine, $"r{entry.Revision} • {entry.Author}", trimmed));
                }
            }

            if (choices.Count == 0)
            {
                await VS.MessageBox.ShowAsync("SVNEX", "No recent commit messages found.");
                return null;
            }

            var dlg = new SvnPickerDialog<string>("Recent Commit Messages", "Select a commit message to reuse:", choices);
            return dlg.ShowModal() == true ? dlg.SelectedChoice?.Value : null;
        }

        public async Task<string?> PickBranchOrTagUrlAsync(SvnRepositoryService repo, string title)
        {
            var listing = await repo.ListBranchesAndTagsAsync();
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();

            var choices = new List<PickerChoice<string>>();
            var repoRoot = listing.RepoRoot;
            if (!string.IsNullOrWhiteSpace(repoRoot))
            {
                if (listing.HasTrunk)
                {
                    var trunkUrl = RepositoryModel.EncodeRepoUrlSubpath(repoRoot!, "trunk");
                    choices.Add(new PickerChoice<string>(
                        "trunk",
                        listing.CurrentUrl == trunkUrl ? $"(current) {trunkUrl}" : trunkUrl,
                        trunkUrl));
                }
                foreach (var b in listing.Branches)
                {
                    var url = RepositoryModel.EncodeRepoUrlSubpath(repoRoot!, $"branches/{b}");
                    choices.Add(new PickerChoice<string>(
                        $"branches/{b}",
                        listing.CurrentUrl == url ? $"(current) {url}" : url,
                        url));
                }
                foreach (var t in listing.tagsSafe())
                {
                    var url = RepositoryModel.EncodeRepoUrlSubpath(repoRoot!, $"tags/{t}");
                    choices.Add(new PickerChoice<string>(
                        $"tags/{t}",
                        listing.CurrentUrl == url ? $"(current) {url}" : url,
                        url));
                }
            }

            var dlg = new SvnPickerDialog<string>(
                title,
                "Choose a branch/tag or enter a custom SVN URL (^/relative or full URL):",
                choices,
                allowFilter: true,
                customInputLabel: "Custom SVN URL (optional):",
                initialCustomInput: string.Empty);

            if (dlg.ShowModal() != true)
            {
                return null;
            }

            if (!string.IsNullOrWhiteSpace(dlg.CustomText))
            {
                var clean = dlg.CustomText!.Trim();
                if (clean.StartsWith("^/", StringComparison.Ordinal) && !string.IsNullOrWhiteSpace(repoRoot))
                {
                    return RepositoryModel.EncodeRepoUrlSubpath(repoRoot!, clean.Substring(2));
                }
                return clean;
            }

            return dlg.SelectedChoice?.Value;
        }
    }

    internal static class BranchListingHelpers
    {
        public static IReadOnlyList<string> tagsSafe(this BranchTagListing listing)
            => listing.Tags ?? Array.Empty<string>();
    }
}

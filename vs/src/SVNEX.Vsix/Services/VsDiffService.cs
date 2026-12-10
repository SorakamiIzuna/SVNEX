using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;

namespace SVNEX.Vsix.Services
{
    /// <summary>
    /// Opens native Visual Studio side-by-side Diff views (<see cref="IVsDifferenceService"/>)
    /// for Working Copy vs BASE, historical revision diffs, and conflict mine/theirs comparisons.
    /// </summary>
    public sealed class VsDiffService : IDisposable
    {
        private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);
        private readonly string _tempDir;

        public VsDiffService()
        {
            _tempDir = Path.Combine(Path.GetTempPath(), "svnex-vs-diff");
            Directory.CreateDirectory(_tempDir);
        }

        public async Task OpenWorkingCopyDiffAsync(SvnRepositoryService repo, string fsPath)
        {
            var entry = repo.FindEntryByPath(fsPath);
            var rel = entry?.RelativePath ?? Path.GetFileName(fsPath);

            if (entry == null || entry.ItemStatus == SvnItemStatus.Unversioned)
            {
                await OpenFileAsync(fsPath);
                return;
            }

            if (entry.ItemStatus == SvnItemStatus.Added)
            {
                var emptyLeft = CreateTempFile(Path.GetFileName(fsPath), string.Empty);
                await OpenDifferenceWindowAsync(
                    emptyLeft,
                    fsPath,
                    $"{rel} (Added)",
                    $"Added: {fsPath}",
                    "(Empty)",
                    $"{rel} (Working Copy)",
                    __VSDIFFSERVICEOPTIONS.VSDIFFOPT_LeftFileIsTemporary);
                return;
            }

            var baseText = await repo.GetBaseContentTextAsync(fsPath);
            var baseLeft = CreateTempFile(Path.GetFileName(fsPath), baseText);

            if (entry.ItemStatus == SvnItemStatus.Deleted || entry.ItemStatus == SvnItemStatus.Missing)
            {
                var emptyRight = CreateTempFile(Path.GetFileName(fsPath), string.Empty);
                await OpenDifferenceWindowAsync(
                    baseLeft,
                    emptyRight,
                    $"{rel} (Deleted)",
                    $"Deleted: {fsPath}",
                    $"{rel} (BASE)",
                    "(Deleted)",
                    __VSDIFFSERVICEOPTIONS.VSDIFFOPT_LeftFileIsTemporary | __VSDIFFSERVICEOPTIONS.VSDIFFOPT_RightFileIsTemporary);
                return;
            }

            await OpenDifferenceWindowAsync(
                baseLeft,
                fsPath,
                $"{rel} (BASE <-> Working Copy)",
                $"SVN BASE vs Working Copy: {fsPath}",
                $"{rel} (BASE)",
                $"{rel} (Working Copy)",
                __VSDIFFSERVICEOPTIONS.VSDIFFOPT_LeftFileIsTemporary);
        }

        public async Task OpenRevisionDiffAsync(SvnRepositoryService repo, SvnLogPathChange change, int revision)
        {
            if (change.Kind == SvnNodeKind.Dir)
            {
                await VS.MessageBox.ShowAsync("SVNEX", $"Directory {change.Action} at r{revision}: {change.Path}");
                return;
            }

            var info = repo.GetRepositoryInfo();
            var repoRoot = info?.RepositoryRoot ?? info?.Url;
            if (string.IsNullOrWhiteSpace(repoRoot))
            {
                return;
            }

            var targetUrl = RepositoryModel.EncodeRepoUrlSubpath(repoRoot!, change.Path);
            var prevRev = change.CopyFromRev ?? Math.Max(1, revision - 1);
            var fileName = Path.GetFileName(change.Path.Replace('/', Path.DirectorySeparatorChar));
            if (string.IsNullOrEmpty(fileName)) fileName = "diff.txt";

            string leftContent;
            string rightContent;
            string leftLabel;
            string rightLabel;
            string caption;

            if (change.Action == SvnLogPathAction.A && string.IsNullOrEmpty(change.CopyFromPath))
            {
                leftContent = string.Empty;
                rightContent = await repo.GetRevisionContentTextAsync(targetUrl, revision);
                leftLabel = "(Empty)";
                rightLabel = $"{fileName} (r{revision})";
                caption = $"{fileName} (Added in r{revision})";
            }
            else if (change.Action == SvnLogPathAction.D)
            {
                var delPrev = Math.Max(1, revision - 1);
                leftContent = await repo.GetRevisionContentTextAsync(targetUrl, delPrev);
                rightContent = string.Empty;
                leftLabel = $"{fileName} (r{delPrev})";
                rightLabel = "(Deleted)";
                caption = $"{fileName} (Deleted in r{revision})";
            }
            else if (revision <= 1 && string.IsNullOrEmpty(change.CopyFromPath))
            {
                leftContent = string.Empty;
                rightContent = await repo.GetRevisionContentTextAsync(targetUrl, revision);
                leftLabel = "(Empty)";
                rightLabel = $"{fileName} (r{revision})";
                caption = $"{fileName} (r{revision})";
            }
            else
            {
                var prevUrl = RepositoryModel.EncodeRepoUrlSubpath(repoRoot!, change.CopyFromPath ?? change.Path);
                leftContent = await repo.GetRevisionContentTextAsync(prevUrl, prevRev);
                rightContent = await repo.GetRevisionContentTextAsync(targetUrl, revision);
                leftLabel = $"{fileName} (r{prevRev})";
                rightLabel = $"{fileName} (r{revision})";
                caption = $"{fileName} (r{prevRev} <-> r{revision})";
            }

            var leftFile = CreateTempFile(fileName, leftContent);
            var rightFile = CreateTempFile(fileName, rightContent);

            await OpenDifferenceWindowAsync(
                leftFile,
                rightFile,
                caption,
                change.Path,
                leftLabel,
                rightLabel,
                __VSDIFFSERVICEOPTIONS.VSDIFFOPT_LeftFileIsTemporary | __VSDIFFSERVICEOPTIONS.VSDIFFOPT_RightFileIsTemporary);
        }

        public async Task OpenConflictDiffAsync(SvnRepositoryService repo, string fsPath)
        {
            var artifacts = await repo.GetConflictArtifactsAsync(fsPath);
            if (artifacts == null || (string.IsNullOrEmpty(artifacts.TheirsFile) && string.IsNullOrEmpty(artifacts.BaseFile)))
            {
                await OpenFileAsync(fsPath);
                return;
            }

            var leftPath = artifacts.TheirsFile ?? artifacts.BaseFile!;
            var rightPath = artifacts.MineFile ?? fsPath;
            var fileName = Path.GetFileName(fsPath);
            var leftLabel = artifacts.TheirsRevision.HasValue
                ? $"{fileName} (Theirs r{artifacts.TheirsRevision})"
                : $"{fileName} (Theirs)";
            var rightLabel = $"{fileName} (Mine / Working)";

            await OpenDifferenceWindowAsync(
                leftPath,
                rightPath,
                $"{fileName} (Conflict: Theirs vs Mine)",
                fsPath,
                leftLabel,
                rightLabel,
                0);
        }

        public async Task OpenFileAsync(string fsPath)
        {
            if (File.Exists(fsPath))
            {
                await VS.Documents.OpenAsync(fsPath);
            }
        }

        private async Task OpenDifferenceWindowAsync(
            string leftFile,
            string rightFile,
            string caption,
            string tooltip,
            string leftLabel,
            string rightLabel,
            __VSDIFFSERVICEOPTIONS options)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var diffService = await VS.GetServiceAsync<SVsDifferenceService, IVsDifferenceService>();
            diffService?.OpenComparisonWindow2(
                leftFile,
                rightFile,
                caption,
                tooltip,
                leftLabel,
                rightLabel,
                string.Empty,
                string.Empty,
                (uint)options);
        }

        private string CreateTempFile(string originalFileName, string content)
        {
            var safeName = string.IsNullOrWhiteSpace(originalFileName) ? "diff.txt" : Path.GetFileName(originalFileName);
            var subDir = Path.Combine(_tempDir, Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(subDir);
            var path = Path.Combine(subDir, safeName);
            File.WriteAllText(path, content ?? string.Empty, Utf8NoBom);
            return path;
        }

        public void Dispose()
        {
            try
            {
                if (Directory.Exists(_tempDir))
                {
                    Directory.Delete(_tempDir, recursive: true);
                }
            }
            catch
            {
                // Best-effort cleanup of temp diffs.
            }
        }
    }
}

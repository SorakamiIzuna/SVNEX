using System;
using System.IO;
using System.Linq;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;
using Xunit;

namespace SVNEX.Core.Tests
{
    public class RepositoryModelAndTreeTests
    {
        [Fact]
        public void ClassifyStageAndResolveCommitTargets_WorksLikeGit()
        {
            var root = Path.Combine(Path.GetTempPath(), "wc-" + Guid.NewGuid().ToString("N"));
            var model = new RepositoryModel(root);
            model.UpdateInfo(new SvnInfoResult { RelativeUrl = "^/branches/feature-x", Url = "https://svn/repo/branches/feature-x" });
            Assert.Equal("branches/feature-x", model.GetBranchLabel());

            model.UpdateEntries(new[]
            {
                new SvnStatusEntry { Path = "a.cs", ItemStatus = SvnItemStatus.Modified },
                new SvnStatusEntry { Path = "b.cs", ItemStatus = SvnItemStatus.Added },
                new SvnStatusEntry { Path = "temp.txt", ItemStatus = SvnItemStatus.Unversioned },
                new SvnStatusEntry { Path = "gone.cs", ItemStatus = SvnItemStatus.Missing }
            });

            var grouped = model.ClassifyEntries();
            Assert.Equal(2, grouped.Changes.Count);
            Assert.Empty(grouped.Staged);
            Assert.Single(grouped.Unversioned);
            Assert.Single(grouped.Missing);

            var promptRes = model.ResolveCommitTargets(SmartCommitMode.Prompt);
            Assert.Equal(CommitTargetResolutionKind.NeedsConfirmation, promptRes.Kind);

            model.StagePaths(new[] { Path.Combine(root, "a.cs") });
            var stagedRes = model.ResolveCommitTargets(SmartCommitMode.Prompt);
            Assert.Equal(CommitTargetResolutionKind.Targets, stagedRes.Kind);
            Assert.Equal("staged", stagedRes.Source);
            Assert.Single(stagedRes.Paths!);
        }

        [Fact]
        public void BuildCompactFolderTree_CompactsSingleChildChains()
        {
            var root = Path.Combine(Path.GetTempPath(), "tree-wc");
            var model = new RepositoryModel(root);
            model.UpdateEntries(new[]
            {
                new SvnStatusEntry { Path = @"src\Core\Models\Item.cs", ItemStatus = SvnItemStatus.Modified },
                new SvnStatusEntry { Path = @"src\Core\Models\User.cs", ItemStatus = SvnItemStatus.Added },
                new SvnStatusEntry { Path = "README.md", ItemStatus = SvnItemStatus.Modified }
            });

            var tree = TreeBuilder.BuildCompactFolderTree(root, model.ClassifyEntries().Changes);
            Assert.Equal(2, tree.Count);
            var folder = Assert.IsType<FolderTreeNode>(tree[0]);
            Assert.Equal("src/Core/Models", folder.Name);
            Assert.Equal(2, folder.FileCount);
            var rootFile = Assert.IsType<FileTreeNode>(tree[1]);
            Assert.Equal("README.md", rootFile.Name);
        }

        [Fact]
        public void ParseRevisionRangeInput_HandlesCommonFormats()
        {
            Assert.Empty(RepositoryModel.ParseRevisionRangeInput("   "));
            Assert.Equal(new[] { "-c", "120,125" }, RepositoryModel.ParseRevisionRangeInput("r120, r125"));
            Assert.Equal(new[] { "-c", "115-120" }, RepositoryModel.ParseRevisionRangeInput("115-120"));
            Assert.Equal(new[] { "-r", "114:120" }, RepositoryModel.ParseRevisionRangeInput("114:120"));
            Assert.Throws<FormatException>(() => RepositoryModel.ParseRevisionRangeInput("invalid"));
        }
    }
}

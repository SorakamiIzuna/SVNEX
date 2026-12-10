using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using SVNEX.Core.Scm;
using SVNEX.Core.Security;
using SVNEX.Core.Svn;
using Xunit;

namespace SVNEX.Core.Tests
{
    public class SvnRunnerAndTortoiseTests
    {
        [Fact]
        public void DecodeSvnTextBuffer_HandlesUtf8Utf16LeAndUtf16Be()
        {
            var utf8Bom = new byte[] { 0xEF, 0xBB, 0xBF, (byte)'h', (byte)'i' };
            Assert.Equal("hi", SvnRunner.DecodeSvnTextBuffer(utf8Bom));

            var utf16Le = new byte[] { 0xFF, 0xFE, (byte)'A', 0x00, (byte)'B', 0x00 };
            Assert.Equal("AB", SvnRunner.DecodeSvnTextBuffer(utf16Le));

            var utf16Be = new byte[] { 0xFE, 0xFF, 0x00, (byte)'X', 0x00, (byte)'Y' };
            Assert.Equal("XY", SvnRunner.DecodeSvnTextBuffer(utf16Be));
        }

        [Fact]
        public void BuildLaunchSpec_UsesLogMsgFileForCommitAndPathFileWhenLong()
        {
            var spec = TortoiseLauncher.BuildLaunchSpec(new TortoiseLaunchOptions
            {
                Command = TortoiseCommand.Commit,
                Targets = new[] { @"E:\Repo\a.cs", @"E:\Repo\b.cs" },
                CommitMessage = "feat: commit tiếng Việt"
            }, Path.GetTempPath(), "unit");

            Assert.Contains("/command:commit", spec.Args);
            Assert.Contains(spec.Args, a => a.StartsWith("/path:", StringComparison.Ordinal));
            Assert.Contains(spec.Args, a => a.StartsWith("/logmsgfile:", StringComparison.Ordinal));
            Assert.Single(spec.TempFiles);
            Assert.Equal("feat: commit tiếng Việt", spec.TempFiles[0].Content);
        }

        [Fact]
        public async Task RealSvnIntegration_StageCommitLogAndBlame_WorksEndToEnd()
        {
            var finder = new SvnExecutableFinder();
            var svnInfo = await finder.FindSvnAsync();
            if (svnInfo == null)
            {
                return;
            }

            var svnDir = Path.GetDirectoryName(svnInfo.Path)!;
            var svnadminPath = Path.Combine(svnDir, "svnadmin.exe");
            if (!File.Exists(svnadminPath))
            {
                return;
            }

            var rootTemp = Path.Combine(Path.GetTempPath(), "svnex-cs-int-" + Guid.NewGuid().ToString("N"));
            var repoDir = Path.Combine(rootTemp, "repo");
            var wcDir = Path.Combine(rootTemp, "wc");
            Directory.CreateDirectory(rootTemp);

            try
            {
                RunProcess(svnadminPath, $"create \"{repoDir}\"");
                var repoUri = new Uri(repoDir).AbsoluteUri;
                RunProcess(svnInfo.Path, $"checkout \"{repoUri}\" \"{wcDir}\"");

                var stateStore = new JsonStateStore(Path.Combine(rootTemp, "state.json"));
                var runner = new SvnRunner(new SvnRunnerConfig { GetSvnPathAsync = _ => Task.FromResult<string?>(svnInfo.Path) });
                using var repoSvc = new SvnRepositoryService(wcDir, "TestWC", runner, stateStore, () => new SvnSettingsSnapshot());

                var testFile = Path.Combine(wcDir, "hello.cs");
                File.WriteAllText(testFile, "// line 1\nclass Hello {}\n", Encoding.UTF8);

                await repoSvc.RefreshAsync();
                Assert.Single(repoSvc.GetGroupedSnapshot().Unversioned);

                await repoSvc.StageAsync(new[] { testFile });
                Assert.Single(repoSvc.GetGroupedSnapshot().Staged);

                await repoSvc.CommitAsync("feat: thêm file tiếng Việt\n\n- Tạo class Hello", new[] { testFile });
                Assert.Empty(repoSvc.GetGroupedSnapshot().Staged);

                var (logs, _) = await repoSvc.GetLogAsync(10);
                Assert.Single(logs);
                Assert.Contains("thêm file tiếng Việt", logs[0].Message);

                var blame = await repoSvc.BlameFileAsync(testFile);
                Assert.Equal(2, blame.Count);
                Assert.Equal(1, blame[0].Revision);
            }
            finally
            {
                try { Directory.Delete(rootTemp, recursive: true); } catch { }
            }
        }

        private static void RunProcess(string exe, string args)
        {
            using var proc = Process.Start(new ProcessStartInfo
            {
                FileName = exe,
                Arguments = args,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            })!;
            proc.WaitForExit(15000);
            if (proc.ExitCode != 0)
            {
                throw new InvalidOperationException($"{exe} {args} failed: {proc.StandardError.ReadToEnd()}");
            }
        }
    }
}

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace SVNEX.Core.Svn
{
    public enum TortoiseCommand
    {
        Commit,
        Update,
        Log,
        RepoBrowser,
        Diff,
        Resolve,
        Merge,
        Revert
    }

    public sealed class TortoiseLaunchOptions
    {
        public TortoiseCommand Command { get; set; }
        public IReadOnlyList<string> Targets { get; set; } = Array.Empty<string>();
        public string? CommitMessage { get; set; }
        public string? Cwd { get; set; }
    }

    public sealed record TortoiseTempFile(string Path, string Content, Encoding Encoding);

    public sealed record TortoiseLaunchSpec(
        IReadOnlyList<string> Args,
        IReadOnlyList<TortoiseTempFile> TempFiles);

    /// <summary>
    /// Launches TortoiseSVN GUI dialogs (<c>TortoiseProc.exe</c>) with UTF-8 commit messages
    /// and UTF-16LE path files when target lists exceed Windows command-line limits.
    /// </summary>
    public sealed class TortoiseLauncher
    {
        private const int PathJoinCharLimit = 4_000;
        private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);
        private static readonly Encoding Utf16LeWithBom = new UnicodeEncoding(bigEndian: false, byteOrderMark: true);

        private readonly Func<CancellationToken, Task<string?>> _getTortoiseProcPathAsync;
        private readonly ILogger? _logger;

        public TortoiseLauncher(Func<CancellationToken, Task<string?>> getTortoiseProcPathAsync, ILogger? logger = null)
        {
            _getTortoiseProcPathAsync = getTortoiseProcPathAsync ?? throw new ArgumentNullException(nameof(getTortoiseProcPathAsync));
            _logger = logger;
        }

        public static string ToCliCommand(TortoiseCommand command) => command switch
        {
            TortoiseCommand.Commit => "commit",
            TortoiseCommand.Update => "update",
            TortoiseCommand.Log => "log",
            TortoiseCommand.RepoBrowser => "repobrowser",
            TortoiseCommand.Diff => "diff",
            TortoiseCommand.Resolve => "resolve",
            TortoiseCommand.Merge => "merge",
            TortoiseCommand.Revert => "revert",
            _ => "log"
        };

        private static string QuoteArgValue(string value)
            => "\"" + value.Replace("\"", "\\\"") + "\"";

        public static TortoiseLaunchSpec BuildLaunchSpec(
            TortoiseLaunchOptions options,
            string? tempDir = null,
            string? uniqueId = null)
        {
            var resolvedTempDir = string.IsNullOrWhiteSpace(tempDir) ? Path.GetTempPath() : tempDir!;
            var id = string.IsNullOrWhiteSpace(uniqueId) ? Guid.NewGuid().ToString("N") : uniqueId!;

            var args = new List<string> { $"/command:{ToCliCommand(options.Command)}" };
            var tempFiles = new List<TortoiseTempFile>();

            var targets = options.Targets
                .Where(t => !string.IsNullOrWhiteSpace(t))
                .Select(Path.GetFullPath)
                .ToArray();

            if (targets.Length > 0)
            {
                var joined = string.Join("*", targets);
                if (joined.Length <= PathJoinCharLimit)
                {
                    args.Add($"/path:{QuoteArgValue(joined)}");
                }
                else
                {
                    var pathFile = Path.Combine(resolvedTempDir, $"svnex-tortoise-paths-{id}.txt");
                    tempFiles.Add(new TortoiseTempFile(pathFile, string.Join("\r\n", targets), Utf16LeWithBom));
                    args.Add($"/pathfile:{QuoteArgValue(pathFile)}");
                }
            }

            if (options.Command == TortoiseCommand.Commit && !string.IsNullOrWhiteSpace(options.CommitMessage))
            {
                var msgFile = Path.Combine(resolvedTempDir, $"svnex-tortoise-msg-{id}.txt");
                tempFiles.Add(new TortoiseTempFile(msgFile, options.CommitMessage!, Utf8NoBom));
                args.Add($"/logmsgfile:{QuoteArgValue(msgFile)}");
            }

            return new TortoiseLaunchSpec(args, tempFiles);
        }

        public async Task LaunchAsync(TortoiseLaunchOptions options, CancellationToken token = default)
        {
            var tortoisePath = await _getTortoiseProcPathAsync(token).ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(tortoisePath))
            {
                throw new SvnCommandError(
                    "TortoiseProc.exe was not found. Install TortoiseSVN or configure TortoiseProc Path in Tools -> Options -> SVNEX.",
                    SvnErrorCode.SvnNotFound);
            }

            var spec = BuildLaunchSpec(options);
            foreach (var tf in spec.TempFiles)
            {
                File.WriteAllText(tf.Path, tf.Content, tf.Encoding);
            }

            var cwd = options.Cwd;
            if (string.IsNullOrWhiteSpace(cwd) && options.Targets.Count > 0)
            {
                cwd = File.Exists(options.Targets[0])
                    ? Path.GetDirectoryName(options.Targets[0])
                    : options.Targets[0];
            }

            var argumentLine = string.Join(" ", spec.Args);
            _logger?.AppendLine($"[tortoise] {tortoisePath} {argumentLine}");

            var psi = new ProcessStartInfo
            {
                FileName = tortoisePath!,
                Arguments = argumentLine,
                WorkingDirectory = string.IsNullOrWhiteSpace(cwd) ? Environment.CurrentDirectory : cwd!,
                UseShellExecute = false
            };

            try
            {
                var proc = Process.Start(psi);
                if (proc == null)
                {
                    CleanupFiles(spec.TempFiles);
                    throw new SvnCommandError("Failed to launch TortoiseSVN.", SvnErrorCode.CommandFailed);
                }

                // Clean up temporary files once TortoiseProc exits.
                _ = Task.Run(() =>
                {
                    try
                    {
                        proc.WaitForExit();
                    }
                    catch
                    {
                        // Ignore wait failure.
                    }
                    finally
                    {
                        proc.Dispose();
                        CleanupFiles(spec.TempFiles);
                    }
                });
            }
            catch (SvnCommandError)
            {
                throw;
            }
            catch (Exception ex)
            {
                CleanupFiles(spec.TempFiles);
                throw new SvnCommandError($"Failed to launch TortoiseSVN: {ex.Message}", SvnErrorCode.CommandFailed, innerException: ex);
            }
        }

        private static void CleanupFiles(IReadOnlyList<TortoiseTempFile> files)
        {
            foreach (var f in files)
            {
                try
                {
                    if (File.Exists(f.Path))
                    {
                        File.Delete(f.Path);
                    }
                }
                catch
                {
                    // Best-effort cleanup.
                }
            }
        }
    }
}

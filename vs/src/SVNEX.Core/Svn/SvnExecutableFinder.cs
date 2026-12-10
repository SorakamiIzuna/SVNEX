using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

namespace SVNEX.Core.Svn
{
    public sealed class SvnFinderOptions
    {
        public string? CustomSvnPath { get; set; }
        public string? CustomTortoiseProcPath { get; set; }
        public IReadOnlyDictionary<string, string>? EnvironmentOverride { get; set; }
    }

    /// <summary>
    /// Discovers <c>svn.exe</c> and <c>TortoiseProc.exe</c> using custom configuration,
    /// system <c>PATH</c>, and standard Windows installation paths.
    /// </summary>
    public sealed class SvnExecutableFinder
    {
        private static bool IsExistingFile(string? filePath)
        {
            if (string.IsNullOrWhiteSpace(filePath))
            {
                return false;
            }

            try
            {
                return File.Exists(filePath);
            }
            catch
            {
                return false;
            }
        }

        private static IReadOnlyList<string> GetStandardSvnCandidates(IReadOnlyDictionary<string, string>? env)
        {
            var programFiles = GetEnvValue(env, "ProgramFiles") ?? @"C:\Program Files";
            var programFilesX86 = GetEnvValue(env, "ProgramFiles(x86)") ?? @"C:\Program Files (x86)";

            return new[]
            {
                Path.Combine(programFiles, "TortoiseSVN", "bin", "svn.exe"),
                Path.Combine(programFilesX86, "TortoiseSVN", "bin", "svn.exe"),
                Path.Combine(programFiles, "SlikSvn", "bin", "svn.exe"),
                Path.Combine(programFilesX86, "SlikSvn", "bin", "svn.exe"),
                Path.Combine(programFiles, "VisualSVN Server", "bin", "svn.exe"),
            };
        }

        private static IReadOnlyList<string> GetStandardTortoiseCandidates(IReadOnlyDictionary<string, string>? env)
        {
            var programFiles = GetEnvValue(env, "ProgramFiles") ?? @"C:\Program Files";
            var programFilesX86 = GetEnvValue(env, "ProgramFiles(x86)") ?? @"C:\Program Files (x86)";

            return new[]
            {
                Path.Combine(programFiles, "TortoiseSVN", "bin", "TortoiseProc.exe"),
                Path.Combine(programFilesX86, "TortoiseSVN", "bin", "TortoiseProc.exe"),
            };
        }

        private static string? GetEnvValue(IReadOnlyDictionary<string, string>? env, string name)
        {
            if (env != null)
            {
                foreach (var kv in env)
                {
                    if (string.Equals(kv.Key, name, StringComparison.OrdinalIgnoreCase))
                    {
                        return kv.Value;
                    }
                }
                return null;
            }

            return Environment.GetEnvironmentVariable(name);
        }

        private static string? FindInPath(IEnumerable<string> binaryNames, IReadOnlyDictionary<string, string>? env)
        {
            var pathEnv = GetEnvValue(env, "PATH");
            if (string.IsNullOrWhiteSpace(pathEnv))
            {
                return null;
            }

            var names = binaryNames.ToArray();
            var directories = pathEnv!
                .Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries)
                .Select(d => d.Trim().Trim('"'))
                .Where(d => !string.IsNullOrWhiteSpace(d));

            foreach (var dir in directories)
            {
                foreach (var name in names)
                {
                    try
                    {
                        var candidate = Path.Combine(dir, name);
                        if (IsExistingFile(candidate))
                        {
                            return candidate;
                        }
                    }
                    catch
                    {
                        // Ignore malformed PATH segment.
                    }
                }
            }

            return null;
        }

        private static (string Path, ExecutableSource Source)? ResolveExecutable(
            string? customPath,
            IEnumerable<string> pathNames,
            IEnumerable<string> standardCandidates,
            IReadOnlyDictionary<string, string>? env)
        {
            var trimmedCustom = customPath?.Trim();
            if (!string.IsNullOrEmpty(trimmedCustom) && IsExistingFile(trimmedCustom))
            {
                return (Path.GetFullPath(trimmedCustom!), ExecutableSource.Custom);
            }

            var fromPath = FindInPath(pathNames, env);
            if (fromPath != null)
            {
                return (fromPath, ExecutableSource.Path);
            }

            foreach (var candidate in standardCandidates)
            {
                if (IsExistingFile(candidate))
                {
                    return (candidate, ExecutableSource.Standard);
                }
            }

            return null;
        }

        public static async Task<string?> ProbeSvnVersionAsync(string svnPath, CancellationToken token = default)
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = svnPath,
                    Arguments = "--version --quiet",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };

                using var proc = Process.Start(psi);
                if (proc == null)
                {
                    return null;
                }

                var outputTask = proc.StandardOutput.ReadToEndAsync();
                using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(token);
                timeoutCts.CancelAfter(TimeSpan.FromSeconds(5));

                await Task.Run(() => proc.WaitForExit(5000), timeoutCts.Token).ConfigureAwait(false);
                if (!proc.HasExited)
                {
                    try { proc.Kill(); } catch { }
                    return null;
                }

                var text = (await outputTask.ConfigureAwait(false)).Trim();
                return string.IsNullOrEmpty(text) ? null : text;
            }
            catch
            {
                return null;
            }
        }

        public async Task<ExecutableInfo?> FindSvnAsync(SvnFinderOptions? options = null, CancellationToken token = default)
        {
            options ??= new SvnFinderOptions();
            var resolved = ResolveExecutable(
                options.CustomSvnPath,
                new[] { "svn.exe", "svn" },
                GetStandardSvnCandidates(options.EnvironmentOverride),
                options.EnvironmentOverride);

            if (resolved == null)
            {
                return null;
            }

            var version = await ProbeSvnVersionAsync(resolved.Value.Path, token).ConfigureAwait(false);
            return new ExecutableInfo(resolved.Value.Path, version, resolved.Value.Source);
        }

        public Task<ExecutableInfo?> FindTortoiseProcAsync(SvnFinderOptions? options = null)
        {
            options ??= new SvnFinderOptions();
            var resolved = ResolveExecutable(
                options.CustomTortoiseProcPath,
                new[] { "TortoiseProc.exe" },
                GetStandardTortoiseCandidates(options.EnvironmentOverride),
                options.EnvironmentOverride);

            if (resolved == null)
            {
                return Task.FromResult<ExecutableInfo?>(null);
            }

            return Task.FromResult<ExecutableInfo?>(
                new ExecutableInfo(resolved.Value.Path, null, resolved.Value.Source));
        }

        public async Task<SvnEnvironmentInfo> DetectEnvironmentAsync(SvnFinderOptions? options = null, CancellationToken token = default)
        {
            var svnTask = FindSvnAsync(options, token);
            var tortoiseTask = FindTortoiseProcAsync(options);
            await Task.WhenAll(svnTask, tortoiseTask).ConfigureAwait(false);
            return new SvnEnvironmentInfo(svnTask.Result, tortoiseTask.Result);
        }

        /// <summary>
        /// Walks upward from <paramref name="startPath"/> to find the enclosing <c>.svn</c> working copy root.
        /// Returns <c>null</c> if <paramref name="startPath"/> is not inside an SVN working copy.
        /// </summary>
        public static string? FindWorkingCopyRoot(string? startPath)
        {
            if (string.IsNullOrWhiteSpace(startPath))
            {
                return null;
            }

            string current;
            try
            {
                var full = Path.GetFullPath(startPath);
                if (File.Exists(full))
                {
                    current = Path.GetDirectoryName(full) ?? full;
                }
                else if (Directory.Exists(full))
                {
                    current = full;
                }
                else
                {
                    return null;
                }
            }
            catch
            {
                return null;
            }

            string? highestOrNearest = null;
            while (!string.IsNullOrEmpty(current))
            {
                try
                {
                    var svnDir = Path.Combine(current, ".svn");
                    if (Directory.Exists(svnDir))
                    {
                        highestOrNearest = current;
                    }
                }
                catch
                {
                    // Keep walking up.
                }

                var parent = Path.GetDirectoryName(current);
                if (string.IsNullOrEmpty(parent) || string.Equals(parent, current, StringComparison.OrdinalIgnoreCase))
                {
                    break;
                }
                current = parent;
            }

            return highestOrNearest;
        }
    }
}

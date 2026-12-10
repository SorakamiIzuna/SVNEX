using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace SVNEX.Core.Svn
{
    public sealed class SvnRunnerConfig
    {
        public Func<CancellationToken, Task<string?>> GetSvnPathAsync { get; set; } = _ => Task.FromResult<string?>(null);
        public Func<int> DefaultTimeoutMs { get; set; } = () => 60_000;
        public ILogger? Logger { get; set; }
        public Func<bool>? DebugLogging { get; set; }
        public Func<SvnAuthChallenge, CancellationToken, Task<SvnCredentials?>>? OnAuthRequiredAsync { get; set; }
    }

    public sealed class SvnCommitOptions
    {
        public string Cwd { get; set; } = string.Empty;
        public string Message { get; set; } = string.Empty;
        public IReadOnlyList<string>? Targets { get; set; }
        public int? TimeoutMs { get; set; }
        public CancellationToken CancellationToken { get; set; }
    }

    /// <summary>
    /// Serializes asynchronous write operations sharing the same key so concurrent SVN write commands
    /// never collide on <c>.svn/wc.db</c> SQLite locks.
    /// </summary>
    public sealed class KeyedMutexQueue
    {
        private sealed class Entry
        {
            public readonly SemaphoreSlim Semaphore = new(1, 1);
            public int PendingCount;
        }

        private readonly ConcurrentDictionary<string, Entry> _entries = new(StringComparer.OrdinalIgnoreCase);

        public int ActiveQueueCount => _entries.Count;

        public async Task<T> RunAsync<T>(string key, Func<Task<T>> task, CancellationToken token = default)
        {
            var entry = _entries.GetOrAdd(key, _ => new Entry());
            Interlocked.Increment(ref entry.PendingCount);
            await entry.Semaphore.WaitAsync(token).ConfigureAwait(false);
            try
            {
                return await task().ConfigureAwait(false);
            }
            finally
            {
                entry.Semaphore.Release();
                if (Interlocked.Decrement(ref entry.PendingCount) == 0 && entry.Semaphore.CurrentCount == 1)
                {
                    _entries.TryRemove(key, out _);
                }
            }
        }
    }

    /// <summary>
    /// Executes SVN CLI commands safely with UTF-8 output, cancellation, timeout handling,
    /// BOM-aware buffer decoding, and serialized write queues.
    /// </summary>
    public sealed class SvnRunner
    {
        private const int DefaultTimeoutMs = 60_000;
        private const int TargetsFileThreshold = 20;
        private const int CommandLineCharThreshold = 4_000;

        private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);
        private static readonly Regex AuthRealmRegex = new(@"Authentication realm:\s*(.+)", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex WcLockedRegex = new(@"E155004|Working copy .* locked", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex NotWcRegex = new(@"E155007|is not a working copy", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex SslUntrustedRegex = new(@"E230001|Server SSL certificate verification failed", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex AuthRequiredRegex = new(
            @"E170001|E215004|Authentication failed|authorization failed|Authentication realm|No more credentials|Could not authenticate|Unable to connect.*credentials",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private readonly SvnRunnerConfig _config;
        private readonly KeyedMutexQueue _writeQueue = new();

        public SvnRunner(SvnRunnerConfig config)
        {
            _config = config ?? throw new ArgumentNullException(nameof(config));
        }

        public int ActiveWriteQueues => _writeQueue.ActiveQueueCount;

        public static string? ExtractSvnAuthRealm(string stderr)
        {
            if (string.IsNullOrEmpty(stderr))
            {
                return null;
            }
            var match = AuthRealmRegex.Match(stderr);
            if (!match.Success)
            {
                return null;
            }
            var realm = match.Groups[1].Value.Trim();
            return string.IsNullOrEmpty(realm) ? null : realm;
        }

        public static string EscapeSvnPegPath(string targetPath)
        {
            if (string.IsNullOrEmpty(targetPath))
            {
                return targetPath;
            }
            return targetPath.Contains("@") && !targetPath.EndsWith("@", StringComparison.Ordinal)
                ? targetPath + "@"
                : targetPath;
        }

        public static string QuoteWindowsArg(string arg)
        {
            if (arg.Length == 0)
            {
                return "\"\"";
            }

            var needsQuotes = false;
            foreach (var ch in arg)
            {
                if (char.IsWhiteSpace(ch) || ch == '"')
                {
                    needsQuotes = true;
                    break;
                }
            }
            if (!needsQuotes)
            {
                return arg;
            }

            var sb = new StringBuilder(arg.Length + 4);
            sb.Append('"');
            var backslashes = 0;
            foreach (var ch in arg)
            {
                if (ch == '\\')
                {
                    backslashes++;
                }
                else if (ch == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(ch);
                }
            }
            if (backslashes > 0)
            {
                sb.Append('\\', backslashes * 2);
            }
            sb.Append('"');
            return sb.ToString();
        }

        public static string BuildCommandLineArguments(IEnumerable<string> args)
            => string.Join(" ", args.Select(QuoteWindowsArg));

        public static string DecodeSvnTextBuffer(byte[] buffer)
        {
            if (buffer == null || buffer.Length == 0)
            {
                return string.Empty;
            }

            // UTF-8 BOM
            if (buffer.Length >= 3 && buffer[0] == 0xEF && buffer[1] == 0xBB && buffer[2] == 0xBF)
            {
                return Encoding.UTF8.GetString(buffer, 3, buffer.Length - 3);
            }

            // UTF-16 LE BOM
            if (buffer.Length >= 2 && buffer[0] == 0xFF && buffer[1] == 0xFE)
            {
                var evenLen = (buffer.Length - 2) & ~1;
                return StripBom(Encoding.Unicode.GetString(buffer, 2, evenLen));
            }

            // UTF-16 BE BOM
            if (buffer.Length >= 2 && buffer[0] == 0xFE && buffer[1] == 0xFF)
            {
                var evenLen = (buffer.Length - 2) & ~1;
                return StripBom(Encoding.BigEndianUnicode.GetString(buffer, 2, evenLen));
            }

            // BOM-less UTF-16 heuristic
            var sampleLen = Math.Min(buffer.Length, 1024);
            var hasNull = false;
            for (var i = 0; i < sampleLen; i++)
            {
                if (buffer[i] == 0)
                {
                    hasNull = true;
                    break;
                }
            }

            if (hasNull && buffer.Length >= 2)
            {
                var pairs = sampleLen / 2;
                var evenZeros = 0;
                var oddZeros = 0;
                for (var i = 0; i < pairs * 2; i += 2)
                {
                    if (buffer[i] == 0) evenZeros++;
                    if (buffer[i + 1] == 0) oddZeros++;
                }

                var evenTotalLen = buffer.Length & ~1;
                if (pairs > 0 && oddZeros >= pairs * 0.35 && evenZeros < pairs * 0.1)
                {
                    return StripBom(Encoding.Unicode.GetString(buffer, 0, evenTotalLen));
                }
                if (pairs > 0 && evenZeros >= pairs * 0.35 && oddZeros < pairs * 0.1)
                {
                    return StripBom(Encoding.BigEndianUnicode.GetString(buffer, 0, evenTotalLen));
                }
            }

            try
            {
                var strictUtf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);
                return StripBom(strictUtf8.GetString(buffer));
            }
            catch
            {
                try
                {
                    return StripBom(Encoding.GetEncoding(1252).GetString(buffer));
                }
                catch
                {
                    return StripBom(Encoding.GetEncoding(28591).GetString(buffer));
                }
            }
        }

        private static string StripBom(string text)
            => text.Length > 0 && text[0] == '\uFEFF' ? text.Substring(1) : text;

        private static SvnErrorCode ClassifySvnError(string stderr)
        {
            if (WcLockedRegex.IsMatch(stderr)) return SvnErrorCode.WcLocked;
            if (NotWcRegex.IsMatch(stderr)) return SvnErrorCode.NotWorkingCopy;
            if (SslUntrustedRegex.IsMatch(stderr)) return SvnErrorCode.SslUntrusted;
            if (AuthRequiredRegex.IsMatch(stderr)) return SvnErrorCode.AuthRequired;
            return SvnErrorCode.CommandFailed;
        }

        private static string FormatCommandDisplay(IReadOnlyList<string> args)
        {
            var sanitized = new List<string>(args.Count);
            for (var i = 0; i < args.Count; i++)
            {
                var arg = args[i];
                sanitized.Add(arg);
                if (string.Equals(arg, "--password", StringComparison.Ordinal) && i + 1 < args.Count)
                {
                    sanitized.Add("******");
                    i++;
                }
            }

            var rendered = sanitized.Select(a =>
                a.Any(ch => char.IsWhiteSpace(ch) || ch == '"') ? $"\"{a}\"" : a);
            return "svn " + string.Join(" ", rendered);
        }

        public async Task<SvnRunResult> RunAsync(IReadOnlyList<string> args, SvnRunOptions options)
        {
            var res = await ExecuteQueuedAsync(args, options, logTextStdout: true).ConfigureAwait(false);
            return new SvnRunResult(
                res.ExitCode,
                Encoding.UTF8.GetString(res.StdoutBytes),
                res.Stderr,
                res.Command,
                res.DurationMs);
        }

        public Task<SvnBufferResult> RunBufferAsync(IReadOnlyList<string> args, SvnRunOptions options)
            => ExecuteQueuedAsync(args, options, logTextStdout: false);

        public async Task<SvnRunResult> RunWithTargetsAsync(
            IReadOnlyList<string> baseArgs,
            IEnumerable<string> targets,
            SvnRunOptions options)
        {
            var cleanTargets = targets
                .Where(t => !string.IsNullOrWhiteSpace(t))
                .Select(EscapeSvnPegPath)
                .ToArray();

            if (cleanTargets.Length == 0)
            {
                return await RunAsync(baseArgs, options).ConfigureAwait(false);
            }

            var joinedLength = cleanTargets.Sum(item => item.Length + 3);
            if (cleanTargets.Length <= TargetsFileThreshold && joinedLength <= CommandLineCharThreshold)
            {
                var combined = new List<string>(baseArgs.Count + cleanTargets.Length);
                combined.AddRange(baseArgs);
                combined.AddRange(cleanTargets);
                return await RunAsync(combined, options).ConfigureAwait(false);
            }

            var targetsFile = Path.Combine(Path.GetTempPath(), $"svnex-targets-{Guid.NewGuid():N}.txt");
            try
            {
                File.WriteAllText(targetsFile, string.Join("\n", cleanTargets), Utf8NoBom);
                var combined = new List<string>(baseArgs.Count + 2);
                combined.AddRange(baseArgs);
                combined.Add("--targets");
                combined.Add(targetsFile);
                return await RunAsync(combined, options).ConfigureAwait(false);
            }
            finally
            {
                TryDeleteFile(targetsFile);
            }
        }

        private async Task<T> WithTempUtf8FileAsync<T>(string prefix, string content, Func<string, Task<T>> action)
        {
            var filePath = Path.Combine(Path.GetTempPath(), $"{prefix}-{Guid.NewGuid():N}.txt");
            try
            {
                File.WriteAllText(filePath, content ?? string.Empty, Utf8NoBom);
                return await action(filePath).ConfigureAwait(false);
            }
            finally
            {
                TryDeleteFile(filePath);
            }
        }

        public Task<SvnRunResult> CommitAsync(SvnCommitOptions options)
        {
            var targets = options.Targets?.Where(t => !string.IsNullOrWhiteSpace(t)).ToArray() ?? Array.Empty<string>();
            return WithTempUtf8FileAsync("svnex-commit-msg", options.Message, messageFile =>
                RunWithTargetsAsync(
                    new[] { "commit", "-F", messageFile, "--encoding", "UTF-8" },
                    targets,
                    new SvnRunOptions
                    {
                        Cwd = options.Cwd,
                        Mode = SvnCommandMode.Write,
                        TimeoutMs = options.TimeoutMs,
                        CancellationToken = options.CancellationToken
                    }));
        }

        public Task<SvnRunResult> CopyAsync(
            string cwd,
            string source,
            string destUrl,
            string message,
            int? revision = null,
            int? timeoutMs = null,
            CancellationToken token = default)
        {
            return WithTempUtf8FileAsync("svnex-copy-msg", message, messageFile =>
            {
                var args = new List<string> { "copy", "--parents" };
                if (revision.HasValue)
                {
                    args.Add("-r");
                    args.Add(revision.Value.ToString());
                }
                args.Add(source);
                args.Add(destUrl);
                args.Add("-F");
                args.Add(messageFile);
                args.Add("--encoding");
                args.Add("UTF-8");

                return RunAsync(args, new SvnRunOptions
                {
                    Cwd = cwd,
                    Mode = SvnCommandMode.Write,
                    TimeoutMs = timeoutMs,
                    CancellationToken = token
                });
            });
        }

        public Task<SvnRunResult> SetPropertyFromFileAsync(
            string cwd,
            string propName,
            string value,
            string targetPath,
            int? timeoutMs = null,
            CancellationToken token = default)
        {
            return WithTempUtf8FileAsync("svnex-prop", value, propFile =>
                RunAsync(
                    new[]
                    {
                        "propset",
                        propName,
                        "-F",
                        propFile,
                        "--encoding",
                        "UTF-8",
                        EscapeSvnPegPath(targetPath)
                    },
                    new SvnRunOptions
                    {
                        Cwd = cwd,
                        Mode = SvnCommandMode.Write,
                        TimeoutMs = timeoutMs,
                        CancellationToken = token
                    }));
        }

        private Task<SvnBufferResult> ExecuteQueuedAsync(
            IReadOnlyList<string> args,
            SvnRunOptions options,
            bool logTextStdout)
        {
            async Task<SvnBufferResult> RunWithAuthRetryAsync()
            {
                var currentArgs = args;
                var currentOptions = options;
                var attempt = 0;

                while (true)
                {
                    try
                    {
                        return await ExecuteAsync(currentArgs, currentOptions, logTextStdout).ConfigureAwait(false);
                    }
                    catch (SvnCommandError error) when (
                        error.Code == SvnErrorCode.AuthRequired &&
                        options.AllowAuthPrompt &&
                        options.StandardInput == null &&
                        _config.OnAuthRequiredAsync != null &&
                        attempt < 2)
                    {
                        var creds = await _config.OnAuthRequiredAsync(
                            new SvnAuthChallenge(
                                error.Command,
                                options.Cwd,
                                error.Stderr,
                                ExtractSvnAuthRealm(error.Stderr),
                                attempt),
                            options.CancellationToken).ConfigureAwait(false);

                        if (creds == null)
                        {
                            throw;
                        }

                        attempt++;
                        var retryArgs = new List<string>(args.Count + 5);
                        retryArgs.AddRange(args);
                        retryArgs.Add("--username");
                        retryArgs.Add(creds.Username);
                        retryArgs.Add("--password-from-stdin");
                        if (!creds.SaveCredentials)
                        {
                            retryArgs.Add("--no-auth-cache");
                        }
                        currentArgs = retryArgs;

                        currentOptions = new SvnRunOptions
                        {
                            Cwd = options.Cwd,
                            Mode = options.Mode,
                            QueueKey = options.QueueKey,
                            TimeoutMs = options.TimeoutMs,
                            CancellationToken = options.CancellationToken,
                            Environment = options.Environment,
                            NonInteractive = options.NonInteractive,
                            AllowAuthPrompt = options.AllowAuthPrompt,
                            StandardInput = creds.Password + "\n"
                        };
                    }
                }
            }

            if (options.Mode == SvnCommandMode.Write)
            {
                var queueKey = Path.GetFullPath(string.IsNullOrWhiteSpace(options.QueueKey) ? options.Cwd : options.QueueKey);
                return _writeQueue.RunAsync(queueKey, RunWithAuthRetryAsync, options.CancellationToken);
            }

            return RunWithAuthRetryAsync();
        }

        private async Task<SvnBufferResult> ExecuteAsync(
            IReadOnlyList<string> args,
            SvnRunOptions options,
            bool logTextStdout)
        {
            var initialDisplay = FormatCommandDisplay(args);
            if (options.CancellationToken.IsCancellationRequested)
            {
                throw new SvnCommandError("SVN command cancelled before execution.", SvnErrorCode.Cancelled, command: initialDisplay);
            }

            var svnPath = await _config.GetSvnPathAsync(options.CancellationToken).ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(svnPath))
            {
                throw new SvnCommandError(
                    "SVN CLI executable (svn.exe) was not found. Install SVN command-line tools or configure SVN Path in Tools -> Options -> SVNEX.",
                    SvnErrorCode.SvnNotFound,
                    command: initialDisplay);
            }

            var finalArgs = new List<string>(args);
            if (options.NonInteractive && !finalArgs.Contains("--non-interactive", StringComparer.Ordinal))
            {
                finalArgs.Add("--non-interactive");
            }

            var commandDisplay = FormatCommandDisplay(finalArgs);
            var timeoutMs = options.TimeoutMs ?? _config.DefaultTimeoutMs?.Invoke() ?? DefaultTimeoutMs;
            var sw = Stopwatch.StartNew();

            var psi = new ProcessStartInfo
            {
                FileName = svnPath!,
                Arguments = BuildCommandLineArguments(finalArgs),
                WorkingDirectory = string.IsNullOrWhiteSpace(options.Cwd) ? Environment.CurrentDirectory : options.Cwd,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };

            psi.EnvironmentVariables["LC_ALL"] = "C.UTF-8";
            psi.EnvironmentVariables["LANG"] = "C.UTF-8";
            if (options.Environment != null)
            {
                foreach (var kv in options.Environment)
                {
                    psi.EnvironmentVariables[kv.Key] = kv.Value;
                }
            }

            using var process = new Process { StartInfo = psi, EnableRaisingEvents = true };
            var exitTcs = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
            process.Exited += (_, _) =>
            {
                try { exitTcs.TrySetResult(process.ExitCode); }
                catch { exitTcs.TrySetResult(-1); }
            };

            try
            {
                if (!process.Start())
                {
                    throw new InvalidOperationException("Process.Start returned false.");
                }
            }
            catch (Exception ex)
            {
                sw.Stop();
                LogResult(commandDisplay, null, sw.ElapsedMilliseconds, string.Empty, ex.Message);
                throw new SvnCommandError(
                    $"Failed to spawn SVN process: {ex.Message}",
                    SvnErrorCode.CommandFailed,
                    command: commandDisplay,
                    innerException: ex);
            }

            var stdoutMs = new MemoryStream();
            var stderrMs = new MemoryStream();
            var stdoutTask = process.StandardOutput.BaseStream.CopyToAsync(stdoutMs);
            var stderrTask = process.StandardError.BaseStream.CopyToAsync(stderrMs);

            try
            {
                if (options.StandardInput != null)
                {
                    var inputBytes = Utf8NoBom.GetBytes(options.StandardInput);
                    await process.StandardInput.BaseStream.WriteAsync(inputBytes, 0, inputBytes.Length).ConfigureAwait(false);
                }
                process.StandardInput.Close();
            }
            catch
            {
                // Process may exit early before reading stdin.
            }

            var timedOut = false;
            var cancelled = false;

            using var cancelReg = options.CancellationToken.Register(() =>
            {
                cancelled = true;
                TryKillProcess(process);
            });

            Task? timeoutTask = null;
            using var timeoutCts = new CancellationTokenSource();
            if (timeoutMs > 0)
            {
                timeoutTask = Task.Delay(timeoutMs, timeoutCts.Token).ContinueWith(t =>
                {
                    if (!t.IsCanceled && !process.HasExited)
                    {
                        timedOut = true;
                        TryKillProcess(process);
                    }
                }, TaskScheduler.Default);
            }

            var exitCode = await exitTcs.Task.ConfigureAwait(false);
            timeoutCts.Cancel();

            await Task.WhenAll(stdoutTask, stderrTask).ConfigureAwait(false);
            sw.Stop();

            var stdoutBytes = stdoutMs.ToArray();
            var stderr = Encoding.UTF8.GetString(stderrMs.ToArray());
            var stdoutLogText = logTextStdout
                ? Encoding.UTF8.GetString(stdoutBytes)
                : $"[binary {stdoutBytes.Length} bytes]";

            LogResult(commandDisplay, exitCode, sw.ElapsedMilliseconds, stdoutLogText, stderr);

            if (cancelled || options.CancellationToken.IsCancellationRequested)
            {
                throw new SvnCommandError(
                    $"SVN command cancelled: {commandDisplay}",
                    SvnErrorCode.Cancelled,
                    exitCode,
                    Encoding.UTF8.GetString(stdoutBytes),
                    stderr,
                    commandDisplay);
            }

            if (timedOut)
            {
                throw new SvnCommandError(
                    $"SVN command timed out after {timeoutMs}ms: {commandDisplay}",
                    SvnErrorCode.Timeout,
                    exitCode,
                    Encoding.UTF8.GetString(stdoutBytes),
                    stderr,
                    commandDisplay);
            }

            if (exitCode != 0)
            {
                var errCode = ClassifySvnError(stderr);
                var summary = string.IsNullOrWhiteSpace(stderr) ? $"SVN exited with code {exitCode}" : stderr.Trim();
                throw new SvnCommandError(
                    summary,
                    errCode,
                    exitCode,
                    Encoding.UTF8.GetString(stdoutBytes),
                    stderr,
                    commandDisplay);
            }

            return new SvnBufferResult(exitCode, stdoutBytes, stderr, commandDisplay, sw.ElapsedMilliseconds);
        }

        private void LogResult(string command, int? exitCode, long durationMs, string stdout, string stderr)
        {
            var logger = _config.Logger;
            if (logger == null)
            {
                return;
            }

            var codeText = exitCode.HasValue ? exitCode.Value.ToString() : "error";
            logger.AppendLine($"[svn] {command} -> exit {codeText} ({durationMs}ms)");

            var isDebug = _config.DebugLogging?.Invoke() ?? false;
            if (isDebug && !string.IsNullOrWhiteSpace(stdout))
            {
                logger.AppendLine($"[svn stdout] {stdout.TrimEnd()}");
            }
            if ((isDebug || (exitCode.HasValue && exitCode.Value != 0)) && !string.IsNullOrWhiteSpace(stderr))
            {
                logger.AppendLine($"[svn stderr] {stderr.TrimEnd()}");
            }
        }

        private static void TryKillProcess(Process process)
        {
            try
            {
                if (!process.HasExited)
                {
                    process.Kill();
                }
            }
            catch
            {
                // Ignore race when process exits concurrently.
            }
        }

        private static void TryDeleteFile(string path)
        {
            try
            {
                if (File.Exists(path))
                {
                    File.Delete(path);
                }
            }
            catch
            {
                // Best-effort cleanup.
            }
        }
    }
}

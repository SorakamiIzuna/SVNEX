using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using SVNEX.Core.Security;
using SVNEX.Core.Svn;

namespace SVNEX.Core.Scm
{
    public sealed record BranchTagListing(
        bool HasTrunk,
        IReadOnlyList<string> Branches,
        IReadOnlyList<string> Tags,
        string? RepoRoot,
        string? CurrentUrl);

    /// <summary>
    /// Manages an individual SVN working copy: status refresh, file watching, staging persistence,
    /// commit/update/revert/conflict resolution, remote polling, log, and blame queries.
    /// </summary>
    public sealed class SvnRepositoryService : IDisposable
    {
        private const string StagedStateKeyPrefix = "svnex.stagedPaths:";
        private const int RefreshDebounceMs = 1200;
        private const int StatusTimeoutMs = 120_000;

        private static readonly HashSet<string> IgnoredWatchSegments = new(StringComparer.OrdinalIgnoreCase)
        {
            ".svn", ".git", ".vs", ".codegraph", ".agents", ".codex",
            "node_modules", "packages", "bin", "obj", "build", "dist", "out", "TestResults"
        };

        private static readonly Regex NotExistInRevRegex = new(@"E160013|W160013|E200009|non-existent in revision", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex NoSuchRevisionRegex = new(@"E160006|No such revision", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex DigitsRegex = new(@"^\d+$", RegexOptions.Compiled);

        private readonly SvnRunner _runner;
        private readonly IKeyValueStore _stateStore;
        private readonly Func<SvnSettingsSnapshot> _getSettings;
        private readonly RepositoryModel _model;
        private readonly HashSet<string> _pendingAddKeys = new(StringComparer.OrdinalIgnoreCase);
        private readonly object _refreshGate = new();
        private readonly object _watcherGate = new();

        private FileSystemWatcher? _watcher;
        private Timer? _refreshTimer;
        private Timer? _remoteInitialTimer;
        private Timer? _remotePollTimer;

        private Task? _refreshInFlight;
        private bool _refreshQueued;
        private Task<IncomingStatusSummary>? _remoteCheckInFlight;

        private string _commitMessage = string.Empty;
        private bool _refreshing;
        private bool _hasLoadedOnce;
        private string? _lastErrorMessage;
        private IReadOnlyList<SvnStatusEntry> _incomingEntries = Array.Empty<SvnStatusEntry>();
        private int? _remoteHeadRevision;
        private bool _checkingRemote;
        private DateTimeOffset? _lastRemoteCheckAt;
        private string? _remoteCheckError;
        private bool _disposed;

        public string WcRoot { get; }
        public string Label { get; }

        public event EventHandler? Refreshed;
        public event EventHandler? StageChanged;
        public event EventHandler? CommittedOrUpdated;
        public event EventHandler<string>? CommitMessageChanged;
        public event EventHandler? RemoteStatusChanged;

        public SvnRepositoryService(
            string wcRoot,
            string label,
            SvnRunner runner,
            IKeyValueStore stateStore,
            Func<SvnSettingsSnapshot> getSettings)
        {
            WcRoot = Path.GetFullPath(wcRoot).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            Label = label;
            _runner = runner ?? throw new ArgumentNullException(nameof(runner));
            _stateStore = stateStore ?? throw new ArgumentNullException(nameof(stateStore));
            _getSettings = getSettings ?? throw new ArgumentNullException(nameof(getSettings));

            var savedStaged = _stateStore.Get(StagedStateKeyPrefix + RepositoryModel.NormalizePathKey(WcRoot), Array.Empty<string>());
            _model = new RepositoryModel(WcRoot, savedStaged);

            SetupWatcher();
            ConfigureRemotePolling();
        }

        public string CommitMessage
        {
            get => _commitMessage;
            set
            {
                var next = value ?? string.Empty;
                if (!string.Equals(_commitMessage, next, StringComparison.Ordinal))
                {
                    _commitMessage = next;
                    CommitMessageChanged?.Invoke(this, next);
                }
            }
        }

        public bool IsRefreshing => _refreshing;
        public bool HasLoadedStatus => _hasLoadedOnce;
        public string? LastError => _lastErrorMessage;
        public IReadOnlyList<SvnStatusEntry> IncomingEntries => _incomingEntries;
        public int IncomingCount => _incomingEntries.Count;
        public int? RemoteHeadRevision => _remoteHeadRevision;
        public bool IsCheckingRemote => _checkingRemote;
        public DateTimeOffset? LastRemoteCheckAt => _lastRemoteCheckAt;
        public string? RemoteCheckError => _remoteCheckError;

        public string GetBranchLabel() => _model.GetBranchLabel();
        public int? GetRevision() => _model.GetInfo()?.Revision;
        public int GetTotalVisibleCount() => _model.GetTotalVisibleCount();
        public SvnInfoResult? GetRepositoryInfo() => _model.GetInfo();
        public IReadOnlyList<NormalizedSvnEntry> GetAllEntries() => _model.GetAllEntries();
        public List<NormalizedSvnEntry> GetVisibleEntries() => _model.GetVisibleEntries();
        public NormalizedSvnEntry? FindEntryByPath(string fsPath) => _model.FindEntryByPath(fsPath);
        public List<string> GetStagedPaths() => _model.GetStagedPaths();
        public ClassifiedSvnEntries GetGroupedSnapshot() => _model.ClassifyEntries();
        public CommitTargetResolution ResolveCommitTargets(SmartCommitMode mode) => _model.ResolveCommitTargets(mode);

        public bool ContainsPath(string fsPath)
        {
            try
            {
                var target = RepositoryModel.NormalizePathKey(fsPath);
                var root = RepositoryModel.NormalizePathKey(WcRoot);
                return string.Equals(target, root, StringComparison.OrdinalIgnoreCase) ||
                       target.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        }

        public void OnSettingsChanged()
        {
            ConfigureRemotePolling();
            _ = ReloadSvnIgnoreAsync();
        }

        private void SetupWatcher()
        {
            try
            {
                _watcher = new FileSystemWatcher(WcRoot)
                {
                    IncludeSubdirectories = true,
                    NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size
                };
                _watcher.Changed += OnWatcherEvent;
                _watcher.Created += OnWatcherEvent;
                _watcher.Deleted += OnWatcherEvent;
                _watcher.Renamed += OnWatcherRenamed;
                _watcher.EnableRaisingEvents = true;
            }
            catch
            {
                // Best-effort file watching.
            }
        }

        private void OnWatcherRenamed(object sender, RenamedEventArgs e)
        {
            HandleWatchedPath(e.OldFullPath);
            HandleWatchedPath(e.FullPath);
        }

        private void OnWatcherEvent(object sender, FileSystemEventArgs e)
            => HandleWatchedPath(e.FullPath);

        private void HandleWatchedPath(string fsPath)
        {
            if (_disposed || string.IsNullOrWhiteSpace(fsPath))
            {
                return;
            }

            if (IsRootSvnIgnoreFile(fsPath))
            {
                if (_hasLoadedOnce)
                {
                    _ = ReloadSvnIgnoreAsync();
                }
                else
                {
                    ScheduleRefresh();
                }
                return;
            }

            if (ShouldSkipWatchedPath(fsPath))
            {
                return;
            }

            ScheduleRefresh();
        }

        private bool IsRootSvnIgnoreFile(string fsPath)
        {
            try
            {
                var target = Path.GetFullPath(fsPath);
                var expected = Path.GetFullPath(Path.Combine(WcRoot, SvnIgnoreMatcher.FileName));
                return string.Equals(target, expected, StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        }

        private bool ShouldSkipWatchedPath(string fsPath)
        {
            try
            {
                var rel = RepositoryModel.GetRelativeForwardPath(WcRoot, fsPath);
                if (string.IsNullOrEmpty(rel) || rel.StartsWith("..", StringComparison.Ordinal))
                {
                    return false;
                }

                var segments = rel.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
                if (segments.Any(s => IgnoredWatchSegments.Contains(s)))
                {
                    return true;
                }

                return _model.GetIgnoreMatcher().IsIgnored(rel);
            }
            catch
            {
                return false;
            }
        }

        public void ConfigureRemotePolling()
        {
            _remoteInitialTimer?.Dispose();
            _remoteInitialTimer = null;
            _remotePollTimer?.Dispose();
            _remotePollTimer = null;

            if (_disposed)
            {
                return;
            }

            var intervalSec = _getSettings().RemoteCheckIntervalSeconds;
            if (intervalSec <= 0)
            {
                return;
            }

            var clampedMs = Math.Max(30, intervalSec) * 1000;
            _remoteInitialTimer = new Timer(_ =>
            {
                if (!_disposed)
                {
                    _ = CheckRemoteStatusAsync(silent: true);
                }
            }, null, 5_000, Timeout.Infinite);

            _remotePollTimer = new Timer(_ =>
            {
                if (!_disposed)
                {
                    _ = CheckRemoteStatusAsync(silent: true);
                }
            }, null, clampedMs, clampedMs);
        }

        public void ScheduleRefresh(int delayMs = RefreshDebounceMs)
        {
            if (_disposed)
            {
                return;
            }

            lock (_watcherGate)
            {
                _refreshTimer?.Dispose();
                _refreshTimer = new Timer(_ =>
                {
                    if (!_disposed)
                    {
                        _ = RefreshAsync();
                    }
                }, null, delayMs, Timeout.Infinite);
            }
        }

        public Task RefreshAsync()
        {
            if (_disposed)
            {
                return Task.CompletedTask;
            }

            lock (_refreshGate)
            {
                if (_refreshInFlight != null)
                {
                    _refreshQueued = true;
                    return _refreshInFlight;
                }

                _refreshInFlight = RefreshLoopAsync();
                return _refreshInFlight;
            }
        }

        private async Task RefreshLoopAsync()
        {
            try
            {
                do
                {
                    lock (_refreshGate)
                    {
                        _refreshQueued = false;
                    }
                    await PerformRefreshAsync().ConfigureAwait(false);
                }
                while (!_disposed && IsRefreshQueued());
            }
            finally
            {
                lock (_refreshGate)
                {
                    _refreshInFlight = null;
                }
            }
        }

        private bool IsRefreshQueued()
        {
            lock (_refreshGate)
            {
                return _refreshQueued;
            }
        }

        private async Task PerformRefreshAsync()
        {
            _refreshing = true;
            _lastErrorMessage = null;
            Refreshed?.Invoke(this, EventArgs.Empty);

            try
            {
                var settings = _getSettings();
                var ignoreMatcher = settings.UseSvnIgnoreFile
                    ? SvnIgnoreMatcher.LoadFromWorkingCopy(WcRoot)
                    : SvnIgnoreMatcher.Empty;

                _model.SetIgnoreMatcher(ignoreMatcher, settings.ApplySvnIgnoreToTracked);

                try
                {
                    var infoRes = await _runner.RunAsync(new[] { "info", "--xml", WcRoot }, new SvnRunOptions
                    {
                        Cwd = WcRoot,
                        Mode = SvnCommandMode.Read
                    }).ConfigureAwait(false);

                    if (_disposed) return;
                    _model.UpdateInfo(SvnXmlParser.ParseSingleInfoXml(infoRes.Stdout));
                    Refreshed?.Invoke(this, EventArgs.Empty);
                }
                catch
                {
                    // Continue to status even if info failed.
                }

                var statusRes = await _runner.RunAsync(new[] { "status", "--xml" }, new SvnRunOptions
                {
                    Cwd = WcRoot,
                    Mode = SvnCommandMode.Read,
                    TimeoutMs = StatusTimeoutMs
                }).ConfigureAwait(false);

                if (_disposed) return;

                var parsed = SvnXmlParser.ParseStatusXml(statusRes.Stdout);
                var allEntries = parsed.SelectMany(g => g.Entries).ToList();
                _model.UpdateEntries(allEntries);
                _hasLoadedOnce = true;

                PersistStagedPaths();
            }
            catch (Exception ex)
            {
                _lastErrorMessage = ex.Message;
            }
            finally
            {
                _refreshing = false;
                if (!_disposed)
                {
                    Refreshed?.Invoke(this, EventArgs.Empty);
                }
            }
        }

        public Task ReloadSvnIgnoreAsync()
        {
            if (_disposed)
            {
                return Task.CompletedTask;
            }

            var settings = _getSettings();
            var matcher = settings.UseSvnIgnoreFile
                ? SvnIgnoreMatcher.LoadFromWorkingCopy(WcRoot)
                : SvnIgnoreMatcher.Empty;
            _model.SetIgnoreMatcher(matcher, settings.ApplySvnIgnoreToTracked);
            Refreshed?.Invoke(this, EventArgs.Empty);
            return Task.CompletedTask;
        }

        public async Task<IncomingStatusSummary> CheckRemoteStatusAsync(bool silent = false, CancellationToken token = default)
        {
            var existing = _remoteCheckInFlight;
            if (existing != null)
            {
                return await existing.ConfigureAwait(false);
            }

            async Task<IncomingStatusSummary> RunCheckAsync()
            {
                _checkingRemote = true;
                RemoteStatusChanged?.Invoke(this, EventArgs.Empty);

                try
                {
                    var res = await _runner.RunAsync(new[] { "status", "-u", "--xml", WcRoot }, new SvnRunOptions
                    {
                        Cwd = WcRoot,
                        Mode = SvnCommandMode.Read,
                        TimeoutMs = StatusTimeoutMs,
                        CancellationToken = token,
                        AllowAuthPrompt = !silent
                    }).ConfigureAwait(false);

                    var parsed = SvnXmlParser.ParseStatusXml(res.Stdout);
                    var summary = RepositoryModel.ExtractIncomingEntries(parsed);
                    _incomingEntries = summary.IncomingEntries;
                    _remoteHeadRevision = summary.RemoteHeadRevision;
                    _lastRemoteCheckAt = DateTimeOffset.UtcNow;
                    _remoteCheckError = null;
                    return summary;
                }
                catch (Exception ex)
                {
                    _remoteCheckError = ex.Message;
                    if (silent)
                    {
                        return new IncomingStatusSummary(_incomingEntries, _incomingEntries.Count, _remoteHeadRevision);
                    }
                    throw;
                }
                finally
                {
                    _checkingRemote = false;
                    _remoteCheckInFlight = null;
                    if (!_disposed)
                    {
                        RemoteStatusChanged?.Invoke(this, EventArgs.Empty);
                    }
                }
            }

            var task = RunCheckAsync();
            _remoteCheckInFlight = task;
            return await task.ConfigureAwait(false);
        }

        public async Task StageAsync(IEnumerable<string> fsPaths, CancellationToken token = default)
        {
            var list = fsPaths.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray();
            if (list.Length == 0)
            {
                return;
            }

            var tracked = new List<string>();
            var toAdd = new List<string>();

            foreach (var p in list)
            {
                var entry = _model.FindEntryByPath(p);
                if (entry?.ItemStatus == SvnItemStatus.Unversioned)
                {
                    if (_pendingAddKeys.Add(entry.Key))
                    {
                        toAdd.Add(entry.FsPath);
                    }
                }
                else
                {
                    tracked.Add(entry?.FsPath ?? p);
                }
            }

            if (tracked.Count > 0)
            {
                _model.StagePaths(tracked);
                PersistStagedPaths();
                StageChanged?.Invoke(this, EventArgs.Empty);
            }

            if (toAdd.Count > 0)
            {
                try
                {
                    await _runner.RunWithTargetsAsync(new[] { "add", "--parents" }, toAdd, new SvnRunOptions
                    {
                        Cwd = WcRoot,
                        Mode = SvnCommandMode.Write,
                        CancellationToken = token
                    }).ConfigureAwait(false);

                    try
                    {
                        var statusRes = await _runner.RunWithTargetsAsync(new[] { "status", "--xml" }, toAdd, new SvnRunOptions
                        {
                            Cwd = WcRoot,
                            Mode = SvnCommandMode.Read,
                            CancellationToken = token
                        }).ConfigureAwait(false);

                        var fresh = SvnXmlParser.ParseStatusXml(statusRes.Stdout).SelectMany(g => g.Entries).ToList();
                        _model.MergeTargetedEntries(toAdd, fresh);
                        var addedPaths = fresh.Where(e => e.ItemStatus != SvnItemStatus.Normal).Select(e => e.Path);
                        _model.StagePaths(toAdd.Concat(addedPaths));
                        PersistStagedPaths();
                        Refreshed?.Invoke(this, EventArgs.Empty);
                    }
                    catch
                    {
                        _model.StagePaths(toAdd);
                        PersistStagedPaths();
                        await RefreshAsync().ConfigureAwait(false);
                    }
                }
                finally
                {
                    foreach (var addedPath in toAdd)
                    {
                        var entry = _model.FindEntryByPath(addedPath);
                        if (entry != null)
                        {
                            _pendingAddKeys.Remove(entry.Key);
                        }
                        else
                        {
                            _pendingAddKeys.Clear();
                        }
                    }
                }
            }
        }

        public Task StageAllAsync(CancellationToken token = default)
        {
            var grouped = _model.ClassifyEntries();
            var targets = grouped.Changes.Select(e => e.FsPath)
                .Concat(grouped.Unversioned.Select(e => e.FsPath));
            return StageAsync(targets, token);
        }

        public void Unstage(IEnumerable<string> fsPaths)
        {
            var list = fsPaths.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray();
            if (list.Length == 0)
            {
                return;
            }
            _model.UnstagePaths(list);
            PersistStagedPaths();
            StageChanged?.Invoke(this, EventArgs.Empty);
        }

        public void UnstageAll()
        {
            _model.UnstageAll();
            PersistStagedPaths();
            StageChanged?.Invoke(this, EventArgs.Empty);
        }

        public async Task AddAsync(IEnumerable<string> fsPaths, CancellationToken token = default)
        {
            var list = fsPaths.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray();
            if (list.Length == 0) return;

            await _runner.RunWithTargetsAsync(new[] { "add", "--parents" }, list, new SvnRunOptions
            {
                Cwd = WcRoot,
                Mode = SvnCommandMode.Write,
                CancellationToken = token
            }).ConfigureAwait(false);

            await RefreshTargetedAsync(list).ConfigureAwait(false);
        }

        public async Task DeleteAsync(IEnumerable<string> fsPaths, bool force = false, CancellationToken token = default)
        {
            var list = fsPaths.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray();
            if (list.Length == 0) return;

            var baseArgs = force ? new[] { "delete", "--force" } : new[] { "delete" };
            await _runner.RunWithTargetsAsync(baseArgs, list, new SvnRunOptions
            {
                Cwd = WcRoot,
                Mode = SvnCommandMode.Write,
                CancellationToken = token
            }).ConfigureAwait(false);

            _model.UnstagePaths(list);
            await RefreshTargetedAsync(list).ConfigureAwait(false);
        }

        public async Task RevertAsync(IEnumerable<string> fsPaths, CancellationToken token = default)
        {
            var list = fsPaths.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray();
            if (list.Length == 0) return;

            await _runner.RunWithTargetsAsync(new[] { "revert" }, list, new SvnRunOptions
            {
                Cwd = WcRoot,
                Mode = SvnCommandMode.Write,
                CancellationToken = token
            }).ConfigureAwait(false);

            _model.UnstagePaths(list);
            await RefreshTargetedAsync(list).ConfigureAwait(false);
        }

        public async Task RevertAllAsync(CancellationToken token = default)
        {
            await _runner.RunAsync(new[] { "revert", "-R", WcRoot }, new SvnRunOptions
            {
                Cwd = WcRoot,
                Mode = SvnCommandMode.Write,
                CancellationToken = token
            }).ConfigureAwait(false);

            _model.UnstageAll();
            PersistStagedPaths();
            await RefreshAsync().ConfigureAwait(false);
        }

        public async Task CommitAsync(string message, IReadOnlyList<string> targets, CancellationToken token = default)
        {
            await _runner.CommitAsync(new SvnCommitOptions
            {
                Cwd = WcRoot,
                Message = message,
                Targets = targets,
                CancellationToken = token
            }).ConfigureAwait(false);

            _model.UnstagePaths(targets);
            CommitMessage = string.Empty;
            await RefreshTargetedAsync(targets, includeInfo: true).ConfigureAwait(false);
            CommittedOrUpdated?.Invoke(this, EventArgs.Empty);
        }

        public async Task<string> UpdateAsync(CancellationToken token = default)
        {
            var result = await _runner.RunAsync(new[] { "update", "--accept", "postpone", WcRoot }, new SvnRunOptions
            {
                Cwd = WcRoot,
                Mode = SvnCommandMode.Write,
                CancellationToken = token
            }).ConfigureAwait(false);

            _incomingEntries = Array.Empty<SvnStatusEntry>();
            _remoteHeadRevision = null;
            _remoteCheckError = null;
            await RefreshAsync().ConfigureAwait(false);
            RemoteStatusChanged?.Invoke(this, EventArgs.Empty);
            CommittedOrUpdated?.Invoke(this, EventArgs.Empty);
            return result.Stdout.Trim();
        }

        public async Task CleanupAsync(CancellationToken token = default)
        {
            await _runner.RunAsync(new[] { "cleanup", WcRoot }, new SvnRunOptions
            {
                Cwd = WcRoot,
                Mode = SvnCommandMode.Write,
                CancellationToken = token
            }).ConfigureAwait(false);

            await RefreshAsync().ConfigureAwait(false);
        }

        public async Task<string> GetBaseContentTextAsync(string fsPath, CancellationToken token = default)
        {
            var res = await _runner.RunBufferAsync(
                new[] { "cat", "-r", "BASE", SvnRunner.EscapeSvnPegPath(fsPath) },
                new SvnRunOptions
                {
                    Cwd = WcRoot,
                    Mode = SvnCommandMode.Read,
                    CancellationToken = token
                }).ConfigureAwait(false);
            return SvnRunner.DecodeSvnTextBuffer(res.StdoutBytes);
        }

        public async Task<string> GetRevisionContentTextAsync(string repoUrl, int revision, CancellationToken token = default)
        {
            var res = await _runner.RunBufferAsync(
                new[] { "cat", "-r", revision.ToString(), $"{repoUrl}@{revision}" },
                new SvnRunOptions
                {
                    Cwd = WcRoot,
                    Mode = SvnCommandMode.Read,
                    CancellationToken = token
                }).ConfigureAwait(false);
            return SvnRunner.DecodeSvnTextBuffer(res.StdoutBytes);
        }

        public async Task<(IReadOnlyList<SvnLogEntry> Entries, SvnInfoResult? Info)> GetLogAsync(
            int limit = 30,
            int? startRevision = null,
            CancellationToken token = default)
        {
            await EnsureInfoLoadedAsync(token).ConfigureAwait(false);
            var revRange = startRevision.HasValue ? $"{startRevision.Value}:1" : "HEAD:1";
            var res = await _runner.RunAsync(
                new[] { "log", "--xml", "-v", "-r", revRange, "-l", limit.ToString(), WcRoot },
                new SvnRunOptions
                {
                    Cwd = WcRoot,
                    Mode = SvnCommandMode.Read,
                    TimeoutMs = StatusTimeoutMs,
                    CancellationToken = token
                }).ConfigureAwait(false);
            return (SvnXmlParser.ParseLogXml(res.Stdout), _model.GetInfo());
        }

        public async Task<(IReadOnlyList<SvnLogEntry> Entries, SvnInfoResult? Info)> GetFileLogAsync(
            string fsPath,
            int limit = 25,
            int? startRevision = null,
            CancellationToken token = default,
            bool allowAuthPrompt = true)
        {
            await EnsureInfoLoadedAsync(token, allowAuthPrompt).ConfigureAwait(false);
            var revRange = startRevision.HasValue ? $"{startRevision.Value}:1" : "HEAD:1";
            var res = await _runner.RunAsync(
                new[] { "log", "--xml", "-v", "-r", revRange, "-l", limit.ToString(), SvnRunner.EscapeSvnPegPath(fsPath) },
                new SvnRunOptions
                {
                    Cwd = WcRoot,
                    Mode = SvnCommandMode.Read,
                    TimeoutMs = StatusTimeoutMs,
                    CancellationToken = token,
                    AllowAuthPrompt = allowAuthPrompt
                }).ConfigureAwait(false);
            return (SvnXmlParser.ParseLogXml(res.Stdout), _model.GetInfo());
        }

        public async Task<SvnLogEntry?> GetRevisionLogEntryAsync(int revision, CancellationToken token = default)
        {
            var res = await _runner.RunAsync(
                new[] { "log", "--xml", "-v", "-r", revision.ToString(), WcRoot },
                new SvnRunOptions
                {
                    Cwd = WcRoot,
                    Mode = SvnCommandMode.Read,
                    TimeoutMs = StatusTimeoutMs,
                    CancellationToken = token
                }).ConfigureAwait(false);
            return SvnXmlParser.ParseLogXml(res.Stdout).FirstOrDefault();
        }

        public async Task<(IReadOnlyList<SvnLogEntry> Entries, SvnInfoResult? Info)> SearchLogAsync(
            string query,
            int scanLimit = 200,
            CancellationToken token = default)
        {
            var trimmed = (query ?? string.Empty).Trim();
            if (string.IsNullOrEmpty(trimmed))
            {
                return await GetLogAsync(30, null, token).ConfigureAwait(false);
            }

            var revQuery = RepositoryModel.ParseSearchRevisionQuery(trimmed);
            if (revQuery.HasValue)
            {
                try
                {
                    var revRes = await _runner.RunAsync(
                        new[] { "log", "--xml", "-v", "-r", revQuery.Value.ToString(), WcRoot },
                        new SvnRunOptions
                        {
                            Cwd = WcRoot,
                            Mode = SvnCommandMode.Read,
                            TimeoutMs = StatusTimeoutMs,
                            CancellationToken = token
                        }).ConfigureAwait(false);
                    return (SvnXmlParser.ParseLogXml(revRes.Stdout), _model.GetInfo());
                }
                catch (SvnCommandError ex) when (NoSuchRevisionRegex.IsMatch(ex.Stderr))
                {
                    return (Array.Empty<SvnLogEntry>(), _model.GetInfo());
                }
            }

            var globPattern = trimmed.IndexOfAny(new[] { '*', '?' }) >= 0 ? trimmed : $"*{trimmed}*";
            var res = await _runner.RunAsync(
                new[] { "log", "--xml", "-v", "-r", "HEAD:1", "--search", globPattern, "-l", scanLimit.ToString(), WcRoot },
                new SvnRunOptions
                {
                    Cwd = WcRoot,
                    Mode = SvnCommandMode.Read,
                    TimeoutMs = StatusTimeoutMs,
                    CancellationToken = token
                }).ConfigureAwait(false);
            return (SvnXmlParser.ParseLogXml(res.Stdout), _model.GetInfo());
        }

        public async Task<IReadOnlyList<SvnBlameLine>> BlameFileAsync(
            string fsPath,
            CancellationToken token = default,
            bool allowAuthPrompt = true)
        {
            var res = await _runner.RunAsync(
                new[] { "blame", "--xml", SvnRunner.EscapeSvnPegPath(fsPath) },
                new SvnRunOptions
                {
                    Cwd = WcRoot,
                    Mode = SvnCommandMode.Read,
                    TimeoutMs = 15_000,
                    CancellationToken = token,
                    AllowAuthPrompt = allowAuthPrompt
                }).ConfigureAwait(false);
            return SvnXmlParser.ParseBlameXml(res.Stdout);
        }

        public async Task ResolveConflictsAsync(IEnumerable<string> fsPaths, SvnResolveAccept accept, CancellationToken token = default)
        {
            var list = fsPaths.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray();
            if (list.Length == 0) return;

            await _runner.RunWithTargetsAsync(new[] { "resolve", "--accept", accept.ToCliFlag() }, list, new SvnRunOptions
            {
                Cwd = WcRoot,
                Mode = SvnCommandMode.Write,
                CancellationToken = token
            }).ConfigureAwait(false);

            await RefreshTargetedAsync(list).ConfigureAwait(false);
        }

        public async Task<SvnConflictArtifacts?> GetConflictArtifactsAsync(string fsPath, CancellationToken token = default)
        {
            var absPath = Path.GetFullPath(fsPath);
            var parentDir = Path.GetDirectoryName(absPath) ?? WcRoot;
            var fileName = Path.GetFileName(absPath);

            SvnConflictArtifacts? xmlArtifacts = null;
            try
            {
                var infoRes = await _runner.RunAsync(
                    new[] { "info", "--xml", SvnRunner.EscapeSvnPegPath(absPath) },
                    new SvnRunOptions { Cwd = WcRoot, Mode = SvnCommandMode.Read, CancellationToken = token }).ConfigureAwait(false);
                xmlArtifacts = SvnXmlParser.ParseConflictInfoXml(infoRes.Stdout);
            }
            catch
            {
                // Sidecar file scan fallback below.
            }

            string? ResolveExisting(string? candidate)
            {
                if (string.IsNullOrWhiteSpace(candidate)) return null;
                if (Path.IsPathRooted(candidate))
                {
                    return File.Exists(candidate) ? candidate : null;
                }
                var fromParent = Path.GetFullPath(Path.Combine(parentDir, candidate));
                if (File.Exists(fromParent)) return fromParent;
                var fromRoot = Path.GetFullPath(Path.Combine(WcRoot, candidate));
                return File.Exists(fromRoot) ? fromRoot : null;
            }

            var baseFile = ResolveExisting(xmlArtifacts?.BaseFile);
            var mineFile = ResolveExisting(xmlArtifacts?.MineFile);
            var theirsFile = ResolveExisting(xmlArtifacts?.TheirsFile);
            int? baseRevision = null;
            int? theirsRevision = null;

            try
            {
                if (Directory.Exists(parentDir))
                {
                    var revFiles = new List<(int Rev, string Path)>();
                    var mineCandidateName = fileName + ".mine";

                    foreach (var entryPath in Directory.EnumerateFiles(parentDir))
                    {
                        var entryName = Path.GetFileName(entryPath);
                        if (string.Equals(entryName, mineCandidateName, StringComparison.OrdinalIgnoreCase) && mineFile == null)
                        {
                            mineFile = entryPath;
                            continue;
                        }
                        if (entryName.StartsWith(fileName + ".r", StringComparison.OrdinalIgnoreCase))
                        {
                            var revStr = entryName.Substring(fileName.Length + 2);
                            if (DigitsRegex.IsMatch(revStr) && int.TryParse(revStr, out var rev))
                            {
                                revFiles.Add((rev, entryPath));
                            }
                        }
                    }

                    revFiles.Sort((a, b) => a.Rev.CompareTo(b.Rev));
                    if (revFiles.Count >= 2)
                    {
                        baseRevision = revFiles[0].Rev;
                        theirsRevision = revFiles[revFiles.Count - 1].Rev;
                        baseFile = revFiles[0].Path;
                        theirsFile = revFiles[revFiles.Count - 1].Path;
                    }
                    else if (revFiles.Count == 1)
                    {
                        theirsRevision = revFiles[0].Rev;
                        theirsFile ??= revFiles[0].Path;
                    }
                }
            }
            catch
            {
                // Best-effort sidecar scan.
            }

            if (baseFile == null && mineFile == null && theirsFile == null)
            {
                return null;
            }

            return new SvnConflictArtifacts(baseFile, mineFile, theirsFile, baseRevision, theirsRevision, xmlArtifacts?.Kind ?? "text");
        }

        public async Task<IReadOnlyList<SvnListEntry>> ListRemoteAsync(string repoSubpath, CancellationToken token = default)
        {
            await EnsureInfoLoadedAsync(token).ConfigureAwait(false);
            var info = _model.GetInfo();
            var repoRoot = info?.RepositoryRoot ?? info?.Url;
            if (string.IsNullOrWhiteSpace(repoRoot))
            {
                return Array.Empty<SvnListEntry>();
            }

            var cleaned = (repoSubpath ?? string.Empty).TrimStart('/');
            var targetUrl = string.IsNullOrEmpty(cleaned)
                ? repoRoot!.TrimEnd('/')
                : RepositoryModel.EncodeRepoUrlSubpath(repoRoot!, cleaned);

            try
            {
                var res = await _runner.RunAsync(new[] { "list", "--xml", targetUrl }, new SvnRunOptions
                {
                    Cwd = WcRoot,
                    Mode = SvnCommandMode.Read,
                    CancellationToken = token
                }).ConfigureAwait(false);
                return SvnXmlParser.ParseListXml(res.Stdout);
            }
            catch (SvnCommandError ex) when (NotExistInRevRegex.IsMatch(ex.Stderr))
            {
                return Array.Empty<SvnListEntry>();
            }
        }

        public async Task<BranchTagListing> ListBranchesAndTagsAsync(CancellationToken token = default)
        {
            await EnsureInfoLoadedAsync(token).ConfigureAwait(false);
            var info = _model.GetInfo();

            Task<IReadOnlyList<SvnListEntry>> SafeList(string sub)
                => ListRemoteAsync(sub, token).ContinueWith<IReadOnlyList<SvnListEntry>>(
                    t => t.IsFaulted ? Array.Empty<SvnListEntry>() : t.Result,
                    TaskScheduler.Default);

            var rootTask = SafeList(string.Empty);
            var branchTask = SafeList("branches");
            var tagTask = SafeList("tags");
            await Task.WhenAll(rootTask, branchTask, tagTask).ConfigureAwait(false);

            return new BranchTagListing(
                rootTask.Result.Any(e => e.Kind == SvnNodeKind.Dir && e.Name == "trunk"),
                branchTask.Result.Where(e => e.Kind == SvnNodeKind.Dir).Select(e => e.Name).ToArray(),
                tagTask.Result.Where(e => e.Kind == SvnNodeKind.Dir).Select(e => e.Name).ToArray(),
                info?.RepositoryRoot,
                info?.Url);
        }

        public async Task<string> SwitchBranchAsync(string targetUrl, CancellationToken token = default)
        {
            var result = await _runner.RunAsync(new[] { "switch", "--accept", "postpone", targetUrl, WcRoot }, new SvnRunOptions
            {
                Cwd = WcRoot,
                Mode = SvnCommandMode.Write,
                CancellationToken = token
            }).ConfigureAwait(false);

            _incomingEntries = Array.Empty<SvnStatusEntry>();
            _remoteHeadRevision = null;
            await RefreshAsync().ConfigureAwait(false);
            RemoteStatusChanged?.Invoke(this, EventArgs.Empty);
            CommittedOrUpdated?.Invoke(this, EventArgs.Empty);
            return result.Stdout.Trim();
        }

        public Task CreateBranchOrTagAsync(string source, string destUrl, string message, int? revision = null, CancellationToken token = default)
            => _runner.CopyAsync(WcRoot, source, destUrl, message, revision, token: token);

        public async Task<string> MergeAsync(string sourceUrl, string[]? revisionArgs = null, bool dryRun = false, CancellationToken token = default)
        {
            var args = new List<string> { "merge" };
            if (dryRun)
            {
                args.Add("--dry-run");
            }
            else
            {
                args.Add("--accept");
                args.Add("postpone");
            }

            if (revisionArgs != null && revisionArgs.Length > 0)
            {
                args.AddRange(revisionArgs);
            }
            args.Add(sourceUrl);
            args.Add(WcRoot);

            var res = await _runner.RunAsync(args, new SvnRunOptions
            {
                Cwd = WcRoot,
                Mode = dryRun ? SvnCommandMode.Read : SvnCommandMode.Write,
                TimeoutMs = StatusTimeoutMs,
                CancellationToken = token
            }).ConfigureAwait(false);

            if (!dryRun)
            {
                await RefreshAsync().ConfigureAwait(false);
                CommittedOrUpdated?.Invoke(this, EventArgs.Empty);
            }

            return res.Stdout.Trim();
        }

        public async Task<List<(string DirPath, List<string> Added)>> AddToSvnPropertyIgnoreAsync(IEnumerable<string> fsPaths, CancellationToken token = default)
        {
            var grouped = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
            foreach (var target in fsPaths)
            {
                var abs = Path.GetFullPath(target);
                var parentDir = Path.GetDirectoryName(abs);
                var basename = Path.GetFileName(abs);
                if (string.IsNullOrEmpty(parentDir) || string.IsNullOrEmpty(basename) || !ContainsPath(parentDir!))
                {
                    continue;
                }
                if (!grouped.TryGetValue(parentDir!, out var list))
                {
                    list = new List<string>();
                    grouped[parentDir!] = list;
                }
                list.Add(basename);
            }

            var updatedDirs = new List<(string DirPath, List<string> Added)>();
            foreach (var kv in grouped)
            {
                var parentDir = kv.Key;
                try
                {
                    await _runner.RunAsync(
                        new[] { "info", "--xml", SvnRunner.EscapeSvnPegPath(parentDir) },
                        new SvnRunOptions { Cwd = WcRoot, Mode = SvnCommandMode.Read, CancellationToken = token }).ConfigureAwait(false);
                }
                catch
                {
                    throw new SvnCommandError(
                        $"Cannot set svn:ignore on \"{Path.GetFileName(parentDir)}\": parent directory is not under SVN version control.",
                        SvnErrorCode.CommandFailed);
                }

                string? existingIgnore = null;
                try
                {
                    var propRes = await _runner.RunAsync(
                        new[] { "proplist", "--xml", "-v", "--depth", "empty", SvnRunner.EscapeSvnPegPath(parentDir) },
                        new SvnRunOptions { Cwd = WcRoot, Mode = SvnCommandMode.Read, CancellationToken = token }).ConfigureAwait(false);
                    var props = SvnXmlParser.ParsePropertiesXml(propRes.Stdout);
                    props.TryGetValue("svn:ignore", out existingIgnore);
                }
                catch
                {
                    existingIgnore = null;
                }

                var (nextValue, added) = RepositoryModel.MergeSvnPropertyIgnoreValue(existingIgnore, kv.Value);
                if (added.Count > 0)
                {
                    await _runner.SetPropertyFromFileAsync(WcRoot, "svn:ignore", nextValue, parentDir, token: token).ConfigureAwait(false);
                }
                updatedDirs.Add((parentDir, added));
            }

            if (updatedDirs.Any(d => d.Added.Count > 0))
            {
                await RefreshAsync().ConfigureAwait(false);
            }

            return updatedDirs;
        }

        private async Task EnsureInfoLoadedAsync(CancellationToken token, bool allowAuthPrompt = true)
        {
            if (_model.GetInfo() != null)
            {
                return;
            }
            try
            {
                var infoRes = await _runner.RunAsync(new[] { "info", "--xml", WcRoot }, new SvnRunOptions
                {
                    Cwd = WcRoot,
                    Mode = SvnCommandMode.Read,
                    CancellationToken = token,
                    AllowAuthPrompt = allowAuthPrompt
                }).ConfigureAwait(false);
                _model.UpdateInfo(SvnXmlParser.ParseSingleInfoXml(infoRes.Stdout));
            }
            catch
            {
                // Best-effort.
            }
        }

        private async Task RefreshTargetedAsync(IReadOnlyList<string> targetPaths, bool includeInfo = false)
        {
            if (_disposed || targetPaths.Count == 0) return;

            try
            {
                var statusTask = _runner.RunWithTargetsAsync(new[] { "status", "--xml" }, targetPaths, new SvnRunOptions
                {
                    Cwd = WcRoot,
                    Mode = SvnCommandMode.Read
                });
                var infoTask = includeInfo
                    ? _runner.RunAsync(new[] { "info", "--xml", WcRoot }, new SvnRunOptions { Cwd = WcRoot, Mode = SvnCommandMode.Read })
                        .ContinueWith<SvnRunResult?>(t => t.IsFaulted ? null : t.Result, TaskScheduler.Default)
                    : Task.FromResult<SvnRunResult?>(null);

                var statusResult = await statusTask.ConfigureAwait(false);
                var infoResult = await infoTask.ConfigureAwait(false);
                if (_disposed) return;

                if (infoResult != null)
                {
                    _model.UpdateInfo(SvnXmlParser.ParseSingleInfoXml(infoResult.Stdout));
                }

                var fresh = SvnXmlParser.ParseStatusXml(statusResult.Stdout).SelectMany(g => g.Entries).ToList();
                _model.MergeTargetedEntries(targetPaths, fresh);
                PersistStagedPaths();
                Refreshed?.Invoke(this, EventArgs.Empty);

                if (_refreshInFlight != null)
                {
                    _refreshQueued = true;
                }
            }
            catch
            {
                await RefreshAsync().ConfigureAwait(false);
            }
        }

        private void PersistStagedPaths()
            => _stateStore.Set(StagedStateKeyPrefix + RepositoryModel.NormalizePathKey(WcRoot), _model.GetStagedPaths().ToArray());

        public void Dispose()
        {
            _disposed = true;
            lock (_watcherGate)
            {
                _refreshTimer?.Dispose();
                _refreshTimer = null;
            }
            _remoteInitialTimer?.Dispose();
            _remotePollTimer?.Dispose();
            _watcher?.Dispose();
        }
    }
}

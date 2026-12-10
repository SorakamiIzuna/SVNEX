using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.Globalization;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Input;
using System.Windows.Media;
using Microsoft.VisualStudio.Shell;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;
using SVNEX.Vsix.Services;

namespace SVNEX.Vsix.ToolWindows
{
    public sealed class CommitPathItemVm
    {
        public int Revision { get; }
        public SvnLogPathChange Change { get; }
        public string ActionCode { get; }
        public Brush ActionBrush { get; }
        public string DisplayPath { get; }

        public CommitPathItemVm(int revision, SvnLogPathChange change)
        {
            Revision = revision;
            Change = change;
            DisplayPath = change.CopyFromPath != null && change.CopyFromRev.HasValue
                ? $"{change.Path}  ←  {change.CopyFromPath}@r{change.CopyFromRev.Value}"
                : change.Path;

            ActionCode = change.Action.ToString();
            var color = change.Action switch
            {
                SvnLogPathAction.A => Color.FromRgb(115, 201, 145),
                SvnLogPathAction.D => Color.FromRgb(199, 78, 57),
                SvnLogPathAction.R => Color.FromRgb(86, 156, 214),
                _ => Color.FromRgb(226, 192, 141)
            };
            var brush = new SolidColorBrush(color);
            brush.Freeze();
            ActionBrush = brush;
        }
    }

    public sealed class CommitRowVm : ObservableObject
    {
        private bool _isExpanded;

        public SvnLogEntry Entry { get; }
        public int Revision => Entry.Revision;
        public string RevisionBadge => $"r{Entry.Revision}";
        public string SubjectLine { get; }
        public string FullMessage => string.IsNullOrWhiteSpace(Entry.Message) ? "(no commit message)" : Entry.Message.Trim();
        public string MetaLine { get; }
        public int FileCount => Entry.Paths.Count;
        public bool IsCurrentWorkingRev { get; }
        public IReadOnlyList<CommitPathItemVm> Paths { get; }

        public bool IsExpanded
        {
            get => _isExpanded;
            set => SetProperty(ref _isExpanded, value);
        }

        public CommitRowVm(SvnLogEntry entry, bool isCurrentWorkingRev, bool isExpanded)
        {
            Entry = entry;
            IsCurrentWorkingRev = isCurrentWorkingRev;
            _isExpanded = isExpanded;

            var msg = string.IsNullOrWhiteSpace(entry.Message) ? "(no commit message)" : entry.Message.Trim();
            var firstLine = msg.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "(no commit message)";
            SubjectLine = firstLine;
            MetaLine = $"{entry.Author} • {FormatRelativeTime(entry.Date)} • {entry.Paths.Count} file(s)";
            Paths = entry.Paths.Select(p => new CommitPathItemVm(entry.Revision, p)).ToArray();
        }

        public static string FormatRelativeTime(string isoDate)
        {
            if (string.IsNullOrWhiteSpace(isoDate)) return string.Empty;
            if (!DateTimeOffset.TryParse(isoDate, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var parsed))
            {
                return isoDate;
            }
            var diff = DateTimeOffset.UtcNow - parsed.ToUniversalTime();
            if (diff.TotalSeconds < 60) return "just now";
            if (diff.TotalMinutes < 60) return $"{(int)diff.TotalMinutes}m ago";
            if (diff.TotalHours < 24) return $"{(int)diff.TotalHours}h ago";
            if (diff.TotalDays < 30) return $"{(int)diff.TotalDays}d ago";
            if (diff.TotalDays < 365) return $"{(int)(diff.TotalDays / 30)}mo ago";
            return $"{(int)(diff.TotalDays / 365)}y ago";
        }
    }

    public sealed class CommitGraphViewModel : ObservableObject
    {
        private const int DefaultPageSize = 30;
        private readonly SvnExtensionHost _host;
        private readonly Dictionary<string, (List<SvnLogEntry> Entries, bool HasMore, int? LastWcRev, bool Stale, string? Error)> _cacheByRoot =
            new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, (string Query, List<SvnLogEntry> Entries, string? Error)> _serverSearchByRoot =
            new(StringComparer.OrdinalIgnoreCase);

        private SvnRepositoryService? _boundRepo;
        private string _repoHeaderText = "No active SVN repository";
        private string _searchQuery = string.Empty;
        private string _statusText = string.Empty;
        private bool _isLoading;
        private bool _hasMore;
        private bool _hasWorkingChanges;
        private string _workingChangesText = string.Empty;
        private int? _expandedRevision;

        public ObservableCollection<CommitRowVm> Commits { get; } = new();

        public ICommand RefreshCommand { get; }
        public ICommand LoadMoreCommand { get; }
        public ICommand SearchServerCommand { get; }
        public ICommand ClearSearchCommand { get; }
        public ICommand ToggleExpandCommand { get; }
        public ICommand OpenPathDiffCommand { get; }
        public ICommand OpenTortoiseLogCommand { get; }
        public ICommand FocusWorkingCopyCommand { get; }

        public CommitGraphViewModel(SvnExtensionHost host)
        {
            _host = host;

            RefreshCommand = new AsyncRelayCommand(_ => RefreshAsync());
            LoadMoreCommand = new AsyncRelayCommand(_ => LoadMoreAsync());
            SearchServerCommand = new AsyncRelayCommand(_ => SearchServerAsync());
            ClearSearchCommand = new RelayCommand(_ =>
            {
                SearchQuery = string.Empty;
                var active = _host.RepositoryManager.GetActiveRepository();
                if (active != null) _serverSearchByRoot.Remove(active.WcRoot);
                RebuildRows();
            });
            ToggleExpandCommand = new RelayCommand(p =>
            {
                if (p is CommitRowVm row)
                {
                    _expandedRevision = _expandedRevision == row.Revision ? null : row.Revision;
                    row.IsExpanded = _expandedRevision == row.Revision;
                }
            });
            OpenPathDiffCommand = new AsyncRelayCommand(async p =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null && p is CommitPathItemVm item)
                {
                    await _host.DiffService.OpenRevisionDiffAsync(repo, item.Change, item.Revision);
                }
            });
            OpenTortoiseLogCommand = new AsyncRelayCommand(async _ =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null)
                {
                    await _host.LaunchTortoiseAsync(TortoiseCommand.Log, new[] { repo.WcRoot }, repo);
                }
            });
            FocusWorkingCopyCommand = new AsyncRelayCommand(_ => WorkingCopyToolWindow.ShowAsync());

            _host.RepositoryManager.RepositoriesChanged += (_, _) => ScheduleSync(false);
            _host.RepositoryManager.ActiveRepositoryChanged += (_, _) =>
            {
                _expandedRevision = null;
                ScheduleSync(true);
            };

            BindActiveRepo(_host.RepositoryManager.GetActiveRepository());
            _ = EnsureLoadedAsync(force: false);
        }

        public string RepoHeaderText { get => _repoHeaderText; set => SetProperty(ref _repoHeaderText, value); }
        public string StatusText { get => _statusText; set => SetProperty(ref _statusText, value); }
        public bool IsLoading { get => _isLoading; set => SetProperty(ref _isLoading, value); }
        public bool HasMore { get => _hasMore; set => SetProperty(ref _hasMore, value); }
        public bool HasWorkingChanges { get => _hasWorkingChanges; set => SetProperty(ref _hasWorkingChanges, value); }
        public string WorkingChangesText { get => _workingChangesText; set => SetProperty(ref _workingChangesText, value); }

        public string SearchQuery
        {
            get => _searchQuery;
            set
            {
                if (SetProperty(ref _searchQuery, value ?? string.Empty))
                {
                    if (string.IsNullOrWhiteSpace(_searchQuery))
                    {
                        var active = _host.RepositoryManager.GetActiveRepository();
                        if (active != null) _serverSearchByRoot.Remove(active.WcRoot);
                    }
                    RebuildRows();
                }
            }
        }

        private void BindActiveRepo(SvnRepositoryService? repo)
        {
            if (ReferenceEquals(_boundRepo, repo)) return;
            if (_boundRepo != null)
            {
                _boundRepo.CommittedOrUpdated -= OnRepoCommittedOrUpdated;
                _boundRepo.Refreshed -= OnRepoRefreshed;
            }
            _boundRepo = repo;
            if (_boundRepo != null)
            {
                _boundRepo.CommittedOrUpdated += OnRepoCommittedOrUpdated;
                _boundRepo.Refreshed += OnRepoRefreshed;
            }
        }

        private void OnRepoCommittedOrUpdated(object sender, EventArgs e)
        {
            if (sender is SvnRepositoryService repo && _cacheByRoot.TryGetValue(repo.WcRoot, out var cached))
            {
                _cacheByRoot[repo.WcRoot] = (cached.Entries, cached.HasMore, cached.LastWcRev, true, cached.Error);
            }
            ScheduleSync(true);
        }

        private void OnRepoRefreshed(object sender, EventArgs e) => ScheduleSync(false);

        private void ScheduleSync(bool fetchIfStale)
        {
            ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                BindActiveRepo(_host.RepositoryManager.GetActiveRepository());
                RebuildRows();
                if (fetchIfStale)
                {
                    await EnsureLoadedAsync(force: false);
                }
            }).FireAndForget();
        }

        public async Task EnsureLoadedAsync(bool force)
        {
            var active = _host.RepositoryManager.GetActiveRepository();
            if (active == null)
            {
                RebuildRows();
                return;
            }

            if (!force && _cacheByRoot.TryGetValue(active.WcRoot, out var existing) && existing.Entries.Count > 0 && !existing.Stale)
            {
                RebuildRows();
                return;
            }

            await FetchLogAsync(active, loadMore: false);
        }

        public Task RefreshAsync()
        {
            var active = _host.RepositoryManager.GetActiveRepository();
            if (active == null) return Task.CompletedTask;
            if (!string.IsNullOrWhiteSpace(SearchQuery) && _serverSearchByRoot.ContainsKey(active.WcRoot))
            {
                return SearchServerAsync();
            }
            return FetchLogAsync(active, loadMore: false);
        }

        private Task LoadMoreAsync()
        {
            var active = _host.RepositoryManager.GetActiveRepository();
            return active == null ? Task.CompletedTask : FetchLogAsync(active, loadMore: true);
        }

        private async Task SearchServerAsync()
        {
            var active = _host.RepositoryManager.GetActiveRepository();
            var q = SearchQuery.Trim();
            if (active == null || string.IsNullOrEmpty(q))
            {
                RebuildRows();
                return;
            }

            IsLoading = true;
            StatusText = $"Searching server history for \"{q}\"...";
            try
            {
                var (entries, _) = await active.SearchLogAsync(q, 200);
                _serverSearchByRoot[active.WcRoot] = (q, entries.ToList(), null);
            }
            catch (Exception ex)
            {
                _serverSearchByRoot[active.WcRoot] = (q, new List<SvnLogEntry>(), ex.Message);
            }
            finally
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                IsLoading = false;
                RebuildRows();
            }
        }

        private async Task FetchLogAsync(SvnRepositoryService repo, bool loadMore)
        {
            int? startRev = null;
            if (loadMore && _cacheByRoot.TryGetValue(repo.WcRoot, out var existing) && existing.Entries.Count > 0)
            {
                var oldest = existing.Entries[existing.Entries.Count - 1];
                if (oldest.Revision <= 1) return;
                startRev = oldest.Revision - 1;
            }

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            IsLoading = true;
            StatusText = loadMore ? "Loading older commits..." : "Loading SVN log...";

            try
            {
                var (entries, info) = await repo.GetLogAsync(DefaultPageSize, startRev);
                var combined = loadMore && _cacheByRoot.TryGetValue(repo.WcRoot, out var prev)
                    ? new List<SvnLogEntry>(prev.Entries)
                    : new List<SvnLogEntry>();
                var seen = new HashSet<int>(combined.Select(e => e.Revision));
                foreach (var entry in entries)
                {
                    if (seen.Add(entry.Revision))
                    {
                        combined.Add(entry);
                    }
                }

                var hasMore = entries.Count >= DefaultPageSize && (combined.LastOrDefault()?.Revision ?? 0) > 1;
                _cacheByRoot[repo.WcRoot] = (combined, hasMore, info?.Revision ?? repo.GetRevision(), false, null);
            }
            catch (Exception ex)
            {
                var prevEntries = _cacheByRoot.TryGetValue(repo.WcRoot, out var prev) ? prev.Entries : new List<SvnLogEntry>();
                _cacheByRoot[repo.WcRoot] = (prevEntries, false, repo.GetRevision(), false, ex.Message);
            }
            finally
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                IsLoading = false;
                RebuildRows();
            }
        }

        private void RebuildRows()
        {
            var active = _host.RepositoryManager.GetActiveRepository();
            if (active == null)
            {
                RepoHeaderText = "No active SVN repository";
                HasWorkingChanges = false;
                Commits.Clear();
                HasMore = false;
                StatusText = "Open an SVN working copy to inspect commit history.";
                return;
            }

            var wcRev = active.GetRevision();
            RepoHeaderText = $"{active.Label}  •  {active.GetBranchLabel()}" + (wcRev.HasValue ? $"  •  r{wcRev.Value}" : string.Empty);

            var dirtyCount = active.GetTotalVisibleCount();
            HasWorkingChanges = dirtyCount > 0;
            WorkingChangesText = $"Working Copy ({dirtyCount} pending change(s)) — click to view";

            IEnumerable<SvnLogEntry> sourceEntries;
            string? error = null;
            var hasMore = false;

            var q = SearchQuery.Trim();
            if (!string.IsNullOrEmpty(q) && _serverSearchByRoot.TryGetValue(active.WcRoot, out var searchRes) &&
                string.Equals(searchRes.Query, q, StringComparison.Ordinal))
            {
                sourceEntries = searchRes.Entries;
                error = searchRes.Error;
                StatusText = error != null
                    ? $"Search error: {error}"
                    : $"{searchRes.Entries.Count} server match(es) for \"{q}\"";
            }
            else if (_cacheByRoot.TryGetValue(active.WcRoot, out var cached))
            {
                error = cached.Error;
                hasMore = string.IsNullOrEmpty(q) && cached.HasMore;
                sourceEntries = string.IsNullOrEmpty(q)
                    ? cached.Entries
                    : cached.Entries.Where(e => MatchesQuery(e, q));
                var filteredCount = sourceEntries.Count();
                StatusText = error != null
                    ? $"Log error: {error}"
                    : string.IsNullOrEmpty(q)
                        ? $"Showing {filteredCount} revision(s)"
                        : $"{filteredCount} local match(es) — press Enter to search server history";
            }
            else
            {
                sourceEntries = Array.Empty<SvnLogEntry>();
                if (!IsLoading) StatusText = "Click Refresh to load history.";
            }

            HasMore = hasMore;
            Commits.Clear();
            foreach (var entry in sourceEntries)
            {
                Commits.Add(new CommitRowVm(entry, wcRev.HasValue && entry.Revision == wcRev.Value, _expandedRevision == entry.Revision));
            }
        }

        private static bool MatchesQuery(SvnLogEntry entry, string q)
        {
            var revToken = $"r{entry.Revision}";
            if (string.Equals(revToken, q, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(entry.Revision.ToString(), q, StringComparison.Ordinal) ||
                revToken.IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return true;
            }
            if (entry.Author.IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0) return true;
            if (entry.Message.IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0) return true;
            return entry.Paths.Any(p => p.Path.IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0);
        }
    }
}

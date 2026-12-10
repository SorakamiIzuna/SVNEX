using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.Shell;
using SVNEX.Core.Ai;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;
using SVNEX.Vsix.Options;
using SVNEX.Vsix.Services;

namespace SVNEX.Vsix.ToolWindows
{
    public enum SvnGroupKind
    {
        Conflicts,
        Staged,
        Changes,
        Unversioned,
        Missing,
        Ignored
    }

    public abstract class ObservableObject : INotifyPropertyChanged
    {
        public event PropertyChangedEventHandler? PropertyChanged;

        protected void OnPropertyChanged([CallerMemberName] string? propertyName = null)
            => PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName));

        protected bool SetProperty<T>(ref T field, T value, [CallerMemberName] string? propertyName = null)
        {
            if (EqualityComparer<T>.Default.Equals(field, value)) return false;
            field = value;
            OnPropertyChanged(propertyName);
            return true;
        }
    }

    public sealed class AsyncRelayCommand : ICommand
    {
        private readonly Func<object?, Task> _executeAsync;
        private readonly Func<object?, bool>? _canExecute;

        public AsyncRelayCommand(Func<object?, Task> executeAsync, Func<object?, bool>? canExecute = null)
        {
            _executeAsync = executeAsync;
            _canExecute = canExecute;
        }

        public event EventHandler? CanExecuteChanged
        {
            add => CommandManager.RequerySuggested += value;
            remove => CommandManager.RequerySuggested -= value;
        }

        public bool CanExecute(object? parameter) => _canExecute?.Invoke(parameter) ?? true;

        public void Execute(object? parameter)
        {
            ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                try
                {
                    await _executeAsync(parameter);
                }
                catch (Exception ex)
                {
                    await SvnExtensionHost.Instance.HandleErrorAsync(ex);
                }
            }).FireAndForget();
        }
    }

    public sealed class RelayCommand : ICommand
    {
        private readonly Action<object?> _execute;
        private readonly Func<object?, bool>? _canExecute;

        public RelayCommand(Action<object?> execute, Func<object?, bool>? canExecute = null)
        {
            _execute = execute;
            _canExecute = canExecute;
        }

        public event EventHandler? CanExecuteChanged
        {
            add => CommandManager.RequerySuggested += value;
            remove => CommandManager.RequerySuggested -= value;
        }

        public bool CanExecute(object? parameter) => _canExecute?.Invoke(parameter) ?? true;
        public void Execute(object? parameter) => _execute(parameter);
    }

    public abstract class WorkingCopyNodeVm : ObservableObject
    {
        private bool _isExpanded = true;
        public ObservableCollection<WorkingCopyNodeVm> Children { get; } = new();

        public bool IsExpanded
        {
            get => _isExpanded;
            set => SetProperty(ref _isExpanded, value);
        }
    }

    public sealed class GroupNodeVm : WorkingCopyNodeVm
    {
        public string Key { get; }
        public SvnGroupKind Kind { get; }
        public string Label { get; }
        public int Count { get; }
        public IReadOnlyList<string> FilePaths { get; }

        public bool CanStageAll => Kind == SvnGroupKind.Changes || Kind == SvnGroupKind.Unversioned;
        public bool CanUnstageAll => Kind == SvnGroupKind.Staged;
        public bool CanRevertAll => Kind == SvnGroupKind.Changes;
        public bool CanTortoiseResolve => Kind == SvnGroupKind.Conflicts;

        public GroupNodeVm(string key, SvnGroupKind kind, string label, int count, IReadOnlyList<string> filePaths, bool isExpanded)
        {
            Key = key;
            Kind = kind;
            Label = label;
            Count = count;
            FilePaths = filePaths;
            IsExpanded = isExpanded;
        }
    }

    public sealed class FolderNodeVm : WorkingCopyNodeVm
    {
        public string Name { get; }
        public string RelativePath { get; }
        public string FsPath { get; }
        public SvnGroupKind GroupKind { get; }
        public int FileCount { get; }
        public IReadOnlyList<string> FilePaths { get; }
        public ImageSource? Icon { get; }

        public bool CanStage => GroupKind == SvnGroupKind.Changes || GroupKind == SvnGroupKind.Unversioned;
        public bool CanUnstage => GroupKind == SvnGroupKind.Staged;

        public FolderNodeVm(string name, string relativePath, string fsPath, SvnGroupKind groupKind, IReadOnlyList<string> filePaths)
        {
            Name = name;
            RelativePath = relativePath;
            FsPath = fsPath;
            GroupKind = groupKind;
            FileCount = filePaths.Count;
            FilePaths = filePaths;
            Icon = ShellFileIconCache.GetFolderIcon();
        }
    }

    public sealed class FileNodeVm : WorkingCopyNodeVm
    {
        public NormalizedSvnEntry Entry { get; }
        public SvnGroupKind GroupKind { get; }
        public string FileName { get; }
        public string RelativeDir { get; }
        public string FsPath => Entry.FsPath;
        public string Badge { get; }
        public Brush BadgeBrush { get; }
        public bool StrikeThrough { get; }
        public ImageSource? Icon { get; }
        public string ToolTipText { get; }

        public bool CanOpenDiff => GroupKind != SvnGroupKind.Unversioned && GroupKind != SvnGroupKind.Ignored;
        public bool CanStage => GroupKind == SvnGroupKind.Changes || GroupKind == SvnGroupKind.Unversioned;
        public bool CanUnstage => GroupKind == SvnGroupKind.Staged;
        public bool CanRevert => GroupKind is SvnGroupKind.Changes or SvnGroupKind.Staged or SvnGroupKind.Missing or SvnGroupKind.Conflicts;
        public bool CanDelete => GroupKind is SvnGroupKind.Changes or SvnGroupKind.Staged or SvnGroupKind.Missing;
        public bool CanIgnoreFile => GroupKind is SvnGroupKind.Unversioned or SvnGroupKind.Changes or SvnGroupKind.Conflicts or SvnGroupKind.Missing;
        public bool CanIgnoreProp => GroupKind == SvnGroupKind.Unversioned;
        public bool IsConflict => GroupKind == SvnGroupKind.Conflicts;

        public FileNodeVm(NormalizedSvnEntry entry, SvnGroupKind groupKind, bool showRelativeDir)
        {
            Entry = entry;
            GroupKind = groupKind;
            FileName = Path.GetFileName(entry.FsPath);
            if (string.IsNullOrEmpty(FileName)) FileName = entry.RelativePath;

            var dir = Path.GetDirectoryName(entry.RelativePath.Replace('/', Path.DirectorySeparatorChar))?.Replace('\\', '/');
            RelativeDir = showRelativeDir && !string.IsNullOrEmpty(dir) && dir != "." ? dir! : string.Empty;

            (Badge, BadgeBrush) = ResolveBadge(entry);
            StrikeThrough = entry.ItemStatus == SvnItemStatus.Deleted || entry.ItemStatus == SvnItemStatus.Missing;
            Icon = ShellFileIconCache.GetFileIcon(entry.FsPath);
            ToolTipText = $"{entry.RelativePath} ({entry.ItemStatus})";
        }

        private static (string Badge, Brush Brush) ResolveBadge(NormalizedSvnEntry entry)
        {
            if (entry.ItemStatus == SvnItemStatus.Conflicted || entry.PropsStatus == SvnItemStatus.Conflicted || entry.TreeConflicted)
            {
                return ("C", CreateFrozenBrush(229, 83, 75));
            }

            return entry.ItemStatus switch
            {
                SvnItemStatus.Modified => ("M", CreateFrozenBrush(226, 192, 141)),
                SvnItemStatus.Added => ("A", CreateFrozenBrush(115, 201, 145)),
                SvnItemStatus.Deleted => ("D", CreateFrozenBrush(199, 78, 57)),
                SvnItemStatus.Replaced => ("R", CreateFrozenBrush(115, 201, 145)),
                SvnItemStatus.Merged => ("G", CreateFrozenBrush(115, 201, 145)),
                SvnItemStatus.Unversioned => ("U", CreateFrozenBrush(115, 201, 145)),
                SvnItemStatus.Missing => ("!", CreateFrozenBrush(199, 78, 57)),
                SvnItemStatus.Ignored => ("I", CreateFrozenBrush(140, 140, 140)),
                _ => (entry.PropsStatus != SvnItemStatus.None ? "P" : "M", CreateFrozenBrush(226, 192, 141))
            };
        }

        private static Brush CreateFrozenBrush(byte r, byte g, byte b)
        {
            var brush = new SolidColorBrush(Color.FromRgb(r, g, b));
            brush.Freeze();
            return brush;
        }
    }

    public sealed record RepoChoiceVm(string WcRoot, string DisplayName, SvnRepositoryService Repo);

    public sealed class WorkingCopyViewModel : ObservableObject
    {
        private const string ViewModeStateKey = "svnex.wpf.viewMode";
        private readonly SvnExtensionHost _host;
        private readonly HashSet<string> _collapsedGroupKeys = new(StringComparer.OrdinalIgnoreCase);

        private SvnRepositoryService? _boundRepo;
        private bool _isTreeView;
        private bool _hasRepositories;
        private string _commitMessage = string.Empty;
        private string _branchLabel = "SVN";
        private string _revisionText = string.Empty;
        private string _statusBannerText = "No SVN working copy detected.";
        private bool _hasErrorOrConflict;
        private bool _isGeneratingCommit;
        private bool _canCommit;
        private bool _canGenerateAi;
        private int _stagedCount;
        private int _incomingCount;
        private string _commitButtonText = "Commit (0)";
        private string _commitWatermark = "Message (Ctrl+Enter to commit)";
        private RepoChoiceVm? _selectedRepo;
        private bool _syncingMessageFromRepo;

        public ObservableCollection<RepoChoiceVm> Repositories { get; } = new();
        public ObservableCollection<WorkingCopyNodeVm> Groups { get; } = new();

        public ICommand RefreshCommand { get; }
        public ICommand UpdateCommand { get; }
        public ICommand CleanupCommand { get; }
        public ICommand CommitCommand { get; }
        public ICommand GenerateOrCancelAiCommand { get; }
        public ICommand RecentMessagesCommand { get; }
        public ICommand ToggleViewModeCommand { get; }
        public ICommand StageAllCommand { get; }
        public ICommand UnstageAllCommand { get; }
        public ICommand LinkFolderCommand { get; }
        public ICommand CheckoutCommand { get; }
        public ICommand CheckIncomingCommand { get; }
        public ICommand SwitchBranchCommand { get; }
        public ICommand CreateBranchOrTagCommand { get; }
        public ICommand MergeCommand { get; }
        public ICommand OpenSvnIgnoreCommand { get; }
        public ICommand OpenGraphCommand { get; }
        public ICommand CheckEnvironmentCommand { get; }
        public ICommand ShowOutputCommand { get; }
        public ICommand SetGeminiKeyCommand { get; }
        public ICommand SelectGeminiModelCommand { get; }
        public ICommand ClearGeminiKeyCommand { get; }
        public ICommand ClearSvnCredentialsCommand { get; }
        public ICommand TortoiseCommitCommand { get; }
        public ICommand TortoiseUpdateCommand { get; }
        public ICommand TortoiseLogCommand { get; }
        public ICommand TortoiseRepoBrowserCommand { get; }
        public ICommand TortoiseMergeCommand { get; }
        public ICommand TortoiseResolveCommand { get; }

        // Row-level commands
        public ICommand OpenFileCommand { get; }
        public ICommand OpenChangesCommand { get; }
        public ICommand StageItemCommand { get; }
        public ICommand UnstageItemCommand { get; }
        public ICommand RevertItemCommand { get; }
        public ICommand DeleteItemCommand { get; }
        public ICommand AddToSvnIgnoreCommand { get; }
        public ICommand AddToSvnPropIgnoreCommand { get; }
        public ICommand AcceptMineCommand { get; }
        public ICommand AcceptTheirsCommand { get; }
        public ICommand MarkResolvedCommand { get; }
        public ICommand OpenConflictDiffCommand { get; }
        public ICommand TortoiseItemDiffCommand { get; }
        public ICommand TortoiseItemLogCommand { get; }
        public ICommand TortoiseItemCommitCommand { get; }
        public ICommand TortoiseItemResolveCommand { get; }
        public ICommand GroupStageAllCommand { get; }
        public ICommand GroupUnstageAllCommand { get; }
        public ICommand GroupRevertAllCommand { get; }

        public WorkingCopyViewModel(SvnExtensionHost host)
        {
            _host = host;
            _isTreeView = string.Equals(_host.StateStore.Get(ViewModeStateKey, "list"), "tree", StringComparison.OrdinalIgnoreCase);

            RefreshCommand = new AsyncRelayCommand(async _ =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null) await repo.RefreshAsync();
                else await _host.ScanActiveSolutionFoldersAsync();
            });
            UpdateCommand = new AsyncRelayCommand(_ => RunUpdateAsync());
            CleanupCommand = new AsyncRelayCommand(_ => RunCleanupAsync());
            CommitCommand = new AsyncRelayCommand(_ => RunCommitAsync());
            GenerateOrCancelAiCommand = new AsyncRelayCommand(_ => RunGenerateOrCancelAiAsync());
            RecentMessagesCommand = new AsyncRelayCommand(_ => RunPickRecentMessageAsync());
            ToggleViewModeCommand = new RelayCommand(_ =>
            {
                IsTreeView = !IsTreeView;
                _host.StateStore.Set(ViewModeStateKey, IsTreeView ? "tree" : "list");
                RebuildView();
            });
            StageAllCommand = new AsyncRelayCommand(async _ =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null) await repo.StageAllAsync();
            });
            UnstageAllCommand = new RelayCommand(_ => _host.RepositoryManager.GetActiveRepository()?.UnstageAll());
            LinkFolderCommand = new AsyncRelayCommand(_ => _host.LinkWorkingCopyFlowAsync());
            CheckoutCommand = new AsyncRelayCommand(_ => _host.CheckoutFlowAsync());
            CheckIncomingCommand = new AsyncRelayCommand(_ => RunCheckIncomingAsync());
            SwitchBranchCommand = new AsyncRelayCommand(async _ =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null) await _host.SwitchBranchFlowAsync(repo);
            });
            CreateBranchOrTagCommand = new AsyncRelayCommand(async _ =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null) await _host.CreateBranchOrTagFlowAsync(repo);
            });
            MergeCommand = new AsyncRelayCommand(async _ =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null) await _host.MergeFlowAsync(repo);
            });
            OpenSvnIgnoreCommand = new AsyncRelayCommand(_ => RunOpenSvnIgnoreAsync());
            OpenGraphCommand = new AsyncRelayCommand(_ => CommitGraphToolWindow.ShowAsync());
            CheckEnvironmentCommand = new AsyncRelayCommand(_ => _host.CheckEnvironmentAsync());
            ShowOutputCommand = new AsyncRelayCommand(_ => _host.Logger.ShowAsync());
            SetGeminiKeyCommand = new AsyncRelayCommand(_ => _host.SetGeminiApiKeyFlowAsync());
            SelectGeminiModelCommand = new AsyncRelayCommand(_ => _host.SelectGeminiModelFlowAsync());
            ClearGeminiKeyCommand = new AsyncRelayCommand(async _ =>
            {
                _host.Gemini.ClearApiKey();
                await VS.StatusBar.ShowMessageAsync("SVNEX: Gemini API Key cleared.");
            });
            ClearSvnCredentialsCommand = new AsyncRelayCommand(async _ =>
            {
                var count = _host.AuthManager.ClearAllStoredCredentials();
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Cleared {count} saved SVN credential entry(ies).");
            });

            TortoiseCommitCommand = new AsyncRelayCommand(async _ =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo == null) return;
                var staged = repo.GetStagedPaths();
                var targets = staged.Count > 0 ? staged : (IReadOnlyList<string>)new[] { repo.WcRoot };
                await _host.LaunchTortoiseAsync(TortoiseCommand.Commit, targets, repo, repo.CommitMessage);
            });
            TortoiseUpdateCommand = new AsyncRelayCommand(async _ =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null) await _host.LaunchTortoiseAsync(TortoiseCommand.Update, new[] { repo.WcRoot }, repo);
            });
            TortoiseLogCommand = new AsyncRelayCommand(async _ =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null) await _host.LaunchTortoiseAsync(TortoiseCommand.Log, new[] { repo.WcRoot }, repo);
            });
            TortoiseRepoBrowserCommand = new AsyncRelayCommand(async _ =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                var target = repo?.GetRepositoryInfo()?.Url ?? repo?.WcRoot;
                if (target != null) await _host.LaunchTortoiseAsync(TortoiseCommand.RepoBrowser, new[] { target }, repo);
            });
            TortoiseMergeCommand = new AsyncRelayCommand(async _ =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null) await _host.LaunchTortoiseAsync(TortoiseCommand.Merge, new[] { repo.WcRoot }, repo);
            });
            TortoiseResolveCommand = new AsyncRelayCommand(async _ =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null) await _host.LaunchTortoiseAsync(TortoiseCommand.Resolve, new[] { repo.WcRoot }, repo);
            });

            OpenFileCommand = new AsyncRelayCommand(async p =>
            {
                if (p is FileNodeVm f) await _host.DiffService.OpenFileAsync(f.FsPath);
            });
            OpenChangesCommand = new AsyncRelayCommand(async p =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null && p is FileNodeVm f) await _host.DiffService.OpenWorkingCopyDiffAsync(repo, f.FsPath);
            });
            StageItemCommand = new AsyncRelayCommand(p => RunStageItemAsync(p));
            UnstageItemCommand = new RelayCommand(p => RunUnstageItem(p));
            RevertItemCommand = new AsyncRelayCommand(p => RunRevertItemAsync(p));
            DeleteItemCommand = new AsyncRelayCommand(p => RunDeleteItemAsync(p));
            AddToSvnIgnoreCommand = new AsyncRelayCommand(p => RunAddToSvnIgnoreAsync(p));
            AddToSvnPropIgnoreCommand = new AsyncRelayCommand(p => RunAddToSvnPropIgnoreAsync(p));
            AcceptMineCommand = new AsyncRelayCommand(p => RunResolveAsync(p, SvnResolveAccept.MineFull));
            AcceptTheirsCommand = new AsyncRelayCommand(p => RunResolveAsync(p, SvnResolveAccept.TheirsFull));
            MarkResolvedCommand = new AsyncRelayCommand(p => RunResolveAsync(p, SvnResolveAccept.Working));
            OpenConflictDiffCommand = new AsyncRelayCommand(async p =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null && p is FileNodeVm f) await _host.DiffService.OpenConflictDiffAsync(repo, f.FsPath);
            });
            TortoiseItemDiffCommand = new AsyncRelayCommand(async p =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null && p is FileNodeVm f) await _host.LaunchTortoiseAsync(TortoiseCommand.Diff, new[] { f.FsPath }, repo);
            });
            TortoiseItemLogCommand = new AsyncRelayCommand(async p =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                var paths = ExtractPaths(p);
                if (repo != null && paths.Count > 0) await _host.LaunchTortoiseAsync(TortoiseCommand.Log, paths, repo);
            });
            TortoiseItemCommitCommand = new AsyncRelayCommand(async p =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                var paths = ExtractPaths(p);
                if (repo != null && paths.Count > 0) await _host.LaunchTortoiseAsync(TortoiseCommand.Commit, paths, repo, repo.CommitMessage);
            });
            TortoiseItemResolveCommand = new AsyncRelayCommand(async p =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                var paths = ExtractPaths(p);
                if (repo != null && paths.Count > 0) await _host.LaunchTortoiseAsync(TortoiseCommand.Resolve, paths, repo);
            });
            GroupStageAllCommand = new AsyncRelayCommand(async p =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null && p is GroupNodeVm g) await repo.StageAsync(g.FilePaths);
            });
            GroupUnstageAllCommand = new RelayCommand(p =>
            {
                var repo = _host.RepositoryManager.GetActiveRepository();
                if (repo != null && p is GroupNodeVm g) repo.Unstage(g.FilePaths);
            });
            GroupRevertAllCommand = new AsyncRelayCommand(async p =>
            {
                if (p is GroupNodeVm g) await ConfirmAndRevertAsync(g.FilePaths, "all modified changes");
            });

            _host.RepositoryManager.RepositoriesChanged += (_, _) => ScheduleRebuild();
            _host.RepositoryManager.ActiveRepositoryChanged += (_, _) => ScheduleRebuild();
            _host.AiService.GeneratingStateChanged += (_, _) => ScheduleRebuild();
            SvnGeneralOptions.Saved += _ => ScheduleRebuild();

            RebuildView();
        }

        public bool IsTreeView
        {
            get => _isTreeView;
            set
            {
                if (SetProperty(ref _isTreeView, value))
                {
                    OnPropertyChanged(nameof(ViewModeButtonText));
                }
            }
        }

        public string ViewModeButtonText => IsTreeView ? "Tree" : "List";

        public bool HasRepositories
        {
            get => _hasRepositories;
            set => SetProperty(ref _hasRepositories, value);
        }

        public RepoChoiceVm? SelectedRepo
        {
            get => _selectedRepo;
            set
            {
                if (SetProperty(ref _selectedRepo, value) && value != null)
                {
                    _host.RepositoryManager.SetActiveRepository(value.WcRoot);
                }
            }
        }

        public string CommitMessage
        {
            get => _commitMessage;
            set
            {
                if (SetProperty(ref _commitMessage, value ?? string.Empty) && !_syncingMessageFromRepo)
                {
                    var repo = _host.RepositoryManager.GetActiveRepository();
                    if (repo != null)
                    {
                        repo.CommitMessage = _commitMessage;
                    }
                }
            }
        }

        public string BranchLabel { get => _branchLabel; set => SetProperty(ref _branchLabel, value); }
        public string RevisionText { get => _revisionText; set => SetProperty(ref _revisionText, value); }
        public string StatusBannerText { get => _statusBannerText; set => SetProperty(ref _statusBannerText, value); }
        public bool HasErrorOrConflict { get => _hasErrorOrConflict; set => SetProperty(ref _hasErrorOrConflict, value); }
        public bool IsGeneratingCommit
        {
            get => _isGeneratingCommit;
            set
            {
                if (SetProperty(ref _isGeneratingCommit, value))
                {
                    OnPropertyChanged(nameof(AiButtonText));
                }
            }
        }
        public string AiButtonText => IsGeneratingCommit ? "Cancel AI" : "✨ AI";
        public bool CanCommit { get => _canCommit; set => SetProperty(ref _canCommit, value); }
        public bool CanGenerateAi { get => _canGenerateAi; set => SetProperty(ref _canGenerateAi, value); }
        public int StagedCount { get => _stagedCount; set => SetProperty(ref _stagedCount, value); }
        public int IncomingCount
        {
            get => _incomingCount;
            set
            {
                if (SetProperty(ref _incomingCount, value))
                {
                    OnPropertyChanged(nameof(HasIncoming));
                    OnPropertyChanged(nameof(IncomingBadgeText));
                }
            }
        }
        public bool HasIncoming => IncomingCount > 0;
        public string IncomingBadgeText => $"↓ {IncomingCount}";
        public string CommitButtonText { get => _commitButtonText; set => SetProperty(ref _commitButtonText, value); }
        public string CommitWatermark { get => _commitWatermark; set => SetProperty(ref _commitWatermark, value); }

        public void RecordGroupExpansion(GroupNodeVm group, bool expanded)
        {
            if (expanded) _collapsedGroupKeys.Remove(group.Key);
            else _collapsedGroupKeys.Add(group.Key);
        }

        private void ScheduleRebuild()
        {
            ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                RebuildView();
            }).FireAndForget();
        }

        public void RebuildView()
        {
            var repos = _host.RepositoryManager.GetRepositories();
            var active = _host.RepositoryManager.GetActiveRepository();

            HasRepositories = repos.Count > 0;

            Repositories.Clear();
            foreach (var r in repos)
            {
                Repositories.Add(new RepoChoiceVm(r.WcRoot, $"{r.Label} ({r.GetBranchLabel()})", r));
            }
            _selectedRepo = active != null
                ? Repositories.FirstOrDefault(r => string.Equals(r.WcRoot, active.WcRoot, StringComparison.OrdinalIgnoreCase))
                : null;
            OnPropertyChanged(nameof(SelectedRepo));

            BindActiveRepo(active);

            if (active == null)
            {
                Groups.Clear();
                BranchLabel = "SVN";
                RevisionText = string.Empty;
                IncomingCount = 0;
                StagedCount = 0;
                CanCommit = false;
                CanGenerateAi = false;
                IsGeneratingCommit = false;
                CommitButtonText = "Commit (0)";
                CommitWatermark = "Message (Ctrl+Enter to commit)";
                StatusBannerText = "No SVN working copy detected.";
                HasErrorOrConflict = false;
                return;
            }

            _syncingMessageFromRepo = true;
            try
            {
                CommitMessage = active.CommitMessage;
            }
            finally
            {
                _syncingMessageFromRepo = false;
            }

            var grouped = active.GetGroupedSnapshot();
            var showIgnored = OptionsProvider.CreateSnapshot().ShowIgnoredFiles;
            var branch = active.GetBranchLabel();
            var rev = active.GetRevision();

            BranchLabel = branch;
            RevisionText = rev.HasValue ? $"r{rev.Value}" : string.Empty;
            IncomingCount = active.IncomingCount;
            StagedCount = grouped.Staged.Count;
            IsGeneratingCommit = _host.AiService.IsGenerating(active.WcRoot);
            CanCommit = grouped.Staged.Count > 0 && grouped.Conflicts.Count == 0;
            var hasAnyPending = grouped.Staged.Count > 0 || grouped.Changes.Count > 0 ||
                                grouped.Conflicts.Count > 0 || grouped.Unversioned.Count > 0 || grouped.Missing.Count > 0;
            CanGenerateAi = hasAnyPending || IsGeneratingCommit;

            CommitButtonText = $"Commit ({grouped.Staged.Count})";
            CommitWatermark = $"Message (Ctrl+Enter to commit on {branch})";

            HasErrorOrConflict = !string.IsNullOrEmpty(active.LastError) || grouped.Conflicts.Count > 0;
            if (IsGeneratingCommit)
            {
                StatusBannerText = "Generating commit message with Gemini AI...";
            }
            else if (!string.IsNullOrEmpty(active.LastError))
            {
                StatusBannerText = $"SVN error: {active.LastError}";
            }
            else if (grouped.Conflicts.Count > 0)
            {
                StatusBannerText = $"{grouped.Conflicts.Count} conflict(s) — resolve before committing";
            }
            else if (active.IsRefreshing && !active.HasLoadedStatus)
            {
                StatusBannerText = "Scanning SVN working copy...";
            }
            else
            {
                var parts = new List<string>();
                if (grouped.Staged.Count > 0) parts.Add($"{grouped.Staged.Count} staged");
                if (grouped.Changes.Count > 0) parts.Add($"{grouped.Changes.Count} changes");
                if (grouped.Unversioned.Count > 0) parts.Add($"{grouped.Unversioned.Count} unversioned");
                if (grouped.Missing.Count > 0) parts.Add($"{grouped.Missing.Count} missing");
                if (active.IncomingCount > 0) parts.Add($"{active.IncomingCount} incoming");
                StatusBannerText = parts.Count > 0 ? string.Join(" · ", parts) : "Working copy clean";
            }

            Groups.Clear();
            AddGroupIfAny(active.WcRoot, SvnGroupKind.Conflicts, "Merge / Conflicts", grouped.Conflicts);
            AddGroupIfAny(active.WcRoot, SvnGroupKind.Staged, "Staged Changes", grouped.Staged);
            AddGroupAlways(active.WcRoot, SvnGroupKind.Changes, "Changes", grouped.Changes);
            AddGroupIfAny(active.WcRoot, SvnGroupKind.Unversioned, "Unversioned", grouped.Unversioned);
            AddGroupIfAny(active.WcRoot, SvnGroupKind.Missing, "Missing", grouped.Missing);
            if (showIgnored)
            {
                AddGroupIfAny(active.WcRoot, SvnGroupKind.Ignored, "Ignored (.svnignore)", grouped.Ignored);
            }
        }

        private void BindActiveRepo(SvnRepositoryService? repo)
        {
            if (ReferenceEquals(_boundRepo, repo)) return;
            if (_boundRepo != null)
            {
                _boundRepo.CommitMessageChanged -= OnBoundRepoMessageChanged;
            }
            _boundRepo = repo;
            if (_boundRepo != null)
            {
                _boundRepo.CommitMessageChanged += OnBoundRepoMessageChanged;
            }
        }

        private void OnBoundRepoMessageChanged(object sender, string msg)
        {
            ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                _syncingMessageFromRepo = true;
                try { CommitMessage = msg; }
                finally { _syncingMessageFromRepo = false; }
            }).FireAndForget();
        }

        private void AddGroupIfAny(string wcRoot, SvnGroupKind kind, string label, List<NormalizedSvnEntry> entries)
        {
            if (entries.Count == 0) return;
            AddGroupAlways(wcRoot, kind, label, entries);
        }

        private void AddGroupAlways(string wcRoot, SvnGroupKind kind, string label, List<NormalizedSvnEntry> entries)
        {
            var groupKey = $"{wcRoot}::{kind}";
            var isExpanded = !_collapsedGroupKeys.Contains(groupKey);
            var groupVm = new GroupNodeVm(groupKey, kind, label, entries.Count, entries.Select(e => e.FsPath).ToArray(), isExpanded);

            if (IsTreeView)
            {
                var treeNodes = TreeBuilder.BuildCompactFolderTree(wcRoot, entries);
                PopulateTreeNodes(groupVm.Children, treeNodes, kind);
            }
            else
            {
                foreach (var entry in entries)
                {
                    groupVm.Children.Add(new FileNodeVm(entry, kind, showRelativeDir: true));
                }
            }

            Groups.Add(groupVm);
        }

        private static void PopulateTreeNodes(
            ObservableCollection<WorkingCopyNodeVm> target,
            IReadOnlyList<TreeEntryNode> nodes,
            SvnGroupKind kind)
        {
            foreach (var node in nodes)
            {
                if (node is FolderTreeNode folder)
                {
                    var folderVm = new FolderNodeVm(folder.Name, folder.RelativePath, folder.FsPath, kind, folder.FilePaths);
                    PopulateTreeNodes(folderVm.Children, folder.Children, kind);
                    target.Add(folderVm);
                }
                else if (node is FileTreeNode file)
                {
                    target.Add(new FileNodeVm(file.Entry, kind, showRelativeDir: false));
                }
            }
        }

        private async Task RunCommitAsync()
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            if (repo == null) return;

            var snap = OptionsProvider.CreateSnapshot();
            var resolution = repo.ResolveCommitTargets(snap.EnableSmartCommit);

            if (resolution.Kind == CommitTargetResolutionKind.BlockedConflicts)
            {
                await VS.MessageBox.ShowWarningAsync("SVNEX Commit", $"Resolve {resolution.ConflictCount} conflict(s) before committing.");
                return;
            }

            IReadOnlyList<string> targets;
            if (resolution.Kind == CommitTargetResolutionKind.Targets)
            {
                targets = resolution.Paths!;
            }
            else if (resolution.Kind == CommitTargetResolutionKind.NeedsConfirmation)
            {
                var ok = await VS.MessageBox.ShowConfirmAsync(
                    "SVNEX Smart Commit",
                    $"No changes are staged. Commit all {resolution.Paths!.Count} pending change(s)?");
                if (!ok) return;
                targets = resolution.Paths!;
            }
            else
            {
                await VS.MessageBox.ShowAsync("SVNEX Commit", "No staged or tracked changes to commit.");
                return;
            }

            var message = repo.CommitMessage.Trim();
            if (string.IsNullOrEmpty(message))
            {
                var dlg = new Dialogs.SvnTextInputDialog("SVN Commit Message", "Enter commit message:", validator: v => string.IsNullOrWhiteSpace(v) ? "Commit message is required." : null);
                if (dlg.ShowModal() != true) return;
                message = dlg.InputValue.Trim();
            }

            try
            {
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Committing {targets.Count} item(s)...");
                await repo.CommitAsync(message, targets);
                _host.CommitHistory.RecordMessage(repo.WcRoot, message);
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Committed {targets.Count} item(s).");
            }
            catch (Exception ex)
            {
                await _host.HandleErrorAsync(ex, repo);
            }
        }

        private async Task RunUpdateAsync()
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            if (repo == null) return;

            try
            {
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Updating {repo.Label}...");
                var outText = await repo.UpdateAsync();
                _host.Logger.AppendLine($"[update] {repo.WcRoot}\n{outText}");
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Updated {repo.Label} (r{repo.GetRevision()?.ToString() ?? "?"}).");
            }
            catch (Exception ex)
            {
                await _host.HandleErrorAsync(ex, repo);
            }
        }

        private async Task RunCleanupAsync()
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            if (repo == null) return;
            try
            {
                await repo.CleanupAsync();
                await VS.StatusBar.ShowMessageAsync("SVNEX: Cleanup completed.");
            }
            catch (Exception ex)
            {
                await _host.HandleErrorAsync(ex, repo);
            }
        }

        private async Task RunCheckIncomingAsync()
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            if (repo == null) return;
            try
            {
                await VS.StatusBar.ShowMessageAsync("SVNEX: Checking remote changes...");
                var summary = await repo.CheckRemoteStatusAsync(silent: false);
                var headText = summary.RemoteHeadRevision.HasValue ? $" (HEAD r{summary.RemoteHeadRevision.Value})" : string.Empty;
                await VS.MessageBox.ShowAsync(
                    "SVNEX Incoming Changes",
                    summary.IncomingCount > 0
                        ? $"{summary.IncomingCount} incoming item(s) on server{headText}. Click Update to pull changes."
                        : $"Working copy is up to date{headText}.");
            }
            catch (Exception ex)
            {
                await _host.HandleErrorAsync(ex, repo);
            }
        }

        private async Task RunGenerateOrCancelAiAsync()
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            if (repo == null) return;

            if (_host.AiService.IsGenerating(repo.WcRoot))
            {
                _host.AiService.CancelGeneration(repo.WcRoot);
                return;
            }

            try
            {
                await VS.StatusBar.ShowMessageAsync("SVNEX AI: Generating commit message...");
                var outcome = await _host.AiService.GenerateForRepositoryAsync(repo);
                repo.CommitMessage = outcome.Message;
                await VS.StatusBar.ShowMessageAsync($"SVNEX AI: Generated via {outcome.Model}.");
            }
            catch (Exception ex)
            {
                await _host.HandleErrorAsync(ex, repo);
            }
        }

        private async Task RunPickRecentMessageAsync()
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            if (repo == null) return;
            var picked = await _host.Dialogs.PickRecentCommitMessageAsync(repo, _host.CommitHistory);
            if (!string.IsNullOrWhiteSpace(picked))
            {
                repo.CommitMessage = picked!;
            }
        }

        private async Task RunOpenSvnIgnoreAsync()
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            if (repo == null) return;
            var ignorePath = Path.Combine(repo.WcRoot, SvnIgnoreMatcher.FileName);
            if (!File.Exists(ignorePath))
            {
                SvnIgnoreMatcher.AppendToSvnIgnoreFile(repo.WcRoot, Array.Empty<string>());
            }
            await VS.Documents.OpenAsync(ignorePath);
        }

        private static IReadOnlyList<string> ExtractPaths(object? param) => param switch
        {
            FileNodeVm f => new[] { f.FsPath },
            FolderNodeVm d => d.FilePaths,
            GroupNodeVm g => g.FilePaths,
            _ => Array.Empty<string>()
        };

        private async Task RunStageItemAsync(object? param)
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            var paths = ExtractPaths(param);
            if (repo != null && paths.Count > 0)
            {
                await repo.StageAsync(paths);
            }
        }

        private void RunUnstageItem(object? param)
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            var paths = ExtractPaths(param);
            if (repo != null && paths.Count > 0)
            {
                repo.Unstage(paths);
            }
        }

        private Task RunRevertItemAsync(object? param)
        {
            var paths = ExtractPaths(param);
            var label = param is FileNodeVm f ? f.FileName : $"{paths.Count} item(s)";
            return ConfirmAndRevertAsync(paths, label);
        }

        private async Task ConfirmAndRevertAsync(IReadOnlyList<string> paths, string label)
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            if (repo == null || paths.Count == 0) return;

            var ok = await VS.MessageBox.ShowConfirmAsync(
                "SVNEX — Revert Changes",
                $"Discard all local changes to {label}? This cannot be undone.");
            if (!ok) return;

            await repo.RevertAsync(paths);
        }

        private async Task RunDeleteItemAsync(object? param)
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            var paths = ExtractPaths(param);
            if (repo == null || paths.Count == 0) return;

            var label = param is FileNodeVm f ? f.FileName : $"{paths.Count} item(s)";
            var ok = await VS.MessageBox.ShowConfirmAsync(
                "SVNEX — Delete from SVN",
                $"Schedule {label} for deletion from SVN?");
            if (!ok) return;

            await repo.DeleteAsync(paths, force: true);
        }

        private async Task RunAddToSvnIgnoreAsync(object? param)
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            var paths = ExtractPaths(param);
            if (repo == null || paths.Count == 0) return;

            var patterns = paths.Select(p => SvnIgnoreMatcher.FormatSvnIgnorePattern(repo.WcRoot, p)).ToArray();
            var (_, added) = SvnIgnoreMatcher.AppendToSvnIgnoreFile(repo.WcRoot, patterns);
            await repo.ReloadSvnIgnoreAsync();
            await VS.StatusBar.ShowMessageAsync(added.Count > 0
                ? $"SVNEX: Added {added.Count} pattern(s) to .svnignore."
                : "SVNEX: Pattern already present in .svnignore.");
        }

        private async Task RunAddToSvnPropIgnoreAsync(object? param)
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            var paths = ExtractPaths(param);
            if (repo == null || paths.Count == 0) return;

            var updated = await repo.AddToSvnPropertyIgnoreAsync(paths);
            var count = updated.Sum(u => u.Added.Count);
            await VS.StatusBar.ShowMessageAsync($"SVNEX: Updated svn:ignore on {updated.Count} folder(s) ({count} pattern(s)).");
        }

        private async Task RunResolveAsync(object? param, SvnResolveAccept accept)
        {
            var repo = _host.RepositoryManager.GetActiveRepository();
            var paths = ExtractPaths(param);
            if (repo == null || paths.Count == 0) return;

            await repo.ResolveConflictsAsync(paths, accept);
            await VS.StatusBar.ShowMessageAsync($"SVNEX: Resolved {paths.Count} item(s) with {accept.ToCliFlag()}.");
        }
    }
}

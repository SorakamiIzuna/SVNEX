using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using SVNEX.Core.Security;
using SVNEX.Core.Svn;

namespace SVNEX.Core.Scm
{
    /// <summary>
    /// Discovers and manages all active SVN working copies across Visual Studio solutions,
    /// open folders, and user-linked directories.
    /// </summary>
    public sealed class SvnRepositoryManagerService : IDisposable
    {
        private const string LinkedFoldersKey = "svnex.linkedFolders";

        private static readonly HashSet<string> SkippedScanDirs = new(StringComparer.OrdinalIgnoreCase)
        {
            ".git", ".svn", "node_modules", "build", "dist", "out", ".vscode", ".vs", "bin", "obj", "packages"
        };

        private readonly SvnRunner _runner;
        private readonly IKeyValueStore _stateStore;
        private readonly Func<SvnSettingsSnapshot> _getSettings;
        private readonly ILogger? _logger;
        private readonly object _gate = new();
        private readonly Dictionary<string, SvnRepositoryService> _repositories = new(StringComparer.OrdinalIgnoreCase);
        private readonly List<string> _workspaceFolders = new();

        private string? _activeRepoKey;

        public event EventHandler? RepositoriesChanged;
        public event EventHandler<SvnRepositoryService?>? ActiveRepositoryChanged;

        public SvnRepositoryManagerService(
            SvnRunner runner,
            IKeyValueStore stateStore,
            Func<SvnSettingsSnapshot> getSettings,
            ILogger? logger = null)
        {
            _runner = runner ?? throw new ArgumentNullException(nameof(runner));
            _stateStore = stateStore ?? throw new ArgumentNullException(nameof(stateStore));
            _getSettings = getSettings ?? throw new ArgumentNullException(nameof(getSettings));
            _logger = logger;
        }

        public IReadOnlyList<SvnRepositoryService> GetRepositories()
        {
            lock (_gate)
            {
                return _repositories.Values.ToList();
            }
        }

        public SvnRepositoryService? GetActiveRepository()
        {
            lock (_gate)
            {
                if (_activeRepoKey != null && _repositories.TryGetValue(_activeRepoKey, out var repo))
                {
                    return repo;
                }
                return _repositories.Values.FirstOrDefault();
            }
        }

        public void SetActiveRepository(string wcRoot)
        {
            var key = RepositoryModel.NormalizePathKey(wcRoot);
            SvnRepositoryService? selected = null;
            lock (_gate)
            {
                if (_repositories.TryGetValue(key, out var repo) && !string.Equals(_activeRepoKey, key, StringComparison.OrdinalIgnoreCase))
                {
                    _activeRepoKey = key;
                    selected = repo;
                }
            }
            if (selected != null)
            {
                ActiveRepositoryChanged?.Invoke(this, selected);
            }
        }

        public SvnRepositoryService? GetRepositoryForPath(string? fsPath)
        {
            if (string.IsNullOrWhiteSpace(fsPath))
            {
                return null;
            }

            lock (_gate)
            {
                SvnRepositoryService? best = null;
                foreach (var repo in _repositories.Values)
                {
                    if (repo.ContainsPath(fsPath!))
                    {
                        if (best == null || repo.WcRoot.Length > best.WcRoot.Length)
                        {
                            best = repo;
                        }
                    }
                }
                return best;
            }
        }

        public void NotifySettingsChanged()
        {
            foreach (var repo in GetRepositories())
            {
                repo.OnSettingsChanged();
            }
        }

        public Task ScanFoldersAsync(IEnumerable<string> folders)
        {
            lock (_gate)
            {
                _workspaceFolders.Clear();
                foreach (var f in folders)
                {
                    if (!string.IsNullOrWhiteSpace(f))
                    {
                        _workspaceFolders.Add(f);
                    }
                }
            }
            return RescanAsync();
        }

        public async Task<SvnRepositoryService?> AddLinkedFolderAsync(string folderPath)
        {
            var wcRoot = SvnExecutableFinder.FindWorkingCopyRoot(folderPath);
            if (wcRoot == null)
            {
                return null;
            }

            var linked = _stateStore.Get(LinkedFoldersKey, Array.Empty<string>()).ToList();
            var key = RepositoryModel.NormalizePathKey(wcRoot);
            if (!linked.Any(item => string.Equals(RepositoryModel.NormalizePathKey(item), key, StringComparison.OrdinalIgnoreCase)))
            {
                linked.Add(wcRoot);
                _stateStore.Set(LinkedFoldersKey, linked.ToArray());
            }

            await RescanAsync().ConfigureAwait(false);
            SvnRepositoryService? repo;
            lock (_gate)
            {
                _repositories.TryGetValue(key, out repo);
            }
            if (repo != null)
            {
                SetActiveRepository(repo.WcRoot);
            }
            return repo;
        }

        public void UnlinkFolder(string wcRoot)
        {
            var key = RepositoryModel.NormalizePathKey(wcRoot);
            var linked = _stateStore.Get(LinkedFoldersKey, Array.Empty<string>());
            var next = linked.Where(item => !string.Equals(RepositoryModel.NormalizePathKey(item), key, StringComparison.OrdinalIgnoreCase)).ToArray();
            _stateStore.Set(LinkedFoldersKey, next);
            _ = RescanAsync();
        }

        public async Task CheckoutRepositoryAsync(string url, string targetDir, CancellationToken token = default)
        {
            var parent = Path.GetDirectoryName(Path.GetFullPath(targetDir)) ?? targetDir;
            if (!Directory.Exists(parent))
            {
                Directory.CreateDirectory(parent);
            }

            await _runner.RunAsync(new[] { "checkout", url, targetDir }, new SvnRunOptions
            {
                Cwd = parent,
                Mode = SvnCommandMode.Write,
                TimeoutMs = 300_000,
                CancellationToken = token
            }).ConfigureAwait(false);
        }

        public Task RescanAsync()
        {
            List<string> workspaceRoots;
            lock (_gate)
            {
                workspaceRoots = _workspaceFolders.ToList();
            }

            var discoveredRoots = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

            foreach (var folder in workspaceRoots)
            {
                if (!Directory.Exists(folder) && !File.Exists(folder))
                {
                    continue;
                }
                var roots = DiscoverNestedWorkingCopies(folder);
                _logger?.AppendLine($"[discovery] {folder} -> {(roots.Count > 0 ? string.Join(", ", roots) : "no .svn found")}");
                foreach (var root in roots)
                {
                    discoveredRoots[RepositoryModel.NormalizePathKey(root)] = root;
                }
            }

            var linkedFolders = _stateStore.Get(LinkedFoldersKey, Array.Empty<string>());
            foreach (var linked in linkedFolders)
            {
                var wcRoot = SvnExecutableFinder.FindWorkingCopyRoot(linked);
                if (wcRoot != null)
                {
                    discoveredRoots[RepositoryModel.NormalizePathKey(wcRoot)] = wcRoot;
                }
            }

            var newRepos = new List<SvnRepositoryService>();
            var changed = false;

            lock (_gate)
            {
                foreach (var key in _repositories.Keys.ToArray())
                {
                    if (!discoveredRoots.ContainsKey(key))
                    {
                        _repositories[key].Dispose();
                        _repositories.Remove(key);
                        changed = true;
                    }
                }

                foreach (var kv in discoveredRoots)
                {
                    if (_repositories.ContainsKey(kv.Key))
                    {
                        continue;
                    }

                    var label = Path.GetFileName(kv.Value);
                    if (string.IsNullOrEmpty(label))
                    {
                        label = kv.Value;
                    }

                    var repo = new SvnRepositoryService(kv.Value, label, _runner, _stateStore, _getSettings);
                    repo.Refreshed += (_, _) => RepositoriesChanged?.Invoke(this, EventArgs.Empty);
                    repo.StageChanged += (_, _) => RepositoriesChanged?.Invoke(this, EventArgs.Empty);
                    repo.RemoteStatusChanged += (_, _) => RepositoriesChanged?.Invoke(this, EventArgs.Empty);
                    _repositories[kv.Key] = repo;
                    newRepos.Add(repo);
                    changed = true;
                }

                if (_activeRepoKey == null || !_repositories.ContainsKey(_activeRepoKey))
                {
                    _activeRepoKey = _repositories.Keys.FirstOrDefault();
                }
            }

            if (changed)
            {
                RepositoriesChanged?.Invoke(this, EventArgs.Empty);
                ActiveRepositoryChanged?.Invoke(this, GetActiveRepository());
            }

            foreach (var repo in newRepos)
            {
                _ = repo.RefreshAsync();
            }

            return Task.CompletedTask;
        }

        private static List<string> DiscoverNestedWorkingCopies(string folderPath, int maxDepth = 2)
        {
            var discovered = new List<string>();
            var enclosing = SvnExecutableFinder.FindWorkingCopyRoot(folderPath);
            if (enclosing != null)
            {
                discovered.Add(enclosing);
                return discovered;
            }

            void Scan(string dir, int depth)
            {
                if (depth > maxDepth) return;

                string[] subDirs;
                try
                {
                    subDirs = Directory.GetDirectories(dir);
                }
                catch
                {
                    return;
                }

                if (subDirs.Any(d => string.Equals(Path.GetFileName(d), ".svn", StringComparison.OrdinalIgnoreCase)))
                {
                    discovered.Add(Path.GetFullPath(dir));
                    return;
                }

                if (depth == maxDepth) return;

                foreach (var sub in subDirs)
                {
                    var name = Path.GetFileName(sub);
                    if (SkippedScanDirs.Contains(name))
                    {
                        continue;
                    }
                    Scan(sub, depth + 1);
                }
            }

            Scan(Path.GetFullPath(folderPath), 0);
            return discovered;
        }

        public void Dispose()
        {
            lock (_gate)
            {
                foreach (var repo in _repositories.Values)
                {
                    repo.Dispose();
                }
                _repositories.Clear();
            }
        }
    }
}

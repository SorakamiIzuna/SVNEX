using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;

namespace SVNEX.Core.Ai
{
    public sealed record CommitGenerationOutcome(
        string Message,
        AiProviderKind Provider,
        string Model,
        PreparedDiffContext Prepared);

    /// <summary>
    /// Coordinates SVN diff preparation, Gemini API invocation, cancellation handling,
    /// and per-repository generating state for UI feedback.
    /// </summary>
    public sealed class AiCommitService : IDisposable
    {
        private const long MaxSingleFileBytesForDiff = 512 * 1024;
        private const int DiffBatchSize = 15;
        private const int DiffCommandTimeoutMs = 20_000;

        private readonly SvnRunner _runner;
        private readonly GeminiProvider _geminiProvider;
        private readonly Func<AiGenerationConfig> _getConfig;
        private readonly ILogger? _logger;
        private readonly ConcurrentDictionary<string, CancellationTokenSource> _activeCtsByRepo = new(StringComparer.OrdinalIgnoreCase);

        public event EventHandler? GeneratingStateChanged;

        public AiCommitService(
            SvnRunner runner,
            GeminiProvider geminiProvider,
            Func<AiGenerationConfig> getConfig,
            ILogger? logger = null)
        {
            _runner = runner ?? throw new ArgumentNullException(nameof(runner));
            _geminiProvider = geminiProvider ?? throw new ArgumentNullException(nameof(geminiProvider));
            _getConfig = getConfig ?? throw new ArgumentNullException(nameof(getConfig));
            _logger = logger;
        }

        public bool IsGenerating(string wcRoot)
            => _activeCtsByRepo.ContainsKey(RepositoryModel.NormalizePathKey(wcRoot));

        public bool HasAnyGenerating => !_activeCtsByRepo.IsEmpty;

        public bool CancelGeneration(string? wcRoot = null)
        {
            if (!string.IsNullOrWhiteSpace(wcRoot))
            {
                if (_activeCtsByRepo.TryGetValue(RepositoryModel.NormalizePathKey(wcRoot!), out var cts))
                {
                    cts.Cancel();
                    return true;
                }
                return false;
            }

            var cancelledAny = false;
            foreach (var cts in _activeCtsByRepo.Values)
            {
                cts.Cancel();
                cancelledAny = true;
            }
            return cancelledAny;
        }

        public async Task<PreparedDiffContext> PrepareRepositoryDiffAsync(
            SvnRepositoryService repo,
            int maxDiffChars,
            CancellationToken token)
        {
            var grouped = repo.GetGroupedSnapshot();
            var selection = DiffPreparer.SelectDiffScope(grouped);

            if (selection.Scope == DiffScope.Empty || selection.Entries.Count == 0)
            {
                throw new AiGenerationError(
                    "No pending SVN changes found to generate a commit message.",
                    AiErrorCode.NoChanges,
                    AiProviderKind.System);
            }

            var diffable = new List<NormalizedSvnEntry>();
            var skippedLargePaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (var entry in selection.Entries)
            {
                if (token.IsCancellationRequested)
                {
                    throw new AiGenerationError("Commit message generation was cancelled.", AiErrorCode.Cancelled, AiProviderKind.System);
                }

                if (DiffPreparer.ClassifyDiffPath(entry.RelativePath) != DiffPathKind.Diffable)
                {
                    continue;
                }
                if (entry.ItemStatus == SvnItemStatus.Deleted ||
                    entry.ItemStatus == SvnItemStatus.Missing ||
                    entry.ItemStatus == SvnItemStatus.Unversioned ||
                    entry.ItemStatus == SvnItemStatus.Conflicted)
                {
                    continue;
                }

                try
                {
                    var fi = new FileInfo(entry.FsPath);
                    if (fi.Exists && fi.Length > MaxSingleFileBytesForDiff)
                    {
                        skippedLargePaths.Add(entry.Key);
                        continue;
                    }
                }
                catch
                {
                    // Ignore stat errors.
                }

                diffable.Add(entry);
            }

            var rawChunks = new List<string>();
            var collectedChars = 0;
            var rawCutoff = (int)Math.Floor(maxDiffChars * 1.5);

            for (var i = 0; i < diffable.Count; i += DiffBatchSize)
            {
                if (token.IsCancellationRequested)
                {
                    throw new AiGenerationError("Commit message generation was cancelled.", AiErrorCode.Cancelled, AiProviderKind.System);
                }

                if (collectedChars >= rawCutoff)
                {
                    break;
                }

                var batchTargets = diffable.Skip(i).Take(DiffBatchSize).Select(e => e.FsPath).ToArray();
                try
                {
                    var res = await _runner.RunWithTargetsAsync(
                        new[] { "diff", "--no-diff-deleted" },
                        batchTargets,
                        new SvnRunOptions
                        {
                            Cwd = repo.WcRoot,
                            Mode = SvnCommandMode.Read,
                            CancellationToken = token,
                            TimeoutMs = DiffCommandTimeoutMs,
                            AllowAuthPrompt = false
                        }).ConfigureAwait(false);

                    if (!string.IsNullOrEmpty(res.Stdout))
                    {
                        rawChunks.Add(res.Stdout);
                        collectedChars += res.Stdout.Length;
                    }
                }
                catch (SvnCommandError ex) when (ex.Code == SvnErrorCode.Cancelled)
                {
                    throw new AiGenerationError("Commit message generation was cancelled.", AiErrorCode.Cancelled, AiProviderKind.System, innerException: ex);
                }
                catch (Exception ex)
                {
                    _logger?.AppendLine($"[ai] Diff batch warning: {ex.Message}");
                }
            }

            var parsedDiffs = DiffPreparer.SplitUnifiedDiffByFile(string.Join("\n", rawChunks), repo.WcRoot);
            return DiffPreparer.BuildPreparedDiff(
                selection.Scope,
                selection.Entries,
                parsedDiffs,
                selection.OtherSummary,
                skippedLargePaths,
                maxDiffChars);
        }

        public async Task<CommitGenerationOutcome> GenerateForRepositoryAsync(
            SvnRepositoryService repo,
            CancellationToken externalToken = default)
        {
            var key = RepositoryModel.NormalizePathKey(repo.WcRoot);
            var cts = CancellationTokenSource.CreateLinkedTokenSource(externalToken);

            if (_activeCtsByRepo.TryGetValue(key, out var existing))
            {
                existing.Cancel();
            }

            _activeCtsByRepo[key] = cts;
            GeneratingStateChanged?.Invoke(this, EventArgs.Empty);

            var sw = Stopwatch.StartNew();
            try
            {
                var config = _getConfig();
                if (!_geminiProvider.HasApiKey())
                {
                    throw new AiGenerationError(
                        "Gemini API Key is not configured. Set your Gemini API Key to generate commit messages.",
                        AiErrorCode.MissingApiKey,
                        AiProviderKind.Gemini);
                }

                var prepared = await PrepareRepositoryDiffAsync(repo, Math.Max(2_000, config.MaxDiffChars), cts.Token).ConfigureAwait(false);
                var (systemInstruction, userPrompt) = DiffPreparer.BuildCommitPrompt(prepared, config, repo.GetBranchLabel());

                var rawResult = await _geminiProvider.GenerateCommitMessageAsync(new AiGenerateRequest(
                    systemInstruction,
                    userPrompt,
                    config.GeminiModel,
                    cts.Token)).ConfigureAwait(false);

                var cleaned = DiffPreparer.CleanGeneratedCommitMessage(rawResult.Message);
                if (string.IsNullOrEmpty(cleaned))
                {
                    throw new AiGenerationError("AI returned an empty commit message.", AiErrorCode.EmptyResponse, rawResult.Provider);
                }

                sw.Stop();
                var stats = prepared.Stats;
                _logger?.AppendLine(
                    $"[ai] Generated via {rawResult.Provider} ({rawResult.Model}) in {sw.ElapsedMilliseconds}ms | scope={stats.Scope}, files={stats.TotalFiles}, diffed={stats.DiffedFiles}, skipped(bin={stats.SkippedBinary}, lock={stats.SkippedLockfile}, min/build={stats.SkippedBuildOrMinified}, large={stats.SkippedLarge}), chars={stats.TotalDiffChars}");

                return new CommitGenerationOutcome(cleaned, rawResult.Provider, rawResult.Model, prepared);
            }
            finally
            {
                if (_activeCtsByRepo.TryGetValue(key, out var current) && ReferenceEquals(current, cts))
                {
                    _activeCtsByRepo.TryRemove(key, out _);
                    GeneratingStateChanged?.Invoke(this, EventArgs.Empty);
                }
                cts.Dispose();
            }
        }

        public void Dispose()
        {
            foreach (var cts in _activeCtsByRepo.Values)
            {
                cts.Cancel();
                cts.Dispose();
            }
            _activeCtsByRepo.Clear();
        }
    }
}

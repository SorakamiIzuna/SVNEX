using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using SVNEX.Core.Svn;

namespace SVNEX.Core.Scm
{
    public sealed class NormalizedSvnEntry
    {
        public string Path { get; set; } = string.Empty;
        public SvnItemStatus ItemStatus { get; set; }
        public SvnItemStatus PropsStatus { get; set; }
        public int? Revision { get; set; }
        public bool WcLocked { get; set; }
        public bool Copied { get; set; }
        public bool TreeConflicted { get; set; }
        public string? Changelist { get; set; }
        public SvnCommitInfo? Commit { get; set; }
        public SvnReposStatus? ReposStatus { get; set; }

        public string FsPath { get; set; } = string.Empty;
        public string Key { get; set; } = string.Empty;
        public string RelativePath { get; set; } = string.Empty;
    }

    public sealed class ClassifiedSvnEntries
    {
        public List<NormalizedSvnEntry> Conflicts { get; } = new();
        public List<NormalizedSvnEntry> Staged { get; } = new();
        public List<NormalizedSvnEntry> Changes { get; } = new();
        public List<NormalizedSvnEntry> Unversioned { get; } = new();
        public List<NormalizedSvnEntry> Missing { get; } = new();
        public List<NormalizedSvnEntry> Ignored { get; } = new();
    }

    public enum SmartCommitMode
    {
        Prompt,
        All,
        Off
    }

    public enum CommitTargetResolutionKind
    {
        BlockedConflicts,
        Targets,
        NeedsConfirmation,
        NothingToCommit
    }

    public sealed record CommitTargetResolution(
        CommitTargetResolutionKind Kind,
        IReadOnlyList<string>? Paths = null,
        string? Source = null,
        int ConflictCount = 0,
        bool HasUnversionedOrMissing = false);

    public sealed record IncomingStatusSummary(
        IReadOnlyList<SvnStatusEntry> IncomingEntries,
        int IncomingCount,
        int? RemoteHeadRevision);

    /// <summary>
    /// Pure state container for an SVN working copy: maps raw <c>svn status --xml</c> entries
    /// into UI groups (Conflicts, Staged, Changes, Unversioned, Missing, Ignored) and
    /// manages virtual staging state cleanly.
    /// </summary>
    public sealed class RepositoryModel
    {
        private static readonly HashSet<SvnItemStatus> TrackedDirtyStatuses = new()
        {
            SvnItemStatus.Modified,
            SvnItemStatus.Added,
            SvnItemStatus.Deleted,
            SvnItemStatus.Replaced,
            SvnItemStatus.Merged,
            SvnItemStatus.Incomplete,
            SvnItemStatus.Obstructed
        };

        private static readonly Regex UrlBranchRegex = new(@"/(trunk|(?:branches|tags)/[^/]+)(?:/|$)", RegexOptions.Compiled);
        private static readonly Regex SearchRevRegex = new(@"^(?:r|#)?(\d+)$", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex RevPrefixRegex = new(@"\br(\d+)", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex WhitespaceRegex = new(@"\s+", RegexOptions.Compiled);
        private static readonly Regex SingleOrCsvRevRegex = new(@"^-?\d+(?:,-?\d+)*$", RegexOptions.Compiled);
        private static readonly Regex HyphenRangeRegex = new(@"^\d+-\d+$", RegexOptions.Compiled);
        private static readonly Regex ColonRangeRegex = new(@"^\d+:\d+$", RegexOptions.Compiled);

        private readonly HashSet<string> _stagedKeys = new(StringComparer.OrdinalIgnoreCase);
        private List<NormalizedSvnEntry> _entries = new();
        private SvnInfoResult? _info;
        private SvnIgnoreMatcher _ignoreMatcher = SvnIgnoreMatcher.Empty;
        private bool _applyIgnoreToTracked;
        private ClassifiedSvnEntries? _classifiedCache;

        public string WcRoot { get; }

        public RepositoryModel(string wcRoot, IEnumerable<string>? initialStagedPaths = null)
        {
            WcRoot = Path.GetFullPath(wcRoot).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (initialStagedPaths != null)
            {
                foreach (var p in initialStagedPaths)
                {
                    if (!string.IsNullOrWhiteSpace(p))
                    {
                        _stagedKeys.Add(ToKey(p));
                    }
                }
            }
        }

        public static string NormalizePathKey(string fsPath)
            => Path.GetFullPath(fsPath).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToLowerInvariant();

        public static string GetRelativeForwardPath(string rootDir, string targetPath)
        {
            var root = Path.GetFullPath(rootDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            var full = Path.GetFullPath(targetPath);

            if (string.Equals(root, full, StringComparison.OrdinalIgnoreCase))
            {
                return ".";
            }

            var rootWithSep = root + Path.DirectorySeparatorChar;
            if (full.StartsWith(rootWithSep, StringComparison.OrdinalIgnoreCase))
            {
                return full.Substring(rootWithSep.Length).Replace('\\', '/');
            }

            // Fallback URI-based relative path calculation for paths outside root.
            var fromUri = new Uri(rootWithSep);
            var toUri = new Uri(full);
            var rel = Uri.UnescapeDataString(fromUri.MakeRelativeUri(toUri).ToString());
            return string.IsNullOrEmpty(rel) ? "." : rel;
        }

        public static string ExtractBranchLabel(SvnInfoResult? info)
        {
            if (info == null)
            {
                return "SVN";
            }

            var candidate = info.RelativeUrl ?? string.Empty;
            if (candidate.StartsWith("^/", StringComparison.Ordinal))
            {
                candidate = candidate.Substring(2);
            }

            if (!string.IsNullOrEmpty(candidate))
            {
                var parts = candidate.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length > 0 && parts[0] == "trunk")
                {
                    return "trunk";
                }
                if (parts.Length >= 2 && (parts[0] == "branches" || parts[0] == "tags"))
                {
                    return $"{parts[0]}/{parts[1]}";
                }
                return candidate;
            }

            var url = info.Url ?? string.Empty;
            var match = UrlBranchRegex.Match(url);
            if (match.Success && match.Groups[1].Success)
            {
                return match.Groups[1].Value;
            }

            var trimmed = url.TrimEnd('/');
            var slash = trimmed.LastIndexOf('/');
            var last = slash >= 0 ? trimmed.Substring(slash + 1) : trimmed;
            return string.IsNullOrEmpty(last) ? "SVN" : last;
        }

        public static IncomingStatusSummary ExtractIncomingEntries(IEnumerable<SvnStatusResult> statusResults)
        {
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var incoming = new List<SvnStatusEntry>();
            int? remoteHead = null;

            foreach (var result in statusResults)
            {
                if (result.AgainstRevision.HasValue && (!remoteHead.HasValue || result.AgainstRevision.Value > remoteHead.Value))
                {
                    remoteHead = result.AgainstRevision.Value;
                }

                foreach (var entry in result.Entries)
                {
                    if (entry.ReposStatus == null)
                    {
                        continue;
                    }
                    if (entry.ReposStatus.ItemStatus == SvnItemStatus.None && entry.ReposStatus.PropsStatus == SvnItemStatus.None)
                    {
                        continue;
                    }
                    if (seen.Add(entry.Path))
                    {
                        incoming.Add(entry);
                    }
                }
            }

            return new IncomingStatusSummary(incoming, incoming.Count, remoteHead);
        }

        public static (string NextValue, List<string> Added) MergeSvnPropertyIgnoreValue(string? existingValue, IEnumerable<string> patterns)
        {
            var existingLines = (existingValue ?? string.Empty)
                .Split(new[] { "\r\n", "\n" }, StringSplitOptions.RemoveEmptyEntries)
                .Select(l => l.Trim())
                .Where(l => l.Length > 0)
                .ToList();

            var existingSet = new HashSet<string>(existingLines, StringComparer.Ordinal);
            var added = new List<string>();

            foreach (var raw in patterns)
            {
                var pattern = raw?.Trim();
                if (string.IsNullOrEmpty(pattern) || !existingSet.Add(pattern!))
                {
                    continue;
                }
                existingLines.Add(pattern!);
                added.Add(pattern!);
            }

            var nextValue = existingLines.Count > 0 ? string.Join("\n", existingLines) + "\n" : string.Empty;
            return (nextValue, added);
        }

        public static string BuildBranchOrTagUrl(string repositoryRoot, bool isTag, string rawName)
        {
            var root = repositoryRoot.TrimEnd('/');
            var container = isTag ? "tags" : "branches";
            var segments = rawName
                .Trim()
                .Replace('\\', '/')
                .Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries)
                .Select(s => s.Trim())
                .Where(s => s.Length > 0 && s != "." && s != "..")
                .Select(Uri.EscapeDataString)
                .ToArray();

            if (segments.Length == 0)
            {
                throw new ArgumentException($"Invalid {(isTag ? "tag" : "branch")} name.");
            }

            return $"{root}/{container}/{string.Join("/", segments)}";
        }

        public static string EncodeRepoUrlSubpath(string repoRoot, string subpath)
        {
            var root = repoRoot.TrimEnd('/');
            var segments = subpath
                .Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries)
                .Select(Uri.EscapeDataString);
            return $"{root}/{string.Join("/", segments)}";
        }

        public static string[] ParseRevisionRangeInput(string input)
        {
            var trimmed = (input ?? string.Empty).Trim();
            if (string.IsNullOrEmpty(trimmed))
            {
                return Array.Empty<string>();
            }

            var normalized = WhitespaceRegex.Replace(RevPrefixRegex.Replace(trimmed, "$1"), string.Empty);
            if (SingleOrCsvRevRegex.IsMatch(normalized) || HyphenRangeRegex.IsMatch(normalized))
            {
                return new[] { "-c", normalized };
            }
            if (ColonRangeRegex.IsMatch(normalized))
            {
                return new[] { "-r", normalized };
            }

            throw new FormatException("Invalid revision format. Use e.g. 120, 120,125, 115-120, 114:120, or leave blank for all.");
        }

        public static int? ParseSearchRevisionQuery(string query)
        {
            if (string.IsNullOrWhiteSpace(query))
            {
                return null;
            }
            var match = SearchRevRegex.Match(query.Trim());
            if (!match.Success)
            {
                return null;
            }
            return int.TryParse(match.Groups[1].Value, out var rev) && rev > 0 ? rev : null;
        }

        private string ToKey(string fsPath)
        {
            var abs = Path.IsPathRooted(fsPath) ? fsPath : Path.Combine(WcRoot, fsPath);
            return NormalizePathKey(abs);
        }

        public void UpdateInfo(SvnInfoResult? info) => _info = info;

        public SvnInfoResult? GetInfo() => _info;

        public string GetBranchLabel() => ExtractBranchLabel(_info);

        public void SetIgnoreMatcher(SvnIgnoreMatcher matcher, bool? applyToTracked = null)
        {
            _ignoreMatcher = matcher ?? SvnIgnoreMatcher.Empty;
            if (applyToTracked.HasValue)
            {
                _applyIgnoreToTracked = applyToTracked.Value;
            }
            _classifiedCache = null;
        }

        public SvnIgnoreMatcher GetIgnoreMatcher() => _ignoreMatcher;

        private NormalizedSvnEntry NormalizeEntry(SvnStatusEntry entry)
        {
            var fsPath = Path.IsPathRooted(entry.Path)
                ? Path.GetFullPath(entry.Path)
                : Path.GetFullPath(Path.Combine(WcRoot, entry.Path));
            var key = NormalizePathKey(fsPath);
            var rel = GetRelativeForwardPath(WcRoot, fsPath);

            return new NormalizedSvnEntry
            {
                Path = entry.Path,
                ItemStatus = entry.ItemStatus,
                PropsStatus = entry.PropsStatus,
                Revision = entry.Revision,
                WcLocked = entry.WcLocked,
                Copied = entry.Copied,
                TreeConflicted = entry.TreeConflicted,
                Changelist = entry.Changelist,
                Commit = entry.Commit,
                ReposStatus = entry.ReposStatus,
                FsPath = fsPath,
                Key = key,
                RelativePath = string.IsNullOrEmpty(rel) ? "." : rel
            };
        }

        public void UpdateEntries(IEnumerable<SvnStatusEntry> rawEntries)
        {
            var normalized = new List<NormalizedSvnEntry>();
            var stageableKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (var entry in rawEntries)
            {
                var item = NormalizeEntry(entry);
                normalized.Add(item);
                if (IsStageableEntry(item))
                {
                    stageableKeys.Add(item.Key);
                }
            }

            _stagedKeys.RemoveWhere(k => !stageableKeys.Contains(k));
            normalized.Sort((a, b) => string.Compare(a.RelativePath, b.RelativePath, StringComparison.Ordinal));
            _entries = normalized;
            _classifiedCache = null;
        }

        public void MergeTargetedEntries(IEnumerable<string> targetPaths, IEnumerable<SvnStatusEntry> freshEntries)
        {
            var targetKeys = targetPaths.Select(ToKey).ToArray();
            bool MatchesTarget(string entryKey)
            {
                foreach (var tKey in targetKeys)
                {
                    if (string.Equals(entryKey, tKey, StringComparison.OrdinalIgnoreCase) ||
                        entryKey.StartsWith(tKey + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                    {
                        return true;
                    }
                }
                return false;
            }

            var freshByKey = new Dictionary<string, NormalizedSvnEntry>(StringComparer.OrdinalIgnoreCase);
            foreach (var entry in freshEntries)
            {
                var item = NormalizeEntry(entry);
                if (item.ItemStatus != SvnItemStatus.Normal || item.PropsStatus != SvnItemStatus.None)
                {
                    freshByKey[item.Key] = item;
                }
            }

            var nextEntries = _entries
                .Where(e => !MatchesTarget(e.Key) && !freshByKey.ContainsKey(e.Key))
                .ToList();
            nextEntries.AddRange(freshByKey.Values);
            nextEntries.Sort((a, b) => string.Compare(a.RelativePath, b.RelativePath, StringComparison.Ordinal));
            _entries = nextEntries;

            foreach (var key in _stagedKeys.ToArray())
            {
                if (MatchesTarget(key))
                {
                    if (!freshByKey.TryGetValue(key, out var updated) || !IsStageableEntry(updated))
                    {
                        _stagedKeys.Remove(key);
                    }
                }
            }

            _classifiedCache = null;
        }

        private static bool IsConflicted(SvnStatusEntry entry)
            => entry.ItemStatus == SvnItemStatus.Conflicted ||
               entry.PropsStatus == SvnItemStatus.Conflicted ||
               entry.TreeConflicted;

        private static bool IsConflicted(NormalizedSvnEntry entry)
            => entry.ItemStatus == SvnItemStatus.Conflicted ||
               entry.PropsStatus == SvnItemStatus.Conflicted ||
               entry.TreeConflicted;

        private static bool IsStageableEntry(NormalizedSvnEntry entry)
        {
            if (IsConflicted(entry))
            {
                return false;
            }
            return TrackedDirtyStatuses.Contains(entry.ItemStatus) || entry.PropsStatus != SvnItemStatus.None;
        }

        public ClassifiedSvnEntries ClassifyEntries()
        {
            if (_classifiedCache != null)
            {
                return _classifiedCache;
            }

            var result = new ClassifiedSvnEntries();
            foreach (var entry in _entries)
            {
                if (entry.ItemStatus == SvnItemStatus.Unversioned)
                {
                    if (_ignoreMatcher.IsIgnored(entry.RelativePath))
                    {
                        result.Ignored.Add(entry);
                    }
                    else
                    {
                        result.Unversioned.Add(entry);
                    }
                    continue;
                }

                if (_applyIgnoreToTracked && _ignoreMatcher.IsIgnored(entry.RelativePath))
                {
                    result.Ignored.Add(entry);
                    continue;
                }

                if (IsConflicted(entry))
                {
                    result.Conflicts.Add(entry);
                    continue;
                }

                if (entry.ItemStatus == SvnItemStatus.Missing)
                {
                    result.Missing.Add(entry);
                    continue;
                }

                if (IsStageableEntry(entry))
                {
                    if (_stagedKeys.Contains(entry.Key))
                    {
                        result.Staged.Add(entry);
                    }
                    else
                    {
                        result.Changes.Add(entry);
                    }
                }
            }

            _classifiedCache = result;
            return result;
        }

        public IReadOnlyList<NormalizedSvnEntry> GetAllEntries() => _entries;

        public List<NormalizedSvnEntry> GetVisibleEntries()
        {
            var grouped = ClassifyEntries();
            var list = new List<NormalizedSvnEntry>(GetTotalVisibleCount());
            list.AddRange(grouped.Conflicts);
            list.AddRange(grouped.Staged);
            list.AddRange(grouped.Changes);
            list.AddRange(grouped.Unversioned);
            list.AddRange(grouped.Missing);
            return list;
        }

        public NormalizedSvnEntry? FindEntryByPath(string fsPath)
        {
            var key = ToKey(fsPath);
            return _entries.FirstOrDefault(e => string.Equals(e.Key, key, StringComparison.OrdinalIgnoreCase));
        }

        public void StagePaths(IEnumerable<string> paths)
        {
            foreach (var p in paths)
            {
                _stagedKeys.Add(ToKey(p));
            }
            _classifiedCache = null;
        }

        public void UnstagePaths(IEnumerable<string> paths)
        {
            foreach (var p in paths)
            {
                _stagedKeys.Remove(ToKey(p));
            }
            _classifiedCache = null;
        }

        public void UnstageAll()
        {
            _stagedKeys.Clear();
            _classifiedCache = null;
        }

        public List<string> GetStagedPaths()
            => ClassifyEntries().Staged.Select(e => e.FsPath).ToList();

        public int GetTotalVisibleCount()
        {
            var g = ClassifyEntries();
            return g.Conflicts.Count + g.Staged.Count + g.Changes.Count + g.Unversioned.Count + g.Missing.Count;
        }

        public CommitTargetResolution ResolveCommitTargets(SmartCommitMode smartCommit)
        {
            var grouped = ClassifyEntries();
            if (grouped.Conflicts.Count > 0)
            {
                return new CommitTargetResolution(
                    CommitTargetResolutionKind.BlockedConflicts,
                    ConflictCount: grouped.Conflicts.Count);
            }

            if (grouped.Staged.Count > 0)
            {
                return new CommitTargetResolution(
                    CommitTargetResolutionKind.Targets,
                    Paths: grouped.Staged.Select(e => e.FsPath).ToArray(),
                    Source: "staged");
            }

            if (grouped.Changes.Count > 0)
            {
                var changePaths = grouped.Changes.Select(e => e.FsPath).ToArray();
                if (smartCommit == SmartCommitMode.All)
                {
                    return new CommitTargetResolution(
                        CommitTargetResolutionKind.Targets,
                        Paths: changePaths,
                        Source: "all-changes");
                }
                if (smartCommit == SmartCommitMode.Prompt)
                {
                    return new CommitTargetResolution(
                        CommitTargetResolutionKind.NeedsConfirmation,
                        Paths: changePaths);
                }
            }

            return new CommitTargetResolution(
                CommitTargetResolutionKind.NothingToCommit,
                HasUnversionedOrMissing: grouped.Unversioned.Count > 0 || grouped.Missing.Count > 0);
        }
    }
}

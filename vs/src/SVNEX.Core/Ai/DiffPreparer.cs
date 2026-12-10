using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;

namespace SVNEX.Core.Ai
{
    public enum DiffScope
    {
        Staged,
        Changes,
        StatusOnly,
        Empty
    }

    public enum DiffPathKind
    {
        Diffable,
        Binary,
        Lockfile,
        BuildOrMinified
    }

    public sealed record DiffScopeSelection(
        DiffScope Scope,
        IReadOnlyList<NormalizedSvnEntry> Entries,
        string? OtherSummary = null);

    public sealed record ParsedFileDiff(
        string RelativePath,
        string Content,
        string? SkippedReason = null);

    public sealed class PreparedDiffStats
    {
        public DiffScope Scope { get; set; }
        public int TotalFiles { get; set; }
        public int DiffedFiles { get; set; }
        public int SkippedBinary { get; set; }
        public int SkippedLockfile { get; set; }
        public int SkippedBuildOrMinified { get; set; }
        public int SkippedLarge { get; set; }
        public int SkippedDeleted { get; set; }
        public int TruncatedFiles { get; set; }
        public int TotalDiffChars { get; set; }
    }

    public sealed record PreparedDiffContext(
        DiffScope Scope,
        string StatusSummary,
        string DiffText,
        string? OtherSummary,
        PreparedDiffStats Stats);

    /// <summary>
    /// Filters binary/lockfile/minified artifacts, budgets large unified diffs fairly across files,
    /// and constructs deterministic prompts for AI commit message generation.
    /// </summary>
    public static class DiffPreparer
    {
        private const int DefaultMaxDiffChars = 24_000;
        private const int DefaultMaxLinesPerFile = 180;
        private const int MinPerFileCharBudget = 1_200;
        private const int MaxLineLengthBeforeMinified = 600;
        private const string SvnIndexSeparator = "===================================================================";

        private static readonly Regex BinaryDiffMarkerRegex = new(@"Cannot display:\s*file marked as a binary type\.", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex CodeFenceRegex = new(@"^```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n```$", RegexOptions.Compiled);
        private static readonly Regex MultiBlankLineRegex = new(@"\n{3,}", RegexOptions.Compiled);

        private static readonly HashSet<string> LockfileNames = new(StringComparer.OrdinalIgnoreCase)
        {
            "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml",
            "bun.lock", "bun.lockb", "composer.lock", "gemfile.lock", "cargo.lock",
            "poetry.lock", "pipfile.lock", "uv.lock", "pdm.lock", "packages.lock.json",
            "paket.lock", "go.sum", "flake.lock", "pubspec.lock", "podfile.lock",
            "mix.lock", "gradle.lockfile"
        };

        private static readonly string[] BuildOrMinifiedSuffixes =
        {
            ".min.js", ".min.mjs", ".min.cjs", ".min.css",
            ".bundle.js", ".bundle.css", ".chunk.js", ".chunk.css",
            ".js.map", ".mjs.map", ".cjs.map", ".css.map", ".d.ts.map"
        };

        private static readonly HashSet<string> BuildOutputDirSegments = new(StringComparer.OrdinalIgnoreCase)
        {
            "node_modules", "dist", "build", "out", "bin", "obj",
            ".next", ".nuxt", ".svelte-kit", "coverage", "target", "packages", ".vs"
        };

        private static readonly HashSet<string> BinaryExtensions = new(StringComparer.OrdinalIgnoreCase)
        {
            ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".icns", ".bmp", ".tif", ".tiff",
            ".psd", ".ai", ".eps", ".raw", ".heic", ".avif",
            ".mp3", ".mp4", ".wav", ".flac", ".ogg", ".avi", ".mov", ".mkv", ".webm",
            ".woff", ".woff2", ".ttf", ".otf", ".eot",
            ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar", ".vsix", ".nupkg",
            ".whl", ".jar", ".war", ".ear", ".apk", ".ipa",
            ".exe", ".dll", ".so", ".dylib", ".pdb", ".lib", ".a", ".o", ".obj",
            ".class", ".pyc", ".pyo", ".pyd", ".wasm", ".node",
            ".sqlite", ".sqlite3", ".db", ".mdb", ".accdb", ".ldf", ".mdf", ".bak",
            ".bin", ".dat", ".snk", ".pfx", ".p12", ".cer", ".der",
            ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".xlsm", ".ppt", ".pptx", ".odt", ".ods"
        };

        public static DiffPathKind ClassifyDiffPath(string relativePath)
        {
            var normalized = (relativePath ?? string.Empty).Replace('\\', '/');
            var lower = normalized.ToLowerInvariant();
            var slash = lower.LastIndexOf('/');
            var baseName = slash >= 0 ? lower.Substring(slash + 1) : lower;

            if (LockfileNames.Contains(baseName))
            {
                return DiffPathKind.Lockfile;
            }

            foreach (var suffix in BuildOrMinifiedSuffixes)
            {
                if (baseName.EndsWith(suffix, StringComparison.Ordinal))
                {
                    return DiffPathKind.BuildOrMinified;
                }
            }

            var segments = lower.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
            for (var i = 0; i < segments.Length - 1; i++)
            {
                if (BuildOutputDirSegments.Contains(segments[i]))
                {
                    return DiffPathKind.BuildOrMinified;
                }
            }

            var ext = Path.GetExtension(baseName);
            if (!string.IsNullOrEmpty(ext) && BinaryExtensions.Contains(ext))
            {
                return DiffPathKind.Binary;
            }

            return DiffPathKind.Diffable;
        }

        public static DiffScopeSelection SelectDiffScope(ClassifiedSvnEntries grouped)
        {
            if (grouped.Staged.Count > 0)
            {
                var parts = new List<string>();
                if (grouped.Changes.Count > 0) parts.Add($"{grouped.Changes.Count} unstaged change(s)");
                if (grouped.Unversioned.Count > 0) parts.Add($"{grouped.Unversioned.Count} unversioned file(s)");
                if (grouped.Missing.Count > 0) parts.Add($"{grouped.Missing.Count} missing file(s)");

                return new DiffScopeSelection(
                    DiffScope.Staged,
                    grouped.Staged,
                    parts.Count > 0 ? $"Note: {string.Join(", ", parts)} are NOT staged and will not be part of this commit." : null);
            }

            if (grouped.Changes.Count > 0)
            {
                return new DiffScopeSelection(DiffScope.Changes, grouped.Changes);
            }

            var fallback = new List<NormalizedSvnEntry>(grouped.Conflicts.Count + grouped.Missing.Count + grouped.Unversioned.Count);
            fallback.AddRange(grouped.Conflicts);
            fallback.AddRange(grouped.Missing);
            fallback.AddRange(grouped.Unversioned);

            if (fallback.Count > 0)
            {
                return new DiffScopeSelection(DiffScope.StatusOnly, fallback);
            }

            return new DiffScopeSelection(DiffScope.Empty, Array.Empty<NormalizedSvnEntry>());
        }

        public static string? IsMinifiedOrBinaryDiff(string content)
        {
            if (string.IsNullOrEmpty(content))
            {
                return null;
            }

            if (content.IndexOf('\0') >= 0 || BinaryDiffMarkerRegex.IsMatch(content))
            {
                return "binary";
            }

            var lines = content.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
            var longLinesCount = 0;
            foreach (var line in lines)
            {
                if (!line.StartsWith("+", StringComparison.Ordinal) && !line.StartsWith("-", StringComparison.Ordinal))
                {
                    continue;
                }
                if (line.StartsWith("+++ ", StringComparison.Ordinal) || line.StartsWith("--- ", StringComparison.Ordinal))
                {
                    continue;
                }
                if (line.Length > MaxLineLengthBeforeMinified)
                {
                    longLinesCount++;
                    if (line.Length > 1200 || longLinesCount >= 2)
                    {
                        return "minified";
                    }
                }
            }

            return null;
        }

        private static string ToRelativeForwardPath(string headerPath, string? wcRoot)
        {
            var trimmed = (headerPath ?? string.Empty).Trim();
            if (!string.IsNullOrWhiteSpace(wcRoot))
            {
                try
                {
                    var resolvedRoot = Path.GetFullPath(wcRoot!);
                    var resolvedTarget = Path.IsPathRooted(trimmed)
                        ? Path.GetFullPath(trimmed)
                        : Path.GetFullPath(Path.Combine(resolvedRoot, trimmed));
                    var rel = RepositoryModel.GetRelativeForwardPath(resolvedRoot, resolvedTarget);
                    if (!rel.StartsWith("..", StringComparison.Ordinal))
                    {
                        return string.IsNullOrEmpty(rel) ? "." : rel;
                    }
                }
                catch
                {
                    // Fall back to string normalization.
                }
            }

            var norm = trimmed.Replace('\\', '/');
            while (norm.StartsWith("./", StringComparison.Ordinal))
            {
                norm = norm.Substring(2);
            }
            return norm;
        }

        public static List<ParsedFileDiff> SplitUnifiedDiffByFile(string rawDiff, string? wcRoot = null)
        {
            var results = new List<ParsedFileDiff>();
            if (string.IsNullOrWhiteSpace(rawDiff))
            {
                return results;
            }

            var lines = rawDiff.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
            string? currentHeader = null;
            List<string>? currentBody = null;

            void Flush()
            {
                if (currentHeader == null || currentBody == null) return;
                var relPath = ToRelativeForwardPath(currentHeader, wcRoot);
                var content = string.Join("\n", currentBody).Trim();
                var skippedReason = IsMinifiedOrBinaryDiff(content);
                results.Add(new ParsedFileDiff(
                    relPath,
                    skippedReason != null ? string.Empty : content,
                    skippedReason));
            }

            for (var i = 0; i < lines.Length; i++)
            {
                var line = lines[i];
                var nextLine = i + 1 < lines.Length ? lines[i + 1] : null;

                if (line.StartsWith("Index: ", StringComparison.Ordinal) &&
                    nextLine != null &&
                    nextLine.StartsWith(SvnIndexSeparator, StringComparison.Ordinal))
                {
                    Flush();
                    currentHeader = line.Substring("Index: ".Length);
                    currentBody = new List<string>();
                    i++;
                    continue;
                }

                currentBody?.Add(line);
            }

            Flush();
            return results;
        }

        private static string StatusShortCode(NormalizedSvnEntry entry)
        {
            if (entry.ItemStatus == SvnItemStatus.Conflicted ||
                entry.PropsStatus == SvnItemStatus.Conflicted ||
                entry.TreeConflicted)
            {
                return "C";
            }

            var code = entry.ItemStatus switch
            {
                SvnItemStatus.Added => "A",
                SvnItemStatus.Deleted => "D",
                SvnItemStatus.Modified => "M",
                SvnItemStatus.Replaced => "R",
                SvnItemStatus.Merged => "G",
                SvnItemStatus.Missing => "!",
                SvnItemStatus.Unversioned => "?",
                SvnItemStatus.Incomplete => "I",
                SvnItemStatus.Obstructed => "~",
                SvnItemStatus.Normal => entry.PropsStatus != SvnItemStatus.None ? " M" : " ",
                _ => "M"
            };

            if (entry.PropsStatus != SvnItemStatus.None && entry.ItemStatus != SvnItemStatus.Normal)
            {
                return code + "+P";
            }
            return code;
        }

        private static (string Text, bool Truncated) TruncateDiffText(string content, int maxChars, int maxLines)
        {
            var lines = content.Split('\n');
            var truncated = false;
            IEnumerable<string> kept = lines;

            if (lines.Length > maxLines)
            {
                kept = lines.Take(maxLines);
                truncated = true;
            }

            var joined = string.Join("\n", kept);
            if (joined.Length > maxChars)
            {
                var len = Math.Min(joined.Length, Math.Max(200, maxChars));
                var slice = joined.Substring(0, len);
                var lastNl = slice.LastIndexOf('\n');
                joined = lastNl > 200 ? slice.Substring(0, lastNl) : slice;
                truncated = true;
            }

            if (truncated)
            {
                var shownLines = string.IsNullOrEmpty(joined) ? 0 : joined.Split('\n').Length;
                var omittedLines = Math.Max(1, lines.Length - shownLines);
                joined = $"{joined}\n... [truncated {omittedLines} more line(s)]";
            }

            return (joined, truncated);
        }

        private sealed class FilePlan
        {
            public NormalizedSvnEntry Entry { get; }
            public string? Annotation { get; set; }
            public string? RawDiff { get; }

            public FilePlan(NormalizedSvnEntry entry, string? annotation = null, string? rawDiff = null)
            {
                Entry = entry;
                Annotation = annotation;
                RawDiff = rawDiff;
            }
        }

        public static PreparedDiffContext BuildPreparedDiff(
            DiffScope scope,
            IReadOnlyList<NormalizedSvnEntry> entries,
            IReadOnlyList<ParsedFileDiff> parsedDiffs,
            string? otherSummary = null,
            ISet<string>? skippedLargePaths = null,
            int maxDiffChars = DefaultMaxDiffChars,
            int maxLinesPerFile = DefaultMaxLinesPerFile)
        {
            var effectiveMaxChars = Math.Max(1_000, maxDiffChars);
            var effectiveMaxLines = Math.Max(20, maxLinesPerFile);

            var diffByRelPath = new Dictionary<string, ParsedFileDiff>(StringComparer.OrdinalIgnoreCase);
            foreach (var parsed in parsedDiffs)
            {
                diffByRelPath[parsed.RelativePath] = parsed;
            }

            var stats = new PreparedDiffStats
            {
                Scope = scope,
                TotalFiles = entries.Count
            };

            var plans = new List<FilePlan>(entries.Count);
            var diffCandidates = new List<FilePlan>();

            foreach (var entry in entries)
            {
                var kind = ClassifyDiffPath(entry.RelativePath);
                if (kind == DiffPathKind.Binary)
                {
                    stats.SkippedBinary++;
                    plans.Add(new FilePlan(entry, "[binary skipped]"));
                    continue;
                }
                if (kind == DiffPathKind.Lockfile)
                {
                    stats.SkippedLockfile++;
                    plans.Add(new FilePlan(entry, "[lockfile skipped]"));
                    continue;
                }
                if (kind == DiffPathKind.BuildOrMinified)
                {
                    stats.SkippedBuildOrMinified++;
                    plans.Add(new FilePlan(entry, "[build/minified skipped]"));
                    continue;
                }

                if (entry.ItemStatus == SvnItemStatus.Deleted || entry.ItemStatus == SvnItemStatus.Missing)
                {
                    stats.SkippedDeleted++;
                    plans.Add(new FilePlan(entry, "[deleted - content omitted]"));
                    continue;
                }

                if (entry.ItemStatus == SvnItemStatus.Unversioned || entry.ItemStatus == SvnItemStatus.Conflicted)
                {
                    var label = entry.ItemStatus == SvnItemStatus.Unversioned ? "unversioned" : "conflicted";
                    plans.Add(new FilePlan(entry, $"[{label}]"));
                    continue;
                }

                if (skippedLargePaths != null && (skippedLargePaths.Contains(entry.Key) || skippedLargePaths.Contains(entry.FsPath)))
                {
                    stats.SkippedLarge++;
                    plans.Add(new FilePlan(entry, "[large file diff skipped]"));
                    continue;
                }

                diffByRelPath.TryGetValue(entry.RelativePath, out var parsed);
                if (parsed?.SkippedReason == "binary")
                {
                    stats.SkippedBinary++;
                    plans.Add(new FilePlan(entry, "[binary skipped]"));
                    continue;
                }
                if (parsed?.SkippedReason == "minified")
                {
                    stats.SkippedBuildOrMinified++;
                    plans.Add(new FilePlan(entry, "[minified content skipped]"));
                    continue;
                }

                if (parsed == null || string.IsNullOrEmpty(parsed.Content))
                {
                    plans.Add(new FilePlan(entry, "[no text diff]"));
                    continue;
                }

                var plan = new FilePlan(entry, rawDiff: parsed.Content);
                plans.Add(plan);
                diffCandidates.Add(plan);
            }

            var diffChunks = new List<string>();
            var remainingBudget = effectiveMaxChars;

            for (var idx = 0; idx < diffCandidates.Count; idx++)
            {
                var plan = diffCandidates[idx];
                var remainingFiles = diffCandidates.Count - idx;
                if (remainingBudget < 250)
                {
                    plan.Annotation = "[diff omitted: budget reached]";
                    stats.TruncatedFiles++;
                    continue;
                }

                var perFileBudget = Math.Max(MinPerFileCharBudget, remainingBudget / remainingFiles);
                var effectiveBudget = Math.Min(remainingBudget, perFileBudget);
                var (text, truncated) = TruncateDiffText(plan.RawDiff!, effectiveBudget, effectiveMaxLines);

                var chunk = $"### {plan.Entry.RelativePath}\n{text}";
                diffChunks.Add(chunk);
                remainingBudget -= chunk.Length + 2;
                stats.DiffedFiles++;
                if (truncated)
                {
                    plan.Annotation = "[diff truncated]";
                    stats.TruncatedFiles++;
                }
            }

            var statusLines = plans.Select(plan =>
            {
                var code = StatusShortCode(plan.Entry);
                var suffix = string.IsNullOrEmpty(plan.Annotation) ? string.Empty : " " + plan.Annotation;
                return $"{code} {plan.Entry.RelativePath}{suffix}";
            });

            var diffText = string.Join("\n\n", diffChunks);
            stats.TotalDiffChars = diffText.Length;

            return new PreparedDiffContext(
                scope,
                string.Join("\n", statusLines),
                diffText,
                otherSummary,
                stats);
        }

        public static (string SystemInstruction, string UserPrompt) BuildCommitPrompt(
            PreparedDiffContext prepared,
            AiGenerationConfig config,
            string? branchLabel = null)
        {
            var formatInstruction = config.CommitFormat == CommitFormat.Conventional
                ? string.Join("\n", new[]
                {
                    "Use Conventional Commits format: `<type>(<optional-scope>): <short summary>`.",
                    "Valid types: feat, fix, refactor, perf, docs, style, test, build, ci, chore.",
                    "Keep the first subject line imperative, specific, and <= 72 characters without a trailing period.",
                    "When multiple distinct changes exist, add a blank line followed by 2-5 concise bullet points (`- ...`)."
                })
                : string.Join("\n", new[]
                {
                    "Write a plain concise commit message without Conventional Commit type prefixes.",
                    "Keep the first subject line imperative, specific, and <= 72 characters without a trailing period.",
                    "When multiple distinct changes exist, add a blank line followed by 2-5 concise bullet points (`- ...`)."
                });

            var languageInstruction = config.CommitLanguage == CommitLanguage.Vietnamese
                ? config.CommitFormat == CommitFormat.Conventional
                    ? "Keep the Conventional Commit type prefix (`feat`, `fix`, etc.) in English, and write the summary, optional scope/description, and bullet points in natural Vietnamese (Tiếng Việt có dấu)."
                    : "Write the entire commit message in natural, concise Vietnamese (Tiếng Việt có dấu)."
                : "Write the commit message in clear, concise English.";

            var customPart = !string.IsNullOrWhiteSpace(config.CustomInstructions)
                ? $"\nAdditional repository instructions:\n{config.CustomInstructions.Trim()}"
                : string.Empty;

            var systemInstructionParts = new List<string>
            {
                "You are an expert software engineer writing an Apache Subversion (SVN) commit message from a changeset.",
                "Output ONLY the raw commit message text.",
                "Do NOT wrap the response in markdown code blocks (```), quotes, or explanations.",
                "Base your summary strictly on the provided SVN status list and diff; never invent files or behaviors not shown.",
                formatInstruction,
                languageInstruction
            };
            if (!string.IsNullOrEmpty(customPart))
            {
                systemInstructionParts.Add(customPart);
            }

            var scopeTitle = prepared.Scope switch
            {
                DiffScope.Staged => "Staged Changes (to be committed)",
                DiffScope.Changes => "Working Copy Changes",
                _ => "Working Copy Status"
            };

            var userParts = new List<string>();
            if (!string.IsNullOrWhiteSpace(branchLabel))
            {
                userParts.Add($"Branch/Path: {branchLabel}");
            }
            userParts.Add($"## Full SVN Status ({scopeTitle}, {prepared.Stats.TotalFiles} file(s))\n{prepared.StatusSummary}");
            if (!string.IsNullOrWhiteSpace(prepared.OtherSummary))
            {
                userParts.Add(prepared.OtherSummary!);
            }
            userParts.Add(!string.IsNullOrWhiteSpace(prepared.DiffText)
                ? $"## Filtered Unified Diff\n{prepared.DiffText}"
                : "## Filtered Unified Diff\n(No text diff available — summarize accurately from the full SVN status list above.)");

            return (string.Join("\n\n", systemInstructionParts), string.Join("\n\n", userParts));
        }

        public static string CleanGeneratedCommitMessage(string raw)
        {
            var text = (raw ?? string.Empty).Replace("\r\n", "\n").Trim();

            var match = CodeFenceRegex.Match(text);
            if (match.Success && match.Groups[1].Success)
            {
                text = match.Groups[1].Value.Trim();
            }

            if (text.Length >= 2 &&
                ((text.StartsWith("\"", StringComparison.Ordinal) && text.EndsWith("\"", StringComparison.Ordinal)) ||
                 (text.StartsWith("'", StringComparison.Ordinal) && text.EndsWith("'", StringComparison.Ordinal))))
            {
                text = text.Substring(1, text.Length - 2).Trim();
            }

            text = MultiBlankLineRegex.Replace(text, "\n\n");
            return text.Trim();
        }
    }
}

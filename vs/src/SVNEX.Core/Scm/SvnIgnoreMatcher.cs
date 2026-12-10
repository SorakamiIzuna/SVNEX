using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;

namespace SVNEX.Core.Scm
{
    /// <summary>
    /// Matches workspace-relative paths against <c>.svnignore</c> rules using gitignore-compatible syntax.
    /// </summary>
    public sealed class SvnIgnoreMatcher
    {
        public const string FileName = ".svnignore";

        private sealed class IgnoreRule
        {
            public bool Negated { get; }
            public Func<string, string[], bool> Matches { get; }

            public IgnoreRule(bool negated, Func<string, string[], bool> matches)
            {
                Negated = negated;
                Matches = matches;
            }
        }

        private readonly List<IgnoreRule> _rules;
        private readonly bool _caseInsensitive;
        private readonly ConcurrentDictionary<string, bool> _cache = new(StringComparer.Ordinal);

        public SvnIgnoreMatcher(string content, bool caseInsensitive = true)
        {
            _caseInsensitive = caseInsensitive;
            _rules = new List<IgnoreRule>();

            if (!string.IsNullOrEmpty(content))
            {
                foreach (var rawLine in content.Split('\n'))
                {
                    var compiled = CompileRule(rawLine, caseInsensitive);
                    if (compiled != null)
                    {
                        _rules.Add(compiled);
                    }
                }
            }
        }

        public static SvnIgnoreMatcher Empty { get; } = new(string.Empty);

        public int RuleCount => _rules.Count;

        public bool IsIgnored(string relativePath)
        {
            if (_rules.Count == 0 || string.IsNullOrEmpty(relativePath))
            {
                return false;
            }

            if (_cache.TryGetValue(relativePath, out var cached))
            {
                return cached;
            }

            var normalized = relativePath.Replace('\\', '/');
            while (normalized.StartsWith("./", StringComparison.Ordinal))
            {
                normalized = normalized.Substring(2);
            }
            normalized = normalized.TrimEnd('/');

            if (string.IsNullOrEmpty(normalized) || normalized == ".")
            {
                return false;
            }

            if (_caseInsensitive)
            {
                normalized = normalized.ToLowerInvariant();
            }

            var segments = normalized.Split('/');
            var ignored = false;
            foreach (var rule in _rules)
            {
                if (rule.Matches(normalized, segments))
                {
                    ignored = !rule.Negated;
                }
            }

            if (_cache.Count < 50_000)
            {
                _cache[relativePath] = ignored;
            }
            return ignored;
        }

        private static string TrimTrailingUnescapedWhitespace(string rawLine)
        {
            var line = rawLine.TrimEnd('\r');
            var end = line.Length;
            while (end > 0 && char.IsWhiteSpace(line[end - 1]))
            {
                if (end >= 2 && line[end - 2] == '\\')
                {
                    break;
                }
                end--;
            }
            return end == line.Length ? line : line.Substring(0, end);
        }

        private static bool HasGlobMeta(string pattern)
            => pattern.IndexOfAny(new[] { '*', '?', '[', '\\' }) >= 0;

        private static string GlobToRegexSource(string glob)
        {
            var sb = new StringBuilder(glob.Length * 2);
            var i = 0;

            while (i < glob.Length)
            {
                var ch = glob[i];
                if (ch == '\\' && i + 1 < glob.Length)
                {
                    sb.Append(Regex.Escape(glob[i + 1].ToString()));
                    i += 2;
                    continue;
                }

                if (ch == '*')
                {
                    if (i + 1 < glob.Length && glob[i + 1] == '*')
                    {
                        var prevIsSlash = i == 0 || glob[i - 1] == '/';
                        var nextIsSlash = i + 2 >= glob.Length || glob[i + 2] == '/';
                        if (prevIsSlash && nextIsSlash)
                        {
                            if (i + 2 < glob.Length && glob[i + 2] == '/')
                            {
                                sb.Append("(?:[^/]+/)*");
                                i += 3;
                            }
                            else
                            {
                                sb.Append(".*");
                                i += 2;
                            }
                            continue;
                        }
                        sb.Append("[^/]*");
                        i += 2;
                        continue;
                    }
                    sb.Append("[^/]*");
                    i += 1;
                    continue;
                }

                if (ch == '?')
                {
                    sb.Append("[^/]");
                    i += 1;
                    continue;
                }

                if (ch == '[')
                {
                    var end = glob.IndexOf(']', i + 1);
                    if (end != -1)
                    {
                        var body = glob.Substring(i + 1, end - i - 1);
                        if (body.StartsWith("!", StringComparison.Ordinal))
                        {
                            body = "^" + body.Substring(1);
                        }
                        sb.Append('[').Append(body).Append(']');
                        i = end + 1;
                        continue;
                    }
                }

                sb.Append(Regex.Escape(ch.ToString()));
                i += 1;
            }

            return sb.ToString();
        }

        private static IgnoreRule? CompileRule(string rawLine, bool caseInsensitive)
        {
            var line = TrimTrailingUnescapedWhitespace(rawLine);
            if (string.IsNullOrEmpty(line) || line.StartsWith("#", StringComparison.Ordinal))
            {
                return null;
            }

            var pattern = line;
            var negated = false;
            if (pattern.StartsWith("!", StringComparison.Ordinal))
            {
                negated = true;
                pattern = pattern.Substring(1);
            }
            else if (pattern.StartsWith(@"\#", StringComparison.Ordinal) || pattern.StartsWith(@"\!", StringComparison.Ordinal))
            {
                pattern = pattern.Substring(1);
            }

            pattern = pattern.TrimEnd('/');
            if (string.IsNullOrEmpty(pattern))
            {
                return null;
            }

            var anchored = false;
            if (pattern.StartsWith("/", StringComparison.Ordinal))
            {
                anchored = true;
                pattern = pattern.Substring(1);
            }
            else if (pattern.Contains("/"))
            {
                anchored = true;
            }

            if (string.IsNullOrEmpty(pattern))
            {
                return null;
            }

            var regexOptions = RegexOptions.Compiled | RegexOptions.CultureInvariant;
            if (caseInsensitive)
            {
                regexOptions |= RegexOptions.IgnoreCase;
            }

            if (!anchored && !HasGlobMeta(pattern))
            {
                var target = caseInsensitive ? pattern.ToLowerInvariant() : pattern;
                return new IgnoreRule(negated, (_, segments) => segments.Contains(target, StringComparer.Ordinal));
            }

            if (anchored && !HasGlobMeta(pattern))
            {
                var target = caseInsensitive ? pattern.ToLowerInvariant() : pattern;
                var prefix = target + "/";
                return new IgnoreRule(negated, (norm, _) => norm == target || norm.StartsWith(prefix, StringComparison.Ordinal));
            }

            if (!anchored)
            {
                var segRegex = new Regex($"^{GlobToRegexSource(pattern)}$", regexOptions);
                return new IgnoreRule(negated, (_, segments) => segments.Any(seg => segRegex.IsMatch(seg)));
            }

            var pathRegex = new Regex($"^{GlobToRegexSource(pattern)}(?:/|$)", regexOptions);
            return new IgnoreRule(negated, (norm, _) => pathRegex.IsMatch(norm));
        }

        public static SvnIgnoreMatcher LoadFromWorkingCopy(string wcRoot, bool caseInsensitive = true)
        {
            var ignorePath = Path.Combine(wcRoot, FileName);
            try
            {
                if (!File.Exists(ignorePath))
                {
                    return Empty;
                }
                var content = File.ReadAllText(ignorePath, Encoding.UTF8);
                return new SvnIgnoreMatcher(content, caseInsensitive);
            }
            catch
            {
                return Empty;
            }
        }

        public static string FormatSvnIgnorePattern(string wcRoot, string targetPath)
        {
            var rel = RepositoryModel.GetRelativeForwardPath(wcRoot, targetPath);
            if (string.IsNullOrEmpty(rel) || rel == "." || rel.StartsWith("..", StringComparison.Ordinal))
            {
                return Path.GetFileName(targetPath);
            }

            var isDir = Directory.Exists(targetPath);
            var basePattern = rel.Contains("/") ? "/" + rel : rel;
            return isDir ? basePattern + "/" : basePattern;
        }

        public static (string FilePath, List<string> Added) AppendToSvnIgnoreFile(string wcRoot, IEnumerable<string> patterns)
        {
            var filePath = Path.Combine(wcRoot, FileName);
            var fileExists = File.Exists(filePath);
            var existingContent = fileExists ? File.ReadAllText(filePath, Encoding.UTF8) : string.Empty;

            var existingLines = new HashSet<string>(
                existingContent
                    .Split(new[] { "\r\n", "\n" }, StringSplitOptions.RemoveEmptyEntries)
                    .Select(l => l.Trim())
                    .Where(l => l.Length > 0),
                StringComparer.Ordinal);

            var added = new List<string>();
            foreach (var raw in patterns)
            {
                var trimmed = raw?.Trim();
                if (!string.IsNullOrEmpty(trimmed) && existingLines.Add(trimmed!))
                {
                    added.Add(trimmed!);
                }
            }

            if (added.Count == 0 && fileExists)
            {
                return (filePath, added);
            }

            var eol = existingContent.Contains("\r\n") ? "\r\n" : "\n";
            var nextContent = existingContent;
            if (!fileExists)
            {
                nextContent = $"# Local SVN ignore patterns (used by SVNEX){eol}";
            }
            else if (nextContent.Length > 0 && !nextContent.EndsWith("\n", StringComparison.Ordinal))
            {
                nextContent += eol;
            }

            if (added.Count > 0)
            {
                nextContent += string.Join(eol, added) + eol;
            }

            File.WriteAllText(filePath, nextContent, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
            return (filePath, added);
        }
    }
}

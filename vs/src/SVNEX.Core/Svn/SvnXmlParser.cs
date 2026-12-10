using System;
using System.Collections.Generic;
using System.Globalization;
using System.Xml.Linq;

namespace SVNEX.Core.Svn
{
    /// <summary>
    /// Parses XML outputs emitted by <c>svn status --xml</c>, <c>info</c>, <c>log</c>,
    /// <c>blame</c>, <c>list</c>, and <c>proplist</c>.
    /// </summary>
    public static class SvnXmlParser
    {
        private static int? ParseOptionalInt(string? value)
        {
            if (string.IsNullOrWhiteSpace(value))
            {
                return null;
            }
            return int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
                ? parsed
                : null;
        }

        private static long? ParseOptionalLong(string? value)
        {
            if (string.IsNullOrWhiteSpace(value))
            {
                return null;
            }
            return long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
                ? parsed
                : null;
        }

        private static bool ParseBooleanAttr(XElement element, string attrName)
            => string.Equals((string?)element.Attribute(attrName), "true", StringComparison.OrdinalIgnoreCase);

        private static SvnItemStatus NormalizeStatus(string? raw) => raw switch
        {
            "added" => SvnItemStatus.Added,
            "conflicted" => SvnItemStatus.Conflicted,
            "deleted" => SvnItemStatus.Deleted,
            "external" => SvnItemStatus.External,
            "ignored" => SvnItemStatus.Ignored,
            "incomplete" => SvnItemStatus.Incomplete,
            "merged" => SvnItemStatus.Merged,
            "missing" => SvnItemStatus.Missing,
            "modified" => SvnItemStatus.Modified,
            "none" => SvnItemStatus.None,
            "normal" => SvnItemStatus.Normal,
            "obstructed" => SvnItemStatus.Obstructed,
            "replaced" => SvnItemStatus.Replaced,
            "unversioned" => SvnItemStatus.Unversioned,
            _ => SvnItemStatus.None
        };

        private static XElement ParseRoot(string xml, string expectedRootTag, string label)
        {
            try
            {
                var doc = XDocument.Parse(xml, LoadOptions.PreserveWhitespace);
                if (doc.Root == null || !string.Equals(doc.Root.Name.LocalName, expectedRootTag, StringComparison.Ordinal))
                {
                    throw new FormatException($"Invalid SVN {label} XML: missing <{expectedRootTag}> root element.");
                }
                return doc.Root;
            }
            catch (FormatException)
            {
                throw;
            }
            catch (Exception ex)
            {
                throw new FormatException($"Invalid SVN {label} XML: {ex.Message}", ex);
            }
        }

        private static SvnCommitInfo? ParseCommitElement(XElement? commit)
        {
            if (commit == null)
            {
                return null;
            }
            var rev = ParseOptionalInt((string?)commit.Attribute("revision"));
            if (rev == null)
            {
                return null;
            }
            return new SvnCommitInfo(
                rev.Value,
                (string?)commit.Element("author"),
                (string?)commit.Element("date"));
        }

        private static SvnStatusEntry? ParseStatusEntry(XElement entry, string? changelistName = null)
        {
            var entryPath = (string?)entry.Attribute("path");
            var wcStatus = entry.Element("wc-status");
            if (entryPath == null || wcStatus == null)
            {
                return null;
            }

            var parsed = new SvnStatusEntry
            {
                Path = entryPath,
                ItemStatus = NormalizeStatus((string?)wcStatus.Attribute("item")),
                PropsStatus = NormalizeStatus((string?)wcStatus.Attribute("props")),
                WcLocked = ParseBooleanAttr(wcStatus, "wc-locked"),
                Copied = ParseBooleanAttr(wcStatus, "copied"),
                TreeConflicted = ParseBooleanAttr(wcStatus, "tree-conflicted"),
                Revision = ParseOptionalInt((string?)wcStatus.Attribute("revision")),
                Changelist = changelistName,
                Commit = ParseCommitElement(wcStatus.Element("commit"))
            };

            var reposStatus = entry.Element("repos-status");
            if (reposStatus != null)
            {
                parsed.ReposStatus = new SvnReposStatus(
                    NormalizeStatus((string?)reposStatus.Attribute("item")),
                    NormalizeStatus((string?)reposStatus.Attribute("props")));
            }

            return parsed;
        }

        public static List<SvnStatusResult> ParseStatusXml(string xml)
        {
            if (string.IsNullOrWhiteSpace(xml))
            {
                return new List<SvnStatusResult>();
            }

            var root = ParseRoot(xml.Trim(), "status", "status");
            var results = new List<SvnStatusResult>();

            foreach (var target in root.Elements("target"))
            {
                var entries = new List<SvnStatusEntry>();
                foreach (var rawEntry in target.Elements("entry"))
                {
                    var parsedEntry = ParseStatusEntry(rawEntry);
                    if (parsedEntry != null)
                    {
                        entries.Add(parsedEntry);
                    }
                }

                var against = target.Element("against");
                results.Add(new SvnStatusResult
                {
                    TargetPath = (string?)target.Attribute("path") ?? ".",
                    Entries = entries,
                    AgainstRevision = ParseOptionalInt((string?)against?.Attribute("revision"))
                });
            }

            var changelists = root.Elements("changelist");
            SvnStatusResult? fallbackTarget = null;
            foreach (var cl in changelists)
            {
                if (fallbackTarget == null)
                {
                    if (results.Count == 0)
                    {
                        fallbackTarget = new SvnStatusResult { TargetPath = "." };
                        results.Add(fallbackTarget);
                    }
                    else
                    {
                        fallbackTarget = results[0];
                    }
                }

                var clName = (string?)cl.Attribute("name");
                foreach (var rawEntry in cl.Elements("entry"))
                {
                    var parsedEntry = ParseStatusEntry(rawEntry, clName);
                    if (parsedEntry != null)
                    {
                        fallbackTarget.Entries.Add(parsedEntry);
                    }
                }
            }

            return results;
        }

        public static List<SvnInfoResult> ParseInfoXml(string xml)
        {
            if (string.IsNullOrWhiteSpace(xml))
            {
                return new List<SvnInfoResult>();
            }

            var root = ParseRoot(xml.Trim(), "info", "info");
            var results = new List<SvnInfoResult>();

            foreach (var entry in root.Elements("entry"))
            {
                var rawKind = (string?)entry.Attribute("kind");
                var kind = rawKind switch
                {
                    "file" => SvnNodeKind.File,
                    "dir" => SvnNodeKind.Dir,
                    _ => SvnNodeKind.Unknown
                };

                var repository = entry.Element("repository");
                var wcInfo = entry.Element("wc-info");
                var commit = ParseCommitElement(entry.Element("commit"));

                var info = new SvnInfoResult
                {
                    Path = (string?)entry.Attribute("path") ?? ".",
                    Kind = kind,
                    Revision = ParseOptionalInt((string?)entry.Attribute("revision")) ?? 0,
                    Url = ((string?)entry.Element("url")) ?? string.Empty,
                    RelativeUrl = NullIfEmpty((string?)entry.Element("relative-url")),
                    RepositoryRoot = NullIfEmpty((string?)repository?.Element("root")),
                    RepositoryUuid = NullIfEmpty((string?)repository?.Element("uuid")),
                    WorkingCopyRoot = NullIfEmpty((string?)wcInfo?.Element("wcroot-abspath"))
                };

                if (commit != null)
                {
                    info.LastChangedRevision = commit.Revision;
                    info.LastChangedAuthor = NullIfEmpty(commit.Author);
                    info.LastChangedDate = NullIfEmpty(commit.Date);
                }

                results.Add(info);
            }

            return results;
        }

        public static SvnInfoResult? ParseSingleInfoXml(string xml)
        {
            var items = ParseInfoXml(xml);
            return items.Count > 0 ? items[0] : null;
        }

        private static SvnLogPathAction NormalizeLogAction(string? value) => value switch
        {
            "A" => SvnLogPathAction.A,
            "D" => SvnLogPathAction.D,
            "M" => SvnLogPathAction.M,
            "R" => SvnLogPathAction.R,
            _ => SvnLogPathAction.M
        };

        private static SvnNodeKind NormalizeKind(string? value) => value switch
        {
            "file" => SvnNodeKind.File,
            "dir" => SvnNodeKind.Dir,
            _ => SvnNodeKind.Unknown
        };

        public static List<SvnLogEntry> ParseLogXml(string xml)
        {
            if (string.IsNullOrWhiteSpace(xml))
            {
                return new List<SvnLogEntry>();
            }

            var root = ParseRoot(xml.Trim(), "log", "log");
            var entries = new List<SvnLogEntry>();

            foreach (var entry in root.Elements("logentry"))
            {
                var rev = ParseOptionalInt((string?)entry.Attribute("revision"));
                if (rev == null)
                {
                    continue;
                }

                var paths = new List<SvnLogPathChange>();
                var pathsEl = entry.Element("paths");
                if (pathsEl != null)
                {
                    foreach (var p in pathsEl.Elements("path"))
                    {
                        var pathText = (p.Value ?? string.Empty).Trim();
                        if (string.IsNullOrEmpty(pathText))
                        {
                            continue;
                        }

                        paths.Add(new SvnLogPathChange(
                            NormalizeLogAction((string?)p.Attribute("action")),
                            NormalizeKind((string?)p.Attribute("kind")),
                            pathText,
                            NullIfEmpty((string?)p.Attribute("copyfrom-path")),
                            ParseOptionalInt((string?)p.Attribute("copyfrom-rev"))));
                    }
                }

                entries.Add(new SvnLogEntry(
                    rev.Value,
                    ((string?)entry.Element("author")) ?? string.Empty,
                    ((string?)entry.Element("date")) ?? string.Empty,
                    ((string?)entry.Element("msg")) ?? string.Empty,
                    paths));
            }

            return entries;
        }

        public static List<SvnBlameLine> ParseBlameXml(string xml)
        {
            if (string.IsNullOrWhiteSpace(xml))
            {
                return new List<SvnBlameLine>();
            }

            var root = ParseRoot(xml.Trim(), "blame", "blame");
            var lines = new List<SvnBlameLine>();

            foreach (var target in root.Elements("target"))
            {
                foreach (var entry in target.Elements("entry"))
                {
                    var lineNo = ParseOptionalInt((string?)entry.Attribute("line-number"));
                    if (lineNo == null)
                    {
                        continue;
                    }

                    var commit = ParseCommitElement(entry.Element("commit"));
                    lines.Add(new SvnBlameLine(
                        lineNo.Value,
                        commit?.Revision,
                        commit?.Author,
                        commit?.Date));
                }
            }

            return lines;
        }

        public static List<SvnListEntry> ParseListXml(string xml)
        {
            if (string.IsNullOrWhiteSpace(xml))
            {
                return new List<SvnListEntry>();
            }

            var root = ParseRoot(xml.Trim(), "lists", "list");
            var results = new List<SvnListEntry>();

            foreach (var listEl in root.Elements("list"))
            {
                foreach (var entry in listEl.Elements("entry"))
                {
                    var name = ((string?)entry.Element("name") ?? string.Empty).Trim();
                    if (string.IsNullOrEmpty(name))
                    {
                        continue;
                    }

                    var kind = string.Equals((string?)entry.Attribute("kind"), "dir", StringComparison.Ordinal)
                        ? SvnNodeKind.Dir
                        : SvnNodeKind.File;
                    var size = ParseOptionalLong((string?)entry.Element("size"));
                    var commit = ParseCommitElement(entry.Element("commit"));

                    results.Add(new SvnListEntry(kind, name, size, commit));
                }
            }

            return results;
        }

        public static Dictionary<string, string> ParsePropertiesXml(string xml)
        {
            var result = new Dictionary<string, string>(StringComparer.Ordinal);
            if (string.IsNullOrWhiteSpace(xml))
            {
                return result;
            }

            var root = ParseRoot(xml.Trim(), "properties", "properties");
            foreach (var target in root.Elements("target"))
            {
                foreach (var prop in target.Elements("property"))
                {
                    var name = (string?)prop.Attribute("name");
                    if (string.IsNullOrEmpty(name))
                    {
                        continue;
                    }
                    result[name!] = prop.Value ?? string.Empty;
                }
            }

            return result;
        }

        public static SvnConflictArtifacts? ParseConflictInfoXml(string xml)
        {
            if (string.IsNullOrWhiteSpace(xml))
            {
                return null;
            }

            XDocument doc;
            try
            {
                doc = XDocument.Parse(xml.Trim());
            }
            catch
            {
                return null;
            }

            var info = doc.Root;
            if (info == null || !string.Equals(info.Name.LocalName, "info", StringComparison.Ordinal))
            {
                return null;
            }

            foreach (var entry in info.Elements("entry"))
            {
                var conflicts = new List<XElement>();
                conflicts.AddRange(entry.Elements("conflict"));
                var nested = entry.Element("conflicts");
                if (nested != null)
                {
                    conflicts.AddRange(nested.Elements("conflict"));
                }

                foreach (var c in conflicts)
                {
                    var baseFile = NullIfEmpty(((string?)c.Element("prev-base-file"))?.Trim());
                    var mineFile = NullIfEmpty(((string?)c.Element("prev-wc-file"))?.Trim());
                    var theirsFile = NullIfEmpty(((string?)c.Element("cur-base-file"))?.Trim());
                    var rawType = (string?)c.Attribute("type");
                    var kind = rawType is "text" or "property" or "tree" ? rawType : null;

                    if (baseFile != null || mineFile != null || theirsFile != null || kind != null)
                    {
                        return new SvnConflictArtifacts(baseFile, mineFile, theirsFile, Kind: kind);
                    }
                }
            }

            return null;
        }

        private static string? NullIfEmpty(string? value)
            => string.IsNullOrEmpty(value) ? null : value;
    }
}

using System;
using System.Collections.Generic;
using System.Linq;

namespace SVNEX.Core.Scm
{
    public enum SvnConflictResolutionChoice
    {
        Unresolved,
        Mine,
        Theirs,
        BothMineFirst,
        BothTheirsFirst
    }

    public sealed record SvnConflictBlock(
        int Index,
        int StartLine,
        int EndLine,
        int MineStartLine,
        int MineEndLine,
        int? BaseStartLine,
        int? BaseEndLine,
        int SeparatorLine,
        int TheirsStartLine,
        int TheirsEndLine,
        int StartOffset,
        int EndOffset,
        int EndOffsetWithNewline,
        string MineLabel,
        string? BaseLabel,
        string TheirsLabel,
        IReadOnlyList<string> MineLines,
        IReadOnlyList<string>? BaseLines,
        IReadOnlyList<string> TheirsLines,
        string MineText,
        string? BaseText,
        string TheirsText,
        string RawBlockText);

    public sealed record SvnMergeHunkAlignment(
        int Index,
        SvnConflictBlock Block,
        int MinePaneStartLine,
        int MinePaneEndLine,
        int TheirsPaneStartLine,
        int TheirsPaneEndLine,
        int MineAnchorLine,
        int TheirsAnchorLine);

    public sealed record SvnThreeWayMergeModel(
        string WorkingText,
        string MineText,
        string? BaseText,
        string TheirsText,
        string LineEnding,
        IReadOnlyList<SvnConflictBlock> Blocks,
        IReadOnlyList<SvnMergeHunkAlignment> Hunks);

    /// <summary>
    /// Parses Subversion conflict markers (2-way and diff3), builds single-hunk or full-file
    /// text replacements, and aligns conflict hunks across Mine, Theirs, and Working/Result buffers.
    /// </summary>
    public static class SvnConflictParser
    {
        private const string MineMarker = "<<<<<<<";
        private const string BaseMarker = "|||||||";
        private const string SeparatorMarker = "=======";
        private const string TheirsMarker = ">>>>>>>";

        internal readonly struct LineInfo
        {
            public LineInfo(int start, int endWithoutNewline, int endWithNewline, string text)
            {
                Start = start;
                EndWithoutNewline = endWithoutNewline;
                EndWithNewline = endWithNewline;
                Text = text;
            }

            public int Start { get; }
            public int EndWithoutNewline { get; }
            public int EndWithNewline { get; }
            public string Text { get; }
        }

        public static string DetectNewLine(string? text)
        {
            if (!string.IsNullOrEmpty(text) && text!.Contains("\r\n"))
            {
                return "\r\n";
            }

            return "\n";
        }

        public static IReadOnlyList<SvnConflictBlock> Parse(string? text)
        {
            if (string.IsNullOrEmpty(text))
            {
                return Array.Empty<SvnConflictBlock>();
            }

            var source = text!;
            var eol = DetectNewLine(source);
            var lines = SplitLines(source);
            var blocks = new List<SvnConflictBlock>();

            var inBlock = false;
            var inBase = false;
            var inTheirs = false;

            var startLine = -1;
            var separatorLine = -1;
            int? baseMarkerLine = null;
            var mineLabel = string.Empty;
            string? baseLabel = null;

            var mineLines = new List<string>();
            var baseLines = new List<string>();
            var theirsLines = new List<string>();

            void ResetBlock()
            {
                inBlock = false;
                inBase = false;
                inTheirs = false;
                startLine = -1;
                separatorLine = -1;
                baseMarkerLine = null;
                mineLabel = string.Empty;
                baseLabel = null;
                mineLines.Clear();
                baseLines.Clear();
                theirsLines.Clear();
            }

            for (var i = 0; i < lines.Count; i++)
            {
                var lineText = lines[i].Text;

                if (!inBlock)
                {
                    if (TryParseMarker(lineText, MineMarker, out var label))
                    {
                        inBlock = true;
                        startLine = i;
                        mineLabel = label;
                    }

                    continue;
                }

                if (!inTheirs && !inBase && TryParseMarker(lineText, BaseMarker, out var parsedBaseLabel))
                {
                    inBase = true;
                    baseMarkerLine = i;
                    baseLabel = parsedBaseLabel;
                    continue;
                }

                if (!inTheirs && IsSeparatorLine(lineText))
                {
                    inBase = false;
                    inTheirs = true;
                    separatorLine = i;
                    continue;
                }

                if (inTheirs && TryParseMarker(lineText, TheirsMarker, out var theirsLabel))
                {
                    var endLine = i;
                    var mineStart = startLine + 1;
                    var mineEnd = (baseMarkerLine ?? separatorLine) - 1;
                    int? baseStart = baseMarkerLine.HasValue ? baseMarkerLine.Value + 1 : null;
                    int? baseEnd = baseMarkerLine.HasValue ? separatorLine - 1 : null;
                    var theirsStart = separatorLine + 1;
                    var theirsEnd = endLine - 1;

                    var startOffset = lines[startLine].Start;
                    var endOffset = lines[endLine].EndWithoutNewline;
                    var endOffsetWithNewline = lines[endLine].EndWithNewline;
                    var rawBlock = source.Substring(startOffset, endOffset - startOffset);

                    var capturedMine = mineLines.ToArray();
                    var capturedBase = baseMarkerLine.HasValue ? baseLines.ToArray() : null;
                    var capturedTheirs = theirsLines.ToArray();

                    blocks.Add(new SvnConflictBlock(
                        Index: blocks.Count,
                        StartLine: startLine,
                        EndLine: endLine,
                        MineStartLine: mineStart,
                        MineEndLine: mineEnd,
                        BaseStartLine: baseStart,
                        BaseEndLine: baseEnd,
                        SeparatorLine: separatorLine,
                        TheirsStartLine: theirsStart,
                        TheirsEndLine: theirsEnd,
                        StartOffset: startOffset,
                        EndOffset: endOffset,
                        EndOffsetWithNewline: endOffsetWithNewline,
                        MineLabel: mineLabel,
                        BaseLabel: baseLabel,
                        TheirsLabel: theirsLabel,
                        MineLines: capturedMine,
                        BaseLines: capturedBase,
                        TheirsLines: capturedTheirs,
                        MineText: string.Join(eol, capturedMine),
                        BaseText: capturedBase != null ? string.Join(eol, capturedBase) : null,
                        TheirsText: string.Join(eol, capturedTheirs),
                        RawBlockText: rawBlock));

                    ResetBlock();
                    continue;
                }

                if (inTheirs)
                {
                    theirsLines.Add(lineText);
                }
                else if (inBase)
                {
                    baseLines.Add(lineText);
                }
                else
                {
                    mineLines.Add(lineText);
                }
            }

            return blocks;
        }

        public static IReadOnlyList<string> GetReplacementLines(SvnConflictBlock block, SvnConflictResolutionChoice choice)
        {
            return choice switch
            {
                SvnConflictResolutionChoice.Mine => block.MineLines,
                SvnConflictResolutionChoice.Theirs => block.TheirsLines,
                SvnConflictResolutionChoice.BothMineFirst => block.MineLines.Concat(block.TheirsLines).ToArray(),
                SvnConflictResolutionChoice.BothTheirsFirst => block.TheirsLines.Concat(block.MineLines).ToArray(),
                _ => SplitLines(block.RawBlockText).Select(l => l.Text).ToArray()
            };
        }

        public static string BuildReplacementText(SvnConflictBlock block, SvnConflictResolutionChoice choice, string eol)
        {
            if (choice == SvnConflictResolutionChoice.Unresolved)
            {
                return block.RawBlockText;
            }

            var lines = GetReplacementLines(block, choice);
            return string.Join(eol, lines);
        }

        public static (int ReplaceStart, int ReplaceLength, string ReplacementText) ComputeSingleBlockEdit(
            string text,
            SvnConflictBlock block,
            SvnConflictResolutionChoice choice)
        {
            if (choice == SvnConflictResolutionChoice.Unresolved)
            {
                return (block.StartOffset, block.EndOffset - block.StartOffset, block.RawBlockText);
            }

            var eol = DetectNewLine(text);
            var lines = GetReplacementLines(block, choice);

            if (lines.Count > 0)
            {
                return (
                    block.StartOffset,
                    block.EndOffset - block.StartOffset,
                    string.Join(eol, lines));
            }

            if (block.EndOffsetWithNewline > block.EndOffset)
            {
                return (
                    block.StartOffset,
                    block.EndOffsetWithNewline - block.StartOffset,
                    string.Empty);
            }

            if (block.StartOffset > 0)
            {
                var prevBreakLen = block.StartOffset >= 2 &&
                                   text[block.StartOffset - 2] == '\r' &&
                                   text[block.StartOffset - 1] == '\n'
                    ? 2
                    : (text[block.StartOffset - 1] == '\n' || text[block.StartOffset - 1] == '\r' ? 1 : 0);

                if (prevBreakLen > 0)
                {
                    var start = block.StartOffset - prevBreakLen;
                    return (start, block.EndOffset - start, string.Empty);
                }
            }

            return (block.StartOffset, block.EndOffset - block.StartOffset, string.Empty);
        }

        public static string ApplyChoiceToBlock(string text, int blockIndex, SvnConflictResolutionChoice choice)
        {
            var blocks = Parse(text);
            if (blockIndex < 0 || blockIndex >= blocks.Count)
            {
                return text;
            }

            var (start, length, replacement) = ComputeSingleBlockEdit(text, blocks[blockIndex], choice);
            return text.Substring(0, start) + replacement + text.Substring(start + length);
        }

        public static string ApplyChoiceToAll(string text, SvnConflictResolutionChoice choice)
        {
            if (choice == SvnConflictResolutionChoice.Unresolved)
            {
                return text;
            }

            var blocks = Parse(text);
            if (blocks.Count == 0)
            {
                return text;
            }

            var result = text;
            for (var i = blocks.Count - 1; i >= 0; i--)
            {
                var (start, length, replacement) = ComputeSingleBlockEdit(result, blocks[i], choice);
                result = result.Substring(0, start) + replacement + result.Substring(start + length);
            }

            return result;
        }

        public static SvnThreeWayMergeModel BuildThreeWayModel(
            string workingText,
            string? mineFileText = null,
            string? baseFileText = null,
            string? theirsFileText = null)
        {
            var safeWorking = workingText ?? string.Empty;
            var eol = DetectNewLine(safeWorking);
            var blocks = Parse(safeWorking);

            var derivedMine = ApplyChoiceToAll(safeWorking, SvnConflictResolutionChoice.Mine);
            var derivedTheirs = ApplyChoiceToAll(safeWorking, SvnConflictResolutionChoice.Theirs);

            var mineText = mineFileText ?? derivedMine;
            var theirsText = theirsFileText ?? derivedTheirs;

            var derivedMineRanges = ComputeDerivedPaneLineRanges(blocks, isMine: true);
            var derivedTheirsRanges = ComputeDerivedPaneLineRanges(blocks, isMine: false);

            var mineActualLines = SplitLineTexts(mineText);
            var theirsActualLines = SplitLineTexts(theirsText);

            IReadOnlyList<(int StartLine, int EndLine, int AnchorLine)> mineMappedRanges;
            if (string.Equals(mineText, derivedMine, StringComparison.Ordinal))
            {
                mineMappedRanges = derivedMineRanges;
            }
            else
            {
                mineMappedRanges = MapRangesAcrossTexts(
                    SplitLineTexts(derivedMine),
                    mineActualLines,
                    derivedMineRanges);
            }

            IReadOnlyList<(int StartLine, int EndLine, int AnchorLine)> theirsMappedRanges;
            if (string.Equals(theirsText, derivedTheirs, StringComparison.Ordinal))
            {
                theirsMappedRanges = derivedTheirsRanges;
            }
            else
            {
                theirsMappedRanges = MapRangesAcrossTexts(
                    SplitLineTexts(derivedTheirs),
                    theirsActualLines,
                    derivedTheirsRanges);
            }

            var hunks = new List<SvnMergeHunkAlignment>(blocks.Count);
            for (var i = 0; i < blocks.Count; i++)
            {
                var m = mineMappedRanges[i];
                var t = theirsMappedRanges[i];
                hunks.Add(new SvnMergeHunkAlignment(
                    Index: i,
                    Block: blocks[i],
                    MinePaneStartLine: m.StartLine,
                    MinePaneEndLine: m.EndLine,
                    TheirsPaneStartLine: t.StartLine,
                    TheirsPaneEndLine: t.EndLine,
                    MineAnchorLine: ClampLine(m.AnchorLine, mineActualLines.Length),
                    TheirsAnchorLine: ClampLine(t.AnchorLine, theirsActualLines.Length)));
            }

            return new SvnThreeWayMergeModel(
                WorkingText: safeWorking,
                MineText: mineText,
                BaseText: baseFileText,
                TheirsText: theirsText,
                LineEnding: eol,
                Blocks: blocks,
                Hunks: hunks);
        }

        private static int ClampLine(int line, int lineCount)
        {
            if (lineCount <= 0) return 0;
            if (line < 0) return 0;
            if (line >= lineCount) return lineCount - 1;
            return line;
        }

        private static List<(int StartLine, int EndLine, int AnchorLine)> ComputeDerivedPaneLineRanges(
            IReadOnlyList<SvnConflictBlock> blocks,
            bool isMine)
        {
            var result = new List<(int, int, int)>(blocks.Count);
            var delta = 0;

            foreach (var b in blocks)
            {
                var rawLines = b.EndLine - b.StartLine + 1;
                var sideLines = isMine ? b.MineLines.Count : b.TheirsLines.Count;
                var start = b.StartLine + delta;
                var end = start + sideLines - 1;
                var anchor = start;
                result.Add((start, end, anchor));
                delta += sideLines - rawLines;
            }

            return result;
        }

        private static IReadOnlyList<(int StartLine, int EndLine, int AnchorLine)> MapRangesAcrossTexts(
            IReadOnlyList<string> derivedLines,
            IReadOnlyList<string> actualLines,
            IReadOnlyList<(int StartLine, int EndLine, int AnchorLine)> derivedRanges)
        {
            if (derivedRanges.Count == 0)
            {
                return derivedRanges;
            }

            if (derivedLines.Count == 0 || actualLines.Count == 0)
            {
                return derivedRanges.Select(_ => (0, -1, 0)).ToArray();
            }

            // Use LCS line matching when reasonably sized; fallback to substring search on giant files.
            if ((long)derivedLines.Count * actualLines.Count <= 4_000_000L)
            {
                var lineMap = BuildLcsLineMap(derivedLines, actualLines);
                var mapped = new List<(int, int, int)>(derivedRanges.Count);

                foreach (var range in derivedRanges)
                {
                    if (range.EndLine >= range.StartLine)
                    {
                        var mappedIndices = new List<int>();
                        for (var l = range.StartLine; l <= range.EndLine && l < lineMap.Length; l++)
                        {
                            if (lineMap[l] >= 0)
                            {
                                mappedIndices.Add(lineMap[l]);
                            }
                        }

                        if (mappedIndices.Count > 0)
                        {
                            var s = mappedIndices[0];
                            var e = mappedIndices[mappedIndices.Count - 1];
                            mapped.Add((s, e, s));
                            continue;
                        }
                    }

                    var anchor = FindNearestMappedLine(lineMap, range.AnchorLine, actualLines.Count);
                    mapped.Add((anchor, anchor - 1, anchor));
                }

                return mapped;
            }

            return derivedRanges
                .Select(r => (
                    ClampLine(r.StartLine, actualLines.Count),
                    r.EndLine >= r.StartLine ? ClampLine(r.EndLine, actualLines.Count) : ClampLine(r.AnchorLine, actualLines.Count) - 1,
                    ClampLine(r.AnchorLine, actualLines.Count)))
                .ToArray();
        }

        private static int FindNearestMappedLine(int[] lineMap, int anchorLine, int actualLineCount)
        {
            for (var offset = 0; offset < lineMap.Length; offset++)
            {
                var before = anchorLine - offset;
                if (before >= 0 && before < lineMap.Length && lineMap[before] >= 0)
                {
                    return Math.Min(lineMap[before] + (offset > 0 ? 1 : 0), Math.Max(0, actualLineCount - 1));
                }

                var after = anchorLine + offset;
                if (after >= 0 && after < lineMap.Length && lineMap[after] >= 0)
                {
                    return lineMap[after];
                }
            }

            return ClampLine(anchorLine, actualLineCount);
        }

        private static int[] BuildLcsLineMap(IReadOnlyList<string> a, IReadOnlyList<string> b)
        {
            var m = a.Count;
            var n = b.Count;

            // Trim common prefix and suffix to keep the DP table tiny on typical source files.
            var prefix = 0;
            while (prefix < m && prefix < n && string.Equals(a[prefix], b[prefix], StringComparison.Ordinal))
            {
                prefix++;
            }

            var suffix = 0;
            while (suffix < m - prefix && suffix < n - prefix &&
                   string.Equals(a[m - 1 - suffix], b[n - 1 - suffix], StringComparison.Ordinal))
            {
                suffix++;
            }

            var map = new int[m];
            for (var i = 0; i < m; i++) map[i] = -1;
            for (var i = 0; i < prefix; i++) map[i] = i;
            for (var i = 0; i < suffix; i++) map[m - 1 - i] = n - 1 - i;

            var midM = m - prefix - suffix;
            var midN = n - prefix - suffix;
            if (midM <= 0 || midN <= 0)
            {
                return map;
            }

            var dp = new int[midM + 1, midN + 1];
            for (var i = midM - 1; i >= 0; i--)
            {
                var aLine = a[prefix + i];
                for (var j = midN - 1; j >= 0; j--)
                {
                    if (string.Equals(aLine, b[prefix + j], StringComparison.Ordinal))
                    {
                        dp[i, j] = dp[i + 1, j + 1] + 1;
                    }
                    else
                    {
                        var down = dp[i + 1, j];
                        var right = dp[i, j + 1];
                        dp[i, j] = down >= right ? down : right;
                    }
                }
            }

            var ii = 0;
            var jj = 0;
            while (ii < midM && jj < midN)
            {
                if (string.Equals(a[prefix + ii], b[prefix + jj], StringComparison.Ordinal))
                {
                    map[prefix + ii] = prefix + jj;
                    ii++;
                    jj++;
                }
                else if (dp[ii + 1, jj] >= dp[ii, jj + 1])
                {
                    ii++;
                }
                else
                {
                    jj++;
                }
            }

            return map;
        }

        private static bool TryParseMarker(string line, string markerPrefix, out string label)
        {
            if (line.Length < markerPrefix.Length ||
                !line.StartsWith(markerPrefix, StringComparison.Ordinal))
            {
                label = string.Empty;
                return false;
            }

            if (line.Length == markerPrefix.Length)
            {
                label = string.Empty;
                return true;
            }

            if (char.IsWhiteSpace(line[markerPrefix.Length]))
            {
                label = line.Substring(markerPrefix.Length).Trim();
                return true;
            }

            label = string.Empty;
            return false;
        }

        private static bool IsSeparatorLine(string line)
        {
            if (!line.StartsWith(SeparatorMarker, StringComparison.Ordinal))
            {
                return false;
            }

            for (var i = SeparatorMarker.Length; i < line.Length; i++)
            {
                if (!char.IsWhiteSpace(line[i]))
                {
                    return false;
                }
            }

            return true;
        }

        internal static List<LineInfo> SplitLines(string text)
        {
            var result = new List<LineInfo>();
            var start = 0;
            var len = text.Length;

            for (var i = 0; i < len; i++)
            {
                var ch = text[i];
                if (ch == '\r')
                {
                    var endWith = (i + 1 < len && text[i + 1] == '\n') ? i + 2 : i + 1;
                    result.Add(new LineInfo(start, i, endWith, text.Substring(start, i - start)));
                    i = endWith - 1;
                    start = endWith;
                }
                else if (ch == '\n')
                {
                    result.Add(new LineInfo(start, i, i + 1, text.Substring(start, i - start)));
                    start = i + 1;
                }
            }

            if (start < len || result.Count == 0)
            {
                result.Add(new LineInfo(start, len, len, text.Substring(start, len - start)));
            }

            return result;
        }

        internal static string[] SplitLineTexts(string text)
        {
            if (string.IsNullOrEmpty(text))
            {
                return Array.Empty<string>();
            }

            return SplitLines(text).Select(l => l.Text).ToArray();
        }
    }
}

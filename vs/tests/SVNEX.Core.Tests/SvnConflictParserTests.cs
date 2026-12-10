using SVNEX.Core.Scm;
using Xunit;

namespace SVNEX.Core.Tests
{
    public class SvnConflictParserTests
    {
        [Fact]
        public void Parse_Diff3AndMultipleBlocks_ExtractsExactSlices()
        {
            var text = string.Join("\n", new[]
            {
                "export function greet(name: string): string {",
                "<<<<<<< .mine",
                "  const prefix = 'Hi from local';",
                "||||||| .r10",
                "  const prefix = 'Hello';",
                "=======",
                "  const prefix = 'Welcome from server';",
                ">>>>>>> .r11",
                "  return `${prefix}, ${name}!`;",
                "}",
                "<<<<<<< .mine",
                "export const port = 3000;",
                "=======",
                "export const port = 8080;",
                ">>>>>>> .r11"
            });

            var blocks = SvnConflictParser.Parse(text);
            Assert.Equal(2, blocks.Count);

            var first = blocks[0];
            Assert.Equal(1, first.StartLine);
            Assert.Equal(7, first.EndLine);
            Assert.Equal(".mine", first.MineLabel);
            Assert.Equal(".r10", first.BaseLabel);
            Assert.Equal(".r11", first.TheirsLabel);
            Assert.Equal("  const prefix = 'Hi from local';", first.MineText);
            Assert.Equal("  const prefix = 'Hello';", first.BaseText);
            Assert.Equal("  const prefix = 'Welcome from server';", first.TheirsText);

            var second = blocks[1];
            Assert.Equal(10, second.StartLine);
            Assert.Equal(14, second.EndLine);
            Assert.Null(second.BaseText);
            Assert.Equal("export const port = 3000;", second.MineText);
            Assert.Equal("export const port = 8080;", second.TheirsText);
        }

        [Fact]
        public void ApplyChoiceToBlock_PreservesCrlfAndResolvesSingleHunk()
        {
            var text = string.Join("\r\n", new[]
            {
                "line0",
                "<<<<<<< .mine",
                "mineA",
                "=======",
                "theirsA",
                ">>>>>>> .r2",
                "line1",
                "<<<<<<< .mine",
                "mineB",
                "=======",
                "theirsB",
                ">>>>>>> .r2",
                "line2"
            });

            var afterMine = SvnConflictParser.ApplyChoiceToBlock(text, 0, SvnConflictResolutionChoice.Mine);
            Assert.Contains("line0\r\nmineA\r\nline1", afterMine);
            var remaining = SvnConflictParser.Parse(afterMine);
            Assert.Single(remaining);
            Assert.Equal("mineB", remaining[0].MineText);

            var afterBoth = SvnConflictParser.ApplyChoiceToBlock(afterMine, 0, SvnConflictResolutionChoice.BothMineFirst);
            Assert.Empty(SvnConflictParser.Parse(afterBoth));
            Assert.Contains("line1\r\nmineB\r\ntheirsB\r\nline2", afterBoth);
        }

        [Fact]
        public void ApplyChoiceToBlock_EmptyMineDeletion_RemovesBlankGapCleanly()
        {
            var text = "a\n<<<<<<< .mine\n=======\nserverLine\n>>>>>>> .r5\nb\n";
            var resolved = SvnConflictParser.ApplyChoiceToBlock(text, 0, SvnConflictResolutionChoice.Mine);
            Assert.Equal("a\nb\n", resolved);
        }

        [Fact]
        public void BuildThreeWayModel_AlignsLineRangesEvenWithNonConflictingLineShifts()
        {
            var working = string.Join("\n", new[]
            {
                "// incoming header",
                "const a = 1;",
                "<<<<<<< .mine",
                "const x = 'local';",
                "const y = 2;",
                "||||||| .r10",
                "const x = 'base';",
                "=======",
                "const x = 'server';",
                ">>>>>>> .r11",
                "export { a, x };"
            });

            // Simulate .mine before non-conflicting incoming header at line 0
            var mineFile = string.Join("\n", new[]
            {
                "const a = 1;",
                "const x = 'local';",
                "const y = 2;",
                "export { a, x };"
            });

            var theirsFile = string.Join("\n", new[]
            {
                "// incoming header",
                "const a = 1;",
                "const x = 'server';",
                "export { a, x };"
            });

            var model = SvnConflictParser.BuildThreeWayModel(working, mineFile, null, theirsFile);
            Assert.Single(model.Hunks);

            var h = model.Hunks[0];
            Assert.Equal(1, h.MinePaneStartLine);
            Assert.Equal(2, h.MinePaneEndLine);
            Assert.Equal(2, h.TheirsPaneStartLine);
            Assert.Equal(2, h.TheirsPaneEndLine);
        }

        [Fact]
        public void Parse_UnclosedMarkers_DoesNotCrashOrEmitPartialBlock()
        {
            var text = "hello\n<<<<<<< .mine\nlocal line\n=======\nserver line\n";
            var blocks = SvnConflictParser.Parse(text);
            Assert.Empty(blocks);
        }
    }
}

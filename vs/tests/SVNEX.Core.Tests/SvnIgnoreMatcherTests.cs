using System;
using System.IO;
using SVNEX.Core.Scm;
using Xunit;

namespace SVNEX.Core.Tests
{
    public class SvnIgnoreMatcherTests
    {
        [Fact]
        public void IsIgnored_RespectsNegationAnchoringAndGlob()
        {
            const string rules = """
                # Build folders
                bin/
                obj/
                *.user
                /root-only.txt
                !important.user
                src/**/temp/*.log
                """;

            var matcher = new SvnIgnoreMatcher(rules, caseInsensitive: true);
            Assert.True(matcher.IsIgnored("MyProj/bin/Debug/app.dll"));
            Assert.True(matcher.IsIgnored("OBJ/x64/test.pdb"));
            Assert.True(matcher.IsIgnored("sub/test.user"));
            Assert.False(matcher.IsIgnored("sub/important.user"));
            Assert.True(matcher.IsIgnored("root-only.txt"));
            Assert.False(matcher.IsIgnored("nested/root-only.txt"));
            Assert.True(matcher.IsIgnored("src/core/temp/out.log"));
            Assert.False(matcher.IsIgnored("src/core/main.cs"));
        }

        [Fact]
        public void AppendToSvnIgnoreFile_DeduplicatesEntries()
        {
            var tempDir = Path.Combine(Path.GetTempPath(), "svnex-ignore-test-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tempDir);
            try
            {
                var first = SvnIgnoreMatcher.AppendToSvnIgnoreFile(tempDir, new[] { "bin/", "*.suo" });
                Assert.Equal(2, first.Added.Count);

                var second = SvnIgnoreMatcher.AppendToSvnIgnoreFile(tempDir, new[] { "*.suo", "obj/" });
                Assert.Single(second.Added);
                Assert.Equal("obj/", second.Added[0]);

                var matcher = SvnIgnoreMatcher.LoadFromWorkingCopy(tempDir);
                Assert.True(matcher.IsIgnored("bin/app.exe"));
                Assert.True(matcher.IsIgnored("obj/app.dll"));
                Assert.True(matcher.IsIgnored("MySolution.suo"));
            }
            finally
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
    }
}

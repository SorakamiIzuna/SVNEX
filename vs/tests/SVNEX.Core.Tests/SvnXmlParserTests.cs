using System;
using SVNEX.Core.Svn;
using Xunit;

namespace SVNEX.Core.Tests
{
    public class SvnXmlParserTests
    {
        [Fact]
        public void ParseStatusXml_ParsesWcStatusChangelistAndReposStatus()
        {
            const string xml = """
                <?xml version="1.0" encoding="UTF-8"?>
                <status>
                  <target path=".">
                    <entry path="src\Program.cs">
                      <wc-status item="modified" props="none" revision="42">
                        <commit revision="40"><author>alice</author><date>2026-10-01T10:00:00Z</date></commit>
                      </wc-status>
                      <repos-status item="modified" props="none" />
                    </entry>
                    <entry path="newfile.txt">
                      <wc-status item="unversioned" props="none" />
                    </entry>
                    <against revision="45" />
                  </target>
                  <changelist name="ignore-on-commit">
                    <entry path="app.config">
                      <wc-status item="modified" props="modified" wc-locked="true" />
                    </entry>
                  </changelist>
                </status>
                """;

            var results = SvnXmlParser.ParseStatusXml(xml);
            Assert.Single(results);
            Assert.Equal(45, results[0].AgainstRevision);
            Assert.Equal(3, results[0].Entries.Count);

            var first = results[0].Entries[0];
            Assert.Equal(SvnItemStatus.Modified, first.ItemStatus);
            Assert.Equal(42, first.Revision);
            Assert.NotNull(first.ReposStatus);
            Assert.Equal(SvnItemStatus.Modified, first.ReposStatus!.ItemStatus);

            var cl = results[0].Entries[2];
            Assert.Equal("ignore-on-commit", cl.Changelist);
            Assert.True(cl.WcLocked);
            Assert.Equal(SvnItemStatus.Modified, cl.PropsStatus);
        }

        [Fact]
        public void ParseInfoXml_ParsesRepositoryAndRelativeUrl()
        {
            const string xml = """
                <?xml version="1.0" encoding="UTF-8"?>
                <info>
                  <entry kind="dir" path="E:\Repo" revision="128">
                    <url>https://svn.example.com/repo/branches/feat-vs</url>
                    <relative-url>^/branches/feat-vs</relative-url>
                    <repository>
                      <root>https://svn.example.com/repo</root>
                      <uuid>1234-5678</uuid>
                    </repository>
                    <wc-info><wcroot-abspath>E:/Repo</wcroot-abspath></wc-info>
                    <commit revision="125"><author>bob</author><date>2026-10-02T12:00:00Z</date></commit>
                  </entry>
                </info>
                """;

            var info = SvnXmlParser.ParseSingleInfoXml(xml);
            Assert.NotNull(info);
            Assert.Equal(SvnNodeKind.Dir, info!.Kind);
            Assert.Equal(128, info.Revision);
            Assert.Equal("^/branches/feat-vs", info.RelativeUrl);
            Assert.Equal("https://svn.example.com/repo", info.RepositoryRoot);
            Assert.Equal(125, info.LastChangedRevision);
        }

        [Fact]
        public void ParseLogXml_HandlesEmptyAndPopulatedLogs()
        {
            Assert.Empty(SvnXmlParser.ParseLogXml("<log>\n</log>"));

            const string xml = """
                <?xml version="1.0" encoding="UTF-8"?>
                <log>
                  <logentry revision="15">
                    <author>izuna</author>
                    <date>2026-10-03T08:30:00Z</date>
                    <msg>feat: thêm hỗ trợ tiếng Việt</msg>
                    <paths>
                      <path kind="file" action="A" copyfrom-path="/trunk/a.cs" copyfrom-rev="14">/branches/dev/a.cs</path>
                    </paths>
                  </logentry>
                </log>
                """;

            var logs = SvnXmlParser.ParseLogXml(xml);
            Assert.Single(logs);
            Assert.Equal(15, logs[0].Revision);
            Assert.Equal("izuna", logs[0].Author);
            Assert.Equal("feat: thêm hỗ trợ tiếng Việt", logs[0].Message);
            Assert.Single(logs[0].Paths);
            Assert.Equal(SvnLogPathAction.A, logs[0].Paths[0].Action);
            Assert.Equal(14, logs[0].Paths[0].CopyFromRev);
        }

        [Fact]
        public void ParseBlameListAndPropertiesXml_WorkCorrectly()
        {
            const string blameXml = """
                <blame>
                  <target path="a.cs">
                    <entry line-number="1"><commit revision="9"><author>zaf</author><date>2026-10-01T00:00:00Z</date></commit></entry>
                    <entry line-number="2" />
                  </target>
                </blame>
                """;
            var blame = SvnXmlParser.ParseBlameXml(blameXml);
            Assert.Equal(2, blame.Count);
            Assert.Equal(9, blame[0].Revision);
            Assert.Null(blame[1].Revision);

            const string listXml = """
                <lists>
                  <list path="https://svn.example.com/repo/branches">
                    <entry kind="dir"><name>feat-1</name><commit revision="10"><author>a</author><date>d</date></commit></entry>
                    <entry kind="file"><name>readme.txt</name><size>120</size></entry>
                  </list>
                </lists>
                """;
            var list = SvnXmlParser.ParseListXml(listXml);
            Assert.Equal(2, list.Count);
            Assert.Equal(SvnNodeKind.Dir, list[0].Kind);
            Assert.Equal(120, list[1].Size);

            const string propXml = """
                <properties>
                  <target path="E:\wc">
                    <property name="svn:ignore">bin
                obj
                </property>
                  </target>
                </properties>
                """;
            var props = SvnXmlParser.ParsePropertiesXml(propXml);
            Assert.True(props.ContainsKey("svn:ignore"));
            Assert.Contains("bin", props["svn:ignore"]);
        }

        [Fact]
        public void ParseInvalidXml_ThrowsFormatException()
        {
            Assert.Throws<FormatException>(() => SvnXmlParser.ParseStatusXml("<info/>"));
        }
    }
}

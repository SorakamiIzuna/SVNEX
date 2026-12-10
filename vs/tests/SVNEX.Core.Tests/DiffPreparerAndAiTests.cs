using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using SVNEX.Core.Ai;
using SVNEX.Core.Scm;
using SVNEX.Core.Security;
using SVNEX.Core.Svn;
using Xunit;

namespace SVNEX.Core.Tests
{
    public class DiffPreparerAndAiTests
    {
        private sealed class MemorySecretStore : ISecretStore
        {
            private readonly System.Collections.Generic.Dictionary<string, string> _data = new();
            public string? Get(string key) => _data.TryGetValue(key, out var v) ? v : null;
            public void Set(string key, string value) => _data[key] = value;
            public void Delete(string key) => _data.Remove(key);
        }

        private sealed class FakeHttpHandler : HttpMessageHandler
        {
            private readonly Func<HttpRequestMessage, HttpResponseMessage> _handler;
            public FakeHttpHandler(Func<HttpRequestMessage, HttpResponseMessage> handler) => _handler = handler;
            protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
                => Task.FromResult(_handler(request));
        }

        [Fact]
        public void ClassifyAndSplitDiff_ExcludesBinariesAndLockfiles()
        {
            Assert.Equal(DiffPathKind.Lockfile, DiffPreparer.ClassifyDiffPath("web/package-lock.json"));
            Assert.Equal(DiffPathKind.Binary, DiffPreparer.ClassifyDiffPath("assets/logo.png"));
            Assert.Equal(DiffPathKind.BuildOrMinified, DiffPreparer.ClassifyDiffPath("obj/Debug/a.cs"));
            Assert.Equal(DiffPathKind.Diffable, DiffPreparer.ClassifyDiffPath("src/Program.cs"));

            const string raw = """
                Index: src/Program.cs
                ===================================================================
                --- src/Program.cs	(revision 1)
                +++ src/Program.cs	(working copy)
                @@ -1,2 +1,3 @@
                 class Program {
                +    static void Main() {}
                 }
                """;
            var parsed = DiffPreparer.SplitUnifiedDiffByFile(raw);
            Assert.Single(parsed);
            Assert.Equal("src/Program.cs", parsed[0].RelativePath);
            Assert.Contains("+    static void Main()", parsed[0].Content);
        }

        [Fact]
        public void CleanGeneratedCommitMessage_StripsFencesAndQuotes()
        {
            const string raw = "```text\n\"feat(svn): add native wpf sidebar\"\n```";
            Assert.Equal("feat(svn): add native wpf sidebar", DiffPreparer.CleanGeneratedCommitMessage(raw));
        }

        [Fact]
        public async Task GeminiProvider_CallsApiAndClassifiesErrors()
        {
            var secrets = new MemorySecretStore();
            secrets.Set(GeminiProvider.ApiKeySecretKey, "test-api-key");

            using var okClient = new HttpClient(new FakeHttpHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"candidates":[{"content":{"parts":[{"text":"feat: add native diff"}]}}]}""",
                    Encoding.UTF8,
                    "application/json")
            }));

            var provider = new GeminiProvider(secrets, () => GeminiProvider.DefaultModel, okClient);
            var res = await provider.GenerateCommitMessageAsync(new AiGenerateRequest("sys", "user", null, CancellationToken.None));
            Assert.Equal("feat: add native diff", res.Message);

            var quotaErr = GeminiProvider.ClassifyHttpError(429, """{"error":{"message":"RESOURCE_EXHAUSTED"}}""");
            Assert.Equal(AiErrorCode.QuotaExceeded, quotaErr.Code);

            var authErr = GeminiProvider.ClassifyHttpError(401, """{"error":{"message":"API_KEY_INVALID"}}""");
            Assert.Equal(AiErrorCode.InvalidApiKey, authErr.Code);
        }
    }
}

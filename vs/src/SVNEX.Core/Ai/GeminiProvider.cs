using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using SVNEX.Core.Security;

namespace SVNEX.Core.Ai
{
    public sealed record GeminiModelOption(string Id, string Label, string? Description = null);

    /// <summary>
    /// Primary AI provider calling Google Gemini REST API (<c>v1beta</c>) with DPAPI-encrypted API key storage.
    /// </summary>
    public sealed class GeminiProvider : IAiProvider
    {
        public const string ApiKeySecretKey = "svnex.geminiApiKey";
        public const string DefaultModel = "gemini-3.5-flash-lite";

        public static readonly IReadOnlyList<GeminiModelOption> CuratedModels = new[]
        {
            new GeminiModelOption("gemini-3.5-flash-lite", "gemini-3.5-flash-lite", "Recommended default — fast, low-cost, available to all keys"),
            new GeminiModelOption("gemini-3.8-flash", "gemini-3.8-flash", "Fast balanced Gemini 3 Flash model"),
            new GeminiModelOption("gemini-flash-latest", "gemini-flash-latest", "Alias pointing to the latest stable Flash model"),
            new GeminiModelOption("gemini-flash-lite-latest", "gemini-flash-lite-latest", "Alias pointing to the latest Flash-Lite model"),
            new GeminiModelOption("gemini-4-argon", "gemini-4-argon", "Gemini 4 fast tier"),
            new GeminiModelOption("gemini-4-carbon", "gemini-4-carbon", "Gemini 4 balanced tier"),
            new GeminiModelOption("gemini-4-hydrogen", "gemini-4-hydrogen", "Gemini 4 flagship reasoning tier")
        };

        private static readonly HttpClient SharedHttpClient = CreateDefaultHttpClient();
        private static readonly Regex InvalidKeyRegex = new(@"API_KEY_INVALID|API key not valid|invalid api key|PERMISSION_DENIED|UNAUTHENTICATED", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex QuotaRegex = new(@"RESOURCE_EXHAUSTED|quota|rate limit|too many requests", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex ModelNotFoundRegex = new(@"NOT_FOUND|not found for API version|is not supported for generateContent", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex Legacy25FlashRegex = new(@"^(?:models/)?gemini-2\.5-flash", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex ExcludedModelRegex = new(@"(?:embedding|imagen|veo|tts|transcribe|robotics|image|lyria|audio)", RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private readonly ISecretStore _secrets;
        private readonly Func<string> _getDefaultModel;
        private readonly HttpClient _http;

        public AiProviderKind Id => AiProviderKind.Gemini;

        public GeminiProvider(
            ISecretStore secrets,
            Func<string>? getDefaultModel = null,
            HttpClient? httpClient = null)
        {
            _secrets = secrets ?? throw new ArgumentNullException(nameof(secrets));
            _getDefaultModel = getDefaultModel ?? (() => DefaultModel);
            _http = httpClient ?? SharedHttpClient;
        }

        private static HttpClient CreateDefaultHttpClient()
        {
            // Ensure TLS 1.2+ on .NET Framework 4.8.
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12 | SecurityProtocolType.Tls13;
            return new HttpClient { Timeout = TimeSpan.FromSeconds(60) };
        }

        public string? GetApiKey()
        {
            var raw = _secrets.Get(ApiKeySecretKey)?.Trim();
            return string.IsNullOrEmpty(raw) ? null : raw;
        }

        public bool HasApiKey() => GetApiKey() != null;

        public void SetApiKey(string? apiKey)
        {
            var trimmed = apiKey?.Trim();
            if (string.IsNullOrEmpty(trimmed))
            {
                ClearApiKey();
                return;
            }
            _secrets.Set(ApiKeySecretKey, trimmed!);
        }

        public void ClearApiKey() => _secrets.Delete(ApiKeySecretKey);

        public Task<bool> IsAvailableAsync(CancellationToken token = default)
            => Task.FromResult(HasApiKey());

        public async Task<(List<GeminiModelOption> Models, bool FromApi)> ListAvailableModelsAsync(CancellationToken token = default)
        {
            var apiKey = GetApiKey();
            if (apiKey == null)
            {
                return (CuratedModels.ToList(), false);
            }

            try
            {
                using var req = new HttpRequestMessage(
                    HttpMethod.Get,
                    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100");
                req.Headers.Add("x-goog-api-key", apiKey);

                using var res = await _http.SendAsync(req, token).ConfigureAwait(false);
                if (!res.IsSuccessStatusCode)
                {
                    return (CuratedModels.ToList(), false);
                }

                var json = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
                var listed = Deserialize<GeminiListModelsResponse>(json);
                if (listed?.Models == null)
                {
                    return (CuratedModels.ToList(), false);
                }

                var collected = new List<GeminiModelOption>();
                var seen = new HashSet<string>(StringComparer.Ordinal);

                foreach (var rawModel in listed.Models)
                {
                    var rawName = rawModel.Name?.Trim();
                    if (string.IsNullOrEmpty(rawName)) continue;

                    var id = rawName!.StartsWith("models/", StringComparison.OrdinalIgnoreCase)
                        ? rawName.Substring("models/".Length)
                        : rawName;

                    if (!id.StartsWith("gemini", StringComparison.OrdinalIgnoreCase)) continue;
                    if (ExcludedModelRegex.IsMatch(id)) continue;
                    if (rawModel.SupportedGenerationMethods != null &&
                        rawModel.SupportedGenerationMethods.Count > 0 &&
                        !rawModel.SupportedGenerationMethods.Contains("generateContent", StringComparer.Ordinal))
                    {
                        continue;
                    }
                    if (!seen.Add(id)) continue;

                    var desc = !string.IsNullOrWhiteSpace(rawModel.DisplayName) && rawModel.DisplayName != id
                        ? rawModel.DisplayName
                        : null;
                    collected.Add(new GeminiModelOption(id, id, desc));
                }

                if (collected.Count == 0)
                {
                    return (CuratedModels.ToList(), false);
                }

                collected.Sort((a, b) =>
                {
                    if (a.Id == DefaultModel) return -1;
                    if (b.Id == DefaultModel) return 1;
                    return string.Compare(b.Id, a.Id, StringComparison.Ordinal);
                });

                return (collected, true);
            }
            catch
            {
                return (CuratedModels.ToList(), false);
            }
        }

        public async Task<AiGenerateResult> GenerateCommitMessageAsync(AiGenerateRequest request)
        {
            if (request.CancellationToken.IsCancellationRequested)
            {
                throw new AiGenerationError("Commit message generation was cancelled.", AiErrorCode.Cancelled, AiProviderKind.Gemini);
            }

            var apiKey = GetApiKey();
            if (apiKey == null)
            {
                throw new AiGenerationError(
                    "Gemini API Key is not configured. Set your key to generate commit messages.",
                    AiErrorCode.MissingApiKey,
                    AiProviderKind.Gemini);
            }

            var model = !string.IsNullOrWhiteSpace(request.Model)
                ? request.Model!.Trim()
                : !string.IsNullOrWhiteSpace(_getDefaultModel())
                    ? _getDefaultModel().Trim()
                    : DefaultModel;

            var normalizedModel = model.StartsWith("models/", StringComparison.OrdinalIgnoreCase)
                ? model.Substring("models/".Length)
                : model;

            var isLegacy25 = Legacy25FlashRegex.IsMatch(normalizedModel);
            var body = new GeminiGenerateContentRequest
            {
                SystemInstruction = new GeminiContent
                {
                    Parts = new[] { new GeminiPart { Text = request.SystemInstruction } }
                },
                Contents = new[]
                {
                    new GeminiContent
                    {
                        Role = "user",
                        Parts = new[] { new GeminiPart { Text = request.UserPrompt } }
                    }
                },
                GenerationConfig = new GeminiGenerationConfig
                {
                    Temperature = 0.2,
                    MaxOutputTokens = isLegacy25 ? 1024 : 2048,
                    ThinkingConfig = isLegacy25 ? new GeminiThinkingConfig { ThinkingBudget = 0 } : null
                }
            };

            try
            {
                var url = $"https://generativelanguage.googleapis.com/v1beta/models/{Uri.EscapeDataString(normalizedModel)}:generateContent";
                var payloadJson = Serialize(body);

                using var req = new HttpRequestMessage(HttpMethod.Post, url)
                {
                    Content = new StringContent(payloadJson, Encoding.UTF8, "application/json")
                };
                req.Headers.Add("x-goog-api-key", apiKey);

                using var res = await _http.SendAsync(req, request.CancellationToken).ConfigureAwait(false);
                var responseJson = await res.Content.ReadAsStringAsync().ConfigureAwait(false);

                if (!res.IsSuccessStatusCode)
                {
                    throw ClassifyHttpError((int)res.StatusCode, responseJson);
                }

                if (request.CancellationToken.IsCancellationRequested)
                {
                    throw new AiGenerationError("Commit message generation was cancelled.", AiErrorCode.Cancelled, AiProviderKind.Gemini);
                }

                var parsed = Deserialize<GeminiGenerateContentResponse>(responseJson);
                var parts = parsed?.Candidates?.FirstOrDefault()?.Content?.Parts;
                var text = parts != null
                    ? string.Join(string.Empty, parts.Select(p => p.Text ?? string.Empty)).Trim()
                    : string.Empty;

                if (string.IsNullOrEmpty(text))
                {
                    throw new AiGenerationError("Gemini returned an empty commit message.", AiErrorCode.EmptyResponse, AiProviderKind.Gemini);
                }

                return new AiGenerateResult(text, AiProviderKind.Gemini, normalizedModel);
            }
            catch (AiGenerationError)
            {
                throw;
            }
            catch (OperationCanceledException ex) when (request.CancellationToken.IsCancellationRequested)
            {
                throw new AiGenerationError("Commit message generation was cancelled.", AiErrorCode.Cancelled, AiProviderKind.Gemini, innerException: ex);
            }
            catch (HttpRequestException ex)
            {
                throw new AiGenerationError($"Network error while contacting Gemini API: {ex.Message}", AiErrorCode.NetworkError, AiProviderKind.Gemini, innerException: ex);
            }
            catch (TaskCanceledException ex)
            {
                throw new AiGenerationError($"Gemini request timed out: {ex.Message}", AiErrorCode.NetworkError, AiProviderKind.Gemini, innerException: ex);
            }
            catch (Exception ex)
            {
                throw new AiGenerationError($"Gemini request failed: {ex.Message}", AiErrorCode.ProviderError, AiProviderKind.Gemini, innerException: ex);
            }
        }

        public static AiGenerationError ClassifyHttpError(int status, string responseBody)
        {
            var message = ExtractApiErrorMessage(responseBody);

            if (status == 401 || status == 403 || InvalidKeyRegex.IsMatch(message))
            {
                return new AiGenerationError(
                    "Gemini API Key is invalid or unauthorized. Please check or update your API key.",
                    AiErrorCode.InvalidApiKey,
                    AiProviderKind.Gemini,
                    status);
            }

            if (status == 429 || QuotaRegex.IsMatch(message))
            {
                return new AiGenerationError(
                    "Gemini API quota or rate limit exceeded. Wait briefly, check billing, or switch to a lighter model (e.g. gemini-3.5-flash-lite).",
                    AiErrorCode.QuotaExceeded,
                    AiProviderKind.Gemini,
                    status);
            }

            if (status == 404 || ModelNotFoundRegex.IsMatch(message))
            {
                return new AiGenerationError(
                    $"Selected Gemini model was not found or is unsupported: {message}",
                    AiErrorCode.ModelNotFound,
                    AiProviderKind.Gemini,
                    status);
            }

            return new AiGenerationError(
                $"Gemini request failed ({status}): {message}",
                AiErrorCode.ProviderError,
                AiProviderKind.Gemini,
                status);
        }

        private static string ExtractApiErrorMessage(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw))
            {
                return "Empty error response.";
            }
            try
            {
                var err = Deserialize<GeminiErrorEnvelope>(raw);
                if (!string.IsNullOrWhiteSpace(err?.Error?.Message))
                {
                    return err!.Error!.Message!;
                }
            }
            catch
            {
                // Fall back to raw text.
            }
            return raw.Trim();
        }

        private static string Serialize<T>(T value)
        {
            using var ms = new MemoryStream();
            var serializer = new DataContractJsonSerializer(typeof(T));
            serializer.WriteObject(ms, value);
            return Encoding.UTF8.GetString(ms.ToArray());
        }

        private static T? Deserialize<T>(string json) where T : class
        {
            if (string.IsNullOrWhiteSpace(json)) return null;
            using var ms = new MemoryStream(Encoding.UTF8.GetBytes(json));
            var serializer = new DataContractJsonSerializer(typeof(T));
            return serializer.ReadObject(ms) as T;
        }

        [DataContract]
        private sealed class GeminiPart
        {
            [DataMember(Name = "text")]
            public string? Text { get; set; }
        }

        [DataContract]
        private sealed class GeminiContent
        {
            [DataMember(Name = "role", EmitDefaultValue = false)]
            public string? Role { get; set; }

            [DataMember(Name = "parts")]
            public GeminiPart[]? Parts { get; set; }
        }

        [DataContract]
        private sealed class GeminiThinkingConfig
        {
            [DataMember(Name = "thinkingBudget")]
            public int ThinkingBudget { get; set; }
        }

        [DataContract]
        private sealed class GeminiGenerationConfig
        {
            [DataMember(Name = "temperature")]
            public double Temperature { get; set; }

            [DataMember(Name = "maxOutputTokens")]
            public int MaxOutputTokens { get; set; }

            [DataMember(Name = "thinkingConfig", EmitDefaultValue = false)]
            public GeminiThinkingConfig? ThinkingConfig { get; set; }
        }

        [DataContract]
        private sealed class GeminiGenerateContentRequest
        {
            [DataMember(Name = "systemInstruction", EmitDefaultValue = false)]
            public GeminiContent? SystemInstruction { get; set; }

            [DataMember(Name = "contents")]
            public GeminiContent[]? Contents { get; set; }

            [DataMember(Name = "generationConfig", EmitDefaultValue = false)]
            public GeminiGenerationConfig? GenerationConfig { get; set; }
        }

        [DataContract]
        private sealed class GeminiCandidate
        {
            [DataMember(Name = "content")]
            public GeminiContent? Content { get; set; }
        }

        [DataContract]
        private sealed class GeminiGenerateContentResponse
        {
            [DataMember(Name = "candidates")]
            public GeminiCandidate[]? Candidates { get; set; }
        }

        [DataContract]
        private sealed class GeminiListedModelDto
        {
            [DataMember(Name = "name")]
            public string? Name { get; set; }

            [DataMember(Name = "displayName")]
            public string? DisplayName { get; set; }

            [DataMember(Name = "supportedGenerationMethods")]
            public List<string>? SupportedGenerationMethods { get; set; }
        }

        [DataContract]
        private sealed class GeminiListModelsResponse
        {
            [DataMember(Name = "models")]
            public List<GeminiListedModelDto>? Models { get; set; }
        }

        [DataContract]
        private sealed class GeminiErrorDetail
        {
            [DataMember(Name = "message")]
            public string? Message { get; set; }
        }

        [DataContract]
        private sealed class GeminiErrorEnvelope
        {
            [DataMember(Name = "error")]
            public GeminiErrorDetail? Error { get; set; }
        }
    }
}

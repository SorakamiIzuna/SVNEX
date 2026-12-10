using System;
using System.Threading;
using System.Threading.Tasks;

namespace SVNEX.Core.Ai
{
    public enum CommitLanguage
    {
        English,
        Vietnamese
    }

    public enum CommitFormat
    {
        Conventional,
        Summary
    }

    public enum AiProviderKind
    {
        Gemini,
        System
    }

    public enum AiErrorCode
    {
        Cancelled,
        MissingApiKey,
        InvalidApiKey,
        QuotaExceeded,
        ModelNotFound,
        NetworkError,
        NoChanges,
        EmptyResponse,
        ProviderError
    }

    public sealed class AiGenerationConfig
    {
        public string GeminiModel { get; set; } = GeminiProvider.DefaultModel;
        public CommitLanguage CommitLanguage { get; set; } = CommitLanguage.English;
        public CommitFormat CommitFormat { get; set; } = CommitFormat.Conventional;
        public string CustomInstructions { get; set; } = string.Empty;
        public int MaxDiffChars { get; set; } = 24_000;
    }

    public sealed record AiGenerateRequest(
        string SystemInstruction,
        string UserPrompt,
        string? Model,
        CancellationToken CancellationToken);

    public sealed record AiGenerateResult(
        string Message,
        AiProviderKind Provider,
        string Model);

    public interface IAiProvider
    {
        AiProviderKind Id { get; }
        Task<bool> IsAvailableAsync(CancellationToken token = default);
        Task<AiGenerateResult> GenerateCommitMessageAsync(AiGenerateRequest request);
    }

    public sealed class AiGenerationError : Exception
    {
        public AiErrorCode Code { get; }
        public AiProviderKind Provider { get; }
        public int? HttpStatus { get; }

        public AiGenerationError(
            string message,
            AiErrorCode code,
            AiProviderKind provider = AiProviderKind.System,
            int? httpStatus = null,
            Exception? innerException = null)
            : base(message, innerException)
        {
            Code = code;
            Provider = provider;
            HttpStatus = httpStatus;
        }
    }
}

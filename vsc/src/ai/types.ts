import type { CancellationTokenLike } from '../svn/types';

export type CommitLanguage = 'english' | 'vietnamese';
export type CommitFormat = 'conventional' | 'summary';
export type AiProviderKind = 'gemini' | 'vscode-lm';

export type AiErrorCode =
  | 'CANCELLED'
  | 'MISSING_API_KEY'
  | 'INVALID_API_KEY'
  | 'QUOTA_EXCEEDED'
  | 'MODEL_NOT_FOUND'
  | 'NETWORK_ERROR'
  | 'NO_CHANGES'
  | 'EMPTY_RESPONSE'
  | 'PROVIDER_ERROR';

export interface AiGenerationConfig {
  geminiModel: string;
  commitLanguage: CommitLanguage;
  commitFormat: CommitFormat;
  customInstructions: string;
  enableVscodeLmFallback: boolean;
  maxDiffChars: number;
}

export interface AiGenerateRequest {
  systemInstruction: string;
  userPrompt: string;
  model?: string;
  token: CancellationTokenLike;
}

export interface AiGenerateResult {
  message: string;
  provider: AiProviderKind;
  model: string;
}

export interface AiProvider {
  readonly id: AiProviderKind;
  isAvailable(): Promise<boolean>;
  generateCommitMessage(request: AiGenerateRequest): Promise<AiGenerateResult>;
}

/**
 * Structured error thrown during AI commit message preparation or generation.
 */
export class AiGenerationError extends Error {
  readonly code: AiErrorCode;
  readonly provider: AiProviderKind | 'system';
  readonly httpStatus?: number;

  constructor(
    message: string,
    options: {
      code: AiErrorCode;
      provider: AiProviderKind | 'system';
      httpStatus?: number;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = 'AiGenerationError';
    this.code = options.code;
    this.provider = options.provider;
    this.httpStatus = options.httpStatus;
  }
}

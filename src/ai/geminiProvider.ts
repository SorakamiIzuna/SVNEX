import {
  type AiGenerateRequest,
  type AiGenerateResult,
  AiGenerationError,
  type AiProvider,
} from './types';

export const GEMINI_API_KEY_SECRET = 'svnex.geminiApiKey';
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

export interface SecretStoreLike {
  get(key: string): Thenable<string | undefined> | Promise<string | undefined>;
  store(key: string, value: string): Thenable<void> | Promise<void>;
  delete(key: string): Thenable<void> | Promise<void>;
}

export interface GeminiClientLike {
  models: {
    generateContent(params: {
      model: string;
      contents: string;
      config?: {
        systemInstruction?: string;
        temperature?: number;
        maxOutputTokens?: number;
        abortSignal?: AbortSignal;
        thinkingConfig?: { thinkingBudget?: number };
      };
    }): Promise<{ text?: string }>;
  };
}

function extractErrorStatus(error: unknown): number | undefined {
  if (error && typeof error === 'object') {
    const maybe = error as { status?: unknown; statusCode?: unknown };
    if (typeof maybe.status === 'number') {
      return maybe.status;
    }
    if (typeof maybe.statusCode === 'number') {
      return maybe.statusCode;
    }
  }
  return undefined;
}

function extractErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: { message?: string }; message?: string };
      if (parsed.error?.message) {
        return parsed.error.message;
      }
      if (parsed.message) {
        return parsed.message;
      }
    } catch {
      // Keep raw message when JSON parsing fails.
    }
  }
  return raw;
}

/**
 * Maps raw `@google/genai` SDK or network errors into structured `AiGenerationError` codes
 * for actionable UI notifications.
 */
export function classifyGeminiError(error: unknown): AiGenerationError {
  if (error instanceof AiGenerationError) {
    return error;
  }

  const name = error instanceof Error ? error.name : '';
  const message = extractErrorMessage(error);
  const status = extractErrorStatus(error);

  if (name === 'AbortError' || /\b(aborted|abort|cancelled|canceled)\b/i.test(message)) {
    return new AiGenerationError('Commit message generation was cancelled.', {
      code: 'CANCELLED',
      provider: 'gemini',
      httpStatus: status,
      cause: error,
    });
  }

  if (
    status === 401 ||
    status === 403 ||
    /API_KEY_INVALID|API key not valid|invalid api key|PERMISSION_DENIED|UNAUTHENTICATED/i.test(
      message,
    )
  ) {
    return new AiGenerationError(
      'Gemini API Key is invalid or unauthorized. Please check or update your API key.',
      {
        code: 'INVALID_API_KEY',
        provider: 'gemini',
        httpStatus: status,
        cause: error,
      },
    );
  }

  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate limit|too many requests/i.test(message)) {
    return new AiGenerationError(
      'Gemini API quota or rate limit exceeded. Wait briefly, check billing, or switch to a lighter model (e.g. gemini-2.5-flash-lite).',
      {
        code: 'QUOTA_EXCEEDED',
        provider: 'gemini',
        httpStatus: status,
        cause: error,
      },
    );
  }

  if (
    status === 404 ||
    /NOT_FOUND|not found for API version|is not supported for generateContent/i.test(message)
  ) {
    return new AiGenerationError(
      `Selected Gemini model was not found or is unsupported: ${message}`,
      {
        code: 'MODEL_NOT_FOUND',
        provider: 'gemini',
        httpStatus: status,
        cause: error,
      },
    );
  }

  if (
    /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|Failed to fetch|network|socket/i.test(
      message,
    )
  ) {
    return new AiGenerationError(`Network error while contacting Gemini API: ${message}`, {
      code: 'NETWORK_ERROR',
      provider: 'gemini',
      httpStatus: status,
      cause: error,
    });
  }

  return new AiGenerationError(`Gemini request failed: ${message}`, {
    code: 'PROVIDER_ERROR',
    provider: 'gemini',
    httpStatus: status,
    cause: error,
  });
}

/**
 * Primary AI provider powered by the official `@google/genai` SDK and VS Code `SecretStorage`.
 */
export class GeminiProvider implements AiProvider {
  readonly id = 'gemini' as const;

  constructor(
    private readonly secrets: SecretStoreLike,
    private readonly defaultModel: () => string = () => DEFAULT_GEMINI_MODEL,
    private readonly clientFactory: (
      apiKey: string,
    ) => Promise<GeminiClientLike> | GeminiClientLike = async (apiKey) => {
      const { GoogleGenAI } = await import('@google/genai');
      return new GoogleGenAI({ apiKey });
    },
  ) {}

  async getApiKey(): Promise<string | undefined> {
    const stored = await this.secrets.get(GEMINI_API_KEY_SECRET);
    const trimmed = stored?.trim();
    return trimmed ? trimmed : undefined;
  }

  async hasApiKey(): Promise<boolean> {
    return (await this.getApiKey()) !== undefined;
  }

  async setApiKey(apiKey: string): Promise<void> {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      await this.clearApiKey();
      return;
    }
    await this.secrets.store(GEMINI_API_KEY_SECRET, trimmed);
  }

  async clearApiKey(): Promise<void> {
    await this.secrets.delete(GEMINI_API_KEY_SECRET);
  }

  async isAvailable(): Promise<boolean> {
    return this.hasApiKey();
  }

  async generateCommitMessage(request: AiGenerateRequest): Promise<AiGenerateResult> {
    if (request.token.isCancellationRequested) {
      throw new AiGenerationError('Commit message generation was cancelled.', {
        code: 'CANCELLED',
        provider: 'gemini',
      });
    }

    const apiKey = await this.getApiKey();
    if (!apiKey) {
      throw new AiGenerationError(
        'Gemini API Key is not configured. Set your key to generate commit messages.',
        {
          code: 'MISSING_API_KEY',
          provider: 'gemini',
        },
      );
    }

    const model = request.model?.trim() || this.defaultModel().trim() || DEFAULT_GEMINI_MODEL;
    const controller = new AbortController();
    const cancelSub = request.token.onCancellationRequested(() => {
      controller.abort();
    });

    try {
      const client = await this.clientFactory(apiKey);
      const isFlash25 = /^gemini-2\.5-flash/i.test(model);
      const response = await client.models.generateContent({
        model,
        contents: request.userPrompt,
        config: {
          systemInstruction: request.systemInstruction,
          temperature: 0.2,
          maxOutputTokens: isFlash25 ? 1024 : 2048,
          abortSignal: controller.signal,
          ...(isFlash25 ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
        },
      });

      if (request.token.isCancellationRequested) {
        throw new AiGenerationError('Commit message generation was cancelled.', {
          code: 'CANCELLED',
          provider: 'gemini',
        });
      }

      const text = response.text?.trim() ?? '';
      if (!text) {
        throw new AiGenerationError('Gemini returned an empty commit message.', {
          code: 'EMPTY_RESPONSE',
          provider: 'gemini',
        });
      }

      return {
        message: text,
        provider: 'gemini',
        model,
      };
    } catch (error) {
      if (request.token.isCancellationRequested) {
        throw new AiGenerationError('Commit message generation was cancelled.', {
          code: 'CANCELLED',
          provider: 'gemini',
          cause: error,
        });
      }
      throw classifyGeminiError(error);
    } finally {
      cancelSub.dispose();
    }
  }
}

import {
  type AiGenerateRequest,
  type AiGenerateResult,
  AiGenerationError,
  type AiProvider,
} from './types';

export const GEMINI_API_KEY_SECRET = 'svnex.geminiApiKey';
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export interface GeminiModelOption {
  id: string;
  label: string;
  description?: string;
}

export const CURATED_GEMINI_MODELS: readonly GeminiModelOption[] = [
  {
    id: 'gemini-3.5-flash-lite',
    label: 'gemini-3.5-flash-lite',
    description: 'Recommended default — fast, low-cost, available to all keys',
  },
  {
    id: 'gemini-3.8-flash',
    label: 'gemini-3.8-flash',
    description: 'Fast balanced Gemini 3 Flash model',
  },
  {
    id: 'gemini-flash-latest',
    label: 'gemini-flash-latest',
    description: 'Alias pointing to the latest stable Flash model',
  },
  {
    id: 'gemini-flash-lite-latest',
    label: 'gemini-flash-lite-latest',
    description: 'Alias pointing to the latest Flash-Lite model',
  },
  {
    id: 'gemini-4-argon',
    label: 'gemini-4-argon',
    description: 'Gemini 4 fast tier',
  },
  {
    id: 'gemini-4-carbon',
    label: 'gemini-4-carbon',
    description: 'Gemini 4 balanced tier',
  },
  {
    id: 'gemini-4-hydrogen',
    label: 'gemini-4-hydrogen',
    description: 'Gemini 4 flagship reasoning tier',
  },
];

export interface SecretStoreLike {
  get(key: string): Thenable<string | undefined> | Promise<string | undefined>;
  store(key: string, value: string): Thenable<void> | Promise<void>;
  delete(key: string): Thenable<void> | Promise<void>;
}

export interface GeminiListedModel {
  name?: string;
  displayName?: string;
  description?: string;
  supportedActions?: string[];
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
    list?: (params?: {
      config?: { pageSize?: number };
    }) => Promise<AsyncIterable<GeminiListedModel>>;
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
      'Gemini API quota or rate limit exceeded. Wait briefly, check billing, or switch to a lighter model (e.g. gemini-3.5-flash-lite).',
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

  /**
   * Queries `models.list` with the configured API key to return live text-generation Gemini models,
   * falling back to `CURATED_GEMINI_MODELS` when offline or unauthenticated.
   */
  async listAvailableModels(): Promise<{ models: GeminiModelOption[]; fromApi: boolean }> {
    const apiKey = await this.getApiKey();
    if (!apiKey) {
      return { models: [...CURATED_GEMINI_MODELS], fromApi: false };
    }

    try {
      const client = await this.clientFactory(apiKey);
      if (typeof client.models.list !== 'function') {
        return { models: [...CURATED_GEMINI_MODELS], fromApi: false };
      }

      const pager = await client.models.list({ config: { pageSize: 100 } });
      const collected: GeminiModelOption[] = [];
      const seen = new Set<string>();

      for await (const rawModel of pager) {
        const rawName = rawModel.name?.trim();
        if (!rawName) {
          continue;
        }
        const id = rawName.replace(/^models\//i, '');
        if (!/^gemini/i.test(id)) {
          continue;
        }
        if (/(?:embedding|imagen|veo|tts|transcribe|robotics|image|lyria|audio)/i.test(id)) {
          continue;
        }
        if (
          Array.isArray(rawModel.supportedActions) &&
          rawModel.supportedActions.length > 0 &&
          !rawModel.supportedActions.includes('generateContent')
        ) {
          continue;
        }
        if (seen.has(id)) {
          continue;
        }
        seen.add(id);
        collected.push({
          id,
          label: id,
          description:
            rawModel.displayName && rawModel.displayName !== id ? rawModel.displayName : undefined,
        });
      }

      if (collected.length === 0) {
        return { models: [...CURATED_GEMINI_MODELS], fromApi: false };
      }

      collected.sort((a, b) => {
        if (a.id === DEFAULT_GEMINI_MODEL) return -1;
        if (b.id === DEFAULT_GEMINI_MODEL) return 1;
        return b.id.localeCompare(a.id);
      });
      return { models: collected, fromApi: true };
    } catch {
      return { models: [...CURATED_GEMINI_MODELS], fromApi: false };
    }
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
      const isLegacyFlash25 = /^(?:models\/)?gemini-2\.5-flash/i.test(model);
      const response = await client.models.generateContent({
        model,
        contents: request.userPrompt,
        config: {
          systemInstruction: request.systemInstruction,
          temperature: 0.2,
          maxOutputTokens: isLegacyFlash25 ? 1024 : 2048,
          abortSignal: controller.signal,
          ...(isLegacyFlash25 ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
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

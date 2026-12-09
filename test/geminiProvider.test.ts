import { describe, expect, it, vi } from 'vitest';
import {
  GEMINI_API_KEY_SECRET,
  GeminiProvider,
  type SecretStoreLike,
  classifyGeminiError,
} from '../src/ai/geminiProvider';
import { AiGenerationError } from '../src/ai/types';
import type { CancellationTokenLike } from '../src/svn/types';

function createMemorySecrets(initial: Record<string, string> = {}): SecretStoreLike {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get: async (key) => store.get(key),
    store: async (key, value) => {
      store.set(key, value);
    },
    delete: async (key) => {
      store.delete(key);
    },
  };
}

function createManualToken(): {
  token: CancellationTokenLike;
  cancel: () => void;
} {
  let cancelled = false;
  const listeners: Array<() => void> = [];
  return {
    token: {
      get isCancellationRequested() {
        return cancelled;
      },
      onCancellationRequested: (listener) => {
        listeners.push(listener);
        return {
          dispose: () => {
            const idx = listeners.indexOf(listener);
            if (idx >= 0) listeners.splice(idx, 1);
          },
        };
      },
    },
    cancel: () => {
      cancelled = true;
      for (const l of [...listeners]) l();
    },
  };
}

describe('GeminiProvider', () => {
  it('stores, reads, and clears Gemini API key in SecretStorage', async () => {
    const secrets = createMemorySecrets();
    const provider = new GeminiProvider(secrets);

    expect(await provider.hasApiKey()).toBe(false);
    await provider.setApiKey('  test-key-123  ');
    expect(await provider.hasApiKey()).toBe(true);
    expect(await secrets.get(GEMINI_API_KEY_SECRET)).toBe('test-key-123');

    await provider.clearApiKey();
    expect(await provider.hasApiKey()).toBe(false);
  });

  it('throws MISSING_API_KEY when no API key is configured', async () => {
    const provider = new GeminiProvider(createMemorySecrets());
    const { token } = createManualToken();

    await expect(
      provider.generateCommitMessage({
        systemInstruction: 'sys',
        userPrompt: 'diff',
        token,
      }),
    ).rejects.toMatchObject({
      name: 'AiGenerationError',
      code: 'MISSING_API_KEY',
    });
  });

  it('calls @google/genai client with thinkingBudget 0 for gemini-2.5-flash and omits it for pro', async () => {
    const generateContent = vi.fn().mockResolvedValue({ text: 'feat: add login check' });
    const provider = new GeminiProvider(
      createMemorySecrets({ [GEMINI_API_KEY_SECRET]: 'key-ok' }),
      () => 'gemini-2.5-flash',
      () => ({ models: { generateContent } }),
    );
    const { token } = createManualToken();

    const flashResult = await provider.generateCommitMessage({
      systemInstruction: 'sys',
      userPrompt: 'user',
      token,
    });
    expect(flashResult).toEqual({
      message: 'feat: add login check',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
    });
    expect(generateContent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        model: 'gemini-2.5-flash',
        config: expect.objectContaining({
          thinkingConfig: { thinkingBudget: 0 },
          maxOutputTokens: 1024,
        }),
      }),
    );

    await provider.generateCommitMessage({
      systemInstruction: 'sys',
      userPrompt: 'user',
      model: 'gemini-2.5-pro',
      token,
    });
    const proCallArg = generateContent.mock.calls[1]![0] as {
      config?: Record<string, unknown>;
    };
    expect(proCallArg.config?.thinkingConfig).toBeUndefined();
    expect(proCallArg.config?.maxOutputTokens).toBe(2048);
  });

  it('propagates cancellation via AbortSignal', async () => {
    const { token, cancel } = createManualToken();
    const provider = new GeminiProvider(
      createMemorySecrets({ [GEMINI_API_KEY_SECRET]: 'key-ok' }),
      () => 'gemini-2.5-flash',
      () => ({
        models: {
          generateContent: async ({ config }) => {
            expect(config?.abortSignal?.aborted).toBe(false);
            cancel();
            expect(config?.abortSignal?.aborted).toBe(true);
            throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          },
        },
      }),
    );

    await expect(
      provider.generateCommitMessage({
        systemInstruction: 'sys',
        userPrompt: 'user',
        token,
      }),
    ).rejects.toMatchObject({
      name: 'AiGenerationError',
      code: 'CANCELLED',
    });
  });

  it('classifies invalid key, quota, model not found, and network errors accurately', () => {
    expect(
      classifyGeminiError(Object.assign(new Error('API key not valid'), { status: 400 })).code,
    ).toBe('INVALID_API_KEY');
    expect(
      classifyGeminiError(Object.assign(new Error('Unauthorized'), { status: 401 })).code,
    ).toBe('INVALID_API_KEY');
    expect(
      classifyGeminiError(Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 })).code,
    ).toBe('QUOTA_EXCEEDED');
    expect(
      classifyGeminiError(Object.assign(new Error('Model not found'), { status: 404 })).code,
    ).toBe('MODEL_NOT_FOUND');
    expect(classifyGeminiError(new Error('fetch failed: ENOTFOUND generativelanguage')).code).toBe(
      'NETWORK_ERROR',
    );
    expect(classifyGeminiError(new Error('Unexpected backend issue'))).toBeInstanceOf(
      AiGenerationError,
    );
  });
});

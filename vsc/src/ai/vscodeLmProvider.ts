import * as vscode from 'vscode';
import {
  type AiGenerateRequest,
  type AiGenerateResult,
  AiGenerationError,
  type AiProvider,
} from './types';

function pickPreferredChatModel(
  models: vscode.LanguageModelChat[],
): vscode.LanguageModelChat | undefined {
  if (models.length === 0) {
    return undefined;
  }

  const preferredPatterns = [/gemini/i, /flash/i, /gpt-4o-mini/i, /haiku/i, /mini/i];
  for (const pattern of preferredPatterns) {
    const match = models.find(
      (m) => pattern.test(m.family) || pattern.test(m.id) || pattern.test(m.name),
    );
    if (match) {
      return match;
    }
  }

  return models[0];
}

/**
 * Optional fallback AI provider using IDE-provided `vscode.lm.selectChatModels()`
 * when no Gemini API key has been configured by the user.
 */
export class VscodeLmProvider implements AiProvider {
  readonly id = 'vscode-lm' as const;

  async isAvailable(): Promise<boolean> {
    if (typeof vscode.lm?.selectChatModels !== 'function') {
      return false;
    }
    try {
      const models = await vscode.lm.selectChatModels();
      return models.length > 0;
    } catch {
      return false;
    }
  }

  async generateCommitMessage(request: AiGenerateRequest): Promise<AiGenerateResult> {
    if (request.token.isCancellationRequested) {
      throw new AiGenerationError('Commit message generation was cancelled.', {
        code: 'CANCELLED',
        provider: 'vscode-lm',
      });
    }

    if (typeof vscode.lm?.selectChatModels !== 'function') {
      throw new AiGenerationError('IDE Language Model API (vscode.lm) is unavailable.', {
        code: 'MISSING_API_KEY',
        provider: 'vscode-lm',
      });
    }

    const models = await vscode.lm.selectChatModels();
    const model = pickPreferredChatModel(models);
    if (!model) {
      throw new AiGenerationError('No Gemini API Key is set and no IDE chat model is available.', {
        code: 'MISSING_API_KEY',
        provider: 'vscode-lm',
      });
    }

    const combinedPrompt = `${request.systemInstruction}\n\n${request.userPrompt}`;
    const cts = new vscode.CancellationTokenSource();
    const cancelSub = request.token.onCancellationRequested(() => cts.cancel());

    try {
      const response = await model.sendRequest(
        [vscode.LanguageModelChatMessage.User(combinedPrompt)],
        {
          justification: 'Generate an SVN commit message from your pending working copy changes.',
        },
        cts.token,
      );

      let collected = '';
      for await (const chunk of response.text) {
        if (request.token.isCancellationRequested) {
          throw new AiGenerationError('Commit message generation was cancelled.', {
            code: 'CANCELLED',
            provider: 'vscode-lm',
          });
        }
        collected += chunk;
      }

      const trimmed = collected.trim();
      if (!trimmed) {
        throw new AiGenerationError('IDE chat model returned an empty commit message.', {
          code: 'EMPTY_RESPONSE',
          provider: 'vscode-lm',
        });
      }

      return {
        message: trimmed,
        provider: 'vscode-lm',
        model: `${model.vendor}/${model.id}`,
      };
    } catch (error) {
      if (request.token.isCancellationRequested) {
        throw new AiGenerationError('Commit message generation was cancelled.', {
          code: 'CANCELLED',
          provider: 'vscode-lm',
          cause: error,
        });
      }
      if (error instanceof AiGenerationError) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw new AiGenerationError(`IDE chat model failed: ${msg}`, {
        code: 'PROVIDER_ERROR',
        provider: 'vscode-lm',
        cause: error,
      });
    } finally {
      cancelSub.dispose();
      cts.dispose();
    }
  }
}

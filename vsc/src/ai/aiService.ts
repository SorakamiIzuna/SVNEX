import * as fs from 'node:fs/promises';
import * as vscode from 'vscode';
import { type NormalizedSvnEntry, normalizePathKey } from '../scm/repositoryModel';
import type { SvnRepository } from '../scm/svnRepository';
import type { SvnRunner } from '../svn/svnRunner';
import { type LoggerLike, SvnCommandError } from '../svn/types';
import {
  type PreparedDiffContext,
  buildCommitPrompt,
  buildPreparedDiff,
  classifyDiffPath,
  cleanGeneratedCommitMessage,
  selectDiffScope,
  splitUnifiedDiffByFile,
} from './diffPreparer';
import { DEFAULT_GEMINI_MODEL, type GeminiProvider } from './geminiProvider';
import {
  type AiGenerationConfig,
  AiGenerationError,
  type AiProviderKind,
  type CommitFormat,
  type CommitLanguage,
} from './types';
import type { VscodeLmProvider } from './vscodeLmProvider';

const MAX_SINGLE_FILE_BYTES_FOR_DIFF = 512 * 1024;
const DIFF_BATCH_SIZE = 15;
const DIFF_COMMAND_TIMEOUT_MS = 20_000;

export interface CommitGenerationOutcome {
  message: string;
  provider: AiProviderKind;
  model: string;
  prepared: PreparedDiffContext;
}

export function readAiConfiguration(): AiGenerationConfig {
  const cfg = vscode.workspace.getConfiguration('svnex.ai');
  return {
    geminiModel:
      cfg.get<string>('geminiModel', DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL,
    commitLanguage: cfg.get<CommitLanguage>('commitLanguage', 'english'),
    commitFormat: cfg.get<CommitFormat>('commitFormat', 'conventional'),
    customInstructions: cfg.get<string>('customInstructions', ''),
    enableVscodeLmFallback: cfg.get<boolean>('enableVscodeLmFallback', true),
    maxDiffChars: Math.max(2_000, cfg.get<number>('maxDiffChars', 24_000)),
  };
}

/**
 * Coordinates SVN diff preparation, Gemini API / IDE LM fallback invocation,
 * cancellation handling, and per-repository generating state for UI feedback.
 */
export class AiCommitService implements vscode.Disposable {
  private readonly activeCtsByRepo = new Map<string, vscode.CancellationTokenSource>();
  private readonly onDidChangeGeneratingStateEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeGeneratingState = this.onDidChangeGeneratingStateEmitter.event;

  constructor(
    private readonly runner: SvnRunner,
    private readonly geminiProvider: GeminiProvider,
    private readonly vscodeLmProvider: VscodeLmProvider,
    private readonly logger?: LoggerLike,
  ) {}

  isGenerating(wcRoot: string): boolean {
    return this.activeCtsByRepo.has(normalizePathKey(wcRoot));
  }

  hasAnyGenerating(): boolean {
    return this.activeCtsByRepo.size > 0;
  }

  cancelGeneration(wcRoot?: string): boolean {
    if (wcRoot) {
      const cts = this.activeCtsByRepo.get(normalizePathKey(wcRoot));
      if (cts) {
        cts.cancel();
        return true;
      }
      return false;
    }

    let cancelledAny = false;
    for (const cts of this.activeCtsByRepo.values()) {
      cts.cancel();
      cancelledAny = true;
    }
    return cancelledAny;
  }

  private async syncGeneratingContext(): Promise<void> {
    this.onDidChangeGeneratingStateEmitter.fire();
    await vscode.commands.executeCommand(
      'setContext',
      'svnex.generatingCommit',
      this.activeCtsByRepo.size > 0,
    );
  }

  async prepareRepositoryDiff(
    repo: SvnRepository,
    token: vscode.CancellationToken,
    maxDiffChars: number,
  ): Promise<PreparedDiffContext> {
    const grouped = repo.getGroupedSnapshot();
    const selection = selectDiffScope(grouped);

    if (selection.scope === 'empty' || selection.entries.length === 0) {
      throw new AiGenerationError('No pending SVN changes found to generate a commit message.', {
        code: 'NO_CHANGES',
        provider: 'system',
      });
    }

    const diffableCandidates: NormalizedSvnEntry[] = [];
    const skippedLargePaths = new Set<string>();

    for (const entry of selection.entries) {
      if (token.isCancellationRequested) {
        throw new AiGenerationError('Commit message generation was cancelled.', {
          code: 'CANCELLED',
          provider: 'system',
        });
      }

      if (classifyDiffPath(entry.relativePath) !== 'diffable') {
        continue;
      }
      if (
        entry.itemStatus === 'deleted' ||
        entry.itemStatus === 'missing' ||
        entry.itemStatus === 'unversioned' ||
        entry.itemStatus === 'conflicted'
      ) {
        continue;
      }

      try {
        const stat = await fs.stat(entry.fsPath);
        if (stat.isFile() && stat.size > MAX_SINGLE_FILE_BYTES_FOR_DIFF) {
          skippedLargePaths.add(entry.key);
          continue;
        }
      } catch {
        // Ignore stat failures (e.g., directory prop changes or virtual entries) and let svn diff inspect.
      }

      diffableCandidates.push(entry);
    }

    const rawDiffChunks: string[] = [];
    let collectedRawChars = 0;
    const rawDiffCutoff = Math.floor(maxDiffChars * 1.5);

    for (let i = 0; i < diffableCandidates.length; i += DIFF_BATCH_SIZE) {
      if (token.isCancellationRequested) {
        throw new AiGenerationError('Commit message generation was cancelled.', {
          code: 'CANCELLED',
          provider: 'system',
        });
      }

      if (collectedRawChars >= rawDiffCutoff) {
        break;
      }

      const batch = diffableCandidates.slice(i, i + DIFF_BATCH_SIZE);
      const batchTargets = batch.map((e) => e.fsPath);

      try {
        const diffRes = await this.runner.runWithTargets(
          ['diff', '--no-diff-deleted'],
          batchTargets,
          {
            cwd: repo.wcRoot,
            mode: 'read',
            token,
            timeoutMs: DIFF_COMMAND_TIMEOUT_MS,
            allowAuthPrompt: false,
          },
        );
        if (diffRes.stdout) {
          rawDiffChunks.push(diffRes.stdout);
          collectedRawChars += diffRes.stdout.length;
        }
      } catch (error) {
        if (error instanceof SvnCommandError && error.code === 'CANCELLED') {
          throw new AiGenerationError('Commit message generation was cancelled.', {
            code: 'CANCELLED',
            provider: 'system',
            cause: error,
          });
        }
        // Best-effort fallback: if a batch fails unexpectedly, continue with remaining context.
        const msg = error instanceof Error ? error.message : String(error);
        this.logger?.appendLine(`[ai] Diff batch warning: ${msg}`);
      }
    }

    const parsedDiffs = splitUnifiedDiffByFile(rawDiffChunks.join('\n'), repo.wcRoot);
    return buildPreparedDiff({
      scope: selection.scope,
      entries: selection.entries,
      otherSummary: selection.otherSummary,
      parsedDiffs,
      skippedLargePaths,
      maxDiffChars,
    });
  }

  async generateForRepository(
    repo: SvnRepository,
    externalToken?: vscode.CancellationToken,
  ): Promise<CommitGenerationOutcome> {
    const key = normalizePathKey(repo.wcRoot);
    const existing = this.activeCtsByRepo.get(key);
    if (existing) {
      existing.cancel();
    }

    const cts = new vscode.CancellationTokenSource();
    const externalSub = externalToken?.onCancellationRequested(() => cts.cancel());
    this.activeCtsByRepo.set(key, cts);
    await this.syncGeneratingContext();

    const startTime = Date.now();

    try {
      const config = readAiConfiguration();
      const hasGeminiKey = await this.geminiProvider.hasApiKey();
      let useFallbackLm = false;

      if (!hasGeminiKey) {
        if (config.enableVscodeLmFallback && (await this.vscodeLmProvider.isAvailable())) {
          useFallbackLm = true;
        } else {
          throw new AiGenerationError(
            'Gemini API Key is not configured (and no IDE language model is available). Set your Gemini API Key to generate commit messages.',
            { code: 'MISSING_API_KEY', provider: 'gemini' },
          );
        }
      }

      const prepared = await this.prepareRepositoryDiff(repo, cts.token, config.maxDiffChars);
      const { systemInstruction, userPrompt } = buildCommitPrompt(
        prepared,
        config,
        repo.getBranchLabel(),
      );

      const rawResult = useFallbackLm
        ? await this.vscodeLmProvider.generateCommitMessage({
            systemInstruction,
            userPrompt,
            token: cts.token,
          })
        : await this.geminiProvider.generateCommitMessage({
            systemInstruction,
            userPrompt,
            model: config.geminiModel,
            token: cts.token,
          });

      const cleaned = cleanGeneratedCommitMessage(rawResult.message);
      if (!cleaned) {
        throw new AiGenerationError('AI returned an empty commit message.', {
          code: 'EMPTY_RESPONSE',
          provider: rawResult.provider,
        });
      }

      const elapsed = Date.now() - startTime;
      const { stats } = prepared;
      this.logger?.appendLine(
        `[ai] Generated via ${rawResult.provider} (${rawResult.model}) in ${elapsed}ms | scope=${stats.scope}, files=${stats.totalFiles}, diffed=${stats.diffedFiles}, skipped(bin=${stats.skippedBinary}, lock=${stats.skippedLockfile}, min/build=${stats.skippedBuildOrMinified}, large=${stats.skippedLarge}), chars=${stats.totalDiffChars}`,
      );

      return {
        message: cleaned,
        provider: rawResult.provider,
        model: rawResult.model,
        prepared,
      };
    } finally {
      externalSub?.dispose();
      if (this.activeCtsByRepo.get(key) === cts) {
        this.activeCtsByRepo.delete(key);
        await this.syncGeneratingContext();
      }
      cts.dispose();
    }
  }

  dispose(): void {
    for (const cts of this.activeCtsByRepo.values()) {
      cts.cancel();
      cts.dispose();
    }
    this.activeCtsByRepo.clear();
    this.onDidChangeGeneratingStateEmitter.dispose();
  }
}

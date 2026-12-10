import type * as vscode from 'vscode';
import { normalizePathKey } from '../scm/repositoryModel';

const DEFAULT_MAX_HISTORY = 20;
const HISTORY_STATE_KEY_PREFIX = 'svnex.commitHistory:';

/**
 * Pure bounded MRU commit message history list with deduplication.
 */
export class CommitMessageHistory {
  private items: string[];

  constructor(
    initialItems: string[] = [],
    private readonly maxItems = DEFAULT_MAX_HISTORY,
  ) {
    this.items = [];
    for (let i = initialItems.length - 1; i >= 0; i--) {
      this.add(initialItems[i] ?? '');
    }
  }

  add(rawMessage: string): boolean {
    const trimmed = rawMessage.trim();
    if (!trimmed) {
      return false;
    }

    const next = [trimmed, ...this.items.filter((item) => item !== trimmed)];
    this.items = next.slice(0, this.maxItems);
    return true;
  }

  getAll(): string[] {
    return [...this.items];
  }

  clear(): void {
    this.items = [];
  }
}

/**
 * Persists recent commit messages per working copy inside VS Code `workspaceState`.
 */
export class CommitHistoryStore {
  constructor(private readonly workspaceState: vscode.Memento) {}

  private keyFor(wcRoot: string): string {
    return `${HISTORY_STATE_KEY_PREFIX}${normalizePathKey(wcRoot)}`;
  }

  getMessages(wcRoot: string): string[] {
    return this.workspaceState.get<string[]>(this.keyFor(wcRoot), []);
  }

  async recordMessage(wcRoot: string, message: string): Promise<void> {
    const history = new CommitMessageHistory(this.getMessages(wcRoot));
    if (!history.add(message)) {
      return;
    }
    await this.workspaceState.update(this.keyFor(wcRoot), history.getAll());
  }

  async clearMessages(wcRoot: string): Promise<void> {
    await this.workspaceState.update(this.keyFor(wcRoot), []);
  }
}

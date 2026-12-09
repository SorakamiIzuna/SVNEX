import * as vscode from 'vscode';
import type { SecretStoreLike } from '../ai/geminiProvider';
import { normalizePathKey } from '../scm/repositoryModel';
import type { LoggerLike, SvnAuthChallenge, SvnCredentials } from './types';

const SECRET_KEY_PREFIX = 'svnex.svnAuthSecret:';
const LAST_USER_PREFIX = 'svnex.svnAuthLastUser:';
const KNOWN_SECRET_KEYS = 'svnex.svnAuthKnownKeys';

interface StoredSvnCredential {
  username: string;
  password: string;
}

/**
 * Handles SVN `--non-interactive` authentication challenges by checking cached secrets first,
 * deduplicating concurrent login prompts, and securely persisting credentials via VS Code
 * `SecretStorage`.
 */
export class SvnAuthManager {
  private readonly inFlight = new Map<string, Promise<SvnCredentials | null>>();

  constructor(
    private readonly secrets: SecretStoreLike,
    private readonly workspaceState: vscode.Memento,
    private readonly logger?: LoggerLike,
  ) {}

  private scopeId(cwd: string, realm?: string): string {
    return realm?.trim() || normalizePathKey(cwd);
  }

  private secretKey(scopeId: string): string {
    return `${SECRET_KEY_PREFIX}${scopeId}`;
  }

  private lastUserKey(scopeId: string): string {
    return `${LAST_USER_PREFIX}${scopeId}`;
  }

  private async rememberSecretKey(key: string): Promise<void> {
    const existing = this.workspaceState.get<string[]>(KNOWN_SECRET_KEYS, []);
    if (!existing.includes(key)) {
      await this.workspaceState.update(KNOWN_SECRET_KEYS, [...existing, key]);
    }
  }

  async getStoredCredentials(cwd: string, realm?: string): Promise<SvnCredentials | null> {
    const scope = this.scopeId(cwd, realm);
    const raw = await this.secrets.get(this.secretKey(scope));
    if (!raw) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoredSvnCredential>;
      if (typeof parsed.username === 'string' && typeof parsed.password === 'string') {
        return {
          username: parsed.username,
          password: parsed.password,
          saveCredentials: true,
        };
      }
    } catch {
      // Corrupt entry; ignore and fall back to prompting.
    }
    return null;
  }

  async storeCredentials(cwd: string, creds: SvnCredentials, realm?: string): Promise<void> {
    const scope = this.scopeId(cwd, realm);
    await this.workspaceState.update(this.lastUserKey(scope), creds.username);
    if (creds.saveCredentials === false) {
      return;
    }
    const key = this.secretKey(scope);
    await this.secrets.store(
      key,
      JSON.stringify({ username: creds.username, password: creds.password }),
    );
    await this.rememberSecretKey(key);
  }

  async deleteStoredCredentials(cwd: string, realm?: string): Promise<void> {
    const scope = this.scopeId(cwd, realm);
    const key = this.secretKey(scope);
    await this.secrets.delete(key);
    const known = this.workspaceState.get<string[]>(KNOWN_SECRET_KEYS, []);
    if (known.includes(key)) {
      await this.workspaceState.update(
        KNOWN_SECRET_KEYS,
        known.filter((item) => item !== key),
      );
    }
  }

  async clearAllStoredCredentials(): Promise<number> {
    const known = this.workspaceState.get<string[]>(KNOWN_SECRET_KEYS, []);
    for (const key of known) {
      await this.secrets.delete(key);
    }
    await this.workspaceState.update(KNOWN_SECRET_KEYS, []);
    return known.length;
  }

  async handleAuthChallenge(challenge: SvnAuthChallenge): Promise<SvnCredentials | null> {
    const scope = this.scopeId(challenge.cwd, challenge.realm);

    // Attempt 0: try previously saved credentials in SecretStorage before bothering the user.
    if (challenge.attempt === 0) {
      const stored = await this.getStoredCredentials(challenge.cwd, challenge.realm);
      if (stored) {
        this.logger?.appendLine(`[auth] Retrying with saved credentials for ${scope}`);
        return stored;
      }
    } else {
      // Cached credentials failed; purge them before asking the user again.
      await this.deleteStoredCredentials(challenge.cwd, challenge.realm);
    }

    const existingPrompt = this.inFlight.get(scope);
    if (existingPrompt) {
      return existingPrompt;
    }

    const promptPromise = this.promptUserForCredentials(
      challenge.cwd,
      challenge.realm,
      challenge.attempt > 0,
    ).finally(() => {
      if (this.inFlight.get(scope) === promptPromise) {
        this.inFlight.delete(scope);
      }
    });

    this.inFlight.set(scope, promptPromise);
    return promptPromise;
  }

  async promptUserForCredentials(
    cwd: string,
    realm?: string,
    afterFailure = false,
  ): Promise<SvnCredentials | null> {
    const scope = this.scopeId(cwd, realm);
    const lastUsername = this.workspaceState.get<string>(this.lastUserKey(scope), '');
    const title = realm ? `SVN Sign In — ${realm}` : 'SVN Authentication Required';

    const username = await vscode.window.showInputBox({
      title,
      prompt: afterFailure
        ? 'Authentication failed. Enter your SVN username:'
        : 'Enter your SVN username:',
      value: lastUsername,
      ignoreFocusOut: true,
      validateInput: (val) => (val.trim() ? null : 'Username is required'),
    });

    if (username === undefined || !username.trim()) {
      return null;
    }

    const cleanUsername = username.trim();
    const password = await vscode.window.showInputBox({
      title,
      prompt: `Enter SVN password for "${cleanUsername}" (stored securely in SecretStorage)`,
      password: true,
      ignoreFocusOut: true,
    });

    if (password === undefined) {
      return null;
    }

    const creds: SvnCredentials = {
      username: cleanUsername,
      password,
      saveCredentials: true,
    };
    await this.storeCredentials(cwd, creds, realm);
    return creds;
  }
}

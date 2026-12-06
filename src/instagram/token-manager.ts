import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import type { Logger } from '../utils/logger.ts';
import { errorMessage } from '../utils/errors.ts';
import type { InstagramPublishConfig } from './types.ts';
import { refreshAccessToken } from './graph-api.ts';

/**
 * Long-lived Instagram tokens expire 60 days after issue, and nothing renews
 * them on its own. Refreshing mints a *new* token, which can't live in an
 * immutable .env, so the current one is persisted with its expiry and
 * reloaded on boot.
 */

export interface StoredToken {
  accessToken: string;
  /** Epoch ms, or null when the token came straight from .env unrefreshed. */
  expiresAt: number | null;
  refreshedAt: number | null;
  /**
   * sha256 of the .env seed, not the seed itself — the file on disk should only ever hold
   * a live token. A changed .env value means the operator replaced it deliberately.
   */
  seedHash: string;
}

/** Files written by earlier builds kept the seed token itself instead of its hash. */
interface StoredTokenFile extends Omit<StoredToken, 'seedHash'> {
  seedHash?: string;
  seededFrom?: string;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface TokenManagerOptions {
  filePath: string;
  envToken: string;
  accountId: string;
  apiBase?: string;
  /** Refresh once less than this remains before expiry. */
  refreshWhenRemainingMs: number;
  /**
   * Raise the alarm when a refresh fails with less than this left. Meta's own rejections
   * of a young token fall well outside it, so only a refresh that keeps failing gets through.
   */
  alertWhenRemainingMs: number;
  checkIntervalMs: number;
  /**
   * Told, once per run of failures, that the token is about to die with no working
   * refresh — the operator has to mint a new one by hand before it does.
   */
  alert?: (text: string) => void;
}

const DAY_MS = 86_400_000;

export const DEFAULT_TOKEN_OPTIONS = {
  refreshWhenRemainingMs: 14 * DAY_MS,
  alertWhenRemainingMs: 7 * DAY_MS,
  checkIntervalMs: 12 * 60 * 60_000,
};

export class TokenManager {
  private token: StoredToken;
  private timer: NodeJS.Timeout | null = null;
  // Edge-triggered: one alert per run of failed refreshes, cleared by the next success.
  private alerted = false;
  private readonly options: TokenManagerOptions;
  private readonly logger: Logger;

  constructor(options: TokenManagerOptions, logger: Logger) {
    this.options = options;
    this.logger = logger;
    this.token = {
      accessToken: options.envToken,
      expiresAt: null,
      refreshedAt: null,
      seedHash: hashToken(options.envToken),
    };
  }

  /** Config snapshot for a single publish; always carries the live token. */
  config(): InstagramPublishConfig {
    return {
      accountId: this.options.accountId,
      accessToken: this.token.accessToken,
      ...(this.options.apiBase ? { apiBase: this.options.apiBase } : {}),
    };
  }

  get state(): Readonly<StoredToken> {
    return this.token;
  }

  async load(): Promise<void> {
    let stored: StoredTokenFile | null = null;

    try {
      stored = JSON.parse(await readFile(this.options.filePath, 'utf8')) as StoredTokenFile;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        this.logger.warn('Token file unreadable, falling back to the .env token', {
          path: this.options.filePath,
          error: errorMessage(error),
        });
      }
    }

    if (!stored?.accessToken) {
      this.logger.info('No stored Instagram token; seeding from .env');
      return;
    }

    const envHash = hashToken(this.options.envToken);
    const migratingLegacyFile =
      stored.seedHash === undefined && stored.seededFrom === this.options.envToken;

    if (stored.seedHash !== envHash && !migratingLegacyFile) {
      this.logger.info(
        'INSTAGRAM_ACCESS_TOKEN changed in .env; discarding the stored refresh chain'
      );
      this.token = {
        accessToken: this.options.envToken,
        expiresAt: null,
        refreshedAt: null,
        seedHash: envHash,
      };
      return;
    }

    this.token = {
      accessToken: stored.accessToken,
      expiresAt: stored.expiresAt,
      refreshedAt: stored.refreshedAt,
      seedHash: envHash,
    };
    this.logger.info('Loaded stored Instagram token', {
      expiresInDays: stored.expiresAt
        ? Math.round((stored.expiresAt - Date.now()) / DAY_MS)
        : 'unknown',
    });

    // Rewrite immediately so the plaintext seed from earlier builds never reaches disk again.
    if (migratingLegacyFile) await this.persist();
  }

  /**
   * Refreshes when expiry is near, or when it is unknown because the token
   * came from .env and has never been refreshed. Returns true if it did.
   */
  async refreshIfNeeded(now: number = Date.now()): Promise<boolean> {
    const { expiresAt } = this.token;

    if (expiresAt !== null && expiresAt - now > this.options.refreshWhenRemainingMs) {
      return false;
    }

    if (expiresAt !== null && expiresAt <= now) {
      this.logger.error(
        'Instagram token has already expired; a refresh may be rejected and the ' +
          'token will need re-issuing by hand.'
      );
    }

    try {
      const { accessToken, expiresInSeconds } = await refreshAccessToken(
        this.config(),
        this.logger
      );

      this.token = {
        accessToken,
        expiresAt: expiresInSeconds > 0 ? now + expiresInSeconds * 1000 : null,
        refreshedAt: now,
        seedHash: this.token.seedHash,
      };

      await this.persist();
      this.alerted = false;
      return true;
    } catch (error) {
      // Meta refuses to refresh a token younger than 24 hours — expected right after issuing one.
      this.logger.warn('Instagram token refresh did not succeed; will retry', {
        error: errorMessage(error),
      });
      this.alertIfExpiring(now, errorMessage(error));
      return false;
    }
  }

  private alertIfExpiring(now: number, reason: string): void {
    const { expiresAt } = this.token;
    if (expiresAt === null || expiresAt - now > this.options.alertWhenRemainingMs) return;
    if (this.alerted || !this.options.alert) return;

    this.alerted = true;
    const remaining = expiresAt - now;
    const when =
      remaining <= 0
        ? 'has expired'
        : `expires in ${Math.max(1, Math.round(remaining / DAY_MS))} day(s)`;
    this.options.alert(
      `⚠️ share-stories: the Instagram token ${when} and refreshing it keeps failing. ` +
        'Issue a new long-lived token and put it in INSTAGRAM_ACCESS_TOKEN before then.\n\n' +
        `Last error: ${reason}`
    );
  }

  start(): void {
    if (this.timer) return;

    this.timer = setInterval(() => {
      void this.refreshIfNeeded();
    }, this.options.checkIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async persist(): Promise<void> {
    const path = this.options.filePath;

    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });

      // Write-then-rename so a crash mid-write cannot leave a truncated token file, which
      // would lock the bridge out. The mode only applies when a file is created, so a stale or
      // planted `.tmp` (looser mode, or a symlink) is removed first and the new one opened
      // with 'wx' (O_EXCL), which will not follow or reuse anything that appears in between.
      const tempPath = `${path}.tmp`;
      await rm(tempPath, { force: true });
      await writeFile(tempPath, JSON.stringify(this.token, null, 2), { mode: 0o600, flag: 'wx' });
      await rename(tempPath, path);

      this.logger.info('Stored refreshed Instagram token', {
        path,
        expiresInDays: this.token.expiresAt
          ? Math.round((this.token.expiresAt - Date.now()) / DAY_MS)
          : 'unknown',
      });
    } catch (error) {
      // The in-memory token is still good; losing the file only costs the refresh chain on restart.
      this.logger.error('Could not persist the refreshed Instagram token', {
        path,
        error: errorMessage(error),
      });
    }
  }
}

import { parseScopes, type StoryScope } from './telegram/scope.ts';
import { resolveSession, type SessionSource } from './telegram/session.ts';
import { loadDotEnv } from './utils/env.ts';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

loadDotEnv();

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}. Check your .env file.`);
  }
  return value;
}

function optionalEnv(key: string, fallback: string = ''): string {
  return process.env[key] ?? fallback;
}

/**
 * parseInt happily turns "12abc" into 12 and accepts any negative number, so a typo in .env
 * silently became a different, still-plausible setting instead of a startup error. The whole
 * string must be a plain integer, and it must clear the setting's own floor (a poll interval or
 * TTL of 0 would spin a timer forever; a negative reserve or port makes no sense at all).
 */
export function parseIntEnv(
  key: string,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER
): number {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') return fallback;

  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`${key} must be a whole number, got: ${raw}`);
  }

  const parsed = Number(trimmed);
  if (parsed < min || parsed > max) {
    const bound = max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `between ${min} and ${max}`;
    throw new Error(`${key} must be ${bound}, got: ${raw}`);
  }

  return parsed;
}

/**
 * setInterval/setTimeout take milliseconds as a 32-bit int; anything larger overflows and fires
 * after ~1 ms, turning a "very long" setting into a busy loop. Seconds settings that become
 * timer delays are capped so that seconds * 1000 always fits.
 */
export const MAX_TIMER_SECONDS = Math.floor((2 ** 31 - 1) / 1000);

/**
 * Only true/false (any case). Anything else stops startup: a typo must neither publish a
 * protected story nor leave the setting off without a word.
 */
export function parseBoolEnv(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') return fallback;

  const value = raw.trim().toLowerCase();
  if (value !== 'true' && value !== 'false') {
    throw new Error(`${key} must be true or false, got: ${raw}`);
  }
  return value === 'true';
}

const LOG_LEVELS = ['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly'] as const;

/** Winston silently accepts any string and simply never logs at an unknown level. */
export function validateLogLevel(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return 'info';
  const level = raw.trim();
  if (!(LOG_LEVELS as readonly string[]).includes(level)) {
    throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got: ${raw}`);
  }
  return level;
}

function parseListEnv(key: string): string[] {
  const raw = optionalEnv(key);
  return raw
    ? raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
}

export interface TelegramConfig {
  apiId: number;
  apiHash: string;
  phoneNumber: string;
  sessionString: string;
  /** Where sessionString came from; the file is preferred, the variable only seeds it. */
  sessionSource: SessionSource;
  /** Absolute path. `pnpm run login` writes here; the bridge reads it back. */
  sessionFile: string;
  monitoredPeers: string[];
  /**
   * Which audiences may be republished. Instagram has no way to narrow who sees a post,
   * so anything but 'public' widens the audience the author chose.
   */
  allowedScopes: StoryScope[];
  /** Carry the account's own stories even when they disable forwarding. Never anyone else's. */
  ownProtectedStories: boolean;
}

export interface InstagramConfig {
  accountId: string;
  accessToken: string;
  /** Publishes held back from the 100/24h quota, e.g. for posting by hand. */
  quotaReserve: number;
  quotaRefreshSeconds: number;
}

export interface MediaServerSettings {
  port: number;
  host: string;
  publicBaseUrl: string;
  ttlSeconds: number;
}

export interface AppConfig {
  telegram: TelegramConfig;
  instagram: InstagramConfig;
  mediaServer: MediaServerSettings;
  pollIntervalSeconds: number;
  /** Consecutive publish failures before the account is messaged in Saved Messages; 0 disables. */
  alertAfterFailures: number;
  databasePath: string;
  instagramTokenFile: string;
  logLevel: string;
}

// Loopback, RFC 1918, link-local (169.254/16), carrier-grade NAT (100.64/10), and their IPv6
// equivalents (::1, fc00::/7, fe80::/10) — none of these resolve for Meta.
const UNREACHABLE_HOST = new RegExp(
  '^(' +
    [
      'localhost',
      '127\\.',
      '0\\.0\\.0\\.0',
      '10\\.',
      '192\\.168\\.',
      '172\\.(1[6-9]|2\\d|3[01])\\.',
      '169\\.254\\.',
      '100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.',
      '\\[?(::1|f[cd][0-9a-f]{2}:|fe80:)',
    ].join('|') +
    ')',
  'i'
);

/**
 * Meta fetches story media from PUBLIC_BASE_URL over the open internet. A loopback or
 * private address means every publish fails with an opaque container ERROR, so fail loudly here.
 */
export function validatePublicBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`PUBLIC_BASE_URL is not a valid URL: ${raw}`);
  }

  if (UNREACHABLE_HOST.test(url.hostname) || UNREACHABLE_HOST.test(url.host)) {
    throw new Error(
      `PUBLIC_BASE_URL points at ${url.hostname}, which Instagram cannot reach. ` +
        'It must be a public address or hostname, typically a reverse proxy in front of this process.'
    );
  }

  return url.origin;
}

function requireApiId(): number {
  const raw = requireEnv('TELEGRAM_API_ID');
  const apiId = Number(raw);
  if (!Number.isInteger(apiId) || apiId <= 0) {
    throw new Error(`TELEGRAM_API_ID must be a positive integer, got: ${raw}`);
  }
  return apiId;
}

export function loadConfig(): AppConfig {
  const publicBaseUrl = validatePublicBaseUrl(requireEnv('PUBLIC_BASE_URL'));
  const sessionFile = resolve(
    projectRoot,
    optionalEnv('TELEGRAM_SESSION_FILE', './data/telegram-session.txt')
  );
  const session = resolveSession(sessionFile, process.env.TELEGRAM_SESSION_STRING);

  return {
    telegram: {
      apiId: requireApiId(),
      apiHash: requireEnv('TELEGRAM_API_HASH'),
      phoneNumber: requireEnv('TELEGRAM_PHONE_NUMBER'),
      sessionString: session.session,
      sessionSource: session.source,
      sessionFile,
      monitoredPeers: parseListEnv('TELEGRAM_MONITORED_PEERS'),
      allowedScopes: parseScopes(process.env.TELEGRAM_STORY_SCOPES),
      ownProtectedStories: parseBoolEnv('TELEGRAM_OWN_PROTECTED_STORIES', false),
    },
    instagram: {
      accountId: requireEnv('INSTAGRAM_ACCOUNT_ID'),
      accessToken: requireEnv('INSTAGRAM_ACCESS_TOKEN'),
      quotaReserve: parseIntEnv('INSTAGRAM_QUOTA_RESERVE', 0, 0),
      quotaRefreshSeconds: parseIntEnv(
        'INSTAGRAM_QUOTA_REFRESH_SECONDS',
        600,
        1,
        MAX_TIMER_SECONDS
      ),
    },
    mediaServer: {
      port: parseIntEnv('MEDIA_SERVER_PORT', 8080, 1, 65_535),
      // Loopback by default: expose it through a TLS-terminating proxy.
      host: optionalEnv('MEDIA_SERVER_HOST', '127.0.0.1'),
      publicBaseUrl,
      ttlSeconds: parseIntEnv('MEDIA_URL_TTL_SECONDS', 600, 1, MAX_TIMER_SECONDS),
    },
    pollIntervalSeconds: parseIntEnv('POLL_INTERVAL_SECONDS', 120, 1, MAX_TIMER_SECONDS),
    alertAfterFailures: parseIntEnv('ALERT_AFTER_FAILURES', 3, 0),
    // Resolved here, like sessionFile above, so every path in AppConfig is absolute and
    // independent of whatever directory the process happens to be started from.
    databasePath: resolve(projectRoot, optionalEnv('DATABASE_PATH', './data/state.db')),
    instagramTokenFile: resolve(
      projectRoot,
      optionalEnv('INSTAGRAM_TOKEN_FILE', './data/instagram-token.json')
    ),
    logLevel: validateLogLevel(process.env.LOG_LEVEL),
  };
}

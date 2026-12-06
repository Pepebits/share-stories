import axios, { AxiosError } from 'axios';
import type { Logger } from '../utils/logger.ts';
import { errorMessage } from '../utils/errors.ts';
import type { StoryMedia } from '../telegram/types.ts';
import type { InstagramPublishConfig, PublishTiming } from './types.ts';
import { MediaServer } from '../http/media-server.ts';
import { withRetry } from '../utils/retry.ts';
import { rejectionReason } from './limits.ts';

/**
 * Official Instagram Content Publishing — "Instagram API with Instagram Login".
 * Publishing a story is a three-step handshake: create a container (POST
 * /media), poll it until FINISHED (GET /<id>), then publish it (POST
 * /media_publish). Meta downloads the media itself, so step 1 needs a
 * publicly reachable URL — see MediaServer for how it is produced.
 */

// Verified against the live API: v26 behaves identically to v25 for these endpoints.
const API_VERSION = 'v26.0';
const DEFAULT_API_BASE = `https://graph.instagram.com/${API_VERSION}`;
const REFRESH_URL = 'https://graph.instagram.com/refresh_access_token';

// Meta recommends polling once per minute for at most five minutes; photos usually finish
// within seconds, so start tighter and back off to that.
export const DEFAULT_TIMING: PublishTiming = {
  pollDelaysMs: [2_000, 5_000, 10_000, 20_000, 30_000],
  pollTimeoutMs: 5 * 60_000,
  maxRetries: 2,
  retryBaseDelayMs: 3_000,
  retryMaxDelayMs: 15_000,
};

type ContainerStatus = 'EXPIRED' | 'ERROR' | 'FINISHED' | 'IN_PROGRESS' | 'PUBLISHED';

/** Marker for failures that will not resolve on their own. */
export class PermanentError extends Error {
  readonly permanent = true;
}

/**
 * Marker for a publish cut short by `stop()`'s AbortSignal before media_publish was sent.
 * Not a PermanentError: media_publish was never sent, so the story costs nothing and
 * should be retried on the very next cycle, not written off or backed off.
 */
export class PublishAbortedError extends Error {
  readonly aborted = true;
}

// Neither kind of failure benefits from a retry: a PermanentError will fail identically again,
// and retrying an aborted request would defeat the point of aborting it.
const retryUnlessPermanent = (error: Error): boolean =>
  !(error instanceof PermanentError) && !(error instanceof PublishAbortedError);

const baseUrl = (config: InstagramPublishConfig): string =>
  (config.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '');

const authHeaders = (config: InstagramPublishConfig) => ({
  Authorization: `Bearer ${config.accessToken}`,
});

export function isPublishConfigured(config: InstagramPublishConfig): boolean {
  return Boolean(config.accountId && config.accessToken);
}

/** Unwraps Meta's error envelope, which axios buries under response.data. */
function describeError(error: unknown): string {
  if (error instanceof AxiosError) {
    const metaError = error.response?.data?.error;
    if (metaError) {
      const parts = [metaError.message ?? 'unknown Graph API error'];
      if (metaError.code !== undefined) parts.push(`code=${metaError.code}`);
      if (metaError.error_subcode !== undefined) parts.push(`subcode=${metaError.error_subcode}`);
      if (metaError.fbtrace_id) parts.push(`fbtrace_id=${metaError.fbtrace_id}`);
      return parts.join(' ');
    }

    // A 5xx from Meta often arrives without that envelope, so carry whatever body came back.
    const body = error.response?.data;
    if (error.response && body) {
      const rendered = typeof body === 'string' ? body : JSON.stringify(body);
      if (rendered && rendered !== '{}') {
        return `${error.message} — ${rendered.slice(0, 300)}`;
      }
    }
    return error.message;
  }
  return errorMessage(error);
}

// Meta reports rate limiting and other transient conditions as an ordinary 400 or 403 rather
// than 429 or a 5xx: application request limit, API too many calls, temporary block/OAuth
// issue, and pending/reduced-capacity codes. Retrying these behaves the same as a 5xx.
const TRANSIENT_ERROR_CODES = new Set([1, 2, 4, 17, 32, 341, 613]);

/**
 * An access token or permission problem will fail identically on every retry,
 * so retrying only delays the log line that explains what to fix.
 */
function isPermanent(error: unknown): boolean {
  if (!(error instanceof AxiosError)) return false;
  const status = error.response?.status;
  if (status === undefined || status < 400 || status >= 500 || status === 429) return false;

  const metaError = error.response?.data?.error;
  if (metaError?.is_transient === true) return false;
  if (typeof metaError?.code === 'number' && TRANSIENT_ERROR_CODES.has(metaError.code)) {
    return false;
  }

  return true;
}

/** True for the error axios throws when a request is cut off by its `signal` option. */
function isAborted(error: unknown): boolean {
  return axios.isCancel(error);
}

function asPermanentIfHopeless(error: unknown): never {
  if (isPermanent(error)) throw new PermanentError(describeError(error));
  // withRetry logs whatever message it is given, so it must be the described one, not
  // axios's bare status line.
  throw error instanceof AxiosError ? new Error(describeError(error)) : error;
}

/** The withRetry options createContainer and publishContainer both derive from `timing`. */
function retryOptionsFor(operation: string, timing: PublishTiming, logger: Logger) {
  return {
    maxRetries: timing.maxRetries,
    baseDelayMs: timing.retryBaseDelayMs,
    maxDelayMs: timing.retryMaxDelayMs,
    logger,
    operation,
    shouldRetry: retryUnlessPermanent,
  };
}

async function createContainer(
  mediaUrl: string,
  media: StoryMedia,
  config: InstagramPublishConfig,
  timing: PublishTiming,
  logger: Logger,
  signal?: AbortSignal
): Promise<string> {
  const payload: Record<string, string> = { media_type: 'STORIES' };

  if (media.mediaType === 'photo') {
    payload.image_url = mediaUrl;
  } else {
    payload.video_url = mediaUrl;
  }

  // Stories ignore the caption field — the text is only rendered on feed posts.
  if (media.caption) {
    logger.debug('Dropping caption: Instagram stories do not render one', {
      storyId: media.id,
    });
  }

  const response = await withRetry(
    async () => {
      try {
        return await axios.post(`${baseUrl(config)}/${config.accountId}/media`, payload, {
          headers: authHeaders(config),
          timeout: 30_000,
          signal,
        });
      } catch (error) {
        if (isAborted(error)) {
          throw new PublishAbortedError('Publish aborted before the container was created');
        }
        asPermanentIfHopeless(error);
      }
    },
    retryOptionsFor('instagram-create-container', timing, logger)
  );

  const containerId = response?.data?.id;
  if (!containerId) {
    throw new Error('Graph API returned no container id');
  }

  logger.debug('Story container created', { containerId, storyId: media.id });
  return String(containerId);
}

/** The status poll shared by waitForContainer and the lost-response check in publishContainer. */
async function readContainerStatus(
  containerId: string,
  config: InstagramPublishConfig,
  signal?: AbortSignal
): Promise<{ status?: ContainerStatus; detail?: string }> {
  const response = await axios.get(`${baseUrl(config)}/${containerId}`, {
    params: { fields: 'status_code,status' },
    headers: authHeaders(config),
    timeout: 15_000,
    signal,
  });
  // `status` carries Meta's own sentence about what went wrong; status_code alone only
  // ever says ERROR.
  return { status: response.data?.status_code, detail: response.data?.status };
}

/** The poll sleep between container checks, cut short the moment `signal` aborts. */
async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new PublishAbortedError('Publish aborted while waiting to poll the container');
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new PublishAbortedError('Publish aborted while waiting to poll the container'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForContainer(
  containerId: string,
  config: InstagramPublishConfig,
  timing: PublishTiming,
  logger: Logger,
  signal?: AbortSignal
): Promise<void> {
  const deadline = Date.now() + timing.pollTimeoutMs;

  for (let attempt = 0; Date.now() < deadline; attempt++) {
    const delay = timing.pollDelaysMs[Math.min(attempt, timing.pollDelaysMs.length - 1)] ?? 0;
    await abortableDelay(delay, signal);

    let status: ContainerStatus | undefined;
    let detail: string | undefined;
    try {
      ({ status, detail } = await readContainerStatus(containerId, config, signal));
    } catch (error) {
      if (isAborted(error)) {
        throw new PublishAbortedError('Publish aborted while checking the container status');
      }
      if (isPermanent(error)) {
        throw new PermanentError(describeError(error));
      }
      // A transient read failure should not abandon an otherwise healthy container; keep polling.
      logger.warn('Container status check failed, retrying', {
        containerId,
        error: describeError(error),
      });
      continue;
    }

    if (status === 'FINISHED' || status === 'PUBLISHED') {
      return;
    }

    if (status === 'ERROR' || status === 'EXPIRED') {
      throw new PermanentError(
        `Container ${containerId} ended in status ${status}. ` +
          (detail
            ? `Meta says: ${detail}`
            : 'Meta gave no reason. Usually the media failed its format checks, or PUBLIC_BASE_URL was unreachable.')
      );
    }

    logger.debug('Container still processing', { containerId, status });
  }

  throw new Error(`Container ${containerId} did not finish before the publish timeout`);
}

/**
 * A retry of media_publish cannot tell "Meta never got the request" from "Meta committed it
 * and the response was lost" (timeout, 5xx after commit) — and posting again in the second
 * case duplicates the story. Asking the container settles it: status_code flips to PUBLISHED
 * the moment the publish commits, independently of whether its response ever reached us.
 */
async function wasAlreadyPublished(
  containerId: string,
  config: InstagramPublishConfig,
  logger: Logger
): Promise<boolean> {
  try {
    const { status } = await readContainerStatus(containerId, config);
    if (status !== 'PUBLISHED') return false;

    logger.warn(
      'media_publish response was lost, but the container already shows PUBLISHED; treating ' +
        'the retry as unnecessary rather than risk posting the story twice',
      { containerId }
    );
    return true;
  } catch (error) {
    // Could not confirm either way; fall through and let the normal POST retry run its course.
    logger.debug('Could not confirm container status before retrying media_publish', {
      containerId,
      error: describeError(error),
    });
    return false;
  }
}

async function publishContainer(
  containerId: string,
  config: InstagramPublishConfig,
  timing: PublishTiming,
  logger: Logger
): Promise<string> {
  let attempt = 0;

  const response = await withRetry(
    async () => {
      attempt++;
      // The media id isn't available from the container, so the container id stands in for it.
      if (attempt > 1 && (await wasAlreadyPublished(containerId, config, logger))) {
        return { data: { id: containerId } };
      }

      try {
        return await axios.post(
          `${baseUrl(config)}/${config.accountId}/media_publish`,
          { creation_id: containerId },
          { headers: authHeaders(config), timeout: 30_000 }
        );
      } catch (error) {
        asPermanentIfHopeless(error);
      }
    },
    retryOptionsFor('instagram-media-publish', timing, logger)
  );

  const mediaId = response?.data?.id;
  if (!mediaId) {
    throw new Error('Graph API returned no media id after publish');
  }
  return String(mediaId);
}

/**
 * What publishStory needs from the caller to survive a lost media_publish response across
 * attempts: the container a previous attempt created, and a place to record a new one.
 */
export interface PublishCheckpoint {
  /** The container an earlier attempt for this story created, if any. */
  previousContainerId?: string | null;
  /** Called with each new container id, before media_publish is sent; must be durable. */
  onContainer: (containerId: string) => void;
}

/**
 * Whether the container from an earlier attempt already went live. Only PUBLISHED settles it:
 * a container that is FINISHED, EXPIRED or in ERROR was never published, so publishing the
 * story afresh (in a new container) is correct. A failed read falls through the same way,
 * leaving the old exposure — a lost response plus an unreadable status — as it was before.
 */
async function previousAttemptPublished(
  containerId: string,
  config: InstagramPublishConfig,
  logger: Logger,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    const { status } = await readContainerStatus(containerId, config, signal);
    if (status !== 'PUBLISHED') return false;

    logger.warn(
      'An earlier attempt already published this story; recording it instead of posting twice',
      { containerId }
    );
    return true;
  } catch (error) {
    logger.warn("Could not read the earlier attempt's container; publishing afresh", {
      containerId,
      error: describeError(error),
    });
    return false;
  }
}

export async function publishStory(
  media: StoryMedia,
  config: InstagramPublishConfig,
  mediaServer: MediaServer,
  logger: Logger,
  timing: PublishTiming = DEFAULT_TIMING,
  // Honoured only up to the point media_publish is sent — see the comment above that call.
  signal?: AbortSignal,
  checkpoint?: PublishCheckpoint
): Promise<string> {
  if (!isPublishConfigured(config)) {
    throw new PermanentError(
      'Instagram publishing is not configured. Set INSTAGRAM_ACCOUNT_ID and INSTAGRAM_ACCESS_TOKEN.'
    );
  }

  // Meta diagnoses none of this usefully: an empty file is a bare 500, and an oversized one
  // sits in IN_PROGRESS before ending in ERROR with no reason — cheaper and clearer to check here.
  const refusal = rejectionReason({
    mediaType: media.mediaType,
    bytes: media.buffer.length,
    durationSeconds: media.durationSeconds,
  });
  if (refusal) {
    throw new PermanentError(`Story ${media.id} cannot be published: ${refusal}.`);
  }

  // Before the media is even hosted: a story an earlier attempt published needs nothing more.
  // The container id stands in for the media id, as in publishContainer.
  if (
    checkpoint?.previousContainerId &&
    (await previousAttemptPublished(checkpoint.previousContainerId, config, logger, signal))
  ) {
    return checkpoint.previousContainerId;
  }

  const hosted = mediaServer.host(media.buffer, media.mediaType);

  logger.info('Publishing story to Instagram', {
    storyId: media.id,
    sourceUser: media.sourceUser,
    mediaType: media.mediaType,
    bytes: media.buffer.length,
  });

  try {
    const containerId = await createContainer(hosted.url, media, config, timing, logger, signal);
    checkpoint?.onContainer(containerId);
    await waitForContainer(containerId, config, timing, logger, signal);

    // Once media_publish is sent it may already commit on Meta's side before the response
    // gets back to us — see wasAlreadyPublished — so from here on an abort must not cut the
    // request off, or a shutdown could duplicate the story on the next boot instead of just
    // delaying it. This is the last point where honouring the signal is still free.
    if (signal?.aborted) {
      throw new PublishAbortedError('Publish aborted before media_publish was sent');
    }
    const mediaId = await publishContainer(containerId, config, timing, logger);

    logger.info('Story published to Instagram', { storyId: media.id, mediaId });
    return mediaId;
  } catch (error) {
    const message = `Instagram publish failed: ${describeError(error)}`;
    if (error instanceof PermanentError) throw new PermanentError(message, { cause: error });
    if (error instanceof PublishAbortedError) {
      throw new PublishAbortedError(message, { cause: error });
    }
    throw new Error(message, { cause: error });
  } finally {
    // A live URL after publish is a leak of the media. An abandoned container needs no such
    // cleanup: Meta expires an unpublished one on its own.
    hosted.release();
  }
}

const MAX_TOKEN_LIFETIME_SECONDS = 60 * 86_400;

/**
 * Long-lived tokens last 60 days and can be refreshed once they are at least
 * 24 hours old. Note this is the Instagram Login flow (`ig_refresh_token`),
 * not the Facebook Login flow (`fb_exchange_token`).
 */
export async function refreshAccessToken(
  config: InstagramPublishConfig,
  logger: Logger
): Promise<{ accessToken: string; expiresInSeconds: number }> {
  // The live refresh endpoint is unversioned, unlike the publishing ones.
  const url = config.apiBase ? `${baseUrl(config)}/refresh_access_token` : REFRESH_URL;

  let response;
  try {
    response = await axios.get(url, {
      params: { grant_type: 'ig_refresh_token', access_token: config.accessToken },
      timeout: 15_000,
    });
  } catch (error) {
    throw new Error(`Token refresh rejected: ${describeError(error)}`, { cause: error });
  }

  // Whatever comes back is persisted and then used as the credential, so it is checked rather
  // than trusted: a malformed reply must fail the refresh, which keeps the working token.
  const accessToken: unknown = response.data?.access_token;
  if (typeof accessToken !== 'string' || accessToken.trim() === '') {
    throw new Error('Token refresh returned no usable access_token');
  }

  // Absent means "unknown" (0, as before); anything present must be a sane duration.
  const rawExpiry: unknown = response.data?.expires_in ?? 0;
  if (typeof rawExpiry !== 'number' || !Number.isFinite(rawExpiry) || rawExpiry < 0) {
    throw new Error('Token refresh returned an invalid expires_in');
  }
  // Long-lived tokens last 60 days; a larger claim would postpone the next refresh past the
  // point the token actually dies.
  const expiresInSeconds = Math.min(rawExpiry, MAX_TOKEN_LIFETIME_SECONDS);

  logger.info('Instagram access token refreshed', {
    expiresInDays: Math.round(expiresInSeconds / 86_400),
  });

  return { accessToken, expiresInSeconds };
}

export interface PublishingLimit {
  used: number;
  total: number;
  remaining: number;
  /** Window the quota is measured over, in seconds. */
  durationSeconds: number;
}

/**
 * Meta's authoritative view of the rolling publish quota. Confirmed against
 * the live API: stories DO consume it, despite some docs implying otherwise.
 */
export async function getPublishingLimit(
  config: InstagramPublishConfig,
  logger: Logger
): Promise<PublishingLimit> {
  const response = await axios.get(
    `${baseUrl(config)}/${config.accountId}/content_publishing_limit`,
    {
      params: { fields: 'quota_usage,config' },
      headers: authHeaders(config),
      timeout: 15_000,
    }
  );

  const entry = response.data?.data?.[0];
  if (!entry) {
    throw new Error('content_publishing_limit returned no data');
  }

  // A NaN here would compare false against every limit and let the guard publish blind, so a
  // malformed reading throws: QuotaGuard then keeps its last good reading, or fails closed.
  const used = count(entry.quota_usage, 'quota_usage');
  const total = count(entry.config?.quota_total ?? 100, 'quota_total');
  const durationSeconds = Number(entry.config?.quota_duration ?? 86_400);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('content_publishing_limit returned an invalid quota_duration');
  }

  logger.debug('Fetched publishing quota', { used, total });

  return { used, total, remaining: Math.max(0, total - used), durationSeconds };
}

/** A finite integer >= 0, from a number or a numeric string; anything else is a bad reading. */
function count(value: unknown, field: string): number {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 0) {
    throw new Error(`content_publishing_limit returned an invalid ${field}`);
  }
  return number;
}

// Kept short and fixed rather than exposed as a parameter: this only runs once, at boot, so
// there is no caller who would ever want to tune it.
const ACCOUNT_INFO_RETRY = { maxRetries: 2, baseDelayMs: 1_000, maxDelayMs: 4_000 };

/**
 * Fetch the authenticated account, used at startup to prove the token works before any story
 * arrives. Throws rather than returning null so the caller can tell a rejected credential
 * (PermanentError — retrying will not help) from a network blip that outlasted a few retries.
 */
export async function getAccountInfo(
  config: InstagramPublishConfig,
  logger: Logger
): Promise<{ id: string; username: string }> {
  try {
    const response = await withRetry(
      async () => {
        try {
          return await axios.get(`${baseUrl(config)}/${config.accountId}`, {
            params: { fields: 'id,username' },
            headers: authHeaders(config),
            timeout: 15_000,
          });
        } catch (error) {
          asPermanentIfHopeless(error);
        }
      },
      {
        ...ACCOUNT_INFO_RETRY,
        logger,
        operation: 'instagram-account-info',
        shouldRetry: retryUnlessPermanent,
      }
    );
    return response.data;
  } catch (error) {
    if (error instanceof PermanentError) {
      throw new PermanentError(`Instagram credentials rejected: ${error.message}`, {
        cause: error,
      });
    }
    throw new Error(
      `Meta could not be reached to verify Instagram credentials: ${errorMessage(error)}`,
      { cause: error }
    );
  }
}

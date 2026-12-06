import type { Logger } from './logger.ts';

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  logger?: Logger;
  operation: string;
  /**
   * Return false to give up immediately, for failures that cannot resolve on their own —
   * a rejected token retried three times just delays the log line that explains what to fix.
   */
  shouldRetry?: (error: Error) => boolean;
}

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  const { maxRetries, baseDelayMs, maxDelayMs, logger, operation, shouldRetry } = options;
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (shouldRetry && !shouldRetry(lastError)) {
        // The upstream text goes in metadata, never the message: it can carry CR/LF that would
        // split one log line into several, and the formatter escapes metadata.
        logger?.debug(`[${operation}] not retryable, giving up`, { error: lastError.message });
        throw lastError;
      }

      if (attempt < maxRetries) {
        const delay = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
        const jitter = Math.random() * delay * 0.3;
        const waitMs = Math.floor(delay + jitter);

        logger?.warn(
          `[${operation}] attempt ${attempt + 1}/${maxRetries + 1} failed, ` +
            `retrying in ${Math.round(waitMs / 1000)}s`,
          { error: lastError.message }
        );

        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
  }

  throw new Error(`[${operation}] all ${maxRetries + 1} attempts failed: ${lastError?.message}`);
}

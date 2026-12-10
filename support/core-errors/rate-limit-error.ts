import { AppError } from './app-error.js';
import { ERROR_CODES } from './codes.js';

export interface RateLimitErrorOptions {
  message?: string;
  /** Seconds the client should wait before retrying */
  retryAfterSeconds?: number;
  /** Limit window descriptor, e.g., "10 requests per minute" */
  limit?: string;
  cause?: unknown;
}

export class RateLimitError extends AppError {
  public readonly retryAfterSeconds?: number;

  constructor(options: RateLimitErrorOptions = {}) {
    super({
      code: ERROR_CODES.RATE_LIMITED,
      message: options.message ?? 'Rate limit exceeded',
      httpStatus: 429,
      cause: options.cause,
      context: {
        ...(options.retryAfterSeconds !== undefined && {
          retryAfterSeconds: options.retryAfterSeconds,
        }),
        ...(options.limit !== undefined && { limit: options.limit }),
      },
    });
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

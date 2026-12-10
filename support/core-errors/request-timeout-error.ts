import { AppError } from './app-error.js';
import { ERROR_CODES } from './codes.js';

export interface RequestTimeoutErrorOptions {
  message?: string;
  /** Budget that was exceeded, for the log line — never for the client. */
  timeoutMs?: number;
  /** Normalised route pattern (§19.1) — never the raw path. */
  route?: string;
  cause?: unknown;
}

/**
 * 22a — the handler ran past its budget and the request was cut.
 *
 * 504 rather than 408: the client's request was fine, our side took too long.
 * The message stays generic; which upstream stalled is operations data and
 * belongs in the log line, not in the response.
 */
export class RequestTimeoutError extends AppError {
  constructor(options: RequestTimeoutErrorOptions = {}) {
    super({
      code: ERROR_CODES.REQUEST_TIMEOUT,
      message: options.message ?? 'Request timed out',
      httpStatus: 504,
      cause: options.cause,
      context: {
        ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
        ...(options.route !== undefined && { route: options.route }),
      },
    });
  }
}

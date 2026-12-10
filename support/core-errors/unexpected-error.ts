import { AppError, registerUnexpectedErrorFactory } from './app-error.js';
import { ERROR_CODES } from './codes.js';

export interface UnexpectedErrorOptions {
  message?: string;
  cause?: unknown;
  context?: Record<string, unknown>;
}

/**
 * Wraps unknown thrown values. Used by toAppError() as the catch-all
 * when a non-AppError surfaces from somewhere we don't control.
 *
 * Always log UnexpectedError occurrences with high visibility — they
 * indicate a gap in error handling that should be filled.
 */
export class UnexpectedError extends AppError {
  constructor(options: UnexpectedErrorOptions = {}) {
    super({
      code: ERROR_CODES.UNEXPECTED,
      message: options.message ?? 'An unexpected error occurred',
      httpStatus: 500,
      cause: options.cause,
      context: options.context,
    });
  }
}

// Register factory so toAppError() in app-error.ts can construct
// UnexpectedError without a circular import.
registerUnexpectedErrorFactory((cause) => {
  if (cause instanceof Error) {
    return new UnexpectedError({
      message: cause.message,
      cause,
    });
  }
  if (typeof cause === 'string') {
    return new UnexpectedError({ message: cause });
  }
  return new UnexpectedError({
    message: 'An unexpected non-error value was thrown',
    context: { thrownValue: safeStringify(cause) },
  });
});

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

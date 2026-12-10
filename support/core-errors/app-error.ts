import type { ErrorCode } from './codes.js';

export interface AppErrorOptions {
  /**
   * Stable machine-readable error code. Used by frontend for i18n and
   * by ops for log search.
   */
  code: ErrorCode;

  /**
   * Developer-facing message in English. NOT shown to end users
   * directly — frontend maps `code` to a localized message.
   * Include enough context here for debugging.
   */
  message: string;

  /**
   * HTTP status code to return when this error is thrown from an
   * HTTP handler.
   */
  httpStatus: number;

  /**
   * Optional underlying cause. If present, will be preserved
   * through the standard `cause` property and exposed in toJSON().
   */
  cause?: unknown;

  /**
   * Optional structured context for debugging. Must be JSON-serializable.
   * Avoid putting PII or secrets here — context is logged.
   */
  context?: Record<string, unknown>;
}

/**
 * Base class for all application errors. Subclass this for each
 * error category; do not instantiate AppError directly.
 *
 * Why not throw plain Error?
 * - HTTP layer needs httpStatus.
 * - Frontend needs a stable code for localization.
 * - Logging needs structured context.
 * - Type-narrowing in catch blocks needs distinct subclasses.
 */
export abstract class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly httpStatus: number;
  public readonly context?: Record<string, unknown>;

  constructor(options: AppErrorOptions) {
    super(options.message, options.cause ? { cause: options.cause } : undefined);
    this.name = this.constructor.name;
    this.code = options.code;
    this.httpStatus = options.httpStatus;
    this.context = options.context;

    // Restore prototype chain — required when extending Error in TS
    // when targeting older runtimes. Safe to keep for forward-compat.
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /**
   * Serialize for logging and HTTP responses. Excludes stack by default;
   * pass `{ includeStack: true }` to include it (only safe in trusted
   * internal logs, never in HTTP responses to clients).
   */
  toJSON(options?: { includeStack?: boolean }): Record<string, unknown> {
    const result: Record<string, unknown> = {
      name: this.name,
      code: this.code,
      message: this.message,
      httpStatus: this.httpStatus,
    };
    if (this.context !== undefined) {
      result.context = this.context;
    }
    if (this.cause !== undefined) {
      result.cause =
        this.cause instanceof Error
          ? { name: this.cause.name, message: this.cause.message }
          : this.cause;
    }
    if (options?.includeStack === true && this.stack !== undefined) {
      result.stack = this.stack;
    }
    return result;
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/**
 * Coerce any thrown value into an AppError. Use at the top of error
 * handlers to ensure downstream code only deals with AppError.
 *
 * - If value is already AppError: returned as-is.
 * - If value is a regular Error: wrapped in UnexpectedError, original
 *   preserved as `cause`.
 * - If value is anything else (string, plain object, undefined):
 *   wrapped in UnexpectedError with stringified content as message.
 */
export function toAppError(value: unknown): AppError {
  if (isAppError(value)) {
    return value;
  }
  return createUnexpectedError(value);
}

let unexpectedErrorFactory: ((cause: unknown) => AppError) | null = null;

export function registerUnexpectedErrorFactory(factory: (cause: unknown) => AppError): void {
  unexpectedErrorFactory = factory;
}

function createUnexpectedError(value: unknown): AppError {
  if (unexpectedErrorFactory === null) {
    throw new Error(
      'UnexpectedError factory not registered. ' + 'Did you import from @vispho/core-errors index?',
    );
  }
  return unexpectedErrorFactory(value);
}

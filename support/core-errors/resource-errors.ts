import { AppError } from './app-error.js';
import { ERROR_CODES } from './codes.js';

interface ResourceErrorOptions {
  resource: string;
  identifier?: string | number;
  message?: string;
  cause?: unknown;
}

export class NotFoundError extends AppError {
  constructor(options: ResourceErrorOptions) {
    const defaultMessage =
      options.identifier !== undefined
        ? `${options.resource} not found: ${options.identifier}`
        : `${options.resource} not found`;
    super({
      code: ERROR_CODES.NOT_FOUND,
      message: options.message ?? defaultMessage,
      httpStatus: 404,
      cause: options.cause,
      context: {
        resource: options.resource,
        ...(options.identifier !== undefined && { identifier: options.identifier }),
      },
    });
  }
}

export class AlreadyExistsError extends AppError {
  constructor(options: ResourceErrorOptions) {
    const defaultMessage =
      options.identifier !== undefined
        ? `${options.resource} already exists: ${options.identifier}`
        : `${options.resource} already exists`;
    super({
      code: ERROR_CODES.ALREADY_EXISTS,
      message: options.message ?? defaultMessage,
      httpStatus: 409,
      cause: options.cause,
      context: {
        resource: options.resource,
        ...(options.identifier !== undefined && { identifier: options.identifier }),
      },
    });
  }
}

export interface ConflictErrorOptions {
  message: string;
  cause?: unknown;
  context?: Record<string, unknown>;
}

export class ConflictError extends AppError {
  constructor(options: ConflictErrorOptions) {
    super({
      code: ERROR_CODES.CONFLICT,
      message: options.message,
      httpStatus: 409,
      cause: options.cause,
      context: options.context,
    });
  }
}

/**
 * Thrown when a state transition is invalid for a generation.
 *
 * Example: trying to mark a COMPLETED generation as PROCESSING,
 * or canceling a generation that's already FAILED.
 */
export class GenerationStateInvalidError extends AppError {
  constructor(options: {
    generationId: string;
    currentStatus: string;
    attemptedTransition: string;
  }) {
    super({
      code: ERROR_CODES.GENERATION_STATE_INVALID,
      message: `Generation cannot transition from ${options.currentStatus} via ${options.attemptedTransition}`,
      httpStatus: 409,
      context: {
        generationId: options.generationId,
        currentStatus: options.currentStatus,
        attemptedTransition: options.attemptedTransition,
      },
    });
  }
}

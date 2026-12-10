import { AppError } from './app-error.js';
import { ERROR_CODES } from './codes.js';

export interface ValidationIssue {
  /** Path to the invalid field, e.g., "user.email" or "items[0].name" */
  field: string;
  /** Human-readable explanation of why the field is invalid */
  message: string;
  /** Optional sub-code for more specific localization */
  code?: string;
}

export interface ValidationErrorOptions {
  message?: string;
  issues: ValidationIssue[];
  cause?: unknown;
}

export class ValidationError extends AppError {
  public readonly issues: readonly ValidationIssue[];

  constructor(options: ValidationErrorOptions) {
    super({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: options.message ?? 'Input validation failed',
      httpStatus: 400,
      cause: options.cause,
      context: { issues: options.issues },
    });
    this.issues = options.issues;
  }
}

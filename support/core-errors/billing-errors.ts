import { AppError } from './app-error.js';
import { ERROR_CODES } from './codes.js';

export interface InsufficientCreditsOptions {
  required: number;
  available: number;
  cause?: unknown;
}

export class InsufficientCreditsError extends AppError {
  public readonly required: number;
  public readonly available: number;

  constructor(options: InsufficientCreditsOptions) {
    super({
      code: ERROR_CODES.INSUFFICIENT_CREDITS,
      message: `Insufficient credits: required ${options.required}, available ${options.available}`,
      httpStatus: 402,
      cause: options.cause,
      context: { required: options.required, available: options.available },
    });
    this.required = options.required;
    this.available = options.available;
  }
}

export interface PaymentFailedOptions {
  message?: string;
  provider?: string;
  externalCode?: string;
  cause?: unknown;
}

export class PaymentFailedError extends AppError {
  constructor(options: PaymentFailedOptions = {}) {
    super({
      code: ERROR_CODES.PAYMENT_FAILED,
      message: options.message ?? 'Payment processing failed',
      httpStatus: 402,
      cause: options.cause,
      context: {
        ...(options.provider !== undefined && { provider: options.provider }),
        ...(options.externalCode !== undefined && { externalCode: options.externalCode }),
      },
    });
  }
}

export class SubscriptionRequiredError extends AppError {
  constructor(options: { message?: string; cause?: unknown } = {}) {
    super({
      code: ERROR_CODES.SUBSCRIPTION_REQUIRED,
      message: options.message ?? 'Active subscription required',
      httpStatus: 402,
      cause: options.cause,
    });
  }
}

import { AppError } from './app-error.js';
import { ERROR_CODES, type ErrorCode } from './codes.js';

export interface ProviderErrorOptions {
  /** Provider name, e.g., "kling", "polar", "openai" */
  provider: string;
  message: string;
  cause?: unknown;
  context?: Record<string, unknown>;
}

abstract class BaseProviderError extends AppError {
  public readonly provider: string;

  protected constructor(code: ErrorCode, httpStatus: number, options: ProviderErrorOptions) {
    super({
      code,
      message: `[${options.provider}] ${options.message}`,
      httpStatus,
      cause: options.cause,
      context: { provider: options.provider, ...options.context },
    });
    this.provider = options.provider;
  }
}

/**
 * 503, 502 değil (213): Cloudflare origin'in 502/504 cevabını KENDİ hata sayfasıyla değiştirir
 * (developers.cloudflare.com → "Error 502 or 504", 2026-10-11), yani tarayıcı zarfı ve hata
 * kodunu hiç göremez; 503 origin'den olduğu gibi geçer.
 */
export class ProviderUnavailableError extends BaseProviderError {
  constructor(options: ProviderErrorOptions) {
    super(ERROR_CODES.PROVIDER_UNAVAILABLE, 503, options);
  }
}

export class ProviderTimeoutError extends BaseProviderError {
  constructor(options: ProviderErrorOptions) {
    super(ERROR_CODES.PROVIDER_TIMEOUT, 504, options);
  }
}

export class ProviderQuotaExceededError extends BaseProviderError {
  constructor(options: ProviderErrorOptions) {
    super(ERROR_CODES.PROVIDER_QUOTA_EXCEEDED, 429, options);
  }
}

export class ProviderInvalidResponseError extends BaseProviderError {
  constructor(options: ProviderErrorOptions) {
    super(ERROR_CODES.PROVIDER_INVALID_RESPONSE, 502, options);
  }
}

/**
 * Thrown when a webhook callback fails HMAC signature verification.
 *
 * Indicates either a forged request, replay attack, or stale signature.
 * Always returns 401 to caller; never expose internals.
 */
export class WebhookSignatureInvalidError extends AppError {
  constructor(options?: { provider?: string; cause?: unknown; context?: Record<string, unknown> }) {
    super({
      code: ERROR_CODES.WEBHOOK_SIGNATURE_INVALID,
      message: 'Webhook signature verification failed',
      httpStatus: 401,
      context: { provider: options?.provider, ...options?.context },
      cause: options?.cause,
    });
  }
}

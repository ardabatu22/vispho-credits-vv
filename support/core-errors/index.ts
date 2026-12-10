// Codes
export { ERROR_CODES, type ErrorCode } from './codes.js';

// Base
export { AppError, isAppError, toAppError, type AppErrorOptions } from './app-error.js';

// Validation
export {
  ValidationError,
  type ValidationIssue,
  type ValidationErrorOptions,
} from './validation-error.js';

// Auth
export {
  AuthenticationError,
  InvalidCredentialsError,
  type LoginFailureReason,
  TokenExpiredError,
  TokenInvalidError,
  UserBannedError,
  UserDeletedError,
  AuthorizationError,
  ConfirmationFailedError,
  AdminRequiredError,
  RefreshTokenInvalidError,
  RefreshTokenExpiredError,
  RefreshTokenReusedError,
  UserNotFoundError,
  UserSuspendedError,
} from './auth-errors.js';

// Resource
export {
  NotFoundError,
  AlreadyExistsError,
  ConflictError,
  GenerationStateInvalidError,
  type ConflictErrorOptions,
} from './resource-errors.js';

// Billing
export {
  InsufficientCreditsError,
  PaymentFailedError,
  SubscriptionRequiredError,
  type InsufficientCreditsOptions,
  type PaymentFailedOptions,
} from './billing-errors.js';

// Provider
export {
  ProviderUnavailableError,
  ProviderTimeoutError,
  ProviderQuotaExceededError,
  ProviderInvalidResponseError,
  WebhookSignatureInvalidError,
  type ProviderErrorOptions,
} from './provider-error.js';

// Storage
export {
  StorageUploadError,
  StorageDownloadError,
  StorageObjectNotFoundError,
  type StorageErrorOptions,
} from './storage-error.js';

// Rate limit
export { RateLimitError, type RateLimitErrorOptions } from './rate-limit-error.js';

// Request timeout (22a)
export { RequestTimeoutError, type RequestTimeoutErrorOptions } from './request-timeout-error.js';

// Unexpected (must be imported AFTER app-error to register factory)
export { UnexpectedError, type UnexpectedErrorOptions } from './unexpected-error.js';

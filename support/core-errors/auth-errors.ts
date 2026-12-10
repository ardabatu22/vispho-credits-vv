import { AppError } from './app-error.js';
import { ERROR_CODES, type ErrorCode } from './codes.js';

interface BaseAuthOptions {
  message?: string;
  cause?: unknown;
  context?: Record<string, unknown>;
}

abstract class BaseAuthError extends AppError {
  protected constructor(
    code: ErrorCode,
    httpStatus: number,
    defaultMessage: string,
    options: BaseAuthOptions,
  ) {
    super({
      code,
      message: options.message ?? defaultMessage,
      httpStatus,
      cause: options.cause,
      context: options.context,
    });
  }
}

export class AuthenticationError extends BaseAuthError {
  constructor(options: BaseAuthOptions = {}) {
    super(ERROR_CODES.AUTH_REQUIRED, 401, 'Authentication required', options);
  }
}

/**
 * Why a login attempt failed — SERVER-SIDE ONLY (18a).
 *
 * The four cases are deliberately indistinguishable to the client (same
 * 401, same message) so an attacker cannot enumerate accounts. Operations
 * still needs the distinction to tell "someone is spraying passwords at a
 * real account" apart from "someone is guessing addresses", so it rides on
 * the error object — never in `context` (which IS serialized into the
 * response as `details`).
 */
export type LoginFailureReason =
  'malformed_email' | 'user_not_found' | 'account_disabled' | 'wrong_password';

export class InvalidCredentialsError extends BaseAuthError {
  /** Not serialized: see LoginFailureReason. */
  readonly reason?: LoginFailureReason;

  constructor(options: BaseAuthOptions & { reason?: LoginFailureReason } = {}) {
    super(ERROR_CODES.AUTH_INVALID_CREDENTIALS, 401, 'Invalid email or password', options);
    this.reason = options.reason;
  }
}

export class TokenExpiredError extends BaseAuthError {
  constructor(options: BaseAuthOptions = {}) {
    super(ERROR_CODES.AUTH_TOKEN_EXPIRED, 401, 'Token has expired', options);
  }
}

export class TokenInvalidError extends BaseAuthError {
  constructor(options: BaseAuthOptions = {}) {
    super(ERROR_CODES.AUTH_TOKEN_INVALID, 401, 'Token is invalid', options);
  }
}

export class UserBannedError extends BaseAuthError {
  constructor(options: BaseAuthOptions = {}) {
    super(ERROR_CODES.AUTH_USER_BANNED, 403, 'User is banned', options);
  }
}

export class UserDeletedError extends BaseAuthError {
  constructor(options: BaseAuthOptions = {}) {
    super(ERROR_CODES.AUTH_USER_DELETED, 403, 'User account has been deleted', options);
  }
}

export class AuthorizationError extends BaseAuthError {
  constructor(options: BaseAuthOptions = {}) {
    super(ERROR_CODES.FORBIDDEN, 403, 'You do not have permission to perform this action', options);
  }
}

/**
 * 187 — GİRİŞ YAPMIŞ kullanıcının, hassas bir işlem için sunduğu kanıt (şifre ya
 * da taze Google doğrulaması) reddedildi.
 *
 * 401 DEĞİL ve bu bilinçli: 401 istemciye "oturumun doldu" der. İstemci oturumu
 * yeniler, isteği bir kez daha yollar (her yanlış şifre iki deneme ve iki bcrypt
 * olur, hız sınırı iki kat erir) ve ekrana "giriş yapmalısın" yazar — oysa oturum
 * yerindedir, yanlış olan kanıttır. Prod logunda ölçüldü (2026-10-06).
 *
 * Hangi kanıtın neden reddedildiği cevaba YAZILMAZ; log da yalnız reddi ve kullanıcıyı
 * taşır (kanıt türü ve ret sebebi orada da yok — `verifyReauth` her hatayı `false`'a indirir).
 */
export class ConfirmationFailedError extends BaseAuthError {
  constructor(options: BaseAuthOptions = {}) {
    super(ERROR_CODES.AUTH_CONFIRMATION_FAILED, 403, 'Identity confirmation failed', options);
  }
}

export class AdminRequiredError extends BaseAuthError {
  constructor(options: BaseAuthOptions = {}) {
    super(ERROR_CODES.ADMIN_REQUIRED, 403, 'Admin access required', options);
  }
}

export class RefreshTokenInvalidError extends BaseAuthError {
  constructor(options: BaseAuthOptions = {}) {
    super(ERROR_CODES.AUTH_REFRESH_INVALID, 401, 'Refresh token is invalid', options);
  }
}

export class RefreshTokenExpiredError extends BaseAuthError {
  constructor(options: BaseAuthOptions = {}) {
    super(ERROR_CODES.AUTH_REFRESH_EXPIRED, 401, 'Refresh token has expired', options);
  }
}

export class RefreshTokenReusedError extends BaseAuthError {
  constructor(options: BaseAuthOptions = {}) {
    super(
      ERROR_CODES.AUTH_REFRESH_REUSED,
      401,
      'Refresh token reuse detected — session terminated',
      options,
    );
  }
}

export class UserNotFoundError extends BaseAuthError {
  constructor(options: BaseAuthOptions & { userId?: string } = {}) {
    const { userId, ...rest } = options;
    super(ERROR_CODES.AUTH_USER_NOT_FOUND, 404, 'User not found', {
      ...rest,
      context: userId !== undefined ? { userId, ...rest.context } : rest.context,
    });
  }
}

export class UserSuspendedError extends BaseAuthError {
  constructor(options: BaseAuthOptions & { userId?: string } = {}) {
    const { userId, ...rest } = options;
    super(ERROR_CODES.AUTH_USER_SUSPENDED, 403, 'User account is suspended or deleted', {
      ...rest,
      context: userId !== undefined ? { userId, ...rest.context } : rest.context,
    });
  }
}

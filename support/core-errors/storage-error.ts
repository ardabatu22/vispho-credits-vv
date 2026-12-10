import { AppError } from './app-error.js';
import { ERROR_CODES, type ErrorCode } from './codes.js';

export interface StorageErrorOptions {
  bucket?: string;
  key?: string;
  message: string;
  cause?: unknown;
}

abstract class BaseStorageError extends AppError {
  protected constructor(code: ErrorCode, httpStatus: number, options: StorageErrorOptions) {
    super({
      code,
      message: options.message,
      httpStatus,
      cause: options.cause,
      context: {
        ...(options.bucket !== undefined && { bucket: options.bucket }),
        ...(options.key !== undefined && { key: options.key }),
      },
    });
  }
}

export class StorageUploadError extends BaseStorageError {
  constructor(options: StorageErrorOptions) {
    super(ERROR_CODES.STORAGE_UPLOAD_FAILED, 500, options);
  }
}

export class StorageDownloadError extends BaseStorageError {
  constructor(options: StorageErrorOptions) {
    super(ERROR_CODES.STORAGE_DOWNLOAD_FAILED, 500, options);
  }
}

export class StorageObjectNotFoundError extends BaseStorageError {
  constructor(options: StorageErrorOptions) {
    super(ERROR_CODES.STORAGE_OBJECT_NOT_FOUND, 404, options);
  }
}

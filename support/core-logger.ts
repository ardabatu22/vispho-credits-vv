// Stand-in for @vispho/core-logger: the Logger interface, its DI token and the no-op
// implementation the tests use — copied from the original package. Pino output is out of scope.
import type { LogLevel } from './core-config.js';

export type LogContext = Record<string, unknown>;

export interface Logger {
  fatal(message: string): void;
  fatal(context: LogContext, message: string): void;
  error(message: string): void;
  error(context: LogContext, message: string): void;
  warn(message: string): void;
  warn(context: LogContext, message: string): void;
  info(message: string): void;
  info(context: LogContext, message: string): void;
  debug(message: string): void;
  debug(context: LogContext, message: string): void;
  trace(message: string): void;
  trace(context: LogContext, message: string): void;
  flush?(): Promise<void>;
  child(context: LogContext): Logger;
}

export type { LogLevel };

export const LOGGER = Symbol.for('@vispho/auth/logger');

/* eslint-disable @typescript-eslint/no-empty-function -- null object pattern */
export class NoOpLogger implements Logger {
  fatal(_arg1: string | LogContext, _arg2?: string): void {}
  error(_arg1: string | LogContext, _arg2?: string): void {}
  warn(_arg1: string | LogContext, _arg2?: string): void {}
  info(_arg1: string | LogContext, _arg2?: string): void {}
  debug(_arg1: string | LogContext, _arg2?: string): void {}
  trace(_arg1: string | LogContext, _arg2?: string): void {}

  child(_context: LogContext): Logger {
    return this;
  }
}

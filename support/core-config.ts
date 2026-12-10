// Stand-in for @vispho/core-config: only the two types the module under test reads.
// The real package validates the whole application environment; that surface is out of scope.
export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

export interface BillingConfig {
  welcomeCredits: number;
  /** How many days a granted credit stays valid. */
  creditValidityDays: number;
}

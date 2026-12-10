// Stand-in for @vispho/module-observability: the DI token and the slice of MetricsRegistry
// the module under test increments. The real class wraps prom-client; exporting metrics is out of scope.
export const METRICS_REGISTRY = Symbol.for('@vispho/observability/metrics-registry');

interface Counter<Label extends string = never> {
  inc(value?: number): void;
  inc(labels: Record<Label, string>, value?: number): void;
}

export interface MetricsRegistry {
  creditsConsumed: Counter;
  creditsRefunded: Counter;
  purchases: Counter;
  purchaseCredits: Counter;
  purchaseAnomaly: Counter<'reason'>;
  creditLedgerMismatch: Counter;
}

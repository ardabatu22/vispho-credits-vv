/**
 * Billing module injection tokens.
 *
 * POLAR_CONFIG — Polar credentials slice of AppConfig. Bound by BOTH
 * composition roots: the worker reaches BillingModule through GenerationModule,
 * so it has to satisfy PolarService's dependency too.
 *
 * LOGGER and PRISMA_CLIENT are canonical in @vispho/core-logger and
 * @vispho/database (20a); this package injects them from there.
 */
export const POLAR_CONFIG = Symbol.for('@vispho/billing/polar-config');

/**
 * BILLING_CONFIG — AppConfig'in `billing` dilimi (217: kredinin geçerlilik süresi). İki
 * composition root da bağlar: worker da kredi yazar (iade, yıllık planın aylık dağıtımı).
 */
export const BILLING_CONFIG = Symbol.for('@vispho/billing/billing-config');

// Stand-in for @vispho/database: re-exports the generated Prisma client (built from this
// project's trimmed schema) and the DI token, exactly as the original package does.
export { PrismaClient, Prisma, UserRole, CreditTransactionType } from '@prisma/client';
export type { User, CreditTransaction, CreditLot, CreditLotEntry, PlanPeriod } from '@prisma/client';

export const PRISMA_CLIENT = Symbol.for('@vispho/auth/prisma-client');

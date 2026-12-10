// SEN4013 V&V project — shared helpers for the tests added in this project (tests/vv-*.test.ts).
// The three original test files do not use this file and are left untouched.
import { expect } from 'vitest';
import { PrismaClient } from '@vispho/database';
import { NoOpLogger } from '@vispho/core-logger';
import { seedCredits, testNamespace } from '@vispho/test-utils';
import { CreditsService } from '../src/credits.service.js';

export const DAY = 24 * 60 * 60 * 1000;
export const VALIDITY_DAYS = 60;

export interface LotView {
  granted: number;
  remaining: number;
  expiresAt: Date | null;
}

export function createHarness(namespace: string) {
  const ns = testNamespace(namespace);
  const prisma = new PrismaClient();
  const logger = new NoOpLogger();
  const service = new CreditsService(prisma, logger, { creditValidityDays: VALIDITY_DAYS });
  let seq = 0;

  return {
    ns,
    prisma,
    logger,
    service,

    /** A unique id inside this namespace (order ids, generation ids). */
    id: (prefix: string): string => `${ns.slug(prefix)}-${++seq}`,

    clean: (): Promise<void> => ns.cleanUsers(prisma),

    async close(): Promise<void> {
      await ns.cleanUsers(prisma);
      await prisma.$disconnect();
    },

    async newUser(local: string, data: { deletedAt?: Date } = {}): Promise<string> {
      const user = await prisma.user.create({
        data: { email: ns.email(local), passwordHash: 'x', name: local, role: 'USER', ...data },
      });
      return user.id;
    },

    async balance(userId: string): Promise<number> {
      return (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).credits;
    },

    /** Lots in spend order: soonest expiry first, never-expiring last. */
    async lots(userId: string): Promise<LotView[]> {
      const all = await prisma.creditLot.findMany({
        where: { userId },
        orderBy: [{ expiresAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }, { id: 'asc' }],
      });
      return all.map((l) => ({ granted: l.granted, remaining: l.remaining, expiresAt: l.expiresAt }));
    },

    async ledger(userId: string): Promise<{ type: string; amount: number }[]> {
      const rows = await prisma.creditTransaction.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      return rows.map((r) => ({ type: r.type, amount: r.amount }));
    },

    /** A ready-made lot with a chosen expiry (or none): the service never lets a caller pick one. */
    seedLot: (userId: string, credits: number, expiresAt?: Date): Promise<void> =>
      seedCredits(prisma, userId, credits, expiresAt !== undefined ? { expiresAt } : {}),

    charge: (userId: string, amount: number, generationId: string): Promise<void> =>
      prisma.$transaction((tx) => service.charge(tx, { userId, amount, generationId })),

    /**
     * The module's central invariant, checked from outside the service:
     *   sum(ledger) == User.credits == sum(lot.remaining)
     * and every lot's remaining equals what it was granted plus the entries that touched it.
     */
    async expectInvariants(userId: string): Promise<void> {
      const credits = (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).credits;
      expect(credits).toBeGreaterThanOrEqual(0);
      expect(await service.ledgerSum(userId)).toBe(credits);
      const all = await prisma.creditLot.findMany({ where: { userId }, include: { entries: true } });
      expect(all.reduce((sum, lot) => sum + lot.remaining, 0)).toBe(credits);
      for (const lot of all) {
        expect(lot.remaining).toBe(lot.granted + lot.entries.reduce((sum, e) => sum + e.amount, 0));
        expect(lot.remaining).toBeGreaterThanOrEqual(0);
        expect(lot.remaining).toBeLessThanOrEqual(lot.granted);
      }
      expect(await service.auditBalances({ userIds: [userId] })).toEqual([]);
    },
  };
}

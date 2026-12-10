// SEN4013 V&V project — STRUCTURAL (white-box) tests: branch coverage.
// Each test targets branches the original 75 tests never execute (baseline: 117 of 136 branches).
// The comment above every test names the source line of the branch it was written for.
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import type { PrismaClient } from '@vispho/database';
import { InsufficientCreditsError, UnexpectedError } from '@vispho/core-errors';
import type { MetricsRegistry } from '@vispho/module-observability';
import { CreditsService } from '../src/credits.service.js';
import { PlanPeriodsService } from '../src/plan-periods.service.js';
import { createHarness, DAY, VALIDITY_DAYS } from './vv-helpers.js';

const h = createHarness('vv-structural');
const { prisma, service } = h;

const counter = () => ({ inc: vi.fn() });
const metrics = {
  creditsConsumed: counter(),
  creditsRefunded: counter(),
  purchases: counter(),
  purchaseCredits: counter(),
  purchaseAnomaly: counter(),
  creditLedgerMismatch: counter(),
};
const measured = new CreditsService(
  prisma,
  h.logger,
  { creditValidityDays: VALIDITY_DAYS },
  metrics as unknown as MetricsRegistry,
);

const YESTERDAY = new Date(Date.now() - DAY);
const GHOST = 'vv-no-such-user';

let userId: string;

beforeEach(async () => {
  vi.restoreAllMocks();
  for (const c of Object.values(metrics)) {
    c.inc.mockClear();
  }
  await h.clean();
  userId = await h.newUser('structural');
});

afterAll(async () => {
  await h.close();
});

describe('ST credits.service — user row does not exist (lockBalance returns null)', () => {
  // credits.service.ts:101-102 `available === null`, `available ?? 0` · :616 · :625
  it('ST-01: charge for an unknown user is rejected with available = 0', async () => {
    const attempt = prisma.$transaction((tx) =>
      service.charge(tx, { userId: GHOST, amount: 5, generationId: h.id('gen') }),
    );
    await expect(attempt).rejects.toBeInstanceOf(InsufficientCreditsError);
    await expect(attempt).rejects.toMatchObject({ required: 5, available: 0 });
  });

  // credits.service.ts:307-308 `available === null`, `available ?? 0`
  it('ST-02: negative correction for an unknown user is rejected with available = 0', async () => {
    await expect(service.grant({ userId: GHOST, amount: -5, reason: 'vv' })).rejects.toMatchObject({
      required: 5,
      available: 0,
    });
  });

  // credits.service.ts:432 `credits === null`
  it('ST-03: forfeitAll for an unknown user removes nothing', async () => {
    expect(
      await prisma.$transaction((tx) => service.forfeitAll(tx, { userId: GHOST, reason: 'vv' })),
    ).toBe(0);
  });
});

describe('ST refundForGeneration — caller-owned transaction and error paths', () => {
  // credits.service.ts:213 `isFullClient(db)` false → run(db, false)
  it('ST-04: refund inside a CALLER transaction is written when the caller commits', async () => {
    await h.seedLot(userId, 10);
    const generationId = h.id('gen');
    await h.charge(userId, 4, generationId);
    await prisma.$transaction((tx) => service.refundForGeneration(generationId, tx));
    expect(await h.balance(userId)).toBe(10);
    await h.expectInvariants(userId);
  });

  // credits.service.ts:167 `!ownsTransaction` → rethrow instead of swallowing
  it('ST-05: duplicate refund inside a CALLER transaction is rethrown and the caller rolls back', async () => {
    await h.seedLot(userId, 10);
    const generationId = h.id('gen');
    await h.charge(userId, 4, generationId);
    await service.refundForGeneration(generationId);

    const attempt = prisma.$transaction(async (tx) => {
      await service.grant({ userId, amount: 50, reason: 'same-tx-write' }, tx);
      await service.refundForGeneration(generationId, tx);
    });
    await expect(attempt).rejects.toMatchObject({ code: 'P2002' });
    expect(await h.balance(userId)).toBe(10); // the +50 of the same transaction is gone too
    await h.expectInvariants(userId);
  });

  // credits.service.ts:166 `isUniqueViolation(error)` false → line 178 rethrow
  it('ST-06: an error that is NOT a unique violation is rethrown, never treated as "already refunded"', async () => {
    const failure = new Error('connection lost');
    const stubTx = {
      creditTransaction: {
        findUnique: () => Promise.resolve({ userId, amount: -4, lotEntries: [] }),
        create: () => Promise.reject(failure),
      },
    };
    await expect(service.refundForGeneration('any', stubTx as never)).rejects.toBe(failure);
  });

  // Added after mutation testing: mutant M26 (every error treated as a unique violation) survived
  // ST-06, because a caller-owned transaction rethrows either way. Only the path where the
  // service OWNS the transaction can tell "already refunded" from "the write failed".
  it('ST-06b: in its OWN transaction a failed write is rethrown too, not logged as "already refunded"', async () => {
    const failure = new Error('connection lost');
    const stubTx = {
      creditTransaction: {
        findUnique: () => Promise.resolve({ userId, amount: -4, lotEntries: [] }),
        create: () => Promise.reject(failure),
      },
    };
    const stubClient = { $transaction: (fn: (tx: typeof stubTx) => Promise<void>) => fn(stubTx) };
    const stubbed = new CreditsService(stubClient as unknown as PrismaClient, h.logger, {
      creditValidityDays: VALIDITY_DAYS,
    });
    await expect(stubbed.refundForGeneration('any')).rejects.toBe(failure);
  });
});

describe('ST purchaseGrant — metrics and the deleted-account branch', () => {
  // credits.service.ts:411-412 metrics present · :413 `outcome.accountDeleted` true
  it('ST-07: payment for a DELETED account is credited, counted, and flagged as an anomaly', async () => {
    const deleted = await h.newUser('deleted', { deletedAt: new Date() });
    const credited = await measured.purchaseGrant({
      userId: deleted,
      credits: 40,
      packageSlug: 'pack',
      externalId: h.id('order'),
      source: 'product',
    });
    expect(credited).toBe(40);
    expect(metrics.purchases.inc).toHaveBeenCalledTimes(1);
    expect(metrics.purchaseCredits.inc).toHaveBeenCalledWith(40);
    expect(metrics.purchaseAnomaly.inc).toHaveBeenCalledWith({ reason: 'deleted-account' });
  });

  // credits.service.ts:413 `outcome.accountDeleted` false, with metrics present
  it('ST-08: payment for a live account is counted and NOT flagged', async () => {
    await measured.purchaseGrant({
      userId,
      credits: 40,
      packageSlug: 'pack',
      externalId: h.id('order'),
      source: 'product',
    });
    expect(metrics.purchases.inc).toHaveBeenCalledTimes(1);
    expect(metrics.purchaseAnomaly.inc).not.toHaveBeenCalled();
  });

  // credits.service.ts:120 and :210 metrics present
  it('ST-09: spent and refunded credits are counted with their amounts', async () => {
    await h.seedLot(userId, 10);
    const generationId = h.id('gen');
    await prisma.$transaction((tx) => measured.charge(tx, { userId, amount: 4, generationId }));
    await measured.refundForGeneration(generationId);
    expect(metrics.creditsConsumed.inc).toHaveBeenCalledWith(4);
    expect(metrics.creditsRefunded.inc).toHaveBeenCalledWith(4);
  });
});

describe('ST voidGrants — guard branches', () => {
  // credits.service.ts:460 `keys.length === 0`
  it('ST-10: no keys at all → nothing matched, no transaction opened', async () => {
    const spy = vi.spyOn(prisma, '$transaction');
    expect(await service.voidGrants({ externalIds: [], clientRequestIds: [], reason: 'vv' })).toEqual({
      matched: 0,
      removed: 0,
    });
    expect(spy).not.toHaveBeenCalled();
  });

  // credits.service.ts:470 `userId === undefined`
  it('ST-11: keys that match no lot → matched 0', async () => {
    expect(
      await service.voidGrants({ externalIds: [h.id('unknown')], clientRequestIds: [], reason: 'vv' }),
    ).toEqual({ matched: 0, removed: 0 });
  });

  // credits.service.ts:473 `userIds.length > 1`
  it('ST-12: grants of TWO users in one call are refused and nobody loses credits', async () => {
    const other = await h.newUser('other');
    const [orderA, orderB] = [h.id('order'), h.id('order')];
    await service.purchaseGrant({ userId, credits: 10, packageSlug: 'p', externalId: orderA, source: 'product' });
    await service.purchaseGrant({ userId: other, credits: 20, packageSlug: 'p', externalId: orderB, source: 'product' });

    await expect(
      service.voidGrants({ externalIds: [orderA, orderB], clientRequestIds: [], reason: 'vv' }),
    ).rejects.toBeInstanceOf(UnexpectedError);
    expect(await h.balance(userId)).toBe(10);
    expect(await h.balance(other)).toBe(20);
  });

  // credits.service.ts:459 `clientRequestIds.map(...)` · :497 `removed > 0`
  it('ST-13: a grant is voided through its clientRequestId', async () => {
    const clientRequestId = h.id('req');
    await service.grant({ userId, amount: 30, reason: 'vv', clientRequestId });
    expect(
      await service.voidGrants({ externalIds: [], clientRequestIds: [clientRequestId], reason: 'vv' }),
    ).toEqual({ matched: 1, removed: 30 });
    expect(await h.balance(userId)).toBe(0);
    await h.expectInvariants(userId);
  });
});

describe('ST blockOrder — both outcomes of the unique belt and the rethrow', () => {
  it('ST-14: first block writes a zero row (true), second finds the id taken (false)', async () => {
    const externalId = h.id('order');
    expect(await service.blockOrder({ userId, externalId, reason: 'vv' })).toBe(true);
    expect(await service.blockOrder({ userId, externalId, reason: 'vv' })).toBe(false);
    expect(await service.isOrderRecorded(externalId)).toBe(true);
    expect(await h.ledger(userId)).toEqual([{ type: 'PURCHASE', amount: 0 }]);
  });

  // credits.service.ts:538 `isUniqueViolation(error)` false → line 541 rethrow
  it('ST-15: a foreign-key failure (unknown user) is rethrown, not reported as "already recorded"', async () => {
    const externalId = h.id('order');
    await expect(service.blockOrder({ userId: GHOST, externalId, reason: 'vv' })).rejects.toMatchObject(
      { code: 'P2003' },
    );
    expect(await service.isOrderRecorded(externalId)).toBe(false);
  });
});

describe('ST expireDueCredits — scope option and the race branches', () => {
  // credits.service.ts:586 `options.userIds !== undefined` false → whole table
  it('ST-16: without a scope the sweep covers every user', async () => {
    const other = await h.newUser('other');
    await h.seedLot(userId, 10, YESTERDAY);
    await h.seedLot(other, 20, YESTERDAY);
    expect(await service.expireDueCredits()).toBeGreaterThanOrEqual(2);
    expect(await h.balance(userId)).toBe(0);
    expect(await h.balance(other)).toBe(0);
  });

  // credits.service.ts:586 true branch
  it('ST-17: with a scope only the listed users are swept', async () => {
    const other = await h.newUser('other');
    await h.seedLot(userId, 10, YESTERDAY);
    await h.seedLot(other, 20, YESTERDAY);
    expect(await service.expireDueCredits({ userIds: [userId] })).toBe(1);
    expect(await h.balance(userId)).toBe(0);
    expect(await h.balance(other)).toBe(20);
  });

  // A stubbed client is the only way to reach these two branches deterministically: they exist
  // for a row that changes BETWEEN the unlocked read and the lock.
  const stubbedSweep = (lockResult: { credits: number }[]): CreditsService => {
    const tx = {
      user: { updateManyAndReturn: () => Promise.resolve(lockResult) },
      creditLot: { findMany: () => Promise.resolve([]) },
    };
    const stub = {
      creditLot: { findMany: () => Promise.resolve([{ userId: 'raced' }]) },
      $transaction: (fn: (t: typeof tx) => Promise<number>) => fn(tx),
    };
    return new CreditsService(stub as unknown as PrismaClient, h.logger, {
      creditValidityDays: VALIDITY_DAYS,
    });
  };

  // credits.service.ts:596 `locked === null`
  it('ST-18: the user row disappeared before the lock → skipped, counted as 0', async () => {
    expect(await stubbedSweep([]).expireDueCredits()).toBe(0);
  });

  // credits.service.ts:598 `removed > 0` false
  it('ST-19: another transaction already expired the lot before the lock → not counted twice', async () => {
    expect(await stubbedSweep([{ credits: 0 }]).expireDueCredits()).toBe(0);
  });
});

describe('ST takeFromLots — broken invariant is detected', () => {
  // credits.service.ts:710 `left > 0`
  it('ST-20: a balance that the lots do not cover fails loudly and rolls back', async () => {
    await h.seedLot(userId, 5);
    await prisma.user.update({ where: { id: userId }, data: { credits: 12 } }); // corrupt on purpose
    const attempt = h.charge(userId, 8, h.id('gen'));
    await expect(attempt).rejects.toBeInstanceOf(UnexpectedError);
    await expect(attempt).rejects.toThrow('Credit lots do not cover the balance');
    expect(await h.balance(userId)).toBe(12);
    expect(await h.lots(userId)).toMatchObject([{ remaining: 5 }]);
  });
});

describe('ST auditBalances — scope branches and the mismatch counter', () => {
  // credits.service.ts:737-738 `options.userIds === undefined` → Prisma.empty
  it('ST-21: without a scope the audit scans all users and finds the corrupted one', async () => {
    await h.seedLot(userId, 5);
    await prisma.user.update({ where: { id: userId }, data: { credits: 12 } });
    const found = await measured.auditBalances();
    expect(found).toContainEqual({ userId, credits: 12, lots: 5, ledger: 5 });
    expect(metrics.creditLedgerMismatch.inc).toHaveBeenCalledWith(found.length);
  });

  // credits.service.ts:739 `options.userIds.length > 0` false → ['']
  it('ST-22: an EMPTY scope means "nobody", not "everybody"', async () => {
    await h.seedLot(userId, 5);
    await prisma.user.update({ where: { id: userId }, data: { credits: 12 } });
    expect(await measured.auditBalances({ userIds: [] })).toEqual([]);
    expect(metrics.creditLedgerMismatch.inc).not.toHaveBeenCalled();
  });
});

describe('ST plan-periods.service — refund races with the payment', () => {
  // plan-periods.service.ts:227 `blocked` false → 'unlinked'
  it('ST-23: payment recorded between the lookup and the block → reported as unlinked', async () => {
    const periods = new PlanPeriodsService(prisma, h.logger, service);
    const orderId = h.id('order');
    // The payment that "arrives in between": its row exists, but the lookup just before it saw nothing.
    await prisma.creditTransaction.create({
      data: { userId, amount: 0, type: 'PURCHASE', reason: 'raced-payment', idempotencyKey: orderId },
    });
    vi.spyOn(service, 'isOrderRecorded').mockResolvedValueOnce(false);

    expect(await periods.refundOrder(orderId, { userId })).toEqual({
      orderSeen: 'unlinked',
      periodClosed: false,
      creditsRemoved: 0,
    });
  });

  // plan-periods.service.ts:108 `balance === null` with an overlapping period present
  it('ST-24: redelivery of an order while another period runs is not counted as an anomaly again', async () => {
    const anomaly = vi.fn();
    const periods = new PlanPeriodsService(prisma, h.logger, service, {
      purchaseAnomaly: { inc: anomaly },
    } as unknown as MetricsRegistry);
    const order = (orderId: string) => ({
      orderId,
      userId,
      subscriptionId: 'sub-vv',
      packageSlug: 'plan-hobby-yearly',
      creditsPerGrant: 160,
      months: 12,
      source: 'product' as const,
    });
    const second = h.id('order');
    await periods.open(order(h.id('order')));
    await periods.open(order(second));
    expect(anomaly).toHaveBeenCalledTimes(1);
    expect(await periods.open(order(second))).toBeNull();
    expect(anomaly).toHaveBeenCalledTimes(1);
  });
});

// SEN4013 V&V project — MODEL-BASED tests.
//
// Part A: state-transition testing of ONE credit lot. The model:
//
//   states   FULL     remaining = granted, not expired
//            PARTIAL  0 < remaining < granted, not expired
//            EMPTY    remaining = 0, not expired
//            DUE      expired, remaining > 0  (expired but not yet removed)
//            CLOSED   expired, remaining = 0  (terminal)
//
//   events   grant · charge (part / all) · refund · time passes · settle (sweep or any
//            balance-changing operation) · void (order refunded) · forfeit (account closed)
//
// Every transition of the model is exercised at least once (SM-01…SM-13), followed by the
// events that must NOT change the state (SM-14…SM-19).
//
// Part B: random operation sequences checked against an executable reference model (MB-…).
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { InsufficientCreditsError } from '@vispho/core-errors';
import { createHarness, DAY } from './vv-helpers.js';

const h = createHarness('vv-state');
const { prisma, service } = h;

type LotState = 'FULL' | 'PARTIAL' | 'EMPTY' | 'DUE' | 'CLOSED';

let userId: string;
let orderId: string;

beforeEach(async () => {
  await h.clean();
  userId = await h.newUser('state');
  orderId = h.id('order');
});

afterAll(async () => {
  await h.close();
});

/** T-grant: the lot under test, opened by a payment of 10 credits. */
const open = (): Promise<number | null> =>
  service.purchaseGrant({ userId, credits: 10, packageSlug: 'pack', externalId: orderId, source: 'product' });

async function state(): Promise<LotState> {
  const lot = await prisma.creditLot.findFirstOrThrow({
    where: { transaction: { idempotencyKey: orderId } },
  });
  const expired = lot.expiresAt !== null && lot.expiresAt.getTime() <= Date.now();
  if (expired) {
    return lot.remaining > 0 ? 'DUE' : 'CLOSED';
  }
  if (lot.remaining === lot.granted) {
    return 'FULL';
  }
  return lot.remaining === 0 ? 'EMPTY' : 'PARTIAL';
}

const timePasses = (): Promise<unknown> =>
  prisma.creditLot.updateMany({
    where: { transaction: { idempotencyKey: orderId } },
    data: { expiresAt: new Date(Date.now() - DAY) },
  });
const sweep = (): Promise<number> => service.expireDueCredits({ userIds: [userId] });
const voidOrder = (): Promise<{ matched: number; removed: number }> =>
  service.voidGrants({ externalIds: [orderId], clientRequestIds: [], reason: 'order-refunded' });
const types = async (): Promise<string[]> => (await h.ledger(userId)).map((row) => row.type);

describe('SM lot life cycle — every transition of the model', () => {
  it('SM-01: (none) --grant--> FULL', async () => {
    await open();
    expect(await state()).toBe('FULL');
    await h.expectInvariants(userId);
  });

  it('SM-02: FULL --charge part--> PARTIAL', async () => {
    await open();
    await h.charge(userId, 4, h.id('gen'));
    expect(await state()).toBe('PARTIAL');
    await h.expectInvariants(userId);
  });

  it('SM-03: FULL --charge all--> EMPTY', async () => {
    await open();
    await h.charge(userId, 10, h.id('gen'));
    expect(await state()).toBe('EMPTY');
    await h.expectInvariants(userId);
  });

  it('SM-04: PARTIAL --charge rest--> EMPTY', async () => {
    await open();
    await h.charge(userId, 4, h.id('gen'));
    await h.charge(userId, 6, h.id('gen'));
    expect(await state()).toBe('EMPTY');
    await h.expectInvariants(userId);
  });

  it('SM-05: PARTIAL --refund--> FULL', async () => {
    await open();
    const generationId = h.id('gen');
    await h.charge(userId, 4, generationId);
    await service.refundForGeneration(generationId);
    expect(await state()).toBe('FULL');
    await h.expectInvariants(userId);
  });

  it('SM-06: EMPTY --refund of one of two charges--> PARTIAL', async () => {
    await open();
    const first = h.id('gen');
    await h.charge(userId, 4, first);
    await h.charge(userId, 6, h.id('gen'));
    await service.refundForGeneration(first);
    expect(await state()).toBe('PARTIAL');
    expect(await h.balance(userId)).toBe(4);
    await h.expectInvariants(userId);
  });

  it('SM-07: FULL --time passes--> DUE (still in the stored balance, no longer shown)', async () => {
    await open();
    await timePasses();
    expect(await state()).toBe('DUE');
    expect(await h.balance(userId)).toBe(10);
    expect((await service.getBalance(userId)).credits).toBe(0);
  });

  it('SM-08: PARTIAL --time passes--> DUE --sweep--> CLOSED (only the rest expires)', async () => {
    await open();
    await h.charge(userId, 4, h.id('gen'));
    await timePasses();
    expect(await state()).toBe('DUE');
    expect(await sweep()).toBe(1);
    expect(await state()).toBe('CLOSED');
    expect(await h.ledger(userId)).toEqual([
      { type: 'PURCHASE', amount: 10 },
      { type: 'CONSUME', amount: -4 },
      { type: 'EXPIRE', amount: -6 },
    ]);
    await h.expectInvariants(userId);
  });

  it('SM-09: DUE --settle by a charge on another lot--> CLOSED', async () => {
    await open();
    await timePasses();
    await h.seedLot(userId, 5); // a second, living lot
    await h.charge(userId, 3, h.id('gen'));
    expect(await state()).toBe('CLOSED');
    expect(await h.balance(userId)).toBe(2);
    await h.expectInvariants(userId);
  });

  it('SM-10: EMPTY --time passes--> CLOSED without any EXPIRE movement', async () => {
    await open();
    await h.charge(userId, 10, h.id('gen'));
    await timePasses();
    expect(await state()).toBe('CLOSED');
    expect(await sweep()).toBe(0);
    expect(await types()).toEqual(['PURCHASE', 'CONSUME']);
    await h.expectInvariants(userId);
  });

  it('SM-11: FULL --void--> CLOSED (the whole lot is removed)', async () => {
    await open();
    expect(await voidOrder()).toEqual({ matched: 1, removed: 10 });
    expect(await state()).toBe('CLOSED');
    expect(await h.balance(userId)).toBe(0);
    await h.expectInvariants(userId);
  });

  it('SM-12: PARTIAL --void--> CLOSED (spent credits are not asked back)', async () => {
    await open();
    await h.charge(userId, 4, h.id('gen'));
    expect(await voidOrder()).toEqual({ matched: 1, removed: 6 });
    expect(await state()).toBe('CLOSED');
    expect(await h.balance(userId)).toBe(0);
    await h.expectInvariants(userId);
  });

  it('SM-13: FULL --forfeit--> EMPTY (account closed: one CONSUME for everything)', async () => {
    await open();
    expect(
      await prisma.$transaction((tx) => service.forfeitAll(tx, { userId, reason: 'account-deleted' })),
    ).toBe(10);
    expect(await state()).toBe('EMPTY');
    expect(await types()).toEqual(['PURCHASE', 'CONSUME']);
    await h.expectInvariants(userId);
  });
});

describe('SM lot life cycle — events that must not move the lot', () => {
  it('SM-14: DUE cannot be charged; the rejected charge leaves the lot DUE (rollback)', async () => {
    await open();
    await timePasses();
    await expect(h.charge(userId, 1, h.id('gen'))).rejects.toBeInstanceOf(InsufficientCreditsError);
    expect(await state()).toBe('DUE');
    expect(await types()).toEqual(['PURCHASE']);
  });

  it('SM-15: CLOSED --refund--> CLOSED (the returned share expires in the same transaction)', async () => {
    await open();
    const generationId = h.id('gen');
    await h.charge(userId, 4, generationId);
    await timePasses();
    await sweep();
    expect(await state()).toBe('CLOSED');

    await service.refundForGeneration(generationId);
    expect(await state()).toBe('CLOSED');
    expect(await h.balance(userId)).toBe(0);
    expect(await types()).toEqual(['PURCHASE', 'CONSUME', 'EXPIRE', 'REFUND', 'EXPIRE']);
    await h.expectInvariants(userId);
  });

  it('SM-16: CLOSED --void--> CLOSED (idempotent: matched, nothing left to remove)', async () => {
    await open();
    await voidOrder();
    expect(await voidOrder()).toEqual({ matched: 1, removed: 0 });
    expect(await state()).toBe('CLOSED');
    expect(await types()).toEqual(['PURCHASE', 'EXPIRE']);
  });

  it('SM-17: CLOSED --sweep--> CLOSED (nothing is expired twice)', async () => {
    await open();
    await timePasses();
    expect(await sweep()).toBe(1);
    expect(await sweep()).toBe(0);
    expect(await types()).toEqual(['PURCHASE', 'EXPIRE']);
  });

  it('SM-18: FULL --refund of the same generation twice--> the second refund is a no-op', async () => {
    await open();
    const generationId = h.id('gen');
    await h.charge(userId, 4, generationId);
    await service.refundForGeneration(generationId);
    await service.refundForGeneration(generationId);
    expect(await state()).toBe('FULL');
    expect(await types()).toEqual(['PURCHASE', 'CONSUME', 'REFUND']);
    await h.expectInvariants(userId);
  });

  it('SM-19: DUE --forfeit--> the expired rest is removed too, the balance ends at 0', async () => {
    await open();
    await h.charge(userId, 4, h.id('gen'));
    await timePasses();
    expect(
      await prisma.$transaction((tx) => service.forfeitAll(tx, { userId, reason: 'account-deleted' })),
    ).toBe(6);
    expect(await state()).toBe('CLOSED');
    expect(await h.balance(userId)).toBe(0);
    await h.expectInvariants(userId);
  });
});

// ---------------------------------------------------------------------------------------------
// Part B — random sequences against a reference model
// ---------------------------------------------------------------------------------------------

/** Deterministic PRNG (mulberry32): a failing sequence can be replayed from its seed. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ModelLot {
  id: string;
  remaining: number;
  expiresAt: number | null;
  createdAt: number;
  expired: boolean;
  key: string | null;
}

/**
 * The reference model: a list of lots and, per generation, what it took from which lot.
 * It implements the documented rules independently of the service:
 * spend soonest-expiring first (never-expiring last), refunds go back to the lots they came
 * from, an expired or voided lot loses its rest and anything later returned to it.
 */
class Model {
  lots: ModelLot[] = [];
  taken = new Map<string, { lot: ModelLot; amount: number }[]>();
  refunded = new Set<string>();

  spendable(): number {
    return this.live().reduce((sum, lot) => sum + lot.remaining, 0);
  }

  live(): ModelLot[] {
    return this.lots
      .filter((lot) => !lot.expired && lot.remaining > 0)
      .sort(
        (a, b) =>
          (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) ||
          a.createdAt - b.createdAt ||
          (a.id < b.id ? -1 : 1),
      );
  }

  take(amount: number, generationId?: string): void {
    const parts: { lot: ModelLot; amount: number }[] = [];
    let left = amount;
    for (const lot of this.live()) {
      if (left === 0) {
        break;
      }
      const part = Math.min(lot.remaining, left);
      lot.remaining -= part;
      left -= part;
      parts.push({ lot, amount: part });
    }
    if (generationId !== undefined) {
      this.taken.set(generationId, parts);
    }
  }

  refund(generationId: string): void {
    if (this.refunded.has(generationId)) {
      return;
    }
    this.refunded.add(generationId);
    for (const part of this.taken.get(generationId) ?? []) {
      if (!part.lot.expired) {
        part.lot.remaining += part.amount;
      }
    }
  }

  close(lot: ModelLot): void {
    lot.expired = true;
    lot.remaining = 0;
  }
}

describe('MB random operation sequences against the reference model', () => {
  const STEPS = 60;

  it.each([[20261207], [4013], [2368567]])(`MB seed %i: ${STEPS} random operations`, async (seed) => {
    const random = prng(seed);
    const int = (min: number, max: number): number => min + Math.floor(random() * (max - min + 1));
    const model = new Model();
    const generations: string[] = [];
    const trace: string[] = [];

    /** Adds the lot the service just opened to the model (expiry is read, never chosen). */
    const adopt = async (key: string | null): Promise<void> => {
      const known = new Set(model.lots.map((lot) => lot.id));
      const rows = await prisma.creditLot.findMany({ where: { userId } });
      for (const row of rows.filter((r) => !known.has(r.id))) {
        model.lots.push({
          id: row.id,
          remaining: row.remaining,
          expiresAt: row.expiresAt?.getTime() ?? null,
          createdAt: row.createdAt.getTime(),
          expired: false,
          key,
        });
      }
    };

    await h.seedLot(userId, 25); // legacy never-expiring balance
    await adopt(null);

    for (let step = 0; step < STEPS; step++) {
      const pick = int(1, 100);
      if (pick <= 15) {
        const amount = int(1, 30);
        trace.push(`grant ${amount}`);
        await service.grant({ userId, amount, reason: 'mb' });
        await adopt(null);
      } else if (pick <= 30) {
        const amount = int(1, 30);
        const key = h.id('mb-order');
        trace.push(`purchase ${amount}`);
        await service.purchaseGrant({ userId, credits: amount, packageSlug: 'p', externalId: key, source: 'product' });
        await adopt(key);
      } else if (pick <= 60) {
        const amount = int(1, 25);
        const generationId = h.id('mb-gen');
        const affordable = amount <= model.spendable();
        trace.push(`charge ${amount} (${affordable ? 'ok' : 'insufficient'})`);
        const attempt = h.charge(userId, amount, generationId);
        if (affordable) {
          await attempt;
          model.take(amount, generationId);
          generations.push(generationId);
        } else {
          await expect(attempt, trace.join(' · ')).rejects.toBeInstanceOf(InsufficientCreditsError);
        }
      } else if (pick <= 72 && generations.length > 0) {
        const generationId = generations[int(0, generations.length - 1)] as string;
        trace.push('refund');
        await service.refundForGeneration(generationId);
        model.refund(generationId);
      } else if (pick <= 80) {
        const amount = int(1, 15);
        const affordable = amount <= model.spendable();
        trace.push(`correction -${amount} (${affordable ? 'ok' : 'insufficient'})`);
        const attempt = service.grant({ userId, amount: -amount, reason: 'mb' });
        if (affordable) {
          await attempt;
          model.take(amount);
        } else {
          await expect(attempt, trace.join(' · ')).rejects.toBeInstanceOf(InsufficientCreditsError);
        }
      } else if (pick <= 90) {
        const candidates = model.lots.filter((lot) => !lot.expired && lot.expiresAt !== null);
        const lot = candidates[int(0, Math.max(candidates.length - 1, 0))];
        if (lot !== undefined) {
          trace.push('a lot reaches its expiry');
          await prisma.creditLot.update({
            where: { id: lot.id },
            data: { expiresAt: new Date(Date.now() - DAY) },
          });
          model.close(lot);
        }
      } else if (pick <= 95) {
        trace.push('sweep');
        await service.expireDueCredits({ userIds: [userId] });
      } else {
        const candidates = model.lots.filter((lot) => lot.key !== null && !lot.expired);
        const lot = candidates[int(0, Math.max(candidates.length - 1, 0))];
        if (lot !== undefined) {
          trace.push('void an order');
          await service.voidGrants({ externalIds: [lot.key as string], clientRequestIds: [], reason: 'mb' });
          model.close(lot);
        }
      }

      const history = `seed ${seed}, step ${step}: ${trace.join(' · ')}`;
      expect((await service.getBalance(userId)).credits, history).toBe(model.spendable());
    }

    // Settle whatever is still due, then the stored state must equal the model lot by lot.
    await service.expireDueCredits({ userIds: [userId] });
    const stored = await prisma.creditLot.findMany({ where: { userId } });
    const expected = new Map(model.lots.map((lot) => [lot.id, lot.remaining]));
    expect(stored).toHaveLength(model.lots.length);
    for (const lot of stored) {
      expect(lot.remaining, `lot ${lot.id} after ${trace.join(' · ')}`).toBe(expected.get(lot.id));
    }
    expect(await h.balance(userId)).toBe(model.spendable());
    await h.expectInvariants(userId);
  });
});

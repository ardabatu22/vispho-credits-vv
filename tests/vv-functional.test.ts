// SEN4013 V&V project — FUNCTIONAL (black-box) tests: equivalence partitioning (EP) and
// boundary value analysis (BVA). Test ids (FT-…) are the ones used in the project report.
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { InsufficientCreditsError, ValidationError } from '@vispho/core-errors';
import { addMonths } from '../src/add-months.js';
import { CreditsService } from '../src/credits.service.js';
import { PlanPeriodsService } from '../src/plan-periods.service.js';
import { createHarness, DAY, VALIDITY_DAYS } from './vv-helpers.js';

const h = createHarness('vv-functional');
const { prisma, service } = h;
const periods = new PlanPeriodsService(prisma, h.logger, service);

let userId: string;

beforeEach(async () => {
  await h.clean();
  userId = await h.newUser('functional');
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await h.close();
});

const iso = (date: Date): string => date.toISOString();

// ---------------------------------------------------------------------------------------------
// addMonths(date, months) — pure function, no database
// ---------------------------------------------------------------------------------------------
describe('FT-AM addMonths — boundary values of the day of month', () => {
  it.each([
    // id, start, months, expected, why
    ['FT-AM-01', '2027-01-28T10:00:00.000Z', 1, '2027-02-28T10:00:00.000Z', 'day 28 exists in Feb'],
    ['FT-AM-02', '2027-01-29T10:00:00.000Z', 1, '2027-02-28T10:00:00.000Z', 'day 29, non-leap Feb → 28'],
    ['FT-AM-03', '2027-01-30T10:00:00.000Z', 1, '2027-02-28T10:00:00.000Z', 'day 30 → 28'],
    ['FT-AM-04', '2027-01-31T10:00:00.000Z', 1, '2027-02-28T10:00:00.000Z', 'day 31 → 28'],
    ['FT-AM-05', '2028-01-28T10:00:00.000Z', 1, '2028-02-28T10:00:00.000Z', 'leap year, day 28 kept'],
    ['FT-AM-06', '2028-01-29T10:00:00.000Z', 1, '2028-02-29T10:00:00.000Z', 'leap year, day 29 exists'],
    ['FT-AM-07', '2028-01-30T10:00:00.000Z', 1, '2028-02-29T10:00:00.000Z', 'leap year, day 30 → 29'],
    ['FT-AM-08', '2028-01-31T10:00:00.000Z', 1, '2028-02-29T10:00:00.000Z', 'leap year, day 31 → 29'],
    ['FT-AM-09', '2027-03-30T10:00:00.000Z', 1, '2027-04-30T10:00:00.000Z', 'day 30 exists in a 30-day month'],
    ['FT-AM-10', '2027-03-31T10:00:00.000Z', 1, '2027-04-30T10:00:00.000Z', 'day 31 → 30 in a 30-day month'],
    ['FT-AM-11', '2027-07-31T10:00:00.000Z', 1, '2027-08-31T10:00:00.000Z', '31 → 31, no clamp'],
  ])('%s: %s + %i month(s) = %s (%s)', (_id, start, months, expected) => {
    expect(iso(addMonths(new Date(start), months))).toBe(expected);
  });
});

describe('FT-AM addMonths — equivalence classes of the month count and year boundaries', () => {
  it.each([
    ['FT-AM-12', '2027-05-31T10:00:00.000Z', 0, '2027-05-31T10:00:00.000Z', 'zero months is the identity'],
    ['FT-AM-13', '2026-12-31T10:00:00.000Z', 1, '2027-01-31T10:00:00.000Z', 'December → January crosses the year'],
    ['FT-AM-14', '2026-11-30T10:00:00.000Z', 3, '2027-02-28T10:00:00.000Z', 'crosses the year and clamps'],
    ['FT-AM-15', '2028-02-29T10:00:00.000Z', 12, '2029-02-28T10:00:00.000Z', 'leap day + 1 year → Feb 28'],
    ['FT-AM-16', '2024-02-29T10:00:00.000Z', 48, '2028-02-29T10:00:00.000Z', 'leap day + 4 years → leap day'],
    ['FT-AM-17', '2096-02-29T10:00:00.000Z', 48, '2100-02-28T10:00:00.000Z', '2100 is not a leap year'],
    ['FT-AM-18', '2027-03-31T10:00:00.000Z', -1, '2027-02-28T10:00:00.000Z', 'negative month count, clamps'],
    ['FT-AM-19', '2027-01-15T10:00:00.000Z', -1, '2026-12-15T10:00:00.000Z', 'negative count crosses the year back'],
    ['FT-AM-20', '2027-01-31T10:00:00.000Z', 25, '2029-02-28T10:00:00.000Z', 'more than two years'],
  ])('%s: %s + %i month(s) = %s (%s)', (_id, start, months, expected) => {
    expect(iso(addMonths(new Date(start), months))).toBe(expected);
  });

  it('FT-AM-21: the time of day is kept at both ends of the day', () => {
    expect(iso(addMonths(new Date('2027-01-31T00:00:00.000Z'), 1))).toBe('2027-02-28T00:00:00.000Z');
    expect(iso(addMonths(new Date('2027-01-31T23:59:59.999Z'), 1))).toBe('2027-02-28T23:59:59.999Z');
  });

  it('FT-AM-22: twelve monthly steps from the START never drift (Jan 31 yearly plan)', () => {
    const start = new Date('2027-01-31T08:00:00.000Z');
    const days = Array.from({ length: 12 }, (_, i) => addMonths(start, i + 1).getUTCDate());
    //            Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec Jan
    expect(days).toEqual([28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31, 31]);
  });

  it('FT-AM-23: the input date object is not modified', () => {
    const start = new Date('2027-01-31T10:00:00.000Z');
    addMonths(start, 1);
    expect(iso(start)).toBe('2027-01-31T10:00:00.000Z');
  });
});

// ---------------------------------------------------------------------------------------------
// charge — amount against the spendable balance
// ---------------------------------------------------------------------------------------------
describe('FT-CH charge — boundary values of amount vs. balance (balance = 10)', () => {
  it.each([
    ['FT-CH-01', 1, 9, 'minimum valid amount'],
    ['FT-CH-02', 9, 1, 'just below the balance'],
    ['FT-CH-03', 10, 0, 'exactly the balance'],
  ])('%s: charging %i leaves %i (%s)', async (_id, amount, left) => {
    await h.seedLot(userId, 10);
    await h.charge(userId, amount, h.id('gen'));
    expect(await h.balance(userId)).toBe(left);
    await h.expectInvariants(userId);
  });

  it.each([
    ['FT-CH-04', 11, 'just above the balance'],
    ['FT-CH-05', 1000, 'far above the balance'],
  ])('%s: charging %i is rejected and nothing is written (%s)', async (_id, amount) => {
    await h.seedLot(userId, 10);
    const attempt = h.charge(userId, amount, h.id('gen'));
    await expect(attempt).rejects.toBeInstanceOf(InsufficientCreditsError);
    await expect(attempt).rejects.toMatchObject({ required: amount, available: 10 });
    expect(await h.balance(userId)).toBe(10);
    expect(await h.ledger(userId)).toEqual([{ type: 'GRANT', amount: 10 }]);
    await h.expectInvariants(userId);
  });

  it('FT-CH-06: balance 0, charging 1 is rejected with available = 0', async () => {
    await expect(h.charge(userId, 1, h.id('gen'))).rejects.toMatchObject({
      required: 1,
      available: 0,
    });
    expect(await h.ledger(userId)).toEqual([]);
  });

  it('FT-CH-07: balance 1, charging 1 succeeds (smallest non-empty account)', async () => {
    await h.seedLot(userId, 1);
    await h.charge(userId, 1, h.id('gen'));
    expect(await h.balance(userId)).toBe(0);
    await h.expectInvariants(userId);
  });

  it('FT-CH-08: amount 0 is a valid class of its own — no movement at all', async () => {
    await h.seedLot(userId, 10);
    await h.charge(userId, 0, h.id('gen'));
    expect(await h.balance(userId)).toBe(10);
    expect(await h.ledger(userId)).toEqual([{ type: 'GRANT', amount: 10 }]);
  });

  it('FT-CH-09: the same generation cannot be charged twice', async () => {
    await h.seedLot(userId, 10);
    const generationId = h.id('gen');
    await h.charge(userId, 3, generationId);
    await expect(h.charge(userId, 3, generationId)).rejects.toThrow();
    expect(await h.balance(userId)).toBe(7);
    await h.expectInvariants(userId);
  });
});

describe('FT-CH charge — invalid equivalence classes of the amount', () => {
  it('FT-CH-10: a NEGATIVE amount must not create credits (partly spent lot)', async () => {
    await h.seedLot(userId, 10);
    await h.charge(userId, 4, h.id('gen')); // balance 6, lot 6/10
    await expect(h.charge(userId, -3, h.id('gen'))).rejects.toBeInstanceOf(ValidationError);
    expect(await h.balance(userId)).toBe(6);
    await h.expectInvariants(userId);
  });

  it('FT-CH-11: a NEGATIVE amount is rejected as invalid input (untouched lot)', async () => {
    await h.seedLot(userId, 10);
    await expect(h.charge(userId, -3, h.id('gen'))).rejects.toBeInstanceOf(ValidationError);
    expect(await h.balance(userId)).toBe(10);
    await h.expectInvariants(userId);
  });

  it('FT-CH-12: a fractional amount is rejected and nothing is written', async () => {
    await h.seedLot(userId, 10);
    await expect(h.charge(userId, 1.5, h.id('gen'))).rejects.toBeInstanceOf(ValidationError);
    expect(await h.balance(userId)).toBe(10);
    await h.expectInvariants(userId);
  });
});

// ---------------------------------------------------------------------------------------------
// grant — signed amount
// ---------------------------------------------------------------------------------------------
describe('FT-GR grant — equivalence classes and boundaries of the signed amount', () => {
  it('FT-GR-01: smallest positive grant (+1) opens a lot of 1', async () => {
    expect(await service.grant({ userId, amount: 1, reason: 'vv' })).toBe(1);
    expect(await h.lots(userId)).toMatchObject([{ granted: 1, remaining: 1 }]);
    await h.expectInvariants(userId);
  });

  it('FT-GR-02: amount 0 is rejected with ValidationError', async () => {
    await expect(service.grant({ userId, amount: 0, reason: 'vv' })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await h.ledger(userId)).toEqual([]);
  });

  it.each([
    ['FT-GR-03', -1, 9, 'smallest correction'],
    ['FT-GR-04', -9, 1, 'just above an empty balance'],
    ['FT-GR-05', -10, 0, 'exactly down to 0'],
  ])('%s: correction %i on balance 10 leaves %i (%s)', async (_id, amount, left) => {
    await h.seedLot(userId, 10);
    expect(await service.grant({ userId, amount, reason: 'vv' })).toBe(left);
    await h.expectInvariants(userId);
  });

  it('FT-GR-06: correction -11 on balance 10 is rejected (balance never below 0)', async () => {
    await h.seedLot(userId, 10);
    await expect(service.grant({ userId, amount: -11, reason: 'vv' })).rejects.toMatchObject({
      required: 11,
      available: 10,
    });
    expect(await h.balance(userId)).toBe(10);
    await h.expectInvariants(userId);
  });

  it('FT-GR-07: correction -1 on an empty balance is rejected', async () => {
    await expect(service.grant({ userId, amount: -1, reason: 'vv' })).rejects.toBeInstanceOf(
      InsufficientCreditsError,
    );
  });

  it('FT-GR-08: largest 32-bit balance is reachable, one more credit is rejected cleanly', async () => {
    const MAX = 2_147_483_647;
    expect(await service.grant({ userId, amount: MAX, reason: 'vv' })).toBe(MAX);
    await expect(service.grant({ userId, amount: 1, reason: 'vv' })).rejects.toThrow();
    expect(await h.balance(userId)).toBe(MAX);
    await h.expectInvariants(userId);
  });

  it('FT-GR-09: same clientRequestId twice → applied once, current balance returned', async () => {
    const clientRequestId = h.id('req');
    expect(await service.grant({ userId, amount: 5, reason: 'vv', clientRequestId })).toBe(5);
    expect(await service.grant({ userId, amount: 5, reason: 'vv', clientRequestId })).toBe(5);
    expect(await h.ledger(userId)).toEqual([{ type: 'GRANT', amount: 5 }]);
    await h.expectInvariants(userId);
  });

  it('FT-GR-11: a fractional grant is rejected and nothing is written', async () => {
    await expect(service.grant({ userId, amount: 1.5, reason: 'vv' })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await h.ledger(userId)).toEqual([]);
  });

  it('FT-GR-10: a correction that depends on EXPIRED credits is rejected', async () => {
    await h.seedLot(userId, 10, new Date(Date.now() - DAY));
    await expect(service.grant({ userId, amount: -1, reason: 'vv' })).rejects.toMatchObject({
      required: 1,
      available: 0,
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Expiry — the instant a lot stops being spendable
// ---------------------------------------------------------------------------------------------
describe('FT-EX expiry — boundary values around the expiry instant T', () => {
  const T = new Date('2030-06-15T12:00:00.000Z');
  const at = (offsetMs: number): void => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(T.getTime() + offsetMs));
  };

  it('FT-EX-01: at T − 1 ms the lot is shown and spendable', async () => {
    await h.seedLot(userId, 10, T);
    at(-1);
    expect(await service.getBalance(userId)).toEqual({
      credits: 10,
      expiring: [{ amount: 10, expiresAt: T }],
    });
    await h.charge(userId, 10, h.id('gen'));
    expect(await h.balance(userId)).toBe(0);
  });

  it('FT-EX-02: exactly at T the lot is no longer shown and no longer spendable', async () => {
    await h.seedLot(userId, 10, T);
    at(0);
    expect(await service.getBalance(userId)).toEqual({ credits: 0, expiring: [] });
    await expect(h.charge(userId, 1, h.id('gen'))).rejects.toMatchObject({ available: 0 });
  });

  it('FT-EX-03: at T + 1 ms the lot is expired; the sweep removes it with one EXPIRE row', async () => {
    await h.seedLot(userId, 10, T);
    at(1);
    expect(await service.expireDueCredits({ userIds: [userId] })).toBe(1);
    expect(await h.balance(userId)).toBe(0);
    expect(await h.ledger(userId)).toEqual([
      { type: 'GRANT', amount: 10 },
      { type: 'EXPIRE', amount: -10 },
    ]);
    await h.expectInvariants(userId);
  });

  it('FT-EX-04: exactly at T the sweep already removes the lot (shown and swept agree)', async () => {
    await h.seedLot(userId, 10, T);
    at(0);
    expect(await service.expireDueCredits({ userIds: [userId] })).toBe(1);
    expect(await h.balance(userId)).toBe(0);
  });

  it('FT-EX-05: at T − 1 ms the sweep does nothing', async () => {
    await h.seedLot(userId, 10, T);
    at(-1);
    expect(await service.expireDueCredits({ userIds: [userId] })).toBe(0);
    expect(await h.balance(userId)).toBe(10);
  });

  it('FT-EX-06: a never-expiring lot (legacy balance) survives any date', async () => {
    await h.seedLot(userId, 10);
    at(3650 * DAY);
    expect(await service.expireDueCredits({ userIds: [userId] })).toBe(0);
    expect(await service.getBalance(userId)).toEqual({ credits: 10, expiring: [] });
  });
});

describe('FT-VA validity period — classes of creditValidityDays', () => {
  it.each([
    ['FT-VA-01', 1],
    ['FT-VA-02', VALIDITY_DAYS],
    ['FT-VA-03', 365],
  ])('%s: a grant lives exactly %i day(s) from the moment it is given', async (_id, days) => {
    const configured = new CreditsService(prisma, h.logger, { creditValidityDays: days });
    const before = Date.now();
    await configured.grant({ userId, amount: 10, reason: 'vv' });
    const after = Date.now();
    const [lot] = await h.lots(userId);
    expect(lot?.expiresAt?.getTime()).toBeGreaterThanOrEqual(before + days * DAY);
    expect(lot?.expiresAt?.getTime()).toBeLessThanOrEqual(after + days * DAY);
  });

  it('FT-VA-04: validity 0 days — the credit is already expired when it is given', async () => {
    const configured = new CreditsService(prisma, h.logger, { creditValidityDays: 0 });
    await configured.grant({ userId, amount: 10, reason: 'vv' });
    expect((await configured.getBalance(userId)).credits).toBe(0);
    await expect(h.charge(userId, 1, h.id('gen'))).rejects.toBeInstanceOf(InsufficientCreditsError);
    await h.expectInvariants(userId);
  });
});

// ---------------------------------------------------------------------------------------------
// purchaseGrant — credit amount of a payment
// ---------------------------------------------------------------------------------------------
describe('FT-PU purchaseGrant — equivalence classes of the credit amount', () => {
  const purchase = (credits: number, externalId = h.id('order')): Promise<number | null> =>
    service.purchaseGrant({ userId, credits, packageSlug: 'pack', externalId, source: 'product' });

  it('FT-PU-01: smallest valid purchase (1 credit)', async () => {
    expect(await purchase(1)).toBe(1);
    await h.expectInvariants(userId);
  });

  it('FT-PU-02: a typical purchase adds to an existing balance', async () => {
    await h.seedLot(userId, 5);
    expect(await purchase(160)).toBe(165);
    await h.expectInvariants(userId);
  });

  it('FT-PU-03: redelivery of the same order returns null and changes nothing', async () => {
    const externalId = h.id('order');
    expect(await purchase(160, externalId)).toBe(160);
    expect(await purchase(160, externalId)).toBeNull();
    expect(await h.balance(userId)).toBe(160);
    await h.expectInvariants(userId);
  });

  it('FT-PU-04: a purchase of 0 credits is rejected as invalid input', async () => {
    await expect(purchase(0)).rejects.toBeInstanceOf(ValidationError);
    expect(await h.ledger(userId)).toEqual([]);
    expect(await h.lots(userId)).toEqual([]);
  });

  it('FT-PU-05: a purchase of negative credits is rejected as invalid input', async () => {
    await h.seedLot(userId, 10);
    await expect(purchase(-5)).rejects.toBeInstanceOf(ValidationError);
    expect(await h.balance(userId)).toBe(10);
    await h.expectInvariants(userId);
  });

  it('FT-PU-06: a purchase removes credits that had already expired before adding the new ones', async () => {
    await h.seedLot(userId, 10, new Date(Date.now() - DAY));
    expect(await purchase(20)).toBe(20);
    await h.expectInvariants(userId);
  });
});

// ---------------------------------------------------------------------------------------------
// Plan periods — months, payment time, running-period tolerance
// ---------------------------------------------------------------------------------------------
describe('FT-PP plan periods — equivalence classes and boundaries', () => {
  const order = (months: number, extra: { paidAt?: Date; creditsPerGrant?: number } = {}) => ({
    orderId: h.id('order'),
    userId,
    subscriptionId: 'sub-vv',
    packageSlug: 'plan-hobby',
    creditsPerGrant: 160,
    months,
    source: 'product' as const,
    ...extra,
  });
  const onlyPeriod = async () => {
    const all = await prisma.planPeriod.findMany({ where: { userId } });
    expect(all).toHaveLength(1);
    return all[0] as (typeof all)[number];
  };

  it.each([
    ['FT-PP-01', 1, 'monthly'],
    ['FT-PP-02', 2, 'smallest multi-month plan'],
    ['FT-PP-03', 12, 'yearly'],
  ])('%s: %i month(s) → that many grants, first one immediately (%s)', async (_id, months) => {
    const paidAt = new Date(Date.now() - 60_000);
    expect(await periods.open(order(months, { paidAt }))).toBe(160);
    const period = await onlyPeriod();
    expect(period.grantsTotal).toBe(months);
    expect(period.grantsDone).toBe(1);
    expect(period.startsAt).toEqual(paidAt);
    expect(period.endsAt).toEqual(addMonths(paidAt, months));
    expect(period.nextGrantAt).toEqual(months > 1 ? addMonths(paidAt, 1) : null);
    await h.expectInvariants(userId);
  });

  it.each([
    ['FT-PP-04', 0],
    ['FT-PP-05', -1],
  ])('%s: months = %i is rejected as invalid input and the payment is not credited', async (_id, months) => {
    await expect(periods.open(order(months))).rejects.toBeInstanceOf(ValidationError);
    expect(await h.balance(userId)).toBe(0);
    expect(await prisma.planPeriod.count({ where: { userId } })).toBe(0);
  });

  it('FT-PP-06: creditsPerGrant = 0 is rejected as invalid input', async () => {
    await expect(periods.open(order(1, { creditsPerGrant: 0 }))).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await prisma.planPeriod.count({ where: { userId } })).toBe(0);
  });

  it('FT-PP-07: a period that started on Jan 31 grants on Feb 28 and then Mar 31 (no drift)', async () => {
    const paidAt = new Date('2026-01-31T09:00:00.000Z');
    await periods.open(order(12, { paidAt }));
    expect((await onlyPeriod()).nextGrantAt).toEqual(new Date('2026-02-28T09:00:00.000Z'));

    expect(await periods.grantDue()).toBe(1);
    expect((await onlyPeriod()).nextGrantAt).toEqual(new Date('2026-03-31T09:00:00.000Z'));

    expect(await periods.grantDue()).toBe(1);
    expect((await onlyPeriod()).nextGrantAt).toEqual(new Date('2026-04-30T09:00:00.000Z'));
    expect((await onlyPeriod()).grantsDone).toBe(3);
    await h.expectInvariants(userId);
  });

  describe('running-period tolerance (24 h) — boundary on both sides', () => {
    const anomaly = vi.fn();
    const counted = new PlanPeriodsService(prisma, h.logger, service, {
      purchaseAnomaly: { inc: anomaly },
    } as never);
    const openWithEarlierPeriodEndingIn = async (ms: number): Promise<void> => {
      anomaly.mockClear();
      await counted.open(order(1));
      await prisma.planPeriod.updateMany({
        where: { userId },
        data: { endsAt: new Date(Date.now() + ms) },
      });
      await counted.open(order(1));
    };

    it('FT-PP-08: earlier period ends in 24 h − 1 min → ordinary renewal, not counted', async () => {
      await openWithEarlierPeriodEndingIn(DAY - 60_000);
      expect(anomaly).not.toHaveBeenCalled();
    });

    it('FT-PP-09: earlier period ends in 24 h + 1 min → counted as an overlapping period', async () => {
      await openWithEarlierPeriodEndingIn(DAY + 60_000);
      expect(anomaly).toHaveBeenCalledWith({ reason: 'overlapping-period' });
      expect(await h.balance(userId)).toBe(320); // still credited
    });
  });

  describe('payment time (paidAt) — classes', () => {
    it('FT-PP-10: paidAt in the future is pulled back to now', async () => {
      const before = Date.now();
      await periods.open(order(1, { paidAt: new Date(Date.now() + 10 * DAY) }));
      const period = await onlyPeriod();
      expect(period.startsAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(period.startsAt.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('FT-PP-11: paidAt omitted → the period starts now', async () => {
      const before = Date.now();
      await periods.open(order(1));
      const period = await onlyPeriod();
      expect(period.startsAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(period.startsAt.getTime()).toBeLessThanOrEqual(Date.now());
    });
  });
});

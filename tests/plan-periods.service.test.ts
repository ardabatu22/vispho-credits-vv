import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { PrismaClient } from '@vispho/database';
import { NoOpLogger } from '@vispho/core-logger';
import type { MetricsRegistry } from '@vispho/module-observability';
import { testNamespace } from '@vispho/test-utils';
import { addMonths } from '../src/add-months.js';
import { CreditsService } from '../src/credits.service.js';
import { PlanPeriodsService } from '../src/plan-periods.service.js';

/**
 * 217 — PLAN DÖNEMLERİ. Polar'ın her abonelik siparişi bir dönem açar; ilk ayın kredisi
 * ödemeyle birlikte, yıllık planın sonraki ayları zamanı gelince yazılır (Batuhan,
 * 2026-10-12: yıllık ödeme peşin, kredi her ay).
 */
const ns = testNamespace('module-billing');
const prisma = new PrismaClient();
const logger = new NoOpLogger();
const anomaly = vi.fn();
const metrics = { purchaseAnomaly: { inc: anomaly } } as unknown as MetricsRegistry;
const credits = new CreditsService(prisma, logger, { creditValidityDays: 60 });
const periods = new PlanPeriodsService(prisma, logger, credits, metrics);

const DAY = 24 * 60 * 60 * 1000;
const HOBBY = 160;

let userId: string;
let orderSeq = 0;

beforeEach(async () => {
  anomaly.mockClear();
  await ns.cleanUsers(prisma);
  const user = await prisma.user.create({
    data: { email: ns.email('periods'), passwordHash: 'x', name: 'P', role: 'USER' },
  });
  userId = user.id;
});

afterAll(async () => {
  await ns.cleanUsers(prisma);
  await prisma.$disconnect();
});

const order = (months: number, orderId = `${ns.email('order')}-${++orderSeq}`) => ({
  orderId,
  userId,
  subscriptionId: 'sub-1',
  packageSlug: months === 12 ? 'plan-hobby-yearly' : 'plan-hobby',
  creditsPerGrant: HOBBY,
  months,
  source: 'product' as const,
});

async function balance(): Promise<number> {
  return (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).credits;
}

async function onlyPeriod() {
  const all = await prisma.planPeriod.findMany({ where: { userId } });
  expect(all).toHaveLength(1);
  return all[0] as (typeof all)[number];
}

/** Sıradaki dağıtımın zamanının geldiğini taklit eder. */
const makeNextGrantDue = (): Promise<unknown> =>
  prisma.planPeriod.updateMany({
    where: { userId, nextGrantAt: { not: null } },
    data: { nextGrantAt: new Date(Date.now() - 1000) },
  });

function expectAbout(actual: Date | null, expected: Date): void {
  expect(actual).not.toBeNull();
  expect(Math.abs((actual?.getTime() ?? 0) - expected.getTime())).toBeLessThan(60_000);
}

describe('addMonths', () => {
  it('aynı güne taşır; hedef ayda o gün yoksa ayın son gününe iner', () => {
    const iso = (date: Date) => date.toISOString().slice(0, 10);
    expect(iso(addMonths(new Date('2026-10-12T09:30:00Z'), 1))).toBe('2026-11-12');
    expect(iso(addMonths(new Date('2026-10-12T09:30:00Z'), 12))).toBe('2027-10-12');
    expect(iso(addMonths(new Date('2027-01-31T09:30:00Z'), 1))).toBe('2027-02-28');
    expect(iso(addMonths(new Date('2028-01-31T09:30:00Z'), 1))).toBe('2028-02-29');
    // Başlangıçtan hesaplanınca Şubat'taki kısalma sonraki aylara TAŞINMAZ.
    expect(iso(addMonths(new Date('2027-01-31T09:30:00Z'), 2))).toBe('2027-03-31');
  });

  it('saati korur ve girdiyi değiştirmez', () => {
    const start = new Date('2026-12-15T23:45:10.123Z');
    expect(addMonths(start, 1).toISOString()).toBe('2027-01-15T23:45:10.123Z');
    expect(start.toISOString()).toBe('2026-12-15T23:45:10.123Z');
  });
});

describe('open — ödeme bir dönem açar ve ilk ayın kredisini yazar', () => {
  it('aylık plan: tek dağıtımlı dönem, kredi hemen, sırada dağıtım yok', async () => {
    const now = new Date();

    expect(await periods.open(order(1))).toBe(HOBBY);

    const period = await onlyPeriod();
    expect(period).toMatchObject({
      subscriptionId: 'sub-1',
      packageSlug: 'plan-hobby',
      creditsPerGrant: HOBBY,
      grantsTotal: 1,
      grantsDone: 1,
      nextGrantAt: null,
      endedAt: null,
    });
    expectAbout(period.endsAt, addMonths(now, 1));
    expect(await balance()).toBe(HOBBY);
  });

  it('yıllık plan: on iki dağıtımlı dönem; YALNIZ ilk ayın kredisi hemen, sıradaki bir ay sonra', async () => {
    const now = new Date();

    expect(await periods.open(order(12))).toBe(HOBBY);

    const period = await onlyPeriod();
    expect(period).toMatchObject({ grantsTotal: 12, grantsDone: 1, endedAt: null });
    expectAbout(period.nextGrantAt, addMonths(now, 1));
    expectAbout(period.endsAt, addMonths(now, 12));
    expect(await balance()).toBe(HOBBY);
  });

  it('aynı siparişin yeniden teslimi: tek dönem, tek kredi, null döner', async () => {
    const same = order(12, `${ns.email('order')}-redelivered`);
    await periods.open(same);

    expect(await periods.open(same)).toBeNull();

    await onlyPeriod();
    expect(await balance()).toBe(HOBBY);
    expect(await prisma.creditTransaction.count({ where: { userId } })).toBe(1);
  });

  it('önceki dönem SÜRERKEN gelen yeni ödeme kredilenir ama sayılır (ikinci abonelik belirtisi)', async () => {
    await periods.open(order(12));
    expect(anomaly).not.toHaveBeenCalled();

    expect(await periods.open(order(1))).toBe(HOBBY * 2);

    expect(anomaly).toHaveBeenCalledExactlyOnceWith({ reason: 'overlapping-period' });
  });

  it('REGRESYON — olağan yenileme (önceki dönem bitmek üzere) sayılmaz', async () => {
    await periods.open(order(1));
    await prisma.planPeriod.updateMany({
      where: { userId },
      data: { endsAt: new Date(Date.now() + 60 * 60 * 1000) },
    });

    await periods.open(order(1));

    expect(anomaly).not.toHaveBeenCalled();
    expect(await prisma.planPeriod.count({ where: { userId } })).toBe(2);
  });

  it('REGRESYON — erken kapanmış dönem "süren dönem" sayılmaz', async () => {
    await periods.open(order(12));
    await prisma.planPeriod.updateMany({ where: { userId }, data: { endedAt: new Date() } });

    await periods.open(order(1));

    expect(anomaly).not.toHaveBeenCalled();
  });
});

describe('open — dönemin tarihleri ÖDEME anından sayılır, webhook`un işlendiği andan değil', () => {
  it('geç teslim edilen ödemede dönem ödeme anında başlar: bir sonraki yenileme "süren dönem" sayılmaz', async () => {
    const paidAt = new Date(Date.now() - 30 * 60 * 60 * 1000);

    await periods.open({ ...order(12), paidAt });

    const period = await onlyPeriod();
    expect(period.startsAt).toEqual(paidAt);
    expect(period.endsAt).toEqual(addMonths(paidAt, 12));
    expect(period.nextGrantAt).toEqual(addMonths(paidAt, 1));
  });

  it('ileri tarihli (saat kayması) ödeme anı şimdiye çekilir', async () => {
    const before = Date.now();

    await periods.open({ ...order(1), paidAt: new Date(Date.now() + 60 * 60 * 1000) });

    expect((await onlyPeriod()).startsAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect((await onlyPeriod()).startsAt.getTime()).toBeGreaterThanOrEqual(before);
  });
});

describe('grantDue — yıllık planın sonraki ayları', () => {
  it('zamanı gelen dağıtımı yazar ve bir sonrakini BAŞLANGIÇTAN hesaplar', async () => {
    await periods.open(order(12));
    const { startsAt } = await onlyPeriod();
    await makeNextGrantDue();

    expect(await periods.grantDue()).toBe(1);

    const period = await onlyPeriod();
    expect(period.grantsDone).toBe(2);
    expect(period.nextGrantAt).toEqual(addMonths(startsAt, 2));
    expect(await balance()).toBe(HOBBY * 2);
    const grant = await prisma.creditTransaction.findFirstOrThrow({
      where: { userId, type: 'GRANT' },
    });
    expect(grant).toMatchObject({ amount: HOBBY, reason: 'plan:plan-hobby-yearly:2/12' });
  });

  it('her ayın kredisi kendi kovasında, verildiği andan itibaren geçerlilik süresi kadar yaşar', async () => {
    await periods.open(order(12));
    await makeNextGrantDue();
    const before = Date.now();

    await periods.grantDue();

    const lots = await prisma.creditLot.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
    expect(lots.map((l) => l.remaining)).toEqual([HOBBY, HOBBY]);
    expect(lots[1]?.expiresAt?.getTime()).toBeGreaterThanOrEqual(before + 60 * DAY);
  });

  it('zamanı gelmemiş dağıtım yazılmaz', async () => {
    await periods.open(order(12));

    expect(await periods.grantDue()).toBe(0);

    expect(await balance()).toBe(HOBBY);
    expect((await onlyPeriod()).grantsDone).toBe(1);
  });

  it('on ikinci dağıtımdan sonra dönem biter: sırada dağıtım kalmaz, on üçüncü yazılmaz', async () => {
    await periods.open(order(12));
    await prisma.planPeriod.updateMany({ where: { userId }, data: { grantsDone: 11 } });
    await makeNextGrantDue();

    expect(await periods.grantDue()).toBe(1);
    expect(await onlyPeriod()).toMatchObject({ grantsDone: 12, nextGrantAt: null });

    expect(await periods.grantDue()).toBe(0);
    expect(await balance()).toBe(HOBBY * 2);
  });

  it('tick başına dönem başına EN ÇOK bir dağıtım: geride kalan dönem tick tick yetişir', async () => {
    await periods.open(order(12));
    await prisma.planPeriod.updateMany({
      where: { userId },
      data: {
        startsAt: new Date(Date.now() - 100 * DAY),
        nextGrantAt: new Date(Date.now() - 70 * DAY),
      },
    });

    expect(await periods.grantDue()).toBe(1);
    expect(await periods.grantDue()).toBe(1);
    expect(await periods.grantDue()).toBe(1);
    expect(await periods.grantDue()).toBe(0);

    expect((await onlyPeriod()).grantsDone).toBe(4);
    expect(await balance()).toBe(HOBBY * 4);
  });

  /**
   * YARIŞ, tesadüfe bırakılmadan: öteki tick satırı kilitlemiş ve ayı yazmak üzereyken bu tick
   * aynı dönemi "zamanı gelmiş" görür ve kilitte bekler. Öteki commit edince koşullu UPDATE
   * satırı artık bulamamalı. (İki `grantDue`'yu `Promise.all` ile koşmak bunu ÖLÇMÜYORDU:
   * koşulsuz sayaçla da yeşil geçti.)
   */
  it('YARIŞ: kilitte bekleyen tick, öteki tick ayı yazdıktan sonra aynı ayı yazamaz', async () => {
    await periods.open(order(12));
    await makeNextGrantDue();
    const { id, startsAt } = await onlyPeriod();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const otherTick = prisma.$transaction(
      async (tx) => {
        await tx.planPeriod.update({
          where: { id },
          data: { grantsDone: 2, nextGrantAt: addMonths(startsAt, 2) },
        });
        await held;
      },
      { timeout: 15_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));

    const waiting = periods.grantDue();
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await otherTick;

    expect(await waiting).toBe(0);
    expect((await onlyPeriod()).grantsDone).toBe(2);
    expect(await balance()).toBe(HOBBY);
  });

  it('İKİNCİ KEMER: o ayın kredisi zaten yazılmışsa dağıtım düşer, sayaç ilerlemez, kredi iki kez yazılmaz', async () => {
    await periods.open(order(12));
    await makeNextGrantDue();
    const { id } = await onlyPeriod();
    await credits.grant({
      userId,
      amount: HOBBY,
      reason: 'plan:plan-hobby-yearly:2/12',
      clientRequestId: `period-${id}-2`,
    });

    await expect(periods.grantDue()).rejects.toMatchObject({ code: 'UNEXPECTED' });

    expect((await onlyPeriod()).grantsDone).toBe(1);
    expect(await balance()).toBe(HOBBY * 2);
  });

  it('bir dönem düşerse ötekilerin kredisi yine yazılır; hata sonra fırlar', async () => {
    await periods.open(order(12));
    const { id: poisoned } = await onlyPeriod();
    await credits.grant({
      userId,
      amount: 1,
      reason: 'test-poison',
      clientRequestId: `period-${poisoned}-2`,
    });
    const other = await prisma.user.create({
      data: { email: ns.email('periods-other'), passwordHash: 'x', name: 'O', role: 'USER' },
    });
    await periods.open({ ...order(12), userId: other.id });
    await prisma.planPeriod.updateMany({
      where: { userId: { in: [userId, other.id] } },
      data: { nextGrantAt: new Date(Date.now() - 1000) },
    });

    await expect(periods.grantDue()).rejects.toMatchObject({ code: 'UNEXPECTED' });

    expect((await prisma.user.findUniqueOrThrow({ where: { id: other.id } })).credits).toBe(
      HOBBY * 2,
    );
    expect(
      (await prisma.planPeriod.findUniqueOrThrow({ where: { id: poisoned } })).grantsDone,
    ).toBe(1);
  });

  it('erken kapanmış döneme dağıtım yazılmaz', async () => {
    await periods.open(order(12));
    await makeNextGrantDue();
    await prisma.planPeriod.updateMany({ where: { userId }, data: { endedAt: new Date() } });

    expect(await periods.grantDue()).toBe(0);

    expect(await balance()).toBe(HOBBY);
  });

  it('silinmiş hesaba dağıtım yazılmaz', async () => {
    await periods.open(order(12));
    await makeNextGrantDue();
    await prisma.user.update({ where: { id: userId }, data: { deletedAt: new Date() } });

    expect(await periods.grantDue()).toBe(0);

    expect(await balance()).toBe(HOBBY);
  });
});

/**
 * 217 — İADE ve HEMEN SONLANDIRMA. Sandbox'ta ölçüldü (2026-10-12): bir abonelik siparişi
 * iade edilince Polar aboneliği SÜRDÜRÜR, yani "artık kredi yazma" bilgisini iade olayından
 * biz çıkarırız; abonelik hemen sonlandırılınca `subscription.revoked` gelir.
 */
describe('refundOrder — tam iade edilen siparişin karşılığı geri alınır', () => {
  it('yıllık dönem kapanır (dağıtım durur) ve o siparişin verdiği kredilerin KALANI silinir', async () => {
    const yearly = order(12, `${ns.email('order')}-refunded-yearly`);
    await periods.open(yearly);
    await makeNextGrantDue();
    await periods.grantDue();
    await prisma.$transaction((tx) =>
      credits.charge(tx, { userId, amount: 100, generationId: 'gen-before-refund' }),
    );
    await credits.grant({ userId, amount: 7, reason: 'gift' });
    await makeNextGrantDue();

    const result = await periods.refundOrder(yearly.orderId);

    // 2 ay verildi (320), 100'ü harcandı: 220 silinir; hediyenin 7'si kalır. Harcanan geri istenmez.
    expect(result).toEqual({ orderSeen: 'linked', periodClosed: true, creditsRemoved: 220 });
    expect(await balance()).toBe(7);
    expect(await onlyPeriod()).toMatchObject({ grantsDone: 2, nextGrantAt: null });
    expect((await onlyPeriod()).endedAt).not.toBeNull();
    expect(await periods.grantDue()).toBe(0);
    expect(await credits.ledgerSum(userId)).toBe(7);
  });

  it('tek seferlik paket siparişinde dönem yoktur: yalnız o ödemenin kalan kredisi silinir', async () => {
    await credits.purchaseGrant({
      userId,
      credits: 120,
      packageSlug: 'pack-small',
      externalId: `${ns.email('order')}-refunded-pack`,
      source: 'snapshot',
    });
    await periods.open(order(1));

    const result = await periods.refundOrder(`${ns.email('order')}-refunded-pack`);

    expect(result).toEqual({ orderSeen: 'linked', periodClosed: false, creditsRemoved: 120 });
    expect(await balance()).toBe(HOBBY);
  });

  it('aynı iade bildirimi ikinci kez gelirse hiçbir şey değişmez', async () => {
    const monthly = order(1, `${ns.email('order')}-refunded-twice`);
    await periods.open(monthly);
    await periods.refundOrder(monthly.orderId);
    const rows = await prisma.creditTransaction.count({ where: { userId } });

    expect(await periods.refundOrder(monthly.orderId)).toEqual({
      orderSeen: 'linked',
      periodClosed: false,
      creditsRemoved: 0,
    });

    expect(await prisma.creditTransaction.count({ where: { userId } })).toBe(rows);
    expect(await balance()).toBe(0);
  });

  /**
   * Bağımsız denetim (2026-10-12): "hiçbir şey silinmedi" üç ayrı durumdur ve yalnız biri
   * sessiz geçebilir. Ötekilerde bir insan bakmalı; çağıran `orderSeen`'e göre alarm çalar.
   */
  it('217 ÖNCESİ satın alma (hareketi var, kovası bağlı değil): `unlinked` döner, krediye dokunulmaz', async () => {
    const orderId = `${ns.email('order')}-pre-217`;
    await prisma.$transaction([
      prisma.creditTransaction.create({
        data: { userId, amount: 1000, type: 'PURCHASE', idempotencyKey: orderId },
      }),
      prisma.creditLot.create({ data: { userId, granted: 1000, remaining: 1000 } }),
      prisma.user.update({ where: { id: userId }, data: { credits: 1000 } }),
    ]);

    expect(await periods.refundOrder(orderId, { userId })).toEqual({
      orderSeen: 'unlinked',
      periodClosed: false,
      creditsRemoved: 0,
    });

    // Kullanıcısı okunamasa da sipariş defterden tanınır: operatöre "ödeme henüz gelmedi" denmez.
    expect((await periods.refundOrder(orderId, { userId: null })).orderSeen).toBe('unlinked');
    expect(await balance()).toBe(1000);
  });

  it('ödemesi HENÜZ işlenmemiş siparişin iadesi: `never` döner ve sonradan gelen ödeme kredilenmez', async () => {
    const late = order(12, `${ns.email('order')}-refunded-before-paid`);

    expect(await periods.refundOrder(late.orderId, { userId })).toEqual({
      orderSeen: 'never',
      periodClosed: false,
      creditsRemoved: 0,
    });

    // `order.paid` geç teslim edildi (5xx sonrası yeniden deneme): iade edilmiş siparişe kredi YOK.
    expect(await periods.open(late)).toBeNull();
    expect(await balance()).toBe(0);
    expect(await prisma.planPeriod.count({ where: { userId } })).toBe(0);
    expect(await credits.ledgerSum(userId)).toBe(0);
  });

  it('kullanıcısı okunamayan bilinmeyen sipariş: `never` döner, hiçbir şey yazılmaz', async () => {
    await periods.open(order(12));

    expect(await periods.refundOrder('polar-order-we-never-saw', { userId: null })).toEqual({
      orderSeen: 'never',
      periodClosed: false,
      creditsRemoved: 0,
    });

    expect(await balance()).toBe(HOBBY);
    expect((await onlyPeriod()).endedAt).toBeNull();
    expect(await prisma.creditTransaction.count({ where: { userId } })).toBe(1);
  });

  it('iadeden SONRA başarısız olan üretimin kredisi geri gelmez (silinen kovaya dönen pay da silinir)', async () => {
    const orderId = `${ns.email('order')}-refund-then-generation-fails`;
    await credits.purchaseGrant({
      userId,
      credits: 120,
      packageSlug: 'pack-small',
      externalId: orderId,
      source: 'snapshot',
    });
    await prisma.$transaction((tx) =>
      credits.charge(tx, { userId, amount: 50, generationId: 'gen-in-flight-at-refund' }),
    );
    await periods.refundOrder(orderId, { userId });
    expect(await balance()).toBe(0);

    await credits.refundForGeneration('gen-in-flight-at-refund');

    expect(await balance()).toBe(0);
    expect(await credits.ledgerSum(userId)).toBe(0);
  });
});

describe('closeBySubscription — abonelik hemen sonlandı', () => {
  it('o aboneliğin süren dönemi kapanır ve dağıtım durur; VERİLMİŞ kredi kalır', async () => {
    await periods.open(order(12));
    await makeNextGrantDue();

    expect(await periods.closeBySubscription('sub-1')).toBe(1);

    expect(await periods.grantDue()).toBe(0);
    expect(await onlyPeriod()).toMatchObject({ grantsDone: 1, nextGrantAt: null });
    expect((await onlyPeriod()).endedAt).not.toBeNull();
    expect(await balance()).toBe(HOBBY);
  });

  it('başka aboneliğin dönemine dokunmaz; ikinci çağrı sıfır döner', async () => {
    await periods.open(order(12));

    expect(await periods.closeBySubscription('sub-other')).toBe(0);
    expect((await onlyPeriod()).endedAt).toBeNull();

    expect(await periods.closeBySubscription('sub-1')).toBe(1);
    expect(await periods.closeBySubscription('sub-1')).toBe(0);
  });
});

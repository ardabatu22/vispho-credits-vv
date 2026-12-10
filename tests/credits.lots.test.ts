import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { PrismaClient } from '@vispho/database';
import { NoOpLogger } from '@vispho/core-logger';
import { InsufficientCreditsError } from '@vispho/core-errors';
import { seedCredits, testNamespace } from '@vispho/test-utils';
import { CreditsService } from '../src/credits.service.js';

/**
 * 217 — KREDİ KOVALARI. Her kredi verilişi kendi bitiş tarihini taşıyan bir kovadır;
 * aynı anda birden çok kova yaşar (207'nin tek abonelik kovası bunu taşıyamıyordu).
 *
 * Kurallar:
 *  1. Kredi veren her hareket bir kova açar ve kova verildiği andan itibaren ayardaki süre
 *     kadar geçerlidir (TEK KURAL: ödeme, hediye, hoş geldin — çağıran bitiş söyleyemez).
 *     Süresiz kova yalnız 217 öncesinin taşınan bakiyesidir.
 *  2. Her azalış (harcama, düzeltme) en yakın bitecek kovadan düşer; süresiz kova en sondur.
 *  3. Süresi dolan kovanın kalanı silinir; öteki kovalara dokunulmaz.
 *  4. İade, harcamanın düştüğü kovalara döner.
 *
 * Üç değişmez her testin sonunda sınanır (`expectInvariants`).
 */
const ns = testNamespace('module-billing');
const prisma = new PrismaClient();
const VALIDITY_DAYS = 60;
const service = new CreditsService(prisma, new NoOpLogger(), {
  creditValidityDays: VALIDITY_DAYS,
});

const DAY = 24 * 60 * 60 * 1000;
const IN_10_DAYS = new Date(Date.now() + 10 * DAY);
const IN_40_DAYS = new Date(Date.now() + 40 * DAY);
const YESTERDAY = new Date(Date.now() - DAY);

let userId: string;
let orderSeq = 0;

beforeEach(async () => {
  await ns.cleanUsers(prisma);
  const user = await prisma.user.create({
    data: { email: ns.email('lots'), passwordHash: 'x', name: 'L', role: 'USER' },
  });
  userId = user.id;
});

afterAll(async () => {
  await ns.cleanUsers(prisma);
  await prisma.$disconnect();
});

interface LotView {
  granted: number;
  remaining: number;
  expiresAt: Date | null;
}

/** Kovalar bitiş sırasıyla (süresiz en sonda) — harcamanın düştüğü sıra. */
async function lots(): Promise<LotView[]> {
  const all = await prisma.creditLot.findMany({
    where: { userId },
    orderBy: [{ expiresAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
  });
  return all.map((l) => ({ granted: l.granted, remaining: l.remaining, expiresAt: l.expiresAt }));
}

async function balance(): Promise<number> {
  return (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).credits;
}

/** Hareketler ve kovalara dokundukları miktarlar (kova bitiş sırasıyla). */
async function movements(): Promise<{ type: string; amount: number; entries: number[] }[]> {
  const all = await prisma.creditTransaction.findMany({
    where: { userId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: {
      lotEntries: {
        include: { lot: true },
        orderBy: [{ lot: { expiresAt: { sort: 'asc', nulls: 'last' } } }],
      },
    },
  });
  return all.map((t) => ({
    type: t.type,
    amount: t.amount,
    entries: t.lotEntries.map((e) => e.amount),
  }));
}

async function expectInvariants(): Promise<void> {
  const credits = await balance();
  expect(await service.ledgerSum(userId)).toBe(credits);

  const all = await prisma.creditLot.findMany({ where: { userId }, include: { entries: true } });
  expect(all.reduce((sum, lot) => sum + lot.remaining, 0)).toBe(credits);
  for (const lot of all) {
    expect(lot.remaining).toBe(lot.granted + lot.entries.reduce((sum, e) => sum + e.amount, 0));
  }

  const rows = await prisma.creditTransaction.findMany({
    where: { userId },
    include: { lotEntries: true, openedLot: true },
  });
  for (const row of rows) {
    if (row.openedLot !== null) {
      expect(row.lotEntries).toHaveLength(0);
      expect(row.openedLot.granted).toBe(row.amount);
    } else {
      expect(row.lotEntries.reduce((sum, e) => sum + e.amount, 0)).toBe(row.amount);
    }
  }
}

/**
 * Belirli bir bitişle (ya da süresiz) hazır bir kova. Kovaların SIRASINI ve SONA ERMESİNİ ölçen
 * testler bunu kullanır: servis bitişi kendisi hesaplar, dışarıdan verilemez.
 */
const lot = (credits: number, expiresAt?: Date): Promise<void> =>
  seedCredits(prisma, userId, credits, expiresAt !== undefined ? { expiresAt } : {});

const payment = (credits: number): Promise<number | null> =>
  service.purchaseGrant({
    userId,
    credits,
    packageSlug: 'plan-hobby',
    externalId: `${ns.email('order')}-${++orderSeq}`,
    source: 'product',
  });

/** Şimdiden `VALIDITY_DAYS` gün sonrası, çağrı süresi kadar payla. */
function expectValidityFromNow(expiresAt: Date | null, startedAt: number): void {
  const validity = VALIDITY_DAYS * DAY;
  expect(expiresAt).not.toBeNull();
  expect(expiresAt?.getTime()).toBeGreaterThanOrEqual(startedAt + validity);
  expect(expiresAt?.getTime()).toBeLessThanOrEqual(Date.now() + validity);
}

const charge = (amount: number, generationId: string): Promise<void> =>
  prisma.$transaction((tx) => service.charge(tx, { userId, amount, generationId }));

/** Bir kovanın süresinin dolduğunu taklit eder: bitiş anı geçmişe çekilir, kalana dokunulmaz. */
const expireLotEndingAt = (expiresAt: Date): Promise<unknown> =>
  prisma.creditLot.updateMany({ where: { userId, expiresAt }, data: { expiresAt: YESTERDAY } });

describe('kredi veren hareket bir kova açar — TEK geçerlilik kuralı', () => {
  it('ödeme, verildiği andan itibaren ayardaki süre kadar geçerli bir kova açar', async () => {
    const startedAt = Date.now();

    expect(await payment(160)).toBe(160);

    const opened = await prisma.creditLot.findFirstOrThrow({
      where: { userId },
      include: { transaction: true },
    });
    expect(opened).toMatchObject({ granted: 160, remaining: 160 });
    expectValidityFromNow(opened.expiresAt, startedAt);
    expect(opened.transaction).toMatchObject({ type: 'PURCHASE', amount: 160 });
    await expectInvariants();
  });

  it('hediye ve hoş geldin kredisi de aynı süreyle sona erer (süresiz kredi verilemez)', async () => {
    const startedAt = Date.now();

    await service.grant({ userId, amount: 20, reason: 'welcome' });

    const opened = await prisma.creditLot.findFirstOrThrow({ where: { userId } });
    expect(opened).toMatchObject({ granted: 20, remaining: 20 });
    expectValidityFromNow(opened.expiresAt, startedAt);
    await expectInvariants();
  });

  it('süre AYARDAN gelir: başka bir süreyle kurulan servis o süreyi yazar', async () => {
    const shortLived = new CreditsService(prisma, new NoOpLogger(), { creditValidityDays: 7 });
    const startedAt = Date.now();

    await shortLived.grant({ userId, amount: 5, reason: 'gift' });

    const opened = await prisma.creditLot.findFirstOrThrow({ where: { userId } });
    expect(opened.expiresAt?.getTime()).toBeGreaterThanOrEqual(startedAt + 7 * DAY);
    expect(opened.expiresAt?.getTime()).toBeLessThanOrEqual(Date.now() + 7 * DAY);
  });

  it('İKİ DÖNEM AYNI ANDA YAŞAR: yeni ödeme eskisinin kalanını silmez', async () => {
    await lot(160, IN_10_DAYS);
    await charge(60, 'gen-first-month');

    expect(await payment(160)).toBe(260);

    expect((await lots()).map((l) => [l.granted, l.remaining])).toEqual([
      [160, 100],
      [160, 160],
    ]);
    expect((await movements()).map((m) => m.type)).toEqual(['GRANT', 'CONSUME', 'PURCHASE']);
    await expectInvariants();
  });

  it('aynı siparişin yeniden teslimi hiçbir şey değiştirmez (ikinci kova açılmaz)', async () => {
    const order = {
      userId,
      credits: 160,
      packageSlug: 'plan-hobby',
      externalId: `${ns.email('order')}-redelivered`,
      source: 'product' as const,
    };
    await service.purchaseGrant(order);
    await charge(10, 'gen-between');
    const before = { lots: await lots(), movements: await movements() };

    expect(await service.purchaseGrant(order)).toBeNull();

    expect({ lots: await lots(), movements: await movements() }).toEqual(before);
    await expectInvariants();
  });

  it('ödemeyle AYNI transaction`da yazılan ek kayıt: düşerse ödeme de yazılmaz', async () => {
    const order = {
      userId,
      credits: 160,
      packageSlug: 'plan-hobby',
      externalId: `${ns.email('order')}-alongside`,
      source: 'product' as const,
    };

    await expect(
      service.purchaseGrant({
        ...order,
        alongside: () => Promise.reject(new Error('ek kayıt yazılamadı')),
      }),
    ).rejects.toThrow('ek kayıt yazılamadı');
    expect(await balance()).toBe(0);
    expect(await movements()).toEqual([]);

    await service.purchaseGrant({
      ...order,
      alongside: async (tx) => {
        await tx.user.update({ where: { id: userId }, data: { name: 'ek kayıt yazıldı' } });
      },
    });
    expect(await balance()).toBe(160);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).name).toBe(
      'ek kayıt yazıldı',
    );
  });
});

describe('harcama en yakın bitecek kovadan düşer', () => {
  it('ilk kova yetiyorsa ötekilere dokunulmaz', async () => {
    await lot(100);
    await lot(160, IN_40_DAYS);
    await lot(50, IN_10_DAYS);

    await charge(30, 'gen-soonest');

    expect(await lots()).toEqual([
      { granted: 50, remaining: 20, expiresAt: IN_10_DAYS },
      { granted: 160, remaining: 160, expiresAt: IN_40_DAYS },
      { granted: 100, remaining: 100, expiresAt: null },
    ]);
    expect((await movements()).at(-1)).toEqual({ type: 'CONSUME', amount: -30, entries: [-30] });
    await expectInvariants();
  });

  it('kova yetmiyorsa kalanı sıradakinden, en son süresiz kovadan düşer', async () => {
    await lot(100);
    await lot(40, IN_40_DAYS);
    await lot(20, IN_10_DAYS);

    await charge(90, 'gen-spans-three');

    expect(await lots()).toEqual([
      { granted: 20, remaining: 0, expiresAt: IN_10_DAYS },
      { granted: 40, remaining: 0, expiresAt: IN_40_DAYS },
      { granted: 100, remaining: 70, expiresAt: null },
    ]);
    expect((await movements()).at(-1)).toEqual({
      type: 'CONSUME',
      amount: -90,
      entries: [-20, -40, -30],
    });
    await expectInvariants();
  });

  it('negatif düzeltme de en yakın bitecek kovadan düşer', async () => {
    await lot(50);
    await lot(100, IN_10_DAYS);

    expect(await service.grant({ userId, amount: -120, reason: 'correction' })).toBe(30);

    expect(await lots()).toEqual([
      { granted: 100, remaining: 0, expiresAt: IN_10_DAYS },
      { granted: 50, remaining: 30, expiresAt: null },
    ]);
    expect((await movements()).at(-1)).toEqual({
      type: 'GRANT',
      amount: -120,
      entries: [-100, -20],
    });
    await expectInvariants();
  });
});

describe('süresi dolan kova harcanamaz', () => {
  it('süresi dolmuş kova yetersiz bakiyeyi kurtarmaz', async () => {
    await lot(160, IN_10_DAYS);
    await lot(5);
    await expireLotEndingAt(IN_10_DAYS);

    const attempt = charge(10, 'gen-too-late');

    await expect(attempt).rejects.toBeInstanceOf(InsufficientCreditsError);
    await expect(attempt).rejects.toMatchObject({ required: 10, available: 5 });
  });

  it('yalnız süresi dolan kova silinir; harcama yaşayan kovadan düşer', async () => {
    await lot(160, IN_10_DAYS);
    await lot(80, IN_40_DAYS);
    await expireLotEndingAt(IN_10_DAYS);

    await charge(10, 'gen-after-expiry');

    expect(await balance()).toBe(70);
    expect(await lots()).toEqual([
      { granted: 160, remaining: 0, expiresAt: YESTERDAY },
      { granted: 80, remaining: 70, expiresAt: IN_40_DAYS },
    ]);
    expect((await movements()).slice(-2)).toEqual([
      { type: 'EXPIRE', amount: -160, entries: [-160] },
      { type: 'CONSUME', amount: -10, entries: [-10] },
    ]);
    await expectInvariants();
  });
});

describe('iade harcamanın düştüğü kovalara döner', () => {
  it('iki kovadan düşen harcama aynı kovalara, aynı miktarlarla döner', async () => {
    await lot(100);
    await lot(20, IN_10_DAYS);
    await charge(50, 'gen-refunded');

    await service.refundForGeneration('gen-refunded');

    expect(await lots()).toEqual([
      { granted: 20, remaining: 20, expiresAt: IN_10_DAYS },
      { granted: 100, remaining: 100, expiresAt: null },
    ]);
    expect((await movements()).at(-1)).toEqual({ type: 'REFUND', amount: 50, entries: [20, 30] });
    await expectInvariants();
  });

  it('süresi dolmuş kovaya dönen pay sona erer; yaşayan kovaya dönen kalır', async () => {
    await lot(100);
    await lot(20, IN_10_DAYS);
    await charge(50, 'gen-late-refund');
    await expireLotEndingAt(IN_10_DAYS);

    await service.refundForGeneration('gen-late-refund');

    expect(await balance()).toBe(100);
    expect((await movements()).slice(-2)).toEqual([
      { type: 'REFUND', amount: 50, entries: [20, 30] },
      { type: 'EXPIRE', amount: -20, entries: [-20] },
    ]);
    await expectInvariants();
  });

  it('kova kaydı olmayan (217 öncesi) harcamanın iadesi yeni bir süresiz kovaya döner', async () => {
    await prisma.creditTransaction.create({
      data: { userId, amount: -7, type: 'CONSUME', generationId: 'gen-before-lots' },
    });
    await prisma.creditTransaction.create({
      data: { userId, amount: 7, type: 'GRANT', reason: 'pre-217-balance' },
    });

    await service.refundForGeneration('gen-before-lots');

    expect(await balance()).toBe(7);
    expect(await lots()).toEqual([{ granted: 7, remaining: 7, expiresAt: null }]);
    expect((await movements()).at(-1)).toEqual({ type: 'REFUND', amount: 7, entries: [] });
  });
});

describe('217 öncesinden taşınan kova', () => {
  it('kaynağı olmayan kova da harcanır', async () => {
    await prisma.$transaction([
      prisma.creditTransaction.create({
        data: { userId, amount: 40, type: 'GRANT', reason: 'pre-217-balance' },
      }),
      prisma.creditLot.create({ data: { userId, granted: 40, remaining: 40 } }),
      prisma.user.update({ where: { id: userId }, data: { credits: 40 } }),
    ]);

    await charge(15, 'gen-from-carried-lot');

    expect(await lots()).toEqual([{ granted: 40, remaining: 25, expiresAt: null }]);
    expect(await balance()).toBe(25);
  });
});

describe('süpürme: süresi dolan kovalar silinir', () => {
  it('süresi dolanı siler, dolmayana dokunmaz; ikinci koşu hiçbir şey yapmaz', async () => {
    await lot(160, IN_10_DAYS);
    await lot(30);
    const other = await prisma.user.create({
      data: { email: ns.email('lots-live'), passwordHash: 'x', name: 'O', role: 'USER' },
    });
    await seedCredits(prisma, other.id, 480, { expiresAt: IN_40_DAYS });
    await expireLotEndingAt(IN_10_DAYS);

    expect(await service.expireDueCredits({ userIds: [userId, other.id] })).toBe(1);

    expect(await balance()).toBe(30);
    expect((await movements()).at(-1)).toEqual({ type: 'EXPIRE', amount: -160, entries: [-160] });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: other.id } })).credits).toBe(480);
    await expectInvariants();

    expect(await service.expireDueCredits({ userIds: [userId, other.id] })).toBe(0);
  });
});

describe('getBalance — kullanıcıya gösterilen bakiye', () => {
  it('toplamı ve sona erecek kısımları bitiş sırasıyla verir; aynı anda bitenler toplanır', async () => {
    await lot(100);
    await lot(160, IN_40_DAYS);
    await lot(50, IN_10_DAYS);
    await lot(20, IN_10_DAYS);
    await charge(30, 'gen-shown');

    expect(await service.getBalance(userId)).toEqual({
      credits: 300,
      expiring: [
        { amount: 40, expiresAt: IN_10_DAYS },
        { amount: 160, expiresAt: IN_40_DAYS },
      ],
    });
  });

  it('süresi dolmuş ama henüz silinmemiş kova GÖSTERİLMEZ (harcanamaz olanı vaat etme)', async () => {
    await lot(160, IN_10_DAYS);
    await lot(100);
    await expireLotEndingAt(IN_10_DAYS);

    expect(await service.getBalance(userId)).toEqual({ credits: 100, expiring: [] });
    // Okuma hiçbir şey yazmaz; silme harcamada ya da süpürmede olur.
    expect((await movements()).map((m) => m.type)).toEqual(['GRANT', 'GRANT']);
  });

  it('yalnız süresiz kredisi olan kullanıcıda sona erecek kısım yoktur', async () => {
    await lot(50);

    expect(await service.getBalance(userId)).toEqual({ credits: 50, expiring: [] });
  });
});

describe('forfeitAll — hesap kapanırken bakiye sıfırlanır', () => {
  it('bütün kovaları boşaltır ve tek bir hareket yazar; boş bakiyede hiçbir şey yazmaz', async () => {
    await lot(100);
    await lot(20, IN_10_DAYS);

    const removed = await prisma.$transaction((tx) =>
      service.forfeitAll(tx, { userId, reason: 'account-deleted' }),
    );

    expect(removed).toBe(120);
    expect(await balance()).toBe(0);
    expect((await lots()).map((l) => l.remaining)).toEqual([0, 0]);
    expect((await movements()).at(-1)).toEqual({
      type: 'CONSUME',
      amount: -120,
      entries: [-20, -100],
    });
    await expectInvariants();

    expect(
      await prisma.$transaction((tx) =>
        service.forfeitAll(tx, { userId, reason: 'account-deleted' }),
      ),
    ).toBe(0);
    expect(await movements()).toHaveLength(3);
  });
});

/**
 * 217 — CANLIDA TUTARLILIK DENETİMİ. Üç toplamın eşitliği testlerde sınanıyor ama canlıda
 * bozulursa hiçbir log satırı bunu yazmaz: kod bir şeyin yanlış gittiğini bilmiyordur.
 * `auditBalances` saatlik tick'te koşar ve eşit olmayan her kullanıcıyı sayar.
 */
describe('auditBalances — bakiye, defter ve kovalar birbirini tutuyor mu', () => {
  const audit = () => service.auditBalances({ userIds: [userId] });

  it('sağlıklı hesap bulgu üretmez (harcama, iade, sona erme ve hediyeden sonra da)', async () => {
    await lot(100, IN_10_DAYS);
    await payment(160);
    await charge(70, 'gen-audit');
    await service.refundForGeneration('gen-audit');
    await service.grant({ userId, amount: -20, reason: 'correction' });
    await expireLotEndingAt(IN_10_DAYS);
    await service.expireDueCredits({ userIds: [userId] });

    expect(await audit()).toEqual([]);
  });

  it('hiç kredisi olmamış hesap bulgu üretmez', async () => {
    expect(await audit()).toEqual([]);
  });

  it('bakiye kovaların toplamından ayrışırsa bulur ve üç sayıyı da verir', async () => {
    await payment(160);
    await prisma.creditLot.updateMany({ where: { userId }, data: { remaining: 150 } });

    expect(await audit()).toEqual([{ userId, credits: 160, lots: 150, ledger: 160 }]);
  });

  it('bakiye defterin toplamından ayrışırsa bulur', async () => {
    await payment(160);
    await prisma.creditTransaction.create({
      data: { userId, amount: 25, type: 'GRANT', reason: 'stray-row' },
    });

    expect(await audit()).toEqual([{ userId, credits: 160, lots: 160, ledger: 185 }]);
  });

  it('kovası olmayan ama bakiyesi yazılmış hesabı bulur (kovasız bakiye yazımı)', async () => {
    await prisma.user.update({ where: { id: userId }, data: { credits: 40 } });

    expect(await audit()).toEqual([{ userId, credits: 40, lots: 0, ledger: 0 }]);
  });
});

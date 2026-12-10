import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { PrismaClient } from '@vispho/database';
import { NoOpLogger } from '@vispho/core-logger';
import { InsufficientCreditsError, ValidationError } from '@vispho/core-errors';
import { CreditsService } from '../src/credits.service.js';
import { testNamespace } from '@vispho/test-utils';

const ns = testNamespace('module-billing');

const prisma = new PrismaClient();
const service = new CreditsService(prisma, new NoOpLogger(), { creditValidityDays: 60 });

let userId: string;

async function cleanup(): Promise<void> {
  await ns.cleanUsers(prisma);
}

beforeEach(async () => {
  await cleanup();
  const user = await prisma.user.create({
    data: { email: ns.email('credits'), passwordHash: 'x', name: 'B', role: 'USER' },
  });
  userId = user.id;
});

afterAll(async () => {
  await cleanup();
  await prisma.$disconnect();
});

async function balance(): Promise<number> {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  return u.credits;
}

describe('CreditsService.grant', () => {
  it('positive grant raises balance and writes a GRANT row', async () => {
    const newBalance = await service.grant({ userId, amount: 50, reason: 'test-grant' });
    expect(newBalance).toBe(50);
    expect(await balance()).toBe(50);
    expect(await service.ledgerSum(userId)).toBe(50);
  });

  it('rejects amount 0 with ValidationError', async () => {
    await expect(service.grant({ userId, amount: 0, reason: 'zero' })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('negative grant lowers balance but never below 0', async () => {
    await service.grant({ userId, amount: 10, reason: 'setup' });
    expect(await service.grant({ userId, amount: -10, reason: 'correction' })).toBe(0);
    await expect(service.grant({ userId, amount: -1, reason: 'overdraw' })).rejects.toBeInstanceOf(
      InsufficientCreditsError,
    );
    expect(await balance()).toBe(0);
    expect(await service.ledgerSum(userId)).toBe(0);
  });
});

describe('CreditsService.charge (tx-participating)', () => {
  it('charges exactly at the boundary (credits == cost)', async () => {
    await service.grant({ userId, amount: 5, reason: 'setup' });
    await prisma.$transaction(async (tx) => {
      await service.charge(tx, { userId, amount: 5, generationId: 'gen-boundary' });
    });
    expect(await balance()).toBe(0);
    expect(await service.ledgerSum(userId)).toBe(0);
  });

  it('throws InsufficientCredits and rolls the whole tx back', async () => {
    await service.grant({ userId, amount: 3, reason: 'setup' });
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.user.update({ where: { id: userId }, data: { name: 'should-roll-back' } });
        await service.charge(tx, { userId, amount: 4, generationId: 'gen-poor' });
      }),
    ).rejects.toBeInstanceOf(InsufficientCreditsError);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(u.name).toBe('B'); // tx rolled back
    expect(u.credits).toBe(3);
    expect(await service.ledgerSum(userId)).toBe(3);
  });

  it('amount 0 is a no-op (free template — no ledger noise)', async () => {
    await prisma.$transaction(async (tx) => {
      await service.charge(tx, { userId, amount: 0, generationId: 'gen-free' });
    });
    expect(await service.ledgerSum(userId)).toBe(0);
    expect(await prisma.creditTransaction.count({ where: { generationId: 'gen-free' } })).toBe(0);
  });

  it('RACE: two concurrent charges, balance for one — exactly one wins', async () => {
    await service.grant({ userId, amount: 7, reason: 'setup' });
    const attempt = (genId: string) =>
      prisma
        .$transaction(async (tx) => {
          await service.charge(tx, { userId, amount: 7, generationId: genId });
        })
        .then(() => 'ok' as const)
        .catch((e) => {
          if (e instanceof InsufficientCreditsError) {
            return 'insufficient' as const;
          }
          throw e;
        });

    const results = await Promise.all([attempt('gen-race-1'), attempt('gen-race-2')]);
    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r === 'insufficient')).toHaveLength(1);
    expect(await balance()).toBe(0);
    expect(await prisma.creditTransaction.count({ where: { userId, type: 'CONSUME' } })).toBe(1);
    expect(await service.ledgerSum(userId)).toBe(0);
  });
});

describe('CreditsService.refundForGeneration', () => {
  it('refunds a charged generation exactly once (idempotent via unique belt)', async () => {
    await service.grant({ userId, amount: 10, reason: 'setup' });
    await prisma.$transaction(async (tx) => {
      await service.charge(tx, { userId, amount: 4, generationId: 'gen-refund' });
    });
    expect(await balance()).toBe(6);

    await service.refundForGeneration('gen-refund');
    expect(await balance()).toBe(10);

    // Second refund: unique [generationId, REFUND] belt → no-op
    await service.refundForGeneration('gen-refund');
    expect(await balance()).toBe(10);
    expect(await prisma.creditTransaction.count({ where: { generationId: 'gen-refund' } })).toBe(2); // CONSUME + single REFUND
    expect(await service.ledgerSum(userId)).toBe(10);
  });

  it('no CONSUME row → no-op (pre-billing / free generations)', async () => {
    await service.grant({ userId, amount: 5, reason: 'setup' });
    await service.refundForGeneration('gen-never-charged');
    expect(await balance()).toBe(5);
    expect(await service.ledgerSum(userId)).toBe(5);
  });
});

describe('CreditsService.purchaseGrant (11b)', () => {
  it('credits the package and writes a PURCHASE row with externalId', async () => {
    const balance1 = await service.purchaseGrant({
      userId,
      credits: 250,
      packageSlug: 'plus',
      externalId: 'polar-order-001',
      source: 'snapshot',
    });
    expect(balance1).toBe(250);
    const row = await prisma.creditTransaction.findUniqueOrThrow({
      // 42 — sütun `externalId` → `idempotencyKey` olarak yeniden adlandırıldı;
      // purchase girdisinin adı DEĞİŞMEDİ (Polar sipariş id'si gerçekten dış
      // bir kimlik). İddia aynen korunuyor.
      where: { idempotencyKey: 'polar-order-001' },
    });
    expect(row.type).toBe('PURCHASE');
    expect(row.reason).toBe('purchase:plus:snapshot');
    expect(await service.ledgerSum(userId)).toBe(250);
  });

  it('same externalId second time → idempotent null, balance unchanged', async () => {
    await service.purchaseGrant({
      userId,
      credits: 50,
      packageSlug: 'starter',
      externalId: 'polar-order-dup',
      source: 'snapshot',
    });
    const second = await service.purchaseGrant({
      userId,
      credits: 50,
      packageSlug: 'starter',
      externalId: 'polar-order-dup',
      source: 'snapshot',
    });
    expect(second).toBeNull();
    expect(await balance()).toBe(50);
    expect(
      await prisma.creditTransaction.count({ where: { idempotencyKey: 'polar-order-dup' } }),
    ).toBe(1);
  });
});

/**
 * 42 — ADMIN KREDİ GRANT'I İDEMPOTENT.
 *
 * Serviste üç yazma yolundan ikisi zaten korumalı (refund `@@unique
 * ([generationId,type])`, purchase `externalId` kemeri); grant tek korumasız
 * olandı. Yeni desen icat edilmiyor, aynı kemer uygulanıyor.
 *
 * `clientRequestId` bu adımda sözleşmede HENÜZ YOK — testler onu bilerek
 * gönderiyor ve bugün SESSİZCE YOK SAYILIYOR; kırmızının sebebi tam olarak bu.
 * Cast yalnız derlemenin geçmesi için; alan eklendiğinde kalkacak.
 */
type GrantInput = Parameters<CreditsService['grant']>[0];
function grantWithKey(input: GrantInput & { clientRequestId: string }): Promise<number> {
  return service.grant(input as GrantInput);
}

async function grantRows(): Promise<{ amount: number }[]> {
  return prisma.creditTransaction.findMany({
    where: { userId, type: 'GRANT' },
    select: { amount: true },
    orderBy: { createdAt: 'asc' },
  });
}

describe('42 davranışsal — grant idempotency', () => {
  it('D2: AYNI anahtarla SIRALI ikinci grant no-op, mevcut bakiye döner', async () => {
    const key = 'grant-key-ayni';
    const ilk = await grantWithKey({
      userId,
      amount: 500,
      reason: 'kampanya',
      clientRequestId: key,
    });
    const ikinci = await grantWithKey({
      userId,
      amount: 500,
      reason: 'kampanya',
      clientRequestId: key,
    });

    expect(ilk).toBe(500);
    // Hata DEĞİL: çağıran açısından istek başarılı — kredi verildi, bir kez.
    expect(ikinci).toBe(500);
    expect(await balance()).toBe(500);
    expect(await grantRows()).toHaveLength(1);
  });
});

describe('184 davranışsal — grant çağıranın transaction`ına katılır', () => {
  it('çağıranın tx`i geri alınırsa bakiye de ledger satırı da YAZILMAMIŞ olur', async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await service.grant({ userId, amount: 8, reason: 'welcome' }, tx);
        throw new Error('çağıranın sonraki adımı düştü');
      }),
    ).rejects.toThrow('çağıranın sonraki adımı düştü');

    expect(await balance()).toBe(0);
    expect(await grantRows()).toHaveLength(0);
  });

  it('çağıranın tx`i tamamlanırsa grant yazılır ve yeni bakiye döner', async () => {
    const yeni = await prisma.$transaction((tx) =>
      service.grant({ userId, amount: 8, reason: 'welcome' }, tx),
    );

    expect(yeni).toBe(8);
    expect(await balance()).toBe(8);
    expect(await service.ledgerSum(userId)).toBe(8);
  });

  it('çağıranın tx`inde benzersiz kemer ihlali YUTULMAZ — fırlatılır, hiçbir şey yazılmaz', async () => {
    const key = 'grant-key-tx';
    await grantWithKey({ userId, amount: 8, reason: 'welcome', clientRequestId: key });

    await expect(
      prisma.$transaction((tx) =>
        service.grant({ userId, amount: 8, reason: 'welcome', clientRequestId: key }, tx),
      ),
    ).rejects.toMatchObject({ code: 'P2002' });

    expect(await balance()).toBe(8);
    expect(await grantRows()).toHaveLength(1);
  });
});

describe('42 regresyon kilidi — mevcut davranışlar korunuyor', () => {
  it('K5: FARKLI anahtarla ikinci grant UYGULANIR (meşru bilinçli tekrar)', async () => {
    await grantWithKey({ userId, amount: 500, reason: 'kampanya', clientRequestId: 'anahtar-1' });
    await grantWithKey({ userId, amount: 500, reason: 'kampanya', clientRequestId: 'anahtar-2' });

    // Admin aynı kişiye aynı miktarı BİLİNÇLİ olarak iki kez verebilir; bunu
    // engellemek de bir kusur olurdu (42 §K1).
    expect(await balance()).toBe(1000);
    expect(await grantRows()).toHaveLength(2);
  });

  it('K6: ANAHTARSIZ grant bugünkü gibi çalışır (welcome + probe yolu)', async () => {
    await service.grant({ userId, amount: 1, reason: 'welcome' });
    await service.grant({ userId, amount: 1, reason: 'welcome' });

    // Postgres UNIQUE indeksinde çok sayıda NULL serbest (42 §Ö2) — anahtarsız
    // satırlar kemere hiç değmez.
    expect(await balance()).toBe(2);
    expect(await grantRows()).toHaveLength(2);
  });

  it('K8: negatif grant bakiyeyi 0 ALTINA indiremiyor (sınır + altı)', async () => {
    await service.grant({ userId, amount: 10, reason: 'setup' });
    expect(await service.grant({ userId, amount: -10, reason: 'sinirda' })).toBe(0);
    await expect(service.grant({ userId, amount: -1, reason: 'altinda' })).rejects.toBeInstanceOf(
      InsufficientCreditsError,
    );
    expect(await balance()).toBe(0);
  });

  it('K10: amount 0 hâlâ ValidationError', async () => {
    await expect(service.grant({ userId, amount: 0, reason: 'sifir' })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});

describe('42 regresyon kilidi — anahtar UZAYLARI ayrık', () => {
  it("K11: grant anahtarı, AYNI değerdeki Polar sipariş id'siyle ÇAKIŞMAZ", async () => {
    const ayniDeger = 'ayni-kimlik-42';

    // Önce bir satın alma bu kimlikle kredilendirilir.
    await service.purchaseGrant({
      userId,
      credits: 100,
      packageSlug: 'starter',
      externalId: ayniDeger,
      source: 'snapshot',
    });

    // Sonra admin, tesadüfen AYNI dizeyi taşıyan bir istek kimliğiyle grant
    // yapar. `grant:` öneki olmasaydı bu, satın almanın anahtarına çarpar ve
    // MEŞRU bir grant sessizce "tekrar" sayılıp UYGULANMAZDI — yani kemer,
    // korumak yerine kredi yutardı.
    await grantWithKey({ userId, amount: 50, reason: 'destek', clientRequestId: ayniDeger });

    expect(await balance()).toBe(150);
    expect(
      await prisma.creditTransaction.count({ where: { userId, type: 'GRANT', amount: 50 } }),
    ).toBe(1);
  });
});

/**
 * 152 — DEFTER KULLANICIDAN UZUN YAŞAR. Uygulama kullanıcıyı silmiyor
 * (anonimleştiriyor); ama FK `Cascade` iken elle bir `DELETE` muhasebeyi de
 * sessizce götürüyordu. Artık veritabanı reddediyor.
 */
describe('ledger — kullanıcı silinince kaybolmaz (152)', () => {
  it('ledger satırı olan kullanıcının hard-delete`i REDDEDİLİR, satır yerinde kalır', async () => {
    await service.grant({ userId, amount: 5, reason: 'test-grant' });

    await expect(prisma.user.delete({ where: { id: userId } })).rejects.toMatchObject({
      code: 'P2003',
    });

    expect(await prisma.creditTransaction.count({ where: { userId } })).toBe(1);
    expect(await prisma.user.count({ where: { id: userId } })).toBe(1);
  });
});

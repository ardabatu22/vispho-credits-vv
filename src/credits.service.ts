import { Injectable, Inject, Optional } from '@nestjs/common';
import { Prisma, type PrismaClient } from '@vispho/database';
import type { BillingConfig } from '@vispho/core-config';
import type { Logger } from '@vispho/core-logger';
import { InsufficientCreditsError, UnexpectedError, ValidationError } from '@vispho/core-errors';
import { METRICS_REGISTRY, type MetricsRegistry } from '@vispho/module-observability';
import { PRISMA_CLIENT } from '@vispho/database';
import { LOGGER } from '@vispho/core-logger';
import { BILLING_CONFIG } from './billing.tokens.js';

/** Either the root client or an interactive-transaction client. */
export type PrismaClientOrTx = PrismaClient | Prisma.TransactionClient;

const EXPIRE_SWEEP_BATCH = 500;
/** Denetimin bir koşuda raporladığı en çok kullanıcı: alarm için biri yeter, log taşmasın. */
const AUDIT_REPORT_LIMIT = 50;

export interface BalanceMismatch {
  userId: string;
  credits: number;
  lots: number;
  ledger: number;
}
const DAY_MS = 24 * 60 * 60 * 1000;

/** Kredi kuralının `BillingConfig`'ten okunan kısmı. */
export type CreditPolicy = Pick<BillingConfig, 'creditValidityDays'>;

/** En yakın bitecek kova önce, süresiz kova en son; eşitlikte önce açılan. */
const SPEND_ORDER = [
  { expiresAt: { sort: 'asc', nulls: 'last' } },
  { createdAt: 'asc' },
  { id: 'asc' },
] satisfies Prisma.CreditLotOrderByWithRelationInput[];

interface PurchaseOutcome {
  credits: number;
  accountDeleted: boolean;
}

export interface CreditBalance {
  credits: number;
  /** `credits`'in sona erecek kısımları, bitiş sırasıyla; kalanı süresizdir. */
  expiring: { amount: number; expiresAt: Date }[];
}

/**
 * Credit ledger + lots + denormalized balance (11a · 217).
 *
 * Defter (`CreditTransaction`) her hareketi tek satırda anlatır ve değişmez. Kova
 * (`CreditLot`) bir kredi verilişinin kalanını ve bitiş tarihini tutar; aynı anda birden çok
 * kova yaşar. `User.credits` ikisinin de toplamıdır ve her değişiklik aynı transaction'da
 * yazılır:
 *
 *   sum(CreditTransaction.amount) == User.credits == sum(CreditLot.remaining)
 *
 * Kurallar: kredi veren hareket bir kova açar · her azalış en yakın bitecek kovadan düşer ·
 * süresi dolan kovanın kalanı bir EXPIRE hareketiyle silinir · iade harcamanın düştüğü
 * kovalara döner.
 *
 * TEK GEÇERLİLİK KURALI (Batuhan, 2026-10-12): her kova verildiği andan itibaren
 * `creditValidityDays` gün yaşar — plan, paket, hoş geldin, hediye ayrımı yok. Bitişi bu
 * servis hesaplar; çağıran veremez, yani kuralı atlayan bir kredi yolu yazılamaz. Süresiz
 * kova yalnız 217 öncesinden taşınan bakiyedir.
 *
 * charge() is tx-PARTICIPATING (caller owns the transaction so the generation row can be
 * created atomically with the charge); refund and grant own their transactions unless
 * given one. Double-movement protection is two-layered: state-transition idempotency at
 * the call sites (markFailed/cancel fire refunds exactly once) plus the DB belt
 * @@unique([generationId, type]).
 *
 * Bakiyeyi değiştiren her işlem önce kullanıcı satırını KİLİTLER (`lockBalance`): hangi
 * kovadan ne kadar düşeceği eldeki kovalara bağlı bir hesap. Kilit transaction sonuna kadar
 * tutulur, eşzamanlı işlemler sıraya girer.
 */
@Injectable()
export class CreditsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: PrismaClient,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(BILLING_CONFIG) private readonly policy: CreditPolicy,
    // 18a — optional: unit tests construct this service directly.
    @Optional() @Inject(METRICS_REGISTRY) private readonly metrics?: MetricsRegistry,
  ) {}

  /**
   * Take `amount` credits for a generation INSIDE the caller's transaction.
   * The user row is locked first, so concurrent submits queue up and exactly
   * the affordable ones win. Expired lots are removed before the balance is
   * judged. Throws InsufficientCreditsError → caller's tx rolls back.
   */
  async charge(
    tx: Prisma.TransactionClient,
    input: { userId: string; amount: number; generationId: string },
  ): Promise<void> {
    // SEN4013 INC-01 · INC-02 — a negative amount passed the balance check and ADDED credits;
    // a fractional one was silently truncated by the database.
    this.assertWholeAmount(input.amount, 'Charge amount', 0);
    if (input.amount === 0) {
      return; // free template — no movement, no ledger noise
    }

    const available = await this.lockAndSettle(tx, input.userId);
    if (available === null || available < input.amount) {
      throw new InsufficientCreditsError({ required: input.amount, available: available ?? 0 });
    }

    await tx.user.update({
      where: { id: input.userId },
      data: { credits: { decrement: input.amount } },
    });
    const row = await tx.creditTransaction.create({
      data: {
        userId: input.userId,
        amount: -input.amount,
        type: 'CONSUME',
        generationId: input.generationId,
      },
    });
    await this.takeFromLots(tx, input.userId, input.amount, row.id);
    // 18a: counted as a positive flow — "how many credits were spent",
    // rate-able, unlike the balance snapshot.
    this.metrics?.creditsConsumed.inc(input.amount);
  }

  /**
   * Give the generation's CONSUME back exactly once. No CONSUME row →
   * no-op with a warn (pre-billing or free generations must not produce
   * retroactive refunds). A concurrent duplicate hits the
   * [generationId, type] unique belt and is logged as a no-op.
   */
  async refundForGeneration(
    generationId: string,
    db: PrismaClientOrTx = this.prisma,
  ): Promise<void> {
    /**
     * 44 — `ownsTransaction`: bu çağrı transaction'ı KENDİSİ mi açtı?
     *
     * Kural (genel, tek metoda özgü değil): bir constraint hatası YALNIZCA onu
     * yakalayan kod transaction'ın SAHİBİYSE yutulabilir. Çağıranın tx'i
     * verilmişse yutmak, blok zaten abort olduğu için sessiz bir `ROLLBACK`
     * üretir — çağıran "başarı" görür, yazması kaybolur. Gürültülü bir hata,
     * sessiz bir veri kaybından her zaman daha az zararlıdır.
     */
    const run = async (tx: Prisma.TransactionClient, ownsTransaction: boolean): Promise<void> => {
      const consume = await tx.creditTransaction.findUnique({
        where: { generationId_type: { generationId, type: 'CONSUME' } },
        include: { lotEntries: { select: { lotId: true, amount: true } } },
      });
      if (!consume) {
        this.logger.warn({ generationId }, 'Refund requested but no CONSUME row — no-op');
        return;
      }
      const { userId } = consume;
      const amount = -consume.amount; // CONSUME is negative
      let refundId: string;
      try {
        const refund = await tx.creditTransaction.create({
          data: {
            userId,
            amount,
            type: 'REFUND',
            generationId,
            reason: 'generation-failed-or-canceled',
          },
        });
        refundId = refund.id;
      } catch (error) {
        if (this.isUniqueViolation(error)) {
          if (!ownsTransaction) {
            // Çağıranın tx'i: yutmak sessiz rollback demek (44 §K3).
            this.logger.error(
              { generationId },
              'Refund unique belt hit inside a CALLER transaction — rethrowing (swallowing would silently roll the caller back)',
            );
            throw error;
          }
          this.logger.warn({ generationId }, 'Refund already exists (unique belt) — no-op');
          return;
        }
        throw error;
      }

      await this.lockBalance(tx, userId);
      if (consume.lotEntries.length === 0) {
        // 217 öncesinin harcaması hangi kovadan düştüğünü kaydetmedi; o günün bakiyesi
        // süresiz taşındığı için iadesi de süresiz bir kovaya döner.
        await this.openLot(tx, { userId, amount, expiresAt: null, transactionId: refundId });
        this.logger.warn(
          { generationId, userId, amount },
          'Refund for a consume without lot entries — returned to a new lot',
        );
      } else {
        for (const entry of consume.lotEntries) {
          await tx.creditLot.update({
            where: { id: entry.lotId },
            data: { remaining: { increment: -entry.amount } },
          });
        }
        await tx.creditLotEntry.createMany({
          data: consume.lotEntries.map((entry) => ({
            transactionId: refundId,
            lotId: entry.lotId,
            amount: -entry.amount,
          })),
        });
      }
      await tx.user.update({ where: { id: userId }, data: { credits: { increment: amount } } });
      // Süresi dolmuş bir kovaya dönen pay hemen ardından sona erer — harcanmasaydı da o an
      // silinmiş olacaktı.
      await this.settleExpiry(tx, userId);
      this.logger.info({ generationId, userId, amount }, 'Credits refunded');
      this.metrics?.creditsRefunded.inc(amount);
    };

    if (this.isFullClient(db)) {
      return db.$transaction((tx) => run(tx, true));
    }
    return run(db, false);
  }

  /**
   * Signed admin/system grant. Negative amounts (balance corrections) may
   * never push the balance below 0 — the user row is locked first, same as
   * charge. Returns the new balance.
   *
   * 184 — `db` bir transaction client'ıysa grant ÇAĞIRANIN transaction'ına
   * katılır (hoş geldin kredisi parmak iziyle aynı anda yazılır: ikisi de ya
   * var ya yok). O yolda benzersiz kemer ihlali YUTULMAZ, fırlatılır —
   * `refundForGeneration` ile aynı gerekçe (44 §K3): Postgres hatadan sonra
   * transaction'ı iptal eder, "no-op" demek çağıranı sessizce geri alırdı.
   */
  async grant(
    input: {
      userId: string;
      amount: number;
      reason: string;
      createdById?: string;
      /**
       * 42 — idempotency anahtarı. Verilirse ledger satırına `grant:<id>` olarak
       * yazılır ve benzersiz kemer ikinci yazmayı yapısal olarak engeller.
       * Verilmezse (script'ler) davranış değişmez — Postgres
       * UNIQUE indeksi çok sayıda NULL'a izin verir (ölçüldü, 42 §Ö2).
       */
      clientRequestId?: string;
    },
    db: PrismaClientOrTx = this.prisma,
  ): Promise<number> {
    if (input.amount === 0) {
      throw new ValidationError({
        message: 'Grant amount must not be 0',
        issues: [{ field: 'amount', message: 'must not be 0', code: 'zero-amount' }],
      });
    }
    // SEN4013 INC-02 — a fractional grant was silently truncated by the database.
    this.assertWholeAmount(input.amount, 'Grant amount');

    if (!this.isFullClient(db)) {
      // "Verildi" logu burada YAZILMAZ: commit çağıranındır, geri alabilir.
      return this.applyGrant(db, input);
    }

    try {
      const balance = await db.$transaction((tx) => this.applyGrant(tx, input));
      this.logger.info(
        { userId: input.userId, amount: input.amount, createdById: input.createdById },
        'Credits granted',
      );
      return balance;
    } catch (error) {
      /**
       * 42 — İDEMPOTENT TEKRAR: hata DEĞİL, no-op.
       *
       * `purchaseGrant`'in şekli birebir: benzersiz kemer ikinci yazmayı
       * reddeder, tüm transaction geri alınır (bakiye artmaz, ledger'a satır
       * girmez) ve çağırana GÜNCEL bakiye döner. Uç 200 verir — çağıran
       * açısından istek başarılı: kredi verildi, bir kez.
       *
       * Sessiz atlama YOK: warn ile görünür kalır.
       */
      if (input.clientRequestId !== undefined && this.isUniqueViolation(error)) {
        const user = await this.prisma.user.findUniqueOrThrow({
          where: { id: input.userId },
          select: { credits: true },
        });
        this.logger.warn(
          {
            userId: input.userId,
            amount: input.amount,
            clientRequestId: input.clientRequestId,
            createdById: input.createdById,
          },
          'Grant already applied (idempotency belt) — skipped',
        );
        return user.credits;
      }
      throw error;
    }
  }

  private async applyGrant(
    tx: Prisma.TransactionClient,
    input: {
      userId: string;
      amount: number;
      reason: string;
      createdById?: string;
      clientRequestId?: string;
    },
  ): Promise<number> {
    const available = await this.lockAndSettle(tx, input.userId);
    if (input.amount < 0 && (available === null || available < -input.amount)) {
      throw new InsufficientCreditsError({ required: -input.amount, available: available ?? 0 });
    }
    const user = await tx.user.update({
      where: { id: input.userId },
      data: { credits: { increment: input.amount } },
      select: { credits: true },
    });

    const row = await tx.creditTransaction.create({
      data: {
        userId: input.userId,
        amount: input.amount,
        type: 'GRANT',
        reason: input.reason,
        createdById: input.createdById,
        // Önek, Polar sipariş id'leriyle çakışmayı yapısal olarak imkânsız
        // kılar ve ledger'a bakan biri anahtarın kaynağını okuyabilir.
        idempotencyKey:
          input.clientRequestId === undefined ? undefined : `grant:${input.clientRequestId}`,
      },
    });
    if (input.amount > 0) {
      await this.openLot(tx, {
        userId: input.userId,
        amount: input.amount,
        expiresAt: this.expiryFromNow(),
        transactionId: row.id,
      });
    } else {
      // Negatif düzeltme harcama gibi en yakın bitecek kovadan düşer.
      await this.takeFromLots(tx, input.userId, -input.amount, row.id);
    }
    return user.credits;
  }

  /**
   * Idempotent purchase credit (11b): ledger PURCHASE row keyed by the
   * external order id (unique belt) + a new lot + balance increment, one
   * transaction. A webhook redelivery hits the belt and returns null — the
   * balance is structurally impossible to double-credit.
   */
  async purchaseGrant(input: {
    userId: string;
    credits: number;
    packageSlug: string;
    externalId: string;
    /**
     * 32-B1 — kredi miktarı NEREDEN geldi. Ledger'a yazılır ki bir satın almanın
     * checkout snapshot'ından mı yoksa geriye dönük paket okumasından mı
     * kredilendiği sonradan sorulabilsin; `legacy-db` satırlarının sıfıra inmesi
     * fallback'i silmenin tetikleyicisi.
     */
    source: 'snapshot' | 'legacy-db' | 'product';
    /**
     * 217 — ödemeyle AYNI transaction'da yazılacak ek kayıt (plan dönemi). Fırlatırsa ödeme de
     * yazılmaz; yeniden teslimde (kemer) hiç çağrılmaz.
     */
    alongside?: (tx: Prisma.TransactionClient) => Promise<void>;
  }): Promise<number | null> {
    // SEN4013 INC-03 · INC-04 — 0 credits wrote an empty lot; a negative amount only failed at
    // the database CHECK constraint with a raw driver error.
    this.assertWholeAmount(input.credits, 'Purchased credits', 1);
    let outcome: PurchaseOutcome;
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        // Kemer ilk yazmadır: yeniden teslim burada düşer ve aşağıdaki hiçbir şey koşmaz.
        const row = await tx.creditTransaction.create({
          data: {
            userId: input.userId,
            amount: input.credits,
            type: 'PURCHASE',
            reason: `purchase:${input.packageSlug}:${input.source}`,
            idempotencyKey: input.externalId,
          },
        });
        await this.lockAndSettle(tx, input.userId);
        await this.openLot(tx, {
          userId: input.userId,
          amount: input.credits,
          expiresAt: this.expiryFromNow(),
          transactionId: row.id,
        });
        await input.alongside?.(tx);
        const user = await tx.user.update({
          where: { id: input.userId },
          data: { credits: { increment: input.credits } },
          select: { credits: true, deletedAt: true },
        });
        return { credits: user.credits, accountDeleted: user.deletedAt !== null };
      });
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        this.logger.warn(
          { externalId: input.externalId, userId: input.userId },
          'Purchase already processed (idempotency belt) — idempotent skip',
        );
        return null;
      }
      throw error;
    }

    // Log ve sayaçlar commit'ten SONRA: geri alınan bir işlem "kredilendi" diye görünmesin.
    const order = { userId: input.userId, externalId: input.externalId };
    this.logger.info({ ...order, credits: input.credits }, 'Purchase credited');
    // 18a: closes the reported gap — PURCHASE ledger rows were written
    // but never read, so "did a sale come in?" had no answer.
    this.metrics?.purchases.inc();
    this.metrics?.purchaseCredits.inc(input.credits);
    if (outcome.accountDeleted) {
      this.logger.error(
        order,
        'Payment credited to a DELETED account — refund is manual, manual action needed',
      );
      this.metrics?.purchaseAnomaly.inc({ reason: 'deleted-account' });
    }
    return outcome.credits;
  }

  /**
   * 217 — hesap kapanırken bakiyenin tamamını tek bir hareketle siler ve silinen miktarı
   * döner. Süresi dolmuş ama henüz silinmemiş kovalar da boşalır: sonuçta `credits` sıfırdır.
   */
  async forfeitAll(
    tx: Prisma.TransactionClient,
    input: { userId: string; reason: string },
  ): Promise<number> {
    const credits = await this.lockBalance(tx, input.userId);
    if (credits === null || credits === 0) {
      return 0;
    }
    await tx.user.update({ where: { id: input.userId }, data: { credits: 0 } });
    const row = await tx.creditTransaction.create({
      data: { userId: input.userId, amount: -credits, type: 'CONSUME', reason: input.reason },
    });
    await this.takeFromLots(tx, input.userId, credits, row.id);
    return credits;
  }

  /**
   * 217 — İADE: verilen ödemelerin ve dağıtımların açtığı kovaların KALANINI siler ve kovaları
   * kapatır (bitişleri şimdiye çekilir). Harcanmış kredi geri istenmez (bakiye eksiye düşmez);
   * ama iade ANINDA süren bir üretim sonradan başarısız olursa kovaya dönen payı da hemen sona
   * erer — kapalı kovaya dönen kredi harcanamaz. Yeniden çağrılabilir.
   *
   * `matched` bu anahtarlarla eşleşen kova sayısıdır: 0 ise ödemeyi tanımıyoruz ya da kovası
   * ona bağlı değil (217 öncesi satın alma) — "silinecek bir şey kalmamış"tan farklı bir durum.
   */
  async voidGrants(input: {
    /** `purchaseGrant`'e verilen `externalId`'ler (Polar sipariş kimlikleri). */
    externalIds: readonly string[];
    /** `grant`'e verilen `clientRequestId`'ler. */
    clientRequestIds: readonly string[];
    reason: string;
  }): Promise<{ matched: number; removed: number }> {
    const keys = [...input.externalIds, ...input.clientRequestIds.map((id) => `grant:${id}`)];
    if (keys.length === 0) {
      return { matched: 0, removed: 0 };
    }
    const outcome = await this.prisma.$transaction(async (tx) => {
      const opened = await tx.creditLot.findMany({
        where: { transaction: { idempotencyKey: { in: keys } } },
        select: { id: true, userId: true },
      });
      const userIds = [...new Set(opened.map((lot) => lot.userId))];
      const [userId] = userIds;
      if (userId === undefined) {
        return null;
      }
      if (userIds.length > 1) {
        throw new UnexpectedError({
          message: 'Grants to void belong to more than one user',
          context: { users: userIds.length },
        });
      }
      const lotIds = opened.map((lot) => lot.id);
      await this.lockBalance(tx, userId);
      // Kilitten SONRA okunur: araya giren bir harcama kalanı değiştirmiş olabilir.
      const lots = await tx.creditLot.findMany({
        where: { id: { in: lotIds }, remaining: { gt: 0 } },
        select: { id: true, remaining: true },
      });
      const removed = await this.emptyLots(tx, userId, lots, input.reason);
      const now = new Date();
      await tx.creditLot.updateMany({
        where: { id: { in: lotIds }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        data: { expiresAt: now },
      });
      return { userId, matched: lotIds.length, removed };
    });
    if (outcome === null) {
      return { matched: 0, removed: 0 };
    }
    if (outcome.removed > 0) {
      this.logger.info(
        { userId: outcome.userId, amount: outcome.removed, reason: input.reason },
        'Granted credits removed',
      );
    }
    return { matched: outcome.matched, removed: outcome.removed };
  }

  /** Bu sipariş kimliğiyle bir defter hareketi var mı (kredilendi ya da engellendi). */
  async isOrderRecorded(externalId: string): Promise<boolean> {
    const row = await this.prisma.creditTransaction.findUnique({
      where: { idempotencyKey: externalId },
      select: { id: true },
    });
    return row !== null;
  }

  /**
   * 217 — ödemesi HENÜZ işlenmemiş bir siparişin tam iadesi: sipariş kimliğiyle sıfır kredilik
   * bir hareket yazar. O kimlik `purchaseGrant`'in kemeridir; ödeme bildirimi sonradan gelirse
   * (5xx sonrası yeniden deneme, panelden elle yeniden teslim) "yeniden teslim" sayılır ve
   * kredilenmez. Yazdıysa `true`; kimlik zaten kayıtlıysa `false` (ödeme araya girmiş).
   */
  async blockOrder(input: {
    userId: string;
    externalId: string;
    reason: string;
  }): Promise<boolean> {
    try {
      await this.prisma.creditTransaction.create({
        data: {
          userId: input.userId,
          amount: 0,
          type: 'PURCHASE',
          reason: input.reason,
          idempotencyKey: input.externalId,
        },
      });
      return true;
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        return false;
      }
      throw error;
    }
  }

  /**
   * 207 · 217 — kullanıcıya GÖSTERİLEN bakiye. Süresi dolmuş ama henüz silinmemiş kova
   * sayılmaz: harcanamayacak bir krediyi göstermek, ilk üretimde "yetersiz kredi" sürprizi
   * olurdu. Okuma hiçbir şey yazmaz; silme harcamada ya da süpürmede olur.
   */
  async getBalance(userId: string): Promise<CreditBalance> {
    await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true } });
    const lots = await this.prisma.creditLot.findMany({
      where: {
        userId,
        remaining: { gt: 0 },
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      select: { remaining: true, expiresAt: true },
      orderBy: SPEND_ORDER,
    });
    const expiring: CreditBalance['expiring'] = [];
    for (const lot of lots) {
      if (lot.expiresAt === null) {
        continue;
      }
      const last = expiring.at(-1);
      if (last !== undefined && last.expiresAt.getTime() === lot.expiresAt.getTime()) {
        last.amount += lot.remaining;
      } else {
        expiring.push({ amount: lot.remaining, expiresAt: lot.expiresAt });
      }
    }
    return { credits: lots.reduce((sum, lot) => sum + lot.remaining, 0), expiring };
  }

  /**
   * 207 · 217 — süresi dolmuş kovaları siler; kaç kullanıcının kredisi silindiğini döner.
   * Harcama, iade ve düzeltme süresi dolanı zaten kendi başına siler; bu süpürme, hiçbir
   * işlem yapmayan kullanıcının GÖRÜNEN bakiyesi için var. `userIds` aramayı daraltır.
   */
  async expireDueCredits(options: { userIds?: string[] } = {}): Promise<number> {
    const due = await this.prisma.creditLot.findMany({
      where: {
        remaining: { gt: 0 },
        expiresAt: { lte: new Date() },
        ...(options.userIds !== undefined ? { userId: { in: options.userIds } } : {}),
      },
      select: { userId: true },
      distinct: ['userId'],
      take: EXPIRE_SWEEP_BATCH,
    });
    let expired = 0;
    for (const { userId } of due) {
      const removed = await this.prisma.$transaction(async (tx) => {
        const locked = await this.lockBalance(tx, userId);
        return locked === null ? 0 : this.settleExpiry(tx, userId);
      });
      if (removed > 0) {
        expired += 1;
      }
    }
    return expired;
  }

  /**
   * Kullanıcı satırını bu transaction için kilitler ve GÜNCEL bakiyeyi döndürür. Etkisiz bir
   * UPDATE … RETURNING: satır kilidi alınır ve değer aynı deyimde okunur; kullanıcı yoksa
   * `null` (fırlatmaz).
   */
  private async lockBalance(tx: Prisma.TransactionClient, userId: string): Promise<number | null> {
    const [row] = await tx.user.updateManyAndReturn({
      where: { id: userId },
      data: { credits: { increment: 0 } },
      select: { credits: true },
    });
    return row?.credits ?? null;
  }

  /** Kilitler, süresi dolan kovaları siler ve HARCANABİLİR bakiyeyi döndürür. */
  private async lockAndSettle(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<number | null> {
    const credits = await this.lockBalance(tx, userId);
    return credits === null ? null : credits - (await this.settleExpiry(tx, userId));
  }

  /** Süresi dolmuş kovaların kalanını tek bir EXPIRE hareketiyle siler; silinen miktarı döner. */
  private async settleExpiry(tx: Prisma.TransactionClient, userId: string): Promise<number> {
    const due = await tx.creditLot.findMany({
      where: { userId, remaining: { gt: 0 }, expiresAt: { lte: new Date() } },
      select: { id: true, remaining: true },
    });
    const total = await this.emptyLots(tx, userId, due, 'credits-expired');
    if (total > 0) {
      this.logger.info({ userId, amount: total, lots: due.length }, 'Credits expired');
    }
    return total;
  }

  /** Verilen kovaların kalanını tek bir EXPIRE hareketiyle siler; silinen miktarı döner. */
  private async emptyLots(
    tx: Prisma.TransactionClient,
    userId: string,
    lots: readonly { id: string; remaining: number }[],
    reason: string,
  ): Promise<number> {
    const total = lots.reduce((sum, lot) => sum + lot.remaining, 0);
    if (total === 0) {
      return 0;
    }
    const row = await tx.creditTransaction.create({
      data: { userId, amount: -total, type: 'EXPIRE', reason },
    });
    await tx.creditLotEntry.createMany({
      data: lots.map((lot) => ({ transactionId: row.id, lotId: lot.id, amount: -lot.remaining })),
    });
    await tx.creditLot.updateMany({
      where: { id: { in: lots.map((lot) => lot.id) } },
      data: { remaining: 0 },
    });
    await tx.user.update({ where: { id: userId }, data: { credits: { decrement: total } } });
    return total;
  }

  /** SEN4013 — rejects amounts the ledger cannot represent: not a whole number, or below `min`. */
  private assertWholeAmount(amount: number, label: string, min?: number): void {
    if (Number.isInteger(amount) && (min === undefined || amount >= min)) {
      return;
    }
    const rule = min === undefined ? 'a whole number' : `a whole number of at least ${min}`;
    throw new ValidationError({
      message: `${label} must be ${rule}`,
      issues: [{ field: 'amount', message: `must be ${rule}`, code: 'invalid-amount' }],
    });
  }

  private expiryFromNow(): Date {
    return new Date(Date.now() + this.policy.creditValidityDays * DAY_MS);
  }

  private async openLot(
    tx: Prisma.TransactionClient,
    input: { userId: string; amount: number; expiresAt: Date | null; transactionId: string },
  ): Promise<void> {
    await tx.creditLot.create({
      data: {
        userId: input.userId,
        granted: input.amount,
        remaining: input.amount,
        expiresAt: input.expiresAt,
        transactionId: input.transactionId,
      },
    });
  }

  /**
   * `amount` krediyi kovalardan harcama sırasıyla düşer ve hareketin kova girdilerini yazar.
   * Kovalar bakiyeyi karşılamıyorsa değişmez bozulmuştur: fırlatır, transaction geri alınır.
   */
  private async takeFromLots(
    tx: Prisma.TransactionClient,
    userId: string,
    amount: number,
    transactionId: string,
  ): Promise<void> {
    const lots = await tx.creditLot.findMany({
      where: { userId, remaining: { gt: 0 } },
      select: { id: true, remaining: true },
      orderBy: SPEND_ORDER,
    });
    const taken: { lotId: string; amount: number }[] = [];
    let left = amount;
    for (const lot of lots) {
      if (left === 0) {
        break;
      }
      const part = Math.min(lot.remaining, left);
      taken.push({ lotId: lot.id, amount: part });
      left -= part;
    }
    if (left > 0) {
      throw new UnexpectedError({
        message: 'Credit lots do not cover the balance',
        context: { userId, amount, missing: left },
      });
    }
    for (const part of taken) {
      await tx.creditLot.update({
        where: { id: part.lotId },
        data: { remaining: { decrement: part.amount } },
      });
    }
    await tx.creditLotEntry.createMany({
      data: taken.map((part) => ({ transactionId, lotId: part.lotId, amount: -part.amount })),
    });
  }

  /**
   * 217 — CANLI TUTARLILIK DENETİMİ: bakiyesi, defterinin toplamı ve kovalarının toplamı
   * birbirini tutmayan kullanıcıları bulur, sayar ve loglar. Yalnız OKUR, hiçbir şeyi
   * düzeltmez: hangi sayının doğru olduğuna bir insan karar verir.
   *
   * Tek sorgudur, yani tek bir anlık görüntüye bakar: o an süren bir harcama (bakiye ve kova
   * aynı transaction'da yazılır) yanlış bulgu üretmez.
   */
  async auditBalances(options: { userIds?: string[] } = {}): Promise<BalanceMismatch[]> {
    const scope =
      options.userIds === undefined
        ? Prisma.empty
        : Prisma.sql`AND u."id" IN (${Prisma.join(options.userIds.length > 0 ? options.userIds : [''])})`;
    const mismatches = await this.prisma.$queryRaw<BalanceMismatch[]>`
      SELECT u."id" AS "userId",
             u."credits" AS "credits",
             COALESCE(l."total", 0)::int AS "lots",
             COALESCE(t."total", 0)::int AS "ledger"
      FROM "User" u
      LEFT JOIN (
        SELECT "userId", SUM("remaining") AS "total" FROM "CreditLot" GROUP BY "userId"
      ) l ON l."userId" = u."id"
      LEFT JOIN (
        SELECT "userId", SUM("amount") AS "total" FROM "CreditTransaction" GROUP BY "userId"
      ) t ON t."userId" = u."id"
      WHERE (u."credits" <> COALESCE(l."total", 0) OR u."credits" <> COALESCE(t."total", 0))
        ${scope}
      ORDER BY u."id"
      LIMIT ${AUDIT_REPORT_LIMIT}
    `;
    for (const mismatch of mismatches) {
      this.logger.error(
        { ...mismatch },
        'Credit balance, ledger and lots disagree — manual action needed',
      );
    }
    if (mismatches.length > 0) {
      this.metrics?.creditLedgerMismatch.inc(mismatches.length);
    }
    return mismatches;
  }

  /** Test/audit helper: the ledger sum that must equal User.credits. */
  async ledgerSum(userId: string): Promise<number> {
    const agg = await this.prisma.creditTransaction.aggregate({
      where: { userId },
      _sum: { amount: true },
    });
    return agg._sum.amount ?? 0;
  }

  private isUniqueViolation(error: unknown): boolean {
    return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
  }

  private isFullClient(db: PrismaClientOrTx): db is PrismaClient {
    return '$transaction' in db;
  }
}

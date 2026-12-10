import { Injectable, Inject, Optional } from '@nestjs/common';
import type { PrismaClient } from '@vispho/database';
import type { Logger } from '@vispho/core-logger';
import { UnexpectedError, ValidationError } from '@vispho/core-errors';
import { METRICS_REGISTRY, type MetricsRegistry } from '@vispho/module-observability';
import { PRISMA_CLIENT } from '@vispho/database';
import { LOGGER } from '@vispho/core-logger';
import { addMonths } from './add-months.js';
import { CreditsService } from './credits.service.js';

const GRANT_SWEEP_BATCH = 200;

/**
 * 213 — olağan yenilemede yeni dönemin ödemesi eskisi biterken gelir. Eski dönemin bundan
 * uzun süresi varken gelen yeni dönem ödemesi olağan değildir (ikinci bir abonelik?).
 */
const RUNNING_PERIOD_TOLERANCE_MS = 24 * 60 * 60 * 1000;

/** Bir dönemin `index`'inci dağıtımının kredi hareketi anahtarı (ilk dağıtım siparişin kendisidir). */
const grantRequestId = (periodId: string, index: number): string => `period-${periodId}-${index}`;

export interface OpenPlanPeriodInput {
  /** Polar sipariş kimliği: dönemin kimliği ve yeniden teslim kemeri. */
  orderId: string;
  userId: string;
  subscriptionId: string | null;
  packageSlug: string;
  /** Her ay verilen kredi. */
  creditsPerGrant: number;
  /** Ödemenin karşıladığı ay sayısı: aylık planda 1, yıllık planda 12. */
  months: number;
  source: 'snapshot' | 'legacy-db' | 'product';
  /**
   * Siparişin oluştuğu an. Dönem BURADAN sayılır, bildirimin işlendiği andan değil: geç teslim
   * edilen bir ödemede dönem geç bitseydi, Polar'ın takvimindeki bir sonraki yenileme "süren
   * dönem varken ödeme" (ikinci abonelik belirtisi) diye yanlış alarm çaldırırdı. Verilmezse
   * ya da ileri tarihliyse şimdi.
   */
  paidAt?: Date;
}

/**
 * Tam iade edilen siparişi ne kadar tanıyoruz:
 *  - `linked`: kredisi ya da dönemi bu siparişe bağlı — karşılığı geri alındı (ya da kalmamıştı).
 *  - `unlinked`: defterde hareketi var ama kovası ona bağlı değil (217 öncesi satın alma).
 *  - `never`: defterde yok — ödemesi henüz işlenmedi; sonradan kredilenmesin diye engellendi.
 * Son ikisinde hiçbir kredi geri alınmamıştır: bir insan bakmalı.
 */
export type RefundedOrderSeen = 'linked' | 'unlinked' | 'never';

/**
 * 217 — ödenmiş plan dönemleri ve kredi dağıtımları.
 *
 * Polar'ın her abonelik siparişi bir dönem açar. İlk ayın kredisi ödemeyle AYNI
 * transaction'da yazılır; yıllık planın sonraki ayları `grantDue` ile, zamanı gelince.
 * Polar yıllık planda yılda tek sipariş yollar: aylık dağıtımın tek sahibi bu servistir.
 */
@Injectable()
export class PlanPeriodsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: PrismaClient,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(CreditsService) private readonly credits: CreditsService,
    @Optional() @Inject(METRICS_REGISTRY) private readonly metrics?: MetricsRegistry,
  ) {}

  /**
   * Ödenmiş bir plan siparişini döneme çevirir ve ilk ayın kredisini yazar; yeni bakiyeyi
   * döner. Aynı siparişin yeniden teslimi hiçbir şey yazmaz ve `null` döner.
   */
  async open(input: OpenPlanPeriodInput): Promise<number | null> {
    // SEN4013 INC-04 — a month count below 1 only failed at the database CHECK constraint, with a
    // raw driver error instead of a validation error.
    if (!Number.isInteger(input.months) || input.months < 1) {
      throw new ValidationError({
        message: 'Plan period months must be a whole number of at least 1',
        issues: [{ field: 'months', message: 'must be a whole number of at least 1', code: 'invalid-months' }],
      });
    }
    const now = new Date();
    const startsAt = input.paidAt !== undefined && input.paidAt < now ? input.paidAt : now;
    let runningUntil: Date | null = null;
    const balance = await this.credits.purchaseGrant({
      userId: input.userId,
      credits: input.creditsPerGrant,
      packageSlug: input.packageSlug,
      externalId: input.orderId,
      source: input.source,
      alongside: async (tx) => {
        const running = await tx.planPeriod.findFirst({
          where: {
            userId: input.userId,
            endedAt: null,
            endsAt: { gt: new Date(now.getTime() + RUNNING_PERIOD_TOLERANCE_MS) },
          },
          select: { endsAt: true },
          orderBy: { endsAt: 'desc' },
        });
        runningUntil = running?.endsAt ?? null;
        await tx.planPeriod.create({
          data: {
            userId: input.userId,
            orderId: input.orderId,
            subscriptionId: input.subscriptionId,
            packageSlug: input.packageSlug,
            creditsPerGrant: input.creditsPerGrant,
            grantsTotal: input.months,
            grantsDone: 1,
            startsAt,
            endsAt: addMonths(startsAt, input.months),
            nextGrantAt: input.months > 1 ? addMonths(startsAt, 1) : null,
          },
        });
      },
    });
    if (balance === null) {
      return null;
    }
    if (runningUntil !== null) {
      this.logger.error(
        { orderId: input.orderId, userId: input.userId, until: runningUntil },
        'Plan payment arrived while an earlier period is still running — possible second subscription, manual action needed',
      );
      this.metrics?.purchaseAnomaly.inc({ reason: 'overlapping-period' });
    }
    return balance;
  }

  /**
   * Zamanı gelen dağıtımları yazar; yazılan dağıtım sayısını döner. Tick başına dönem başına
   * EN ÇOK bir dağıtım: geride kalmış bir dönem sonraki tick'lerde yetişir.
   *
   * Çifte dağıtım iki katmanla imkânsız: sayaç koşullu bir UPDATE ile ilerler (yarışan ikinci
   * tick satırı bulamaz), kredi hareketi de dönem + sıra numarasıyla anahtarlıdır.
   *
   * Bir dönem düşerse ötekiler yine yazılır, sonra FIRLATIR: tick kalp atışı bırakmaz ve
   * alarm çalar. Düşen dönemin sayacı ilerlemez, sonraki tick yeniden dener.
   */
  async grantDue(): Promise<number> {
    const now = new Date();
    const due = await this.prisma.planPeriod.findMany({
      where: { endedAt: null, nextGrantAt: { lte: now }, user: { deletedAt: null } },
      select: { id: true },
      orderBy: { nextGrantAt: 'asc' },
      take: GRANT_SWEEP_BATCH,
    });
    let granted = 0;
    const failed: string[] = [];
    for (const { id } of due) {
      try {
        if (await this.grantNext(id, now)) {
          granted += 1;
        }
      } catch (error) {
        // Bir dönemin hatası ötekilerin kredisini durdurmaz; döngü biter, hata sonra fırlar.
        failed.push(id);
        this.logger.error(
          { periodId: id, err: error },
          'Plan period grant failed — period left untouched, manual action needed',
        );
      }
    }
    if (failed.length > 0) {
      throw new UnexpectedError({
        message: 'Plan period grants failed',
        context: { failed: failed.length, granted, periodIds: failed.slice(0, 10) },
      });
    }
    return granted;
  }

  /**
   * TAM İADE edilen siparişin karşılığını geri alır: dönemi varsa kapatır (dağıtım durur) ve
   * o siparişin verdiği kredilerin kalanını siler. Tek seferlik pakette dönem yoktur, yalnız
   * kredi silinir. Yeniden çağrılabilir; tanımadığımız sipariş hiçbir şeye dokunmaz.
   *
   * Polar bir abonelik siparişi iade edilince aboneliği SÜRDÜRÜR (sandbox, 2026-10-12;
   * polar.sh/docs/features/refunds): "bu ödemenin karşılığı artık yok" bilgisini biz çıkarırız.
   */
  async refundOrder(
    orderId: string,
    context: { userId: string | null } = { userId: null },
  ): Promise<{ orderSeen: RefundedOrderSeen; periodClosed: boolean; creditsRemoved: number }> {
    // Önce kapat, SONRA sayacı oku: o an bir tick ay yazıyorsa satır kilidinde beklenir ve
    // yazdığı ay da silinecekler arasına girer.
    const { count: closed } = await this.prisma.planPeriod.updateMany({
      where: { orderId, endedAt: null },
      data: { endedAt: new Date(), nextGrantAt: null },
    });
    const period = await this.prisma.planPeriod.findUnique({
      where: { orderId },
      select: { id: true, grantsDone: true },
    });
    const { matched, removed } = await this.credits.voidGrants({
      externalIds: [orderId],
      clientRequestIds:
        period === null
          ? []
          : Array.from({ length: Math.max(period.grantsDone - 1, 0) }, (_, i) =>
              grantRequestId(period.id, i + 2),
            ),
      reason: 'order-refunded',
    });
    const orderSeen = await this.classifyRefunded(orderId, period !== null || matched > 0, context);
    if (closed > 0 || removed > 0) {
      this.logger.warn(
        { orderId, periodClosed: closed > 0, creditsRemoved: removed },
        'Refunded order — period closed and remaining credits removed',
      );
    }
    return { orderSeen, periodClosed: closed > 0, creditsRemoved: removed };
  }

  private async classifyRefunded(
    orderId: string,
    linked: boolean,
    context: { userId: string | null },
  ): Promise<RefundedOrderSeen> {
    if (linked) {
      return 'linked';
    }
    if (await this.credits.isOrderRecorded(orderId)) {
      return 'unlinked';
    }
    if (context.userId === null) {
      return 'never';
    }
    // Ödeme tam bu arada işlendiyse kimlik artık kayıtlıdır: engel yazılamaz, sipariş "bağsız"
    // sayılır ve çağıran alarm çalar.
    const blocked = await this.credits.blockOrder({
      userId: context.userId,
      externalId: orderId,
      reason: 'refunded-before-paid',
    });
    return blocked ? 'never' : 'unlinked';
  }

  /**
   * Abonelik HEMEN sonlandı (`subscription.revoked`): süren dönemleri kapatır, sonraki ayların
   * kredisi yazılmaz. Verilmiş kredi kalır ve kendi süresince kullanılır — sonlandırma bir iade
   * değildir. Kapanan dönem sayısını döner.
   */
  async closeBySubscription(subscriptionId: string): Promise<number> {
    const { count } = await this.prisma.planPeriod.updateMany({
      where: { subscriptionId, endedAt: null },
      data: { endedAt: new Date(), nextGrantAt: null },
    });
    if (count > 0) {
      this.logger.info({ subscriptionId, periods: count }, 'Subscription revoked — periods closed');
    }
    return count;
  }

  /** Bir dönemin sıradaki dağıtımını yazar; yazacak bir şey kalmadıysa `false`. */
  private async grantNext(id: string, now: Date): Promise<boolean> {
    const done = await this.prisma.$transaction(async (tx) => {
      const [period] = await tx.planPeriod.updateManyAndReturn({
        where: { id, endedAt: null, nextGrantAt: { lte: now } },
        data: { grantsDone: { increment: 1 } },
      });
      if (period === undefined) {
        return null;
      }
      const index = period.grantsDone;
      await tx.planPeriod.update({
        where: { id },
        data: {
          nextGrantAt: index < period.grantsTotal ? addMonths(period.startsAt, index) : null,
        },
      });
      await this.credits.grant(
        {
          userId: period.userId,
          amount: period.creditsPerGrant,
          reason: `plan:${period.packageSlug}:${index}/${period.grantsTotal}`,
          clientRequestId: grantRequestId(period.id, index),
        },
        tx,
      );
      return { userId: period.userId, orderId: period.orderId, index, of: period.grantsTotal };
    });
    if (done === null) {
      return false;
    }
    this.logger.info({ ...done }, 'Plan period credits granted');
    return true;
  }
}

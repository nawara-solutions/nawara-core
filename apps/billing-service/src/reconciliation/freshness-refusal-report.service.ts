import { Inject, Injectable } from '@nestjs/common';
import { DbService, RateLimitService } from '@nawara/service-kit';
import { BILLING_CONFIG } from '../config/billing-config.token.js';
import type { BillingConfig } from '../config/billing-config.js';
import { notFound } from '../domain/errors.js';
import { OWNER_AUTHORITY, type OwnerAuthority } from '../platforms/owner-authority.client.js';
import type { FreshnessRefusedEffect } from '../refunds/freshness-refusal-recorder.js';
import type { VerifiedRefundOwner } from '../refunds/refund-owner.guard.js';
import { everyPlatformAllowed, ownerLossPage, scanVisibleLosses } from './owner-loss-page.js';

export const FRESHNESS_REFUSALS_DEFAULT_LIMIT = 10;
export const FRESHNESS_REFUSALS_MAX_LIMIT = 25;
/** Reads per Owner and Company per minute (a constant, never configuration). */
export const FRESHNESS_REFUSALS_RATE_LIMIT = { limit: 20, windowSec: 60 } as const;
export const FRESHNESS_REFUSALS_RATE_BUCKET = 'billing-freshness-refusals';
/** What the rows are, stated with every answer. */
export const FRESHNESS_REFUSALS_MEANING = 'Incomplete evidence. Each recorded hour means Billing recorded at least one worker report, in that UTC hour, that the database refused '
  + 'this effect because its Payment read was not fresh. It is not a refusal count, a minimum number of refusal hours, a waiting time, a cause or a fact about Payment, '
  + 'and a missing hour proves nothing. No financial decision reads it.';

export type FreshnessRefusalState = 'applied' | 'recovery_review' | 'overlap' | 'not_applied';

interface RefusalRow {
  disputeId: string; paymentId: string; effect: FreshnessRefusedEffect; amount: string; currency: string; lossRecordedAt: Date;
  firstHour: Date; lastHour: Date; hours: number; state: FreshnessRefusalState; platforms: (string | null)[] | null;
}

/**
 * Core V2 R3-F2 B-1c (the Owner's GO of 2026-12-01; design Revision 11): the Owner's read of the freshness refusals Billing recorded (migration 0058).
 * OBSERVATION ONLY, not in production. It reads Billing's own rows only (never Payment or a provider), and writes nothing but its rate-limit counter.
 *
 *   * Scope: the Company is the verified Owner's (the invoice's Company seller), applied before grouping and paging. EVERY product of the invoice must
 *     name a Platform and each one is verified live; a loss whose Platforms are not all known is never listed (stricter than B-0).
 *   * `state` is derived now from existing rows, first match wins: this loss's own effect row, a recovery review, a refund overlap, otherwise
 *     `not_applied`, which says nothing about eligibility, a current refusal or a retry. A later application keeps the history.
 *   * There is one purchase effect per dispute, so one item per dispute; paging is B-0's, with its accepted Low residual (`skip` can show that hidden
 *     losses of the Owner's OWN Company exist, never which).
 */
@Injectable()
export class FreshnessRefusalReport {
  constructor(
    private readonly db: DbService,
    private readonly rateLimit: RateLimitService,
    @Inject(OWNER_AUTHORITY) private readonly owners: OwnerAuthority,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig,
  ) {}

  async report(owner: VerifiedRefundOwner, q: { after?: string; skip?: string; limit?: string }) {
    if (this.config.isProduction) throw notFound();
    const page = ownerLossPage(q, { defaultLimit: FRESHNESS_REFUSALS_DEFAULT_LIMIT, maxLimit: FRESHNESS_REFUSALS_MAX_LIMIT });
    await this.rateLimit.assert(FRESHNESS_REFUSALS_RATE_BUCKET, `${owner.companyId}:${owner.userId}`, FRESHNESS_REFUSALS_RATE_LIMIT);
    const allowed = everyPlatformAllowed((platformId) => this.owners.platformAllowed(owner.bearer, platformId, AbortSignal.timeout(this.config.authTimeoutMs)));
    const { visible, next, stoppedAtSkipLimit } = await scanVisibleLosses(page, (after, limit, offset) => this.refusals(owner.companyId, after, limit, offset), async (r) => {
      const platforms = (r.platforms ?? []).filter((x): x is string => typeof x === 'string');
      return platforms.length > 0 && platforms.length === r.platforms!.length && allowed(platforms);
    });
    return {
      kind: 'freshness_refusal_history' as const,
      observationOnly: true as const,
      automaticAction: 'none' as const,
      evidence: { completeness: 'incomplete' as const, unit: 'recorded_utc_hours' as const, meaning: FRESHNESS_REFUSALS_MEANING },
      page: { limit: page.limit, next, stoppedAtSkipLimit },
      items: visible.map((r) => ({
        disputeId: r.disputeId,
        paymentId: r.paymentId,
        amount: Number(r.amount),
        currency: r.currency,
        lossRecordedAt: r.lossRecordedAt.toISOString(),
        effect: { category: r.effect, state: r.state },
        observations: { earliestRecordedHour: r.firstHour.toISOString(), latestRecordedHour: r.lastHour.toISOString(), recordedObservationHours: r.hours },
      })),
    };
  }

  /** The Company's recorded refusals, one row per dispute, keyset by dispute id. The state and Platforms are read for the page's rows only. */
  private async refusals(companyId: string, after: string | null, limit: number, offset: number): Promise<RefusalRow[]> {
    const { rows } = await this.db.query<RefusalRow>(
      `WITH page AS (
         SELECT r."disputeId", r.effect, min(r.hour) AS "firstHour", max(r.hour) AS "lastHour", count(*)::int AS hours, i.id AS "invoiceId",
                l."paymentId", l."chargebackAmount" AS amount, trim(l."chargebackCurrency") AS currency, l."recordedAt" AS "lossRecordedAt"
           FROM loss_effect_freshness_refusal r JOIN payment_dispute_loss l ON l."disputeId" = r."disputeId"
           JOIN payment_request pr ON pr.id = l."paymentRequestId" JOIN invoice i ON i.id = pr."invoiceId"
          WHERE i."sellerType" = 'company' AND i."sellerId" = $1 AND ($2::uuid IS NULL OR r."disputeId" > $2)
          GROUP BY r."disputeId", r.effect, i.id, l."paymentId", l."chargebackAmount", l."chargebackCurrency", l."recordedAt"
          ORDER BY r."disputeId" LIMIT $3 OFFSET $4
       )
       SELECT p."disputeId", p."paymentId", p.effect, p.amount, p.currency, p."lossRecordedAt", p."firstHour", p."lastHour", p.hours,
              CASE WHEN p.effect = 'direct_chargeback_write_off'
                        AND EXISTS (SELECT 1 FROM financial_loss f WHERE f.kind = 'direct_chargeback_write_off' AND f."disputeId" = p."disputeId") THEN 'applied'
                   WHEN p.effect = 'recovery_obligation' AND EXISTS (SELECT 1 FROM recovery_obligation o WHERE o."disputeId" = p."disputeId") THEN 'applied'
                   WHEN EXISTS (SELECT 1 FROM recovery_review v WHERE v."disputeId" = p."disputeId") THEN 'recovery_review'
                   WHEN billing_loss_overlap(p."disputeId") THEN 'overlap'
                   ELSE 'not_applied' END AS state,
              (SELECT array_agg(DISTINCT x."platformId") FROM invoice_line il JOIN product x ON x.id = il."productId" WHERE il."invoiceId" = p."invoiceId") AS platforms
         FROM page p ORDER BY p."disputeId"`,
      [companyId, after, limit, offset]);
    return rows;
  }
}

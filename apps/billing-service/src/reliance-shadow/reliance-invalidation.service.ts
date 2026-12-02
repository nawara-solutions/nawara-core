import { Inject, Injectable, Logger } from '@nestjs/common';
import { DbService, type Queryable } from '@nawara/service-kit';
import { BillingAudit } from '../audit/billing-audit.js';
import type { TransitionContext } from '../domain/actors.js';
import { statedInvalidation, type StatedInvalidation } from './payment-reliance-client.js';
import { RELIANCE_SHADOW_DB } from './reliance-shadow.tokens.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EFFECTS = ['direct_chargeback_write_off', 'recovery_obligation'];

/** Where Billing learned an invalidation: the verified EVT-11 delivery, or the PAY-19 backstop. */
export type InvalidationSource = { kind: 'event'; eventId: string } | { kind: 'reread' };
/** One invalidation's storage: new, already stored the same, or contradicting what is stored (never overwritten). */
export type StoreOutcome = 'stored' | 'duplicate' | 'conflict';
/**
 * One EVT-11 delivery: stored (or already), `deferred` (its intent exists but its PAY-17 answer is not stored yet: recorded as unmatched, and the backstop
 * re-reads PAY-19 once the answer is stored), or refused: `unknown_intent`, `binding_mismatch`, `conflict` (permanent: dead-lettered for review).
 */
export type ConsumeOutcome = StoreOutcome | 'deferred' | 'unknown_intent' | 'binding_mismatch' | 'malformed';

export interface ReviewItem {
  id: string; intentId: string; disputeId: string; paymentId: string; effect: string; reason: string; kind: 'review' | 'money_movement' | 'note';
  platformId: string | null; openedAt: Date; detail: string; statedAt: Date | null; observedAt: Date; receivedAt: Date; source: string;
  exposureCaseId: string | null; paymentMonitoring: string | null;
}

/**
 * Core V2 R3-F2 M4b P2b (migration 0062; design Revision 17 §5; the Owner's GO of 2026-12-02: D4, P2-V). NON-FINANCIAL: Payment's invalidations of a
 * reliance Billing's shadow recorded, and the review (or note) each opens. It writes only 0062's tables and, for a review, its audit intent; it reads
 * no financial row to decide, locks none, and never opens, changes or closes a case, a hold, an allocation, an obligation or a loss. A verified late
 * payout is linked to the EXISTING exposure handling by a plain read; that handling is unchanged. Development and simulation only (the shadow's flag).
 */
@Injectable()
export class RelianceInvalidationService {
  private readonly log = new Logger('BillingRelianceInvalidation');

  constructor(
    @Inject(RELIANCE_SHADOW_DB) private readonly db: DbService,
    @Inject(BillingAudit) private readonly audit: BillingAudit,
  ) {}

  /**
   * In the caller's transaction: the invalidation once (by Payment's id and by intent and reason), then its review once with its kind derived by the
   * database (D4), then, for a `review` or `money_movement` only, its audit intent. A second statement that differs is a conflict and changes nothing.
   */
  async store(q: Queryable, intentId: string, relianceId: string, i: StatedInvalidation, source: InvalidationSource, ctx: TransitionContext): Promise<StoreOutcome> {
    const inserted = (await q.query<{ id: string }>(
      `INSERT INTO reliance_invalidation ("intentId", "relianceId", "invalidationId", reason, detail, "statedAt", "observedAt", source, "eventId")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING RETURNING id`,
      [intentId, relianceId, i.invalidationId, i.reason, i.detail, i.statedAt, i.observedAt, source.kind, source.kind === 'event' ? source.eventId : null])).rows[0];
    if (!inserted) {
      const prior = (await q.query<{ invalidationId: string; intentId: string; relianceId: string; reason: string; detail: string; statedAt: Date | null; observedAt: Date }>(
        `SELECT "invalidationId", "intentId", "relianceId", reason, detail, "statedAt", "observedAt" FROM reliance_invalidation
          WHERE "invalidationId" = $1 OR ("intentId" = $2 AND reason = $3)`, [i.invalidationId, intentId, i.reason])).rows;
      const same = prior.length > 0 && prior.every((p) => p.invalidationId === i.invalidationId && p.intentId === intentId && p.relianceId === relianceId
        && p.reason === i.reason && p.detail === i.detail && (p.statedAt === null ? i.statedAt === null : i.statedAt !== null && p.statedAt.getTime() === Date.parse(i.statedAt))
        && p.observedAt.getTime() === Date.parse(i.observedAt));
      if (!same) this.log.error(`reliance_invalidation_conflict intent=${intentId} reason=${i.reason} — a different statement than the one stored; nothing changed; needs review`);
      return same ? 'duplicate' : 'conflict';
    }
    const review = (await q.query<{ id: string; kind: string; disputeId: string; effect: string }>(
      `INSERT INTO reliance_review ("intentId", reason) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id, kind, "disputeId", effect`,
      [intentId, i.reason])).rows[0];
    if (review && review.kind !== 'note') {
      await this.audit.record(q, 'reliance_review.opened', {
        organizationId: null, resource: { type: 'reliance_review', id: review.id }, // unscoped, as stalled_work: the Owner reads BIL-36
        changes: { intent_id: intentId, reason: i.reason as never, kind: review.kind as never, dispute_id: review.disputeId, effect: review.effect as never },
      }, ctx);
    }
    this.log.warn(`reliance_invalidation_recorded intent=${intentId} reason=${i.reason} kind=${review?.kind ?? '-'} source=${source.kind} — a review only; nothing is held, released, corrected or reallocated`);
    return 'stored';
  }

  /** EVT-11, already verified by the consumer (S1e-2): parsed trusting nothing, bound to Billing's own intent and answer, stored once. */
  async consume(payload: Record<string, unknown>, eventId: string): Promise<ConsumeOutcome> {
    const p = payload;
    const i = statedInvalidation(p);
    if (!i || p.liveMode !== false || p.producer !== 'billing-service' || ![p.relianceId, p.intentId, p.paymentId, p.disputeId].every((v) => typeof v === 'string' && UUID.test(v))
      || !EFFECTS.includes(p.effect as string)) return 'malformed';
    const intentId = p.intentId as string;
    const relianceId = p.relianceId as string;
    const ctx: TransitionContext = { actor: { type: 'system', id: null }, cause: { type: 'payment_event', id: eventId }, correlationId: `reliance:${intentId}` };
    return this.db.tx(async (q) => {
      await q.query(`SET LOCAL lock_timeout = '2s'`);
      const intent = (await q.query<{ paymentId: string; disputeId: string; effect: string }>(
        'SELECT "paymentId", "disputeId", effect FROM reliance_intent WHERE id = $1', [intentId])).rows[0];
      if (!intent) return 'unknown_intent';
      if (intent.paymentId !== p.paymentId || intent.disputeId !== p.disputeId || intent.effect !== p.effect) return 'binding_mismatch';
      const answer = (await q.query<{ relianceId: string }>('SELECT "relianceId" FROM reliance_answer WHERE "intentId" = $1', [intentId])).rows[0];
      if (answer && answer.relianceId !== relianceId) return 'binding_mismatch';
      if (!answer) {
        if ((await q.query('SELECT 1 FROM reliance_answer WHERE "relianceId" = $1', [relianceId])).rows.length > 0) return 'binding_mismatch';
        await q.query(`INSERT INTO reliance_event_unmatched ("eventId", "intentId", "relianceId", "invalidationId", reason) VALUES ($1, $2, $3, $4, $5) ON CONFLICT ("eventId") DO NOTHING`,
          [eventId, intentId, relianceId, i.invalidationId, i.reason]);
        this.log.warn(`reliance_invalidation_deferred intent=${intentId} reason=${i.reason} — its PAY-17 answer is not stored yet; the PAY-19 backstop reads it once it is`);
        return 'deferred';
      }
      return this.store(q, intentId, relianceId, i, { kind: 'event', eventId }, ctx);
    });
  }

  /** P2-V: the Company's reviews and notes, keyset by id, with Payment's statement, the live exposure link of a money movement and the backstop's state. */
  static async listForCompany(db: DbService, companyId: string, kind: string | null, after: string | null, limit: number): Promise<ReviewItem[]> {
    return (await db.query<ReviewItem>(
      `SELECT r.id, r."intentId", r."disputeId", r."paymentId", r.effect, r.reason, r.kind, r."platformId", r."openedAt", v.detail, v."statedAt", v."observedAt",
              v."receivedAt", v.source,
              CASE WHEN r.kind = 'money_movement' THEN (SELECT k.id FROM reconciliation_case k WHERE k."caseType" = 'chargeback_refund_exposure' AND k."evidenceKey" = r."disputeId") END
                AS "exposureCaseId",
              (SELECT w."paymentState" FROM reliance_watch w WHERE w."intentId" = r."intentId") AS "paymentMonitoring"
         FROM reliance_review r JOIN reliance_invalidation v ON v."intentId" = r."intentId" AND v.reason = r.reason
        WHERE r."companyId" = $1 AND ($2::text IS NULL OR r.kind = $2) AND ($3::uuid IS NULL OR r.id > $3)
        ORDER BY r.id LIMIT $4`, [companyId, kind, after, limit])).rows;
  }
}

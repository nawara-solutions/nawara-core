import { Inject, Injectable } from '@nestjs/common';
import { DbService, RateLimitService } from '@nawara/service-kit';
import { BILLING_CONFIG } from '../config/billing-config.token.js';
import type { BillingConfig } from '../config/billing-config.js';
import { billingError, notFound } from '../domain/errors.js';
import { BILLING_MESSAGES } from '../messages.js';
import { OWNER_AUTHORITY, type OwnerAuthority } from '../platforms/owner-authority.client.js';
import { PAYMENT_REFUND_CLIENT, type FailedAttemptFinality, type FailedAttemptFinalityRead, type PaymentRefundClient, type StatedCertificate } from '../refunds/payment-refund-client.js';
import type { VerifiedRefundOwner } from '../refunds/refund-owner.guard.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const invalid = () => billingError(400, 'invalid_reconciliation_request', BILLING_MESSAGES.invalidReconciliationRequest);

/** Losses per page (default, maximum): every page asks Payment at most once per distinct payment, so at most `MAX_LIMIT` PAY-08 reads. */
export const OPTION_B_IMPACT_DEFAULT_LIMIT = 10;
export const OPTION_B_IMPACT_MAX_LIMIT = 25;
/** Reads per Owner and Company per minute (a constant, never configuration): the report makes up to `MAX_LIMIT` Payment reads per page. */
export const OPTION_B_IMPACT_RATE_LIMIT = { limit: 20, windowSec: 60 } as const;
export const OPTION_B_IMPACT_RATE_BUCKET = 'billing-option-b-impact';
/** Qualifying-loss rows read per SQL statement, and at most per report (so at most 8 statements; Auth is asked once per distinct Platform). */
const SCAN_CHUNK = 25;
export const OPTION_B_IMPACT_SCAN_ROWS = 200;
/** The largest `skip` accepted (a count of rows a page scanned past without a visible loss). */
export const OPTION_B_IMPACT_MAX_SKIP = 1_000_000;

export type OptionBEffect = 'direct_chargeback_write_off' | 'recovery_obligation';
export type OptionBResult = 'would_wait' | 'could_proceed' | 'unknown';
export type OptionBReason =
  | 'no_failed_refund_attempt' | 'every_failure_certified_final' | 'failure_not_final'
  | 'payment_unavailable' | 'payment_finality_absent' | 'payment_answer_malformed' | 'payment_not_found'
  | 'payment_entry_missing' | 'conflicting_finality' | 'attempt_status_disagrees' | 'certificate_not_stated' | 'certificate_malformed' | 'certificate_conflict';

interface LossRow {
  disputeId: string; paymentId: string; amount: string; currency: string; lossRecordedAt: Date; effect: OptionBEffect; applied: boolean;
  failed: string[]; waitingCaseId: string | null; platforms: (string | null)[] | null;
}

export interface AttemptAssessment {
  refundAttemptId: string;
  finality: 'certified_final' | 'not_final' | 'unknown';
  finalityBasis: FailedAttemptFinality['finalityBasis'];
  certificateStated: boolean;
  certificate: StatedCertificate | null;
  assessment: 'not_final' | 'certified_final' | 'unknown';
  reason: OptionBReason | null;
}

/**
 * Core V2 R3-F2 B-0 (the Owner's GO of 2026-11-29: REPORT ONLY; Option A stays in force). For the Owner's own Company, each verified loss that
 * qualifies for one of the two automatic effects Option B would hold (`direct_chargeback_write_off`, the assisted first full loss's `recovery_obligation`),
 * whether the effect is applied, and what Option B's ONE additional condition (every failed refund relay of the loss's captured movement proven
 * `certified_final` by a fresh PAY-08 read) would conclude NOW: `would_wait`, `could_proceed` or `unknown`.
 *
 *   * It is a hypothesis, never a decision: no worker, guard, evidence reader or financial path imports this class (a source test asserts it), and it
 *     writes nothing but its own rate-limit counter. Option A's existing gates (a live relay, R3 markers, an attestation) are NOT re-evaluated here.
 *   * An APPLIED effect is a retrospective risk observation only: never a reversal candidate (`automaticAction: none`).
 *   * Missing, malformed, conflicting or unavailable evidence is `unknown`, never `could_proceed`; nothing is stored or cached (`no-store`).
 *   * Scope: the Company comes from the verified Owner only (the invoice's Company seller, as the BIL-33 cases), the Platform is verified live per loss
 *     before Payment is asked anything; an Organization or a producer has no route. Bounded: keyset pages of at most 25 losses, at most one PAY-08
 *     read per distinct payment per page, rate-limited per Owner; a Payment failure is reported per payment and the page says it is incomplete.
 */
@Injectable()
export class OptionBImpactReport {
  constructor(
    private readonly db: DbService,
    private readonly rateLimit: RateLimitService,
    @Inject(PAYMENT_REFUND_CLIENT) private readonly payment: PaymentRefundClient,
    @Inject(OWNER_AUTHORITY) private readonly owners: OwnerAuthority,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig,
  ) {}

  async report(owner: VerifiedRefundOwner, q: { after?: string; skip?: string; limit?: string; paymentId?: string }) {
    if (this.config.isProduction) throw notFound();
    const limit = q.limit === undefined ? OPTION_B_IMPACT_DEFAULT_LIMIT : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > OPTION_B_IMPACT_MAX_LIMIT || (q.after !== undefined && !UUID.test(q.after))
      || (q.paymentId !== undefined && !UUID.test(q.paymentId))) throw invalid();
    const skip = q.skip === undefined ? 0 : Number(q.skip);
    if (!/^\d{1,7}$/.test(q.skip ?? '0') || !Number.isInteger(skip) || skip > OPTION_B_IMPACT_MAX_SKIP) throw invalid();
    await this.rateLimit.assert(OPTION_B_IMPACT_RATE_BUCKET, `${owner.companyId}:${owner.userId}`, OPTION_B_IMPACT_RATE_LIMIT);
    const observedAt = new Date(); // Billing's clock as the report starts: every Payment read below starts after it
    // the Platform first (live, once per Platform): a loss the Owner may not see is skipped BEFORE Payment is asked anything about it, and its id never
    // leaves Billing (the cursor is the last VISIBLE loss). Hidden losses are skipped by scanning on, in chunks, at most SCAN_ROWS rows per report.
    const allowed = new Map<string, boolean>();
    const visible: LossRow[] = [];
    let scanFrom = q.after ?? null;
    let offset = skip; // only the first statement skips: the rows a previous page scanned past without returning anything
    let scanned = 0;
    let exhausted = false;
    while (visible.length < limit && scanned < OPTION_B_IMPACT_SCAN_ROWS) {
      const rows = await this.qualifyingLosses(owner.companyId, scanFrom, q.paymentId ?? null, SCAN_CHUNK, offset);
      offset = 0;
      scanned += rows.length;
      for (const r of rows) {
        // EVERY Platform of the invoice's lines must be allowed (stricter than a case's single-Platform scope: an invoice spanning several Platforms is
        // never treated as Platform-less here)
        let seen = true;
        for (const platformId of new Set((r.platforms ?? []).filter((x): x is string => typeof x === 'string'))) {
          if (!allowed.has(platformId)) allowed.set(platformId, await this.owners.platformAllowed(owner.bearer, platformId, AbortSignal.timeout(this.config.authTimeoutMs)));
          if (!allowed.get(platformId)) {
            seen = false;
            break;
          }
        }
        if (seen && visible.length < limit) visible.push(r);
      }
      if (rows.length < SCAN_CHUNK) {
        exhausted = true;
        break;
      }
      scanFrom = rows[rows.length - 1]!.disputeId;
    }
    // more may follow: after the last returned loss (scanned-but-unreturned visible losses are read again by the next page; hidden ones are skipped
    // again). No visible loss within the scan bound: the same cursor and how many rows to skip past it, so the next page always progresses and
    // no hidden loss's id is ever returned (`skip` is a count only)
    const more = !exhausted || visible.length === limit;
    const continuation = !more ? null : visible.length > 0 ? { after: visible[visible.length - 1]!.disputeId, skip: 0 } : { after: q.after ?? null, skip: skip + scanned };
    // never a continuation this route would refuse: past the skip bound the report stops and says so (`complete: false`)
    const stoppedAtSkipLimit = continuation !== null && continuation.skip > OPTION_B_IMPACT_MAX_SKIP;
    const next = stoppedAtSkipLimit ? null : continuation;
    // one fresh PAY-08 read per distinct payment that has a failed relay on a loss's movement (never more than the page's losses)
    const reads = new Map<string, FailedAttemptFinalityRead | 'unavailable'>();
    for (const r of visible) {
      if (r.failed.length === 0 || reads.has(r.paymentId)) continue;
      try {
        reads.set(r.paymentId, await this.payment.failedAttemptFinality(r.paymentId));
      } catch {
        reads.set(r.paymentId, 'unavailable');
      }
    }
    const failedReads = [...reads.values()].filter((x) => x === 'unavailable').length;
    const items = visible.map((r) => this.assess(r, reads.get(r.paymentId), observedAt));
    return {
      kind: 'option_b_impact_report' as const,
      reportOnly: true as const,
      policyInForce: 'option_a' as const,
      terminalFinancialFact: false as const,
      source: 'payment_pay08' as const,
      observedAt: observedAt.toISOString(),
      evaluation: {
        losses: items.length,
        paymentReads: { attempted: reads.size, answered: reads.size - failedReads, failed: failedReads },
        // complete: every loss of this page was assessed from an answer (no read failed); `unknown` items may still exist for other reasons
        complete: failedReads === 0 && !stoppedAtSkipLimit,
      },
      page: { limit, next, stoppedAtSkipLimit },
      items,
    };
  }

  /**
   * The Company's verified losses that qualify for one of the two effects, keyset by dispute id: APPLIED (the effect row of this loss exists), or not
   * applied and still able to receive it (the same qualification as the waiting-case discovery and the two effect workers: not in overlap, no
   * recovery review, no other loss of the purchase or payment holding the effect, no completed refund). One statement: no per-loss query.
   */
  private async qualifyingLosses(companyId: string, after: string | null, paymentId: string | null, limit: number, offset: number): Promise<LossRow[]> {
    const { rows } = await this.db.query<LossRow>(
      `WITH q AS (
         SELECT l."disputeId", l."paymentId", l."chargebackAmount" AS amount, trim(l."chargebackCurrency") AS currency, l."recordedAt" AS "lossRecordedAt", e."purchaseId",
                i.id AS "invoiceId", pr.id AS "paymentRequestId",
                CASE WHEN e.reason = 'assisted_purchase_preserved' AND EXISTS (SELECT 1 FROM capture_loss_cap c WHERE c."disputeId" = l."disputeId" AND c."firstFull")
                       THEN 'recovery_obligation'
                     WHEN e.outcome = 'reversed_purchase' AND l."captureBasis" = 'settling_capture' AND l."chargebackAmount" = pr.amount AND l."chargebackCurrency" = trim(pr.currency)
                          AND EXISTS (SELECT 1 FROM subscription_purchase s WHERE s."paymentRequestId" = pr.id AND s.purpose = 'direct_purchase')
                       THEN 'direct_chargeback_write_off' END AS effect
           FROM payment_dispute_loss l JOIN dispute_loss_effect e ON e."disputeId" = l."disputeId"
           JOIN payment_request pr ON pr.id = l."paymentRequestId" JOIN invoice i ON i.id = pr."invoiceId"
          WHERE i."sellerType" = 'company' AND i."sellerId" = $1 AND ($2::uuid IS NULL OR l."disputeId" > $2) AND ($3::uuid IS NULL OR l."paymentId" = $3)
       ), a AS (
         SELECT q.*, CASE q.effect
                  WHEN 'direct_chargeback_write_off' THEN EXISTS (SELECT 1 FROM financial_loss f WHERE f.kind = 'direct_chargeback_write_off' AND f."disputeId" = q."disputeId")
                  ELSE EXISTS (SELECT 1 FROM recovery_obligation o WHERE o."disputeId" = q."disputeId") END AS applied
           FROM q WHERE q.effect IS NOT NULL
       )
       SELECT a."disputeId", a."paymentId", a.amount, a.currency, a."lossRecordedAt", a.effect, a.applied,
              billing_loss_movement_failed_relays(a."disputeId")::text[] AS failed,
              (SELECT k.id FROM reconciliation_case k WHERE k."caseType" = 'chargeback_effect_waiting' AND k."evidenceKey" = a."disputeId") AS "waitingCaseId",
              (SELECT array_agg(DISTINCT p."platformId") FROM invoice_line il JOIN product p ON p.id = il."productId" WHERE il."invoiceId" = a."invoiceId") AS platforms
         FROM a
        WHERE a.applied OR (NOT billing_loss_overlap(a."disputeId") AND (
               (a.effect = 'direct_chargeback_write_off'
                 AND NOT EXISTS (SELECT 1 FROM financial_loss f WHERE f.kind = 'direct_chargeback_write_off' AND f."paymentId" = a."paymentId")
                 AND NOT EXISTS (SELECT 1 FROM refund_case c WHERE c."paymentId" = a."paymentId" AND c.status = 'completed'))
            OR (a.effect = 'recovery_obligation'
                 AND NOT EXISTS (SELECT 1 FROM recovery_review r WHERE r."disputeId" = a."disputeId")
                 -- the recovery worker's own rule: any completed refund of the payment request makes the loss a review (R6F-4), never an obligation
                 AND NOT EXISTS (SELECT 1 FROM refund_case c WHERE c."paymentRequestId" = a."paymentRequestId" AND c.status = 'completed')
                 AND NOT EXISTS (SELECT 1 FROM recovery_obligation o WHERE o."purchaseId" = a."purchaseId"))))
        ORDER BY a."disputeId" LIMIT $4 OFFSET $5`,
      [companyId, after, paymentId, limit, offset]);
    return rows;
  }

  /** Option B's one additional condition, per failed relay, from one answer; the loss's result is the most cautious of its relays'. */
  private assess(r: LossRow, read: FailedAttemptFinalityRead | 'unavailable' | undefined, observedAt: Date) {
    const unknownAttempts = (reason: OptionBReason): AttemptAssessment[] => r.failed.map((refundAttemptId) => ({
      refundAttemptId, finality: 'unknown', finalityBasis: null, certificateStated: false, certificate: null, assessment: 'unknown', reason }));
    let attempts: AttemptAssessment[];
    if (r.failed.length === 0) attempts = [];
    else if (read === undefined || read === 'unavailable') attempts = unknownAttempts('payment_unavailable');
    else if (read.kind === 'finality_absent') attempts = unknownAttempts('payment_finality_absent');
    else if (read.kind === 'malformed') attempts = unknownAttempts('payment_answer_malformed');
    else if (read.kind === 'payment_not_found') attempts = unknownAttempts('payment_not_found');
    else {
      const byId = new Map(read.entries.map((e) => [e.refundAttemptId, e]));
      attempts = r.failed.map((id) => assessAttempt(id, byId.get(id), observedAt));
    }
    const firstUnknown = attempts.find((a) => a.assessment === 'unknown');
    const optionB: { result: OptionBResult; reason: OptionBReason } = r.failed.length === 0 ? { result: 'could_proceed', reason: 'no_failed_refund_attempt' }
      : firstUnknown ? { result: 'unknown', reason: firstUnknown.reason! }
        : attempts.some((a) => a.assessment === 'not_final') ? { result: 'would_wait', reason: 'failure_not_final' }
          : { result: 'could_proceed', reason: 'every_failure_certified_final' };
    return {
      disputeId: r.disputeId,
      paymentId: r.paymentId,
      amount: Number(r.amount),
      currency: r.currency,
      lossRecordedAt: new Date(r.lossRecordedAt).toISOString(),
      effect: { category: r.effect, state: r.applied ? 'applied' as const : 'not_applied' as const, waitingCaseId: r.waitingCaseId },
      // an applied effect is looked at in hindsight: a risk observation, never a reversal or any other automatic action
      assessmentKind: r.applied ? 'retrospective' as const : 'prospective' as const,
      automaticAction: 'none' as const,
      refundAttempts: attempts,
      optionB,
    };
  }
}

/**
 * One failed relay. `not_final` is definite only when Payment's statement is consistent (the client's parser) and its certificate statement agrees
 * with its basis; `certified_final` only with a stated, in-force, unexpired certificate. Anything else is `unknown`, never favourable.
 */
function assessAttempt(refundAttemptId: string, e: FailedAttemptFinality | undefined, observedAt: Date): AttemptAssessment {
  const out = (assessment: AttemptAssessment['assessment'], reason: OptionBReason | null): AttemptAssessment => ({
    refundAttemptId,
    finality: e ? e.finality : 'unknown',
    finalityBasis: e ? e.finalityBasis : null,
    certificateStated: e !== undefined && e.certificate !== 'not_stated' && e.certificate !== 'malformed',
    certificate: e && typeof e.certificate === 'object' ? e.certificate : null,
    assessment,
    reason,
  });
  if (!e) return out('unknown', 'payment_entry_missing');
  if (e.finality === 'unknown') return out('unknown', 'conflicting_finality');
  if (e.certificate === 'malformed') return out('unknown', 'certificate_malformed');
  if (e.finality === 'not_final') {
    if (e.finalityBasis === 'attempt_not_failed') return out('unknown', 'attempt_status_disagrees'); // Billing mirrors it failed; Payment says it is not
    const c = e.certificate === 'not_stated' ? undefined : e.certificate;
    // no record (or an inconsistent one) states no certificate; "not in force" never comes with an in-force one
    if (c && (e.finalityBasis === 'no_finality_record' || e.finalityBasis === 'finality_record_inconsistent')) return out('unknown', 'certificate_conflict');
    if (c && e.finalityBasis === 'certificate_not_in_force' && c.status === 'in_force') return out('unknown', 'certificate_conflict');
    return out('not_final', null);
  }
  // certified_final (the parser has already required basis `certified` and state `none`)
  if (e.certificate === 'not_stated') return out('unknown', 'certificate_not_stated');
  const c = e.certificate;
  if (c === null || c.status !== 'in_force' || (c.expiresAt !== null && Date.parse(c.expiresAt) <= observedAt.getTime())) return out('unknown', 'certificate_conflict');
  return out('certified_final', null);
}

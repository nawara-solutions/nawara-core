import { Inject, Injectable } from '@nestjs/common';
import { DbService, isUniqueViolation, type AuthIdentity, type Queryable } from '@nawara/service-kit';
import type { PaymentConfig } from '../config/payment-config.js';
import { PAYMENT_CONFIG } from '../config/payment-config.token.js';
import { OWNER_COMPANY_AUTHORITY, type OwnerCompanyAuthority, type VerifiedOwner } from '../disputes/owner-company.authority.js';
import { notFound, operationNotPermitted, paymentError } from '../errors.js';
import { PAYMENT_MESSAGES } from '../messages.js';
import { RefundFinalityService, type FinalityBasis, type FinalityCertificateStatus } from '../refunds/refund-finality.service.js';
import { RELIANCE_SCOPE_EVIDENCE_SQL, RELIANCE_SCOPE_WHERE } from './reliance-scope.js';
import { invalidReliance, type RelianceEffect, type RelianceOutcome, type RelianceRequestInput } from './reliance-input.js';

/** D5a, D5c (the Owner's decision of 2026-12-01): SIMULATION DEFAULTS, not production guarantees. 0043 enforces the first. */
export const ACK_VALIDITY_SECONDS = 120;
export const UNCONFIRMED_BOUND_MINUTES = 15;

/** Why PAY-17 recorded nothing (the producer may ask again later: nothing is stored). */
export const RELIANCE_REFUSAL_REASONS = ['dispute_not_lost', 'capture_mismatch', 'attempts_mismatch', 'attempt_live', 'refund_evidence', 'failure_evidence_unresolved'] as const;
export type RelianceRefusalReason = (typeof RELIANCE_REFUSAL_REASONS)[number];

export interface RelianceRow {
  id: string;
  contractVersion: number;
  intentId: string;
  producer: string;
  paymentId: string;
  disputeId: string;
  effect: RelianceEffect;
  captureFactId: string | null;
  attempts: string[];
  evaluatedAt: Date;
  validUntil: Date;
  recordedAt: Date;
}
export interface RelianceAttemptRow {
  refundAttemptId: string;
  finality: 'certified_final' | 'not_final';
  finalityBasis: FinalityBasis;
  certificateId: string | null;
  certificateVersion: number | null;
  certificateExpiresAt: Date | null;
  certificateStatus: FinalityCertificateStatus | null;
}
export interface RelianceState extends RelianceRow {
  outcome: RelianceOutcome | null;
  outcomeAcceptedAt: Date | null;
  /** `validUntil` has passed on Payment's database clock at this read. Information: it changes no state and refuses no outcome. */
  expired: boolean;
}

/** Core V2 R3-F2 M4b P2a: what PAY-19 states about a reliance's invalidations and monitoring (0044). */
export interface RelianceMonitoring {
  state: 'active' | 'awaiting_outcome' | 'closed';
  closedReason: 'horizon' | 'abandoned' | null;
  closedAt: Date | null;
  invalidations: Array<{ id: string; reason: string; detail: string; statedAt: Date | null; observedAt: Date }>;
}

const refusal = (reason: RelianceRefusalReason) => {
  const e = paymentError(409, 'reliance_scope_not_clean', PAYMENT_MESSAGES.relianceScopeNotClean);
  Object.assign(e.getResponse() as object, { relianceReason: reason });
  return e;
};
const conflict = () => paymentError(409, 'reliance_conflict', PAYMENT_MESSAGES.relianceConflict);
const outcomeConflict = () => paymentError(409, 'reliance_outcome_conflict', PAYMENT_MESSAGES.relianceOutcomeConflict);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEAD = new Set(['authorization_expired', 'authorization_refused', 'failed']);

/**
 * Core V2 R3-F2 M4b P0 (register PAY-17 to PAY-20; design Revision 15; the Owner's GO of 2026-12-01). DORMANT, DEVELOPMENT AND SIMULATION ONLY:
 * evidence of what a producer's financial effect relies on. Nothing in Payment reads these rows to decide anything. It writes only its own three
 * tables (0044's triggers add the watch row); re-evaluation and invalidation are the P2a evaluator's (`reliance-evaluator.ts`), never this service's.
 *
 * OWNERSHIP comes first on every producer route: a payment (or reliance) whose producer is not the caller is the same 404 as an unknown one, before
 * any replay or conflict answer. Intent ids are per producer, so one producer's id never shows another's.
 *
 * LOCK ORDER of a recording (READ COMMITTED; 0037's order): the payment row, then the scope's attempt rows in id order, then the capability lock,
 * SHARED, last. A refund fact takes KEY SHARE on its attempt row, so it commits before the evaluation (and is seen) or after the record. An outcome
 * takes none of these.
 */
@Injectable()
export class RelianceService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PAYMENT_CONFIG) private readonly config: PaymentConfig,
    @Inject(RefundFinalityService) private readonly finality: RefundFinalityService,
    @Inject(OWNER_COMPANY_AUTHORITY) private readonly owners: OwnerCompanyAuthority,
  ) {}

  /** The live Owner, and THEIR Company (Auth's answer for their own bearer, never a request value), as PAY-09 and PAY-12. */
  async owner(bearer: string, identity: AuthIdentity): Promise<VerifiedOwner> {
    if (identity.adminTier !== 'owner') throw operationNotPermitted();
    const o = await this.owners.owner(bearer, AbortSignal.timeout(this.config.authTimeoutMs));
    if (!o || o.userId !== identity.id.toLowerCase()) throw operationNotPermitted();
    return o;
  }

  /**
   * PAY-17. Idempotent on the intent: the same content answers the stored statement exactly (never re-evaluated, its validity never renewed, whatever
   * happened since), other content is `reliance_conflict`. A refusal stores nothing. After an unknown COMMIT the producer repeats the request: the
   * stored row answers it, or it is evaluated as new.
   */
  async record(caller: string, paymentId: string, input: RelianceRequestInput): Promise<{ reliance: RelianceRow; attempts: RelianceAttemptRow[]; created: boolean }> {
    let created: { id: string; isNew: boolean };
    try {
      created = await this.db.tx((q) => this.recordLocked(q, caller, paymentId, input));
    } catch (e) {
      // the same intent id of this producer, committed meanwhile for ANOTHER payment (one payment's requests are serialized by its row)
      if (isUniqueViolation(e, 'payment_reliance_intent')) throw conflict();
      throw e;
    }
    const reliance = (await this.db.query<RelianceRow>('SELECT * FROM payment_reliance WHERE id = $1', [created.id])).rows[0]!;
    const attempts = (await this.db.query<RelianceAttemptRow>(
      `SELECT * FROM payment_reliance_attempt WHERE "relianceId" = $1 ORDER BY "refundAttemptId"`, [created.id])).rows;
    return { reliance, attempts, created: created.isNew };
  }

  private async recordLocked(q: Queryable, caller: string, paymentId: string, input: RelianceRequestInput): Promise<{ id: string; isNew: boolean }> {
    const payment = (await q.query<{ producer: string }>('SELECT producer FROM payment WHERE id = $1', [paymentId])).rows[0];
    if (!payment || payment.producer !== caller) throw notFound(); // before any lock: a foreign caller never makes this payment wait
    await q.query('SELECT 1 FROM payment WHERE id = $1 FOR UPDATE', [paymentId]);
    const existing = (await q.query<RelianceRow>('SELECT * FROM payment_reliance WHERE producer = $1 AND "intentId" = $2', [caller, input.intentId])).rows[0];
    if (existing) {
      if (existing.paymentId !== paymentId || existing.disputeId !== input.disputeId || existing.effect !== input.effect
        || existing.captureFactId !== input.captureFactId || existing.attempts.join() !== input.attempts.join()) throw conflict();
      return { id: existing.id, isNew: false };
    }
    const dispute = (await q.query<{ status: string; chargebackFactId: string | null; captureFactId: string; captureBasis: string }>(
      `SELECT status, "chargebackFactId", "captureFactId", "captureBasis" FROM payment_dispute WHERE id = $1 AND "paymentId" = $2`, [input.disputeId, paymentId])).rows[0];
    if (!dispute) throw notFound(); // unknown, or another payment's: one answer
    if (dispute.status !== 'lost' || dispute.chargebackFactId === null) throw refusal('dispute_not_lost');
    if (input.captureFactId !== null && input.captureFactId !== dispute.captureFactId) throw refusal('capture_mismatch');

    // The WORKFLOW SCOPE, derived here by the movement rule Billing attests with (Billing's 0050): a late capture's own attempts, or, for the settling
    // capture, the ordinary attempts and those of that capture. Billing may also hold a capture-specific attempt it could not route to a capture
    // (`unrouted_capture`) on a settling-capture loss, which Payment cannot derive: one the producer NAMES joins the scope and every check below.
    const scope = (await q.query<{ id: string; status: string }>(
      `SELECT id, status FROM refund_attempt
        WHERE ${RELIANCE_SCOPE_WHERE}
        ORDER BY id FOR UPDATE`,
      [paymentId, dispute.captureBasis, dispute.captureFactId, input.attempts])).rows;
    await q.query('SELECT pg_advisory_xact_lock_shared(refund_capability_lock_key())'); // LAST (0037)
    const evaluatedAt = (await q.query<{ at: Date }>(`SELECT date_trunc('milliseconds', clock_timestamp()) AS at`)).rows[0]!.at;

    if (scope.some((a) => !DEAD.has(a.status))) throw refusal('attempt_live');
    const failed = scope.filter((a) => a.status === 'failed').map((a) => a.id).sort();
    if (failed.join() !== input.attempts.join()) throw refusal('attempts_mismatch'); // exactly the failed subset of the scope
    const evidence = (await q.query<{ found: boolean }>(RELIANCE_SCOPE_EVIDENCE_SQL, [scope.map((a) => a.id)])).rows[0]!;
    if (evidence.found) throw refusal('refund_evidence');
    const statements = [];
    for (const id of failed) statements.push({ id, ...(await this.finality.finalityOf(q, id)) });
    // the evidence state decides whether the scope is clean; the finality is recorded, never required (P0/P1 must not enforce Option B)
    if (statements.some((s) => s.state !== 'none')) throw refusal('failure_evidence_unresolved');

    const expiries = statements.flatMap((s) => (s.finality === 'certified_final' && s.certificate?.expiresAt ? [Date.parse(s.certificate.expiresAt)] : []));
    const validUntil = new Date(Math.min(evaluatedAt.getTime() + ACK_VALIDITY_SECONDS * 1000, ...expiries));
    const id = (await q.query<{ id: string }>(
      `INSERT INTO payment_reliance ("intentId", "paymentId", "disputeId", effect, "captureFactId", attempts, "evaluatedAt", "validUntil")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [input.intentId, paymentId, input.disputeId, input.effect, input.captureFactId, input.attempts, evaluatedAt, validUntil])).rows[0]!.id;
    for (const s of statements) {
      await q.query(
        `INSERT INTO payment_reliance_attempt ("relianceId", "refundAttemptId", finality, "finalityBasis", "certificateId", "certificateVersion", "certificateExpiresAt", "certificateStatus")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, s.id, s.finality, s.finalityBasis, s.certificate?.id ?? null, s.certificate?.version ?? null, s.certificate?.expiresAt ?? null, s.certificate?.status ?? null]);
    }
    return { id, isNew: true };
  }

  /**
   * PAY-18: the first accepted outcome is the only one. The same again answers it; a different one, or a second `used` for the dispute's effect, is a
   * conflict. An expired statement's outcome is accepted like any other: it reports what the producer did, and permits nothing.
   */
  async outcome(caller: string, relianceId: string, intentId: string, outcome: RelianceOutcome): Promise<{ reliance: RelianceState; created: boolean }> {
    const r = await this.own(caller, relianceId);
    if (r.intentId !== intentId) throw notFound(); // the reliance is named by both ids: anything else is unknown
    let created = false;
    try {
      created = (await this.db.query(
        `INSERT INTO payment_reliance_outcome ("relianceId", outcome) VALUES ($1, $2) ON CONFLICT ("relianceId") DO NOTHING`, [r.id, outcome])).rowCount === 1;
    } catch (e) {
      if (!isUniqueViolation(e, 'payment_reliance_one_used')) throw e;
      // another reliance of this effect is `used`, unless a concurrent request stored this very outcome: the read below decides
    }
    const now = await this.own(caller, r.id);
    if (now.outcome !== outcome) throw outcomeConflict();
    return { reliance: now, created };
  }

  /** PAY-19: one reliance of the caller's own payment, as it is now (level-triggered: no cursor, nothing to miss). */
  async own(caller: string, relianceId: string): Promise<RelianceState> {
    const r = (await this.db.query<RelianceState>(
      `SELECT r.*, o.outcome, o."outcomeAcceptedAt", clock_timestamp() >= r."validUntil" AS expired
         FROM payment_reliance r JOIN payment p ON p.id = r."paymentId" LEFT JOIN payment_reliance_outcome o ON o."relianceId" = r.id
        WHERE r.id = $1 AND r.producer = $2 AND p.producer = $2`, [relianceId, caller])).rows[0];
    if (!r) throw notFound();
    return r;
  }

  /** PAY-19 (P2a, additive): the reliance's watch and its invalidations, in observation order. Called only after `own` proved ownership. */
  async monitoring(relianceId: string): Promise<RelianceMonitoring> {
    const w = (await this.db.query<{ state: RelianceMonitoring['state']; closedReason: RelianceMonitoring['closedReason']; closedAt: Date | null }>(
      `SELECT state, "closedReason", "closedAt" FROM payment_reliance_watch WHERE "relianceId" = $1`, [relianceId])).rows[0];
    const invalidations = (await this.db.query<RelianceMonitoring['invalidations'][number]>(
      `SELECT id, reason, detail, "statedAt", "observedAt" FROM payment_reliance_invalidation WHERE "relianceId" = $1 ORDER BY "observedAt", reason`, [relianceId])).rows;
    // every reliance has a watch (0044: created with it, backfilled before); none would be a broken invariant, never "nothing to state"
    if (!w) throw new Error(`payment_reliance_watch missing for reliance ${relianceId}`);
    return { ...w, invalidations };
  }

  /** PAY-20: the Company's reliances with no outcome after the bound (D5c), by id. Listed until the producer reports one: time resolves nothing. */
  async unconfirmed(owner: VerifiedOwner, state: string | undefined, after: string | undefined, limit: number): Promise<RelianceRow[]> {
    if (state !== 'unconfirmed' || (after !== undefined && !UUID.test(after)) || !Number.isInteger(limit) || limit < 1 || limit > 200) throw invalidReliance();
    return (await this.db.query<RelianceRow>(
      `SELECT r.* FROM payment_reliance r JOIN payment p ON p.id = r."paymentId"
        WHERE p."sellerType" = 'company' AND p."sellerId" = $1 AND r."recordedAt" < now() - make_interval(mins => $2)
          AND NOT EXISTS (SELECT 1 FROM payment_reliance_outcome o WHERE o."relianceId" = r.id)
          AND ($3::uuid IS NULL OR r.id > $3::uuid) ORDER BY r.id LIMIT $4`,
      [owner.companyId, UNCONFIRMED_BOUND_MINUTES, after ?? null, limit])).rows;
  }
}

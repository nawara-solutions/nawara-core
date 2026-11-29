import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Queryable } from '@nawara/service-kit';
import { PAYMENT_CONFIG } from '../config/payment-config.token.js';
import type { PaymentConfig } from '../config/payment-config.js';
import type { EventContext } from '../events/payment-events.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import {
  evaluateRefundCapability, failureFinalityOf, type RefundCapabilityContext, type RefundFailureFinalityRecord, type RefundFailureObservation,
} from '../providers/refund-capabilities.js';
import type { FailedAttemptEvidenceState } from './refund-attempt.service.js';
import type { RefundAttemptRow } from './refund.types.js';

/** Why one earlier attempt may still pay: the database's own decision, or the code registry's refusal of its finality evidence. */
export interface RefundBlocker {
  attemptId: string;
  captureFactId: string;
  status: string;
  reason: string;
}

/** The money a refund attempt would return. `attemptId` is the attempt itself, never its own blocker (null before it exists). */
export interface RefundTarget {
  attemptId: string | null;
  paymentId: string;
  captureFactId: string;
  captureSpecific: boolean;
}

interface ScopeRow {
  id: string;
  captureFactId: string;
  captureSpecific: boolean;
  status: string;
  provider: string;
  providerRefundId: string | null;
  mayStillPay: boolean;
  finality: RefundFailureFinalityRecord | null;
}

/**
 * Core V2 D-R1B (the Owner's GO of 2026-11-24; migration 0037): whether an earlier refund attempt of the same captured money may still pay, decided by
 * BOTH layers, fail closed:
 *   * the database (`refund_attempt_may_still_pay`): the finality evidence, its certificate in the migration-only mirror, in force NOW, not revoked;
 *   * the code registry (`failureFinalityOf`): the same evidence against this deployment's reviewed certificates and the adapter's declaration.
 * An attempt is out of the way only if both say so. The database refuses the insert and the dispatch independently (0037).
 *
 * LOCK ORDER (0037): callers hold the payment's dispatch lock (dispatch only), the payment row and the attempt row BEFORE this service takes the
 * capability lock, SHARED, held to the end of the transaction: no revocation can commit between a decision here and what it permits.
 * Nothing here releases, retries, reassigns or excuses an attempt; no caller or operator can assert finality (OD-DR1-5 NO-GO).
 */
@Injectable()
export class RefundFinalityService {
  private readonly log = new Logger('PaymentRefundFinality');

  constructor(
    @Inject(ProviderRegistry) private readonly providers: ProviderRegistry,
    @Inject(PAYMENT_CONFIG) private readonly config: PaymentConfig,
  ) {}

  /** The capability lock (shared), then the database's clock read after it. */
  private async context(q: Queryable): Promise<RefundCapabilityContext> {
    await q.query('SELECT pg_advisory_xact_lock_shared(refund_capability_lock_key())');
    const { rows } = await q.query<{ now: Date }>('SELECT clock_timestamp() AS now');
    return { now: rows[0]?.now ?? new Date(Number.NaN), simulationEnvironment: this.config.simulation !== undefined && !this.config.isProduction };
  }

  /**
   * In the transaction that is about to move `a` (locked, in flight) to `failed` with `failureCode`: the finality evidence, only when the adapter's
   * certified capability covers this observation in the registry AND the database's mirror holds that exact certificate in force. Otherwise nothing is
   * written and the failure is recorded as before: an uncertified failure, which blocks a replacement. Never throws for a refusal.
   * Core V2 D-R1D (0039, Q1): a `dispatch_rejected` finality names the dispatch's own stored rejection (`dispatchObservationId`), which the same
   * transaction applies as the dispatch; recovery never calls this.
   */
  async recordIfCertified(q: Queryable, a: RefundAttemptRow, observation: RefundFailureObservation, failureCode: string, ctx: EventContext,
    dispatchObservationId: string | null = null): Promise<boolean> {
    const at = await this.context(q);
    const e = evaluateRefundCapability(this.providers.tryGet(a.provider), 'terminalFailureFinality', at);
    const refusal = !e.certified ? e.reason : e.grant.observations.includes(observation) ? null : 'observation_not_covered';
    if (refusal !== null || !e.certified) {
      this.log.log(`refund_failure_not_final refundAttempt=${a.id} payment=${a.paymentId} observation=${observation} reason=${refusal} — an uncertified failure; no replacement is permitted (D-R1B)`);
      return false;
    }
    const source = observation === 'dispatch_rejected' ? 'dispatch_response' : ctx.cause.type === 'webhook_event' ? 'webhook' : 'status_check';
    const { rowCount } = await q.query(
      `INSERT INTO refund_attempt_failure_finality ("refundAttemptId", "paymentId", "captureFactId", provider, "idempotencyKey", observation, "observationSource", "webhookEventId",
         "failureCode", "certificateId", "certificateVersion", "certificateFingerprint", "recordedAt", "dispatchObservationId")
       SELECT a.id, a."paymentId", a."captureFactId", a.provider, a.id::text, $2, $3, $4::uuid, $5, $6, $7, $8, clock_timestamp(), $9::uuid
         FROM refund_attempt a
        WHERE a.id = $1 AND refund_capability_certificate_in_force($6, $7, $8, a.provider, $2, clock_timestamp()) AND NOT refund_capture_has_evidence(a."captureFactId")`,
      [a.id, observation, source, source === 'webhook' ? ctx.cause.id : null, failureCode, e.certificate.id, e.certificate.version, e.fingerprint,
        source === 'dispatch_response' ? dispatchObservationId : null]);
    if (rowCount === 1) return true;
    this.log.error(`refund_failure_finality_refused refundAttempt=${a.id} payment=${a.paymentId} certificate=${e.certificate.id}@${e.certificate.version} — the database does not hold this certificate in force, or the capture has refund evidence; recorded as an uncertified failure (D-R1B)`);
    return false;
  }

  /** Core V2 R3 (PAY-08 I): the evidence state of a failed attempt (see `RefundAttemptService.failedAttemptEvidence`); anything but `none` is never final. */
  async evidenceAfterFailure(q: Queryable, a: Pick<RefundAttemptRow, 'id' | 'provider' | 'providerRefundId'>): Promise<FailedAttemptEvidenceState> {
    if (a.providerRefundId === null) return 'none';
    if (this.providers.tryGet(a.provider)?.capabilities.refundReferenceScope !== 'provider') return 'unknown';
    const r = (await q.query<{ fact: { unmatched: boolean } | null; indexPending: boolean; malformed: boolean; notified: boolean }>(
      `SELECT (SELECT json_build_object('unmatched', f."paymentId" IS NULL AND f."refundAttemptId" IS NULL
                 AND NOT EXISTS (SELECT 1 FROM provider_fact_association s WHERE s."factId" = f.id))
                 FROM provider_transaction_fact f WHERE f.provider = $1 AND f."providerTxnId" = $2 AND f.kind = 'refund') AS fact,
              EXISTS (SELECT 1 FROM webhook_event w WHERE w.provider = $1 AND w."eventType" = 'refund.succeeded' AND w."evidenceIndex" = 'pending') AS "indexPending",
              EXISTS (SELECT 1 FROM webhook_event w WHERE w.provider = $1 AND w."eventType" = 'refund.succeeded' AND w."providerTransactionId" = $2
                       AND w."evidenceIndex" = 'reference_malformed') AS malformed,
              EXISTS (SELECT 1 FROM webhook_event w WHERE w.provider = $1 AND w."eventType" = 'refund.succeeded' AND w."providerTransactionId" = $2
                       AND w."evidenceIndex" = 'reference' AND w.outcome IS DISTINCT FROM 'refund_attempt:' || $3::text) AS notified`,
      [a.provider, a.providerRefundId, a.id])).rows[0]!;
    if (r.fact) return r.fact.unmatched ? 'unmatched_fact' : 'unknown';
    if (r.indexPending || r.malformed) return 'unknown';
    return r.notified ? 'notification_pending' : 'none';
  }

  /**
   * Core V2 R3-F2 (PAY-08 visibility; migration-free): what Payment can state, NOW, about whether a FAILED attempt's failure is certified final. A
   * READ for the producer and the Owner: it persists nothing, grants nothing, and no decision of Payment reads it (replacement, dispatch and allocation
   * keep deciding through `blocker` / `dispatchRefusal` / the database). It applies exactly the evidence D-R1B decides with, under the capability lock
   * (shared, taken by the caller as its transaction's FIRST statement: no revocation can commit during the read, and one being written is waited for),
   * and fails closed: the FIRST failing check is the basis, and anything unexpected is `not_final`. Between its statements only changes that make an
   * attempt LESS final can commit (a fact, a notification); nothing can make it more final (finality rows need an in-flight attempt, revocations the
   * exclusive lock), so a `certified_final` is never reached from evidence read at two moments that disagree.
   *   no_finality_record          no finality evidence for this attempt (every historical, uncertified or RECOVERED failure: D-R1D/E record none)
   *   finality_record_inconsistent evidence that does not match the attempt (provider or failure code)
   *   certificate_not_in_force    its certificate is not in force now in the database mirror (revoked, expired, unknown)
   *   registry_not_final          the reviewed code registry / adapter no longer grants that finality
   *   evidence_unresolved         refund evidence under the attempt or its exact provider reference (a fact, or R3 state other than `none`)
   *   database_not_final          the database's own decision (`refund_attempt_may_still_pay`) still says it may pay
   *   attempt_not_failed          the attempt is no longer `failed` in this snapshot
   *   certified                   every check passed: `certified_final`
   * A later read may differ (a revocation flips it): the value is a point-in-time statement, never a guarantee.
   */
  async finalityOf(q: Queryable, attemptId: string): Promise<{ state: FailedAttemptEvidenceState; finality: 'certified_final' | 'not_final'; finalityBasis: FinalityBasis;
    certificate: FinalityCertificate | null }> {
    const at = await this.context(q);
    const { rows } = await q.query<{ status: string; provider: string; providerRefundId: string | null; hasRecord: boolean; consistent: boolean | null;
      inForce: boolean | null; factEvidence: boolean; mayStillPay: boolean; record: RefundFailureFinalityRecord | null;
      certificateId: string | null; certificateVersion: number | null; mirrored: boolean; expiresAt: Date | null; certificateStatus: FinalityCertificateStatus | null }>(
      `SELECT a.status, a.provider, a."providerRefundId",
              -- Core V2 R3-F2 B-0 (information only): the certificate the finality record names, its expiry and status from the database mirror at the
              -- same instant and under the same lock as "inForce" (never the fingerprint; never a decision input)
              n."certificateId", n."certificateVersion", c.id IS NOT NULL AS mirrored, c."expiresAt",
              CASE WHEN n."refundAttemptId" IS NULL THEN NULL
                   WHEN c.id IS NULL THEN 'unregistered'
                   WHEN EXISTS (SELECT 1 FROM refund_capability_revocation v WHERE v."certificateId" = c.id AND v."certificateVersion" = c.version) THEN 'revoked'
                   WHEN c."expiresAt" IS NOT NULL AND $2 >= c."expiresAt" THEN 'expired'
                   WHEN $2 < c."issuedAt" THEN 'not_yet_valid'
                   WHEN NOT (n.observation = ANY (c."failureObservations")) THEN 'not_covering'
                   ELSE 'in_force' END AS "certificateStatus",
              n."refundAttemptId" IS NOT NULL AS "hasRecord",
              (n.provider = a.provider AND n."failureCode" IS NOT DISTINCT FROM a."failureCode") AS consistent,
              refund_capability_certificate_in_force(n."certificateId", n."certificateVersion", n."certificateFingerprint", a.provider, n.observation, $2) AS "inForce",
              (EXISTS (SELECT 1 FROM provider_transaction_fact f WHERE f.kind = 'refund' AND f."refundAttemptId" = a.id)
                OR EXISTS (SELECT 1 FROM provider_transaction_fact f WHERE f.kind = 'refund' AND f.provider = a.provider AND f."providerTxnId" = a."providerRefundId")) AS "factEvidence",
              refund_attempt_may_still_pay(a.id, $2) AS "mayStillPay",
              CASE WHEN n."refundAttemptId" IS NULL THEN NULL ELSE jsonb_build_object('certificateId', n."certificateId", 'certificateVersion', n."certificateVersion",
                'fingerprint', n."certificateFingerprint", 'observation', n.observation, 'failureCode', n."failureCode") END AS record
         FROM refund_attempt a LEFT JOIN refund_attempt_failure_finality n ON n."refundAttemptId" = a.id
              LEFT JOIN refund_capability_certificate c ON c.id = n."certificateId" AND c.version = n."certificateVersion"
                AND c.fingerprint = n."certificateFingerprint" AND c."providerId" = a.provider
        WHERE a.id = $1`, [attemptId, at.now]);
    const r = rows[0];
    // the evidence state is computed ONCE and is both the entry's `state` and the evidence check below: the two can never disagree
    const state: FailedAttemptEvidenceState = r ? await this.evidenceAfterFailure(q, { id: attemptId, provider: r.provider, providerRefundId: r.providerRefundId }) : 'unknown';
    // Core V2 R3-F2 B-0: the certificate is stated only for a failed attempt whose finality record is consistent with it; the status agrees with "inForce"
    // (the same mirror, instant and lock) or nothing is stated. Never fabricated: no record, no certificate.
    const statedCertificate = (): FinalityCertificate | null => {
      if (!r || r.status !== 'failed' || !r.hasRecord || r.consistent !== true || r.certificateId === null || r.certificateVersion === null || r.certificateStatus === null) return null;
      if ((r.certificateStatus === 'in_force') !== (r.inForce === true)) return null;
      return { id: r.certificateId, version: r.certificateVersion, expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null, status: r.certificateStatus };
    };
    const certificate = statedCertificate();
    const notFinal = (finalityBasis: FinalityBasis) => ({ state, finality: 'not_final' as const, finalityBasis, certificate });
    if (!r || r.status !== 'failed') return notFinal('attempt_not_failed');
    if (!r.hasRecord) return notFinal('no_finality_record');
    if (r.consistent !== true) return notFinal('finality_record_inconsistent');
    if (r.inForce !== true) return notFinal('certificate_not_in_force');
    if (!failureFinalityOf(r.record, this.providers.tryGet(r.provider), at).final) return notFinal('registry_not_final');
    if (r.factEvidence) return notFinal('evidence_unresolved');
    if (state !== 'none') return notFinal('evidence_unresolved');
    if (r.mayStillPay) return notFinal('database_not_final');
    if (certificate?.status !== 'in_force') return notFinal('certificate_not_in_force'); // unreachable while the two agree; fail closed if not
    return { state, finality: 'certified_final', finalityBasis: 'certified', certificate };
  }

  /** Every attempt of the payment or the capture that may still pay (neither layer alone can clear one). */
  private async mayStillPay(q: Queryable, t: Pick<RefundTarget, 'attemptId' | 'paymentId' | 'captureFactId'>): Promise<Array<ScopeRow & { reason: string }>> {
    const at = await this.context(q);
    const { rows } = await q.query<ScopeRow>(
      `SELECT o.id, o."captureFactId", o."captureSpecific", o.status, o.provider, o."providerRefundId", refund_attempt_may_still_pay(o.id, clock_timestamp()) AS "mayStillPay",
              (SELECT jsonb_build_object('certificateId', n."certificateId", 'certificateVersion', n."certificateVersion", 'fingerprint', n."certificateFingerprint",
                        'observation', n.observation, 'failureCode', n."failureCode")
                 FROM refund_attempt_failure_finality n WHERE n."refundAttemptId" = o.id) AS finality
         FROM refund_attempt o
        WHERE (o."paymentId" = $1 OR o."captureFactId" = $2) AND ($3::uuid IS NULL OR o.id <> $3::uuid) AND o.status NOT IN ('authorization_expired', 'authorization_refused')
        ORDER BY o."requestedAt", o.id`,
      [t.paymentId, t.captureFactId, t.attemptId]);
    const out: Array<ScopeRow & { reason: string }> = [];
    for (const o of rows) {
      if (o.status !== 'failed') {
        out.push({ ...o, reason: o.status });
        continue;
      }
      const code = failureFinalityOf(o.finality, this.providers.tryGet(o.provider), at);
      if (!code.final) out.push({ ...o, reason: code.reason });
      else if (o.mayStillPay) out.push({ ...o, reason: 'database_refused' });
      else {
        const evidence = await this.evidenceAfterFailure(q, o); // ambiguous evidence under its own provider reference: not final
        if (evidence !== 'none') out.push({ ...o, reason: `evidence_${evidence}` });
      }
    }
    return out;
  }

  /** The earlier attempt that may still pay the target's money (the scopes of the one-effective indexes, 0022), or null. */
  async blocker(q: Queryable, t: RefundTarget): Promise<RefundBlocker | null> {
    const b = (await this.mayStillPay(q, t)).find((o) => o.captureFactId === t.captureFactId || (!t.captureSpecific && !o.captureSpecific));
    return b ? { attemptId: b.id, captureFactId: b.captureFactId, status: b.status, reason: b.reason } : null;
  }

  /**
   * R6H-5: whether another capture of the settling attempt surely stays unrefunded: no refund evidence of it and no attempt on it that may still pay
   * (a failed, uncertified attempt may).
   */
  async anotherCaptureRemains(q: Queryable, payment: { id: string; succeededAttemptId: string | null }, captureFactId: string, attemptId: string | null = null): Promise<boolean> {
    const paying = new Set((await this.mayStillPay(q, { attemptId, paymentId: payment.id, captureFactId })).map((o) => o.captureFactId));
    const { rows } = await q.query<{ id: string }>(
      `SELECT g.id FROM provider_transaction_fact g
        WHERE g."paymentId" = $1 AND g."attemptId" = $2 AND g.kind = 'capture' AND g.id <> $3 AND NOT refund_capture_has_evidence(g.id)`,
      [payment.id, payment.succeededAttemptId, captureFactId]);
    return rows.some((g) => !paying.has(g.id));
  }

  /**
   * Why `a` may not be sent (first time or again) now, or null: an earlier attempt that may still pay, or (R6H-5) the last capture of the settling
   * attempt because a FAILED attempt on another one may still pay. The caller holds the payment and attempt locks.
   *
   * Core V2 D-R1C (0038): the refusal names its cause. The DATABASE's refusal (0037 `refund_attempt_replacement_refusal`) is asked first, under the same
   * capability lock; when it refuses, the cause is `database_verified` and its blocker is the one the database counts. Otherwise a refusal of this layer
   * alone (the code registry, or R3 evidence) is `producer_derived`. The decision itself is unchanged from D-R1B: refused exactly when it was before.
   */
  async dispatchRefusal(q: Queryable, a: RefundAttemptRow): Promise<DispatchRefusal | null> {
    const target: RefundTarget = { attemptId: a.id, paymentId: a.paymentId, captureFactId: a.captureFactId, captureSpecific: a.captureSpecific };
    const paying = await this.mayStillPay(q, target);
    const reasonOf = (id: string) => boundedReason(paying.find((o) => o.id === id)?.reason ?? 'database_may_still_pay');
    const { rows: db } = await q.query<{ refusal: string | null }>(
      `SELECT refund_attempt_replacement_refusal($1, $2, $3, $4, clock_timestamp()) AS refusal`, [a.id, a.paymentId, a.captureFactId, a.captureSpecific]);
    if (db[0]?.refusal === 'refund_attempt_prior_may_still_pay') {
      const { rows } = await q.query<{ id: string; status: string }>(
        `SELECT o.id, o.status FROM refund_attempt o
          WHERE o.id <> $1 AND (o."captureFactId" = $3 OR (o."paymentId" = $2 AND NOT o."captureSpecific" AND NOT $4::boolean))
            AND refund_attempt_may_still_pay(o.id, clock_timestamp())
          ORDER BY o."requestedAt", o.id LIMIT 1`, [a.id, a.paymentId, a.captureFactId, a.captureSpecific]);
      if (rows[0]) return { cause: 'prior_may_still_pay', basis: 'database_verified', blockerId: rows[0].id, blockerStatus: rows[0].status, reason: reasonOf(rows[0].id) };
    }
    if (db[0]?.refusal === 'refund_attempt_last_capture_may_still_pay') {
      const { rows } = await q.query<{ id: string; status: string }>(
        `SELECT o.id, o.status FROM refund_attempt o
           JOIN provider_transaction_fact g ON g.id = o."captureFactId" AND g.kind = 'capture'
           JOIN provider_transaction_fact f ON f.id = $2 AND g."paymentId" = f."paymentId" AND g."attemptId" = f."attemptId" AND g.id <> f.id
          WHERE o.id <> $1 AND o.status = 'failed' AND refund_attempt_may_still_pay(o.id, clock_timestamp())
          ORDER BY o."requestedAt", o.id LIMIT 1`, [a.id, a.captureFactId]);
      if (rows[0]) return { cause: 'last_capture_may_still_pay', basis: 'database_verified', blockerId: rows[0].id, blockerStatus: rows[0].status, reason: reasonOf(rows[0].id) };
    }
    const producer = (scope: 'prior' | 'last_capture', o: { id: string; status: string; reason: string }): DispatchRefusal => ({
      cause: `${scope}_${o.reason.startsWith('evidence_') ? 'evidence_unresolved' : 'registry_not_final'}` as DispatchBlockingCause,
      basis: 'producer_derived', blockerId: o.id, blockerStatus: o.status, reason: boundedReason(o.reason),
    });
    const b = paying.find((o) => o.captureFactId === target.captureFactId || (!target.captureSpecific && !o.captureSpecific));
    if (b) return producer('prior', b);
    if (!a.captureSpecific) return null;
    const { rows } = await q.query<{ siblings: string[]; succeededAttemptId: string }>(
      `SELECT p."succeededAttemptId", ARRAY(SELECT g.id::text FROM provider_transaction_fact g WHERE g."paymentId" = p.id AND g."attemptId" = f."attemptId" AND g.kind = 'capture' AND g.id <> f.id) AS siblings
         FROM payment p JOIN provider_transaction_fact f ON f.id = $2 AND f."paymentId" = p.id AND f."attemptId" = p."succeededAttemptId"
        WHERE p.id = $1 AND p.status = 'succeeded'`, [a.paymentId, a.captureFactId]);
    const s = rows[0];
    if (!s || s.siblings.length === 0) return null;
    const failed = paying.find((o) => o.status === 'failed' && s.siblings.includes(o.captureFactId));
    if (!failed || (await this.anotherCaptureRemains(q, { id: a.paymentId, succeededAttemptId: s.succeededAttemptId }, a.captureFactId, a.id))) return null;
    return producer('last_capture', failed);
  }
}

/** Core V2 R3-F2: the bounded basis of a PAY-08 finality statement (see `RefundFinalityService.finalityOf`). */
export type FinalityBasis = 'certified' | 'no_finality_record' | 'finality_record_inconsistent' | 'certificate_not_in_force' | 'registry_not_final'
  | 'evidence_unresolved' | 'database_not_final' | 'attempt_not_failed';
export const FINALITY_BASES: readonly FinalityBasis[] = ['certified', 'no_finality_record', 'finality_record_inconsistent', 'certificate_not_in_force',
  'registry_not_final', 'evidence_unresolved', 'database_not_final', 'attempt_not_failed'];

/**
 * Core V2 R3-F2 B-0 (PAY-08, additive, information only): the certificate a failed attempt's CONSISTENT finality record was recorded under, as the
 * database mirror states it at read time. Never the fingerprint or content; never an authorization; read by no decision of Payment or Billing.
 *   in_force       the mirror holds it in force now for that observation (agrees with `certificate_not_in_force` not being the basis)
 *   revoked / expired / not_yet_valid / not_covering   not in force now (the finality is then `not_final`)
 *   unregistered   the record names a certificate the mirror does not hold with that identity
 */
export type FinalityCertificateStatus = 'in_force' | 'revoked' | 'expired' | 'not_yet_valid' | 'not_covering' | 'unregistered';
export const FINALITY_CERTIFICATE_STATUSES: readonly FinalityCertificateStatus[] = ['in_force', 'revoked', 'expired', 'not_yet_valid', 'not_covering', 'unregistered'];
export interface FinalityCertificate { id: string; version: number; expiresAt: string | null; status: FinalityCertificateStatus }

/** Core V2 D-R1C (0038): the six causes of a refused dispatch. */
export type DispatchBlockingCause = 'prior_may_still_pay' | 'last_capture_may_still_pay' | 'prior_registry_not_final' | 'last_capture_registry_not_final'
  | 'prior_evidence_unresolved' | 'last_capture_evidence_unresolved';
export interface DispatchRefusal {
  cause: DispatchBlockingCause;
  /** `database_verified`: the database recomputes it at the escalation (0038); `producer_derived`: this layer's own decision, scope-checked only. */
  basis: 'database_verified' | 'producer_derived';
  blockerId: string;
  blockerStatus: string;
  reason: string;
}
export const describeRefusal = (r: DispatchRefusal): string => `refund_attempt_${r.cause} prior=${r.blockerId} status=${r.blockerStatus} reason=${r.reason} basis=${r.basis}`;
/** A reason code in the stored grammar (never free text). */
const boundedReason = (reason: string): string => (/^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : 'unclassified');

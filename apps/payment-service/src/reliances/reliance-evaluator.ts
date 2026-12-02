import { Inject, Injectable, Logger, Optional, type BeforeApplicationShutdown, type OnApplicationBootstrap } from '@nestjs/common';
import { DbService, OutboxService, PollLoop, describeFailure, type Queryable } from '@nawara/service-kit';
import type { PaymentConfig } from '../config/payment-config.js';
import { PAYMENT_CONFIG } from '../config/payment-config.token.js';
import { jobContext, relianceInvalidatedEvent, type EventContext } from '../events/payment-events.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import type { RefundFailureFinalityRecord } from '../providers/refund-capabilities.js';
import { RefundFinalityService } from '../refunds/refund-finality.service.js';
import {
  REVIEWED_REGISTRY, certificateInvalidations, scopeInvalidations, type CertifiedStatement, type Invalidation, type RelianceRegistry,
} from './reliance-invalidation.js';
import { RELIANCE_SCOPE_WHERE } from './reliance-scope.js';

/** D5b, D5d (the Owner's decision of 2026-12-02): SIMULATION DEFAULTS, not production retention or guarantees. 0044 pins the same horizon. */
export const EVAL_INTERVAL_MINUTES = 15;
export const HORIZON_DAYS = 120;
/** Pass pacing and bound: at most PASS_LIMIT evaluations per PASS_INTERVAL_MS, oldest due first (300 per 15 minutes). No latency is promised. */
export const PASS_INTERVAL_MS = 60_000;
export const PASS_LIMIT = 20;
export const RELIANCE_EVALUATOR_APPLICATION = 'payment-reliance-evaluator';
export const RELIANCE_EVALUATOR_DB = Symbol('PAYMENT_RELIANCE_EVALUATOR_DB');
/** Tests only: another code registry (never configuration). Production always reads the reviewed constants. */
export const RELIANCE_REGISTRY = Symbol('PAYMENT_RELIANCE_REGISTRY');

interface Claim { relianceId: string; tries: number }
interface ReliancePlusOutcome {
  id: string; intentId: string; producer: string; paymentId: string; disputeId: string; effect: string; captureFactId: string | null; attempts: string[];
  evaluatedAt: Date; recordedAt: Date; outcome: 'used' | 'abandoned' | null; outcomeAcceptedAt: Date | null; captureBasis: string; disputeCaptureFactId: string;
}
export type EvaluationResult = 'lost' | 'closed_abandoned' | 'evaluated' | 'awaiting_outcome' | 'closed_horizon';

/**
 * Core V2 R3-F2 M4b P2a (design Revision 17 §4; register EVT-11, PAY-19): re-evaluates recorded reliances on schedule and states, once per reason,
 * why a statement no longer holds. DEVELOPMENT AND SIMULATION ONLY, off by default (`PAYMENT_RELIANCE_EVALUATOR`), never in production.
 *
 * IT DECIDES NOTHING: it never writes a reliance outcome, a refund, an attempt, an authorization, a fact, an allocation or a dispute, and it takes NO
 * row lock on any of them. Its only locks: the capability lock, SHARED (exactly as PAY-08's read takes it; it conflicts only with the migrations
 * that write certificates or revocations), then its own watch row. It cannot make a refund dispatch, evidence, allocation, dispute or reconciliation
 * writer wait, except through that shared capability lock every PAY-08 read already takes.
 *
 * Its own one-connection pool with short limits. A claim moves the watch's nextAt by EVAL_INTERVAL and counts a try, in its own transaction; the
 * evaluation then holds the watch row (fenced on that try) to its commit, so a slower instance whose claim was re-taken writes nothing. Every
 * reason is inserted ON CONFLICT DO NOTHING, and its EVT-11 outbox row is written only for a row this transaction inserted: no duplicate, and no
 * event before its evidence commits.
 */
@Injectable()
export class RelianceEvaluator {
  private readonly log = new Logger('PaymentRelianceEvaluator');
  private stopping = false;

  constructor(
    @Inject(RELIANCE_EVALUATOR_DB) private readonly db: DbService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(RefundFinalityService) private readonly finality: RefundFinalityService,
    @Inject(ProviderRegistry) private readonly providers: ProviderRegistry,
    @Inject(PAYMENT_CONFIG) private readonly config: PaymentConfig,
    @Optional() @Inject(RELIANCE_REGISTRY) private readonly registry: RelianceRegistry = REVIEWED_REGISTRY,
  ) {}

  stop(): void {
    this.stopping = true;
  }

  /** One pass: the backlog is logged (an observation, never a decision), then at most PASS_LIMIT due watches, oldest first. */
  async drainOnce(): Promise<{ evaluated: number; results: EvaluationResult[]; due: number; oldestDueSeconds: number | null }> {
    const b = (await this.db.query<{ due: string; oldest: number | null }>(
      `SELECT count(*) AS due, extract(epoch FROM now() - min("nextAt"))::float8 AS oldest FROM payment_reliance_watch WHERE state = 'active' AND "nextAt" <= now()`)).rows[0]!;
    const due = Number(b.due);
    if (due > 0) this.log.log(`reliance_evaluator_backlog due=${due} oldestDueSeconds=${Math.round(b.oldest ?? 0)} passLimit=${PASS_LIMIT}`);
    const results: EvaluationResult[] = [];
    const ctx = jobContext('reliance_evaluator');
    while (!this.stopping && results.length < PASS_LIMIT) {
      const c = await this.claim();
      if (!c) break;
      results.push(await this.evaluate(c, ctx));
    }
    return { evaluated: results.filter((r) => r !== 'lost').length, results, due, oldestDueSeconds: b.oldest };
  }

  /** The oldest due active watch, moved EVAL_INTERVAL ahead with one more try, in its own transaction. */
  async claim(): Promise<Claim | null> {
    return (await this.db.query<Claim>(
      `UPDATE payment_reliance_watch SET "nextAt" = now() + make_interval(mins => $1), tries = tries + 1
        WHERE "relianceId" = (SELECT "relianceId" FROM payment_reliance_watch WHERE state = 'active' AND "nextAt" <= now()
                               ORDER BY "nextAt", "relianceId" FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING "relianceId", tries`, [EVAL_INTERVAL_MINUTES])).rows[0] ?? null;
  }

  /** One reliance, one transaction (Revision 17 §4). */
  async evaluate(c: Claim, ctx: EventContext): Promise<EvaluationResult> {
    return this.db.tx(async (q) => {
      await q.query(`SET LOCAL lock_timeout = '2s'`);
      await q.query('SELECT pg_advisory_xact_lock_shared(refund_capability_lock_key())'); // FIRST, as PAY-08's read
      const held = (await q.query(`SELECT 1 FROM payment_reliance_watch WHERE "relianceId" = $1 AND tries = $2 AND state = 'active' FOR UPDATE`,
        [c.relianceId, c.tries])).rows.length;
      if (held === 0) return 'lost'; // re-claimed by another instance, or no longer active: nothing is written
      const r = (await q.query<ReliancePlusOutcome>(
        `SELECT r.id, r."intentId", r.producer, r."paymentId", r."disputeId", r.effect, r."captureFactId", r.attempts, r."evaluatedAt", r."recordedAt",
                o.outcome, o."outcomeAcceptedAt", d."captureBasis", d."captureFactId" AS "disputeCaptureFactId"
           FROM payment_reliance r JOIN payment_dispute d ON d.id = r."disputeId" LEFT JOIN payment_reliance_outcome o ON o."relianceId" = r.id
          WHERE r.id = $1`, [c.relianceId])).rows[0]!;
      if (r.outcome === 'abandoned') {
        await q.query(`UPDATE payment_reliance_watch SET state = 'closed', "closedReason" = 'abandoned' WHERE "relianceId" = $1`, [r.id]);
        return 'closed_abandoned';
      }
      const at = (await q.query<{ at: Date }>('SELECT clock_timestamp() AS at')).rows[0]!.at;
      for (const i of await this.invalidations(q, r, at)) {
        const inserted = (await q.query<{ id: string; observedAt: Date }>(
          `INSERT INTO payment_reliance_invalidation ("relianceId", reason, detail, "statedAt") VALUES ($1, $2, $3, $4)
           ON CONFLICT ("relianceId", reason) DO NOTHING RETURNING id, "observedAt"`, [r.id, i.reason, i.detail, i.statedAt])).rows[0];
        if (!inserted) continue; // already stated: never again, never an event
        await this.outbox.enqueue(q, relianceInvalidatedEvent({ ...i, id: inserted.id, observedAt: inserted.observedAt }, r, ctx));
        this.log.warn(`reliance_invalidated reliance=${r.id} reason=${i.reason} detail=${i.detail} — information only; nothing is held, released or corrected`);
      }
      // the horizon, decided under the watch row PAY-18 also locks first (0044): the outcome read above is the one that holds
      const horizonMs = HORIZON_DAYS * 86_400_000;
      if (r.outcome === null && at.getTime() >= new Date(r.recordedAt).getTime() + horizonMs) {
        await q.query(`UPDATE payment_reliance_watch SET state = 'awaiting_outcome' WHERE "relianceId" = $1`, [r.id]);
        return 'awaiting_outcome';
      }
      if (r.outcome === 'used' && at.getTime() >= new Date(r.outcomeAcceptedAt!).getTime() + horizonMs) {
        await q.query(`UPDATE payment_reliance_watch SET state = 'closed', "closedReason" = 'horizon' WHERE "relianceId" = $1`, [r.id]);
        return 'closed_horizon';
      }
      return 'evaluated';
    });
  }

  /** Every reason that holds now (plain reads; Revision 17 §2). */
  private async invalidations(q: Queryable, r: ReliancePlusOutcome, at: Date): Promise<Invalidation[]> {
    const scope = (await q.query<{ id: string; status: string; requestedAt: Date }>(
      `SELECT id, status, "requestedAt" FROM refund_attempt WHERE ${RELIANCE_SCOPE_WHERE} ORDER BY id`,
      [r.paymentId, r.captureBasis, r.disputeCaptureFactId, r.attempts])).rows;
    const ids = scope.map((a) => a.id);
    const facts = (await q.query<{ id: string; refundAttemptId: string; conflicted: boolean; allocationBlocked: boolean }>(
      `SELECT f.id, f."refundAttemptId",
              EXISTS (SELECT 1 FROM provider_transaction_fact_conflict x WHERE x."factId" = f.id) AS conflicted,
              EXISTS (SELECT 1 FROM refund_fact_allocation_block b WHERE b."factId" = f.id) AS "allocationBlocked"
         FROM provider_transaction_fact f
        WHERE f.kind = 'refund' AND (f."refundAttemptId" = ANY ($1::uuid[])
           OR EXISTS (SELECT 1 FROM refund_attempt a WHERE a.id = ANY ($1::uuid[]) AND a."providerRefundId" IS NOT NULL
                        AND a.provider = f.provider AND a."providerRefundId" = f."providerTxnId"))
        ORDER BY f.id`, [ids])).rows;
    // P0's authorization rule, per attempt: a completed authorization, or a pending or associated provider fact association
    const authorizationEvidence = (await q.query<{ id: string }>(
      `SELECT DISTINCT z."refundAttemptId" AS id FROM refund_authorization z WHERE z."refundAttemptId" = ANY ($1::uuid[]) AND (z."completedAt" IS NOT NULL
         OR EXISTS (SELECT 1 FROM provider_fact_association s WHERE s."refundAuthorizationId" = z.id AND s.status IN ('authorization_pending', 'associated')))
        ORDER BY 1`, [ids])).rows.map((x) => x.id);
    const clearedEvidence: Record<string, string> = {};
    for (const id of r.attempts) clearedEvidence[id] = (await this.finality.finalityOf(q, id)).state;
    const out = scopeInvalidations({
      evaluatedAt: new Date(r.evaluatedAt), cleared: r.attempts, scope, facts,
      authorizationEvidence, clearedEvidence,
    });

    const certified = (await q.query<{
      refundAttemptId: string; certificateId: string; certificateVersion: number; provider: string; record: RefundFailureFinalityRecord | null;
      mirror: { issuedAt: string; expiresAt: string | null; failureObservations: string[] } | null; revokedAt: Date | null; revoked: boolean;
    }>(
      `SELECT s."refundAttemptId", s."certificateId", s."certificateVersion", a.provider,
              CASE WHEN n."refundAttemptId" IS NULL THEN NULL ELSE jsonb_build_object('certificateId', n."certificateId", 'certificateVersion', n."certificateVersion",
                'fingerprint', n."certificateFingerprint", 'observation', n.observation, 'failureCode', n."failureCode") END AS record,
              (SELECT jsonb_build_object('issuedAt', c."issuedAt", 'expiresAt', c."expiresAt", 'failureObservations', to_jsonb(c."failureObservations"))
                 FROM refund_capability_certificate c WHERE c.id = n."certificateId" AND c.version = n."certificateVersion"
                  AND c.fingerprint = n."certificateFingerprint" AND c."providerId" = a.provider) AS mirror,
              v."revokedAt", v."certificateId" IS NOT NULL AS revoked
         FROM payment_reliance_attempt s JOIN refund_attempt a ON a.id = s."refundAttemptId"
              LEFT JOIN refund_attempt_failure_finality n ON n."refundAttemptId" = s."refundAttemptId"
              LEFT JOIN refund_capability_revocation v ON v."certificateId" = s."certificateId" AND v."certificateVersion" = s."certificateVersion"
        WHERE s."relianceId" = $1 AND s.finality = 'certified_final' AND s."certificateId" IS NOT NULL
        ORDER BY s."refundAttemptId"`, [r.id])).rows;
    const simulationEnvironment = this.config.simulation !== undefined && !this.config.isProduction;
    for (const s of certified) {
      const statement: CertifiedStatement = {
        certificateId: s.certificateId, certificateVersion: s.certificateVersion, provider: s.provider, record: s.record,
        mirror: s.mirror ? { issuedAt: new Date(s.mirror.issuedAt), expiresAt: s.mirror.expiresAt === null ? null : new Date(s.mirror.expiresAt),
          failureObservations: s.mirror.failureObservations } : null,
        databaseRevokedAt: s.revoked ? new Date(s.revokedAt!) : undefined,
      };
      out.push(...certificateInvalidations(statement, this.providers.tryGet(s.provider), { now: at, simulationEnvironment, registry: this.registry }));
    }
    // one row per reason: the first observation of each (several attempts may give the same reason)
    const seen = new Set<string>();
    return out.filter((i) => (seen.has(i.reason) ? false : (seen.add(i.reason), true)));
  }
}

/** The worker: one pass per PASS_INTERVAL_MS. A failed pass is logged; nothing else depends on it (no readiness, no financial gate). */
@Injectable()
export class RelianceEvaluatorWorker implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly log = new Logger('PaymentRelianceEvaluator');
  private readonly loop: PollLoop;

  constructor(@Inject(RelianceEvaluator) private readonly evaluator: RelianceEvaluator) {
    this.loop = new PollLoop(() => this.evaluator.drainOnce(),
      (e) => this.log.error(`reliance_evaluator_pass_failed ${describeFailure(e)} — the next pass runs as scheduled; no financial step is affected`),
      (ms) => this.log.warn(`reliance_evaluator_drain_timeout ms=${ms}`));
  }

  onApplicationBootstrap(): void {
    this.loop.start(PASS_INTERVAL_MS);
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.evaluator.stop();
    await this.loop.stop();
  }
}

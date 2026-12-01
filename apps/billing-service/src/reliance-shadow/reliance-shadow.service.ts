import { Inject, Injectable, Logger, type BeforeApplicationShutdown, type OnApplicationBootstrap } from '@nestjs/common';
import { PollLoop, describeFailure, type DbService, type Queryable } from '@nawara/service-kit';
import { PAYMENT_RELIANCE_CLIENT, type PaymentRelianceClient, type RelianceRecorded, type RelianceRequest } from './payment-reliance-client.js';

/** The shadow's OWN one-connection pool: never the application's, never in readiness. */
export const RELIANCE_SHADOW_DB = Symbol('BILLING_RELIANCE_SHADOW_DB');
export const RELIANCE_SHADOW_APPLICATION = 'billing-service-reliance-shadow';

/** P1-3 (the Owner's decision of 2026-12-01): SIMULATION DEFAULTS, not production policy. */
export const RETRY_MINUTES = 15;
export const HORIZON_DAYS = 120;
/** Bounds on one pass: new intents, then intents handled one after another (at most three Payment calls each). */
export const PASS_INTERVAL_MS = 60_000;
export const PASS_LIMIT = 20;

type Effect = 'direct_chargeback_write_off' | 'recovery_obligation';
type CloseReason = 'acknowledged' | 'conflict' | 'horizon';
interface Claimed extends RelianceRequest {
  paymentId: string;
  /** A first PAY-17 may have been sent. */
  sent: boolean;
  /** Milliseconds to the horizon, by the database's clock at the claim. */
  remainingMs: number;
  relianceId: string | null;
}

/** The whole answer in one comparable form (a stored jsonb keeps neither key order nor the answer's statement order). */
const answerKey = (a: Omit<RelianceRecorded, 'evaluatedAt' | 'validUntil'> & { evaluatedAt: string | Date; validUntil: string | Date }): string => JSON.stringify([
  a.relianceId, new Date(a.evaluatedAt).toISOString(), new Date(a.validUntil).toISOString(),
  a.attempts.map((s) => JSON.stringify([s.refundAttemptId, s.finality, s.finalityBasis, s.certificate && [s.certificate.id, s.certificate.version, s.certificate.expiresAt, s.certificate.status]])).sort(),
]);

/**
 * Core V2 R3-F2 M4b P1 (migration 0061; design Revision 16, Option POST; the Owner's GO of 2026-12-01). SHADOW, DEVELOPMENT AND SIMULATION ONLY. After a
 * financial effect has COMMITTED, it records what that effect relied on (the attestation its own transaction wrote, chosen by the database), tells Payment
 * (PAY-17) and reports `used` (PAY-18). It has NO financial authority: neither effect writer calls it, waits for it or reads its tables, and it writes only
 * those tables. Payment's answer describes a moment AFTER the effect.
 *
 * ISOLATION: its own pool of ONE connection with short limits, its own timer, no `FinancialWorkerGate`, no readiness check, no row lock on an existing table,
 * and no transaction, connection or lock held during a Payment call. It still shares the process, the database server and Payment's capacity.
 *
 * EXACTLY ONE INTENT: a claim moves `nextAt` RETRY_MINUTES on, which paces the intent and excludes every other worker for longer than its three calls can
 * take. From `firstRequestStartedAt` on, a PAY-17 may exist at Payment, so the SAME intent is repeated until it is answered, conflicts or reaches the
 * horizon, whatever a later capability read says (another instance may answer). A stopped intent keeps all its rows; nothing is resolved by time.
 */
@Injectable()
export class RelianceShadowService {
  private readonly log = new Logger('BillingRelianceShadow');
  private running = false;
  private stopping = false;

  constructor(
    @Inject(RELIANCE_SHADOW_DB) private readonly db: DbService,
    @Inject(PAYMENT_RELIANCE_CLIENT) private readonly payment: PaymentRelianceClient,
  ) {}

  stop(): void {
    this.stopping = true;
  }

  /** One bounded pass. An intent's failure is reported and never stops the others. */
  async drainOnce(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.deriveIntents();
      for (let i = 0; i < PASS_LIMIT && !this.stopping; i += 1) {
        const claimedFrom = performance.now(); // taken BEFORE the database's clock is read, so the deadline can only come early
        const c = await this.claim();
        if (!c) return;
        try {
          await this.handle(c, claimedFrom + c.remainingMs);
        } catch (e) {
          this.log.error(`reliance_shadow_failed intent=${c.intentId} ${describeFailure(e)} — retried in ${RETRY_MINUTES} minutes; no financial effect is affected`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.db.tx(async (q) => {
      await q.query(`SET LOCAL lock_timeout = '2s'`);
      return fn(q);
    });
  }

  /** Committed effects since the start without an intent: an anti-join, so a late commit is never skipped. */
  private async deriveIntents(): Promise<void> {
    await this.tx((q) => q.query('INSERT INTO reliance_shadow_start DEFAULT VALUES ON CONFLICT (singleton) DO NOTHING'));
    const found = await this.tx(async (q) => (await q.query<{ disputeId: string; effect: Effect }>(
      `SELECT e."disputeId", e.effect FROM (
          SELECT f."disputeId", 'direct_chargeback_write_off' AS effect, f."recordedAt" AS at FROM financial_loss f WHERE f.kind = 'direct_chargeback_write_off'
          UNION ALL SELECT o."disputeId", 'recovery_obligation', o."openedAt" FROM recovery_obligation o) e
        WHERE e.at >= (SELECT s."startedAt" FROM reliance_shadow_start s)
          AND NOT EXISTS (SELECT 1 FROM reliance_intent i WHERE i."disputeId" = e."disputeId" AND i.effect = e.effect)
        ORDER BY e.at, e."disputeId" LIMIT $1`, [PASS_LIMIT])).rows);
    for (const f of found) {
      if (this.stopping) return;
      try {
        const made = await this.tx(async (q) => (await q.query<{ id: string; basis: string }>(
          `INSERT INTO reliance_intent ("disputeId", effect) VALUES ($1, $2) ON CONFLICT ("disputeId", effect) DO NOTHING RETURNING id, basis`, [f.disputeId, f.effect])).rows[0]);
        if (made && made.basis !== 'derived') {
          this.log.error(`reliance_shadow_${made.basis} intent=${made.id} dispute=${f.disputeId} effect=${f.effect} — recorded, never sent; the effect is unchanged`);
        }
      } catch (e) {
        this.log.error(`reliance_shadow_underived dispute=${f.disputeId} effect=${f.effect} ${describeFailure(e)} — tried again on the next pass; the effect is unchanged`);
      }
    }
  }

  private claim(): Promise<Claimed | undefined> {
    return this.tx(async (q) => (await q.query<Claimed>(
      `UPDATE reliance_work w SET "nextAt" = clock_timestamp() + make_interval(mins => $1), tries = w.tries + 1
         FROM reliance_intent i
        WHERE w."intentId" = (SELECT d."intentId" FROM reliance_work d WHERE d."closedReason" IS NULL AND d."nextAt" <= clock_timestamp()
                               ORDER BY d."nextAt", d."intentId" LIMIT 1 FOR UPDATE SKIP LOCKED)
          AND i.id = w."intentId"
       RETURNING i.id AS "intentId", i."paymentId", i."disputeId", i.effect, i."captureFactId", i.attempts, w."firstRequestStartedAt" IS NOT NULL AS sent,
         (extract(epoch FROM i."effectAt" + make_interval(days => $2) - clock_timestamp()) * 1000)::float8 AS "remainingMs",
         (SELECT a."relianceId" FROM reliance_answer a WHERE a."intentId" = i.id) AS "relianceId"`,
      [RETRY_MINUTES, HORIZON_DAYS])).rows[0]);
  }

  /** The horizon is checked before EVERY request: a slow call can cross it. An answer already received is still stored. */
  private async handle(c: Claimed, horizon: number): Promise<void> {
    const past = () => performance.now() >= horizon;
    const stop = () => this.close(c, 'horizon', 'horizon', 'unresolved');
    if (past()) return stop();
    let relianceId = c.relianceId;
    if (relianceId === null) {
      if (!c.sent) {
        const capability = await this.payment.capability(c.paymentId);
        if (capability !== 'supported') return this.observe(c, 'capability', capability);
        // durable BEFORE the first request: from here Payment may hold it, whatever happens to the answer
        await this.tx((q) => q.query(`UPDATE reliance_work SET "firstRequestStartedAt" = clock_timestamp() WHERE "intentId" = $1 AND "firstRequestStartedAt" IS NULL`, [c.intentId]));
      }
      if (past()) return stop();
      const r = await this.payment.record(c.paymentId, c);
      if (r.kind === 'conflict') return this.close(c, 'conflict', 'record', 'conflict');
      if (r.kind === 'not_clean') return this.observe(c, 'record', `not_clean:${r.reason}`); // not proof that nothing is, or will be, recorded: repeated
      if (r.kind !== 'recorded') return this.observe(c, 'record', r.kind);
      const a = r.answer;
      const stored = await this.tx(async (q) => {
        await q.query(`INSERT INTO reliance_answer ("intentId", "relianceId", "evaluatedAt", "validUntil", attempts) VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT ("intentId") DO NOTHING`,
          [c.intentId, a.relianceId, a.evaluatedAt, a.validUntil, JSON.stringify(a.attempts)]);
        return (await q.query<RelianceRecorded>('SELECT "relianceId", "evaluatedAt", "validUntil", attempts FROM reliance_answer WHERE "intentId" = $1', [c.intentId])).rows[0]!;
      });
      if (answerKey(stored) !== answerKey(a)) return this.close(c, 'conflict', 'record', 'answer_mismatch'); // any difference; the first answer is kept
      relianceId = stored.relianceId;
    }
    if (past()) return stop();
    const o = await this.payment.used(relianceId, c.intentId);
    if (o.kind === 'conflict') return this.close(c, 'conflict', 'outcome', 'conflict');
    if (o.kind !== 'used') return this.observe(c, 'outcome', o.kind);
    await this.tx(async (q) => {
      await q.query(`INSERT INTO reliance_outcome_ack ("intentId", "relianceId", "outcomeAcceptedAt") VALUES ($1, $2, $3) ON CONFLICT ("intentId") DO NOTHING`,
        [c.intentId, relianceId, o.outcomeAcceptedAt]);
      await q.query(`UPDATE reliance_work SET "closedReason" = 'acknowledged' WHERE "intentId" = $1 AND "closedReason" IS NULL`, [c.intentId]);
    });
  }

  private static record(q: Queryable, c: Claimed, step: string, cls: string) {
    return q.query(`INSERT INTO reliance_observation ("intentId", step, class) VALUES ($1, $2, $3) ON CONFLICT ("intentId", step, class, hour) DO NOTHING`, [c.intentId, step, cls]);
  }

  private async observe(c: Claimed, step: string, cls: string): Promise<void> {
    this.log[cls === 'denied' || cls === 'unrecognized' ? 'error' : 'warn'](
      `reliance_shadow_unanswered intent=${c.intentId} step=${step} class=${cls} — repeated in ${RETRY_MINUTES} minutes; no financial effect is affected`);
    await this.tx((q) => RelianceShadowService.record(q, c, step, cls));
  }

  private async close(c: Claimed, reason: CloseReason, step: string, cls: string): Promise<void> {
    this.log.error(`reliance_shadow_stopped intent=${c.intentId} step=${step} class=${cls} — not sent again; its records are kept; no financial effect is affected`);
    await this.tx(async (q) => {
      await RelianceShadowService.record(q, c, step, cls);
      await q.query(`UPDATE reliance_work SET "closedReason" = $2 WHERE "intentId" = $1 AND "closedReason" IS NULL`, [c.intentId, reason]);
    });
  }
}

/** The shadow's own timer. Never gated by, and never a gate of, a financial worker. */
@Injectable()
export class RelianceShadowWorker implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly log = new Logger('BillingRelianceShadow');
  private readonly loop: PollLoop;

  constructor(@Inject(RelianceShadowService) private readonly shadow: RelianceShadowService) {
    this.loop = new PollLoop(() => this.shadow.drainOnce(),
      (e) => this.log.error(`reliance_shadow_pass_failed ${describeFailure(e)} — the next pass runs as scheduled; no financial effect is affected`),
      (ms) => this.log.warn(`reliance_shadow_drain_timeout ms=${ms}`));
  }

  onApplicationBootstrap(): void {
    this.loop.start(PASS_INTERVAL_MS);
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.shadow.stop();
    await this.loop.stop();
  }
}

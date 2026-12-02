import { Inject, Injectable, Logger, type BeforeApplicationShutdown, type OnApplicationBootstrap } from '@nestjs/common';
import { PollLoop, describeFailure, type DbService, type Queryable } from '@nawara/service-kit';
import type { TransitionContext } from '../domain/actors.js';
import { PAYMENT_RELIANCE_CLIENT, type PaymentRelianceClient, type RelianceRecorded, type RelianceRequest } from './payment-reliance-client.js';
import { RelianceInvalidationService } from './reliance-invalidation.service.js';
import { RELIANCE_SHADOW_APPLICATION, RELIANCE_SHADOW_DB } from './reliance-shadow.tokens.js';

export { RELIANCE_SHADOW_APPLICATION, RELIANCE_SHADOW_DB };

/** P1-3 (the Owner's decision of 2026-12-01): SIMULATION DEFAULTS, not production policy. */
export const RETRY_MINUTES = 15;
export const HORIZON_DAYS = 120;
/** Bounds on one pass: new intents, then intents handled one after another (at most three Payment calls each). */
export const PASS_INTERVAL_MS = 60_000;
export const PASS_LIMIT = 20;
/**
 * A claim is held for RETRY_MINUTES; no request starts in its last CLAIM_MARGIN_MS, which is longer than one call can take (PAYMENT_TIMEOUT_MS is at most
 * 60 s), so a request started in time ends before another worker can claim the intent.
 */
export const CLAIM_MARGIN_MS = 120_000;
export const CLAIM_MS = RETRY_MINUTES * 60_000 - CLAIM_MARGIN_MS;
/**
 * Core V2 R3-F2 M4b P2b: the PAY-19 backstop re-reads an answered intent every RETRY_MINUTES while Payment monitors it; while Payment states no outcome yet
 * (`awaiting_outcome`) or does not evaluate (`not_advertised`), every AWAITING_REREAD_HOURS (a simulation default). Never closed by Billing's clock.
 */
export const AWAITING_REREAD_HOURS = 24;

/** This worker's claim ended (it was paused, or slower than its claim): it stops and writes nothing more. */
class ClaimLost extends Error {}

type Effect = 'direct_chargeback_write_off' | 'recovery_obligation';
type CloseReason = 'acknowledged' | 'conflict' | 'horizon';
interface Claimed extends RelianceRequest {
  paymentId: string;
  /** A first PAY-17 may have been sent. */
  sent: boolean;
  /** This claim's number (`tries` after it): every write is fenced on it. */
  claim: number;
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
 * ONE WORKER PER INTENT: a claim moves `nextAt` RETRY_MINUTES on, which paces the intent and keeps other workers off it meanwhile. Every write of the handling
 * is FENCED on the claim (same `tries`, still open, under the row lock), so a worker whose claim was superseded, or whose intent was closed, writes nothing;
 * and no request starts after its own claim deadline. A worker whose claim merely ran out (no one claimed it since) may still store what it received. A process paused between that check and the start of a request could still send one duplicate: the same intent id, which
 * Payment answers idempotently, and whose answer the fence then discards. From `firstRequestStartedAt` on, a PAY-17 may exist at Payment, so the SAME intent is repeated until it is answered, conflicts or reaches the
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
    @Inject(RelianceInvalidationService) private readonly invalidations: RelianceInvalidationService,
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
      await this.intentPass();
      await this.watchPass();
    } finally {
      this.running = false;
    }
  }

  /** P1: intents, one after another (at most PASS_LIMIT). */
  private async intentPass(): Promise<void> {
    for (let i = 0; i < PASS_LIMIT && !this.stopping; i += 1) {
      const claimedFrom = performance.now(); // taken BEFORE the database's clock is read, so the deadline can only come early
      const c = await this.claim();
      if (!c) return;
      try {
        await this.handle(c, claimedFrom + c.remainingMs, claimedFrom + CLAIM_MS);
      } catch (e) {
        if (e instanceof ClaimLost) {
          this.log.warn(`reliance_shadow_claim_lost intent=${c.intentId} — another claim owns it now; nothing more is written by this one; no financial effect is affected`);
          continue;
        }
        this.log.error(`reliance_shadow_failed intent=${c.intentId} ${describeFailure(e)} — retried in ${RETRY_MINUTES} minutes; no financial effect is affected`);
      }
    }
  }

  /**
   * P2b, the LOSSLESS BACKSTOP (Revision 17 §5): every answered intent's PAY-19, at most PASS_LIMIT per pass, oldest due first. A claim moves `nextAt` and
   * counts a try (its own transaction); the read happens outside every transaction, before the claim deadline; every write is fenced on the claim. Each
   * stated invalidation is stored exactly as the event path stores it (one row per reason, whichever path came first). The watch closes ONLY when PAY-19
   * says `closed`, in the same transaction that stores every invalidation of that answer. A failure is an observation, never "no invalidation".
   */
  private async watchPass(): Promise<void> {
    for (let i = 0; i < PASS_LIMIT && !this.stopping; i += 1) {
      const claimedFrom = performance.now();
      const w = await this.tx(async (q) => (await q.query<{ intentId: string; relianceId: string; paymentId: string; claim: number }>(
        `UPDATE reliance_watch w SET "nextAt" = clock_timestamp() + make_interval(mins => $1), tries = w.tries + 1
          WHERE w."intentId" = (SELECT d."intentId" FROM reliance_watch d WHERE d."closedReason" IS NULL AND d."nextAt" <= clock_timestamp()
                                 ORDER BY d."nextAt", d."intentId" LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING w."intentId", w.tries AS claim, (SELECT a."relianceId" FROM reliance_answer a WHERE a."intentId" = w."intentId") AS "relianceId",
                  (SELECT i."paymentId" FROM reliance_intent i WHERE i.id = w."intentId") AS "paymentId"`,
        [RETRY_MINUTES])).rows[0]);
      if (!w) return;
      try {
        await this.reread(w, () => performance.now() < claimedFrom + CLAIM_MS);
      } catch (e) {
        if (e instanceof ClaimLost) {
          this.log.warn(`reliance_watch_claim_lost intent=${w.intentId} — another claim owns it now; nothing more is written by this one`);
          continue;
        }
        this.log.error(`reliance_watch_failed intent=${w.intentId} ${describeFailure(e)} — re-read in ${RETRY_MINUTES} minutes; no financial effect is affected`);
      }
    }
  }

  private static async watchFence(q: Queryable, w: { intentId: string; claim: number }): Promise<void> {
    const held = (await q.query(`SELECT 1 FROM reliance_watch WHERE "intentId" = $1 AND tries = $2 AND "closedReason" IS NULL FOR UPDATE`, [w.intentId, w.claim])).rows.length;
    if (!held) throw new ClaimLost();
  }

  private async reread(w: { intentId: string; relianceId: string; paymentId: string; claim: number }, held: () => boolean): Promise<void> {
    const later = (hours: number) => `UPDATE reliance_watch SET "nextAt" = clock_timestamp() + make_interval(hours => ${hours}) WHERE "intentId" = $1`;
    const observeOnly = async (cls: string, slow: boolean) => {
      this.log[cls === 'denied' || cls === 'unrecognized' || cls === 'unknown_version' ? 'error' : 'warn'](
        `reliance_watch_unanswered intent=${w.intentId} class=${cls} — re-read later; never read as "no invalidation"; no financial effect is affected`);
      await this.tx(async (q) => {
        await RelianceShadowService.watchFence(q, w);
        await q.query(`INSERT INTO reliance_watch_observation ("intentId", class) VALUES ($1, $2) ON CONFLICT ON CONSTRAINT reliance_watch_observation_once DO NOTHING`, [w.intentId, cls]);
        if (slow) await q.query(later(AWAITING_REREAD_HOURS), [w.intentId]);
      });
    };
    // Revision 17 §5 (P2-C): the SEPARATE invalidation capability, exactly 1, before every PAY-19 read; anything else is an observation, never support
    if (!held()) throw new ClaimLost();
    const capability = await this.payment.invalidationCapability(w.paymentId);
    if (capability !== 'supported') return observeOnly(capability, capability === 'not_advertised' || capability === 'unknown_version');
    if (!held()) throw new ClaimLost();
    const r = await this.payment.read(w.relianceId, w.intentId);
    if (r.kind !== 'read') return observeOnly(r.kind, r.kind === 'not_advertised');
    const ctx: TransitionContext = { actor: { type: 'system', id: null }, cause: { type: 'reconciliation', id: w.intentId }, correlationId: `reliance:${w.intentId}` };
    await this.tx(async (q) => {
      await RelianceShadowService.watchFence(q, w);
      let conflict = false;
      for (const i of r.invalidations) {
        if ((await this.invalidations.store(q, w.intentId, w.relianceId, i, { kind: 'reread' }, ctx)) === 'conflict') conflict = true;
      }
      if (conflict) {
        await q.query(`INSERT INTO reliance_watch_observation ("intentId", class) VALUES ($1, 'conflict') ON CONFLICT ON CONSTRAINT reliance_watch_observation_once DO NOTHING`, [w.intentId]);
      }
      await q.query(`UPDATE reliance_watch SET "paymentState" = $2 WHERE "intentId" = $1`, [w.intentId, r.monitoring.state]);
      // closed only on Payment's own `closed`, after every invalidation of this same answer is stored (above, same transaction), and never on a conflict
      if (r.monitoring.state === 'closed' && !conflict) await q.query(`UPDATE reliance_watch SET "closedReason" = 'payment_closed' WHERE "intentId" = $1`, [w.intentId]);
      else if (r.monitoring.state === 'awaiting_outcome') await q.query(later(AWAITING_REREAD_HOURS), [w.intentId]); // unresolved: kept, never closed by time
    });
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
       RETURNING w.tries AS claim, i.id AS "intentId", i."paymentId", i."disputeId", i.effect, i."captureFactId", i.attempts, w."firstRequestStartedAt" IS NOT NULL AS sent,
         (extract(epoch FROM i."effectAt" + make_interval(days => $2) - clock_timestamp()) * 1000)::float8 AS "remainingMs",
         (SELECT a."relianceId" FROM reliance_answer a WHERE a."intentId" = i.id) AS "relianceId"`,
      [RETRY_MINUTES, HORIZON_DAYS])).rows[0]);
  }

  /** Inside every write of a handling: this claim still holds the intent, which is still open (the row lock orders it against any other claim). */
  private static async fence(q: Queryable, c: Claimed): Promise<void> {
    const held = (await q.query(`SELECT 1 FROM reliance_work WHERE "intentId" = $1 AND tries = $2 AND "closedReason" IS NULL FOR UPDATE`, [c.intentId, c.claim])).rows.length;
    if (!held) throw new ClaimLost();
  }

  /**
   * The horizon and the claim are checked before EVERY request (a slow call can cross either). An answer already received is still stored, fenced.
   * Both deadlines are monotonic times taken before the claim, so they can only come early.
   */
  private async handle(c: Claimed, horizon: number, claimEnd: number): Promise<void> {
    const past = () => performance.now() >= horizon;
    const held = () => performance.now() < claimEnd;
    const stop = () => this.close(c, 'horizon', 'horizon', 'unresolved');
    if (past()) return stop();
    if (!held()) throw new ClaimLost();
    let relianceId = c.relianceId;
    if (relianceId === null) {
      if (!c.sent) {
        const capability = await this.payment.capability(c.paymentId);
        if (capability !== 'supported') return this.observe(c, 'capability', capability);
        if (!held()) throw new ClaimLost();
        // durable BEFORE the first request: from here Payment may hold it, whatever happens to the answer
        await this.tx(async (q) => {
          await RelianceShadowService.fence(q, c);
          await q.query(`UPDATE reliance_work SET "firstRequestStartedAt" = clock_timestamp() WHERE "intentId" = $1 AND "firstRequestStartedAt" IS NULL`, [c.intentId]);
        });
      }
      if (past()) return stop();
      if (!held()) throw new ClaimLost();
      const r = await this.payment.record(c.paymentId, c);
      if (r.kind === 'conflict') return this.close(c, 'conflict', 'record', 'conflict');
      if (r.kind === 'not_clean') return this.observe(c, 'record', `not_clean:${r.reason}`); // not proof that nothing is, or will be, recorded: repeated
      if (r.kind !== 'recorded') return this.observe(c, 'record', r.kind);
      const a = r.answer;
      const stored = await this.tx(async (q) => {
        await RelianceShadowService.fence(q, c);
        await q.query(`INSERT INTO reliance_answer ("intentId", "relianceId", "evaluatedAt", "validUntil", attempts) VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT ("intentId") DO NOTHING`,
          [c.intentId, a.relianceId, a.evaluatedAt, a.validUntil, JSON.stringify(a.attempts)]);
        return (await q.query<RelianceRecorded>('SELECT "relianceId", "evaluatedAt", "validUntil", attempts FROM reliance_answer WHERE "intentId" = $1', [c.intentId])).rows[0]!;
      });
      if (answerKey(stored) !== answerKey(a)) return this.close(c, 'conflict', 'record', 'answer_mismatch'); // any difference; the first answer is kept
      relianceId = stored.relianceId;
    }
    if (past()) return stop();
    if (!held()) throw new ClaimLost();
    const o = await this.payment.used(relianceId, c.intentId);
    if (o.kind === 'conflict') return this.close(c, 'conflict', 'outcome', 'conflict');
    if (o.kind !== 'used') return this.observe(c, 'outcome', o.kind);
    await this.tx(async (q) => {
      await RelianceShadowService.fence(q, c);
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
    await this.tx(async (q) => {
      await RelianceShadowService.fence(q, c);
      await RelianceShadowService.record(q, c, step, cls);
    });
  }

  private async close(c: Claimed, reason: CloseReason, step: string, cls: string): Promise<void> {
    this.log.error(`reliance_shadow_stopped intent=${c.intentId} step=${step} class=${cls} — not sent again; its records are kept; no financial effect is affected`);
    await this.tx(async (q) => {
      await RelianceShadowService.fence(q, c);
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

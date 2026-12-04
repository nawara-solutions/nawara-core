import { PaymentAudit } from '../audit/payment-audit.js';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { DbService, OutboxService, type Queryable } from '@nawara/service-kit';
import type { PaymentConfig } from '../config/payment-config.js';
import { PAYMENT_CONFIG } from '../config/payment-config.token.js';
import { lateSuccessEvent, paymentEvent, requestContext, type EventContext } from '../events/payment-events.js';
import { paymentError } from '../errors.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { completeClosingIfResolved, isPaymentUncertain } from '../payments/payment-closing.js';
import { CORE_V2_LIVE_MODE, type PaymentRow } from '../payments/payment.types.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import type { FetchStatusResult, PaymentProvider } from '../providers/provider.port.js';
import type { AttemptRow } from './attempt.types.js';
import type { StartAttemptDto } from './dto/start-attempt.dto.js';
import { PAYMENT_MESSAGES } from '../messages.js';
import { FINAL_UNSUCCESSFUL, ISO_CURRENCY, recordQualifyingLateSuccesses } from '../payments/late-success-at-finality.js';
import { classifyCurrencyEvidence, recordQuarantine, type QuarantineObservation } from '../webhooks/observation-quarantine.js';
import { observationActor, type CaptureMismatchReason } from '../audit/payment-audit.js';

export interface StartAttemptResult {
  attempt: AttemptRow;
  replayed: boolean;
}

/** Owns `payment_attempt` rows: start (T1/provider-call/T2, SDD section 12.2) and sync (section 9.1 endpoint 4). */
@Injectable()
export class AttemptService {
  private readonly logger = new Logger('PaymentAttempts');

  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(PAYMENT_CONFIG) private readonly config: PaymentConfig,
    @Inject(ProviderRegistry) private readonly providers: ProviderRegistry,
    @Inject(IdempotencyService) private readonly idempotency: IdempotencyService,
    @Inject(PaymentAudit) private readonly audit: PaymentAudit,
  ) {}

  async findById(id: string): Promise<AttemptRow | null> {
    const { rows } = await this.db.query<AttemptRow>('SELECT * FROM payment_attempt WHERE id = $1', [id]);
    return rows[0] ?? null;
  }

  async start(paymentId: string, callerId: string, idempotencyKey: string, dto: StartAttemptDto, userKind?: EventContext['userKind']): Promise<StartAttemptResult> {
    // Only the payer (a verified user) starts an attempt; a fatal provider rejection fails the payment under this context (Stage 18.7 G1).
    const ctx: EventContext = { ...requestContext({ type: 'user', id: callerId }), ...(userKind ? { userKind } : {}) };
    // Core V2 S4f (F-S7): the default is the server's own provider; a simulation environment never runs the test provider (config-refused)
    const providerId = dto.provider ?? (this.config.simulation ? 'simulation' : 'test');
    const provider = this.providers.get(providerId); // throws 422 invalid_provider if not enabled
    // Core V2 S4f (F-S7): a payer never selects a simulated outcome; only the authorized harness instructs the simulation provider
    if (provider.id === 'simulation' && dto.providerOptions !== undefined) {
      throw paymentError(422, 'provider_options_not_accepted', PAYMENT_MESSAGES.providerOptionsNotAccepted);
    }
    const attemptId = randomUUID();
    const requestHash = IdempotencyService.requestHash('start_attempt', `/payment/payments/${paymentId}/attempts`, dto);

    const t1 = await this.db.tx(async (q) => {
      const reserved = await this.idempotency.reserve(q, {
        caller: `user:${callerId}`,
        operation: 'start_attempt',
        key: idempotencyKey,
        requestHash,
        responseStatus: 201,
        resourceType: 'payment_attempt',
        resourceId: attemptId,
      });
      if (reserved.replay) return { replay: true as const, attemptId: reserved.resourceId };

      const { rows } = await q.query<PaymentRow & { isExpired: boolean }>(
        'SELECT *, ("expiresAt" IS NOT NULL AND "expiresAt" <= now()) AS "isExpired" FROM payment WHERE id = $1 FOR UPDATE',
        [paymentId],
      ); // database time is the only clock (SDD section 12)
      const payment = rows[0];
      if (!payment) throw paymentError(404, 'not_found', PAYMENT_MESSAGES.notFound);
      if (payment.isExpired) throw paymentError(409, 'payment_expired', PAYMENT_MESSAGES.paymentExpired);
      // "pending" only means an open collection path in this phase (no cash exists yet): report the specific reason,
      // not the generic "not payable" (SDD section 5.1's "one open collection at a time").
      if (payment.status === 'pending') throw paymentError(409, 'payment_has_open_attempt', PAYMENT_MESSAGES.attemptAlreadyOpen);
      // Core V2 S4c (F-1, F-6): a closing payment is not payable, and no new attempt starts while an earlier one may still settle it
      if (payment.status === 'closing') throw paymentError(409, 'payment_uncertain', PAYMENT_MESSAGES.paymentUncertain);
      if (payment.status !== 'created') throw paymentError(409, 'payment_not_payable', PAYMENT_MESSAGES.cannotStartAttemptInStatus, { status: payment.status });
      const { rows: open } = await q.query(`SELECT 1 FROM payment_attempt WHERE "paymentId" = $1 AND status IN ('initiated','submitted','unknown')`, [paymentId]);
      if (open.length > 0) throw paymentError(409, 'payment_has_open_attempt', PAYMENT_MESSAGES.attemptAlreadyOpen);
      if (await isPaymentUncertain(q, paymentId)) throw paymentError(409, 'payment_uncertain', PAYMENT_MESSAGES.paymentUncertain); // an inferred failure
      const { rows: countRows } = await q.query<{ count: number }>('SELECT count(*)::int AS count FROM payment_attempt WHERE "paymentId" = $1', [paymentId]);
      const attemptNumber = countRows[0].count + 1;

      const { rows: inserted } = await q.query<AttemptRow>(
        `INSERT INTO payment_attempt(id, "paymentId", "attemptNumber", provider, "liveMode") VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        // Core V2 S4a (P-6): the payment's mode (a payment created before S4a has none: its new attempts are simulation, like Core V2)
        [attemptId, paymentId, attemptNumber, providerId, payment.liveMode ?? CORE_V2_LIVE_MODE],
      );
      await q.query(`UPDATE payment SET status = 'pending' WHERE id = $1`, [paymentId]);
      return { replay: false as const, payment, attempt: inserted[0] };
    });

    if (t1.replay) {
      const attempt = await this.findById(t1.attemptId);
      if (!attempt) throw paymentError(404, 'not_found', PAYMENT_MESSAGES.notFound);
      return { attempt, replayed: true };
    }

    // The provider call happens OUTSIDE any transaction (SDD section 12): never hold a lock across a network call.
    const initiateResult = await provider.initiate(t1.payment, { id: t1.attempt.id, merchantReference: t1.attempt.merchantReference, options: dto.providerOptions });

    // T2. Lock order (SDD section 12): the payment row first, then the attempt row. The update is CONDITIONAL on the attempt
    // still being `initiated` or `unknown` ("so a resolver that got there first does not make the provider's real answer
    // fail"): if a webhook, `sync` or the resolver already settled it, that fact wins and T2 returns it untouched.
    const attempt = await this.db.tx(async (q) => {
      await q.query('SELECT 1 FROM payment WHERE id = $1 FOR UPDATE', [t1.payment.id]);
      const { rows: currentRows } = await q.query<AttemptRow>('SELECT * FROM payment_attempt WHERE id = $1 FOR UPDATE', [t1.attempt.id]);
      const current = currentRows[0];
      if (current.status !== 'initiated' && current.status !== 'unknown') return current;

      if (initiateResult.kind === 'accepted') {
        const { rows } = await q.query<AttemptRow>(
          `UPDATE payment_attempt SET status = 'submitted', "providerTransactionId" = $2, "providerData" = $3, "submittedAt" = now()
           WHERE id = $1 AND status IN ('initiated', 'unknown') RETURNING *`,
          [t1.attempt.id, initiateResult.providerTransactionId, JSON.stringify(initiateResult.nextAction ?? null)],
        );
        return rows[0];
      }
      if (initiateResult.kind === 'ambiguous') {
        // Never retried blindly (SDD section 5.2, 12): the resolver settles it later by lookup or webhook.
        if (current.status === 'unknown') return current;
        const { rows } = await q.query<AttemptRow>(`UPDATE payment_attempt SET status = 'unknown' WHERE id = $1 AND status = 'initiated' RETURNING *`, [t1.attempt.id]);
        return rows[0];
      }
      // the provider's own rejection is definitive (F-3); the attempt is recorded first, so the payment decision sees it
      const { rows } = await q.query<AttemptRow>(
        `UPDATE payment_attempt SET status = 'failed', "failureCode" = $2, "failureClass" = $3, "completedAt" = now()
         WHERE id = $1 AND status IN ('initiated', 'unknown') RETURNING *`,
        [t1.attempt.id, initiateResult.failureCode, initiateResult.failureClass],
      );
      await this.settlePaymentAfterFailure(q, t1.payment.id, t1.attempt.attemptNumber, initiateResult.failureCode, provider, ctx);
      return rows[0];
    });

    return { attempt, replayed: false };
  }

  /** Endpoint 4 (SDD section 9.1): asks the provider for the attempt's status; the client's own claim is never used. */
  async sync(attemptId: string, ctx: EventContext): Promise<AttemptRow> {
    const attempt = await this.findById(attemptId);
    if (!attempt) throw paymentError(404, 'not_found', PAYMENT_MESSAGES.notFound);
    const provider = this.providers.get(attempt.provider);
    const ref = attempt.providerTransactionId ?? attempt.merchantReference;
    const status = await provider.fetchStatus(ref);
    return this.applyStatus(attemptId, status, provider, ctx);
  }

  /** Shared by `sync`, the resolver and the webhook path: applies a verified provider result if it's a valid
   * transition. Fixed lock order to prevent deadlocks (SDD section 12): find the attempt WITHOUT locking (just to
   * learn its paymentId), lock the payment row first, then re-read and lock the attempt row.
   *
   * A verified success is applied at most once per payment (FI-03/FI-06): success for a payment that is already
   * terminal in ANY way — including succeeded through a different attempt — is a `409 invalid_state_transition`
   * (a recorded conflict on the webhook path), never applied and never silently swallowed (SDD section 5.1 "late success"). */
  async applyStatus(attemptId: string, status: FetchStatusResult, provider: PaymentProvider, ctx: EventContext = { actor: { type: 'system', id: null }, cause: { type: 'attempt_resolver', id: null } }): Promise<AttemptRow> {
    let lateSuccess: { paymentId: string; paymentStatus: string; amount: number; currency: string; conflict: 'final' | 'confirmed_failure' } | null = null;
    // Core V2 S4d (FC-1, V-2): a reported money movement is a fact FIRST, in its own transaction, whatever the processing below decides
    const factId = status.kind === 'succeeded' ? await this.recordCaptureFact(attemptId, status, ctx) : null;
    const result = await this.db.tx(async (q) => {
      const { rows: unlocked } = await q.query<AttemptRow>('SELECT "paymentId" FROM payment_attempt WHERE id = $1', [attemptId]);
      if (!unlocked[0]) throw paymentError(404, 'not_found', PAYMENT_MESSAGES.notFound);
      const { rows: payRows } = await q.query<PaymentRow>('SELECT * FROM payment WHERE id = $1 FOR UPDATE', [unlocked[0].paymentId]);
      const payment = payRows[0];
      const { rows: attRows } = await q.query<AttemptRow>('SELECT * FROM payment_attempt WHERE id = $1 FOR UPDATE', [attemptId]);
      const current = attRows[0];

      if (status.kind === 'pending') return current; // still waiting; nothing changes

      if (status.kind === 'notFound') {
        // "No record" may fail an attempt only when the adapter declares it authoritative (SDD section 5.2), and only for an
        // attempt whose outcome we do not know (`initiated` is first moved to `unknown`, as the resolver does). A `submitted`
        // attempt has a provider transaction id: "no record" contradicts that, so it stays put rather than being failed by guess.
        // Core V2 S4c (F-3): the resulting failure is INFERRED and never definitive — the payment stays uncertain (F-2).
        if (current.status !== 'initiated' && current.status !== 'unknown') return current;
        if (!provider.capabilities.notFoundIsAuthoritative) return current; // stays unknown/initiated; an alert is the resolver's job
        if (current.status === 'initiated') await q.query(`UPDATE payment_attempt SET status = 'unknown' WHERE id = $1`, [attemptId]);
        const { rows } = await q.query<AttemptRow>(
          `UPDATE payment_attempt SET status = 'failed', "failureCode" = 'not_found', "failureClass" = 'terminal', "failureInferred" = true, "completedAt" = now() WHERE id = $1 RETURNING *`,
          [attemptId],
        );
        await this.settlePaymentAfterFailure(q, payment.id, current.attemptNumber, 'not_found', provider, ctx);
        return rows[0];
      }

      if (status.kind === 'succeeded') {
        if (current.status === 'succeeded') return current; // idempotent replay of the same fact
        if (Number(payment.amount) !== status.amount || payment.currency !== status.currency) {
          // Core V2 S0-C12 item 2 (A1; F-01): on a payment whose workflow ended unsuccessfully, an uncontested wrong-amount capture (ISO currency)
          // equal to its own committed fact is a late success with the fact's exact figures: recorded below, refund-only, never a settlement.
          if ((FINAL_UNSUCCESSFUL as readonly string[]).includes(payment.status) && ISO_CURRENCY.test(status.currency)
            && (await this.captureEvidence(q, payment.id, attemptId, status, factId)).verified) {
            lateSuccess = { paymentId: payment.id, paymentStatus: payment.status, amount: status.amount, currency: status.currency, conflict: 'final' };
            return current;
          }
          // FI-13: never applied silently. No new state is introduced for this — it is refused outright (S0-C12 items 1, 5: the fact stays, visible
          // as a `capture_mismatch` item while the payment is not final; a `succeeded` payment's further capture keeps its R6H-5 path)
          throw paymentError(502, 'provider_error', PAYMENT_MESSAGES.amountCurrencyMismatch);
        }
        // Core V2 S0-C11 (items 1, 4, 5): only an authenticated observation equal to its committed, uncontested fact has a commercial effect. The
        // notification is never compared with the payment alone: a correction under a recorded reference settles nothing and records nothing.
        const evidence = await this.captureEvidence(q, payment.id, attemptId, status, factId);
        if (!evidence.verified) throw paymentError(502, 'provider_error', PAYMENT_MESSAGES.captureEvidenceUnverified);
        // Core V2 S4c (F-4, S0 L-1 and §3.4): a verified success for a payment whose workflow already ended changes nothing about it and
        // emits no payment.succeeded (no automatic purchase); it is recorded durably below, after this transaction, and surfaced.
        if (payment.status === 'failed' || payment.status === 'cancelled' || payment.status === 'expired' || payment.status === 'succeeded') {
          lateSuccess = { paymentId: payment.id, paymentStatus: payment.status, amount: status.amount, currency: status.currency, conflict: 'final' };
          return current;
        }
        if (current.status === 'failed' || current.status === 'expired') {
          // Late success: accepted only if THIS failure was inferred (a guess) and no provider evidence confirmed it since; a confirmed
          // failure contradicted by a success is a real conflict, recorded the same way (never applied, never discarded).
          if (!current.failureInferred || current.failureConfirmedAt !== null) {
            lateSuccess = { paymentId: payment.id, paymentStatus: payment.status, amount: status.amount, currency: status.currency, conflict: 'confirmed_failure' };
            return current;
          }
        }
        // Core V2 S0-C11 (items 2, 3): several provider references on one attempt are distinct facts: none is preferred, merged or settled on
        if (evidence.captures !== 1) throw paymentError(502, 'provider_error', PAYMENT_MESSAGES.captureEvidenceUnverified);
        // An attempt still `initiated` (crash before T2, or a webhook that beat T2) is first moved through `unknown`: the
        // provider's success proves it reached the provider, and the state machine has no direct `initiated -> succeeded`.
        // Core V2 S4c (F-4): a `closing` payment succeeds here too — it was never definitively closed.
        if (current.status === 'initiated') await q.query(`UPDATE payment_attempt SET status = 'unknown' WHERE id = $1`, [attemptId]);
        const { rows } = await q.query<AttemptRow>(`UPDATE payment_attempt SET status = 'succeeded', "completedAt" = now() WHERE id = $1 RETURNING *`, [attemptId]);
        const { rows: settled } = await q.query<PaymentRow>(
          `UPDATE payment SET status = 'succeeded', "settledMethod" = 'gateway', "succeededAttemptId" = $2, "closedAt" = now() WHERE id = $1 RETURNING *`,
          [payment.id, attemptId],
        );
        await this.outbox.enqueue(q, paymentEvent('payment.succeeded', settled[0], ctx, { settledMethod: 'gateway', succeededAt: settled[0].closedAt?.toISOString() }));
        await this.audit.record(q, 'payment.succeeded', settled[0], ctx); // Stage 18.7.1 (G1)
        return rows[0];
      }

      if (status.kind === 'expired') {
        // Core V2 S4f (F-S4): the provider's own expiry of a submitted attempt is definitive like its failure (F-3). It confirms an INFERRED
        // failure the same way; an attempt the provider never acknowledged (initiated/unknown) has no expiry edge and stays for the resolver.
        if (current.status === 'succeeded') throw paymentError(409, 'invalid_state_transition', PAYMENT_MESSAGES.cannotFailSucceeded);
        if (current.status === 'failed' && current.failureInferred && current.failureConfirmedAt === null) {
          const { rows } = await q.query<AttemptRow>(
            `UPDATE payment_attempt SET "failureConfirmedAt" = now(), "confirmedFailureCode" = 'expired' WHERE id = $1 RETURNING *`, [attemptId]);
          await this.settlePaymentAfterFailure(q, payment.id, current.attemptNumber, 'expired', provider, ctx);
          return rows[0];
        }
        if (current.status !== 'submitted') return current;
        const { rows } = await q.query<AttemptRow>(
          `UPDATE payment_attempt SET status = 'expired', "failureCode" = 'expired', "failureClass" = 'terminal', "completedAt" = now() WHERE id = $1 RETURNING *`,
          [attemptId],
        );
        await this.settlePaymentAfterFailure(q, payment.id, current.attemptNumber, 'expired', provider, ctx);
        return rows[0];
      }

      // status.kind === 'failed': provider-confirmed (F-3)
      if (current.status === 'succeeded') throw paymentError(409, 'invalid_state_transition', PAYMENT_MESSAGES.cannotFailSucceeded);
      if (current.status === 'failed' && current.failureInferred && current.failureConfirmedAt === null) {
        // Core V2 S4c (F-3): the provider now confirms an INFERRED failure: definitive from here on (the late-success edge closes)
        const { rows } = await q.query<AttemptRow>(
          `UPDATE payment_attempt SET "failureConfirmedAt" = now(), "confirmedFailureCode" = $2 WHERE id = $1 RETURNING *`, [attemptId, status.failureCode]);
        await this.settlePaymentAfterFailure(q, payment.id, current.attemptNumber, status.failureCode, provider, ctx);
        return rows[0];
      }
      if (current.status === 'failed' || current.status === 'expired') return current;
      const { rows } = await q.query<AttemptRow>(
        `UPDATE payment_attempt SET status = 'failed', "failureCode" = $2, "failureClass" = $3, "completedAt" = now() WHERE id = $1 RETURNING *`,
        [attemptId, status.failureCode, status.failureClass],
      );
      await this.settlePaymentAfterFailure(q, payment.id, current.attemptNumber, status.failureCode, provider, ctx);
      return rows[0];
    });
    if (lateSuccess) {
      const ls = lateSuccess as { paymentId: string; paymentStatus: string; amount: number; currency: string; conflict: string };
      // Core V2 S0-C12 FN-2: on a payment still open, the committed fact is the record. The finality writers read committed facts, and the capture reconciler
      // reads them again after any crash, so nothing here has to survive in memory: its late success, EVT-10 and audit are decided at terminal finality
      if (ls.conflict === 'final') await this.recordLateSuccess(attemptId, ls, ctx, factId);
      else this.logger.warn(`payment_late_success_deferred payment=${ls.paymentId} attempt=${attemptId} paymentStatus=${ls.paymentStatus} reason=${ls.conflict} — the fact is kept; decided at finality`);
      throw ls.conflict === 'final'
        ? paymentError(409, 'invalid_state_transition', PAYMENT_MESSAGES.providerSuccessConflicts, { status: ls.paymentStatus })
        : paymentError(409, 'invalid_state_transition', PAYMENT_MESSAGES.lateSuccessConflicts);
    }
    return result;
  }

  /**
   * Core V2 S4c (F-4; S0 L-1, §3.4): the durable record of a verified success that cannot settle the payment (its workflow already ended, or
   * the attempt's failure was provider-confirmed). Written in its own transaction once the deciding one has ended, once per (attempt, source,
   * webhook event): the payment is not reopened, no payment.succeeded is emitted, and the evidence stays for S4d facts and S6h
   * reconciliation. Surfaced as a stable warning for the operator (the existing alert channel).
   * Core V2 S0-C12 correction (`0025`): once per capture FACT as well. Another authenticated observation of a fact that already has its late
   * success (a new notification id, or a status read) records nothing (no row, no EVT-10, no audit record); its notification stays stored.
   * Core V2 S0-C12 item 14(b): under the payment lock, an ambiguous attempt records nothing: `recordCaptureFact` takes that payment's key-share lock, so a
   * sibling is committed either before this check or after this transaction. The database refuses the same (`0026`).
   */
  private async recordLateSuccess(attemptId: string, f: { paymentId: string; paymentStatus: string; amount: number; currency: string; conflict: string }, ctx: EventContext, factId: string | null): Promise<void> {
    const webhookEventId = ctx.cause.type === 'webhook_event' ? ctx.cause.id : null;
    // Core V2 S6h (R6H-4): with its `payment.late_success.recorded` event, in the same transaction, only when newly recorded
    const rowCount = await this.db.tx(async (q) => {
      const payment = (await q.query<PaymentRow>('SELECT * FROM payment WHERE id = $1 FOR UPDATE', [f.paymentId])).rows[0]!;
      const { rows: siblings } = await q.query(`SELECT 1 FROM provider_transaction_fact WHERE "attemptId" = $1 AND kind = 'capture' AND id IS DISTINCT FROM $2 LIMIT 1`, [attemptId, factId]);
      if (siblings.length > 0) {
        this.logger.warn(`payment_late_success_ambiguous payment=${f.paymentId} attempt=${attemptId} fact=${factId ?? 'none'} — several capture facts on this attempt: nothing recorded (S0-C12 item 14)`);
        return 0;
      }
      const { rows } = await q.query<{ id: string; attemptId: string; factId: string | null; amount: string; currency: string; paymentStatus: string; recordedAt: Date }>(
        `INSERT INTO payment_late_success ("paymentId", "attemptId", source, "webhookEventId", amount, currency, "paymentStatus", "factId") VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT DO NOTHING RETURNING id, "attemptId", "factId", amount, currency, "paymentStatus", "recordedAt"`, // either key: the observation (`payment_late_success_once`) or the fact (`payment_late_success_one_per_fact`)
        [f.paymentId, attemptId, webhookEventId ? 'webhook' : 'status_check', webhookEventId, f.amount, f.currency, payment.status, factId],
      );
      if (!rows[0]) return 0;
      await this.outbox.enqueue(q, lateSuccessEvent(rows[0], payment, ctx));
      // Core V2 S0-C12 item 10: every late success has its commercial audit record, in its row's transaction
      if (rows[0].factId) {
        await this.audit.recordLateSuccess(q, { id: rows[0].id, factId: rows[0].factId, attemptId: rows[0].attemptId, amount: Number(rows[0].amount),
          paymentStatus: rows[0].paymentStatus }, payment, observationActor(webhookEventId ? 'webhook' : 'status_check'), ctx);
      }
      return 1;
    });
    this.logger.warn(`payment_late_success_recorded payment=${f.paymentId} attempt=${attemptId} paymentStatus=${f.paymentStatus} reason=${f.conflict} ${rowCount ? 'new' : 'already_recorded'} — needs reconciliation; nothing was settled`);
  }

  /**
   * Core V2 S0-C11 item 1, under the payment's lock: whether this observation is verified for commercial effect (it IS the committed fact of this
   * attempt and payment, and that fact has no recorded contradiction), and how many capture facts the attempt holds. The database guards agree
   * (`0024_capture_evidence.sql`).
   */
  private async captureEvidence(q: Queryable, paymentId: string, attemptId: string, status: Extract<FetchStatusResult, { kind: 'succeeded' }>, factId: string | null) {
    const { rows } = await q.query<{ factId: string | null; amount: string | null; currency: string | null; contested: boolean; captures: number }>(
      `SELECT f.id AS "factId", f.amount, trim(f.currency) AS currency,
              EXISTS (SELECT 1 FROM provider_transaction_fact_conflict c WHERE c."factId" = f.id) AS contested,
              (SELECT count(*)::int FROM provider_transaction_fact g WHERE g."attemptId" = $2 AND g."paymentId" = $3 AND g.kind = 'capture') AS captures
         FROM provider_transaction_fact f WHERE f.id = $1 AND f.kind = 'capture' AND f."attemptId" = $2 AND f."paymentId" = $3`,
      [factId, attemptId, paymentId],
    );
    const f = rows[0];
    const verified = !!f && !f.contested && Number(f.amount) === status.amount && f.currency === status.currency;
    return { verified, captures: f?.captures ?? 0 };
  }

  /**
   * Core V2 DO-64 A3 (2026-12-03): one provider observation quarantined (`recordQuarantine`, unchanged) and, only when THIS call created the row, its
   * `provider_observation.quarantined` audit intent, both in the caller's transaction (they commit or roll back together; a redelivery writes neither).
   * Answers whether it was created. The webhook path and the status read both come here.
   */
  async quarantine(q: Queryable, o: QuarantineObservation): Promise<boolean> {
    const created = await recordQuarantine(q, o);
    if (!created) return false;
    await this.audit.recordQuarantine(q, { id: created.id, source: o.source, currencyShape: o.currencyShape, amountShape: created.amountShape, paymentId: o.paymentId });
    return true;
  }

  /**
   * Core V2 S4d (register PAY-05, I-6; S0 FC-1, V-2; ADR-0035 C2): records the provider's reported capture as an immutable
   * `provider_transaction_fact`, committed on its own before any commercial processing, and returns its id. The evidence reached Payment
   * only through an authenticated channel (a signature-verified webhook, or the provider's status read: `ctx` says which). Identity
   * `(provider, providerTxnId, 'capture')`: an identical redelivery, or the same capture seen through the other channel, is the same fact; a
   * contradicting observation (other amount, currency, payment or attempt) never overwrites it and is kept, once, as a conflict.
   * A capture whose provider transaction reference is unknown (an adapter that does not supply it) cannot be keyed: no fact, so `applyStatus`
   * refuses it (S0-C11 item 4). A contradiction is audited with its conflict row, once (S0-C11 item 8).
   */
  private async recordCaptureFact(attemptId: string, status: Extract<FetchStatusResult, { kind: 'succeeded' }>, ctx: EventContext): Promise<string | null> {
    const attempt = await this.findById(attemptId);
    if (!attempt) return null; // applyStatus answers 404 below
    // Core V2 S0-C12 item 16: a status read has no stored notification, so this record is its only evidence; no fact, and `applyStatus` then refuses it (FI-13)
    const shape = classifyCurrencyEvidence({ present: true, value: status.currency });
    if (shape) {
      const created = await this.db.tx((q) => this.quarantine(q, { provider: attempt.provider, source: 'status_check', webhookEventId: null, providerEventId: null, attemptId,
        paymentId: attempt.paymentId, providerTxnId: status.providerTransactionId ?? attempt.providerTransactionId, currency: { present: true, value: status.currency },
        amount: { present: true, value: status.amount }, currencyShape: shape }));
      if (created) this.logger.error(`capture_observation_quarantined source=status_check provider=${attempt.provider} attempt=${attemptId} shape=${shape} — authenticated evidence held; no fact; needs an approved policy to act on it`);
      return null;
    }
    const txn = status.providerTransactionId ?? attempt.providerTransactionId;
    if (!txn) {
      this.logger.error(`provider_fact_unidentifiable attempt=${attemptId} provider=${attempt.provider} — the adapter supplied no provider transaction reference`);
      return null;
    }
    if (!Number.isSafeInteger(status.amount) || status.amount < 1) return null; // malformed: never a verified fact (I-6); applyStatus refuses it (FI-13)
    const webhookEventId = ctx.cause.type === 'webhook_event' ? ctx.cause.id : null;
    const source = webhookEventId ? 'webhook' : 'status_check';
    const liveMode = attempt.liveMode ?? CORE_V2_LIVE_MODE;
    return this.db.tx(async (q) => {
      // Core V2 S0-C12 item 14: serialized with every finality and late-success decision, which hold this payment `FOR UPDATE`: this fact commits wholly before
      // such a decision or wholly after it, so a decision can't meet a sibling appearing under it (its foreign key names the attempt, not the payment)
      await q.query('SELECT 1 FROM payment WHERE id = $1 FOR KEY SHARE', [attempt.paymentId]);
      const { rows } = await q.query<{ id: string }>(
        `INSERT INTO provider_transaction_fact (provider, "providerTxnId", kind, "paymentId", "attemptId", amount, currency, "liveMode", source, "webhookEventId", "providerOccurredAt")
         VALUES ($1, $2, 'capture', $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT ON CONSTRAINT provider_transaction_fact_identity DO NOTHING RETURNING id`,
        [attempt.provider, txn, attempt.paymentId, attemptId, status.amount, status.currency, liveMode, source, webhookEventId, status.providerOccurredAt ?? null],
      );
      if (rows[0]) {
        // Core V2 S0-C12 items 5, 8, 10: a capture whose amount or currency differs from its payment is audited once, with the fact, in this transaction
        const p = (await q.query<{ amount: string; currency: string; organizationId: string | null }>(
          `SELECT amount, trim(currency) AS currency, "organizationId" FROM payment WHERE id = $1`, [attempt.paymentId])).rows[0];
        if (p && (Number(p.amount) !== status.amount || p.currency !== status.currency)) {
          const reason: CaptureMismatchReason = !ISO_CURRENCY.test(status.currency) ? 'unrecognized_currency' : p.currency !== status.currency ? 'currency_mismatch' : 'amount_mismatch';
          await this.audit.recordCaptureMismatch(q, { factId: rows[0].id, paymentId: attempt.paymentId, attemptId, source, amount: status.amount }, reason, p.organizationId, ctx);
        }
        return rows[0].id;
      }
      const { rows: existing } = await q.query<{ id: string; paymentId: string; attemptId: string; amount: string; currency: string }>(
        `SELECT id, "paymentId", "attemptId", amount, currency FROM provider_transaction_fact WHERE provider = $1 AND "providerTxnId" = $2 AND kind = 'capture'`,
        [attempt.provider, txn],
      );
      const fact = existing[0]!;
      const same = fact.paymentId === attempt.paymentId && fact.attemptId === attemptId && Number(fact.amount) === status.amount && fact.currency === status.currency;
      if (!same) {
        const { rows: recorded } = await q.query<{ id: string }>(
          `INSERT INTO provider_transaction_fact_conflict ("factId", "paymentId", "attemptId", provider, amount, currency, source, "webhookEventId")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT ON CONSTRAINT provider_transaction_fact_conflict_once DO NOTHING RETURNING id`,
          [fact.id, attempt.paymentId, attemptId, attempt.provider, status.amount, status.currency, source, webhookEventId],
        );
        if (recorded[0]) {
          const { rows: payment } = await q.query<{ organizationId: string | null }>(`SELECT "organizationId" FROM payment WHERE id = $1`, [attempt.paymentId]);
          await this.audit.recordFactConflict(q, { id: recorded[0].id, factId: fact.id, paymentId: attempt.paymentId, attemptId, source, amount: status.amount },
            payment[0]?.organizationId ?? null, ctx);
        }
        this.logger.warn(`provider_fact_conflict fact=${fact.id} attempt=${attemptId} provider=${attempt.provider} — a contradicting observation of the same provider transaction; kept for reconciliation, the fact is unchanged`);
      }
      return fact.id;
    });
  }

  /**
   * After an attempt fails: the payment fails if the attempt limit is reached or the provider says the payment itself is unrecoverable;
   * otherwise it returns to `created` so the payer can retry (SDD section 5.1). Core V2 S4c (F-1 to F-3): never `failed` while an attempt
   * may still settle it (an inferred failure keeps it `created` and uncertain); a `closing` payment ends as its reason says once nothing is
   * uncertain; a `created` payment whose inferred failure is now confirmed fails only then, if the limit was reached or the code is fatal.
   */
  private async settlePaymentAfterFailure(q: Queryable, paymentId: string, attemptNumber: number, failureCode: string | null, provider: PaymentProvider, ctx: EventContext): Promise<void> {
    const { rows } = await q.query<PaymentRow>('SELECT status FROM payment WHERE id = $1 FOR UPDATE', [paymentId]);
    const current = rows[0]?.status;
    if (current === 'closing') {
      await completeClosingIfResolved(q, { outbox: this.outbox, audit: this.audit }, paymentId, ctx);
      return;
    }
    if (current !== 'pending' && current !== 'created') return; // already moved on by another path
    const uncertain = await isPaymentUncertain(q, paymentId);
    const paymentFatal = failureCode !== null && provider.capabilities.paymentFatalCodes.includes(failureCode);
    const limitReached = attemptNumber >= this.config.maxAttempts;
    const nextStatus = !uncertain && (paymentFatal || limitReached) ? 'failed' : 'created';
    if (nextStatus === current) return;
    const { rows: updated } = await q.query<PaymentRow>(
      `UPDATE payment SET status = $2, "closedAt" = CASE WHEN $2 = 'failed' THEN now() ELSE "closedAt" END WHERE id = $1 RETURNING *`,
      [paymentId, nextStatus],
    );
    if (nextStatus === 'failed') {
      await this.outbox.enqueue(q, paymentEvent('payment.failed', updated[0], ctx, { failureCode }));
      await this.audit.record(q, 'payment.failed', updated[0], ctx); // Stage 18.7.1 (G1); the provider failure code stays out of central audit
      // Core V2 S0-C12 item 6: the late success of every qualifying capture fact, in this same transaction (the payment is locked)
      await recordQualifyingLateSuccesses(q, { outbox: this.outbox, audit: this.audit }, updated[0]!, ctx);
    }
  }
}

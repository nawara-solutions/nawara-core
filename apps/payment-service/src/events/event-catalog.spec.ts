import { describe, expect, it } from 'vitest';
import type { PaymentRow } from '../payments/payment.types.js';
import { PRODUCED_EVENTS, renderEventContract, type EventField, type PaymentEventName } from './event-catalog.js';
import { jobContext, paymentEvent, disputeLostEvent, disputeOpenedEvent, lateSuccessEvent, refundCaseCompletedEvent, relianceInvalidatedEvent, requestContext, webhookContext } from './payment-events.js';

/** What a payload value must look like for its catalog field (V2 A3M.2). Returns the problems, empty when it conforms. */
function conformance(payload: Record<string, unknown>, declared: Readonly<Record<string, EventField>>): string[] {
  const problems: string[] = [];
  for (const k of Object.keys(payload)) if (!(k in declared)) problems.push(`${k}: not in the catalog`);
  for (const [k, f] of Object.entries(declared)) {
    if (!(k in payload) || payload[k] === undefined) {
      if (!f.optional) problems.push(`${k}: missing`);
      continue;
    }
    const v = payload[k];
    if (v === null) {
      if (!f.nullable) problems.push(`${k}: null but not nullable`);
      continue;
    }
    const ok = {
      id: () => typeof v === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(v),
      uuid: () => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
      string: () => typeof v === 'string',
      datetime: () => typeof v === 'string' && !Number.isNaN(Date.parse(v)) && v.endsWith('Z'),
      integer: () => Number.isSafeInteger(v),
      boolean: () => typeof v === 'boolean',
      object: () => typeof v === 'object' && !Array.isArray(v),
      array: () => Array.isArray(v),
      enum: () => typeof v === 'string' && (f.values ?? []).includes(v),
    }[f.type]();
    if (!ok) problems.push(`${k}: not a ${f.type}`);
  }
  return problems;
}

const row: PaymentRow = {
  id: '11111111-1111-4111-8111-111111111111',
  producer: 'billing-service',
  paymentRequestId: '22222222-2222-4222-8222-222222222222',
  sourceType: 'invoice',
  sourceId: 'inv-1',
  payerType: 'user',
  payerId: 'user-1',
  sellerType: 'organization',
  sellerId: '33333333-3333-4333-8333-333333333333',
  organizationId: null,
  amount: '1500',
  currency: 'TND',
  description: null,
  reference: null,
  expiresAt: new Date('2026-01-02T00:00:00Z'),
  status: 'succeeded',
  statusReason: null,
  settledMethod: 'gateway',
  succeededAttemptId: null,
  revision: 3,
  createdAt: new Date(),
  updatedAt: new Date(),
  closedAt: new Date('2026-01-01T12:00:00Z'),
  purpose: null, // a payment created before S4a: no purpose, beneficiary or mode travels
  beneficiaryUserId: null,
  liveMode: null,
  closingReason: null,
  closingSince: null,
};
/** Core V2 S4a: a payment created since S4a carries its purpose, beneficiary and mode (added optional fields). */
const s4aRow: PaymentRow = { ...row, purpose: 'direct_purchase', beneficiaryUserId: 'user-1', liveMode: false };

describe('payment-service event catalog (V2 A3M.2)', () => {
  it('contracts/events.json is exactly this catalog (regenerate with `vitest -u` after a deliberate contract change)', async () => {
    await expect(renderEventContract()).toMatchFileSnapshot('../../contracts/events.json');
  });

  it('Core V2 S6c: refund.case_completed matches its catalog entry, with a deterministic id per authorization and liveMode false', () => {
    const z = { id: '44444444-4444-4444-8444-444444444444', refundCaseId: '55555555-5555-4555-8555-555555555555', refundAttemptId: '66666666-6666-4666-8666-666666666666',
      paymentId: row.id, approvedAmount: '9000', currency: 'TND', completedAt: new Date('2026-10-29T10:00:00.000Z') };
    for (const ctx of [jobContext('refund_worker'), webhookContext('simulation', 'evt-2')]) {
      for (const base of [{ ...s4aRow, organizationId: '33333333-3333-4333-8333-333333333333' }, { ...s4aRow, purpose: 'non_entitlement' as const }]) {
        const ev = refundCaseCompletedEvent(z, base, ctx);
        expect(ev.name).toBe('refund.case_completed');
        expect(conformance(JSON.parse(JSON.stringify(ev.payload)) as Record<string, unknown>, PRODUCED_EVENTS['refund.case_completed'].payload)).toEqual([]);
        expect(ev.payload).toMatchObject({ refundAuthorizationId: z.id, approvedAmount: 9000, completedAt: '2026-10-29T10:00:00.000Z', liveMode: false });
        expect(ev.id).toBe(refundCaseCompletedEvent(z, base, jobContext('refund_worker')).id); // one id per authorization, whatever the run
      }
    }
  });

  it('Core V2 S6e-D: payment.dispute.opened and payment.dispute.lost match their catalog entries, with a deterministic id per dispute and liveMode false', () => {
    const captureFactId = '14141414-1414-4141-8141-141414141414';
    for (const captureBasis of ['settling_capture', 'late_capture'] as const) {
      const d = { id: '77777777-7777-4777-8777-777777777777', paymentId: row.id, amount: '4000', currency: 'TND', reason: 'fraudulent',
        recordedAt: new Date('2026-10-29T10:00:00.000Z'), closedAt: new Date('2026-10-30T10:00:00.000Z'), captureFactId, captureBasis };
      for (const ctx of [webhookContext('simulation', 'evt-3'), webhookContext('simulation', 'evt-4')]) {
        for (const base of [{ ...s4aRow, organizationId: '33333333-3333-4333-8333-333333333333' }, row]) {
          const opened = disputeOpenedEvent({ ...d, reason: null }, base, ctx);
          expect(conformance(JSON.parse(JSON.stringify(opened.payload)) as Record<string, unknown>, PRODUCED_EVENTS['payment.dispute.opened'].payload)).toEqual([]);
          // Core V2 S0-C9 (CB-2): the disputed capture, always present, additively in version 1
          expect(opened.payload).toMatchObject({ disputeId: d.id, amount: 4000, openedAt: '2026-10-29T10:00:00.000Z', liveMode: false, captureFactId, captureBasis });
          for (const cb of [null, { id: '88888888-8888-4888-8888-888888888888', amount: '4000', currency: 'TND' }]) {
            const lost = disputeLostEvent(d, base, cb, ctx);
            expect(conformance(JSON.parse(JSON.stringify(lost.payload)) as Record<string, unknown>, PRODUCED_EVENTS['payment.dispute.lost'].payload)).toEqual([]);
            expect(lost.payload).toMatchObject({ lostAt: '2026-10-30T10:00:00.000Z', chargeback: cb ? { factId: cb.id, amount: 4000, currency: 'TND' } : null, liveMode: false,
              captureFactId, captureBasis });
            expect(lost.id).toBe(disputeLostEvent(d, base, null, webhookContext('simulation', 'evt-9')).id); // one id per dispute
          }
          expect(opened.id).not.toBe(disputeLostEvent(d, base, null, ctx).id);
          expect(opened.id).toBe(disputeOpenedEvent({ ...d, captureBasis: 'settling_capture' }, base, ctx).id); // the id is the dispute's, never the basis's
        }
      }
    }
  });

  it('Core V2 S6h: payment.late_success.recorded matches its catalog entry, with a deterministic id per late success, liveMode false, and never as payment.succeeded', () => {
    const l = { id: '99999999-9999-4999-8999-999999999999', attemptId: '12121212-1212-4121-8121-121212121212', amount: '9000', currency: 'TND', paymentStatus: 'failed',
      recordedAt: new Date('2026-10-30T10:00:00.000Z') };
    for (const factId of [null, '13131313-1313-4131-8131-131313131313']) {
      for (const base of [{ ...s4aRow, purpose: 'recovery_settlement' as const, organizationId: '33333333-3333-4333-8333-333333333333' }, row]) {
        const ev = lateSuccessEvent({ ...l, factId }, base, webhookContext('simulation', 'evt-5'));
        expect(ev.name).toBe('payment.late_success.recorded');
        expect(conformance(JSON.parse(JSON.stringify(ev.payload)) as Record<string, unknown>, PRODUCED_EVENTS['payment.late_success.recorded'].payload)).toEqual([]);
        expect(ev.payload).toMatchObject({ lateSuccessId: l.id, factId, amount: 9000, paymentStatus: 'failed', recordedAt: '2026-10-30T10:00:00.000Z', liveMode: false });
        expect(ev.id).toBe(lateSuccessEvent({ ...l, factId }, base, jobContext('attempt_resolver')).id); // one id per late success
        expect(ev.id).not.toBe(paymentEvent('payment.succeeded', base, webhookContext('simulation', 'evt-5')).id);
      }
    }
  });

  it('Core V2 R3-F2 M4b P2a: payment.reliance.invalidated matches its catalog entry, with a deterministic id per invalidation, liveMode false, no amount or Company', () => {
    const r = { id: '77777777-7777-4777-8777-777777777777', intentId: '88888888-8888-4888-8888-888888888888', producer: 'billing-service', paymentId: row.id,
      disputeId: '99999999-9999-4999-8999-999999999999', effect: 'direct_chargeback_write_off' };
    for (const statedAt of [null, new Date('2026-12-01T00:00:00.000Z')]) {
      for (const reason of PRODUCED_EVENTS['payment.reliance.invalidated'].payload.reason.values) {
        const i = { id: 'abababab-abab-4bab-8bab-abababababab', reason, detail: 'database', statedAt, observedAt: new Date('2026-12-02T10:00:00.000Z') };
        const ev = relianceInvalidatedEvent(i, r, jobContext('reliance_evaluator'));
        expect(ev.name).toBe('payment.reliance.invalidated');
        expect(conformance(JSON.parse(JSON.stringify(ev.payload)) as Record<string, unknown>, PRODUCED_EVENTS['payment.reliance.invalidated'].payload)).toEqual([]);
        expect(ev.payload).toMatchObject({ invalidationId: i.id, relianceId: r.id, intentId: r.intentId, reason, statedAt: statedAt?.toISOString() ?? null,
          observedAt: '2026-12-02T10:00:00.000Z', liveMode: false });
        expect(Object.keys(ev.payload)).not.toEqual(expect.arrayContaining(['amount']));
        expect(Object.keys(ev.payload).some((k) => /amount|currency|company|organization|certificate|fingerprint/i.test(k))).toBe(false);
        expect(ev.id).toBe(relianceInvalidatedEvent(i, r, jobContext('reliance_evaluator')).id); // one id per invalidation, whatever the run
        expect(ev.id).not.toBe(relianceInvalidatedEvent({ ...i, id: 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd' }, r, jobContext('reliance_evaluator')).id);
      }
    }
  });

  it('every event the builder produces matches its catalog entry, with the extras each call site passes', () => {
    // The extras exactly as the call sites pass them: attempt.service (succeeded, failed), expiry-sweeper (expired).
    const extras: Record<Exclude<PaymentEventName, 'refund.case_completed' | 'payment.dispute.opened' | 'payment.dispute.lost' | 'payment.late_success.recorded' | 'payment.reliance.invalidated'>, Array<Record<string, unknown>>> = {
      'payment.created': [{}],
      'payment.succeeded': [{ settledMethod: 'gateway', succeededAt: row.closedAt?.toISOString() }, { settledMethod: 'gateway', succeededAt: undefined }],
      'payment.failed': [{ failureCode: 'card_declined' }, { failureCode: null }],
      'payment.cancelled': [{}],
      'payment.expired': [{ expiresAt: row.expiresAt?.toISOString() }],
    };
    const contexts = [requestContext({ type: 'user', id: 'u-1' }), jobContext('expiry_sweep'), webhookContext('test', 'evt-1')];
    for (const name of Object.keys(extras) as Array<keyof typeof extras>) {
      for (const extra of extras[name]) {
        for (const ctx of contexts) {
          for (const base of [row, s4aRow]) {
            const ev = paymentEvent(name, { ...base, organizationId: ctx === contexts[0] ? '33333333-3333-4333-8333-333333333333' : null }, ctx, extra);
            expect(ev.name).toBe(name);
            expect(conformance(JSON.parse(JSON.stringify(ev.payload)) as Record<string, unknown>, PRODUCED_EVENTS[name].payload), name).toEqual([]);
          }
        }
      }
    }
  });

  it('the conformance check itself refuses a missing field, an undeclared field and a wrong type', () => {
    const ev = paymentEvent('payment.cancelled', row, requestContext({ type: 'user', id: 'u-1' }));
    const payload = JSON.parse(JSON.stringify(ev.payload)) as Record<string, unknown>;
    const fields = PRODUCED_EVENTS['payment.cancelled'].payload;
    expect(conformance({ ...payload, paymentId: undefined }, fields)).toEqual(['paymentId: missing']);
    expect(conformance({ ...payload, extra: 1 }, fields)).toEqual(['extra: not in the catalog']);
    expect(conformance({ ...payload, amount: '1500' }, fields)).toEqual(['amount: not a integer']);
  });

  it('every event is version 1 and the outbox writes it as such (no version passed: the outbox default)', () => {
    for (const e of Object.values(PRODUCED_EVENTS)) expect(e.version).toBe(1);
    expect(paymentEvent('payment.created', row, requestContext({ type: 'user', id: 'u-1' })).version).toBeUndefined();
  });
});

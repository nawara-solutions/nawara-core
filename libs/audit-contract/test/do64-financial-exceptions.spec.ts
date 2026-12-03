import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AUDIT_CATALOG, AuditContractError, emittedVersion, type AuditAction } from '../src/index.js';
import { validateAuditEvent } from '../src/consumer.js';
import { sampleAuditPayload } from '../src/testing.js';

/**
 * Core V2 DO-64 (the Owner's Financial Audit Completeness GO, 2026-12-03; design DO-64-59-61-audit-design.md, package 1): the four financial
 * exception actions. Catalog only: no producer emits them yet (packages 2 and 3), so nothing else changes. Their code vocabularies are the
 * database's own: the CHECK constraints they mirror are read here, so the two can never drift apart silently.
 */
const ROOT = join(import.meta.dirname, '../../..');
const sqlValues = (file: string, constraint: string): string[] => {
  const text = readFileSync(join(ROOT, file), 'utf8');
  const at = text.lastIndexOf(constraint);
  const body = text.slice(at, text.indexOf(')', text.indexOf('IN (', at)));
  return [...body.slice(body.indexOf('IN (') + 4).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!).sort();
};
const COMPANY = '11111111-1111-4111-8111-111111111111';
const entry = (a: string) => AUDIT_CATALOG.get(a as AuditAction)!;
const EVENT_ID = '6f6f6f6f-0000-4000-8000-000000000064';
// the consumer's envelope, exactly as contract-v2.spec.ts builds it (relay-shaped: id, name, payload, headers)
const envelope = (a: string, payload: Record<string, unknown>) => ({
  id: EVENT_ID, name: `audit.${a}`, payload,
  headers: { eventId: EVENT_ID, occurredAt: '2026-12-03T10:00:00.000Z', source: entry(a).producer, version: emittedVersion(a), correlationId: 'corr-0064-abcd' },
});
const code = (f: () => unknown): string => {
  try { f(); } catch (e) { return e instanceof AuditContractError ? e.code : `unexpected ${String(e)}`; }
  return 'accepted';
};

describe('Core V2 DO-64: the four financial exception actions', () => {
  it('exist with exactly their owning producer and category', () => {
    expect(['refund_attempt.discrepancy_recorded', 'refund_allocation.excess_recorded', 'provider_observation.quarantined', 'recovery_review.recorded']
      .map((a) => [a, entry(a)?.producer, entry(a)?.category])).toEqual([
      ['refund_attempt.discrepancy_recorded', 'payment-service', 'commercial'],
      ['refund_allocation.excess_recorded', 'payment-service', 'commercial'],
      ['provider_observation.quarantined', 'payment-service', 'security'],
      ['recovery_review.recorded', 'billing-service', 'commercial'],
    ]);
  });

  it('A1, A2: the receipt-bound Company is REQUIRED (version 2); a missing Company or any Platform is refused', () => {
    for (const a of ['refund_attempt.discrepancy_recorded', 'refund_allocation.excess_recorded']) {
      expect(entry(a).scope, a).toEqual({ company: 'required' });
      expect(emittedVersion(a), a).toBe(2);
      const base = sampleAuditPayload(a as AuditAction, 'complete') as unknown as Record<string, unknown>;
      const { companyId: _c, platformId: _p, ...unscoped } = base;
      expect(code(() => validateAuditEvent(envelope(a, { ...unscoped, companyId: COMPANY }))), a).toBe('accepted');
      expect(code(() => validateAuditEvent(envelope(a, unscoped))), a).toBe('invalid_scope');
      expect(code(() => validateAuditEvent(envelope(a, { ...unscoped, companyId: COMPANY, platformId: '33333333-3333-4333-8333-333333333333' }))), a).toBe('invalid_scope');
    }
  });

  it('A3, A4: no scope at all (no owner is proven), version 1; an asserted Company is refused', () => {
    for (const a of ['provider_observation.quarantined', 'recovery_review.recorded']) {
      expect(entry(a).scope, a).toBeUndefined();
      expect(emittedVersion(a), a).toBe(1);
    }
    expect(entry('provider_observation.quarantined').organization).toBe('none');
    expect(entry('recovery_review.recorded').organization).toBe('required');
    for (const a of ['provider_observation.quarantined', 'recovery_review.recorded']) {
      const p = JSON.parse(JSON.stringify(sampleAuditPayload(a as AuditAction, 'complete'))) as Record<string, unknown>;
      expect(code(() => validateAuditEvent(envelope(a, p))), a).toBe('accepted');
      expect(code(() => validateAuditEvent({ ...envelope(a, { ...p, companyId: COMPANY }), headers: { ...envelope(a, p).headers, version: 2 } })), a).toBe('invalid_scope');
    }
  });

  it('A3 carries the defect shapes only: never the stored evidence, the provider reference, the provider event id or the digest', () => {
    expect(Object.keys(entry('provider_observation.quarantined').changes).sort()).toEqual(['amount_shape', 'classification', 'currency_shape', 'payment_id', 'source']);
  });

  it('A2 carries integers and identifiers only: no currency (the provider\'s own text) and a strictly positive excess', () => {
    const c = entry('refund_allocation.excess_recorded').changes;
    expect(Object.keys(c).sort()).toEqual(['excess', 'intended', 'payment_id', 'refund_attempt_id']);
    expect(c.excess).toMatchObject({ type: 'integer', min: 1 });
    expect(c.intended).toMatchObject({ type: 'integer', min: 0 });
  });

  it('A1 and A2 never carry an amount or a currency; A1 names the state it left', () => {
    expect(Object.keys(entry('refund_attempt.discrepancy_recorded').changes).sort()).toEqual(['fact_id', 'from_status', 'payment_id', 'refund_case_id']);
    expect(entry('refund_attempt.discrepancy_recorded').changes.from_status).toMatchObject({ values: ['dispatching', 'submitted', 'unknown', 'failed'] });
  });

  it('the code vocabularies are exactly the database CHECK constraints they mirror', () => {
    const values = (a: string, k: string) => [...(entry(a).changes[k] as { values: readonly string[] }).values].sort();
    expect(values('recovery_review.recorded', 'reason')).toEqual(sqlValues('apps/billing-service/db/migrations/0049_s0c10_chargeback_loss_cap.sql', 'recovery_review_reason'));
    const q = 'apps/payment-service/db/migrations/0027_provider_observation_quarantine.sql';
    expect(values('provider_observation.quarantined', 'currency_shape')).toEqual(sqlValues(q, 'provider_observation_quarantine_currency_shape'));
    expect(values('provider_observation.quarantined', 'amount_shape')).toEqual(sqlValues(q, 'provider_observation_quarantine_amount_shape'));
    expect(values('provider_observation.quarantined', 'source')).toEqual(sqlValues(q, 'provider_observation_quarantine_source'));
  });
});

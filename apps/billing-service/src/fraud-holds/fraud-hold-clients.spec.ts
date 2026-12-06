import { afterEach, describe, expect, it, vi } from 'vitest';
import { provenCompany } from '../reconciliation/recovery-suspension.service.js';
import { HttpFraudHoldReceipts, type FraudHoldBinding } from './fraud-hold-clients.js';

const COMPANY = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const RECEIPT = '33333333-3333-4333-8333-333333333333';
const OWNER = '44444444-4444-4444-8444-444444444444';
const REF = '55555555-5555-4555-8555-555555555555';
const binding = { operation: 'recovery_restriction_suspend', audience: 'billing-service', companyId: COMPANY, suspensionId: REF, obligationId: RECEIPT,
  organizationId: OWNER, disputeId: OTHER, refundCaseId: RECEIPT, reasonCode: 'refund_chargeback_overlap' } as FraudHoldBinding;
const answer = (status: number, body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })));
const client = () => new HttpFraudHoldReceipts({ baseUrl: 'http://auth.invalid', serviceToken: 'token', timeoutMs: 1000 });
const consumed = (companyId: unknown) => ({ receiptId: RECEIPT, consumeRef: REF, consumedAt: '2026-12-06T10:00:00.000Z', approvedBy: { userId: OWNER }, companyId });

/**
 * Core V2 DO-64 package 3 (the Owner's Option A, 2026-12-06): the Company a recovery restriction suspension or revocation may assert is the one
 * Auth's consumption answered, and only when it is the bound Company. Fetch is stubbed: no network.
 */
describe('Auth receipt consumption: the Company Auth answered (DO-64 package 3)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a consumption carries the Company Auth answered, which provenCompany accepts', async () => {
    answer(200, consumed(COMPANY));
    const out = await client().consume({ secret: 'x'.repeat(43), binding, consumeRef: REF });
    expect(out).toEqual({ kind: 'consumed', consumption: { receiptId: RECEIPT, approvedByUserId: OWNER, companyId: COMPANY } });
    if (out.kind !== 'consumed') throw new Error('expected a consumption');
    expect(provenCompany(binding, out.consumption)).toBe(COMPANY);
  });

  it('an answer naming another Company, or none, is no consumption at all (unresolved), whether consumed or looked up', async () => {
    for (const company of [OTHER, undefined, null, 42]) {
      answer(200, consumed(company));
      expect(await client().consume({ secret: 'x'.repeat(43), binding, consumeRef: REF }), String(company)).toEqual({ kind: 'unresolved', reason: 'malformed_consumption' });
      answer(200, consumed(company));
      await expect(client().lookup({ binding, consumeRef: REF }), String(company)).rejects.toThrow();
    }
  });

  it('provenCompany refuses a consumption without a Company, with another one, or with a malformed one (503, nothing proven)', () => {
    for (const companyId of [undefined, '', OTHER, 'not-a-uuid']) {
      let status = 0;
      try {
        provenCompany(binding, { receiptId: RECEIPT, approvedByUserId: OWNER, ...(companyId === undefined ? {} : { companyId }) });
      } catch (e) {
        status = (e as { getStatus(): number }).getStatus();
      }
      expect(status, String(companyId)).toBe(503);
    }
  });
});

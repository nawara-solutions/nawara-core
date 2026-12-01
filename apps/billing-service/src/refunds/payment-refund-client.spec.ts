import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpPaymentRefundClient, parseFailedAttemptFinality, parseStatedCertificate } from './payment-refund-client.js';

const PAYMENT = '11111111-1111-4111-8111-111111111111';
const ATTEMPT = '33333333-3333-4333-8333-333333333333';
const FACT = '44444444-4444-4444-8444-444444444444';

/**
 * Core V2 S0-C11 item 7c (BIL-32 J, L): Billing's reading of Payment's PAY-16 settling capture
 * (`GET /payment/payments/:paymentId/settling-capture`). Only a well-formed 200 about THIS payment is a capture; `404 settling_capture_not_found`
 * is "none" (Billing never infers one); 409 `settling_capture_ambiguous` is ambiguous; anything else (the collapsed `404 not_found` (C-2),
 * unavailable, unauthorized, timeout, malformed, another payment) is `unknown`, which the application turns into the fail-closed 503.
 */
describe('HttpPaymentRefundClient.settlingCapture (Core V2 S0-C11 7c, PAY-16)', () => {
  let server: Server;
  let url = '';
  const answers = new Map<string, { status: number; body?: unknown; hangMs?: number }>();
  let seen: { auth?: string; method?: string } = {};
  beforeAll(async () => {
    server = createServer((req, res) => {
      seen = { auth: req.headers.authorization, method: req.method };
      const a = answers.get(req.url ?? '') ?? { status: 500, body: { code: 'unexpected_path' } };
      setTimeout(() => {
        res.writeHead(a.status, { 'content-type': 'application/json' });
        res.end(a.body === undefined ? 'not json' : JSON.stringify(a.body));
      }, a.hangMs ?? 0);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  const path = `/payment/payments/${PAYMENT}/settling-capture`;
  const read = (body: unknown, status = 200, hangMs = 0) => {
    answers.set(path, { status, body, hangMs });
    return new HttpPaymentRefundClient({ baseUrl: url, serviceToken: 'billing-token', timeoutMs: 200 }).settlingCapture(PAYMENT);
  };
  const good = { paymentId: PAYMENT, attemptId: ATTEMPT, factId: FACT, amount: 5300, currency: 'TND', conflicted: false };

  it('a well-formed answer about this payment is its capture, read with Billing\'s own service token', async () => {
    expect(await read(good)).toEqual({ kind: 'capture', capture: good });
    expect(seen).toEqual({ auth: 'Bearer billing-token', method: 'GET' });
    expect(await read({ ...good, conflicted: true })).toEqual({ kind: 'capture', capture: { ...good, conflicted: true } });
  });

  it('404 settling_capture_not_found is none; 409 settling_capture_ambiguous is ambiguous', async () => {
    expect(await read({ code: 'settling_capture_not_found', message: 'This payment has no verified settling capture.' }, 404))
      .toEqual({ kind: 'none', reason: 'settling_capture_not_found' });
    expect(await read({ code: 'settling_capture_ambiguous' }, 409)).toEqual({ kind: 'ambiguous' });
  });

  it('BIL-32 L (C-2): the collapsed 404 not_found (no payment.read, a payment not held as Billing\'s, a malformed id) is unknown, never none', async () => {
    const collapsed = await read({ code: 'not_found', message: 'Not found.' }, 404);
    expect(collapsed).toMatchObject({ kind: 'unknown' });
    expect(collapsed.kind, 'an authorization-shaped answer never reads as absent evidence').not.toBe('none');
  });

  it('everything else is unknown, never a capture or none: unavailable, a timeout, unauthorized, a malformed or another payment\'s answer', async () => {
    const cases: Array<[unknown, number, number?]> = [
      [{ code: 'x' }, 503], [{ code: 'unauthorized' }, 401], [{ code: 'not_found' }, 404], [{ code: 'operation_not_permitted' }, 403], [{ code: 'other' }, 404], [{ code: 'other_conflict' }, 409], [undefined, 200],
      [{ ...good, paymentId: '22222222-2222-4222-8222-222222222222' }, 200], [{ ...good, factId: 'not-a-uuid' }, 200], [{ ...good, attemptId: undefined }, 200],
      [{ ...good, amount: 0 }, 200], [{ ...good, amount: 53.5 }, 200], [{ ...good, amount: '5300' }, 200], [{ ...good, currency: 'tnd' }, 200],
      [{ ...good, conflicted: 'false' }, 200], [{ ...good, conflicted: undefined }, 200], [good, 200, 400],
    ];
    for (const [body, status, hang] of cases) expect(await read(body, status, hang), JSON.stringify([body, status, hang])).toMatchObject({ kind: 'unknown' });
  });
});

/**
 * Core V2 S0-C11 BIL-32 M: the production client's R6H-5 capture read (`GET /payment/payments/:paymentId/captures/:factId`) states WHICH 404
 * Payment answered, with Payment's exact bodies. Only L-4 input (b) acts on the reason; every other consumer reads `kind` alone, unchanged.
 */
describe('HttpPaymentRefundClient.capture (Core V2 S0-C11 BIL-32 M, R6H-5)', () => {
  let server: Server;
  let url = '';
  let answer: { status: number; body?: unknown } = { status: 500 };
  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(answer.body === undefined ? 'not json' : JSON.stringify(answer.body));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  const read = (status: number, body?: unknown) => {
    answer = { status, body };
    return new HttpPaymentRefundClient({ baseUrl: url, serviceToken: 'billing-token', timeoutMs: 200 }).capture(PAYMENT, FACT);
  };
  const capture = { factId: FACT, paymentId: PAYMENT, provider: 'simulation', amount: 5300, currency: 'TND', paymentStatus: 'failed', basis: 'late_capture',
    conflicted: false, refund: 'none', refundableOnItsOwn: true, attemptCaptures: 1, observedAt: '2026-11-03T10:00:00.000Z' };

  it('404 capture_not_found and the collapsed 404 not_found are both not_found, each with its own reason; any other 404 is unrecognized', async () => {
    expect(await read(404, { message: 'No verified capture of this payment has this identifier.', code: 'capture_not_found' }))
      .toEqual({ kind: 'not_found', reason: 'capture_not_found' });
    expect(await read(404, { message: 'Not found.', code: 'not_found' })).toEqual({ kind: 'not_found', reason: 'collapsed' });
    expect(await read(404, { statusCode: 404, message: 'Cannot GET /x', error: 'Not Found' })).toEqual({ kind: 'not_found', reason: 'unrecognized' });
    expect(await read(404)).toEqual({ kind: 'not_found', reason: 'unrecognized' });
  });

  it('a well-formed capture is a capture; 403, 401, 400, 5xx, a malformed or another fact\'s answer prove nothing (unknown), unchanged', async () => {
    expect(await read(200, capture)).toMatchObject({ kind: 'capture', capture: { factId: FACT, paymentId: PAYMENT, amount: 5300, conflicted: false } });
    for (const [status, body] of [[403, { message: 'You may not perform this operation.', code: 'operation_not_permitted' }], [401, { code: 'unauthorized' }],
      [400, { code: 'bad_request' }], [503, { code: 'x' }], [200, { ...capture, factId: ATTEMPT }], [200, { ...capture, amount: '5300' }], [200, undefined]] as const) {
      expect(await read(status, body), JSON.stringify([status, body])).toMatchObject({ kind: 'unknown' });
    }
  });

  it('S0-C12 item 14: attemptCaptures reaches the consumer; a missing, malformed or inconsistent count proves nothing (fails closed)', async () => {
    expect(await read(200, { ...capture, attemptCaptures: 2 })).toMatchObject({ kind: 'capture', capture: { attemptCaptures: 2 } });
    expect(await read(200, { ...capture, basis: 'settling_capture', attemptCaptures: 1 })).toMatchObject({ kind: 'capture' });
    expect(await read(200, { ...capture, basis: 'duplicate_capture', attemptCaptures: 2 })).toMatchObject({ kind: 'capture' });
    expect(await read(200, { ...capture, basis: 'associated_capture', attemptCaptures: 0 })).toMatchObject({ kind: 'capture' });
    const { attemptCaptures: _omitted, ...withoutCount } = capture;
    for (const body of [withoutCount, { ...capture, attemptCaptures: '1' }, { ...capture, attemptCaptures: 1.5 }, { ...capture, attemptCaptures: -1 }, { ...capture, attemptCaptures: null },
      { ...capture, attemptCaptures: 0 }, { ...capture, basis: 'settling_capture', attemptCaptures: 2 }, { ...capture, basis: 'duplicate_capture', attemptCaptures: 1 },
      { ...capture, basis: 'associated_capture', attemptCaptures: 1 }]) {
      expect(await read(200, body), JSON.stringify(body)).toEqual({ kind: 'unknown', reason: 'inconsistent_capture_count' });
    }
  });

  it('S0-C12 item 17: a well-formed read of this fact in a 1 to 16 character non-ISO currency is known ineligible, carrying no value; other shapes and another fact prove nothing', async () => {
    for (const currency of ['XY1', 'A', 'ABCDEFGHIJKLMNOP', 'tnd', 'ÉÉÉÉ']) expect(await read(200, { ...capture, currency }), currency).toEqual({ kind: 'ineligible_currency' });
    for (const currency of ['', 'ABCDEFGHIJKLMNOPQ']) expect(await read(200, { ...capture, currency }), currency).toEqual({ kind: 'unknown', reason: 'malformed_capture' });
    expect(await read(200, { ...capture, currency: 5300 })).toEqual({ kind: 'unknown', reason: 'malformed_capture' });
    expect(await read(200, { ...capture, currency: 'XY1', factId: ATTEMPT })).toMatchObject({ kind: 'unknown' });
    expect(await read(200, { ...capture, currency: 'XY1', attemptCaptures: 0 })).toEqual({ kind: 'unknown', reason: 'inconsistent_capture_count' });
    expect(await read(503, { ...capture, currency: 'XY1' })).toMatchObject({ kind: 'unknown' });
  });
});

/**
 * Core V2 S0-C14 item 6: PAY-08's refund evidence reaches Billing. Each authorization's verified allocations and the producer's unallocated refund
 * facts are parsed; a malformed allocation or fact refuses the whole answer (it proves nothing); an answer without `unallocatedFacts` is `null`,
 * which the evidence judgement treats as unproven (fail closed).
 */
describe('HttpPaymentRefundClient.refunds: refund evidence (Core V2 S0-C14 item 6, PAY-08)', () => {
  let server: Server;
  let url = '';
  let answer: { status: number; body: unknown } = { status: 200, body: {} };
  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  const read = (body: unknown, status = 200) => {
    answer = { status, body };
    return new HttpPaymentRefundClient({ baseUrl: url, serviceToken: 'billing-token', timeoutMs: 500 }).refunds(PAYMENT);
  };
  const AUTH = '55555555-5555-4555-8555-555555555555';
  const CASE = '66666666-6666-4666-8666-666666666666';
  const authorization = (over: Record<string, unknown> = {}) => ({ refundAuthorizationId: AUTH, refundAttemptId: ATTEMPT, refundCaseId: CASE, approvedAmount: 5300, currency: 'TND',
    completedAt: null, ...over });

  it('parses allocations and unallocated facts; the producer view without the field is null (unproven), an older Payment\'s authorization without allocations has none', async () => {
    const r = await read({ attempts: [], refusals: [], authorizations: [authorization({ allocations: [{ factId: FACT, amount: 5300, currency: 'TND', intended: 5300, excess: 0 }] })],
      unallocatedFacts: [{ factId: FACT, refundAttemptId: ATTEMPT, amount: 100, currency: 'TND', state: 'blocked', blockedReason: 'x' },
        { factId: FACT, refundAttemptId: null, amount: 100, currency: 'TND', state: 'pending', blockedReason: null }] });
    expect(r!.authorizations[0]!.allocations).toEqual([{ factId: FACT, amount: 5300, currency: 'TND' }]);
    // Core V2 DO-73: the block reason is kept as Payment states it (a bounded code), or null while pending
    expect(r!.unallocatedFacts).toEqual([{ factId: FACT, refundAttemptId: ATTEMPT, amount: 100, currency: 'TND', state: 'blocked', blockedReason: 'x' },
      { factId: FACT, refundAttemptId: null, amount: 100, currency: 'TND', state: 'pending', blockedReason: null }]);
    // an answer without the reason, or with one that is not a bounded code, carries none (DO-73 then opens nothing)
    const unreasoned = await read({ attempts: [], refusals: [], authorizations: [], unallocatedFacts: [{ factId: FACT, refundAttemptId: ATTEMPT, amount: 100, currency: 'EUR', state: 'blocked' },
      { factId: FACT, refundAttemptId: ATTEMPT, amount: 100, currency: 'EUR', state: 'blocked', blockedReason: 'Not A Code!' }] });
    expect(unreasoned!.unallocatedFacts).toEqual([{ factId: FACT, refundAttemptId: ATTEMPT, amount: 100, currency: 'EUR', state: 'blocked' },
      { factId: FACT, refundAttemptId: ATTEMPT, amount: 100, currency: 'EUR', state: 'blocked' }]);
    const older = await read({ attempts: [], refusals: [], authorizations: [authorization()] });
    expect(older!.unallocatedFacts).toBeNull();
    expect(older!.authorizations[0]!.allocations).toEqual([]);
  });

  it('a malformed allocation or unallocated fact refuses the whole answer; 404 is null; anything else throws', async () => {
    await expect(read({ attempts: [], refusals: [], authorizations: [authorization({ allocations: [{ factId: 'x', amount: 1, currency: 'TND' }] })], unallocatedFacts: [] })).rejects.toThrow(/malformed allocation/);
    await expect(read({ attempts: [], refusals: [], authorizations: [authorization({ allocations: 'none' })], unallocatedFacts: [] })).rejects.toThrow(/malformed allocations/);
    await expect(read({ attempts: [], refusals: [], authorizations: [], unallocatedFacts: [{ factId: FACT, refundAttemptId: ATTEMPT, amount: 1, currency: 'TND', state: 'done' }] })).rejects.toThrow(/malformed unallocated fact/);
    await expect(read({ attempts: [], refusals: [], authorizations: [], unallocatedFacts: {} })).rejects.toThrow(/malformed unallocated facts/);
    expect(await read({ code: 'not_found' }, 404)).toBeNull();
    await expect(read({}, 503)).rejects.toThrow();
  });

  // Core V2 DO-74 (observer side): the producer's own observations; parsed on their own so a bad field never changes S0-C14's reading of the rest
  const C1 = '77777777-7777-4777-8777-777777777771';
  const C2 = '77777777-7777-4777-8777-777777777772';
  const ATTEMPT2 = '33333333-3333-4333-8333-333333333334';
  it('DO-74: observationConflicts is parsed per attempt with its own observation ids and count; absent is null (proves nothing)', async () => {
    const r = await read({ attempts: [], refusals: [], authorizations: [], unallocatedFacts: [],
      observationConflicts: [{ refundAttemptId: ATTEMPT, conflictIds: [C1, C2], observations: 2, firstObservedAt: '2026-11-10T10:00:00.000Z' },
        { refundAttemptId: ATTEMPT2, conflictIds: [C1], observations: 1, firstObservedAt: null, factId: FACT, amount: 100 }] });
    // only the attempt, its ids and their count are kept: anything else Payment might add is never read
    expect(r!.observationConflicts).toEqual([{ refundAttemptId: ATTEMPT, conflictIds: [C1, C2], observations: 2 }, { refundAttemptId: ATTEMPT2, conflictIds: [C1], observations: 1 }]);
    expect((await read({ attempts: [], refusals: [], authorizations: [], unallocatedFacts: [] }))!.observationConflicts).toBeNull();
    expect((await read({ attempts: [], refusals: [], authorizations: [], unallocatedFacts: [], observationConflicts: [] }))!.observationConflicts).toEqual([]);
  });

  it('DO-74: a malformed observationConflicts is \'malformed\' and never throws: the rest of the answer (S0-C14 evidence) is kept unchanged', async () => {
    const base = { attempts: [], refusals: [], authorizations: [authorization({ allocations: [{ factId: FACT, amount: 5300, currency: 'TND' }] })],
      unallocatedFacts: [{ factId: FACT, refundAttemptId: ATTEMPT, amount: 100, currency: 'TND', state: 'pending', blockedReason: null }] };
    for (const bad of [{}, 'x', [null], [{ refundAttemptId: 'x', conflictIds: [C1], observations: 1 }], [{ refundAttemptId: ATTEMPT, conflictIds: [], observations: 0 }],
      [{ refundAttemptId: ATTEMPT, conflictIds: ['NOT-A-UUID'], observations: 1 }], [{ refundAttemptId: ATTEMPT, conflictIds: [C1, C1], observations: 2 }],
      [{ refundAttemptId: ATTEMPT, conflictIds: [C1, C2], observations: 3 }], [{ refundAttemptId: ATTEMPT, conflictIds: C1, observations: 1 }],
      [{ refundAttemptId: ATTEMPT, conflictIds: [C1], observations: 1 }, { refundAttemptId: ATTEMPT, conflictIds: [C2], observations: 1 }]]) {
      const r = await read({ ...base, observationConflicts: bad });
      expect(r!.observationConflicts, JSON.stringify(bad)).toBe('malformed');
      expect(r!.authorizations[0]!.allocations).toEqual([{ factId: FACT, amount: 5300, currency: 'TND' }]);
      expect(r!.unallocatedFacts).toEqual([{ factId: FACT, refundAttemptId: ATTEMPT, amount: 100, currency: 'TND', state: 'pending', blockedReason: null }]);
    }
  });

  // Core V2 R3 (PAY-08 I): per failed attempt, one state; parsed on its own; anything else Payment might add is never read
  it('R3: failedAttemptEvidence keeps only the attempt and one of four states; absent is null', async () => {
    const r = await read({ attempts: [], refusals: [], authorizations: [], unallocatedFacts: [],
      failedAttemptEvidence: [{ refundAttemptId: ATTEMPT, state: 'unmatched_fact', factId: FACT, amount: 100, providerTransactionId: 'simr_x' }, { refundAttemptId: ATTEMPT2, state: 'none' }] });
    expect(r!.failedAttemptEvidence).toEqual([{ refundAttemptId: ATTEMPT, state: 'unmatched_fact' }, { refundAttemptId: ATTEMPT2, state: 'none' }]);
    expect((await read({ attempts: [], refusals: [], authorizations: [], unallocatedFacts: [] }))!.failedAttemptEvidence).toBeNull();
  });

  // Core V2 R3-F2 (Payment 0042): THIS Billing (older than the contract) reading a NEWER Payment: the additive fields are never read and break nothing
  it('R3-F2 compatibility: finality, finalityBasis and refusalDetail from a newer Payment are ignored; the parsed answer is exactly as before', async () => {
    const newer = await read({ attempts: [], authorizations: [], unallocatedFacts: [],
      refusals: [{ refundAttemptId: ATTEMPT2, refundCaseId: CASE, code: 'refund_in_progress', refusedAt: '2026-11-28T00:00:00.000Z', refusalDetail: 'prior_may_still_pay' }],
      failedAttemptEvidence: [{ refundAttemptId: ATTEMPT, state: 'none', finality: 'certified_final', finalityBasis: 'certified' }] });
    const older = await read({ attempts: [], authorizations: [], unallocatedFacts: [],
      refusals: [{ refundAttemptId: ATTEMPT2, refundCaseId: CASE, code: 'refund_in_progress', refusedAt: '2026-11-28T00:00:00.000Z' }],
      failedAttemptEvidence: [{ refundAttemptId: ATTEMPT, state: 'none' }] });
    // every DECISION field is the same parsed view: no decision of this Billing can see the new fields. Core V2 R3-F2 M4a: only the separate evidence
    // projection `relianceEvidence` (never read by a decision) carries the finality, so the effect writers can record what an effect relied on
    const { relianceEvidence: newerEvidence, ...newerDecision } = newer!;
    const { relianceEvidence: olderEvidence, ...olderDecision } = older!;
    expect(newerDecision).toEqual(olderDecision);
    expect(newerEvidence).toEqual({ kind: 'answered', entries: [{ refundAttemptId: ATTEMPT, finality: 'certified_final', finalityBasis: 'certified', certificate: 'not_stated' }] });
    expect(olderEvidence).toEqual({ kind: 'answered', entries: [{ refundAttemptId: ATTEMPT, finality: 'unknown', finalityBasis: null, certificate: 'not_stated' }] });
    expect(newer!.refusals).toEqual([{ refundAttemptId: ATTEMPT2, code: 'refund_in_progress' }]);
    expect(newer!.failedAttemptEvidence).toEqual([{ refundAttemptId: ATTEMPT, state: 'none' }]);
    // a refusal with detail is still the same refusal for the relay, and an absent detail is the same too
    const client = new HttpPaymentRefundClient({ baseUrl: url, serviceToken: 'billing-token', timeoutMs: 500 });
    for (const body of [{ statusCode: 409, code: 'refund_in_progress', message: 'm', refusalDetail: 'prior_in_flight' }, { statusCode: 409, code: 'refund_in_progress', message: 'm' }]) {
      answer = { status: 409, body };
      expect(await client.relay(PAYMENT, 'k-r3f2', {} as never)).toEqual({ kind: 'refused', code: 'refund_in_progress' });
    }
  });

  // Core V2 R3-F2 M4b (PAY-08 J): THIS Billing has no reliance caller. Its two PAY-08 reads are unchanged by the field, whatever its value
  it('R3-F2 M4b compatibility: relianceContractVersion (1, an unknown or a malformed value) is ignored by both PAY-08 reads; none means support', async () => {
    const client = new HttpPaymentRefundClient({ baseUrl: url, serviceToken: 'billing-token', timeoutMs: 500 });
    const body = { attempts: [], refusals: [{ refundAttemptId: ATTEMPT2, refundCaseId: CASE, code: 'refund_in_progress' }], authorizations: [authorization()], unallocatedFacts: [],
      observationConflicts: [], failedAttemptEvidence: [{ refundAttemptId: ATTEMPT, state: 'none', finality: 'not_final', finalityBasis: 'no_finality_record', certificate: null }] };
    const older = await read(body); // the field missing: a Payment that does not advertise it
    const olderDisplay = await client.failedAttemptFinality(PAYMENT);
    expect([older!.refusals.length, older!.authorizations.length, older!.failedAttemptEvidence!.length]).toEqual([1, 1, 1]); // the baseline really parsed
    for (const relianceContractVersion of [1, 2, 0, -1, 1.5, '1', null, true, [1], { version: 1 }]) {
      const newer = await read({ ...body, relianceContractVersion });
      expect(newer, JSON.stringify(relianceContractVersion)).toEqual(older);
      expect(Object.keys(newer!).sort()).toEqual(Object.keys(older!).sort());
      expect(await client.failedAttemptFinality(PAYMENT)).toEqual(olderDisplay);
    }
  });

  // Core V2 R3-F2 (Billing Owner display): a SEPARATE, display-only read; `refunds()` above (every decision's input) stays blind to finality
  it('R3-F2 display: failedAttemptFinality reads PAY-08 on its own; only a consistent statement is kept, anything else is unknown; refunds() is unchanged', async () => {
    const client = new HttpPaymentRefundClient({ baseUrl: url, serviceToken: 'billing-token', timeoutMs: 500 });
    answer = { status: 200, body: { attempts: [], refusals: [], authorizations: [], unallocatedFacts: [], failedAttemptEvidence: [
      { refundAttemptId: ATTEMPT, state: 'none', finality: 'certified_final', finalityBasis: 'certified' },
      { refundAttemptId: ATTEMPT2, state: 'unmatched_fact', finality: 'not_final', finalityBasis: 'evidence_unresolved' }] } };
    expect(await client.failedAttemptFinality(PAYMENT)).toEqual({ kind: 'answered', entries: [
      { refundAttemptId: ATTEMPT, finality: 'certified_final', finalityBasis: 'certified', certificate: 'not_stated' },
      { refundAttemptId: ATTEMPT2, finality: 'not_final', finalityBasis: 'evidence_unresolved', certificate: 'not_stated' }] }); // an older Payment: no certificate field
    expect((await client.refunds(PAYMENT))!.failedAttemptEvidence).toEqual([{ refundAttemptId: ATTEMPT, state: 'none' }, { refundAttemptId: ATTEMPT2, state: 'unmatched_fact' }]);
    answer = { status: 404, body: { code: 'not_found' } };
    expect(await client.failedAttemptFinality(PAYMENT)).toEqual({ kind: 'payment_not_found' });
    answer = { status: 503, body: { code: 'unavailable' } };
    await expect(client.failedAttemptFinality(PAYMENT)).rejects.toThrow('status 503');
  });

  it('R3-F2 display parser: absent, malformed and inconsistent statements are never certified', () => {
    expect(parseFailedAttemptFinality(undefined)).toEqual({ kind: 'finality_absent' });
    for (const bad of [{}, 'x', null, [null], [{ refundAttemptId: 'x' }], [{ refundAttemptId: ATTEMPT }, { refundAttemptId: ATTEMPT }]]) {
      expect(parseFailedAttemptFinality(bad), JSON.stringify(bad)).toEqual({ kind: 'malformed' });
    }
    const unknown = { refundAttemptId: ATTEMPT, finality: 'unknown', finalityBasis: null, certificate: 'not_stated' };
    for (const e of [{}, { finality: 'certified_final' }, { finality: 'certified_final', finalityBasis: 'no_finality_record' }, { finality: 'not_final', finalityBasis: 'certified' },
      { finality: 'not_final' }, { finality: 'not_final', finalityBasis: 'made_up' }, { finality: 'final', finalityBasis: 'certified' }, { finality: true, finalityBasis: 'certified' },
      // Codex r1 (#557): a certification contradicting the entry's own evidence state, or an entry without a valid state
      ...['unmatched_fact', 'notification_pending', 'unknown', 'clean', undefined].map((st) => ({ state: st, finality: 'certified_final', finalityBasis: 'certified' })),
      { state: undefined, finality: 'not_final', finalityBasis: 'evidence_unresolved' }]) {
      expect(parseFailedAttemptFinality([{ refundAttemptId: ATTEMPT, state: 'none', ...e }]), JSON.stringify(e)).toEqual({ kind: 'answered', entries: [unknown] });
    }
    for (const basis of ['attempt_not_failed', 'no_finality_record', 'finality_record_inconsistent', 'certificate_not_in_force', 'registry_not_final', 'evidence_unresolved', 'database_not_final']) {
      expect(parseFailedAttemptFinality([{ refundAttemptId: ATTEMPT, state: 'unmatched_fact', finality: 'not_final', finalityBasis: basis }])).toEqual({ kind: 'answered', entries: [{ refundAttemptId: ATTEMPT, finality: 'not_final', finalityBasis: basis, certificate: 'not_stated' }] });
    }
  });

  it('R3-F2 B-0 certificate parser: exactly the four fields or malformed; absent is not_stated; null is none; never throws; an extra field breaks nothing else', () => {
    const ok = { id: 'simulation-refund-failure-finality', version: 1, expiresAt: '2027-01-01T00:00:00.000Z', status: 'in_force' };
    expect(parseStatedCertificate(undefined)).toBe('not_stated');
    expect(parseStatedCertificate(null)).toBeNull();
    expect(parseStatedCertificate(ok)).toEqual(ok);
    expect(parseStatedCertificate({ ...ok, expiresAt: null })).toEqual({ ...ok, expiresAt: null });
    for (const status of ['revoked', 'expired', 'not_yet_valid', 'not_covering', 'unregistered']) expect(parseStatedCertificate({ ...ok, status })).toEqual({ ...ok, status });
    for (const bad of ['x', 1, [], [ok], { ...ok, fingerprint: 'f' }, { ...ok, status: 'valid' }, { ...ok, version: 0 }, { ...ok, version: 1.5 }, { ...ok, version: '1' },
      { ...ok, id: 'Bad Id' }, { ...ok, id: 'ab' }, { ...ok, expiresAt: 'tomorrow' }, { ...ok, expiresAt: 0 },
      { ...ok, expiresAt: '2099-02-30T00:00:00.000Z' }, { ...ok, expiresAt: '2027-13-01T00:00:00Z' }, { ...ok, expiresAt: '2027-01-01T24:00:00Z' }, { id: ok.id, version: 1, status: 'in_force' }]) {
      expect(parseStatedCertificate(bad), JSON.stringify(bad)).toBe('malformed');
    }
    // the display's own fields are unaffected by the certificate (a consistent statement stays consistent, an inconsistent one stays unknown)
    expect(parseFailedAttemptFinality([{ refundAttemptId: ATTEMPT, state: 'none', finality: 'certified_final', finalityBasis: 'certified', certificate: { ...ok, fingerprint: 'f' } }]))
      .toEqual({ kind: 'answered', entries: [{ refundAttemptId: ATTEMPT, finality: 'certified_final', finalityBasis: 'certified', certificate: 'malformed' }] });
    expect(parseFailedAttemptFinality([{ refundAttemptId: ATTEMPT, state: 'none', finality: 'not_final', finalityBasis: 'no_finality_record', certificate: null }]))
      .toEqual({ kind: 'answered', entries: [{ refundAttemptId: ATTEMPT, finality: 'not_final', finalityBasis: 'no_finality_record', certificate: null }] });
  });

  it('R3: a malformed failedAttemptEvidence is \'malformed\' and never throws; the rest of the answer is kept', async () => {
    const base = { attempts: [], refusals: [], authorizations: [], unallocatedFacts: [{ factId: FACT, refundAttemptId: ATTEMPT, amount: 100, currency: 'TND', state: 'pending', blockedReason: null }] };
    for (const bad of [{}, 'x', [null], [{ refundAttemptId: 'x', state: 'none' }], [{ refundAttemptId: ATTEMPT, state: 'clean' }], [{ refundAttemptId: ATTEMPT }],
      [{ refundAttemptId: ATTEMPT, state: 'none' }, { refundAttemptId: ATTEMPT, state: 'unknown' }]]) {
      const r = await read({ ...base, failedAttemptEvidence: bad });
      expect(r!.failedAttemptEvidence, JSON.stringify(bad)).toBe('malformed');
      expect(r!.unallocatedFacts).toHaveLength(1);
    }
  });
});

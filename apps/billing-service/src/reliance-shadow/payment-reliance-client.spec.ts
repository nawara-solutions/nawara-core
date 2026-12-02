import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { HttpPaymentRelianceClient } from './payment-reliance-client.js';

const PAYMENT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const A1 = '33333333-3333-4333-8333-333333333333';
const A2 = '44444444-4444-4444-8444-444444444444';
const INTENT = '55555555-5555-4555-8555-555555555555';
const RELIANCE = '66666666-6666-4666-8666-666666666666';
const DISPUTE = '77777777-7777-4777-8777-777777777777';
type Row = Record<string, unknown>;

/** Core V2 R3-F2 M4b P1: what each of Payment's possible answers means to the shadow, over real HTTP. */
describe('HttpPaymentRelianceClient (Core V2 R3-F2 M4b P1)', () => {
  let server: Server;
  let url = '';
  let handler: (req: IncomingMessage, res: ServerResponse) => void;
  const seen: Array<{ method?: string; url?: string; auth?: string; body: string }> = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        handler(req, res);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  beforeEach(() => { seen.length = 0; });
  afterAll(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  const answer = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
    handler = (_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(typeof body === 'string' ? body : body === undefined ? '' : JSON.stringify(body));
    };
  };
  const client = (timeoutMs = 300, baseUrl = url) => new HttpPaymentRelianceClient({ baseUrl, serviceToken: 'billing-token', timeoutMs });
  const request = { intentId: INTENT, disputeId: DISPUTE, effect: 'recovery_obligation', captureFactId: null, attempts: [A1, A2] };
  const calls = {
    capability: () => client().capability(PAYMENT),
    record: async () => (await client().record(PAYMENT, request)).kind,
    used: async () => (await client().used(RELIANCE, INTENT)).kind,
  };

  it('every failure keeps its own class on every call; none is ever support or a proof of its absence', async () => {
    const cases: Array<[string, () => void, string]> = [
      ['401', () => answer(401, { message: 'Unauthorized' }), 'denied'],
      ['403 operation_not_permitted', () => answer(403, { code: 'operation_not_permitted' }), 'denied'],
      ['403 without the code (a proxy)', () => answer(403, { message: 'blocked' }), 'unrecognized'],
      ['404 not_found', () => answer(404, { code: 'not_found' }), 'not_found'],
      ['404 without the code (a missing route or a proxy)', () => answer(404, { message: 'Cannot POST' }), 'unrecognized'],
      ['404 HTML', () => answer(404, '<html></html>'), 'unrecognized'],
      ['429', () => answer(429, { code: 'rate_limited' }), 'temporary'],
      ['500', () => answer(500, { message: 'x' }), 'temporary'],
      ['503 HTML', () => answer(503, '<html></html>'), 'temporary'],
      ['400', () => answer(400, { code: 'invalid_reliance_request' }), 'unrecognized'],
      ['409 with another code', () => answer(409, { code: 'something_else' }), 'unrecognized'],
      ['302 (never followed)', () => answer(302, '', { location: `${url}/elsewhere` }), 'unrecognized'],
      ['204', () => answer(204), 'unrecognized'],
      ['200 not JSON', () => answer(200, '<html></html>'), 'unrecognized'],
      ['200 an array', () => answer(200, []), 'unrecognized'],
      ['200 null', () => answer(200, 'null'), 'unrecognized'],
      ['200 over the size bound', () => answer(200, `{"x":"${'a'.repeat(1024 * 1024)}"}`), 'unrecognized'],
      ['no answer before the deadline', () => { handler = () => undefined; }, 'temporary'],
      ['headers, then the connection is lost', () => { handler = (_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"pay'); setTimeout(() => res.destroy(), 10); }; }, 'temporary'],
      ['headers, then a body that never ends', () => { handler = (_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{'); }; }, 'temporary'],
    ];
    for (const [label, set, expected] of cases) {
      for (const [name, call] of Object.entries(calls)) {
        seen.length = 0;
        set();
        expect(await call(), `${name}: ${label}`).toBe(expected);
        expect(seen, `${name}: ${label}`).toHaveLength(1); // no retry of its own, and no redirect followed
      }
    }
    expect(await client(300, 'http://127.0.0.1:1').capability(PAYMENT)).toBe('temporary'); // no connection
  });

  it('capability: only a valid answer about THIS payment with exactly the number 1 is support; missing is not_advertised, anything else unknown_version', async () => {
    const body = { paymentId: PAYMENT, attempts: [] };
    answer(200, { ...body, relianceContractVersion: 1 });
    expect(await calls.capability()).toBe('supported');
    expect(seen).toEqual([{ method: 'GET', url: `/payment/payments/${PAYMENT}/refunds`, auth: 'Bearer billing-token', body: '' }]);
    answer(200, body);
    expect(await calls.capability()).toBe('not_advertised');
    for (const v of [0, 2, -1, 1.5, '1', null, true, [1], {}, { version: 1 }]) {
      answer(200, { ...body, relianceContractVersion: v });
      expect(await calls.capability(), JSON.stringify(v)).toBe('unknown_version');
    }
    for (const b of [{ ...body, paymentId: OTHER }, { attempts: [] }, { paymentId: PAYMENT }, { paymentId: PAYMENT, attempts: {} }]) {
      answer(200, { ...b, relianceContractVersion: 1 });
      expect(await calls.capability(), JSON.stringify(b)).toBe('unrecognized');
    }
    answer(201, { ...body, relianceContractVersion: 1 });
    expect(await calls.capability()).toBe('unrecognized');
  });

  const certificate = { id: 'simulation-refund-failure-finality', version: 1, expiresAt: null, status: 'in_force' };
  const s1 = { refundAttemptId: A1, finality: 'not_final', finalityBasis: 'no_finality_record', certificate: null };
  const s2 = { refundAttemptId: A2, finality: 'certified_final', finalityBasis: 'certified', certificate };
  const recorded = (over: Row = {}) => ({ contractVersion: 1, relianceId: RELIANCE, intentId: INTENT, evaluatedAt: '2026-12-01T10:00:00.000Z',
    validUntil: '2026-12-01T10:02:00.000Z', attempts: [s2, s1], ...over });

  it('PAY-17: 201 or 200 with a complete answer to this request is recorded; the request carries exactly the contract\'s fields', async () => {
    for (const status of [201, 200]) {
      answer(status, recorded());
      expect(await client().record(PAYMENT, { ...request, paymentId: PAYMENT, sent: true } as never)).toEqual({ kind: 'recorded',
        answer: { relianceId: RELIANCE, evaluatedAt: '2026-12-01T10:00:00.000Z', validUntil: '2026-12-01T10:02:00.000Z', attempts: [s2, s1] } });
    }
    expect([seen[0]!.method, seen[0]!.url, JSON.parse(seen[0]!.body)]).toEqual(['POST', `/payment/payments/${PAYMENT}/reliances`, request]); // nothing else crosses
    answer(201, recorded({ attempts: [] }));
    expect((await client().record(PAYMENT, { ...request, attempts: [] })).kind).toBe('recorded');
  });

  it('PAY-17: every missing, malformed, foreign or contradictory part of a 2xx is unrecognized, never stored', async () => {
    const bad: Row[] = [
      ...['contractVersion', 'relianceId', 'intentId', 'evaluatedAt', 'validUntil', 'attempts'].map((k) => ({ [k]: undefined })),
      { contractVersion: '1' }, { contractVersion: 2 }, { relianceId: 'x' }, { intentId: OTHER }, { evaluatedAt: 'yesterday' }, { validUntil: '2026-13-01T10:00:00.000Z' },
      { validUntil: '2026-12-01T09:59:59.999Z' },
      { evaluatedAt: '2026-02-30T10:00:00.000Z' }, { validUntil: '2027-02-29T10:00:00.000Z' }, { attempts: {} }, { attempts: [s1] }, { attempts: [s1, s1] }, { attempts: [s1, s2, { ...s1, refundAttemptId: OTHER }] },
      { attempts: [s1, { ...s2, refundAttemptId: OTHER }] }, { attempts: [A1, A2] }, { attempts: [s1, null] },
      ...[{ finality: 'unknown' }, { finalityBasis: 'other' }, { finality: 'not_final' }, { finalityBasis: 'no_finality_record' }, { certificate: null }, { certificate: undefined },
        { certificate: 'x' }, { certificate: { ...certificate, version: 0 } }, { certificate: { ...certificate, id: 'X' } }, { certificate: { ...certificate, expiresAt: 'soon' } }, { certificate: { ...certificate, expiresAt: '2027-04-31T10:00:00.000Z' } },
        { certificate: { ...certificate, expiresAt: undefined } },
        ...['revoked', 'expired', 'not_yet_valid', 'not_covering', 'unregistered', 'other'].map((status) => ({ certificate: { ...certificate, status } })),
      ].map((o) => ({ attempts: [s1, { ...s2, ...o }] })),
      { attempts: [{ ...s1, finalityBasis: 'certified' }, s2] },
    ];
    for (const over of bad) {
      answer(201, recorded(over));
      expect((await client().record(PAYMENT, request)).kind, JSON.stringify(over)).toBe('unrecognized');
    }
  });

  it('PAY-17: a conflict and each scope refusal keep their own kind; an unknown reason is bounded', async () => {
    for (const attempts of [[null], [{}], [s1]]) { // an empty request answered with anything
      answer(201, recorded({ attempts }));
      expect((await client().record(PAYMENT, { ...request, attempts: [] })).kind, JSON.stringify(attempts)).toBe('unrecognized');
    }
    answer(409, { code: 'reliance_conflict' });
    expect(await client().record(PAYMENT, request)).toEqual({ kind: 'conflict' });
    for (const reason of ['dispute_not_lost', 'capture_mismatch', 'attempts_mismatch', 'attempt_live', 'refund_evidence', 'failure_evidence_unresolved']) {
      answer(409, { code: 'reliance_scope_not_clean', relianceReason: reason });
      expect(await client().record(PAYMENT, request)).toEqual({ kind: 'not_clean', reason });
    }
    for (const relianceReason of ['something new', undefined, 7]) {
      answer(409, { code: 'reliance_scope_not_clean', relianceReason });
      expect(await client().record(PAYMENT, request)).toEqual({ kind: 'not_clean', reason: 'unknown' });
    }
    answer(404, { code: 'reliance_conflict' }); // the code alone is not enough
    expect(await client().record(PAYMENT, request)).toEqual({ kind: 'unrecognized' });
  });

  it('PAY-18: only this reliance, this intent, version 1, used, with its time is an acknowledgement; a conflict is its own kind', async () => {
    const ok = { contractVersion: 1, relianceId: RELIANCE, intentId: INTENT, state: 'used', outcomeAcceptedAt: '2026-12-01T10:00:01.000Z' };
    answer(200, ok);
    expect(await client().used(RELIANCE, INTENT)).toEqual({ kind: 'used', outcomeAcceptedAt: '2026-12-01T10:00:01.000Z' });
    expect([seen[0]!.url, JSON.parse(seen[0]!.body)]).toEqual([`/payment/reliances/${RELIANCE}/outcome`, { intentId: INTENT, outcome: 'used' }]);
    const bad: Row[] = [{ contractVersion: 2 }, { contractVersion: undefined }, { relianceId: OTHER }, { intentId: OTHER }, { state: 'recorded' }, { state: 'abandoned' }, { outcomeAcceptedAt: null },
      { outcomeAcceptedAt: 'now' }, { outcomeAcceptedAt: '2026-02-30T10:00:00.000Z' }];
    for (const over of bad) {
      answer(200, { ...ok, ...over });
      expect((await client().used(RELIANCE, INTENT)).kind, JSON.stringify(over)).toBe('unrecognized');
    }
    answer(201, ok);
    expect((await client().used(RELIANCE, INTENT)).kind).toBe('unrecognized');
    answer(409, { code: 'reliance_outcome_conflict' });
    expect(await client().used(RELIANCE, INTENT)).toEqual({ kind: 'conflict' });
  });

  // ─── Core V2 R3-F2 M4b P2b: PAY-19 for the backstop ───
  const STATE = { contractVersion: 1, relianceId: RELIANCE, intentId: INTENT, state: 'used', outcomeAcceptedAt: '2026-12-02T10:00:00.000Z', evaluatedAt: '2026-12-02T09:59:00.000Z',
    validUntil: '2026-12-02T10:01:00.000Z', expired: true };
  const INV = { invalidationId: A1, reason: 'refund_payout_verified', detail: 'refund_fact', statedAt: null, observedAt: '2026-12-02T11:00:00.000Z' };
  const ACTIVE = { state: 'active', closedReason: null, closedAt: null };

  it('PAY-19: a valid answer states its invalidations and monitoring; without both fields the instance does not evaluate (not_advertised, never "none")', async () => {
    answer(200, { ...STATE, invalidations: [INV], monitoring: ACTIVE });
    expect(await client().read(RELIANCE, INTENT)).toEqual({ kind: 'read', invalidations: [INV], monitoring: ACTIVE });
    expect(seen[0]).toMatchObject({ method: 'GET', url: `/payment/reliances/${RELIANCE}`, auth: 'Bearer billing-token' });
    answer(200, STATE); // a Payment without P2a, or with the evaluator off
    expect(await client().read(RELIANCE, INTENT)).toEqual({ kind: 'not_advertised' });
    answer(200, { ...STATE, invalidations: [], monitoring: { state: 'closed', closedReason: 'horizon', closedAt: '2027-04-01T00:00:00.000Z' } });
    expect(await client().read(RELIANCE, INTENT)).toMatchObject({ kind: 'read', invalidations: [], monitoring: { state: 'closed' } });
    for (const [status, body, kind] of [[404, { code: 'not_found' }, 'not_found'], [401, {}, 'denied'], [503, {}, 'temporary'], [404, '<html></html>', 'unrecognized']] as const) {
      answer(status, body);
      expect((await client().read(RELIANCE, INTENT)).kind).toBe(kind);
    }
  });

  it('PAY-08 invalidation capability: only exactly the number 1 in the SEPARATE field is support; the reliance contract version says nothing about it', async () => {
    const pay08 = { paymentId: PAYMENT, attempts: [], relianceContractVersion: 1 };
    for (const [body, expected] of [[{ ...pay08, relianceInvalidationVersion: 1 }, 'supported'], [pay08, 'not_advertised'], [{ ...pay08, relianceInvalidationVersion: 2 }, 'unknown_version'],
      [{ ...pay08, relianceInvalidationVersion: '1' }, 'unknown_version'], [{ ...pay08, relianceInvalidationVersion: null }, 'unknown_version'],
      [{ ...pay08, paymentId: OTHER, relianceInvalidationVersion: 1 }, 'unrecognized']] as const) {
      answer(200, body);
      expect(await client().invalidationCapability(PAYMENT), JSON.stringify(body)).toBe(expected);
    }
    answer(404, { code: 'not_found' });
    expect(await client().invalidationCapability(PAYMENT)).toBe('not_found'); // never absence
  });

  it('PAY-19: anything missing, malformed, foreign, duplicated or contradictory is unrecognized, never an empty list', async () => {
    const bad: Row[] = [
      { ...STATE, invalidations: [INV] }, // one field without the other
      { ...STATE, monitoring: ACTIVE },
      { ...STATE, relianceId: OTHER, invalidations: [], monitoring: ACTIVE },
      { ...STATE, intentId: OTHER, invalidations: [], monitoring: ACTIVE },
      { ...STATE, contractVersion: 2, invalidations: [], monitoring: ACTIVE },
      { ...STATE, invalidations: {}, monitoring: ACTIVE },
      { ...STATE, invalidations: [{ ...INV, reason: 'made_up' }], monitoring: ACTIVE },
      { ...STATE, invalidations: [{ ...INV, detail: 'Not A Code' }], monitoring: ACTIVE },
      { ...STATE, invalidations: [{ ...INV, observedAt: '2026-02-30T10:00:00.000Z' }], monitoring: ACTIVE },
      { ...STATE, invalidations: [{ ...INV, statedAt: 'yesterday' }], monitoring: ACTIVE },
      { ...STATE, invalidations: [{ ...INV, invalidationId: 'x' }], monitoring: ACTIVE },
      { ...STATE, invalidations: [INV, { ...INV, invalidationId: A2 }], monitoring: ACTIVE }, // a reason twice
      { ...STATE, invalidations: [INV, { ...INV, reason: 'scope_changed' }], monitoring: ACTIVE }, // an id twice
      { ...STATE, invalidations: [], monitoring: { state: 'closed', closedReason: null, closedAt: null } },
      { ...STATE, invalidations: [], monitoring: { state: 'active', closedReason: 'horizon', closedAt: '2027-04-01T00:00:00.000Z' } },
      { ...STATE, invalidations: [], monitoring: { state: 'closed', closedReason: 'horizon', closedAt: null } },
      { ...STATE, invalidations: [], monitoring: { state: 'finished', closedReason: null, closedAt: null } },
      { ...STATE, invalidations: [null], monitoring: ACTIVE },
    ];
    for (const body of bad) {
      answer(200, body);
      expect((await client().read(RELIANCE, INTENT)).kind, JSON.stringify(body)).toBe('unrecognized');
    }
  });
});

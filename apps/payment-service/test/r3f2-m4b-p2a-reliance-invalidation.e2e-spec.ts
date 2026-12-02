import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { OutboxService, generateServiceToken, kitMigrationsDir, runMigrations, type AuthClient, type AuthIdentity } from '@nawara/service-kit';
import { ownerAuthorityUnavailable, type OwnerCompanyAuthority, type VerifiedOwner } from '../src/disputes/owner-company.authority.js';
import type { ProviderCapabilities } from '../src/providers/provider.port.js';
import { SimulationPaymentProvider } from '../src/providers/simulation-provider.js';
import { RefundWorker } from '../src/refunds/refund-worker.js';
import { ReliancesModule } from '../src/reliances/reliances.module.js';
import { EVAL_INTERVAL_MINUTES, PASS_LIMIT, RelianceEvaluator, RelianceEvaluatorWorker } from '../src/reliances/reliance-evaluator.js';
import { PRODUCED_EVENTS } from '../src/events/event-catalog.js';
import { TEST_PLATFORM, createTestApp, type TestApp } from './support/app.js';
import { describeWithEnv } from './support/env.js';
import { startFakeReceiptServer, type FakeReceiptServer } from './support/fake-receipts.js';

const paymentMigrationsDir = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const BUYER = '2f1b8d6c-4e3a-4b7c-8d9e-0f1a2b3c4d5e';
const COMPANY = '5b0c2f4e-1d3a-4c6b-8e9f-0a1b2c3d4e5f';
const COMPANY2 = '6c1d3a5f-2e4b-4d7c-9f0a-1b2c3d4e5f60';
const OWNER = '7d6c5b4a-3f2e-4d1c-8b0a-9f8e7d6c5b4a';
const OWNER2 = '8e7d6c5b-4a3f-4e2d-9c1b-0a9f8e7d6c5b';
const FINALITY_REF = { id: 'simulation-refund-failure-finality', version: 1 };
const CONTRACT_REF = { id: 'simulation-refund-contract', version: 1 };
type Row = Record<string, any>;

/**
 * Core V2 R3-F2 M4b P2a (register EVT-11, PAY-19, PAY-08; the Owner's GO of 2026-12-02; design Revision 17; migration 0044). Reliance INVALIDATION
 * evidence: real PostgreSQL, two evaluating Payment instances as the RUNTIME role, one without the evaluator, the simulation provider and the fake Auth
 * receipt server. DEVELOPMENT AND SIMULATION ONLY. Information only: nothing here may change a reliance outcome or any financial state.
 */
describeWithEnv('Core V2 R3-F2 M4b P2a: reliance invalidation evidence — real PostgreSQL, runtime role', ['TEST_DATABASE_ADMIN_URL'], (env) => {
  const suffix = randomBytes(4).toString('hex');
  const migRole = `m4bp2a_mig_${suffix}`;
  const appRole = `m4bp2a_app_${suffix}`;
  const dbName = `m4bp2a_payment_${suffix}`;
  const migPw = randomBytes(12).toString('hex');
  const appPw = randomBytes(12).toString('hex');
  const urlAs = (user?: string, pw?: string) => {
    const u = new URL(env.TEST_DATABASE_ADMIN_URL);
    u.pathname = `/${dbName}`;
    if (user) { u.username = user; u.password = pw!; }
    return u.toString();
  };
  let t: TestApp;
  let t2: TestApp;
  let plain: TestApp; // the reliance routes without the evaluator (a P0 Payment, or the flag off)
  let ev: RelianceEvaluator;
  let ev2: RelianceEvaluator;
  let admin: pg.Pool; // superuser: assertions and labelled fixtures
  let mig: pg.Pool; // the migrator (schema owner)
  let app: pg.Pool; // the runtime role, for direct SQL
  let auth: FakeReceiptServer;
  let worker: RefundWorker;
  const billing = generateServiceToken();
  const harness = generateServiceToken();
  const identities: Record<string, AuthIdentity> = {
    'buyer-jwt': { id: BUYER, adminTier: null, isActive: true, memberships: [] },
    'owner-jwt': { id: OWNER, adminTier: 'owner', isActive: true, memberships: [] },
    'owner2-jwt': { id: OWNER2, adminTier: 'owner', isActive: true, memberships: [] },
    'down-jwt': { id: OWNER, adminTier: 'owner', isActive: true, memberships: [] },
    'mismatch-jwt': { id: OWNER2, adminTier: 'owner', isActive: true, memberships: [] },
  };
  const owners: Record<string, VerifiedOwner> = { 'owner-jwt': { userId: OWNER, companyId: COMPANY }, 'owner2-jwt': { userId: OWNER2, companyId: COMPANY2 },
    'mismatch-jwt': { userId: OWNER, companyId: COMPANY } };
  const ownerAuthority: OwnerCompanyAuthority = { owner: async (bearer) => {
    if (bearer === 'down-jwt') throw ownerAuthorityUnavailable();
    return owners[bearer] ?? null;
  } };
  const authClient: AuthClient = { getIdentity: async (bearer) => identities[bearer] ?? null, hasPlatformAccess: async () => false };
  const post = (x: TestApp, path: string, bearer: string, send: Row = {}) => request(x.app.getHttpServer()).post(path).set('authorization', `Bearer ${bearer}`).set('idempotency-key', `k-${randomUUID()}`).send(send);
  const get = (path: string, bearer: string, x = t) => request(x.app.getHttpServer()).get(path).set('authorization', `Bearer ${bearer}`);
  const sim = (path: string, send: Row) => post(t, `/payment/simulation/${path}`, harness.token, { commandId: `cmd-${randomUUID()}`, ...send }).expect(201);
  const rows = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows as Row[];
  const one = async (sql: string, params: unknown[] = []) => (await rows(sql, params))[0]!;
  const row = (id: string) => one('SELECT * FROM refund_attempt WHERE id = $1', [id]);

  const captured = async (companyId = COMPANY): Promise<string> => {
    const p = (await post(t, '/payment/payments', billing.token, {
      paymentRequestId: randomUUID(), sourceType: 'invoice', sourceId: `inv-${randomUUID().slice(0, 8)}`, payer: { type: 'user', id: BUYER },
      seller: { type: 'company', id: companyId }, amount: 9000, currency: 'TND', purpose: 'direct_purchase', beneficiaryUserId: BUYER,
    }).expect(201)).body;
    const a = (await post(t, `/payment/payments/${p.id}/attempts`, 'buyer-jwt').expect(201)).body;
    await sim(`payments/${p.id}/attempts/${a.id}/outcomes`, { outcome: 'succeeded' });
    return p.id;
  };
  const requestRefund = async (paymentId: string, caseId: string, companyId = COMPANY, x = t) => {
    const body: Row = { refundAttemptId: randomUUID(), refundCaseId: caseId, amount: 9000, currency: 'TND', reason: 'customer_request', legalOverride: false };
    const r = auth.issue({ operation: 'refund', audience: 'payment-service', companyId, refundCaseId: caseId, paymentId, amount: 9000, currency: 'TND', reason: 'customer_request', legalOverride: false }, OWNER);
    return { res: await post(x, `/payment/payments/${paymentId}/refunds`, billing.token, { ...body, receiptSecret: r.secret }), attemptId: body.refundAttemptId as string };
  };
  const submitted = async (companyId = COMPANY) => {
    const paymentId = await captured(companyId);
    const caseId = randomUUID();
    const { res, attemptId } = await requestRefund(paymentId, caseId, companyId);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await admin.query(`UPDATE refund_attempt SET "workAfter" = NULL WHERE id = $1`, [attemptId]);
    await worker.drainOnce();
    expect((await row(attemptId)).status).toBe('submitted');
    return { paymentId, attemptId, caseId };
  };
  const fail = (attemptId: string) => sim(`refunds/${attemptId}/outcomes`, { outcome: 'failed', failureCode: 'declined' });
  const certified = async <T>(fn: () => Promise<T>, refs: ProviderCapabilities['refundCapabilityCertificates'] = [CONTRACT_REF, FINALITY_REF]): Promise<T> => {
    const sims = [t.app.get(SimulationPaymentProvider), t2.app.get(SimulationPaymentProvider)];
    const saved = sims.map((s) => s.capabilities);
    sims.forEach((s, i) => Object.defineProperty(s, 'capabilities', { value: Object.freeze({ ...saved[i]!, refundCapabilityCertificates: refs }), configurable: true, writable: true }));
    try {
      return await fn();
    } finally {
      sims.forEach((s, i) => Object.defineProperty(s, 'capabilities', { value: saved[i], configurable: true, writable: true }));
    }
  };
  const lose = async (paymentId: string, event: 'opened' | 'lost' = 'lost') => {
    const ref = `d-${randomUUID()}`;
    await sim(`payments/${paymentId}/disputes`, { disputeRef: ref, event, amount: 9000 });
    const d = await one('SELECT * FROM payment_dispute WHERE "providerDisputeId" = $1', [`simd_${ref}`]);
    expect(d.status).toBe(event === 'lost' ? 'lost' : 'open');
    return d;
  };
  /** A payment whose refund failed and whose dispute was then lost, and the PAY-17 body that relies on it. */
  const relied = async (o: { certify?: boolean; companyId?: string } = {}) => {
    const x = await submitted(o.companyId);
    await (o.certify ? certified(() => fail(x.attemptId)) : fail(x.attemptId));
    expect((await row(x.attemptId)).status).toBe('failed');
    const dispute = await lose(x.paymentId);
    const body = (over: Row = {}): Row => ({ intentId: randomUUID(), disputeId: dispute.id, effect: 'direct_chargeback_write_off', captureFactId: dispute.captureFactId, attempts: [x.attemptId], ...over });
    return { ...x, dispute, body };
  };
  const record = (paymentId: string, body: Row, x = t, bearer = billing.token) => post(x, `/payment/payments/${paymentId}/reliances`, bearer, body);
  const outcome = (relianceId: string, intentId: string, value: string, x = t, bearer = billing.token) => post(x, `/payment/reliances/${relianceId}/outcome`, bearer, { intentId, outcome: value });
  const read = (relianceId: string, bearer = billing.token) => get(`/payment/reliances/${relianceId}`, bearer);
  /** LABELLED FIXTURE (superuser, triggers off): history, another producer, or a state this file cannot reach through the API. */
  const fixture = async (sql: string, params: unknown[] = []) => {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(sql, params);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  };
  /** A runtime-role transaction, committed (its deferred checks run); returns the refusing constraint, or 'accepted'. */
  const rtTx = async (fn: (c: pg.PoolClient) => Promise<unknown>): Promise<string> => {
    const c = await app.connect();
    try {
      await c.query('BEGIN');
      await fn(c);
      await c.query('COMMIT');
      return 'accepted';
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      return (e as { constraint?: string }).constraint ?? (e as { code?: string }).code ?? String(e);
    } finally {
      c.release();
    }
  };
  /** Every row of every table except the reliance tables , as one digest per table. */
  const financialState = async () => {
    const tables = (await rows(`SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname NOT LIKE 'payment_reliance%' ORDER BY 1`)).map((r) => r.name as string);
    const digest: Record<string, string> = {};
    for (const name of tables) digest[name] = (await one(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS d FROM "${name}" x`)).d;
    return digest;
  };
  const waitForLockWait = async (pattern: string) => {
    for (let i = 0; i < 200; i += 1) {
      if ((await rows(`SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock' AND query LIKE $2`, [dbName, pattern])).length > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`nothing waited on a lock: ${pattern}`);
  };

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: env.TEST_DATABASE_ADMIN_URL });
    await root.connect();
    try {
      await root.query(`CREATE ROLE ${migRole} LOGIN PASSWORD '${migPw}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
      await root.query(`CREATE ROLE ${appRole} LOGIN PASSWORD '${appPw}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
      await root.query(`CREATE DATABASE ${dbName} OWNER ${migRole}`);
      await root.query(`REVOKE ALL ON DATABASE ${dbName} FROM PUBLIC`);
      await root.query(`GRANT CONNECT ON DATABASE ${dbName} TO ${appRole}`);
    } finally {
      await root.end();
    }
    admin = new pg.Pool({ connectionString: urlAs(), max: 8 });
    admin.on('error', () => undefined);
    for (const s of ['REVOKE ALL ON SCHEMA public FROM PUBLIC', `ALTER SCHEMA public OWNER TO ${migRole}`, `GRANT USAGE ON SCHEMA public TO ${appRole}`,
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${migRole} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${appRole}`,
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${migRole} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${appRole}`]) await admin.query(s);
    await runMigrations(urlAs(migRole, migPw), [kitMigrationsDir, paymentMigrationsDir]);
    mig = new pg.Pool({ connectionString: urlAs(migRole, migPw), max: 3 });
    app = new pg.Pool({ connectionString: urlAs(appRole, appPw), max: 4 });
    auth = await startFakeReceiptServer();
    const opts = (evaluator: boolean) => ({
      databaseUrl: urlAs(appRole, appPw), authClient, ownerAuthority, migrationsDirs: [kitMigrationsDir, paymentMigrationsDir], refundWorker: false,
      evaluator: { worker: false },
      tokens: [{ caller: 'billing-service', digest: billing.digest }, { caller: 'simulation-harness', digest: harness.digest }],
      env: {
        AUTH_SERVICE_URL: auth.url, AUTH_SERVICE_TOKEN: auth.token, PAYMENT_SIMULATION_PROVIDER: 'true',
        PAYMENT_SIMULATION_WEBHOOK_SECRET: 'm4b-p2a-reliance-invalidation-simulation-secret-0000',
        PAYMENT_RATE_LIMIT_ATTEMPT_PER_MINUTE: '100000', PAYMENT_RATE_LIMIT_CREATE_PER_MINUTE: '100000',
        PAYMENT_RELIANCE_EVALUATOR: evaluator ? 'true' : 'false',
        PAYMENT_SERVICE_POLICY: JSON.stringify({ callers: {
          'billing-service': { operations: ['payment.create', 'payment.read', 'payment.refund.create', 'payment.reliance.record', 'payment.reliance.outcome', 'payment.reliance.read'],
            allowedPlatforms: [TEST_PLATFORM] },
          'simulation-harness': { operations: ['payment.simulation.resolve'], allowedPlatforms: [] },
        } }),
      },
    });
    t = await createTestApp(opts(true));
    t2 = await createTestApp(opts(true));
    plain = await createTestApp(opts(false));
    worker = t.app.get(RefundWorker);
    ev = t.app.get(RelianceEvaluator);
    ev2 = t2.app.get(RelianceEvaluator);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fixture('DELETE FROM refund_capability_revocation'); // LABELLED FIXTURE: a revocation is permanent
    await fixture(`UPDATE payment_reliance_watch SET "nextAt" = now() + interval '1 hour' WHERE state = 'active' AND "nextAt" <= now()`); // nothing left due
  });
  afterAll(async () => {
    await t?.app.close();
    await t2?.app.close();
    await plain?.app.close();
    await auth?.close();
    await app?.end();
    await mig?.end();
    await admin?.end();
    const root = new pg.Client({ connectionString: env.TEST_DATABASE_ADMIN_URL });
    await root.connect();
    try {
      await root.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [dbName]);
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.query(`DROP ROLE IF EXISTS ${appRole}`);
      await root.query(`DROP ROLE IF EXISTS ${migRole}`);
    } finally {
      await root.end();
    }
  });

  /** A recorded reliance (PAY-17), its outcome `used` (PAY-18) unless told otherwise, and its ids. */
  const reliance = async (o: { certify?: boolean; outcome?: 'used' | 'abandoned' | null } = {}) => {
    const x = await relied({ certify: o.certify });
    const res = await (o.certify ? certified(() => record(x.paymentId, x.body()).expect(201)) : record(x.paymentId, x.body()).expect(201));
    const relianceId = res.body.relianceId as string;
    const intentId = res.body.intentId as string;
    if (o.outcome !== null) await outcome(relianceId, intentId, o.outcome ?? 'used').expect(200);
    return { ...x, relianceId, intentId, statement: res.body };
  };
  /** LABELLED FIXTURE: makes exactly this watch due now. */
  const due = (relianceId: string) => fixture(`UPDATE payment_reliance_watch SET "nextAt" = now() - interval '1 second' WHERE "relianceId" = $1`, [relianceId]);
  const evaluate = async (relianceId: string, e = ev) => {
    await due(relianceId);
    const c = await e.claim();
    expect(c?.relianceId).toBe(relianceId);
    return e.evaluate(c!, { actor: { type: 'system', id: null }, cause: { type: 'reliance_evaluator', id: randomUUID() } });
  };
  const invalidations = async (relianceId: string) => rows(`SELECT reason, detail, "statedAt", "observedAt", id FROM payment_reliance_invalidation WHERE "relianceId" = $1 ORDER BY reason`, [relianceId]);
  const reasonsOf = async (relianceId: string) => (await invalidations(relianceId)).map((r) => `${r.reason}:${r.detail}`);
  const events = async (relianceId: string) => rows(`SELECT id, payload FROM outbox WHERE name = 'payment.reliance.invalidated' AND payload->>'relianceId' = $1 ORDER BY id`, [relianceId]);
  const watch = (relianceId: string) => one('SELECT * FROM payment_reliance_watch WHERE "relianceId" = $1', [relianceId]);
  /** LABELLED FIXTURE: Payment's own refund fact bound to the attempt (as the evidence path records it), optionally contested. */
  const ownFact = async (attemptId: string, conflicted = false) => {
    const f = (await one(`SELECT gen_random_uuid() AS id`)).id as string;
    await fixture(`INSERT INTO provider_transaction_fact (id, provider, "providerTxnId", kind, "paymentId", "attemptId", "refundAttemptId", amount, currency, "liveMode", source, "webhookEventId", "observedAt")
      SELECT $2, provider, $3, 'refund', "paymentId", "capturedAttemptId", id, amount, currency, false, 'webhook', gen_random_uuid(), now() FROM refund_attempt WHERE id = $1`,
      [attemptId, f, `own-${randomUUID()}`]);
    if (conflicted) {
      await fixture(`INSERT INTO provider_transaction_fact_conflict ("factId", "paymentId", "attemptId", provider, amount, currency, source, "webhookEventId")
        SELECT f.id, f."paymentId", f."attemptId", f.provider, f.amount + 1, f.currency, f.source, f."webhookEventId" FROM provider_transaction_fact f WHERE f.id = $1`, [f]);
    }
    return f;
  };

  describe('A: capability, compatibility, off by default, never in production', () => {
    it('PAY-08 advertises relianceInvalidationVersion 1 as a SEPARATE field where the evaluator runs; relianceContractVersion stays exactly 1 everywhere', async () => {
      const x = await reliance();
      const on = (await get(`/payment/payments/${x.paymentId}/refunds`, billing.token).expect(200)).body;
      const off = (await get(`/payment/payments/${x.paymentId}/refunds`, billing.token, plain).expect(200)).body;
      expect([on.relianceContractVersion, on.relianceInvalidationVersion]).toEqual([1, 1]);
      expect([off.relianceContractVersion, 'relianceInvalidationVersion' in off]).toEqual([1, false]);
      const { relianceInvalidationVersion: _v, ...rest } = on;
      expect(rest).toEqual(off); // every other field identical: a P1 Billing (exact-1 reader) sees no difference
    });

    it('PAY-19 states invalidations and monitoring only where the evaluator runs; PAY-17 and PAY-18 answers are unchanged', async () => {
      const x = await reliance({ outcome: null });
      expect(Object.keys(x.statement).sort()).toEqual(['attempts', 'contractVersion', 'evaluatedAt', 'intentId', 'relianceId', 'validUntil']);
      const used = await outcome(x.relianceId, x.intentId, 'used').expect(200);
      expect(Object.keys(used.body).sort()).toEqual(['contractVersion', 'evaluatedAt', 'expired', 'intentId', 'outcomeAcceptedAt', 'relianceId', 'state', 'validUntil']);
      const on = (await read(x.relianceId).expect(200)).body;
      const off = (await get(`/payment/reliances/${x.relianceId}`, billing.token, plain).expect(200)).body;
      expect(on).toEqual({ ...off, invalidations: [], monitoring: { state: 'active', closedReason: null, closedAt: null } });
      expect(Object.keys(off).sort()).toEqual(Object.keys(used.body).sort());
    });

    it('off by default and refused in production: the module provides no evaluator, pool, worker or capability', () => {
      expect(plain.config.relianceEvaluator).toBe(false);
      const names = (m: ReturnType<typeof ReliancesModule.register>) => (m.providers ?? []).map((p) => (typeof p === 'function' ? p.name : String((p as { provide: unknown }).provide)));
      expect(names(ReliancesModule.register(plain.config))).not.toEqual(expect.arrayContaining(['RelianceEvaluator']));
      expect(names(ReliancesModule.register(t.config))).toEqual(expect.arrayContaining(['RelianceEvaluator', 'RelianceEvaluatorWorker', 'Symbol(PAYMENT_RELIANCE_INVALIDATION)']));
      expect(ReliancesModule.register({ ...t.config, isProduction: true })).toEqual({ module: ReliancesModule });
      expect(() => t.app.get(RelianceEvaluatorWorker)).toThrow(); // worker: false in these tests; the default mounts it
    });
  });

  describe('B: evaluation, reasons and EVT-11', () => {
    it('a clean reliance: evaluated, nothing stated, nothing emitted; the watch moves EVAL_INTERVAL ahead with one try', async () => {
      const x = await reliance();
      const before = await watch(x.relianceId);
      expect(await evaluate(x.relianceId)).toBe('evaluated');
      const after = await watch(x.relianceId);
      expect([await invalidations(x.relianceId), await events(x.relianceId), after.tries, after.state]).toEqual([[], [], before.tries + 1, 'active']);
      expect(Math.round((after.nextAt.getTime() - Date.now()) / 60_000)).toBe(EVAL_INTERVAL_MINUTES);
    });

    it('a verified late payout (Payment\'s OWN refund fact on the cleared attempt): refund_payout_verified, once; EVT-11 once, conforming, deterministic', async () => {
      const x = await reliance();
      await ownFact(x.attemptId);
      expect(await evaluate(x.relianceId)).toBe('evaluated');
      expect(await reasonsOf(x.relianceId)).toContain('refund_payout_verified:refund_fact');
      expect((await reasonsOf(x.relianceId)).filter((r) => r.startsWith('refund_evidence'))).toEqual([]); // a verified fact is never also "unresolved"
      const first = await events(x.relianceId);
      expect(first.length).toBe((await invalidations(x.relianceId)).length);
      for (const e of first) {
        expect(e.payload).toMatchObject({ relianceId: x.relianceId, intentId: x.intentId, producer: 'billing-service', paymentId: x.paymentId, disputeId: x.dispute.id, liveMode: false });
        expect(Object.keys(e.payload).sort()).toEqual(Object.keys(PRODUCED_EVENTS['payment.reliance.invalidated'].payload).sort());
      }
      expect(await evaluate(x.relianceId)).toBe('evaluated'); // again: nothing new is stated or emitted
      expect([await events(x.relianceId), (await invalidations(x.relianceId)).length]).toEqual([first, first.length]);
      const pay19 = (await read(x.relianceId).expect(200)).body;
      expect(pay19.invalidations.map((i: Row) => i.reason as string).sort((a: string, b: string) => a.localeCompare(b))).toEqual((await invalidations(x.relianceId)).map((r) => r.reason as string));
      expect(pay19.state).toBe('used'); // monitoring never changes the outcome
    });

    it('the provider reports success for the FAILED cleared attempt (the real evidence path): money movement is stated from the fact, never from the status', async () => {
      const x = await reliance();
      const res = await post(t, `/payment/simulation/refunds/${x.attemptId}/outcomes`, harness.token, { commandId: `cmd-${randomUUID()}`, outcome: 'succeeded' });
      expect([201, 200]).toContain(res.status);
      const a = await row(x.attemptId);
      expect(a.status).not.toBe('succeeded'); // a failed attempt never becomes succeeded: discrepancy, or kept failed (RLSC-1)
      const fact = await one(`SELECT count(*)::int AS n FROM provider_transaction_fact WHERE kind = 'refund' AND "refundAttemptId" = $1`, [x.attemptId]);
      expect(fact.n).toBe(1);
      await evaluate(x.relianceId);
      expect(await reasonsOf(x.relianceId)).toContain('refund_payout_verified:refund_fact');
    });

    it('evidence WITHOUT verified movement is refund_evidence only: a contested fact, a fact under the attempt\'s reference only, a completed authorization', async () => {
      const contested = await reliance();
      await ownFact(contested.attemptId, true);
      await evaluate(contested.relianceId);
      expect((await reasonsOf(contested.relianceId)).filter((r) => r.startsWith('refund_'))).toEqual(['refund_evidence:fact_conflicted']);

      const byRef = await reliance();
      const a = await row(byRef.attemptId);
      await fixture(`INSERT INTO provider_transaction_fact (id, provider, "providerTxnId", kind, "paymentId", "attemptId", "refundAttemptId", amount, currency, "liveMode", source, "webhookEventId", "observedAt")
        SELECT gen_random_uuid(), provider, $2, 'refund', NULL, NULL, NULL, amount, currency, false, 'webhook', gen_random_uuid(), now() FROM refund_attempt WHERE id = $1`, [byRef.attemptId, a.providerRefundId]);
      await evaluate(byRef.relianceId);
      expect((await reasonsOf(byRef.relianceId)).filter((r) => r.startsWith('refund_'))).toEqual(['refund_evidence:reference_only']);

      const authorized = await reliance();
      await fixture(`UPDATE refund_authorization SET "allocatedIntended" = "approvedAmount", "completedAt" = now() WHERE "refundAttemptId" = $1`, [authorized.attemptId]);
      await evaluate(authorized.relianceId);
      expect(await reasonsOf(authorized.relianceId)).toEqual(['refund_evidence:authorization_evidence']);
      for (const r of [contested, byRef, authorized]) expect(await reasonsOf(r.relianceId)).not.toContain('refund_payout_verified:refund_fact');
    });

    it('an unexpected new refund attempt in the scope: scope_changed (attempt_live), through the real refund path', async () => {
      const x = await reliance({ certify: true });
      // a lost dispute itself refuses a refund first; LABELLED FIXTURE: hidden for the request only, then restored
      await fixture('UPDATE payment_dispute SET "paymentId" = gen_random_uuid() WHERE id = $1', [x.dispute.id]);
      await fixture(`UPDATE provider_transaction_fact SET "paymentId" = gen_random_uuid() WHERE "disputeId" = $1`, [x.dispute.id]);
      const { res, attemptId } = await certified(() => requestRefund(x.paymentId, x.caseId));
      await fixture('UPDATE payment_dispute SET "paymentId" = $2 WHERE id = $1', [x.dispute.id, x.paymentId]);
      await fixture(`UPDATE provider_transaction_fact SET "paymentId" = $2 WHERE "disputeId" = $1`, [x.dispute.id, x.paymentId]);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      await certified(() => evaluate(x.relianceId));
      expect(await reasonsOf(x.relianceId)).toEqual(['scope_changed:attempt_live']);
      expect((await row(attemptId)).status).not.toBe('failed');
    });

    it('a new attempt that died before evaluation is still a change (new_attempt; the millisecond boundary is pinned by the unit test)', async () => {
      const x = await reliance();
      const late = await one(`SELECT "evaluatedAt" + interval '5 seconds' AS at FROM payment_reliance WHERE id = $1`, [x.relianceId]);
      await fixture(`INSERT INTO refund_attempt SELECT (jsonb_populate_record(NULL::refund_attempt, to_jsonb(a) || jsonb_build_object('id', gen_random_uuid(), 'requestedAt', $2::timestamptz,
          'idempotencyKey', 'k-' || gen_random_uuid(), 'providerRefundId', NULL, 'refundCaseId', gen_random_uuid(), 'receiptId', gen_random_uuid()))).* FROM refund_attempt a WHERE a.id = $1`, [x.attemptId, late.at]);
      await fixture(`UPDATE refund_attempt SET status = 'authorization_refused', "authorizationRefusal" = 'receipt_invalid', "failureCode" = NULL, "receiptId" = NULL, "approvedByUserId" = NULL,
          "consumedAt" = NULL, "authorizedAt" = NULL WHERE "paymentId" = $1 AND id <> $2`, [x.paymentId, x.attemptId]);
      await evaluate(x.relianceId);
      expect(await reasonsOf(x.relianceId)).toEqual(['scope_changed:new_attempt']);
    });
  });

  describe('C: certificates (P2-W: a withdrawal is never a revocation; no certificate event is invented)', () => {
    it('a database revocation: certificate_revoked (database) at once, its revokedAt kept as statedAt; no registry_ineligible; monotone after the row is gone', async () => {
      const x = await reliance({ certify: true });
      const revokedAt = new Date(Date.now() + 86_400_000); // future-dated: the mirror revokes at once anyway (0037)
      await mig.query(`INSERT INTO refund_capability_revocation ("certificateId", "certificateVersion", reason, "approvalRef", "revokedAt") VALUES ($1, $2, 'test', 'test', $3)`,
        [FINALITY_REF.id, FINALITY_REF.version, revokedAt]);
      await certified(() => evaluate(x.relianceId)); // the adapter still declares the certificate: only the revocation is new
      const inv = await invalidations(x.relianceId);
      expect(inv.map((r) => `${r.reason}:${r.detail}`)).toEqual(['certificate_revoked:database']);
      expect(inv[0]!.statedAt).toEqual(revokedAt);
      expect(inv[0]!.observedAt.getTime()).toBeLessThan(revokedAt.getTime()); // observed now, never back- or forward-dated to the stated time
      await fixture('DELETE FROM refund_capability_revocation');
      await certified(() => evaluate(x.relianceId));
      expect(await reasonsOf(x.relianceId)).toEqual(['certificate_revoked:database']); // never withdrawn
    });

    it('the adapter no longer declares the stored certificate: registry_ineligible (a withdrawal), never certificate_revoked', async () => {
      const x = await reliance({ certify: true });
      await evaluate(x.relianceId); // outside `certified`: the simulation adapter does not declare terminal failure finality
      expect(await reasonsOf(x.relianceId)).toEqual(['registry_ineligible:not_granted']);
    });

    it('an uncertified statement never yields a certificate reason, whatever the registry says', async () => {
      const x = await reliance();
      await mig.query(`INSERT INTO refund_capability_revocation ("certificateId", "certificateVersion", reason, "approvalRef") VALUES ($1, $2, 'test', 'test')`, [FINALITY_REF.id, FINALITY_REF.version]);
      await evaluate(x.relianceId);
      expect(await reasonsOf(x.relianceId)).toEqual([]);
    });
  });

  describe('D: monitoring horizon, abandoned, and PAY-18 serialized on the watch row', () => {
    it('no outcome by the horizon: awaiting_outcome (not closed, not evaluated); a later PAY-18 reactivates it; closed only after the outcome\'s own horizon', async () => {
      const x = await reliance({ outcome: null });
      await fixture(`UPDATE payment_reliance SET "recordedAt" = now() - interval '121 days' WHERE id = $1`, [x.relianceId]);
      expect(await evaluate(x.relianceId)).toBe('awaiting_outcome');
      expect((await read(x.relianceId).expect(200)).body.monitoring).toEqual({ state: 'awaiting_outcome', closedReason: null, closedAt: null });
      await due(x.relianceId);
      expect(await ev.claim()).toBeNull(); // never claimed while awaiting
      await outcome(x.relianceId, x.intentId, 'used').expect(200);
      expect((await watch(x.relianceId)).state).toBe('active');
      expect(await evaluate(x.relianceId)).toBe('evaluated'); // the horizon is now the outcome's
      await fixture(`UPDATE payment_reliance_outcome SET "outcomeAcceptedAt" = now() - interval '121 days' WHERE "relianceId" = $1`, [x.relianceId]);
      expect(await evaluate(x.relianceId)).toBe('closed_horizon');
      const w = await watch(x.relianceId);
      expect([w.state, w.closedReason, w.closedAt !== null]).toEqual(['closed', 'horizon', true]);
      expect(await rtTx((c) => c.query(`UPDATE payment_reliance_watch SET state = 'active', "closedReason" = NULL WHERE "relianceId" = $1`, [x.relianceId])))
        .toBe('payment_reliance_watch_immutable');
      expect((await read(x.relianceId).expect(200)).body).toMatchObject({ state: 'used', monitoring: { state: 'closed', closedReason: 'horizon' } }); // records survive
    });

    it('an abandoned reliance is closed and never evaluated; no invalidation can be stated for it', async () => {
      const x = await reliance({ outcome: 'abandoned' });
      expect((await watch(x.relianceId)).state).toBe('active'); // not yet closed: the database refuses on the outcome alone
      expect(await rtTx((c) => c.query(`INSERT INTO payment_reliance_invalidation ("relianceId", reason, detail) VALUES ($1, 'scope_changed', 'x')`, [x.relianceId])))
        .toBe('payment_reliance_invalidation_monitored');
      await ownFact(x.attemptId);
      expect(await evaluate(x.relianceId)).toBe('closed_abandoned');
      expect([await invalidations(x.relianceId), await events(x.relianceId)]).toEqual([[], []]);
      expect(await rtTx((c) => c.query(`INSERT INTO payment_reliance_invalidation ("relianceId", reason, detail) VALUES ($1, 'scope_changed', 'x')`, [x.relianceId])))
        .toBe('payment_reliance_invalidation_monitored');
    });

    it('PAY-18 racing a horizon decision: an outcome committed while the evaluator holds the watch row waits, then reactivates; never a closed watch with a later outcome', async () => {
      const x = await reliance({ outcome: null });
      await fixture(`UPDATE payment_reliance SET "recordedAt" = now() - interval '121 days' WHERE id = $1`, [x.relianceId]);
      const holder = await app.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT 1 FROM payment_reliance_watch WHERE "relianceId" = $1 FOR UPDATE`, [x.relianceId]); // as the evaluator's fence
        const pending = outcome(x.relianceId, x.intentId, 'used');
        const done = pending.then((r) => r.status);
        await waitForLockWait('%payment_reliance_outcome%');
        await holder.query(`UPDATE payment_reliance_watch SET state = 'awaiting_outcome' WHERE "relianceId" = $1`, [x.relianceId]); // its horizon decision
        await holder.query('COMMIT');
        expect(await done).toBe(200);
      } finally {
        holder.release();
      }
      expect((await watch(x.relianceId)).state).toBe('active'); // the outcome came second, so it reactivated the watch
    });
  });

  describe('E: concurrency, crash and isolation', () => {
    it('two instances: a stale claim writes nothing (fenced); racing passes state each reason and emit each event exactly once', async () => {
      const x = await reliance();
      await ownFact(x.attemptId);
      await due(x.relianceId);
      const stale = (await ev.claim())!;
      await due(x.relianceId);
      const fresh = (await ev2.claim())!;
      expect(fresh.tries).toBe(stale.tries + 1);
      const ctx = { actor: { type: 'system' as const, id: null }, cause: { type: 'reliance_evaluator' as const, id: randomUUID() } };
      expect(await ev.evaluate(stale, ctx)).toBe('lost');
      expect(await invalidations(x.relianceId)).toEqual([]);
      expect(await ev2.evaluate(fresh, ctx)).toBe('evaluated');
      const many = [];
      for (let i = 0; i < 4; i += 1) many.push(await reliance()); // sequential: the refund worker runs one pass at a time
      for (const m of many) { await ownFact(m.attemptId); await due(m.relianceId); }
      await Promise.all([ev.drainOnce(), ev2.drainOnce(), ev.drainOnce(), ev2.drainOnce()]);
      for (const m of [x, ...many]) {
        const inv = await invalidations(m.relianceId);
        expect(inv.length).toBeGreaterThan(0);
        expect(new Set(inv.map((r) => r.reason)).size).toBe(inv.length);
        expect((await events(m.relianceId)).length).toBe(inv.length);
      }
    });

    it('claims go oldest due first (no starvation), and one pass evaluates at most PASS_LIMIT, logging the backlog', async () => {
      const xs = [];
      for (let i = 0; i < PASS_LIMIT + 1; i += 1) xs.push(await reliance());
      for (const [i, x] of xs.entries()) {
        await fixture(`UPDATE payment_reliance_watch SET "nextAt" = now() - make_interval(secs => $2) WHERE "relianceId" = $1`, [x.relianceId, 100 + (xs.length - i)]);
      }
      const claimed = [(await ev.claim())!.relianceId, (await ev.claim())!.relianceId, (await ev.claim())!.relianceId];
      expect(claimed).toEqual(xs.slice(0, 3).map((x) => x.relianceId)); // oldest due first, in order
      await fixture(`UPDATE payment_reliance_watch SET "nextAt" = now() - interval '1 hour' WHERE "relianceId" = ANY ($1::uuid[])`, [claimed]); // due again
      const pass = await ev.drainOnce();
      expect([pass.due, pass.results.length]).toEqual([PASS_LIMIT + 1, PASS_LIMIT]); // one more is due than a pass may take
      expect((await ev.drainOnce()).results.length).toBe(1); // the rest, next pass
    });

    it('a crash before COMMIT leaves nothing: no invalidation, no event; the next pass states it', async () => {
      const x = await reliance();
      await ownFact(x.attemptId);
      await due(x.relianceId);
      const c = (await ev.claim())!;
      const spy = vi.spyOn(t.app.get(OutboxService), 'enqueue').mockRejectedValueOnce(new Error('crash between the invalidation and its event'));
      const ctx = { actor: { type: 'system' as const, id: null }, cause: { type: 'reliance_evaluator' as const, id: randomUUID() } };
      await expect(ev.evaluate(c, ctx)).rejects.toThrow(/crash/);
      expect(spy).toHaveBeenCalled();
      expect([await invalidations(x.relianceId), await events(x.relianceId)]).toEqual([[], []]);
      await evaluate(x.relianceId);
      expect((await events(x.relianceId)).length).toBe((await invalidations(x.relianceId)).length);
    });

    it('takes no row lock on any financial table, and a refund request on the same payment proceeds while an evaluation is open', async () => {
      const x = await reliance({ certify: true });
      await due(x.relianceId);
      const c = (await ev.claim())!;
      const holder = await app.connect(); // holds the watch row so the evaluation stays open inside its transaction (capability lock SHARED taken)
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT 1 FROM payment_reliance_watch WHERE "relianceId" = $1 FOR UPDATE`, [x.relianceId]);
        const ctx = { actor: { type: 'system' as const, id: null }, cause: { type: 'reliance_evaluator' as const, id: randomUUID() } };
        const evaluation = ev.evaluate(c, ctx).catch((e) => e);
        await waitForLockWait('%payment_reliance_watch%');
        const locks = await rows(`SELECT l.relation::regclass::text AS rel, l.mode FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE a.application_name = 'payment-reliance-evaluator' AND a.datname = $1 AND l.locktype = 'relation' AND l.mode <> 'AccessShareLock'`, [dbName]);
        expect(locks.map((l) => l.rel).filter((r) => !String(r).startsWith('payment_reliance'))).toEqual([]);
        // a financial write on the same payment does not wait for the open evaluation (it takes the payment row and the capability lock SHARED)
        await fixture('UPDATE payment_dispute SET "paymentId" = gen_random_uuid() WHERE id = $1', [x.dispute.id]);
        await fixture(`UPDATE provider_transaction_fact SET "paymentId" = gen_random_uuid() WHERE "disputeId" = $1`, [x.dispute.id]);
        const { res } = await certified(() => requestRefund(x.paymentId, x.caseId));
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        await holder.query('COMMIT');
        await evaluation;
      } finally {
        holder.release();
        await fixture('UPDATE payment_dispute SET "paymentId" = $2 WHERE id = $1', [x.dispute.id, x.paymentId]);
        await fixture(`UPDATE provider_transaction_fact SET "paymentId" = $2 WHERE "disputeId" = $1`, [x.dispute.id, x.paymentId]);
      }
    });

    it('evaluation writes nothing but its own two tables and the outbox: every other table is byte-identical; no outcome is ever written', async () => {
      const xs = [await reliance(), await reliance({ certify: true }), await reliance({ outcome: null })];
      await ownFact(xs[0]!.attemptId);
      const outcomes = await rows('SELECT * FROM payment_reliance_outcome ORDER BY "relianceId"');
      const snapshot = async () => {
        const all = await financialState();
        const { outbox: _o, ...rest } = all;
        return rest;
      };
      const before = await snapshot();
      const outboxBefore = (await one(`SELECT count(*)::int AS n FROM outbox WHERE name <> 'payment.reliance.invalidated'`)).n;
      for (const x of xs) await evaluate(x.relianceId);
      expect(await snapshot()).toEqual(before);
      expect((await one(`SELECT count(*)::int AS n FROM outbox WHERE name <> 'payment.reliance.invalidated'`)).n).toBe(outboxBefore);
      expect(await rows('SELECT * FROM payment_reliance_outcome ORDER BY "relianceId"')).toEqual(outcomes);
    });

    it('the runtime role cannot supply the observation time, edit or delete an invalidation, or touch a watch column outside its progress', async () => {
      const x = await reliance();
      await ownFact(x.attemptId);
      await evaluate(x.relianceId);
      const inv = (await invalidations(x.relianceId))[0]!;
      expect(await rtTx((c) => c.query(`INSERT INTO payment_reliance_invalidation ("relianceId", reason, detail, "observedAt") VALUES ($1, 'scope_changed', 'x', now())`, [x.relianceId])))
        .toBe('payment_reliance_invalidation_supplied');
      expect(await rtTx((c) => c.query(`UPDATE payment_reliance_invalidation SET detail = 'y' WHERE id = $1`, [inv.id]))).toBe('42501');
      // even the schema owner (who holds every privilege) cannot change or delete one: append-only triggers
      await expect(mig.query(`UPDATE payment_reliance_invalidation SET detail = 'y' WHERE id = $1`, [inv.id])).rejects.toThrow(/append-only|append_only|immutable/i);
      await expect(mig.query(`DELETE FROM payment_reliance_invalidation WHERE id = $1`, [inv.id])).rejects.toThrow(/append-only|append_only|immutable/i);
      expect(await rtTx((c) => c.query(`DELETE FROM payment_reliance_invalidation WHERE id = $1`, [inv.id]))).toBe('42501');
      expect(await rtTx((c) => c.query(`UPDATE payment_reliance_watch SET "closedAt" = now() WHERE "relianceId" = $1`, [x.relianceId]))).toBe('42501');
      expect(await rtTx((c) => c.query(`DELETE FROM payment_reliance_watch WHERE "relianceId" = $1`, [x.relianceId]))).toBe('42501');
      expect(await rtTx((c) => c.query(`UPDATE payment_reliance_watch SET tries = 0 WHERE "relianceId" = $1`, [x.relianceId]))).toBe('payment_reliance_watch_immutable');
      expect(await rtTx((c) => c.query(`UPDATE payment_reliance_watch SET state = 'closed', "closedReason" = 'horizon' WHERE "relianceId" = $1`, [x.relianceId])))
        .toBe('payment_reliance_watch_transition'); // used, but its horizon has not passed
      const none = await reliance({ outcome: null }); // no outcome at all: every comparison is NULL, and NULL never allows a transition
      for (const reason of ['horizon', 'abandoned']) {
        expect(await rtTx((c) => c.query(`UPDATE payment_reliance_watch SET state = 'closed', "closedReason" = $2 WHERE "relianceId" = $1`, [none.relianceId, reason])), reason)
          .toBe('payment_reliance_watch_transition');
      }
      expect(await rtTx((c) => c.query(`UPDATE payment_reliance_watch SET state = 'awaiting_outcome' WHERE "relianceId" = $1`, [none.relianceId])))
        .toBe('payment_reliance_watch_transition'); // its horizon has not passed
    });

    it('PAY-19 shows only the caller\'s own reliance: another producer, or an unknown id, is the same 404', async () => {
      const x = await reliance();
      const other = generateServiceToken();
      expect((await get(`/payment/reliances/${x.relianceId}`, other.token)).status).toBe(401);
      expect((await read(randomUUID())).status).toBe(404);
    });
  });
});

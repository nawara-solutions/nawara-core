import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DbService, OutboxRelayService, generateServiceToken, kitMigrationsDir, runMigrations, type AuthClient, type AuthIdentity } from '@nawara/service-kit';
import { AttemptResolver } from '../src/attempts/attempt-resolver.js';
import type { PaymentConfig } from '../src/config/payment-config.js';
import { ownerAuthorityUnavailable, type OwnerCompanyAuthority, type VerifiedOwner } from '../src/disputes/owner-company.authority.js';
import { CaptureReconciler } from '../src/payments/capture-reconciler.js';
import { ExpirySweeper } from '../src/payments/expiry-sweeper.js';
import type { ProviderCapabilities } from '../src/providers/provider.port.js';
import { SimulationPaymentProvider } from '../src/providers/simulation-provider.js';
import { RefundFinalityService } from '../src/refunds/refund-finality.service.js';
import { RefundWorker } from '../src/refunds/refund-worker.js';
import { ReliancesModule } from '../src/reliances/reliances.module.js';
import { WebhookRetriever } from '../src/webhooks/webhook-retrier.js';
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
 * Core V2 R3-F2 M4b P0 (register PAY-17 to PAY-20; the Owner's GO of 2026-12-01; migration 0043). DORMANT reliance records: real PostgreSQL, two
 * Payment instances as the RUNTIME role, the simulation provider and the fake Auth receipt server. DEVELOPMENT AND SIMULATION ONLY.
 */
describeWithEnv('Core V2 R3-F2 M4b P0: dormant reliance records — real PostgreSQL, runtime role', ['TEST_DATABASE_ADMIN_URL'], (env) => {
  const suffix = randomBytes(4).toString('hex');
  const migRole = `m4bp0_mig_${suffix}`;
  const appRole = `m4bp0_app_${suffix}`;
  const dbName = `m4bp0_payment_${suffix}`;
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
  let narrow: TestApp; // billing-service holds only payment.reliance.record
  let ungranted: TestApp; // the routes are mounted, but billing-service holds none of their operations (as every policy today)
  let older: TestApp; // ReliancesModule is absent, as a Payment older than P0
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
  const unconfirmed = (bearer = 'owner-jwt', query = 'state=unconfirmed') => get(`/payment/admin/reliances?${query}`, bearer);
  const stored = async (intentId: string) => rows('SELECT * FROM payment_reliance WHERE "intentId" = $1', [intentId]);
  const answer = (r: { status: number; body: Row }) => [r.status, r.body.code, r.body.relianceReason];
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
  /** LABELLED FIXTURE: the attempt in `status`, with the columns that status requires (the CHECKs stay on). */
  const setStatus = (id: string, status: string) => fixture(
    `UPDATE refund_attempt SET status = $2, "failureCode" = CASE WHEN $2 = 'failed' THEN 'declined' END, "succeededFactId" = CASE WHEN $2 = 'succeeded' THEN gen_random_uuid() END,
       "authorizationRefusal" = CASE $2 WHEN 'authorization_expired' THEN 'receipt_expired' WHEN 'authorization_refused' THEN 'receipt_invalid' END,
       "completedAt" = CASE WHEN $2 IN ('succeeded', 'failed', 'discrepancy', 'authorization_expired', 'authorization_refused') THEN now() END,
       "receiptId" = CASE WHEN $2 NOT LIKE 'authorization_%' THEN gen_random_uuid() END, "approvedByUserId" = CASE WHEN $2 NOT LIKE 'authorization_%' THEN gen_random_uuid() END,
       "consumedAt" = CASE WHEN $2 NOT LIKE 'authorization_%' THEN now() END, "authorizedAt" = CASE WHEN $2 NOT LIKE 'authorization_%' THEN now() END
      WHERE id = $1`, [id, status]);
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
    const opts = (operations: string[], reliances = true) => ({
      reliances,
      databaseUrl: urlAs(appRole, appPw), authClient, ownerAuthority, migrationsDirs: [kitMigrationsDir, paymentMigrationsDir], refundWorker: false,
      tokens: [{ caller: 'billing-service', digest: billing.digest }, { caller: 'simulation-harness', digest: harness.digest }],
      env: {
        AUTH_SERVICE_URL: auth.url, AUTH_SERVICE_TOKEN: auth.token, PAYMENT_SIMULATION_PROVIDER: 'true',
        PAYMENT_SIMULATION_WEBHOOK_SECRET: 'm4b-p0-dormant-reliance-simulation-secret-000000000',
        PAYMENT_RATE_LIMIT_ATTEMPT_PER_MINUTE: '100000', PAYMENT_RATE_LIMIT_CREATE_PER_MINUTE: '100000',
        PAYMENT_SERVICE_POLICY: JSON.stringify({ callers: {
          'billing-service': { operations: ['payment.create', 'payment.read', 'payment.refund.create', ...operations], allowedPlatforms: [TEST_PLATFORM] },
          'simulation-harness': { operations: ['payment.simulation.resolve'], allowedPlatforms: [] },
        } }),
      },
    });
    const all = ['payment.reliance.record', 'payment.reliance.outcome', 'payment.reliance.read'];
    t = await createTestApp(opts(all));
    t2 = await createTestApp(opts(all));
    narrow = await createTestApp(opts(['payment.reliance.record']));
    ungranted = await createTestApp(opts([]));
    older = await createTestApp(opts([], false));
    worker = t.app.get(RefundWorker);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fixture('DELETE FROM refund_capability_revocation'); // LABELLED FIXTURE: a revocation is permanent
  });
  afterAll(async () => {
    await t?.app.close();
    await t2?.app.close();
    await narrow?.app.close();
    await ungranted?.app.close();
    await older?.app.close();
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

  describe('A: recording, replay and the stored statement', () => {
    it('an uncertified failure is recorded as not_final (finality is never required); 120 s; PAY-19 states it; no amount, Company or fingerprint', async () => {
      const x = await relied();
      const body = x.body();
      const res = await record(x.paymentId, body).expect(201);
      expect(res.headers['idempotent-replayed']).toBeUndefined();
      expect(Object.keys(res.body).sort()).toEqual(['attempts', 'contractVersion', 'evaluatedAt', 'intentId', 'relianceId', 'validUntil']);
      expect(res.body).toMatchObject({ contractVersion: 1, intentId: body.intentId, attempts: [{ refundAttemptId: x.attemptId, finality: 'not_final', finalityBasis: 'no_finality_record', certificate: null }] });
      expect(Date.parse(res.body.validUntil) - Date.parse(res.body.evaluatedAt)).toBe(120_000);
      expect((await read(res.body.relianceId).expect(200)).body).toEqual({ contractVersion: 1, relianceId: res.body.relianceId, intentId: body.intentId, state: 'recorded',
        outcomeAcceptedAt: null, evaluatedAt: res.body.evaluatedAt, validUntil: res.body.validUntil, expired: false }); // no `invalidations`: nothing re-evaluates
      const columns = (await rows(`SELECT column_name AS c FROM information_schema.columns WHERE table_name LIKE 'payment_reliance%'`)).map((r) => r.c as string);
      expect(columns.filter((c) => /amount|currency|company|fingerprint|content/i.test(c))).toEqual([]);
    });

    it('a certified failure is stated with its certificate; a later revocation never changes the replay, and a new intent states the revocation', async () => {
      const x = await relied({ certify: true });
      const body = x.body();
      const first = await certified(() => record(x.paymentId, body).expect(201));
      expect(first.body.attempts).toEqual([{ refundAttemptId: x.attemptId, finality: 'certified_final', finalityBasis: 'certified', certificate: { ...FINALITY_REF, expiresAt: null, status: 'in_force' } }]);
      await mig.query(`INSERT INTO refund_capability_revocation ("certificateId", "certificateVersion", reason, "approvalRef") VALUES ($1, $2, 'test', 'test')`, [FINALITY_REF.id, FINALITY_REF.version]);
      const replay = await record(x.paymentId, body, t2).expect(200);
      expect([replay.headers['idempotent-replayed'], replay.body]).toEqual(['true', first.body]);
      const fresh = await certified(() => record(x.paymentId, x.body()).expect(201)); // the scope is still clean: certification is never required
      expect(fresh.body.attempts[0]).toMatchObject({ finality: 'not_final', finalityBasis: 'certificate_not_in_force', certificate: { status: 'revoked' } });
    });

    it('the statement\'s validity ends at the earliest certificate expiry it rests on (the database recomputes it)', async () => {
      const x = await relied({ certify: true });
      const at = async (expiry: string | null, finality = 'certified_final', validUntil = 'LEAST(e.at + interval \'120 seconds\', $4::timestamptz)') => rtTx(async (c) => {
        const r = (await c.query(`WITH e AS (SELECT date_trunc('milliseconds', clock_timestamp()) AS at)
          INSERT INTO payment_reliance ("intentId", "paymentId", "disputeId", effect, attempts, "evaluatedAt", "validUntil")
          SELECT gen_random_uuid(), $1, $2, 'recovery_obligation', ARRAY[$3::uuid], e.at, ${validUntil} FROM e RETURNING id`, [x.paymentId, x.dispute.id, x.attemptId, expiry])).rows[0];
        await c.query(`INSERT INTO payment_reliance_attempt VALUES ($1, $2, $3, $4, 'synthetic-cert', 1, $5, $6)`,
          [r.id, x.attemptId, finality, finality === 'certified_final' ? 'certified' : 'certificate_not_in_force', expiry, finality === 'certified_final' ? 'in_force' : 'expired']);
      });
      const soon = new Date(Date.now() + 30_000).toISOString();
      expect(await at(soon)).toBe('accepted');
      expect(await at(soon, 'certified_final', `e.at + interval '120 seconds' + ($4::timestamptz - $4::timestamptz)`)).toBe('payment_reliance_valid_until');
      expect(await at(soon, 'not_final')).toBe('payment_reliance_valid_until'); // only a certified statement shortens it
      expect(await at(soon, 'not_final', `e.at + interval '120 seconds' + ($4::timestamptz - $4::timestamptz)`)).toBe('accepted');
    });

    it('through the API: an expiring certificate the registry does not know shortens nothing; one a certified statement rests on caps validUntil', async () => {
      const x = await submitted();
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const c = { id: `synthetic-${randomUUID().slice(0, 8)}`, version: 1, providerId: 'simulation', scope: 'simulation', issuedAt: '2026-11-24T00:00:00.000Z', expiresAt,
        grants: { terminalFailureFinality: { observations: ['dispatch_rejected', 'provider_failed'] } } };
      const content = JSON.stringify(c);
      const fingerprint = createHash('sha256').update(content).digest('hex');
      await mig.query(`INSERT INTO refund_capability_certificate (id, version, fingerprint, "providerId", scope, "issuedAt", "expiresAt", "failureObservations", content, "approvalRef")
        VALUES ($1, 1, $2, 'simulation', 'simulation', $3, $4, $5, $6, 'SYNTHETIC TEST FIXTURE')`, [c.id, fingerprint, c.issuedAt, expiresAt, ['dispatch_rejected', 'provider_failed'], content]);
      expect(await rtTx(async (q) => {
        await q.query(`INSERT INTO refund_attempt_failure_finality ("refundAttemptId", "paymentId", "captureFactId", provider, "idempotencyKey", observation, "observationSource",
            "failureCode", "certificateId", "certificateVersion", "certificateFingerprint", "recordedAt")
          SELECT a.id, a."paymentId", a."captureFactId", a.provider, a.id::text, 'provider_failed', 'status_check', 'declined', $2, 1, $3, now() FROM refund_attempt a WHERE a.id = $1`, [x.attemptId, c.id, fingerprint]);
        await q.query(`UPDATE refund_attempt SET status = 'failed', "failureCode" = 'declined', "completedAt" = now() WHERE id = $1`, [x.attemptId]);
      })).toBe('accepted');
      const d = await lose(x.paymentId);
      const res = await record(x.paymentId, { intentId: randomUUID(), disputeId: d.id, effect: 'recovery_obligation', captureFactId: null, attempts: [x.attemptId] }).expect(201);
      // the code registry does not know this certificate, so the statement is not_final (fail closed) and does not shorten the validity
      expect(res.body.attempts[0]).toMatchObject({ finality: 'not_final', finalityBasis: 'registry_not_final', certificate: { id: c.id, expiresAt, status: 'in_force' } });
      expect(Date.parse(res.body.validUntil) - Date.parse(res.body.evaluatedAt)).toBe(120_000);
      // the same certificate, were the registry to certify it (a stubbed statement: no reviewed certificate expires)
      vi.spyOn(t.app.get(RefundFinalityService), 'finalityOf').mockResolvedValue({ state: 'none', finality: 'certified_final', finalityBasis: 'certified',
        certificate: { id: c.id, version: 1, expiresAt, status: 'in_force' } });
      const capped = await record(x.paymentId, { intentId: randomUUID(), disputeId: d.id, effect: 'recovery_obligation', captureFactId: null, attempts: [x.attemptId] }).expect(201);
      expect(capped.body.validUntil).toBe(expiresAt);
    });

    it('the same intent with any other content is reliance_conflict, and nothing changes', async () => {
      const x = await relied();
      const y = await relied();
      const body = x.body();
      const first = (await record(x.paymentId, body).expect(201)).body;
      const others: Array<[string, Row]> = [
        [x.paymentId, { ...body, effect: 'recovery_obligation' }], [x.paymentId, { ...body, captureFactId: null }], [x.paymentId, { ...body, attempts: [] }],
        [x.paymentId, { ...body, disputeId: y.dispute.id }], [y.paymentId, y.body({ intentId: body.intentId })],
      ];
      for (const [pid, b] of others) expect(answer(await record(pid, b)), JSON.stringify(b)).toEqual([409, 'reliance_conflict', undefined]);
      expect((await record(x.paymentId, body).expect(200)).body).toEqual(first);
      expect(await stored(body.intentId)).toHaveLength(1);
    });

    it('malformed bodies and ids are refused; nothing is stored', async () => {
      const x = await relied();
      const bad: Row[] = [{}, x.body({ amount: 1 }), x.body({ effect: 'refund' }), x.body({ intentId: 'x' }), x.body({ attempts: [x.attemptId, x.attemptId] }), x.body({ attempts: 'x' }),
        x.body({ attempts: Array.from({ length: 101 }, () => randomUUID()) }), x.body({ captureFactId: undefined }), x.body({ companyId: COMPANY })];
      const before = (await one('SELECT count(*)::int AS n FROM payment_reliance')).n;
      for (const b of bad) expect(answer(await record(x.paymentId, b)), JSON.stringify(b).slice(0, 100)).toEqual([400, 'invalid_reliance_request', undefined]);
      const r = (await record(x.paymentId, x.body()).expect(201)).body;
      for (const value of ['recorded', 'open', '']) expect(answer(await outcome(r.relianceId, r.intentId, value))).toEqual([400, 'invalid_reliance_request', undefined]);
      expect((await one('SELECT count(*)::int AS n FROM payment_reliance')).n).toBe(before + 1);
    });
  });

  describe('B: ownership, isolation and authorization', () => {
    it('another producer\'s payment and reliance are the same 404 as unknown ones, before any replay, conflict or refusal answer', async () => {
      const x = await relied();
      const body = x.body();
      const r = (await record(x.paymentId, body).expect(201)).body;
      const unknown = (await record(randomUUID(), body)).body;
      await fixture(`UPDATE payment SET producer = 'other-service' WHERE id = $1`, [x.paymentId]); // LABELLED FIXTURE: another producer's payment
      for (const b of [body, { ...body, effect: 'recovery_obligation' }, x.body({ attempts: [] })]) {
        const res = await record(x.paymentId, b);
        expect([res.status, res.body.code, res.body.message]).toEqual([404, 'not_found', unknown.message]);
      }
      expect(answer(await outcome(r.relianceId, r.intentId, 'used'))).toEqual([404, 'not_found', undefined]);
      expect(answer(await read(r.relianceId))).toEqual([404, 'not_found', undefined]);
      expect(answer(await read(randomUUID()))).toEqual([404, 'not_found', undefined]);
      expect(await rows('SELECT 1 FROM payment_reliance_outcome WHERE "relianceId" = $1', [r.relianceId])).toEqual([]);
    });

    it('intent ids are per producer: another producer\'s same id neither conflicts nor shows', async () => {
      const x = await relied();
      const y = await relied();
      const intentId = randomUUID();
      await record(y.paymentId, y.body({ intentId })).expect(201);
      await fixture(`WITH p AS (UPDATE payment SET producer = 'other-service' WHERE id = $1) UPDATE payment_reliance SET producer = 'other-service' WHERE "intentId" = $2`, [y.paymentId, intentId]);
      await record(x.paymentId, x.body({ intentId })).expect(201);
      expect((await stored(intentId)).map((r) => r.producer).sort()).toEqual(['billing-service', 'other-service']);
    });

    it('a dispute, capture or attempt of another payment (another Company\'s too) is never accepted', async () => {
      const x = await relied();
      const y = await relied({ companyId: COMPANY2 });
      expect(answer(await record(x.paymentId, x.body({ disputeId: y.dispute.id })))).toEqual([404, 'not_found', undefined]);
      expect(answer(await record(x.paymentId, x.body({ disputeId: randomUUID() })))).toEqual([404, 'not_found', undefined]);
      expect(answer(await record(x.paymentId, x.body({ captureFactId: y.dispute.captureFactId })))).toEqual([409, 'reliance_scope_not_clean', 'capture_mismatch']);
      for (const attempts of [[y.attemptId], [x.attemptId, y.attemptId], [x.attemptId, randomUUID()]]) {
        expect(answer(await record(x.paymentId, x.body({ attempts })))).toEqual([409, 'reliance_scope_not_clean', 'attempts_mismatch']);
      }
    });

    it('each route needs its own operation: 401 without a service token, 403 without the grant; none implies another', async () => {
      const x = await relied();
      const r = (await record(x.paymentId, x.body(), narrow).expect(201)).body; // `narrow` holds record only
      expect(answer(await outcome(r.relianceId, r.intentId, 'used', narrow))).toEqual([403, 'operation_not_permitted', undefined]);
      expect((await get(`/payment/reliances/${r.relianceId}`, billing.token, narrow)).status).toBe(403);
      for (const call of [(b: string) => record(x.paymentId, x.body(), t, b), (b: string) => outcome(r.relianceId, r.intentId, 'used', t, b), (b: string) => read(r.relianceId, b)]) {
        expect((await call(harness.token)).status).toBe(403);
        for (const b of ['owner-jwt', 'buyer-jwt', 'nope']) expect((await call(b)).status, b).toBe(401);
      }
      expect((await request(t.app.getHttpServer()).get(`/payment/reliances/${r.relianceId}`)).status).toBe(401);
      expect((await read(r.relianceId)).body.state).toBe('recorded');
    });

    it('production refusal: without refunds, or in production, the module provides nothing', () => {
      const config = t.config;
      expect(ReliancesModule.register(config).controllers).toHaveLength(2);
      const { refunds: _refunds, ...withoutRefunds } = config;
      for (const c of [withoutRefunds, { ...config, isProduction: true }]) expect(ReliancesModule.register(c as PaymentConfig)).toEqual({ module: ReliancesModule });
    });
  });

  describe('C: the scope Payment derives itself', () => {
    it('the dispute must be lost; the attempts must be exactly the failed ones; a live attempt refuses; each refusal stores nothing and can be retried', async () => {
      const x = await submitted();
      const d = await lose(x.paymentId, 'opened');
      const body = { intentId: randomUUID(), disputeId: d.id, effect: 'recovery_obligation', captureFactId: null, attempts: [x.attemptId] };
      expect(answer(await record(x.paymentId, body))).toEqual([409, 'reliance_scope_not_clean', 'dispute_not_lost']);
      const lost = await relied();
      expect(answer(await record(lost.paymentId, lost.body({ attempts: [] })))).toEqual([409, 'reliance_scope_not_clean', 'attempts_mismatch']);
      for (const status of ['authorization_pending', 'authorized', 'dispatching', 'submitted', 'unknown', 'succeeded', 'discrepancy']) {
        await setStatus(lost.attemptId, status);
        expect(answer(await record(lost.paymentId, lost.body())), status).toEqual([409, 'reliance_scope_not_clean', 'attempt_live']);
      }
      for (const status of ['authorization_expired', 'authorization_refused']) { // dead, outside the cleared set
        await setStatus(lost.attemptId, status);
        expect(answer(await record(lost.paymentId, lost.body())), status).toEqual([409, 'reliance_scope_not_clean', 'attempts_mismatch']);
        await record(lost.paymentId, lost.body({ attempts: [] })).expect(201);
      }
      await setStatus(lost.attemptId, 'failed');
      const intentId = randomUUID();
      expect(answer(await record(lost.paymentId, lost.body({ intentId, attempts: [] })))).toEqual([409, 'reliance_scope_not_clean', 'attempts_mismatch']);
      expect(await stored(intentId)).toEqual([]);
      await record(lost.paymentId, lost.body({ intentId })).expect(201); // a refusal consumed nothing
    });

    it('refund evidence on the scope refuses, and unresolved evidence after the failure refuses', async () => {
      const x = await relied();
      const a = await row(x.attemptId);
      const insertFact = (kindRef: string, bound: boolean) => fixture(
        `INSERT INTO provider_transaction_fact (id, provider, "providerTxnId", kind, "paymentId", "attemptId", "refundAttemptId", amount, currency, "liveMode", source, "webhookEventId", "observedAt")
         SELECT gen_random_uuid(), provider, $2, 'refund', CASE WHEN $3 THEN "paymentId" END, CASE WHEN $3 THEN "capturedAttemptId" END, CASE WHEN $3 THEN id END, amount, currency, false, 'webhook', gen_random_uuid(), now()
           FROM refund_attempt WHERE id = $1`, [x.attemptId, kindRef, bound]); // LABELLED FIXTURE
      await insertFact(a.providerRefundId, false); // an unmatched fact under the attempt's own reference
      expect(answer(await record(x.paymentId, x.body()))).toEqual([409, 'reliance_scope_not_clean', 'failure_evidence_unresolved']);
      await insertFact(`bound-${randomUUID()}`, true); // a fact of the attempt itself
      expect(answer(await record(x.paymentId, x.body()))).toEqual([409, 'reliance_scope_not_clean', 'refund_evidence']);
    });

    it('a completed authorization alone is refund evidence', async () => {
      const x = await relied();
      await fixture(`UPDATE refund_authorization SET "allocatedIntended" = "approvedAmount", "completedAt" = now() WHERE "refundAttemptId" = $1`, [x.attemptId]);
      expect(answer(await record(x.paymentId, x.body()))).toEqual([409, 'reliance_scope_not_clean', 'refund_evidence']);
    });

    it('a pending or associated provider fact alone, and an allocation alone, are refund evidence', async () => {
      const x = await relied();
      const z = await one('SELECT * FROM refund_authorization WHERE "refundAttemptId" = $1', [x.attemptId]);
      const id = randomUUID();
      await fixture(`INSERT INTO provider_fact_association (id, "factId", "targetType", "paymentId", "refundAuthorizationId", "companyId", "requestedByUserId", "idempotencyKey", "receiptDigest")
        VALUES ($1, gen_random_uuid(), 'refund_authorization', $2, $3, $4, $5, $6, repeat('0', 64))`, [id, x.paymentId, z.id, COMPANY, OWNER, `k-${id}`]); // LABELLED FIXTURE
      expect(answer(await record(x.paymentId, x.body()))).toEqual([409, 'reliance_scope_not_clean', 'refund_evidence']);
      await fixture(`UPDATE provider_fact_association SET status = 'associated', "receiptId" = gen_random_uuid(), "approvedByUserId" = "requestedByUserId", "associatedAt" = now() WHERE id = $1`, [id]);
      expect(answer(await record(x.paymentId, x.body()))).toEqual([409, 'reliance_scope_not_clean', 'refund_evidence']);
      await fixture('DELETE FROM provider_fact_association WHERE id = $1', [id]);
      await record(x.paymentId, x.body()).expect(201); // the control: nothing else refuses
      await fixture(`INSERT INTO refund_allocation ("factId", "refundAuthorizationId", "paymentId", "refundAttemptId", amount, currency, intended, excess)
        VALUES (gen_random_uuid(), $1, $2, $3, 100, 'TND', 100, 0)`, [z.id, x.paymentId, x.attemptId]);
      expect(answer(await record(x.paymentId, x.body()))).toEqual([409, 'reliance_scope_not_clean', 'refund_evidence']);
    });

    it('the movement rule: a late capture has its own attempts only; a settling loss may also name a capture-specific failed attempt (unrouted)', async () => {
      const x = await relied();
      await fixture(`UPDATE refund_attempt SET "captureSpecific" = true, "captureFactId" = gen_random_uuid() WHERE id = $1`, [x.attemptId]); // LABELLED FIXTURE: another capture's
      await record(x.paymentId, x.body({ attempts: [] })).expect(201); // not derived
      await record(x.paymentId, x.body()).expect(201); // named: it joins the scope
      await setStatus(x.attemptId, 'submitted');
      expect(answer(await record(x.paymentId, x.body()))).toEqual([409, 'reliance_scope_not_clean', 'attempt_live']); // and is checked like any other
      await setStatus(x.attemptId, 'failed');
      await fixture(`UPDATE payment_dispute SET "captureBasis" = 'late_capture' WHERE id = $1`, [x.dispute.id]);
      expect(answer(await record(x.paymentId, x.body()))).toEqual([409, 'reliance_scope_not_clean', 'attempts_mismatch']);
      await record(x.paymentId, x.body({ attempts: [] })).expect(201);
      await fixture(`UPDATE refund_attempt SET "captureFactId" = $2 WHERE id = $1`, [x.attemptId, x.dispute.captureFactId]);
      await record(x.paymentId, x.body()).expect(201);
      expect(answer(await record(x.paymentId, x.body({ attempts: [] })))).toEqual([409, 'reliance_scope_not_clean', 'attempts_mismatch']);
    });
  });

  describe('D: outcomes, expired and superseded intents', () => {
    it('the first outcome is final: repeated it answers itself, another is a conflict; the intent must match', async () => {
      const x = await relied();
      for (const [first, second, effect] of [['used', 'abandoned', 'direct_chargeback_write_off'], ['abandoned', 'used', 'recovery_obligation']] as const) {
        const r = (await record(x.paymentId, x.body({ effect })).expect(201)).body;
        expect(answer(await outcome(r.relianceId, randomUUID(), first))).toEqual([404, 'not_found', undefined]);
        const done = await outcome(r.relianceId, r.intentId, first).expect(200);
        expect([done.headers['idempotent-replayed'], done.body.state, done.body.outcomeAcceptedAt !== null]).toEqual([undefined, first, true]);
        const again = await outcome(r.relianceId, r.intentId, first, t2).expect(200);
        expect([again.headers['idempotent-replayed'], again.body.outcomeAcceptedAt]).toEqual(['true', done.body.outcomeAcceptedAt]);
        expect(answer(await outcome(r.relianceId, r.intentId, second))).toEqual([409, 'reliance_outcome_conflict', undefined]);
        expect((await read(r.relianceId)).body).toMatchObject({ state: first, outcomeAcceptedAt: done.body.outcomeAcceptedAt });
      }
    });

    it('an expired statement: the replay never renews it, its outcome is still accepted, and nothing resolves it by time', async () => {
      const x = await relied();
      const body = x.body();
      const r = (await record(x.paymentId, body).expect(201)).body;
      await fixture(`UPDATE payment_reliance SET "evaluatedAt" = "evaluatedAt" - interval '1 hour', "validUntil" = "validUntil" - interval '1 hour', "recordedAt" = "recordedAt" - interval '1 hour' WHERE id = $1`, [r.relianceId]);
      expect((await read(r.relianceId)).body).toMatchObject({ state: 'recorded', expired: true });
      const replay = await record(x.paymentId, body).expect(200);
      expect(Date.parse(r.validUntil) - Date.parse(replay.body.validUntil)).toBe(3_600_000); // the stored one, never a new one
      expect((await outcome(r.relianceId, r.intentId, 'used').expect(200)).body).toMatchObject({ state: 'used', expired: true });
    });

    it('a successor may be recorded before its predecessor is abandoned, but only one reliance of a dispute\'s effect is ever used', async () => {
      const x = await relied();
      const old = (await record(x.paymentId, x.body()).expect(201)).body;
      const next = (await record(x.paymentId, x.body()).expect(201)).body;
      expect((await read(old.relianceId)).body.state).toBe('recorded'); // the successor changed nothing
      await outcome(next.relianceId, next.intentId, 'used').expect(200);
      expect(answer(await outcome(old.relianceId, old.intentId, 'used'))).toEqual([409, 'reliance_outcome_conflict', undefined]);
      expect((await read(old.relianceId)).body.state).toBe('recorded');
      await outcome(old.relianceId, old.intentId, 'abandoned').expect(200);
      const other = (await record(x.paymentId, x.body({ effect: 'recovery_obligation' })).expect(201)).body; // another effect is independent
      await outcome(other.relianceId, other.intentId, 'used').expect(200);
    });
  });

  describe('E: concurrency, crash and unknown COMMIT', () => {
    it('concurrent identical requests on two instances record one reliance; different content or another payment conflicts', async () => {
      const x = await relied();
      const y = await relied();
      const body = x.body();
      const same = await Promise.all(Array.from({ length: 8 }, (_, i) => record(x.paymentId, body, i % 2 ? t : t2)));
      expect(same.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
      expect(new Set(same.map((r) => JSON.stringify(r.body))).size).toBe(1);
      const b2 = x.body();
      const mixed = await Promise.all([record(x.paymentId, b2), record(x.paymentId, { ...b2, effect: 'recovery_obligation' }, t2)]);
      expect(mixed.map((r) => r.status).sort()).toEqual([201, 409]);
      const shared = randomUUID();
      const crossed = await Promise.all([record(x.paymentId, x.body({ intentId: shared })), record(y.paymentId, y.body({ intentId: shared }), t2)]);
      expect(crossed.map((r) => [r.status, r.body.code]).sort()).toEqual([[201, undefined], [409, 'reliance_conflict']]);
      for (const id of [body.intentId, b2.intentId, shared]) expect(await stored(id)).toHaveLength(1);
    });

    it('two payments with one intent id, deterministically: the second waits for the first commit and is a conflict', async () => {
      const x = await relied();
      const y = await relied();
      const intentId = randomUUID();
      const c = await app.connect();
      try {
        await c.query('BEGIN');
        const r = (await c.query(`WITH e AS (SELECT date_trunc('milliseconds', clock_timestamp()) AS at)
          INSERT INTO payment_reliance ("intentId", "paymentId", "disputeId", effect, attempts, "evaluatedAt", "validUntil")
          SELECT $1, $2, $3, 'recovery_obligation', ARRAY[$4::uuid], e.at, e.at + interval '120 seconds' FROM e RETURNING id`, [intentId, x.paymentId, x.dispute.id, x.attemptId])).rows[0];
        await c.query(`INSERT INTO payment_reliance_attempt ("relianceId", "refundAttemptId", finality, "finalityBasis") VALUES ($1, $2, 'not_final', 'no_finality_record')`, [r.id, x.attemptId]);
        const pending = record(y.paymentId, y.body({ intentId })).then((res) => res);
        await waitForLockWait('%INSERT INTO payment_reliance %');
        await c.query('COMMIT');
        expect(answer(await pending)).toEqual([409, 'reliance_conflict', undefined]);
      } finally {
        c.release();
      }
      expect((await stored(intentId)).map((r) => r.paymentId)).toEqual([x.paymentId]);
    });

    it('concurrent outcomes: exactly one is final, and one `used` per dispute and effect', async () => {
      const x = await relied();
      const a = (await record(x.paymentId, x.body()).expect(201)).body;
      const b = (await record(x.paymentId, x.body()).expect(201)).body;
      const same = await Promise.all([outcome(a.relianceId, a.intentId, 'used'), outcome(b.relianceId, b.intentId, 'used', t2), outcome(a.relianceId, a.intentId, 'used', t2)]);
      const used = await rows(`SELECT "relianceId" FROM payment_reliance_outcome WHERE "disputeId" = $1 AND outcome = 'used'`, [x.dispute.id]);
      expect(used).toHaveLength(1);
      expect(same.map((r) => r.status)).toEqual(used[0]!.relianceId === a.relianceId ? [200, 409, 200] : [409, 200, 409]);
      const c = (await record(x.paymentId, x.body({ effect: 'recovery_obligation' })).expect(201)).body;
      const raced = await Promise.all([outcome(c.relianceId, c.intentId, 'used'), outcome(c.relianceId, c.intentId, 'abandoned', t2)]);
      expect(raced.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await read(c.relianceId)).body.state).toBe(raced[0]!.status === 200 ? 'used' : 'abandoned');
    });

    it('a crash before COMMIT stores nothing; the retry records it', async () => {
      const x = await relied();
      const body = x.body();
      await admin.query(`CREATE FUNCTION m4bp0_inject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`);
      await admin.query('CREATE TRIGGER zz_m4bp0_inject BEFORE INSERT ON payment_reliance_attempt FOR EACH ROW EXECUTE FUNCTION m4bp0_inject()');
      try {
        expect((await record(x.paymentId, body)).status).toBe(500);
      } finally {
        await admin.query('DROP TRIGGER zz_m4bp0_inject ON payment_reliance_attempt');
        await admin.query('DROP FUNCTION m4bp0_inject()');
      }
      expect(await stored(body.intentId)).toEqual([]);
      await record(x.paymentId, body, t2).expect(201);
    });

    it('an unknown COMMIT (committed, the answer lost) is resolved by repeating the request, for PAY-17 and PAY-18', async () => {
      const x = await relied();
      const body = x.body();
      const db = t.app.get(DbService);
      const tx = db.tx.bind(db);
      vi.spyOn(db, 'tx').mockImplementationOnce((async (fn: Parameters<typeof tx>[0]) => { await tx(fn); throw new Error('connection lost after COMMIT'); }) as typeof db.tx);
      expect((await record(x.paymentId, body)).status).toBe(500);
      const [kept] = await stored(body.intentId);
      const replay = await record(x.paymentId, body, t2).expect(200);
      expect([replay.body.relianceId, replay.headers['idempotent-replayed']]).toEqual([kept!.id, 'true']);
      const query = db.query.bind(db);
      vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
        const r = await query(sql, params);
        if (sql.includes('INSERT INTO payment_reliance_outcome')) throw new Error('connection lost after COMMIT');
        return r;
      }) as typeof db.query);
      expect((await outcome(kept!.id, body.intentId, 'abandoned')).status).toBe(500);
      vi.restoreAllMocks();
      expect((await outcome(kept!.id, body.intentId, 'abandoned')).headers['idempotent-replayed']).toBe('true');
      expect(answer(await outcome(kept!.id, body.intentId, 'used'))).toEqual([409, 'reliance_outcome_conflict', undefined]);
    });

    it('a revocation being written is waited for, and the statement says so (the capability lock, last)', async () => {
      const x = await relied({ certify: true });
      const c = await mig.connect();
      try {
        await c.query('BEGIN');
        await c.query(`INSERT INTO refund_capability_revocation ("certificateId", "certificateVersion", reason, "approvalRef") VALUES ($1, $2, 'test', 'test')`, [FINALITY_REF.id, FINALITY_REF.version]);
        await certified(async () => {
          const pending = record(x.paymentId, x.body()).then((res) => res);
          await waitForLockWait('%pg_advisory_xact_lock_shared%');
          const before = (await c.query<{ at: Date }>(`SELECT date_trunc('milliseconds', clock_timestamp()) AS at`)).rows[0]!.at;
          await c.query('COMMIT');
          const { body } = await pending;
          expect(body.attempts[0]).toMatchObject({ finality: 'not_final', certificate: { status: 'revoked' } });
          expect(Date.parse(body.evaluatedAt)).toBeGreaterThanOrEqual(before.getTime()); // evaluated after the wait, never dated before what it states
        });
      } finally {
        c.release();
      }
    });

    it('a change being written to a scope attempt is waited for and seen', async () => {
      const x = await relied();
      const c = await admin.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica'); // LABELLED FIXTURE
        await c.query(`UPDATE refund_attempt SET status = 'discrepancy' WHERE id = $1`, [x.attemptId]);
        const pending = record(x.paymentId, x.body()).then((res) => res);
        await waitForLockWait('%FROM refund_attempt%FOR UPDATE%');
        await c.query('COMMIT');
        expect(answer(await pending)).toEqual([409, 'reliance_scope_not_clean', 'attempt_live']);
      } finally {
        c.release();
      }
    });
  });

  describe('F: PAY-20, the Owner\'s list of unconfirmed reliances', () => {
    const age = (id: string, minutes: number) => fixture(`UPDATE payment_reliance SET "recordedAt" = now() - make_interval(secs => $2) WHERE id = $1`, [id, minutes * 60]); // LABELLED FIXTURE
    const ids = async (bearer = 'owner-jwt') => ((await unconfirmed(bearer, 'state=unconfirmed&limit=200').expect(200)).body.items as Row[]).map((i) => i.relianceId as string);

    it('lists only the Owner\'s Company\'s reliances without an outcome after 15 minutes; only an outcome removes one; paging is complete', async () => {
      const x = await relied();
      const y = await relied({ companyId: COMPANY2 });
      const [a, b, young] = [(await record(x.paymentId, x.body()).expect(201)).body, (await record(x.paymentId, x.body()).expect(201)).body, (await record(x.paymentId, x.body()).expect(201)).body];
      const theirs = (await record(y.paymentId, y.body()).expect(201)).body;
      await age(a.relianceId, 16); await age(b.relianceId, 60 * 24 * 365); await age(young.relianceId, 14); await age(theirs.relianceId, 16);
      const mine = await ids();
      expect(mine).toEqual(expect.arrayContaining([a.relianceId, b.relianceId]));
      for (const id of [young.relianceId, theirs.relianceId]) expect(mine).not.toContain(id);
      expect(await ids('owner2-jwt')).toEqual([theirs.relianceId]);
      const paged: string[] = [];
      for (let after = ''; ;) {
        const page = (await unconfirmed('owner-jwt', `state=unconfirmed&limit=1${after}`).expect(200)).body.items as Row[];
        if (page.length === 0) break;
        expect(Object.keys(page[0]!).sort()).toEqual(['disputeId', 'effect', 'intentId', 'paymentId', 'recordedAt', 'relianceId', 'validUntil']);
        paged.push(page[0]!.relianceId);
        after = `&after=${page[0]!.relianceId}`;
      }
      expect(paged).toEqual(mine);
      await outcome(a.relianceId, a.intentId, 'abandoned').expect(200);
      expect(await ids()).toEqual(mine.filter((id) => id !== a.relianceId));
    });

    it('only a live Owner: a service, a member, a mismatched authority and an unavailable one are refused; bad queries are 400', async () => {
      for (const [bearer, status] of [[billing.token, 403], ['buyer-jwt', 403], ['mismatch-jwt', 403], ['down-jwt', 503], ['nope', 401]] as const) {
        expect((await unconfirmed(bearer)).status, bearer.slice(0, 8)).toBe(status);
      }
      for (const query of ['', 'state=recorded', 'state=unconfirmed&limit=0', 'state=unconfirmed&limit=201', 'state=unconfirmed&limit=x', 'state=unconfirmed&after=x']) {
        expect(answer(await unconfirmed('owner-jwt', query)), query).toEqual([400, 'invalid_reliance_request', undefined]);
      }
    });
  });

  describe('G: the database guards, as the runtime role', () => {
    const insert = (c: pg.PoolClient, x: Row, over: Row = {}) => {
      const v: Row = { producer: null, paymentId: x.paymentId, disputeId: x.dispute.id, captureFactId: x.dispute.captureFactId, attempts: [x.attemptId], shift: '0 seconds', span: '120 seconds', ...over };
      return c.query(`INSERT INTO payment_reliance ("intentId", producer, "paymentId", "disputeId", effect, "captureFactId", attempts, "evaluatedAt", "validUntil")
        SELECT gen_random_uuid(), $1, $2, $3, 'recovery_obligation', $4, $5::uuid[], e.at, e.at + $7::interval
          FROM (SELECT date_trunc('milliseconds', clock_timestamp()) + $6::interval AS at) e RETURNING id`,
      [v.producer, v.paymentId, v.disputeId, v.captureFactId, v.attempts, v.shift, v.span]).then((r) => r.rows[0].id as string);
    };
    const state = (c: pg.PoolClient, id: string, attemptId: string) =>
      c.query(`INSERT INTO payment_reliance_attempt ("relianceId", "refundAttemptId", finality, "finalityBasis") VALUES ($1, $2, 'not_final', 'no_finality_record')`, [id, attemptId]);

    it('a record is bound to its own lost dispute, capture and failed attempts, complete, and evaluated now', async () => {
      const x = await relied();
      const y = await relied();
      const live = await submitted();
      const openDispute = await lose(live.paymentId, 'opened');
      const full = (over: Row = {}) => rtTx(async (c) => state(c, await insert(c, x, over), x.attemptId));
      expect(await full()).toBe('accepted');
      expect(await full({ producer: 'billing-service' })).toBe('payment_reliance_supplied');
      expect(await full({ disputeId: y.dispute.id, captureFactId: null })).toBe('payment_reliance_dispute'); // only the payment differs
      expect(await full({ captureFactId: y.dispute.captureFactId })).toBe('payment_reliance_dispute');
      expect(await full({ attempts: [y.attemptId] })).toBe('payment_reliance_attempts');
      expect(await full({ attempts: [x.attemptId, x.attemptId] })).toBe('payment_reliance_attempts');
      expect(await rtTx((c) => insert(c, { ...live, dispute: openDispute }))).toBe('payment_reliance_dispute');
      expect(await full({ shift: '-1 hour' })).toBe('payment_reliance_evaluated');
      expect(await full({ shift: '1 hour' })).toBe('payment_reliance_evaluated');
      expect(await full({ span: '121 seconds' })).toBe('payment_reliance_validity');
      expect(await full({ span: '60 seconds' })).toBe('payment_reliance_valid_until');
      expect(await rtTx((c) => insert(c, x))).toBe('payment_reliance_incomplete');
      expect(await rtTx(async (c) => state(c, await insert(c, x), y.attemptId))).toBe('payment_reliance_attempt_scope');
      const r = (await record(x.paymentId, x.body()).expect(201)).body;
      await fixture('DELETE FROM payment_reliance_attempt WHERE "relianceId" = $1', [r.relianceId]); // LABELLED FIXTURE
      expect(await rtTx((c) => state(c, r.relianceId, x.attemptId))).toBe('payment_reliance_attempt_scope'); // never added later
    });

    it('outcomes derive their scope and time, happen once, and no row is ever changed or deleted (not by the runtime role, not by the schema owner)', async () => {
      const x = await relied();
      const r = (await record(x.paymentId, x.body()).expect(201)).body;
      for (const extra of [['"disputeId"', `'${x.dispute.id}'`], ['effect', `'recovery_obligation'`], ['"outcomeAcceptedAt"', 'now()']]) {
        expect(await rtTx((c) => c.query(`INSERT INTO payment_reliance_outcome ("relianceId", outcome, ${extra[0]}) VALUES ($1, 'used', ${extra[1]})`, [r.relianceId]))).toBe('payment_reliance_outcome_supplied');
      }
      expect(await rtTx((c) => c.query(`INSERT INTO payment_reliance_outcome ("relianceId", outcome) VALUES ($1, 'open')`, [r.relianceId]))).toBe('payment_reliance_outcome_value');
      await outcome(r.relianceId, r.intentId, 'used').expect(200);
      expect(await rtTx((c) => c.query(`INSERT INTO payment_reliance_outcome ("relianceId", outcome) VALUES ($1, 'abandoned')`, [r.relianceId]))).toBe('payment_reliance_outcome_pkey');
      for (const table of ['payment_reliance', 'payment_reliance_attempt', 'payment_reliance_outcome']) {
        const column = table === 'payment_reliance' ? 'id' : '"relianceId"';
        for (const sql of [`UPDATE ${table} SET ${column} = ${column}`, `DELETE FROM ${table}`, `TRUNCATE ${table} CASCADE`]) {
          await expect(app.query(sql), sql).rejects.toMatchObject({ code: '42501' });
          await expect(mig.query(sql), sql).rejects.toMatchObject({ code: '23514' });
        }
      }
    });
  });

  describe('H: dormant: no financial decision or state changes', () => {
    it('PAY-17 to PAY-20 write only the reliance tables (no event, audit, payment, refund, allocation or dispute row)', async () => {
      const x = await relied();
      // every timed writer of every instance is stopped and drained (the outbox relay marks earlier events published by itself), then started again: what
      // changes here can only come from the routes. No table is excluded, so an event a route wrote would be seen.
      const writers = [t, t2, narrow, ungranted, older].flatMap((y) => [y.app.get(ExpirySweeper), y.app.get(AttemptResolver), y.app.get(CaptureReconciler), y.app.get(WebhookRetriever),
        y.app.get(OutboxRelayService).relay]);
      try {
        expect(await Promise.all(writers.map((w) => w.stop()))).not.toContain('timeout');
        const before = await financialState();
        expect(Object.keys(before)).toEqual(expect.arrayContaining(['outbox', 'payment', 'refund_attempt', 'refund_allocation', 'payment_dispute', 'provider_transaction_fact']));
        const r = (await record(x.paymentId, x.body()).expect(201)).body;
        await record(x.paymentId, x.body({ attempts: [] })).expect(409);
        await outcome(r.relianceId, r.intentId, 'used').expect(200);
        await read(r.relianceId).expect(200);
        await unconfirmed().expect(200);
        expect(await financialState()).toEqual(before);
      } finally {
        writers.forEach((w) => w.start());
      }
    });

    it('replacement and dispatch decide exactly the same with and without a reliance, used or not', async () => {
      const PAY08 = async (paymentId: string, attemptId: string) => ((await get(`/payment/payments/${paymentId}/refunds`, billing.token).expect(200)).body.failedAttemptEvidence as Row[])
        .filter((e) => e.refundAttemptId === attemptId).map(({ refundAttemptId: _id, ...rest }) => rest);
      const decide = async (certify: boolean, rely: 'none' | 'recorded' | 'used') => {
        const x = await relied({ certify });
        if (rely !== 'none') {
          const r = await certified(() => record(x.paymentId, x.body()).expect(201));
          if (rely === 'used') await outcome(r.body.relianceId, r.body.intentId, 'used').expect(200);
        }
        const evidence = await certified(() => PAY08(x.paymentId, x.attemptId));
        // a lost dispute itself refuses a refund first; LABELLED FIXTURE: hidden, so the replacement rule is what decides
        await fixture('UPDATE payment_dispute SET "paymentId" = gen_random_uuid() WHERE id = $1', [x.dispute.id]);
        await fixture('UPDATE provider_transaction_fact SET "paymentId" = gen_random_uuid() WHERE "disputeId" = $1', [x.dispute.id]);
        const { res, attemptId } = await certified(() => requestRefund(x.paymentId, x.caseId));
        let dispatched: string | null = null;
        if (res.status === 201) {
          await certified(async () => {
            await admin.query(`UPDATE refund_attempt SET "workAfter" = NULL WHERE id = $1`, [attemptId]);
            await worker.drainOnce();
          });
          dispatched = (await row(attemptId)).status;
        }
        return { evidence, status: res.status, code: res.body.code ?? null, detail: res.body.refusalDetail ?? null, dispatched, old: (await row(x.attemptId)).status };
      };
      const certifiedBase = await decide(true, 'none');
      const uncertifiedBase = await decide(false, 'none');
      expect(certifiedBase).toMatchObject({ status: 201, dispatched: 'submitted', old: 'failed' }); // the control really reaches a dispatch
      expect(uncertifiedBase).toMatchObject({ status: 409, code: 'refund_in_progress', detail: 'prior_may_still_pay', dispatched: null });
      for (const rely of ['recorded', 'used'] as const) {
        expect(await decide(true, rely), rely).toEqual(certifiedBase);
        expect(await decide(false, rely), rely).toEqual(uncertifiedBase);
      }
    });

    it('no other database object reads the reliance tables', async () => {
      const readers = await rows(`SELECT p.proname AS name FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosrc LIKE '%payment_reliance%' ORDER BY 1`);
      // Core V2 R3-F2 M4b P2a (0044) adds only its own guards and watch functions: still no refund, dispute, allocation or reconciliation object
      expect(readers.map((r) => r.name)).toEqual(['payment_reliance_attempt_insert_guard', 'payment_reliance_commit_check', 'payment_reliance_insert_guard',
        'payment_reliance_invalidation_guard', 'payment_reliance_outcome_insert_guard', 'payment_reliance_outcome_watch_lock', 'payment_reliance_outcome_watch_resume',
        'payment_reliance_watch_create', 'payment_reliance_watch_guard']);
      const triggers = await rows(`SELECT DISTINCT tgrelid::regclass::text AS t FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'payment_reliance%' ORDER BY 1`);
      expect(triggers.map((r) => r.t)).toEqual(['payment_reliance', 'payment_reliance_attempt', 'payment_reliance_invalidation', 'payment_reliance_outcome', 'payment_reliance_watch']);
    });
  });

  describe('I: PAY-08 J advertises the reliance contract where its routes are mounted, and authorizes nothing', () => {
    const pay08 = (paymentId: string, x = t, bearer = billing.token) => get(`/payment/payments/${paymentId}/refunds`, bearer, x);
    const PAYER_FIELDS = ['attempts', 'authorizations', 'paymentId'];
    const PRODUCER_FIELDS = [...PAYER_FIELDS, 'failedAttemptEvidence', 'observationConflicts', 'refusals', 'unallocatedFacts'].sort();

    it('the producer reads exactly 1, the version PAY-17 answers; an instance without the routes omits it; every other field is the same', async () => {
      const x = await relied({ certify: true });
      const { body } = await pay08(x.paymentId).expect(200);
      expect(body.relianceContractVersion).toBe(1);
      expect((await record(x.paymentId, x.body()).expect(201)).body.contractVersion).toBe(body.relianceContractVersion);
      const before = (await pay08(x.paymentId, older).expect(200)).body;
      expect(Object.keys(before).sort()).toEqual(PRODUCER_FIELDS);
      const { relianceContractVersion: _version, ...rest } = body;
      expect(rest).toEqual(before);
      expect((await record(x.paymentId, x.body(), older)).status).toBe(404); // the routes are really absent there
    });

    it('it is not an authorization: advertised to a producer that holds no reliance operation, whose every call is still 403', async () => {
      const x = await relied();
      expect((await pay08(x.paymentId, ungranted).expect(200)).body.relianceContractVersion).toBe(1);
      const r = (await record(x.paymentId, x.body()).expect(201)).body;
      const refused = [await record(x.paymentId, x.body(), ungranted), await outcome(r.relianceId, r.intentId, 'used', ungranted), await get(`/payment/reliances/${r.relianceId}`, billing.token, ungranted)];
      expect(refused.map((y) => [y.status, y.body.code])).toEqual(Array(3).fill([403, 'operation_not_permitted']));
      expect((await read(r.relianceId)).body.state).toBe('recorded');
    });

    it('only the producer is told: the payer\'s answer is unchanged, and every refusal is the same with and without the routes', async () => {
      const x = await relied();
      const foreign = await relied({ companyId: COMPANY2 });
      await fixture(`UPDATE payment SET producer = 'other-service' WHERE id = $1`, [foreign.paymentId]); // LABELLED FIXTURE: another producer's payment
      for (const y of [t, older]) {
        expect(Object.keys((await pay08(x.paymentId, y, 'buyer-jwt').expect(200)).body).sort()).toEqual(PAYER_FIELDS);
        const cases: Array<[string, string, number, string | undefined]> = [
          [x.paymentId, harness.token, 403, 'operation_not_permitted'], // a valid service token without payment.read
          [foreign.paymentId, billing.token, 404, 'not_found'], [randomUUID(), billing.token, 404, 'not_found'],
          [x.paymentId, 'owner2-jwt', 404, 'not_found'], [x.paymentId, 'owner-jwt', 404, 'not_found'], // an Owner has no relation to this read, their own Company's included
          [x.paymentId, 'nope', 401, undefined],
        ];
        for (const [paymentId, bearer, status, code] of cases) {
          const res = await pay08(paymentId, y, bearer);
          expect([res.status, res.body.code, 'relianceContractVersion' in res.body]).toEqual([status, code, false]);
        }
        expect((await request(y.app.getHttpServer()).get(`/payment/payments/${x.paymentId}/refunds`)).status).toBe(401);
      }
    });

    it('replacement decides the same on an instance that advertises it and on one that does not, whether the earlier failure is certified or not', async () => {
      const decide = async (y: TestApp, certify: boolean) => {
        const x = await submitted();
        await (certify ? certified(() => fail(x.attemptId)) : fail(x.attemptId));
        const sims = y.app.get(SimulationPaymentProvider);
        const saved = sims.capabilities;
        Object.defineProperty(sims, 'capabilities', { value: Object.freeze({ ...saved, refundCapabilityCertificates: [CONTRACT_REF, FINALITY_REF] }), configurable: true, writable: true });
        try {
          const version = (await pay08(x.paymentId, y).expect(200)).body.relianceContractVersion ?? null;
          const { res, attemptId } = await requestRefund(x.paymentId, x.caseId, COMPANY, y);
          let dispatched: string | null = null;
          if (res.status === 201) {
            await admin.query(`UPDATE refund_attempt SET "workAfter" = NULL WHERE id = $1`, [attemptId]);
            await y.app.get(RefundWorker).drainOnce();
            dispatched = (await row(attemptId)).status;
          }
          return { version, decision: [res.status, res.body.code ?? null, res.body.refusalDetail ?? null, dispatched] };
        } finally {
          Object.defineProperty(sims, 'capabilities', { value: saved, configurable: true, writable: true });
        }
      };
      for (const [certify, expected] of [[true, [201, null, null, 'submitted']], [false, [409, 'refund_in_progress', 'prior_may_still_pay', null]]] as const) {
        expect(await decide(t, certify)).toEqual({ version: 1, decision: expected });
        expect(await decide(older, certify)).toEqual({ version: null, decision: expected });
      }
    });

    it('it comes from ReliancesModule alone: without refunds, or in production, nothing provides it', () => {
      const { refunds: _refunds, ...withoutRefunds } = t.config;
      for (const c of [withoutRefunds, { ...t.config, isProduction: true }]) expect(ReliancesModule.register(c as PaymentConfig).providers).toBeUndefined();
    });
  });
});

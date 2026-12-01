import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DbService, OutboxRelayService, generateServiceToken, kitMigrationsDir, runMigrations, type AuthClient, type AuthIdentity } from '@nawara/service-kit';
import { AttemptResolver } from '../src/attempts/attempt-resolver.js';
import { CaptureReconciler } from '../src/payments/capture-reconciler.js';
import { ExpirySweeper } from '../src/payments/expiry-sweeper.js';
import type { ProviderCapabilities } from '../src/providers/provider.port.js';
import { certificateContent, certificateFingerprint, type RefundCapabilityCertificate, type RefundCapabilityContext } from '../src/providers/refund-capabilities.js';
import { SimulationPaymentProvider } from '../src/providers/simulation-provider.js';
import { RefundWorker } from '../src/refunds/refund-worker.js';
import { RefundResponseRecovery } from '../src/refunds/refund-dispatch-decision.js';
import { RefundFinalityService } from '../src/refunds/refund-finality.service.js';
import type { OwnerCompanyAuthority, VerifiedOwner } from '../src/disputes/owner-company.authority.js';
import { WebhookRetriever } from '../src/webhooks/webhook-retrier.js';
import { TEST_PLATFORM, createTestApp, type TestApp } from './support/app.js';
import { describeWithEnv } from './support/env.js';
import { startFakeReceiptServer, type FakeReceiptServer } from './support/fake-receipts.js';

const paymentMigrationsDir = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const BUYER = '2f1b8d6c-4e3a-4b7c-8d9e-0f1a2b3c4d5e';
const COMPANY = '5b0c2f4e-1d3a-4c6b-8e9f-0a1b2c3d4e5f';
const OWNER = '7d6c5b4a-3f2e-4d1c-8b0a-9f8e7d6c5b4a';
const SECRET = 'dr1d-durable-dispatch-responses-simulation-secret-00000';
const FINALITY_REF = { id: 'simulation-refund-failure-finality', version: 1 };
const CONTRACT_REF = { id: 'simulation-refund-contract', version: 1 };
type Row = Record<string, any>;

/**
 * Core V2 R3-F2 (the Owner's GO of 2026-11-28; design Revision 3; migration 0042): PAY-08's additive, read-time finality statement for FAILED refund
 * attempts (`finality`, `finalityBasis`) and the nullable `refusalDetail` of `refund_in_progress`. CONTRACT ONLY: no decision of Payment or Billing reads
 * either; the replacement, dispatch, recovery, allocation and chargeback rules are unchanged (negative controls below). The D-R1D/E harness: two Payment
 * instances as the RUNTIME role, a separate recovery role, the simulation provider, the fake Auth receipt server. DEVELOPMENT AND SIMULATION ONLY.
 */
describeWithEnv('Core V2 R3-F2: PAY-08 finality visibility and refusal detail — real PostgreSQL, runtime role', ['TEST_DATABASE_ADMIN_URL'], (env) => {
  const suffix = randomBytes(4).toString('hex');
  const migRole = `r3f2_mig_${suffix}`;
  const appRole = `r3f2_app_${suffix}`;
  const recRole = `r3f2_rec_${suffix}`; // Core V2 D-R1E: the separate recovery role
  const recPw = randomBytes(12).toString('hex');
  const dbName = `r3f2_payment_${suffix}`;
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
  let admin: pg.Pool; // superuser: assertions and labelled fixtures
  let mig: pg.Pool; // the migrator (schema owner)
  let app: pg.Pool; // the runtime role, for direct SQL
  let rec: pg.Pool; // the recovery role, for direct SQL
  let recDbs: DbService[] = [];
  let recovery: RefundResponseRecovery;
  let recovery2: RefundResponseRecovery;
  let auth: FakeReceiptServer;
  let worker: RefundWorker;
  let worker2: RefundWorker;
  const billing = generateServiceToken();
  const harness = generateServiceToken();
  const OWNER2 = '8e7d6c5b-4a3f-4e2d-9c1b-0a9f8e7d6c5b';
  const COMPANY2 = '6c1d3a5f-2e4b-4d7c-9f0a-1b2c3d4e5f60';
  const identities: Record<string, AuthIdentity> = {
    'buyer-jwt': { id: BUYER, adminTier: null, isActive: true, memberships: [] },
    'owner-jwt': { id: OWNER, adminTier: 'owner', isActive: true, memberships: [] },
    'owner2-jwt': { id: OWNER2, adminTier: 'owner', isActive: true, memberships: [] },
  };
  const owners: Record<string, VerifiedOwner> = { 'owner-jwt': { userId: OWNER, companyId: COMPANY }, 'owner2-jwt': { userId: OWNER2, companyId: COMPANY2 } };
  const ownerAuthority: OwnerCompanyAuthority = { owner: async (bearer) => owners[bearer] ?? null };
  const authClient: AuthClient = { getIdentity: async (bearer) => identities[bearer] ?? null, hasPlatformAccess: async () => false };
  const cmd = () => `cmd-${randomUUID()}`;
  const key = () => `k-${randomUUID()}`;
  const post = (x: TestApp, path: string, bearer: string, send: Row = {}) => request(x.app.getHttpServer()).post(path).set('authorization', `Bearer ${bearer}`).set('idempotency-key', key()).send(send);
  const sim = (path: string, send: Row) => post(t, `/payment/simulation/${path}`, harness.token, send);
  const one = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows[0] as Row;

  const captured = async (): Promise<{ paymentId: string; attemptId: string }> => {
    const p = (await post(t, '/payment/payments', billing.token, {
      paymentRequestId: randomUUID(), sourceType: 'invoice', sourceId: `inv-${randomUUID().slice(0, 8)}`, payer: { type: 'user', id: BUYER },
      seller: { type: 'company', id: COMPANY }, amount: 9000, currency: 'TND', purpose: 'direct_purchase', beneficiaryUserId: BUYER,
    }).expect(201)).body;
    const a = (await post(t, `/payment/payments/${p.id}/attempts`, 'buyer-jwt').expect(201)).body;
    await sim(`payments/${p.id}/attempts/${a.id}/outcomes`, { commandId: cmd(), outcome: 'succeeded' }).expect(201);
    return { paymentId: p.id, attemptId: a.id };
  };
  const requestRefund = async (paymentId: string, caseId: string, o: { x?: TestApp; captureFactId?: string } = {}) => {
    const body: Row = { refundAttemptId: randomUUID(), refundCaseId: caseId, amount: 9000, currency: 'TND', reason: 'customer_request', legalOverride: false };
    if (o.captureFactId) body.captureFactId = o.captureFactId;
    const r = auth.issue({ operation: 'refund', audience: 'payment-service', companyId: COMPANY, refundCaseId: caseId, paymentId, amount: 9000, currency: 'TND', reason: 'customer_request',
      legalOverride: false, ...(o.captureFactId ? { captureFactId: o.captureFactId } : {}) }, OWNER);
    const res = await post(o.x ?? t, `/payment/payments/${paymentId}/refunds`, billing.token, { ...body, receiptSecret: r.secret });
    return { res, attemptId: body.refundAttemptId as string };
  };
  const authorized = async () => {
    const { paymentId, attemptId: payAttempt } = await captured();
    const caseId = randomUUID();
    const { res, attemptId } = await requestRefund(paymentId, caseId);
    expect([res.status, res.body.status], JSON.stringify(res.body)).toEqual([201, 'authorized']);
    return { paymentId, payAttempt, attemptId, caseId };
  };
  const drain = async (attemptId: string, w: RefundWorker = worker) => {
    await admin.query(`UPDATE refund_attempt SET "workAfter" = NULL WHERE id = $1 AND status NOT IN ('authorization_expired', 'authorization_refused', 'succeeded', 'discrepancy')`, [attemptId]);
    await w.drainOnce();
  };
  const submitted = async () => {
    const x = await authorized();
    await drain(x.attemptId);
    expect((await row(x.attemptId)).status).toBe('submitted');
    return x;
  };
  const outcome = (attemptId: string, send: Row) => sim(`refunds/${attemptId}/outcomes`, { commandId: cmd(), ...send }).expect(201);
  const fail = (attemptId: string, failureCode = 'declined') => outcome(attemptId, { outcome: 'failed', failureCode });
  const row = (id: string) => one(`SELECT * FROM refund_attempt WHERE id = $1`, [id]);
  const finalityOf = async (id: string) => (await admin.query(`SELECT * FROM refund_attempt_failure_finality WHERE "refundAttemptId" = $1`, [id])).rows;
  const mayStillPay = async (id: string) => (await one(`SELECT refund_attempt_may_still_pay($1, clock_timestamp()) AS v`, [id])).v as boolean;
  const declare = async <T>(refs: ProviderCapabilities['refundCapabilityCertificates'], fn: () => Promise<T>): Promise<T> => {
    const sims = [t.app.get(SimulationPaymentProvider), t2.app.get(SimulationPaymentProvider)];
    const saved = sims.map((s) => s.capabilities);
    sims.forEach((s, i) => Object.defineProperty(s, 'capabilities', { value: Object.freeze({ ...saved[i]!, refundCapabilityCertificates: refs }), configurable: true, writable: true }));
    try {
      return await fn();
    } finally {
      sims.forEach((s, i) => Object.defineProperty(s, 'capabilities', { value: saved[i], configurable: true, writable: true }));
    }
  };
  const certified = <T>(fn: () => Promise<T>): Promise<T> => declare([CONTRACT_REF, FINALITY_REF], fn);
  /** A submitted attempt failed under the simulation's declared certificate: it holds finality evidence. */
  const certifiedFailure = async () => {
    const x = await submitted();
    await certified(() => fail(x.attemptId));
    expect(await row(x.attemptId)).toMatchObject({ status: 'failed', failureCode: 'declined' });
    expect(await finalityOf(x.attemptId)).toHaveLength(1);
    return x;
  };
  /** LABELLED FIXTURE (superuser, triggers off): history or a tampered row. */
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
  const revoke = (q: { query: (s: string, p?: unknown[]) => Promise<pg.QueryResult> } = mig, ref = FINALITY_REF) => q.query(
    `INSERT INTO refund_capability_revocation ("certificateId", "certificateVersion", reason, "approvalRef") VALUES ($1, $2, 'test', 'test')`, [ref.id, ref.version]);
  const unrevoke = () => fixture('DELETE FROM refund_capability_revocation'); // LABELLED FIXTURE: a revocation is permanent
  /** A transaction left open by `fn`; `end` finishes it. */
  const opened = new Set<pg.PoolClient>();
  const closeAll = async () => { // a failed test never leaves a lock behind
    for (const c of opened) c.release(true);
    opened.clear();
    await unrevoke();
  };
  beforeAll(async () => {
    const root = new pg.Client({ connectionString: env.TEST_DATABASE_ADMIN_URL });
    await root.connect();
    try {
      await root.query(`CREATE ROLE ${migRole} LOGIN PASSWORD '${migPw}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
      await root.query(`CREATE ROLE ${appRole} LOGIN PASSWORD '${appPw}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
      await root.query(`CREATE ROLE ${recRole} LOGIN PASSWORD '${recPw}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
      await root.query(`CREATE DATABASE ${dbName} OWNER ${migRole}`);
      await root.query(`REVOKE ALL ON DATABASE ${dbName} FROM PUBLIC`);
      await root.query(`GRANT CONNECT ON DATABASE ${dbName} TO ${appRole}`);
      await root.query(`GRANT CONNECT ON DATABASE ${dbName} TO ${recRole}`);
    } finally {
      await root.end();
    }
    admin = new pg.Pool({ connectionString: urlAs(), max: 12 });
    admin.on('error', () => undefined);
    for (const s of ['REVOKE ALL ON SCHEMA public FROM PUBLIC', `ALTER SCHEMA public OWNER TO ${migRole}`, `GRANT USAGE ON SCHEMA public TO ${appRole}`, `GRANT USAGE ON SCHEMA public TO ${recRole}`,
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${migRole} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${appRole}`,
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${migRole} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${appRole}`]) await admin.query(s);
    await runMigrations(urlAs(migRole, migPw), [kitMigrationsDir, paymentMigrationsDir]);
    mig = new pg.Pool({ connectionString: urlAs(migRole, migPw), max: 6 });
    await mig.query('SELECT payment_grant_refund_recovery($1::regrole)', [recRole]); // the schema owner grants it (0040)
    rec = new pg.Pool({ connectionString: urlAs(recRole, recPw), max: 4 });
    recDbs = [new DbService({ url: urlAs(recRole, recPw), max: 3 }), new DbService({ url: urlAs(recRole, recPw), max: 3 })];
    recovery = new RefundResponseRecovery(recDbs[0]!, 30_000);
    recovery2 = new RefundResponseRecovery(recDbs[1]!, 30_000); // a second recovery process
    app = new pg.Pool({ connectionString: urlAs(appRole, appPw), max: 8 });
    auth = await startFakeReceiptServer();
    const opts = () => ({
      databaseUrl: urlAs(appRole, appPw), authClient, ownerAuthority, migrationsDirs: [kitMigrationsDir, paymentMigrationsDir], refundWorker: false,
      tokens: [{ caller: 'billing-service', digest: billing.digest }, { caller: 'simulation-harness', digest: harness.digest }],
      env: {
        AUTH_SERVICE_URL: auth.url, AUTH_SERVICE_TOKEN: auth.token, PAYMENT_SIMULATION_PROVIDER: 'true', PAYMENT_SIMULATION_WEBHOOK_SECRET: SECRET,
        PAYMENT_RATE_LIMIT_ATTEMPT_PER_MINUTE: '100000', PAYMENT_RATE_LIMIT_CREATE_PER_MINUTE: '100000', // one buyer, many payments; this file asserts no rate limit
        PAYMENT_SERVICE_POLICY: JSON.stringify({ callers: {
          'billing-service': { operations: ['payment.create', 'payment.read', 'payment.cancel', 'payment.refund.create', 'payment.reconciliation.read'], allowedPlatforms: [TEST_PLATFORM] },
          'simulation-harness': { operations: ['payment.simulation.resolve'], allowedPlatforms: [] },
        } }),
      },
    });
    t = await createTestApp(opts());
    t2 = await createTestApp(opts());
    worker = t.app.get(RefundWorker);
    worker2 = t2.app.get(RefundWorker);
  });
  afterEach(() => closeAll());
  afterAll(async () => {
    await t?.app.close();
    await t2?.app.close();
    await auth?.close();
    await app?.end();
    await rec?.end();
    for (const d of recDbs) await d.onApplicationShutdown();
    await mig?.end();
    await admin?.end();
    const root = new pg.Client({ connectionString: env.TEST_DATABASE_ADMIN_URL });
    await root.connect();
    try {
      await root.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [dbName]);
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.query(`DROP ROLE IF EXISTS ${appRole}`);
      await root.query(`DROP ROLE IF EXISTS ${recRole}`);
      await root.query(`DROP ROLE IF EXISTS ${migRole}`);
    } finally {
      await root.end();
    }
  });


  // ─────────────────────────────────────────────── D-R1D helpers
  const observationsOf = async (id: string) => (await admin.query(
    `SELECT o.*, s."sendNumber" FROM refund_dispatch_observation o JOIN refund_dispatch_send s ON s.id = o."sendId" WHERE o."refundAttemptId" = $1 ORDER BY s."sendNumber"`, [id])).rows;
  const applicationsOf = async (id: string) => (await admin.query(
    `SELECT p.* FROM refund_dispatch_application p JOIN refund_dispatch_observation o ON o.id = p."observationId" JOIN refund_dispatch_send s ON s.id = o."sendId"
      WHERE p."refundAttemptId" = $1 ORDER BY s."sendNumber"`, [id])).rows;
  const plan = (paymentId: string, mode: 'accepted' | 'rejected' | 'ambiguous', failureCode?: string) =>
    sim(`payments/${paymentId}/refund-dispatch-plan`, { commandId: cmd(), mode, ...(failureCode ? { failureCode } : {}) }).expect(201);
  /** LABELLED FIXTURE: an injected database failure on one table (superuser trigger), always dropped. */
  const injected = async <T>(table: string, fn: () => Promise<T>, when = 'true'): Promise<T> => {
    const name = `dr1d_inject_${randomBytes(3).toString('hex')}`;
    await admin.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${when} THEN RAISE EXCEPTION 'injected failure'; END IF; RETURN NEW; END $$`);
    await admin.query(`CREATE TRIGGER zz_${name} BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    try {
      return await fn();
    } finally {
      await admin.query(`DROP TRIGGER IF EXISTS zz_${name} ON ${table}`);
      await admin.query(`DROP FUNCTION ${name}()`);
    }
  };
  /** Both recovery processes' window shortened (the compared times are immutable database times), restored after. */
  const recoveryWindow = async <T>(ms: number, fn: () => Promise<T>): Promise<T> => {
    const saved = [recovery.recoveryAfterMs, recovery2.recoveryAfterMs];
    recovery.recoveryAfterMs = ms;
    recovery2.recoveryAfterMs = ms;
    try {
      await new Promise((r) => setTimeout(r, ms + 20));
      return await fn();
    } finally {
      [recovery.recoveryAfterMs, recovery2.recoveryAfterMs] = saved;
    }
  };
  /** An authorized attempt dispatched once whose decision transaction failed: its answer stored, not applied. */
  const storedUnapplied = async (mode: 'accepted' | 'rejected' | 'ambiguous' = 'accepted', wrap: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn()) => {
    const x = await authorized();
    await plan(x.paymentId, mode, mode === 'rejected' ? 'declined' : undefined);
    await wrap(() => injected('refund_dispatch_application', () => drain(x.attemptId)));
    expect((await row(x.attemptId)).status).toBe('dispatching');
    expect(await observationsOf(x.attemptId)).toHaveLength(1);
    expect(await applicationsOf(x.attemptId)).toEqual([]);
    return x;
  };
  const rt = async (sql: string, params: unknown[] = []) => app.query(sql, params); // the runtime role
  const sqlState = (e: unknown) => ({ code: (e as { code?: string }).code, constraint: (e as { constraint?: string }).constraint });
  const refusedWith = async (p: Promise<unknown>) => { try { await p; } catch (e) { return sqlState(e); } return { code: 'accepted' }; };
  /** A runtime-role transaction: `fn` runs inside it; committed (and its deferred checks run) unless it throws. */
  const rtTx = async (fn: (c: pg.PoolClient) => Promise<void>) => {
    const c = await app.connect();
    try {
      await c.query('BEGIN');
      await fn(c);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  };

  /** A certified failure and its replacement, authorized (permitted), not yet sent. */
  const replacementReady = async () => {
    const x = await certifiedFailure();
    const r = await certified(() => requestRefund(x.paymentId, x.caseId));
    expect([r.res.status, r.res.body.status]).toEqual([201, 'authorized']);
    return { ...x, replacement: r.attemptId };
  };

  // ─────────────────────────────────────────────── R3-F2 helpers
  const pay08 = async (paymentId: string, bearer = billing.token) => (await request(t.app.getHttpServer()).get(`/payment/payments/${paymentId}/refunds`)
    .set('authorization', `Bearer ${bearer}`).expect(200)).body as Row;
  const entryOf = async (paymentId: string, attemptId: string) => ((await pay08(paymentId)).failedAttemptEvidence as Row[]).find((e) => e.refundAttemptId === attemptId);
  /** A synthetic simulation certificate in the mirror (the code registry does not know it), optionally expiring soon. */
  const seedCertificate = async (expiresAt: string | null) => {
    const c = { id: `synthetic-${randomUUID().slice(0, 8)}`, version: 1, providerId: 'simulation', scope: 'simulation', issuedAt: '2026-11-24T00:00:00.000Z', expiresAt,
      grants: { terminalFailureFinality: { observations: ['dispatch_rejected', 'provider_failed'] } } };
    const content = JSON.stringify(c);
    const fingerprint = createHash('sha256').update(content).digest('hex');
    await mig.query(`INSERT INTO refund_capability_certificate (id, version, fingerprint, "providerId", scope, "issuedAt", "expiresAt", "failureObservations", content, "approvalRef")
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'SYNTHETIC TEST FIXTURE')`, [c.id, c.version, fingerprint, c.providerId, c.scope, c.issuedAt, c.expiresAt, ['dispatch_rejected', 'provider_failed'], content]);
    return { id: c.id, version: c.version, fingerprint };
  };
  /** A submitted attempt failed by a status read, with finality evidence under `cert`, written as the runtime role in one transaction (0037's rules). */
  const failedUnder = async (cert: { id: string; version: number; fingerprint: string }) => {
    const x = await submitted();
    await rtTx(async (q) => {
      await q.query(`INSERT INTO refund_attempt_failure_finality ("refundAttemptId", "paymentId", "captureFactId", provider, "idempotencyKey", observation, "observationSource",
          "failureCode", "certificateId", "certificateVersion", "certificateFingerprint", "recordedAt")
        SELECT a.id, a."paymentId", a."captureFactId", a.provider, a.id::text, 'provider_failed', 'status_check', 'declined', $2, $3, $4, now() FROM refund_attempt a WHERE a.id = $1`,
        [x.attemptId, cert.id, cert.version, cert.fingerprint]);
      await q.query(`UPDATE refund_attempt SET status = 'failed', "failureCode" = 'declined', "completedAt" = now() WHERE id = $1`, [x.attemptId]);
    });
    return x;
  };
  /** Core V2 R3-F2 B-0: the certificate PAY-08 should state for `ref`, from the mirror (id, version, expiry); the status is the test's expectation. */
  const stated = async (ref: { id: string; version: number }, status: string) => {
    const m = (await admin.query(`SELECT "expiresAt" FROM refund_capability_certificate WHERE id = $1 AND version = $2`, [ref.id, ref.version])).rows[0] as { expiresAt: Date | null };
    return { id: ref.id, version: ref.version, expiresAt: m.expiresAt ? m.expiresAt.toISOString() : null, status };
  };
  const relayRefusal = async (paymentId: string, caseId: string) => {
    const r = await requestRefund(paymentId, caseId);
    return { status: r.res.status, body: r.res.body as Row, attemptId: r.attemptId };
  };

  describe('F: PAY-08 finality, computed at read time from Payment\'s own evidence, fail closed', () => {
    it('F1 a certified failure is certified_final; an uncertified one is not_final (no_finality_record); only failed attempts, only the producer', async () => {
      const c = await certifiedFailure();
      expect(await certified(() => entryOf(c.paymentId, c.attemptId))).toEqual({ refundAttemptId: c.attemptId, state: 'none', finality: 'certified_final', finalityBasis: 'certified',
        certificate: await stated(FINALITY_REF, 'in_force') }); // B-0: the record's certificate, as the mirror states it
      const u = await submitted();
      await fail(u.attemptId);
      expect(await entryOf(u.paymentId, u.attemptId)).toEqual({ refundAttemptId: u.attemptId, state: 'none', finality: 'not_final', finalityBasis: 'no_finality_record',
        certificate: null }); // B-0: no record, no certificate (never fabricated)
      const live = await submitted();
      expect((await pay08(live.paymentId)).failedAttemptEvidence).toEqual([]);
      const payer = await request(t.app.getHttpServer()).get(`/payment/payments/${c.paymentId}/refunds`).set('authorization', 'Bearer buyer-jwt').expect(200);
      expect([payer.body.failedAttemptEvidence, payer.body.refusals]).toEqual([undefined, undefined]); // the producer's only (unchanged)
    });

    it('F2 revocation flips it to not_final (certificate_not_in_force) on the next read; nothing is stored', async () => {
      const c = await certifiedFailure();
      expect((await certified(() => entryOf(c.paymentId, c.attemptId)))!.finality).toBe('certified_final');
      await revoke();
      try {
        expect(await certified(() => entryOf(c.paymentId, c.attemptId))).toMatchObject({ finality: 'not_final', finalityBasis: 'certificate_not_in_force',
          certificate: await stated(FINALITY_REF, 'revoked') });
        expect(await mayStillPay(c.attemptId)).toBe(true); // the decision layer agrees: it may still pay
      } finally {
        await unrevoke();
      }
      expect((await finalityOf(c.attemptId))).toHaveLength(1); // the evidence row itself never changes
    });

    it('F3 expiry: a certificate that expires turns its failure not_final (certificate_not_in_force); before that, the registry does not know it', async () => {
      const cert = await seedCertificate(new Date(Date.now() + 2500).toISOString());
      const x = await failedUnder(cert);
      expect(await entryOf(x.paymentId, x.attemptId)).toMatchObject({ finality: 'not_final', finalityBasis: 'registry_not_final',
        certificate: await stated(cert, 'in_force') }); // database in force, code registry: unknown (B-0: the mirror's status, never the finality)
      await new Promise((r) => setTimeout(r, 3000));
      expect(await entryOf(x.paymentId, x.attemptId)).toMatchObject({ finality: 'not_final', finalityBasis: 'certificate_not_in_force', certificate: await stated(cert, 'expired') });
    });

    it('F4 code-registry withdrawal: the adapter no longer declaring the finality makes it not_final (registry_not_final)', async () => {
      const c = await certifiedFailure();
      expect(await declare([CONTRACT_REF], () => entryOf(c.paymentId, c.attemptId))).toMatchObject({ finality: 'not_final', finalityBasis: 'registry_not_final',
        certificate: await stated(FINALITY_REF, 'in_force') });
      expect(await entryOf(c.paymentId, c.attemptId)).toMatchObject({ finality: 'not_final', finalityBasis: 'registry_not_final' }); // the default: not declared
    });

    it('F5 ambiguous late refund evidence after a certified failure: not_final (evidence_unresolved), as D-R1B decides', async () => {
      const c = await replacementReady(); // a certified failure and its effective replacement
      await certified(() => drain(c.replacement));
      await outcome(c.attemptId, { outcome: 'succeeded' }); // a late success of the failed attempt (RLSC-1 keeps it; the attempt stays failed)
      expect((await row(c.attemptId)).status).toBe('failed');
      expect(await certified(() => entryOf(c.paymentId, c.attemptId))).toMatchObject({ finality: 'not_final', finalityBasis: 'evidence_unresolved' });
    });

    it('F5b a late fact under a certified dispatch rejection (no provider reference): not_final (evidence_unresolved), not only the database catch-all', async () => {
      const x = await authorized();
      await plan(x.paymentId, 'rejected', 'declined');
      await certified(() => drain(x.attemptId));
      expect(await row(x.attemptId)).toMatchObject({ status: 'failed', providerRefundId: null });
      expect(await finalityOf(x.attemptId)).toHaveLength(1);
      expect(await certified(() => entryOf(x.paymentId, x.attemptId))).toMatchObject({ finality: 'certified_final' });
      // LABELLED FIXTURE (triggers off): a late refund fact bound to the attempt, under a reference the attempt never held (its R3 state stays `none`)
      await fixture(`INSERT INTO provider_transaction_fact (provider, "providerTxnId", kind, "paymentId", "attemptId", amount, currency, "liveMode", source, "refundAttemptId")
        SELECT provider, $3, 'refund', "paymentId", "attemptId", amount, currency, false, 'status_check', $1 FROM provider_transaction_fact WHERE "paymentId" = $2 AND kind = 'capture' LIMIT 1`,
        [x.attemptId, x.paymentId, `late-${x.attemptId}`]);
      expect(await certified(() => entryOf(x.paymentId, x.attemptId))).toMatchObject({ state: 'none', finality: 'not_final', finalityBasis: 'evidence_unresolved' });
    });

    it('F5c an attempt that is no longer failed is never certified (attempt_not_failed), whatever its other evidence', async () => {
      const s = await submitted();
      const { DbService: Db } = await import('@nawara/service-kit');
      const db = t.app.get(Db);
      const finality = t.app.get(RefundFinalityService);
      expect(await db.tx((q) => finality.finalityOf(q, s.attemptId))).toMatchObject({ finality: 'not_final', finalityBasis: 'attempt_not_failed' });
      expect(await db.tx((q) => finality.finalityOf(q, randomUUID()))).toMatchObject({ finality: 'not_final', finalityBasis: 'attempt_not_failed' });
    });

    it('F6 a recovery-applied failure records no finality: not_final (no_finality_record), even while the provider is certified', async () => {
      const x = await storedUnapplied('rejected', (fn) => certified(fn));
      await certified(() => recoveryWindow(1, () => recovery.recoverOnce()));
      expect((await row(x.attemptId)).status).toBe('failed');
      expect(await certified(() => entryOf(x.paymentId, x.attemptId))).toMatchObject({ finality: 'not_final', finalityBasis: 'no_finality_record', certificate: null });
    });

    it('F7 historical and inconsistent rows fail closed: a failure without evidence, and evidence that does not match the attempt', async () => {
      const h = await submitted();
      await fixture(`UPDATE refund_attempt SET status = 'failed', "failureCode" = 'declined', "completedAt" = now() WHERE id = $1`, [h.attemptId]); // LABELLED FIXTURE: history
      expect(await certified(() => entryOf(h.paymentId, h.attemptId))).toMatchObject({ finality: 'not_final', finalityBasis: 'no_finality_record', certificate: null });
      const c = await certifiedFailure();
      await fixture(`UPDATE refund_attempt SET "failureCode" = 'expired' WHERE id = $1`, [c.attemptId]); // LABELLED FIXTURE: evidence for another code
      expect(await certified(() => entryOf(c.paymentId, c.attemptId))).toMatchObject({ finality: 'not_final', finalityBasis: 'finality_record_inconsistent',
        certificate: null }); // B-0: an inconsistent record states no certificate
    });

    it('F10 (B-0) certificate metadata: the identity only, never the fingerprint or content; a record naming a certificate the mirror lacks is unregistered', async () => {
      const c = await certifiedFailure();
      const body = await certified(() => pay08(c.paymentId));
      const fp = (await admin.query(`SELECT fingerprint, content FROM refund_capability_certificate WHERE id = $1 AND version = $2`, [FINALITY_REF.id, FINALITY_REF.version])).rows[0] as { fingerprint: string; content: string };
      const raw = JSON.stringify(body);
      expect(raw).not.toContain(fp.fingerprint);
      expect(raw).not.toContain('fingerprint');
      expect(raw).not.toContain('approvalRef');
      expect(Object.keys((body.failedAttemptEvidence as Row[])[0]!.certificate as Row).sort()).toEqual(['expiresAt', 'id', 'status', 'version']);
      // LABELLED FIXTURE (triggers off): the record names a version the mirror does not hold: unregistered, not in force, never certified
      await fixture(`UPDATE refund_attempt_failure_finality SET "certificateVersion" = 99 WHERE "refundAttemptId" = $1`, [c.attemptId]);
      expect(await certified(() => entryOf(c.paymentId, c.attemptId))).toMatchObject({ finality: 'not_final', finalityBasis: 'certificate_not_in_force',
        certificate: { id: FINALITY_REF.id, version: 99, expiresAt: null, status: 'unregistered' } });
    });

    it('F8 a revocation racing a read: the read is one snapshot under the capability lock; it is never certified_final after the revocation committed', async () => {
      const c = await certifiedFailure();
      const finality = t.app.get(RefundFinalityService);
      const original = finality.evidenceAfterFailure.bind(finality);
      let revocation: Promise<unknown> | null = null;
      let committedBeforeEvidence = false;
      const spy = vi.spyOn(finality, 'evidenceAfterFailure').mockImplementation(async (q, a) => {
        // mid-read: a revocation is written by the migrator; it needs the capability lock EXCLUSIVE, which this read holds shared
        revocation ??= revoke().then(() => undefined);
        const raced = await Promise.race([revocation.then(() => true), new Promise((r) => setTimeout(() => r(false), 300))]);
        committedBeforeEvidence ||= raced === true;
        return original(q, a);
      });
      try {
        const first = await certified(() => entryOf(c.paymentId, c.attemptId));
        expect(committedBeforeEvidence).toBe(false); // the revocation waited for this read
        expect(first).toMatchObject({ finality: 'certified_final' }); // consistent with the snapshot it read
      } finally {
        spy.mockRestore();
      }
      await (revocation as Promise<unknown> | null);
      try {
        expect(await certified(() => entryOf(c.paymentId, c.attemptId))).toMatchObject({ finality: 'not_final', finalityBasis: 'certificate_not_in_force' });
      } finally {
        await unrevoke();
      }
    });

    it('F9 the read writes nothing: the PAY-08 read transaction is read-only', async () => {
      const c = await certifiedFailure();
      const finality = t.app.get(RefundFinalityService);
      const original = finality.evidenceAfterFailure.bind(finality);
      let writeRefused: unknown = null;
      const spy = vi.spyOn(finality, 'evidenceAfterFailure').mockImplementation(async (q, a) => {
        writeRefused = await refusedWith(q.query(`UPDATE refund_attempt SET "workAfter" = now() WHERE id = $1`, [a.id]));
        return original(q, a);
      });
      try {
        await request(t.app.getHttpServer()).get(`/payment/payments/${c.paymentId}/refunds`).set('authorization', `Bearer ${billing.token}`);
      } finally {
        spy.mockRestore();
      }
      expect(writeRefused).toMatchObject({ code: '25006' }); // read_only_sql_transaction
    });
  });

  describe('D: refusalDetail (0042), the code refund_in_progress unchanged', () => {
    it('D1 a failed, uncertified prior: 409 refund_in_progress with prior_may_still_pay, in the body, in PAY-08 and on replay', async () => {
      const u = await submitted();
      await fail(u.attemptId);
      const r = await relayRefusal(u.paymentId, u.caseId);
      expect([r.status, r.body.code, r.body.refusalDetail]).toEqual([409, 'refund_in_progress', 'prior_may_still_pay']);
      expect(((await pay08(u.paymentId)).refusals as Row[]).find((x) => x.refundAttemptId === r.attemptId)).toMatchObject({ code: 'refund_in_progress', refusalDetail: 'prior_may_still_pay' });
      expect(await one(`SELECT code, "refusalDetail" FROM refund_attempt_refusal WHERE id = $1`, [r.attemptId])).toEqual({ code: 'refund_in_progress', refusalDetail: 'prior_may_still_pay' });
      // replay: the same refused attempt id asked again answers its stored refusal, detail included
      const again = auth.issue({ operation: 'refund', audience: 'payment-service', companyId: COMPANY, refundCaseId: u.caseId, paymentId: u.paymentId, amount: 9000, currency: 'TND',
        reason: 'customer_request', legalOverride: false }, OWNER);
      const replay = await post(t, `/payment/payments/${u.paymentId}/refunds`, billing.token, { refundAttemptId: r.attemptId, refundCaseId: u.caseId, amount: 9000, currency: 'TND',
        reason: 'customer_request', legalOverride: false, receiptSecret: again.secret });
      expect([replay.status, replay.body.code, replay.body.refusalDetail]).toEqual([409, 'refund_in_progress', 'prior_may_still_pay']);
    });

    it('D1b the capture-specific path: an in-flight ordinary refund refuses a refund of the settling capture with prior_in_flight', async () => {
      const s = await submitted();
      const capture = await one(`SELECT id FROM provider_transaction_fact WHERE "paymentId" = $1 AND kind = 'capture' ORDER BY "observedAt" LIMIT 1`, [s.paymentId]);
      const r = await requestRefund(s.paymentId, randomUUID(), { captureFactId: capture.id });
      expect([r.res.status, r.res.body.code, r.res.body.refusalDetail]).toEqual([409, 'refund_in_progress', 'prior_in_flight']);
      expect(await one(`SELECT "refusalDetail" FROM refund_attempt_refusal WHERE id = $1`, [r.attemptId])).toEqual({ refusalDetail: 'prior_in_flight' });
    });

    it('D2 an in-flight prior: prior_in_flight; another refusal code carries no detail (body and PAY-08 null)', async () => {
      const s = await submitted();
      const r = await relayRefusal(s.paymentId, s.caseId);
      expect([r.status, r.body.code, r.body.refusalDetail]).toEqual([409, 'refund_in_progress', 'prior_in_flight']);
      const p = await captured();
      const body = { refundAttemptId: randomUUID(), refundCaseId: randomUUID(), amount: 1, currency: 'TND', reason: 'customer_request', legalOverride: false };
      const rr = auth.issue({ operation: 'refund', audience: 'payment-service', companyId: COMPANY, refundCaseId: body.refundCaseId, paymentId: p.paymentId, amount: 1, currency: 'TND',
        reason: 'customer_request', legalOverride: false }, OWNER);
      const partial = await post(t, `/payment/payments/${p.paymentId}/refunds`, billing.token, { ...body, receiptSecret: rr.secret });
      expect([partial.status, partial.body.code, 'refusalDetail' in partial.body]).toEqual([422, 'refund_amount_not_full', false]);
      expect(((await pay08(p.paymentId)).refusals as Row[])[0]).toMatchObject({ code: 'refund_amount_not_full', refusalDetail: null });
    });

    it('D3 the database refuses a detail with any other code, and an unknown detail; refusals stay append-only', async () => {
      const p = await captured();
      const ins = (code: string, detail: string) => refusedWith(rt(`INSERT INTO refund_attempt_refusal (id, "paymentId", producer, "refundCaseId", code, "refusalDetail")
        VALUES ($1, $2, 'billing-service', $3, $4, $5)`, [randomUUID(), p.paymentId, randomUUID(), code, detail]));
      expect(await ins('refund_amount_not_full', 'prior_in_flight')).toMatchObject({ code: '23514', constraint: 'refund_attempt_refusal_detail' });
      expect(await ins('refund_in_progress', 'because_i_say_so')).toMatchObject({ code: '23514', constraint: 'refund_attempt_refusal_detail' });
      const u = await submitted();
      await fail(u.attemptId);
      const r = await relayRefusal(u.paymentId, u.caseId);
      expect((await refusedWith(rt(`UPDATE refund_attempt_refusal SET "refusalDetail" = 'prior_in_flight' WHERE id = $1`, [r.attemptId]))).code).not.toBe('accepted');
    });

    it('D4 an exception filter passes refusalDetail only on refund_in_progress, only one of its two values (nothing else leaks)', async () => {
      const { PaymentExceptionFilter } = await import('../src/payment-exception.filter.js');
      const f = new PaymentExceptionFilter({ log() {}, error() {}, warn() {} } as never) as unknown as { extraResponseFields(r: unknown): Record<string, unknown> };
      expect(f.extraResponseFields({ code: 'refund_in_progress', refusalDetail: 'prior_may_still_pay' })).toEqual({ refusalDetail: 'prior_may_still_pay' });
      expect(f.extraResponseFields({ code: 'refund_in_progress', refusalDetail: 'x', secret: 'y' })).toEqual({});
      expect(f.extraResponseFields({ code: 'refund_amount_not_full', refusalDetail: 'prior_in_flight' })).toEqual({});
      expect(f.extraResponseFields({ code: 'refund_in_progress', other: 'z' })).toEqual({});
    });
  });

  // Core V2 R3-F2 B-1a (the Owner's GO of 2026-12-01; design Revision 10). CHARACTERIZATION of known limits, not approved behaviour. Barriers are database
  // lock state and times are derived from the database; nothing waits for time to pass.
  describe('B-1a: what the certificate lock and expiry do NOT order (known limits)', () => {
    // every timed writer of both instances is stopped and drained for this block only (the refund workers never start in this suite), then started again
    const timedWriters = () => [t, t2].flatMap((x) => [x.app.get(ExpirySweeper), x.app.get(AttemptResolver), x.app.get(CaptureReconciler), x.app.get(WebhookRetriever),
      x.app.get(OutboxRelayService).relay]);
    beforeAll(async () => {
      expect(await Promise.all(timedWriters().map((w) => w.stop()))).not.toContain('timeout');
    });
    afterAll(() => timedWriters().forEach((w) => w.start()));
    const CAPABILITY_LOCK = `locktype = 'advisory' AND objsubid = 1 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND ((classid::bigint << 32) | objid::bigint) = refund_capability_lock_key()`;
    const lockCount = async (mode: string, granted: boolean) =>
      Number((await one(`SELECT count(*) AS n FROM pg_locks WHERE ${CAPABILITY_LOCK} AND mode = $1 AND granted = $2`, [mode, granted])).n);

    it('T5 a signed notification and an unmatched refund fact COMMIT while PAY-08 holds the certificate lock (a revocation must wait): the answer is already outdated when sent', async () => {
      const c = await certifiedFailure();
      const ref = (await row(c.attemptId)).providerRefundId as string;
      const raw = Buffer.from(JSON.stringify({ eventId: `b1a_${randomUUID()}`, type: 'refund.succeeded', reference: randomUUID(), providerTransactionId: ref, amount: 9000, currency: 'TND' }));
      const deliver = async () => (await request(t2.app.getHttpServer()).post('/payment/webhooks/simulation').set('content-type', 'application/json')
        .set('x-simulation-signature', createHmac('sha256', SECRET).update(raw).digest('hex')).send(raw.toString('utf8'))).status;
      const eventOf = () => one(`SELECT id, state FROM webhook_event WHERE "providerTransactionId" = $1`, [ref]);
      const factOf = () => one(`SELECT id, "paymentId", "refundAttemptId" FROM provider_transaction_fact WHERE kind = 'refund' AND "providerTxnId" = $1`, [ref]);
      const started: Promise<unknown>[] = []; // every write this test starts; all are settled after PAY-08 released its lock, whatever happened
      /**
       * The write finishes, or the database shows someone waiting for the certificate lock; whichever is observed first decides. Neither within the
       * bound (for example a wait on ANOTHER lock) throws, so PAY-08's transaction unwinds instead of waiting for a write that waits for it.
       */
      const committedOrBlocked = async <T>(write: Promise<T>): Promise<T | 'blocked'> => {
        let settled = false;
        const done = write.finally(() => { settled = true; });
        started.push(done);
        done.catch(() => undefined); // awaited below or settled in `finally`: never unhandled
        for (let i = 0; i < 20_000 && !settled; i++) {
          if ((await lockCount('ShareLock', false)) + (await lockCount('ExclusiveLock', false)) > 0) return 'blocked';
        }
        if (!settled) throw new Error('the write neither committed nor waited for the certificate lock');
        return done;
      };
      const finality = t.app.get(RefundFinalityService);
      const original = finality.evidenceAfterFailure.bind(finality);
      const seen: Row = {};
      const spy = vi.spyOn(finality, 'evidenceAfterFailure').mockImplementation(async (q, a) => {
        const state = await original(q, a); // PAY-08's last evidence read is done; its transaction, and the shared lock, are still open
        seen.held = await lockCount('ShareLock', true);
        seen.notification = await committedOrBlocked(deliver());
        seen.eventCommitted = (await eventOf()) !== undefined;
        if (seen.notification === 200) {
          // LABELLED FIXTURE: the notification is older than the unmatched-fact grace; its redelivery runs the real fact writer
          await fixture(`UPDATE webhook_event SET "receivedAt" = now() - interval '1 hour' WHERE "providerTransactionId" = $1`, [ref]);
          seen.redelivery = await committedOrBlocked(deliver());
          seen.fact = await factOf();
        }
        if (seen.redelivery === 200) {
          const revocation = revoke();
          started.push(revocation);
          revocation.catch(() => undefined);
          for (let i = 0; i < 20_000 && (await lockCount('ExclusiveLock', false)) === 0; i++);
          seen.revocationWaits = await lockCount('ExclusiveLock', false);
        }
        seen.heldAfter = await lockCount('ShareLock', true);
        return state;
      });
      let answer: Row | undefined;
      try {
        answer = await certified(() => entryOf(c.paymentId, c.attemptId));
      } finally {
        spy.mockRestore();
        seen.settled = (await Promise.allSettled(started)).map((x) => x.status);
      }
      expect(seen).toMatchObject({ held: 1, notification: 200, eventCommitted: true, redelivery: 200, fact: { paymentId: null, refundAttemptId: null }, revocationWaits: 1, heldAfter: 1,
        settled: ['fulfilled', 'fulfilled', 'fulfilled'] });
      expect(answer, 'stated after the fact had committed').toMatchObject({ state: 'none', finality: 'certified_final' });
      await unrevoke(); // LABELLED FIXTURE: so only the committed fact can explain the next answer
      expect(await certified(() => entryOf(c.paymentId, c.attemptId))).toMatchObject({ state: 'unmatched_fact', finality: 'not_final', finalityBasis: 'evidence_unresolved' });
    });

    it('T6 expiry alone turns certified_final into not_final at the exact expiry instant: no row and no event is written anywhere', async () => {
      // LABELLED TEST-ONLY CERTIFICATE, held by BOTH layers: the database mirror, and the registry override the evaluation already accepts for tests
      const expiresAt = ((await one(`SELECT date_trunc('milliseconds', clock_timestamp() + interval '1 hour') AS at`)).at as Date);
      const cert: RefundCapabilityCertificate = {
        id: `b1a-expiring-${randomUUID().slice(0, 8)}`, version: 1, providerId: 'simulation', scope: 'simulation', issuedAt: '2026-11-24T00:00:00.000Z', expiresAt: expiresAt.toISOString(),
        authorization: 'SYNTHETIC TEST FIXTURE', documentaryBasis: 'SYNTHETIC TEST FIXTURE', adapterMapping: 'SYNTHETIC TEST FIXTURE',
        grants: { terminalFailureFinality: { observations: ['dispatch_rejected', 'provider_failed'] } },
      };
      const ref = { id: cert.id, version: cert.version };
      const fingerprint = certificateFingerprint(cert);
      await mig.query(`INSERT INTO refund_capability_certificate (id, version, fingerprint, "providerId", scope, "issuedAt", "expiresAt", "failureObservations", content, "approvalRef")
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'SYNTHETIC TEST FIXTURE')`,
      [cert.id, cert.version, fingerprint, cert.providerId, cert.scope, cert.issuedAt, cert.expiresAt, ['dispatch_rejected', 'provider_failed'], certificateContent(cert)]);
      const x = await failedUnder({ ...ref, fingerprint });
      const seam = t.app.get(RefundFinalityService) as unknown as { context: (q: unknown) => Promise<RefundCapabilityContext> };
      const context = seam.context.bind(seam);
      /** PAY-08 evaluated at `at` (null: the database's clock, untouched); the real lock and the real SQL run either way. */
      const readAt = async (at: Date | null) => {
        const spy = vi.spyOn(seam, 'context').mockImplementation(async (q) => ({ ...(await context(q)), registry: [cert], ...(at ? { now: at } : {}) }));
        try {
          return await declare([ref], () => entryOf(x.paymentId, x.attemptId));
        } finally {
          spy.mockRestore();
        }
      };
      /** Every row of every table of this disposable database, the outbox included, in ONE consistent read-only snapshot. */
      const everything = async () => {
        const c = await admin.connect();
        try {
          await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
          const { rows } = await c.query(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') ORDER BY relname`);
          const all: Record<string, string> = {};
          for (const { relname } of rows as { relname: string }[]) {
            all[relname] = (await c.query(`SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '-') AS v FROM "${relname}" x`)).rows[0].v as string;
          }
          await c.query('COMMIT');
          return all;
        } finally {
          c.release(true);
        }
      };
      const before = await everything();
      expect(Object.keys(before)).toEqual(expect.arrayContaining(['outbox', 'refund_attempt_failure_finality', 'refund_capability_revocation']));
      const final = { finality: 'certified_final', finalityBasis: 'certified', certificate: { ...ref, expiresAt: cert.expiresAt, status: 'in_force' } };
      expect(await readAt(null)).toMatchObject(final);
      expect(await readAt(new Date(expiresAt.getTime() - 1))).toMatchObject(final);
      expect(await readAt(expiresAt)).toMatchObject({ finality: 'not_final', finalityBasis: 'certificate_not_in_force', certificate: { ...ref, status: 'expired' } });
      expect(await everything()).toEqual(before);
    });
  });

  describe('N: the new fields authorize nothing (negative controls)', () => {
    it('N1 even if PAY-08 said certified_final for an uncertified failure, the replacement stays refused and nothing is dispatched or allocated', async () => {
      const u = await submitted();
      await fail(u.attemptId);
      const finality = t.app.get(RefundFinalityService);
      const lie = vi.spyOn(finality, 'finalityOf').mockResolvedValue({ state: 'none', finality: 'certified_final', finalityBasis: 'certified',
        certificate: { id: 'forged-certificate', version: 1, expiresAt: null, status: 'in_force' } }); // B-0: even with a stated certificate
      try {
        expect(await entryOf(u.paymentId, u.attemptId)).toMatchObject({ finality: 'certified_final' }); // the (forced) statement is visible
        const r = await relayRefusal(u.paymentId, u.caseId);
        expect([r.status, r.body.code]).toEqual([409, 'refund_in_progress']); // decisions never read it
        expect(await mayStillPay(u.attemptId)).toBe(true);
        expect(lie).toHaveBeenCalled();
      } finally {
        lie.mockRestore();
      }
      const before = Number((await one(`SELECT count(*) AS n FROM simulation_refund_dispatch d JOIN refund_attempt a ON a.id = d."idempotencyKey" WHERE a."paymentId" = $1`, [u.paymentId])).n);
      await drain(u.attemptId);
      expect(Number((await one(`SELECT count(*) AS n FROM simulation_refund_dispatch d JOIN refund_attempt a ON a.id = d."idempotencyKey" WHERE a."paymentId" = $1`, [u.paymentId])).n)).toBe(before);
      expect((await admin.query(`SELECT 1 FROM refund_allocation WHERE "paymentId" = $1`, [u.paymentId])).rows).toEqual([]);
    });

    it('N2 the decision paths do not call finalityOf: a replacement, a dispatch and a recovery run without it', async () => {
      const finality = t.app.get(RefundFinalityService);
      const spy = vi.spyOn(finality, 'finalityOf');
      try {
        const c = await certifiedFailure();
        const r = await certified(() => requestRefund(c.paymentId, c.caseId));
        expect(r.res.status).toBe(201);
        await certified(() => drain(r.attemptId, worker2)); // the other instance dispatches
        const x = await storedUnapplied('rejected');
        await recoveryWindow(1, () => recovery.recoverOnce());
        expect((await row(x.attemptId)).status).toBe('failed');
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });
});

import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import amqp, { type ChannelModel } from 'amqplib';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { RabbitMqEventBus, generateServiceToken, kitMigrationsDir, outboxEnvelope, runMigrations } from '@nawara/service-kit';
import { createTestDatabase, type TestDatabase } from '@nawara/service-kit/testing';
import { describeWithEnv } from './support/env.js';
import { spawnService, waitFor, waitForHealth, type LiveService } from './support/process.js';
import { createBillingIdentity, type BillingIdentity } from './support/billing-identity.js';
import { createAuthIdentity, type AuthIdentity } from './support/auth-identity.js';
import { billingPolicy, TEST_PLATFORM } from './support/admission.js';
import { recordDeliveryEvidence } from './support/delivery-evidence.js';

/**
 * Core V2 DO-68 (the Owner's GO of 2026-12-03, decision 4; plan ~/nawara-evidence/do64/do68-real-service-plan.md): cross-process delivery of
 * the seven G6-A fee audit actions to a REAL audit-service, with NO stand-in for Auth.
 *
 * SPAWNED, BUILT processes: organization-service, auth-service, billing-service (under its REAL `billing-service` broker identity) and
 * audit-service, over real HTTP and a real RabbitMQ. Every fee command goes through Billing's HTTP API with a bearer Auth itself issued (the
 * Owner: password and TOTP; the operator: Auth's own confirmation and login codes, read from Auth's disposable outbox as the established
 * real-Auth suites do), and Billing asks the real Auth `/auth/grants`, `/auth/platform-access` and the Organization lookup.
 *
 * SEEDED BY SQL (test setup, not under test): the Organization Service hierarchy and its test activation (this disposable database only, NOT
 * F7), Auth's two Companies and their Owners, Billing's Platform configuration and the Company's own catalog products. DEVELOPMENT AND
 * SIMULATION ONLY. It proves delivery of what it produces, nothing more: DO-68 stays OPEN until the remaining actions are proven too.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ORG_DIR = `${ROOT}apps/organization-service`;
const AUTH_DIR = `${ROOT}apps/auth-service`;
const BILLING_DIR = `${ROOT}apps/billing-service`;
const AUDIT_DIR = `${ROOT}apps/audit-service`;
const PORT = { org: 13781, auth: 13782, billing: 13783, audit: 13784 } as const;
const URL_ = { org: `http://127.0.0.1:${PORT.org}`, auth: `http://127.0.0.1:${PORT.auth}`, billing: `http://127.0.0.1:${PORT.billing}`, audit: `http://127.0.0.1:${PORT.audit}` };
const COMPANY = randomUUID();
const OTHER_COMPANY = randomUUID();
const PLATFORM = randomUUID();
const ORG = randomUUID();
const OWNER = randomUUID();
const OTHER_OWNER = randomUUID();
const OWNER_EMAIL = `owner-${randomUUID().slice(0, 8)}@do68.e2e.test`;
const OTHER_OWNER_EMAIL = `other-${randomUUID().slice(0, 8)}@do68.e2e.test`;
const OPERATOR_EMAIL = `operator-${randomUUID().slice(0, 8)}@do68.e2e.test`;
const PASSWORD = 'do68 fee audit delivery password';
const FEE_ACTIONS = ['fee_cap.set', 'fee_delegation.granted', 'fee_delegation.revoked', 'fee_proposal.created', 'fee_proposal.withdrawn', 'fee_proposal.approved', 'fee_proposal.rejected'];
const RATE_BUCKETS = ['LOGIN_IP', 'LOGIN_IDENTIFIER', 'STEP_UP_OWNER', 'STEP_UP_IP', 'FACTOR_ENROLL_OWNER', 'OPERATOR_REQUEST_IDENTIFIER', 'OPERATOR_REQUEST_IP',
  'OPERATOR_VERIFY_IDENTIFIER', 'OPERATOR_VERIFY_IP', 'OPERATOR_VERIFY_GLOBAL', 'OPERATOR_CONFIRM_IP', 'JOIN_CODE_MANAGE_ACTOR'];
const b64 = () => randomBytes(32).toString('base64');

function totp(secretB32: string, t = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secretB32.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(t / 30_000)));
  const h = createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1]! & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
const nextTotpStep = () => new Promise((r) => setTimeout(r, 30_000 - (Date.now() % 30_000) + 500));

type Res = { status: number; json: any; headers: Headers };

describeWithEnv(
  'Core V2 DO-68: the seven fee audit actions reach the real audit-service exactly once, producer-verified and Company-scoped (real Auth, Organization, Billing, Audit; RabbitMQ with Billing\'s identity)',
  ['TEST_DATABASE_ADMIN_URL', 'TEST_RABBITMQ_URL', 'TEST_RABBITMQ_MGMT_URL'],
  (env) => {
    const dbs: Partial<Record<'org' | 'auth' | 'billing' | 'audit', TestDatabase>> = {};
    const pools: Partial<Record<'org' | 'auth' | 'billing' | 'audit', pg.Pool>> = {};
    let org: LiveService;
    let auth: LiveService;
    let billing: LiveService;
    let audit: LiveService;
    let billingIdentity: BillingIdentity | undefined;
    let authIdentity: AuthIdentity | undefined;
    let amqpConn: ChannelModel;
    let auditEnv: NodeJS.ProcessEnv;
    let ownerToken = '';
    let ownerTotp = '';
    let otherOwnerToken = '';
    let operatorToken = '';
    let operatorId = '';
    const products: string[] = [];
    /** Every secret this suite handled (bearers, step-up and enrollment tokens, one-time codes, TOTP secrets, the password): none may reach Audit. */
    const secrets: string[] = [PASSWORD];
    const AUDIT_QUEUE = 'audit-service.audit';
    const mgmt = async (method: 'GET' | 'PUT' | 'DELETE', path: string, body?: unknown) => {
      const m = new URL(env.TEST_RABBITMQ_MGMT_URL);
      const r = await fetch(`${m.origin}/api${path}`, { method: method as string, headers: { authorization: `Basic ${Buffer.from(`${decodeURIComponent(m.username)}:${decodeURIComponent(m.password)}`).toString('base64')}`, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, json: await r.json().catch(() => null) as any };
    };
    const vhost = () => encodeURIComponent(decodeURIComponent(new URL(env.TEST_RABBITMQ_URL).pathname.slice(1)) || '/');
    /** Audit has CONSUMED and ACKNOWLEDGED everything delivered to it: nothing ready, nothing unacknowledged (the management API's view). */
    const auditQueueIdle = async () => {
      const r = await mgmt('GET', `/queues/${vhost()}/${AUDIT_QUEUE}`);
      return r.status === 200 && r.json.messages === 0 && r.json.messages_unacknowledged === 0 && r.json.consumers >= 1;
    };
    /** The broker's CUMULATIVE acknowledgement count of audit-service's queue. Sampled, so it may lag, but it never counts an ack that did not happen. */
    const auditAcks = async (): Promise<number> => {
      const r = await mgmt('GET', `/queues/${vhost()}/${AUDIT_QUEUE}`);
      const ack = r.json?.message_stats?.ack;
      // strict: a failed response or a missing counter is an error, never a zero (Audit has acknowledged many deliveries by then)
      if (r.status !== 200 || typeof ack !== 'number' || !Number.isInteger(ack) || ack < 1) throw new Error(`no valid acknowledgement counter (status ${r.status})`);
      return ack;
    };
    /** A settled baseline: two equal readings a sampling interval apart (nothing still being acknowledged). */
    async function settledAcks(): Promise<number> {
      let prev = await auditAcks();
      for (;;) {
        await new Promise((r) => setTimeout(r, 6000));
        const now = await auditAcks();
        if (now === prev) return now;
        prev = now;
      }
    }
    /** Auth's OWN live answer for this bearer on the Platform (`GET /auth/platform-access/:id`): the decision Billing relies on. */
    const authAllows = async (token: string) => (await call(URL_.auth, 'GET', token, `/auth/platform-access/${PLATFORM}`)).status === 200;
    /** This suite's fee intents in audit-service's dead letters, inspected without consuming: all held unacked, then requeued together. */
    async function deadFeeLetters(): Promise<string[]> {
      const ch = await amqpConn.createChannel();
      const held: import('amqplib').GetMessage[] = [];
      try {
        for (let m = await ch.get('audit-service.audit.dead', { noAck: false }); m; m = await ch.get('audit-service.audit.dead', { noAck: false })) held.push(m);
      } finally {
        for (const m of held) ch.nack(m, false, true);
        await ch.close().catch(() => undefined);
      }
      const ids = new Set((await intents()).map((i) => i.id));
      return held.map((m) => String(m.properties.messageId ?? '')).filter((id) => ids.has(id));
    }
    const authRead = generateServiceToken();
    const billingRef = generateServiceToken();
    const producerToken = generateServiceToken();

    const q = async <T = Record<string, unknown>>(db: 'org' | 'auth' | 'billing' | 'audit', sql: string, params: unknown[] = []) => (await pools[db]!.query(sql, params)).rows as T[];
    async function call(base: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', token: string | null, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', ...(method !== 'GET' ? { 'idempotency-key': `idem-${randomUUID()}` } : {}), ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
    }
    const billingCall = (method: 'POST' | 'PUT', token: string, path: string, body?: unknown, key?: string) =>
      call(URL_.billing, method, token, path, body, key ? { 'idempotency-key': key } : {});
    const tails = () => ['org', 'auth', 'billing', 'audit'].map((n) => `--- ${n} ---\n${({ org, auth, billing, audit } as Record<string, LiveService | undefined>)[n]?.tail()}`).join('\n');
    /** Billing's committed fee audit intents (its kit outbox), by action. */
    const intents = async () => (await q<{ id: string; name: string; publishedAt: Date | null }>('billing', `SELECT id, name, "publishedAt" FROM outbox WHERE name LIKE 'audit.fee_%' ORDER BY "occurredAt", id`));
    const countIntents = async () => (await intents()).length;
    async function stepUp(purpose: string): Promise<string> {
      await nextTotpStep();
      const code = totp(ownerTotp);
      secrets.push(code);
      const su = await call(URL_.auth, 'POST', ownerToken, '/auth/admin/step-up', { purpose, method: 'totp', code });
      expect(su.status, JSON.stringify(su.json)).toBe(200);
      secrets.push(su.json.stepUpToken);
      return su.json.stepUpToken as string;
    }
    /** An Auth-issued one-time code, read from Auth's own disposable outbox (as stage21c3 does); never logged. */
    async function issuedCode(event: string, userId: string): Promise<string> {
      let code = '';
      await waitFor(async () => {
        const rows = await q<{ code: string | null }>('auth', `SELECT payload->>'code' AS code FROM outbox WHERE name = $1 AND payload->>'userId' = $2 ORDER BY "occurredAt" DESC LIMIT 1`, [event, userId]);
        code = rows[0]?.code ?? '';
        return code.length === 6;
      }, 15_000, `${event} for the operator`);
      secrets.push(code);
      return code;
    }
    async function ownerLogin(email: string): Promise<{ token: string; secret: string }> {
      const start = await call(URL_.auth, 'POST', null, '/auth/login', { email, password: PASSWORD });
      expect(start.json?.status, JSON.stringify(start.json)).toBe('enrollment_required');
      const begin = await call(URL_.auth, 'POST', null, '/auth/admin/enroll/totp', { enrollmentToken: start.json.enrollmentToken });
      const enrollCode = totp(begin.json.secret);
      secrets.push(enrollCode);
      const confirm = await call(URL_.auth, 'POST', null, '/auth/admin/enroll/totp/confirm', { enrollmentToken: start.json.enrollmentToken, factorId: begin.json.factorId, code: enrollCode });
      expect(confirm.status, JSON.stringify(confirm.json)).toBe(200);
      secrets.push(start.json.enrollmentToken, begin.json.secret, confirm.json.accessToken, ...(confirm.json.refreshToken ? [confirm.json.refreshToken] : []));
      return { token: confirm.json.accessToken as string, secret: begin.json.secret as string };
    }
    /** Everything Billing's audit intents became in the live audit-service. */
    const stored = () => q<{ eventId: string; action: string; producerIdentityVerified: boolean | null; schemaVersion: number; companyId: string | null; platformId: string | null; scopeCompany: string | null; scopePlatform: string | null; actorType: string; userKind: string | null }>('audit',
      `SELECT r."eventId", r.action, r."producerIdentityVerified", r."schemaVersion", r."companyId", r."platformId", s."companyId" AS "scopeCompany", s."platformId" AS "scopePlatform", r."actorType", r."userKind"
         FROM audit_record r LEFT JOIN audit_record_scope s ON s."recordId" = r.id AND s.basis = 'verified_producer'
        WHERE r."sourceService" = 'billing-service' AND r.action LIKE 'fee_%'`);
    async function deliveredOnce(): Promise<void> {
      await waitFor(async () => (await intents()).every((r) => r.publishedAt !== null), 60_000, `every fee intent published\n${tails()}`);
      const all = await intents();
      await waitFor(async () => {
        const have = new Set((await stored()).map((r) => r.eventId));
        return all.every((r) => have.has(r.id));
      }, 90_000, `audit-service recorded every fee intent\n${tails()}`);
    }

    beforeAll(async () => {
      for (const k of ['org', 'auth', 'billing', 'audit'] as const) dbs[k] = await createTestDatabase(env.TEST_DATABASE_ADMIN_URL, `e2e${k}do68`);
      await runMigrations(dbs.org!.url, [kitMigrationsDir, `${ORG_DIR}/db/migrations/`]);
      await runMigrations(dbs.auth!.url, [`${AUTH_DIR}/db/migrations/`], { fileTransaction: 'strip', strictHistory: true, adoptLegacyChecksums: true });
      await runMigrations(dbs.billing!.url, [kitMigrationsDir, `${BILLING_DIR}/db/migrations/`]);
      await runMigrations(dbs.audit!.url, [kitMigrationsDir, `${AUDIT_DIR}/db/migrations/`]);
      for (const k of ['org', 'auth', 'billing', 'audit'] as const) pools[k] = new pg.Pool({ connectionString: dbs[k]!.url, max: 3 });

      // Organization Service: the hierarchy, then its test activation (this disposable database only; NOT F7)
      await q('org', `INSERT INTO company(id, name) VALUES ($1, 'DO-68 Company')`, [COMPANY]);
      await q('org', `INSERT INTO platform(id, "companyId", name) VALUES ($1, $2, 'DO-68 Platform')`, [PLATFORM, COMPANY]);
      await q('org', `INSERT INTO organization(id, "platformId", name) VALUES ($1, $2, 'DO-68 Organization')`, [ORG, PLATFORM]);
      await q('org', `UPDATE ownership_state SET environment_class = COALESCE(environment_class, 'fresh')`);
      if ((await q<{ phase: string }>('org', `SELECT phase FROM ownership_state`))[0]!.phase === 'PREPARED') await q('org', `UPDATE ownership_state SET phase = 'VERIFIED', verified_digest = 'test'`);
      await q('org', `UPDATE ownership_state SET phase = 'ACTIVATABLE', approved_by = 'test', approved_reference = 'test', approved_at = now()`);
      await q('org', `UPDATE ownership_state SET phase = 'ACTIVE', activated_by = 'test', activated_at = now()`);

      // Auth: two Companies and their Owners only; the Platform and the Organization reach Auth through its real `ensure`
      const hash = await bcrypt.hash(PASSWORD, 4);
      for (const [company, owner, email] of [[COMPANY, OWNER, OWNER_EMAIL], [OTHER_COMPANY, OTHER_OWNER, OTHER_OWNER_EMAIL]] as const) {
        await q('auth', `INSERT INTO company(id, name) VALUES ($1, 'DO-68 Company')`, [company]);
        const c = await pools.auth!.connect();
        try {
          await c.query('BEGIN');
          await c.query(`INSERT INTO "user"(id, kind, email, "passwordHash", role) VALUES ($1, 'owner', $2, $3, 'admin')`, [owner, email, hash]);
          await c.query(`INSERT INTO owner("userId", "companyId") VALUES ($1, $2)`, [owner, company]);
          await c.query('COMMIT');
        } finally {
          c.release();
        }
      }

      // Billing: the Platform's commercial configuration and three of the Company's own personal products (one per proposal outcome)
      await q('billing', `INSERT INTO billing_platform ("platformId", "companyId", currency, "createdBy") VALUES ($1, $2, 'TND', $3)`, [PLATFORM, COMPANY, randomUUID()]);
      for (const code of ['do68-a', 'do68-b', 'do68-c']) {
        products.push((await q<{ id: string }>('billing', `INSERT INTO product (producer, "sellerType", "sellerId", code, name, status, "subscriptionTarget", "platformId")
          VALUES ('billing-owner', 'company', $1, $2, 'Personal plan', 'active', 'personal', $3) RETURNING id`, [COMPANY, code, PLATFORM]))[0]!.id);
      }

      amqpConn = await amqp.connect(env.TEST_RABBITMQ_URL);
      billingIdentity = await createBillingIdentity(env as { TEST_RABBITMQ_URL: string; TEST_RABBITMQ_MGMT_URL: string });
      authIdentity = await createAuthIdentity(env as { TEST_RABBITMQ_URL: string; TEST_RABBITMQ_MGMT_URL: string });

      // audit-service first: it declares its queue, so nothing Billing publishes is dropped (the S1d ordering hazard)
      auditEnv = { NODE_ENV: 'test', PORT: String(PORT.audit), DATABASE_URL: dbs.audit!.url, RABBITMQ_URL: env.TEST_RABBITMQ_URL };
      audit = spawnService('audit', AUDIT_DIR, auditEnv);
      org = spawnService('organization', ORG_DIR, {
        NODE_ENV: 'test', PORT: String(PORT.org), DATABASE_URL: dbs.org!.url, AUTH_SERVICE_URL: 'http://127.0.0.1:1',
        SERVICE_TOKENS: `auth-service:${authRead.digest},billing-service:${billingRef.digest}`,
        SERVICE_POLICY: JSON.stringify({ callers: {
          'auth-service': { capabilities: ['hierarchy.read'], allowedPlatforms: [PLATFORM] },
          'billing-service': { capabilities: ['hierarchy.reference.read'], allowedPlatforms: [PLATFORM] },
        } }),
      });
      const authEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'test', PORT: String(PORT.auth), DATABASE_URL: dbs.auth!.url, AUTH_EVENTS: 'on', RABBITMQ_URL: env.TEST_RABBITMQ_URL,
        JWT_SECRET: b64(), OPERATOR_CODE_PEPPER: b64(), SECRET_KEY_PEPPER: b64(), THROTTLE_KEY_PEPPER: b64(), JOIN_CODE_PEPPER: b64(),
        TOTP_ENCRYPTION_KEYS: `k1:${b64()}`, TOTP_ENCRYPTION_ACTIVE_KEY_ID: 'k1', WEBAUTHN_RP_ID: 'auth.e2e.test', WEBAUTHN_ORIGINS: 'https://auth.e2e.test',
        BCRYPT_COST: '4', REQUIRE_CONTACT_VERIFICATION: 'false', WORK_TIMEZONE: 'UTC', ...Object.fromEntries(RATE_BUCKETS.map((b) => [`RATE_${b}_LIMIT`, '100000'])),
        AUTH_HIERARCHY_SOURCE: 'organization-service', ORGANIZATION_SERVICE_URL: URL_.org, ORGANIZATION_SERVICE_TOKEN: authRead.token,
      };
      try {
        await waitForHealth(`${URL_.org}/health`, 30_000);
        await waitForHealth(`${URL_.audit}/health`, 30_000);
      } catch (e) {
        throw new Error(`${String(e)}\n${tails()}`);
      }
      // Auth's real switch (its own operator CLI), in this disposable database only. NOT F7.
      const retired = spawnSync('node', ['dist/cli/main.js', 'hierarchy-retire', '--actor', 'do68-test', '--evidence', 'do68 disposable test activation', '--fresh'],
        { cwd: AUTH_DIR, env: { ...process.env, ...authEnv }, encoding: 'utf8', timeout: 60_000 });
      expect(retired.status, `${retired.stdout}\n${retired.stderr}`).toBe(0);
      auth = spawnService('auth', AUTH_DIR, authEnv);
      billing = spawnService('billing', BILLING_DIR, {
        NODE_ENV: 'test', PORT: String(PORT.billing), DATABASE_URL: dbs.billing!.url, AUTH_SERVICE_URL: URL_.auth,
        RABBITMQ_URL: billingIdentity!.url(env.TEST_RABBITMQ_URL), // Billing's REAL broker identity: Audit verifies the producer from it
        BILLING_SUPPORTED_CURRENCIES: 'TND', SERVICE_TOKENS: `test-producer:${producerToken.digest}`,
        BILLING_SERVICE_POLICY: billingPolicy('test-producer').BILLING_SERVICE_POLICY.replaceAll(TEST_PLATFORM, PLATFORM),
        BILLING_DISPATCH_INTERVAL_MS: '300', BILLING_RECONCILE_INTERVAL_MS: '3600000',
        // no payment request exists in this suite: Payment is never called (an unreachable address, a throwaway token)
        PAYMENT_SERVICE_URL: 'http://127.0.0.1:9', PAYMENT_SERVICE_TOKEN: generateServiceToken().token,
        ORGANIZATION_SERVICE_URL: URL_.org, ORGANIZATION_REFERENCE_TOKEN: billingRef.token,
      });
      try {
        await Promise.all([waitForHealth(`${URL_.auth}/health`, 30_000), waitForHealth(`${URL_.billing}/health`, 30_000)]);
      } catch (e) {
        throw new Error(`${e instanceof Error ? e.message : String(e)}\n${tails()}`);
      }
      ({ token: ownerToken, secret: ownerTotp } = await ownerLogin(OWNER_EMAIL));
      ({ token: otherOwnerToken } = await ownerLogin(OTHER_OWNER_EMAIL));
      // the Organization (and its Platform) reach Auth through its real `ensure`: the Owner's first touch
      const su = await stepUp('join_code.create');
      const jc = await call(URL_.auth, 'POST', ownerToken, `/auth/organizations/${ORG}/join-codes`, { audience: 'member', requiresApproval: false, requiresSubscription: false }, { 'x-step-up-token': su });
      expect(jc.status, JSON.stringify(jc.json)).toBe(201);
      // the operator: created by the Owner (step-up), confirmed and logged in with Auth's own codes
      const created = await call(URL_.auth, 'POST', ownerToken, '/auth/admin/operators', { email: OPERATOR_EMAIL }, { 'x-step-up-token': await stepUp('operator.create') });
      expect(created.status, JSON.stringify(created.json)).toBe(201);
      operatorId = created.json.id;
      const confirmed = await call(URL_.auth, 'POST', null, '/auth/admin/operators/confirm', { email: OPERATOR_EMAIL, code: await issuedCode('admin.operator_confirmation_code_issued', operatorId) });
      expect(confirmed.status, JSON.stringify(confirmed.json)).toBe(204);
      expect((await call(URL_.auth, 'POST', null, '/auth/admin/login/operator/request-code', { email: OPERATOR_EMAIL })).status).toBe(204);
      const login = await call(URL_.auth, 'POST', null, '/auth/admin/login/operator/verify-code', { email: OPERATOR_EMAIL, code: await issuedCode('admin.operator_code_issued', operatorId) });
      expect(login.status, JSON.stringify(login.json)).toBe(200);
      operatorToken = login.json.accessToken;
      secrets.push(operatorToken, ...(login.json.refreshToken ? [login.json.refreshToken] : []), producerToken.token);
    }, 300_000);

    afterAll(async () => {
      for (const s of [billing, auth, org, audit]) await s?.stop();
      await billingIdentity?.remove();
      await authIdentity?.remove();
      await amqpConn?.close().catch(() => undefined);
      for (const k of ['org', 'auth', 'billing', 'audit'] as const) await pools[k]?.end();
      for (const k of ['org', 'auth', 'billing', 'audit'] as const) await dbs[k]?.drop();
    }, 60_000);

    const capPath = `/billing/admin/platforms/${PLATFORM}/fee-caps`;
    const delegationsPath = `/billing/admin/platforms/${PLATFORM}/fee-delegations`;
    const proposalsPath = `/billing/platforms/${PLATFORM}/fee-proposals`;
    let delegationId = '';
    const proposals: string[] = [];

    it('refusals by the REAL Auth write nothing: an Owner of another Company, an unassigned operator, a service credential and no bearer', async () => {
      const before = await countIntents();
      // Auth's OWN live decision first: neither the other Company's Owner nor the unassigned operator may act on this Platform; the Owner may
      expect([await authAllows(ownerToken), await authAllows(otherOwnerToken), await authAllows(operatorToken)]).toEqual([true, false, false]);
      expect((await billingCall('PUT', otherOwnerToken, capPath, { amount: 500 })).status).toBe(404); // another Company's Platform: the collapsed 404
      expect((await billingCall('POST', otherOwnerToken, delegationsPath, { operatorUserId: operatorId })).status).toBe(404);
      const unassigned = await billingCall('POST', operatorToken, proposalsPath, { organizationId: ORG, productId: products[0], amount: 100 });
      expect(unassigned.status, JSON.stringify(unassigned.json)).toBe(404); // Billing's guard asks Auth's /auth/platform-access first: the collapsed 404
      expect((await billingCall('PUT', producerToken.token, capPath, { amount: 500 })).status).toBe(401); // a service credential is never an Owner
      expect((await call(URL_.billing, 'PUT', null, capPath, { amount: 500 })).status).toBe(401);
      expect(await countIntents()).toBe(before);
      expect(await q('billing', `SELECT 1 FROM fee_cap WHERE "platformId" = $1`, [PLATFORM])).toEqual([]);
    }, 60_000);

    it('fee_cap.set: once per new cap version; a replay, the same amount again and a conflicting reuse of the key add no intent', async () => {
      const key = `cap-${randomUUID()}`;
      const set = await billingCall('PUT', ownerToken, capPath, { amount: 1000 }, key);
      expect(set.status, JSON.stringify(set.json)).toBe(201);
      const replay = await billingCall('PUT', ownerToken, capPath, { amount: 1000 }, key);
      expect([replay.status, replay.headers.get('idempotent-replayed')]).toEqual([201, 'true']);
      expect((await billingCall('PUT', ownerToken, capPath, { amount: 1000 })).status).toBe(200); // the current cap already has this amount: nothing written
      expect((await billingCall('PUT', ownerToken, capPath, { amount: 2000 }, key)).status).toBe(409); // the key reused for another body
      expect((await intents()).map((r) => r.name)).toEqual(['audit.fee_cap.set']);
    }, 60_000);

    it('the operator\'s Platform assignment is Auth\'s; without a Billing delegation a proposal is still refused and writes nothing', async () => {
      const grant = await call(URL_.auth, 'POST', ownerToken, `/auth/admin/operators/${operatorId}/platform-assignments`, { platformId: PLATFORM }, { 'x-step-up-token': await stepUp('platform_assignment.grant') });
      expect(grant.status, JSON.stringify(grant.json)).toBe(201);
      expect(await authAllows(operatorToken)).toBe(true); // Auth now places the operator on the Platform
      const before = await countIntents();
      const r = await billingCall('POST', operatorToken, proposalsPath, { organizationId: ORG, productId: products[0], amount: 100 });
      expect([r.status, r.json?.code], JSON.stringify(r.json)).toEqual([403, 'operation_not_permitted']);
      expect(await countIntents()).toBe(before);
    }, 90_000);

    it('fee_delegation.granted, then three proposals by the operator: approved, rejected and withdrawn; deciding again is refused and adds nothing', async () => {
      const d = await billingCall('POST', ownerToken, delegationsPath, { operatorUserId: operatorId });
      expect(d.status, JSON.stringify(d.json)).toBe(201);
      delegationId = d.json.id;
      expect((await billingCall('POST', ownerToken, delegationsPath, { operatorUserId: operatorId })).status).toBe(200); // already delegated: answered as it is
      for (const productId of products) {
        const p = await billingCall('POST', operatorToken, proposalsPath, { organizationId: ORG, productId, amount: 100 });
        expect(p.status, JSON.stringify(p.json)).toBe(201);
        proposals.push(p.json.id);
      }
      expect((await billingCall('POST', operatorToken, proposalsPath, { organizationId: ORG, productId: products[0], amount: 100 })).status).toBe(409); // one pending per product
      expect((await billingCall('POST', ownerToken, `/billing/admin/fee-proposals/${proposals[0]}/approve`)).status).toBe(200);
      expect((await billingCall('POST', ownerToken, `/billing/admin/fee-proposals/${proposals[1]}/reject`)).status).toBe(200);
      expect((await billingCall('POST', operatorToken, `${proposalsPath}/${proposals[2]}/withdraw`)).status).toBe(200);
      const before = await countIntents();
      expect((await billingCall('POST', ownerToken, `/billing/admin/fee-proposals/${proposals[0]}/reject`)).status).toBe(409); // not pending
      expect((await billingCall('POST', otherOwnerToken, `/billing/admin/fee-proposals/${proposals[1]}/approve`)).status).toBe(404); // another Company's Owner
      expect(await countIntents()).toBe(before);
    }, 60_000);

    it('Auth\'s LIVE Platform access decides: the operator\'s assignment revoked in Auth (Billing\'s delegation still active) refuses a proposal and writes nothing', async () => {
      const revoke = await call(URL_.auth, 'DELETE', ownerToken, `/auth/admin/operators/${operatorId}/platform-assignments/${PLATFORM}`, undefined,
        { 'x-step-up-token': await stepUp('platform_assignment.revoke') });
      expect([200, 204], JSON.stringify(revoke.json)).toContain(revoke.status);
      expect(await authAllows(operatorToken)).toBe(false); // Auth's own live answer after the revocation
      const before = await countIntents();
      const proposalsBefore = (await q('billing', `SELECT 1 FROM fee_proposal`)).length;
      const r = await billingCall('POST', operatorToken, proposalsPath, { organizationId: ORG, productId: products[0], amount: 100 });
      expect(r.status, JSON.stringify(r.json)).toBe(404); // Billing's guard follows Auth's live answer; its own delegation is still active
      expect(await countIntents()).toBe(before);
      expect((await q('billing', `SELECT 1 FROM fee_proposal`)).length).toBe(proposalsBefore);
      const regrant = await call(URL_.auth, 'POST', ownerToken, `/auth/admin/operators/${operatorId}/platform-assignments`, { platformId: PLATFORM },
        { 'x-step-up-token': await stepUp('platform_assignment.grant') });
      expect([200, 201], JSON.stringify(regrant.json)).toContain(regrant.status);
      expect(await authAllows(operatorToken)).toBe(true);
    }, 120_000);

    it('fee_delegation.revoked: once; revoking again adds nothing, and the operator can no longer propose', async () => {
      const r = await billingCall('POST', ownerToken, `${delegationsPath}/${delegationId}/revoke`);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const before = await countIntents();
      expect((await billingCall('POST', ownerToken, `${delegationsPath}/${delegationId}/revoke`)).status).toBe(200); // already revoked: answered as it is
      expect((await billingCall('POST', operatorToken, proposalsPath, { organizationId: ORG, productId: products[0], amount: 100 })).status).toBe(403);
      expect(await countIntents()).toBe(before);
      expect((await intents()).map((x) => x.name.slice('audit.'.length)).sort()).toEqual([
        'fee_cap.set', 'fee_delegation.granted', 'fee_delegation.revoked', 'fee_proposal.approved', 'fee_proposal.created', 'fee_proposal.created', 'fee_proposal.created',
        'fee_proposal.rejected', 'fee_proposal.withdrawn',
      ]);
    }, 60_000);

    it('every fee intent reaches the live audit-service EXACTLY ONCE as its action, producer-verified, version 2, with the Platform\'s Company as trusted scope and no Platform', async () => {
      await deliveredOnce();
      const all = await intents();
      const rows = await stored();
      for (const i of all) {
        const r = rows.filter((x) => x.eventId === i.id);
        expect(r.length, `${i.name} stored once`).toBe(1);
        expect(r[0]).toMatchObject({ action: i.name.slice('audit.'.length), producerIdentityVerified: true, schemaVersion: 2, companyId: COMPANY, platformId: null, scopeCompany: COMPANY, scopePlatform: null });
      }
      expect([...new Set(rows.map((r) => r.action))].sort()).toEqual([...FEE_ACTIONS].sort());
      // the actor is the verified human: the Owner for the Owner's commands, the operator for the operator's
      expect(rows.filter((r) => ['fee_proposal.created', 'fee_proposal.withdrawn'].includes(r.action)).every((r) => r.actorType === 'user' && r.userKind === 'operator')).toBe(true);
      expect(rows.filter((r) => !['fee_proposal.created', 'fee_proposal.withdrawn'].includes(r.action)).every((r) => r.actorType === 'user' && r.userKind === 'owner')).toBe(true);
    }, 180_000);

    it('atomicity: a fee fact that fails at COMMIT leaves neither the fact nor its audit intent (the intent is in the fact\'s own transaction)', async () => {
      // TEST-ONLY, this disposable database: a deferred constraint trigger fails the cap of 7777 at COMMIT, after the command wrote both rows
      await q('billing', `CREATE FUNCTION do68_fail_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.amount = 7777 THEN RAISE EXCEPTION 'do68 test: commit-time failure'; END IF; RETURN NEW; END $$`);
      await q('billing', `CREATE CONSTRAINT TRIGGER do68_fail_at_commit AFTER INSERT ON fee_cap DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION do68_fail_at_commit()`);
      try {
        const before = await countIntents();
        const r = await billingCall('PUT', ownerToken, capPath, { amount: 7777 });
        expect(r.status, JSON.stringify(r.json)).toBeGreaterThanOrEqual(500);
        expect(await q('billing', `SELECT 1 FROM fee_cap WHERE amount = 7777`)).toEqual([]);
        expect(await countIntents()).toBe(before);
      } finally {
        await q('billing', `DROP TRIGGER do68_fail_at_commit ON fee_cap`);
        await q('billing', `DROP FUNCTION do68_fail_at_commit()`);
      }
    }, 60_000);

    it('restart: an intent committed while audit-service is DOWN waits in its queue and is recorded once after the restart', async () => {
      await audit.stop();
      const set = await billingCall('PUT', ownerToken, capPath, { amount: 1500 });
      expect(set.status, JSON.stringify(set.json)).toBe(201);
      const pending = (await intents()).at(-1)!;
      await waitFor(async () => (await q<{ publishedAt: Date | null }>('billing', `SELECT "publishedAt" FROM outbox WHERE id = $1`, [pending.id]))[0]!.publishedAt !== null, 30_000, 'published while Audit is down');
      expect((await stored()).some((r) => r.eventId === pending.id)).toBe(false);
      audit = spawnService('audit', AUDIT_DIR, auditEnv);
      await waitForHealth(`${URL_.audit}/health`, 30_000);
      await waitFor(async () => (await stored()).filter((r) => r.eventId === pending.id).length === 1, 60_000, `recorded after the restart\n${tails()}`);
    }, 150_000);

    it('retry: Billing\'s relay is REFUSED by the broker (its topic grant withdrawn on this test broker), retries, and after the grant returns the intent is recorded once', async () => {
      const path = `/topic-permissions/${vhost()}/billing-service`;
      const [grant] = (await mgmt('GET', path)).json as Array<{ exchange: string; write: string; read: string }>;
      expect(grant!.write).toContain('audit\\.fee_cap\\.set');
      let id = '';
      try {
        expect((await mgmt('PUT', path, { exchange: grant!.exchange, write: '^$', read: grant!.read })).status).toBeLessThan(300);
        // RabbitMQ caches a channel's topic decisions: close Billing's connections, so it reconnects under the withdrawn grant
        const listed = await mgmt('GET', '/connections');
        expect(listed.status).toBe(200);
        const conns = (listed.json as Array<{ name: string; user: string }>).filter((c) => c.user === 'billing-service');
        expect(conns.length).toBeGreaterThan(0);
        for (const c of conns) expect((await mgmt('DELETE', `/connections/${encodeURIComponent(c.name)}`)).status).toBeLessThan(300);
        expect((await billingCall('PUT', ownerToken, capPath, { amount: 1600 })).status).toBe(201);
        id = (await intents()).at(-1)!.id;
        // refused at least once: the row carries a failed attempt and is still unpublished
        await waitFor(async () => { const [r] = await q<{ attempts: number; publishedAt: Date | null }>('billing', `SELECT attempts, "publishedAt" FROM outbox WHERE id = $1`, [id]); return r!.attempts >= 1 && r!.publishedAt === null; }, 30_000, `the relay's publish refused\n${tails()}`);
      } finally {
        expect((await mgmt('PUT', path, grant)).status).toBeLessThan(300);
      }
      await waitFor(async () => (await stored()).filter((r) => r.eventId === id).length === 1, 120_000, `recorded after the relay's retry\n${tails()}`);
    }, 180_000);

    it('in-flight crash: audit-service KILLED while holding an unacknowledged delivery (its insert blocked); the broker redelivers and it is recorded once', async () => {
      const before = new Set((await intents()).map((i) => i.id));
      await waitFor(async () => { const have = new Set((await stored()).map((r) => r.eventId)); return [...before].every((x) => have.has(x)); }, 60_000, 'every earlier intent recorded');
      const lock = await pools.audit!.connect();
      let id = '';
      try {
        await lock.query('BEGIN');
        await lock.query('LOCK TABLE audit_record IN ACCESS EXCLUSIVE MODE');
        expect((await billingCall('PUT', ownerToken, capPath, { amount: 1700 })).status).toBe(201);
        id = (await intents()).at(-1)!.id;
        // Audit is blocked INSIDE its insert (an ungranted lock on audit_record): it acknowledges only after persisting, so this delivery is in
        // flight, and every earlier intent is already recorded, so it is this one
        await waitFor(async () => (await q('audit', `SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'audit_record' AND NOT l.granted`)).length > 0, 30_000, 'Audit blocked mid-insert');
        await audit.kill(); // SIGKILL: no ack, no drain
      } finally {
        await lock.query('ROLLBACK').catch(() => undefined);
        lock.release();
      }
      expect((await stored()).some((r) => r.eventId === id)).toBe(false);
      audit = spawnService('audit', AUDIT_DIR, auditEnv);
      await waitForHealth(`${URL_.audit}/health`, 30_000);
      await waitFor(async () => (await stored()).filter((r) => r.eventId === id).length === 1, 60_000, `redelivered and recorded once\n${tails()}`);
      await waitFor(auditQueueIdle, 30_000, 'the redelivery acknowledged');
    }, 150_000);

    it('duplicates: a relay crash between the broker\'s confirm and the stamp re-sends the SAME envelope (Billing\'s own identity): recorded once', async () => {
      // A published row can never be re-armed (the kit's database guard refuses it), so the duplicate is sent exactly as the relay would: the
      // row's own envelope (`outboxEnvelope`, serialization pipeline v1) through the kit's bus, as billing-service. As stage21c2 does for Auth.
      const [row] = await q<{ id: string; name: string; payload: Record<string, unknown>; correlationId: string | null; eventVersion: number; occurredAt: Date; attempts: number }>('billing',
        `SELECT id, name, payload, "correlationId", "eventVersion", "occurredAt", attempts FROM outbox WHERE name = 'audit.fee_proposal.approved'`);
      const baseline = await settledAcks(); // every earlier delivery already acknowledged
      const bus = new RabbitMqEventBus({ url: billingIdentity!.url(env.TEST_RABBITMQ_URL) });
      try {
        const envelope = outboxEnvelope(row!, 'billing-service');
        await bus.publish(envelope);
        await bus.publish(envelope);
      } finally {
        await bus.close();
      }
      // both copies CONSUMED and ACKNOWLEDGED by Audit (the cumulative ack count advanced by two: not merely confirmed by the broker), none dead-lettered
      await waitFor(async () => (await auditAcks()) >= baseline + 2, 60_000, `audit-service acknowledged both duplicates\n${tails()}`);
      expect(await deadFeeLetters()).toEqual([]);
      expect((await stored()).filter((r) => r.eventId === row!.id).length).toBe(1);
    }, 90_000);

    it('producer identity: another service\'s broker identity is REFUSED a fee action by the broker; nothing forged is ever trusted scope', async () => {
      const conn = await amqp.connect(authIdentity!.url(env.TEST_RABBITMQ_URL));
      const refused = await new Promise<number | undefined>((resolve) => {
        void (async () => {
          const ch = await conn.createConfirmChannel();
          ch.on('error', (e: { code?: number }) => resolve(e.code));
          ch.publish('nawara.events', 'audit.fee_cap.set', Buffer.from('{}'), { messageId: randomUUID(), userId: 'auth-service' });
          await ch.waitForConfirms().then(() => resolve(undefined), () => undefined);
        })();
      });
      await conn.close().catch(() => undefined);
      expect(refused).toBe(403);
      // no record of a fee action from any other source, and every fee record with trusted scope is Billing's verified own
      expect(await q('audit', `SELECT 1 FROM audit_record WHERE action LIKE 'fee_%' AND "sourceService" <> 'billing-service'`)).toEqual([]);
      expect(await q('audit', `SELECT 1 FROM audit_record r JOIN audit_record_scope s ON s."recordId" = r.id WHERE r.action LIKE 'fee_%' AND r."producerIdentityVerified" IS NOT TRUE`)).toEqual([]);
    }, 60_000);

    it('no fee intent was dead-lettered by audit-service, and no Audit row or scope carries any token, code, TOTP secret or the password this suite handled', async () => {
      expect(await deadFeeLetters()).toEqual([]);
      // EVERY persisted Audit row (all sources, all columns, scopes included) against every secret this suite handled
      const text = JSON.stringify(await q('audit', `SELECT row_to_json(r) FROM audit_record r`)) + JSON.stringify(await q('audit', `SELECT row_to_json(s) FROM audit_record_scope s`));
      expect(secrets.length).toBeGreaterThan(10);
      for (const secret of secrets) expect(text.includes(secret), 'a secret reached Audit').toBe(false);
      // Core V2 DO-68 S4: every fee intent of this suite, stored exactly once as its action, as per-action CI evidence (basis generic)
      const fee = await intents();
      const once = await q<{ k: string; action: string; c: number }>('audit', `SELECT "eventId"::text AS k, min(action) AS action, count(*)::int AS c FROM audit_record
        WHERE "sourceService" = 'billing-service' AND action LIKE 'fee_%' GROUP BY 1`);
      const byId = new Map(once.map((r) => [r.k, r]));
      expect(fee.filter((r) => byId.get(r.id)?.c !== 1 || byId.get(r.id)?.action !== r.name.slice('audit.'.length)).map((r) => r.name), 'a fee intent not stored exactly once as itself').toEqual([]);
      await recordDeliveryEvidence(pools.audit!, 'generic', fee.map((r) => ({ source: 'billing-service', eventId: r.id, action: r.name.slice('audit.'.length) })));
    }, 30_000);
  },
);

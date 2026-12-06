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
import { billingPolicy, TEST_PLATFORM } from './support/admission.js';
import { createPaymentIdentity, type PaymentIdentity } from './support/payment-identity.js';
import { createBillingIdentity, type BillingIdentity } from './support/billing-identity.js';
import { recordDeliveryEvidence } from './support/delivery-evidence.js';

/**
 * Core V2 DO-68 PR 1 (the Owner's GO of 2026-12-06, "DO-68 DELIVERY VALIDATION"; main a9a1a24): cross-process delivery of the DO-64 financial
 * audit actions to a REAL audit-service, each NAMED and checked as stored, not only counted:
 *   N1 `refund_attempt.discrepancy_recorded`, N2 `refund_allocation.excess_recorded` (Payment; version 2, the Company of the attempt's CONSUMED
 *   Auth receipt), N3 `provider_observation.quarantined` (Payment; version 1, no scope), N4 `recovery_review.recorded` (Billing; version 1, no
 *   scope: F7 gated), N5 `recovery_restriction.suspended` / `.suspension_revoked` (Billing; version 2, the Company Auth answered when it
 *   CONSUMED the Owner's receipt; #576).
 * For every claimed action: produced by the right service (its outbox), published by its relay, stored ONCE by the live audit-service under that
 * service's broker-verified identity, with the cataloged version and actor, and exactly the approved scope (or none). The Owner's Company
 * timeline (AUD-03, Auth's live grants) shows a scoped record to its Company's Owner and never to another Company's.
 *
 * SPAWNED, BUILT processes: organization-service (Billing's and Payment's Organization reference reads), auth-service, payment-service
 * (simulation provider, under its REAL `payment-service` broker identity), ONE billing-service (its REAL `billing-service` identity) and
 * audit-service, over real HTTP and a real RabbitMQ. DEVELOPMENT AND SIMULATION ONLY; never production.
 *
 * SEEDED BY SQL (test setup, not under test): Organization Service's hierarchy and its TEST activation (this disposable database only; NOT F7,
 * as in `do68-fee-audit-delivery`), Auth's Companies, Owners and Organization memberships (Auth keeps its local hierarchy here: the same ids),
 * Billing's Platform configuration and catalog. LABELLED TEST-ONLY FIXTURE: provider notifications signed by the test through Payment's real
 * webhook pipeline (`signed`), as `do73` and `s-int-evidence-completeness` do. No financial row is written by SQL.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DIR = {
  org: `${ROOT}apps/organization-service`, auth: `${ROOT}apps/auth-service`, billing: `${ROOT}apps/billing-service`,
  payment: `${ROOT}apps/payment-service`, audit: `${ROOT}apps/audit-service`,
} as const;
const PORT = { org: 13981, auth: 13982, billing: 13983, payment: 13984, audit: 13986 } as const;
const URL_ = Object.fromEntries(Object.entries(PORT).map(([k, p]) => [k, `http://127.0.0.1:${p}`])) as Record<keyof typeof PORT, string>;
const COMPANY = 'aaaaaaaa-0000-4000-8000-00000000c0de'; // the Company of TEST_PLATFORM (support/admission.ts)
const OTHER_COMPANY = randomUUID();
const BILLING_QUEUE = 'billing.payment-events';
const PASSWORD = 'do68 financial audit delivery password';
const WEBHOOK_SECRET = randomBytes(32).toString('hex');
const BASE = 100;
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

type Owner = { id: string; email: string; company: string; token: string; totp: string; lastStep: number };
type Member = { id: string; email: string; token: string };
type Stored = {
  eventId: string; action: string; sourceService: string; producerIdentityVerified: boolean | null; schemaVersion: number; actorType: string; actorId: string;
  userKind: string | null; organizationId: string | null; resourceType: string; resourceId: string; companyId: string | null; platformId: string | null;
  scopeCompany: string | null; scopePlatform: string | null; scopeRows: number;
};

describeWithEnv(
  'Core V2 DO-68 PR 1: the DO-64 financial audit actions reach the real audit-service exactly once, producer-verified, with exactly their approved scope (real Organization, Auth, Payment, Billing, Audit; RabbitMQ with each producer\'s identity; simulation)',
  ['TEST_DATABASE_ADMIN_URL', 'TEST_RABBITMQ_URL', 'TEST_RABBITMQ_MGMT_URL'],
  (env) => {
    const dbs: Partial<Record<keyof typeof DIR, TestDatabase>> = {};
    const pools: Partial<Record<keyof typeof DIR, pg.Pool>> = {};
    const svc: Partial<Record<keyof typeof DIR, LiveService>> = {};
    let paymentIdentity: PaymentIdentity | undefined;
    let billingIdentity: BillingIdentity | undefined;
    let amqpConn: ChannelModel;
    let productId = '';
    let priceId = '';
    let payerId = '';
    let payerToken = '';
    const producerToken = generateServiceToken();
    const billingToPaymentToken = generateServiceToken();
    const harnessToken = generateServiceToken();
    const billingToAuthToken = generateServiceToken();
    const paymentToAuthToken = generateServiceToken();
    const billingRef = generateServiceToken();
    const paymentRef = generateServiceToken();
    const owners: Record<'a' | 'x', Owner> = {
      a: { id: randomUUID(), email: `oa-${randomUUID().slice(0, 8)}@do68fin.e2e.test`, company: COMPANY, token: '', totp: '', lastStep: 0 },
      x: { id: randomUUID(), email: `ox-${randomUUID().slice(0, 8)}@do68fin.e2e.test`, company: OTHER_COMPANY, token: '', totp: '', lastStep: 0 },
    };
    /** Every action this suite claims, with the producer event id of each occurrence it drove (filled by the cases; the last case checks them all again). */
    const claimed = new Map<string, Map<string, string>>();
    const claim = (action: string, eventId: string, source: string) => claimed.set(action, new Map([...(claimed.get(action) ?? []), [eventId, source]]));

    // ───────────────────────────────────────────────────────────── plumbing
    const q = async <T = Record<string, any>>(db: keyof typeof DIR, sql: string, params: unknown[] = []) => (await pools[db]!.query(sql, params)).rows as T[];
    const one = async (db: keyof typeof DIR, sql: string, params: unknown[] = []) => (await q(db, sql, params))[0];
    const n = async (db: keyof typeof DIR, sql: string, params: unknown[] = []) => Number((await q<{ n: string }>(db, sql, params))[0]!.n);
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const tails = () => (Object.keys(DIR) as Array<keyof typeof DIR>).map((k) => `--- ${k} ---\n${svc[k]?.tail()}`).join('\n');
    async function call(base: string, method: 'GET' | 'POST', token: string | null, path: string, body?: unknown, key: string | null = `idem-${randomUUID()}`): Promise<{ status: number; json: any }> {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', ...(method === 'POST' && key ? { 'idempotency-key': key } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json().catch(() => null) };
    }
    async function purgeQueue(name: string) {
      const ch = await amqpConn.createChannel();
      ch.on('error', () => undefined);
      await ch.purgeQueue(name).catch(() => undefined);
      await ch.close().catch(() => undefined);
    }
    /** LABELLED TEST-ONLY FIXTURE: a provider notification signed by the test, through Payment's real webhook pipeline. */
    async function signed(body: Record<string, unknown>): Promise<number> {
      const raw = JSON.stringify(body);
      const wh = await fetch(`${URL_.payment}/payment/webhooks/simulation`, { method: 'POST', body: raw,
        headers: { 'content-type': 'application/json', 'x-simulation-signature': createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex') } });
      return wh.status;
    }

    const AUDIT_QUEUE = 'audit-service.audit';
    const mgmt = async (path: string) => {
      const m = new URL(env.TEST_RABBITMQ_MGMT_URL);
      const r = await fetch(`${m.origin}/api${path}`, { headers: { authorization: `Basic ${Buffer.from(`${decodeURIComponent(m.username)}:${decodeURIComponent(m.password)}`).toString('base64')}` } });
      return { status: r.status, json: await r.json().catch(() => null) as any };
    };
    const vhost = () => encodeURIComponent(decodeURIComponent(new URL(env.TEST_RABBITMQ_URL).pathname.slice(1)) || '/');
    /**
     * audit-service settled: its queue holds nothing ready or unacknowledged (and has its consumer), and its RETRY queue (the kit's 3 × 5 s delay)
     * holds nothing, on two readings more than a retry delay apart: no delivery or retry is pending.
     */
    async function auditIdle(): Promise<void> {
      const idle = async () => {
        const main = await mgmt(`/queues/${vhost()}/${AUDIT_QUEUE}`);
        const retry = await mgmt(`/queues/${vhost()}/${AUDIT_QUEUE}.retry`);
        return main.status === 200 && main.json.messages === 0 && main.json.messages_unacknowledged === 0 && main.json.consumers >= 1
          && retry.status === 200 && retry.json.messages === 0 && retry.json.messages_unacknowledged === 0;
      };
      await waitFor(async () => (await idle()) && (await pause(7000), await idle()), 180_000, `audit-service to settle\n${tails()}`);
    }
    /**
     * Audit's OWN idempotency: the producer's committed envelope re-sent byte for byte by the kit's bus under that producer's REAL broker identity (a
     * relay crash between the broker's confirm and the publication stamp). Completion is EVENT-SPECIFIC: audit-service logs `audit_event_duplicate`
     * for THIS event id only after it found the stored record with the same evidence and acknowledged the delivery (never on a retry or a refusal).
     */
    async function redelivered(producer: 'billing' | 'payment', eventId: string): Promise<void> {
      const [row] = await q<{ id: string; name: string; payload: Record<string, unknown>; correlationId: string | null; eventVersion: number; occurredAt: Date; attempts: number }>(producer,
        `SELECT id::text AS id, name, payload, "correlationId", "eventVersion", "occurredAt", attempts FROM outbox WHERE id = $1`, [eventId]);
      const identity = producer === 'billing' ? billingIdentity! : paymentIdentity!;
      const bus = new RabbitMqEventBus({ url: identity.url(env.TEST_RABBITMQ_URL) });
      try {
        await bus.publish(outboxEnvelope(row!, `${producer}-service`));
      } finally {
        await bus.close();
      }
      await waitFor(async () => svc.audit!.watched().some((l) => l.includes(`audit_event_duplicate eventId=${row!.id} `)), 60_000, `audit-service to process the redelivery of ${row!.name} as a duplicate\n${tails()}`);
    }

    /** What the live audit-service stored for `action` on `resourceId`, with its trusted (verified-producer) scope row, if any. */
    const stored = (action: string, resourceId: string) => q<Stored>('audit',
      `SELECT r."eventId"::text AS "eventId", r.action, r."sourceService", r."producerIdentityVerified", r."schemaVersion", r."actorType", r."actorId", r."userKind",
              r."organizationId"::text AS "organizationId", r."resourceType", r."resourceId", r."companyId"::text AS "companyId", r."platformId"::text AS "platformId",
              s."companyId"::text AS "scopeCompany", s."platformId"::text AS "scopePlatform",
              (SELECT count(*)::int FROM audit_record_scope x WHERE x."recordId" = r.id) AS "scopeRows"
         FROM audit_record r LEFT JOIN audit_record_scope s ON s."recordId" = r.id AND s.basis = 'verified_producer'
        WHERE r.action = $1 AND r."resourceId" = $2`, [action, resourceId]);
    /**
     * The producer committed exactly ONE intent for (action, resource) in its outbox, its relay published it, and the live audit-service stored it
     * exactly once under the SAME event id, from that producer's broker-verified identity, with the cataloged version. Returns the stored row.
     */
    async function deliveredOnce(producer: 'billing' | 'payment', action: string, resourceId: string, version: 1 | 2): Promise<Stored> {
      const outbox = () => q<{ id: string; publishedAt: Date | null; eventVersion: number }>(producer,
        `SELECT id::text AS id, "publishedAt", "eventVersion" FROM outbox WHERE name = $1 AND payload->'resource'->>'id' = $2`, [`audit.${action}`, resourceId]);
      await waitFor(async () => (await outbox()).length === 1 && (await outbox())[0]!.publishedAt !== null, 60_000, `${producer} to commit and publish ONE ${action} for ${resourceId}\n${tails()}`);
      const [intent] = await outbox();
      expect(intent!.eventVersion, `${action}: the version ${producer} wrote`).toBe(version);
      await waitFor(async () => (await stored(action, resourceId)).length >= 1, 90_000, `audit-service to store ${action} for ${resourceId}\n${tails()}`);
      await redelivered(producer, intent!.id); // the SAME envelope again, under the producer's identity: consumed and acknowledged
      const rows = await stored(action, resourceId);
      expect(rows.length, `${action}: stored exactly once`).toBe(1);
      const r = rows[0]!;
      expect(r, action).toMatchObject({ eventId: intent!.id, action, sourceService: `${producer}-service`, producerIdentityVerified: true, schemaVersion: version });
      expect(await outbox(), `${action}: still exactly one intent`).toHaveLength(1);
      claim(action, intent!.id, `${producer}-service`);
      await recordDeliveryEvidence(pools.audit!, 'named', [{ source: `${producer}-service`, eventId: intent!.id, action }]); // DO-68 S4
      return r;
    }
    /** No trusted scope at all, and no scope column (version 1, unscoped catalog entries). */
    const unscoped = (r: Stored) => expect({ companyId: r.companyId, platformId: r.platformId, scopeCompany: r.scopeCompany, scopePlatform: r.scopePlatform, scopeRows: r.scopeRows })
      .toEqual({ companyId: null, platformId: null, scopeCompany: null, scopePlatform: null, scopeRows: 0 });
    /** Exactly the Company, as the verified producer's trusted scope; never a Platform. */
    const companyScoped = (r: Stored, company: string) => expect({ companyId: r.companyId, platformId: r.platformId, scopeCompany: r.scopeCompany, scopePlatform: r.scopePlatform, scopeRows: r.scopeRows })
      .toEqual({ companyId: company, platformId: null, scopeCompany: company, scopePlatform: null, scopeRows: 1 });
    /** AUD-03: the Company timeline of `o` (Auth's live grants decide), the records of `action` on `resourceId`. */
    async function timeline(o: Owner, action: string, resourceId: string): Promise<unknown[]> {
      const from = new Date(Date.now() - 3600_000).toISOString();
      const to = new Date(Date.now() + 60_000).toISOString();
      const r = await call(URL_.audit, 'GET', o.token, `/audit/owner/company/records?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&action=${action}&limit=100`);
      expect(r.status, `${JSON.stringify(r.json)}\n${svc.audit?.tail()}`).toBe(200);
      return (r.json.records as Array<{ resource?: { id?: string }; resourceId?: string }>).filter((x) => (x.resource?.id ?? x.resourceId) === resourceId);
    }

    // ───────────────────────────────────────────────────────────── setup
    const billingEnv = () => ({
      NODE_ENV: 'test', PORT: String(PORT.billing), DATABASE_URL: dbs.billing!.url, AUTH_SERVICE_URL: URL_.auth,
      RABBITMQ_URL: billingIdentity!.url(env.TEST_RABBITMQ_URL), // Billing's REAL broker identity: Audit verifies the producer from it
      BILLING_SUPPORTED_CURRENCIES: 'TND', SERVICE_TOKENS: `test-producer:${producerToken.digest}`, ...billingPolicy('test-producer'),
      ORGANIZATION_SERVICE_URL: URL_.org, ORGANIZATION_REFERENCE_TOKEN: billingRef.token, // the REAL Organization Service
      PAYMENT_SERVICE_URL: URL_.payment, PAYMENT_SERVICE_TOKEN: billingToPaymentToken.token,
      BILLING_DISPATCH_INTERVAL_MS: '300', BILLING_RECONCILE_INTERVAL_MS: '3600000', BILLING_ASSISTANCE_SWEEP_INTERVAL_MS: '1000',
      AUTH_SERVICE_TOKEN: billingToAuthToken.token, FILE_SERVICE_URL: 'http://127.0.0.1:1', FILE_SERVICE_TOKEN: generateServiceToken().token,
    });

    beforeAll(async () => {
      for (const k of Object.keys(DIR) as Array<keyof typeof DIR>) dbs[k] = await createTestDatabase(env.TEST_DATABASE_ADMIN_URL, `e2e${k}do68fin`);
      await runMigrations(dbs.org!.url, [kitMigrationsDir, `${DIR.org}/db/migrations/`]);
      await runMigrations(dbs.auth!.url, [`${DIR.auth}/db/migrations/`], { fileTransaction: 'strip', strictHistory: true, adoptLegacyChecksums: true });
      await runMigrations(dbs.billing!.url, [kitMigrationsDir, `${DIR.billing}/db/migrations/`]);
      await runMigrations(dbs.payment!.url, [kitMigrationsDir, `${DIR.payment}/db/migrations/`]);
      await runMigrations(dbs.audit!.url, [kitMigrationsDir, `${DIR.audit}/db/migrations/`]);
      for (const k of Object.keys(DIR) as Array<keyof typeof DIR>) pools[k] = new pg.Pool({ connectionString: dbs[k]!.url, max: 6 });

      // Organization Service: the Company and Platform, then its TEST activation (this disposable database only; NOT F7)
      await q('org', `INSERT INTO company(id, name) VALUES ($1, 'DO-68 Company'), ($2, 'Other Company')`, [COMPANY, OTHER_COMPANY]);
      await q('org', `INSERT INTO platform(id, "companyId", name) VALUES ($1, $2, 'DO-68 Platform')`, [TEST_PLATFORM, COMPANY]);
      await q('org', `UPDATE ownership_state SET environment_class = COALESCE(environment_class, 'fresh')`);
      if ((await q<{ phase: string }>('org', `SELECT phase FROM ownership_state`))[0]!.phase === 'PREPARED') await q('org', `UPDATE ownership_state SET phase = 'VERIFIED', verified_digest = 'test'`);
      await q('org', `UPDATE ownership_state SET phase = 'ACTIVATABLE', approved_by = 'test', approved_reference = 'test', approved_at = now()`);
      await q('org', `UPDATE ownership_state SET phase = 'ACTIVE', activated_by = 'test', activated_at = now()`);

      // Auth: both Companies, the Platform, the Owners and the payer (local hierarchy, the same ids as Organization Service)
      const hash = await bcrypt.hash(PASSWORD, 4);
      await q('auth', `INSERT INTO company(id, name) VALUES ($1, 'DO-68 Company'), ($2, 'Other Company')`, [COMPANY, OTHER_COMPANY]);
      await q('auth', `INSERT INTO platform(id, "companyId", name) VALUES ($1, $2, 'DO-68 Platform')`, [TEST_PLATFORM, COMPANY]);
      for (const o of Object.values(owners)) {
        const c = await pools.auth!.connect();
        try {
          await c.query('BEGIN');
          await c.query(`INSERT INTO "user"(id, kind, email, "passwordHash", role) VALUES ($1, 'owner', $2, $3, 'admin')`, [o.id, o.email, hash]);
          await c.query(`INSERT INTO owner("userId", "companyId") VALUES ($1, $2)`, [o.id, o.company]);
          await c.query('COMMIT');
        } finally {
          c.release();
        }
      }
      payerId = randomUUID();
      await q('auth', `INSERT INTO "user"(id, kind, email, "passwordHash", role) VALUES ($1, 'member', $2, $3, 'member')`, [payerId, `payer-${randomUUID().slice(0, 8)}@do68fin.e2e.test`, hash]);

      // Billing: the Platform's commercial configuration and the Company's own personal product
      await q('billing', `INSERT INTO billing_platform ("platformId", "companyId", currency, "createdBy") VALUES ($1, $2, 'TND', $3)`, [TEST_PLATFORM, COMPANY, randomUUID()]);
      productId = (await one('billing', `INSERT INTO product (producer, "sellerType", "sellerId", code, name, status, "subscriptionTarget", "platformId")
        VALUES ('billing-owner', 'company', $1, 'do68fin-plan', 'Personal plan', 'active', 'personal', $2) RETURNING id`, [COMPANY, TEST_PLATFORM]))!.id;
      priceId = (await one('billing', `INSERT INTO price ("productId", "clientReference", currency, "unitAmount", "interval", "intervalUnit", "intervalCount", "effectiveFrom")
        VALUES ($1, 'monthly', 'TND', $2, 'recurring', 'month', 1, '2020-01-01') RETURNING id`, [productId, BASE]))!.id;

      amqpConn = await amqp.connect(env.TEST_RABBITMQ_URL);
      paymentIdentity = await createPaymentIdentity(env as { TEST_RABBITMQ_URL: string; TEST_RABBITMQ_MGMT_URL: string });
      billingIdentity = await createBillingIdentity(env as { TEST_RABBITMQ_URL: string; TEST_RABBITMQ_MGMT_URL: string });
      await purgeQueue(BILLING_QUEUE);
      await purgeQueue(`${BILLING_QUEUE}.dead`);

      // audit-service first: it declares its queue, so nothing a producer publishes is dropped (the S1d ordering hazard)
      svc.audit = spawnService('audit', DIR.audit, {
        NODE_ENV: 'test', PORT: String(PORT.audit), DATABASE_URL: dbs.audit!.url, RABBITMQ_URL: env.TEST_RABBITMQ_URL,
        AUTH_SERVICE_URL: URL_.auth, AUDIT_CURSOR_KEYS: `k1:${randomBytes(32).toString('base64')}`, AUDIT_CURSOR_ACTIVE_KEY_ID: 'k1', // AUD-03: Auth's live grants
      }, { watch: /audit_event_duplicate eventId=/ }); // every duplicate outcome, kept whole (never the lossy diagnostic tail)
      svc.org = spawnService('organization', DIR.org, {
        NODE_ENV: 'test', PORT: String(PORT.org), DATABASE_URL: dbs.org!.url, AUTH_SERVICE_URL: 'http://127.0.0.1:1',
        SERVICE_TOKENS: `billing-service:${billingRef.digest},payment-service:${paymentRef.digest}`,
        SERVICE_POLICY: JSON.stringify({ callers: {
          'billing-service': { capabilities: ['hierarchy.reference.read'], allowedPlatforms: [TEST_PLATFORM] },
          'payment-service': { capabilities: ['hierarchy.reference.read'], allowedPlatforms: [TEST_PLATFORM] },
        } }),
      });
      svc.auth = spawnService('auth', DIR.auth, {
        NODE_ENV: 'test', PORT: String(PORT.auth), DATABASE_URL: dbs.auth!.url, AUTH_EVENTS: 'off', ACCESS_TOKEN_TTL_SEC: '3600', RABBITMQ_URL: env.TEST_RABBITMQ_URL,
        JWT_SECRET: b64(), OPERATOR_CODE_PEPPER: b64(), SECRET_KEY_PEPPER: b64(), THROTTLE_KEY_PEPPER: b64(), JOIN_CODE_PEPPER: b64(),
        TOTP_ENCRYPTION_KEYS: `k1:${b64()}`, TOTP_ENCRYPTION_ACTIVE_KEY_ID: 'k1', WEBAUTHN_RP_ID: 'auth.e2e.test', WEBAUTHN_ORIGINS: 'https://auth.e2e.test',
        BCRYPT_COST: '4', REQUIRE_CONTACT_VERIFICATION: 'false', AUTHORIZATION_RECEIPT_PEPPER: b64(),
        SERVICE_TOKENS: `billing-service:${billingToAuthToken.digest},payment-service:${paymentToAuthToken.digest}`,
        AUTH_SERVICE_POLICY: JSON.stringify({ callers: {
          'billing-service': { operations: ['authorization_receipt.consume', 'authorization_receipt.lookup'] },
          'payment-service': { operations: ['authorization_receipt.consume', 'authorization_receipt.lookup'] },
        } }),
        BASELINE_RATE_LIMIT_PER_MINUTE: '100000',
      });
      svc.payment = spawnService('payment', DIR.payment, {
        NODE_ENV: 'test', PORT: String(PORT.payment), DATABASE_URL: dbs.payment!.url, AUTH_SERVICE_URL: URL_.auth, AUTH_SERVICE_TOKEN: paymentToAuthToken.token,
        RABBITMQ_URL: paymentIdentity!.url(env.TEST_RABBITMQ_URL), // Payment's REAL broker identity
        PAYMENT_SUPPORTED_CURRENCIES: 'TND', PAYMENT_SIMULATION_PROVIDER: 'true', PAYMENT_SIMULATION_WEBHOOK_SECRET: WEBHOOK_SECRET,
        SERVICE_TOKENS: `billing-service:${billingToPaymentToken.digest},simulation-harness:${harnessToken.digest}`,
        PAYMENT_SERVICE_POLICY: JSON.stringify({ callers: {
          'billing-service': { operations: ['payment.create', 'payment.read', 'payment.cancel', 'payment.create.assisted_settlement', 'payment.create.recovery_settlement',
            'payment.refund.create', 'payment.reconciliation.read'], allowedPlatforms: [TEST_PLATFORM] },
          'simulation-harness': { operations: ['payment.simulation.resolve'], allowedPlatforms: [] },
        } }),
        ORGANIZATION_SERVICE_URL: URL_.org, ORGANIZATION_REFERENCE_TOKEN: paymentRef.token, // the REAL Organization Service
      });
      try {
        await Promise.all((['audit', 'org', 'auth', 'payment'] as const).map((k) => waitForHealth(`${URL_[k]}/health`, 45_000)));
      } catch (e) {
        throw new Error(`${String(e)}\n${tails()}`);
      }
      svc.billing = spawnService('billing', DIR.billing, billingEnv());
      try {
        await waitForHealth(`${URL_.billing}/health`, 45_000);
      } catch (e) {
        throw new Error(`${String(e)}\n${tails()}`);
      }
      for (const o of Object.values(owners)) {
        const start = await call(URL_.auth, 'POST', null, '/auth/login', { email: o.email, password: PASSWORD }, null);
        expect(start.json?.status, JSON.stringify(start.json)).toBe('enrollment_required');
        const begin = await call(URL_.auth, 'POST', null, '/auth/admin/enroll/totp', { enrollmentToken: start.json.enrollmentToken }, null);
        o.totp = begin.json.secret;
        o.lastStep = Math.floor(Date.now() / 30_000);
        const confirm = await call(URL_.auth, 'POST', null, '/auth/admin/enroll/totp/confirm', { enrollmentToken: start.json.enrollmentToken, factorId: begin.json.factorId, code: totp(o.totp) }, null);
        expect(confirm.status, JSON.stringify(confirm.json)).toBe(200);
        o.token = confirm.json.accessToken;
      }
      const login = await call(URL_.auth, 'POST', null, '/auth/login', { email: (await one('auth', `SELECT email FROM "user" WHERE id = $1`, [payerId]))!.email, password: PASSWORD }, null);
      payerToken = login.json.accessToken;
      await waitFor(async () => svc.billing!.tail().includes('financial_reconciliation_check_passed'), 30_000, `Billing to pass the startup check\n${tails()}`);
    }, 300_000);

    afterAll(async () => {
      for (const k of ['billing', 'payment', 'auth', 'org', 'audit'] as const) await svc[k]?.stop();
      await paymentIdentity?.remove();
      await billingIdentity?.remove();
      if (amqpConn) {
        await purgeQueue(BILLING_QUEUE);
        await purgeQueue(`${BILLING_QUEUE}.dead`);
        await amqpConn.close().catch(() => undefined);
      }
      for (const k of Object.keys(DIR) as Array<keyof typeof DIR>) await pools[k]?.end();
      for (const k of Object.keys(DIR) as Array<keyof typeof DIR>) await dbs[k]?.drop();
    }, 90_000);

    // ───────────────────────────────────────────────────────────── actors and money (the do73 / s0c14 harness, one Billing process)
    /** A fresh Organization in Organization Service AND Auth (the same id), an administrator and `beneficiaries` members, each logged in. */
    async function organization(beneficiaries = 1) {
      const org = randomUUID();
      await q('org', `INSERT INTO organization(id, "platformId", name) VALUES ($1, $2, 'DO-68 organization')`, [org, TEST_PLATFORM]);
      await q('auth', `INSERT INTO organization(id, "platformId", name) VALUES ($1, $2, 'DO-68 organization')`, [org, TEST_PLATFORM]);
      const hash = await bcrypt.hash(PASSWORD, 4);
      const members: Member[] = [];
      for (let i = 0; i <= beneficiaries; i++) {
        const m: Member = { id: randomUUID(), email: `${randomUUID().slice(0, 8)}@do68fin.e2e.test`, token: '' };
        await q('auth', `WITH u AS (INSERT INTO "user"(id, kind, email, "passwordHash", role) VALUES ($1, 'member', $2, $3, 'member') RETURNING id)
          INSERT INTO organization_membership ("userId", "organizationId", status, audience, "approvedAt", "isOrganizationAdmin") SELECT $1, $4, 'active', 'member', now(), $5 FROM u`,
          [m.id, m.email, hash, org, i === 0]);
        const login = await call(URL_.auth, 'POST', null, '/auth/login', { email: m.email, password: PASSWORD }, null);
        expect(login.status, JSON.stringify(login.json)).toBe(200);
        m.token = login.json.accessToken;
        members.push(m);
      }
      return { org, admin: members[0]!, beneficiaries: members.slice(1) };
    }
    async function requestedAt(paymentRequestId: string): Promise<string> {
      await waitFor(async () => (await one('billing', `SELECT "paymentId" FROM payment_request WHERE id = $1 AND status = 'requested'`, [paymentRequestId]))?.paymentId != null,
        30_000, `the dispatcher to create the payment at Payment\n${tails()}`);
      return (await one('billing', `SELECT "paymentId" FROM payment_request WHERE id = $1`, [paymentRequestId]))!.paymentId as string;
    }
    async function attemptOf(paymentId: string, token: string) {
      const a = await call(URL_.payment, 'POST', token, `/payment/payments/${paymentId}/attempts`, {});
      expect(a.json, `${JSON.stringify(a.json)}\n${tails()}`).toMatchObject({ provider: 'simulation', status: 'submitted' });
      return a.json as { id: string };
    }
    async function outcome(paymentId: string, attemptId: string, o: Record<string, unknown>) {
      const r = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/payments/${paymentId}/attempts/${attemptId}/outcomes`, { commandId: `do68fin-${randomUUID()}`, ...o });
      expect(r.json?.delivered, JSON.stringify(r.json)).toEqual({ status: 200 });
    }
    /** An assisted purchase of the Organization's first beneficiary, paid by the Organization at Payment; the verified purchase in Billing. */
    async function assistedPurchase(o: Awaited<ReturnType<typeof organization>>) {
      const b = o.beneficiaries[0]!;
      const created = await call(URL_.billing, 'POST', b.token, '/billing/assistance-requests', { organizationId: o.org, productId, priceId, consent: true });
      expect(created.status, `${JSON.stringify(created.json)}\n${tails()}`).toBe(201);
      await pause(20);
      expect((await call(URL_.billing, 'POST', o.admin.token, `/billing/assistance-requests/${created.json.id}/cash-collection`, { cashCollectedAt: new Date().toISOString() })).status).toBe(200);
      const settled = await call(URL_.billing, 'POST', o.admin.token, `/billing/assistance-requests/${created.json.id}/settlement`);
      expect(settled.status, JSON.stringify(settled.json)).toBe(201);
      const paymentId = await requestedAt(settled.json.paymentRequestId);
      const a = await attemptOf(paymentId, o.admin.token);
      await outcome(paymentId, a.id, { outcome: 'succeeded' });
      await waitFor(async () => (await n('billing', `SELECT count(*) AS n FROM subscription_purchase WHERE "assistanceRequestId" = $1`, [created.json.id])) === 1,
        30_000, `the purchase from the verified event\n${tails()}`);
      return { paymentId, amount: BASE };
    }
    /** A direct personal purchase of the Company's product: the invoice, the payment request and Payment's attempt (succeeded unless `pending`). */
    async function directPurchase(opts: { pending?: boolean } = {}) {
      const inv = await call(URL_.billing, 'POST', producerToken.token, '/billing/invoices', { invoiceRequestId: randomUUID(), seller: { type: 'company', id: COMPANY },
        payer: { type: 'user', id: payerId }, sourceType: 'contract', sourceId: `src-${randomUUID()}`, issuerSnapshot: { schemaVersion: 1 }, billToSnapshot: { schemaVersion: 1 },
        lines: [{ priceId, quantity: 1 }] });
      expect(inv.status, JSON.stringify(inv.json)).toBe(201);
      expect((await call(URL_.billing, 'POST', producerToken.token, `/billing/invoices/${inv.json.id}/issue`)).status).toBe(200);
      const pr = await call(URL_.billing, 'POST', producerToken.token, `/billing/invoices/${inv.json.id}/payment-requests`);
      const paymentId = await requestedAt(pr.json.id);
      const a = await attemptOf(paymentId, payerToken);
      if (!opts.pending) {
        await outcome(paymentId, a.id, { outcome: 'succeeded' });
        await waitFor(async () => (await n('billing', `SELECT count(*) AS n FROM subscription_purchase WHERE "invoiceId" = $1`, [inv.json.id])) === 1, 30_000, `the direct purchase\n${tails()}`);
      }
      return { paymentId, attemptId: a.id, amount: BASE };
    }
    /** The provider's final loss with a full chargeback (signed by the simulator, through Payment's pipeline); Billing applies it over the broker. */
    async function lose(paymentId: string) {
      const ref = `do68fin-${randomUUID()}`;
      for (const event of ['opened', 'lost']) {
        const r = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/payments/${paymentId}/disputes`, { commandId: `do68fin-${randomUUID()}`, disputeRef: ref, event });
        expect(r.json?.delivered, JSON.stringify(r.json)).toEqual({ status: 200 });
      }
      const d = (await one('payment', `SELECT id FROM payment_dispute WHERE "providerDisputeId" = $1`, [`simd_${ref}`]))!;
      await waitFor(async () => (await n('billing', `SELECT count(*) AS n FROM dispute_loss_effect WHERE "disputeId" = $1`, [d.id])) === 1, 45_000, `Billing to apply the loss\n${tails()}`);
      return d.id as string;
    }
    async function stepUp(o: Owner, purpose: string): Promise<string> {
      const step = Math.floor(Date.now() / 30_000);
      if (step <= o.lastStep) await pause((o.lastStep + 1) * 30_000 - Date.now() + 500);
      o.lastStep = Math.floor(Date.now() / 30_000);
      const su = await call(URL_.auth, 'POST', o.token, '/auth/admin/step-up', { purpose, method: 'totp', code: totp(o.totp) }, null);
      expect(su.status, JSON.stringify(su.json)).toBe(200);
      return su.json.stepUpToken as string;
    }
    async function receipt(o: Owner, purpose: string, binding: Record<string, unknown>) {
      const r = await call(URL_.auth, 'POST', o.token, '/auth/admin/authorization-receipts', { stepUpToken: await stepUp(o, purpose), binding });
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      return r.json as { receiptId: string; secret: string };
    }
    /** The Owner's refund case and its relay through Billing's real route, with a real-Auth receipt; Payment authorizes and dispatches it. */
    async function relayed(paymentId: string, amount: number) {
      const opened = await call(URL_.billing, 'POST', owners.a.token, '/billing/admin/refund-cases', { paymentId, reason: 'customer_request' });
      expect(opened.status, `${JSON.stringify(opened.json)}\n${tails()}`).toBe(201);
      const caseId = opened.json.id as string;
      const r = await receipt(owners.a, 'refund.authorize', { operation: 'refund', audience: 'payment-service', companyId: COMPANY, refundCaseId: caseId, paymentId, amount, currency: 'TND',
        reason: 'customer_request', legalOverride: false });
      const relay = await call(URL_.billing, 'POST', owners.a.token, `/billing/admin/refund-cases/${caseId}/authorizations`, { receiptSecret: r.secret });
      expect(relay.status, `${JSON.stringify(relay.json)}\n${tails()}`).toBe(201);
      const attemptId = (await one('billing', `SELECT id FROM refund_authorization_relay WHERE "refundCaseId" = $1 ORDER BY "requestedAt" DESC LIMIT 1`, [caseId]))!.id as string;
      await waitFor(async () => (await one('payment', `SELECT status FROM refund_attempt WHERE id = $1`, [attemptId]))?.status === 'submitted', 30_000, `Payment to dispatch the refund\n${tails()}`);
      // Auth CONSUMED the receipt: the attempt holds it (the only basis of a Payment refund record's Company)
      expect(await one('payment', `SELECT "receiptId"::text AS "receiptId", "companyId"::text AS "companyId" FROM refund_attempt WHERE id = $1`, [attemptId])).toEqual({ receiptId: r.receiptId, companyId: COMPANY });
      expect((await one('auth', `SELECT status FROM authorization_receipt WHERE id = $1`, [r.receiptId]))!.status).toBe('consumed');
      return { caseId, attemptId };
    }
    const refundOutcome = async (attemptId: string, o: 'succeeded' | 'failed') => {
      const r = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/refunds/${attemptId}/outcomes`, { commandId: `do68fin-${randomUUID()}`, outcome: o,
        ...(o === 'failed' ? { failureCode: 'declined' } : {}) });
      expect(r.json?.delivered, JSON.stringify(r.json)).toEqual({ status: 200 });
    };
    const completedCase = (caseId: string) => waitFor(async () => (await one('billing', `SELECT status FROM refund_case WHERE id = $1`, [caseId]))?.status === 'completed', 45_000, `the case to complete\n${tails()}`);
    const mirrored = (attemptId: string, status: string) => waitFor(async () => (await one('billing', `SELECT "attemptStatus" FROM refund_authorization_relay WHERE id = $1`, [attemptId]))?.attemptStatus === status,
      60_000, `Billing's mirror of ${attemptId} to reach ${status}\n${tails()}`);
    const obligationOf = (disputeId: string) => one('billing', `SELECT * FROM recovery_obligation WHERE "disputeId" = $1`, [disputeId]);
    const overlapOf = (disputeId: string) => one('billing', `SELECT id FROM reconciliation_case WHERE "caseType" = 'chargeback_refund_overlap' AND "evidenceKey" = $1`, [disputeId]);

    // ───────────────────────────────────────────────────────────── N1, N2: Payment's refund exceptions (version 2, the consumed receipt's Company)
    it('N1 refund_attempt.discrepancy_recorded: a partial provider refund of a dispatched attempt moves it to discrepancy once; stored once, producer-verified, version 2, the consumed receipt\'s Company; a redelivery adds nothing', async () => {
      const p = await directPurchase();
      const r = await relayed(p.paymentId, p.amount);
      const txn = `simr_do68fin_${randomUUID()}`;
      const body = { eventId: `do68fin_${randomUUID()}`, type: 'refund.succeeded', reference: r.attemptId, providerTransactionId: txn, amount: p.amount - 40, currency: 'TND' };
      expect(await signed(body)).toBeLessThan(500);
      await waitFor(async () => (await one('payment', `SELECT status FROM refund_attempt WHERE id = $1`, [r.attemptId]))?.status === 'discrepancy', 30_000, `the discrepancy\n${tails()}`);
      expect(await signed(body), 'the same notification again').toBeLessThan(500);
      const rec = await deliveredOnce('payment', 'refund_attempt.discrepancy_recorded', r.attemptId, 2);
      expect(rec).toMatchObject({ resourceType: 'refund_attempt', actorType: 'system', actorId: 'payment_webhook', userKind: null }); // the provider's report
      companyScoped(rec, COMPANY);
      expect(await timeline(owners.a, 'refund_attempt.discrepancy_recorded', r.attemptId), 'the Company\'s Owner sees it').toHaveLength(1);
      expect(await timeline(owners.x, 'refund_attempt.discrepancy_recorded', r.attemptId), 'another Company\'s Owner never does').toEqual([]);
    }, 600_000);

    it('N2 refund_allocation.excess_recorded: money reported for a COMPLETED refund is all excess, recorded once with its allocation; stored once, producer-verified, version 2, the consumed receipt\'s Company', async () => {
      const p = await directPurchase();
      const r = await relayed(p.paymentId, p.amount);
      await refundOutcome(r.attemptId, 'succeeded');
      await completedCase(r.caseId);
      const txn = `simr_do68fin_${randomUUID()}`;
      expect(await signed({ eventId: `do68fin_${randomUUID()}`, type: 'refund.succeeded', reference: r.attemptId, providerTransactionId: txn, amount: 30, currency: 'TND' })).toBeLessThan(500);
      await waitFor(async () => !!(await one('payment', `SELECT a.excess FROM refund_allocation a JOIN provider_transaction_fact f ON f.id = a."factId" WHERE f."providerTxnId" = $1`, [txn])),
        30_000, `the excess allocation\n${tails()}`);
      const alloc = (await one('payment', `SELECT a."factId"::text AS "factId", a.intended, a.excess FROM refund_allocation a JOIN provider_transaction_fact f ON f.id = a."factId" WHERE f."providerTxnId" = $1`, [txn]))!;
      expect([Number(alloc.intended), Number(alloc.excess)]).toEqual([0, 30]);
      const rec = await deliveredOnce('payment', 'refund_allocation.excess_recorded', alloc.factId, 2);
      expect(rec).toMatchObject({ resourceType: 'provider_transaction_fact', actorType: 'system', actorId: 'payment_webhook', userKind: null }); // allocated with the provider's report
      companyScoped(rec, COMPANY);
      expect(await timeline(owners.a, 'refund_allocation.excess_recorded', alloc.factId)).toHaveLength(1);
      expect(await timeline(owners.x, 'refund_allocation.excess_recorded', alloc.factId)).toEqual([]);
    }, 600_000);

    // ───────────────────────────────────────────────────────────── N3: Payment's quarantine (version 1, security, no scope)
    it('N3 provider_observation.quarantined: a signed capture without a usable currency is held, never a fact; stored once, producer-verified, version 1, no scope; a redelivery adds nothing', async () => {
      const p = await directPurchase({ pending: true });
      const txn = `sim_do68fin_${randomUUID()}`;
      const body = { eventId: `do68fin_${randomUUID()}`, type: 'payment.succeeded', reference: p.attemptId, providerTransactionId: txn, amount: p.amount };
      expect(await signed(body)).toBe(200);
      expect(await signed(body), 'redelivered').toBe(200);
      const held = (await one('payment', `SELECT id::text AS id, source, "currencyShape" FROM provider_observation_quarantine WHERE "providerTxnId" = $1`, [txn]))!;
      expect(held).toMatchObject({ source: 'webhook', currencyShape: 'missing' });
      expect(await n('payment', `SELECT count(*) AS n FROM provider_transaction_fact WHERE "providerTxnId" = $1`, [txn]), 'never a fact').toBe(0);
      const rec = await deliveredOnce('payment', 'provider_observation.quarantined', held.id, 1);
      expect(rec).toMatchObject({ resourceType: 'provider_observation_quarantine', actorType: 'system', actorId: 'payment_webhook', organizationId: null });
      unscoped(rec);
    }, 600_000);

    // ───────────────────────────────────────────────────────────── N4: Billing's recovery review (version 1, no scope: F7 gated)
    it('N4 recovery_review.recorded: a lost assisted chargeback whose refund completed is kept for review, once; stored once, producer-verified, version 1, NO scope (F7 gated); further passes add nothing', async () => {
      const o = await organization(1);
      const p = await assistedPurchase(o);
      const r = await relayed(p.paymentId, p.amount);
      const disputeId = await lose(p.paymentId);
      await refundOutcome(r.attemptId, 'succeeded');
      await completedCase(r.caseId);
      await waitFor(async () => (await one('billing', `SELECT reason FROM recovery_review WHERE "disputeId" = $1`, [disputeId]))?.reason === 'refund_completed', 60_000, `the review\n${tails()}`);
      expect(await obligationOf(disputeId), 'no debt').toBeUndefined();
      const rec = await deliveredOnce('billing', 'recovery_review.recorded', disputeId, 1);
      expect(rec).toMatchObject({ resourceType: 'recovery_review', actorType: 'system', actorId: 'recovery_worker', organizationId: o.org });
      unscoped(rec);
      await pause(8000); // further recovery passes
      expect(await stored('recovery_review.recorded', disputeId), 'still once').toHaveLength(1);
      expect(await n('billing', `SELECT count(*) AS n FROM outbox WHERE name = 'audit.recovery_review.recorded' AND payload->'resource'->>'id' = $1`, [disputeId])).toBe(1);
    }, 600_000);

    // ───────────────────────────────────────────────────────────── N5: the Owner's suspension and revocation (version 2, Auth's consumed Company)
    it('N5 recovery_restriction.suspended and .suspension_revoked: with Auth\'s consumed receipts, each stored once, producer-verified, version 2, the Owner\'s Company and no Platform; refusals store nothing; replays add nothing', async () => {
      const o = await organization(1);
      const p = await assistedPurchase(o);
      const r = await relayed(p.paymentId, p.amount);
      const disputeId = await lose(p.paymentId);
      await refundOutcome(r.attemptId, 'failed');
      await mirrored(r.attemptId, 'failed');
      await waitFor(async () => !!(await obligationOf(disputeId)), 60_000, `the obligation after a clean read\n${tails()}`);
      const ob = (await obligationOf(disputeId))!;
      // the provider then reports the money for the failed attempt (signed): Payment completes it; Billing keeps the debt and opens the overlap
      const pr = (await one('payment', `SELECT "providerRefundId" FROM refund_attempt WHERE id = $1`, [r.attemptId]))!;
      expect(await signed({ eventId: `do68fin_${randomUUID()}`, type: 'refund.succeeded', reference: r.attemptId, providerTransactionId: pr.providerRefundId ?? `simr_late_${randomUUID()}`,
        amount: p.amount, currency: 'TND' })).toBeLessThan(500);
      await completedCase(r.caseId);
      await waitFor(async () => !!(await overlapOf(disputeId)), 60_000, `the overlap case\n${tails()}`);
      const bind = (suspensionId: string, kind: 'suspend' | 'revoke', over: Record<string, unknown> = {}) => ({ operation: `recovery_restriction_${kind}`, audience: 'billing-service',
        companyId: COMPANY, suspensionId, obligationId: ob.id, organizationId: o.org, disputeId, refundCaseId: r.caseId,
        reasonCode: kind === 'suspend' ? 'refund_chargeback_overlap' : 'owner_reinstated_restriction', ...over });
      const suspensionPath = `/billing/admin/recovery-obligations/${ob.id}/restriction-suspensions`;
      const intents = () => n('billing', `SELECT count(*) AS n FROM outbox WHERE name LIKE 'audit.recovery_restriction.%' AND payload->'resource'->>'id' = $1`, [ob.id]);
      // refusals first: another Company's Owner (its own receipt) and a receipt bound to another obligation: nothing recorded, nothing stored
      const xr = await receipt(owners.x, 'billing.recovery_restriction.suspend', { ...bind(randomUUID(), 'suspend'), companyId: OTHER_COMPANY });
      expect((await call(URL_.billing, 'POST', owners.x.token, suspensionPath, { suspensionId: randomUUID(), receiptSecret: xr.secret }, null)).status).toBe(404);
      const wrongId = randomUUID();
      const wrong = await receipt(owners.a, 'billing.recovery_restriction.suspend', bind(wrongId, 'suspend', { obligationId: randomUUID() }));
      const w = await call(URL_.billing, 'POST', owners.a.token, suspensionPath, { suspensionId: wrongId, receiptSecret: wrong.secret }, null);
      expect([w.status, w.json?.code]).toEqual([409, 'recovery_authorization_refused']);
      expect(await intents(), 'no intent from a refusal').toBe(0);
      // the suspension
      const sid = randomUUID();
      const sr = await receipt(owners.a, 'billing.recovery_restriction.suspend', bind(sid, 'suspend'));
      expect((await call(URL_.billing, 'POST', owners.a.token, suspensionPath, { suspensionId: sid, receiptSecret: sr.secret }, null)).status).toBe(201);
      expect((await call(URL_.billing, 'POST', owners.a.token, suspensionPath, { suspensionId: sid, receiptSecret: sr.secret }, null)).status, 'replay').toBe(200);
      // Auth CONSUMED the Owner's receipt, for Billing, under the suspension's own reference (its answer named the Owner's Company: #576)
      expect((await one('auth', `SELECT status, "consumedBy", "consumeRef"::text AS "consumeRef", "issuerUserId"::text AS issuer FROM authorization_receipt WHERE id = $1`, [sr.receiptId])))
        .toEqual({ status: 'consumed', consumedBy: 'billing-service', consumeRef: sid, issuer: owners.a.id });
      const s = await deliveredOnce('billing', 'recovery_restriction.suspended', ob.id, 2);
      expect(s).toMatchObject({ resourceType: 'recovery_obligation', actorType: 'user', actorId: owners.a.id, userKind: 'owner', organizationId: o.org });
      companyScoped(s, COMPANY);
      // the revocation
      const rr = await receipt(owners.a, 'billing.recovery_restriction.revoke', bind(sid, 'revoke'));
      expect((await call(URL_.billing, 'POST', owners.a.token, `${suspensionPath}/${sid}/revocation`, { receiptSecret: rr.secret }, null)).status).toBe(201);
      expect((await call(URL_.billing, 'POST', owners.a.token, `${suspensionPath}/${sid}/revocation`, { receiptSecret: rr.secret }, null)).status, 'replay').toBe(200);
      // Auth CONSUMED the revocation receipt too, for Billing, under the revocation's own reference
      const revoked = (await one('billing', `SELECT "receiptId"::text AS "receiptId", "consumeRef"::text AS "consumeRef" FROM recovery_restriction_suspension_event WHERE "suspensionId" = $1 AND kind = 'revoked'`, [sid]))!;
      expect(revoked.receiptId).toBe(rr.receiptId);
      expect((await one('auth', `SELECT status, "consumedBy", "consumeRef"::text AS "consumeRef", "issuerUserId"::text AS issuer FROM authorization_receipt WHERE id = $1`, [rr.receiptId])))
        .toEqual({ status: 'consumed', consumedBy: 'billing-service', consumeRef: revoked.consumeRef, issuer: owners.a.id });
      expect(revoked.consumeRef, 'its own reference, not the suspension\'s').not.toBe(sid);
      const v = await deliveredOnce('billing', 'recovery_restriction.suspension_revoked', ob.id, 2);
      expect(v).toMatchObject({ resourceType: 'recovery_obligation', actorType: 'user', actorId: owners.a.id, userKind: 'owner', organizationId: o.org });
      companyScoped(v, COMPANY);
      expect(await intents(), 'exactly the two intents').toBe(2);
      // AUD-03: the Company's Owner sees both; another Company's Owner sees neither
      expect(await timeline(owners.a, 'recovery_restriction.suspended', ob.id)).toHaveLength(1);
      expect(await timeline(owners.a, 'recovery_restriction.suspension_revoked', ob.id)).toHaveLength(1);
      expect(await timeline(owners.x, 'recovery_restriction.suspended', ob.id)).toEqual([]);
      expect(await timeline(owners.x, 'recovery_restriction.suspension_revoked', ob.id)).toEqual([]);
      // F7: the obligation itself stays unscoped (D-4, D-FL-3, D-FL-4)
      unscoped(await deliveredOnce('billing', 'recovery_obligation.opened', ob.id, 1));
      suspendedObligation = ob.id;
    }, 900_000);

    // ───────────────────────────────────────────────────────────── D8: no trusted Company scope without Billing's identity and Auth's consumed receipt
    let suspendedObligation = '';
    it('D8: a Company-scoped suspension audit NOT produced by Billing through Auth\'s consumed receipt is never trusted: another producer identity is refused by the broker, and a forged envelope from an unverified connection gets no scope and reaches no Owner', async () => {
      expect(suspendedObligation, 'N5 ran').not.toBe('');
      // (a) Payment's real identity may not publish a Billing audit action at all (its generated topic grant)
      const conn = await amqp.connect(paymentIdentity!.url(env.TEST_RABBITMQ_URL));
      conn.on('error', () => undefined);
      const refused = await new Promise<number | undefined>((resolve) => {
        void (async () => {
          const ch = await conn.createConfirmChannel();
          ch.on('error', (e: { code?: number }) => resolve(e.code));
          ch.publish('nawara.events', 'audit.recovery_restriction.suspended', Buffer.from('{}'), { messageId: randomUUID(), userId: 'payment-service' });
          await ch.waitForConfirms().then(() => resolve(undefined), () => undefined);
        })();
      });
      await conn.close().catch(() => undefined);
      expect(refused, 'the broker refuses the publication').toBe(403);
      // (b) the genuine suspension's envelope, re-issued with a NEW id and ANOTHER Company, from the test's own unverified connection (no Auth receipt
      // was consumed for it): Audit may store what it receives, but never as trusted scope, and no Owner timeline shows it
      const [row] = await q<{ id: string; name: string; payload: Record<string, unknown>; correlationId: string | null; eventVersion: number; occurredAt: Date; attempts: number }>('billing',
        `SELECT id, name, payload, "correlationId", "eventVersion", "occurredAt", attempts FROM outbox WHERE name = 'audit.recovery_restriction.suspended' AND payload->'resource'->>'id' = $1`, [suspendedObligation]);
      const forgedIds = [randomUUID(), randomUUID()];
      const bus = new RabbitMqEventBus({ url: env.TEST_RABBITMQ_URL });
      try {
        await bus.publish(outboxEnvelope({ ...row!, id: forgedIds[0]!, payload: { ...row!.payload, companyId: OTHER_COMPANY } }, 'billing-service'));
        await bus.publish(outboxEnvelope({ ...row!, id: forgedIds[1]!, payload: { ...row!.payload, companyId: COMPANY } }, 'billing-service'));
      } finally {
        await bus.close();
      }
      await waitFor(async () => (await q('audit', `SELECT 1 FROM audit_record WHERE "eventId"::text = ANY($1::text[])`, [forgedIds])).length === 2, 60_000,
        `audit-service to receive both forged envelopes\n${tails()}`);
      const forged = await q<{ verified: boolean | null; scopes: number }>('audit', `SELECT r."producerIdentityVerified" AS verified, (SELECT count(*)::int FROM audit_record_scope s WHERE s."recordId" = r.id) AS scopes
        FROM audit_record r WHERE r."eventId"::text = ANY($1::text[])`, [forgedIds]);
      expect(forged, 'both forged envelopes were received and stored as UNVERIFIED, never scoped').toEqual([{ verified: false, scopes: 0 }, { verified: false, scopes: 0 }]);
      expect(await timeline(owners.a, 'recovery_restriction.suspended', suspendedObligation), 'the Owner still sees exactly the genuine one').toHaveLength(1);
      expect(await timeline(owners.x, 'recovery_restriction.suspended', suspendedObligation), 'another Company sees nothing, forged or not').toEqual([]);
      // every TRUSTED suspension record is Billing's verified own, with the Company Auth consumed the receipt for
      expect(await q('audit', `SELECT r."eventId" FROM audit_record r JOIN audit_record_scope s ON s."recordId" = r.id
        WHERE r.action LIKE 'recovery_restriction.%' AND (r."producerIdentityVerified" IS NOT TRUE OR r."sourceService" <> 'billing-service' OR s."companyId" <> $1)`, [COMPANY])).toEqual([]);
    }, 120_000);

    // ───────────────────────────────────────────────────────────── D12 / vacuity: every claimed action was really produced and stored, once
    it('every claimed action was PRODUCED by its service in this run and stored exactly once by the live audit-service; nothing a producer committed was dead-lettered', async () => {
      const required = ['refund_attempt.discrepancy_recorded', 'refund_allocation.excess_recorded', 'provider_observation.quarantined', 'recovery_review.recorded',
        'recovery_restriction.suspended', 'recovery_restriction.suspension_revoked'];
      expect([...claimed.keys()].sort(), 'a required action this run did not produce').toEqual(expect.arrayContaining(required));
      await auditIdle(); // no delivery or retry still pending before persistence and dead letters are judged
      for (const [action, events] of claimed) {
        for (const [eventId, source] of events) {
          expect(await q('audit', `SELECT action, "sourceService", "producerIdentityVerified" AS verified FROM audit_record WHERE "eventId"::text = $1 AND "sourceService" = $2`, [eventId, source]),
            `${action} ${eventId}`).toEqual([{ action, sourceService: source, verified: true }]);
        }
      }
      // every audit intent either producer committed in this run reached Audit exactly once (none lost, none duplicated)
      const all = [
        ...(await q<{ id: string; name: string }>('billing', `SELECT id::text AS id, name FROM outbox WHERE name LIKE 'audit.%'`)).map((r) => ({ ...r, source: 'billing-service' })),
        ...(await q<{ id: string; name: string }>('payment', `SELECT id::text AS id, name FROM outbox WHERE name LIKE 'audit.%'`)).map((r) => ({ ...r, source: 'payment-service' })),
      ];
      await waitFor(async () => {
        const have = await q<{ k: string }>('audit', `SELECT "sourceService" || ':' || "eventId"::text AS k FROM audit_record WHERE "sourceService" IN ('billing-service', 'payment-service')`);
        const set = new Set(have.map((h) => h.k));
        return all.every((r) => set.has(`${r.source}:${r.id}`));
      }, 120_000, `every intent stored\n${tails()}`);
      const counts = await q<{ k: string; c: number }>('audit', `SELECT "sourceService" || ':' || "eventId"::text AS k, count(*)::int AS c FROM audit_record
        WHERE "sourceService" IN ('billing-service', 'payment-service') GROUP BY 1 HAVING count(*) > 1`);
      expect(counts, 'an intent stored more than once').toEqual([]);
      await recordDeliveryEvidence(pools.audit!, 'generic', all.map((r) => ({ source: r.source, eventId: r.id, action: r.name.slice('audit.'.length) }))); // DO-68 S4
      await auditIdle(); // no delivery or retry still pending before the dead letters are read
      const ch = await amqpConn.createChannel();
      const held: import('amqplib').GetMessage[] = [];
      try {
        for (let m = await ch.get('audit-service.audit.dead', { noAck: false }); m; m = await ch.get('audit-service.audit.dead', { noAck: false })) held.push(m);
      } finally {
        for (const m of held) ch.nack(m, false, true);
        await ch.close().catch(() => undefined);
      }
      const ids = new Set(all.map((r) => r.id));
      expect(held.map((m) => String(m.properties.messageId ?? '')).filter((id) => ids.has(id)), 'a dead-lettered intent').toEqual([]);
    }, 300_000);
  },
);

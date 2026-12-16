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
import { createPaymentIdentity, tapPaymentEvents, type PaymentIdentity } from './support/payment-identity.js';
import { createBillingIdentity, type BillingIdentity } from './support/billing-identity.js';
import { recordDeliveryEvidence } from './support/delivery-evidence.js';

/**
 * Core V2 R3-F2 M4b P2b corrective, EVT-11 (the Owner's GO of 2026-12-07, Track A item 3; found by DO-68 S3): Billing migration 0063 lets the verified
 * origin of Payment's `payment.reliance.invalidated` be recorded, so EVT-11 reaches the reliance-invalidation handler under STRICT broker enforcement
 * (before 0063 every EVT-11 was dead-lettered: `untrusted_origin_unavailable`). Proven across processes, end to end: Payment's REAL reliance evaluator
 * states `refund_payout_verified` and publishes EVT-11 under its broker identity; Billing records the verified origin, records ONE invalidation per stated reason
 * from its own event and opens ONE review each; `reliance_review.opened` reaches the real audit-service once, producer-verified, version 1, unscoped. And what must NOT
 * change: a byte-identical redelivery adds nothing (duplicate handling); the same event id with a contradicting envelope, even from Payment's real
 * identity, is dead-lettered (event identity); an EVT-11 not published by Payment's identity is never processed (strict origin); a reliance whose
 * conditions are absent (B) is never invalidated; no financial row of either payment changes.
 *
 * SPAWNED, BUILT processes: organization-service, auth-service, payment-service (simulation provider, `PAYMENT_RELIANCE_EVALUATOR`, its REAL
 * `payment-service` broker identity), ONE billing-service (`BILLING_RELIANCE_SHADOW`, its REAL `billing-service` identity) and audit-service, over real
 * HTTP and a real RabbitMQ. DEVELOPMENT AND SIMULATION ONLY (both switches are refused in production); never production. The real evaluation runs on
 * Payment's own schedule (its first pass 15 minutes after the reliance): nothing is backdated.
 *
 * SEEDED BY SQL (test setup, not under test): as DO-68 PR 2. LABELLED TEST-ONLY FIXTURES: provider notifications signed by the test through Payment's
 * real webhook pipeline; the redelivered, contradicting and forged EVT-11 messages of the last case. No financial row is written by SQL.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DIR = {
  org: `${ROOT}apps/organization-service`, auth: `${ROOT}apps/auth-service`, billing: `${ROOT}apps/billing-service`,
  payment: `${ROOT}apps/payment-service`, audit: `${ROOT}apps/audit-service`,
} as const;
const PORT = { org: 14031, auth: 14032, billing: 14033, payment: 14034, audit: 14036 } as const;
const URL_ = Object.fromEntries(Object.entries(PORT).map(([k, p]) => [k, `http://127.0.0.1:${p}`])) as Record<keyof typeof PORT, string>;
const COMPANY = 'aaaaaaaa-0000-4000-8000-00000000c0de'; // the Company of TEST_PLATFORM (support/admission.ts)
const OTHER_COMPANY = randomUUID();
const BILLING_QUEUE = 'billing.payment-events';
const PASSWORD = 'evt11 reliance invalidation password';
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
  'Core V2 R3-F2 EVT-11 (Billing 0063): Payment\'s real reliance invalidation reaches Billing under strict enforcement, opens one review and its audit record; duplicate, identity and origin checks unchanged; nothing financial changes (real Organization, Auth, Payment, Billing, Audit; RabbitMQ with each producer\'s identity; simulation)',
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
      a: { id: randomUUID(), email: `oa-${randomUUID().slice(0, 8)}@evt11.e2e.test`, company: COMPANY, token: '', totp: '', lastStep: 0 },
      x: { id: randomUUID(), email: `ox-${randomUUID().slice(0, 8)}@evt11.e2e.test`, company: OTHER_COMPANY, token: '', totp: '', lastStep: 0 },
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
    const mgmt = async (path: string, method: 'GET' | 'PUT' | 'DELETE' = 'GET', body?: unknown) => {
      const m = new URL(env.TEST_RABBITMQ_MGMT_URL);
      const r = await fetch(`${m.origin}/api${path}`, { method, headers: { authorization: `Basic ${Buffer.from(`${decodeURIComponent(m.username)}:${decodeURIComponent(m.password)}`).toString('base64')}`,
        'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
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
      await waitFor(async () => auditWatched().some((l) => l.includes(`audit_event_duplicate eventId=${row!.id} `)), 60_000, `audit-service to process the redelivery of ${row!.name} as a duplicate\n${tails()}`);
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
    const refusedIds = new Map<string, string>(); // D9: forged event id -> the refusal Audit must give (removed from the dead letters in teardown)
    let auditEnv: NodeJS.ProcessEnv = {};
    let paymentEnv: NodeJS.ProcessEnv = {};
    /** audit-service, its duplicate and refusal outcomes kept whole (complete lines, never the lossy diagnostic tail); restartable for D3 and D4. */
    const startAudit = () => { svc.audit = spawnService('audit', DIR.audit, auditEnv, { watch: /audit_event_duplicate eventId=|audit_event_refused reason=|audit_event_persisted eventId=/ }); };
    /** Every complete matching line any audit-service process of this suite logged (a restart starts a new process, its lines are added). */
    const auditLines: string[] = [];
    const auditWatched = () => [...auditLines, ...(svc.audit?.watched() ?? [])];
    async function restartAudit(kind: 'kill' | 'stop'): Promise<void> {
      const old = svc.audit!;
      if (kind === 'kill') await old.kill(); else await old.stop();
      auditLines.push(...old.watched());
      svc.audit = undefined;
    }
    async function startAuditAgain(): Promise<void> {
      startAudit();
      await waitForHealth(`${URL_.audit}/health`, 45_000);
    }
    const billingEnv = () => ({
      NODE_ENV: 'test', PORT: String(PORT.billing), DATABASE_URL: dbs.billing!.url, AUTH_SERVICE_URL: URL_.auth,
      RABBITMQ_URL: billingIdentity!.url(env.TEST_RABBITMQ_URL), // Billing's REAL broker identity: Audit verifies the producer from it
      BILLING_SUPPORTED_CURRENCIES: 'TND', SERVICE_TOKENS: `test-producer:${producerToken.digest}`, ...billingPolicy('test-producer'),
      ORGANIZATION_SERVICE_URL: URL_.org, ORGANIZATION_REFERENCE_TOKEN: billingRef.token, // the REAL Organization Service
      PAYMENT_SERVICE_URL: URL_.payment, PAYMENT_SERVICE_TOKEN: billingToPaymentToken.token,
      BILLING_DISPATCH_INTERVAL_MS: '300', BILLING_RECONCILE_INTERVAL_MS: '3600000', BILLING_ASSISTANCE_SWEEP_INTERVAL_MS: '1000',
      BILLING_RELIANCE_SHADOW: 'true', // R3-F2 M4b: the simulation-only reliance shadow (refused in production)
      AUTH_SERVICE_TOKEN: billingToAuthToken.token, FILE_SERVICE_URL: 'http://127.0.0.1:1', FILE_SERVICE_TOKEN: generateServiceToken().token,
    });

    beforeAll(async () => {
      for (const k of Object.keys(DIR) as Array<keyof typeof DIR>) dbs[k] = await createTestDatabase(env.TEST_DATABASE_ADMIN_URL, `e2e${k}evt11`);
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
      await q('auth', `INSERT INTO "user"(id, kind, email, "passwordHash", role) VALUES ($1, 'member', $2, $3, 'member')`, [payerId, `payer-${randomUUID().slice(0, 8)}@evt11.e2e.test`, hash]);

      // Billing: the Platform's commercial configuration and the Company's own personal product
      await q('billing', `INSERT INTO billing_platform ("platformId", "companyId", currency, "createdBy") VALUES ($1, $2, 'TND', $3)`, [TEST_PLATFORM, COMPANY, randomUUID()]);
      productId = (await one('billing', `INSERT INTO product (producer, "sellerType", "sellerId", code, name, status, "subscriptionTarget", "platformId")
        VALUES ('billing-owner', 'company', $1, 'evt11-plan', 'Personal plan', 'active', 'personal', $2) RETURNING id`, [COMPANY, TEST_PLATFORM]))!.id;
      priceId = (await one('billing', `INSERT INTO price ("productId", "clientReference", currency, "unitAmount", "interval", "intervalUnit", "intervalCount", "effectiveFrom")
        VALUES ($1, 'monthly', 'TND', $2, 'recurring', 'month', 1, '2020-01-01') RETURNING id`, [productId, BASE]))!.id;

      amqpConn = await amqp.connect(env.TEST_RABBITMQ_URL);
      paymentIdentity = await createPaymentIdentity(env as { TEST_RABBITMQ_URL: string; TEST_RABBITMQ_MGMT_URL: string });
      billingIdentity = await createBillingIdentity(env as { TEST_RABBITMQ_URL: string; TEST_RABBITMQ_MGMT_URL: string });
      await purgeQueue(BILLING_QUEUE);
      await purgeQueue(`${BILLING_QUEUE}.dead`);

      // audit-service first: it declares its queue, so nothing a producer publishes is dropped (the S1d ordering hazard)
      auditEnv = {
        NODE_ENV: 'test', PORT: String(PORT.audit), DATABASE_URL: dbs.audit!.url, RABBITMQ_URL: env.TEST_RABBITMQ_URL,
        AUTH_SERVICE_URL: URL_.auth, AUDIT_CURSOR_KEYS: `k1:${randomBytes(32).toString('base64')}`, AUDIT_CURSOR_ACTIVE_KEY_ID: 'k1', // AUD-03: Auth's live grants
      };
      startAudit();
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
      paymentEnv = {
        NODE_ENV: 'test', PORT: String(PORT.payment), DATABASE_URL: dbs.payment!.url, AUTH_SERVICE_URL: URL_.auth, AUTH_SERVICE_TOKEN: paymentToAuthToken.token,
        RABBITMQ_URL: paymentIdentity!.url(env.TEST_RABBITMQ_URL), // Payment's REAL broker identity
        PAYMENT_SUPPORTED_CURRENCIES: 'TND', PAYMENT_SIMULATION_PROVIDER: 'true', PAYMENT_SIMULATION_WEBHOOK_SECRET: WEBHOOK_SECRET,
        PAYMENT_RELIANCE_EVALUATOR: 'true', // R3-F2 M4b P2a: the simulation-only reliance evaluator (refused in production)
        SERVICE_TOKENS: `billing-service:${billingToPaymentToken.digest},simulation-harness:${harnessToken.digest}`,
        PAYMENT_SERVICE_POLICY: JSON.stringify({ callers: {
          'billing-service': { operations: ['payment.create', 'payment.read', 'payment.cancel', 'payment.create.assisted_settlement', 'payment.create.recovery_settlement',
            'payment.refund.create', 'payment.reconciliation.read', 'payment.reliance.record', 'payment.reliance.outcome'], allowedPlatforms: [TEST_PLATFORM] },
          'simulation-harness': { operations: ['payment.simulation.resolve'], allowedPlatforms: [] },
        } }),
        ORGANIZATION_SERVICE_URL: URL_.org, ORGANIZATION_REFERENCE_TOKEN: paymentRef.token, // the REAL Organization Service
      };
      svc.payment = spawnService('payment', DIR.payment, paymentEnv);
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
        // D9's refusals are this suite's own dead letters: removed (by their event ids only, also after a failure midway), so a later suite on the
        // same broker never sees them; every other dead letter is put back unchanged
        if (refusedIds.size > 0) {
          const ch = await amqpConn.createChannel();
          ch.on('error', () => undefined);
          const held: import('amqplib').GetMessage[] = [];
          try {
            for (let m = await ch.get('audit-service.audit.dead', { noAck: false }); m; m = await ch.get('audit-service.audit.dead', { noAck: false })) held.push(m);
          } catch { /* no dead-letter queue: nothing to remove */ } finally {
            for (const m of held) {
              if (refusedIds.has(String(m.properties.messageId ?? ''))) ch.ack(m);
              else ch.nack(m, false, true);
            }
            await ch.close().catch(() => undefined);
          }
        }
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
        const m: Member = { id: randomUUID(), email: `${randomUUID().slice(0, 8)}@evt11.e2e.test`, token: '' };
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
      const r = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/payments/${paymentId}/attempts/${attemptId}/outcomes`, { commandId: `evt11-${randomUUID()}`, ...o });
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
      const ref = `evt11-${randomUUID()}`;
      for (const event of ['opened', 'lost']) {
        const r = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/payments/${paymentId}/disputes`, { commandId: `evt11-${randomUUID()}`, disputeRef: ref, event });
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
      const r = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/refunds/${attemptId}/outcomes`, { commandId: `evt11-${randomUUID()}`, outcome: o,
        ...(o === 'failed' ? { failureCode: 'declined' } : {}) });
      expect(r.json?.delivered, JSON.stringify(r.json)).toEqual({ status: 200 });
    };
    const completedCase = (caseId: string) => waitFor(async () => (await one('billing', `SELECT status FROM refund_case WHERE id = $1`, [caseId]))?.status === 'completed', 45_000, `the case to complete\n${tails()}`);
    const mirrored = (attemptId: string, status: string) => waitFor(async () => (await one('billing', `SELECT "attemptStatus" FROM refund_authorization_relay WHERE id = $1`, [attemptId]))?.attemptStatus === status,
      60_000, `Billing's mirror of ${attemptId} to reach ${status}\n${tails()}`);
    const obligationOf = (disputeId: string) => one('billing', `SELECT * FROM recovery_obligation WHERE "disputeId" = $1`, [disputeId]);
    const overlapOf = (disputeId: string) => one('billing', `SELECT id FROM reconciliation_case WHERE "caseType" = 'chargeback_refund_overlap' AND "evidenceKey" = $1`, [disputeId]);

    /** A full assisted chargeback with no refund: the recovery worker opens the Organization's obligation for the base. */
    async function openedObligation() {
      const o = await organization(1);
      const p = await assistedPurchase(o);
      const disputeId = await lose(p.paymentId);
      await waitFor(async () => !!(await obligationOf(disputeId)), 60_000, `the obligation\n${tails()}`);
      return { o, p, disputeId, ob: (await obligationOf(disputeId))! };
    }
    /** BIL-29: the Organization's administrator settles the obligation; Payment creates the payment; the administrator's attempt at Payment. */
    async function settlement(o: Awaited<ReturnType<typeof organization>>, obligationId: string) {
      const r = await call(URL_.billing, 'POST', o.admin.token, `/billing/recovery-obligations/${obligationId}/settlement`);
      expect(r.status, `${JSON.stringify(r.json)}\n${tails()}`).toBe(201);
      const paymentId = await requestedAt(r.json.paymentRequestId);
      const a = await attemptOf(paymentId, o.admin.token);
      return { paymentRequestId: r.json.paymentRequestId as string, paymentId, attemptId: a.id };
    }
    const prStatus = (id: string) => one('billing', `SELECT status FROM payment_request WHERE id = $1`, [id]);
    const writeOffBinding = (ob: Record<string, any>, organizationId: string, amount: number) => ({ operation: 'recovery_write_off', audience: 'billing-service', companyId: COMPANY,
      obligationId: ob.id, organizationId, amount, currency: 'TND' });
    const writeOff = (obligationId: string, secret: string) => call(URL_.billing, 'POST', owners.a.token, `/billing/admin/recovery-obligations/${obligationId}/write-off`, { receiptSecret: secret }, null);
    /** Every audit intent both producers committed so far is stored (the next delivery is then the one a fault acts on). */
    async function everythingStored(): Promise<void> {
      await waitFor(async () => {
        const all = [
          ...(await q<{ id: string; publishedAt: Date | null }>('billing', `SELECT id::text AS id, "publishedAt" FROM outbox WHERE name LIKE 'audit.%'`)).map((r) => ({ ...r, s: 'billing-service' })),
          ...(await q<{ id: string; publishedAt: Date | null }>('payment', `SELECT id::text AS id, "publishedAt" FROM outbox WHERE name LIKE 'audit.%'`)).map((r) => ({ ...r, s: 'payment-service' })),
        ];
        if (all.some((r) => r.publishedAt === null)) return false;
        const have = new Set((await q<{ k: string }>('audit', `SELECT "sourceService" || ':' || "eventId"::text AS k FROM audit_record`)).map((r) => r.k));
        return all.every((r) => have.has(`${r.s}:${r.id}`));
      }, 120_000, `every earlier intent stored\n${tails()}`);
    }
    const intentOf = (db: 'billing' | 'payment', action: string, resourceId: string) => q<{ id: string; attempts: number; publishedAt: Date | null }>(db,
      `SELECT id::text AS id, attempts, "publishedAt" FROM outbox WHERE name = $1 AND payload->'resource'->>'id' = $2`, [`audit.${action}`, resourceId]);

    // ───────────────────────────────────────────────────────────── EVT-11 helpers
    /** The Billing financial rows of one payment, for "the review changes nothing" (compared before and after). */
    const financialOf = async (paymentId: string) => ({
      loss: await q('billing', `SELECT id, amount::text, "recordedAt" FROM financial_loss WHERE "paymentId" = $1 ORDER BY id`, [paymentId]),
      adjustments: await q('billing', `SELECT a.id, a.amount::text, a.reason FROM financial_loss_adjustment a JOIN financial_loss l ON l.id = a."lossId" WHERE l."paymentId" = $1 ORDER BY a.id`, [paymentId]),
      cases: await q('billing', `SELECT id, status, amount::text FROM refund_case WHERE "paymentId" = $1 ORDER BY id`, [paymentId]),
      requests: await n('billing', `SELECT count(*) AS n FROM payment_request`),
    });
    const deadIds = async (queue: string): Promise<string[]> => {
      const ch = await amqpConn.createChannel();
      const held: import('amqplib').GetMessage[] = [];
      try {
        for (let m = await ch.get(queue, { noAck: false }); m; m = await ch.get(queue, { noAck: false })) held.push(m);
      } finally {
        for (const m of held) ch.nack(m, false, true);
        await ch.close().catch(() => undefined);
      }
      return held.map((m) => String(m.properties.messageId ?? ''));
    };
    type Chain = { paymentId: string; attemptId: string; intentId: string; relianceId: string; recordedAt: number; before: Awaited<ReturnType<typeof financialOf>> };
    const chains: Partial<Record<'a' | 'b', Chain>> = {};
    /** A personal purchase, the Owner's refund FAILED at the provider, then the provider's final chargeback: Billing's write-off commits, its shadow intent is answered by Payment (PAY-17) and reported used (PAY-18). */
    async function reliedChain(): Promise<Omit<Chain, 'before'>> {
      const p = await directPurchase();
      const { caseId, attemptId } = await relayed(p.paymentId, BASE);
      await refundOutcome(attemptId, 'failed');
      await mirrored(attemptId, 'failed');
      await waitFor(async () => (await one('billing', `SELECT status FROM refund_case WHERE id = $1`, [caseId]))?.status !== 'open', 45_000, `the case to leave open\n${tails()}`).catch(() => undefined);
      await lose(p.paymentId);
      await waitFor(async () => !!(await one('billing', `SELECT id FROM reliance_intent WHERE "paymentId" = $1`, [p.paymentId])), 150_000, `the shadow intent\n${tails()}`);
      const intent = (await one('billing', `SELECT id::text AS id, basis FROM reliance_intent WHERE "paymentId" = $1`, [p.paymentId]))!;
      expect(intent.basis, 'the write-off\'s own attestation (M4a evidence)').toBe('derived');
      await waitFor(async () => !!(await one('billing', `SELECT 1 FROM reliance_outcome_ack WHERE "intentId" = $1`, [intent.id])), 180_000, `PAY-17 answered and PAY-18 used\n${tails()}`);
      const answer = (await one('billing', `SELECT "relianceId"::text AS "relianceId" FROM reliance_answer WHERE "intentId" = $1`, [intent.id]))!;
      const w = (await one('payment', `SELECT extract(epoch FROM "nextAt")*1000 AS t FROM payment_reliance_watch WHERE "relianceId" = $1`, [answer.relianceId]))!;
      return { paymentId: p.paymentId, attemptId, intentId: intent.id, relianceId: answer.relianceId, recordedAt: Number(w.t) };
    }
    let tap: Awaited<ReturnType<typeof tapPaymentEvents>> | undefined;
    let evt11: { eventId: string; invalidationId: string; review: string } | undefined;

    it('part 1 (simulation-only shadow on): two committed write-offs relied on a FAILED refund; each is answered by Payment and used; then the provider pays out A\'s failed refund (B\'s stays failed); nothing is invalidated or reviewed before Payment evaluates', async () => {
      tap = await tapPaymentEvents(amqpConn, ['payment.reliance.invalidated']);
      for (const k of ['a', 'b'] as const) {
        const c = await reliedChain();
        chains[k] = { ...c, before: await financialOf(c.paymentId) };
      }
      // A: the provider later reports SUCCESS for the failed refund (Payment's own refund fact; the attempt never becomes succeeded)
      await refundOutcome(chains.a!.attemptId, 'succeeded');
      await waitFor(async () => (await n('payment', `SELECT count(*) AS n FROM provider_transaction_fact WHERE kind = 'refund' AND "refundAttemptId" = $1`, [chains.a!.attemptId])) === 1,
        60_000, `Payment's refund fact\n${tails()}`);
      // the payout completes A's refund case through Payment's own refund.case_completed (existing behavior, independent of EVT-11): settled first,
      // so the snapshot below is the state EVT-11 must not change
      await waitFor(async () => (await one('billing', `SELECT status FROM refund_case WHERE "paymentId" = $1`, [chains.a!.paymentId]))?.status === 'completed', 60_000,
        `A's refund case completed by refund.case_completed\n${tails()}`);
      chains.a!.before = await financialOf(chains.a!.paymentId);
      expect(await n('billing', `SELECT count(*) AS n FROM reliance_invalidation`), 'nothing invalidated before Payment evaluates').toBe(0);
      expect(await n('billing', `SELECT count(*) AS n FROM reliance_review`), 'nothing reviewed before Payment evaluates').toBe(0);
      expect(await n('billing', `SELECT count(*) AS n FROM payment_event_origin WHERE "eventName" = 'payment.reliance.invalidated'`)).toBe(0);
    }, 900_000);

    it('EVT-11 end to end (the 0063 fix): Payment\'s REAL evaluator states refund_payout_verified and scope_changed for A, each in its own EVT-11 under its broker identity; for each, Billing records the verified origin, records ONE invalidation from that event and opens ONE review (money_movement, review); each reliance_review.opened is stored once, producer-verified, version 1, unscoped; nothing is dead-lettered; B is never invalidated; no financial row of either payment changes', async () => {
      const a = chains.a, b = chains.b;
      expect(a && b, 'part 1 ran').toBeTruthy();
      const until = Math.max(a!.recordedAt, b!.recordedAt) + 4 * 60_000; // each first evaluation (15 minutes after its reliance), plus passes and delivery
      await waitFor(async () => !!(await one('payment', `SELECT 1 FROM outbox WHERE name = 'payment.reliance.invalidated' AND payload->>'relianceId' = $1 AND "publishedAt" IS NOT NULL`, [a!.relianceId])),
        Math.max(until - Date.now(), 60_000), `Payment to publish EVT-11 for A\n${tails()}`);
      // Payment states TWO reasons for A, each its own EVT-11: the payout of the failed refund (refund_payout_verified) and the refund evidence the
      // reliance stood on, no longer failed (scope_changed). Billing must take each from its event, once.
      const expected: Record<string, string> = { refund_payout_verified: 'money_movement', scope_changed: 'review' };
      await waitFor(async () => (await n('billing', `SELECT count(*) AS n FROM reliance_review WHERE "intentId" = $1`, [a!.intentId])) === 2, 180_000, `Billing's two reviews of A\n${tails()}`);
      const published = await q<{ id: string; invalidationId: string; reason: string }>('payment', `SELECT id::text AS id, payload->>'invalidationId' AS "invalidationId",
        payload->>'reason' AS reason FROM outbox WHERE name = 'payment.reliance.invalidated' AND payload->>'relianceId' = $1 ORDER BY 3`, [a!.relianceId]);
      expect(published.map((p) => p.reason).sort(), 'what Payment stated for A').toEqual(Object.keys(expected).sort());
      const dead = await deadIds(`${BILLING_QUEUE}.dead`);
      for (const ev of published) {
        // the verified origin was recorded (0063): Payment's identity, EVT-11's own name and version
        expect(await q('billing', `SELECT source, "eventName", "eventVersion" FROM payment_event_origin WHERE "eventId"::text = $1`, [ev.id]), ev.reason)
          .toEqual([{ source: 'payment-service', eventName: 'payment.reliance.invalidated', eventVersion: 1 }]);
        // the invalidation came from THIS event (not the PAY-19 backstop re-read), once
        expect(await q('billing', `SELECT source, "eventId", "invalidationId"::text AS "invalidationId", reason FROM reliance_invalidation WHERE "intentId" = $1 AND reason = $2`,
          [a!.intentId, ev.reason]), ev.reason).toEqual([{ source: 'event', eventId: ev.id, invalidationId: ev.invalidationId, reason: ev.reason }]);
        const review = (await one('billing', `SELECT id::text AS id, kind FROM reliance_review WHERE "intentId" = $1 AND reason = $2`, [a!.intentId, ev.reason]))!;
        expect(review.kind, ev.reason).toBe(expected[ev.reason]);
        const r = await deliveredOnce('billing', 'reliance_review.opened', review.id, 1);
        expect(r).toMatchObject({ resourceType: 'reliance_review', actorType: 'system', organizationId: null });
        unscoped(r);
        expect(dead, `${ev.reason}: EVT-11 was not dead-lettered`).not.toContain(ev.id);
      }
      const payout = published.find((p) => p.reason === 'refund_payout_verified')!;
      const payoutReview = (await one('billing', `SELECT id::text AS id FROM reliance_review WHERE "intentId" = $1 AND reason = 'refund_payout_verified'`, [a!.intentId]))!;
      evt11 = { eventId: payout.id, invalidationId: payout.invalidationId, review: payoutReview.id };
      // B: evaluated (its watch moved past its first due) and clean: nothing stated, nothing invalidated, nothing reviewed
      await waitFor(async () => Date.now() > b!.recordedAt + 90_000 && !!(await one('payment', `SELECT 1 FROM payment_reliance_watch WHERE "relianceId" = $1 AND "nextAt" > to_timestamp($2 / 1000.0)`,
        [b!.relianceId, b!.recordedAt])), Math.max(until - Date.now(), 60_000), `B evaluated\n${tails()}`);
      expect(await n('payment', `SELECT count(*) AS n FROM payment_reliance_invalidation WHERE "relianceId" = $1`, [b!.relianceId])).toBe(0);
      expect(await n('billing', `SELECT count(*) AS n FROM reliance_invalidation WHERE "intentId" = $1`, [b!.intentId])).toBe(0);
      expect(await n('billing', `SELECT count(*) AS n FROM reliance_review WHERE "intentId" = $1`, [b!.intentId])).toBe(0);
      // information only: no financial row of either payment changed
      for (const c of [a!, b!]) expect(await financialOf(c.paymentId)).toEqual(c.before);
    }, 1_500_000);

    it('duplicate, event identity and strict origin are unchanged: Payment\'s byte-identical redelivery of the EVT-11 adds nothing; the same event id with a contradicting envelope, even from Payment\'s REAL identity, is dead-lettered (untrusted_origin_conflict) and changes nothing; an EVT-11 not published by Payment\'s identity is never processed', async () => {
      expect(evt11 && tap, 'the EVT-11 case ran').toBeTruthy();
      const counts = async () => ({
        origins: await n('billing', `SELECT count(*) AS n FROM payment_event_origin WHERE "eventName" = 'payment.reliance.invalidated'`),
        invalidations: await n('billing', `SELECT count(*) AS n FROM reliance_invalidation`),
        reviews: await n('billing', `SELECT count(*) AS n FROM reliance_review`),
        intents: await n('billing', `SELECT count(*) AS n FROM outbox WHERE name = 'audit.reliance_review.opened'`),
      });
      const before = await counts();
      expect(before).toEqual({ origins: 2, invalidations: 2, reviews: 2, intents: 2 });
      const original = await tap!.take(evt11!.eventId, 60_000);
      expect(original.userId, 'the genuine EVT-11 was published by Payment\'s identity').toBe('payment-service');
      // D2: a genuine redelivery, byte for byte
      await paymentIdentity!.redeliver(original);
      // identity: the same event id, a contradicting envelope (another occurredAt), from Payment's REAL identity
      const occurred = new Date(new Date(String(original.headers.occurredAt)).getTime() - 60_000).toISOString();
      await paymentIdentity!.publish(original.routingKey, original.content, { messageId: original.messageId, type: original.type, timestamp: original.timestamp,
        headers: { ...original.headers, occurredAt: occurred } });
      await waitFor(async () => (await deadIds(`${BILLING_QUEUE}.dead`)).includes(evt11!.eventId), 60_000, `the contradicting EVT-11 dead-lettered\n${tails()}`);
      await waitFor(async () => svc.billing!.tail().includes('untrusted_origin_conflict'), 30_000, `Billing to refuse it as untrusted_origin_conflict\n${tails()}`);
      // origin: a new EVT-11 published by an identity that is not Payment's (the test broker's own user): no verified producer
      const forgedId = randomUUID();
      const ch = await amqpConn.createConfirmChannel();
      try {
        ch.publish('nawara.events', original.routingKey, original.content, { persistent: true, contentType: 'application/json', messageId: forgedId, type: original.type,
          timestamp: original.timestamp, headers: { ...original.headers, eventId: forgedId } });
        await ch.waitForConfirms();
      } finally {
        await ch.close().catch(() => undefined);
      }
      await pause(10_000);
      expect(await n('billing', `SELECT count(*) AS n FROM payment_event_origin WHERE "eventId"::text = $1`, [forgedId]), 'no origin recorded for the forgery').toBe(0);
      expect(await n('billing', `SELECT count(*) AS n FROM reliance_invalidation WHERE "eventId" = $1`, [forgedId]), 'nothing applied from the forgery').toBe(0);
      expect(await counts(), 'nothing added or changed').toEqual(before);
      expect(await q('billing', `SELECT source, "eventName", "eventVersion" FROM payment_event_origin WHERE "eventId"::text = $1`, [evt11!.eventId]),
        'the recorded origin is the original\'s').toEqual([{ source: 'payment-service', eventName: 'payment.reliance.invalidated', eventVersion: 1 }]);
      expect(await stored('reliance_review.opened', evt11!.review), 'still one review record').toHaveLength(1);
    }, 300_000);

    // ───────────────────────────────────────────────────────────── D11 / D12 over the whole run
    it('every claimed action was PRODUCED by its service in this run and stored exactly once by the live audit-service; nothing a producer committed was dead-lettered', async () => {
      expect([...claimed.keys()], 'a required action this run did not produce').toContain('reliance_review.opened');
      await auditIdle();
      for (const [action, events] of claimed) {
        for (const [eventId, source] of events) {
          expect(await q('audit', `SELECT action, "sourceService", "producerIdentityVerified" AS verified FROM audit_record WHERE "eventId"::text = $1 AND "sourceService" = $2`, [eventId, source]),
            `${action} ${eventId}`).toEqual([{ action, sourceService: source, verified: true }]);
        }
      }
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
      await recordDeliveryEvidence(pools.audit!, 'generic', all.map((r) => ({ source: r.source, eventId: r.id, action: r.name.slice('audit.'.length) })));
      const ids = new Set(all.map((r) => r.id));
      expect((await deadIds('audit-service.audit.dead')).filter((id) => ids.has(id)), 'a dead-lettered intent').toEqual([]);
    }, 300_000);
  },
);

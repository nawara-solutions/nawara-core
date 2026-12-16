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
 * Core V2 DO-68 PR 2 (the Owner's GO of 2026-12-06, "DO-68 DELIVERY VALIDATION", and merge approval of #578; main 1082a2d): cross-process
 * delivery of the RESIDUAL financial audit actions to a REAL audit-service, each NAMED and checked as stored, under the same contract as PR 1:
 *   N6 `recovery_obligation.written_off` (Billing; version 1, no scope: D-FL-3, F7 gated) and `financial_loss.adjusted` (Billing; version 1);
 *   N7 `recovery_surplus.recorded` and `.resolved` (Billing; version 1, no scope);
 *   N8 `payment_late_success.recorded` and `payment_capture_mismatch.recorded` (Payment; version 1, no scope).
 * (`recovery_surplus.recipient_confirmed` needs File evidence: the separate File lane, S1. `provider_fact.associated`: excluded, F-29 LOCKED.)
 * And the delivery FAULTS on those same actions (D1-D5, D7, D9-D12 of the DO-68 design): the producer's relay refused by the broker and
 * retried (D1), a producer killed with its intent committed and unpublished (D5), audit-service killed while holding an unacknowledged
 * delivery (D3), audit-service down while intents are produced (D4), the same envelope redelivered (D2, in every named case), another
 * producer's identity refused (D7), a Company asserted on an unscoped action refused by Audit (D9), a failure at COMMIT leaving neither the
 * financial row nor its intent (D10), nothing dead-lettered (D11), and every required action actually produced in this run (D12).
 *
 * SPAWNED, BUILT processes: organization-service, auth-service, payment-service (simulation provider, its REAL `payment-service` broker
 * identity), ONE billing-service (its REAL `billing-service` identity) and audit-service, over real HTTP and a real RabbitMQ.
 * DEVELOPMENT AND SIMULATION ONLY; never production. No financial rule, production code or frozen contract is changed or bypassed.
 *
 * SEEDED BY SQL (test setup, not under test): as PR 1. LABELLED TEST-ONLY FIXTURES: provider notifications signed by the test through Payment's
 * real webhook pipeline (`signed`); D10's deferred trigger, created and dropped in THIS suite's disposable Billing database only. No financial
 * row is written by SQL.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DIR = {
  org: `${ROOT}apps/organization-service`, auth: `${ROOT}apps/auth-service`, billing: `${ROOT}apps/billing-service`,
  payment: `${ROOT}apps/payment-service`, audit: `${ROOT}apps/audit-service`,
} as const;
const PORT = { org: 13991, auth: 13992, billing: 13993, payment: 13994, audit: 13996 } as const;
const URL_ = Object.fromEntries(Object.entries(PORT).map(([k, p]) => [k, `http://127.0.0.1:${p}`])) as Record<keyof typeof PORT, string>;
const COMPANY = 'aaaaaaaa-0000-4000-8000-00000000c0de'; // the Company of TEST_PLATFORM (support/admission.ts)
const OTHER_COMPANY = randomUUID();
const BILLING_QUEUE = 'billing.payment-events';
const PASSWORD = 'do68 residual audit delivery password';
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
  'Core V2 DO-68 PR 2: the residual financial audit actions (write-off, loss adjustment, surplus, late success, capture mismatch) reach the real audit-service exactly once, producer-verified, unscoped, through broker, crash and Audit faults (real Organization, Auth, Payment, Billing, Audit; RabbitMQ with each producer\'s identity; simulation)',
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
      a: { id: randomUUID(), email: `oa-${randomUUID().slice(0, 8)}@do68res.e2e.test`, company: COMPANY, token: '', totp: '', lastStep: 0 },
      x: { id: randomUUID(), email: `ox-${randomUUID().slice(0, 8)}@do68res.e2e.test`, company: OTHER_COMPANY, token: '', totp: '', lastStep: 0 },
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
      AUTH_SERVICE_TOKEN: billingToAuthToken.token, FILE_SERVICE_URL: 'http://127.0.0.1:1', FILE_SERVICE_TOKEN: generateServiceToken().token,
    });

    beforeAll(async () => {
      for (const k of Object.keys(DIR) as Array<keyof typeof DIR>) dbs[k] = await createTestDatabase(env.TEST_DATABASE_ADMIN_URL, `e2e${k}do68res`);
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
      await q('auth', `INSERT INTO "user"(id, kind, email, "passwordHash", role) VALUES ($1, 'member', $2, $3, 'member')`, [payerId, `payer-${randomUUID().slice(0, 8)}@do68res.e2e.test`, hash]);

      // Billing: the Platform's commercial configuration and the Company's own personal product
      await q('billing', `INSERT INTO billing_platform ("platformId", "companyId", currency, "createdBy") VALUES ($1, $2, 'TND', $3)`, [TEST_PLATFORM, COMPANY, randomUUID()]);
      productId = (await one('billing', `INSERT INTO product (producer, "sellerType", "sellerId", code, name, status, "subscriptionTarget", "platformId")
        VALUES ('billing-owner', 'company', $1, 'do68res-plan', 'Personal plan', 'active', 'personal', $2) RETURNING id`, [COMPANY, TEST_PLATFORM]))!.id;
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
        SERVICE_TOKENS: `billing-service:${billingToPaymentToken.digest},simulation-harness:${harnessToken.digest}`,
        PAYMENT_SERVICE_POLICY: JSON.stringify({ callers: {
          'billing-service': { operations: ['payment.create', 'payment.read', 'payment.cancel', 'payment.create.assisted_settlement', 'payment.create.recovery_settlement',
            'payment.refund.create', 'payment.reconciliation.read'], allowedPlatforms: [TEST_PLATFORM] },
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
        const m: Member = { id: randomUUID(), email: `${randomUUID().slice(0, 8)}@do68res.e2e.test`, token: '' };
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
      const r = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/payments/${paymentId}/attempts/${attemptId}/outcomes`, { commandId: `do68res-${randomUUID()}`, ...o });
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
      const ref = `do68res-${randomUUID()}`;
      for (const event of ['opened', 'lost']) {
        const r = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/payments/${paymentId}/disputes`, { commandId: `do68res-${randomUUID()}`, disputeRef: ref, event });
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
      const r = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/refunds/${attemptId}/outcomes`, { commandId: `do68res-${randomUUID()}`, outcome: o,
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

    // ───────────────────────────────────────────────────────────── N6: the Owner's write-off (D10, D3) and the later recovery's loss adjustment
    let n6: { o: Awaited<ReturnType<typeof organization>>; ob: Record<string, any>; failedA: { paymentRequestId: string; paymentId: string; attemptId: string } } | undefined;
    it('N6 recovery_obligation.written_off (D10: a failure at COMMIT leaves neither the loss nor its intent; D3: audit-service killed mid-insert, redelivered, stored once) and financial_loss.adjusted: each stored once, producer-verified, version 1, NO scope (D-FL-3, F7 gated)', async () => {
      const { o, ob } = await openedObligation();
      const amount = Number((await call(URL_.billing, 'GET', owners.a.token, `/billing/admin/recovery-obligations/${ob.id}`, undefined, null)).json.outstanding);
      expect(amount).toBe(BASE);
      const lossIntents = () => n('billing', `SELECT count(*) AS n FROM outbox WHERE name IN ('audit.recovery_obligation.written_off', 'audit.financial_loss.recorded')
        AND (payload->'resource'->>'id' = $1 OR payload->'changes'->>'evidence_id' = $1)`, [ob.id]);
      // D10 (LABELLED TEST-ONLY FIXTURE, this disposable database only): a deferred trigger refuses the loss at COMMIT
      // the trigger counts its firing in a SEQUENCE (nextval survives the rollback), so the failure is proven to be THIS one, at COMMIT
      await q('billing', `CREATE SEQUENCE do68_d10_fired`);
      await q('billing', `CREATE FUNCTION do68_d10_refuse() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
        IF NEW."obligationId" = '${ob.id}'::uuid THEN PERFORM nextval('do68_d10_fired'); RAISE EXCEPTION 'DO-68 D10: injected failure at COMMIT'; END IF; RETURN NULL; END$$`);
      try {
        await q('billing', `CREATE CONSTRAINT TRIGGER do68_d10 AFTER INSERT ON financial_loss DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION do68_d10_refuse()`);
        const r1 = await receipt(owners.a, 'billing.recovery.write_off', writeOffBinding(ob, o.org, amount));
        const failed = await writeOff(ob.id, r1.secret);
        expect(failed.status, JSON.stringify(failed.json)).toBeGreaterThanOrEqual(500);
        expect(await one('billing', `SELECT last_value::int AS n, is_called FROM do68_d10_fired`), 'D10: the deferred trigger fired at COMMIT, once').toEqual({ n: 1, is_called: true });
        expect(await n('billing', `SELECT count(*) AS n FROM financial_loss WHERE "obligationId" = $1`, [ob.id]), 'D10: no loss').toBe(0);
        expect(await lossIntents(), 'D10: no intent').toBe(0);
      } finally {
        await q('billing', `DROP TRIGGER IF EXISTS do68_d10 ON financial_loss`);
        await q('billing', `DROP FUNCTION IF EXISTS do68_d10_refuse()`);
        await q('billing', `DROP SEQUENCE IF EXISTS do68_d10_fired`);
      }
      // D3: audit-service blocked INSIDE the write-off's own insert, then KILLED (no ack); the broker redelivers to the restarted process
      await everythingStored();
      // event-specific: a test-only BEFORE INSERT trigger makes THIS obligation's write-off record, and nothing else, wait on an advisory
      // lock the test holds; every other audit insert proceeds. The backend waiting on that key is audit-service inside the write-off's insert
      const D3_KEY = 680_003;
      const waiters = async () => (await q('audit', `SELECT l.pid FROM pg_locks l WHERE l.locktype = 'advisory' AND l.objid = $1 AND NOT l.granted`, [D3_KEY])).map((r) => r.pid as number);
      const lock = await pools.audit!.connect();
      try {
        await lock.query('SELECT pg_advisory_lock($1)', [D3_KEY]);
        await q('audit', `CREATE FUNCTION do68_d3_hold() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
          IF NEW.action = 'recovery_obligation.written_off' AND NEW."resourceId"::text = '${ob.id}' THEN PERFORM pg_advisory_xact_lock(${D3_KEY}); END IF; RETURN NEW; END$$`);
        await q('audit', `CREATE TRIGGER do68_d3 BEFORE INSERT ON audit_record FOR EACH ROW EXECUTE FUNCTION do68_d3_hold()`);
        const r2 = await receipt(owners.a, 'billing.recovery.write_off', writeOffBinding(ob, o.org, amount));
        const w = await writeOff(ob.id, r2.secret);
        expect(w.status, `${JSON.stringify(w.json)}\n${tails()}`).toBe(201);
        expect((await one('auth', `SELECT status, "consumedBy" FROM authorization_receipt WHERE id = $1`, [r2.receiptId]))).toEqual({ status: 'consumed', consumedBy: 'billing-service' });
        await waitFor(async () => (await intentOf('billing', 'recovery_obligation.written_off', ob.id))[0]?.publishedAt != null, 60_000, `the write-off intent published\n${tails()}`);
        await waitFor(async () => (await waiters()).length === 1, 30_000, `audit-service blocked inside THIS write-off's insert\n${tails()}`);
        const [blocked] = await waiters();
        await restartAudit('kill');
        // a crash takes the process's database sessions with it: the write-off's blocked insert is ended (its transaction rolls back) BEFORE
        // the lock is released, so nothing the killed process started can commit afterwards
        await q('audit', `SELECT pg_terminate_backend($1)`, [blocked]);
        await waitFor(async () => (await waiters()).length === 0, 30_000, 'the killed session gone');
      } finally {
        // the advisory lock goes FIRST (also after a failure midway): an insert still waiting in the trigger then completes and releases its
        // table lock, so dropping the trigger can never wait on a transaction that waits on us
        await lock.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
        lock.release();
        await q('audit', `DROP TRIGGER IF EXISTS do68_d3 ON audit_record`).catch(() => undefined);
        await q('audit', `DROP FUNCTION IF EXISTS do68_d3_hold()`).catch(() => undefined);
      }
      expect(await stored('recovery_obligation.written_off', ob.id), 'nothing stored by the killed process').toEqual([]);
      await startAuditAgain();
      const wo = await deliveredOnce('billing', 'recovery_obligation.written_off', ob.id, 1);
      // persisted by the RESTARTED process: the broker redelivered the killed process's unacknowledged delivery (event-specific)
      expect(svc.audit!.watched().some((l) => l.includes(`audit_event_persisted eventId=${wo.eventId} `)), 'D3: stored by the restarted audit-service').toBe(true);
      expect(wo).toMatchObject({ resourceType: 'recovery_obligation', actorType: 'user', actorId: owners.a.id, userKind: 'owner', organizationId: o.org });
      unscoped(wo); // D-FL-3: no Company, although Auth consumed the Owner's receipt (F7 gated)
      expect(await timeline(owners.a, 'recovery_obligation.written_off', ob.id), 'not on any Company timeline').toEqual([]);
      // the later recovery: A fails (the frozen one-channel rule), B succeeds; the recognized loss is reduced append-only, once
      // A reaches `failed` at Payment's attempt limit (PAYMENT_MAX_ATTEMPTS, default 3; the simulator has no payment-fatal code), as s-int does
      const a = await settlement(o, ob.id);
      await outcome(a.paymentId, a.attemptId, { outcome: 'failed', failureCode: 'declined' });
      for (let i = 2; i <= 3; i++) {
        a.attemptId = (await attemptOf(a.paymentId, o.admin.token)).id;
        await outcome(a.paymentId, a.attemptId, { outcome: 'failed', failureCode: 'declined' });
      }
      await waitFor(async () => (await prStatus(a.paymentRequestId))?.status === 'failed', 45_000, `channel A failed\n${tails()}`);
      const b = await settlement(o, ob.id);
      await outcome(b.paymentId, b.attemptId, { outcome: 'succeeded' });
      await waitFor(async () => (await obligationOf(ob.disputeId))?.status === 'recovered', 60_000, `the obligation recovered\n${tails()}`);
      const loss = (await one('billing', `SELECT id::text AS id FROM financial_loss WHERE "obligationId" = $1`, [ob.id]))!;
      expect((await q('billing', `SELECT reason, amount::int AS amount FROM financial_loss_adjustment WHERE "lossId" = $1`, [loss.id]))).toEqual([{ reason: 'recovered_after_write_off', amount: -BASE }]);
      const adj = await deliveredOnce('billing', 'financial_loss.adjusted', loss.id, 1);
      expect(adj).toMatchObject({ resourceType: 'financial_loss', organizationId: o.org });
      unscoped(adj);
      n6 = { o, ob, failedA: a };
    }, 900_000);

    // ───────────────────────────────────────────────────────────── N8 (late success) and N7 (surplus) with D4: audit-service DOWN while produced
    let surplusId = '';
    it('N8 payment_late_success.recorded and N7 recovery_surplus.recorded (D4: audit-service down; the intents wait in its queue and are stored once after its restart), then N7 recovery_surplus.resolved through the refund machinery: each stored once, producer-verified, version 1, no scope', async () => {
      expect(n6, 'N6 ran').toBeDefined();
      const { o, ob, failedA } = n6!;
      await everythingStored();
      await restartAudit('stop'); // D4
      let late: { id: string } | undefined;
      try {
        // the broker's own view: no consumer on audit-service's queue (its statistics are sampled: waited for, never assumed)
        await waitFor(async () => (await mgmt(`/queues/${vhost()}/${AUDIT_QUEUE}`)).json?.consumers === 0, 30_000, 'audit-service gone from its queue');
        const txn = `sim_do68res_${randomUUID()}`;
        // Payment later verifies A's success after A's finality (signed by the simulator): never a payment.succeeded; counted once, as surplus
        expect(await signed({ eventId: `do68res_${randomUUID()}`, type: 'payment.succeeded', reference: failedA.attemptId, providerTransactionId: txn, amount: BASE, currency: 'TND' })).toBeLessThan(500);
        await waitFor(async () => !!(await one('billing', `SELECT id FROM recovery_surplus WHERE "obligationId" = $1`, [ob.id])), 60_000, `the surplus\n${tails()}`);
        late = (await one('payment', `SELECT id::text AS id FROM payment_late_success WHERE "attemptId" = $1`, [failedA.attemptId]))! as { id: string };
        surplusId = (await one('billing', `SELECT id::text AS id FROM recovery_surplus WHERE "obligationId" = $1`, [ob.id]))!.id;
        expect(await one('billing', `SELECT "principalAmount"::int AS p, "surplusAmount"::int AS s FROM recovery_payment WHERE "paymentRequestId" = $1`, [failedA.paymentRequestId])).toEqual({ p: 0, s: BASE });
        expect((await prStatus(failedA.paymentRequestId))?.status, 'the request stays failed').toBe('failed');
        for (const [db, action, id] of [['payment', 'payment_late_success.recorded', late.id], ['billing', 'recovery_surplus.recorded', surplusId]] as const) {
          await waitFor(async () => (await intentOf(db, action, id))[0]?.publishedAt != null, 60_000, `${action} published while Audit is down\n${tails()}`);
        }
        await waitFor(async () => { const qq = (await mgmt(`/queues/${vhost()}/${AUDIT_QUEUE}`)).json; return qq?.consumers === 0 && qq?.messages >= 2; }, 30_000,
          'both held in audit-service\'s durable queue, with no consumer');
        expect([...(await stored('payment_late_success.recorded', late.id)), ...(await stored('recovery_surplus.recorded', surplusId))]).toEqual([]);
      } finally {
        if (!svc.audit) await startAuditAgain(); // never leave the suite without its audit-service
      }
      late = late!;
      const l = await deliveredOnce('payment', 'payment_late_success.recorded', late.id, 1);
      expect(l).toMatchObject({ resourceType: 'payment_late_success', actorType: 'system', actorId: 'payment_webhook', organizationId: o.org });
      unscoped(l);
      const s = await deliveredOnce('billing', 'recovery_surplus.recorded', surplusId, 1);
      expect(s).toMatchObject({ resourceType: 'recovery_surplus', organizationId: o.org });
      unscoped(s);
      // Path A: the Owner refunds the entirely-surplus payment (its capture fact named); the completed refund resolves the surplus once
      const open = await call(URL_.billing, 'POST', owners.a.token, '/billing/admin/refund-cases', { paymentId: failedA.paymentId, reason: 'recovery_surplus' });
      expect(open.status, `${JSON.stringify(open.json)}\n${tails()}`).toBe(201);
      const c = (await one('billing', `SELECT "captureFactId"::text AS "captureFactId", amount::int AS amount FROM refund_case WHERE id = $1`, [open.json.id]))!;
      expect(c.amount).toBe(BASE);
      const rr = await receipt(owners.a, 'refund.authorize', { operation: 'refund', audience: 'payment-service', companyId: COMPANY, refundCaseId: open.json.id, paymentId: failedA.paymentId,
        amount: BASE, currency: 'TND', reason: 'recovery_surplus', legalOverride: false, ...(c.captureFactId ? { captureFactId: c.captureFactId } : {}) });
      const relay = await call(URL_.billing, 'POST', owners.a.token, `/billing/admin/refund-cases/${open.json.id}/authorizations`, { receiptSecret: rr.secret });
      expect(relay.status, `${JSON.stringify(relay.json)}\n${tails()}`).toBe(201);
      const attemptId = (await one('billing', `SELECT id FROM refund_authorization_relay WHERE "refundCaseId" = $1`, [open.json.id]))!.id as string;
      await waitFor(async () => (await one('payment', `SELECT status FROM refund_attempt WHERE id = $1`, [attemptId]))?.status === 'submitted', 30_000, `Payment to dispatch the refund\n${tails()}`);
      await refundOutcome(attemptId, 'succeeded');
      await completedCase(open.json.id);
      await waitFor(async () => (await n('billing', `SELECT count(*) AS n FROM recovery_surplus_refund WHERE "surplusId" = $1`, [surplusId])) === 1, 60_000, `the surplus resolved\n${tails()}`);
      const res = await deliveredOnce('billing', 'recovery_surplus.resolved', surplusId, 1);
      expect(res).toMatchObject({ resourceType: 'recovery_surplus', actorType: 'system', actorId: 'refund_effect_worker', organizationId: o.org });
      unscoped(res);
    }, 900_000);

    // ───────────────────────────────────────────────────────────── N8 capture mismatch with D1 (broker refusal, retry) and D5 (producer crash)
    it('N8 payment_capture_mismatch.recorded (D1: Payment\'s relay REFUSED by the broker, its grant withdrawn on this test broker; D5: Payment KILLED with the intent committed and unpublished; the restarted relay publishes it): stored once, producer-verified, version 1, no scope', async () => {
      const p = await directPurchase({ pending: true });
      const path = `/topic-permissions/${vhost()}/payment-service`;
      const [grant] = (await mgmt(path)).json as Array<{ exchange: string; write: string; read: string }>;
      expect(grant!.write).toContain('audit\\.payment_capture_mismatch\\.recorded');
      const txn = `sim_do68res_${randomUUID()}`;
      let factId = '';
      try {
        expect((await mgmt(path, 'PUT', { exchange: grant!.exchange, write: '^$', read: grant!.read })).status).toBeLessThan(300);
        // RabbitMQ caches a channel's topic decisions: close Payment's connections, so it reconnects under the withdrawn grant
        const conns = ((await mgmt('/connections')).json as Array<{ name: string; user: string }>).filter((c) => c.user === 'payment-service');
        expect(conns.length).toBeGreaterThan(0);
        for (const c of conns) expect((await mgmt(`/connections/${encodeURIComponent(c.name)}`, 'DELETE')).status).toBeLessThan(300);
        // Payment reconnects under the withdrawn grant BEFORE the capture is reported: the publish then fails on a LIVE connection
        const gone = new Set(conns.map((c) => c.name));
        const live = async () => ((await mgmt('/connections')).json as Array<{ name: string; user: string }>).filter((c) => c.user === 'payment-service' && !gone.has(c.name)).map((c) => c.name);
        // Payment holds no consumer: its publisher reconnects only when it next publishes. Make that publish happen HERE, deterministically,
        // instead of waiting for unrelated outbox activity: once the broker has closed the old connections, a second payment is created and
        // Payment's relay publishes its own payment.created, reconnecting under the withdrawn grant, where the broker refuses it
        await waitFor(async () => ((await mgmt('/connections')).json as Array<{ name: string }>).every((c) => !gone.has(c.name)), 30_000, `the old connections closed\n${tails()}`);
        const trigger = await directPurchase({ pending: true });
        await waitFor(async () => {
          const [r] = await q<{ attempts: number; publishedAt: Date | null }>('payment', `SELECT attempts, "publishedAt" FROM outbox WHERE name = 'payment.created' AND payload->>'paymentId' = $1`,
            [trigger.paymentId]);
          return !!r && r.attempts >= 1 && r.publishedAt === null;
        }, 60_000, `Payment's own payment.created refused under the withdrawn grant\n${tails()}`);
        await waitFor(async () => (await live()).length > 0, 60_000, `Payment reconnected\n${tails()}`);
        const reconnected = await live();
        expect(await signed({ eventId: `do68res_${randomUUID()}`, type: 'payment.succeeded', reference: p.attemptId, providerTransactionId: txn, amount: BASE - 30, currency: 'TND' })).toBeLessThan(500);
        await waitFor(async () => !!(await one('payment', `SELECT id FROM provider_transaction_fact WHERE "providerTxnId" = $1`, [txn])), 30_000, `the capture fact\n${tails()}`);
        factId = (await one('payment', `SELECT id::text AS id FROM provider_transaction_fact WHERE "providerTxnId" = $1`, [txn]))!.id;
        // D1: refused at least once; the row carries the failed attempt and is still unpublished
        await waitFor(async () => { const [r] = await intentOf('payment', 'payment_capture_mismatch.recorded', factId); return !!r && r.attempts >= 1 && r.publishedAt === null; }, 60_000,
          `the relay's publish refused\n${tails()}`);
        // event-specific: THIS intent failed again and again while Payment's connection stayed up (the same broker connection throughout), so its
        // failures are the broker's refusals of the publish (a 403 closes the channel, never the connection), not a lost connection
        await waitFor(async () => ((await intentOf('payment', 'payment_capture_mismatch.recorded', factId))[0]?.attempts ?? 0) >= 2, 60_000, `refused twice\n${tails()}`);
        expect((await live()).filter((c) => reconnected.includes(c)), 'the same connection stayed up across the refusals').toEqual(reconnected);
        expect((await intentOf('payment', 'payment_capture_mismatch.recorded', factId))[0]!.publishedAt).toBeNull();
        // D5: the producer dies with the intent committed and unpublished
        await svc.payment!.kill();
      } finally {
        expect((await mgmt(path, 'PUT', grant)).status).toBeLessThan(300);
      }
      expect(await stored('payment_capture_mismatch.recorded', factId)).toEqual([]);
      svc.payment = spawnService('payment', DIR.payment, paymentEnv);
      await waitForHealth(`${URL_.payment}/health`, 45_000);
      const m = await deliveredOnce('payment', 'payment_capture_mismatch.recorded', factId, 1);
      expect(m).toMatchObject({ resourceType: 'provider_transaction_fact', actorType: 'system', actorId: 'payment_webhook' });
      unscoped(m);
    }, 600_000);

    // ───────────────────────────────────────────────────────────── D7: another producer's identity; D9: a Company on an unscoped action
    it('D7: Billing\'s real identity is REFUSED a Payment audit action by the broker; D9: a Company asserted on an unscoped action, even by its real producer, is REFUSED by audit-service (version 2: invalid_scope; version 1: unknown_field), stored nowhere, dead-lettered', async () => {
      expect(n6, 'N6 ran').toBeDefined();
      expect(await billingIdentity!.tryPublish('audit.payment_late_success.recorded'), 'D7').toBe('refused');
      const [row] = await q<{ id: string; name: string; payload: Record<string, unknown>; correlationId: string | null; eventVersion: number; occurredAt: Date; attempts: number }>('billing',
        `SELECT id::text AS id, name, payload, "correlationId", "eventVersion", "occurredAt", attempts FROM outbox WHERE name = 'audit.recovery_obligation.written_off' AND payload->'resource'->>'id' = $1`, [n6!.ob.id]);
      const v2 = randomUUID();
      const v1 = randomUUID();
      refusedIds.set(v2, 'invalid_scope');
      refusedIds.set(v1, 'unknown_field');
      const bus = new RabbitMqEventBus({ url: billingIdentity!.url(env.TEST_RABBITMQ_URL) }); // Billing's REAL identity: verified, and still refused
      try {
        await bus.publish(outboxEnvelope({ ...row!, id: v2, eventVersion: 2, payload: { ...row!.payload, companyId: COMPANY } }, 'billing-service'));
        await bus.publish(outboxEnvelope({ ...row!, id: v1, payload: { ...row!.payload, companyId: COMPANY } }, 'billing-service'));
      } finally {
        await bus.close();
      }
      for (const [id, reason] of refusedIds) {
        await waitFor(async () => auditWatched().some((l) => l.includes(`audit_event_refused reason=${reason} eventId=${id}`)), 60_000, `audit-service to refuse ${id} as ${reason}\n${tails()}`);
      }
      expect(await q('audit', `SELECT 1 FROM audit_record WHERE "eventId"::text = ANY($1::text[])`, [[...refusedIds.keys()]]), 'stored nowhere').toEqual([]);
      expect(await stored('recovery_obligation.written_off', n6!.ob.id), 'still exactly the genuine one').toHaveLength(1);
    }, 180_000);

    // ───────────────────────────────────────────────────────────── D11, D12: every required action produced; nothing a producer committed dead-lettered
    it('every claimed action was PRODUCED by its service in this run and stored exactly once by the live audit-service; nothing a producer committed was dead-lettered; only D9\'s refusals are', async () => {
      const required = ['recovery_obligation.written_off', 'financial_loss.adjusted', 'recovery_surplus.recorded', 'recovery_surplus.resolved',
        'payment_late_success.recorded', 'payment_capture_mismatch.recorded'];
      expect([...claimed.keys()].sort(), 'a required action this run did not produce').toEqual(expect.arrayContaining(required));
      await auditIdle(); // no delivery or retry still pending before persistence and dead letters are judged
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
      await recordDeliveryEvidence(pools.audit!, 'generic', all.map((r) => ({ source: r.source, eventId: r.id, action: r.name.slice('audit.'.length) }))); // DO-68 S4
      await auditIdle();
      const ch = await amqpConn.createChannel();
      const held: import('amqplib').GetMessage[] = [];
      try {
        for (let m = await ch.get('audit-service.audit.dead', { noAck: false }); m; m = await ch.get('audit-service.audit.dead', { noAck: false })) held.push(m);
      } finally {
        for (const m of held) ch.nack(m, false, true);
        await ch.close().catch(() => undefined);
      }
      const deadIds = held.map((m) => String(m.properties.messageId ?? ''));
      const ids = new Set(all.map((r) => r.id));
      expect(deadIds.filter((id) => ids.has(id)), 'a dead-lettered intent').toEqual([]);
      expect(deadIds.filter((id) => refusedIds.has(id)).sort(), 'D9: both refusals dead-lettered').toEqual([...refusedIds.keys()].sort());
    }, 300_000);
  },
);

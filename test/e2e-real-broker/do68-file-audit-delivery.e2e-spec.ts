import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
 * Core V2 DO-68 S1, the File lane (the Owner's decisions of 2026-12-07 on main 0022417): cross-process delivery of the six FILE-DEPENDENT
 * financial audit actions to a REAL audit-service, each NAMED and checked as stored (the DO-68 contract of PR 1 and PR 2):
 *   `fraud_hold.placed`, `.released`, `.expired` (Billing; version 2, the Owner's Company as the verified producer's trusted scope);
 *   `payment_dispute.evidence_added`, `.decided` (Payment; version 1, no scope);
 *   `recovery_surplus.recipient_confirmed` (Billing; version 1, no scope; SIMULATION ONLY: the route is refused in production).
 * The evidence is REAL: a PDF uploaded to a spawned file-service (the filesystem development adapter, refused in production by its own
 * configuration) and an evidence grant File issues for the purpose's fixed grantee; Billing and Payment verify each grant with File under
 * their OWN service tokens. Refusal semantics are asserted with nothing produced: a grant of another purpose, case or Company, File down,
 * another Company's Owner, confirmation before the evidence and by a non-administrator. Every named case re-sends the producer's envelope
 * (duplicate handling) and the last case checks the whole run (D11 nothing dead-lettered, D12 every required action produced).
 *
 * SPAWNED, BUILT processes: organization-service, auth-service, payment-service (simulation provider, its REAL `payment-service` broker
 * identity), ONE billing-service (its REAL `billing-service` identity), audit-service and file-service, over real HTTP and a real RabbitMQ.
 * DEVELOPMENT AND SIMULATION ONLY; never production. No financial rule, production code, storage configuration or frozen contract changes.
 *
 * SEEDED BY SQL (test setup, not under test): as PR 1. LABELLED TEST-ONLY FIXTURES: provider notifications signed by the test through
 * Payment's real webhook pipeline (`signed`); the Owner-approved `backdateHolds` (a hold's 14-day deadline moved into the past in THIS
 * suite's disposable Billing database, the same fixture as Billing's own refund-cases suite). No financial row is written by SQL.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DIR = {
  org: `${ROOT}apps/organization-service`, auth: `${ROOT}apps/auth-service`, billing: `${ROOT}apps/billing-service`,
  payment: `${ROOT}apps/payment-service`, audit: `${ROOT}apps/audit-service`, file: `${ROOT}apps/file-service`,
} as const;
const PORT = { org: 14011, auth: 14012, billing: 14013, payment: 14014, audit: 14016, file: 14017 } as const;
const URL_ = Object.fromEntries(Object.entries(PORT).map(([k, p]) => [k, `http://127.0.0.1:${p}`])) as Record<keyof typeof PORT, string>;
const COMPANY = 'aaaaaaaa-0000-4000-8000-00000000c0de'; // the Company of TEST_PLATFORM (support/admission.ts)
const OTHER_COMPANY = randomUUID();
const BILLING_QUEUE = 'billing.payment-events';
const PASSWORD = 'do68 file audit delivery password';
/** The smallest PDF File's type detector accepts. */
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(500, 0x20), Buffer.from('\n%%EOF\n')]);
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
  'Core V2 DO-68 S1: the File-dependent audit actions (fraud holds, dispute evidence and decision, surplus confirmation) reach the real audit-service exactly once, producer-verified, with real File evidence grants (real Organization, Auth, Payment, Billing, Audit and File, real RabbitMQ)',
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
    const uploaderToken = generateServiceToken(); // the File caller that owns the evidence files and grants them
    const billingToFileToken = generateServiceToken();
    const paymentToFileToken = generateServiceToken();
    const fileRoot = mkdtempSync(join(tmpdir(), 'do68file-'));
    const owners: Record<'a' | 'x', Owner> = {
      a: { id: randomUUID(), email: `oa-${randomUUID().slice(0, 8)}@do68file.e2e.test`, company: COMPANY, token: '', totp: '', lastStep: 0 },
      x: { id: randomUUID(), email: `ox-${randomUUID().slice(0, 8)}@do68file.e2e.test`, company: OTHER_COMPANY, token: '', totp: '', lastStep: 0 },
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
    let auditEnv: NodeJS.ProcessEnv = {};
    let paymentEnv: NodeJS.ProcessEnv = {};
    /** audit-service, its duplicate and refusal outcomes kept whole (complete lines, never the lossy diagnostic tail); kept for the run. */
    const startAudit = () => { svc.audit = spawnService('audit', DIR.audit, auditEnv, { watch: /audit_event_duplicate eventId=|audit_event_refused reason=|audit_event_persisted eventId=/ }); };
    /** Every complete matching line any audit-service process of this suite logged (a restart starts a new process, its lines are added). */
    const auditLines: string[] = [];
    const auditWatched = () => [...auditLines, ...(svc.audit?.watched() ?? [])];
    /** The REAL file-service: the filesystem development adapter (refused in production), three callers, deny by default. */
    const fileEnv = (): NodeJS.ProcessEnv => ({
      NODE_ENV: 'test', PORT: String(PORT.file), DATABASE_URL: dbs.file!.url, RABBITMQ_URL: env.TEST_RABBITMQ_URL,
      SERVICE_TOKENS: `evidence-owner:${uploaderToken.digest},billing-service:${billingToFileToken.digest},payment-service:${paymentToFileToken.digest}`,
      FILE_SERVICE_POLICY: JSON.stringify({ callers: {
        'evidence-owner': { operations: ['upload', 'grant'], organizations: 'none', mediaTypes: ['application/pdf'], maxBytes: 1_048_576,
          grantPurposes: ['fraud_evidence', 'dispute_evidence', 'surplus_evidence'] },
        'billing-service': { operations: ['read_granted'], organizations: 'none', readPurposes: ['fraud_evidence', 'surplus_evidence'] },
        'payment-service': { operations: ['read_granted'], organizations: 'none', readPurposes: ['dispute_evidence'] },
      } }),
      FILE_STORAGE_PROVIDER: 'filesystem', FILE_STORAGE_ROOT: fileRoot, FILE_PUBLIC_BASE_URL: 'http://files.e2e.invalid',
      FILE_REQUEST_HASH_KEY: randomBytes(32).toString('base64'), FILE_RATE_LIMIT_KEY: randomBytes(32).toString('base64'),
    });
    let fileEnvFixed: NodeJS.ProcessEnv = {};
    const startFile = () => { svc.file = spawnService('file', DIR.file, fileEnvFixed); };
    const billingEnv = () => ({
      NODE_ENV: 'test', PORT: String(PORT.billing), DATABASE_URL: dbs.billing!.url, AUTH_SERVICE_URL: URL_.auth,
      RABBITMQ_URL: billingIdentity!.url(env.TEST_RABBITMQ_URL), // Billing's REAL broker identity: Audit verifies the producer from it
      BILLING_SUPPORTED_CURRENCIES: 'TND', SERVICE_TOKENS: `test-producer:${producerToken.digest}`, ...billingPolicy('test-producer'),
      ORGANIZATION_SERVICE_URL: URL_.org, ORGANIZATION_REFERENCE_TOKEN: billingRef.token, // the REAL Organization Service
      PAYMENT_SERVICE_URL: URL_.payment, PAYMENT_SERVICE_TOKEN: billingToPaymentToken.token,
      BILLING_DISPATCH_INTERVAL_MS: '300', BILLING_RECONCILE_INTERVAL_MS: '3600000', BILLING_ASSISTANCE_SWEEP_INTERVAL_MS: '1000',
      AUTH_SERVICE_TOKEN: billingToAuthToken.token, FILE_SERVICE_URL: URL_.file, FILE_SERVICE_TOKEN: billingToFileToken.token, // the REAL file-service
    });

    beforeAll(async () => {
      for (const k of Object.keys(DIR) as Array<keyof typeof DIR>) dbs[k] = await createTestDatabase(env.TEST_DATABASE_ADMIN_URL, `e2e${k}do68file`);
      await runMigrations(dbs.org!.url, [kitMigrationsDir, `${DIR.org}/db/migrations/`]);
      await runMigrations(dbs.auth!.url, [`${DIR.auth}/db/migrations/`], { fileTransaction: 'strip', strictHistory: true, adoptLegacyChecksums: true });
      await runMigrations(dbs.billing!.url, [kitMigrationsDir, `${DIR.billing}/db/migrations/`]);
      await runMigrations(dbs.payment!.url, [kitMigrationsDir, `${DIR.payment}/db/migrations/`]);
      await runMigrations(dbs.audit!.url, [kitMigrationsDir, `${DIR.audit}/db/migrations/`]);
      await runMigrations(dbs.file!.url, [kitMigrationsDir, `${DIR.file}/db/migrations/`]);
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
      await q('auth', `INSERT INTO "user"(id, kind, email, "passwordHash", role) VALUES ($1, 'member', $2, $3, 'member')`, [payerId, `payer-${randomUUID().slice(0, 8)}@do68file.e2e.test`, hash]);

      // Billing: the Platform's commercial configuration and the Company's own personal product
      await q('billing', `INSERT INTO billing_platform ("platformId", "companyId", currency, "createdBy") VALUES ($1, $2, 'TND', $3)`, [TEST_PLATFORM, COMPANY, randomUUID()]);
      productId = (await one('billing', `INSERT INTO product (producer, "sellerType", "sellerId", code, name, status, "subscriptionTarget", "platformId")
        VALUES ('billing-owner', 'company', $1, 'do68file-plan', 'Personal plan', 'active', 'personal', $2) RETURNING id`, [COMPANY, TEST_PLATFORM]))!.id;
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
        FILE_SERVICE_URL: URL_.file, FILE_SERVICE_TOKEN: paymentToFileToken.token, // the REAL file-service (dispute evidence)
      };
      fileEnvFixed = fileEnv();
      startFile();
      svc.payment = spawnService('payment', DIR.payment, paymentEnv);
      try {
        await Promise.all((['audit', 'org', 'auth', 'payment', 'file'] as const).map((k) => waitForHealth(`${URL_[k]}/health`, 45_000)));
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
      for (const k of ['billing', 'payment', 'file', 'auth', 'org', 'audit'] as const) await svc[k]?.stop();
      await paymentIdentity?.remove();
      await billingIdentity?.remove();
      if (amqpConn) {
        await purgeQueue(BILLING_QUEUE);
        await purgeQueue(`${BILLING_QUEUE}.dead`);
        await amqpConn.close().catch(() => undefined);
      }
      for (const k of Object.keys(DIR) as Array<keyof typeof DIR>) await pools[k]?.end();
      for (const k of Object.keys(DIR) as Array<keyof typeof DIR>) await dbs[k]?.drop();
      rmSync(fileRoot, { recursive: true, force: true }); // this suite's own temporary storage root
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
        const m: Member = { id: randomUUID(), email: `${randomUUID().slice(0, 8)}@do68file.e2e.test`, token: '' };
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
      const r = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/payments/${paymentId}/attempts/${attemptId}/outcomes`, { commandId: `do68file-${randomUUID()}`, ...o });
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
      const ref = `do68file-${randomUUID()}`;
      for (const event of ['opened', 'lost']) {
        const r = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/payments/${paymentId}/disputes`, { commandId: `do68file-${randomUUID()}`, disputeRef: ref, event });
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
      const r = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/refunds/${attemptId}/outcomes`, { commandId: `do68file-${randomUUID()}`, outcome: o,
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

    // ───────────────────────────────────────────────────────────── File: real uploads and evidence grants (the grantor is a File caller)
    /** A PDF uploaded to the REAL file-service by the evidence-owning caller, attached; its id. */
    async function uploaded(): Promise<string> {
      const r = await fetch(`${URL_.file}/file/files`, {
        method: 'POST', body: PDF,
        headers: { authorization: `Bearer ${uploaderToken.token}`, 'idempotency-key': randomUUID(), 'x-attach': 'true', 'content-type': 'application/pdf', 'x-file-name': 'evidence.pdf' },
      });
      const body = (await r.json().catch(() => null)) as Record<string, any> | null;
      expect(r.status, `${JSON.stringify(body)}\n${svc.file?.tail()}`).toBe(201);
      return body!.id as string;
    }
    /** File's evidence grant of `fileId` for `purpose` and case `caseRef` (the grantee is fixed by the purpose; never chosen here). */
    async function granted(fileId: string, purpose: 'fraud_evidence' | 'dispute_evidence' | 'surplus_evidence', caseRef: string, extra: Record<string, unknown> = {}) {
      const r = await call(URL_.file, 'POST', uploaderToken.token, `/file/files/${fileId}/evidence-grants`, { purpose, caseRef, ...extra });
      expect(r.status, `${JSON.stringify(r.json)}\n${svc.file?.tail()}`).toBe(201);
      expect(r.json).toMatchObject({ fileId, purpose, caseRef, status: 'active' });
      return { grantId: r.json.grantId as string, fileId };
    }
    /** Nothing at all was produced for (action, resource) by `producer`: no outbox intent, nothing stored. */
    /** After a replay has settled: still exactly ONE intent and ONE stored record for this action and resource (a replay never emits a fresh event). */
    async function onlyOne(producer: 'billing' | 'payment', action: string, resourceId: string) {
      await auditIdle();
      expect((await intentOf(producer, action, resourceId)).length, `${action}: one intent for ${resourceId} after the replay`).toBe(1);
      expect((await stored(action, resourceId)).length, `${action}: one stored record for ${resourceId} after the replay`).toBe(1);
    }
    async function nothingFor(producer: 'billing' | 'payment', action: string, resourceId: string) {
      expect(await intentOf(producer, action, resourceId), `${action}: no intent for ${resourceId}`).toEqual([]);
      expect(await stored(action, resourceId), `${action}: nothing stored for ${resourceId}`).toEqual([]);
    }
    const holdIntents = async (holdId: string) => n('billing', `SELECT count(*) AS n FROM outbox WHERE name LIKE 'audit.fraud_hold.%' AND payload->'resource'->>'id' = $1`, [holdId]);
    const placeBinding = (holdId: string, reason = 'account_takeover') => ({ operation: 'fraud_hold_place', audience: 'billing-service', companyId: COMPANY, holdId,
      beneficiaryUserId: payerId, productId, reason });
    const place = (o: Owner, holdId: string, evidence: Array<{ grantId: string; fileId: string }>, secret: string) => call(URL_.billing, 'POST', o.token, '/billing/admin/fraud-holds',
      { holdId, beneficiaryUserId: payerId, productId, reason: 'account_takeover', evidence, receiptSecret: secret });
    /**
     * LABELLED TEST-ONLY FIXTURE (the Owner's S1 decision of 2026-12-07; the same fixture as apps/billing-service/test/refund-cases.e2e-spec.ts
     * `backdateHolds`): a hold's placement, and so its fixed 14-day deadline, moved into the past as the superuser of THIS suite's disposable
     * Billing database, its triggers bypassed for this one statement only. The 14-day rule, the sweep and every guard are untouched.
     */
    async function backdateHolds(holdIds: string[], days: number) {
      const c = await pools.billing!.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        // ONE transaction for every hold: a sweep sees all of them moved, or none (never the active hold alone)
        const moved = await c.query(`UPDATE fraud_hold SET "placedAt" = "placedAt" - make_interval(days => $2), "expiresAt" = "expiresAt" - make_interval(days => $2) WHERE id = ANY($1::uuid[])`, [holdIds, days]);
        if (moved.rowCount !== holdIds.length) throw new Error(`backdated ${moved.rowCount} of ${holdIds.length} holds`);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        c.release();
      }
    }

    // ───────────────────────────────────────────────────────────── fraud_hold.placed and .released (Billing; version 2, the Company)
    let firstHold = '';
    it('fraud_hold.placed and fraud_hold.released: real File evidence grants, real Auth receipts; refused without a valid grant, with File down and for another Company (nothing produced); each stored once, producer-verified, version 2, Company-scoped, on the Owner\'s Company timeline only', async () => {
      await directPurchase(); // the payer's personal subscription of the Company's personal product
      const holdId = randomUUID();
      const r = await receipt(owners.a, 'billing.fraud_hold.place', placeBinding(holdId));
      // refusal semantics, each BEFORE the receipt is consumed (the same receipt then places the hold)
      const wrongPurpose = await granted(await uploaded(), 'surplus_evidence', holdId);
      expect((await place(owners.a, holdId, [wrongPurpose], r.secret)).json?.code ?? '', 'a grant of another purpose').toBe('fraud_evidence_invalid');
      const otherCompany = await granted(await uploaded(), 'fraud_evidence', holdId, { companyId: OTHER_COMPANY, subjectUserId: payerId });
      expect((await place(owners.a, holdId, [otherCompany], r.secret)).json?.code ?? '', 'a grant about another Company').toBe('fraud_evidence_invalid');
      const otherCase = await granted(await uploaded(), 'fraud_evidence', randomUUID(), { companyId: COMPANY, subjectUserId: payerId });
      expect((await place(owners.a, holdId, [otherCase], r.secret)).json?.code ?? '', 'a grant for another case').toBe('fraud_evidence_invalid');
      const good = await granted(await uploaded(), 'fraud_evidence', holdId, { companyId: COMPANY, subjectUserId: payerId });
      expect((await place(owners.x, holdId, [good], r.secret)).status, 'another Company\'s Owner').toBe(404);
      await svc.file!.stop(); // File down: the grant cannot be verified, so nothing is placed
      try {
        const down = await place(owners.a, holdId, [good], r.secret);
        expect({ status: down.status, code: down.json?.code }).toEqual({ status: 503, code: 'fraud_evidence_unavailable' });
      } finally {
        startFile();
        await waitForHealth(`${URL_.file}/health`, 45_000);
      }
      expect(await one('auth', `SELECT status FROM authorization_receipt WHERE id = $1`, [r.receiptId]), 'no refusal consumed the receipt').toEqual({ status: 'issued' });
      expect(await holdIntents(holdId), 'no refusal produced anything').toBe(0);
      expect(await n('billing', `SELECT count(*) AS n FROM fraud_hold WHERE id = $1`, [holdId])).toBe(0);
      // the hold
      const placed = await place(owners.a, holdId, [good], r.secret);
      expect(placed.status, `${JSON.stringify(placed.json)}\n${tails()}`).toBe(201);
      expect(await one('auth', `SELECT status, "consumedBy" FROM authorization_receipt WHERE id = $1`, [r.receiptId])).toEqual({ status: 'consumed', consumedBy: 'billing-service' });
      const p = await deliveredOnce('billing', 'fraud_hold.placed', holdId, 2);
      expect(p).toMatchObject({ resourceType: 'fraud_hold', actorType: 'user', actorId: owners.a.id, userKind: 'owner', organizationId: null });
      companyScoped(p, COMPANY);
      expect(await timeline(owners.a, 'fraud_hold.placed', holdId), 'on the Owner\'s Company timeline').toHaveLength(1);
      expect(await timeline(owners.x, 'fraud_hold.placed', holdId), 'never on another Company\'s').toEqual([]);
      // replay: the same request answers the hold and produces nothing more
      expect((await place(owners.a, holdId, [good], r.secret)).status).toBe(200);
      expect(await holdIntents(holdId)).toBe(1);
      await onlyOne('billing', 'fraud_hold.placed', holdId);
      // the release, with its own receipt
      const rel = await receipt(owners.a, 'billing.fraud_hold.release', { operation: 'fraud_hold_release', audience: 'billing-service', companyId: COMPANY, holdId,
        beneficiaryUserId: payerId, productId });
      const released = await call(URL_.billing, 'POST', owners.a.token, `/billing/admin/fraud-holds/${holdId}/release`, { receiptSecret: rel.secret });
      expect(released.status, `${JSON.stringify(released.json)}\n${tails()}`).toBe(201);
      const x = await deliveredOnce('billing', 'fraud_hold.released', holdId, 2);
      expect(x).toMatchObject({ resourceType: 'fraud_hold', actorType: 'user', actorId: owners.a.id, userKind: 'owner' });
      companyScoped(x, COMPANY);
      expect(await timeline(owners.x, 'fraud_hold.released', holdId)).toEqual([]);
      firstHold = holdId;
    }, 600_000);

    // ───────────────────────────────────────────────────────────── fraud_hold.expired (the sweep; the Owner-approved backdate fixture)
    it('fraud_hold.expired: a hold whose 14-day deadline passed unreleased is recorded by Billing\'s own sweep (system actor), stored once, producer-verified, version 2, Company-scoped; a RELEASED hold past its deadline is never recorded as expired', async () => {
      expect(firstHold, 'the placement case ran').not.toBe('');
      const holdId = randomUUID();
      const r = await receipt(owners.a, 'billing.fraud_hold.place', placeBinding(holdId));
      const g = await granted(await uploaded(), 'fraud_evidence', holdId, { companyId: COMPANY, subjectUserId: payerId });
      expect((await place(owners.a, holdId, [g], r.secret)).status).toBe(201);
      await deliveredOnce('billing', 'fraud_hold.placed', holdId, 2);
      // the released one: released before its (moved) deadline, so the sweep must not record it as expired
      await backdateHolds([holdId, firstHold], 15);
      await waitFor(async () => (await intentOf('billing', 'fraud_hold.expired', holdId)).length === 1, 150_000, `the sweep to record the expiry\n${tails()}`);
      const e = await deliveredOnce('billing', 'fraud_hold.expired', holdId, 2);
      expect(e).toMatchObject({ resourceType: 'fraud_hold', actorType: 'system', actorId: 'fraud_hold_sweep', organizationId: null });
      companyScoped(e, COMPANY);
      expect(await timeline(owners.a, 'fraud_hold.expired', holdId)).toHaveLength(1);
      expect(await timeline(owners.x, 'fraud_hold.expired', holdId)).toEqual([]);
      expect(await one('billing', `SELECT count(*)::int AS n FROM fraud_hold_expiry WHERE "holdId" = $1`, [holdId])).toEqual({ n: 1 });
      await nothingFor('billing', 'fraud_hold.expired', firstHold);
      expect(await n('billing', `SELECT count(*) AS n FROM fraud_hold_expiry WHERE "holdId" = $1`, [firstHold]), 'a released hold never expires').toBe(0);
    }, 600_000);

    // ───────────────────────────────────────────────────────────── payment_dispute.evidence_added and .decided (Payment; version 1)
    it('payment_dispute.evidence_added and payment_dispute.decided: the Owner adds a real File dispute_evidence grant (refused for another case or purpose, nothing produced) and decides with an Auth receipt; each stored once, producer-verified, version 1, unscoped', async () => {
      const p = await directPurchase();
      const ref = `do68file-${randomUUID()}`;
      const opened = await call(URL_.payment, 'POST', harnessToken.token, `/payment/simulation/payments/${p.paymentId}/disputes`, { commandId: `do68file-${randomUUID()}`, disputeRef: ref, event: 'opened' });
      expect(opened.json?.delivered, JSON.stringify(opened.json)).toEqual({ status: 200 });
      const d = (await one('payment', `SELECT id::text AS id, status FROM payment_dispute WHERE "providerDisputeId" = $1`, [`simd_${ref}`]))!;
      expect(d.status).toBe('open');
      const add = (g: { grantId: string; fileId: string }, o: Owner = owners.a) => call(URL_.payment, 'POST', o.token, `/payment/admin/disputes/${d.id}/evidence`, g);
      expect((await add(await granted(await uploaded(), 'dispute_evidence', randomUUID()))).json?.code ?? '', 'a grant for another case').toBe('dispute_evidence_invalid');
      const good = await granted(await uploaded(), 'dispute_evidence', d.id);
      expect((await add(good, owners.x)).status, 'another Company\'s Owner').toBe(404);
      await nothingFor('payment', 'payment_dispute.evidence_added', d.id);
      const added = await add(good);
      expect(added.status, `${JSON.stringify(added.json)}\n${tails()}`).toBe(201);
      const ev = await deliveredOnce('payment', 'payment_dispute.evidence_added', d.id, 1);
      expect(ev).toMatchObject({ resourceType: 'payment_dispute', actorType: 'user', actorId: owners.a.id, userKind: 'owner' });
      unscoped(ev);
      expect((await add(good)).status, 'the same evidence again: answered').toBe(200);
      await onlyOne('payment', 'payment_dispute.evidence_added', d.id);
      const r = await receipt(owners.a, 'payment.dispute.decide', { operation: 'dispute_decision', audience: 'payment-service', companyId: COMPANY, disputeId: d.id, paymentId: p.paymentId,
        decision: 'contest' });
      const decided = await call(URL_.payment, 'POST', owners.a.token, `/payment/admin/disputes/${d.id}/decision`, { decision: 'contest', receiptSecret: r.secret });
      expect(decided.status, `${JSON.stringify(decided.json)}\n${tails()}`).toBe(201);
      const dec = await deliveredOnce('payment', 'payment_dispute.decided', d.id, 1);
      expect(dec).toMatchObject({ resourceType: 'payment_dispute', actorType: 'user', actorId: owners.a.id, userKind: 'owner' });
      unscoped(dec);
    }, 600_000);

    // ───────────────────────────────────────────────────────────── recovery_surplus.recipient_confirmed (Billing; version 1; simulation only)
    it('recovery_surplus.recipient_confirmed (simulation only): Path B, the Owner records the external repayment with a real File surplus_evidence grant and an Auth receipt (recovery_surplus.resolved), then the receiving Organization\'s administrator confirms; refused before the evidence and for a non-administrator (nothing produced); each stored once, producer-verified, version 1, unscoped', async () => {
      const { o, ob } = await openedObligation();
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
      expect(await signed({ eventId: `do68file_${randomUUID()}`, type: 'payment.succeeded', reference: a.attemptId, providerTransactionId: `sim_do68file_${randomUUID()}`, amount: BASE, currency: 'TND' })).toBeLessThan(500);
      await waitFor(async () => !!(await one('billing', `SELECT id FROM recovery_surplus WHERE "obligationId" = $1`, [ob.id])), 60_000, `the surplus\n${tails()}`);
      const surplusId = (await one('billing', `SELECT id::text AS id FROM recovery_surplus WHERE "obligationId" = $1`, [ob.id]))!.id as string;
      const confirm = (m: Member) => call(URL_.billing, 'POST', m.token, `/billing/recovery-surpluses/${surplusId}/recipient-confirmation`, {});
      // refused before any evidence: nothing to confirm
      expect((await confirm(o.admin)).json?.code ?? '', 'not evidenced yet').toBe('surplus_not_evidenced');
      await nothingFor('billing', 'recovery_surplus.recipient_confirmed', surplusId);
      // Path B: the Owner's record of the external repayment (File evidence + Auth receipt)
      const r = await receipt(owners.a, 'billing.recovery_surplus.record_external', { operation: 'recovery_surplus_external', audience: 'billing-service', companyId: COMPANY, surplusId,
        organizationId: o.org, amount: BASE, currency: 'TND' });
      const resolve = (g: { grantId: string; fileId: string }) => call(URL_.billing, 'POST', owners.a.token, `/billing/admin/recovery-surpluses/${surplusId}/resolution`, { kind: 'external_execution_evidenced', ...g, receiptSecret: r.secret });
      expect((await resolve(await granted(await uploaded(), 'surplus_evidence', randomUUID()))).json?.code ?? '', 'a grant for another surplus').toBe('surplus_evidence_invalid');
      // refused BEFORE consumption: the receipt is still issued, nothing recorded, nothing produced
      expect(await one('auth', `SELECT status FROM authorization_receipt WHERE id = $1`, [r.receiptId]), 'the refusal consumed no receipt').toEqual({ status: 'issued' });
      expect(await n('billing', `SELECT count(*) AS n FROM recovery_surplus_external WHERE "surplusId" = $1`, [surplusId]), 'no external record').toBe(0);
      await nothingFor('billing', 'recovery_surplus.resolved', surplusId);
      const g = await granted(await uploaded(), 'surplus_evidence', surplusId);
      const res = await resolve(g);
      expect(res.status, `${JSON.stringify(res.json)}\n${tails()}`).toBe(201);
      const rs = await deliveredOnce('billing', 'recovery_surplus.resolved', surplusId, 1);
      expect(rs).toMatchObject({ resourceType: 'recovery_surplus', actorType: 'user', actorId: owners.a.id, userKind: 'owner', organizationId: o.org });
      unscoped(rs);
      // only the receiving Organization's administrator confirms (a beneficiary member is refused, nothing produced)
      const refused = await confirm(o.beneficiaries[0]!);
      expect({ status: refused.status, code: refused.json?.code }, 'the assisted purchase\'s own beneficiary').toEqual({ status: 403, code: 'operation_not_permitted' });
      await nothingFor('billing', 'recovery_surplus.recipient_confirmed', surplusId);
      const confirmed = await confirm(o.admin);
      expect(confirmed.status, `${JSON.stringify(confirmed.json)}\n${tails()}`).toBeLessThan(300);
      const c = await deliveredOnce('billing', 'recovery_surplus.recipient_confirmed', surplusId, 1);
      expect(c).toMatchObject({ resourceType: 'recovery_surplus', actorType: 'user', actorId: o.admin.id, organizationId: o.org });
      unscoped(c);
    }, 900_000);

    // ───────────────────────────────────────────────────────────── D11 / D12 over the whole run
    it('every claimed action was PRODUCED by its service in this run and stored exactly once by the live audit-service; nothing a producer committed was dead-lettered', async () => {
      const required = ['fraud_hold.placed', 'fraud_hold.released', 'fraud_hold.expired', 'payment_dispute.evidence_added', 'payment_dispute.decided',
        'recovery_surplus.recipient_confirmed'];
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

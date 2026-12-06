import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ServiceUnavailableException } from '@nestjs/common';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  generateServiceToken, kitMigrationsDir, runMigrations, type AuthClient, type AuthIdentity, type AuthMembership, type EventEnvelope, type OrganizationReferenceResolver,
} from '@nawara/service-kit';
import { createTestDatabase, type TestDatabase } from '@nawara/service-kit/testing';
import { BILLING_OPERATIONS } from '../src/admission/caller-admission.policy.js';
import { billingMigrationsDir } from '../src/app.module.js';
import { BILLING_CONFIG } from '../src/config/billing-config.token.js';
import { loadBillingConfig } from '../src/config/billing-config.js';
import type { BillingConfig } from '../src/config/billing-config.js';
import type { PaymentEventFacts, PaymentEventName } from '../src/domain/payment-event-decision.js';
import type { PaymentCreateBody } from '../src/domain/payment-request-mapping.js';
import { PaymentDispatcher } from '../src/payment-integration/payment-dispatcher.js';
import type { CancelPaymentOutcome, CreatePaymentOutcome, PaymentClient, PaymentSnapshot } from '../src/payment-integration/payment-client.js';
import { HttpOwnerAuthority } from '../src/platforms/owner-authority.client.js';
import type { DisputeExposure } from '../src/refunds/dispute-exposure.js';
import { RefundEffectService } from '../src/refunds/refund-effect.service.js';
import { DisputeLossService } from '../src/refunds/dispute-loss.service.js';
import type { PaymentDisputeClient, PaymentDisputeLoss } from '../src/refunds/payment-dispute-client.js';
import type { FraudEvidenceFiles, FraudHoldReceipts, GrantedFraudEvidence } from '../src/fraud-holds/fraud-hold-clients.js';
import type { CaptureReadOutcome, FailedAttemptFinalityRead, PaymentRefundClient, PaymentRefunds } from '../src/refunds/payment-refund-client.js';
import { parseFailedAttemptFinality } from '../src/refunds/payment-refund-client.js';
import { FreshnessRefusalRecorder } from '../src/refunds/freshness-refusal-recorder.js';
import { RefundEvidenceReader } from '../src/refunds/refund-evidence.js';
import { RefundRelayReconciler } from '../src/refunds/refund-relay-reconciler.js';
import { FinancialSafetyCheck } from '../src/refunds/financial-safety.js';
import { RecoveryModule } from '../src/recovery/recovery.module.js';
import { RecoveryService } from '../src/recovery/recovery.service.js';
import { DbService, OutboxService } from '@nawara/service-kit';
import { BillingAudit } from '../src/audit/billing-audit.js';
import { RelianceInvalidationService } from '../src/reliance-shadow/reliance-invalidation.service.js';
import { RelianceReviewController } from '../src/reliance-shadow/reliance-review.controller.js';
import { AWAITING_REREAD_HOURS } from '../src/reliance-shadow/reliance-shadow.service.js';
import type { PaymentItem, PaymentItemKind, PaymentReconciliationClient } from '../src/reconciliation/payment-reconciliation-client.js';
import { ReconciliationModule } from '../src/reconciliation/reconciliation.module.js';
import { ReconciliationService } from '../src/reconciliation/reconciliation.service.js';
import { ReconciliationCases } from '../src/reconciliation/reconciliation-cases.js';
import { trustedLossCompany } from '../src/reconciliation/loss-scope.js';
import type { PaymentRelianceClient, RelianceCapability, RelianceOutcomeResult, RelianceReadResult, RelianceRecordResult, RelianceRequest, StatedInvalidation } from '../src/reliance-shadow/payment-reliance-client.js';
import { RelianceShadowModule, relianceShadowDb } from '../src/reliance-shadow/reliance-shadow.module.js';
import { CLAIM_MARGIN_MS, CLAIM_MS, RELIANCE_SHADOW_APPLICATION, RETRY_MINUTES, RELIANCE_SHADOW_DB, RelianceShadowService } from '../src/reliance-shadow/reliance-shadow.service.js';
import { RefundAuthorizationService } from '../src/refunds/refund-authorization.service.js';
import { createTestApp, type TestApp } from './support/app.js';
import { FakeAuth } from './support/fake-auth.js';
import { paymentPurposeOf } from './support/settlement.js';
import { describeWithEnv } from './support/env.js';

type Row = Record<string, any>;

/** Payment, as the dispatcher sees it: a scripted outcome per payment request (default: transient, i.e. Payment did not answer). */
class FakePaymentClient implements PaymentClient {
  readonly outcomes = new Map<string, CreatePaymentOutcome>();
  readonly calls: PaymentCreateBody[] = [];
  async createPayment(body: PaymentCreateBody): Promise<CreatePaymentOutcome> {
    this.calls.push(body);
    return this.outcomes.get(body.paymentRequestId) ?? { kind: 'transient' };
  }
  async getPayment(): Promise<PaymentSnapshot | null> {
    return null;
  }
  async cancelPayment(): Promise<CancelPaymentOutcome> {
    return { kind: 'cancelled' };
  }
}

/**
 * Core V2 S0-C12 D-1: Payment's R6H-5 capture read, as Payment answers it for the facts this suite's late successes name (each is a recorded,
 * uncontested capture of its payment, of exactly the late success's figures); any other fact is `404 capture_not_found`. `captureAt.answer`
 * overrides it per test (contested, unavailable). Every read is kept.
 */
const captureAt = { answer: null as null | ((paymentId: string, factId: string) => Promise<CaptureReadOutcome>), calls: [] as Array<[string, string]> };
/** Payment's own capture facts, as this suite's late successes state them (registered where each late success is produced). */
const paymentFacts = new Map<string, { paymentId: string; amount: number; currency: string; paymentStatus: string }>();
const captureAsPayment = async (paymentId: string, factId: string): Promise<CaptureReadOutcome> => {
  const l = paymentFacts.get(factId);
  if (!l || l.paymentId !== paymentId) return { kind: 'not_found', reason: 'capture_not_found' };
  return { kind: 'capture', capture: { factId, paymentId, amount: Number(l.amount), currency: l.currency, paymentStatus: l.paymentStatus, basis: 'late_capture',
    conflicted: false, refund: 'none', refundableOnItsOwn: true, attemptCaptures: 1 } };
};

/** Core V2 S0-C14: Payment's PAY-08 answers, per payment (a `null` answer is Payment's 404). */
const pay08 = { answers: new Map<string, PaymentRefunds | null | 'down'>(), down: false, calls: [] as string[] };
/** Core V2 R3: the relays Billing mirrors as failed for a payment (set once the suite's database exists). */
let localFailedRelays: (paymentId: string) => Promise<string[]> = async () => [];

/** Core V2 S6d: Payment's refund port, authorizing every relayed attempt (the S6b/S6c Payment behaviour is certified in its own suites). */
const relayAnswer = { unknown: false, bodies: [] as Record<string, unknown>[], status: null as null | string }; // Core V2 DO-73: `status` overrides Payment's answer (an Auth-refused attempt)
const finalityReads = { answers: new Map<string, FailedAttemptFinalityRead | 'down'>(), calls: [] as string[] };
const refundsAtPayment: PaymentRefundClient = {
  relay: async (_paymentId, _key, body) => {
    relayAnswer.bodies.push({ ...body, receiptSecret: undefined });
    if (relayAnswer.unknown) return { kind: 'unknown', reason: 'status_0' }; // Core V2 S6h-B: Payment's answer lost (Q8 tests)
    return { kind: 'attempt', attempt: { refundAttemptId: body.refundAttemptId, status: (relayAnswer.status ?? 'authorized') as never, approvedBy: relayAnswer.status ? null : { userId: randomUUID() } } };
  },
  // Core V2 S0-C14: Payment's PAY-08 answer per payment under test control (default: nothing refunded, nothing attempted); `down` makes it fail
  refunds: async (paymentId) => {
    const a = pay08.answers.get(paymentId);
    if (pay08.down || a === 'down') throw new Error('payment unavailable');
    if (a !== undefined) return a;
    // Core V2 R3: the default is a Payment that checked every failed attempt of the payment and found no refund evidence after its failure (`none`); the
    // relays Billing mirrors as failed are listed as Payment's failed attempts, as a current Payment answers
    const failed = await localFailedRelays(paymentId);
    return { attempts: failed.map((id) => ({ refundAttemptId: id, status: 'failed' as const, approvedBy: null })), refusals: [], authorizations: [], unallocatedFacts: [],
      failedAttemptEvidence: failed.map((id) => ({ refundAttemptId: id, state: 'none' as const })) };
  },
  capture: async (paymentId, factId) => {
    captureAt.calls.push([paymentId, factId]);
    return captureAt.answer ? captureAt.answer(paymentId, factId) : captureAsPayment(paymentId, factId);
  },
  settlingCapture: async () => ({ kind: 'unknown' as const, reason: 'not_used_in_this_suite' }), // Core V2 S0-C11 7c: no E-7 application here
  // Core V2 R3-F2 (DISPLAY ONLY): Payment's finality statements per payment under test control; every call is counted (no decision may make one)
  failedAttemptFinality: async (paymentId) => {
    finalityReads.calls.push(paymentId);
    const a = finalityReads.answers.get(paymentId);
    if (a === 'down') throw new Error('payment unavailable');
    return a ?? { kind: 'finality_absent' as const };
  },
};

/** Core V2 S6h-B: Payment's reconciliation read (PAY-12) under test control: items per kind, or Payment unavailable. */
const paymentItems = { items: new Map<PaymentItemKind, PaymentItem[]>(), down: false,
  unsupported: new Set<string>(), asked: new Set<string>() }; // Core V2 S0-C15B: a Payment older than a kind answers 400 for it; the kinds Billing asked for
const paymentReconciliation: PaymentReconciliationClient = {
  items: async (kind, after, limit) => {
    paymentItems.asked.add(kind);
    if (paymentItems.down) throw new Error('payment-service unavailable');
    if (paymentItems.unsupported.has(kind)) throw new Error('payment reconciliation read failed (status 400)');
    return (paymentItems.items.get(kind) ?? []).filter((i) => !after || i.id > after).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit);
  },
};

/** Core V2 S6e-D: Payment's losses read under test control (a page of verified losses, or Payment unavailable). */
const lossesAtPayment = { items: [] as PaymentDisputeLoss[], down: false };
const paymentDisputes: PaymentDisputeClient = {
  losses: async (after, limit) => {
    if (lossesAtPayment.down) throw new Error('payment-service unavailable');
    return lossesAtPayment.items.filter((l) => !after || l.disputeId > after).sort((a, b) => (a.disputeId < b.disputeId ? -1 : 1)).slice(0, limit);
  },
};

/** Core V2 S6e-H: Auth's fraud-hold receipts (AUTH-02 / AUTH-03 semantics) and File's fraud_evidence grants, under test control. */
type IssuedReceipt = { id: string; binding: Record<string, unknown>; issuer: string; consumeRef?: string };
const canon = (b: Record<string, unknown>) => JSON.stringify(Object.keys(b).sort().map((k) => [k, b[k]]));
/**
 * Core V2 DO-64 package 3: Auth's consumption answers the issuing Owner's Company (the binding's, which Auth checked). `answerCompany` makes the
 * fake answer another Company (a string) or none (null), as a defective or forged answer would; `revoked` answers `authority_revoked` (the
 * Owner is no longer the Company's active Owner), which proves nothing.
 */
const fraudAuth = { issued: new Map<string, IssuedReceipt>(), down: false, revoked: false, loseAnswer: false, answerCompany: undefined as string | null | undefined };
const answeredCompany = (r: IssuedReceipt) => (fraudAuth.answerCompany === undefined ? String(r.binding.companyId) : fraudAuth.answerCompany ?? undefined);
const fraudHoldReceipts: FraudHoldReceipts = {
  consume: async ({ secret, binding, consumeRef }) => {
    if (fraudAuth.down) return { kind: 'unresolved', reason: 'receipt_unavailable' };
    if (fraudAuth.revoked) return { kind: 'unresolved', reason: 'authority_revoked' };
    const r = fraudAuth.issued.get(secret);
    if (!r || canon(r.binding) !== canon(binding as never)) return { kind: 'refused', code: 'receipt_invalid' };
    if (r.consumeRef && r.consumeRef !== consumeRef) return { kind: 'unresolved', reason: 'consume_ref_conflict' };
    r.consumeRef = consumeRef;
    if (fraudAuth.loseAnswer) return { kind: 'unresolved', reason: 'receipt_unavailable' }; // Auth consumed it; the answer was lost: Billing looks it up
    return { kind: 'consumed', consumption: { receiptId: r.id, approvedByUserId: r.issuer, companyId: answeredCompany(r) } };
  },
  lookup: async ({ binding, consumeRef }) => {
    for (const r of fraudAuth.issued.values()) if (r.consumeRef === consumeRef && canon(r.binding) === canon(binding as never)) return { receiptId: r.id, approvedByUserId: r.issuer, companyId: answeredCompany(r) };
    return null;
  },
};
const fraudFiles = { grants: new Map<string, GrantedFraudEvidence>(), down: false };
const fraudEvidenceFiles: FraudEvidenceFiles = {
  granted: async (grantId, fileId) => {
    if (fraudFiles.down) throw new Error('file-service unavailable');
    const g = fraudFiles.grants.get(grantId);
    return g && g.fileId === fileId ? g : null;
  },
};

const COMPANY = randomUUID();
const OTHER_COMPANY = randomUUID();
const PLATFORM = randomUUID();
// Core V2 S5d: a fresh Organization per test (beforeEach). T1/T2 (S5D-1, S5D-2) restrict an Organization's NEW requests, so one test's
// overdue or unconfirmed fixtures must never restrict the next one's; restrictions are derived and never cleared by a test.
let ORG = randomUUID();
let ORG2 = randomUUID();
const U = { b1: randomUUID(), b2: randomUUID(), a1: randomUUID(), a2: randomUUID(), adminBeneficiary: randomUUID(), m1: randomUUID(), owner: randomUUID() };
const membership = (organizationId: string, o: { admin?: boolean; status?: AuthMembership['status'] } = {}): AuthMembership => ({
  id: randomUUID(), organization: { id: organizationId }, platform: { id: PLATFORM }, status: o.status ?? 'active', isOrganizationAdmin: o.admin ?? false,
});

/**
 * Core V2 S6f Organization recovery (register BIL-26 T3, BIL-28 to BIL-31; ADR-0044 B8, B10; S0 §3.5, FC-9; the Owner's R6F-1 to R6F-8), for
 * DEVELOPMENT AND SIMULATION ONLY: the real application on real PostgreSQL 16; assisted purchases, verified losses (S6e-D), recovery
 * settlements and refunds through Billing's real paths and Payment's verified events; Auth (Owner, receipts) and File (evidence) under test
 * control. Surplus exists only through S6h's late successes, which S6f does not implement: those tests use a labelled fixture.
 */
describeWithEnv('organization recovery (Core V2 S6f, simulation) — real PostgreSQL', ['TEST_DATABASE_ADMIN_URL'], (env) => {
  let db: TestDatabase;
  let t: TestApp;
  let admin: pg.Pool;
  const payment = new FakePaymentClient();
  const auth = new FakeAuth();
  /** The dispute-exposure boundary under test control (R6A-3): an open dispute per payment, or the source unavailable. */
  const disputes = { open: new Set<string>(), down: false };
  const disputeExposure: DisputeExposure = {
    status: async (paymentId) => {
      if (disputes.down) throw new ServiceUnavailableException();
      return disputes.open.has(paymentId) ? 'open' : 'none';
    },
  };
  const producer = generateServiceToken();
  const identities = new Map<string, AuthIdentity>();
  const resetIdentities = () => {
    identities.clear();
    identities.set('b1', { id: U.b1, adminTier: null, isActive: true, memberships: [membership(ORG), membership(ORG2)] });
    identities.set('b2', { id: U.b2, adminTier: null, isActive: true, memberships: [membership(ORG)] });
    identities.set('a1', { id: U.a1, adminTier: null, isActive: true, memberships: [membership(ORG, { admin: true })] });
    identities.set('a2', { id: U.a2, adminTier: null, isActive: true, memberships: [membership(ORG2, { admin: true })] });
    identities.set('admin-beneficiary', { id: U.adminBeneficiary, adminTier: null, isActive: true, memberships: [membership(ORG, { admin: true })] });
    identities.set('m1', { id: U.m1, adminTier: null, isActive: true, memberships: [membership(ORG)] });
    identities.set('owner', { id: U.owner, adminTier: 'owner', isActive: true, memberships: [membership(ORG, { admin: true })] });
  };
  const authClient: AuthClient = {
    getIdentity: async (bearer) => {
      if (bearer === 'auth-down') throw new ServiceUnavailableException();
      return identities.get(bearer) ?? null;
    },
    hasPlatformAccess: async () => false,
  };
  const reference: OrganizationReferenceResolver = {
    resolve: async (organizationId) => (([ORG, ORG2] as string[]).includes(organizationId) ? { organizationId, platformId: PLATFORM, companyId: COMPANY } : null),
  };
  const server = () => t.app.getHttpServer();

  // ── fixtures
  let seq = 0;
  const productOf = async () =>
    (await admin.query(`INSERT INTO product (producer, "sellerType", "sellerId", code, name, status, "subscriptionTarget", "platformId") VALUES ('billing-owner', 'company', $1, $2, 'Personal plan', 'active', 'personal', $3) RETURNING id`,
      [COMPANY, `plan-${++seq}`, PLATFORM])).rows[0].id as string;
  const priceOf = async (productId: string, unit = 9000) =>
    (await admin.query(`INSERT INTO price ("productId", "clientReference", currency, "unitAmount", "interval", "intervalUnit", "intervalCount", "effectiveFrom") VALUES ($1, $2, 'TND', $3, 'recurring', 'month', 1, '2020-01-01T00:00:00Z') RETURNING id`,
      [productId, `r-${++seq}`, unit])).rows[0].id as string;
  const setCap = async (amount: number) => (await admin.query(`INSERT INTO fee_cap ("platformId", amount, currency, "setBy") VALUES ($1, $2, 'TND', $3) RETURNING version`, [PLATFORM, amount, randomUUID()])).rows[0].version as number;
  const operator = randomUUID();
  let delegation: string;
  const approveFee = async (organizationId: string, productId: string, amount: number) => {
    const id = (await admin.query(`INSERT INTO fee_proposal ("platformId", "organizationId", "productId", amount, currency, "delegationId", "proposedBy") VALUES ($1, $2, $3, $4, 'TND', $5, $6) RETURNING id`,
      [PLATFORM, organizationId, productId, amount, delegation, operator])).rows[0].id as string;
    await admin.query(`UPDATE fee_proposal SET status = 'approved', "decidedBy" = $2 WHERE id = $1`, [id, randomUUID()]);
    return id;
  };
  /** A test-only bypass of the immutability triggers (as a superuser): moves a request's consent, collection and deadline into the past. */
  const backdate = async (id: string, sql: string, params: unknown[] = []) => {
    const cl = await admin.connect();
    try {
      await cl.query(`SET session_replication_role = replica`);
      await cl.query(sql, [id, ...params]);
    } finally {
      await cl.query(`SET session_replication_role = origin`);
      cl.release();
    }
  };
  const backdateConsent = (id: string) => backdate(id, `UPDATE assistance_request SET "consentAt" = now() - interval '200 hours' WHERE id = $1`);
  /** The deadline is now past: collected 73 hours ago, reported then, settleBy one hour ago. */
  const expireDeadline = (id: string) => backdate(id, `UPDATE assistance_request SET "cashCollectedAt" = now() - interval '73 hours', "reportedAt" = now() - interval '73 hours',
    "settleBy" = now() - interval '1 hour' WHERE id = $1`);

  // ── HTTP
  let k = 0;
  const key = () => `s6f-${++k}-${randomUUID().slice(0, 8)}`;
  const send = (r: request.Test, bearer: string | null, idem: string | null) => {
    if (bearer) r = r.set('authorization', `Bearer ${bearer}`);
    if (idem) r = r.set('idempotency-key', idem);
    return r;
  };
  const create = (body: unknown, bearer = 'b1') => send(request(server()).post('/billing/assistance-requests'), bearer, key()).send(body as object);
  const reportCash = (id: string, at: string, bearer = 'a1') => send(request(server()).post(`/billing/assistance-requests/${id}/cash-collection`), bearer, key()).send({ cashCollectedAt: at });
  const settle = (id: string, bearer: string | null = 'a1', idem: string | null = key(), body?: unknown) => {
    const r = send(request(server()).post(`/billing/assistance-requests/${id}/settlement`), bearer, idem);
    return body === undefined ? r.send() : r.send(body as object);
  };
  const entitlement = (userId: string, productId: string) =>
    request(server()).get(`/billing/users/${userId}/platforms/${PLATFORM}/products/${productId}/entitlement`).set('authorization', `Bearer ${producer.token}`);

  const one = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows[0] as Row;
  const count = async (sql: string, params: unknown[] = []) => Number((await one(sql, params)).n);
  const audit = async (resourceId: string) =>
    (await admin.query(`SELECT name, payload, "eventVersion" FROM outbox WHERE name LIKE 'audit.%' AND payload->'resource'->>'id' = $1 ORDER BY "occurredAt", name`, [resourceId])).rows as Row[];
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const dispatch = () => t.app.get(PaymentDispatcher).dispatchOnce(0, 100);

  /** A request consented by `beneficiary` in `organizationId`, whose cash the Organization actor collected ten minutes ago. */
  const collected = async (o: { beneficiary?: string; organizationId?: string; unit?: number; fee?: number } = {}) => {
    const productId = await productOf();
    const priceId = await priceOf(productId, o.unit);
    if (o.fee !== undefined) await approveFee(o.organizationId ?? ORG, productId, o.fee);
    const c = await create({ organizationId: o.organizationId ?? ORG, productId, priceId, consent: true }, o.beneficiary ?? 'b1');
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    await backdateConsent(c.body.id);
    const r = await reportCash(c.body.id, ago(10 * 60_000), (o.organizationId ?? ORG) === ORG ? 'a1' : 'a2');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { id: c.body.id as string, productId, priceId, terms: c.body as Row };
  };
  /** Payment accepted the request (the dispatcher records its paymentId): the channel's payment is now requested at Payment. */
  const accepted = async (paymentRequestId: string) => {
    const inv = await one(`SELECT i.* FROM invoice i JOIN payment_request r ON r."invoiceId" = i.id WHERE r.id = $1`, [paymentRequestId]);
    const paymentId = randomUUID();
    payment.outcomes.set(paymentRequestId, { kind: 'accepted', snapshot: {
      paymentId, paymentRequestId, status: 'pending', amount: Number(inv.total), currency: inv.currency, sourceType: 'invoice', sourceId: inv.id,
      payer: { type: 'organization', id: inv.payerId }, seller: { type: 'company', id: COMPANY }, organizationId: inv.organizationId, closedAt: null,
    } as PaymentSnapshot });
    await dispatch();
    return { inv, paymentId };
  };
  const paymentEvent = (name: PaymentEventName, inv: Row, paymentRequestId: string, paymentId: string, beneficiaryUserId: string): EventEnvelope => {
    const id = randomUUID();
    const facts: PaymentEventFacts = {
      name, source: 'payment-service', paymentId, producer: 'billing-service', paymentRequestId, sourceType: 'invoice', sourceId: inv.id,
      payer: { type: 'organization', id: inv.payerId }, seller: { type: 'company', id: COMPANY }, organizationId: inv.organizationId, amount: Number(inv.total), currency: inv.currency,
      revision: 1, purpose: 'assisted_settlement', beneficiaryUserId, liveMode: false,
    };
    const { name: n, source, ...payload } = facts;
    return { id, name: n, payload: payload as Record<string, unknown>, headers: { eventId: id, occurredAt: new Date().toISOString(), source, version: 1 } };
  };
  /** Starts a settlement and has Payment accept it. */
  const started = async (requestId: string, beneficiaryUserId = U.b1) => {
    const s = await settle(requestId);
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    const { inv, paymentId } = await accepted(s.body.paymentRequestId);
    const ev = (name: PaymentEventName) => paymentEvent(name, inv, s.body.paymentRequestId, paymentId, beneficiaryUserId);
    return { ...s.body, inv, paymentId, ev } as { invoiceId: string; paymentRequestId: string; inv: Row; paymentId: string; ev: (n: PaymentEventName) => EventEnvelope };
  };

  beforeAll(async () => {
    db = await createTestDatabase(env.TEST_DATABASE_ADMIN_URL, 'billings6f');
    await runMigrations(db.url, [kitMigrationsDir, billingMigrationsDir]);
    admin = new pg.Pool({ connectionString: db.url, max: 12 });
    localFailedRelays = async (paymentId) => (await admin.query(`SELECT id FROM refund_authorization_relay WHERE "paymentId" = $1 AND "attemptStatus" = 'failed' ORDER BY id`, [paymentId])).rows.map((r) => r.id as string);
    await admin.query(`INSERT INTO billing_platform ("platformId", "companyId", currency, "createdBy") VALUES ($1, $2, 'TND', $3)`, [PLATFORM, COMPANY, randomUUID()]);
    delegation = (await admin.query(`INSERT INTO fee_delegation ("platformId", "operatorUserId", "grantedBy") VALUES ($1, $2, $3) RETURNING id`, [PLATFORM, operator, randomUUID()])).rows[0].id;
    await setCap(5000);
    await auth.start();
    auth.identities.set('owner-tok', { userId: U.owner, kind: 'owner', companyId: COMPANY });
    auth.identities.set('foreign-owner-tok', { userId: randomUUID(), kind: 'owner', companyId: OTHER_COMPANY });
    auth.identities.set('operator-tok', { userId: randomUUID(), kind: 'operator', companyId: null });
    auth.identities.set('member-tok', { userId: U.a1, kind: 'member', companyId: null });
    auth.platforms.set(PLATFORM, COMPANY);
    t = await createTestApp({
      databaseUrl: db.url, authClient, organizationReference: reference, paymentClient: payment, disputeExposure, ownerAuthority: new HttpOwnerAuthority({ baseUrl: auth.url }),
      paymentRefundClient: refundsAtPayment, // Core V2 S6d: Payment authorizes every relay (S6b's own behaviour is certified elsewhere)
      paymentDisputeClient: paymentDisputes, // Core V2 S6e-D: Payment's losses read
      fraudHoldReceipts, fraudEvidenceFiles, // Core V2 S6e-H
      paymentReconciliationClient: paymentReconciliation, // Core V2 S6h-B
      tokens: [{ caller: 'test-producer', digest: producer.digest }],
      env: { BILLING_SERVICE_POLICY: JSON.stringify({ callers: { 'test-producer': { operations: [...BILLING_OPERATIONS], allowedPlatforms: [PLATFORM] } } }) },
    });
  });
  beforeEach(() => {
    captureAt.answer = null;
    captureAt.calls.length = 0;
    ORG = randomUUID();
    ORG2 = randomUUID();
    resetIdentities();
    auth.reset();
    disputes.open.clear();
    disputes.down = false;
    pay08.answers.clear();
    pay08.down = false;
  });
  afterAll(async () => {
    await t?.app.close();
    await auth.stop();
    await admin?.end();
    await db?.drop();
  });

  // ── S6a fixtures: verified captures through Billing's real paths
  /** A direct purchase through the real checkout route, accepted by Payment, then Payment's verified success. */
  const directPurchase = async (buyer = 'b1', given?: { productId: string; priceId: string }) => {
    const productId = given?.productId ?? await productOf();
    const priceId = given?.priceId ?? await priceOf(productId, 4900);
    const c = await send(request(server()).post('/billing/checkout/direct'), buyer, key()).send({ platformId: PLATFORM, productId, priceId });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    const inv = await one(`SELECT * FROM invoice WHERE id = $1`, [c.body.invoiceId]);
    const paymentId = randomUUID();
    payment.outcomes.set(c.body.paymentRequestId, { kind: 'accepted', snapshot: {
      paymentId, paymentRequestId: c.body.paymentRequestId, status: 'pending', amount: Number(inv.total), currency: inv.currency, sourceType: 'invoice', sourceId: inv.id,
      payer: { type: 'user', id: inv.payerId }, seller: { type: 'company', id: COMPANY }, organizationId: null, closedAt: null,
    } as PaymentSnapshot });
    await dispatch();
    const id = randomUUID();
    const facts = {
      paymentId, producer: 'billing-service', paymentRequestId: c.body.paymentRequestId, sourceType: 'invoice', sourceId: inv.id,
      payer: { type: 'user', id: inv.payerId }, seller: { type: 'company', id: COMPANY }, organizationId: null, amount: Number(inv.total), currency: inv.currency,
      revision: 1, ...(await paymentPurposeOf(admin, inv.id)), liveMode: false,
    };
    await t.bus.deliver({ id, name: 'payment.succeeded', payload: facts as Record<string, unknown>, headers: { eventId: id, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } });
    expect(await count(`SELECT count(*) AS n FROM subscription_purchase WHERE "invoiceId" = $1`, [inv.id])).toBe(1);
    return { paymentId, invoiceId: inv.id as string, paymentRequestId: c.body.paymentRequestId as string, amount: Number(inv.total), productId };
  };
  // ── S6f fixtures
  const recovery = () => t.app.get(RecoveryService);
  const losses = () => t.app.get(DisputeLossService);
  const purchaseOf = (paymentId: string) => one(`SELECT s.* FROM subscription_purchase s JOIN payment_request pr ON pr.id = s."paymentRequestId" WHERE pr."paymentId" = $1`, [paymentId]);
  const restrictions = async (organizationId = ORG) => (await admin.query(`SELECT kind, "sourceId" FROM billing_assistance_restrictions($1, now())`, [organizationId])).rows as Row[];
  const obligationOf = (disputeId: string) => one(`SELECT id, status, "baseAmount"::int AS base, "organizationId", "recoveredAt" FROM recovery_obligation WHERE "disputeId" = $1`, [disputeId]);
  const reviewOf = (disputeId: string) => one(`SELECT reason FROM recovery_review WHERE "disputeId" = $1`, [disputeId]);
  const auditNames = async (resourceId: string) => (await audit(resourceId)).map((x) => x.name as string);
  const domainEvents = () => count(`SELECT count(*) AS n FROM outbox WHERE name NOT LIKE 'audit.%' AND name ~* 'recovery|surplus'`);
  /** Payment's verified final lost chargeback (S6e-D), applied by the dispute loss worker. */
  const lose = async (paymentId: string, amount: number, chargeback = amount) => {
    const id = randomUUID();
    const disputeId = randomUUID();
    await t.bus.deliver({ id, name: 'payment.dispute.lost', payload: {
      disputeId, paymentId, paymentRequestId: randomUUID(), producer: 'billing-service', organizationId: null, purpose: 'assisted_settlement', amount, currency: 'TND',
      lostAt: new Date().toISOString(), chargeback: { factId: randomUUID(), amount: chargeback, currency: 'TND' }, liveMode: false,
    }, headers: { eventId: id, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } } as never);
    await losses().drainOnce();
    expect(await one(`SELECT reason FROM dispute_loss_effect WHERE "disputeId" = $1`, [disputeId])).toMatchObject({ reason: expect.any(String) });
    return disputeId;
  };
  /** An assisted purchase (base 6100, Organization fee 400) whose payment is lost at final stage; the obligation is NOT opened yet. */
  const assistedLoss = async (o: { beneficiary?: string; partial?: boolean } = {}) => {
    const beneficiary = o.beneficiary ?? 'b1';
    const r = await collected({ unit: 6100, fee: 400, beneficiary });
    const s = await started(r.id, identities.get(beneficiary)!.id as ReturnType<typeof randomUUID>);
    await t.bus.deliver(s.ev('payment.succeeded'));
    const purchase = await purchaseOf(s.paymentId);
    const amount = Number(s.inv.total);
    const disputeId = await lose(s.paymentId, amount, o.partial ? amount - 100 : amount);
    return { requestId: r.id, productId: r.productId, paymentId: s.paymentId, paymentRequestId: s.paymentRequestId, amount, purchaseId: purchase.id as string, disputeId };
  };
  /** The loss, then the worker: the open obligation. */
  const opened = async (o: { beneficiary?: string } = {}) => {
    const l = await assistedLoss(o);
    expect(await recovery().visit(l.disputeId)).toBe('opened');
    return { ...l, obligationId: (await obligationOf(l.disputeId)).id as string };
  };

  // ── S6f HTTP
  const settleRecovery = (id: string, bearer: string | null = 'a1', idem: string | null = key(), body?: unknown) => {
    const r = send(request(server()).post(`/billing/recovery-obligations/${id}/settlement`), bearer, idem);
    return body === undefined ? r.send() : r.send(body as object);
  };
  const readRecovery = (id: string, bearer = 'a1') => send(request(server()).get(`/billing/recovery-obligations/${id}`), bearer, null);
  const ownerRead = (id: string, bearer = 'owner-tok') => send(request(server()).get(`/billing/admin/recovery-obligations/${id}`), bearer, null);
  const confirmSurplus = (id: string, bearer = 'a1', idem: string = key()) => send(request(server()).post(`/billing/recovery-surpluses/${id}/recipient-confirmation`), bearer, idem).send();
  const recordExternal = (id: string, body: unknown, bearer = 'owner-tok') => send(request(server()).post(`/billing/admin/recovery-surpluses/${id}/resolution`), bearer, null).send(body as object);
  /** Payment's verified outcome of a recovery channel's payment request (after Payment accepted it). */
  const recoveryEvent = async (paymentRequestId: string, name: PaymentEventName = 'payment.succeeded') => {
    const { inv, paymentId } = await accepted(paymentRequestId);
    const id = randomUUID();
    const facts = {
      paymentId, producer: 'billing-service', paymentRequestId, sourceType: 'invoice', sourceId: inv.id, payer: { type: 'organization', id: inv.payerId },
      seller: { type: 'company', id: COMPANY }, organizationId: inv.organizationId, amount: Number(inv.total), currency: inv.currency, revision: 1, ...(await paymentPurposeOf(admin, inv.id)),
    };
    const envelope: EventEnvelope = { id, name, payload: facts as Record<string, unknown>, headers: { eventId: id, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } };
    await t.bus.deliver(envelope);
    return { paymentId, envelope, inv };
  };
  /**
   * Core V2 S6h-B (R6H-4): Payment's VERIFIED late success of an already-failed recovery channel, delivered as Payment emits it
   * (`payment.late_success.recorded`, through the verified consumer). The request keeps its terminal state; Billing counts the captured money
   * once, as principal still outstanding or (here, the base already recovered) as surplus owed to the Organization. It replaces S6f's labelled
   * fixture, which simulated this step before S6h existed.
   */
  const s6hLateSuccess = async (paymentRequestId: string, paymentId: string, factId: string = randomUUID()) => {
    const pr = await one(`SELECT pr.amount, trim(pr.currency) AS currency, pr.status, i."organizationId" FROM payment_request pr JOIN invoice i ON i.id = pr."invoiceId" WHERE pr.id = $1`, [paymentRequestId]);
    const id = randomUUID();
    const lateSuccessId = randomUUID();
    paymentFacts.set(factId, { paymentId, amount: Number(pr.amount), currency: pr.currency, paymentStatus: pr.status === 'expired' ? 'expired' : 'failed' });
    await t.bus.deliver({ id, name: 'payment.late_success.recorded', payload: {
      lateSuccessId, paymentId, paymentRequestId, producer: 'billing-service', organizationId: pr.organizationId, purpose: 'recovery_settlement', attemptId: randomUUID(),
      factId, amount: Number(pr.amount), currency: pr.currency, paymentStatus: pr.status === 'expired' ? 'expired' : 'failed', recordedAt: new Date().toISOString(), liveMode: false,
    }, headers: { eventId: id, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } } as never);
    const rp = await one(`SELECT "surplusAmount"::int AS surplus FROM recovery_payment WHERE "lateSuccessId" = $1`, [lateSuccessId]);
    return rp ? 'recovery' : 'none';
  };
  /** An obligation recovered by channel 2 while channel 1's failed payment later succeeds (S6h fixture): an entirely-surplus payment. */
  const surplusFixture = async () => {
    const o = await opened();
    const c1 = (await settleRecovery(o.obligationId)).body;
    const failed = await recoveryEvent(c1.paymentRequestId, 'payment.failed');
    const c2 = (await settleRecovery(o.obligationId)).body;
    await recoveryEvent(c2.paymentRequestId);
    expect((await obligationOf(o.disputeId)).status).toBe('recovered');
    expect(await s6hLateSuccess(c1.paymentRequestId, failed.paymentId)).toBe('recovery');
    const s = await one(`SELECT su.id, su.amount::int AS amount FROM recovery_surplus su JOIN recovery_payment p ON p.id = su."recoveryPaymentId" WHERE p."paymentRequestId" = $1`, [c1.paymentRequestId]);
    return { ...o, surplusId: s.id as string, surplusAmount: s.amount as number, surplusPaymentId: failed.paymentId, surplusPaymentRequestId: c1.paymentRequestId as string };
  };
  /** Auth's `recovery_surplus_external` receipt issued to `issuer` for exactly `binding` (AUTH-01), and File's `surplus_evidence` grant. */
  const externalProof = (s: { surplusId: string; surplusAmount: number }, o: { issuer?: string; binding?: Record<string, unknown>; grant?: Partial<GrantedFraudEvidence> } = {}) => {
    const secret = randomBytes(32).toString('base64url');
    const grantId = randomUUID();
    const fileId = randomUUID();
    fraudAuth.issued.set(secret, { id: randomUUID(), issuer: o.issuer ?? U.owner, binding: {
      operation: 'recovery_surplus_external', audience: 'billing-service', companyId: COMPANY, surplusId: s.surplusId, organizationId: ORG, amount: s.surplusAmount, currency: 'TND', ...o.binding,
    } });
    fraudFiles.grants.set(grantId, { grantId, fileId, purpose: 'surplus_evidence', caseRef: s.surplusId, companyId: COMPANY, subjectUserId: null, ...o.grant });
    return { kind: 'external_execution_evidenced', grantId, fileId, receiptSecret: secret };
  };

  beforeEach(() => {
    paymentItems.items = new Map();
    paymentItems.down = false;
    relayAnswer.unknown = false;
    lossesAtPayment.items = [];
    lossesAtPayment.down = false;
    fraudAuth.down = false;
    fraudAuth.revoked = false;
    fraudAuth.loseAnswer = false;
    fraudAuth.answerCompany = undefined;
    fraudFiles.down = false;
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────── obligations (R6F-3, R6F-4, R6F-8)

  describe('recovery obligations from verified assisted losses (R6F-3, R6F-4, R6F-8)', () => {
    it('a full assisted chargeback opens the Organization\'s base-only obligation and T3; the beneficiary keeps the entitlement; audited by the worker', async () => {
      const l = await assistedLoss();
      expect(await restrictions()).toEqual([]); // nothing before the worker
      expect(await recovery().drainOnce()).toMatchObject({ opened: 1, review: 0, failed: 0 });
      const o = await obligationOf(l.disputeId);
      expect(o).toMatchObject({ status: 'open', base: 6100, organizationId: ORG, recoveredAt: null }); // the base only: never the fee (400), never a chargeback fee
      expect(await restrictions()).toEqual([{ kind: 'T3', sourceId: o.id }]);
      expect((await entitlement(U.b1, l.productId).expect(200)).body.valid).toBe(true);
      expect(await count(`SELECT count(*) AS n FROM subscription_purchase_reversal WHERE "purchaseId" = $1`, [l.purchaseId])).toBe(0);
      const a = (await audit(o.id)).filter((x) => x.name === 'audit.recovery_obligation.opened');
      expect(a.map((x) => [x.payload.actor, x.payload.changes])).toEqual([[{ type: 'system', id: 'recovery_worker' },
        { dispute_id: l.disputeId, assistance_request_id: l.requestId, base_amount: 6100 }]]);
      // Core V2 DO-64 package 3 (D-4, D-FL-3, D-FL-4; F7 gated): the obligation's own Company is never asserted: version 1, no Company
      expect(a.map((x) => [x.eventVersion, x.payload.companyId, x.payload.platformId])).toEqual([[1, undefined, undefined]]);
      // T3 blocks NEW assistance requests only (409 with every kind)
      const p = await productOf();
      const refused = await create({ organizationId: ORG, productId: p, priceId: await priceOf(p), consent: true }, 'b2');
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'assistance_restricted', restriction: 'T3', restrictions: ['T3'] });
      // another Organization of the same Platform is not restricted
      expect(await restrictions(ORG2)).toEqual([]);
      expect(await domainEvents()).toBe(0); // R6F-7: no billing.recovery events
    });

    it('historical losses (recorded before S6f) are visited exactly once; repeated passes open nothing more', async () => {
      const a = await assistedLoss();
      const b = await assistedLoss({ beneficiary: 'b2' });
      expect(await recovery().drainOnce()).toMatchObject({ opened: 2 });
      expect(await recovery().drainOnce()).toMatchObject({ opened: 0, review: 0 });
      expect(await recovery().visit(a.disputeId)).toBe('already');
      for (const d of [a.disputeId, b.disputeId]) expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [d])).toBe(1);
      expect((await restrictions()).map((r) => r.kind)).toEqual(['T3', 'T3']);
    });

    it('concurrent visits of one loss open one obligation and audit it once', async () => {
      const c = await assistedLoss();
      const outs = await Promise.all([...Array.from({ length: 8 }, () => recovery().visit(c.disputeId)), recovery().drainOnce()]);
      expect(outs.filter((x) => x === 'opened').length + (outs[8] as { opened: number }).opened).toBe(1);
      expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [c.disputeId])).toBe(1);
      expect((await admin.query(`SELECT name FROM outbox WHERE name = 'audit.recovery_obligation.opened' AND payload->'changes'->>'dispute_id' = $1`, [c.disputeId])).rows).toHaveLength(1);
    });

    it('exclusions: a partial assisted chargeback (R6F-3 Option A) and a refunded payment (R6F-4) go to review with no debt and no T3; direct purchases are never visited', async () => {
      const partial = await assistedLoss({ partial: true });
      expect(await recovery().visit(partial.disputeId)).toBe('review');
      expect(await reviewOf(partial.disputeId)).toEqual({ reason: 'partial_chargeback' });
      // Core V2 DO-64 A4 (package 3): the review is audited once, by the worker, in its transaction; unscoped (version 1, no Company)
      const reviewAudit = async (disputeId: string) => (await audit(disputeId)).filter((x) => x.name === 'audit.recovery_review.recorded');
      expect((await reviewAudit(partial.disputeId)).map((x) => [x.eventVersion, x.payload.actor, x.payload.organizationId, x.payload.resource, x.payload.changes, x.payload.companyId]))
        .toEqual([[1, { type: 'system', id: 'recovery_worker' }, ORG, { type: 'recovery_review', id: partial.disputeId },
          { assistance_request_id: partial.requestId, reason: 'partial_chargeback' }, undefined]]);
      // R6F-4: an assisted payment refunded in full (S6c) and then charged back
      const r = await collected({ unit: 6100, fee: 400 });
      const s = await started(r.id);
      await t.bus.deliver(s.ev('payment.succeeded'));
      const caseId = (await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId: s.paymentId, reason: 'customer_request' })).body.id as string;
      await send(request(server()).post(`/billing/admin/refund-cases/${caseId}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') }).expect(201);
      const att = await one(`SELECT id FROM refund_authorization_relay WHERE "refundCaseId" = $1`, [caseId]);
      const ev = randomUUID();
      await t.bus.deliver({ id: ev, name: 'refund.case_completed', payload: { refundCaseId: caseId, refundAuthorizationId: randomUUID(), refundAttemptId: att.id, paymentId: s.paymentId,
        paymentRequestId: s.paymentRequestId, producer: 'billing-service', approvedAmount: Number(s.inv.total), currency: 'TND', completedAt: new Date().toISOString(), liveMode: false,
        organizationId: ORG, purpose: 'assisted_settlement' }, headers: { eventId: ev, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } });
      expect((await one(`SELECT status FROM refund_case WHERE id = $1`, [caseId])).status).toBe('completed');
      const refunded = await lose(s.paymentId, Number(s.inv.total));
      expect(await recovery().visit(refunded)).toBe('review');
      expect(await reviewOf(refunded)).toEqual({ reason: 'refund_completed' });
      // a direct purchase lost in full: reversed by S6e-D, never a recovery obligation or review
      const d = await directPurchase('b2');
      const id = randomUUID();
      const dd = randomUUID();
      await t.bus.deliver({ id, name: 'payment.dispute.lost', payload: { disputeId: dd, paymentId: d.paymentId, paymentRequestId: randomUUID(), producer: 'billing-service', organizationId: null,
        purpose: 'direct_purchase', amount: d.amount, currency: 'TND', lostAt: new Date().toISOString(), chargeback: { factId: randomUUID(), amount: d.amount, currency: 'TND' }, liveMode: false,
      }, headers: { eventId: id, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } } as never);
      await losses().drainOnce();
      await recovery().drainOnce();
      expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [dd])).toBe(0);
      expect(await count(`SELECT count(*) AS n FROM recovery_review WHERE "disputeId" = $1`, [dd])).toBe(0);
      expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" IN ($1, $2)`, [partial.disputeId, refunded])).toBe(0);
      expect((await restrictions()).filter((x) => x.kind === 'T3')).toEqual([]);
      expect(await recovery().visit(partial.disputeId)).toBe('already'); // once
      expect((await reviewAudit(refunded)).map((x) => [x.payload.changes, x.payload.companyId])).toEqual([[{ assistance_request_id: r.id, reason: 'refund_completed' }, undefined]]);
      // no-op and replay: a revisit and a drain add no review and no second intent; a direct purchase is never reviewed or audited as one
      await recovery().drainOnce();
      expect([(await reviewAudit(partial.disputeId)).length, (await reviewAudit(refunded)).length, (await reviewAudit(dd)).length]).toEqual([1, 1, 0]);
    });

    it('Core V2 DO-64 A4 (package 3): a review whose audit intent fails is rolled back with it (no review, no T3, no obligation); the next visit records both once', async () => {
      const partial = await assistedLoss({ partial: true });
      const writer = t.app.get(BillingAudit);
      const real = writer.record.bind(writer);
      const failing = vi.spyOn(writer, 'record').mockImplementation(async (q, action, fact, ctx) => {
        if (action === 'recovery_review.recorded') throw new Error('audit intent refused');
        return real(q, action as never, fact as never, ctx);
      });
      try {
        await expect(recovery().visit(partial.disputeId)).rejects.toThrow('audit intent refused');
      } finally {
        failing.mockRestore();
      }
      expect([await reviewOf(partial.disputeId), (await audit(partial.disputeId)).length,
        await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [partial.disputeId])]).toEqual([undefined, 0, 0]);
      expect(await recovery().visit(partial.disputeId)).toBe('review');
      expect(await reviewOf(partial.disputeId)).toEqual({ reason: 'partial_chargeback' });
      expect((await audit(partial.disputeId)).map((x) => x.name)).toEqual(['audit.recovery_review.recorded']);
      expect((await restrictions()).filter((x) => x.kind === 'T3')).toEqual([]);
      // the review and its intent were written by ONE transaction: both default to now(), the transaction's start (another transaction, another instant)
      expect((await admin.query(`SELECT r."recordedAt" = x."occurredAt" AS same FROM recovery_review r JOIN outbox x ON x.name = 'audit.recovery_review.recorded'
        AND x.payload->'resource'->>'id' = r."disputeId"::text WHERE r."disputeId" = $1`, [partial.disputeId])).rows).toEqual([{ same: true }]);
    });

    it('the database: only the full verified loss of this Organization\'s assisted purchase, for its base; one per loss; immutable except its recovery', async () => {
      const partial = await assistedLoss({ partial: true });
      const f = await one(`SELECT e."purchaseId", s."assistanceRequestId", a."organizationId", a."platformId", a."baseAmount", a.currency FROM dispute_loss_effect e
        JOIN subscription_purchase s ON s.id = e."purchaseId" JOIN assistance_request a ON a.id = s."assistanceRequestId" WHERE e."disputeId" = $1`, [partial.disputeId]);
      const insert = (disputeId: string, base: number, organizationId = f.organizationId) => admin.query(`INSERT INTO recovery_obligation ("disputeId", "assistanceRequestId", "purchaseId", "organizationId", "companyId", "platformId", "baseAmount", currency)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'TND')`, [disputeId, f.assistanceRequestId, f.purchaseId, organizationId, COMPANY, f.platformId, base]);
      await expect(insert(partial.disputeId, 6100)).rejects.toMatchObject({ constraint: 'recovery_obligation_full_loss' });
      const full = await assistedLoss();
      const g = await one(`SELECT e."purchaseId" FROM dispute_loss_effect e WHERE e."disputeId" = $1`, [full.disputeId]);
      const insertFull = (base: number, organizationId: string) => admin.query(`INSERT INTO recovery_obligation ("disputeId", "assistanceRequestId", "purchaseId", "organizationId", "companyId", "platformId", "baseAmount", currency)
        SELECT $1, s."assistanceRequestId", s.id, $3, $4, a."platformId", $2, 'TND' FROM subscription_purchase s JOIN assistance_request a ON a.id = s."assistanceRequestId" WHERE s.id = $5`,
      [full.disputeId, base, organizationId, COMPANY, g.purchaseId]);
      await expect(insertFull(6500, ORG)).rejects.toMatchObject({ constraint: 'recovery_obligation_base' }); // base + fee refused
      await expect(insertFull(6100, ORG2)).rejects.toMatchObject({ constraint: 'recovery_obligation_basis' });
      expect(await recovery().visit(full.disputeId)).toBe('opened');
      await expect(insertFull(6100, ORG)).rejects.toThrow(); // one per loss
      const o = await obligationOf(full.disputeId);
      await expect(admin.query(`UPDATE recovery_obligation SET "baseAmount" = 1 WHERE id = $1`, [o.id])).rejects.toMatchObject({ constraint: 'recovery_obligation_immutable' });
      await expect(admin.query(`UPDATE recovery_obligation SET status = 'recovered' WHERE id = $1`, [o.id])).rejects.toMatchObject({ constraint: 'recovery_obligation_recovered' });
      await expect(admin.query(`DELETE FROM recovery_obligation WHERE id = $1`, [o.id])).rejects.toThrow();
      expect(await recovery().visit(partial.disputeId)).toBe('review');
      await expect(admin.query(`DELETE FROM recovery_review WHERE "disputeId" = $1`, [partial.disputeId])).rejects.toThrow();
      await expect(admin.query(`UPDATE recovery_review SET reason = 'refund_completed' WHERE "disputeId" = $1`, [partial.disputeId])).rejects.toThrow();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────── authority (R6F-1)

  describe('authority (R6F-1)', () => {
    it('the Organization\'s administrator reads and settles; the beneficiary, a member, another Organization and the Owner\'s user identity cannot; revocation is live', async () => {
      const o = await opened();
      expect((await readRecovery(o.obligationId)).status).toBe(200);
      expect((await readRecovery(o.obligationId, 'b1')).status).toBe(403); // the beneficiary (the S5b rule: operation_not_permitted)
      expect((await readRecovery(o.obligationId, 'm1')).status).toBe(404);
      expect((await readRecovery(o.obligationId, 'a2')).status).toBe(404); // another Organization's administrator
      expect((await readRecovery(o.obligationId, 'owner')).status).toBe(404); // an Owner tier is never an Organization actor
      expect((await settleRecovery(o.obligationId, 'owner')).status).toBe(404);
      expect((await settleRecovery(o.obligationId, null)).status).toBe(401);
      expect((await settleRecovery(o.obligationId, producer.token)).status).toBe(401); // a service token is never a human
      expect((await readRecovery(randomUUID())).status).toBe(404);
      identities.set('a1', { id: U.a1, adminTier: null, isActive: true, memberships: [membership(ORG)] }); // revoked
      expect((await settleRecovery(o.obligationId)).status).toBe(404);
      expect(await count(`SELECT count(*) AS n FROM recovery_settlement_channel WHERE "obligationId" = $1`, [o.obligationId])).toBe(0);
    });

    it('an administrator who is the beneficiary of the assisted purchase is refused (403); the Owner reads but never settles or confirms', async () => {
      const o = await opened({ beneficiary: 'admin-beneficiary' });
      expect((await settleRecovery(o.obligationId, 'admin-beneficiary')).status).toBe(403);
      expect((await readRecovery(o.obligationId, 'admin-beneficiary')).status).toBe(403);
      const r = await ownerRead(o.obligationId);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ id: o.obligationId, baseAmount: 6100, recovered: 0, outstanding: 6100, currency: 'TND', status: 'open', payments: [], channels: [], surpluses: [] });
      expect((await ownerRead(o.obligationId, 'foreign-owner-tok')).status).toBe(404);
      expect((await ownerRead(o.obligationId, 'operator-tok')).status).toBe(403);
      expect((await ownerRead(o.obligationId, 'member-tok')).status).toBe(403);
      expect((await send(request(server()).post(`/billing/admin/recovery-obligations/${o.obligationId}/settlement`), 'owner-tok', key()).send()).status).toBe(404); // no Owner route
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────── settlement (R6F-2)

  describe('settlement (BIL-29; R6F-2)', () => {
    it('one invoice for the outstanding principal, routed recovery_settlement with no entitlement; one open or uncertain channel; replays; T3 never blocks it', async () => {
      const overdue = await collected({ beneficiary: 'b2' }); // before T3 exists (T3 refuses new requests)
      const o = await opened();
      // T1 composes with T3: the other request of the same Organization is now overdue
      await expireDeadline(overdue.id);
      expect((await restrictions()).map((r) => r.kind)).toEqual(['T1', 'T3']);
      const idem = key();
      const s = await settleRecovery(o.obligationId, 'a1', idem);
      expect(s.status, JSON.stringify(s.body)).toBe(201);
      expect(s.body).toEqual({ invoiceId: expect.any(String), paymentRequestId: expect.any(String), paymentId: null, amount: 6100 });
      const replay = await settleRecovery(o.obligationId, 'a1', idem);
      expect([replay.status, replay.headers['idempotent-replayed'], replay.body]).toEqual([201, 'true', s.body]);
      const inv = await one(`SELECT i.producer, i."payerType", i."payerId", i."organizationId", i.total::int, i.currency, i.status, e.purpose, e.target, e."recoveryObligationId", e."productId", e."beneficiaryUserId"
        FROM invoice i JOIN invoice_entitlement e ON e."invoiceId" = i.id WHERE i.id = $1`, [s.body.invoiceId]);
      expect(inv).toEqual({ producer: 'billing-recovery', payerType: 'organization', payerId: ORG, organizationId: ORG, total: 6100, currency: 'TND', status: 'open',
        purpose: 'recovery_settlement', target: 'none', recoveryObligationId: o.obligationId, productId: null, beneficiaryUserId: null });
      expect((await settleRecovery(o.obligationId)).body).toMatchObject({ code: 'settlement_channel_open' });
      expect((await settleRecovery(o.obligationId, 'a1', key(), { amount: 1 })).body).toMatchObject({ code: 'invalid_recovery_request' });
      // Payment's acceptance is not a recovery: the request is requested, nothing recorded, T3 stays
      await accepted(s.body.paymentRequestId);
      expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "obligationId" = $1`, [o.obligationId])).toBe(0);
      expect((await restrictions()).map((r) => r.kind)).toEqual(['T1', 'T3']);
      expect((await settleRecovery(o.obligationId)).status).toBe(409); // still uncertain
    });

    it('Payment\'s failure frees the channel (no recovery); its verified success recovers the base once, clears T3 exactly once; no entitlement effect, no event', async () => {
      const o = await opened();
      const purchasesBefore = await count(`SELECT count(*) AS n FROM subscription_purchase`);
      const c1 = (await settleRecovery(o.obligationId)).body;
      expect(c1.paymentRequestId, JSON.stringify(c1)).toBeDefined();
      await recoveryEvent(c1.paymentRequestId, 'payment.failed');
      expect((await readRecovery(o.obligationId)).body).toMatchObject({ outstanding: 6100, status: 'open', payments: [] });
      const c2 = await settleRecovery(o.obligationId);
      expect(c2.status).toBe(201);
      const ok = await recoveryEvent(c2.body.paymentRequestId);
      const r = (await readRecovery(o.obligationId)).body;
      expect(r).toMatchObject({ baseAmount: 6100, recovered: 6100, outstanding: 0, status: 'recovered', surpluses: [] });
      expect(r.payments).toEqual([expect.objectContaining({ paymentRequestId: c2.body.paymentRequestId, amount: 6100, principalAmount: 6100, surplusAmount: 0 })]);
      expect(r.channels.map((c: Row) => [c.paymentRequestStatus, c.active])).toEqual([['failed', false], ['paid', false]]);
      expect(await restrictions()).toEqual([]);
      expect((await auditNames(o.obligationId)).sort()).toEqual(['audit.recovery_obligation.opened', 'audit.recovery_obligation.recovered', 'audit.recovery_payment.recorded']); // one transaction: one timestamp
      // Core V2 DO-64 package 3 (D-4; F7 gated): recovered stays version 1 with no Company
      expect((await audit(o.obligationId)).filter((x) => x.name === 'audit.recovery_obligation.recovered').map((x) => [x.eventVersion, x.payload.companyId])).toEqual([[1, undefined]]);
      const rec = (await audit(o.obligationId)).find((x) => x.name === 'audit.recovery_payment.recorded')!;
      expect([rec.payload.actor, rec.payload.changes]).toEqual([{ type: 'system', id: 'payment_event_consumer' }, { payment_request_id: c2.body.paymentRequestId, recovered_amount: 6100, surplus_amount: 0 }]);
      // redelivery: nothing more
      const inv = await one(`SELECT * FROM invoice WHERE id = $1`, [c2.body.invoiceId]);
      await t.bus.deliver(ok.envelope);
      expect(inv.status).toBe('paid');
      expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "obligationId" = $1`, [o.obligationId])).toBe(1);
      expect((await settleRecovery(o.obligationId)).body).toMatchObject({ code: 'recovery_obligation_closed' });
      expect(await count(`SELECT count(*) AS n FROM subscription_purchase`)).toBe(purchasesBefore); // no entitlement effect
      expect((await entitlement(U.b1, o.productId).expect(200)).body.valid).toBe(true);
      expect(await domainEvents()).toBe(0);
    });

    it('concurrent settlements open one channel; the database refuses a second channel, another amount, another invoice, and a recovery payment without a verified success', async () => {
      const l2 = await assistedLoss({ beneficiary: 'b2' }); // before T3 exists
      const o = await opened();
      const outs = await Promise.all(Array.from({ length: 6 }, () => settleRecovery(o.obligationId)));
      expect(outs.filter((r) => r.status === 201)).toHaveLength(1);
      expect(outs.filter((r) => r.status === 409).every((r) => r.body.code === 'settlement_channel_open')).toBe(true);
      const c = await one(`SELECT * FROM recovery_settlement_channel WHERE "obligationId" = $1`, [o.obligationId]);
      await expect(admin.query(`INSERT INTO recovery_settlement_channel ("obligationId", "invoiceId", amount, "startedBy") VALUES ($1, $2, 6100, $3)`, [o.obligationId, c.invoiceId, U.a1]))
        .rejects.toMatchObject({ constraint: 'settlement_channel_open' });
      await expect(admin.query(`UPDATE recovery_settlement_channel SET amount = 1 WHERE id = $1`, [c.id])).rejects.toMatchObject({ constraint: 'recovery_channel_immutable' });
      await expect(admin.query(`INSERT INTO recovery_payment ("obligationId", "invoiceId", "paymentRequestId", "receiptId", amount, currency, "principalAmount", "surplusAmount")
        SELECT $1, $2, $3, (SELECT id FROM payment_event_receipt LIMIT 1), 6100, 'TND', 0, 0`, [o.obligationId, c.invoiceId, c.paymentRequestId])).rejects.toMatchObject({ constraint: 'recovery_payment_verified' });
      // a recovery invoice can never route a Personal entitlement or become a recovery for another obligation
      expect(await recovery().visit(l2.disputeId)).toBe('opened');
      const other = { obligationId: (await obligationOf(l2.disputeId)).id as string };
      await expect(admin.query(`INSERT INTO recovery_settlement_channel ("obligationId", "invoiceId", amount, "startedBy") VALUES ($1, $2, 6100, $3)`, [other.obligationId, c.invoiceId, U.a1]))
        .rejects.toThrow();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────── surplus (R6F-5)

  describe('surplus (R6F-5; the late success is Payment\'s real event since S6h-B)', () => {
    it('a late verified success after recovery is entirely surplus owed to the Organization: never revenue, never offset, never re-opens T3', async () => {
      const s = await surplusFixture();
      expect(s.surplusAmount).toBe(6100);
      const r = (await readRecovery(s.obligationId)).body;
      expect(r).toMatchObject({ recovered: 6100, outstanding: 0, status: 'recovered' });
      expect(r.surpluses).toEqual([expect.objectContaining({ id: s.surplusId, amount: 6100, status: 'owed_to_organization' })]);
      expect(r.payments.map((p: Row) => [p.principalAmount, p.surplusAmount])).toEqual([[6100, 0], [0, 6100]]);
      expect(await restrictions()).toEqual([]); // R-5
      expect(await auditNames(s.surplusId)).toEqual(['audit.recovery_surplus.recorded']);
      expect(await domainEvents()).toBe(0);
    });

    it('Path A: the Owner refunds an entirely-surplus payment through the refund machinery; the completed refund resolves the surplus once', async () => {
      const s = await surplusFixture();
      expect((await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId: s.surplusPaymentId, reason: 'customer_request' })).body)
        .toMatchObject({ code: 'refund_not_eligible' }); // its reason is recovery_surplus
      const open = await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId: s.surplusPaymentId, reason: 'recovery_surplus' });
      expect(open.status, JSON.stringify(open.body)).toBe(201);
      expect(open.body).toMatchObject({ eligibility: 'recovery_surplus', amount: 6100, organizationId: ORG });
      // Path B is closed while Path A is in progress
      expect((await recordExternal(s.surplusId, externalProof(s))).body).toMatchObject({ code: 'surplus_not_owed' });
      await send(request(server()).post(`/billing/admin/refund-cases/${open.body.id}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') }).expect(201);
      const att = await one(`SELECT id FROM refund_authorization_relay WHERE "refundCaseId" = $1`, [open.body.id]);
      const ev = randomUUID();
      await t.bus.deliver({ id: ev, name: 'refund.case_completed', payload: { refundCaseId: open.body.id, refundAuthorizationId: randomUUID(), refundAttemptId: att.id, paymentId: s.surplusPaymentId,
        paymentRequestId: s.surplusPaymentRequestId, producer: 'billing-service', approvedAmount: 6100, currency: 'TND', completedAt: new Date().toISOString(), liveMode: false,
        organizationId: ORG, purpose: 'recovery_settlement' }, headers: { eventId: ev, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } });
      await t.app.get(RefundEffectService).drainOnce();
      expect(await one(`SELECT outcome, reason FROM refund_case_effect WHERE "refundCaseId" = $1`, [open.body.id])).toEqual({ outcome: 'none', reason: 'recovery_surplus_refunded' });
      expect((await readRecovery(s.obligationId)).body.surpluses).toEqual([expect.objectContaining({ id: s.surplusId, status: 'resolved', refundCaseId: open.body.id })]);
      const resolved = (await audit(s.surplusId)).filter((x) => x.name === 'audit.recovery_surplus.resolved');
      expect(resolved.map((x) => [x.payload.actor, x.payload.changes])).toEqual([[{ type: 'system', id: 'refund_effect_worker' }, { method: 'full_refund', refund_case_id: open.body.id }]]);
      await t.app.get(RefundEffectService).drainOnce();
      expect(await count(`SELECT count(*) AS n FROM recovery_surplus_refund WHERE "surplusId" = $1`, [s.surplusId])).toBe(1);
      expect((await recordExternal(s.surplusId, externalProof(s))).body).toMatchObject({ code: 'surplus_not_owed' });
    });

    it('G6-C2 (5a): Path A applies nothing when the refund case\'s Company is not the obligation\'s; kept for review, never rewritten', async () => {
      const s = await surplusFixture();
      // a caller cannot supply a Company: the open contract refuses the field (the case's Company is derived from the invoice seller)
      const forged = await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId: s.surplusPaymentId, reason: 'recovery_surplus', companyId: randomUUID() });
      expect(forged.status).toBe(400);
      expect(forged.body).toMatchObject({ code: 'invalid_refund_request' });
      const open = await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId: s.surplusPaymentId, reason: 'recovery_surplus' });
      expect(open.status, JSON.stringify(open.body)).toBe(201);
      await send(request(server()).post(`/billing/admin/refund-cases/${open.body.id}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') }).expect(201);
      const att = await one(`SELECT id FROM refund_authorization_relay WHERE "refundCaseId" = $1`, [open.body.id]);
      const ev = randomUUID();
      await t.bus.deliver({ id: ev, name: 'refund.case_completed', payload: { refundCaseId: open.body.id, refundAuthorizationId: randomUUID(), refundAttemptId: att.id, paymentId: s.surplusPaymentId,
        paymentRequestId: s.surplusPaymentRequestId, producer: 'billing-service', approvedAmount: 6100, currency: 'TND', completedAt: new Date().toISOString(), liveMode: false,
        organizationId: ORG, purpose: 'recovery_settlement' }, headers: { eventId: ev, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } });
      // TEST FIXTURE: an inconsistent ownership no S6f path produces (the obligation's Company is immutable, so the case's is changed instead)
      const other = randomUUID();
      await backdate(open.body.id, `UPDATE refund_case SET "companyId" = $2 WHERE id = $1`, [other]);
      expect(await t.app.get(RefundEffectService).apply(open.body.id)).toEqual({ kind: 'review', reason: 'surplus_company_mismatch' });
      // a retry re-checks and fails closed again; a later pass never applies it
      expect(await t.app.get(RefundEffectService).apply(open.body.id)).toEqual({ kind: 'review', reason: 'surplus_company_mismatch' });
      expect(await one(`SELECT state, reason FROM refund_case_effect_attempt WHERE "refundCaseId" = $1`, [open.body.id])).toEqual({ state: 'review', reason: 'surplus_company_mismatch' });
      expect(await count(`SELECT count(*) AS n FROM refund_case_effect WHERE "refundCaseId" = $1`, [open.body.id])).toBe(0);
      expect(await count(`SELECT count(*) AS n FROM recovery_surplus_refund WHERE "surplusId" = $1`, [s.surplusId])).toBe(0);
      expect((await readRecovery(s.obligationId)).body.surpluses).toEqual([expect.objectContaining({ id: s.surplusId, status: 'owed_to_organization' })]);
      expect((await audit(s.surplusId)).filter((x) => x.name === 'audit.recovery_surplus.resolved')).toEqual([]);
      expect((await one(`SELECT "companyId" FROM refund_case WHERE id = $1`, [open.body.id])).companyId).toBe(other); // nothing rewritten
    });

    it('Path A refuses a mixed payment (principal and surplus) and a payment that recovered principal; the database agrees', async () => {
      const s = await surplusFixture();
      const principal = await one(`SELECT pr."paymentId", pr.id FROM recovery_payment p JOIN payment_request pr ON pr.id = p."paymentRequestId" WHERE p."obligationId" = $1 AND p."principalAmount" > 0`, [s.obligationId]);
      expect((await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId: principal.paymentId, reason: 'recovery_surplus' })).body)
        .toMatchObject({ code: 'refund_not_eligible' });
      expect((await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId: principal.paymentId, reason: 'customer_request' })).body)
        .toMatchObject({ code: 'refund_not_eligible' });
      // TEST FIXTURE: a mixed recovery payment (no S6f path produces one) is never refundable as surplus
      await backdate(s.surplusPaymentRequestId, `UPDATE recovery_payment SET "principalAmount" = 100, "surplusAmount" = 6000 WHERE "paymentRequestId" = $1`);
      expect((await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId: s.surplusPaymentId, reason: 'recovery_surplus' })).body)
        .toMatchObject({ code: 'refund_not_eligible' });
      await backdate(s.surplusPaymentRequestId, `UPDATE recovery_payment SET "principalAmount" = 0, "surplusAmount" = 6100 WHERE "paymentRequestId" = $1`);
    });

    it('Path B: the Owner records an external repayment (File evidence, a dedicated receipt); only the receiving Organization\'s administrator resolves it', async () => {
      const s = await surplusFixture();
      expect((await confirmSurplus(s.surplusId)).body).toMatchObject({ code: 'surplus_not_evidenced' }); // Owner assertion is required first, and never enough
      const proof = externalProof(s);
      const r = await recordExternal(s.surplusId, proof);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body).toEqual({ surplusId: s.surplusId, status: 'external_execution_evidenced' });
      expect((await recordExternal(s.surplusId, proof)).status).toBe(200); // the same record: answered, not consumed again
      expect((await readRecovery(s.obligationId)).body.surpluses[0]).toMatchObject({ status: 'external_execution_evidenced' });
      // never a provider fact; never Path A after Path B
      expect((await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId: s.surplusPaymentId, reason: 'recovery_surplus' })).body)
        .toMatchObject({ code: 'refund_not_eligible' });
      // the Owner (user identity) and the beneficiary cannot confirm; the administrator does, once
      expect((await confirmSurplus(s.surplusId, 'owner')).status).toBe(404);
      expect((await confirmSurplus(s.surplusId, 'b1')).status).toBe(403); // the beneficiary
      expect((await confirmSurplus(s.surplusId, 'a2')).status).toBe(404);
      const idem = key();
      const c = await confirmSurplus(s.surplusId, 'a1', idem);
      expect([c.status, c.body]).toEqual([200, { surplusId: s.surplusId, status: 'resolved' }]);
      expect((await confirmSurplus(s.surplusId, 'a1', idem)).headers['idempotent-replayed']).toBe('true');
      expect((await confirmSurplus(s.surplusId, 'a1')).status).toBe(200); // a new key: already confirmed, nothing more
      expect(await auditNames(s.surplusId)).toEqual(['audit.recovery_surplus.recorded', 'audit.recovery_surplus.resolved', 'audit.recovery_surplus.recipient_confirmed']);
      const resolved = (await audit(s.surplusId)).find((x) => x.name === 'audit.recovery_surplus.resolved')!;
      expect([resolved.payload.actor.type, resolved.payload.actor.id, resolved.payload.changes]).toEqual(['user', U.owner, { method: 'external_execution_evidenced', file_id: proof.fileId }]);
      expect((await readRecovery(s.obligationId)).body.surpluses[0]).toMatchObject({ status: 'resolved' });
      expect(JSON.stringify(await admin.query(`SELECT * FROM recovery_surplus_external`).then((x) => x.rows))).not.toContain(proof.receiptSecret); // never stored
    });

    it('Path B refuses: wrong evidence, a receipt for another amount, Organization or Owner, a non-Owner, File or Auth unavailable; nothing is written', async () => {
      const s = await surplusFixture();
      const none = async () => expect(await count(`SELECT count(*) AS n FROM recovery_surplus_external WHERE "surplusId" = $1`, [s.surplusId])).toBe(0);
      expect((await recordExternal(s.surplusId, externalProof(s, { grant: { purpose: 'fraud_evidence' } }))).body).toMatchObject({ code: 'surplus_evidence_invalid' });
      expect((await recordExternal(s.surplusId, externalProof(s, { grant: { caseRef: randomUUID() } }))).body).toMatchObject({ code: 'surplus_evidence_invalid' });
      expect((await recordExternal(s.surplusId, externalProof(s, { binding: { amount: 6000 } }))).body).toMatchObject({ code: 'recovery_authorization_refused' });
      expect((await recordExternal(s.surplusId, externalProof(s, { binding: { organizationId: ORG2 } }))).body).toMatchObject({ code: 'recovery_authorization_refused' });
      expect((await recordExternal(s.surplusId, externalProof(s, { issuer: randomUUID() }))).body).toMatchObject({ code: 'recovery_authorization_refused' });
      expect((await recordExternal(s.surplusId, { ...externalProof(s), receiptSecret: 'short' })).body).toMatchObject({ code: 'invalid_recovery_request' });
      expect((await recordExternal(s.surplusId, { ...externalProof(s), kind: 'full_refund' })).body).toMatchObject({ code: 'invalid_recovery_request' });
      expect((await recordExternal(s.surplusId, externalProof(s), 'foreign-owner-tok')).status).toBe(404);
      expect((await recordExternal(s.surplusId, externalProof(s), 'operator-tok')).status).toBe(403);
      expect((await recordExternal(s.surplusId, externalProof(s), 'member-tok')).status).toBe(403);
      fraudFiles.down = true;
      expect((await recordExternal(s.surplusId, externalProof(s))).body).toMatchObject({ code: 'surplus_evidence_unavailable' });
      fraudFiles.down = false;
      fraudAuth.down = true;
      const pending = externalProof(s);
      expect((await recordExternal(s.surplusId, pending)).body).toMatchObject({ code: 'recovery_authorization_unresolved' });
      await none();
      fraudAuth.down = false;
      expect((await recordExternal(s.surplusId, pending)).status).toBe(201); // the same request, repeated
    });

    it('concurrent records consume once; the database refuses self-confirmation, a second path, and keeps every surplus row append-only', async () => {
      const s = await surplusFixture();
      const proof = externalProof(s);
      const outs = await Promise.all(Array.from({ length: 12 }, () => recordExternal(s.surplusId, proof)));
      expect(outs.filter((r) => r.status === 201)).toHaveLength(1);
      expect(outs.map((r) => r.status).sort((a, b) => a - b), JSON.stringify(outs.map((r) => r.body))).toEqual([...Array.from({ length: 11 }, () => 200), 201]);
      expect((await auditNames(s.surplusId)).filter((n) => n === 'audit.recovery_surplus.resolved')).toHaveLength(1);
      await expect(admin.query(`INSERT INTO recovery_surplus_confirmation ("surplusId", "confirmedByUserId") VALUES ($1, $2)`, [s.surplusId, U.owner]))
        .rejects.toMatchObject({ constraint: 'recovery_surplus_self_confirmation' });
      await expect(admin.query(`UPDATE recovery_surplus SET amount = 1 WHERE id = $1`, [s.surplusId])).rejects.toThrow();
      await expect(admin.query(`DELETE FROM recovery_surplus_external WHERE "surplusId" = $1`, [s.surplusId])).rejects.toThrow();
      await expect(admin.query(`UPDATE recovery_payment SET amount = 1 WHERE "obligationId" = $1`, [s.obligationId])).rejects.toThrow();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────── Core V2 S6h-B

  describe('Core V2 S6h-B: late successes, real surplus, FinancialLoss, write-off and reconciliation cases (R6H-1 to R6H-12)', () => {
    const reconcile = () => t.app.get(ReconciliationService).drainOnce();
    /** Payment's verified final loss of a DIRECT purchase (its effect, a reversal, has no reason code), applied by the dispute-loss worker. */
    const loseDirect = async (paymentId: string, amount: number, chargeback = amount) => {
      const id = randomUUID();
      const disputeId = randomUUID();
      await t.bus.deliver({ id, name: 'payment.dispute.lost', payload: {
        disputeId, paymentId, paymentRequestId: randomUUID(), producer: 'billing-service', organizationId: null, purpose: 'direct_purchase', amount, currency: 'TND',
        lostAt: new Date().toISOString(), chargeback: { factId: randomUUID(), amount: chargeback, currency: 'TND' }, liveMode: false,
      }, headers: { eventId: id, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } } as never);
      await losses().drainOnce();
      return disputeId;
    };
    /** Payment's `payment.late_success.recorded` for one of Billing's payment requests, as Payment emits it (verified consumer). */
    const lateEvent = async (paymentRequestId: string, paymentId: string, o: { factId?: string; lateSuccessId?: string; status?: string; amount?: number; purpose?: string; currency?: string } = {}) => {
      const pr = await one(`SELECT pr.amount::int AS amount, trim(pr.currency) AS currency, i."organizationId" FROM payment_request pr JOIN invoice i ON i.id = pr."invoiceId" WHERE pr.id = $1`, [paymentRequestId]);
      const lateSuccessId = o.lateSuccessId ?? randomUUID();
      const factId = o.factId ?? randomUUID();
      const id = randomUUID();
      paymentFacts.set(factId, { paymentId, amount: o.amount ?? pr.amount, currency: o.currency ?? pr.currency, paymentStatus: o.status ?? 'failed' });
      const envelope = { id, name: 'payment.late_success.recorded', payload: {
        lateSuccessId, paymentId, paymentRequestId, producer: 'billing-service', organizationId: pr.organizationId, purpose: o.purpose ?? 'recovery_settlement', attemptId: randomUUID(),
        factId, amount: o.amount ?? pr.amount, currency: o.currency ?? pr.currency, paymentStatus: o.status ?? 'failed', recordedAt: new Date().toISOString(), liveMode: false,
      }, headers: { eventId: id, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } } as EventEnvelope;
      await t.bus.deliver(envelope);
      return { lateSuccessId, factId, envelope };
    };
    const asItem = (kind: PaymentItemKind, i: Partial<PaymentItem> & { paymentId: string }): PaymentItem =>
      ({ kind, id: randomUUID(), factId: null, amount: null, currency: null, detail: {}, at: new Date().toISOString(), ...i });
    const put = (i: PaymentItem) => {
      // a late success Payment states is of its own recorded capture fact (S0-C11 item 6)
      if (i.kind === 'late_success' && i.factId && i.amount !== null && i.currency !== null) {
        paymentFacts.set(i.factId, { paymentId: i.paymentId, amount: i.amount, currency: i.currency, paymentStatus: typeof i.detail.paymentStatus === 'string' ? i.detail.paymentStatus : 'failed' });
      }
      return paymentItems.items.set(i.kind, [...(paymentItems.items.get(i.kind) ?? []), i]);
    };
    const cases = (q = '', bearer = 'owner-tok') => send(request(server()).get(`/billing/admin/reconciliation-cases${q}`), bearer, null);
    const caseOf = (type: string, evidence: string) => one(`SELECT c.*, r.kind AS resolution FROM reconciliation_case c LEFT JOIN reconciliation_case_resolution r ON r."caseId" = c.id
      WHERE c."caseType" = $1 AND c."evidenceKey" = $2`, [type, evidence]);
    const recoveredAudits = (obligationId: string) => count(`SELECT count(*) AS n FROM outbox WHERE name = 'audit.recovery_obligation.recovered' AND payload->'resource'->>'id' = $1`, [obligationId]);
    const writeOffReceipt = (o: { obligationId: string }, over: Record<string, unknown> = {}, issuer: string = U.owner) => {
      const secret = randomBytes(32).toString('base64url');
      fraudAuth.issued.set(secret, { id: randomUUID(), issuer, binding: { operation: 'recovery_write_off', audience: 'billing-service', companyId: COMPANY, obligationId: o.obligationId,
        organizationId: ORG, amount: 6100, currency: 'TND', ...over } });
      return secret;
    };
    const writeOff = (obligationId: string, secret: string, bearer = 'owner-tok') =>
      send(request(server()).post(`/billing/admin/recovery-obligations/${obligationId}/write-off`), bearer, null).send({ receiptSecret: secret });
    /** An ordinary refund of a direct purchase, completed by Payment's verified completion (S6a to S6c), and its S6d effect. */
    const completeRefund = async (paymentId: string) => {
      const c = (await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId, reason: 'customer_request' })).body;
      await send(request(server()).post(`/billing/admin/refund-cases/${c.id}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') }).expect(201);
      const att = await one(`SELECT id FROM refund_authorization_relay WHERE "refundCaseId" = $1`, [c.id]);
      const ev = randomUUID();
      await t.bus.deliver({ id: ev, name: 'refund.case_completed', payload: { refundCaseId: c.id, refundAuthorizationId: randomUUID(), refundAttemptId: att.id, paymentId,
        paymentRequestId: randomUUID(), producer: 'billing-service', approvedAmount: c.amount, currency: 'TND', completedAt: new Date().toISOString(), liveMode: false,
        organizationId: null, purpose: 'direct_purchase' }, headers: { eventId: ev, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } });
      await t.app.get(RefundEffectService).drainOnce();
      return c.id as string;
    };

    it('Core V2 S0-C9: a late-capture loss of a late success counted as a RECOVERY payment has no purchase effect and is kept for review, never silently closed', async () => {
      const o = await opened();
      const c1 = (await settleRecovery(o.obligationId)).body;
      const failed = await recoveryEvent(c1.paymentRequestId, 'payment.failed');
      const factId = randomUUID();
      expect(await s6hLateSuccess(c1.paymentRequestId, failed.paymentId, factId)).toBe('recovery');
      const amount = Number((await one(`SELECT amount FROM payment_request WHERE id = $1`, [c1.paymentRequestId])).amount);
      const id = randomUUID();
      const disputeId = randomUUID();
      await t.bus.deliver({ id, name: 'payment.dispute.lost', payload: {
        disputeId, paymentId: failed.paymentId, paymentRequestId: c1.paymentRequestId, producer: 'billing-service', organizationId: ORG, purpose: 'recovery_settlement', amount,
        currency: 'TND', lostAt: new Date().toISOString(), chargeback: { factId: randomUUID(), amount, currency: 'TND' }, liveMode: false, captureFactId: factId, captureBasis: 'late_capture',
      }, headers: { eventId: id, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } } as never);
      expect(await losses().apply(disputeId)).toEqual({ kind: 'review', reason: 'recovery_payment_capture' });
      expect(await one(`SELECT 1 AS x FROM dispute_loss_effect WHERE "disputeId" = $1`, [disputeId])).toBeUndefined();
      expect(await recovery().visit(disputeId)).toBe('already');
    });

    it('CERTIFICATION: A undecided blocks a second attempt; A fails, B recovers the base (T3 clears once); A\'s verified LATE success is counted once, as surplus', async () => {
      const o = await opened();
      expect(await restrictions()).toEqual([{ kind: 'T3', sourceId: o.obligationId }]);
      const cA = (await settleRecovery(o.obligationId)).body;
      // A is undecided: the frozen one-open-or-uncertain-channel rule refuses any second attempt (never bypassed to build this test)
      expect((await settleRecovery(o.obligationId)).body).toMatchObject({ code: 'settlement_channel_open' });
      const failedA = await recoveryEvent(cA.paymentRequestId, 'payment.failed'); // A definitively closed (Payment's verified failure)
      const cB = (await settleRecovery(o.obligationId)).body;
      expect(cB.amount ?? 6100).toBe(6100);
      await recoveryEvent(cB.paymentRequestId);
      expect((await obligationOf(o.disputeId)).status).toBe('recovered');
      expect(await restrictions()).toEqual([]);
      // Payment later verifies A's success after A's finality: never a payment.succeeded; the request stays failed; counted once, as surplus
      const late = await lateEvent(cA.paymentRequestId, failedA.paymentId);
      expect((await one(`SELECT status FROM payment_request WHERE id = $1`, [cA.paymentRequestId])).status).toBe('failed');
      expect(await one(`SELECT "principalAmount"::int AS p, "surplusAmount"::int AS s FROM recovery_payment WHERE "lateSuccessId" = $1`, [late.lateSuccessId])).toEqual({ p: 0, s: 6100 });
      // the same verified success again, by every channel: the event redelivered, Payment's read, another statement of the same provider fact
      await t.bus.deliver(late.envelope);
      put(asItem('late_success', { id: late.lateSuccessId, paymentId: failedA.paymentId, factId: late.factId, amount: 6100, currency: 'TND', detail: { paymentStatus: 'failed' } }));
      await reconcile();
      await lateEvent(cA.paymentRequestId, failedA.paymentId, { factId: late.factId });
      expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "obligationId" = $1`, [o.obligationId])).toBe(2);
      expect((await readRecovery(o.obligationId)).body).toMatchObject({ recovered: 6100, outstanding: 0, status: 'recovered' });
      expect(await recoveredAudits(o.obligationId)).toBe(1); // T3 cleared exactly once
      expect(await restrictions()).toEqual([]); // R-5: a surplus never re-opens T3
      // the surplus is owed to the Organization until resolved: a case, never revenue, never offset, never expiring
      expect((await caseOf('recovery_surplus', (await one(`SELECT id FROM recovery_surplus WHERE "obligationId" = $1`, [o.obligationId])).id))).toMatchObject({ resolution: null });
      expect(await count(`SELECT count(*) AS n FROM payment_event_receipt WHERE "paymentRequestId" = $1 AND "eventName" = 'payment.succeeded'`, [cA.paymentRequestId])).toBe(0);
    });

    it('a late success BEFORE the second channel succeeds recovers the principal (T3 clears there, once); the second success is then entirely surplus', async () => {
      const o = await opened();
      const cA = (await settleRecovery(o.obligationId)).body;
      const failedA = await recoveryEvent(cA.paymentRequestId, 'payment.failed');
      const cB = (await settleRecovery(o.obligationId)).body;
      await lateEvent(cA.paymentRequestId, failedA.paymentId);
      expect((await obligationOf(o.disputeId)).status).toBe('recovered');
      expect(await restrictions()).toEqual([]);
      await recoveryEvent(cB.paymentRequestId);
      const pays = (await admin.query(`SELECT "principalAmount"::int AS p, "surplusAmount"::int AS s FROM recovery_payment WHERE "obligationId" = $1 ORDER BY "recordedAt"`, [o.obligationId])).rows;
      expect(pays).toEqual([{ p: 6100, s: 0 }, { p: 0, s: 6100 }]);
      expect(await recoveredAudits(o.obligationId)).toBe(1);
    });

    it('a LOST late-success event is recovered from Payment\'s read; the event arriving afterwards changes nothing; Payment unavailable infers nothing', async () => {
      const o = await opened();
      const cA = (await settleRecovery(o.obligationId)).body;
      const failedA = await recoveryEvent(cA.paymentRequestId, 'payment.failed');
      paymentItems.down = true;
      expect(await reconcile()).toMatchObject({ read: false });
      expect((await obligationOf(o.disputeId)).status).toBe('open');
      paymentItems.down = false;
      const lateSuccessId = randomUUID();
      const factId = randomUUID();
      put(asItem('late_success', { id: lateSuccessId, paymentId: failedA.paymentId, factId, amount: 6100, currency: 'TND', detail: { paymentStatus: 'failed' } }));
      await reconcile();
      expect(await one(`SELECT source FROM payment_late_success WHERE "lateSuccessId" = $1`, [lateSuccessId])).toEqual({ source: 'reconciliation' });
      expect((await obligationOf(o.disputeId)).status).toBe('recovered');
      await lateEvent(cA.paymentRequestId, failedA.paymentId, { lateSuccessId, factId });
      expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "obligationId" = $1`, [o.obligationId])).toBe(1);
      const rec = (await audit(o.obligationId)).find((x) => x.name === 'audit.recovery_payment.recorded')!;
      expect(rec.payload.actor).toEqual({ type: 'system', id: 'payment_reconciler' });
    });

    it('the Owner writes off the outstanding principal (dedicated receipt): a loss once; the obligation and T3 STAY; a later recovery adjusts the loss append-only', async () => {
      const o = await opened();
      const secret = writeOffReceipt(o);
      const w = await writeOff(o.obligationId, secret);
      expect(w.status, JSON.stringify(w.body)).toBe(201);
      expect(w.body).toMatchObject({ obligationId: o.obligationId, amount: 6100, currency: 'TND', writtenOffBy: { userId: U.owner }, obligationStatus: 'open' });
      expect(await restrictions()).toEqual([{ kind: 'T3', sourceId: o.obligationId }]); // accounting only: never forgiveness
      expect((await writeOff(o.obligationId, secret)).status).toBe(200); // the same request: answered, consumed once
      expect((await writeOff(o.obligationId, writeOffReceipt(o))).body).toMatchObject({ code: 'write_off_not_permitted' }); // never twice
      expect(await auditNames(o.obligationId)).toContain('audit.recovery_obligation.written_off');
      // Core V2 DO-64 package 3 (D-FL-3; F7 gated): the write-off stays version 1 with no Company, although its receipt was consumed; unchanged
      expect((await audit(o.obligationId)).filter((x) => x.name === 'audit.recovery_obligation.written_off').map((x) => [x.eventVersion, x.payload.companyId])).toEqual([[1, undefined]]);
      expect((await admin.query(`SELECT "eventVersion", payload->>'companyId' AS company FROM outbox WHERE name = 'audit.financial_loss.recorded' AND payload->'changes'->>'evidence_id' = $1`,
        [o.obligationId])).rows).toEqual([{ eventVersion: 2, company: null }]);
      // a later verified recovery: the obligation is recovered (T3 ends) and the loss is reduced by an adjustment, never edited
      const c = (await settleRecovery(o.obligationId)).body;
      await recoveryEvent(c.paymentRequestId);
      expect((await obligationOf(o.disputeId)).status).toBe('recovered');
      expect(await restrictions()).toEqual([]);
      const losses = (await send(request(server()).get('/billing/admin/financial-losses'), 'owner-tok', null).expect(200)).body.items as Row[];
      const loss = losses.find((l) => l.obligationId === o.obligationId)!;
      expect(loss).toMatchObject({ kind: 'recovery_write_off', amount: 6100, netAmount: 0 });
      expect(loss.adjustments.map((a: Row) => [a.reason, a.amount])).toEqual([['recovered_after_write_off', -6100]]);
      await expect(admin.query(`UPDATE financial_loss SET amount = 1 WHERE id = $1`, [loss.id])).rejects.toThrow();
      await expect(admin.query(`DELETE FROM financial_loss_adjustment WHERE "lossId" = $1`, [loss.id])).rejects.toThrow();
      expect((await writeOff(o.obligationId, writeOffReceipt(o))).body).toMatchObject({ code: 'write_off_not_permitted' }); // recovered: nothing to write off
    });

    it('write-off refusals: a receipt for another amount, another issuer, a non-Owner, another Company, Auth unanswerable; nothing is recorded', async () => {
      const o = await opened();
      expect((await writeOff(o.obligationId, writeOffReceipt(o, { amount: 6000 }))).body).toMatchObject({ code: 'recovery_authorization_refused' });
      expect((await writeOff(o.obligationId, writeOffReceipt(o, {}, randomUUID()))).body).toMatchObject({ code: 'recovery_authorization_refused' });
      expect((await writeOff(o.obligationId, writeOffReceipt(o), 'member-tok')).status).toBe(403);
      expect((await writeOff(o.obligationId, writeOffReceipt(o), 'foreign-owner-tok')).status).toBe(404);
      fraudAuth.down = true;
      expect((await writeOff(o.obligationId, writeOffReceipt(o))).body).toMatchObject({ code: 'recovery_authorization_unresolved' });
      fraudAuth.down = false;
      expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "obligationId" = $1`, [o.obligationId])).toBe(0);
    });

    it('over-return: the loss is the allocation EXCESS only, recognized once (concurrent passes too); its case resolves by that loss', async () => {
      const p = await directPurchase('b2');
      const factId = randomUUID();
      put(asItem('over_return', { paymentId: p.paymentId, factId, amount: 500, currency: 'TND', detail: { factAmount: 5400, intended: 4900 } }));
      await Promise.all([reconcile(), reconcile(), t.app.get(ReconciliationService).drainOnce()]);
      await reconcile();
      expect((await admin.query(`SELECT kind, amount::int FROM financial_loss WHERE "evidenceKey" = $1`, [factId])).rows).toEqual([{ kind: 'over_return', amount: 500 }]);
      expect(await caseOf('over_return', factId)).toMatchObject({ resolution: 'loss_recognized', amount: '500' });
      expect(await count(`SELECT count(*) AS n FROM outbox WHERE name = 'audit.financial_loss.recorded' AND payload->'changes'->>'evidence_id' = $1`, [factId])).toBe(1);
    });

    it('a FULL final-lost chargeback of a direct purchase is a loss once; a partial one is review only (no effect invented); the Owner acknowledges it', async () => {
      const full = await directPurchase('b2');
      const fullDispute = await loseDirect(full.paymentId, full.amount);
      const partial = await directPurchase('b1');
      const partialDispute = await loseDirect(partial.paymentId, partial.amount, partial.amount - 100);
      await reconcile();
      await reconcile();
      expect((await admin.query(`SELECT kind, amount::int FROM financial_loss WHERE "disputeId" = $1`, [fullDispute])).rows).toEqual([{ kind: 'direct_chargeback_write_off', amount: full.amount }]);
      expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "disputeId" = $1`, [partialDispute])).toBe(0);
      const pc = await caseOf('partial_chargeback', partialDispute);
      expect(pc).toMatchObject({ resolution: null });
      const k = key();
      const ack = await send(request(server()).post(`/billing/admin/reconciliation-cases/${pc.id}/acknowledgement`), 'owner-tok', k).send({ reason: 'provider_statement_reviewed' });
      expect([ack.status, ack.body.status, ack.body.resolution?.kind]).toEqual([200, 'resolved', 'acknowledged']);
      expect((await send(request(server()).post(`/billing/admin/reconciliation-cases/${pc.id}/acknowledgement`), 'owner-tok', k).send({ reason: 'provider_statement_reviewed' })).headers['idempotent-replayed']).toBe('true');
      expect((await send(request(server()).post(`/billing/admin/reconciliation-cases/${pc.id}/acknowledgement`), 'owner-tok', key()).send({ reason: 'provider_statement_reviewed' })).body)
        .toMatchObject({ code: 'reconciliation_case_resolved' });
      expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "disputeId" = $1`, [partialDispute])).toBe(0); // still no financial effect
    });

    it('a refunded purchase also charged back: no loss (never double recognition) but an overlap case; the second reversal cause is a review case', async () => {
      const p = await directPurchase('b2');
      await completeRefund(p.paymentId);
      const dispute = await loseDirect(p.paymentId, p.amount);
      await reconcile();
      expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "paymentId" = $1`, [p.paymentId])).toBe(0);
      const overlap = await caseOf('chargeback_refund_overlap', dispute);
      expect(overlap).toMatchObject({ resolution: null, detail: 'refund_and_chargeback' });
      // a financial case is never acknowledged away
      expect((await send(request(server()).post(`/billing/admin/reconciliation-cases/${overlap.id}/acknowledgement`), 'owner-tok', key()).send({ reason: 'reviewed_no_financial_effect' })).body)
        .toMatchObject({ code: 'reconciliation_case_not_acknowledgeable' });
      const purchase = await one(`SELECT s.id FROM subscription_purchase s JOIN payment_request pr ON pr.id = s."paymentRequestId" WHERE pr."paymentId" = $1`, [p.paymentId]);
      if (await count(`SELECT count(*) AS n FROM subscription_purchase_reversal_cause WHERE "purchaseId" = $1`, [purchase.id]) > 1) {
        expect(await caseOf('second_reversal_cause', purchase.id)).toMatchObject({ resolution: null });
      }
    });

    it('a late success of a purchase is a reconciliation case (no purchase, no entitlement, never acknowledgeable); a sale with no routing record is discovered', async () => {
      const p = await directPurchase('b2');
      const purchases = await count(`SELECT count(*) AS n FROM subscription_purchase`);
      const late = await lateEvent(p.paymentRequestId, p.paymentId, { status: 'succeeded', purpose: 'direct_purchase' });
      const c = await caseOf('late_success', late.lateSuccessId);
      expect(c).toMatchObject({ captureFactId: late.factId, amount: String(p.amount), resolution: null, companyId: COMPANY });
      expect(await count(`SELECT count(*) AS n FROM subscription_purchase`)).toBe(purchases);
      expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "lateSuccessId" = $1`, [late.lateSuccessId])).toBe(0);
      const listed = (await cases('?type=late_success&status=open').expect(200)).body.items as Row[];
      expect(listed.find((x) => x.id === c.id)).toMatchObject({ captureFactId: late.factId, reviewOnly: false, status: 'open' });
      expect((await send(request(server()).post(`/billing/admin/reconciliation-cases/${c.id}/acknowledgement`), 'owner-tok', key()).send({ reason: 'reviewed_no_financial_effect' })).body)
        .toMatchObject({ code: 'reconciliation_case_not_acknowledgeable' });
      // historical evidence: a paid sale with no routing record (issued before routing existed) — a test-only reproduction
      const u = await directPurchase('b1');
      const cl = await admin.connect();
      try {
        await cl.query(`SET session_replication_role = replica`);
        await cl.query(`DELETE FROM invoice_entitlement WHERE "invoiceId" = $1`, [u.invoiceId]);
      } finally {
        await cl.query(`SET session_replication_role = origin`);
        cl.release();
      }
      await reconcile();
      expect(await caseOf('unrouted_settlement', u.paymentRequestId)).toMatchObject({ resolution: null, paymentId: u.paymentId });
    });

    it('Q8: a refund authorization Auth never answered stays an open case while unresolved; only a definitive outcome resolves it', async () => {
      const p = await directPurchase('b2');
      const c = (await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId: p.paymentId, reason: 'customer_request' })).body;
      relayAnswer.unknown = true;
      await send(request(server()).post(`/billing/admin/refund-cases/${c.id}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') });
      const relay = await one(`SELECT id, "attemptStatus" FROM refund_authorization_relay WHERE "refundCaseId" = $1`, [c.id]);
      expect(relay.attemptStatus).toBeNull();
      put(asItem('authorization_pending', { id: relay.id, paymentId: p.paymentId, amount: p.amount, currency: 'TND', detail: { operation: 'refund', refundCaseId: c.id } }));
      await reconcile();
      await reconcile();
      expect(await caseOf('authorization_pending', relay.id)).toMatchObject({ resolution: null }); // never released on missing evidence
      await t.app.get(RefundAuthorizationService).mirror(relay.id, 'authorization_refused', null);
      await reconcile();
      expect(await caseOf('authorization_pending', relay.id)).toMatchObject({ resolution: 'authorization_resolved' });
    });

    it('the late surplus is refunded as exactly its capture (R6H-5): the case names the fact, the relay carries it, completion resolves the surplus and its case', async () => {
      const o = await opened();
      const cA = (await settleRecovery(o.obligationId)).body;
      const failedA = await recoveryEvent(cA.paymentRequestId, 'payment.failed');
      const cB = (await settleRecovery(o.obligationId)).body;
      await recoveryEvent(cB.paymentRequestId);
      const late = await lateEvent(cA.paymentRequestId, failedA.paymentId);
      await reconcile();
      const surplus = await one(`SELECT id FROM recovery_surplus WHERE "obligationId" = $1`, [o.obligationId]);
      const rc = (await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId: failedA.paymentId, reason: 'recovery_surplus' })).body;
      expect(rc).toMatchObject({ eligibility: 'recovery_surplus', amount: 6100, capture: { captureFactId: late.factId, basis: 'late_capture' } });
      await send(request(server()).post(`/billing/admin/refund-cases/${rc.id}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') }).expect(201);
      expect(relayAnswer.bodies.at(-1)).toMatchObject({ refundCaseId: rc.id, captureFactId: late.factId, amount: 6100 });
      const att = await one(`SELECT id FROM refund_authorization_relay WHERE "refundCaseId" = $1`, [rc.id]);
      const ev = randomUUID();
      await t.bus.deliver({ id: ev, name: 'refund.case_completed', payload: { refundCaseId: rc.id, refundAuthorizationId: randomUUID(), refundAttemptId: att.id, paymentId: failedA.paymentId,
        paymentRequestId: cA.paymentRequestId, producer: 'billing-service', approvedAmount: 6100, currency: 'TND', completedAt: new Date().toISOString(), liveMode: false,
        organizationId: ORG, purpose: 'recovery_settlement' }, headers: { eventId: ev, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } });
      await t.app.get(RefundEffectService).drainOnce();
      await reconcile();
      expect(await caseOf('recovery_surplus', surplus.id)).toMatchObject({ resolution: 'surplus_refunded' });
      expect(await recoveredAudits(o.obligationId)).toBe(1);
    });

    /**
     * Core V2 S0-C12 D-1 and D-B (S0 §1.5 S0-C12 items 3, 4, 9; register BIL-28 G, BIL-23 I, BIL-33 J): the controlled and database half of the
     * S0-C11 L3 obligation. Payment's late successes enter through the verified consumer (and Payment's read); Payment's R6H-5 capture read is
     * the contract-faithful double above (`captureAt.answer` overrides it).
     */
    describe('S0-C12 D-1 and D-B: recovery counts only an equal, uncontested capture; the excluded capture is refundable on its own', () => {
      const recoveryPayments = (obligationId: string) => count(`SELECT count(*) AS n FROM recovery_payment WHERE "obligationId" = $1`, [obligationId]);
      const surpluses = (obligationId: string) => count(`SELECT count(*) AS n FROM recovery_surplus WHERE "obligationId" = $1`, [obligationId]);
      const contested = (paymentId: string, factId: string, amount: number): CaptureReadOutcome => ({ kind: 'capture', capture: { factId, paymentId, amount,
        currency: 'TND', paymentStatus: 'failed', basis: 'late_capture', conflicted: true, refund: 'none', refundableOnItsOwn: true, attemptCaptures: 1 } });
      /** An open recovery obligation (T3) whose first channel Payment definitively failed. */
      const failedChannel = async () => {
        const o = await opened();
        const c = (await settleRecovery(o.obligationId)).body;
        const failed = await recoveryEvent(c.paymentRequestId, 'payment.failed');
        return { o, paymentRequestId: c.paymentRequestId as string, paymentId: failed.paymentId as string };
      };
      const unchangedRecovery = async (o: { obligationId: string }, before: { recovered: number; outstanding: number; status: string }) => {
        expect((await readRecovery(o.obligationId)).body).toMatchObject(before);
        expect(await surpluses(o.obligationId)).toBe(0);
      };

      it('D-1: a wrong amount and another currency are never counted (no principal, surplus, T3, audit or entitlement change) and become refund-only cases; an equal, uncontested capture counts once', async () => {
        const { o, paymentRequestId, paymentId } = await failedChannel();
        expect(await restrictions()).toEqual([{ kind: 'T3', sourceId: o.obligationId }]);
        const before = { recovered: 0, outstanding: 6100, status: 'open' };
        const higher = await lateEvent(paymentRequestId, paymentId, { amount: 6200 });
        const lower = await lateEvent(paymentRequestId, paymentId, { amount: 6000 });
        const otherCurrency = await lateEvent(paymentRequestId, paymentId, { currency: 'EUR' });
        for (const [label, l, amount, currency] of [['higher', higher, 6200, 'TND'], ['lower', lower, 6000, 'TND'], ['another currency', otherCurrency, 6100, 'EUR']] as const) {
          expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "lateSuccessId" = $1`, [l.lateSuccessId]), label).toBe(0);
          expect(await caseOf('late_success', l.lateSuccessId), label).toMatchObject({ detail: 'recovery_settlement', captureFactId: l.factId, amount: String(amount), currency,
            resolution: null });
        }
        expect(captureAt.calls, 'no capture is read for an unequal late success: it can never count').toEqual([]);
        await unchangedRecovery(o, before);
        expect(await restrictions()).toEqual([{ kind: 'T3', sourceId: o.obligationId }]);
        expect(await recoveredAudits(o.obligationId)).toBe(0);
        expect(await count(`SELECT count(*) AS n FROM subscription_purchase WHERE "paymentRequestId" = $1`, [paymentRequestId])).toBe(0);
        // an equal capture Payment states uncontested counts once, as before (§3.5): principal, T3 cleared once
        const equal = await lateEvent(paymentRequestId, paymentId);
        expect(captureAt.calls).toEqual([[paymentId, equal.factId]]);
        expect(await one(`SELECT "principalAmount"::int AS p, "surplusAmount"::int AS s FROM recovery_payment WHERE "lateSuccessId" = $1`, [equal.lateSuccessId])).toEqual({ p: 6100, s: 0 });
        expect((await readRecovery(o.obligationId)).body).toMatchObject({ recovered: 6100, outstanding: 0, status: 'recovered' });
        expect(await restrictions()).toEqual([]);
        expect(await recoveredAudits(o.obligationId)).toBe(1);
        // replays: the events again and Payment's read: still one recovery payment and one case each
        for (const l of [higher, equal]) await t.bus.deliver(l.envelope);
        put(asItem('late_success', { id: higher.lateSuccessId, paymentId, factId: higher.factId, amount: 6200, currency: 'TND', detail: { paymentStatus: 'failed' } }));
        await reconcile();
        expect(await recoveryPayments(o.obligationId)).toBe(1);
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'late_success' AND "paymentId" = $1`, [paymentId])).toBe(3);
      });

      it('D-1: an equal capture Payment states contested, or not a capture of that payment, is never counted (a refund-only case); Payment unanswerable decides nothing until it answers, then counts once', async () => {
        const { o, paymentRequestId, paymentId } = await failedChannel();
        captureAt.answer = async (pid, factId) => contested(pid, factId, 6100);
        const c = await lateEvent(paymentRequestId, paymentId);
        expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "lateSuccessId" = $1`, [c.lateSuccessId])).toBe(0);
        expect(await caseOf('late_success', c.lateSuccessId)).toMatchObject({ detail: 'recovery_settlement', resolution: null });
        captureAt.answer = async () => ({ kind: 'not_found', reason: 'capture_not_found' });
        const n = await lateEvent(paymentRequestId, paymentId);
        expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "lateSuccessId" = $1`, [n.lateSuccessId])).toBe(0);
        expect(await caseOf('late_success', n.lateSuccessId)).toMatchObject({ detail: 'recovery_settlement' });
        await unchangedRecovery(o, { recovered: 0, outstanding: 6100, status: 'open' });
        expect(await restrictions()).toEqual([{ kind: 'T3', sourceId: o.obligationId }]);
        // Payment unanswerable (and an answer about another fact, or the collapsed 404): recorded, nothing decided, no case; the worker reads again
        for (const answer of [async (): Promise<CaptureReadOutcome> => { throw new Error('payment-service unavailable'); },
          async (pid: string): Promise<CaptureReadOutcome> => contested(pid, randomUUID(), 6100),
          async (): Promise<CaptureReadOutcome> => ({ kind: 'not_found', reason: 'collapsed' })]) {
          captureAt.answer = answer;
          const u = await lateEvent(paymentRequestId, paymentId);
          expect(await count(`SELECT count(*) AS n FROM payment_late_success WHERE "lateSuccessId" = $1`, [u.lateSuccessId])).toBe(1);
          expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "lateSuccessId" = $1`, [u.lateSuccessId])).toBe(0);
          expect(await caseOf('late_success', u.lateSuccessId)).toBeUndefined();
          await reconcile(); // still unanswerable: still nothing
          expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "lateSuccessId" = $1`, [u.lateSuccessId])).toBe(0);
        }
        await unchangedRecovery(o, { recovered: 0, outstanding: 6100, status: 'open' });
        // once Payment answers (uncontested, equal), the worker counts each deferred one exactly once: principal first, then surplus
        captureAt.answer = null;
        await Promise.all([reconcile(), reconcile()]);
        await reconcile();
        expect(await recoveryPayments(o.obligationId)).toBe(3);
        expect((await readRecovery(o.obligationId)).body).toMatchObject({ recovered: 6100, outstanding: 0, status: 'recovered' });
        expect(await recoveredAudits(o.obligationId)).toBe(1);
        expect(await restrictions()).toEqual([]);
        expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "lateSuccessId" IN ($1, $2)`, [c.lateSuccessId, n.lateSuccessId])).toBe(0);
      });

      /** S0-C12 item 14: Payment's answer that this capture's attempt holds `n` capture facts. */
      const onAttemptOf = (n: number) => async (pid: string, factId: string): Promise<CaptureReadOutcome> => {
        const read = await captureAsPayment(pid, factId);
        return read.kind === 'capture' ? { kind: 'capture', capture: { ...read.capture, attemptCaptures: n } } : read;
      };

      it('S0-C12 item 14(c): one capture fact counts; the same equal capture on an ambiguous attempt never does (refund-only case; no principal, surplus, T3, audit or entitlement change), and replays add nothing', async () => {
        const { o, paymentRequestId, paymentId } = await failedChannel();
        const before = { recovered: 0, outstanding: 6100, status: 'open' };
        captureAt.answer = onAttemptOf(2);
        const ambiguous = await lateEvent(paymentRequestId, paymentId);
        expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "lateSuccessId" = $1`, [ambiguous.lateSuccessId])).toBe(0);
        expect(await caseOf('late_success', ambiguous.lateSuccessId)).toMatchObject({ detail: 'recovery_settlement', captureFactId: ambiguous.factId, amount: '6100', resolution: null });
        await unchangedRecovery(o, before);
        expect(await restrictions()).toEqual([{ kind: 'T3', sourceId: o.obligationId }]);
        expect(await recoveredAudits(o.obligationId)).toBe(0);
        expect(await count(`SELECT count(*) AS n FROM subscription_purchase WHERE "paymentRequestId" = $1`, [paymentRequestId])).toBe(0);
        await t.bus.deliver(ambiguous.envelope);
        await reconcile();
        expect(await recoveryPayments(o.obligationId)).toBe(0);
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'late_success' AND "evidenceKey" = $1`, [ambiguous.lateSuccessId])).toBe(1);
        // the control: the same figures, one capture fact, counts exactly once
        captureAt.answer = onAttemptOf(1);
        const sole = await lateEvent(paymentRequestId, paymentId);
        expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "lateSuccessId" = $1`, [sole.lateSuccessId])).toBe(1);
        expect((await readRecovery(o.obligationId)).body).toMatchObject({ recovered: 6100, outstanding: 0, status: 'recovered' });
        expect(await recoveryPayments(o.obligationId)).toBe(1);
      });

      it('S0-C12 item 14(c): an equal capture following a wrong-amount one on its attempt is never counted, and both facts present before finality count nothing', async () => {
        const { o, paymentRequestId, paymentId } = await failedChannel();
        const before = { recovered: 0, outstanding: 6100, status: 'open' };
        const wrong = await lateEvent(paymentRequestId, paymentId, { amount: 6200 });
        expect(await caseOf('late_success', wrong.lateSuccessId)).toMatchObject({ amount: '6200' });
        captureAt.answer = onAttemptOf(2);
        const equalAfter = await lateEvent(paymentRequestId, paymentId);
        expect(await caseOf('late_success', equalAfter.lateSuccessId)).toMatchObject({ amount: '6100', resolution: null });
        // both recorded together at finality: the late successes reach Billing in either order
        const [a, b] = [await lateEvent(paymentRequestId, paymentId), await lateEvent(paymentRequestId, paymentId, { amount: 6300 })];
        for (const l of [equalAfter, a, b]) expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "lateSuccessId" = $1`, [l.lateSuccessId])).toBe(0);
        await unchangedRecovery(o, before);
        expect(await restrictions()).toEqual([{ kind: 'T3', sourceId: o.obligationId }]);
        expect(await recoveredAudits(o.obligationId)).toBe(0);
      });

      it('S0-C12 item 14(a): a recovery already counted stands when a sibling arrives: the sibling never counts, T3 stays cleared, principal and surplus unchanged, and replays add nothing', async () => {
        const { o, paymentRequestId, paymentId } = await failedChannel();
        const counted = await lateEvent(paymentRequestId, paymentId);
        const after = { recovered: 6100, outstanding: 0, status: 'recovered' };
        expect((await readRecovery(o.obligationId)).body).toMatchObject(after);
        captureAt.answer = onAttemptOf(2);
        const sibling = await lateEvent(paymentRequestId, paymentId);
        expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "lateSuccessId" = $1`, [sibling.lateSuccessId])).toBe(0);
        await t.bus.deliver(counted.envelope);
        await reconcile();
        expect((await readRecovery(o.obligationId)).body).toMatchObject(after);
        expect(await recoveryPayments(o.obligationId)).toBe(1);
        expect(await surpluses(o.obligationId)).toBe(0);
        expect(await restrictions()).toEqual([]);
        expect(await recoveredAudits(o.obligationId)).toBe(1);
      });

      it('S0-C12: Payment unavailable or a read that proves nothing decides nothing for an equal capture; once Payment states the attempt ambiguous the worker opens the refund-only case, never a recovery', async () => {
        const { o, paymentRequestId, paymentId } = await failedChannel();
        for (const answer of [async (): Promise<CaptureReadOutcome> => { throw new Error('payment-service unavailable'); },
          async (): Promise<CaptureReadOutcome> => ({ kind: 'unknown', reason: 'inconsistent_capture_count' }),
          async (): Promise<CaptureReadOutcome> => ({ kind: 'ineligible_currency' })]) {
          captureAt.answer = answer;
          const u = await lateEvent(paymentRequestId, paymentId);
          expect(await count(`SELECT count(*) AS n FROM payment_late_success WHERE "lateSuccessId" = $1`, [u.lateSuccessId])).toBe(1);
          expect(await caseOf('late_success', u.lateSuccessId)).toBeUndefined();
        }
        await reconcile();
        expect(await recoveryPayments(o.obligationId)).toBe(0);
        captureAt.answer = onAttemptOf(2);
        await reconcile();
        expect(await recoveryPayments(o.obligationId)).toBe(0);
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'late_success' AND "paymentId" = $1`, [paymentId])).toBe(3);
        await unchangedRecovery(o, { recovered: 0, outstanding: 6100, status: 'open' });
      });

      it('S0-C12 C-2: a recovery capture with no recorded late success has no refund route, whatever Payment says of it; nothing is opened and nothing moves', async () => {
        const { o, paymentId } = await failedChannel();
        const factId = randomUUID();
        paymentFacts.set(factId, { paymentId, amount: 6200, currency: 'TND', paymentStatus: 'failed' });
        const open = await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId, captureFactId: factId, reason: 'customer_request' });
        expect([open.status, open.body.code], JSON.stringify(open.body)).toEqual([409, 'refund_not_eligible']);
        expect(await count(`SELECT count(*) AS n FROM refund_case WHERE "captureFactId" = $1`, [factId])).toBe(0);
        await unchangedRecovery(o, { recovered: 0, outstanding: 6100, status: 'open' });
      });

      it('D-B: only the excluded wrong-amount capture is refundable through the capture-specific route, for exactly its own figures; the counted capture, a contested one and a surplus never are; completion resolves its case once and changes no recovery figure', async () => {
        const { o, paymentRequestId, paymentId } = await failedChannel();
        const wrong = await lateEvent(paymentRequestId, paymentId, { amount: 6200 });
        const equal = await lateEvent(paymentRequestId, paymentId);
        const after = { recovered: 6100, outstanding: 0, status: 'recovered' };
        expect((await readRecovery(o.obligationId)).body).toMatchObject(after);
        const open = (factId: string, idem: string = key()) => send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', idem)
          .send({ paymentId, captureFactId: factId, reason: 'customer_request' });
        // the counted (equal) capture: never through this exception
        expect((await open(equal.factId)).status).toBeGreaterThanOrEqual(400);
        // a contested wrong-amount capture: refused (S0-C11 item 9)
        const wrongContested = await lateEvent(paymentRequestId, paymentId, { amount: 6300 });
        captureAt.answer = async (pid, factId) => (factId === wrongContested.factId ? contested(pid, factId, 6300) : captureAsPayment(pid, factId));
        expect((await open(wrongContested.factId)).status).toBeGreaterThanOrEqual(400);
        captureAt.answer = null;
        // the excluded capture: one case, for exactly 6200 TND; concurrent opens with one key and with two keys give one case
        const idem = key();
        const opened2 = await Promise.all([open(wrong.factId, idem), open(wrong.factId, idem), open(wrong.factId)]);
        expect(opened2.filter((r) => r.status === 201).length).toBeGreaterThanOrEqual(1);
        const rc = opened2.find((r) => r.status === 201)!.body;
        expect(rc).toMatchObject({ eligibility: 'capture_specific', amount: 6200, currency: 'TND', capture: { captureFactId: wrong.factId, basis: 'late_capture' } });
        expect(await count(`SELECT count(*) AS n FROM refund_case WHERE "captureFactId" = $1`, [wrong.factId])).toBe(1);
        await send(request(server()).post(`/billing/admin/refund-cases/${rc.id}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') }).expect(201);
        expect(relayAnswer.bodies.at(-1)).toMatchObject({ refundCaseId: rc.id, captureFactId: wrong.factId, amount: 6200, currency: 'TND' });
        const att = await one(`SELECT id FROM refund_authorization_relay WHERE "refundCaseId" = $1`, [rc.id]);
        const ev = randomUUID();
        const completed = { id: ev, name: 'refund.case_completed', payload: { refundCaseId: rc.id, refundAuthorizationId: randomUUID(), refundAttemptId: att.id, paymentId,
          paymentRequestId, producer: 'billing-service', approvedAmount: 6200, currency: 'TND', completedAt: new Date().toISOString(), liveMode: false,
          organizationId: ORG, purpose: 'recovery_settlement' }, headers: { eventId: ev, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } } as EventEnvelope;
        await t.bus.deliver(completed);
        await t.bus.deliver(completed);
        await t.app.get(RefundEffectService).drainOnce();
        await reconcile();
        await reconcile();
        expect(await caseOf('late_success', wrong.lateSuccessId)).toMatchObject({ resolution: 'refund_completed' });
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case_resolution r JOIN reconciliation_case c ON c.id = r."caseId" WHERE c."evidenceKey" = $1`,
          [wrong.lateSuccessId])).toBe(1);
        // nothing about the recovery changed: the same principal, no surplus, T3 cleared once, the counted capture still counted
        expect((await readRecovery(o.obligationId)).body).toMatchObject(after);
        expect(await recoveryPayments(o.obligationId)).toBe(1);
        expect(await surpluses(o.obligationId)).toBe(0);
        expect(await recoveredAudits(o.obligationId)).toBe(1);
        expect(await restrictions()).toEqual([]);
        // the refunded capture cannot be opened again; the counted one still cannot
        expect((await open(wrong.factId)).status).toBeGreaterThanOrEqual(400);
        expect((await open(equal.factId)).status).toBeGreaterThanOrEqual(400);
      });

      it('the database: D-1 refuses a recovery payment naming an unequal late success; D-B admits only an excluded, uncounted late capture for its own figures', async () => {
        const { o, paymentRequestId, paymentId } = await failedChannel();
        const wrong = await lateEvent(paymentRequestId, paymentId, { amount: 6200 });
        const insert = await admin.query(`INSERT INTO recovery_payment ("obligationId", "invoiceId", "paymentRequestId", "lateSuccessId", amount, currency)
            SELECT $1, pr."invoiceId", pr.id, $3, 6200, 'TND' FROM payment_request pr WHERE pr.id = $2`, [o.obligationId, paymentRequestId, wrong.lateSuccessId])
          .then(() => null, (e: { constraint?: string }) => e.constraint);
        expect(insert).toBe('recovery_payment_late_success_equal');
        const refundable = async (factId: string | null, basis: string, amount: number, currency = 'TND') =>
          (await one(`SELECT billing_recovery_capture_refundable($1, $2, $3, $4, $5) AS ok`, [paymentRequestId, factId, basis, amount, currency])).ok as boolean;
        expect(await refundable(wrong.factId, 'late_capture', 6200)).toBe(true);
        expect(await refundable(wrong.factId, 'late_capture', 6100), 'another amount').toBe(false);
        expect(await refundable(wrong.factId, 'late_capture', 6200, 'EUR'), 'another currency').toBe(false);
        expect(await refundable(wrong.factId, 'duplicate_capture', 6200), 'another basis').toBe(false);
        expect(await refundable(randomUUID(), 'late_capture', 6200), 'a fact no late success names').toBe(false);
        expect(await refundable(null, 'late_capture', 6200)).toBe(false);
        const equal = await lateEvent(paymentRequestId, paymentId);
        expect(await refundable(equal.factId, 'late_capture', 6100), 'the counted capture').toBe(false);
        // a direct insert of a capture-specific case for the counted capture is refused by the database too
        const rc = await admin.query(`INSERT INTO refund_case ("paymentId", "paymentRequestId", "invoiceId", eligibility, "companyId", "platformId", "organizationId", amount, currency,
            reason, "openedBy", "captureFactId", "captureBasis") SELECT $1, pr.id, pr."invoiceId", 'capture_specific', $3, $4, $5, 6100, 'TND', 'customer_request', $6, $7, 'late_capture'
            FROM payment_request pr WHERE pr.id = $2`, [paymentId, paymentRequestId, COMPANY, PLATFORM, ORG, U.owner, equal.factId]).then(() => null, (e: { constraint?: string }) => e.constraint);
        expect(rc).toBe('refund_case_not_eligible');
      });

      it('S0-C12 item 9: a Payment item of a kind no contract names for the read opens nothing and is logged; paging moves past it', async () => {
        const { paymentId } = await failedChannel();
        const stray = { ...asItem('late_success', { paymentId, factId: randomUUID(), amount: 6200, currency: 'TND', detail: { paymentStatus: 'failed', reason: 'amount_mismatch' } }), otherKind: 'capture_mismatch' }; // otherwise a well-formed late success
        put(stray);
        await reconcile();
        expect(await count(`SELECT count(*) AS n FROM payment_late_success WHERE "lateSuccessId" = $1`, [stray.id])).toBe(0);
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "paymentId" = $1`, [paymentId])).toBe(0);
      });
    });

    describe('Core V2 S0-C10: repeated and excess chargeback losses (Constraint A per capture, Constraint B per assisted purchase; service and database level)', () => {
      const capOf = (disputeId: string) => one(`SELECT "captureKey", "beforeS0c10", gross::int AS gross, "chargebackAmount"::int AS "chargebackAmount", "sameCurrency",
        "cumulativeBefore"::int AS "cumulativeBefore", "withinCap", "firstFull" FROM capture_loss_cap WHERE "disputeId" = $1`, [disputeId]);
      const obligations = (purchaseId: string) => count(`SELECT count(*) AS n FROM recovery_obligation WHERE "purchaseId" = $1`, [purchaseId]);
      const lossRow = (disputeId: string) => one(`SELECT "chargebackAmount"::int AS "chargebackAmount", "chargebackCurrency", "chargebackFactId", "beforeS0c10" FROM payment_dispute_loss WHERE "disputeId" = $1`, [disputeId]);
      const acknowledge = (caseId: string) => send(request(server()).post(`/billing/admin/reconciliation-cases/${caseId}/acknowledgement`), 'owner-tok', key()).send({ reason: 'provider_statement_reviewed' });
      /** Payment's verified loss of an existing payment, recorded by Billing but NOT applied yet (the worker has not run). */
      const recordLoss = async (paymentId: string, purpose: 'assisted_settlement' | 'direct_purchase', amount: number, chargeback = amount) => {
        const id = randomUUID();
        const disputeId = randomUUID();
        const envelope = { id, name: 'payment.dispute.lost', payload: {
          disputeId, paymentId, paymentRequestId: randomUUID(), producer: 'billing-service', organizationId: null, purpose, amount, currency: 'TND',
          lostAt: new Date().toISOString(), chargeback: { factId: randomUUID(), amount: chargeback, currency: 'TND' }, liveMode: false,
        }, headers: { eventId: id, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } } as EventEnvelope;
        await t.bus.deliver(envelope);
        return { disputeId, envelope };
      };
      /**
       * LABELLED FIXTURE (O-1): marks losses as recorded BEFORE migration 0049, as the migration marks every loss that existed when it ran
       * (`beforeS0c10` true). The append-only trigger is bypassed for this test-only edit (session_replication_role = replica, superuser).
       */
      const markBeforeS0c10 = async (...disputeIds: string[]) => {
        const cl = await admin.connect();
        try {
          await cl.query(`SET session_replication_role = replica`);
          await cl.query(`UPDATE payment_dispute_loss SET "beforeS0c10" = true WHERE "disputeId" = ANY($1::uuid[])`, [disputeIds]);
        } finally {
          await cl.query(`SET session_replication_role = origin`);
          cl.release();
        }
      };

      it('items 4, 5, 7: the first full loss opens ONE obligation; a second full loss of the capture opens none, is reviewed (repeated_loss), and is listed for the Owner with its whole recorded amount, unresolved and unacknowledgeable through every pass this test runs', async () => {
        const o = await opened();
        expect(await capOf(o.disputeId)).toMatchObject({ captureKey: `settling:${o.paymentId}`, beforeS0c10: false, gross: o.amount, chargebackAmount: o.amount, cumulativeBefore: 0, withinCap: true, firstFull: true });
        const second = await lose(o.paymentId, o.amount);
        expect(await recovery().visit(second)).toBe('review');
        expect(await reviewOf(second)).toEqual({ reason: 'repeated_loss' });
        expect(await obligations(o.purchaseId)).toBe(1);
        expect((await restrictions()).filter((r) => r.kind === 'T3')).toHaveLength(1);
        // every authentic debit stays recorded at its own figures, and its place in the capture's cumulative loss is the database's
        expect(await lossRow(second)).toMatchObject({ chargebackAmount: o.amount, chargebackCurrency: 'TND', beforeS0c10: false });
        expect(await capOf(second)).toMatchObject({ cumulativeBefore: o.amount, withinCap: false, firstFull: false, chargebackAmount: o.amount });
        await reconcile();
        const c = await caseOf('chargeback_loss_review', second);
        expect(c).toMatchObject({ companyId: COMPANY, organizationId: ORG, paymentId: o.paymentId, amount: String(o.amount), currency: 'TND', detail: 'repeated_loss', resolution: null });
        expect(await auditNames(c.id)).toEqual(['audit.reconciliation_case.opened']);
        expect((await audit(c.id))[0]!.payload.changes).toEqual({ case_type: 'chargeback_loss_review', evidence_id: second, amount: o.amount });
        // the Owner of the Company sees it; another Company's Owner does not; a member is refused
        expect((await cases('?type=chargeback_loss_review').expect(200)).body.items.map((i: Row) => i.id)).toContain(c.id);
        expect((await cases('?type=chargeback_loss_review', 'foreign-owner-tok').expect(200)).body.items).toEqual([]);
        expect((await send(request(server()).get(`/billing/admin/reconciliation-cases/${c.id}`), 'foreign-owner-tok', null)).status).toBe(404);
        expect((await cases('?type=chargeback_loss_review', 'member-tok')).status).toBe(403);
        // never acknowledged, resolved or closed by any mechanism; no liability is assigned to anyone
        expect((await acknowledge(c.id)).body).toMatchObject({ code: 'reconciliation_case_not_acknowledgeable' });
        for (const kind of ['acknowledged', 'effect_applied', 'loss_recognized', 'refund_completed']) {
          await expect(admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, "resolvedByUserId", reason) VALUES ($1, $2, $3, $4)`,
            [c.id, kind, kind === 'acknowledged' ? U.owner : null, kind === 'acknowledged' ? 'reviewed_no_financial_effect' : null])).rejects.toThrow();
        }
        await reconcile();
        await recovery().drainOnce();
        expect(await caseOf('chargeback_loss_review', second)).toMatchObject({ resolution: null });
        expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "disputeId" = $1 OR "obligationId" = $2`, [second, o.obligationId])).toBe(0);
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "evidenceKey" = $1`, [second])).toBe(1); // one case for one observation
      });

      it('item 5: an obligation already RECOVERED still blocks another; a later full loss is repeated_loss and T3 is not reopened', async () => {
        const o = await opened();
        const c = (await settleRecovery(o.obligationId)).body;
        await recoveryEvent(c.paymentRequestId);
        expect((await obligationOf(o.disputeId)).status).toBe('recovered');
        expect(await restrictions()).toEqual([]);
        const later = await lose(o.paymentId, o.amount);
        expect(await recovery().visit(later)).toBe('review');
        expect(await reviewOf(later)).toEqual({ reason: 'repeated_loss' });
        expect(await obligations(o.purchaseId)).toBe(1);
        expect(await restrictions()).toEqual([]);
      });

      it('item 10 (Constraint A): a partial then a full loss: the partial stays partial_chargeback (acknowledgeable as before); the full one is above the cap: no obligation, no T3', async () => {
        const l = await assistedLoss({ partial: true });
        expect(await recovery().visit(l.disputeId)).toBe('review');
        expect(await reviewOf(l.disputeId)).toEqual({ reason: 'partial_chargeback' });
        const full = await lose(l.paymentId, l.amount);
        expect(await recovery().visit(full)).toBe('review');
        expect(await reviewOf(full)).toEqual({ reason: 'chargeback_exceeds_capture' });
        expect(await capOf(full)).toMatchObject({ cumulativeBefore: l.amount - 100, withinCap: false, firstFull: false });
        expect(await obligations(l.purchaseId)).toBe(0);
        expect(await restrictions()).toEqual([]);
        await reconcile();
        expect(await caseOf('partial_chargeback', l.disputeId)).toMatchObject({ resolution: null });
        expect(await caseOf('chargeback_loss_review', full)).toMatchObject({ detail: 'chargeback_exceeds_capture', amount: String(l.amount) });
        expect(await caseOf('chargeback_loss_review', l.disputeId)).toBeUndefined();
      });

      it('item 6 (F-07): a loss above the payment is a review on the first visit, never a failing pass; its whole authenticated amount stays recorded and listed', async () => {
        const r = await collected({ unit: 6100, fee: 400 });
        const s = await started(r.id);
        await t.bus.deliver(s.ev('payment.succeeded'));
        const amount = Number(s.inv.total);
        const d = await lose(s.paymentId, amount, amount + 2500);
        expect(await recovery().drainOnce()).toMatchObject({ failed: 0 });
        expect(await reviewOf(d)).toEqual({ reason: 'chargeback_exceeds_capture' });
        expect(await lossRow(d)).toMatchObject({ chargebackAmount: amount + 2500 });
        expect(await capOf(d)).toMatchObject({ gross: amount, chargebackAmount: amount + 2500, cumulativeBefore: 0, withinCap: false, firstFull: false });
        await reconcile();
        expect(await caseOf('chargeback_loss_review', d)).toMatchObject({ amount: String(amount + 2500), detail: 'chargeback_exceeds_capture' });
        expect(await restrictions()).toEqual([]);
      });

      it('duplicate delivery: the same loss again (event and Payment\'s losses read) is one loss, one cap row, one effect and one decision', async () => {
        const r = await collected({ unit: 6100, fee: 400 });
        const s = await started(r.id);
        await t.bus.deliver(s.ev('payment.succeeded'));
        const amount = Number(s.inv.total);
        const x = await recordLoss(s.paymentId, 'assisted_settlement', amount);
        await t.bus.deliver(x.envelope);
        await t.bus.deliver({ ...x.envelope, id: randomUUID(), headers: { ...x.envelope.headers, eventId: randomUUID() } });
        const p = x.envelope.payload as Row;
        lossesAtPayment.items = [{ disputeId: x.disputeId, paymentId: s.paymentId, amount, currency: 'TND', lostAt: p.lostAt, chargeback: p.chargeback } as PaymentDisputeLoss];
        await losses().drainOnce();
        await losses().drainOnce();
        await recovery().drainOnce();
        await recovery().drainOnce();
        expect(await count(`SELECT count(*) AS n FROM payment_dispute_loss WHERE "paymentId" = $1`, [s.paymentId])).toBe(1);
        expect(await count(`SELECT count(*) AS n FROM capture_loss_cap WHERE "disputeId" = $1`, [x.disputeId])).toBe(1);
        expect(await count(`SELECT count(*) AS n FROM dispute_loss_effect WHERE "disputeId" = $1`, [x.disputeId])).toBe(1);
        expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [x.disputeId])).toBe(1);
      });

      it('item 4 (O-4): a direct write-off waits for the committed reversal, then once per capture; a second full loss is reviewed with no second reversal or write-off', async () => {
        const p = await directPurchase('b2');
        const first = await recordLoss(p.paymentId, 'direct_purchase', p.amount);
        await reconcile(); // the reversal is not committed yet: no write-off
        expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "paymentId" = $1`, [p.paymentId])).toBe(0);
        await losses().drainOnce();
        expect(await one(`SELECT outcome FROM dispute_loss_effect WHERE "disputeId" = $1`, [first.disputeId])).toEqual({ outcome: 'reversed_purchase' });
        await reconcile();
        await reconcile();
        expect((await admin.query(`SELECT "disputeId", amount::int AS amount FROM financial_loss WHERE "paymentId" = $1`, [p.paymentId])).rows).toEqual([{ disputeId: first.disputeId, amount: p.amount }]);
        const second = await loseDirect(p.paymentId, p.amount);
        expect(await one(`SELECT state, reason FROM dispute_loss_effect_attempt WHERE "disputeId" = $1`, [second])).toEqual({ state: 'review', reason: 'reversed_by_another_chargeback' });
        await reconcile();
        await reconcile();
        expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "paymentId" = $1`, [p.paymentId])).toBe(1);
        expect(await count(`SELECT count(*) AS n FROM subscription_purchase_reversal r JOIN subscription_purchase s ON s.id = r."purchaseId" WHERE s."paymentRequestId" = $1`, [p.paymentRequestId])).toBe(1);
        expect(await caseOf('contradictory_effect', second)).toMatchObject({ detail: 'dispute_effect_review', resolution: null });
        expect(await lossRow(second)).toMatchObject({ chargebackAmount: p.amount });
      });

      it('item 6: direct partials whose sum exceeds the capture: the first is partial (acknowledgeable as before), the second is above the cap and never acknowledgeable; nothing is reversed or written off', async () => {
        const p = await directPurchase('b1');
        const a = await loseDirect(p.paymentId, p.amount, p.amount - 1000);
        const b = await loseDirect(p.paymentId, p.amount, p.amount - 1000);
        expect(await one(`SELECT reason FROM dispute_loss_effect_attempt WHERE "disputeId" = $1`, [a])).toEqual({ reason: 'partial_chargeback_threshold_open' });
        expect(await one(`SELECT reason FROM dispute_loss_effect_attempt WHERE "disputeId" = $1`, [b])).toEqual({ reason: 'chargeback_exceeds_capture' });
        await reconcile();
        expect(await caseOf('partial_chargeback', a)).toMatchObject({ resolution: null });
        const cb = await caseOf('contradictory_effect', b);
        expect(cb).toMatchObject({ detail: 'dispute_effect_review', resolution: null });
        expect((await acknowledge(cb.id)).body).toMatchObject({ code: 'reconciliation_case_not_acknowledgeable' });
        expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "paymentId" = $1`, [p.paymentId])).toBe(0);
        expect(await count(`SELECT count(*) AS n FROM dispute_loss_effect WHERE "disputeId" = ANY($1::uuid[])`, [[a, b]])).toBe(0);
      });

      it('concurrency: eight workers over two full losses of one purchase open ONE obligation (audited once) and review the other; eight concurrent cap rows of one capture sum exactly', async () => {
        const r = await collected({ unit: 6100, fee: 400 });
        const s = await started(r.id);
        await t.bus.deliver(s.ev('payment.succeeded'));
        const amount = Number(s.inv.total);
        const purchase = await purchaseOf(s.paymentId);
        const a = await recordLoss(s.paymentId, 'assisted_settlement', amount);
        const b = await recordLoss(s.paymentId, 'assisted_settlement', amount);
        await Promise.all([losses().apply(a.disputeId), losses().apply(b.disputeId)]);
        const outs = await Promise.all(Array.from({ length: 8 }, (_, i) => recovery().visit(i % 2 ? a.disputeId : b.disputeId)));
        expect(outs.filter((o) => o === 'opened')).toHaveLength(1);
        expect(await obligations(purchase.id)).toBe(1);
        const o = await one(`SELECT id, "disputeId" FROM recovery_obligation WHERE "purchaseId" = $1`, [purchase.id]);
        expect(await auditNames(o.id)).toEqual(['audit.recovery_obligation.opened']);
        const other = o.disputeId === a.disputeId ? b.disputeId : a.disputeId;
        expect(await reviewOf(other)).toEqual({ reason: 'repeated_loss' });
        expect(await capOf(o.disputeId as string)).toMatchObject({ firstFull: true });
        // eight partial losses of one direct capture, their cap rows written by eight concurrent transactions
        const p = await directPurchase('b2');
        const ds = [];
        for (let i = 0; i < 8; i++) ds.push((await recordLoss(p.paymentId, 'direct_purchase', p.amount, 700)).disputeId);
        await Promise.all(ds.map((d) => admin.query(`INSERT INTO capture_loss_cap ("disputeId") VALUES ($1)`, [d])));
        const rows = (await admin.query(`SELECT "cumulativeBefore"::int AS c, "withinCap" FROM capture_loss_cap WHERE "disputeId" = ANY($1::uuid[]) ORDER BY 1`, [ds])).rows;
        expect(rows.map((x) => x.c)).toEqual([0, 700, 1400, 2100, 2800, 3500, 4200, 4900]);
        expect(rows.map((x) => x.withinCap)).toEqual(rows.map((x) => x.c + 700 <= p.amount));
      });

      it('C-1 (O-1): a loss recorded before 0049 that already has its cap row is counted ONCE by every later loss of its capture; the decision, the recorded debits and every committed effect follow from that', async () => {
        const capRow = (disputeId: string) => one(`SELECT xmin::text AS xmin, "cumulativeBefore"::int AS "cumulativeBefore", "withinCap", "firstFull" FROM capture_loss_cap WHERE "disputeId" = $1`, [disputeId]);
        const lossFacts = (disputeIds: string[]) => admin.query(`SELECT "disputeId", "chargebackFactId", "chargebackAmount"::int AS amount, "beforeS0c10", xmin::text AS xmin
          FROM payment_dispute_loss WHERE "disputeId" = ANY($1::uuid[]) ORDER BY "disputeId"`, [disputeIds]).then((r) => r.rows);
        // (a) assisted, partials: 3000 historical (cap row written when first visited after 0049) + 3000 later = 6000 within the gross,
        // so the later loss is partial_chargeback; counting the historical loss twice (9000) would wrongly make it chargeback_exceeds_capture
        const r = await collected({ unit: 6100, fee: 400 });
        const s = await started(r.id);
        await t.bus.deliver(s.ev('payment.succeeded'));
        const amount = Number(s.inv.total);
        expect(amount >= 6000 && amount < 9000, `the gross ${amount} must separate counting once (6000) from twice (9000)`).toBe(true);
        const h = await recordLoss(s.paymentId, 'assisted_settlement', amount, 3000);
        await markBeforeS0c10(h.disputeId);
        await losses().drainOnce();
        expect(await recovery().visit(h.disputeId)).toBe('review');
        expect(await reviewOf(h.disputeId)).toEqual({ reason: 'partial_chargeback' });
        const hRow = await capRow(h.disputeId);
        expect(hRow).toMatchObject({ cumulativeBefore: 0, withinCap: true, firstFull: false });
        const before = await lossFacts([h.disputeId]);
        const n = await recordLoss(s.paymentId, 'assisted_settlement', amount, 3000);
        await losses().drainOnce();
        expect(await capOf(n.disputeId)).toMatchObject({ beforeS0c10: false, cumulativeBefore: 3000, withinCap: true, firstFull: false, chargebackAmount: 3000 });
        expect(await recovery().visit(n.disputeId)).toBe('review');
        expect(await reviewOf(n.disputeId)).toEqual({ reason: 'partial_chargeback' });
        expect(await obligations((await purchaseOf(s.paymentId)).id)).toBe(0);
        expect(await restrictions()).toEqual([]);
        // the historical debit and its cap row are exactly as they were; both debits keep their own figures and facts
        expect(await lossFacts([h.disputeId])).toEqual(before);
        expect(await capRow(h.disputeId)).toEqual(hRow);
        expect((await lossFacts([h.disputeId, n.disputeId])).map((x) => x.amount)).toEqual([3000, 3000]);

        // (b) direct: a historical full loss that reversed the purchase and got its write-off; a later partial is counted after it ONCE
        // (cumulative 4900, never 9800), above the cap: reviewed; the reversal and the write-off stay exactly one each
        const p = await directPurchase('b2');
        const hd = await recordLoss(p.paymentId, 'direct_purchase', p.amount);
        await markBeforeS0c10(hd.disputeId);
        await losses().drainOnce();
        expect(await one(`SELECT outcome FROM dispute_loss_effect WHERE "disputeId" = $1`, [hd.disputeId])).toEqual({ outcome: 'reversed_purchase' });
        await reconcile();
        const writeOff = await one(`SELECT id, "disputeId", amount::int AS amount, xmin::text AS xmin FROM financial_loss WHERE "paymentId" = $1`, [p.paymentId]);
        expect(writeOff).toMatchObject({ disputeId: hd.disputeId, amount: p.amount });
        expect(await capOf(hd.disputeId)).toMatchObject({ beforeS0c10: true, cumulativeBefore: 0, firstFull: true });
        const nd = await loseDirect(p.paymentId, p.amount, 100);
        expect(await capOf(nd)).toMatchObject({ beforeS0c10: false, cumulativeBefore: p.amount, withinCap: false, firstFull: false });
        expect(await one(`SELECT state, reason FROM dispute_loss_effect_attempt WHERE "disputeId" = $1`, [nd])).toEqual({ state: 'review', reason: 'chargeback_exceeds_capture' });
        await reconcile();
        expect((await admin.query(`SELECT id, "disputeId", amount::int AS amount, xmin::text AS xmin FROM financial_loss WHERE "paymentId" = $1`, [p.paymentId])).rows).toEqual([writeOff]);
        expect(await count(`SELECT count(*) AS n FROM subscription_purchase_reversal r JOIN subscription_purchase x ON x.id = r."purchaseId" WHERE x."paymentRequestId" = $1`, [p.paymentRequestId])).toBe(1);

        // (c) assisted, committed obligation: a historical full loss opened the obligation; a later partial is counted after it ONCE
        // (cumulative the gross, never twice it) and is repeated_loss; the obligation is unchanged (last: its T3 restricts ORG's new requests)
        const r2 = await collected({ unit: 6100, fee: 400 });
        const s2 = await started(r2.id);
        await t.bus.deliver(s2.ev('payment.succeeded'));
        const ho = await recordLoss(s2.paymentId, 'assisted_settlement', amount);
        await markBeforeS0c10(ho.disputeId);
        await losses().drainOnce();
        expect(await recovery().visit(ho.disputeId)).toBe('opened');
        const obligation = await one(`SELECT id, status, "baseAmount"::int AS base, xmin::text AS xmin FROM recovery_obligation WHERE "disputeId" = $1`, [ho.disputeId]);
        const no = await recordLoss(s2.paymentId, 'assisted_settlement', amount, 200);
        await losses().drainOnce();
        expect(await capOf(no.disputeId)).toMatchObject({ cumulativeBefore: amount, withinCap: false, firstFull: false });
        expect(await recovery().visit(no.disputeId)).toBe('review');
        expect(await reviewOf(no.disputeId)).toEqual({ reason: 'repeated_loss' });
        expect((await admin.query(`SELECT id, status, "baseAmount"::int AS base, xmin::text AS xmin FROM recovery_obligation WHERE "purchaseId" = $1`,
          [(await purchaseOf(s2.paymentId)).id])).rows).toEqual([obligation]);
      });

      it('C-2: four distinct authentic full losses of one direct capture, applied by four concurrent transactions: one reversal, one write-off, three recorded losses in review; decided in cap-row order, not by time', async () => {
        const p = await directPurchase('b2');
        const ds: string[] = [];
        for (let i = 0; i < 4; i++) ds.push((await recordLoss(p.paymentId, 'direct_purchase', p.amount)).disputeId);
        const facts = (await admin.query(`SELECT "chargebackFactId", "chargebackAmount"::int AS amount FROM payment_dispute_loss WHERE "disputeId" = ANY($1::uuid[])`, [ds])).rows;
        expect(new Set(facts.map((f) => f.chargebackFactId)).size).toBe(4); // four distinct provider debits
        const outs = await Promise.all(ds.map((d) => losses().apply(d))); // four pool connections: independent concurrent transactions
        const reversed = ds.filter((_, i) => outs[i]!.kind === 'applied' && (outs[i] as { outcome: string }).outcome === 'reversed_purchase');
        expect(reversed).toHaveLength(1);
        const reviewed = outs.filter((o) => o.kind === 'review').map((o) => (o as { reason: string }).reason);
        expect(reviewed).toHaveLength(3);
        for (const reason of reviewed) expect(['reversed_by_another_chargeback', 'chargeback_exceeds_capture']).toContain(reason);
        // the cap rows are the decision order: exact prefix sums, and the one first full row is the loss that reversed the purchase
        const rows = (await admin.query(`SELECT "disputeId", "cumulativeBefore"::int AS c, "firstFull" FROM capture_loss_cap WHERE "disputeId" = ANY($1::uuid[]) ORDER BY 2`, [ds])).rows;
        expect(rows.map((x) => x.c)).toEqual([0, p.amount, 2 * p.amount, 3 * p.amount]);
        expect(rows.filter((x) => x.firstFull).map((x) => x.disputeId)).toEqual(reversed);
        await Promise.all([reconcile(), reconcile()]);
        await reconcile();
        expect((await admin.query(`SELECT "disputeId" FROM financial_loss WHERE "paymentId" = $1`, [p.paymentId])).rows).toEqual([{ disputeId: reversed[0] }]);
        expect(await count(`SELECT count(*) AS n FROM subscription_purchase_reversal r JOIN subscription_purchase x ON x.id = r."purchaseId" WHERE x."paymentRequestId" = $1`, [p.paymentRequestId])).toBe(1);
        expect(await count(`SELECT count(*) AS n FROM subscription_purchase_reversal_cause c JOIN subscription_purchase x ON x.id = c."purchaseId" WHERE x."paymentRequestId" = $1`, [p.paymentRequestId])).toBe(1);
        // every debit stays recorded at its own figures; each unapplied one is visible as a non-acknowledgeable review case
        expect(facts.map((f) => f.amount)).toEqual([p.amount, p.amount, p.amount, p.amount]);
        for (const d of ds.filter((x) => x !== reversed[0])) {
          expect(await caseOf('contradictory_effect', d)).toMatchObject({ detail: 'dispute_effect_review', resolution: null });
        }
      });

      it('order of visits: the later loss visited FIRST is still repeated_loss (the evidence decides, not which worker ran first); the first then opens the one obligation', async () => {
        const r = await collected({ unit: 6100, fee: 400 });
        const s = await started(r.id);
        await t.bus.deliver(s.ev('payment.succeeded'));
        const amount = Number(s.inv.total);
        const purchase = await purchaseOf(s.paymentId);
        const a = await recordLoss(s.paymentId, 'assisted_settlement', amount);
        expect(await losses().apply(a.disputeId)).toMatchObject({ reason: 'assisted_purchase_preserved' });
        const b = await recordLoss(s.paymentId, 'assisted_settlement', amount);
        expect(await losses().apply(b.disputeId)).toMatchObject({ reason: 'assisted_purchase_preserved' });
        expect(await capOf(a.disputeId)).toMatchObject({ firstFull: true });
        expect(await capOf(b.disputeId)).toMatchObject({ firstFull: false, cumulativeBefore: amount });
        expect(await recovery().visit(b.disputeId)).toBe('review');
        expect(await reviewOf(b.disputeId)).toEqual({ reason: 'repeated_loss' });
        expect(await obligations(purchase.id)).toBe(0);
        expect(await recovery().visit(a.disputeId)).toBe('opened');
        expect(await obligations(purchase.id)).toBe(1);
      });

      it('crash and retry: a cap row written before a crash is used once; replays and repeated passes decide nothing twice', async () => {
        const r = await collected({ unit: 6100, fee: 400 });
        const s = await started(r.id);
        await t.bus.deliver(s.ev('payment.succeeded'));
        const amount = Number(s.inv.total);
        const x = await recordLoss(s.paymentId, 'assisted_settlement', amount);
        // CONTROLLED FAILURE: the cap row committed, the worker stopped before its decision (as after a crash between the two transactions)
        await admin.query(`INSERT INTO capture_loss_cap ("disputeId") VALUES ($1)`, [x.disputeId]);
        expect(await losses().apply(x.disputeId)).toEqual({ kind: 'applied', outcome: 'none', reason: 'assisted_purchase_preserved' });
        expect(await losses().apply(x.disputeId)).toEqual({ kind: 'already_applied' });
        expect(await recovery().visit(x.disputeId)).toBe('opened');
        expect(await recovery().visit(x.disputeId)).toBe('already');
        expect(await count(`SELECT count(*) AS n FROM capture_loss_cap WHERE "disputeId" = $1`, [x.disputeId])).toBe(1);
        // a direct loss: the same, through the dispute-loss worker
        const p = await directPurchase('b1');
        const y = await recordLoss(p.paymentId, 'direct_purchase', p.amount);
        await admin.query(`INSERT INTO capture_loss_cap ("disputeId") VALUES ($1)`, [y.disputeId]);
        expect(await losses().apply(y.disputeId)).toMatchObject({ kind: 'applied', outcome: 'reversed_purchase' });
        expect(await losses().apply(y.disputeId)).toEqual({ kind: 'already_applied' });
        await reconcile();
        await reconcile();
        expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "paymentId" = $1`, [p.paymentId])).toBe(1);
      });

      it('the database alone (guards bypassed where stated): Constraint B by uniqueness, Constraint A by the obligation guard, one write-off per capture, reasons proven, the cap row derived and append-only', async () => {
        const insertObligation = (disputeId: string, purchaseId: string, b: Row) => admin.query(`INSERT INTO recovery_obligation ("disputeId", "assistanceRequestId", "purchaseId",
          "organizationId", "companyId", "platformId", "baseAmount", currency) VALUES ($1, $2, $3, $4, $5, $6, $7, 'TND')`, [disputeId, b.assistanceRequestId, purchaseId, b.organizationId, b.companyId, b.platformId, b.baseAmount]);
        // Constraint A, independently: a purchase with NO obligation, whose full loss follows a partial (above the cap)
        const l = await assistedLoss({ partial: true });
        const full = await lose(l.paymentId, l.amount);
        const lb = await one(`SELECT s."assistanceRequestId", a."organizationId", $2::uuid AS "companyId", a."platformId", a."baseAmount" FROM subscription_purchase s
          JOIN assistance_request a ON a.id = s."assistanceRequestId" WHERE s.id = $1`, [l.purchaseId, COMPANY]);
        await expect(insertObligation(full, l.purchaseId, lb)).rejects.toMatchObject({ constraint: 'recovery_obligation_loss_cap' });
        // a review reason must be proven by its evidence
        await expect(admin.query(`INSERT INTO recovery_review ("disputeId", reason) VALUES ($1, 'repeated_loss')`, [full])).rejects.toMatchObject({ constraint: 'recovery_review_evidence' });
        await expect(admin.query(`INSERT INTO recovery_review ("disputeId", reason) VALUES ($1, 'chargeback_exceeds_capture')`, [l.disputeId])).rejects.toMatchObject({ constraint: 'recovery_review_evidence' });
        // a direct write-off only for a loss that reversed its purchase; a second one for the capture refused even with every trigger disabled
        const p = await directPurchase('b2');
        const d1 = await loseDirect(p.paymentId, p.amount);
        await reconcile();
        const d2 = await loseDirect(p.paymentId, p.amount);
        const lossFor = (disputeId: string) => one(`SELECT "chargebackFactId" FROM payment_dispute_loss WHERE "disputeId" = $1`, [disputeId]);
        const directWriteOff = async (q: pg.Pool | pg.PoolClient, disputeId: string) => q.query(`INSERT INTO financial_loss (kind, "evidenceKey", "companyId", "paymentId", "disputeId", amount, currency)
          VALUES ('direct_chargeback_write_off', $1, $2, $3, $4, $5, 'TND')`, [(await lossFor(disputeId)).chargebackFactId, COMPANY, p.paymentId, disputeId, p.amount]);
        await expect(directWriteOff(admin, d2)).rejects.toMatchObject({ constraint: 'financial_loss_reversal' });
        const c2 = await admin.connect();
        try {
          await c2.query(`SET session_replication_role = replica`);
          await expect(directWriteOff(c2, d2)).rejects.toMatchObject({ constraint: 'financial_loss_direct_write_off_capture' });
        } finally {
          await c2.query(`SET session_replication_role = origin`);
          c2.release();
        }
        expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "paymentId" = $1`, [p.paymentId])).toBe(1);
        expect(await one(`SELECT "disputeId" FROM financial_loss WHERE "paymentId" = $1`, [p.paymentId])).toEqual({ disputeId: d1 });
        // the cap row: any value a caller supplies is replaced by the database's; the row and the loss are append-only
        const r = await collected({ unit: 6100, fee: 400 });
        const s = await started(r.id);
        await t.bus.deliver(s.ev('payment.succeeded'));
        const x = await recordLoss(s.paymentId, 'assisted_settlement', Number(s.inv.total), 50);
        await admin.query(`INSERT INTO capture_loss_cap ("disputeId", "captureKey", "beforeS0c10", gross, currency, "chargebackAmount", "sameCurrency", "cumulativeBefore", "withinCap", "firstFull")
          VALUES ($1, 'forged', true, 50, 'TND', 50, true, 0, true, true)`, [x.disputeId]);
        expect(await capOf(x.disputeId)).toMatchObject({ captureKey: `settling:${s.paymentId}`, beforeS0c10: false, gross: Number(s.inv.total), chargebackAmount: 50, cumulativeBefore: 0, withinCap: true, firstFull: false });
        await expect(admin.query(`UPDATE capture_loss_cap SET "firstFull" = true WHERE "disputeId" = $1`, [x.disputeId])).rejects.toThrow(/append-only/);
        await expect(admin.query(`DELETE FROM capture_loss_cap WHERE "disputeId" = $1`, [x.disputeId])).rejects.toThrow(/append-only/);
        await expect(admin.query(`UPDATE payment_dispute_loss SET "chargebackAmount" = 1 WHERE "disputeId" = $1`, [x.disputeId])).rejects.toThrow(/append-only/);
        // a new loss can never claim to predate S0-C10
        expect(await lossRow(x.disputeId)).toMatchObject({ beforeS0c10: false });
        // Constraint B, last (its obligation restricts the Organization's new requests, T3)
        const o = await opened();
        const second = await lose(o.paymentId, o.amount);
        const base = await one(`SELECT "assistanceRequestId", "organizationId", "companyId", "platformId", "baseAmount" FROM recovery_obligation WHERE id = $1`, [o.obligationId]);
        // Constraint B holds even with every trigger disabled (the uniqueness is not application logic)
        const cl = await admin.connect();
        try {
          await cl.query(`SET session_replication_role = replica`);
          await expect(cl.query(`INSERT INTO recovery_obligation ("disputeId", "assistanceRequestId", "purchaseId", "organizationId", "companyId", "platformId", "baseAmount", currency)
            VALUES ($1, $2, $3, $4, $5, $6, $7, 'TND')`, [second, base.assistanceRequestId, o.purchaseId, base.organizationId, base.companyId, base.platformId, base.baseAmount]))
            .rejects.toMatchObject({ constraint: 'recovery_obligation_purchase' });
        } finally {
          await cl.query(`SET session_replication_role = origin`);
          cl.release();
        }
      });

      /** A database migrated up to 0048 (before S0-C10), seeded by `seed` through a superuser session with triggers off, then fully migrated. */
      const before0049 = async (name: string, seed: (c: pg.Client) => Promise<void>) => {
        const pre = await createTestDatabase(env.TEST_DATABASE_ADMIN_URL, name);
        const dir = mkdtempSync(join(tmpdir(), 'billing-pre-0049-'));
        const c = new pg.Client({ connectionString: pre.url });
        try {
          for (const f of readdirSync(billingMigrationsDir)) if (f < '0049') copyFileSync(join(billingMigrationsDir, f), join(dir, f));
          await runMigrations(pre.url, [kitMigrationsDir, dir]);
          await c.connect();
          await c.query(`SET session_replication_role = replica`);
          await seed(c);
          await c.query(`SET session_replication_role = origin`);
          const migrated = await runMigrations(pre.url, [kitMigrationsDir, billingMigrationsDir]).then(() => null, (e: Error) => e);
          return { migrated, c, pre };
        } catch (e) {
          await c.end().catch(() => undefined);
          await pre.drop();
          throw e;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };
      const lossSql = `INSERT INTO payment_dispute_loss ("disputeId", "paymentId", "paymentRequestId", "disputeAmount", currency, "chargebackFactId", "chargebackAmount",
        "chargebackCurrency", "lostAt", source, "captureBasis") VALUES ($1, $2, $3, 5600, 'TND', $4, 5600, 'TND', now(), 'reconciliation', 'settling_capture')`;

      it('item 13: historical duplicate obligations, or two direct write-offs of one capture, refuse migration 0049, which changes nothing', async () => {
        for (const kind of ['obligations', 'write_offs'] as const) {
          const purchaseId = randomUUID();
          const paymentId = randomUUID();
          const { migrated, c, pre } = await before0049(`billings0c10dup${kind === 'obligations' ? 'o' : 'w'}`, async (q) => {
            for (let i = 0; i < 2; i++) {
              if (kind === 'obligations') {
                await q.query(`INSERT INTO recovery_obligation ("disputeId", "assistanceRequestId", "purchaseId", "organizationId", "companyId", "platformId", "baseAmount", currency)
                  VALUES ($1, $2, $3, $4, $5, $6, 6100, 'TND')`, [randomUUID(), randomUUID(), purchaseId, randomUUID(), COMPANY, PLATFORM]);
              } else {
                await q.query(`INSERT INTO financial_loss (kind, "evidenceKey", "companyId", "paymentId", "disputeId", amount, currency)
                  VALUES ('direct_chargeback_write_off', $1, $2, $3, $4, 4900, 'TND')`, [randomUUID(), COMPANY, paymentId, randomUUID()]);
              }
            }
          });
          try {
            // the runner reports the file and the code only (never the database's text); the preflight raises P0001, so this is its refusal,
            // not a later unique constraint failing on the duplicates (23505)
            expect(migrated?.message).toMatch(/^0049_s0c10_chargeback_loss_cap\.sql failed and was rolled back: .*code=P0001$/);
            expect((await c.query(`SELECT count(*)::int AS n FROM schema_migrations WHERE name = '0049_s0c10_chargeback_loss_cap.sql'`)).rows[0].n).toBe(0);
            expect((await c.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'payment_dispute_loss' AND column_name = 'beforeS0c10'`)).rows[0].n).toBe(0);
            expect((await c.query(`SELECT to_regclass('capture_loss_cap') AS t`)).rows[0].t).toBeNull();
            expect((await c.query(kind === 'obligations' ? `SELECT count(*)::int AS n FROM recovery_obligation WHERE "purchaseId" = $1` : `SELECT count(*)::int AS n FROM financial_loss WHERE "paymentId" = $1`,
              [kind === 'obligations' ? purchaseId : paymentId])).rows[0].n).toBe(2);
          } finally {
            await c.end();
            await pre.drop();
          }
        }
      });

      it('O-1: migration 0049 marks every existing loss as recorded before S0-C10 without writing it; a later loss is never marked so', async () => {
        const id = randomUUID();
        let before: Row = {};
        const { migrated, c, pre } = await before0049('billings0c10mark', async (q) => {
          await q.query(lossSql, [id, randomUUID(), randomUUID(), randomUUID()]);
          before = (await q.query(`SELECT xmin::text AS xmin, ctid::text AS ctid FROM payment_dispute_loss WHERE "disputeId" = $1`, [id])).rows[0];
        });
        try {
          expect(migrated).toBeNull();
          expect((await c.query(`SELECT "beforeS0c10", xmin::text AS xmin, ctid::text AS ctid FROM payment_dispute_loss WHERE "disputeId" = $1`, [id])).rows[0])
            .toEqual({ beforeS0c10: true, ...before });
          expect((await c.query(`SELECT count(*)::int AS n FROM capture_loss_cap`)).rows[0].n).toBe(0); // no historical ledger row is generated
        } finally {
          await c.end();
          await pre.drop();
        }
        // in this suite's database: a loss inserted claiming to predate S0-C10 is marked as it is (the trigger decides, not the caller)
        const p = await directPurchase('b1');
        const x = await recordLoss(p.paymentId, 'direct_purchase', p.amount, 10);
        const forged = randomUUID();
        await admin.query(`INSERT INTO payment_dispute_loss ("disputeId", "paymentId", "paymentRequestId", "disputeAmount", currency, "chargebackFactId", "chargebackAmount",
          "chargebackCurrency", "lostAt", source, "captureBasis", "beforeS0c10")
          SELECT $1, "paymentId", "paymentRequestId", "disputeAmount", currency, gen_random_uuid(), 10, "chargebackCurrency", "lostAt", 'reconciliation', "captureBasis", true
            FROM payment_dispute_loss WHERE "disputeId" = $2`, [forged, x.disputeId]);
        expect(await lossRow(forged)).toMatchObject({ beforeS0c10: false });
      });

      describe('O-1 Option B: losses recorded before 0049 (LABELLED FIXTURE: marked as the migration marks them)', () => {
        it('a capture\'s ONLY historical loss, not yet visited, is provably its first: R6F-8 still opens its obligation', async () => {
          const r = await collected({ unit: 6100, fee: 400 });
          const s = await started(r.id);
          await t.bus.deliver(s.ev('payment.succeeded'));
          const x = await recordLoss(s.paymentId, 'assisted_settlement', Number(s.inv.total));
          await markBeforeS0c10(x.disputeId);
          await losses().drainOnce();
          expect(await recovery().visit(x.disputeId)).toBe('opened');
          expect(await capOf(x.disputeId)).toMatchObject({ beforeS0c10: true, cumulativeBefore: 0, withinCap: true, firstFull: true });
        });

        it('two historical full losses of one capture: their order cannot be proven, so NEITHER opens an obligation; both are kept and reviewed', async () => {
          const r = await collected({ unit: 6100, fee: 400 });
          const s = await started(r.id);
          await t.bus.deliver(s.ev('payment.succeeded'));
          const amount = Number(s.inv.total);
          const purchase = await purchaseOf(s.paymentId);
          const a = await recordLoss(s.paymentId, 'assisted_settlement', amount);
          const b = await recordLoss(s.paymentId, 'assisted_settlement', amount);
          await markBeforeS0c10(a.disputeId, b.disputeId);
          await losses().drainOnce();
          await recovery().drainOnce();
          for (const d of [a.disputeId, b.disputeId]) {
            expect(await capOf(d)).toMatchObject({ beforeS0c10: true, cumulativeBefore: null, withinCap: false, firstFull: false, chargebackAmount: amount });
            expect(await reviewOf(d)).toEqual({ reason: 'chargeback_exceeds_capture' });
          }
          expect(await obligations(purchase.id)).toBe(0);
          await reconcile();
          expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'chargeback_loss_review' AND "evidenceKey" = ANY($1::uuid[])`, [[a.disputeId, b.disputeId]])).toBe(2);
        });

        it('a loss after S0-C10 follows EVERY historical loss of its capture: a committed historical obligation makes it repeated_loss, counted after the historical amount', async () => {
          const r = await collected({ unit: 6100, fee: 400 });
          const s = await started(r.id);
          await t.bus.deliver(s.ev('payment.succeeded'));
          const amount = Number(s.inv.total);
          const old = await recordLoss(s.paymentId, 'assisted_settlement', amount);
          await markBeforeS0c10(old.disputeId);
          await losses().drainOnce();
          expect(await recovery().visit(old.disputeId)).toBe('opened');
          // LABELLED FIXTURE: an obligation committed before 0049 has no cap row (the pre-0049 worker never wrote one); its row is removed
          // here (superuser, triggers off) so the obligation alone, not a first-full cap row, is the evidence the later loss meets
          const cl = await admin.connect();
          try {
            await cl.query(`SET session_replication_role = replica`);
            await cl.query(`DELETE FROM capture_loss_cap WHERE "disputeId" = $1`, [old.disputeId]);
          } finally {
            await cl.query(`SET session_replication_role = origin`);
            cl.release();
          }
          const later = await lose(s.paymentId, amount, 300);
          expect(await capOf(later)).toMatchObject({ beforeS0c10: false, cumulativeBefore: amount, withinCap: false });
          expect(await recovery().visit(later)).toBe('review');
          expect(await reviewOf(later)).toEqual({ reason: 'repeated_loss' });
        });

        it('a historical loss already in review keeps exactly that review: no cap row, no new reason, no second case, its case still open', async () => {
          const p = await directPurchase('b2');
          // two partials whose sum exceeds the capture, both reviewed by the pre-0049 worker (LABELLED FIXTURE: its review rows, as it wrote
          // them, with no cap row); under S0-C10 the second would be chargeback_exceeds_capture, but a recorded review is never re-derived
          const a = await recordLoss(p.paymentId, 'direct_purchase', p.amount, p.amount - 1000);
          const b = await recordLoss(p.paymentId, 'direct_purchase', p.amount, p.amount - 1000);
          await markBeforeS0c10(a.disputeId, b.disputeId);
          for (const d of [a.disputeId, b.disputeId]) {
            await admin.query(`INSERT INTO dispute_loss_effect_attempt ("disputeId", state, reason, "workAfter") VALUES ($1, 'review', 'partial_chargeback_threshold_open', now())`, [d]);
          }
          await reconcile();
          const before = await caseOf('partial_chargeback', b.disputeId);
          expect(before).toMatchObject({ resolution: null });
          await losses().drainOnce();
          for (const d of [a.disputeId, b.disputeId]) {
            expect(await losses().apply(d)).toEqual({ kind: 'review', reason: 'partial_chargeback_threshold_open' });
            expect(await one(`SELECT state, reason FROM dispute_loss_effect_attempt WHERE "disputeId" = $1`, [d])).toEqual({ state: 'review', reason: 'partial_chargeback_threshold_open' });
            expect(await count(`SELECT count(*) AS n FROM capture_loss_cap WHERE "disputeId" = $1`, [d])).toBe(0);
          }
          await reconcile();
          expect(await caseOf('partial_chargeback', b.disputeId)).toMatchObject({ id: before.id, resolution: null });
          expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "evidenceKey" = $1`, [b.disputeId])).toBe(1);
          // a NEW loss of that capture still counts both historical amounts before it
          const later = await loseDirect(p.paymentId, p.amount, 100);
          expect(await capOf(later)).toMatchObject({ cumulativeBefore: 2 * (p.amount - 1000), withinCap: false });
        });
      });
    });

    it('isolation and authority: another Company sees nothing; a member is refused; the database refuses an unsupported resolution and any edit', async () => {
      const p = await directPurchase('b2');
      const factId = randomUUID();
      put(asItem('over_return', { paymentId: p.paymentId, factId, amount: 100, currency: 'TND' }));
      put(asItem('refund_discrepancy', { paymentId: p.paymentId, amount: p.amount, currency: 'TND' }));
      await reconcile();
      const c = await caseOf('over_return', factId);
      expect((await cases('', 'foreign-owner-tok').expect(200)).body.items).toEqual([]);
      expect((await send(request(server()).get(`/billing/admin/reconciliation-cases/${c.id}`), 'foreign-owner-tok', null)).status).toBe(404);
      expect((await cases('', 'member-tok')).status).toBe(403);
      expect((await cases('?status=closed')).body).toMatchObject({ code: 'invalid_reconciliation_request' });
      await expect(admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, "resolvedByUserId", reason) VALUES ($1, 'acknowledged', $2, 'reviewed_no_financial_effect')`,
        [(await caseOf('late_success', randomUUID()))?.id ?? c.id, U.owner])).rejects.toThrow();
      await expect(admin.query(`UPDATE reconciliation_case SET amount = 1 WHERE id = $1`, [c.id])).rejects.toThrow();
      await expect(admin.query(`INSERT INTO financial_loss (kind, "evidenceKey", "companyId", "paymentId", amount, currency) VALUES ('over_return', $1, $2, $3, 1, 'TND')`,
        [randomUUID(), OTHER_COMPANY, p.paymentId])).rejects.toMatchObject({ constraint: 'financial_loss_evidence' });
      await expect(admin.query(`INSERT INTO financial_loss (kind, "evidenceKey", "companyId", "obligationId", amount, currency, "recordedByUserId", "receiptId", "consumeRef")
        VALUES ('recovery_write_off', gen_random_uuid(), $1, gen_random_uuid(), 1, 'TND', gen_random_uuid(), gen_random_uuid(), gen_random_uuid())`, [COMPANY])).rejects.toThrow();
    });

    // ───────────────────────────────────────────── Core V2 G6 financial-loss provenance (the Owner's GO 2026-11-21: D-FL-1 Option D, D-FL-2 to D-FL-5)
    describe('Core V2 G6: financial_loss.recorded asserts a trusted Company only for a checkout-proven loss', () => {
      const PLATFORM_B = randomUUID(); // Company B's own checkout Platform
      const PLATFORM_C = randomUUID(); // a Platform whose billing_platform row a labelled fixture removes
      const tampered = new Set<string>(); // losses whose rows a labelled fixture re-pointed AFTER their event was written
      beforeAll(async () => {
        for (const [platformId, companyId] of [[PLATFORM_B, OTHER_COMPANY], [PLATFORM_C, COMPANY]]) {
          await admin.query(`INSERT INTO billing_platform ("platformId", "companyId", currency, "createdBy") VALUES ($1, $2, 'TND', $3)`, [platformId, companyId, randomUUID()]);
        }
      });
      /** The one `financial_loss.recorded` intent of a loss: its envelope version and payload. */
      const lossEvent = async (lossId: string) => {
        const { rows } = await admin.query(`SELECT "eventVersion" AS version, payload FROM outbox WHERE name = 'audit.financial_loss.recorded' AND payload->'resource'->>'id' = $1`, [lossId]);
        expect(rows, lossId).toHaveLength(1);
        return rows[0] as { version: number; payload: Row };
      };
      const lossOf = (where: string, param: string) => one(`SELECT id, kind, amount::int AS amount, "companyId", "organizationId" FROM financial_loss WHERE ${where} = $1`, [param]);
      /** Payment accepts the request, then reports its verified success (the S6a fixture's second half, for any invoice of a user payer). */
      const paid = async (invoiceId: string, paymentRequestId: string, seller: string) => {
        const inv = await one(`SELECT * FROM invoice WHERE id = $1`, [invoiceId]);
        const paymentId = randomUUID();
        payment.outcomes.set(paymentRequestId, { kind: 'accepted', snapshot: {
          paymentId, paymentRequestId, status: 'pending', amount: Number(inv.total), currency: inv.currency, sourceType: 'invoice', sourceId: inv.id,
          payer: { type: 'user', id: inv.payerId }, seller: { type: 'company', id: seller }, organizationId: null, closedAt: null,
        } as PaymentSnapshot });
        await dispatch();
        const id = randomUUID();
        await t.bus.deliver({ id, name: 'payment.succeeded', payload: {
          paymentId, producer: 'billing-service', paymentRequestId, sourceType: 'invoice', sourceId: inv.id, payer: { type: 'user', id: inv.payerId },
          seller: { type: 'company', id: seller }, organizationId: null, amount: Number(inv.total), currency: inv.currency, revision: 1, ...(await paymentPurposeOf(admin, inv.id)), liveMode: false,
        }, headers: { eventId: id, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } });
        expect(await count(`SELECT count(*) AS n FROM subscription_purchase WHERE "invoiceId" = $1 AND purpose = 'direct_purchase'`, [inv.id])).toBe(1);
        return { paymentId, invoiceId, amount: Number(inv.total) };
      };
      /** A real checkout (the reserved `billing-checkout` producer) of an Owner product of `platformId`, whose Company is `companyId`. */
      const checkout = async (platformId = PLATFORM, companyId = COMPANY, buyer = 'b2') => {
        const productId = (await admin.query(`INSERT INTO product (producer, "sellerType", "sellerId", code, name, status, "subscriptionTarget", "platformId")
          VALUES ('billing-owner', 'company', $1, $2, 'Personal plan', 'active', 'personal', $3) RETURNING id`, [companyId, `g6fl-${++seq}`, platformId])).rows[0].id as string;
        const priceId = await priceOf(productId, 4900);
        const c = await send(request(server()).post('/billing/checkout/direct'), buyer, key()).send({ platformId, productId, priceId });
        expect(c.status, JSON.stringify(c.body)).toBe(201);
        return paid(c.body.invoiceId, c.body.paymentRequestId, companyId);
      };
      /**
       * B-029 / B-031: a SERVICE caller's own personal product and invoice, whose seller the caller chooses (here the checkout Platform's real
       * Company, the strongest spoof: every Company value then agrees, and only provenance tells them apart). Routed `direct_purchase`.
       */
      const servicePurchase = async (seller = COMPANY) => {
        const svc = (path: string, body: object) => request(server()).post(path).set('authorization', `Bearer ${producer.token}`).send(body);
        const prod = await svc('/billing/products', { seller: { type: 'company', id: seller }, code: `g6fl-svc-${++seq}`, name: 'Service plan', subscriptionTarget: 'personal', platformId: PLATFORM });
        expect(prod.status, JSON.stringify(prod.body)).toBe(201);
        const price = await svc('/billing/prices', { productId: prod.body.id, clientReference: `g6fl-${++seq}`, currency: 'TND', unitAmount: 4900, interval: 'recurring',
          intervalUnit: 'month', intervalCount: 1, effectiveFrom: new Date(Date.now() - 60_000).toISOString() });
        expect(price.status, JSON.stringify(price.body)).toBe(201);
        const inv = await svc('/billing/invoices', { invoiceRequestId: randomUUID(), seller: { type: 'company', id: seller }, payer: { type: 'user', id: U.b2 },
          sourceType: 'contract', sourceId: `g6fl-${++seq}`, issuerSnapshot: { schemaVersion: 1 }, billToSnapshot: { schemaVersion: 1 }, lines: [{ priceId: price.body.id, quantity: 1 }] });
        expect(inv.status, JSON.stringify(inv.body)).toBe(201);
        const issued = await svc(`/billing/invoices/${inv.body.id}/issue`, {});
        expect([issued.status, issued.body.routing?.purpose], JSON.stringify(issued.body)).toEqual([200, 'direct_purchase']);
        const pr = await send(request(server()).post(`/billing/invoices/${inv.body.id}/payment-requests`), 'b2', null).send();
        expect(pr.status, JSON.stringify(pr.body)).toBe(201);
        expect((await one(`SELECT producer FROM invoice WHERE id = $1`, [inv.body.id])).producer).toBe('test-producer');
        return paid(inv.body.id, pr.body.id, seller);
      };
      const overReturn = async (paymentId: string, amount = 300) => {
        const factId = randomUUID();
        put(asItem('over_return', { paymentId, factId, amount, currency: 'TND', detail: { factAmount: 4900 + amount, intended: 4900 } }));
        await reconcile();
        return { factId, loss: await lossOf(`"evidenceKey"`, factId) };
      };
      const chargebackWriteOff = async (p: { paymentId: string; amount: number }) => {
        const disputeId = await loseDirect(p.paymentId, p.amount);
        await reconcile();
        return { disputeId, loss: await lossOf(`"disputeId"`, disputeId) };
      };

      it('checkout over-return and full chargeback write-off: version 2 with the billing_platform Company; no Platform; the losses and cases as before', async () => {
        const a = await checkout();
        const o = await overReturn(a.paymentId);
        expect(o.loss).toMatchObject({ kind: 'over_return', amount: 300, companyId: COMPANY, organizationId: null });
        expect(await caseOf('over_return', o.factId)).toMatchObject({ resolution: 'loss_recognized', amount: '300' });
        const oe = await lossEvent(o.loss.id);
        expect([oe.version, oe.payload.companyId, 'platformId' in oe.payload, oe.payload.organizationId, oe.payload.changes]).toEqual([2, COMPANY, false, null,
          { kind: 'over_return', amount: 300, evidence_id: o.factId }]);
        const b = await checkout();
        const w = await chargebackWriteOff(b);
        expect(w.loss).toMatchObject({ kind: 'direct_chargeback_write_off', amount: b.amount, companyId: COMPANY });
        const we = await lossEvent(w.loss.id);
        expect([we.version, we.payload.companyId, 'platformId' in we.payload]).toEqual([2, COMPANY, false]);
        await reconcile(); // a later pass: no second loss, no second (or upgraded) event
        await lossEvent(o.loss.id);
        await lossEvent(w.loss.id);
      });

      it('Company isolation: Company B\'s checkout loss carries Company B, never A; the Owner reads (BIL-34, unchanged) stay per Company', async () => {
        const b = await checkout(PLATFORM_B, OTHER_COMPANY);
        const o = await overReturn(b.paymentId);
        expect(o.loss.companyId).toBe(OTHER_COMPANY);
        expect((await lossEvent(o.loss.id)).payload.companyId).toBe(OTHER_COMPANY);
        const a = await overReturn((await checkout()).paymentId);
        expect((await lossEvent(a.loss.id)).payload.companyId).toBe(COMPANY);
        const listed = async (bearer: string) => ((await send(request(server()).get('/billing/admin/financial-losses'), bearer, null).expect(200)).body.items as Row[]).map((l) => l.id);
        expect(await listed('owner-tok')).toContain(a.loss.id);
        expect(await listed('owner-tok')).not.toContain(o.loss.id);
        expect(await listed('foreign-owner-tok')).toContain(o.loss.id);
        expect(await listed('foreign-owner-tok')).not.toContain(a.loss.id);
      });

      it('service-token seller spoofing: a service caller\'s product sold "by" the checkout Company (or another) records the same losses, but asserts NO Company', async () => {
        const spoof = await servicePurchase(COMPANY);
        const o = await overReturn(spoof.paymentId);
        expect(o.loss).toMatchObject({ kind: 'over_return', amount: 300, companyId: COMPANY }); // the financial fact is unchanged
        expect(await caseOf('over_return', o.factId)).toMatchObject({ resolution: 'loss_recognized' });
        const oe = await lossEvent(o.loss.id);
        expect([oe.version, 'companyId' in oe.payload, 'platformId' in oe.payload]).toEqual([2, false, false]);
        const w = await chargebackWriteOff(await servicePurchase(COMPANY));
        expect(w.loss).toMatchObject({ kind: 'direct_chargeback_write_off', companyId: COMPANY });
        const we = await lossEvent(w.loss.id);
        expect([we.version, 'companyId' in we.payload]).toEqual([2, false]);
        // a seller naming another Company: its loss is that Company's in Billing (as before), never trusted scope of it
        const other = await overReturn((await servicePurchase(OTHER_COMPANY)).paymentId);
        expect(other.loss.companyId).toBe(OTHER_COMPANY);
        expect('companyId' in (await lossEvent(other.loss.id)).payload).toBe(false);
      });

      it('missing, contradictory or ambiguous ownership derives no Company (LABELLED superuser fixtures past the immutability triggers)', async () => {
        const derive = (lossId: string) => trustedLossCompany(admin as never, lossId);
        const cases: Array<[string, (f: { loss: Row; paymentId: string; invoiceId: string }) => Promise<void>]> = [
          ['loss Company differs', (f) => backdate(f.loss.id, `UPDATE financial_loss SET "companyId" = $2 WHERE id = $1`, [OTHER_COMPANY])],
          ['invoice seller differs', (f) => backdate(f.invoiceId, `UPDATE invoice SET "sellerId" = $2 WHERE id = $1`, [OTHER_COMPANY])],
          ['product seller differs', (f) => backdate(f.invoiceId, `UPDATE product SET "sellerId" = $2 WHERE id = (SELECT "productId" FROM invoice_line WHERE "invoiceId" = $1)`, [OTHER_COMPANY])],
          ['invoice producer is not billing-checkout', (f) => backdate(f.invoiceId, `UPDATE invoice SET producer = 'test-producer' WHERE id = $1`)],
          ['an Organization on the loss', (f) => backdate(f.loss.id, `UPDATE financial_loss SET "organizationId" = $2 WHERE id = $1`, [randomUUID()])],
          ['two invoice lines (ambiguous product)', (f) => backdate(f.invoiceId, `INSERT INTO invoice_line ("invoiceId", currency, "lineNumber", "priceId", "productId", "productCode", description,
            quantity, "unitAmount", "lineTotal", "entitlementKind", "interval", "intervalUnit", "intervalCount") SELECT "invoiceId", currency, 2, "priceId", "productId", "productCode", description,
            quantity, "unitAmount", "lineTotal", "entitlementKind", "interval", "intervalUnit", "intervalCount" FROM invoice_line WHERE "invoiceId" = $1`)],
        ];
        for (const [label, tamper] of cases) {
          const p = await checkout();
          const { loss } = await overReturn(p.paymentId);
          expect(await derive(loss.id), label).toBe(COMPANY); // the proven baseline
          tampered.add(loss.id);
          await tamper({ loss, paymentId: p.paymentId, invoiceId: p.invoiceId });
          expect(await derive(loss.id), label).toBeUndefined();
        }
        // no billing_platform row for the product's Platform
        const c = await checkout(PLATFORM_C, COMPANY);
        const { loss } = await overReturn(c.paymentId);
        expect(await derive(loss.id)).toBe(COMPANY);
        tampered.add(loss.id);
        await backdate(PLATFORM_C, `DELETE FROM billing_platform WHERE "platformId" = $1`);
        expect(await derive(loss.id)).toBeUndefined();
        // a chargeback write-off whose verified dispute loss names another payment request
        const w = await chargebackWriteOff(await checkout());
        expect(await derive(w.loss.id)).toBe(COMPANY);
        tampered.add(w.loss.id);
        await backdate(w.disputeId, `UPDATE payment_dispute_loss SET "paymentRequestId" = $2 WHERE "disputeId" = $1`, [randomUUID()]);
        expect(await derive(w.loss.id)).toBeUndefined();
        // an unknown loss
        expect(await derive(randomUUID())).toBeUndefined();
      });

      it('ambiguity cannot arise: the database refuses a second payment request carrying the same paymentId, even past every trigger', async () => {
        const p = await checkout();
        const q = await checkout(); // another invoice, whose own request is paid: a `requested` row on it breaks no other rule
        const insert = (paymentId: string) => backdate(q.invoiceId, `INSERT INTO payment_request (id, "invoiceId", amount, currency, status, "paymentId", "expiresAt", "createdByType", "createdById")
          SELECT gen_random_uuid(), "invoiceId", amount, currency, 'requested', $2, "expiresAt", "createdByType", "createdById" FROM payment_request WHERE "invoiceId" = $1 AND status = 'paid'`, [paymentId]);
        await expect(insert(p.paymentId)).rejects.toMatchObject({ constraint: 'payment_request_payment_id_unique' });
        // the same row with a fresh paymentId is accepted: the refusal above is the uniqueness itself, nothing else (labelled fixture)
        await insert(randomUUID());
      });

      it('D-FL-3 / D-FL-4: an assisted (Organization) over-return and a recovery write-off assert no Company; financial_loss.adjusted is unchanged (version 1, no Company)', async () => {
        const r = await collected({ unit: 6100, fee: 400 });
        const s = await started(r.id);
        await t.bus.deliver(s.ev('payment.succeeded'));
        const assisted = await overReturn(s.paymentId);
        expect(assisted.loss).toMatchObject({ kind: 'over_return', companyId: COMPANY, organizationId: ORG });
        const ae = await lossEvent(assisted.loss.id);
        expect([ae.version, 'companyId' in ae.payload, ae.payload.organizationId]).toEqual([2, false, ORG]);
        const o = await opened();
        expect((await writeOff(o.obligationId, writeOffReceipt(o))).status).toBe(201);
        const wo = await one(`SELECT id FROM financial_loss WHERE kind = 'recovery_write_off' AND "obligationId" = $1`, [o.obligationId]);
        const we = await lossEvent(wo.id);
        expect([we.version, 'companyId' in we.payload, we.payload.changes.kind]).toEqual([2, false, 'recovery_write_off']);
        const c = (await settleRecovery(o.obligationId)).body;
        await recoveryEvent(c.paymentRequestId);
        const adj = (await admin.query(`SELECT "eventVersion" AS version, payload FROM outbox WHERE name = 'audit.financial_loss.adjusted' AND payload->'resource'->>'id' = $1`, [wo.id])).rows;
        expect(adj.map((x) => [x.version, 'companyId' in x.payload, x.payload.changes])).toEqual([[1, false, { reason: 'recovered_after_write_off', amount: 6100 }]]);
      });

      it('suite-wide invariant: every Company-scoped loss event is a checkout-proven over-return or chargeback write-off of that very Company; none carries a Platform', async () => {
        const { rows } = await admin.query(`
          SELECT f.id::text AS "lossId", o.payload->>'companyId' AS asserted, f.kind, f."companyId"::text AS "lossCompany", i.producer, b."companyId"::text AS "platformCompany", o.payload ? 'platformId' AS platform
            FROM outbox o JOIN financial_loss f ON f.id::text = o.payload->'resource'->>'id'
            LEFT JOIN payment_request r ON r."paymentId" = f."paymentId" LEFT JOIN invoice i ON i.id = r."invoiceId"
            LEFT JOIN invoice_line il ON il."invoiceId" = i.id LEFT JOIN product p ON p.id = il."productId" LEFT JOIN billing_platform b ON b."platformId" = p."platformId"
           WHERE o.name = 'audit.financial_loss.recorded' AND (o.payload ? 'companyId' OR o.payload ? 'platformId')`);
        expect(rows.length).toBeGreaterThan(0);
        for (const x of rows.filter((r) => !tampered.has(r.lossId))) {
          expect(x.platform, JSON.stringify(x)).toBe(false);
          expect([x.producer, ['over_return', 'direct_chargeback_write_off'].includes(x.kind), x.asserted === x.lossCompany], JSON.stringify(x)).toEqual(['billing-checkout', true, true]);
          expect(x.platformCompany, JSON.stringify(x)).toBe(x.asserted);
        }
        const versions = (await admin.query(`SELECT DISTINCT "eventVersion" AS v FROM outbox WHERE name = 'audit.financial_loss.recorded'`)).rows.map((x) => x.v);
        expect(versions).toEqual([2]); // every loss this suite recorded is written in the new version, scoped or not
      });
    });

    it('production mounts no reconciliation route, worker or late-success handler', () => {
      expect(ReconciliationModule.register({ isProduction: true } as BillingConfig)).toEqual({ module: ReconciliationModule });
    });
  });

  it('no expiry or offset; a write-off exists only as S6h-B\'s FinancialLoss (accounting), never on the obligation itself', async () => {
    // Core V2 S6h-B (R6H-7, R6H-8): the losses are their own append-only tables; the obligation and its surplus have no write-off column
    expect((await admin.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name ~* '(financial_loss|write_off|writeoff)' ORDER BY 1`)).rows
      .map((r) => r.table_name)).toEqual(['financial_loss', 'financial_loss_adjustment']);
    expect(await count(`SELECT count(*) AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name ~ '^recovery_' AND column_name ~* '(write|forgiv)'`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name ~ '^recovery_' AND column_name ~* '(expir|offset|revenue)'`)).toBe(0);
  });

  /**
   * Core V2 S0-C14 WP B (S0 §1.5 S0-C14 items 2 to 15; DO-50, DO-51, DO-52): refund and chargeback overlap precedence, through Billing's real paths
   * on real PostgreSQL. Payment's PAY-08 answers are under test control (`pay08`); relays are relayed through the real route and mirrored by the
   * real relay reconciler; completions are Payment's `refund.case_completed`. Cross-process and multi-instance proofs (V3, V9, V18, V19, V24,
   * V27, V32) are WP D's.
   */
  describe('Core V2 S0-C14: refund and chargeback overlap (waiting effects, overlap cases, collection freeze, acknowledgement, suspension evidence)', () => {
    const reconciliation = () => t.app.get(ReconciliationService);
    const relayReconciler = () => t.app.get(RefundRelayReconciler);
    const waitingCase = (disputeId: string) => one(`SELECT c.id, c.detail, c."organizationId", r.kind, r."refundCaseId" FROM reconciliation_case c
      LEFT JOIN reconciliation_case_resolution r ON r."caseId" = c.id WHERE c."caseType" = 'chargeback_effect_waiting' AND c."evidenceKey" = $1`, [disputeId]);
    const overlapCase = (disputeId: string) => one(`SELECT c.id, c."paymentId", r.kind FROM reconciliation_case c LEFT JOIN reconciliation_case_resolution r ON r."caseId" = c.id
      WHERE c."caseType" = 'chargeback_refund_overlap' AND c."evidenceKey" = $1`, [disputeId]);
    /** An assisted purchase paid (base 6100, fee 400): no loss yet. */
    const assistedPaid = async () => {
      const r = await collected({ unit: 6100, fee: 400 });
      const s = await started(r.id);
      await t.bus.deliver(s.ev('payment.succeeded'));
      return { paymentId: s.paymentId, paymentRequestId: s.paymentRequestId, amount: Number(s.inv.total), purchaseId: (await purchaseOf(s.paymentId)).id as string };
    };
    /** The Owner's refund case and its relay through the real route; Payment authorized the attempt, so the relay is LIVE (`authorized`). */
    const relayed = async (paymentId: string) => {
      const caseId = (await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId, reason: 'customer_request' })).body.id as string;
      await send(request(server()).post(`/billing/admin/refund-cases/${caseId}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') }).expect(201);
      const attemptId = (await one(`SELECT id, "attemptStatus" FROM refund_authorization_relay WHERE "refundCaseId" = $1`, [caseId])).id as string;
      return { caseId, attemptId };
    };
    /** Payment states the attempt's status (PAY-08) and the real relay reconciler mirrors it. */
    /**
     * LABELLED TEST AID: the relay reconciler reads THIS relay now. Its lease is cleared (the reconciler's lease, not a status), then passes run until this relay
     * was leased (the pass that read it sets its lease). A pass leases at most BATCH_SIZE (50) relays, oldest first, and in this long suite more than 50 earlier
     * relays can be due again in a slow run, so one pass is not enough. At most 20 passes; nothing is skipped and no time is waited.
     */
    const reconcileRelay = async (attemptId: string) => {
      await admin.query(`UPDATE refund_authorization_relay SET "checkAfter" = NULL WHERE id = $1`, [attemptId]);
      for (let pass = 0; pass < 20; pass++) {
        await relayReconciler().reconcileOnce();
        if ((await one(`SELECT "checkAfter" FROM refund_authorization_relay WHERE id = $1`, [attemptId])).checkAfter !== null) return;
      }
      throw new Error(`relay ${attemptId} was not read by 20 reconciler passes`);
    };
    const atPayment = async (paymentId: string, attemptId: string, status: 'failed' | 'succeeded' | 'authorized' | 'unknown' | 'discrepancy') => {
      // Core V2 R3: a current Payment states, for a failed attempt, that it found no refund evidence after the failure (`none`)
      pay08.answers.set(paymentId, { attempts: [{ refundAttemptId: attemptId, status, approvedBy: { userId: U.owner } }], refusals: [], authorizations: [], unallocatedFacts: [],
        failedAttemptEvidence: status === 'failed' ? [{ refundAttemptId: attemptId, state: 'none' }] : [] });
      await reconcileRelay(attemptId);
      return (await one(`SELECT "attemptStatus" FROM refund_authorization_relay WHERE id = $1`, [attemptId])).attemptStatus as string;
    };
    /** Payment's verified completion of the case (the event), as Payment emits it. */
    const completed = async (r: { caseId: string; attemptId: string }, p: { paymentId: string; paymentRequestId: string; amount: number }, purpose = 'assisted_settlement') => {
      const ev = randomUUID();
      await t.bus.deliver({ id: ev, name: 'refund.case_completed', payload: { refundCaseId: r.caseId, refundAuthorizationId: randomUUID(), refundAttemptId: r.attemptId, paymentId: p.paymentId,
        paymentRequestId: p.paymentRequestId, producer: 'billing-service', approvedAmount: p.amount, currency: 'TND', completedAt: new Date().toISOString(), liveMode: false,
        organizationId: purpose === 'assisted_settlement' ? ORG : null, purpose }, headers: { eventId: ev, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } });
      expect((await one(`SELECT status FROM refund_case WHERE id = $1`, [r.caseId])).status).toBe('completed');
    };
    /** Payment's verified final lost chargeback of any purchase (a direct one included), applied by the dispute loss worker. */
    const loseAny = async (paymentId: string, amount: number) => {
      const id = randomUUID();
      const disputeId = randomUUID();
      await t.bus.deliver({ id, name: 'payment.dispute.lost', payload: {
        disputeId, paymentId, paymentRequestId: randomUUID(), producer: 'billing-service', organizationId: null, purpose: 'direct_purchase', amount, currency: 'TND',
        lostAt: new Date().toISOString(), chargeback: { factId: randomUUID(), amount, currency: 'TND' }, liveMode: false,
      }, headers: { eventId: id, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } } as never);
      await losses().drainOnce();
      return disputeId;
    };
    const acknowledge = (caseId: string, reason: string) =>
      send(request(server()).post(`/billing/admin/reconciliation-cases/${caseId}/acknowledgement`), 'owner-tok', key()).send({ reason });

    it('DO-52 / V1, V13: an assisted loss while a refund is LIVE waits (no obligation, no T3, nothing written); the waiting case is visible; the refund then completes: review, overlap case, waiting case resolved refund_completed', async () => {
      const p = await assistedPaid();
      const r = await relayed(p.paymentId);
      const disputeId = await lose(p.paymentId, p.amount);
      expect(await recovery().visit(disputeId)).toBe('waiting');
      expect(await obligationOf(disputeId)).toBeUndefined();
      expect(await reviewOf(disputeId)).toBeUndefined();
      expect((await restrictions()).filter((x) => x.kind === 'T3')).toEqual([]);
      await reconciliation().drainOnce();
      expect(await waitingCase(disputeId)).toMatchObject({ detail: 'relay_live', kind: null, organizationId: ORG });
      await completed(r, p);
      expect(await recovery().visit(disputeId)).toBe('review');
      expect(await reviewOf(disputeId)).toEqual({ reason: 'refund_completed' });
      await reconciliation().drainOnce();
      // never `effect_applied` when nothing was applied: the completed refund of the same captured movement
      expect(await waitingCase(disputeId)).toMatchObject({ kind: 'refund_completed', refundCaseId: r.caseId });
      expect(await overlapCase(disputeId)).toMatchObject({ paymentId: p.paymentId, kind: null }); // DO-51: an assisted settling capture's overlap is a case
      expect(await obligationOf(disputeId)).toBeUndefined();
      expect((await restrictions()).filter((x) => x.kind === 'T3')).toEqual([]);
    });

    it('V13 (fail closed, item 6): PAY-08 down, 404, without unallocated facts, with an attempt Billing never relayed, or with refund evidence: the obligation waits; a clean read then lets it proceed', async () => {
      const p = await assistedPaid();
      const disputeId = await lose(p.paymentId, p.amount);
      const unknownAttempt = randomUUID();
      const answers: Array<[PaymentRefunds | null | 'down', string]> = [
        ['down', 'payment_unavailable'],
        [null, 'payment_not_found'],
        [{ attempts: [], refusals: [], authorizations: [], unallocatedFacts: null }, 'unallocated_facts_unknown'],
        [{ attempts: [{ refundAttemptId: unknownAttempt, status: 'failed', approvedBy: null }], refusals: [], authorizations: [], unallocatedFacts: [] }, 'attempt_unknown_to_billing'], // V31
        [{ attempts: [], refusals: [], authorizations: [], unallocatedFacts: [{ factId: randomUUID(), refundAttemptId: null, amount: p.amount, currency: 'TND', state: 'pending' }] }, 'attempt_unknown_to_billing'],
      ];
      for (const [answer, reason] of answers) {
        pay08.answers.set(p.paymentId, answer);
        expect(await recovery().visit(disputeId), reason).toBe('waiting');
        expect(await obligationOf(disputeId), reason).toBeUndefined();
      }
      // the waiting case states the first reason seen by the reconciliation worker; nothing is applied meanwhile
      await reconciliation().drainOnce();
      expect(await waitingCase(disputeId)).toMatchObject({ detail: 'attempt_unknown_to_billing', kind: null });
      pay08.answers.delete(p.paymentId); // Payment: nothing attempted, nothing refunded
      expect(await recovery().visit(disputeId)).toBe('opened');
      await reconciliation().drainOnce();
      expect(await waitingCase(disputeId)).toMatchObject({ kind: 'effect_applied', refundCaseId: null });
    });

    it('V6 / V26: the refund FAILED at Payment, the obligation proceeds; then the provider reports money (the case completes): nothing is undone, the overlap case opens, collection is frozen (409), T3 stays', async () => {
      const p = await assistedPaid();
      const r = await relayed(p.paymentId);
      const disputeId = await lose(p.paymentId, p.amount);
      expect(await recovery().visit(disputeId)).toBe('waiting');
      expect(await atPayment(p.paymentId, r.attemptId, 'failed')).toBe('failed');
      expect(await recovery().visit(disputeId)).toBe('opened');
      const o = await obligationOf(disputeId);
      await completed(r, p); // the late money of a confirmed failure: the race item 6 cannot prevent
      await reconciliation().drainOnce();
      expect(await overlapCase(disputeId)).toMatchObject({ kind: null });
      expect(await obligationOf(disputeId)).toMatchObject({ id: o.id, status: 'open' }); // facts stand (item 3)
      expect((await restrictions()).map((x) => [x.kind, x.sourceId])).toContainEqual(['T3', o.id]);
      const frozenSettle = await settleRecovery(o.id);
      expect(frozenSettle.status, JSON.stringify(frozenSettle.body)).toBe(409);
      expect(frozenSettle.body).toMatchObject({ code: 'recovery_collection_frozen' });
      expect(await count(`SELECT count(*) AS n FROM recovery_settlement_channel WHERE "obligationId" = $1`, [o.id])).toBe(0);
      // V5: the database refuses a channel during the overlap even past the application
      const inv = randomUUID();
      await expect(admin.query(`INSERT INTO recovery_settlement_channel ("obligationId", "invoiceId", amount, "startedBy") VALUES ($1, $2, 6100, $3)`, [o.id, inv, randomUUID()]))
        .rejects.toMatchObject({ constraint: 'recovery_collection_frozen' });
    });

    it('V7: a channel started BEFORE the overlap continues; its verified payment is recorded and counted; a NEW channel after it is refused', async () => {
      const p = await assistedPaid();
      const r = await relayed(p.paymentId);
      const disputeId = await lose(p.paymentId, p.amount);
      await atPayment(p.paymentId, r.attemptId, 'failed');
      expect(await recovery().visit(disputeId)).toBe('opened');
      const o = await obligationOf(disputeId);
      const channel = await settleRecovery(o.id);
      expect(channel.status, JSON.stringify(channel.body)).toBe(201);
      await completed(r, p); // overlap from here on
      await recoveryEvent(channel.body.paymentRequestId); // the channel's payment succeeds: never refused, never dead-lettered
      expect(await count(`SELECT count(*) AS n FROM recovery_payment WHERE "paymentRequestId" = $1`, [channel.body.paymentRequestId])).toBe(1);
      expect(await obligationOf(disputeId)).toMatchObject({ status: 'recovered' });
      expect((await restrictions()).filter((x) => x.kind === 'T3')).toEqual([]);
    });

    it('V13: a relay mirrored `unknown` or `discrepancy` (Payment\'s own statement) keeps the obligation waiting and visible; D9 stays open (no exit is invented)', async () => {
      for (const status of ['unknown', 'discrepancy'] as const) {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        expect(await atPayment(p.paymentId, r.attemptId, status), status).toBe(status);
        const disputeId = await lose(p.paymentId, p.amount);
        expect(await recovery().visit(disputeId), status).toBe('waiting');
        await reconciliation().drainOnce();
        expect(await waitingCase(disputeId), status).toMatchObject({ detail: 'relay_live', kind: null });
        await reconciliation().drainOnce();
        expect(await obligationOf(disputeId), status).toBeUndefined();
        expect((await restrictions()).filter((x) => x.kind === 'T3'), status).toEqual([]);
      }
    });

    it('V4: past the application, the database refuses an obligation while a refund of the captured movement is live', async () => {
      const p = await assistedPaid();
      await relayed(p.paymentId);
      const disputeId = await lose(p.paymentId, p.amount);
      const a = await one(`SELECT s."assistanceRequestId", a."platformId", a."baseAmount", a.currency FROM subscription_purchase s JOIN assistance_request a ON a.id = s."assistanceRequestId" WHERE s.id = $1`, [p.purchaseId]);
      // Core V2 R3: WITH this transaction's attestation of a clean read, so the refusal can only be S0-C14's own local check (the live relay)
      const cl = await admin.connect();
      try {
        await cl.query('BEGIN');
        await cl.query(`INSERT INTO loss_effect_attestation ("disputeId", effect, "clearedByRead", "paymentReadStartedAt") VALUES ($1, 'recovery_obligation', '{}', now())`, [disputeId]);
        await expect(cl.query(`INSERT INTO recovery_obligation ("disputeId", "assistanceRequestId", "purchaseId", "organizationId", "companyId", "platformId", "baseAmount", currency)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [disputeId, a.assistanceRequestId, p.purchaseId, ORG, COMPANY, a.platformId, a.baseAmount, a.currency]))
          .rejects.toMatchObject({ constraint: 'recovery_obligation_refund_live', message: expect.stringContaining('is live or completed (S0-C14') });
      } finally {
        await cl.query('ROLLBACK');
        cl.release();
      }
    });

    it('DO-50 / V2: a direct purchase lost while its refund is live: reversal as adopted, the write-off WAITS; the refund completes: no write-off ever, overlap case; acknowledging no financial effect is refused (V16)', async () => {
      const p = await directPurchase();
      const r = await relayed(p.paymentId);
      const disputeId = await loseAny(p.paymentId, p.amount);
      expect(await one(`SELECT outcome FROM dispute_loss_effect WHERE "disputeId" = $1`, [disputeId])).toEqual({ outcome: 'reversed_purchase' }); // not delayed (item 5)
      await reconciliation().drainOnce();
      expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "disputeId" = $1`, [disputeId])).toBe(0);
      expect(await waitingCase(disputeId)).toMatchObject({ detail: 'relay_live', kind: null });
      await completed(r, { ...p }, 'direct_purchase');
      await t.app.get(RefundEffectService).drainOnce();
      await reconciliation().drainOnce();
      expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "disputeId" = $1`, [disputeId])).toBe(0);
      expect(await overlapCase(disputeId)).toMatchObject({ kind: null });
      expect(await waitingCase(disputeId)).toMatchObject({ kind: 'refund_completed', refundCaseId: r.caseId });
      const second = await one(`SELECT id FROM reconciliation_case WHERE "caseType" = 'second_reversal_cause' AND "evidenceKey" = $1`, [(await purchaseOf(p.paymentId)).id]);
      expect(second, 'the second reversal cause is reviewed').toBeTruthy();
      const ack = await acknowledge(second.id, 'reviewed_no_financial_effect');
      expect(ack.status, JSON.stringify(ack.body)).toBe(409);
      expect(ack.body).toMatchObject({ code: 'reconciliation_case_in_overlap' });
      // the database refuses it too, past the application
      await expect(admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, "resolvedByUserId", reason) VALUES ($1, 'acknowledged', $2, 'reviewed_no_financial_effect')`, [second.id, U.owner]))
        .rejects.toMatchObject({ constraint: 'reconciliation_case_overlap_acknowledgement' });
      // another reason still acknowledges the review; the overlap case stays open
      expect((await acknowledge(second.id, 'provider_statement_reviewed')).status).toBe(200);
      expect(await overlapCase(disputeId)).toMatchObject({ kind: null });
    });

    it('DO-50 order D: the write-off recorded first (refund failed at Payment), then the provider reports the refund: the write-off stands and the overlap case opens', async () => {
      const p = await directPurchase();
      const r = await relayed(p.paymentId);
      const disputeId = await loseAny(p.paymentId, p.amount);
      await atPayment(p.paymentId, r.attemptId, 'failed');
      await reconciliation().drainOnce();
      expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE kind = 'direct_chargeback_write_off' AND "disputeId" = $1`, [disputeId])).toBe(1);
      await completed(r, { ...p }, 'direct_purchase');
      await t.app.get(RefundEffectService).drainOnce();
      await reconciliation().drainOnce();
      expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE kind = 'direct_chargeback_write_off' AND "disputeId" = $1`, [disputeId])).toBe(1);
      expect(await overlapCase(disputeId)).toMatchObject({ kind: null });
    });

    it('item 12: a waiting case resolves only by its evidence; effect_applied without an effect, or a refund of another movement, is refused by the database', async () => {
      const p = await assistedPaid();
      await relayed(p.paymentId);
      const disputeId = await lose(p.paymentId, p.amount);
      await reconciliation().drainOnce();
      const w = await waitingCase(disputeId);
      await expect(admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind) VALUES ($1, 'effect_applied')`, [w.id]))
        .rejects.toMatchObject({ constraint: 'reconciliation_case_resolution_evidence' });
      const other = await assistedPaid();
      const or = await relayed(other.paymentId);
      await completed(or, other);
      await expect(admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, "refundCaseId") VALUES ($1, 'refund_completed', $2)`, [w.id, or.caseId]))
        .rejects.toMatchObject({ constraint: 'reconciliation_case_resolution_evidence' });
      await expect(admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, "resolvedByUserId", reason) VALUES ($1, 'acknowledged', $2, 'provider_statement_reviewed')`, [w.id, U.owner]))
        .rejects.toMatchObject({ constraint: 'reconciliation_case_resolution_evidence' });
    });

    it('items 10, 11 (evidence only, no route in WP B): an Owner suspension of an obligation in overlap removes its T3 and nothing else; one active; revocation restores T3; never outside an overlap', async () => {
      const p = await assistedPaid();
      const r = await relayed(p.paymentId);
      const disputeId = await lose(p.paymentId, p.amount);
      await atPayment(p.paymentId, r.attemptId, 'failed');
      expect(await recovery().visit(disputeId)).toBe('opened');
      const o = await obligationOf(disputeId);
      const event = (kind: 'suspended' | 'revoked', suspensionId: string, over: Record<string, unknown> = {}) => {
        const v = { suspensionId, kind, obligationId: o.id, organizationId: ORG, companyId: COMPANY, disputeId, refundCaseId: r.caseId,
          reasonCode: kind === 'suspended' ? 'refund_chargeback_overlap' : 'owner_reinstated_restriction', actorUserId: U.owner, receiptId: randomUUID(), consumeRef: randomUUID(), ...over };
        return admin.query(`INSERT INTO recovery_restriction_suspension_event ("suspensionId", kind, "obligationId", "organizationId", "companyId", "disputeId", "refundCaseId", "reasonCode",
          "actorUserId", "receiptId", "consumeRef") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [v.suspensionId, v.kind, v.obligationId, v.organizationId, v.companyId, v.disputeId, v.refundCaseId, v.reasonCode, v.actorUserId, v.receiptId, v.consumeRef]);
      };
      // no overlap yet: refused (the refund case is not completed either)
      await expect(event('suspended', randomUUID())).rejects.toMatchObject({ constraint: 'recovery_restriction_suspension_evidence' });
      await completed(r, p);
      const s1 = randomUUID();
      await event('suspended', s1);
      expect((await restrictions()).filter((x) => x.kind === 'T3')).toEqual([]);
      expect(await obligationOf(disputeId)).toMatchObject({ status: 'open' }); // the debt is untouched
      await expect(event('suspended', randomUUID())).rejects.toMatchObject({ constraint: 'recovery_restriction_suspension_active' });
      await expect(event('revoked', randomUUID())).rejects.toMatchObject({ constraint: 'recovery_restriction_suspension_revocation' });
      await expect(event('suspended', randomUUID(), { companyId: OTHER_COMPANY })).rejects.toMatchObject({ constraint: 'recovery_restriction_suspension_evidence' });
      await event('revoked', s1);
      expect((await restrictions()).map((x) => [x.kind, x.sourceId])).toContainEqual(['T3', o.id]);
      await expect(event('revoked', s1)).rejects.toMatchObject({ constraint: 'recovery_restriction_suspension_event_once' });
      await expect(admin.query(`UPDATE recovery_restriction_suspension_event SET "reasonCode" = 'x' WHERE "suspensionId" = $1`, [s1])).rejects.toThrow();
      await expect(admin.query(`DELETE FROM recovery_restriction_suspension_event WHERE "suspensionId" = $1`, [s1])).rejects.toThrow();
      // a later fresh suspension is allowed
      await event('suspended', randomUUID());
      expect((await restrictions()).filter((x) => x.kind === 'T3')).toEqual([]);
    });

    // ── S0-C14 WP C: the Owner's suspension and revocation routes, and the read fields (items 10, 11, 13)
    /** An open obligation whose captured movement is in overlap: the refund failed at Payment, the obligation opened, then the refund completed. */
    const inOverlap = async () => {
      const p = await assistedPaid();
      const r = await relayed(p.paymentId);
      const disputeId = await lose(p.paymentId, p.amount);
      await atPayment(p.paymentId, r.attemptId, 'failed');
      expect(await recovery().visit(disputeId)).toBe('opened');
      await completed(r, p);
      const o = await obligationOf(disputeId);
      return { ...p, disputeId, refundCaseId: r.caseId, obligationId: o.id as string };
    };
    /** Auth's receipt for exactly this binding, issued to `issuer` (AUTH-01): a suspension or a revocation. */
    const restrictionReceipt = (o: { obligationId: string; disputeId: string; refundCaseId: string }, suspensionId: string, kind: 'suspend' | 'revoke',
      over: Record<string, unknown> = {}, issuer = U.owner) => {
      const secret = randomBytes(32).toString('base64url');
      fraudAuth.issued.set(secret, { id: randomUUID(), issuer, binding: { operation: `recovery_restriction_${kind}`, audience: 'billing-service', companyId: COMPANY, suspensionId,
        obligationId: o.obligationId, organizationId: ORG, disputeId: o.disputeId, refundCaseId: o.refundCaseId,
        reasonCode: kind === 'suspend' ? 'refund_chargeback_overlap' : 'owner_reinstated_restriction', ...over } });
      return secret;
    };
    const suspend = (obligationId: string, body: unknown, bearer = 'owner-tok') =>
      send(request(server()).post(`/billing/admin/recovery-obligations/${obligationId}/restriction-suspensions`), bearer, null).send(body as object);
    const revoke = (obligationId: string, suspensionId: string, body: unknown, bearer = 'owner-tok') =>
      send(request(server()).post(`/billing/admin/recovery-obligations/${obligationId}/restriction-suspensions/${suspensionId}/revocation`), bearer, null).send(body as object);
    const events = (obligationId: string) => admin.query(`SELECT "suspensionId", kind, "reasonCode", "actorUserId", "receiptId" FROM recovery_restriction_suspension_event
      WHERE "obligationId" = $1 ORDER BY "recordedAt", kind`, [obligationId]).then((r) => r.rows as Row[]);
    const restrictionsRead = async () => (await send(request(server()).get(`/billing/organizations/${ORG}/restrictions`), 'a1', null)).body as Row;

    it('items 10, 13: the Owner sees the overlap evidence; suspending removes T3 for that obligation only; the debt, the freeze and the overlap case stay; one audit record', async () => {
      const o = await inOverlap();
      const before = (await ownerRead(o.obligationId)).body;
      expect(before).toMatchObject({ outstanding: 6100, status: 'open', collection: 'frozen_overlap', restriction: 'active', overlap: { disputeId: o.disputeId, refundCaseId: o.refundCaseId },
        suspensions: [] });
      const suspensionId = randomUUID();
      const s = await suspend(o.obligationId, { suspensionId, receiptSecret: restrictionReceipt(o, suspensionId, 'suspend') });
      expect(s.status, JSON.stringify(s.body)).toBe(201);
      expect(s.body).toMatchObject({ obligationId: o.obligationId, suspensionId, status: 'suspended', reasonCode: 'refund_chargeback_overlap', recordedBy: { userId: U.owner } });
      expect((await ownerRead(o.obligationId)).body).toMatchObject({ outstanding: 6100, status: 'open', collection: 'frozen_overlap', restriction: 'suspended',
        suspensions: [{ suspensionId, status: 'active', suspendedBy: { userId: U.owner }, revokedBy: null }] });
      // the Organization's administrator: the derived status only, never the overlap evidence, who suspended or when
      const org = (await readRecovery(o.obligationId)).body;
      expect(org).toMatchObject({ outstanding: 6100, status: 'open', collection: 'frozen_overlap', restriction: 'suspended' });
      expect(org).not.toHaveProperty('suspensions');
      expect(org).not.toHaveProperty('overlap');
      const list = await restrictionsRead();
      expect(list.restrictions.filter((x: Row) => x.kind === 'T3' && x.sourceId === o.obligationId)).toEqual([]);
      expect(list.suspended).toEqual([{ kind: 'T3', obligationId: o.obligationId, since: expect.any(String) }]);
      expect((await settleRecovery(o.obligationId)).body).toMatchObject({ code: 'recovery_collection_frozen' }); // still frozen
      await reconciliation().drainOnce();
      expect(await overlapCase(o.disputeId)).toMatchObject({ kind: null }); // open, and no suspension resolves it
      const recorded = (await audit(o.obligationId)).filter((x) => x.name === 'audit.recovery_restriction.suspended');
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.payload).toMatchObject({ action: 'recovery_restriction.suspended', organizationId: ORG, resource: { type: 'recovery_obligation', id: o.obligationId },
        actor: { type: 'user', id: U.owner, userKind: 'owner' },
        changes: { suspension_id: suspensionId, dispute_id: o.disputeId, refund_case_id: o.refundCaseId, reason_code: 'refund_chargeback_overlap' } });
      // Core V2 DO-64 package 3 (the Owner's Option A, 2026-12-06): version 2 with the Company of Auth's consumed receipt, never a Platform
      expect([recorded[0]!.eventVersion, recorded[0]!.payload.companyId, recorded[0]!.payload.platformId]).toEqual([2, COMPANY, undefined]);
    });

    it('item 10: exact binding (suspension id, obligation, Organization, dispute, refund case, closed reason), the issuing Owner only; nothing recorded on a refusal', async () => {
      const o = await inOverlap();
      const sid = randomUUID();
      for (const over of [{ suspensionId: randomUUID() }, { obligationId: randomUUID() }, { organizationId: randomUUID() }, { disputeId: randomUUID() }, { refundCaseId: randomUUID() },
        { reasonCode: 'owner_reinstated_restriction' }]) {
        const r = await suspend(o.obligationId, { suspensionId: sid, receiptSecret: restrictionReceipt(o, sid, 'suspend', over) });
        expect([r.status, r.body.code], JSON.stringify(over)).toEqual([409, 'recovery_authorization_refused']);
      }
      const other = await suspend(o.obligationId, { suspensionId: sid, receiptSecret: restrictionReceipt(o, sid, 'suspend', {}, randomUUID()) }); // issued to another Owner
      expect([other.status, other.body.code]).toEqual([409, 'recovery_authorization_refused']);
      for (const body of [{ suspensionId: sid }, { suspensionId: 'x', receiptSecret: randomBytes(32).toString('base64url') },
        { suspensionId: sid, receiptSecret: randomBytes(32).toString('base64url'), reasonCode: 'free text' }]) {
        expect((await suspend(o.obligationId, body)).body, JSON.stringify(body)).toMatchObject({ code: 'invalid_recovery_request' });
      }
      expect(await events(o.obligationId)).toEqual([]);
    });

    it('isolation: another Company\'s Owner gets the collapsed 404, an operator or a member 403; an obligation outside an overlap is not suspendable', async () => {
      // the same obligation BEFORE its overlap: the refund failed at Payment and the obligation opened; nothing is refunded yet
      const p = await assistedPaid();
      const rl = await relayed(p.paymentId);
      const disputeId = await lose(p.paymentId, p.amount);
      await atPayment(p.paymentId, rl.attemptId, 'failed');
      expect(await recovery().visit(disputeId)).toBe('opened');
      const o = { disputeId, refundCaseId: rl.caseId, obligationId: (await obligationOf(disputeId)).id as string };
      expect((await ownerRead(o.obligationId)).body).toMatchObject({ collection: 'open', restriction: 'active', overlap: null, suspensions: [] });
      const x = randomUUID();
      const early = await suspend(o.obligationId, { suspensionId: x, receiptSecret: restrictionReceipt(o, x, 'suspend') });
      expect([early.status, early.body.code]).toEqual([409, 'recovery_restriction_not_suspendable']);
      await completed(rl, p); // the overlap from here on
      const sid = randomUUID();
      const secret = restrictionReceipt(o, sid, 'suspend');
      expect((await suspend(o.obligationId, { suspensionId: sid, receiptSecret: secret }, 'foreign-owner-tok')).status).toBe(404);
      expect((await suspend(randomUUID(), { suspensionId: sid, receiptSecret: secret })).status).toBe(404);
      for (const bearer of ['operator-tok', 'member-tok']) expect((await suspend(o.obligationId, { suspensionId: sid, receiptSecret: secret }, bearer)).status, bearer).toBe(403);
      expect((await revoke(o.obligationId, sid, { receiptSecret: secret }, 'foreign-owner-tok')).status).toBe(404);
      expect(await events(o.obligationId)).toEqual([]);
      expect((await suspend(o.obligationId, { suspensionId: sid, receiptSecret: secret })).status).toBe(201); // the receipt was never spent by a refused caller
    });

    it('item 10: one active suspension; the same request again is answered once; a retry after Auth was unavailable, or after a lost answer, records once (V10, V12)', async () => {
      const o = await inOverlap();
      const sid = randomUUID();
      const secret = restrictionReceipt(o, sid, 'suspend');
      fraudAuth.down = true;
      try {
        expect((await suspend(o.obligationId, { suspensionId: sid, receiptSecret: secret })).body).toMatchObject({ code: 'recovery_authorization_unresolved' });
      } finally {
        fraudAuth.down = false;
      }
      expect(await events(o.obligationId)).toEqual([]);
      // Auth consumed it, but Billing never recorded it (a crash after the consumption): the same request finds that consumption and records once
      await fraudHoldReceipts.consume({ secret, binding: fraudAuth.issued.get(secret)!.binding as never, consumeRef: sid });
      expect((await suspend(o.obligationId, { suspensionId: sid, receiptSecret: secret })).status).toBe(201);
      const again = await suspend(o.obligationId, { suspensionId: sid, receiptSecret: secret });
      expect(again.status).toBe(200);
      expect(await events(o.obligationId)).toHaveLength(1);
      const second = randomUUID();
      const r = await suspend(o.obligationId, { suspensionId: second, receiptSecret: restrictionReceipt(o, second, 'suspend') });
      expect([r.status, r.body.code]).toEqual([409, 'recovery_restriction_not_suspendable']);
      // the same suspension id with ANOTHER receipt: Auth refuses the second consumption under the same reference
      const other = await suspend(o.obligationId, { suspensionId: sid, receiptSecret: restrictionReceipt(o, sid, 'suspend') });
      expect(other.status).toBe(200); // already recorded for this id: answered, nothing consumed
      expect((await audit(o.obligationId)).filter((x) => x.name === 'audit.recovery_restriction.suspended')).toHaveLength(1);
    });

    it('item 11: revocation restores T3 for new requests; answered once; a second or unknown revocation is refused; a later fresh suspension is allowed', async () => {
      const o = await inOverlap();
      const sid = randomUUID();
      expect((await suspend(o.obligationId, { suspensionId: sid, receiptSecret: restrictionReceipt(o, sid, 'suspend') })).status).toBe(201);
      const wrong = await revoke(o.obligationId, sid, { receiptSecret: restrictionReceipt(o, sid, 'revoke', { reasonCode: 'refund_chargeback_overlap' }) });
      expect([wrong.status, wrong.body.code]).toEqual([409, 'recovery_authorization_refused']);
      const secret = restrictionReceipt(o, sid, 'revoke');
      const r = await revoke(o.obligationId, sid, { receiptSecret: secret });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body).toMatchObject({ suspensionId: sid, status: 'revoked', reasonCode: 'owner_reinstated_restriction' });
      expect((await revoke(o.obligationId, sid, { receiptSecret: secret })).status).toBe(200);
      expect((await revoke(o.obligationId, sid, { receiptSecret: restrictionReceipt(o, sid, 'revoke') }, 'owner-tok')).status).toBe(200); // the same Owner: answered
      expect((await revoke(o.obligationId, randomUUID(), { receiptSecret: secret })).body).toMatchObject({ code: 'recovery_suspension_not_active' });
      expect((await ownerRead(o.obligationId)).body).toMatchObject({ restriction: 'active', suspensions: [{ suspensionId: sid, status: 'revoked' }] });
      expect((await restrictions()).map((x) => [x.kind, x.sourceId])).toContainEqual(['T3', o.obligationId]);
      const revokedAudit = (await audit(o.obligationId)).filter((x) => x.name === 'audit.recovery_restriction.suspension_revoked');
      expect(revokedAudit.map((x) => x.payload.changes)).toEqual([{ suspension_id: sid, reason_code: 'owner_reinstated_restriction' }]);
      expect(revokedAudit.map((x) => [x.eventVersion, x.payload.companyId, x.payload.platformId])).toEqual([[2, COMPANY, undefined]]); // Core V2 DO-64 package 3
      const fresh = randomUUID();
      expect((await suspend(o.obligationId, { suspensionId: fresh, receiptSecret: restrictionReceipt(o, fresh, 'suspend') })).status).toBe(201);
      expect(await events(o.obligationId)).toHaveLength(3);
      // S0-C14 WP D finding: every suspension and revocation of one obligation is its own audit record (the event id's identity is the suspension)
      const intents = (await audit(o.obligationId)).filter((x) => String(x.name).startsWith('audit.recovery_restriction.'));
      expect(intents.map((x) => [x.name, x.payload.changes.suspension_id])).toEqual([
        ['audit.recovery_restriction.suspended', sid], ['audit.recovery_restriction.suspension_revoked', sid], ['audit.recovery_restriction.suspended', fresh]]);
    });

    it('Core V2 DO-64 package 3 (the Owner\'s Option A, 2026-12-06): the suspension scopes carry ONLY the Company Auth confirmed by consuming the receipt; every refusal writes nothing', async () => {
      const o = await inOverlap();
      const restrictionAudits = async () => (await audit(o.obligationId)).filter((x) => String(x.name).startsWith('audit.recovery_restriction.'));
      const nothing = async (why: string) => {
        expect(await events(o.obligationId), why).toEqual([]);
        expect(await restrictionAudits(), why).toEqual([]);
      };
      // the obligation's own opening is unscoped (D-4; F7 gated), whatever the later suspension proves
      expect((await audit(o.obligationId)).filter((x) => x.name === 'audit.recovery_obligation.opened').map((x) => [x.eventVersion, x.payload.companyId])).toEqual([[1, undefined]]);
      const attempt = async (sid: string, bearer = 'owner-tok') => suspend(o.obligationId, { suspensionId: sid, receiptSecret: restrictionReceipt(o, sid, 'suspend') }, bearer);
      // a consumption whose answer names NO Company, or ANOTHER Company, proves nothing: 503, nothing written, no audit
      for (const answer of [null, OTHER_COMPANY, 'not-a-uuid']) {
        fraudAuth.answerCompany = answer;
        const r = await attempt(randomUUID());
        expect([r.status, r.body.code], String(answer)).toEqual([503, 'recovery_authorization_unresolved']);
        await nothing(String(answer));
      }
      fraudAuth.answerCompany = undefined;
      // Owner authority revoked at Auth (authority_revoked), or Auth unavailable: unresolved, nothing written
      fraudAuth.revoked = true;
      expect((await attempt(randomUUID())).body).toMatchObject({ code: 'recovery_authorization_unresolved' });
      fraudAuth.revoked = false;
      await nothing('revoked');
      // a missing, an unknown (never issued) or an unconsumable receipt
      expect((await suspend(o.obligationId, { suspensionId: randomUUID() })).body).toMatchObject({ code: 'invalid_recovery_request' });
      const unknown = await suspend(o.obligationId, { suspensionId: randomUUID(), receiptSecret: randomBytes(32).toString('base64url') });
      expect([unknown.status, unknown.body.code]).toEqual([409, 'recovery_authorization_refused']);
      await nothing('missing or unknown receipt');
      // wrong Company (another Company's Owner) and wrong Platform (the Owner's Company no longer holds the obligation's Platform at Auth): the collapsed 404
      expect((await attempt(randomUUID(), 'foreign-owner-tok')).status).toBe(404);
      auth.platforms.set(PLATFORM, OTHER_COMPANY);
      try {
        expect((await attempt(randomUUID())).status).toBe(404);
      } finally {
        auth.platforms.set(PLATFORM, COMPANY);
      }
      for (const bearer of ['operator-tok', 'member-tok']) expect((await attempt(randomUUID(), bearer)).status, bearer).toBe(403);
      await nothing('isolation');
      // the audit intent fails: the suspension event rolls back with it; the same request then records both once (the consumption is found again)
      const sid = randomUUID();
      const secret = restrictionReceipt(o, sid, 'suspend');
      const writer = t.app.get(BillingAudit);
      const real = writer.record.bind(writer);
      const failing = vi.spyOn(writer, 'record').mockImplementation(async (q, action, fact, ctx) => {
        if (action === 'recovery_restriction.suspended') throw new Error('audit intent refused');
        return real(q, action as never, fact as never, ctx);
      });
      try {
        expect((await suspend(o.obligationId, { suspensionId: sid, receiptSecret: secret })).status).toBe(500);
      } finally {
        failing.mockRestore();
      }
      await nothing('rolled back');
      expect((await ownerRead(o.obligationId)).body).toMatchObject({ restriction: 'active', suspensions: [] }); // T3 still applies: nothing changed
      expect((await suspend(o.obligationId, { suspensionId: sid, receiptSecret: secret })).status).toBe(201);
      expect((await suspend(o.obligationId, { suspensionId: sid, receiptSecret: secret })).status).toBe(200); // replay: answered, no second intent
      // the event and its intent were written by ONE transaction: both default to now(), the transaction's start (immutable on the outbox row); an
      // intent written by another transaction (outside it) would carry another instant
      const sameTx = async (id: string, kind: string, name: string) => (await admin.query(`SELECT e."recordedAt" = x."occurredAt" AS same FROM recovery_restriction_suspension_event e
        JOIN outbox x ON x.name = $3 AND x.payload->'changes'->>'suspension_id' = e."suspensionId"::text WHERE e."suspensionId" = $1 AND e.kind = $2`, [id, kind, name])).rows;
      expect(await sameTx(sid, 'suspended', 'audit.recovery_restriction.suspended')).toEqual([{ same: true }]);
      // revocation: the same rules; a consumption naming another Company is refused and writes nothing
      const rsecret = restrictionReceipt(o, sid, 'revoke');
      // the LOOKUP path: Auth consumed the receipt but its answer was lost; the lookup's answer must name the bound Company too
      fraudAuth.loseAnswer = true;
      fraudAuth.answerCompany = OTHER_COMPANY;
      expect((await revoke(o.obligationId, sid, { receiptSecret: rsecret })).body).toMatchObject({ code: 'recovery_authorization_unresolved' });
      fraudAuth.answerCompany = null;
      expect((await revoke(o.obligationId, sid, { receiptSecret: rsecret })).body).toMatchObject({ code: 'recovery_authorization_unresolved' });
      fraudAuth.answerCompany = undefined;
      expect((await events(o.obligationId)).map((e: Row) => e.kind)).toEqual(['suspended']);
      expect((await restrictionAudits()).map((x) => x.name)).toEqual(['audit.recovery_restriction.suspended']);
      expect((await revoke(o.obligationId, sid, { receiptSecret: rsecret })).status).toBe(201); // found by the lookup, with Auth's Company: recorded once
      fraudAuth.loseAnswer = false;
      expect(await sameTx(sid, 'revoked', 'audit.recovery_restriction.suspension_revoked')).toEqual([{ same: true }]);
      expect((await revoke(o.obligationId, sid, { receiptSecret: rsecret })).status).toBe(200);
      // exactly one intent per recorded event, each version 2 with the consumed receipt's Company and never a Platform
      expect((await restrictionAudits()).map((x) => [x.name, x.eventVersion, x.payload.companyId, x.payload.platformId])).toEqual([
        ['audit.recovery_restriction.suspended', 2, COMPANY, undefined], ['audit.recovery_restriction.suspension_revoked', 2, COMPANY, undefined]]);
      // financial non-interference: the debt and the overlap evidence are unchanged; T3 applies again after the revocation
      expect((await ownerRead(o.obligationId)).body).toMatchObject({ outstanding: 6100, status: 'open', collection: 'frozen_overlap', restriction: 'active' });
    });

    it('item 14 (C14): the safety check reads every page and compares one way; unavailable when Payment cannot answer; a Billing relay Payment does not hold is a mismatch', async () => {
      const check = t.app.get(FinancialSafetyCheck);
      pay08.down = true;
      expect(await check.scan()).toMatchObject({ kind: 'unavailable' });
      pay08.down = false;
      const p = await assistedPaid();
      const r = await relayed(p.paymentId); // Billing mirrors `authorized`; Payment (default answer) holds no attempt at all
      const out = await check.scan();
      expect(out.kind).toBe('mismatch');
      expect((out as { findings: string[] }).findings).toContain(`relay_unknown_to_payment payment=${p.paymentId} relay=${r.attemptId}`);
    });

    describe('Core V2 S0-C15A: unresolved refund and chargeback exposure (BIL-33 N, DO-72)', () => {
      const exposureCase = (disputeId: string) => one(`SELECT c.id, c.detail, c.amount, c."paymentId", r.kind, r."refundCaseId" FROM reconciliation_case c
        LEFT JOIN reconciliation_case_resolution r ON r."caseId" = c.id WHERE c."caseType" = 'chargeback_refund_exposure' AND c."evidenceKey" = $1`, [disputeId]);
      const reviewOf2 = (type: string, evidence: string) => one(`SELECT c.id, r.kind, r.reason FROM reconciliation_case c LEFT JOIN reconciliation_case_resolution r ON r."caseId" = c.id
        WHERE c."caseType" = $1 AND c."evidenceKey" = $2`, [type, evidence]);
      /** Payment's `refund_discrepancy` item for attempt `id` (PAY-12), as its reconciliation read states it. */
      const discrepancyItem = (paymentId: string, id: string) => paymentItems.items.set('refund_discrepancy', [...(paymentItems.items.get('refund_discrepancy') ?? []),
        { kind: 'refund_discrepancy', id, paymentId, factId: null, amount: 4200, currency: 'TND', detail: {}, at: new Date().toISOString() } as PaymentItem]);
      /** PAY-08 with a verified allocation on `attemptId`, or none. */
      const answer = (paymentId: string, attemptId: string, allocated: number) => pay08.answers.set(paymentId, {
        attempts: [{ refundAttemptId: attemptId, status: 'discrepancy', approvedBy: { userId: U.owner } }], refusals: [], unallocatedFacts: [],
        authorizations: [{ refundAuthorizationId: randomUUID(), refundAttemptId: attemptId, refundCaseId: randomUUID(), approvedAmount: 100, currency: 'TND', completedAt: null,
          allocations: allocated > 0 ? [{ factId: randomUUID(), amount: allocated, currency: 'TND' }] : [] }] });
      /** Char-4's shape: a refund attempt in discrepancy and a partial chargeback of the same movement, with both review cases open. */
      const exposed = async (allocated = 60) => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        expect(await atPayment(p.paymentId, r.attemptId, 'discrepancy')).toBe('discrepancy');
        const disputeId = await lose(p.paymentId, 70);
        await recovery().visit(disputeId);
        discrepancyItem(p.paymentId, r.attemptId);
        answer(p.paymentId, r.attemptId, allocated);
        await reconciliation().drainOnce();
        return { p, r, disputeId };
      };
      const count = async (sql: string, params: unknown[]) => Number((await one(sql, params)).n);
      const openedAudits = (caseId: string) => count(`SELECT count(*) AS n FROM outbox WHERE name = 'audit.reconciliation_case.opened' AND payload->'resource'->>'id' = $1`, [caseId]);

      it('item 4: the case opens once, states the chargeback amount, and claims verified money only from a verified allocation on the movement; replays add nothing', async () => {
        const e = await exposed(60);
        const c = await exposureCase(e.disputeId);
        expect(c).toMatchObject({ detail: 'refund_money_verified', amount: '70', paymentId: e.p.paymentId, kind: null });
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'chargeback_refund_exposure' AND "evidenceKey" = $1`, [e.disputeId])).toBe(1);
        expect(await openedAudits(c.id)).toBe(1);
        const listed = (await send(request(server()).get('/billing/admin/reconciliation-cases?status=open&type=chargeback_refund_exposure'), 'owner-tok', null)).body.items as { id: string; detail: string; reviewOnly: boolean }[];
        expect(listed.find((x) => x.id === c.id)).toMatchObject({ detail: 'refund_money_verified', reviewOnly: false });
      });

      it('evidence correction: no allocation, Payment unavailable, or an unmatched refund_discrepancy proves no money: the case still opens, as refund_evidence_unresolved', async () => {
        const none = await exposed(0);
        expect(await exposureCase(none.disputeId)).toMatchObject({ detail: 'refund_evidence_unresolved', kind: null });
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        await atPayment(p.paymentId, r.attemptId, 'discrepancy');
        const disputeId = await lose(p.paymentId, 70);
        pay08.answers.set(p.paymentId, 'down');
        await reconciliation().drainOnce();
        expect(await exposureCase(disputeId)).toMatchObject({ detail: 'refund_evidence_unresolved', kind: null });
        const u = await assistedPaid();
        const unmatched = await lose(u.paymentId, 70);
        discrepancyItem(u.paymentId, randomUUID()); // an attempt Billing holds no relay for: association uncertain, fail closed
        pay08.answers.delete(u.paymentId);
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        expect(await exposureCase(unmatched)).toMatchObject({ detail: 'refund_evidence_unresolved', kind: null });
      });

      it('R6: under exposure the service refuses the two claiming reasons and keeps provider_statement_reviewed; the exposure case stays open', async () => {
        const e = await exposed();
        const partial = (await reviewOf2('partial_chargeback', e.disputeId))!;
        const disc = (await reviewOf2('refund_discrepancy', e.r.attemptId))!;
        for (const id of [partial.id, disc.id]) {
          for (const reason of ['reviewed_no_financial_effect', 'duplicate_evidence_reviewed']) {
            const a = await acknowledge(id, reason);
            expect([a.status, a.body.code], reason).toEqual([409, 'reconciliation_case_in_exposure']);
          }
        }
        expect((await acknowledge(partial.id, 'provider_statement_reviewed')).status).toBe(200);
        expect((await acknowledge(disc.id, 'provider_statement_reviewed')).status).toBe(200);
        expect(await exposureCase(e.disputeId)).toMatchObject({ kind: null });
      });

      it('R7: the database refuses the same two reasons past the application, through the same function', async () => {
        const e = await exposed();
        const partial = (await reviewOf2('partial_chargeback', e.disputeId))!;
        for (const reason of ['reviewed_no_financial_effect', 'duplicate_evidence_reviewed']) {
          await expect(admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, "resolvedByUserId", reason) VALUES ($1, 'acknowledged', $2, $3)`, [partial.id, U.owner, reason]))
            .rejects.toMatchObject({ constraint: 'reconciliation_case_exposure_acknowledgement' });
          expect((await one(`SELECT billing_acknowledgement_refused_by_exposure($1, $2) AS r`, [partial.id, reason])).r).toBe(true);
        }
        expect((await one(`SELECT billing_acknowledgement_refused_by_exposure($1, 'provider_statement_reviewed') AS r`, [partial.id])).r).toBe(false);
        await admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, "resolvedByUserId", reason) VALUES ($1, 'acknowledged', $2, 'provider_statement_reviewed')`, [partial.id, U.owner]);
      });

      it('R8: the exposure case itself is never acknowledged, by the route or by SQL, and its row is append-only', async () => {
        const e = await exposed();
        const c = (await exposureCase(e.disputeId))!;
        for (const reason of ['reviewed_no_financial_effect', 'provider_statement_reviewed', 'duplicate_evidence_reviewed']) {
          const a = await acknowledge(c.id, reason);
          expect([a.status, a.body.code], reason).toEqual([409, 'reconciliation_case_not_acknowledgeable']);
          await expect(admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, "resolvedByUserId", reason) VALUES ($1, 'acknowledged', $2, $3)`, [c.id, U.owner, reason])).rejects.toThrow();
        }
        await expect(admin.query(`UPDATE reconciliation_case SET detail = 'refund_money_verified' WHERE id = $1`, [c.id])).rejects.toThrow();
        await expect(admin.query(`INSERT INTO reconciliation_case ("caseType", "evidenceKey", "companyId", detail) VALUES ('chargeback_refund_exposure', $1, $2, 'made_up')`, [e.disputeId, COMPANY]))
          .rejects.toMatchObject({ constraint: 'reconciliation_case_exposure_evidence' });
      });

      it('R13: outside an exposure every reason keeps working: a partial chargeback alone, a partial refund alone, a partial chargeback beside an in-flight refund', async () => {
        const a = await assistedPaid();
        const alone = await lose(a.paymentId, 70);
        await recovery().visit(alone);
        await reconciliation().drainOnce();
        expect(await exposureCase(alone)).toBeUndefined();
        expect((await acknowledge((await reviewOf2('partial_chargeback', alone))!.id, 'reviewed_no_financial_effect')).status).toBe(200);
        const b = await assistedPaid();
        const rb = await relayed(b.paymentId);
        await atPayment(b.paymentId, rb.attemptId, 'discrepancy');
        discrepancyItem(b.paymentId, rb.attemptId);
        await reconciliation().drainOnce();
        expect((await acknowledge((await reviewOf2('refund_discrepancy', rb.attemptId))!.id, 'duplicate_evidence_reviewed')).status).toBe(200);
        const c = await assistedPaid();
        await relayed(c.paymentId); // live, no verified money yet
        const flight = await lose(c.paymentId, 70);
        await recovery().visit(flight);
        await reconciliation().drainOnce();
        expect(await exposureCase(flight)).toBeUndefined();
        expect((await acknowledge((await reviewOf2('partial_chargeback', flight))!.id, 'reviewed_no_financial_effect')).status).toBe(200);
      });

      /** A verified loss bound to ANOTHER capture of the payment (a late capture): an ordinary refund of the payment is not its movement. */
      const loseOtherCapture = async (paymentId: string, amount: number) => {
        const id = randomUUID();
        const disputeId = randomUUID();
        await t.bus.deliver({ id, name: 'payment.dispute.lost', payload: { disputeId, paymentId, paymentRequestId: randomUUID(), producer: 'billing-service', organizationId: null, purpose: 'assisted_settlement',
          amount, currency: 'TND', lostAt: new Date().toISOString(), chargeback: { factId: randomUUID(), amount, currency: 'TND' }, liveMode: false, captureFactId: randomUUID(), captureBasis: 'late_capture',
        }, headers: { eventId: id, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } } as never);
        return disputeId;
      };

      it('R14: a relay of another capture is no exposure; an unknown relay fails closed; a refund completed on another capture closes nothing', async () => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        await atPayment(p.paymentId, r.attemptId, 'discrepancy');
        discrepancyItem(p.paymentId, r.attemptId);
        const other = await loseOtherCapture(p.paymentId, 70);
        await reconciliation().drainOnce();
        expect((await one(`SELECT billing_loss_unresolved_exposure($1) AS e`, [other])).e).toBe(false);
        expect(await exposureCase(other)).toBeUndefined();

        const q = await assistedPaid();
        const rq = await relayed(q.paymentId);
        const late = await loseOtherCapture(q.paymentId, 70);
        discrepancyItem(q.paymentId, randomUUID());
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        const c = (await exposureCase(late))!;
        expect(c).toMatchObject({ detail: 'refund_evidence_unresolved', kind: null });
        await completed(rq, q); // the ordinary refund completes: another capture than the loss's
        await reconciliation().drainOnce();
        expect(await overlapCase(late)).toBeUndefined();
        expect(await exposureCase(late)).toMatchObject({ kind: null });
        await expect(admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, "refundCaseId") VALUES ($1, 'refund_completed', $2)`, [c.id, rq.caseId]))
          .rejects.toMatchObject({ constraint: 'reconciliation_case_resolution_evidence' });
      });

      it('R15 and the exit: an earlier acknowledgement stays as recorded, the case opens from the facts; refund_completed needs the same movement AND the overlap case', async () => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        const disputeId = await lose(p.paymentId, 70);
        await recovery().visit(disputeId);
        await reconciliation().drainOnce();
        const partial = (await reviewOf2('partial_chargeback', disputeId))!;
        expect((await acknowledge(partial.id, 'reviewed_no_financial_effect')).status).toBe(200); // legitimate then: no refund evidence yet
        const before = await reviewOf2('partial_chargeback', disputeId);
        await atPayment(p.paymentId, r.attemptId, 'discrepancy');
        discrepancyItem(p.paymentId, r.attemptId);
        answer(p.paymentId, r.attemptId, 60);
        await reconciliation().drainOnce();
        const c = (await exposureCase(disputeId))!;
        expect(c).toMatchObject({ detail: 'refund_money_verified', kind: null });
        expect(await reviewOf2('partial_chargeback', disputeId)).toEqual(before);
        await expect(admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, "refundCaseId") VALUES ($1, 'refund_completed', $2)`, [c.id, r.caseId])).rejects.toThrow();
        await completed(r, p);
        // the case completed, the overlap case does not exist yet: the database still refuses
        expect(await overlapCase(disputeId)).toBeUndefined();
        await expect(admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, "refundCaseId") VALUES ($1, 'refund_completed', $2)`, [c.id, r.caseId]))
          .rejects.toMatchObject({ constraint: 'reconciliation_case_resolution_evidence' });
        await reconciliation().drainOnce();
        expect(await overlapCase(disputeId)).toMatchObject({ kind: null });
        expect(await exposureCase(disputeId)).toMatchObject({ kind: 'refund_completed', refundCaseId: r.caseId });
      });

      it('S0-C14 stays as it was: with a completed refund the overlap governs; provider_statement_reviewed and duplicate_evidence_reviewed still acknowledge an overlap review (A2)', async () => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        const disputeId = await lose(p.paymentId, 70);
        await recovery().visit(disputeId);
        await completed(r, p);
        await reconciliation().drainOnce();
        expect(await overlapCase(disputeId)).toMatchObject({ kind: null });
        expect(await exposureCase(disputeId)).toBeUndefined();
        const partial = (await reviewOf2('partial_chargeback', disputeId))!;
        const a = await acknowledge(partial.id, 'reviewed_no_financial_effect');
        expect([a.status, a.body.code]).toEqual([409, 'reconciliation_case_in_overlap']);
        expect((await acknowledge(partial.id, 'duplicate_evidence_reviewed')).status).toBe(200);
      });
    });


    describe('Core V2 S0-C15B: contested refund and dispute evidence stays Owner-visible (BIL-33 O, DO-56, DO-57)', () => {
      const caseOf = (type: string, evidence: string) => one(`SELECT c.*, r.kind, r.reason FROM reconciliation_case c LEFT JOIN reconciliation_case_resolution r ON r."caseId" = c.id
        WHERE c."caseType" = $1 AND c."evidenceKey" = $2`, [type, evidence]);
      const evidenceOf = (caseId: string) => one(`SELECT "paymentId", "refundFactId", "refundAttemptId", "captureFactId" FROM reconciliation_contest_evidence WHERE "caseId" = $1`, [caseId]);
      const now = () => new Date().toISOString();
      const push = (kind: PaymentItemKind, item: PaymentItem) => paymentItems.items.set(kind, [...(paymentItems.items.get(kind) ?? []), item]);
      /** Payment's producer item for a recorded contradiction of refund fact `factId` (the contested amount is the observation's, never the fact's). */
      const contradiction = (paymentId: string, factId: string, refundAttemptId: unknown, contested = 15000) => push('fact_conflict',
        { kind: 'fact_conflict', id: randomUUID(), paymentId, factId, amount: contested, currency: 'TND', detail: { attemptId: randomUUID(), refundAttemptId, source: 'webhook' }, at: now() } as PaymentItem);
      const presence = (paymentId: string, id = randomUUID()) => {
        push('dispute_conflict_presence', { kind: 'dispute_conflict_presence', id, paymentId, factId: null, amount: null, currency: null, detail: {}, at: now() } as PaymentItem);
        return id;
      };
      const discrepancy = (paymentId: string, id: string) => push('refund_discrepancy',
        { kind: 'refund_discrepancy', id, paymentId, factId: null, amount: 4200, currency: 'TND', detail: {}, at: now() } as PaymentItem);
      const partial = (paymentId: string, disputeId = randomUUID()) => {
        push('chargeback', { kind: 'chargeback', id: randomUUID(), paymentId, factId: randomUUID(), amount: 700, currency: 'TND', detail: { disputeId, partial: true }, at: now() } as PaymentItem);
        return disputeId;
      };
      /** PAY-08: refund fact `factId` VERIFIED and allocated to the authorization of `attemptId` (or, `allocated: false`, held unallocated under that attempt). */
      const pay08States = (paymentId: string, attemptId: string, factId: string, amount: number, allocated = true) => pay08.answers.set(paymentId, {
        attempts: [{ refundAttemptId: attemptId, status: 'succeeded', approvedBy: { userId: U.owner } }], refusals: [],
        authorizations: allocated ? [{ refundAuthorizationId: randomUUID(), refundAttemptId: attemptId, refundCaseId: randomUUID(), approvedAmount: amount, currency: 'TND',
          completedAt: now(), allocations: [{ factId, amount, currency: 'TND' }] }] : [],
        unallocatedFacts: allocated ? [] : [{ factId, refundAttemptId: attemptId, amount, currency: 'TND', state: 'blocked' }] });
      const buy = (kind: 'assisted' | 'direct') => (kind === 'assisted' ? assistedPaid() : directPurchase());
      const openedAudits = async (caseId: string) => count(`SELECT count(*) AS n FROM outbox WHERE name = 'audit.reconciliation_case.opened' AND payload->'resource'->>'id' = $1`, [caseId]);
      /** Every financial record and every earlier case or resolution of a payment: S0-C15B may only ADD its own cases and evidence. */
      const records = async (p: { paymentId: string; paymentRequestId: string }) => ({
        refundCases: (await admin.query(`SELECT * FROM refund_case WHERE "paymentId" = $1 ORDER BY id`, [p.paymentId])).rows,
        relays: (await admin.query(`SELECT * FROM refund_authorization_relay WHERE "paymentId" = $1 ORDER BY id`, [p.paymentId])).rows,
        purchases: (await admin.query(`SELECT s.*, r.cause FROM subscription_purchase s LEFT JOIN subscription_purchase_reversal r ON r."purchaseId" = s.id WHERE s."paymentRequestId" = $1 ORDER BY s.id`, [p.paymentRequestId])).rows,
        losses: (await admin.query(`SELECT * FROM financial_loss WHERE "paymentId" = $1 ORDER BY id`, [p.paymentId])).rows,
        disputeLosses: (await admin.query(`SELECT * FROM payment_dispute_loss WHERE "paymentId" = $1 ORDER BY "disputeId"`, [p.paymentId])).rows,
        obligations: (await admin.query(`SELECT o.* FROM recovery_obligation o JOIN payment_dispute_loss l ON l."disputeId" = o."disputeId" WHERE l."paymentId" = $1 ORDER BY o.id`, [p.paymentId])).rows,
        earlierCases: (await admin.query(`SELECT c.*, r.kind, r.reason, r."resolvedAt", r."resolvedByUserId" FROM reconciliation_case c LEFT JOIN reconciliation_case_resolution r ON r."caseId" = c.id
          WHERE (c."paymentId" = $1 OR c."paymentRequestId" = $2) AND c."caseType" NOT IN ('refund_fact_contested', 'dispute_conflict_observed') ORDER BY c.id`, [p.paymentId, p.paymentRequestId])).rows,
      });

      for (const kind of ['assisted', 'direct'] as const) {
        it(`T1, T2, T15 (${kind}): a contested refund fact opens ONE case with the VERIFIED amount (allocated, or not yet); its evidence binds Billing's own relay and capture; replays add nothing; no financial record moves`, async () => {
          for (const allocated of [true, false]) {
            const p = await buy(kind);
            const r = await relayed(p.paymentId);
            const before = await records(p);
            const factId = randomUUID();
            pay08States(p.paymentId, r.attemptId, factId, p.amount, allocated);
            contradiction(p.paymentId, factId, r.attemptId, p.amount + 5000);
            await reconciliation().drainOnce();
            await reconciliation().drainOnce();
            const c = await caseOf('refund_fact_contested', factId);
            expect(c).toMatchObject({ paymentId: p.paymentId, amount: String(p.amount), currency: 'TND', detail: allocated ? 'contested_after_allocation' : 'contested_unallocated', kind: null });
            const capture = (await one(`SELECT "captureFactId" FROM refund_case WHERE id = $1`, [r.caseId])).captureFactId;
            expect(await evidenceOf(c.id)).toEqual({ paymentId: p.paymentId, refundFactId: factId, refundAttemptId: r.attemptId, captureFactId: capture });
            expect(c.captureFactId).toBe(capture);
            expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'refund_fact_contested' AND "evidenceKey" = $1`, [factId])).toBe(1);
            expect(await openedAudits(c.id)).toBe(1);
            expect(await records(p)).toEqual(before);
          }
        });

        it(`T4, T15 (${kind}): a dispute conflict opens ONE redacted case (no figure, capture or detail); the Owner sees it, cannot acknowledge it; replays add nothing`, async () => {
          const p = await buy(kind);
          const before = await records(p);
          const id = presence(p.paymentId);
          await reconciliation().drainOnce();
          await reconciliation().drainOnce();
          const c = await caseOf('dispute_conflict_observed', id);
          expect(c).toMatchObject({ paymentId: p.paymentId, amount: null, currency: null, captureFactId: null, detail: null, kind: null });
          expect(await openedAudits(c.id)).toBe(1);
          const listed = (await send(request(server()).get('/billing/admin/reconciliation-cases?status=open&type=dispute_conflict_observed'), 'owner-tok', null)).body.items as Record<string, unknown>[];
          expect(listed.find((x) => x.id === c.id)).toMatchObject({ evidenceId: id, amount: null, currency: null, detail: null, reviewOnly: false, status: 'open' });
          for (const reason of ['reviewed_no_financial_effect', 'provider_statement_reviewed', 'duplicate_evidence_reviewed']) {
            const a = await acknowledge(c.id, reason);
            expect([a.status, a.body.code], reason).toEqual([409, 'reconciliation_case_not_acknowledgeable']);
          }
          expect(await records(p)).toEqual(before);
        });
      }

      it('G2 (DO-75 V3): later contests of the same fact become follow-ups of its existing case (never the opening contest); another fact\'s case gets none; a case opened before 0057 (no opening ref) takes none', async () => {
        const p = await directPurchase();
        const r = await relayed(p.paymentId);
        const factId = randomUUID();
        pay08States(p.paymentId, r.attemptId, factId, p.amount, true);
        contradiction(p.paymentId, factId, r.attemptId, p.amount + 5000);
        await reconciliation().drainOnce();
        const c = await caseOf('refund_fact_contested', factId);
        const opening = await evidenceOf(c.id);
        const openingRef = (await one(`SELECT "evidenceRef" FROM reconciliation_case_opening_ref WHERE "caseId" = $1`, [c.id])).evidenceRef;
        const caseRow = await one(`SELECT * FROM reconciliation_case WHERE id = $1`, [c.id]);
        contradiction(p.paymentId, factId, r.attemptId, p.amount + 75);
        contradiction(p.paymentId, factId, r.attemptId, p.amount - 10);
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        const rows = (await admin.query(`SELECT "evidenceKind", "evidenceRef", "factId", "refundAttemptId", "paymentId" FROM reconciliation_case_followup WHERE "caseId" = $1`, [c.id])).rows;
        expect(rows).toHaveLength(2);
        expect(rows.every((x) => x.evidenceKind === 'refund_contest' && x.factId === factId && x.paymentId === p.paymentId && x.refundAttemptId === r.attemptId)).toBe(true);
        expect(rows.some((x) => x.evidenceRef === openingRef)).toBe(false);
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'refund_fact_contested' AND "evidenceKey" = $1`, [factId])).toBe(1);
        expect(await one(`SELECT * FROM reconciliation_case WHERE id = $1`, [c.id])).toEqual(caseRow);
        expect(await evidenceOf(c.id)).toEqual(opening);
        expect(await openedAudits(c.id)).toBe(1);
        // a follow-up naming ANOTHER fact is refused by the database
        await expect(admin.query(`INSERT INTO reconciliation_case_followup ("caseId", "evidenceKind", "evidenceRef", "paymentId", "refundAttemptId", "factId", "companyId")
          VALUES ($1, 'refund_contest', $2, $3, $4, $5, $6)`, [c.id, randomUUID(), p.paymentId, r.attemptId, randomUUID(), randomUUID()])).rejects.toMatchObject({ constraint: 'reconciliation_case_followup_evidence' });
        // an opening ref can only name a refund_fact_contested case
        const other = (await one(`SELECT id FROM reconciliation_case WHERE "caseType" <> 'refund_fact_contested' LIMIT 1`))?.id;
        if (other) await expect(admin.query(`INSERT INTO reconciliation_case_opening_ref ("caseId", "evidenceRef") VALUES ($1, $2)`, [other, randomUUID()])).rejects.toMatchObject({ constraint: 'reconciliation_case_opening_ref_case' });
        // a case opened before 0057 has no opening ref: it takes no follow-up (its opening item cannot be told apart; never misattributed)
        const p2 = await directPurchase();
        const r2 = await relayed(p2.paymentId);
        const fact2 = randomUUID();
        pay08States(p2.paymentId, r2.attemptId, fact2, p2.amount, true);
        contradiction(p2.paymentId, fact2, r2.attemptId, p2.amount + 1);
        await reconciliation().drainOnce();
        const c2 = await caseOf('refund_fact_contested', fact2);
        await expect(t.app.get(DbService).tx((q) => t.app.get(ReconciliationCases).followUp(q, { caseId: c2.id, evidenceKind: 'refund_contest', evidenceRef: randomUUID(),
          paymentId: p2.paymentId, refundAttemptId: r2.attemptId, factId: fact2, at: null }))).resolves.toBe(true); // control: with its opening ref, it takes one
        // LABELLED FIXTURE: a contest case as opened before 0057 (no opening ref), placed with triggers off; it takes no follow-up, by the service or directly
        const legacyFact = randomUUID();
        const legacyCase = randomUUID();
        const cl = await admin.connect();
        try {
          await cl.query('BEGIN');
          await cl.query('SET LOCAL session_replication_role = replica');
          await cl.query(`INSERT INTO reconciliation_case (id, "caseType", "evidenceKey", "companyId", "paymentId") SELECT $1, 'refund_fact_contested', $2, "companyId", "paymentId" FROM reconciliation_case WHERE id = $3`,
            [legacyCase, legacyFact, c2.id]);
          await cl.query(`INSERT INTO reconciliation_contest_evidence ("caseId", "paymentId", "refundFactId", "refundAttemptId") VALUES ($1, $2, $3, NULL)`, [legacyCase, p2.paymentId, legacyFact]);
          await cl.query('COMMIT');
        } finally {
          cl.release();
        }
        await expect(t.app.get(DbService).tx((q) => t.app.get(ReconciliationCases).followUp(q, { caseId: legacyCase, evidenceKind: 'refund_contest', evidenceRef: randomUUID(),
          paymentId: p2.paymentId, refundAttemptId: r2.attemptId, factId: legacyFact, at: null }))).resolves.toBe(false);
        await expect(admin.query(`INSERT INTO reconciliation_case_followup ("caseId", "evidenceKind", "evidenceRef", "paymentId", "refundAttemptId", "factId", "companyId")
          VALUES ($1, 'refund_contest', $2, $3, NULL, $4, $5)`, [legacyCase, randomUUID(), p2.paymentId, legacyFact, randomUUID()])).rejects.toMatchObject({ constraint: 'reconciliation_case_followup_opening' });
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case_followup WHERE "caseId" = $1`, [legacyCase])).toBe(0);
      });

      it('T12 (B-D6): inconsistent or unavailable Payment reads open nothing and change nothing; the same evidence opens its case once the reads agree (retry never discards it)', async () => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        const factId = randomUUID();
        contradiction(p.paymentId, factId, r.attemptId);
        const before = await records(p);
        const nothing = async () => {
          await reconciliation().drainOnce();
          expect(await caseOf('refund_fact_contested', factId)).toBeUndefined();
          expect(await records(p)).toEqual(before);
        };
        pay08.answers.set(p.paymentId, 'down'); await nothing(); // Payment unavailable
        pay08.answers.set(p.paymentId, null); await nothing(); // Payment's 404 for Billing's own payment
        pay08.answers.set(p.paymentId, { attempts: [], refusals: [], authorizations: [], unallocatedFacts: [] }); await nothing(); // the fact is not stated
        pay08States(p.paymentId, randomUUID(), factId, p.amount); await nothing(); // stated under ANOTHER refund attempt
        pay08.answers.set(p.paymentId, { attempts: [], refusals: [], authorizations: [], unallocatedFacts: null }); await nothing(); // no producer view of unallocated facts
        const odd = randomUUID();
        contradiction(p.paymentId, odd, 'not-a-uuid');
        pay08States(p.paymentId, r.attemptId, odd, p.amount);
        await reconciliation().drainOnce();
        expect(await caseOf('refund_fact_contested', odd)).toBeUndefined(); // an unreadable refund attempt: no provider fact is invented
        pay08States(p.paymentId, r.attemptId, factId, p.amount);
        await reconciliation().drainOnce();
        expect(await caseOf('refund_fact_contested', factId)).toMatchObject({ detail: 'contested_after_allocation', kind: null });
        expect(await records(p)).toEqual(before);
      });

      it('T3 (B-D8, as amended by DO-73): a fact blocked for currency_mismatch or no_authorization, or merely unallocated, opens no contest (Billing now reads allocation_blocked for DO-73 only)', async () => {
        const p = await directPurchase();
        const r = await relayed(p.paymentId);
        const blocked = randomUUID();
        push('allocation_blocked' as PaymentItemKind, { kind: 'allocation_blocked', id: blocked, paymentId: p.paymentId, factId: blocked, amount: 100, currency: 'TND',
          detail: { reason: 'currency_mismatch' }, at: now() } as unknown as PaymentItem);
        pay08States(p.paymentId, r.attemptId, blocked, 100, false);
        paymentItems.asked.clear();
        await reconciliation().drainOnce();
        expect([...paymentItems.asked]).toContain('allocation_blocked'); // Core V2 DO-73: read for refund_fact_unallocated, never for a contest
        expect([...paymentItems.asked]).toContain('dispute_conflict_presence');
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'refund_fact_contested' AND "paymentId" = $1`, [p.paymentId])).toBe(0);
      });

      it('T5, T6, T7 (B-D4): on a contested movement no financial effect is refused; a duplicate is refused only on the contested attempt\'s own case; a provider statement stays available; an earlier acknowledgement stands', async () => {
        // the refund contest
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        expect(await atPayment(p.paymentId, r.attemptId, 'discrepancy')).toBe('discrepancy');
        discrepancy(p.paymentId, r.attemptId);
        const unrelated = randomUUID();
        discrepancy(p.paymentId, unrelated); // a genuine, unrelated review case of the same payment (no relay, no contest)
        const earlier = randomUUID();
        discrepancy(p.paymentId, earlier);
        await reconciliation().drainOnce();
        const own = (await caseOf('refund_discrepancy', r.attemptId))!;
        const other = (await caseOf('refund_discrepancy', unrelated))!;
        const before = (await caseOf('refund_discrepancy', earlier))!;
        expect((await acknowledge(before.id, 'reviewed_no_financial_effect')).status).toBe(200); // BEFORE any contest exists (T5)
        const stood = await one(`SELECT * FROM reconciliation_case_resolution WHERE "caseId" = $1`, [before.id]);
        const factId = randomUUID();
        pay08States(p.paymentId, r.attemptId, factId, p.amount);
        contradiction(p.paymentId, factId, r.attemptId);
        await reconciliation().drainOnce();
        expect(await caseOf('refund_fact_contested', factId)).toMatchObject({ kind: null });
        for (const reason of ['reviewed_no_financial_effect', 'duplicate_evidence_reviewed']) {
          const a = await acknowledge(own.id, reason);
          expect([a.status, a.body.code], reason).toEqual([409, 'reconciliation_case_contested']);
        }
        const n1 = await acknowledge(other.id, 'reviewed_no_financial_effect');
        expect([n1.status, n1.body.code]).toEqual([409, 'reconciliation_case_contested']); // the movement is contested: no financial effect cannot be stated
        expect((await acknowledge(other.id, 'duplicate_evidence_reviewed')).status).toBe(200); // an unrelated genuine duplicate is not prohibited
        expect((await acknowledge(own.id, 'provider_statement_reviewed')).status).toBe(200);
        expect(await one(`SELECT * FROM reconciliation_case_resolution WHERE "caseId" = $1`, [before.id])).toEqual(stood); // the earlier acknowledgement stands
        // the dispute conflict
        const d = await directPurchase();
        const dispute = partial(d.paymentId);
        const dup = randomUUID();
        discrepancy(d.paymentId, dup);
        await reconciliation().drainOnce();
        const pc = (await caseOf('partial_chargeback', dispute))!;
        const dc = (await caseOf('refund_discrepancy', dup))!;
        presence(d.paymentId);
        await reconciliation().drainOnce();
        const n2 = await acknowledge(pc.id, 'reviewed_no_financial_effect');
        expect([n2.status, n2.body.code]).toEqual([409, 'reconciliation_case_contested']);
        expect((await acknowledge(dc.id, 'duplicate_evidence_reviewed')).status).toBe(200); // a dispute conflict never prohibits a duplicate review
        expect((await acknowledge(pc.id, 'provider_statement_reviewed')).status).toBe(200);
      });

      it('T8: past the application the database refuses every resolution of the new types and no financial effect on a contested movement, through the same function', async () => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        const factId = randomUUID();
        pay08States(p.paymentId, r.attemptId, factId, p.amount);
        contradiction(p.paymentId, factId, r.attemptId);
        const id = presence(p.paymentId);
        const disc = randomUUID();
        discrepancy(p.paymentId, disc);
        await reconciliation().drainOnce();
        const contest = (await caseOf('refund_fact_contested', factId))!;
        const conflict = (await caseOf('dispute_conflict_observed', id))!;
        const review = (await caseOf('refund_discrepancy', disc))!;
        const resolve = (caseId: string, kind: string, reason: string | null) => admin.query(
          `INSERT INTO reconciliation_case_resolution ("caseId", kind, "resolvedByUserId", reason) VALUES ($1, $2, $3, $4)`, [caseId, kind, kind === 'acknowledged' ? U.owner : null, reason]);
        for (const c of [contest, conflict]) {
          for (const reason of ['provider_statement_reviewed', 'duplicate_evidence_reviewed', 'reviewed_no_financial_effect']) {
            await expect(resolve(c.id, 'acknowledged', reason)).rejects.toMatchObject({ code: '23514' });
          }
          for (const k of ['effect_applied', 'authorization_resolved', 'late_settlement_applied', 'surplus_refunded', 'surplus_repaid']) {
            await expect(resolve(c.id, k, null)).rejects.toMatchObject({ constraint: 'reconciliation_case_resolution_evidence' });
          }
        }
        await expect(resolve(review.id, 'acknowledged', 'reviewed_no_financial_effect')).rejects.toMatchObject({ constraint: 'reconciliation_case_contest_acknowledgement' });
        expect(await caseOf('refund_fact_contested', factId)).toMatchObject({ kind: null });
        expect(await caseOf('dispute_conflict_observed', id)).toMatchObject({ kind: null });
      });

      it('T16: contest evidence cannot associate another payment, fact, refund attempt or capture; a case never commits without it; evidence is append-only', async () => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        const q2 = await assistedPaid();
        const r2 = await relayed(q2.paymentId);
        const capture = (await one(`SELECT "captureFactId" FROM refund_case WHERE id = $1`, [r.caseId])).captureFactId as string | null;
        const company = (await one(`SELECT i."sellerId" FROM payment_request pr JOIN invoice i ON i.id = pr."invoiceId" WHERE pr."paymentId" = $1`, [p.paymentId])).sellerId as string;
        const attempt = async (ev: (caseId: string, factId: string) => unknown[], type = 'refund_fact_contested', caseCapture: string | null = capture) => {
          const c = await admin.connect();
          try {
            await c.query('BEGIN');
            const factId = randomUUID();
            const caseId = (await c.query(`INSERT INTO reconciliation_case ("caseType", "evidenceKey", "companyId", "paymentId", "captureFactId", amount, currency, detail)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`, type === 'refund_fact_contested'
              ? [type, factId, company, p.paymentId, caseCapture, 100, 'TND', 'contested_unallocated'] : [type, factId, company, p.paymentId, null, null, null, null])).rows[0].id as string;
            const v = ev(caseId, factId);
            if (v.length) await c.query(`INSERT INTO reconciliation_contest_evidence ("caseId", "paymentId", "refundFactId", "refundAttemptId", "captureFactId") VALUES ($1, $2, $3, $4, $5)`, v);
            await c.query('COMMIT');
            return 'committed';
          } catch (e) {
            await c.query('ROLLBACK');
            return (e as { constraint?: string }).constraint ?? String(e);
          } finally {
            c.release();
          }
        };
        expect(await attempt((caseId, f) => [caseId, q2.paymentId, f, null, null])).toBe('reconciliation_contest_evidence_case'); // another payment
        expect(await attempt((caseId) => [caseId, p.paymentId, randomUUID(), null, null])).toBe('reconciliation_contest_evidence_case'); // another fact
        expect(await attempt((caseId, f) => [caseId, p.paymentId, f, r2.attemptId, null])).toBe('reconciliation_contest_evidence_attempt'); // a relay of another payment
        expect(await attempt((caseId, f) => [caseId, p.paymentId, f, r.attemptId, randomUUID()])).toBe('reconciliation_contest_evidence_capture_supplied'); // a supplied capture
        expect(await attempt((caseId, f) => [caseId, p.paymentId, f, r.attemptId, null], 'refund_fact_contested', randomUUID())).toBe('reconciliation_contest_evidence_capture'); // case names another capture
        expect(await attempt((caseId, f) => [caseId, p.paymentId, f, null, null], 'dispute_conflict_observed')).toBe('reconciliation_contest_evidence_case'); // not a refund contest
        expect(await attempt(() => [])).toBe('reconciliation_case_contest_evidence_missing'); // a contest case without its evidence: refused at commit
        expect(await attempt((caseId, f) => [caseId, p.paymentId, f, r.attemptId, null])).toBe('committed'); // the one valid binding
        const ok = (await one(`SELECT e."caseId" FROM reconciliation_contest_evidence e JOIN reconciliation_case c ON c.id = e."caseId" WHERE e."paymentId" = $1`, [p.paymentId])).caseId;
        await expect(admin.query(`UPDATE reconciliation_contest_evidence SET "refundAttemptId" = NULL WHERE "caseId" = $1`, [ok])).rejects.toBeTruthy();
        await expect(admin.query(`DELETE FROM reconciliation_contest_evidence WHERE "caseId" = $1`, [ok])).rejects.toBeTruthy();
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case c WHERE c."caseType" = 'refund_fact_contested' AND NOT EXISTS (SELECT 1 FROM reconciliation_contest_evidence e WHERE e."caseId" = c.id)`, [])).toBe(0);
      });

      it('T11: S0-C14 and S0-C15A keep precedence: the overlap answers first, then the exposure, then the contest', async () => {
        // exposure (S0-C15A) and a dispute conflict on the same payment
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        expect(await atPayment(p.paymentId, r.attemptId, 'discrepancy')).toBe('discrepancy');
        const disputeId = await lose(p.paymentId, 70);
        await recovery().visit(disputeId);
        discrepancy(p.paymentId, r.attemptId);
        pay08.answers.set(p.paymentId, { attempts: [{ refundAttemptId: r.attemptId, status: 'discrepancy', approvedBy: { userId: U.owner } }], refusals: [], unallocatedFacts: [],
          authorizations: [{ refundAuthorizationId: randomUUID(), refundAttemptId: r.attemptId, refundCaseId: r.caseId, approvedAmount: 100, currency: 'TND', completedAt: null,
            allocations: [{ factId: randomUUID(), amount: 60, currency: 'TND' }] }] });
        presence(p.paymentId);
        await reconciliation().drainOnce();
        const pc = (await caseOf('partial_chargeback', disputeId))!;
        const a = await acknowledge(pc.id, 'reviewed_no_financial_effect');
        expect([a.status, a.body.code]).toEqual([409, 'reconciliation_case_in_exposure']);
        // overlap (S0-C14) and a dispute conflict on the same payment
        const o = await assistedPaid();
        const ro = await relayed(o.paymentId);
        const d2 = await lose(o.paymentId, 70);
        await recovery().visit(d2);
        await completed(ro, o);
        presence(o.paymentId);
        await reconciliation().drainOnce();
        const pc2 = (await caseOf('partial_chargeback', d2))!;
        const b = await acknowledge(pc2.id, 'reviewed_no_financial_effect');
        expect([b.status, b.body.code]).toEqual([409, 'reconciliation_case_in_overlap']);
        expect(await overlapCase(d2)).toMatchObject({ kind: null });
      });

      it('T18 (B-D11): against a Payment that does not know the presence kind, every other kind is still read; the conflict case opens once Payment does (nothing discarded)', async () => {
        const p = await directPurchase();
        const disc = randomUUID();
        discrepancy(p.paymentId, disc);
        const id = presence(p.paymentId);
        paymentItems.unsupported.add('dispute_conflict_presence');
        try {
          const tally = await reconciliation().drainOnce();
          expect(tally.read).toBe(true);
          expect(await caseOf('refund_discrepancy', disc)).toMatchObject({ kind: null });
          expect(await caseOf('dispute_conflict_observed', id)).toBeUndefined();
        } finally {
          paymentItems.unsupported.delete('dispute_conflict_presence');
        }
        await reconciliation().drainOnce();
        expect(await caseOf('dispute_conflict_observed', id)).toMatchObject({ kind: null });
      });

      it('T20 (in place): historical cases, acknowledgements and financial records are untouched when the new cases open beside them', async () => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        const disc = randomUUID();
        discrepancy(p.paymentId, disc);
        await reconciliation().drainOnce();
        expect((await acknowledge((await caseOf('refund_discrepancy', disc))!.id, 'reviewed_no_financial_effect')).status).toBe(200);
        const before = await records(p);
        const factId = randomUUID();
        pay08States(p.paymentId, r.attemptId, factId, p.amount);
        contradiction(p.paymentId, factId, r.attemptId);
        presence(p.paymentId);
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "paymentId" = $1 AND "caseType" IN ('refund_fact_contested', 'dispute_conflict_observed')`, [p.paymentId])).toBe(2);
        expect(await records(p)).toEqual(before);
      });

      // ═════════════════════════════════════════════════════════════ Core V2 O-2 (BIL-33 T; PAY-12 M): the FACT OWNER's contested refund fact
      /** Payment's fact-OWNER item (PAY-12 M): the owner's own fact, figures and attempt only; `over` replaces any field (for the malformed cases). */
      const ownerItem = (paymentId: string, factId: string, refundAttemptId: unknown, amount: number | null, over: Partial<PaymentItem> = {}) => {
        const i = { kind: 'refund_fact_contested', id: factId, paymentId, factId, amount, currency: amount === null ? null : 'TND', detail: { refundAttemptId }, at: now(), ...over } as PaymentItem;
        push('refund_fact_contested', i);
        return i;
      };
      const contestCases = (factId: string) => count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'refund_fact_contested' AND "evidenceKey" = $1`, [factId]);

      for (const allocated of [true, false]) {
        it(`O2-I1 (${allocated ? 'after' : 'before'} allocation): the fact owner's item opens ONE S0-C15B case and ONE evidence row bound to Billing's own relay and capture, atomically; two workers and replays add nothing; no money moves`, async () => {
          const p = await directPurchase();
          const r = await relayed(p.paymentId);
          const before = await records(p);
          const factId = randomUUID();
          pay08States(p.paymentId, r.attemptId, factId, p.amount, allocated);
          ownerItem(p.paymentId, factId, r.attemptId, p.amount);
          await Promise.all([reconciliation().drainOnce(), reconciliation().drainOnce()]);
          await reconciliation().drainOnce();
          const c = await caseOf('refund_fact_contested', factId);
          expect(c).toMatchObject({ paymentId: p.paymentId, amount: String(p.amount), currency: 'TND', detail: allocated ? 'contested_after_allocation' : 'contested_unallocated', kind: null });
          const capture = (await one(`SELECT "captureFactId" FROM refund_case WHERE id = $1`, [r.caseId])).captureFactId;
          expect(await evidenceOf(c.id)).toEqual({ paymentId: p.paymentId, refundFactId: factId, refundAttemptId: r.attemptId, captureFactId: capture });
          expect(await contestCases(factId)).toBe(1);
          expect(await count(`SELECT count(*) AS n FROM reconciliation_contest_evidence WHERE "refundFactId" = $1`, [factId])).toBe(1);
          expect(await openedAudits(c.id)).toBe(1);
          expect(await records(p)).toEqual(before);
        });
      }

      it('O2-I2 (fail closed): PAY-08 disagreement, figures, identity, own relay, an unavailable Payment and the DO-74 fallback each open NOTHING; agreement then opens the case', async () => {
        const p = await directPurchase();
        const r = await relayed(p.paymentId);
        const variants: [string, () => void][] = [
          ['fact absent at PAY-08', () => pay08States(p.paymentId, r.attemptId, randomUUID(), p.amount)],
          ['fact under another attempt', () => pay08States(p.paymentId, randomUUID(), current, p.amount)],
          ['amount disagrees', () => pay08States(p.paymentId, r.attemptId, current, p.amount + 1)],
          ['currency disagrees', () => pay08.answers.set(p.paymentId, { attempts: [], refusals: [], authorizations: [{ refundAuthorizationId: randomUUID(), refundAttemptId: r.attemptId,
            refundCaseId: randomUUID(), approvedAmount: p.amount, currency: 'EUR', completedAt: now(), allocations: [{ factId: current, amount: p.amount, currency: 'EUR' }] }], unallocatedFacts: [] } as PaymentRefunds)],
          ['unallocated facts unknown', () => pay08.answers.set(p.paymentId, { attempts: [], refusals: [], authorizations: [], unallocatedFacts: null } as PaymentRefunds)],
          ['Payment unavailable', () => pay08.answers.set(p.paymentId, 'down')],
          ['DO-74 fallback (the fact not stated; an observation listed under the attempt)', () => pay08.answers.set(p.paymentId, { attempts: [], refusals: [], authorizations: [], unallocatedFacts: [],
            observationConflicts: [{ refundAttemptId: r.attemptId, conflictIds: [current], observations: 1 }] } as PaymentRefunds)],
        ];
        let current = '';
        for (const [why, setup] of variants) {
          current = randomUUID();
          setup();
          ownerItem(p.paymentId, current, r.attemptId, p.amount);
          await reconciliation().drainOnce();
          expect(await contestCases(current), why).toBe(0);
          expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'refund_observation_conflict' AND "evidenceKey" = $1`, [r.attemptId]), why).toBe(0);
        }
        // item-side defects: unusable figures, an id that is not the fact, an unreadable attempt, and no relay of Billing's own for the attempt
        const itemDefects: [string, () => string][] = [
          ['figures unusable', () => { const f = randomUUID(); pay08States(p.paymentId, r.attemptId, f, p.amount); ownerItem(p.paymentId, f, r.attemptId, null); return f; }],
          ['id is not the fact', () => { const f = randomUUID(); pay08States(p.paymentId, r.attemptId, f, p.amount); ownerItem(p.paymentId, f, r.attemptId, p.amount, { id: randomUUID() }); return f; }],
          ['attempt unreadable', () => { const f = randomUUID(); pay08States(p.paymentId, r.attemptId, f, p.amount); ownerItem(p.paymentId, f, 'not-a-uuid', p.amount); return f; }],
          ['no own relay', () => { const f = randomUUID(); const ghost = randomUUID(); pay08States(p.paymentId, ghost, f, p.amount); ownerItem(p.paymentId, f, ghost, p.amount); return f; }],
        ];
        for (const [why, make] of itemDefects) {
          const f = make();
          await reconciliation().drainOnce();
          expect(await contestCases(f), why).toBe(0);
        }
        // the reads then agree: the case opens (recovery, no stale state)
        const ok = randomUUID();
        pay08States(p.paymentId, r.attemptId, ok, p.amount);
        ownerItem(p.paymentId, ok, r.attemptId, p.amount);
        await reconciliation().drainOnce();
        expect(await contestCases(ok)).toBe(1);
      });

      it('O2-I3 (isolation, older Payment): the kind unknown at Payment skips ONLY this kind; every other kind of the same pass still opens its case; later the case opens', async () => {
        const p = await directPurchase();
        const r = await relayed(p.paymentId);
        const factId = randomUUID();
        pay08States(p.paymentId, r.attemptId, factId, p.amount);
        ownerItem(p.paymentId, factId, r.attemptId, p.amount);
        const other = randomUUID();
        discrepancy(p.paymentId, other);
        paymentItems.unsupported.add('refund_fact_contested');
        try {
          expect((await reconciliation().drainOnce()).read, 'the pass still read Payment: only this kind was skipped').toBe(true);
          expect(paymentItems.asked.has('refund_fact_contested')).toBe(true);
          expect(await contestCases(factId)).toBe(0);
          expect(await caseOf('refund_discrepancy', other)).toBeTruthy(); // the other kinds were read
        } finally {
          paymentItems.unsupported.delete('refund_fact_contested');
        }
        await reconciliation().drainOnce();
        expect(await contestCases(factId)).toBe(1);
      });

      it('O2-I4 (DO-74 preserved): the fact owner\'s case opened FIRST does not stop the observer\'s later item from opening its own DO-74 case', async () => {
        const p1 = await directPurchase();
        const r1 = await relayed(p1.paymentId);
        const factId = randomUUID();
        pay08States(p1.paymentId, r1.attemptId, factId, p1.amount);
        ownerItem(p1.paymentId, factId, r1.attemptId, p1.amount);
        await reconciliation().drainOnce();
        expect(await contestCases(factId)).toBe(1);
        // the observer: another payment's attempt reported the same fact; PAY-08 of the observer lists its own observation
        const p2 = await directPurchase();
        const r2 = await relayed(p2.paymentId);
        const obsId = randomUUID();
        push('fact_conflict', { kind: 'fact_conflict', id: obsId, paymentId: p2.paymentId, factId, amount: 9000, currency: 'TND', detail: { attemptId: randomUUID(), refundAttemptId: r2.attemptId, source: 'webhook' }, at: now() } as PaymentItem);
        pay08.answers.set(p2.paymentId, { attempts: [{ refundAttemptId: r2.attemptId, status: 'discrepancy', approvedBy: { userId: U.owner } }], refusals: [], authorizations: [], unallocatedFacts: [],
          observationConflicts: [{ refundAttemptId: r2.attemptId, conflictIds: [obsId], observations: 1 }] } as PaymentRefunds);
        await reconciliation().drainOnce();
        const obs = await caseOf('refund_observation_conflict', r2.attemptId);
        expect(obs).toMatchObject({ paymentId: p2.paymentId, amount: null, currency: null, detail: null });
        expect(await contestCases(factId)).toBe(1); // still the owner's one case; nothing of P1 under P2
        expect((await caseOf('refund_fact_contested', factId))!.paymentId).toBe(p1.paymentId);
      });

      it('O2-I5 (acknowledgement, P1 only): S0-C15B\'s refusal applies on the fact owner\'s movement and nowhere else; no closure authority', async () => {
        const p1 = await directPurchase();
        const r1 = await relayed(p1.paymentId);
        const mine = randomUUID();
        discrepancy(p1.paymentId, mine);
        const p2 = await directPurchase();
        const elsewhere = randomUUID();
        discrepancy(p2.paymentId, elsewhere);
        await reconciliation().drainOnce();
        const factId = randomUUID();
        pay08States(p1.paymentId, r1.attemptId, factId, p1.amount);
        ownerItem(p1.paymentId, factId, r1.attemptId, p1.amount);
        await reconciliation().drainOnce();
        const c = (await caseOf('refund_fact_contested', factId))!;
        const m = (await caseOf('refund_discrepancy', mine))!;
        const e = (await caseOf('refund_discrepancy', elsewhere))!;
        const n1 = await acknowledge(m.id, 'reviewed_no_financial_effect');
        expect([n1.status, n1.body.code]).toEqual([409, 'reconciliation_case_contested']); // P1's contested movement
        const n2 = await acknowledge(e.id, 'reviewed_no_financial_effect');
        expect(n2.status, 'another payment is not restricted by P1\'s contest').toBe(200);
        for (const reason of ['reviewed_no_financial_effect', 'duplicate_evidence_reviewed', 'provider_statement_reviewed']) {
          const a = await acknowledge(c.id, reason);
          expect([a.status, a.body.code], reason).toEqual([409, 'reconciliation_case_not_acknowledgeable']); // the case itself: never closed here
        }
        expect(await one(`SELECT kind FROM reconciliation_case_resolution WHERE "caseId" = $1`, [c.id])).toBeUndefined();
      });

      it('O2-I7 (tenant isolation, Billing\'s own layer): with the upstream Platform check ALLOWING a foreign Owner (LABELLED TEST-ONLY MECHANISM, as R3-F1), the fact owner\'s case is neither read nor listed', async () => {
        const p1 = await directPurchase();
        const r1 = await relayed(p1.paymentId);
        const factId = randomUUID();
        pay08States(p1.paymentId, r1.attemptId, factId, p1.amount);
        ownerItem(p1.paymentId, factId, r1.attemptId, p1.amount);
        await reconciliation().drainOnce();
        const c = (await caseOf('refund_fact_contested', factId))!;
        expect(c.platformId).toBe(PLATFORM);
        const read = (bearer: string) => send(request(server()).get(`/billing/admin/reconciliation-cases/${c.id}`), bearer, null);
        const list = async (bearer: string) => ((await send(request(server()).get('/billing/admin/reconciliation-cases?type=refund_fact_contested&limit=200'), bearer, null).expect(200)).body.items as { id: string }[]).map((i) => i.id);
        expect((await read('owner-tok')).status).toBe(200);
        auth.platforms.set(PLATFORM, OTHER_COMPANY);
        try {
          expect((await fetch(`${auth.url}/auth/platform-access/${PLATFORM}`, { headers: { authorization: 'Bearer foreign-owner-tok' } })).status, 'the mechanism is effective').toBe(200);
          expect((await read('foreign-owner-tok')).status, 'Billing\'s ownership check alone refuses').toBe(404);
          expect(await list('foreign-owner-tok'), 'Billing\'s Company filter alone excludes it').not.toContain(c.id);
        } finally {
          auth.platforms.set(PLATFORM, COMPANY);
        }
      });

      it('O2-I6 (database, direct SQL): the case never commits without its evidence; evidence of another payment\'s relay, and changing or removing evidence, are refused', async () => {
        const p1 = await directPurchase();
        const r1 = await relayed(p1.paymentId);
        const factId = randomUUID();
        pay08States(p1.paymentId, r1.attemptId, factId, p1.amount);
        ownerItem(p1.paymentId, factId, r1.attemptId, p1.amount);
        await reconciliation().drainOnce();
        const c = (await caseOf('refund_fact_contested', factId))!;
        const sqlCase = async () => {
          const cl = await admin.connect();
          try {
            await cl.query('BEGIN');
            await cl.query(`INSERT INTO reconciliation_case ("caseType", "evidenceKey", "companyId", "platformId", "paymentId", amount, currency, detail)
              VALUES ('refund_fact_contested', $1, $2, $3, $4, 100, 'TND', 'contested_unallocated')`, [randomUUID(), c.companyId, c.platformId, p1.paymentId]);
            await cl.query('COMMIT');
          } catch (err) {
            await cl.query('ROLLBACK').catch(() => undefined);
            throw err;
          } finally {
            cl.release();
          }
        };
        await expect(sqlCase()).rejects.toMatchObject({ constraint: 'reconciliation_case_contest_evidence_missing' });
        const p2 = await directPurchase();
        const r2 = await relayed(p2.paymentId);
        await expect(admin.query(`INSERT INTO reconciliation_contest_evidence ("caseId", "paymentId", "refundFactId", "refundAttemptId") VALUES ($1, $2, $3, $4)`,
          [c.id, p1.paymentId, randomUUID(), r2.attemptId])).rejects.toThrow();
        await expect(admin.query(`UPDATE reconciliation_contest_evidence SET "refundAttemptId" = NULL WHERE "caseId" = $1`, [c.id])).rejects.toThrow();
        await expect(admin.query(`DELETE FROM reconciliation_contest_evidence WHERE "caseId" = $1`, [c.id])).rejects.toThrow();
        expect(await evidenceOf(c.id)).toMatchObject({ paymentId: p1.paymentId, refundFactId: factId, refundAttemptId: r1.attemptId });
      });
    });

    describe('Core V2 DO-73: verified refund facts Payment cannot allocate stay Owner-visible (BIL-33 P; U-1 to U-7)', () => {
      const caseOf = (type: string, evidence: string) => one(`SELECT c.*, r.kind, r.reason FROM reconciliation_case c LEFT JOIN reconciliation_case_resolution r ON r."caseId" = c.id
        WHERE c."caseType" = $1 AND c."evidenceKey" = $2`, [type, evidence]);
      const evidenceOf = (caseId: string) => one(`SELECT "paymentId", "refundFactId", "refundAttemptId", "relayId", "captureFactId", "blockedReason" FROM reconciliation_unallocated_evidence WHERE "caseId" = $1`, [caseId]);
      const now = () => new Date().toISOString();
      const push = (kind: PaymentItemKind, item: PaymentItem) => paymentItems.items.set(kind, [...(paymentItems.items.get(kind) ?? []), item]);
      /** Payment's producer item `allocation_blocked` for refund fact `factId` (its id IS the fact's); no figures when its currency is unusable (as parsed). */
      const blockedItem = (paymentId: string, factId: string, reason: string, amount: number | null, currency: string | null) => push('allocation_blocked',
        { kind: 'allocation_blocked', id: factId, paymentId, factId, amount, currency, detail: { reason }, at: now() } as PaymentItem);
      /** PAY-08 states refund fact `factId` of attempt `attemptId` unallocated: blocked with `reason` (or pending), Payment's own figures. */
      const pay08Blocked = (paymentId: string, attemptId: string | null, factId: string, amount: number, currency: string, over: Record<string, unknown> = {}) => pay08.answers.set(paymentId, {
        attempts: attemptId ? [{ refundAttemptId: attemptId, status: 'discrepancy', approvedBy: { userId: U.owner } }] : [], refusals: [], authorizations: [],
        unallocatedFacts: [{ factId, refundAttemptId: attemptId, amount, currency, state: 'blocked', blockedReason: 'currency_mismatch', ...over } as never] });
      const contradiction = (paymentId: string, factId: string, refundAttemptId: string) => push('fact_conflict',
        { kind: 'fact_conflict', id: randomUUID(), paymentId, factId, amount: 15000, currency: 'TND', detail: { attemptId: randomUUID(), refundAttemptId, source: 'webhook' }, at: now() } as PaymentItem);
      const discrepancy = (paymentId: string, id: string) => push('refund_discrepancy',
        { kind: 'refund_discrepancy', id, paymentId, factId: null, amount: 4200, currency: 'TND', detail: {}, at: now() } as PaymentItem);
      const buy = (kind: 'assisted' | 'direct') => (kind === 'assisted' ? assistedPaid() : directPurchase());
      const openedAudits = async (caseId: string) => count(`SELECT count(*) AS n FROM outbox WHERE name = 'audit.reconciliation_case.opened' AND payload->'resource'->>'id' = $1`, [caseId]);
      const cancel = (caseId: string) => send(request(server()).post(`/billing/admin/refund-cases/${caseId}/cancel`), 'owner-tok', key());
      /** A relay Payment answers `authorization_refused` (Auth refused the receipt): the attempt is never authorized nor dispatched. */
      const refusedRelay = async (paymentId: string) => {
        const caseId = (await send(request(server()).post('/billing/admin/refund-cases'), 'owner-tok', key()).send({ paymentId, reason: 'customer_request' })).body.id as string;
        relayAnswer.status = 'authorization_refused';
        try {
          const r = await send(request(server()).post(`/billing/admin/refund-cases/${caseId}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') });
          expect([r.status, r.body.code]).toEqual([409, 'refund_authorization_invalid']);
        } finally {
          relayAnswer.status = null;
        }
        const relay = await one(`SELECT id, "attemptStatus" FROM refund_authorization_relay WHERE "refundCaseId" = $1`, [caseId]);
        expect(relay.attemptStatus).toBe('authorization_refused');
        return { caseId, attemptId: relay.id as string };
      };
      /** Every financial record and every earlier case or resolution of a payment: DO-73 may only ADD its own case and evidence. */
      const records = async (p: { paymentId: string; paymentRequestId: string }) => ({
        refundCases: (await admin.query(`SELECT * FROM refund_case WHERE "paymentId" = $1 ORDER BY id`, [p.paymentId])).rows,
        relays: (await admin.query(`SELECT * FROM refund_authorization_relay WHERE "paymentId" = $1 ORDER BY id`, [p.paymentId])).rows,
        purchases: (await admin.query(`SELECT s.*, r.cause FROM subscription_purchase s LEFT JOIN subscription_purchase_reversal r ON r."purchaseId" = s.id WHERE s."paymentRequestId" = $1 ORDER BY s.id`, [p.paymentRequestId])).rows,
        losses: (await admin.query(`SELECT * FROM financial_loss WHERE "paymentId" = $1 ORDER BY id`, [p.paymentId])).rows,
        disputeLosses: (await admin.query(`SELECT * FROM payment_dispute_loss WHERE "paymentId" = $1 ORDER BY "disputeId"`, [p.paymentId])).rows,
        obligations: (await admin.query(`SELECT o.* FROM recovery_obligation o JOIN payment_dispute_loss l ON l."disputeId" = o."disputeId" WHERE l."paymentId" = $1 ORDER BY o.id`, [p.paymentId])).rows,
        earlierCases: (await admin.query(`SELECT c.*, r.kind, r.reason, r."resolvedAt", r."resolvedByUserId" FROM reconciliation_case c LEFT JOIN reconciliation_case_resolution r ON r."caseId" = c.id
          WHERE (c."paymentId" = $1 OR c."paymentRequestId" = $2) AND c."caseType" <> 'refund_fact_unallocated' ORDER BY c.id`, [p.paymentId, p.paymentRequestId])).rows,
      });

      for (const kind of ['assisted', 'direct'] as const) {
        it(`I-1 (T1, T2, T3, T7, T8; ${kind}): each verified block (currency_mismatch with its own figures, no_authorization) opens ONE case and ONE evidence row bound to Billing's relay and capture; replays add nothing; no financial record moves`, async () => {
          for (const reason of ['currency_mismatch', 'no_authorization'] as const) {
            const p = await buy(kind);
            const r = reason === 'no_authorization' ? await refusedRelay(p.paymentId) : await relayed(p.paymentId);
            const before = await records(p);
            const factId = randomUUID();
            const currency = reason === 'currency_mismatch' ? 'EUR' : 'TND';
            pay08Blocked(p.paymentId, r.attemptId, factId, p.amount, currency, { blockedReason: reason });
            blockedItem(p.paymentId, factId, reason, p.amount, currency);
            await reconciliation().drainOnce();
            await reconciliation().drainOnce(); // a second pass: nothing new
            const c = await caseOf('refund_fact_unallocated', factId);
            expect(c, reason).toMatchObject({ paymentId: p.paymentId, amount: String(p.amount), currency, detail: reason, kind: null, companyId: COMPANY });
            const capture = (await one(`SELECT "captureFactId" FROM refund_case WHERE id = $1`, [r.caseId])).captureFactId;
            expect(await evidenceOf(c.id)).toEqual({ paymentId: p.paymentId, refundFactId: factId, refundAttemptId: r.attemptId, relayId: r.attemptId, captureFactId: capture, blockedReason: reason });
            expect(c.captureFactId).toBe(capture);
            expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'refund_fact_unallocated' AND "evidenceKey" = $1`, [factId])).toBe(1);
            expect(await openedAudits(c.id)).toBe(1);
            expect(await records(p)).toEqual(before);
            for (const ack of ['reviewed_no_financial_effect', 'provider_statement_reviewed', 'duplicate_evidence_reviewed']) {
              const a = await acknowledge(c.id, ack);
              expect([a.status, a.body.code], ack).toEqual([409, 'reconciliation_case_not_acknowledgeable']); // interim fail-closed
            }
            const listed = (await send(request(server()).get('/billing/admin/reconciliation-cases?status=open&type=refund_fact_unallocated'), 'owner-tok', null)).body.items as Record<string, unknown>[];
            expect(listed.find((x) => x.id === c.id)).toMatchObject({ evidenceId: factId, detail: reason, reviewOnly: false, status: 'open' });
          }
        });
      }

      it('I-2 (T13, U-4): a currency that is not three capital letters is never truncated or converted: a figure-less case; Payment stays authoritative', async () => {
        for (const odd of ['EURO', 'eur', 'E']) {
          const p = await directPurchase();
          const r = await relayed(p.paymentId);
          const factId = randomUUID();
          pay08Blocked(p.paymentId, r.attemptId, factId, 900, odd);
          blockedItem(p.paymentId, factId, 'currency_mismatch', null, null); // Billing's item parser keeps such an item with no figures
          await reconciliation().drainOnce();
          expect(await caseOf('refund_fact_unallocated', factId), odd).toMatchObject({ amount: null, currency: null, detail: 'currency_mismatch', kind: null });
        }
        // an item WITH figures beside a PAY-08 fact whose currency is unusable disagrees: nothing opens
        const p = await directPurchase();
        const r = await relayed(p.paymentId);
        const factId = randomUUID();
        pay08Blocked(p.paymentId, r.attemptId, factId, 900, 'EURO');
        blockedItem(p.paymentId, factId, 'currency_mismatch', 900, 'EUR');
        await reconciliation().drainOnce();
        expect(await caseOf('refund_fact_unallocated', factId)).toBeUndefined();
      });

      it('I-3 (T9, T10, U-6): Payment unavailable, 404, without unallocated facts, or disagreeing in any way opens nothing and changes nothing; once both reads agree the case opens', async () => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        const factId = randomUUID();
        blockedItem(p.paymentId, factId, 'currency_mismatch', p.amount, 'EUR');
        const before = await records(p);
        const nothing = async (why: string) => {
          await reconciliation().drainOnce();
          expect(await caseOf('refund_fact_unallocated', factId), why).toBeUndefined();
          expect(await records(p), why).toEqual(before);
        };
        pay08.answers.set(p.paymentId, 'down'); await nothing('payment unavailable');
        pay08.answers.set(p.paymentId, null); await nothing('404');
        pay08.answers.set(p.paymentId, { attempts: [], refusals: [], authorizations: [], unallocatedFacts: null }); await nothing('no producer view');
        pay08.answers.set(p.paymentId, { attempts: [], refusals: [], authorizations: [], unallocatedFacts: [] }); await nothing('fact not stated');
        pay08Blocked(p.paymentId, r.attemptId, factId, p.amount, 'EUR', { state: 'pending', blockedReason: null }); await nothing('still pending');
        pay08Blocked(p.paymentId, r.attemptId, factId, p.amount, 'EUR', { blockedReason: 'no_authorization' }); await nothing('another reason');
        pay08Blocked(p.paymentId, r.attemptId, factId, p.amount, 'EUR', { blockedReason: undefined }); await nothing('no reason stated');
        pay08Blocked(p.paymentId, r.attemptId, factId, p.amount + 1, 'EUR'); await nothing('another amount');
        pay08Blocked(p.paymentId, r.attemptId, factId, p.amount, 'USD'); await nothing('another currency');
        pay08Blocked(p.paymentId, null, factId, p.amount, 'EUR'); await nothing('no refund attempt');
        paymentItems.down = true;
        try { pay08Blocked(p.paymentId, r.attemptId, factId, p.amount, 'EUR'); await nothing('items unavailable'); } finally { paymentItems.down = false; }
        // malformed items: an unknown reason, an id that is not the fact's
        const odd = randomUUID();
        blockedItem(p.paymentId, odd, 'some_new_reason', p.amount, 'EUR');
        push('allocation_blocked', { kind: 'allocation_blocked', id: randomUUID(), paymentId: p.paymentId, factId: odd, amount: p.amount, currency: 'EUR', detail: { reason: 'currency_mismatch' }, at: now() } as PaymentItem);
        pay08Blocked(p.paymentId, r.attemptId, odd, p.amount, 'EUR');
        await reconciliation().drainOnce();
        expect(await caseOf('refund_fact_unallocated', odd)).toBeUndefined();
        // the reads agree: the case opens (U-6: eventually, from the same evidence)
        pay08Blocked(p.paymentId, r.attemptId, factId, p.amount, 'EUR');
        await reconciliation().drainOnce();
        expect(await caseOf('refund_fact_unallocated', factId)).toMatchObject({ detail: 'currency_mismatch', kind: null });
        expect(await records(p)).toEqual(before);
      });

      it('I-4 (T1, T4, T15, U-6): an acknowledgement before discovery stands; after it, no financial effect is refused on the movement, a duplicate only on the blocked attempt\'s own case, a provider statement stays', async () => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        expect(await atPayment(p.paymentId, r.attemptId, 'discrepancy')).toBe('discrepancy');
        discrepancy(p.paymentId, r.attemptId);
        const unrelated = randomUUID();
        discrepancy(p.paymentId, unrelated);
        const earlier = randomUUID();
        discrepancy(p.paymentId, earlier);
        await reconciliation().drainOnce();
        const own = (await caseOf('refund_discrepancy', r.attemptId))!;
        const other = (await caseOf('refund_discrepancy', unrelated))!;
        const historic = (await caseOf('refund_discrepancy', earlier))!;
        expect((await acknowledge(historic.id, 'reviewed_no_financial_effect')).status).toBe(200); // before discovery: Step 0 A's acknowledgement
        const factId = randomUUID();
        pay08Blocked(p.paymentId, r.attemptId, factId, p.amount, 'EUR');
        blockedItem(p.paymentId, factId, 'currency_mismatch', p.amount, 'EUR');
        await reconciliation().drainOnce();
        expect(await caseOf('refund_fact_unallocated', factId)).toMatchObject({ kind: null });
        expect(await caseOf('refund_discrepancy', earlier)).toMatchObject({ kind: 'acknowledged', reason: 'reviewed_no_financial_effect' }); // historical, unchanged
        for (const c of [own, other]) {
          const a = await acknowledge(c.id, 'reviewed_no_financial_effect');
          expect([a.status, a.body.code]).toEqual([409, 'reconciliation_case_refund_unallocated']);
        }
        const dup = await acknowledge(own.id, 'duplicate_evidence_reviewed');
        expect([dup.status, dup.body.code]).toEqual([409, 'reconciliation_case_refund_unallocated']);
        expect((await acknowledge(other.id, 'duplicate_evidence_reviewed')).status).toBe(200); // an unrelated genuine duplicate stays available
        expect((await acknowledge(own.id, 'provider_statement_reviewed')).status).toBe(200);
        // the database refuses the bypass too
        const third = randomUUID();
        discrepancy(p.paymentId, third);
        await reconciliation().drainOnce();
        await expect(admin.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, reason, "resolvedByUserId") VALUES ($1, 'acknowledged', 'reviewed_no_financial_effect', $2)`,
          [(await caseOf('refund_discrepancy', third))!.id, randomUUID()])).rejects.toMatchObject({ constraint: 'reconciliation_case_unallocated_acknowledgement' });
      });

      it('I-5 (T3, T5, U-2 O1): a refused-relay case cancelled BEFORE discovery stands, and its case still opens, linked to that relay; AFTER discovery the cancellation is refused by the service and by the database', async () => {
        // before discovery: Billing holds nothing; the cancellation commits (no cross-service atomicity is claimed)
        const a = await directPurchase();
        const ra = await refusedRelay(a.paymentId);
        expect((await cancel(ra.caseId)).status).toBe(200);
        const fa = randomUUID();
        pay08Blocked(a.paymentId, ra.attemptId, fa, a.amount, 'TND', { blockedReason: 'no_authorization' });
        blockedItem(a.paymentId, fa, 'no_authorization', a.amount, 'TND');
        await reconciliation().drainOnce();
        const ca = (await caseOf('refund_fact_unallocated', fa))!;
        expect(await evidenceOf(ca.id)).toMatchObject({ relayId: ra.attemptId, blockedReason: 'no_authorization' });
        expect((await one(`SELECT status FROM refund_case WHERE id = $1`, [ra.caseId])).status).toBe('cancelled'); // stands; durably visible beside it
        // after discovery: refused, and the database refuses the bypass
        const b = await assistedPaid();
        const rb = await refusedRelay(b.paymentId);
        const fb = randomUUID();
        pay08Blocked(b.paymentId, rb.attemptId, fb, b.amount, 'TND', { blockedReason: 'no_authorization' });
        blockedItem(b.paymentId, fb, 'no_authorization', b.amount, 'TND');
        await reconciliation().drainOnce();
        const c = await cancel(rb.caseId);
        expect([c.status, c.body.code]).toEqual([409, 'refund_case_refund_evidence']);
        await expect(admin.query(`UPDATE refund_case SET status = 'cancelled' WHERE id = $1`, [rb.caseId])).rejects.toMatchObject({ constraint: 'refund_case_refund_evidence_unallocated' });
        expect((await one(`SELECT status FROM refund_case WHERE id = $1`, [rb.caseId])).status).toBe('open');
        // a refused case of ANOTHER payment is still cancellable (the guard is per refund case)
        const d = await directPurchase();
        const rd = await refusedRelay(d.paymentId);
        expect((await cancel(rd.caseId)).status).toBe(200);
      });

      it('I-6 (T6): a cancellation in flight while the case is discovered (it waits on the case lock, the case and its evidence commit meanwhile) is refused; never cancelled beside recorded evidence', async () => {
        const p = await directPurchase();
        const rr = await refusedRelay(p.paymentId);
        const lateFact = randomUUID();
        // LABELLED TEST AID: a row lock on the refund case, held by the test, keeps the cancellation waiting inside its transaction
        const holder = await admin.connect();
        try {
          await holder.query('BEGIN');
          await holder.query(`SELECT 1 FROM refund_case WHERE id = $1 FOR UPDATE`, [rr.caseId]);
          const pending = cancel(rr.caseId);
          await new Promise((res) => setTimeout(res, 300));
          pay08Blocked(p.paymentId, rr.attemptId, lateFact, p.amount, 'TND', { blockedReason: 'no_authorization' });
          blockedItem(p.paymentId, lateFact, 'no_authorization', p.amount, 'TND');
          await reconciliation().drainOnce();
          expect(await caseOf('refund_fact_unallocated', lateFact)).toMatchObject({ kind: null });
          await holder.query('COMMIT');
          const out = await pending;
          expect([out.status, out.body.code]).toEqual([409, 'refund_case_refund_evidence']);
        } finally {
          holder.release();
        }
        expect((await one(`SELECT status FROM refund_case WHERE id = $1`, [rr.caseId])).status).toBe('open');
      });

      it('I-7 (U-5 test 8): a failure between the case and its evidence leaves no orphan case and no audit intent; the next pass opens both', async () => {
        const p = await directPurchase();
        const r = await relayed(p.paymentId);
        const factId = randomUUID();
        pay08Blocked(p.paymentId, r.attemptId, factId, p.amount, 'EUR');
        blockedItem(p.paymentId, factId, 'currency_mismatch', p.amount, 'EUR');
        await admin.query(`CREATE FUNCTION pg_temp_do73_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '40001'; END $$;
          CREATE TRIGGER zz_do73_injected BEFORE INSERT ON reconciliation_unallocated_evidence FOR EACH ROW EXECUTE FUNCTION pg_temp_do73_fail();`);
        try {
          await reconciliation().drainOnce();
          expect(await caseOf('refund_fact_unallocated', factId)).toBeUndefined();
          expect(await count(`SELECT count(*) AS n FROM outbox WHERE name = 'audit.reconciliation_case.opened' AND payload->'changes'->>'evidence_id' = $1`, [factId])).toBe(0);
        } finally {
          await admin.query(`DROP TRIGGER zz_do73_injected ON reconciliation_unallocated_evidence; DROP FUNCTION pg_temp_do73_fail();`);
        }
        await reconciliation().drainOnce();
        const c = (await caseOf('refund_fact_unallocated', factId))!;
        expect(await evidenceOf(c.id)).toMatchObject({ refundFactId: factId });
        expect(await openedAudits(c.id)).toBe(1);
      });

      it('I-8 (T16, U-1; U-5 tests 5 and 7): a contested block opens no unallocated case; a currency_mismatch block that is ALSO contested opens both cases, and the acknowledgement rules combine', async () => {
        const p = await directPurchase();
        const r = await relayed(p.paymentId);
        const contested = randomUUID();
        pay08Blocked(p.paymentId, r.attemptId, contested, p.amount, 'TND', { blockedReason: 'contested' });
        blockedItem(p.paymentId, contested, 'contested', p.amount, 'TND');
        await reconciliation().drainOnce();
        expect(await caseOf('refund_fact_unallocated', contested)).toBeUndefined();
        const q = await directPurchase();
        const rq = await relayed(q.paymentId);
        const both = randomUUID();
        pay08Blocked(q.paymentId, rq.attemptId, both, q.amount, 'EUR');
        blockedItem(q.paymentId, both, 'currency_mismatch', q.amount, 'EUR');
        contradiction(q.paymentId, both, rq.attemptId);
        await reconciliation().drainOnce();
        expect(await caseOf('refund_fact_unallocated', both)).toMatchObject({ detail: 'currency_mismatch', currency: 'EUR', kind: null });
        expect(await caseOf('refund_fact_contested', both)).toMatchObject({ detail: 'contested_unallocated', currency: 'EUR', kind: null });
      });

      it('I-9 (in place; historical cases beside the new case): historical cases, acknowledgements and financial records are untouched when the case opens beside them; nothing is written to any financial table', async () => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        const disc = randomUUID();
        discrepancy(p.paymentId, disc);
        await reconciliation().drainOnce();
        expect((await acknowledge((await caseOf('refund_discrepancy', disc))!.id, 'reviewed_no_financial_effect')).status).toBe(200);
        const before = await records(p);
        const tables = async () => Object.fromEntries(await Promise.all(['financial_loss', 'recovery_obligation', 'subscription_purchase_reversal', 'refund_case_completion', 'refund_case_effect',
          'reconciliation_case_resolution'].map(async (t2) => [t2, await count(`SELECT count(*) AS n FROM ${t2}`)])));
        const counts = await tables();
        const factId = randomUUID();
        pay08Blocked(p.paymentId, r.attemptId, factId, p.amount, 'EUR');
        blockedItem(p.paymentId, factId, 'currency_mismatch', p.amount, 'EUR');
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        expect(await caseOf('refund_fact_unallocated', factId)).toMatchObject({ kind: null });
        expect(await records(p)).toEqual(before);
        expect(await tables()).toEqual(counts);
      });

      it('I-10 (T20, Billing side): an allocation_blocked item on a payment Billing holds no Company sale of (unknown to Billing) opens nothing: no case, no evidence, no audit intent, no failure', async () => {
        const paymentId = randomUUID();
        const factId = randomUUID();
        const attemptId = randomUUID();
        pay08Blocked(paymentId, attemptId, factId, 4900, 'EUR');
        blockedItem(paymentId, factId, 'currency_mismatch', 4900, 'EUR');
        const before = await count(`SELECT count(*) AS n FROM outbox WHERE name = 'audit.reconciliation_case.opened'`);
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        expect(await caseOf('refund_fact_unallocated', factId)).toBeUndefined();
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "paymentId" = $1 OR "evidenceKey" = $2`, [paymentId, factId])).toBe(0);
        expect(await count(`SELECT count(*) AS n FROM reconciliation_unallocated_evidence WHERE "paymentId" = $1`, [paymentId])).toBe(0);
        expect(await count(`SELECT count(*) AS n FROM outbox WHERE name = 'audit.reconciliation_case.opened'`)).toBe(before);
      });
    });

    describe('Core V2 DO-74 (observer side): a refund attempt\'s own observation of a fact that is not its payment\'s stays Owner-visible and contested (BIL-33 Q)', () => {
      const caseOf = (type: string, evidence: string) => one(`SELECT c.*, r.kind, r.reason FROM reconciliation_case c LEFT JOIN reconciliation_case_resolution r ON r."caseId" = c.id
        WHERE c."caseType" = $1 AND c."evidenceKey" = $2`, [type, evidence]);
      const evidenceOf = (caseId: string) => one(`SELECT "paymentId", "refundAttemptId", "observationId", "captureFactId" FROM reconciliation_observation_evidence WHERE "caseId" = $1`, [caseId]);
      const now = () => new Date().toISOString();
      const push = (kind: PaymentItemKind, item: PaymentItem) => paymentItems.items.set(kind, [...(paymentItems.items.get(kind) ?? []), item]);
      /** Payment's producer item: an observation of THIS payment's attempt contradicting fact `factId` (not this payment's; Billing never stores it). */
      const observation = (paymentId: string, refundAttemptId: unknown, factId = randomUUID(), id = randomUUID()) => {
        push('fact_conflict', { kind: 'fact_conflict', id, paymentId, factId, amount: 9000, currency: 'TND', detail: { attemptId: randomUUID(), refundAttemptId, source: 'webhook' }, at: now() } as PaymentItem);
        return id;
      };
      const discrepancy = (paymentId: string, id: string) => push('refund_discrepancy',
        { kind: 'refund_discrepancy', id, paymentId, factId: null, amount: 4200, currency: 'TND', detail: {}, at: now() } as PaymentItem);
      /** PAY-08 (producer view): the attempt in discrepancy, the contradicted fact NOT stated, and `observationConflicts` as given. */
      const pay08Observed = (paymentId: string, attemptId: string, observationConflicts: PaymentRefunds['observationConflicts']) => pay08.answers.set(paymentId, {
        attempts: [{ refundAttemptId: attemptId, status: 'discrepancy', approvedBy: { userId: U.owner } }], refusals: [], authorizations: [], unallocatedFacts: [], observationConflicts });
      const own = (attemptId: string, ids: string[]) => [{ refundAttemptId: attemptId, conflictIds: ids, observations: ids.length }];
      const buy = (kind: 'assisted' | 'direct') => (kind === 'assisted' ? assistedPaid() : directPurchase());
      const openedAudits = async (caseId: string) => count(`SELECT count(*) AS n FROM outbox WHERE name = 'audit.reconciliation_case.opened' AND payload->'resource'->>'id' = $1`, [caseId]);
      /** Every financial record and every earlier case or resolution of a payment: DO-74 may only ADD its own case and evidence. */
      const records = async (p: { paymentId: string; paymentRequestId: string }) => ({
        refundCases: (await admin.query(`SELECT * FROM refund_case WHERE "paymentId" = $1 ORDER BY id`, [p.paymentId])).rows,
        relays: (await admin.query(`SELECT * FROM refund_authorization_relay WHERE "paymentId" = $1 ORDER BY id`, [p.paymentId])).rows,
        purchases: (await admin.query(`SELECT s.*, r.cause FROM subscription_purchase s LEFT JOIN subscription_purchase_reversal r ON r."purchaseId" = s.id WHERE s."paymentRequestId" = $1 ORDER BY s.id`, [p.paymentRequestId])).rows,
        losses: (await admin.query(`SELECT * FROM financial_loss WHERE "paymentId" = $1 ORDER BY id`, [p.paymentId])).rows,
        disputeLosses: (await admin.query(`SELECT * FROM payment_dispute_loss WHERE "paymentId" = $1 ORDER BY "disputeId"`, [p.paymentId])).rows,
        obligations: (await admin.query(`SELECT o.* FROM recovery_obligation o JOIN payment_dispute_loss l ON l."disputeId" = o."disputeId" WHERE l."paymentId" = $1 ORDER BY o.id`, [p.paymentId])).rows,
        earlierCases: (await admin.query(`SELECT c.*, r.kind, r.reason, r."resolvedAt", r."resolvedByUserId" FROM reconciliation_case c LEFT JOIN reconciliation_case_resolution r ON r."caseId" = c.id
          WHERE (c."paymentId" = $1 OR c."paymentRequestId" = $2) AND c."caseType" <> 'refund_observation_conflict' ORDER BY c.id`, [p.paymentId, p.paymentRequestId])).rows,
      });

      for (const kind of ['assisted', 'direct'] as const) {
        it(`D1/D2 (${kind}): reads that agree open ONE figure-free case per observing attempt, bound to Billing's own relay and capture; repeated observations and passes add nothing; the Owner sees it and can close neither it nor the attempt's discrepancy as a duplicate or as having no financial effect; nothing financial moves`, async () => {
          const p = await buy(kind);
          const r = await relayed(p.paymentId);
          discrepancy(p.paymentId, r.attemptId);
          await reconciliation().drainOnce();
          const disc = (await caseOf('refund_discrepancy', r.attemptId))!;
          const before = await records(p);
          const factId = randomUUID();
          const first = observation(p.paymentId, r.attemptId, factId);
          pay08Observed(p.paymentId, r.attemptId, own(r.attemptId, [first]));
          await reconciliation().drainOnce();
          const c = (await caseOf('refund_observation_conflict', r.attemptId))!;
          expect(c).toMatchObject({ paymentId: p.paymentId, amount: null, currency: null, detail: null, kind: null });
          const capture = (await one(`SELECT "captureFactId" FROM refund_case WHERE id = $1`, [r.caseId])).captureFactId;
          expect(c.captureFactId).toBe(capture);
          expect(await evidenceOf(c.id)).toEqual({ paymentId: p.paymentId, refundAttemptId: r.attemptId, observationId: first, captureFactId: capture });
          expect(JSON.stringify(await one(`SELECT * FROM reconciliation_case WHERE id = $1`, [c.id]))).not.toContain(factId); // nothing of the fact is held
          expect(JSON.stringify(await evidenceOf(c.id))).not.toContain(factId);
          // repeated notifications (new observation ids of the same attempt) and further passes: the same case, nothing more
          const second = observation(p.paymentId, r.attemptId, factId);
          const third = observation(p.paymentId, r.attemptId, randomUUID());
          pay08Observed(p.paymentId, r.attemptId, own(r.attemptId, [first, second, third]));
          await reconciliation().drainOnce();
          await reconciliation().drainOnce();
          expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'refund_observation_conflict' AND "paymentId" = $1`, [p.paymentId])).toBe(1);
          expect(await count(`SELECT count(*) AS n FROM reconciliation_observation_evidence WHERE "paymentId" = $1`, [p.paymentId])).toBe(1);
          expect(await openedAudits(c.id)).toBe(1);
          const listed = (await send(request(server()).get('/billing/admin/reconciliation-cases?status=open&type=refund_observation_conflict'), 'owner-tok', null)).body.items as Record<string, unknown>[];
          expect(listed.find((x) => x.id === c.id)).toMatchObject({ evidenceId: r.attemptId, amount: null, currency: null, detail: null, reviewOnly: false, status: 'open' });
          for (const reason of ['reviewed_no_financial_effect', 'provider_statement_reviewed', 'duplicate_evidence_reviewed']) {
            const a = await acknowledge(c.id, reason);
            expect([a.status, a.body.code], reason).toEqual([409, 'reconciliation_case_not_acknowledgeable']);
          }
          // the R1 defect, corrected: the observing attempt's own discrepancy cannot be closed as a duplicate, nor as having no financial effect
          for (const reason of ['duplicate_evidence_reviewed', 'reviewed_no_financial_effect']) {
            const a = await acknowledge(disc.id, reason);
            expect([a.status, a.body.code], reason).toEqual([409, 'reconciliation_case_contested']);
          }
          expect((await acknowledge(disc.id, 'provider_statement_reviewed')).status).toBe(200); // still available
          const after = await records(p);
          expect({ ...after, earlierCases: after.earlierCases.filter((x) => x.id !== disc.id) }).toEqual({ ...before, earlierCases: before.earlierCases.filter((x) => x.id !== disc.id) });
          expect(await caseOf('refund_fact_contested', factId)).toBeUndefined(); // never S0-C15B's case: the fact is not this payment's
        });
      }

      it('G2 (DO-75 V2): later observations of the same attempt become append-only follow-ups of the existing case, once each (never the opening one), concurrent passes included; case and opening evidence unchanged; the Owner sees them; foreign or opening evidence is refused', async () => {
        const p = await directPurchase();
        const r = await relayed(p.paymentId);
        const first = observation(p.paymentId, r.attemptId);
        pay08Observed(p.paymentId, r.attemptId, own(r.attemptId, [first]));
        await reconciliation().drainOnce();
        const c = (await caseOf('refund_observation_conflict', r.attemptId))!;
        const caseRow = await one(`SELECT * FROM reconciliation_case WHERE id = $1`, [c.id]);
        const opening = await evidenceOf(c.id);
        const before = await records(p);
        const second = observation(p.paymentId, r.attemptId);
        const third = observation(p.paymentId, r.attemptId, randomUUID());
        pay08Observed(p.paymentId, r.attemptId, own(r.attemptId, [first, second, third]));
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        const followUps = async () => (await admin.query(`SELECT "evidenceKind", "evidenceRef", "paymentId", "refundAttemptId", "factId", "companyId" FROM reconciliation_case_followup
          WHERE "caseId" = $1 ORDER BY "evidenceRef"`, [c.id])).rows;
        expect(await followUps()).toEqual([second, third].sort((x, y) => x.localeCompare(y)).map((ref) => ({ evidenceKind: 'refund_observation', evidenceRef: ref, paymentId: p.paymentId,
          refundAttemptId: r.attemptId, factId: null, companyId: caseRow.companyId })));
        const audits = (await admin.query(`SELECT payload FROM outbox WHERE name = 'audit.reconciliation_case.evidence_followed_up' AND payload->'resource'->>'id' = $1`, [c.id])).rows;
        expect(audits.map((a) => a.payload.changes.evidence_id).sort((x, y) => x.localeCompare(y))).toEqual([second, third].sort((x, y) => x.localeCompare(y)));
        expect(audits.every((a) => a.payload.changes.after_resolution === false && a.payload.changes.evidence_kind === 'refund_observation')).toBe(true);
        // concurrent writers of the same item: one row, one audit intent
        const fourth = randomUUID();
        const cases = t.app.get(ReconciliationCases);
        const write = () => t.app.get(DbService).tx((q) => cases.followUp(q, { caseId: c.id, evidenceKind: 'refund_observation', evidenceRef: fourth, paymentId: p.paymentId,
          refundAttemptId: r.attemptId, factId: null, at: null }));
        expect((await Promise.all([write(), write(), write()])).filter(Boolean)).toHaveLength(1);
        expect((await followUps()).filter((x) => x.evidenceRef === fourth)).toHaveLength(1);
        expect(await count(`SELECT count(*) AS n FROM outbox WHERE name = 'audit.reconciliation_case.evidence_followed_up' AND payload->'changes'->>'evidence_id' = $1`, [fourth])).toBe(1);
        // nothing else moved: the case, its opening evidence, its opened audit and every financial record
        expect(await one(`SELECT * FROM reconciliation_case WHERE id = $1`, [c.id])).toEqual(caseRow);
        expect(await evidenceOf(c.id)).toEqual(opening);
        expect(await openedAudits(c.id)).toBe(1);
        expect(await records(p)).toEqual(before);
        // the Owner's read: the follow-ups, none after a resolution
        const listed = (await send(request(server()).get(`/billing/admin/reconciliation-cases/${c.id}`), 'owner-tok', null)).body as Record<string, any>;
        expect(listed.followUps.map((x: { evidenceId: string }) => x.evidenceId).sort((x: string, y: string) => x.localeCompare(y))).toEqual([second, third, fourth].sort((x, y) => x.localeCompare(y)));
        expect(listed.evidenceAfterResolution).toBe(false);
        // the database refuses: another payment's item, another attempt, the opening item; and keeps follow-ups append-only
        const ins = (payment: string, attempt: string, ref: string) => admin.query(`INSERT INTO reconciliation_case_followup ("caseId", "evidenceKind", "evidenceRef", "paymentId", "refundAttemptId", "companyId")
          VALUES ($1, 'refund_observation', $2, $3, $4, $5)`, [c.id, ref, payment, attempt, randomUUID()]);
        await expect(ins(randomUUID(), r.attemptId, randomUUID())).rejects.toMatchObject({ constraint: 'reconciliation_case_followup_evidence' });
        await expect(ins(p.paymentId, randomUUID(), randomUUID())).rejects.toMatchObject({ constraint: 'reconciliation_case_followup_evidence' });
        await expect(ins(p.paymentId, r.attemptId, first)).rejects.toMatchObject({ constraint: 'reconciliation_case_followup_opening' });
        await expect(admin.query(`UPDATE reconciliation_case_followup SET "evidenceRef" = $2 WHERE "caseId" = $1`, [c.id, randomUUID()])).rejects.toMatchObject({ code: '23514' });
        await expect(admin.query(`DELETE FROM reconciliation_case_followup WHERE "caseId" = $1`, [c.id])).rejects.toMatchObject({ code: '23514' });
      });

      it('G2 (DO-75 post-closure, labelled fixture): evidence after a resolution is linked and marked after_resolution; the resolution and the case never change', async () => {
        const p = await directPurchase();
        const r = await relayed(p.paymentId);
        const first = observation(p.paymentId, r.attemptId);
        pay08Observed(p.paymentId, r.attemptId, own(r.attemptId, [first]));
        await reconciliation().drainOnce();
        const c = (await caseOf('refund_observation_conflict', r.attemptId))!;
        // LABELLED FIXTURE: no approved path resolves this case type today; a resolution row is placed with triggers off to exercise the read and the guards
        const cl = await admin.connect();
        try {
          await cl.query('BEGIN');
          await cl.query('SET LOCAL session_replication_role = replica');
          await cl.query(`INSERT INTO reconciliation_case_resolution ("caseId", kind, reason, "resolvedByUserId", "resolvedAt") VALUES ($1, 'acknowledged', 'provider_statement_reviewed', $2, now() - interval '1 minute')`, [c.id, U.owner]);
          await cl.query('COMMIT');
        } finally {
          cl.release();
        }
        const resolution = await one(`SELECT * FROM reconciliation_case_resolution WHERE "caseId" = $1`, [c.id]);
        const caseRow = await one(`SELECT * FROM reconciliation_case WHERE id = $1`, [c.id]);
        const late = observation(p.paymentId, r.attemptId);
        pay08Observed(p.paymentId, r.attemptId, own(r.attemptId, [first, late]));
        await reconciliation().drainOnce();
        const audit = (await admin.query(`SELECT payload FROM outbox WHERE name = 'audit.reconciliation_case.evidence_followed_up' AND payload->'resource'->>'id' = $1`, [c.id])).rows;
        expect(audit.map((a) => a.payload.changes)).toMatchObject([{ evidence_id: late, after_resolution: true }]);
        expect(await one(`SELECT * FROM reconciliation_case_resolution WHERE "caseId" = $1`, [c.id])).toEqual(resolution);
        expect(await one(`SELECT * FROM reconciliation_case WHERE id = $1`, [c.id])).toEqual(caseRow);
        const read = (await send(request(server()).get(`/billing/admin/reconciliation-cases/${c.id}`), 'owner-tok', null)).body as Record<string, any>;
        expect(read).toMatchObject({ status: 'resolved', evidenceAfterResolution: true });
        expect(read.followUps).toMatchObject([{ evidenceId: late, afterResolution: true }]);
      });

      it('D9 (B-D6): every disagreement or unavailable read opens nothing and changes nothing; the same evidence opens its case once the reads agree (retry never discards it)', async () => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        const id = observation(p.paymentId, r.attemptId);
        const before = await records(p);
        const nothing = async (why: string) => {
          await reconciliation().drainOnce();
          expect(await caseOf('refund_observation_conflict', r.attemptId), why).toBeUndefined();
          expect(await records(p), why).toEqual(before);
        };
        pay08.answers.set(p.paymentId, 'down'); await nothing('Payment unavailable');
        pay08.answers.set(p.paymentId, null); await nothing('Payment 404 for Billing\'s own payment');
        pay08Observed(p.paymentId, r.attemptId, null); await nothing('an older Payment (field absent)');
        pay08Observed(p.paymentId, r.attemptId, 'malformed'); await nothing('a malformed field');
        pay08Observed(p.paymentId, r.attemptId, []); await nothing('no observation stated');
        pay08Observed(p.paymentId, r.attemptId, own(randomUUID(), [id])); await nothing('the observation stated under ANOTHER attempt');
        pay08Observed(p.paymentId, r.attemptId, own(r.attemptId, [randomUUID()])); await nothing('the attempt stated without THIS observation');
        const odd = observation(p.paymentId, 'not-a-uuid');
        pay08Observed(p.paymentId, r.attemptId, own(r.attemptId, [odd])); await nothing('an item with an unreadable attempt');
        pay08Observed(p.paymentId, r.attemptId, own(r.attemptId, [id]));
        await reconciliation().drainOnce();
        expect(await caseOf('refund_observation_conflict', r.attemptId)).toMatchObject({ kind: null });
        expect(await records(p)).toEqual(before);
      });

      it('D5 (control): a contradiction of the payment\'s OWN fact stays S0-C15B\'s refund_fact_contested; no observation case opens', async () => {
        const p = await directPurchase();
        const r = await relayed(p.paymentId);
        const factId = randomUUID();
        observation(p.paymentId, r.attemptId, factId);
        pay08.answers.set(p.paymentId, { attempts: [{ refundAttemptId: r.attemptId, status: 'succeeded', approvedBy: { userId: U.owner } }], refusals: [], unallocatedFacts: [],
          authorizations: [{ refundAuthorizationId: randomUUID(), refundAttemptId: r.attemptId, refundCaseId: r.caseId, approvedAmount: p.amount, currency: 'TND', completedAt: now(),
            allocations: [{ factId, amount: p.amount, currency: 'TND' }] }], observationConflicts: [] });
        await reconciliation().drainOnce();
        expect(await caseOf('refund_fact_contested', factId)).toMatchObject({ detail: 'contested_after_allocation' });
        expect(await caseOf('refund_observation_conflict', r.attemptId)).toBeUndefined();
      });

      it('an attempt Billing holds no relay of (or a relay of another payment) opens nothing, and no case without its evidence ever commits', async () => {
        const p = await assistedPaid();
        const q = await assistedPaid();
        const rq = await relayed(q.paymentId);
        const stranger = randomUUID();
        const a = observation(p.paymentId, stranger);
        const b = observation(p.paymentId, rq.attemptId); // the other payment's relay, named under p
        pay08.answers.set(p.paymentId, { attempts: [], refusals: [], authorizations: [], unallocatedFacts: [],
          observationConflicts: [...own(stranger, [a]), ...own(rq.attemptId, [b])] });
        await reconciliation().drainOnce();
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "caseType" = 'refund_observation_conflict' AND ("evidenceKey" = $1 OR "evidenceKey" = $2)`, [stranger, rq.attemptId])).toBe(0);
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case c WHERE c."caseType" = 'refund_observation_conflict'
          AND NOT EXISTS (SELECT 1 FROM reconciliation_observation_evidence e WHERE e."caseId" = c.id)`)).toBe(0);
      });

      it('D8 (in-process): two reconciliation passes at once open ONE case, ONE evidence row and ONE audit intent', async () => {
        const p = await directPurchase();
        const r = await relayed(p.paymentId);
        const id = observation(p.paymentId, r.attemptId);
        pay08Observed(p.paymentId, r.attemptId, own(r.attemptId, [id]));
        await Promise.all([reconciliation().drainOnce(), reconciliation().drainOnce(), reconciliation().drainOnce()]);
        const c = (await caseOf('refund_observation_conflict', r.attemptId))!;
        expect(await count(`SELECT count(*) AS n FROM reconciliation_observation_evidence WHERE "refundAttemptId" = $1`, [r.attemptId])).toBe(1);
        expect(await openedAudits(c.id)).toBe(1);
      });

      it('D14 (in place): an acknowledgement recorded before the case opened stands; historical cases and financial records are untouched', async () => {
        const p = await assistedPaid();
        const r = await relayed(p.paymentId);
        discrepancy(p.paymentId, r.attemptId);
        await reconciliation().drainOnce();
        const disc = (await caseOf('refund_discrepancy', r.attemptId))!;
        expect((await acknowledge(disc.id, 'duplicate_evidence_reviewed')).status).toBe(200); // before DO-74 knew of the observation
        const before = await records(p);
        const id = observation(p.paymentId, r.attemptId);
        pay08Observed(p.paymentId, r.attemptId, own(r.attemptId, [id]));
        await reconciliation().drainOnce();
        expect(await caseOf('refund_observation_conflict', r.attemptId)).toMatchObject({ kind: null });
        expect(await records(p)).toEqual(before); // the earlier acknowledgement stands, unchanged
        expect((await caseOf('refund_discrepancy', r.attemptId))).toMatchObject({ kind: 'acknowledged', reason: 'duplicate_evidence_reviewed' });
      });

      it('a payment Billing holds no Company sale of opens nothing: no case, evidence or audit intent', async () => {
        const paymentId = randomUUID();
        const attemptId = randomUUID();
        const id = observation(paymentId, attemptId);
        pay08Observed(paymentId, attemptId, own(attemptId, [id]));
        await reconciliation().drainOnce();
        expect(await count(`SELECT count(*) AS n FROM reconciliation_case WHERE "paymentId" = $1`, [paymentId])).toBe(0);
        expect(await count(`SELECT count(*) AS n FROM reconciliation_observation_evidence WHERE "paymentId" = $1`, [paymentId])).toBe(0);
      });
    });
    describe('Core V2 R3: credible refund evidence after a FAILED attempt holds the loss\'s automatic effect (markers, attestations, both effect paths)', () => {
      /** Payment's PAY-08 answer for a failed attempt: its state after the failure (`absent`: an older Payment; `malformed`: an unusable field). */
      const evidenceAt = (paymentId: string, attemptId: string, state: 'unmatched_fact' | 'notification_pending' | 'none' | 'unknown' | 'absent' | 'malformed') => {
        pay08.answers.set(paymentId, { attempts: [{ refundAttemptId: attemptId, status: 'failed', approvedBy: { userId: U.owner } }], refusals: [], authorizations: [], unallocatedFacts: [],
          ...(state === 'absent' ? {} : { failedAttemptEvidence: state === 'malformed' ? 'malformed' : [{ refundAttemptId: attemptId, state }] }) } as PaymentRefunds);
      };
      const failedRelay = async (paymentId: string) => {
        const r = await relayed(paymentId);
        expect(await atPayment(paymentId, r.attemptId, 'failed')).toBe('failed');
        return r;
      };
      const markerOf = (relayId: string) => one(`SELECT "firstState", "paymentId" FROM refund_relay_failure_evidence WHERE "relayId" = $1`, [relayId]);
      const exposureCase = (disputeId: string) => one(`SELECT c.id, c.detail FROM reconciliation_case c WHERE c."caseType" = 'chargeback_refund_exposure' AND c."evidenceKey" = $1`, [disputeId]);
      const moneyOf = async (paymentId: string, disputeId: string) => ({
        losses: (await admin.query(`SELECT id, kind, amount FROM financial_loss WHERE "disputeId" = $1 OR "paymentId" = $2 ORDER BY id`, [disputeId, paymentId])).rows,
        obligations: (await admin.query(`SELECT id, status, "baseAmount" FROM recovery_obligation WHERE "disputeId" = $1 ORDER BY id`, [disputeId])).rows,
        effects: (await admin.query(`SELECT outcome FROM dispute_loss_effect WHERE "disputeId" = $1`, [disputeId])).rows,
        relays: (await admin.query(`SELECT id, "attemptStatus" FROM refund_authorization_relay WHERE "paymentId" = $1 ORDER BY id`, [paymentId])).rows,
      });
      /** The obligation insert the recovery worker makes, for a direct SQL attempt. */
      const obligationSql = async (p: { purchaseId: string }, disputeId: string) => {
        const a = await one(`SELECT s."assistanceRequestId", a."platformId", a."baseAmount", a.currency FROM subscription_purchase s JOIN assistance_request a ON a.id = s."assistanceRequestId" WHERE s.id = $1`, [p.purchaseId]);
        return { sql: `INSERT INTO recovery_obligation ("disputeId", "assistanceRequestId", "purchaseId", "organizationId", "companyId", "platformId", "baseAmount", currency) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          params: [disputeId, a.assistanceRequestId, p.purchaseId, ORG, COMPANY, a.platformId, a.baseAmount, a.currency] };
      };
      const attestSql = `INSERT INTO loss_effect_attestation ("disputeId", effect, "clearedByRead", "paymentReadStartedAt") VALUES ($1, $2, $3, now())`;
      /** A session of a non-superuser runtime role (DML only, not the owner), as billing_app. */
      const asApp = async () => {
        await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'r3_app_test') THEN CREATE ROLE r3_app_test NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE; END IF; END $$`);
        await admin.query(`GRANT USAGE ON SCHEMA public TO r3_app_test; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO r3_app_test`);
        const c = await admin.connect();
        await c.query('SET ROLE r3_app_test');
        return c;
      };
      const tx = async <T>(c: pg.PoolClient, f: () => Promise<T>) => {
        await c.query('BEGIN');
        try {
          const v = await f();
          await c.query('COMMIT');
          return v;
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        }
      };
      const waiters = () => count(`SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')`);
      const waitFor = async (cond: () => Promise<boolean>, ms: number) => {
        const end = Date.now() + ms;
        while (!(await cond())) {
          if (Date.now() > end) throw new Error('condition not reached');
          await new Promise((res) => setTimeout(res, 25));
        }
      };

      it('R3 direct: an unmatched refund under the failed attempt\'s reference holds the write-off; the marker, the waiting case and the exposure case are recorded; the reversal stands', async () => {
        const p = await directPurchase();
        const r = await failedRelay(p.paymentId);
        evidenceAt(p.paymentId, r.attemptId, 'unmatched_fact');
        const disputeId = await loseAny(p.paymentId, p.amount);
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        const m = await moneyOf(p.paymentId, disputeId);
        expect(m.losses).toEqual([]);
        expect(m.effects).toEqual([{ outcome: 'reversed_purchase' }]); // S6d's purchase effect is not R3's to hold
        expect(await waitingCase(disputeId)).toMatchObject({ detail: 'refund_evidence_after_failure', kind: null });
        expect(await markerOf(r.attemptId)).toEqual({ firstState: 'unmatched_fact', paymentId: p.paymentId });
        expect(await exposureCase(disputeId)).toBeTruthy();
        expect(await count(`SELECT count(*) AS n FROM loss_effect_attestation WHERE "disputeId" = $1`, [disputeId])).toBe(0);
      });

      it('R3 assisted: a signed notification still pending holds the obligation; the marker records it once across passes', async () => {
        const p = await assistedPaid();
        const r = await failedRelay(p.paymentId);
        evidenceAt(p.paymentId, r.attemptId, 'notification_pending');
        const disputeId = await lose(p.paymentId, p.amount);
        expect(await recovery().visit(disputeId)).toBe('waiting');
        expect(await recovery().visit(disputeId)).toBe('waiting');
        expect((await moneyOf(p.paymentId, disputeId)).obligations).toEqual([]);
        expect(await markerOf(r.attemptId)).toEqual({ firstState: 'notification_pending', paymentId: p.paymentId });
        evidenceAt(p.paymentId, r.attemptId, 'unmatched_fact'); // pending became a fact: the marker keeps its first state, nothing is added
        await recovery().visit(disputeId);
        expect(await count(`SELECT count(*) AS n FROM refund_relay_failure_evidence WHERE "relayId" = $1`, [r.attemptId])).toBe(1);
        expect((await markerOf(r.attemptId))!.firstState).toBe('notification_pending');
        evidenceAt(p.paymentId, r.attemptId, 'none'); // a later "none" never clears a marker
        expect(await recovery().visit(disputeId)).toBe('waiting');
        expect((await moneyOf(p.paymentId, disputeId)).obligations).toEqual([]);
      });

      it('fail-closed: unknown, absent (older Payment) and malformed evidence hold both effects and record no marker; `none` lets the effect proceed with its attestation', async () => {
        for (const state of ['unknown', 'absent', 'malformed'] as const) {
          const p = await assistedPaid();
          const r = await failedRelay(p.paymentId);
          evidenceAt(p.paymentId, r.attemptId, state);
          const disputeId = await lose(p.paymentId, p.amount);
          expect(await recovery().visit(disputeId), state).toBe('waiting');
          expect(await markerOf(r.attemptId), state).toBeUndefined();
          const d = await directPurchase();
          const rd = await failedRelay(d.paymentId);
          evidenceAt(d.paymentId, rd.attemptId, state);
          const dd = await loseAny(d.paymentId, d.amount);
          await reconciliation().drainOnce();
          expect((await moneyOf(d.paymentId, dd)).losses, state).toEqual([]);
          expect(await waitingCase(dd), state).toMatchObject({ detail: 'failure_evidence_unknown' });
        }
        const p = await assistedPaid();
        const r = await failedRelay(p.paymentId);
        evidenceAt(p.paymentId, r.attemptId, 'none');
        const disputeId = await lose(p.paymentId, p.amount);
        expect(await recovery().visit(disputeId)).toBe('opened');
        expect(await one(`SELECT effect, "clearRelays", "clearedByRead", xact IS NOT NULL AS x FROM loss_effect_attestation WHERE "disputeId" = $1`, [disputeId]))
          .toEqual({ effect: 'recovery_obligation', clearRelays: [r.attemptId], clearedByRead: [r.attemptId], x: true });
      });

      it('a Payment answer that OMITS a relay Billing holds as failed proves nothing about it: both effects wait (`failure_evidence_unknown`), nothing is written', async () => {
        const p = await assistedPaid();
        await failedRelay(p.paymentId);
        pay08.answers.set(p.paymentId, { attempts: [], refusals: [], authorizations: [], unallocatedFacts: [], failedAttemptEvidence: [] });
        const disputeId = await lose(p.paymentId, p.amount);
        expect(await recovery().visit(disputeId)).toBe('waiting');
        await reconciliation().drainOnce();
        expect(await waitingCase(disputeId)).toMatchObject({ detail: 'failure_evidence_unknown' });
        const d = await directPurchase();
        await failedRelay(d.paymentId);
        pay08.answers.set(d.paymentId, { attempts: [], refusals: [], authorizations: [], unallocatedFacts: [], failedAttemptEvidence: [] });
        const dd = await loseAny(d.paymentId, d.amount);
        await reconciliation().drainOnce();
        expect((await moneyOf(d.paymentId, dd)).losses).toEqual([]);
        expect(await waitingCase(dd)).toMatchObject({ detail: 'failure_evidence_unknown' });
        expect(await count(`SELECT count(*) AS n FROM loss_effect_attestation WHERE "disputeId" IN ($1, $2)`, [disputeId, dd])).toBe(0);
      });

      it('an ABSENT read is never taken as clean: the recovery decision refuses `evidence === null` for a loss that would otherwise open an obligation', async () => {
        const p = await assistedPaid();
        const disputeId = await lose(p.paymentId, p.amount);
        const f = await one(`SELECT e."purchaseId", s."assistanceRequestId", a."organizationId", a."platformId", b."companyId", a."baseAmount", a.currency, false AS refunded
          FROM payment_dispute_loss l JOIN dispute_loss_effect e ON e."disputeId" = l."disputeId" JOIN subscription_purchase s ON s.id = e."purchaseId"
          JOIN assistance_request a ON a.id = s."assistanceRequestId" LEFT JOIN billing_platform b ON b."platformId" = a."platformId" WHERE l."disputeId" = $1`, [disputeId]);
        // the real decision, reached with NO read at all (LABELLED TEST AID: the private method called directly, after the capture-loss step visit performs)
        const decide = (recovery() as unknown as { decide: (d: string, f: unknown, e: null, ctx: unknown) => Promise<string> }).decide.bind(recovery());
        const { recordCaptureLoss } = await import('../src/refunds/dispute-loss.service.js');
        await recordCaptureLoss(t.app.get(DbService), disputeId);
        expect(await decide(disputeId, f, null, { actor: { type: 'system', id: 'test' }, cause: { type: 'sweep', id: disputeId }, correlationId: 'r3-null' })).toBe('waiting');
        expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [disputeId])).toBe(0);
      });

      it('Payment unavailable holds the effect (no marker, no attestation); once Payment answers `none` the effect proceeds; a later risk is LATE evidence: the effect stands, the exposure case opens', async () => {
        const d = await directPurchase();
        const r = await failedRelay(d.paymentId);
        pay08.answers.set(d.paymentId, 'down');
        const disputeId = await loseAny(d.paymentId, d.amount);
        await reconciliation().drainOnce();
        expect((await moneyOf(d.paymentId, disputeId)).losses).toEqual([]);
        expect(await waitingCase(disputeId)).toMatchObject({ detail: 'payment_unavailable' });
        evidenceAt(d.paymentId, r.attemptId, 'none');
        await reconciliation().drainOnce();
        const before = await moneyOf(d.paymentId, disputeId);
        expect(before.losses).toHaveLength(1);
        expect(await exposureCase(disputeId)).toBeUndefined();
        // the provider's refund surfaces after the write-off committed: the relay reconciler records the marker; the exposure case opens; nothing is rewritten
        evidenceAt(d.paymentId, r.attemptId, 'unmatched_fact');
        await reconcileRelay(r.attemptId); // LABELLED TEST AID: the reconciler reads this relay now
        expect(await markerOf(r.attemptId)).toMatchObject({ firstState: 'unmatched_fact' });
        await reconciliation().drainOnce();
        expect(await exposureCase(disputeId)).toBeTruthy();
        expect(await moneyOf(d.paymentId, disputeId)).toEqual(before);
      });

      it('database, as a non-superuser runtime role: no, stale, foreign, other-effect, incomplete or reused attestations and an existing marker are refused; a valid one is accepted', async () => {
        const p = await assistedPaid();
        const r = await failedRelay(p.paymentId);
        const disputeId = await lose(p.paymentId, p.amount);
        const other = await assistedPaid();
        const otherDispute = await lose(other.paymentId, other.amount);
        const o = await obligationSql(p, disputeId);
        const app = await asApp();
        try {
          const refused = async (f: () => Promise<unknown>, constraint: string, why?: string) => {
            const e = await tx(app, async () => f()).then(() => null, (x: unknown) => x as { constraint?: string; message?: string });
            expect(e, `${constraint} ${why ?? ''}`).toMatchObject({ constraint, ...(why ? { message: expect.stringContaining(why) } : {}) });
          };
          await refused(() => app.query(o.sql, o.params), 'recovery_obligation_refund_live', 'effect_not_attested'); // no attestation
          await tx(app, () => app.query(attestSql, [disputeId, 'recovery_obligation', [r.attemptId]])); // committed in an EARLIER transaction
          await refused(() => app.query(o.sql, o.params), 'recovery_obligation_refund_live', 'effect_not_attested');
          await refused(async () => { await app.query(attestSql, [otherDispute, 'recovery_obligation', []]); await app.query(o.sql, o.params); }, 'recovery_obligation_refund_live', 'effect_not_attested');
          await refused(async () => { await app.query(attestSql, [disputeId, 'direct_chargeback_write_off', [r.attemptId]]); await app.query(o.sql, o.params); }, 'recovery_obligation_refund_live', 'effect_not_attested');
          await refused(() => app.query(attestSql, [disputeId, 'recovery_obligation', []]), 'loss_effect_attestation_relays'); // the failed relay not cleared
          await refused(() => app.query(`INSERT INTO loss_effect_attestation ("disputeId", effect, "clearedByRead", "paymentReadStartedAt") VALUES ($1, 'recovery_obligation', $2, now() - interval '200 seconds')`,
            [disputeId, [r.attemptId]]), 'loss_effect_attestation_stale');
          await refused(() => app.query(`INSERT INTO refund_relay_failure_evidence ("relayId", "paymentId", "firstState") VALUES ($1, $2, 'unmatched_fact')`, [r.attemptId, other.paymentId]),
            'refund_relay_failure_evidence_payment'); // a marker naming another payment
          // the valid decision, as the worker makes it: attestation and effect in one transaction
          await tx(app, async () => { await app.query(attestSql, [disputeId, 'recovery_obligation', [r.attemptId]]); await app.query(o.sql, o.params); });
          expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [disputeId])).toBe(1);
          // a marker on the OTHER loss's movement holds its effect even with a valid attestation
          const r2 = await failedRelay(other.paymentId);
          await tx(app, () => app.query(`INSERT INTO refund_relay_failure_evidence ("relayId", "paymentId", "firstState") VALUES ($1, $2, 'unmatched_fact')`, [r2.attemptId, other.paymentId]));
          const o2 = await obligationSql(other, otherDispute);
          await refused(async () => { await app.query(attestSql, [otherDispute, 'recovery_obligation', [r2.attemptId]]); await app.query(o2.sql, o2.params); },
            'recovery_obligation_refund_live', 'refund_evidence_after_failure');
          for (const stmt of [`UPDATE refund_relay_failure_evidence SET "firstState" = 'notification_pending' WHERE "relayId" = '${r2.attemptId}'`,
            `DELETE FROM refund_relay_failure_evidence WHERE "relayId" = '${r2.attemptId}'`, `UPDATE loss_effect_attestation SET "clearedByRead" = '{}'`, `DELETE FROM loss_effect_attestation`]) {
            const e = await tx(app, () => app.query(stmt)).then(() => null, (x: unknown) => x as { code?: string });
            expect(e?.code, stmt).toBe('23514');
          }
          const t1 = await tx(app, () => app.query('TRUNCATE refund_relay_failure_evidence')).then(() => null, (x: unknown) => x as { code?: string });
          expect(t1?.code).toBe('42501');
        } finally {
          await app.query('RESET ROLE');
          app.release();
        }
      });

      it('commit order 1: a marker committed while an effect transaction waits on the relay lock refuses the effect; commit order 2: an effect committed first stands and the later marker opens the exposure case', async () => {
        // order 1
        const p = await assistedPaid();
        const r = await failedRelay(p.paymentId);
        const disputeId = await lose(p.paymentId, p.amount);
        const o = await obligationSql(p, disputeId);
        const marker = await admin.connect();
        const effect = await admin.connect();
        try {
          await marker.query('BEGIN');
          await marker.query(`SELECT 1 FROM refund_authorization_relay WHERE id = $1 FOR UPDATE`, [r.attemptId]);
          await marker.query(`INSERT INTO refund_relay_failure_evidence ("relayId", "paymentId", "firstState") VALUES ($1, $2, 'unmatched_fact')`, [r.attemptId, p.paymentId]);
          await effect.query('BEGIN');
          await effect.query(attestSql, [disputeId, 'recovery_obligation', [r.attemptId]]);
          const pending = effect.query(o.sql, o.params).then(() => null, (e: unknown) => e as { constraint?: string; message?: string });
          await waitFor(async () => (await waiters()) >= 1, 5_000);
          await marker.query('COMMIT');
          const e = await pending;
          expect(e).toMatchObject({ constraint: 'recovery_obligation_refund_live', message: expect.stringContaining('refund_evidence_after_failure') });
          await effect.query('ROLLBACK');
        } finally {
          marker.release();
          effect.release();
        }
        expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [disputeId])).toBe(0);
        // order 2
        const q = await assistedPaid();
        const rq = await failedRelay(q.paymentId);
        const dq = await lose(q.paymentId, q.amount);
        const oq = await obligationSql(q, dq);
        const effect2 = await admin.connect();
        const marker2 = await admin.connect();
        try {
          await effect2.query('BEGIN');
          await effect2.query(attestSql, [dq, 'recovery_obligation', [rq.attemptId]]);
          await effect2.query(oq.sql, oq.params);
          await marker2.query('BEGIN');
          const locked = marker2.query(`SELECT 1 FROM refund_authorization_relay WHERE id = $1 FOR UPDATE`, [rq.attemptId]);
          await waitFor(async () => (await waiters()) >= 1, 5_000);
          await effect2.query('COMMIT');
          await locked;
          await marker2.query(`INSERT INTO refund_relay_failure_evidence ("relayId", "paymentId", "firstState") VALUES ($1, $2, 'notification_pending')`, [rq.attemptId, q.paymentId]);
          await marker2.query('COMMIT');
        } finally {
          effect2.release();
          marker2.release();
        }
        const before = await moneyOf(q.paymentId, dq);
        expect(before.obligations).toHaveLength(1);
        await reconciliation().drainOnce();
        expect(await exposureCase(dq)).toBeTruthy();
        expect(await moneyOf(q.paymentId, dq)).toEqual(before);
      });

      it('a relay status changing concurrently (failed to discrepancy) while an effect waits on its lock refuses the effect; two concurrent workers open one obligation and one attestation', async () => {
        const p = await assistedPaid();
        const r = await failedRelay(p.paymentId);
        const disputeId = await lose(p.paymentId, p.amount);
        const o = await obligationSql(p, disputeId);
        const mirror = await admin.connect();
        const effect = await admin.connect();
        try {
          await mirror.query('BEGIN');
          await mirror.query(`SELECT 1 FROM refund_authorization_relay WHERE id = $1 FOR UPDATE`, [r.attemptId]);
          await mirror.query(`UPDATE refund_authorization_relay SET "attemptStatus" = 'discrepancy' WHERE id = $1`, [r.attemptId]);
          await effect.query('BEGIN');
          await effect.query(attestSql, [disputeId, 'recovery_obligation', [r.attemptId]]);
          const pending = effect.query(o.sql, o.params).then(() => null, (e: unknown) => e as { constraint?: string });
          await waitFor(async () => (await waiters()) >= 1, 5_000);
          await mirror.query('COMMIT');
          expect(await pending).toMatchObject({ constraint: 'recovery_obligation_refund_live' });
          await effect.query('ROLLBACK');
        } finally {
          mirror.release();
          effect.release();
        }
        expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [disputeId])).toBe(0);
        // two workers on one clean loss
        const q = await assistedPaid();
        const rq = await failedRelay(q.paymentId);
        evidenceAt(q.paymentId, rq.attemptId, 'none');
        const dq = await lose(q.paymentId, q.amount);
        const both = await Promise.all([recovery().visit(dq), recovery().visit(dq)]);
        expect(both.sort()).toEqual(['already', 'opened']);
        expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [dq])).toBe(1);
        expect(await count(`SELECT count(*) AS n FROM loss_effect_attestation WHERE "disputeId" = $1`, [dq])).toBe(1);
      });

      // ── shared by the B-1a, B-1b and B-1c freshness tests
      const pidOf = async (c: pg.PoolClient) => (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      /** Until the database itself says `blocked` waits for `holder`: bounded by round trips, never by a timer. */
      const blockedBy = async (blocked: number, holder: number) => {
        for (let i = 0; i < 20_000; i++) if ((await one('SELECT $2::int = ANY (pg_blocking_pids($1::int)) AS b', [blocked, holder])).b) return;
        throw new Error(`backend ${blocked} never waited for ${holder}`);
      };
      /** LABELLED FIXTURE (superuser, triggers off): the loss was recorded one hour ago, so only the freshness rules can refuse a read. */
      const agedLoss = (disputeId: string) => backdate(disputeId, `UPDATE payment_dispute_loss SET "recordedAt" = now() - interval '1 hour' WHERE "disputeId" = $1`);
      const stale = { constraint: 'loss_effect_attestation_stale' };
      /** Payment's read stamped by an app clock `offsetMs` from the DATABASE's (only `Date`, only inside the real evidence read of the chosen losses). */
      const skewedCheck = (offsetOf: (disputeId: string) => number | null) => {
        const original = (RefundEvidenceReader.prototype as unknown as { check: (disputeId: string) => ReturnType<RefundEvidenceReader['check']> }).check;
        return vi.spyOn(RefundEvidenceReader.prototype, 'check').mockImplementation(async function (this: RefundEvidenceReader, disputeId: string) {
          const offset = offsetOf(disputeId);
          if (offset === null) return original.call(this, disputeId);
          const now = (await one('SELECT clock_timestamp() AS now')).now as Date;
          vi.useFakeTimers({ toFake: ['Date'], now: now.getTime() + offset });
          try {
            return await original.call(this, disputeId);
          } finally {
            vi.useRealTimers();
          }
        });
      };
      /** A read that STARTED `offsetMs` from its real start on the database clock (e.g. a worker that stalled after reading): only that verdict's start moves. */
      const staleRead = (offsetOf: (disputeId: string) => number | null) => {
        const original = (RefundEvidenceReader.prototype as unknown as { check: (disputeId: string) => ReturnType<RefundEvidenceReader['check']> }).check;
        return vi.spyOn(RefundEvidenceReader.prototype, 'check').mockImplementation(async function (this: RefundEvidenceReader, disputeId: string) {
          const verdict = await original.call(this, disputeId);
          const offset = offsetOf(disputeId);
          return offset === null || !verdict.clean ? verdict : { ...verdict, readStartedAt: new Date(verdict.readStartedAt.getTime() + offset) };
        });
      };

      // ── Core V2 R3-F2 B-1a (the Owner's GO of 2026-12-01; design Revision 10). CHARACTERIZATION: these tests pin what 0055 and the workers do TODAY,
      // including known limits. They are not approved behaviour and make no option safe. Barriers are database state (`pg_blocking_pids`) and times are
      // the database's, at microsecond precision (never rounded through a JavaScript Date); nothing waits for time to pass.
      describe('R3-F2 B-1a freshness characterization (PostgreSQL 16; known limits, not approved behaviour)', () => {
        const attestAt = `INSERT INTO loss_effect_attestation ("disputeId", effect, "clearedByRead", "paymentReadStartedAt") VALUES ($1, 'recovery_obligation', $2, $3::timestamptz)
          RETURNING clock_timestamp() - "paymentReadStartedAt" > interval '120 seconds' AS "olderThan120s"`;
        /** Sessions always destroyed, so a failed assertion leaves no lock, role or open transaction behind. */
        const sessions = async (fn: (effect: pg.PoolClient, fresh: pg.PoolClient, holder: pg.PoolClient) => Promise<void>) => {
          const open: pg.PoolClient[] = [];
          try {
            open.push(await asApp());
            open.push(await asApp());
            open.push(await admin.connect());
            await fn(open[0]!, open[1]!, open[2]!);
          } finally {
            for (const c of open) c.release(true);
          }
        };
        const agedAssisted = async () => {
          const p = await assistedPaid();
          const r = await failedRelay(p.paymentId);
          const disputeId = await lose(p.paymentId, p.amount);
          await agedLoss(disputeId);
          return { p, r, disputeId, o: await obligationSql(p, disputeId) };
        };
        const boundary = `SELECT (transaction_timestamp() - interval '120 seconds')::text AS at`;
        it('T1 (B-2) after a lock wait the old transaction still ACCEPTS the attestation (from BEGIN), but the effect check refuses the same read: no effect', async () => {
          const { r, disputeId, o } = await agedAssisted();
          await sessions(async (effect, fresh, holder) => {
            await holder.query('BEGIN');
            await holder.query('SELECT billing_assistance_organization_lock($1)', [ORG]);
            await effect.query('BEGIN');
            const readAt = (await effect.query(boundary)).rows[0].at as string;
            const [effectPid, holderPid] = [await pidOf(effect), await pidOf(holder)];
            // the recovery worker's own wait, after BEGIN (its failure is always handled, also when the session is destroyed after a failed assertion)
            const waiting = effect.query('SELECT billing_assistance_organization_lock($1)', [ORG]).then(() => null, (e: unknown) => e);
            await blockedBy(effectPid, holderPid);
            await expect(tx(fresh, () => fresh.query(attestAt, [disputeId, [r.attemptId], readAt]))).rejects.toMatchObject(stale);
            await holder.query('COMMIT');
            expect(await waiting).toBeNull();
            expect((await effect.query(attestAt, [disputeId, [r.attemptId], readAt])).rows).toEqual([{ olderThan120s: true }]);
            await expect(effect.query(o.sql, o.params)).rejects.toMatchObject({ ...stale, message: expect.stringContaining('no longer fresh') });
            await effect.query('ROLLBACK');
          });
          expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [disputeId])).toBe(0);
          expect(await recovery().visit(disputeId), 'a fresh read: the worker opens it once').toBe('opened');
        });

        it('T2 (B-2) the effect insert re-checks freshness after its relay lock wait: the read is refused there, as it already is elsewhere; no effect', async () => {
          const { r, disputeId, o } = await agedAssisted();
          await sessions(async (effect, _fresh, holder) => {
            await effect.query('BEGIN');
            const readAt = (await effect.query(boundary)).rows[0].at as string;
            await effect.query(attestAt, [disputeId, [r.attemptId], readAt]);
            await holder.query('BEGIN');
            await holder.query('SELECT 1 FROM refund_authorization_relay WHERE id = $1 FOR UPDATE', [r.attemptId]);
            const [effectPid, holderPid] = [await pidOf(effect), await pidOf(holder)];
            const inserting = effect.query(o.sql, o.params).then(() => null, (e: unknown) => e);
            await blockedBy(effectPid, holderPid);
            await holder.query('ROLLBACK');
            expect(await inserting).toMatchObject({ ...stale, message: expect.stringContaining('no longer fresh') });
            await effect.query('ROLLBACK');
          });
          expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [disputeId])).toBe(0);
          expect(await recovery().visit(disputeId), 'a fresh read: the worker opens it once').toBe('opened');
        });

        it('T2 clock skew (B-2): the attestation still judges a SUPPLIED stamp as before, but the worker no longer uses its own clock: skewed either way, the effect applies with a database-clock start', async () => {
          const { r, disputeId } = await agedAssisted();
          await sessions(async (_effect, fresh) => {
            /** One transaction that records a read truly started `trueAge` s before BEGIN by a clock `skew` s ahead of the database; always rolled back. */
            const attempt = async (trueAge: number, skew: number) => {
              await fresh.query('BEGIN');
              try {
                const { at } = (await fresh.query(`SELECT (transaction_timestamp() + make_interval(secs => $1::int))::text AS at`, [skew - trueAge])).rows[0] as { at: string };
                await fresh.query(attestAt, [disputeId, [r.attemptId], at]);
                return 'accepted';
              } catch (e) {
                return (e as { constraint?: string }).constraint;
              } finally {
                await fresh.query('ROLLBACK');
              }
            };
            expect(await attempt(125, 0)).toBe(stale.constraint);
            expect(await attempt(125, 10), 'a clock 10 s ahead makes a 125 s old read look 115 s old').toBe('accepted');
            expect(await attempt(10, -60), 'a lagging clock does not always fail closed').toBe('accepted');
            expect(await attempt(70, -60), 'it only makes the read look older: 130 s').toBe(stale.constraint);
            expect(await attempt(0, 3600), 'a future stamp').toBe(stale.constraint);
          });
          const second = (await agedAssisted()).disputeId;
          for (const offset of [3_600_000, -3_600_000]) {
            const loss = offset > 0 ? disputeId : second;
            const before = (await one('SELECT clock_timestamp()::text AS at')).at as string;
            const spy = skewedCheck((id) => (id === loss ? offset : null));
            try {
              expect(await recovery().visit(loss), `app clock ${offset} ms from the database`).toBe('opened');
            } finally {
              spy.mockRestore();
            }
            expect(await count(`SELECT count(*) AS n FROM loss_effect_attestation WHERE "disputeId" = $1 AND "paymentReadStartedAt" BETWEEN date_trunc('milliseconds', $2::timestamptz)
              AND clock_timestamp()`, [loss, before]), 'the read start is the database clock, whatever the app clock says').toBe(1);
          }
        });

        /** Three lost direct purchases ready for their write-off, and what the database holds for them. */
        const threeLosses = async () => {
          const ids: string[] = [];
          for (let i = 0; i < 3; i++) {
            const d = await directPurchase();
            ids.push(await loseAny(d.paymentId, d.amount));
            await agedLoss(ids[i]!);
          }
          const state = async () => Object.fromEntries((await admin.query(
            `SELECT x.id, (SELECT count(*)::int FROM financial_loss f WHERE f."disputeId" = x.id) AS losses,
                    (SELECT count(*)::int FROM loss_effect_attestation a WHERE a."disputeId" = x.id) AS attestations,
                    (SELECT count(*)::int FROM outbox o JOIN financial_loss f ON f.id::text = o.payload->'resource'->>'id' WHERE f."disputeId" = x.id
                       AND o.name = 'audit.financial_loss.recorded') AS audits
               FROM unnest($1::uuid[]) AS x(id)`, [ids])).rows.map((x: Row) => [x.id as string, [x.losses, x.attestations, x.audits] as number[]])) as Record<string, number[]>;
          return { ids, state };
        };
        const NONE = [0, 0, 0]; // no write-off, attestation or audit record
        const ONCE = [1, 1, 1]; // exactly one of each
        type Steps = Record<'recognizeChargebackLosses' | 'resolveOpen' | 'resolveChargebackReturned', (tally: never) => Promise<void>>;
        /** Skews the read only INSIDE the write-off step (`discoverWaiting` uses the same reader earlier in the pass). */
        const skewWriteOffs = (offsetOf: (disputeId: string) => number | null) => {
          const steps = ReconciliationService.prototype as unknown as Steps;
          const recognize = steps.recognizeChargebackLosses;
          let recognizing = false;
          const spies = [
            vi.spyOn(steps, 'recognizeChargebackLosses').mockImplementation(async function (this: Steps, tally: never) {
              recognizing = true;
              try {
                await recognize.call(this, tally);
              } finally {
                recognizing = false;
              }
            }),
            staleRead((id) => (recognizing ? offsetOf(id) : null)),
          ];
          return { resolveOpen: vi.spyOn(steps, 'resolveOpen'), resolveChargebackReturned: vi.spyOn(steps, 'resolveChargebackReturned'),
            restore() { for (const spy of [...spies, this.resolveOpen, this.resolveChargebackReturned]) spy.mockRestore(); } };
        };

        it('T3 B-1b (R10-8 corrected): a stale write-off waits alone, logged as an error, while the others are written and cases resolve; it is refused again while stale, then written once', async () => {
          // independent work: a waiting case whose effect now exists, so `resolveOpen` alone resolves it
          const held = await assistedPaid();
          pay08.answers.set(held.paymentId, 'down');
          const heldLoss = await lose(held.paymentId, held.amount);
          await reconciliation().drainOnce();
          expect(await waitingCase(heldLoss)).toMatchObject({ detail: 'payment_unavailable', kind: null });
          pay08.answers.delete(held.paymentId);
          expect(await recovery().visit(heldLoss)).toBe('opened');

          const { ids, state } = await threeLosses();
          const visited: string[] = [];
          let staleId: string | undefined; // the FIRST of the three the worker reads (its selection has no order), so the other two always come after it
          const errors = vi.spyOn((reconciliation() as unknown as { log: { error: (m: string) => void } }).log, 'error');
          const run = skewWriteOffs((id) => {
            if (!ids.includes(id)) return null;
            visited.push(id);
            staleId ??= id;
            return id === staleId ? -600_000 : null;
          });
          try {
            await reconciliation().drainOnce();
            expect([...visited].sort()).toEqual([...ids].sort());
            expect(visited[0]).toBe(staleId);
            const others = ids.filter((id) => id !== staleId);
            const expected = { [staleId!]: NONE, [others[0]!]: ONCE, [others[1]!]: ONCE };
            expect(await state()).toEqual(expected);
            expect(run.resolveOpen).toHaveBeenCalledTimes(1);
            expect(run.resolveChargebackReturned).toHaveBeenCalledTimes(1);
            expect(await waitingCase(heldLoss), 'independent case resolution ran').toMatchObject({ kind: 'effect_applied' });
            const reported = () => errors.mock.calls.map((c) => c[0]).filter((m) => m.includes(`dispute=${staleId} reason=attestation_stale`)).length;
            expect(reported(), 'the refusal is never silent').toBe(1);

            await reconciliation().drainOnce(); // still stale: retried, refused and reported again; nothing else changes
            expect(visited.slice(3), 'only the pending loss is read again').toEqual([staleId]);
            expect(await state()).toEqual(expected);
            expect(reported()).toBe(2);
          } finally {
            run.restore();
            errors.mockRestore();
          }
          const all = Object.fromEntries(ids.map((id) => [id, ONCE]));
          await reconciliation().drainOnce(); // a fresh read: written exactly once
          expect(await state()).toEqual(all);
          await Promise.all([reconciliation().drainOnce(), reconciliation().drainOnce()]);
          expect(await state(), 'later passes add nothing').toEqual(all);
        });

        it('T3 B-1b: ONLY the freshness refusal is isolated; an uncleared failed relay and an audit failure still end the pass, with nothing recorded for that loss', async () => {
          const d = await directPurchase();
          const r = await failedRelay(d.paymentId);
          const disputeId = await loseAny(d.paymentId, d.amount);
          const observed = () => count(`SELECT count(*) AS n FROM loss_effect_freshness_refusal WHERE "disputeId" = $1`, [disputeId]); // B-1c
          const recorded = () => count(`SELECT (SELECT count(*) FROM financial_loss WHERE "disputeId" = $1) + (SELECT count(*) FROM loss_effect_attestation WHERE "disputeId" = $1) AS n`, [disputeId]);
          // LABELLED TEST AID: a faulty reader that forgets the failed relay; the database's OTHER attestation refusal
          const original = (RefundEvidenceReader.prototype as unknown as { check: (id: string) => ReturnType<RefundEvidenceReader['check']> }).check;
          const faulty = vi.spyOn(RefundEvidenceReader.prototype, 'check').mockImplementation(async function (this: RefundEvidenceReader, id: string) {
            const verdict = await original.call(this, id);
            return id === disputeId && verdict.clean ? { ...verdict, clearedByRead: verdict.clearedByRead.filter((x) => x !== r.attemptId) } : verdict;
          });
          try {
            await expect(reconciliation().drainOnce()).rejects.toMatchObject({ constraint: 'loss_effect_attestation_relays' });
          } finally {
            faulty.mockRestore();
          }
          expect(await recorded()).toBe(0);
          // an audit failure AFTER the write-off insert: the whole transaction rolls back and the failure is not hidden
          const audit = (reconciliation() as unknown as { audit: { record: (...a: unknown[]) => Promise<unknown> } }).audit;
          const record = audit.record.bind(audit);
          const failing = vi.spyOn(audit, 'record').mockImplementation(async (...a: unknown[]) => {
            if (a[1] === 'financial_loss.recorded') throw new Error('injected audit failure');
            return record(...a);
          });
          try {
            await expect(reconciliation().drainOnce()).rejects.toThrow('injected audit failure');
          } finally {
            failing.mockRestore();
          }
          expect(await recorded()).toBe(0);
          await reconciliation().drainOnce();
          expect(await recorded(), 'one write-off and its attestation').toBe(2);
          expect(await observed(), 'B-1c: only a freshness refusal is ever recorded').toBe(0);
        });

        it('T4 PostgreSQL 16: a deferred check normally runs at COMMIT, but SET CONSTRAINTS IMMEDIATE runs it early and COMMIT does not run it again (scratch schema only)', async () => {
          const schema = `b1a_${randomBytes(4).toString('hex')}`;
          const c = await admin.connect();
          try {
            await c.query(`CREATE SCHEMA ${schema}`);
            await c.query(`CREATE TABLE ${schema}.log (n bigserial PRIMARY KEY, step text NOT NULL); CREATE TABLE ${schema}.effect (id int PRIMARY KEY);
              CREATE FUNCTION ${schema}.checked() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ${schema}.log (step) VALUES ('check'); RETURN NULL; END $$;
              CREATE CONSTRAINT TRIGGER effect_check AFTER INSERT ON ${schema}.effect DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${schema}.checked()`);
            const run = async (id: number, early: boolean) => {
              await c.query(`TRUNCATE ${schema}.log`);
              await c.query('BEGIN');
              await c.query(`INSERT INTO ${schema}.effect VALUES ($1)`, [id]);
              if (early) await c.query(`SET CONSTRAINTS ${schema}.effect_check IMMEDIATE`);
              await c.query(`INSERT INTO ${schema}.log (step) VALUES ('later work')`);
              await c.query('COMMIT');
              return (await c.query(`SELECT step FROM ${schema}.log ORDER BY n`)).rows.map((x: Row) => x.step as string);
            };
            expect(Math.floor(Number((await c.query('SHOW server_version_num')).rows[0].server_version_num) / 10_000)).toBe(16);
            expect(await run(1, false)).toEqual(['later work', 'check']);
            expect(await run(2, true)).toEqual(['check', 'later work']);
          } finally {
            await c.query('ROLLBACK');
            await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
            c.release();
          }
        });
      });

      // Core V2 R3-F1 (tenant isolation, Billing's OWN layer): the R3-F1 field travels only on cases Billing's Company filter returns. LABELLED TEST-ONLY
      // MECHANISM: the fake Auth's Platform-ownership map is pointed at the foreign Owner's Company for this test (restored in `finally`), so the upstream
      // live Platform check ALLOWS the foreign Owner; only Billing's `companyId` filter (list) and ownership check (read) stand. Nothing in production changes.
      it('R3-F1 tenant isolation: with the upstream Platform check allowing a foreign Owner, Billing\'s own Company filter still hides the loss cases and their field', async () => {
        const p = await directPurchase();
        const r = await failedRelay(p.paymentId);
        evidenceAt(p.paymentId, r.attemptId, 'unmatched_fact');
        const disputeId = await loseAny(p.paymentId, p.amount);
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        const loss = (await admin.query(`SELECT id, "caseType", "platformId", "companyId" FROM reconciliation_case WHERE "evidenceKey" = $1
          AND "caseType" IN ('chargeback_effect_waiting', 'chargeback_refund_exposure') ORDER BY "caseType"`, [disputeId])).rows as { id: string; caseType: string; platformId: string; companyId: string }[];
        expect(loss.map((c) => c.caseType)).toEqual(['chargeback_effect_waiting', 'chargeback_refund_exposure']);
        for (const c of loss) expect(c).toMatchObject({ platformId: PLATFORM, companyId: COMPANY });
        const read = (id: string, bearer: string) => send(request(server()).get(`/billing/admin/reconciliation-cases/${id}`), bearer, null);
        const list = async (bearer: string) => ((await send(request(server()).get('/billing/admin/reconciliation-cases?limit=200'), bearer, null).expect(200)).body.items as { id: string }[]).map((i) => i.id);
        for (const c of loss) expect((await read(c.id, 'owner-tok').expect(200)).body.unreconciledFailedAttemptEvidence).toBe(true); // the Owner's own view
        const platformAccess = async (bearer: string) => (await fetch(`${auth.url}/auth/platform-access/${PLATFORM}`, { headers: { authorization: `Bearer ${bearer}` } })).status;
        expect(await platformAccess('foreign-owner-tok')).toBe(404); // both layers normally refuse the foreign Owner
        auth.platforms.set(PLATFORM, OTHER_COMPANY);
        try {
          expect(await platformAccess('foreign-owner-tok'), 'the test-only mechanism is effective: upstream now ALLOWS the foreign Owner').toBe(200);
          for (const c of loss) expect((await read(c.id, 'foreign-owner-tok')).status, `${c.caseType}: Billing's ownership check alone refuses`).toBe(404);
          const foreign = await list('foreign-owner-tok');
          for (const c of loss) expect(foreign, `${c.caseType}: Billing's Company filter alone excludes it`).not.toContain(c.id);
        } finally {
          auth.platforms.set(PLATFORM, COMPANY);
        }
        expect(await platformAccess('foreign-owner-tok')).toBe(404);
        for (const c of loss) expect((await read(c.id, 'owner-tok').expect(200)).body.unreconciledFailedAttemptEvidence).toBe(true);
      });

      // ─── Core V2 R3-F2: the Owner-only finality DISPLAY (single-case read of the three loss case types; display only) ───
      const finalityOf = (paymentId: string, entries: { refundAttemptId: string; finality: unknown; finalityBasis: unknown; state?: unknown; certificate?: unknown }[] | 'malformed' | 'absent' | 'down' | 'not_found') => {
        if (entries === 'down') return finalityReads.answers.set(paymentId, 'down');
        if (entries === 'absent') return finalityReads.answers.set(paymentId, parseFailedAttemptFinality(undefined));
        if (entries === 'not_found') return finalityReads.answers.set(paymentId, { kind: 'payment_not_found' });
        // through the client's real parser, from the JSON a Payment would send
        return finalityReads.answers.set(paymentId, parseFailedAttemptFinality(entries === 'malformed' ? { not: 'an array' } : entries.map((e) => ({ state: 'none', ...e }))));
      };
      const lossCases = async (disputeId: string) => (await admin.query(`SELECT id, "caseType" FROM reconciliation_case WHERE "evidenceKey" = $1
        AND "caseType" IN ('chargeback_effect_waiting', 'chargeback_refund_exposure') ORDER BY "caseType"`, [disputeId])).rows as { id: string; caseType: string }[];
      const readCase = (id: string, bearer = 'owner-tok') => send(request(server()).get(`/billing/admin/reconciliation-cases/${id}`), bearer, null);
      const readFinality = (id: string, bearer = 'owner-tok') => send(request(server()).get(`/billing/admin/reconciliation-cases/${id}/payment-finality`), bearer, null);

      it('R3-F2 display: the Owner\'s payment-finality read states Payment\'s CURRENT finality per failed relay, from a fresh read each time; unknown when absent, malformed, down or missing; the case read is unchanged', async () => {
        const p = await directPurchase();
        const r = await failedRelay(p.paymentId);
        evidenceAt(p.paymentId, r.attemptId, 'unmatched_fact');
        const disputeId = await loseAny(p.paymentId, p.amount);
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        const loss = await lossCases(disputeId);
        expect(loss.map((c) => c.caseType)).toEqual(['chargeback_effect_waiting', 'chargeback_refund_exposure']);
        const observe = async (id: string) => {
          const before = Date.now();
          const o = (await readFinality(id).expect(200)).body;
          expect(o).toMatchObject({ caseId: id });
          expect(new Date(o.observedAt).getTime()).toBeGreaterThanOrEqual(before - 1_000); // Billing's clock, as this read started
          return o;
        };
        const shape = (status: string, attempts: unknown[]) => ({ kind: 'current_observation', terminalFinancialFact: false, source: 'payment_pay08', status, attempts });
        for (const c of loss) {
          // an older Payment (no list): unknown, never certified
          finalityOf(p.paymentId, 'absent');
          expect(await observe(c.id)).toMatchObject(shape('finality_absent', [{ refundAttemptId: r.attemptId, finality: 'unknown', finalityBasis: null }]));
          // certified now
          finalityOf(p.paymentId, [{ refundAttemptId: r.attemptId, finality: 'certified_final', finalityBasis: 'certified' }]);
          expect(await observe(c.id)).toMatchObject(shape('answered', [{ refundAttemptId: r.attemptId, finality: 'certified_final', finalityBasis: 'certified' }]));
          // revoked meanwhile: the next read says so (nothing was cached)
          finalityOf(p.paymentId, [{ refundAttemptId: r.attemptId, finality: 'not_final', finalityBasis: 'certificate_not_in_force' }]);
          expect(await observe(c.id)).toMatchObject(shape('answered', [{ refundAttemptId: r.attemptId, finality: 'not_final', finalityBasis: 'certificate_not_in_force' }]));
          // inconsistent statements are never shown as certified
          for (const bad of [{ finality: 'certified_final', finalityBasis: 'no_finality_record' }, { finality: 'not_final', finalityBasis: 'certified' },
            { finality: 'certified_final', finalityBasis: undefined }, { finality: 'final', finalityBasis: 'certified' }, { finality: undefined, finalityBasis: undefined },
            { finality: 'certified_final', finalityBasis: 'certified', state: 'unmatched_fact' }, { finality: 'certified_final', finalityBasis: 'certified', state: 'notification_pending' }]) {
            finalityOf(p.paymentId, [{ refundAttemptId: r.attemptId, ...bad }]);
            expect(await observe(c.id), JSON.stringify(bad)).toMatchObject(shape('answered', [{ refundAttemptId: r.attemptId, finality: 'unknown', finalityBasis: null }]));
          }
          // Payment's list omits this relay (another attempt only): unknown
          finalityOf(p.paymentId, [{ refundAttemptId: randomUUID(), finality: 'certified_final', finalityBasis: 'certified' }]);
          expect(await observe(c.id)).toMatchObject(shape('answered', [{ refundAttemptId: r.attemptId, finality: 'unknown', finalityBasis: null }]));
          for (const [answer, status] of [['malformed', 'malformed'], ['down', 'unavailable'], ['not_found', 'payment_not_found']] as const) {
            finalityOf(p.paymentId, answer);
            expect(await observe(c.id)).toMatchObject(shape(status, [{ refundAttemptId: r.attemptId, finality: 'unknown', finalityBasis: null }]));
          }
        }
        // the case read and the list are unchanged (no new field) and make no Payment finality read
        const calls = finalityReads.calls.length;
        for (const c of loss) {
          // the list item at exactly this case's position (ordered by id; the cursor is the case's own predecessor of its type, so the
          // SQL page's first row is this case whatever else, hidden or not, the shared Company holds)
          const prev = (await admin.query(`SELECT p.id FROM reconciliation_case p JOIN reconciliation_case c ON c.id = $1
            WHERE p."companyId" = c."companyId" AND p."caseType" = c."caseType" AND p.id < c.id ORDER BY p.id DESC LIMIT 1`, [c.id])).rows[0] as { id: string } | undefined;
          const items = (await send(request(server()).get(`/billing/admin/reconciliation-cases?type=${c.caseType}&limit=1${prev ? `&after=${prev.id}` : ''}`),
            'owner-tok', null).expect(200)).body.items as Record<string, unknown>[];
          const body = (await readCase(c.id).expect(200)).body as Record<string, unknown>;
          expect(items).toEqual([body]);
          for (const k of ['attempts', 'finality', 'finalityBasis', 'observedAt', 'terminalFinancialFact', 'paymentFinalityObservation']) expect(body).not.toHaveProperty(k);
        }
        expect(finalityReads.calls.length).toBe(calls);
        // another case type (a partial chargeback, review only): not_found (one answer), and Payment is asked nothing
        const pp = await directPurchase();
        const partialDispute = randomUUID();
        const evId = randomUUID();
        await t.bus.deliver({ id: evId, name: 'payment.dispute.lost', payload: {
          disputeId: partialDispute, paymentId: pp.paymentId, paymentRequestId: randomUUID(), producer: 'billing-service', organizationId: null, purpose: 'direct_purchase', amount: pp.amount,
          currency: 'TND', lostAt: new Date().toISOString(), chargeback: { factId: randomUUID(), amount: pp.amount - 100, currency: 'TND' }, liveMode: false,
        }, headers: { eventId: evId, occurredAt: new Date().toISOString(), source: 'payment-service', version: 1 } } as never);
        await losses().drainOnce();
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        const other = await one(`SELECT id FROM reconciliation_case WHERE "caseType" = 'partial_chargeback' AND "evidenceKey" = $1 AND "companyId" = $2`, [partialDispute, COMPANY]);
        expect(other, 'a partial_chargeback case of this Company').toBeTruthy();
        expect((await readCase(other.id).expect(200)).body.caseType).toBe('partial_chargeback');
        expect((await readFinality(other.id)).status).toBe(404);
        expect((await readFinality(randomUUID())).status).toBe(404);
        expect(finalityReads.calls.length).toBe(calls);
        finalityReads.answers.delete(p.paymentId);
      });

      it('R3-F2 display isolation: a foreign Owner is refused before any Payment read; the display answers only for the Owner\'s own Company\'s case', async () => {
        const p = await directPurchase();
        const r = await failedRelay(p.paymentId);
        evidenceAt(p.paymentId, r.attemptId, 'unmatched_fact');
        const disputeId = await loseAny(p.paymentId, p.amount);
        await reconciliation().drainOnce();
        finalityOf(p.paymentId, [{ refundAttemptId: r.attemptId, finality: 'certified_final', finalityBasis: 'certified' }]);
        const [c] = await lossCases(disputeId);
        const calls = finalityReads.calls.length;
        auth.platforms.set(PLATFORM, OTHER_COMPANY); // LABELLED TEST-ONLY MECHANISM (as R3-F1): upstream allows the foreign Owner; only Billing's check stands
        try {
          const foreign = await readFinality(c!.id, 'foreign-owner-tok');
          expect(foreign.status).toBe(404);
          expect(JSON.stringify(foreign.body)).not.toContain('finality');
        } finally {
          auth.platforms.set(PLATFORM, COMPANY);
        }
        expect(finalityReads.calls.length, 'no Payment finality read for a refused read').toBe(calls);
        expect((await readFinality(c!.id).expect(200)).body.attempts).toEqual([{ refundAttemptId: r.attemptId, finality: 'certified_final', finalityBasis: 'certified' }]);
        expect(finalityReads.calls).toEqual([...finalityReads.calls.slice(0, calls), p.paymentId]); // asked about the case's own payment only
        finalityReads.answers.delete(p.paymentId);
      });

      it('R3-F2 negative controls: no decision reads finality: certified_final never releases a held effect, not_final never holds a clean one (Option A unchanged)', async () => {
        const calls = finalityReads.calls.length;
        // held: credible evidence after the failure, while Payment states certified_final
        const p = await directPurchase();
        const r = await failedRelay(p.paymentId);
        evidenceAt(p.paymentId, r.attemptId, 'unmatched_fact');
        finalityOf(p.paymentId, [{ refundAttemptId: r.attemptId, finality: 'certified_final', finalityBasis: 'certified' }]);
        const held = await loseAny(p.paymentId, p.amount);
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        expect((await moneyOf(p.paymentId, held)).losses).toEqual([]);
        expect(await waitingCase(held)).toMatchObject({ detail: 'refund_evidence_after_failure', kind: null });
        // clean: `none` after the failure while Payment states not_final: the write-off proceeds exactly as today (Option A, proceed-and-detect)
        const q = await directPurchase();
        const rq = await failedRelay(q.paymentId);
        evidenceAt(q.paymentId, rq.attemptId, 'none');
        finalityOf(q.paymentId, [{ refundAttemptId: rq.attemptId, finality: 'not_final', finalityBasis: 'no_finality_record' }]);
        const clean = await loseAny(q.paymentId, q.amount);
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        expect((await moneyOf(q.paymentId, clean)).losses.map((l: { kind: string }) => l.kind)).toEqual(['direct_chargeback_write_off']);
        // assisted: the obligation opens on a clean read whatever finality Payment states
        const a = await assistedPaid();
        const ra = await failedRelay(a.paymentId);
        evidenceAt(a.paymentId, ra.attemptId, 'none');
        finalityOf(a.paymentId, [{ refundAttemptId: ra.attemptId, finality: 'not_final', finalityBasis: 'certificate_not_in_force' }]);
        const da = await lose(a.paymentId, a.amount);
        expect(await recovery().visit(da)).toBe('opened');
        expect(finalityReads.calls.length, 'the workers, the evidence reader and recovery never read finality').toBe(calls);
        for (const id of [p.paymentId, q.paymentId, a.paymentId]) finalityReads.answers.delete(id);
      });

      // ─── Core V2 R3-F2 B-0: the Owner-only Option B IMPACT REPORT (report only; Option A stays in force) ───
      const CERT = { id: 'simulation-refund-failure-finality', version: 1, expiresAt: null, status: 'in_force' };
      /** LABELLED TEST AID: the report's per-Owner rate-limit counter is cleared (the limit itself is tested in B0-4). */
      const unthrottle = () => admin.query(`DELETE FROM kit_rate_limit WHERE bucket = 'billing-option-b-impact'`);
      const impact = async (query: string, bearer = 'owner-tok', status = 200) => {
        await unthrottle();
        return (await send(request(server()).get(`/billing/admin/option-b-impact?${query}`), bearer, null).expect(status)).body;
      };
      const itemOf = async (paymentId: string, disputeId: string) => {
        const body = await impact(`paymentId=${paymentId}&limit=25`);
        return body.items.find((i: { disputeId: string }) => i.disputeId === disputeId);
      };
      /** Every Billing row a financial decision writes or reads, for a before/after comparison (the report may write none of them). */
      const ledger = async () => {
        const n = async (table: string) => Number((await one(`SELECT count(*) AS n FROM ${table}`)).n);
        return { losses: await n('financial_loss'), obligations: await n('recovery_obligation'), attestations: await n('loss_effect_attestation'),
          markers: await n('refund_relay_failure_evidence'), cases: await n('reconciliation_case'), resolutions: await n('reconciliation_case_resolution'),
          reviews: await n('recovery_review'), effects: await n('dispute_loss_effect'), relays: await n('refund_authorization_relay'), stalled: await n('stalled_work_review') };
      };

      it('R3-F2 B-0 (1) direct write-off, applied (retrospective): would_wait / could_proceed / unknown from Payment\'s CURRENT statement and its certificate; nothing changes', async () => {
        const p = await directPurchase();
        const r = await failedRelay(p.paymentId);
        evidenceAt(p.paymentId, r.attemptId, 'none');
        const disputeId = await loseAny(p.paymentId, p.amount);
        await reconciliation().drainOnce();
        expect((await moneyOf(p.paymentId, disputeId)).losses.map((l: { kind: string }) => l.kind)).toEqual(['direct_chargeback_write_off']); // Option A applied it
        const before = await ledger();
        const money = await moneyOf(p.paymentId, disputeId);
        const at = (e: Record<string, unknown>) => finalityOf(p.paymentId, [{ refundAttemptId: r.attemptId, ...e } as never]);
        const expectB = async (result: string, reason: string, attempt: Record<string, unknown> = {}) => {
          const i = await itemOf(p.paymentId, disputeId);
          expect(i).toMatchObject({ paymentId: p.paymentId, amount: p.amount, currency: 'TND', effect: { category: 'direct_chargeback_write_off', state: 'applied' },
            assessmentKind: 'retrospective', automaticAction: 'none', optionB: { result, reason } });
          expect(i.refundAttempts).toHaveLength(1);
          expect(i.refundAttempts[0]).toMatchObject({ refundAttemptId: r.attemptId, ...attempt });
          return i;
        };
        // historical / uncertified / recovery-applied failure: Payment holds no finality record -> would wait (no certificate is invented)
        at({ finality: 'not_final', finalityBasis: 'no_finality_record', certificate: null });
        await expectB('would_wait', 'failure_not_final', { finality: 'not_final', finalityBasis: 'no_finality_record', certificateStated: true, certificate: null, assessment: 'not_final' });
        // certified, in force, unexpired -> could proceed (a hypothesis only: the applied effect stays exactly as it is)
        at({ finality: 'certified_final', finalityBasis: 'certified', certificate: CERT });
        await expectB('could_proceed', 'every_failure_certified_final', { certificate: CERT, assessment: 'certified_final' });
        // revoked / expired certificates are not_final at Payment -> would wait
        for (const status of ['revoked', 'expired']) {
          at({ finality: 'not_final', finalityBasis: 'certificate_not_in_force', certificate: { ...CERT, status } });
          await expectB('would_wait', 'failure_not_final', { certificate: { ...CERT, status }, assessment: 'not_final' });
        }
        // contradictions are never favourable: unknown
        const cases: [Record<string, unknown>, string][] = [
          [{ finality: 'certified_final', finalityBasis: 'certified', certificate: { ...CERT, expiresAt: '2020-01-01T00:00:00.000Z' } }, 'certificate_conflict'], // expired at observation
          [{ finality: 'certified_final', finalityBasis: 'certified', certificate: { ...CERT, status: 'revoked' } }, 'certificate_conflict'],
          [{ finality: 'certified_final', finalityBasis: 'certified', certificate: null }, 'certificate_conflict'],
          [{ finality: 'certified_final', finalityBasis: 'certified' }, 'certificate_not_stated'], // an older Payment: no certificate field
          [{ finality: 'certified_final', finalityBasis: 'certified', certificate: { ...CERT, fingerprint: 'x' } }, 'certificate_malformed'],
          [{ finality: 'not_final', finalityBasis: 'no_finality_record', certificate: CERT }, 'certificate_conflict'],
          [{ finality: 'not_final', finalityBasis: 'certificate_not_in_force', certificate: CERT }, 'certificate_conflict'],
          [{ finality: 'not_final', finalityBasis: 'attempt_not_failed', certificate: null }, 'attempt_status_disagrees'],
          [{ finality: 'certified_final', finalityBasis: 'no_finality_record', certificate: CERT }, 'conflicting_finality'],
          [{ finality: 'certified_final', finalityBasis: 'certified', state: 'unmatched_fact', certificate: CERT }, 'conflicting_finality'],
        ];
        for (const [e, reason] of cases) {
          at(e);
          expect((await itemOf(p.paymentId, disputeId)).optionB, JSON.stringify(e)).toEqual({ result: 'unknown', reason });
        }
        // Payment's list omits the relay, is malformed or absent, the payment is unknown, or Payment is down: unknown, and the page says what failed
        finalityOf(p.paymentId, [{ refundAttemptId: randomUUID(), finality: 'certified_final', finalityBasis: 'certified', certificate: CERT } as never]);
        expect((await itemOf(p.paymentId, disputeId)).optionB).toEqual({ result: 'unknown', reason: 'payment_entry_missing' });
        for (const [answer, reason] of [['malformed', 'payment_answer_malformed'], ['absent', 'payment_finality_absent'], ['not_found', 'payment_not_found']] as const) {
          finalityOf(p.paymentId, answer);
          expect((await itemOf(p.paymentId, disputeId)).optionB).toEqual({ result: 'unknown', reason });
        }
        finalityOf(p.paymentId, 'down');
        const down = await impact(`paymentId=${p.paymentId}&limit=25`);
        expect(down.evaluation).toEqual({ losses: down.items.length, paymentReads: { attempted: 1, answered: 0, failed: 1 }, complete: false });
        expect(down.items.find((i: { disputeId: string }) => i.disputeId === disputeId).optionB).toEqual({ result: 'unknown', reason: 'payment_unavailable' });
        expect(down).toMatchObject({ kind: 'option_b_impact_report', reportOnly: true, policyInForce: 'option_a', terminalFinancialFact: false, source: 'payment_pay08' });
        // the report wrote nothing a decision reads, and the applied effect is unchanged (never reversed)
        expect(await ledger()).toEqual(before);
        expect(await moneyOf(p.paymentId, disputeId)).toEqual(money);
        finalityReads.answers.delete(p.paymentId);
      });

      it('R3-F2 B-0 (2) a held loss (not applied, prospective) and an applied assisted obligation; several failed attempts; a loss without a failed attempt asks Payment nothing', async () => {
        // held under Option A (credible evidence after the failure): not applied, prospective, its waiting case named
        const h = await directPurchase();
        const rh = await failedRelay(h.paymentId);
        evidenceAt(h.paymentId, rh.attemptId, 'unmatched_fact');
        const held = await loseAny(h.paymentId, h.amount);
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        const waiting = await waitingCase(held);
        finalityOf(h.paymentId, [{ refundAttemptId: rh.attemptId, finality: 'not_final', finalityBasis: 'evidence_unresolved', certificate: null }]);
        expect(await itemOf(h.paymentId, held)).toMatchObject({ effect: { category: 'direct_chargeback_write_off', state: 'not_applied', waitingCaseId: waiting.id },
          assessmentKind: 'prospective', optionB: { result: 'would_wait', reason: 'failure_not_final' } });
        // even a (forced) certified statement does not release it: the report is a hypothesis; the worker still holds the effect
        finalityOf(h.paymentId, [{ refundAttemptId: rh.attemptId, finality: 'certified_final', finalityBasis: 'certified', certificate: CERT }]);
        expect((await itemOf(h.paymentId, held)).optionB).toEqual({ result: 'could_proceed', reason: 'every_failure_certified_final' });
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        expect((await moneyOf(h.paymentId, held)).losses).toEqual([]);
        // assisted first full loss: the obligation applied (Option A), seen as a retrospective recovery_obligation; two failed attempts on its movement
        const a = await assistedPaid();
        const r1 = await failedRelay(a.paymentId);
        // a second attempt of the same refund case (a failed relay frees the case for a new authorization), failed too
        await send(request(server()).post(`/billing/admin/refund-cases/${r1.caseId}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') }).expect(201);
        const r2 = { caseId: r1.caseId, attemptId: (await one(`SELECT id FROM refund_authorization_relay WHERE "refundCaseId" = $1 AND id <> $2`, [r1.caseId, r1.attemptId])).id as string };
        pay08.answers.set(a.paymentId, { attempts: [r1, r2].map((x) => ({ refundAttemptId: x.attemptId, status: 'failed' as const, approvedBy: { userId: U.owner } })), refusals: [],
          authorizations: [], unallocatedFacts: [], failedAttemptEvidence: [r1, r2].map((x) => ({ refundAttemptId: x.attemptId, state: 'none' as const })) });
        await reconcileRelay(r2.attemptId);
        expect((await one(`SELECT "attemptStatus" FROM refund_authorization_relay WHERE id = $1`, [r2.attemptId])).attemptStatus).toBe('failed');
        pay08.answers.set(a.paymentId, { attempts: [r1, r2].map((x) => ({ refundAttemptId: x.attemptId, status: 'failed' as const, approvedBy: { userId: U.owner } })), refusals: [],
          authorizations: [], unallocatedFacts: [], failedAttemptEvidence: [r1, r2].map((x) => ({ refundAttemptId: x.attemptId, state: 'none' as const })) });
        const da = await lose(a.paymentId, a.amount);
        expect(await recovery().visit(da)).toBe('opened');
        const both = (e1: Record<string, unknown>, e2: Record<string, unknown> | null) => finalityOf(a.paymentId,
          [{ refundAttemptId: r1.attemptId, ...e1 }, ...(e2 ? [{ refundAttemptId: r2.attemptId, ...e2 }] : [])] as never);
        const certifiedE = { finality: 'certified_final', finalityBasis: 'certified', certificate: CERT };
        both(certifiedE, certifiedE);
        const ia = await itemOf(a.paymentId, da);
        expect(ia).toMatchObject({ effect: { category: 'recovery_obligation', state: 'applied' }, assessmentKind: 'retrospective', automaticAction: 'none',
          optionB: { result: 'could_proceed', reason: 'every_failure_certified_final' } });
        expect(ia.refundAttempts.map((x: { refundAttemptId: string }) => x.refundAttemptId).sort()).toEqual([r1.attemptId, r2.attemptId].sort());
        both(certifiedE, { finality: 'not_final', finalityBasis: 'database_not_final', certificate: CERT });
        expect((await itemOf(a.paymentId, da)).optionB).toEqual({ result: 'would_wait', reason: 'failure_not_final' });
        both(certifiedE, null); // one relay missing from Payment's answer: unknown (never could_proceed), whatever the other says
        expect((await itemOf(a.paymentId, da)).optionB).toEqual({ result: 'unknown', reason: 'payment_entry_missing' });
        // no failed refund attempt: Option B adds no condition; Payment is not asked
        const n = await directPurchase();
        const dn = await loseAny(n.paymentId, n.amount);
        await reconciliation().drainOnce();
        const calls = finalityReads.calls.length;
        const page = await impact(`paymentId=${n.paymentId}&limit=25`);
        expect(page.items.find((i: { disputeId: string }) => i.disputeId === dn)).toMatchObject({ refundAttempts: [], optionB: { result: 'could_proceed', reason: 'no_failed_refund_attempt' } });
        expect(page.evaluation.paymentReads).toEqual({ attempted: 0, answered: 0, failed: 0 });
        expect(finalityReads.calls.length).toBe(calls);
        for (const id of [h.paymentId, a.paymentId]) finalityReads.answers.delete(id);
      });

      it('R3-F2 B-0 (3) Company and Platform isolation: a foreign Owner sees nothing of this Company (no item, count or Payment read); a Platform Auth refuses is skipped before Payment', async () => {
        const p = await directPurchase();
        const r = await failedRelay(p.paymentId);
        evidenceAt(p.paymentId, r.attemptId, 'none');
        const disputeId = await loseAny(p.paymentId, p.amount);
        await reconciliation().drainOnce();
        finalityOf(p.paymentId, [{ refundAttemptId: r.attemptId, finality: 'not_final', finalityBasis: 'no_finality_record', certificate: null }]);
        expect(await itemOf(p.paymentId, disputeId)).toBeTruthy();
        const calls = finalityReads.calls.length;
        const foreign = await impact(`paymentId=${p.paymentId}&limit=25`, 'foreign-owner-tok');
        expect(foreign.items).toEqual([]);
        expect(foreign.evaluation).toEqual({ losses: 0, paymentReads: { attempted: 0, answered: 0, failed: 0 }, complete: true });
        expect(foreign.page.next).toBeNull();
        expect(finalityReads.calls.length).toBe(calls);
        // the same Company, a Platform Auth now refuses (test-only mechanism): skipped before Payment is asked; nothing about it is counted
        auth.platforms.set(PLATFORM, OTHER_COMPANY);
        try {
          const hidden = await impact(`paymentId=${p.paymentId}&limit=25`);
          expect(hidden.items.find((i: { disputeId: string }) => i.disputeId === disputeId)).toBeUndefined();
          // its id never leaves Billing, not even as a cursor (limit 1: the hidden loss would be the page's only row)
          const one1 = await impact(`paymentId=${p.paymentId}&limit=1`);
          expect(JSON.stringify(one1)).not.toContain(disputeId);
          expect(JSON.stringify(hidden)).not.toContain(disputeId);
          expect([one1.items, one1.page.next]).toEqual([[], null]);
          // more than the scan bound of hidden losses never stops the pages: the cursor stays and only a skip count advances (no id)
          const page0 = await impact(`limit=1`);
          expect(JSON.stringify(page0)).not.toContain(disputeId);
          expect(hidden.evaluation.paymentReads.attempted).toBe(0);
          expect(finalityReads.calls.length).toBe(calls);
          // upstream now ALLOWS the foreign Owner that Platform: Billing's Company filter alone excludes this Company's losses
          const alone = await impact(`paymentId=${p.paymentId}&limit=25`, 'foreign-owner-tok');
          expect(alone.items).toEqual([]);
          expect(alone.evaluation.losses).toBe(0);
          expect(finalityReads.calls.length).toBe(calls);
        } finally {
          auth.platforms.set(PLATFORM, COMPANY);
        }
        // malformed parameters: one answer, nothing read; the Company is never a parameter
        for (const qs of ['limit=0', 'limit=26', 'limit=x', 'after=not-a-uuid', 'paymentId=nope', 'skip=-1', 'skip=1.5', 'skip=x', 'skip=1000001']) {
          expect((await impact(qs, 'owner-tok', 400)).code).toBe('invalid_reconciliation_request');
        }
        expect(finalityReads.calls.length).toBe(calls);
        // no bearer, or a non-Owner: refused before anything is read
        await unthrottle();
        expect((await request(server()).get(`/billing/admin/option-b-impact?paymentId=${p.paymentId}`)).status).toBe(401);
        expect(finalityReads.calls.length).toBe(calls);
        finalityReads.answers.delete(p.paymentId);
      });

      it('R3-F2 B-0 (4) bounded: keyset pages of at most 25 losses, ascending and complete, at most one Payment read per distinct payment per page; rate-limited per Owner', async () => {
        const mine: string[] = [];
        for (let k = 0; k < 3; k++) {
          const p = await directPurchase();
          const r = await failedRelay(p.paymentId);
          evidenceAt(p.paymentId, r.attemptId, 'none');
          mine.push(await loseAny(p.paymentId, p.amount));
        }
        await reconciliation().drainOnce();
        const seen: string[] = [];
        let cursor: { after: string | null; skip: number } = { after: null, skip: 0 };
        for (let pages = 0; ; pages++) {
          expect(pages, 'the report terminates').toBeLessThan(400);
          const calls = finalityReads.calls.length;
          const page = await impact(`limit=25${cursor.after ? `&after=${cursor.after}` : ''}${cursor.skip ? `&skip=${cursor.skip}` : ''}`);
          expect(page.items.length).toBeLessThanOrEqual(25);
          const payments = new Set(page.items.filter((i: { refundAttempts: unknown[] }) => i.refundAttempts.length > 0).map((i: { paymentId: string }) => i.paymentId));
          expect(finalityReads.calls.length - calls).toBe(payments.size); // one read per distinct payment with a failed attempt, never per relay or per loss
          expect(page.evaluation.paymentReads.attempted).toBe(payments.size);
          seen.push(...page.items.map((i: { disputeId: string }) => i.disputeId));
          if (page.page.next === null) break;
          cursor = page.page.next;
        }
        expect([...seen].sort()).toEqual(seen); // keyset order
        expect(new Set(seen).size).toBe(seen.length); // no loss twice
        for (const d of mine) expect(seen).toContain(d);
        // the rate limit: 20 reports per Owner per minute, then 429; nothing is read for a refused one
        await unthrottle();
        for (let k = 0; k < 20; k++) await send(request(server()).get('/billing/admin/option-b-impact?limit=1'), 'owner-tok', null).expect(200);
        const calls = finalityReads.calls.length;
        expect((await send(request(server()).get('/billing/admin/option-b-impact?limit=25'), 'owner-tok', null)).status).toBe(429);
        expect(finalityReads.calls.length).toBe(calls);
        await unthrottle();
      });

      it('R3-F2 B-0 (5) negative controls: report only: no decision path imports it, its answers never change an effect, and a decision makes no report read', async () => {
        // source isolation: only the module (provider) and the controller (route) reference the report
        const src = fileURLToPath(new URL('../src', import.meta.url));
        const users: string[] = [];
        const walk = (dir: string) => {
          for (const f of readdirSync(dir, { withFileTypes: true })) {
            const p = join(dir, f.name);
            if (f.isDirectory()) walk(p);
            else if (p.endsWith('.ts') && !p.endsWith('.spec.ts') && !p.endsWith('option-b-impact.service.ts') && readFileSync(p, 'utf8').includes('option-b-impact')) users.push(p.slice(src.length + 1)); // runtime sources only
          }
        };
        walk(src);
        expect(users.sort()).toEqual(['reconciliation/reconciliation.controller.ts', 'reconciliation/reconciliation.module.ts']);
        const report = readFileSync(join(src, 'reconciliation', 'option-b-impact.service.ts'), 'utf8');
        expect(report).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/); // its only write is the rate-limit counter (service-kit)
        // an unapplied clean loss still applies under Option A while the report says would_wait; a held one stays held while it says could_proceed
        const q = await directPurchase();
        const rq = await failedRelay(q.paymentId);
        evidenceAt(q.paymentId, rq.attemptId, 'none');
        finalityOf(q.paymentId, [{ refundAttemptId: rq.attemptId, finality: 'not_final', finalityBasis: 'no_finality_record', certificate: null }]);
        const clean = await loseAny(q.paymentId, q.amount);
        const calls = finalityReads.calls.length;
        await reconciliation().drainOnce();
        await reconciliation().drainOnce();
        expect(finalityReads.calls.length, 'the workers never read finality or the report').toBe(calls);
        expect((await moneyOf(q.paymentId, clean)).losses.map((l: { kind: string }) => l.kind)).toEqual(['direct_chargeback_write_off']);
        expect((await itemOf(q.paymentId, clean)).optionB).toEqual({ result: 'would_wait', reason: 'failure_not_final' }); // hypothesis only: Option A applied it
        finalityReads.answers.delete(q.paymentId);
      });

      // ─── Core V2 R3-F2 B-2 (migration 0059): the 120 s rule enforced again at the money-effect check, after the payment and relay locks ───
      describe('R3-F2 B-2 freshness hardening (database-clock read start, payment lock, effect-time re-check)', () => {
        const waitersOf = (pid: number) => count('SELECT count(*) AS n FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))', [pid]);
        /** What the database holds for one loss: write-offs or obligations, attestations, their audit intents, B-1c observations. */
        const stateOf = async (disputeId: string) => (await admin.query(
          `SELECT (SELECT count(*)::int FROM financial_loss WHERE "disputeId" = $1) + (SELECT count(*)::int FROM recovery_obligation WHERE "disputeId" = $1) AS effects,
                  (SELECT count(*)::int FROM loss_effect_attestation WHERE "disputeId" = $1) AS attestations,
                  (SELECT count(*)::int FROM outbox o WHERE o.name IN ('audit.financial_loss.recorded', 'audit.recovery_obligation.opened') AND o.payload->'resource'->>'id' IN (
                     SELECT id::text FROM financial_loss WHERE "disputeId" = $1 UNION ALL SELECT id::text FROM recovery_obligation WHERE "disputeId" = $1)) AS audits,
                  (SELECT count(*)::int FROM loss_effect_freshness_refusal WHERE "disputeId" = $1) AS observations`, [disputeId])).rows[0] as Row;
        /**
         * The worker's OWN read, made old but still fresh enough: its start is moved 110 s into the past (a stalled worker), so the attestation, checked
         * against the transaction's start, accepts it unless that transaction starts more than 10 s after the read (a wide margin). The test holds the
         * payment lock until the database clock is past that start plus 120 s, so only the effect-time check can refuse it. Every wait ends on database
         * state (a lock waiter, then the database clock), never on a timer.
         */
        const delayedAtPaymentLock = async <T>(disputeId: string, paymentId: string, pass: () => Promise<T>) => {
          const starts: Date[] = [];
          const { check } = RefundEvidenceReader.prototype as unknown as { check: (id: string) => ReturnType<RefundEvidenceReader['check']> };
          const spy = vi.spyOn(RefundEvidenceReader.prototype, 'check').mockImplementation(async function (this: RefundEvidenceReader, id: string) {
            const verdict = await check.call(this, id);
            if (id !== disputeId || !verdict.clean) return verdict;
            const readStartedAt = new Date(verdict.readStartedAt.getTime() - 110_000);
            starts.push(readStartedAt);
            return { ...verdict, readStartedAt };
          });
          const holder = await admin.connect();
          try {
            await holder.query('BEGIN');
            await holder.query('SELECT billing_loss_effect_payment_lock($1)', [paymentId]);
            const holderPid = await pidOf(holder);
            let settled = false;
            const pending = pass().then((v) => ({ v }), (e: unknown) => ({ e })).finally(() => { settled = true; });
            let waiting = 0;
            for (let i = 0; i < 20_000 && waiting === 0 && !settled; i++) waiting = await waitersOf(holderPid);
            expect(waiting, 'the worker waits at the payment lock').toBe(1);
            expect(starts.length).toBeGreaterThanOrEqual(1); // the waiting-case discovery reads earlier in the same pass; the effect uses the last read
            const start = starts[starts.length - 1];
            let past = false;
            for (let i = 0; i < 2_000_000 && !past; i++) past = (await one(`SELECT clock_timestamp() > $1::timestamptz + interval '120 seconds' AS p`, [start])).p as boolean;
            expect(past, 'the database clock passed the read start + 120 s').toBe(true);
            await holder.query('ROLLBACK');
            return await pending;
          } finally {
            holder.release(true);
            spy.mockRestore();
          }
        };

        it('write-off, through the real worker: refused AT THE EFFECT CHECK after a payment-lock wait; nothing written; B-1b continues with the other losses; B-1c records it; a fresh retry writes once', async () => {
          const target = await directPurchase();
          const disputeId = await loseAny(target.paymentId, target.amount);
          // LABELLED FIXTURE: the loss was recorded an hour ago, so the moved read start still follows it and only the freshness rules can refuse it
          await backdate(disputeId, `UPDATE payment_dispute_loss SET "recordedAt" = now() - interval '1 hour' WHERE "disputeId" = $1`);
          const other = await directPurchase();
          const otherLoss = await loseAny(other.paymentId, other.amount);
          const errors = vi.spyOn((reconciliation() as unknown as { log: { error: (m: string) => void } }).log, 'error');
          // the database's own refusal message, as the worker's transaction received it (the log line carries the class and code only)
          const database = t.app.get(DbService);
          const run = database.tx.bind(database);
          const refusals: string[] = [];
          const seen = vi.spyOn(database, 'tx').mockImplementation(((f: never, i?: never) => run(f, i).catch((e: unknown) => {
            refusals.push(`${(e as { constraint?: string }).constraint}: ${(e as Error).message}`);
            throw e;
          })) as never);
          try {
            const r = await delayedAtPaymentLock(disputeId, target.paymentId, () => reconciliation().drainOnce());
            expect(r, 'B-1b: the pass is not ended by the refusal').toHaveProperty('v');
            expect(errors.mock.calls.map((c) => c[0]).filter((m) => m.includes(`dispute=${disputeId} reason=attestation_stale`))).toHaveLength(1);
            // other losses of earlier tests may be refused in the same pass for their own reasons: only this loss's refusals count
            expect(refusals.filter((m) => m.includes(disputeId)), 'refused at the EFFECT check (B-2), not at the attestation').toEqual([
              expect.stringMatching(new RegExp(`^loss_effect_attestation_stale: financial loss: the read is no longer fresh for loss ${disputeId}`))]);
          } finally {
            seen.mockRestore();
            errors.mockRestore();
          }
          expect(await stateOf(disputeId)).toEqual({ effects: 0, attestations: 0, audits: 0, observations: 1 });
          expect(await stateOf(otherLoss)).toEqual({ effects: 1, attestations: 1, audits: 1, observations: 0 });
          await reconciliation().drainOnce();
          await reconciliation().drainOnce();
          expect(await stateOf(disputeId), 'a fresh read: written exactly once; the observation stays').toEqual({ effects: 1, attestations: 1, audits: 1, observations: 1 });
        });

        it('recovery obligation, through the real worker: refused at the effect check after its Organization and payment locks; the outcome and retry are unchanged; a fresh visit opens it once', async () => {
          const a = await assistedPaid();
          const disputeId = await lose(a.paymentId, a.amount);
          await backdate(disputeId, `UPDATE payment_dispute_loss SET "recordedAt" = now() - interval '300 days' WHERE "disputeId" = $1`); // LABELLED FIXTURE: first in the batch
          const r = await delayedAtPaymentLock(disputeId, a.paymentId, () => recovery().drainOnce());
          expect(r).toMatchObject({ v: { failed: 1 } });
          expect(await stateOf(disputeId)).toEqual({ effects: 0, attestations: 0, audits: 0, observations: 1 });
          expect(await recovery().visit(disputeId)).toBe('opened');
          expect(await stateOf(disputeId)).toEqual({ effects: 1, attestations: 1, audits: 1, observations: 1 });
        });

        it('one payment lock: a second effect writer of the same payment waits at its attestation, BEFORE its checks and any unique-index wait; another payment never waits', async () => {
          const p = await assistedPaid();
          const r = await failedRelay(p.paymentId);
          const disputeId = await lose(p.paymentId, p.amount);
          const o = await obligationSql(p, disputeId);
          const q = await assistedPaid();
          const rq = await failedRelay(q.paymentId);
          const otherDispute = await lose(q.paymentId, q.amount);
          const fresh = `INSERT INTO loss_effect_attestation ("disputeId", effect, "clearedByRead", "paymentReadStartedAt") VALUES ($1, 'recovery_obligation', $2, clock_timestamp())`;
          const sessions3: pg.PoolClient[] = [];
          try {
            for (let i = 0; i < 3; i++) sessions3.push(await asApp()); // one at a time: the role's grants are written as each session starts
            const [first, second, third] = sessions3;
            await first!.query('BEGIN');
            await first!.query('SELECT billing_assistance_organization_lock($1)', [ORG]); // the recovery worker's order: Organization, then the attestation
            await first!.query(fresh, [disputeId, [r.attemptId]]);
            await second!.query('BEGIN');
            const firstPid = await pidOf(first!);
            const waiting = second!.query(fresh, [disputeId, [r.attemptId]]).then(() => null, (e: unknown) => e);
            let n = 0;
            for (let i = 0; i < 20_000 && n === 0; i++) n = await waitersOf(firstPid);
            expect(n).toBe(1);
            expect((await one(`SELECT l.locktype FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND $1::int = ANY (pg_blocking_pids(a.pid))`, [firstPid])).locktype,
              'it waits on the payment lock, not on a row or an index').toBe('advisory');
            // another payment's attestation never waits for it (its obligation insert would wait for the ORGANIZATION lock, which is not this lock)
            await third!.query('BEGIN');
            await third!.query(fresh, [otherDispute, [rq.attemptId]]);
            await third!.query('ROLLBACK');
            await first!.query(o.sql, o.params);
            await first!.query('COMMIT');
            expect(await waiting, 'its attestation then passes its own checks').toBeNull();
            // the first committed: the second's own checks pass (its read is fresh) and the existing uniqueness refuses it AT ONCE, with no index wait
            await expect(second!.query(o.sql, o.params)).rejects.toMatchObject({ code: '23505' });
            await second!.query('ROLLBACK');
          } finally {
            for (const c of sessions3) c.release(true);
          }
          expect(await count(`SELECT count(*) AS n FROM recovery_obligation WHERE "disputeId" = $1`, [disputeId])).toBe(1);
          expect(await recovery().visit(otherDispute)).toBe('opened'); // nothing left behind for later worker passes
        });

        it('competing workers on both paths at once (two write-off passes, two visits per loss, two relay passes): no deadlock, no error, each effect, attestation and audit intent exactly once', async () => {
          // the fixtures one at a time (they share one payment dispatcher and one loss worker); only the WORKERS below run concurrently
          const directLosses: string[] = [];
          for (let i = 0; i < 2; i++) {
            const d = await directPurchase();
            directLosses.push(await loseAny(d.paymentId, d.amount));
          }
          const assisted = [await assistedPaid(), await assistedPaid()];
          const assistedLosses: string[] = [];
          for (const a of assisted) assistedLosses.push(await lose(a.paymentId, a.amount));
          type Recognize = { recognizeChargebackLosses: (tally: { opened: number; losses: number }) => Promise<void> };
          const recognize = () => (reconciliation() as unknown as Recognize).recognizeChargebackLosses({ opened: 0, losses: 0 }); // LABELLED TEST AID: past the per-instance flag
          const results = await Promise.allSettled([recognize(), recognize(), ...assistedLosses.flatMap((d) => [recovery().visit(d), recovery().visit(d)]),
            relayReconciler().reconcileOnce(), relayReconciler().reconcileOnce()]);
          expect(results.filter((x) => x.status === 'rejected').map((x) => String((x as PromiseRejectedResult).reason))).toEqual([]);
          for (const d of assistedLosses) expect(await stateOf(d), d).toEqual({ effects: 1, attestations: 1, audits: 1, observations: 0 }); // the Organization lock makes the second visit 'already'
          for (const d of directLosses) {
            // the pass that lost the race may commit an UNUSED attestation (its write-off is ON CONFLICT DO NOTHING), as before B-2; never a second effect or audit
            expect(await stateOf(d), d).toMatchObject({ effects: 1, audits: 1, observations: 0 });
            expect((await stateOf(d)).attestations, d).toBeLessThanOrEqual(2);
          }
        });

        it('the read start: taken from the Billing database clock BEFORE Payment is asked and never refreshed by its answer; a missing, infinite or future start is never fresh', async () => {
          const p = await assistedPaid();
          const disputeId = await lose(p.paymentId, p.amount);
          const q = await assistedPaid();
          const rq = await failedRelay(q.paymentId);
          const other = await lose(q.paymentId, q.amount);
          const before = (await one('SELECT clock_timestamp()::text AS at')).at as string;
          let asked: string | undefined;
          const refunds = refundsAtPayment.refunds.bind(refundsAtPayment);
          const spy = vi.spyOn(refundsAtPayment, 'refunds').mockImplementation(async (paymentId) => {
            asked = (await one('SELECT clock_timestamp()::text AS at')).at as string; // Payment is asked: the read has started
            const answer = await refunds(paymentId);
            return answer;
          });
          try {
            expect(await recovery().visit(disputeId)).toBe('opened');
          } finally {
            spy.mockRestore();
          }
          expect(await count(`SELECT count(*) AS n FROM loss_effect_attestation WHERE "disputeId" = $1
            AND "paymentReadStartedAt" >= date_trunc('milliseconds', $2::timestamptz) AND "paymentReadStartedAt" <= $3::timestamptz`, [disputeId, before, asked])).toBe(1);
          const app = await asApp();
          try {
            const insert = `INSERT INTO loss_effect_attestation ("disputeId", effect, "clearedByRead", "paymentReadStartedAt") VALUES ($1, 'recovery_obligation', $2, $3::timestamptz)`;
            await expect(tx(app, () => app.query(insert, [other, [rq.attemptId], null]))).rejects.toMatchObject({ code: '23502' });
            for (const at of ['infinity', '-infinity', '2999-01-01T00:00:00Z']) {
              await expect(tx(app, () => app.query(insert, [other, [rq.attemptId], at])), at).rejects.toMatchObject({ constraint: 'loss_effect_attestation_stale' });
            }
          } finally {
            app.release(true);
          }
          expect(await count(`SELECT count(*) AS n FROM loss_effect_attestation WHERE "disputeId" = $1`, [other])).toBe(0);
          expect(await recovery().visit(other)).toBe('opened');
        });
      });

      // ─── Core V2 R3-F2 M4a (migration 0060): versioned reliance evidence of an effect's attestation (evidence only; no decision reads it) ───
      describe('R3-F2 M4a reliance evidence (what an applied effect relied on, from the same PAY-08 answer)', () => {
        const IN_FORCE = { id: 'simulation-refund-failure-finality', version: 1, expiresAt: null, status: 'in_force' as const };
        type Entry = { finality: 'certified_final' | 'not_final' | 'unknown'; finalityBasis: string | null; certificate: unknown };
        const certified: Entry = { finality: 'certified_final', finalityBasis: 'certified', certificate: IN_FORCE };
        /** Payment's PAY-08 answer: every relay failed with evidence `none`, and the finality projection (`undefined`: an older Payment states none). */
        const answer = (paymentId: string, relays: string[], finality: Record<string, Entry> | 'malformed' | 'absent' | undefined) => {
          const relianceEvidence = finality === undefined ? undefined : finality === 'malformed' ? { kind: 'malformed' as const } : finality === 'absent' ? { kind: 'finality_absent' as const }
            : { kind: 'answered' as const, entries: Object.entries(finality).map(([refundAttemptId, e]) => ({ refundAttemptId, ...e })) };
          pay08.answers.set(paymentId, { attempts: relays.map((id) => ({ refundAttemptId: id, status: 'failed' as const, approvedBy: { userId: U.owner } })), refusals: [],
            authorizations: [], unallocatedFacts: [], failedAttemptEvidence: relays.map((id) => ({ refundAttemptId: id, state: 'none' as const })),
            ...(relianceEvidence ? { relianceEvidence } : {}) } as PaymentRefunds);
        };
        const attestationsOf = async (disputeId: string) => (await admin.query(
          `SELECT a.id, a."evidenceVersion" AS version, a."clearRelays", billing_loss_effect_reliance_status(a.id) AS status FROM loss_effect_attestation a WHERE a."disputeId" = $1 ORDER BY a."recordedAt"`,
          [disputeId])).rows as Row[];
        const relianceOf = async (disputeId: string) => (await admin.query(
          `SELECT r."relayId", r.effect, r."paymentId", r."companyId", r.answer, r."evidenceState", r."statedFinality", r."finalityBasis", r."certificateStatement",
                  r."certificateId", r."certificateVersion", r."certificateExpiresAt", r."certificateStatus", r.finality, r.source,
                  r."paymentReadStartedAt" = a."paymentReadStartedAt" AS "sameRead"
             FROM loss_effect_reliance r JOIN loss_effect_attestation a ON a.id = r."attestationId" WHERE r."disputeId" = $1 ORDER BY r."relayId"`, [disputeId])).rows as Row[];
        const lossOfDispute = (disputeId: string) => one(`SELECT amount::int AS amount, kind FROM financial_loss WHERE "disputeId" = $1`, [disputeId]);
        const recordedFor = (relayId: string, paymentId: string, over: Row) => ({ relayId, paymentId, companyId: COMPANY, answer: 'stated', evidenceState: 'none', source: 'payment_pay08',
          sameRead: true, certificateExpiresAt: null, ...over });

        it('direct write-off: one recorded row per cleared relay, scope derived (payment, Company), the same read, certified only when complete; the write-off is exactly as before', async () => {
          const d = await directPurchase();
          const r = await failedRelay(d.paymentId);
          answer(d.paymentId, [r.attemptId], { [r.attemptId]: certified });
          const disputeId = await loseAny(d.paymentId, d.amount);
          await reconciliation().drainOnce();
          expect(await lossOfDispute(disputeId)).toEqual({ amount: d.amount, kind: 'direct_chargeback_write_off' });
          expect(await attestationsOf(disputeId)).toEqual([expect.objectContaining({ version: 2, clearRelays: [r.attemptId], status: 'recorded' })]);
          expect(await relianceOf(disputeId)).toEqual([recordedFor(r.attemptId, d.paymentId, { effect: 'direct_chargeback_write_off', statedFinality: 'certified_final',
            finalityBasis: 'certified', certificateStatement: 'stated', certificateId: IN_FORCE.id, certificateVersion: 1, certificateStatus: 'in_force', finality: 'certified_final' })]);
        });

        it('assisted obligation and several failed relays: one row each, each stated as Payment stated it (certified, revoked, expired); the obligation opens exactly as before', async () => {
          const a = await assistedPaid();
          const r1 = await failedRelay(a.paymentId);
          await send(request(server()).post(`/billing/admin/refund-cases/${r1.caseId}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') }).expect(201);
          const r2 = (await one(`SELECT id FROM refund_authorization_relay WHERE "refundCaseId" = $1 AND id <> $2`, [r1.caseId, r1.attemptId])).id as string;
          answer(a.paymentId, [r1.attemptId, r2], undefined);
          await reconcileRelay(r2);
          const past = '2020-01-01T00:00:00.000Z';
          answer(a.paymentId, [r1.attemptId, r2], {
            [r1.attemptId]: { finality: 'not_final', finalityBasis: 'certificate_not_in_force', certificate: { ...IN_FORCE, status: 'revoked' } },
            [r2]: { ...certified, certificate: { ...IN_FORCE, expiresAt: past } } }); // stated in force, but expired before the read began: never certified
          const disputeId = await lose(a.paymentId, a.amount);
          expect(await recovery().visit(disputeId)).toBe('opened');
          expect(await obligationOf(disputeId)).toMatchObject({ status: 'open', base: 6100 });
          expect(await attestationsOf(disputeId)).toEqual([expect.objectContaining({ version: 2, status: 'recorded' })]);
          const rows = await relianceOf(disputeId);
          expect(rows.map((x) => [x.relayId, x.effect, x.statedFinality, x.certificateStatus, x.finality])).toEqual([[r1.attemptId, 'recovery_obligation', 'not_final', 'revoked', 'not_final'],
            [r2, 'recovery_obligation', 'certified_final', 'in_force', 'unknown']].sort((x, y) => (x[0]! < y[0]! ? -1 : 1)));
          expect(rows.find((x) => x.relayId === r2)!.certificateExpiresAt.toISOString()).toBe(past);
        });

        it('unknown and inconsistent Payment evidence: absent, malformed, missing, contradictory and an unusable certificate are recorded as such, never certified; every effect still applies (Option A)', async () => {
          const cases: [string, (relay: string) => Record<string, Entry> | 'malformed' | 'absent' | undefined, Row][] = [
            ['older Payment (no projection)', () => undefined, { answer: 'absent', statedFinality: null, certificateStatement: 'absent', finality: 'unknown' }],
            ['no finality list', () => 'absent', { answer: 'absent', certificateStatement: 'absent', finality: 'unknown' }],
            ['malformed list', () => 'malformed', { answer: 'malformed', certificateStatement: 'absent', finality: 'unknown' }],
            ['relay missing from the list', () => ({ [randomUUID()]: certified }), { answer: 'missing', certificateStatement: 'absent', finality: 'unknown' }],
            ['unknown finality', (x) => ({ [x]: { finality: 'unknown', finalityBasis: null, certificate: 'not_stated' } }), { answer: 'stated', statedFinality: 'unknown', certificateStatement: 'not_stated', finality: 'unknown' }],
            ['certified without a certificate (older Payment)', (x) => ({ [x]: { ...certified, certificate: 'not_stated' } }), { statedFinality: 'certified_final', certificateStatement: 'not_stated', finality: 'unknown' }],
            ['certified with an unusable certificate', (x) => ({ [x]: { ...certified, certificate: 'malformed' } }), { statedFinality: 'certified_final', certificateStatement: 'malformed', finality: 'unknown' }],
            ['certified beside a revoked certificate', (x) => ({ [x]: { ...certified, certificate: { ...IN_FORCE, status: 'revoked' } } }), { statedFinality: 'certified_final', certificateStatus: 'revoked', finality: 'unknown' }],
            ['certified with no certificate', (x) => ({ [x]: { ...certified, certificate: null } }), { certificateStatement: 'none', finality: 'unknown' }],
          ];
          for (const [label, finality, expected] of cases) {
            const d = await directPurchase();
            const r = await failedRelay(d.paymentId);
            answer(d.paymentId, [r.attemptId], finality(r.attemptId));
            const disputeId = await loseAny(d.paymentId, d.amount);
            await reconciliation().drainOnce();
            expect(await lossOfDispute(disputeId), label).toEqual({ amount: d.amount, kind: 'direct_chargeback_write_off' });
            expect(await relianceOf(disputeId), label).toEqual([expect.objectContaining({ relayId: r.attemptId, ...expected })]);
          }
        });

        it('no failed refund relay: a version 2 attestation with no rows is `recorded` (nothing to rely on); a legacy one stays `legacy_unrecorded`', async () => {
          const d = await directPurchase();
          answer(d.paymentId, [], { });
          const disputeId = await loseAny(d.paymentId, d.amount);
          await reconciliation().drainOnce();
          expect(await lossOfDispute(disputeId)).toEqual({ amount: d.amount, kind: 'direct_chargeback_write_off' });
          expect(await attestationsOf(disputeId)).toEqual([expect.objectContaining({ version: 2, clearRelays: [], status: 'recorded' })]);
          expect(await relianceOf(disputeId)).toEqual([]);
        });

        it('older Billing writers: an attestation without the version is version 1, commits its effect with no rows and is `legacy_unrecorded`; nothing is ever fabricated for it', async () => {
          const p = await assistedPaid();
          const r = await failedRelay(p.paymentId);
          const disputeId = await lose(p.paymentId, p.amount);
          const o = await obligationSql(p, disputeId);
          const app = await asApp();
          try {
            await tx(app, async () => {
              await app.query(attestSql, [disputeId, 'recovery_obligation', [r.attemptId]]); // exactly the pre-M4a insert
              await app.query(o.sql, o.params);
            });
          } finally {
            app.release(true);
          }
          expect(await attestationsOf(disputeId)).toEqual([expect.objectContaining({ version: 1, clearRelays: [r.attemptId], status: 'legacy_unrecorded' })]);
          expect(await relianceOf(disputeId)).toEqual([]);
        });

        it('atomic: a reliance row that cannot be saved rolls back the attestation and the effect on BOTH paths; nothing partial remains; a later pass writes all of it once', async () => {
          const d = await directPurchase();
          const rd = await failedRelay(d.paymentId);
          answer(d.paymentId, [rd.attemptId], { [rd.attemptId]: certified });
          const direct = await loseAny(d.paymentId, d.amount);
          const a = await assistedPaid();
          const ra = await failedRelay(a.paymentId);
          answer(a.paymentId, [ra.attemptId], { [ra.attemptId]: certified });
          const assisted = await lose(a.paymentId, a.amount);
          const nothing = async (id: string) => count(`SELECT (SELECT count(*) FROM financial_loss WHERE "disputeId" = $1) + (SELECT count(*) FROM recovery_obligation WHERE "disputeId" = $1)
            + (SELECT count(*) FROM loss_effect_attestation WHERE "disputeId" = $1) + (SELECT count(*) FROM loss_effect_reliance WHERE "disputeId" = $1) AS n`, [id]);
          // LABELLED FIXTURE: every reliance insert fails (always dropped)
          await admin.query(`CREATE FUNCTION m4a_inject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected reliance failure'; END $$`);
          await admin.query(`CREATE TRIGGER zz_m4a_inject BEFORE INSERT ON loss_effect_reliance FOR EACH ROW EXECUTE FUNCTION m4a_inject()`);
          try {
            await expect(reconciliation().drainOnce(), 'not a freshness refusal: the pass ends, as for any other failure').rejects.toThrow('injected reliance failure');
            await expect(recovery().visit(assisted)).rejects.toThrow('injected reliance failure');
          } finally {
            await admin.query('DROP TRIGGER zz_m4a_inject ON loss_effect_reliance');
            await admin.query('DROP FUNCTION m4a_inject()');
          }
          expect([await nothing(direct), await nothing(assisted)]).toEqual([0, 0]);
          await reconciliation().drainOnce();
          expect(await recovery().visit(assisted)).toBe('opened');
          for (const id of [direct, assisted]) {
            expect(await attestationsOf(id), id).toEqual([expect.objectContaining({ version: 2, status: 'recorded' })]);
            expect(await relianceOf(id), id).toHaveLength(1);
          }
        });

        it('database, as a non-superuser role: completeness at COMMIT, scope, transaction, payment and relay bound, nothing supplied, no duplicate, append-only; the effect never survives incomplete evidence', async () => {
          const p = await assistedPaid();
          const r = await failedRelay(p.paymentId);
          const disputeId = await lose(p.paymentId, p.amount);
          const o = await obligationSql(p, disputeId);
          const other = await assistedPaid();
          const ro = await failedRelay(other.paymentId);
          // on a third payment: a failed relay the attestation clears, and a second relay of the SAME payment it does not (a new authorization: not failed)
          const q = await assistedPaid();
          const rq = await failedRelay(q.paymentId);
          const qDispute = await lose(q.paymentId, q.amount);
          await send(request(server()).post(`/billing/admin/refund-cases/${rq.caseId}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') }).expect(201);
          const live = (await one(`SELECT id FROM refund_authorization_relay WHERE "refundCaseId" = $1 AND id <> $2`, [rq.caseId, rq.attemptId])).id as string;
          const v2 = `INSERT INTO loss_effect_attestation ("disputeId", effect, "clearedByRead", "paymentReadStartedAt", "evidenceVersion") VALUES ($1, 'recovery_obligation', $2, now(), 2) RETURNING id`;
          const row = `INSERT INTO loss_effect_reliance ("attestationId", "relayId", answer, "certificateStatement") VALUES ($1, $2, 'absent', 'absent')`;
          const app = await asApp();
          try {
            const refused = async (f: () => Promise<unknown>, expected: Row) => {
              const e = await tx(app, async () => f()).then(() => null, (x: unknown) => x as Row);
              expect(e).toMatchObject(expected);
            };
            // a version 2 attestation and its effect, WITHOUT the evidence: refused at COMMIT, the obligation with it
            await refused(async () => { await app.query(v2, [disputeId, [r.attemptId]]); await app.query(o.sql, o.params); }, { constraint: 'loss_effect_reliance_incomplete' });
            expect(await obligationOf(disputeId)).toBeUndefined();
            // scope: another payment's relay, a relay of the same payment the attestation did not clear, a version 1 attestation, an EARLIER transaction's
            await refused(async () => { const { id } = (await app.query(v2, [qDispute, [rq.attemptId]])).rows[0]; await app.query(row, [id, live]); }, { constraint: 'loss_effect_reliance_scope' });
            await refused(async () => { const { id } = (await app.query(v2, [disputeId, [r.attemptId]])).rows[0]; await app.query(row, [id, ro.attemptId]); }, { constraint: 'loss_effect_reliance_scope' });
            await refused(async () => { const { id } = (await app.query(`${attestSql} RETURNING id`, [disputeId, 'recovery_obligation', [r.attemptId]])).rows[0]; await app.query(row, [id, r.attemptId]); },
              { constraint: 'loss_effect_reliance_scope' });
            const earlier = await tx(app, async () => { const { id } = (await app.query(v2, [disputeId, [r.attemptId]])).rows[0]; await app.query(row, [id, r.attemptId]); return id as string; });
            await refused(() => app.query(row, [earlier, r.attemptId]), { constraint: 'loss_effect_reliance_scope' }); // its transaction is over: refused before the key is even compared
            // nothing derived may be supplied: scope, read time, finality; and a fabricated certified_final is never accepted
            for (const [column, value] of [['"companyId"', OTHER_COMPANY], ['"paymentId"', other.paymentId], ['finality', 'certified_final'], ['"paymentReadStartedAt"', 'now()']]) {
              await refused(async () => {
                const { id } = (await app.query(v2, [disputeId, [r.attemptId]])).rows[0];
                await app.query(`INSERT INTO loss_effect_reliance ("attestationId", "relayId", answer, "certificateStatement", ${column}) VALUES ($1, $2, 'absent', 'absent', ${value === 'now()' ? 'now()' : `'${value}'`})`, [id, r.attemptId]);
              }, { constraint: 'loss_effect_reliance_supplied' });
            }
            await refused(async () => {
              const { id } = (await app.query(v2, [disputeId, [r.attemptId]])).rows[0];
              await app.query(`INSERT INTO loss_effect_reliance ("attestationId", "relayId", answer, "statedFinality", "finalityBasis", "certificateStatement") VALUES ($1, $2, 'absent', 'certified_final', 'certified', 'absent')`, [id, r.attemptId]);
            }, { constraint: 'loss_effect_reliance_shape' }); // a certified claim without an answer
            // a complete one: the effect commits with exactly one row; the same row twice is refused
            await refused(async () => { const { id } = (await app.query(v2, [disputeId, [r.attemptId]])).rows[0]; await app.query(row, [id, r.attemptId]); await app.query(row, [id, r.attemptId]); }, { code: '23505' });
            await tx(app, async () => { const { id } = (await app.query(v2, [disputeId, [r.attemptId]])).rows[0]; await app.query(row, [id, r.attemptId]); await app.query(o.sql, o.params); });
            expect(await obligationOf(disputeId)).toMatchObject({ status: 'open' });
            const rows = await relianceOf(disputeId);
            expect(rows.filter((x) => x.relayId === r.attemptId).every((x) => x.finality === 'unknown' && x.companyId === COMPANY && x.paymentId === p.paymentId)).toBe(true);
            for (const stmt of ['UPDATE loss_effect_reliance SET finality = \'certified_final\'', 'DELETE FROM loss_effect_reliance']) {
              const e = await tx(app, () => app.query(stmt)).then(() => null, (x: unknown) => x as Row);
              expect(e?.code, stmt).toBe('23514');
            }
            const t1 = await tx(app, () => app.query('TRUNCATE loss_effect_reliance')).then(() => null, (x: unknown) => x as Row);
            expect(t1?.code).toBe('42501');
          } finally {
            app.release(true);
          }
          expect(await recovery().visit(disputeId)).toBe('already');
          expect(await recovery().visit((await lose(other.paymentId, other.amount)))).toBe('opened'); // nothing left behind
        });

        it('Billing\'s mirror and Payment disagree: a relay Payment states failed but Billing holds in another terminal state is not one the database cleared; it gets no row, the effect applies as before', async () => {
          const d = await directPurchase();
          const r = await relayed(d.paymentId);
          // LABELLED FIXTURE (triggers off): Billing's mirror holds the relay as expired while Payment states it failed (a disagreement no rule resolves here)
          await backdate(r.attemptId, `UPDATE refund_authorization_relay SET "attemptStatus" = 'authorization_expired', "statusAt" = now() WHERE id = $1`);
          answer(d.paymentId, [r.attemptId], { [r.attemptId]: certified });
          const disputeId = await loseAny(d.paymentId, d.amount);
          await reconciliation().drainOnce();
          expect(await lossOfDispute(disputeId)).toEqual({ amount: d.amount, kind: 'direct_chargeback_write_off' });
          expect(await attestationsOf(disputeId)).toEqual([expect.objectContaining({ version: 2, clearRelays: [], status: 'recorded' })]);
          expect(await relianceOf(disputeId)).toEqual([]);
        });

        it('retry and competing workers: every committed attestation is `recorded`, rows are unique per attestation and relay, and each effect exists once', async () => {
          const ds = [];
          for (let i = 0; i < 2; i++) {
            const d = await directPurchase();
            const r = await failedRelay(d.paymentId);
            answer(d.paymentId, [r.attemptId], { [r.attemptId]: certified });
            ds.push({ disputeId: await loseAny(d.paymentId, d.amount), relay: r.attemptId });
          }
          const as = [];
          for (let i = 0; i < 2; i++) {
            const a = await assistedPaid();
            const r = await failedRelay(a.paymentId);
            answer(a.paymentId, [r.attemptId], { [r.attemptId]: certified });
            as.push({ disputeId: await lose(a.paymentId, a.amount), relay: r.attemptId });
          }
          type Recognize = { recognizeChargebackLosses: (tally: { opened: number; losses: number }) => Promise<void> };
          const recognize = () => (reconciliation() as unknown as Recognize).recognizeChargebackLosses({ opened: 0, losses: 0 }); // LABELLED TEST AID: past the per-instance flag
          const results = await Promise.allSettled([recognize(), recognize(), ...as.flatMap((x) => [recovery().visit(x.disputeId), recovery().visit(x.disputeId)])]);
          expect(results.filter((x) => x.status === 'rejected').map((x) => String((x as PromiseRejectedResult).reason))).toEqual([]);
          for (const x of [...ds, ...as]) {
            const atts = await attestationsOf(x.disputeId);
            expect(atts.length, x.disputeId).toBeGreaterThanOrEqual(1);
            expect(atts.every((t) => t.version === 2 && t.status === 'recorded'), x.disputeId).toBe(true);
            expect(await count(`SELECT count(*) AS n FROM loss_effect_reliance WHERE "disputeId" = $1`, [x.disputeId])).toBe(atts.length); // one per attestation (one relay)
            expect(await count(`SELECT (SELECT count(*) FROM financial_loss WHERE "disputeId" = $1) + (SELECT count(*) FROM recovery_obligation WHERE "disputeId" = $1) AS n`, [x.disputeId])).toBe(1);
          }
          expect(await count(`SELECT count(*) AS n FROM (SELECT "attestationId", "relayId" FROM loss_effect_reliance GROUP BY 1, 2 HAVING count(*) > 1) d`)).toBe(0);
        });

        it('the LOSING write-off pass, deterministically: both passes wait at the payment lock; the loser commits its own complete, unused attestation (no write-off, as before) and never one without evidence', async () => {
          const d = await directPurchase();
          const r = await failedRelay(d.paymentId);
          answer(d.paymentId, [r.attemptId], { [r.attemptId]: certified });
          const disputeId = await loseAny(d.paymentId, d.amount);
          type Recognize = { recognizeChargebackLosses: (tally: { opened: number; losses: number }) => Promise<void> };
          const recognize = () => (reconciliation() as unknown as Recognize).recognizeChargebackLosses({ opened: 0, losses: 0 }); // LABELLED TEST AID: past the per-instance flag
          const holder = await admin.connect();
          let passes: Promise<PromiseSettledResult<void>[]> | undefined;
          try {
            await holder.query('BEGIN');
            await holder.query('SELECT billing_loss_effect_payment_lock($1)', [d.paymentId]);
            const holderPid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
            passes = Promise.allSettled([recognize(), recognize()]);
            let waiting = 0;
            for (let i = 0; i < 20_000 && waiting < 2; i++) waiting = await count('SELECT count(*) AS n FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))', [holderPid]);
            expect(waiting, 'both passes read the loss and wait at the payment lock').toBe(2);
            await holder.query('ROLLBACK');
            expect((await passes).filter((x) => x.status === 'rejected').map((x) => String((x as PromiseRejectedResult).reason))).toEqual([]);
          } finally {
            holder.release(true);
            await passes;
          }
          expect(await lossOfDispute(disputeId)).toEqual({ amount: d.amount, kind: 'direct_chargeback_write_off' });
          expect(await count(`SELECT count(*) AS n FROM outbox WHERE name = 'audit.financial_loss.recorded' AND payload->'resource'->>'id' = (SELECT id::text FROM financial_loss WHERE "disputeId" = $1)`, [disputeId])).toBe(1);
          const atts = await attestationsOf(disputeId);
          expect(atts).toHaveLength(2); // the winner's (used) and the loser's (unused: its write-off was ON CONFLICT DO NOTHING), as before M4a
          expect(atts.every((t) => t.version === 2 && t.status === 'recorded')).toBe(true);
          expect(await relianceOf(disputeId)).toHaveLength(2);
        });

        it('isolation: no decision path reads the evidence (source and database catalog); only the writers carry it', async () => {
          const src = fileURLToPath(new URL('../src', import.meta.url));
          const using = (needle: RegExp) => (readdirSync(src, { recursive: true }) as string[])
            .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && needle.test(readFileSync(join(src, f), 'utf8'))).sort();
          expect(using(/relianceEvidence/)).toEqual(['refunds/payment-refund-client.ts', 'refunds/refund-evidence.ts']);
          expect(using(/loss_effect_reliance/)).toEqual(['refunds/reliance-evidence.ts']);
          expect(using(/recordReliance|RelianceStatement/)).toEqual(['reconciliation/reconciliation.service.ts', 'recovery/recovery.service.ts', 'refunds/refund-evidence.ts', 'refunds/reliance-evidence.ts']);
          const judge = readFileSync(join(src, 'refunds/refund-evidence.ts'), 'utf8');
          const body = judge.slice(judge.indexOf('export function judgeRefundEvidence'), judge.indexOf('export async function recordFailureEvidence'));
          expect(body).not.toMatch(/reliance|finality|certificate/i);
          expect(readFileSync(join(src, 'refunds/reliance-evidence.ts'), 'utf8')).not.toMatch(/\bSELECT\b|RETURNING/); // write-only
          expect((await admin.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosrc LIKE '%loss_effect_reliance%' ORDER BY 1`)).rows.map((x: Row) => x.proname))
            .toEqual(['billing_loss_effect_reliance_commit_check', 'billing_loss_effect_reliance_guard', 'billing_loss_effect_reliance_status']);
        });
      });

      // ─── Core V2 R3-F2 M4b P1 (migration 0061): the reliance SHADOW (after the effect commits; no financial authority) ───
      describe('R3-F2 M4b P1 reliance shadow (after the effect has committed; no financial authority)', () => {
        type Script = { capability?: RelianceCapability; beforeCapability?: () => Promise<void>; record?: (request: RelianceRequest, commit: () => RelianceRecordResult) => Promise<RelianceRecordResult>; used?: (ok: RelianceOutcomeResult) => Promise<RelianceOutcomeResult> };
        /** Payment as P0 behaves (one reliance per intent id, replayed), scripted per payment. */
        class FakeReliances implements PaymentRelianceClient {
          readonly scripts = new Map<string, Script>();
          readonly stored = new Map<string, { paymentId: string; request: string; result: RelianceRecordResult }>();
          calls: Array<{ call: 'capability' | 'record' | 'used'; paymentId: string; request?: RelianceRequest; relianceId?: string }> = [];
          async capability(paymentId: string): Promise<RelianceCapability> {
            this.calls.push({ call: 'capability', paymentId });
            await this.scripts.get(paymentId)?.beforeCapability?.();
            return this.scripts.get(paymentId)?.capability ?? 'supported';
          }
          async record(paymentId: string, r: RelianceRequest): Promise<RelianceRecordResult> {
            const request = { intentId: r.intentId, disputeId: r.disputeId, effect: r.effect, captureFactId: r.captureFactId, attempts: r.attempts };
            this.calls.push({ call: 'record', paymentId, request });
            const commit = (): RelianceRecordResult => {
              const old = this.stored.get(r.intentId);
              if (old) return old.request === JSON.stringify(request) ? old.result : { kind: 'conflict' };
              const result: RelianceRecordResult = { kind: 'recorded', answer: { relianceId: randomUUID(), evaluatedAt: '2026-12-01T10:00:00.000Z', validUntil: '2026-12-01T10:02:00.000Z',
                attempts: r.attempts.map((refundAttemptId) => ({ refundAttemptId, finality: 'not_final', finalityBasis: 'no_finality_record', certificate: null })) } };
              this.stored.set(r.intentId, { paymentId, request: JSON.stringify(request), result });
              return result;
            };
            const script = this.scripts.get(paymentId)?.record;
            return script ? script(request, commit) : commit();
          }
          async used(relianceId: string, intentId: string): Promise<RelianceOutcomeResult> {
            const paymentId = this.stored.get(intentId)?.paymentId ?? '';
            this.calls.push({ call: 'used', paymentId, relianceId });
            const ok: RelianceOutcomeResult = { kind: 'used', outcomeAcceptedAt: '2026-12-01T10:00:01.000Z' };
            const script = this.scripts.get(paymentId)?.used;
            return script ? script(ok) : ok;
          }
          /** P2b: PAY-19 as P2a states it, scripted per reliance (default: nothing stated, monitoring active). */
          readonly reads = new Map<string, () => Promise<RelianceReadResult> | RelianceReadResult>();
          readCalls: string[] = [];
          async read(relianceId: string, intentId: string): Promise<RelianceReadResult> {
            this.readCalls.push(relianceId);
            const script = this.reads.get(relianceId);
            if (script) return script();
            void intentId;
            return { kind: 'read', invalidations: [], monitoring: { state: 'active', closedReason: null, closedAt: null } };
          }
          /** P2b: PAY-08's separate invalidation capability, scripted per payment (default: supported). */
          readonly invalidationSupport = new Map<string, RelianceCapability>();
          async invalidationCapability(paymentId: string): Promise<RelianceCapability> {
            return this.invalidationSupport.get(paymentId) ?? 'supported';
          }
          of(paymentId: string) { return this.calls.filter((c) => c.paymentId === paymentId).map((c) => c.call); }
        }
        const fake = new FakeReliances();
        const role = `p1_shadow_${randomBytes(4).toString('hex')}`;
        const TABLES = ['reliance_shadow_start', 'reliance_intent', 'reliance_work', 'reliance_answer', 'reliance_outcome_ack', 'reliance_observation'];
        /** Core V2 R3-F2 M4b P2b (0062): the shadow's own invalidation, review and backstop tables. */
        const P2B_TABLES = ['reliance_invalidation', 'reliance_review', 'reliance_watch', 'reliance_watch_observation', 'reliance_event_unmatched'];
        const dbs: DbService[] = [];
        let shadow: RelianceShadowService;
        let shadow2: RelianceShadowService;
        let invalidations: RelianceInvalidationService;
        beforeAll(async () => {
          // THE STRONGEST ISOLATION CHECK: a login that can only READ four existing tables (no write, and so no row lock: FOR UPDATE / SHARE need more)
          const pw = randomBytes(12).toString('hex');
          await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
          await admin.query(`GRANT CONNECT ON DATABASE ${new URL(db.url).pathname.slice(1)} TO ${role}; GRANT USAGE ON SCHEMA public TO ${role};
            GRANT SELECT ON financial_loss, recovery_obligation, loss_effect_attestation, payment_dispute_loss TO ${role};
            GRANT SELECT, INSERT ON ${TABLES.join(', ')} TO ${role};
            GRANT UPDATE ("nextAt", tries, "firstRequestStartedAt", "closedReason") ON reliance_work TO ${role};
            GRANT SELECT, INSERT ON ${P2B_TABLES.join(', ')} TO ${role};
            GRANT UPDATE ("nextAt", tries, "paymentState", "closedReason") ON reliance_watch TO ${role};
            GRANT SELECT (id), INSERT ON outbox TO ${role}`); // P2b: its reviews' audit intents (ON CONFLICT (id) needs SELECT on id); still no financial table but the four it reads
          const url = new URL(db.url);
          url.username = role;
          url.password = pw;
          dbs.push(relianceShadowDb(url.toString()), relianceShadowDb(url.toString()));
          invalidations = new RelianceInvalidationService(dbs[0]!, new BillingAudit(new OutboxService()));
          shadow = new RelianceShadowService(dbs[0]!, fake, invalidations);
          shadow2 = new RelianceShadowService(dbs[1]!, fake, new RelianceInvalidationService(dbs[1]!, new BillingAudit(new OutboxService())));
        });
        beforeEach(() => {
          fake.calls = [];
          fake.scripts.clear();
          fake.reads.clear();
          fake.readCalls = [];
          fake.invalidationSupport.clear();
        });
        afterAll(async () => {
          for (const d of dbs) await d.onApplicationShutdown();
          await admin.query(`DROP OWNED BY ${role}`);
          await admin.query(`DROP ROLE ${role}`);
        });

        const intentOf = (disputeId: string) => one('SELECT * FROM reliance_intent WHERE "disputeId" = $1', [disputeId]);
        const workOf = async (disputeId: string) => one(`SELECT w.* FROM reliance_work w JOIN reliance_intent i ON i.id = w."intentId" WHERE i."disputeId" = $1`, [disputeId]);
        const answerOf = async (disputeId: string) => one(`SELECT a.* FROM reliance_answer a JOIN reliance_intent i ON i.id = a."intentId" WHERE i."disputeId" = $1`, [disputeId]);
        const observed = async (disputeId: string) => (await admin.query(
          `SELECT DISTINCT o.step || ':' || o.class AS k FROM reliance_observation o JOIN reliance_intent i ON i.id = o."intentId" WHERE i."disputeId" = $1 ORDER BY 1`, [disputeId])).rows.map((r: Row) => r.k as string);
        /** LABELLED FIXTURE (triggers off): the intent's next attempt is due now. */
        const due = async (disputeId: string) => backdate((await intentOf(disputeId)).id, `UPDATE reliance_work SET "nextAt" = now() - interval '1 second' WHERE "intentId" = $1`);
        const started = async () => { await shadow.drainOnce(); };
        const directLoss = async () => {
          const d = await directPurchase();
          const r = await failedRelay(d.paymentId);
          return { paymentId: d.paymentId, amount: d.amount, relay: r.attemptId, caseId: r.caseId, disputeId: await loseAny(d.paymentId, d.amount) };
        };
        const direct = async () => {
          await started();
          const x = await directLoss();
          await reconciliation().drainOnce();
          expect(await one('SELECT kind FROM financial_loss WHERE "disputeId" = $1', [x.disputeId])).toEqual({ kind: 'direct_chargeback_write_off' });
          return x;
        };
        /** Each in its own Organization: an open obligation restricts that Organization's new requests (T3), as it must. */
        const assistedLossOf = async () => {
          ORG = randomUUID();
          resetIdentities();
          const a = await assistedPaid();
          const r = await failedRelay(a.paymentId);
          return { ...a, relay: r.attemptId, disputeId: await lose(a.paymentId, a.amount) };
        };
        const assisted = async () => {
          await started();
          const x = await assistedLossOf();
          expect(await recovery().visit(x.disputeId)).toBe('opened');
          return x;
        };
        const attestV2 = async (c: pg.PoolClient, disputeId: string, effect: string, relays: string[]) => {
          const a = (await c.query(`INSERT INTO loss_effect_attestation ("disputeId", effect, "clearedByRead", "paymentReadStartedAt", "evidenceVersion")
            VALUES ($1, $2, $3, clock_timestamp(), 2) RETURNING id, "clearRelays"`, [disputeId, effect, relays])).rows[0] as Row;
          for (const id of a.clearRelays) await c.query(`INSERT INTO loss_effect_reliance ("attestationId", "relayId", answer, "certificateStatement") VALUES ($1, $2, 'absent', 'absent')`, [a.id, id]);
          return a;
        };
        const writerAttestation = (disputeId: string) => one(`SELECT a.id, a."clearRelays" FROM loss_effect_attestation a JOIN financial_loss f ON f."disputeId" = a."disputeId"
          AND f."recordedAt" = a."recordedAt" WHERE a."disputeId" = $1`, [disputeId]);

        it('activation boundary (P1-2): nothing from before the first enabled pass is recorded, not even an effect whose transaction began before it and committed after it; a later one is', async () => {
          expect(await count('SELECT count(*) AS n FROM reliance_shadow_start')).toBe(0);
          const before = await directLoss();
          await reconciliation().drainOnce();
          const straddle = await assistedLossOf();
          const o = await obligationSql(straddle, straddle.disputeId);
          const c = await asApp();
          try {
            await c.query('BEGIN');
            await attestV2(c, straddle.disputeId, 'recovery_obligation', [straddle.relay]);
            await c.query(o.sql, o.params);
            await shadow.drainOnce(); // the start is recorded while that transaction is open, and waits for none of its locks
            await c.query('COMMIT');
          } finally {
            c.release(true);
          }
          const start = await one('SELECT "startedAt" FROM reliance_shadow_start');
          await shadow.drainOnce();
          expect(await count('SELECT count(*) AS n FROM financial_loss WHERE "disputeId" = $1', [before.disputeId])).toBe(1);
          expect((await obligationOf(straddle.disputeId)).status).toBe('open');
          expect(await count('SELECT count(*) AS n FROM reliance_intent')).toBe(0); // every effect of this whole suite so far, these two included
          const later = await direct();
          await shadow.drainOnce();
          expect((await intentOf(later.disputeId)).basis).toBe('derived');
          expect(await one('SELECT "startedAt" FROM reliance_shadow_start')).toEqual(start); // written once
          expect(await count(`SELECT count(*) AS n FROM reliance_intent i WHERE i."effectAt" < (SELECT "startedAt" FROM reliance_shadow_start)`)).toBe(0);
        });

        it('both effects: one intent with exactly the writer\'s evidence, PAY-17 then PAY-18 once, acknowledged; more passes change nothing; only the contract\'s fields cross', async () => {
          for (const [x, effect] of [[await direct(), 'direct_chargeback_write_off'], [await assisted(), 'recovery_obligation']] as const) {
            await shadow.drainOnce();
            const i = await intentOf(x.disputeId);
            const a = await one('SELECT id, "captureFactId", "clearRelays" FROM loss_effect_attestation WHERE "disputeId" = $1', [x.disputeId]);
            expect(i).toMatchObject({ effect, basis: 'derived', paymentId: x.paymentId, companyId: COMPANY, platformId: effect === 'recovery_obligation' ? PLATFORM : null,
              attestationId: a.id, captureFactId: a.captureFactId, attempts: [x.relay] });
            expect(a.clearRelays).toEqual([x.relay]);
            expect(fake.of(x.paymentId)).toEqual(['capability', 'record', 'used']);
            expect(fake.calls.find((c) => c.call === 'record' && c.paymentId === x.paymentId)!.request).toEqual({ intentId: i.id, disputeId: x.disputeId, effect, captureFactId: a.captureFactId, attempts: [x.relay] });
            expect(await workOf(x.disputeId)).toMatchObject({ closedReason: 'acknowledged', tries: 1 });
            expect(await count('SELECT count(*) AS n FROM reliance_outcome_ack k JOIN reliance_answer a USING ("intentId", "relianceId") WHERE k."intentId" = $1', [i.id])).toBe(1);
            await due(x.disputeId);
            await shadow.drainOnce();
            await shadow2.drainOnce();
            expect(fake.of(x.paymentId)).toHaveLength(3);
            expect(await count('SELECT count(*) AS n FROM reliance_intent WHERE "disputeId" = $1', [x.disputeId])).toBe(1);
          }
        });

        it('a losing write-off pass with DIFFERENT relays, committed before the intent is derived or only after PAY-17 was sent, is never selected', async () => {
          for (const when of ['before', 'after'] as const) {
            await started();
            const d = await directLoss();
            await send(request(server()).post(`/billing/admin/refund-cases/${d.caseId}/authorizations`), 'owner-tok', key()).send({ receiptSecret: randomBytes(32).toString('base64url') }).expect(201);
            const second = (await one(`SELECT id FROM refund_authorization_relay WHERE "refundCaseId" = $1 AND id <> $2`, [d.caseId, d.relay])).id as string;
            const both = [d.relay, second].sort();
            pay08.answers.set(d.paymentId, { attempts: both.map((id) => ({ refundAttemptId: id, status: 'failed' as const, approvedBy: { userId: U.owner } })), refusals: [], authorizations: [],
              unallocatedFacts: [], failedAttemptEvidence: both.map((id) => ({ refundAttemptId: id, state: 'none' as const })) } as unknown as PaymentRefunds);
            await reconcileRelay(second);
            await reconciliation().drainOnce();
            const winner = await writerAttestation(d.disputeId);
            expect(winner.clearRelays).toEqual(both);
            // LABELLED FIXTURE (triggers off): the mirror changes, so a pass that lost the race attests other relays
            await backdate(second, `UPDATE refund_authorization_relay SET "attemptStatus" = 'authorization_expired' WHERE id = $1`);
            const c = await asApp();
            try {
              await c.query('BEGIN');
              const loser = await attestV2(c, d.disputeId, 'direct_chargeback_write_off', [d.relay]);
              expect(loser.clearRelays).toEqual([d.relay]);
              // the real writer's statement, as the losing pass: a no-op
              expect((await c.query(`INSERT INTO financial_loss (kind, "evidenceKey", "companyId", "organizationId", "paymentId", "disputeId", amount, currency)
                SELECT kind, "evidenceKey", "companyId", "organizationId", "paymentId", "disputeId", amount, currency FROM financial_loss WHERE "disputeId" = $1
                ON CONFLICT DO NOTHING RETURNING id`, [d.disputeId])).rowCount).toBe(0);
              if (when === 'before') await c.query('COMMIT');
              await shadow.drainOnce(); // `after`: the loser is still open, holding the payment lock; the shadow waits for nothing
              expect(fake.of(d.paymentId), when).toEqual(['capability', 'record', 'used']);
              if (when === 'after') await c.query('COMMIT');
            } finally {
              c.release(true);
            }
            expect(await count('SELECT count(*) AS n FROM loss_effect_attestation WHERE "disputeId" = $1', [d.disputeId]), when).toBe(2); // both really committed
            await shadow2.drainOnce();
            expect(await intentOf(d.disputeId), when).toMatchObject({ basis: 'derived', attestationId: winner.id, attempts: both });
            expect(fake.calls.filter((x) => x.call === 'record' && x.paymentId === d.paymentId).map((x) => x.request!.attempts), when).toEqual([both]);
          }
        });

        it('an unused attestation creates nothing; beside one, a write-off still finds its writer, and an obligation (which has no transaction to compare) is unattributed, never guessed', async () => {
          await started();
          const d = await directLoss();
          const a = await assistedLossOf();
          const c = await asApp();
          try {
            await tx(c, () => attestV2(c, d.disputeId, 'direct_chargeback_write_off', [d.relay]));
            await tx(c, () => attestV2(c, a.disputeId, 'recovery_obligation', [a.relay]));
          } finally {
            c.release(true);
          }
          await shadow.drainOnce();
          expect([await intentOf(d.disputeId), await intentOf(a.disputeId)]).toEqual([undefined, undefined]);
          await reconciliation().drainOnce();
          expect(await recovery().visit(a.disputeId)).toBe('opened');
          await shadow.drainOnce();
          expect(await intentOf(d.disputeId)).toMatchObject({ basis: 'derived', attestationId: (await writerAttestation(d.disputeId)).id });
          expect(await intentOf(a.disputeId)).toMatchObject({ basis: 'unattributed', attestationId: null, attempts: null });
          expect([fake.of(a.paymentId), await workOf(a.disputeId)]).toEqual([[], undefined]);
          // the other order: the writer's attestation is the first, the unused one commits after it (the first match is never taken either)
          const late = await assistedLossOf();
          expect(await recovery().visit(late.disputeId)).toBe('opened');
          const l = await asApp();
          try {
            await tx(l, () => attestV2(l, late.disputeId, 'recovery_obligation', [late.relay]));
          } finally {
            l.release(true);
          }
          await shadow.drainOnce();
          expect(await intentOf(late.disputeId)).toMatchObject({ basis: 'unattributed', attestationId: null, attempts: null });
          expect([fake.of(late.paymentId), await workOf(late.disputeId)]).toEqual([[], undefined]);
        });

        it('attribution fails closed: a replaced xmin or another time is unattributed; an updated obligation is still derived; an older writer is legacy_unrecorded; none but the derived one is sent', async () => {
          const restored = await direct();
          await backdate(restored.disputeId, 'UPDATE financial_loss SET amount = amount WHERE "disputeId" = $1'); // LABELLED FIXTURE: as after a restore, another xmin
          const shifted = await direct();
          await backdate(shifted.disputeId, `UPDATE loss_effect_attestation SET "recordedAt" = "recordedAt" + interval '1 microsecond' WHERE "disputeId" = $1`); // LABELLED FIXTURE
          const shiftedO = await assisted();
          await backdate(shiftedO.disputeId, `UPDATE loss_effect_attestation SET "recordedAt" = "recordedAt" + interval '1 microsecond' WHERE "disputeId" = $1`);
          const updated = await assisted();
          const xmin = async () => (await one('SELECT xmin::text AS x FROM recovery_obligation WHERE "disputeId" = $1', [updated.disputeId])).x as string;
          const was = await xmin();
          await backdate(updated.disputeId, 'UPDATE recovery_obligation SET "baseAmount" = "baseAmount" WHERE "disputeId" = $1'); // as a recovery's update does
          expect(await xmin()).not.toBe(was);
          const legacy = await assistedLossOf();
          const o = await obligationSql(legacy, legacy.disputeId);
          const c = await asApp();
          try {
            await tx(c, async () => { await c.query(attestSql, [legacy.disputeId, 'recovery_obligation', [legacy.relay]]); await c.query(o.sql, o.params); }); // exactly the pre-M4a insert
          } finally {
            c.release(true);
          }
          await shadow.drainOnce();
          const bases = [];
          for (const x of [restored, shifted, shiftedO, updated, legacy]) bases.push((await intentOf(x.disputeId)).basis);
          expect(bases).toEqual(['unattributed', 'unattributed', 'unattributed', 'derived', 'legacy_unrecorded']);
          for (const x of [restored, shifted, shiftedO, legacy]) expect([fake.of(x.paymentId), await workOf(x.disputeId)]).toEqual([[], undefined]);
          expect(fake.of(updated.paymentId)).toEqual(['capability', 'record', 'used']);
        });

        it('never before the effect has committed: the database refuses an intent in the effect\'s own transaction, for another transaction\'s uncommitted effect, and for none', async () => {
          await started();
          const a = await assistedLossOf();
          const o = await obligationSql(a, a.disputeId);
          const insert = `INSERT INTO reliance_intent ("disputeId", effect) VALUES ($1, 'recovery_obligation')`;
          const c = await asApp();
          try {
            const own = await tx(c, async () => { await attestV2(c, a.disputeId, 'recovery_obligation', [a.relay]); await c.query(o.sql, o.params); await c.query(insert, [a.disputeId]); }).then(() => null, (e: unknown) => e as Row);
            expect(own).toMatchObject({ constraint: 'reliance_intent_effect' });
            await c.query('BEGIN');
            await attestV2(c, a.disputeId, 'recovery_obligation', [a.relay]);
            await c.query(o.sql, o.params);
            await expect(admin.query(insert, [a.disputeId])).rejects.toMatchObject({ constraint: 'reliance_intent_effect' });
            await shadow.drainOnce();
            expect(await intentOf(a.disputeId)).toBeUndefined();
            await c.query('ROLLBACK');
          } finally {
            c.release(true);
          }
          await expect(admin.query(insert, [a.disputeId])).rejects.toMatchObject({ constraint: 'reliance_intent_effect' });
          await shadow.drainOnce();
          expect(await intentOf(a.disputeId)).toBeUndefined();
        });

        it('only `supported` allows the first PAY-17: every other capability is kept as its own class, nothing is sent, and the intent is tried again 15 minutes later', async () => {
          const x = await direct();
          for (const capability of ['not_advertised', 'unknown_version', 'denied', 'not_found', 'temporary', 'unrecognized'] as const) {
            fake.calls = [];
            fake.scripts.set(x.paymentId, { capability });
            if (await intentOf(x.disputeId)) await due(x.disputeId);
            await shadow.drainOnce();
            expect(fake.of(x.paymentId), capability).toEqual(['capability']);
            expect(await observed(x.disputeId)).toContain(`capability:${capability}`);
            expect(await workOf(x.disputeId)).toMatchObject({ firstRequestStartedAt: null, closedReason: null });
          }
          expect(await observed(x.disputeId)).toHaveLength(6); // each stays distinguishable
          fake.scripts.clear();
          fake.calls = [];
          await due(x.disputeId);
          await shadow.drainOnce();
          expect([fake.of(x.paymentId), (await workOf(x.disputeId)).closedReason]).toEqual([['capability', 'record', 'used'], 'acknowledged']);
        });

        it('a lost PAY-17 response is repeated with the SAME intent id and content, even when another (older) instance then advertises nothing; one reliance exists', async () => {
          const x = await assisted();
          fake.scripts.set(x.paymentId, { record: async (_r, commit) => { commit(); return { kind: 'temporary' }; } }); // Payment committed; the answer was lost
          await shadow.drainOnce();
          const first = (await workOf(x.disputeId)).firstRequestStartedAt as Date;
          expect([await observed(x.disputeId), await answerOf(x.disputeId), first instanceof Date]).toEqual([['record:temporary'], undefined, true]);
          for (const kind of ['denied', 'not_found', 'unrecognized', 'temporary'] as const) { // mixed instances: still uncertain, still repeated
            fake.scripts.set(x.paymentId, { capability: 'not_advertised', record: async () => ({ kind }) });
            await due(x.disputeId);
            await shadow.drainOnce();
          }
          fake.scripts.set(x.paymentId, { capability: 'not_advertised' });
          await due(x.disputeId);
          await shadow2.drainOnce();
          const id = (await intentOf(x.disputeId)).id as string;
          const records = fake.calls.filter((c) => c.call === 'record' && c.paymentId === x.paymentId);
          expect([records.length, new Set(records.map((c) => JSON.stringify(c.request))).size, records[0]!.request!.intentId]).toEqual([6, 1, id]);
          expect(fake.of(x.paymentId).filter((c) => c === 'capability')).toHaveLength(1); // asked once, before the first request only
          expect([...fake.stored.values()].filter((s) => s.paymentId === x.paymentId)).toHaveLength(1);
          expect(await workOf(x.disputeId)).toMatchObject({ closedReason: 'acknowledged', firstRequestStartedAt: first });
        });

        it('a crash at each step (before the first request, before the answer or the acknowledgement is stored) is resolved from the rows with the same ids', async () => {
          const failing = async (table: string, event: string, fn: () => Promise<void>) => { // LABELLED FIXTURE, always dropped
            await admin.query(`CREATE FUNCTION p1_inject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`);
            await admin.query(`CREATE TRIGGER zz_p1_inject BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION p1_inject()`);
            try { await fn(); } finally {
              await admin.query(`DROP TRIGGER zz_p1_inject ON ${table}`);
              await admin.query('DROP FUNCTION p1_inject()');
            }
          };
          const cases: Array<[string, string, string[], string[]]> = [
            ['reliance_work', 'UPDATE OF "firstRequestStartedAt"', ['capability'], ['capability', 'capability', 'record', 'used']],
            ['reliance_answer', 'INSERT', ['capability', 'record'], ['capability', 'record', 'record', 'used']],
            ['reliance_outcome_ack', 'INSERT', ['capability', 'record', 'used'], ['capability', 'record', 'used', 'used']],
          ];
          for (const [table, event, during, after] of cases) {
            const x = await direct();
            await failing(table, event, async () => { await shadow.drainOnce(); }); // reported, never thrown: the pass goes on
            expect(fake.of(x.paymentId), table).toEqual(during);
            expect((await workOf(x.disputeId)).closedReason, table).toBeNull();
            await shadow2.drainOnce(); // another process: the claim still excludes it
            expect(fake.of(x.paymentId), table).toEqual(during);
            await due(x.disputeId);
            await shadow2.drainOnce();
            expect(fake.of(x.paymentId), table).toEqual(after);
            expect((await workOf(x.disputeId)).closedReason, table).toBe('acknowledged');
            expect([...fake.stored.values()].filter((s) => s.paymentId === x.paymentId), table).toHaveLength(1);
            expect(new Set(fake.calls.filter((c) => c.call === 'used' && c.paymentId === x.paymentId).map((c) => c.relianceId)).size, table).toBe(1);
          }
        });

        it('two workers at once, over several concurrent effects: one intent per effect and one PAY-17 and PAY-18 each', async () => {
          await started();
          const ds = [];
          for (let i = 0; i < 3; i += 1) ds.push(await directLoss());
          const as = [];
          for (let i = 0; i < 2; i += 1) as.push(await assistedLossOf());
          type Recognize = { recognizeChargebackLosses: (tally: { opened: number; losses: number }) => Promise<void> };
          const recognize = () => (reconciliation() as unknown as Recognize).recognizeChargebackLosses({ opened: 0, losses: 0 }); // LABELLED TEST AID: past the per-instance flag
          const results = await Promise.allSettled([recognize(), recognize(), ...as.flatMap((x) => [recovery().visit(x.disputeId), recovery().visit(x.disputeId)]), shadow.drainOnce(), shadow2.drainOnce()]);
          expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
          for (let i = 0; i < 3; i += 1) await Promise.all([shadow.drainOnce(), shadow2.drainOnce()]);
          for (const x of [...ds, ...as]) {
            expect(fake.of(x.paymentId)).toEqual(['capability', 'record', 'used']);
            expect(await count('SELECT count(*) AS n FROM reliance_intent WHERE "disputeId" = $1', [x.disputeId])).toBe(1);
            expect((await intentOf(x.disputeId)).basis).toBe('derived');
            expect((await workOf(x.disputeId)).closedReason).toBe('acknowledged');
          }
          for (const d of ds) expect((await intentOf(d.disputeId)).attestationId).toBe((await writerAttestation(d.disputeId)).id);
        });

        it('a worker paused past its claim writes nothing: another claim takes the intent over, finishes it, and the paused worker\'s late answer is discarded', async () => {
          const x = await direct();
          let release!: () => void;
          const paused = new Promise<void>((r) => { release = r; });
          let entered!: () => void;
          const inside = new Promise<void>((r) => { entered = r; });
          let first = true;
          fake.scripts.set(x.paymentId, { record: async (_r, commit) => {
            if (!first) return commit();
            first = false;
            entered();
            await paused; // worker A is paused while its request is in flight
            return commit();
          } });
          const a = shadow.drainOnce();
          await inside;
          await due(x.disputeId); // as if A's claim had run out
          await shadow2.drainOnce(); // worker B claims it, repeats the SAME intent, stores the answer and acknowledges it
          expect(await workOf(x.disputeId)).toMatchObject({ closedReason: 'acknowledged', tries: 2 });
          const before = { answer: await answerOf(x.disputeId), observed: await observed(x.disputeId) };
          release();
          await a; // A's request returns now: its answer is discarded, it sends no PAY-18 and writes nothing
          expect(fake.of(x.paymentId)).toEqual(['capability', 'record', 'record', 'used']);
          expect(new Set(fake.calls.filter((c) => c.call === 'record' && c.paymentId === x.paymentId).map((c) => c.request!.intentId)).size).toBe(1);
          expect({ answer: await answerOf(x.disputeId), observed: await observed(x.disputeId) }).toEqual(before);
          expect(await workOf(x.disputeId)).toMatchObject({ closedReason: 'acknowledged', tries: 2 });
        });

        it('no request starts after the worker\'s own claim deadline: a worker that resumes late stops before PAY-17 and writes nothing; the next claim does it', async () => {
          const x = await direct();
          const now = performance.now.bind(performance);
          let skew = 0;
          const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + skew);
          try {
            fake.scripts.set(x.paymentId, { beforeCapability: async () => { skew = CLAIM_MS; } }); // the capability read returns only after the claim ran out
            await shadow.drainOnce();
          } finally {
            clock.mockRestore();
          }
          expect(fake.of(x.paymentId)).toEqual(['capability']);
          expect(await workOf(x.disputeId)).toMatchObject({ tries: 1, firstRequestStartedAt: null, closedReason: null });
          // the deadline itself: before the claim ends, by more than the longest call this configuration allows
          const config = t.app.get<BillingConfig>(BILLING_CONFIG, { strict: false });
          expect(() => loadBillingConfig({ ...process.env, NODE_ENV: 'test', DATABASE_URL: db.url, AUTH_SERVICE_URL: 'http://auth.invalid', PAYMENT_SERVICE_URL: 'http://payment.invalid',
            PAYMENT_SERVICE_TOKEN: 'p'.repeat(43), BILLING_SUPPORTED_CURRENCIES: 'TND', PAYMENT_TIMEOUT_MS: '60001' })).toThrow(/PAYMENT_TIMEOUT_MS/);
          expect(config.paymentTimeoutMs).toBeLessThanOrEqual(60_000);
          expect(CLAIM_MARGIN_MS).toBeGreaterThan(60_000);
          expect(CLAIM_MS).toBe(RETRY_MINUTES * 60_000 - CLAIM_MARGIN_MS);
          expect(await observed(x.disputeId)).toEqual([]);
          fake.scripts.clear();
          await due(x.disputeId);
          await shadow.drainOnce();
          expect([fake.of(x.paymentId), (await workOf(x.disputeId)).closedReason]).toEqual([['capability', 'capability', 'record', 'used'], 'acknowledged']);
        });

        it('pacing: at most one attempt per 15 minutes, crash or not; PAY-18 alone is repeated once PAY-17 is answered; a refused scope is repeated, never final', async () => {
          const x = await direct();
          fake.scripts.set(x.paymentId, { used: async () => ({ kind: 'temporary' }) });
          await shadow.drainOnce();
          const wait = Number((await one(`SELECT extract(epoch FROM w."nextAt" - clock_timestamp()) AS s FROM reliance_work w JOIN reliance_intent i ON i.id = w."intentId" WHERE i."disputeId" = $1`, [x.disputeId])).s);
          expect(wait).toBeGreaterThan(14 * 60);
          expect(wait).toBeLessThanOrEqual(15 * 60);
          await shadow.drainOnce();
          await shadow2.drainOnce();
          expect(fake.of(x.paymentId)).toEqual(['capability', 'record', 'used']);
          fake.scripts.clear();
          await due(x.disputeId);
          await shadow.drainOnce();
          expect(fake.of(x.paymentId)).toEqual(['capability', 'record', 'used', 'used']);
          const y = await direct();
          fake.scripts.set(y.paymentId, { record: async () => ({ kind: 'not_clean', reason: 'refund_evidence' }) });
          await shadow.drainOnce();
          expect([await observed(y.disputeId), (await workOf(y.disputeId)).closedReason]).toEqual([['record:not_clean:refund_evidence'], null]);
          fake.scripts.clear();
          await due(y.disputeId);
          await shadow.drainOnce();
          expect((await workOf(y.disputeId)).closedReason).toBe('acknowledged');
        });

        it('horizon: 120 days after the effect nothing more is sent, uncertain or not, and every record is kept; just before, it still is', async () => {
          const age = async (disputeId: string, interval: string) => backdate((await intentOf(disputeId)).id, `UPDATE reliance_intent SET "effectAt" = now() - $2::interval WHERE id = $1`, [interval]); // LABELLED FIXTURE
          await started();
          const [x, y] = [await directLoss(), await directLoss()];
          await reconciliation().drainOnce();
          for (const z of [x, y]) fake.scripts.set(z.paymentId, { record: async (_r, commit) => { commit(); return { kind: 'temporary' }; } });
          await shadow.drainOnce();
          fake.scripts.clear();
          fake.calls = [];
          await age(x.disputeId, '120 days 1 second');
          await age(y.disputeId, '119 days 23 hours');
          await due(x.disputeId);
          await due(y.disputeId);
          await shadow.drainOnce();
          expect([fake.of(x.paymentId), fake.of(y.paymentId)]).toEqual([[], ['record', 'used']]);
          expect(await workOf(x.disputeId)).toMatchObject({ closedReason: 'horizon', closedAt: expect.any(Date), firstRequestStartedAt: expect.any(Date) });
          expect(await observed(x.disputeId)).toEqual(['horizon:unresolved', 'record:temporary']); // auditable, and never resolved by time
          expect([(await intentOf(x.disputeId)).basis, await answerOf(x.disputeId)]).toEqual(['derived', undefined]);
          await backdate((await intentOf(x.disputeId)).id, `UPDATE reliance_work SET "nextAt" = now() - interval '1 day' WHERE "intentId" = $1`);
          await shadow.drainOnce();
          expect(fake.of(x.paymentId)).toEqual([]);
        });

        it('horizon crossed DURING a pass: no further request starts after it, and an answer already received is still stored', async () => {
          // 10 s of margin for the derivation and the claim; the call then WAITS until the database itself says the horizon has passed (a barrier,
          // not a guess). The worker's deadline is taken before the claim on a monotonic clock, so it is never later than the database's.
          const nearHorizon = async (disputeId: string) => backdate((await intentOf(disputeId)).id, `UPDATE reliance_intent SET "effectAt" = clock_timestamp() - interval '120 days' + interval '10 seconds' WHERE id = $1`); // LABELLED FIXTURE
          let current = '';
          const slow = async () => {
            for (let i = 0; i < 300; i += 1) {
              if ((await one(`SELECT clock_timestamp() >= "effectAt" + interval '120 days' AS past FROM reliance_intent WHERE "disputeId" = $1`, [current])).past) break;
              await new Promise((r) => { setTimeout(r, 100); });
            }
            await new Promise((r) => { setTimeout(r, 50); });
          };
          const cases: Array<[Script, string[], boolean]> = [
            [{ beforeCapability: slow }, ['capability'], false], // it crossed during the capability read: PAY-17 never starts
            [{ record: async (_r, commit) => { await slow(); return commit(); } }, ['capability', 'record'], true], // during PAY-17: the answer is stored, PAY-18 never starts
          ];
          for (const [script, expected, answered] of cases) {
            const x = await direct();
            fake.scripts.set(x.paymentId, { capability: 'temporary' });
            await shadow.drainOnce();
            fake.calls = [];
            fake.scripts.set(x.paymentId, script);
            await due(x.disputeId);
            current = x.disputeId;
            await nearHorizon(x.disputeId);
            await shadow.drainOnce();
            expect(fake.of(x.paymentId)).toEqual(expected);
            expect((await workOf(x.disputeId)).closedReason).toBe('horizon');
            expect([await answerOf(x.disputeId) !== undefined, (await observed(x.disputeId)).includes('horizon:unresolved')]).toEqual([answered, true]);
          }
        }, 120_000);

        it('a conflict on either call, or a second, different answer, stops the intent for review; the first answer and every row stay', async () => {
          const a = await direct();
          fake.scripts.set(a.paymentId, { record: async () => ({ kind: 'conflict' }) });
          const b = await direct();
          fake.scripts.set(b.paymentId, { used: async () => ({ kind: 'conflict' }) });
          const c = await direct();
          const kept = randomUUID();
          fake.scripts.set(c.paymentId, { record: async (r, commit) => { // LABELLED FIXTURE: another process stored another answer first
            await admin.query(`INSERT INTO reliance_answer ("intentId", "relianceId", "evaluatedAt", "validUntil", attempts) VALUES ($1, $2, now(), now(), $3::jsonb)`,
              [r.intentId, kept, JSON.stringify(r.attempts.map((refundAttemptId) => ({ refundAttemptId })))]);
            return commit();
          } });
          // the SAME reliance id with any other content is a different answer too; the same content (in another order) is not
          const variants: Array<[string, (a: Row) => Row, boolean]> = [
            ['evaluatedAt', (a) => ({ ...a, evaluatedAt: '2026-12-01T09:59:59.000Z' }), false], ['validUntil', (a) => ({ ...a, validUntil: '2026-12-01T10:01:59.000Z' }), false],
            ['basis', (a) => ({ ...a, attempts: a.attempts.map((s: Row) => ({ ...s, finalityBasis: 'registry_not_final' })) }), false],
            ['certificate', (a) => ({ ...a, attempts: a.attempts.map((s: Row) => ({ ...s, certificate: { id: 'synthetic-cert', version: 1, expiresAt: null, status: 'revoked' } })) }), false],
            ['identical, other key order', (a) => ({ ...a, attempts: a.attempts.map((s: Row) => ({ certificate: s.certificate, finalityBasis: s.finalityBasis, finality: s.finality, refundAttemptId: s.refundAttemptId })) }), true],
          ];
          const same: Array<[string, string, boolean]> = [];
          for (const [label, change, accepted] of variants) {
            const v = await directLoss();
            await reconciliation().drainOnce();
            fake.scripts.set(v.paymentId, { record: async (req, commit) => { // LABELLED FIXTURE: another process stored its answer first
              const result = commit();
              if (result.kind !== 'recorded') throw new Error('unexpected');
              const first = change(result.answer as unknown as Row);
              await admin.query(`INSERT INTO reliance_answer ("intentId", "relianceId", "evaluatedAt", "validUntil", attempts) VALUES ($1, $2, $3, $4, $5::jsonb)`,
                [req.intentId, first.relianceId, first.evaluatedAt, first.validUntil, JSON.stringify(first.attempts)]);
              return result;
            } });
            same.push([label, v.disputeId, accepted]);
          }
          await shadow.drainOnce();
          for (const [label, disputeId, accepted] of same) {
            expect([(await workOf(disputeId)).closedReason, await observed(disputeId)], label).toEqual(accepted ? ['acknowledged', []] : ['conflict', ['record:answer_mismatch']]);
          }
          expect([await observed(a.disputeId), await observed(b.disputeId), await observed(c.disputeId)]).toEqual([['record:conflict'], ['outcome:conflict'], ['record:answer_mismatch']]);
          for (const x of [a, b, c]) expect((await workOf(x.disputeId)).closedReason).toBe('conflict');
          expect((await answerOf(c.disputeId)).relianceId).toBe(kept);
          const n = fake.calls.length;
          await shadow.drainOnce();
          expect(fake.calls).toHaveLength(n);
        });

        it('Company and Platform isolation: each intent holds only its own effect\'s Company, Platform, payment and relays; evidence naming another payment is never used', async () => {
          await started();
          /** LABELLED FIXTURE (triggers off, ONE transaction, so the writer\'s evidence matches): an effect of another Company, with no shared row. */
          const foreign = async (effect: 'direct_chargeback_write_off' | 'recovery_obligation', attestedPayment?: string) => {
            const f = { disputeId: randomUUID(), paymentId: randomUUID(), relay: randomUUID(), platformId: randomUUID() };
            const cl = await admin.connect();
            try {
              await cl.query('BEGIN');
              await cl.query('SET LOCAL session_replication_role = replica');
              await cl.query(`INSERT INTO payment_dispute_loss ("disputeId", "paymentId", "paymentRequestId", "disputeAmount", currency, "chargebackFactId", "chargebackAmount", "chargebackCurrency", "lostAt", source, "captureBasis")
                VALUES ($1, $2, gen_random_uuid(), 100, 'TND', gen_random_uuid(), 100, 'TND', now(), 'reconciliation', 'settling_capture')`, [f.disputeId, f.paymentId]);
              await cl.query(`INSERT INTO loss_effect_attestation ("disputeId", effect, "paymentId", "captureBasis", "clearRelays", "clearedByRead", "paymentReadStartedAt", xact, "recordedAt", "evidenceVersion")
                VALUES ($1, $2, $3, 'settling_capture', ARRAY[$4::uuid], ARRAY[$4::uuid], now(), pg_current_xact_id(), now(), 2)`, [f.disputeId, effect, attestedPayment ?? f.paymentId, f.relay]);
              if (effect === 'direct_chargeback_write_off') {
                await cl.query(`INSERT INTO financial_loss (kind, "evidenceKey", "companyId", "paymentId", "disputeId", amount, currency) VALUES ('direct_chargeback_write_off', gen_random_uuid(), $1, $2, $3, 100, 'TND')`,
                  [OTHER_COMPANY, f.paymentId, f.disputeId]);
              } else {
                await cl.query(`INSERT INTO recovery_obligation ("disputeId", "assistanceRequestId", "purchaseId", "organizationId", "companyId", "platformId", "baseAmount", currency)
                  VALUES ($1, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), $2, $3, 100, 'TND')`, [f.disputeId, OTHER_COMPANY, f.platformId]);
              }
              await cl.query('COMMIT');
            } finally {
              cl.release(true);
            }
            return f;
          };
          const mine = [await direct(), await assisted()];
          const theirs = [await foreign('direct_chargeback_write_off'), await foreign('recovery_obligation')];
          const crossed = [await foreign('direct_chargeback_write_off', mine[0]!.paymentId), await foreign('recovery_obligation', mine[1]!.paymentId)];
          await shadow.drainOnce();
          expect(await intentOf(mine[0]!.disputeId)).toMatchObject({ companyId: COMPANY, platformId: null, paymentId: mine[0]!.paymentId, attempts: [mine[0]!.relay] });
          expect(await intentOf(mine[1]!.disputeId)).toMatchObject({ companyId: COMPANY, platformId: PLATFORM, paymentId: mine[1]!.paymentId, attempts: [mine[1]!.relay] });
          expect(await intentOf(theirs[0]!.disputeId)).toMatchObject({ basis: 'derived', companyId: OTHER_COMPANY, platformId: null, paymentId: theirs[0]!.paymentId, attempts: [theirs[0]!.relay] });
          expect(await intentOf(theirs[1]!.disputeId)).toMatchObject({ basis: 'derived', companyId: OTHER_COMPANY, platformId: theirs[1]!.platformId, paymentId: theirs[1]!.paymentId, attempts: [theirs[1]!.relay] });
          for (const x of [...mine, ...theirs]) {
            expect(fake.calls.filter((c) => c.call === 'record' && c.paymentId === x.paymentId).map((c) => [c.request!.disputeId, c.request!.attempts])).toEqual([[x.disputeId, [x.relay]]]);
          }
          for (const x of crossed) expect([(await intentOf(x.disputeId)).basis, fake.calls.filter((c) => c.request?.disputeId === x.disputeId)]).toEqual(['unattributed', []]);
          expect(JSON.stringify(fake.calls)).not.toMatch(new RegExp([COMPANY, OTHER_COMPANY, PLATFORM, theirs[1]!.platformId].join('|'))); // no Company or Platform crosses
        });

        it('while Payment does not answer, the shadow holds no transaction, snapshot or lock, waits behind no one, and both financial writers commit', async () => {
          const x = await direct();
          let release!: () => void;
          const held = new Promise<void>((r) => { release = r; });
          let entered!: () => void;
          const inside = new Promise<void>((r) => { entered = r; });
          fake.scripts.set(x.paymentId, { record: async (_r, commit) => { entered(); await held; return commit(); } });
          const pass = shadow.drainOnce();
          try {
            await inside;
            const sessions = (await admin.query(`SELECT a.pid, a.state, a.xact_start, a.backend_xid, a.backend_xmin, (SELECT count(*)::int FROM pg_locks l WHERE l.pid = a.pid) AS locks
              FROM pg_stat_activity a WHERE a.application_name = $1 AND a.usename = $2`, [RELIANCE_SHADOW_APPLICATION, role])).rows as Row[];
            expect(sessions.length).toBeGreaterThanOrEqual(1); // the shadow's own connections are really the ones observed
            expect(sessions.length).toBeLessThanOrEqual(2); // at most ONE per worker
            for (const s of sessions) expect(s).toMatchObject({ state: 'idle', xact_start: null, backend_xid: null, backend_xmin: null, locks: 0 });
            const d = await directLoss();
            await reconciliation().drainOnce();
            expect(await count('SELECT count(*) AS n FROM financial_loss WHERE "disputeId" = $1', [d.disputeId])).toBe(1);
            const a = await assistedLossOf();
            expect(await recovery().visit(a.disputeId)).toBe('opened');
            expect(fake.of(x.paymentId)).toEqual(['capability', 'record']); // still waiting
          } finally {
            release();
            await pass;
          }
          expect((await workOf(x.disputeId)).closedReason).toBe('acknowledged');
        });

        it('bounded: one pass derives and sends at most 20 intents, one after another, and a slow or failing one does not stop the rest', async () => {
          await started();
          for (let i = 0; i < 6; i += 1) await Promise.all([shadow.drainOnce(), shadow2.drainOnce()]); // nothing is left due
          fake.calls = [];
          // LABELLED FIXTURE (triggers off): 25 effects, each in its own transaction with its own evidence
          const payments: string[] = [];
          for (let i = 0; i < 25; i += 1) {
            const paymentId = randomUUID();
            payments.push(paymentId);
            const cl = await admin.connect();
            try {
              await cl.query('BEGIN');
              await cl.query('SET LOCAL session_replication_role = replica');
              const disputeId = randomUUID();
              await cl.query(`INSERT INTO loss_effect_attestation ("disputeId", effect, "paymentId", "captureBasis", "clearRelays", "clearedByRead", "paymentReadStartedAt", xact, "recordedAt", "evidenceVersion")
                VALUES ($1, 'direct_chargeback_write_off', $2, 'settling_capture', '{}', '{}', now(), pg_current_xact_id(), now(), 2)`, [disputeId, paymentId]);
              await cl.query(`INSERT INTO financial_loss (kind, "evidenceKey", "companyId", "paymentId", "disputeId", amount, currency) VALUES ('direct_chargeback_write_off', gen_random_uuid(), $1, $2, $3, 100, 'TND')`,
                [COMPANY, paymentId, disputeId]);
              await cl.query('COMMIT');
            } finally {
              cl.release(true);
            }
          }
          let active = 0;
          let most = 0;
          for (const [i, p] of payments.entries()) {
            fake.scripts.set(p, { record: async (_r, commit) => {
              active += 1;
              most = Math.max(most, active);
              await new Promise((r) => setTimeout(r, 2));
              active -= 1;
              if (i === 0) throw new Error('a bug in one intent');
              return commit();
            } });
          }
          const recorded = () => new Set(fake.calls.filter((c) => c.call === 'record' && payments.includes(c.paymentId)).map((c) => c.paymentId)).size;
          await shadow.drainOnce();
          expect(recorded()).toBe(20);
          await shadow.drainOnce();
          expect([recorded(), most]).toEqual([25, 1]);
          expect(await count(`SELECT count(*) AS n FROM reliance_work w JOIN reliance_intent i ON i.id = w."intentId" WHERE i."paymentId" = ANY ($1::uuid[]) AND w."closedReason" = 'acknowledged'`, [payments])).toBe(24);
        });

        it('NEGATIVE CONTROL: both effects are identical with the shadow off, healthy, refused by Payment in every way, failing, unable to write, and locked out of its own tables', async () => {
          const outcomeOf = async (disputeId: string) => ({
            losses: (await admin.query(`SELECT kind, amount::int, currency, "companyId" FROM financial_loss WHERE "disputeId" = $1`, [disputeId])).rows,
            obligations: (await admin.query(`SELECT status, "baseAmount"::int AS base, currency, "companyId", "platformId" FROM recovery_obligation WHERE "disputeId" = $1`, [disputeId])).rows,
            attestations: (await admin.query(`SELECT a.effect, a."evidenceVersion", cardinality(a."clearRelays") AS relays, billing_loss_effect_reliance_status(a.id) AS status FROM loss_effect_attestation a WHERE a."disputeId" = $1`, [disputeId])).rows,
            evidence: (await admin.query('SELECT answer, finality FROM loss_effect_reliance WHERE "disputeId" = $1', [disputeId])).rows,
            effects: (await admin.query('SELECT outcome, reason FROM dispute_loss_effect WHERE "disputeId" = $1', [disputeId])).rows,
            reviews: (await admin.query('SELECT reason FROM recovery_review WHERE "disputeId" = $1', [disputeId])).rows,
            refusals: (await admin.query('SELECT effect FROM loss_effect_freshness_refusal WHERE "disputeId" = $1', [disputeId])).rows,
            audits: (await admin.query(`SELECT o.name FROM outbox o WHERE o.payload->'resource'->>'id' IN (SELECT id::text FROM financial_loss WHERE "disputeId" = $1 UNION ALL SELECT id::text FROM recovery_obligation WHERE "disputeId" = $1) ORDER BY 1`, [disputeId])).rows,
          });
          /** Both real writers, with `during` started first and still running while they decide and commit. */
          const run = async (during: () => Promise<unknown>, script?: Script) => {
            const d = await directLoss();
            const a = await assistedLossOf();
            if (script) for (const p of [d.paymentId, a.paymentId]) fake.scripts.set(p, script);
            const shadowing = during();
            await reconciliation().drainOnce();
            expect(await recovery().visit(a.disputeId)).toBe('opened');
            await shadowing;
            const atCommit = [await outcomeOf(d.disputeId), await outcomeOf(a.disputeId)];
            await shadow2.drainOnce().catch(() => undefined); // the shadow's own handling of these two effects, whatever happens to it
            const after = [await outcomeOf(d.disputeId), await outcomeOf(a.disputeId)];
            expect(after).toEqual(atCommit); // nothing the shadow did afterwards changed anything financial
            return { outcome: after, payments: [d.paymentId, a.paymentId], disputes: [d.disputeId, a.disputeId] };
          };
          await started();
          const off = (await run(async () => undefined, { capability: 'not_advertised' })).outcome;
          expect([off[0]!.losses.length, off[0]!.audits.length, off[1]!.obligations.length, off[1]!.audits.length, off[0]!.evidence.length]).toEqual([1, 1, 1, 1, 1]); // the control really wrote both effects
          const pass = () => shadow.drainOnce();
          const failures: Script[] = [
            {}, ...(['not_advertised', 'unknown_version', 'denied', 'not_found', 'temporary', 'unrecognized'] as const).map((capability): Script => ({ capability })),
            ...([{ kind: 'conflict' }, { kind: 'not_clean', reason: 'refund_evidence' }, { kind: 'not_clean', reason: 'attempt_live' }, { kind: 'denied' }, { kind: 'not_found' }, { kind: 'temporary' },
              { kind: 'unrecognized' }] as RelianceRecordResult[]).map((r): Script => ({ record: async () => r })),
            { record: async () => { throw new Error('the client broke'); } }, { used: async () => ({ kind: 'conflict' }) }, { used: async () => { throw new Error('the client broke'); } },
          ];
          for (const [i, script] of failures.entries()) {
            const r = await run(pass, script);
            expect(r.outcome, `failure ${i}`).toEqual(off);
            for (const p of r.payments) expect(fake.of(p).length, `failure ${i} was really exercised`).toBeGreaterThan(0);
          }
          // every write to every shadow table fails
          await admin.query(`CREATE FUNCTION p1_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected: the shadow cannot write'; END $$`);
          for (const table of TABLES) await admin.query(`CREATE TRIGGER zz_p1_refuse BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION p1_refuse()`);
          try {
            const r = await run(() => shadow.drainOnce().catch(() => undefined));
            expect(r.outcome).toEqual(off);
            expect(await intentOf(r.disputes[0]!)).toBeUndefined(); // it really could not write
          } finally {
            for (const table of TABLES) await admin.query(`DROP TRIGGER zz_p1_refuse ON ${table}`);
            await admin.query('DROP FUNCTION p1_refuse()');
          }
          // every shadow table is locked exclusively while both effects are written
          const locker = await admin.connect();
          try {
            await locker.query('BEGIN');
            await locker.query(`LOCK TABLE ${TABLES.join(', ')} IN ACCESS EXCLUSIVE MODE`);
            let lockedOut: Row | null = null;
            const r = await run(() => shadow.drainOnce().catch((e: unknown) => { lockedOut = e as Row; }));
            expect(r.outcome).toEqual(off);
            expect(lockedOut).toMatchObject({ code: '55P03' }); // lock_timeout: it gave up by itself
          } finally {
            await locker.query('ROLLBACK');
            locker.release();
          }
        }, 180_000);

        it('a settlement\'s row locks never hold the shadow, and the shadow\'s role cannot lock or write a financial row at all', async () => {
          const x = await assisted();
          const d = await direct();
          const c = await admin.connect();
          try {
            await c.query('BEGIN');
            await c.query('SELECT 1 FROM recovery_obligation WHERE "disputeId" = $1 FOR UPDATE', [x.disputeId]);
            await c.query('SELECT 1 FROM financial_loss WHERE "disputeId" = $1 FOR UPDATE', [d.disputeId]);
            await c.query('SELECT 1 FROM payment_dispute_loss WHERE "disputeId" = ANY ($1::uuid[]) FOR UPDATE', [[x.disputeId, d.disputeId]]);
            await shadow.drainOnce();
            for (const y of [x, d]) expect((await workOf(y.disputeId)).closedReason).toBe('acknowledged'); // derived and sent while every row was locked
          } finally {
            await c.query('ROLLBACK');
            c.release();
          }
          for (const table of ['financial_loss', 'recovery_obligation', 'loss_effect_attestation', 'payment_dispute_loss']) {
            for (const sql of [`SELECT 1 FROM ${table} LIMIT 1 FOR UPDATE`, `SELECT 1 FROM ${table} LIMIT 1 FOR SHARE`, `SELECT 1 FROM ${table} LIMIT 1 FOR KEY SHARE`, `DELETE FROM ${table}`]) {
              await expect(dbs[0]!.query(sql), sql).rejects.toMatchObject({ code: '42501' });
            }
          }
          // + P2b: it writes its reviews' audit intents (INSERT, and SELECT on `id` only for ON CONFLICT (id)); it still cannot read, change or delete any event
          for (const sql of ['SELECT payload FROM outbox LIMIT 1', 'SELECT name FROM outbox LIMIT 1', `UPDATE outbox SET attempts = attempts`, 'DELETE FROM outbox']) {
            await expect(dbs[0]!.query(sql), sql).rejects.toMatchObject({ code: '42501' });
          }
        });

        it('the database keeps every record: only the dispute and effect are supplied, answers belong to their own request, closed work and first requests never change, nothing is deleted', async () => {
          const x = await direct();
          const y = await direct();
          fake.scripts.set(y.paymentId, { capability: 'not_advertised' });
          await shadow.drainOnce();
          const [xi, yi] = [(await intentOf(x.disputeId)).id as string, (await intentOf(y.disputeId)).id as string];
          const refused = async (sql: string, params: unknown[], expected: Row) => expect(admin.query(sql, params), sql).rejects.toMatchObject(expected);
          for (const [column, value] of [['id', randomUUID()], ['"companyId"', OTHER_COMPANY], ['"paymentId"', x.paymentId], ['basis', 'derived'], ['"attestationId"', randomUUID()], ['attempts', '{}'], ['"effectAt"', '2026-01-01']]) {
            await refused(`INSERT INTO reliance_intent ("disputeId", effect, ${column}) VALUES ($1, 'direct_chargeback_write_off', $2)`, [randomUUID(), value], { constraint: 'reliance_intent_supplied' });
          }
          await refused(`INSERT INTO reliance_intent ("disputeId", effect) VALUES ($1, 'direct_chargeback_write_off')`, [x.disputeId], { constraint: 'reliance_intent_once' });
          const answerSql = `INSERT INTO reliance_answer ("intentId", "relianceId", "evaluatedAt", "validUntil", attempts) VALUES ($1, gen_random_uuid(), now(), now(), $2::jsonb)`;
          await refused(answerSql, [yi, JSON.stringify([{ refundAttemptId: y.relay }])], { constraint: 'reliance_answer_intent' }); // no request was ever started
          await admin.query('UPDATE reliance_work SET "firstRequestStartedAt" = $2 WHERE "intentId" = $1', [yi, '2020-01-01']);
          expect(((await workOf(y.disputeId)).firstRequestStartedAt as Date).getFullYear()).toBeGreaterThan(2020); // the database's clock, never the caller's
          await refused(answerSql, [yi, JSON.stringify([{ refundAttemptId: x.relay }])], { constraint: 'reliance_answer_intent' }); // another intent's attempts
          await refused(`UPDATE reliance_work SET "firstRequestStartedAt" = NULL WHERE "intentId" = $1`, [yi], { constraint: 'reliance_work_immutable' });
          await refused(`UPDATE reliance_work SET "firstRequestStartedAt" = now() WHERE "intentId" = $1`, [yi], { constraint: 'reliance_work_immutable' });
          await refused(`UPDATE reliance_work SET "nextAt" = now() - interval '1 day' WHERE "intentId" = $1`, [yi], { constraint: 'reliance_work_immutable' });
          await refused(`UPDATE reliance_work SET "closedReason" = 'acknowledged' WHERE "intentId" = $1`, [yi], { constraint: 'reliance_work_acknowledged' });
          await refused(`INSERT INTO reliance_outcome_ack ("intentId", "relianceId", "outcomeAcceptedAt") SELECT $1, "relianceId", now() FROM reliance_answer WHERE "intentId" = $2`, [yi, xi], { constraint: 'reliance_outcome_ack_answer' });
          for (const sql of [`UPDATE reliance_work SET "closedReason" = NULL WHERE "intentId" = $1`, `UPDATE reliance_work SET tries = tries + 1 WHERE "intentId" = $1`]) await refused(sql, [xi], { constraint: 'reliance_work_immutable' });
          await refused(`INSERT INTO reliance_observation ("intentId", step, class, hour) VALUES ($1, 'record', 'temporary', now())`, [xi], { constraint: 'reliance_observation_supplied' });
          await refused(`INSERT INTO reliance_observation ("intentId", step, class) VALUES ($1, 'record', 'free text')`, [xi], { constraint: 'reliance_observation_class' });
          for (const table of TABLES) {
            for (const sql of [`DELETE FROM ${table}`, `TRUNCATE ${table} CASCADE`, ...(table === 'reliance_work' ? [] : [`UPDATE ${table} SET ${table === 'reliance_shadow_start' ? 'singleton = singleton' : table === 'reliance_intent' ? 'id = id' : '"intentId" = "intentId"'}`])]) {
              await refused(sql, [], { code: '23514' });
              await expect(dbs[0]!.query(sql), sql).rejects.toMatchObject({ code: '42501' });
            }
          }
          await expect(dbs[0]!.query(`UPDATE reliance_work SET "intentId" = "intentId"`)).rejects.toMatchObject({ code: '42501' }); // only its progress columns
        });

        it('isolation (source and catalog): nothing financial imports, reads or is touched by the shadow, and no foreign key or trigger reaches an existing table', async () => {
          const src = fileURLToPath(new URL('../src', import.meta.url));
          const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
          const text = (f: string) => readFileSync(join(src, f), 'utf8');
          const inside = (f: string) => f.startsWith('reliance-shadow/');
          // + P2b: the payment-event consumer finds the invalidation service (EVT-11), OPTIONALLY; it is the only other importer
          expect(files.filter((f) => !inside(f) && /reliance-shadow|RelianceShadow|PAYMENT_RELIANCE_CLIENT/.test(text(f)))).toEqual(['app.module.ts', 'payment-integration/payment-event-consumer.ts']);
          expect(text('payment-integration/payment-event-consumer.ts')).toMatch(/@Optional\(\) @Inject\(RelianceInvalidationService\)/);
          expect(files.filter((f) => !inside(f) && new RegExp(`\\b(${TABLES.join('|')})\\b|relianceContractVersion`).test(text(f)))).toEqual([]);
          const imports = files.filter(inside).flatMap((f) => [...text(f).matchAll(/from '(\.\.\/[^']+)'/g)].map((m) => m[1]!));
          // the latter for two constant lists only; + P2b: the audit writer, the actor type, the Owner guard and authority, errors and messages (BIL-36). No financial service.
          expect([...new Set(imports)].sort()).toEqual(['../audit/billing-audit.js', '../config/billing-config.js', '../config/billing-config.token.js', '../domain/actors.js',
            '../domain/errors.js', '../messages.js', '../platforms/owner-authority.client.js', '../refunds/payment-refund-client.js', '../refunds/refund-owner.guard.js']);
          expect(text('reliance-shadow/payment-reliance-client.ts')).toMatch(/import \{ PAYMENT_CERTIFICATE_STATUSES, PAYMENT_FINALITY_BASES \} from '\.\.\/refunds/);
          expect(files.filter((f) => inside(f) && /FinancialWorkerGate|ReadinessRegistry\b(?!:)/.test(text(f).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')))).toEqual([]);
          const q = async (sql: string) => (await admin.query(sql, [TABLES])).rows.map((r: Row) => r.n as string);
          expect(await q(`SELECT p.proname AS n FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosrc ~ ('\\m(' || array_to_string($1::text[], '|') || ')\\M') ORDER BY 1`))
            .toEqual(['billing_reliance_answer_guard', 'billing_reliance_intent_guard', 'billing_reliance_intent_work', 'billing_reliance_review_guard' /* + P2b: derives a review's scope from its intent */, 'billing_reliance_work_guard']);
          expect(await q(`SELECT DISTINCT conrelid::regclass::text || '>' || confrelid::regclass::text AS n FROM pg_constraint WHERE contype = 'f'
            AND (conrelid::regclass::text = ANY ($1) OR confrelid::regclass::text = ANY ($1)) ORDER BY 1`))
            .toEqual(['reliance_answer>reliance_intent', 'reliance_event_unmatched>reliance_intent' /* + P2b */, 'reliance_invalidation>reliance_answer' /* + P2b */,
              'reliance_observation>reliance_intent', 'reliance_outcome_ack>reliance_answer', 'reliance_watch>reliance_answer' /* + P2b */, 'reliance_work>reliance_intent']); // shadow tables only
          expect(await q(`SELECT DISTINCT t.tgrelid::regclass::text AS n FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
            WHERE NOT t.tgisinternal AND (p.proname LIKE 'billing_reliance_%' OR t.tgname LIKE 'reliance_%') AND t.tgrelid::regclass::text <> ALL ($1)
              AND t.tgrelid::regclass::text <> ALL (ARRAY['reliance_invalidation', 'reliance_review', 'reliance_watch', 'reliance_watch_observation', 'reliance_event_unmatched'])`)).toEqual([]); // + P2b's own tables
        });

        it('off by default and refused in production; when enabled it runs beside the application, with its own pool, and cannot make it unready', async () => {
          expect(() => t.app.get(RelianceShadowService, { strict: false })).toThrow(); // this suite's whole application: no shadow
          const config = t.app.get<BillingConfig>(BILLING_CONFIG, { strict: false });
          expect(config.relianceShadow).toBe(false);
          for (const c of [config, { ...config, isProduction: true, relianceShadow: true }, { ...config, isProduction: true }]) expect(RelianceShadowModule.register(c)).toEqual({ module: RelianceShadowModule });
          const enabled = RelianceShadowModule.register({ ...config, relianceShadow: true });
          // + P2b: the Owner's read (BIL-36), its guard and Owner authority, and the invalidation service, exported (global) for the EVT-11 consumer only
          expect([enabled.providers!.length, enabled.exports, enabled.controllers, enabled.imports, enabled.global]).toEqual([7, [RelianceInvalidationService], [RelianceReviewController], undefined, true]);
          const on = await createTestApp({ databaseUrl: db.url, env: { BILLING_RELIANCE_SHADOW: 'true' }, paymentRelianceClient: fake });
          try {
            const own = on.app.get<DbService>(RELIANCE_SHADOW_DB, { strict: false });
            const main = on.app.get(DbService, { strict: false });
            expect([own === main, own.poolMax, on.app.get(RelianceShadowService, { strict: false }) instanceof RelianceShadowService]).toEqual([false, 1, true]);
            vi.spyOn(own, 'query').mockRejectedValue(new Error('the shadow\'s database is down'));
            vi.spyOn(own, 'tx').mockRejectedValue(new Error('the shadow\'s database is down'));
            vi.spyOn(own, 'ping').mockRejectedValue(new Error('the shadow\'s database is down'));
            await expect(on.app.get(RelianceShadowService, { strict: false }).drainOnce()).rejects.toThrow('down');
            await request(on.app.getHttpServer()).get('/ready').expect(200);
          } finally {
            vi.restoreAllMocks();
            await on.app.close();
          }
        });
        // ─── Core V2 R3-F2 M4b P2b (migration 0062; register BIL-36, EVT-11): NON-FINANCIAL invalidation reviews ───
        describe('R3-F2 M4b P2b: invalidations, non-financial reviews and the PAY-19 backstop (no financial authority)', () => {
          const REASONS = ['certificate_revoked', 'registry_ineligible', 'certificate_expired', 'certificate_inconsistent', 'scope_changed', 'refund_evidence', 'refund_payout_verified'] as const;
          const KIND: Record<string, string> = { certificate_revoked: 'review', registry_ineligible: 'review', certificate_expired: 'note', certificate_inconsistent: 'review',
            scope_changed: 'review', refund_evidence: 'review', refund_payout_verified: 'money_movement' };
          /** An acknowledged direct write-off: its intent, its stored PAY-17 answer and its watch. */
          const answered = async () => {
            const x = await direct();
            await shadow.drainOnce();
            const i = await intentOf(x.disputeId);
            const a = await answerOf(x.disputeId);
            expect((await workOf(x.disputeId)).closedReason).toBe('acknowledged');
            return { ...x, intentId: i.id as string, relianceId: a.relianceId as string };
          };
          const stated = (reason: string, over: Partial<StatedInvalidation> = {}): StatedInvalidation => ({ invalidationId: randomUUID(), reason: reason as StatedInvalidation['reason'],
            detail: 'refund_fact', statedAt: null, observedAt: '2026-12-02T10:00:00.000Z', ...over });
          const event = (x: { intentId: string; relianceId: string; paymentId: string; disputeId: string }, i: StatedInvalidation, over: Row = {}): Row => ({
            invalidationId: i.invalidationId, relianceId: x.relianceId, intentId: x.intentId, producer: 'billing-service', paymentId: x.paymentId, disputeId: x.disputeId,
            effect: 'direct_chargeback_write_off', reason: i.reason, detail: i.detail, statedAt: i.statedAt, observedAt: i.observedAt, liveMode: false, ...over });
          const reviewsOf = async (intentId: string) => (await admin.query(`SELECT r.reason, r.kind, v.source FROM reliance_review r JOIN reliance_invalidation v USING ("intentId", reason)
            WHERE r."intentId" = $1 ORDER BY r.reason`, [intentId])).rows as Row[];
          const audits = async (intentId: string) => count(`SELECT count(*) AS n FROM outbox WHERE name = 'audit.reliance_review.opened' AND payload->'changes'->>'intent_id' = $1`, [intentId]);
          const watchOf = (intentId: string) => one('SELECT * FROM reliance_watch WHERE "intentId" = $1', [intentId]);
          const dueWatch = (intentId: string) => backdate(intentId, `UPDATE reliance_watch SET "nextAt" = now() - interval '1 second' WHERE "intentId" = $1`);
          const watchObserved = async (intentId: string) => (await admin.query(`SELECT DISTINCT class FROM reliance_watch_observation WHERE "intentId" = $1 ORDER BY 1`, [intentId])).rows.map((r: Row) => r.class as string);
          /** Every table but the shadow's own and the outbox, as one digest per table: no financial row may change. */
          const financial = async () => {
            const tables = (await admin.query(`SELECT c.relname AS n FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
              AND c.relname NOT LIKE 'reliance\\_%' AND c.relname NOT IN ('outbox', 'outbox_published', 'payment_event_origin', 'inbox') ORDER BY 1`)).rows.map((r: Row) => r.n as string);
            const d: Record<string, string> = {};
            for (const n of tables) d[n] = (await one(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS d FROM "${n}" x`)).d as string;
            return d;
          };
          const quietWatches = () => admin.query(`UPDATE reliance_watch SET "nextAt" = now() + interval '1 day' WHERE "closedReason" IS NULL AND "nextAt" <= now()`);

          it('EVT-11: each reason is stored once with its D4 kind (review, money_movement, an expiry a note); audit only for reviews; a replay changes nothing; a different statement is a conflict', async () => {
            const x = await answered();
            const sent = REASONS.map((r) => stated(r));
            for (const [n, i] of sent.entries()) expect(await invalidations.consume(event(x, i), `evt-${n}-${randomUUID()}`)).toBe('stored');
            expect(await reviewsOf(x.intentId)).toEqual([...REASONS].sort().map((reason) => ({ reason, kind: KIND[reason], source: 'event' })));
            expect(await audits(x.intentId)).toBe(6); // every reason but the expiry note
            const audit = await one(`SELECT payload FROM outbox WHERE name = 'audit.reliance_review.opened' AND payload->'changes'->>'reason' = 'refund_payout_verified' AND payload->'changes'->>'intent_id' = $1`, [x.intentId]);
            expect(audit.payload.changes).toEqual({ intent_id: x.intentId, reason: 'refund_payout_verified', kind: 'money_movement', dispute_id: x.disputeId, effect: 'direct_chargeback_write_off' });
            for (const i of sent) expect(await invalidations.consume(event(x, i), `evt-replay-${randomUUID()}`)).toBe('duplicate');
            expect(await invalidations.consume(event(x, { ...sent[0]!, detail: 'other' }), `evt-${randomUUID()}`)).toBe('conflict');
            expect(await invalidations.consume(event(x, { ...sent[0]!, invalidationId: randomUUID() }), `evt-${randomUUID()}`)).toBe('conflict'); // one per reason
            expect([await count('SELECT count(*) AS n FROM reliance_invalidation WHERE "intentId" = $1', [x.intentId]), await audits(x.intentId)]).toEqual([7, 6]);
            expect((await one(`SELECT detail FROM reliance_invalidation WHERE "invalidationId" = $1`, [sent[0]!.invalidationId])).detail).toBe('refund_fact'); // never overwritten
          });

          it('EVT-11 refusals: malformed, live mode, another producer, an unknown intent, another payment or reliance are refused and store nothing', async () => {
            const x = await answered();
            const i = stated('scope_changed');
            for (const over of [{ liveMode: true }, { producer: 'other-service' }, { reason: 'made_up' }, { detail: 'Not A Code' }, { observedAt: '2026-02-30T10:00:00.000Z' }, { effect: 'other' }]) {
              expect(await invalidations.consume(event(x, i, over), `evt-${randomUUID()}`), JSON.stringify(over)).toBe('malformed');
            }
            expect(await invalidations.consume(event(x, i, { intentId: randomUUID() }), `evt-${randomUUID()}`)).toBe('unknown_intent');
            expect(await invalidations.consume(event(x, i, { paymentId: randomUUID() }), `evt-${randomUUID()}`)).toBe('binding_mismatch');
            expect(await invalidations.consume(event(x, i, { relianceId: randomUUID() }), `evt-${randomUUID()}`)).toBe('binding_mismatch');
            expect(await count('SELECT count(*) AS n FROM reliance_invalidation WHERE "intentId" = $1', [x.intentId])).toBe(0);
          });

          it('an event before Billing stored the PAY-17 answer is recorded as unmatched (deferred); the backstop reads it from PAY-19 once the answer is stored', async () => {
            await started();
            const d = await directLoss();
            await reconciliation().drainOnce();
            fake.scripts.set(d.paymentId, { record: async () => ({ kind: 'temporary' }) }); // Payment recorded it; Billing lost the answer
            await shadow.drainOnce();
            const i = await intentOf(d.disputeId);
            expect(await count('SELECT count(*) AS n FROM reliance_answer WHERE "intentId" = $1', [i.id])).toBe(0);
            const relianceId = randomUUID();
            const s = stated('refund_payout_verified');
            const eventId = `evt-${randomUUID()}`;
            expect(await invalidations.consume(event({ intentId: i.id as string, relianceId, paymentId: d.paymentId, disputeId: d.disputeId }, s), eventId)).toBe('deferred');
            expect(await one('SELECT "intentId", "relianceId", reason FROM reliance_event_unmatched WHERE "eventId" = $1', [eventId])).toEqual({ intentId: i.id, relianceId, reason: s.reason });
            fake.scripts.set(d.paymentId, { record: async (_r, commit) => { const r = commit(); return r.kind === 'recorded' ? { kind: 'recorded', answer: { ...r.answer, relianceId } } : r; } });
            await due(d.disputeId);
            await shadow.drainOnce(); // the answer is stored now, with its watch
            fake.reads.set(relianceId, () => ({ kind: 'read', invalidations: [s], monitoring: { state: 'active', closedReason: null, closedAt: null } }));
            await dueWatch(i.id as string);
            await shadow.drainOnce();
            expect(await reviewsOf(i.id as string)).toEqual([{ reason: 'refund_payout_verified', kind: 'money_movement', source: 'reread' }]);
          });

          it('the PAY-19 backstop recovers a lost event; the event and the re-read of the same statement are one row, one review, one audit', async () => {
            const x = await answered();
            const s = [stated('registry_ineligible'), stated('certificate_expired')];
            fake.reads.set(x.relianceId, () => ({ kind: 'read', invalidations: s, monitoring: { state: 'active', closedReason: null, closedAt: null } }));
            await quietWatches();
            await dueWatch(x.intentId);
            await shadow.drainOnce();
            expect(await reviewsOf(x.intentId)).toEqual([{ reason: 'certificate_expired', kind: 'note', source: 'reread' }, { reason: 'registry_ineligible', kind: 'review', source: 'reread' }]);
            for (const i of s) expect(await invalidations.consume(event(x, i), `evt-${randomUUID()}`)).toBe('duplicate'); // the late event: nothing new
            await dueWatch(x.intentId);
            await shadow.drainOnce();
            expect([await count('SELECT count(*) AS n FROM reliance_review WHERE "intentId" = $1', [x.intentId]), await audits(x.intentId)]).toEqual([2, 1]);
            expect((await watchOf(x.intentId))).toMatchObject({ paymentState: 'active', closedReason: null });
          });

          it('the watch closes ONLY when Payment says closed; awaiting_outcome stays unresolved (24 h cadence, never closed); failures are observations, never "nothing"', async () => {
            const x = await answered();
            await quietWatches();
            const pace = async () => Math.round(((await watchOf(x.intentId)).nextAt.getTime() - Date.now()) / 3_600_000);
            const step = async (r: RelianceReadResult) => { fake.reads.set(x.relianceId, () => r); await dueWatch(x.intentId); await shadow.drainOnce(); };
            for (const kind of ['temporary', 'denied', 'not_found', 'unrecognized'] as const) {
              await step({ kind });
              expect([(await watchOf(x.intentId)).closedReason, await pace()]).toEqual([null, 0]); // RETRY_MINUTES
            }
            await step({ kind: 'not_advertised' }); // a Payment that does not evaluate: never read as "no invalidation"
            expect([(await watchOf(x.intentId)).closedReason, await pace()]).toEqual([null, AWAITING_REREAD_HOURS]);
            await step({ kind: 'read', invalidations: [], monitoring: { state: 'awaiting_outcome', closedReason: null, closedAt: null } });
            expect([(await watchOf(x.intentId)).paymentState, (await watchOf(x.intentId)).closedReason, await pace()]).toEqual(['awaiting_outcome', null, AWAITING_REREAD_HOURS]);
            expect(await watchObserved(x.intentId)).toEqual(['denied', 'not_advertised', 'not_found', 'temporary', 'unrecognized']);
            const last = stated('scope_changed');
            await step({ kind: 'read', invalidations: [last], monitoring: { state: 'closed', closedReason: 'horizon', closedAt: '2027-04-01T00:00:00.000Z' } });
            const w = await watchOf(x.intentId);
            expect([w.paymentState, w.closedReason, w.closedAt !== null]).toEqual(['closed', 'payment_closed', true]);
            expect(await reviewsOf(x.intentId)).toEqual([{ reason: 'scope_changed', kind: 'review', source: 'reread' }]); // stored with the close, same transaction
            const reads = fake.readCalls.length;
            await dueWatch(x.intentId).catch(() => undefined);
            await shadow.drainOnce();
            expect(fake.readCalls.length).toBe(reads); // a closed watch is never read again
          });

          it('mixed Payment versions: without exactly relianceInvalidationVersion 1, PAY-19 is not read and the watch stays open (an observation, never "nothing")', async () => {
            const x = await answered();
            await quietWatches();
            fake.reads.set(x.relianceId, () => ({ kind: 'read', invalidations: [stated('scope_changed')], monitoring: { state: 'closed', closedReason: 'horizon', closedAt: '2027-04-01T00:00:00.000Z' } }));
            for (const cap of ['unknown_version', 'not_advertised', 'temporary', 'not_found'] as const) {
              fake.invalidationSupport.set(x.paymentId, cap);
              await dueWatch(x.intentId);
              await shadow.drainOnce();
              expect(fake.readCalls, cap).toEqual([]); // PAY-19's fields alone are never trusted as support
            }
            expect([(await watchOf(x.intentId)).closedReason, await watchObserved(x.intentId)]).toEqual([null, ['not_advertised', 'not_found', 'temporary', 'unknown_version']]);
            expect(await count('SELECT count(*) AS n FROM reliance_invalidation WHERE "intentId" = $1', [x.intentId])).toBe(0);
            fake.invalidationSupport.delete(x.paymentId); // an instance with exactly 1: read, stored, and only now closed
            await dueWatch(x.intentId);
            await shadow.drainOnce();
            expect([(await watchOf(x.intentId)).closedReason, (await reviewsOf(x.intentId)).map((r) => r.reason)]).toEqual(['payment_closed', ['scope_changed']]);
          });

          it('a contradicting re-read is a conflict observation and never closes the watch', async () => {
            const x = await answered();
            await quietWatches();
            const s = stated('refund_evidence');
            expect(await invalidations.consume(event(x, s), `evt-${randomUUID()}`)).toBe('stored');
            fake.reads.set(x.relianceId, () => ({ kind: 'read', invalidations: [{ ...s, detail: 'different' }], monitoring: { state: 'closed', closedReason: 'horizon', closedAt: '2027-04-01T00:00:00.000Z' } }));
            await dueWatch(x.intentId);
            await shadow.drainOnce();
            expect([(await watchOf(x.intentId)).closedReason, await watchObserved(x.intentId)]).toEqual([null, ['conflict']]);
          });

          it('a stale backstop claim, superseded by another instance while its read was in flight, writes nothing (fenced on its try)', async () => {
            const x = await answered();
            await quietWatches();
            const lateStatement = stated('scope_changed');
            let calls = 0;
            fake.reads.set(x.relianceId, async () => {
              calls += 1;
              if (calls === 1) { // the first instance's read: meanwhile its claim is superseded and the other instance re-reads (nothing stated, still active)
                await dueWatch(x.intentId);
                await shadow2.drainOnce();
                return { kind: 'read', invalidations: [lateStatement], monitoring: { state: 'closed', closedReason: 'horizon', closedAt: '2027-04-01T00:00:00.000Z' } };
              }
              return { kind: 'read', invalidations: [], monitoring: { state: 'active', closedReason: null, closedAt: null } };
            });
            await dueWatch(x.intentId);
            await shadow.drainOnce();
            expect(calls).toBe(2);
            expect(await count('SELECT count(*) AS n FROM reliance_invalidation WHERE "intentId" = $1', [x.intentId])).toBe(0); // the stale answer is never stored
            expect(await watchOf(x.intentId)).toMatchObject({ paymentState: 'active', closedReason: null, tries: 2 }); // nor does it close the watch
          });

          it('two instances racing the backstop and the event path state each reason once, review once and audit once', async () => {
            const xs = [await answered(), await answered(), await answered()];
            await quietWatches();
            for (const x of xs) {
              const s = [stated('scope_changed'), stated('refund_payout_verified')];
              fake.reads.set(x.relianceId, () => ({ kind: 'read', invalidations: s, monitoring: { state: 'active', closedReason: null, closedAt: null } }));
              await dueWatch(x.intentId);
              await invalidations.consume(event(x, s[1]!), `evt-${randomUUID()}`);
            }
            await Promise.all([shadow.drainOnce(), shadow2.drainOnce()]);
            for (const x of xs) {
              expect((await reviewsOf(x.intentId)).map((r) => r.reason)).toEqual(['refund_payout_verified', 'scope_changed']);
              expect(await audits(x.intentId)).toBe(2);
            }
          });

          it('no financial table changes: consumption, re-reads and reviews write only the shadow\'s tables and the outbox; an existing exposure case is linked, never touched', async () => {
            const x = await answered();
            await quietWatches();
            const before = await financial();
            await invalidations.consume(event(x, stated('refund_payout_verified')), `evt-${randomUUID()}`);
            fake.reads.set(x.relianceId, () => ({ kind: 'read', invalidations: [stated('refund_evidence')], monitoring: { state: 'awaiting_outcome', closedReason: null, closedAt: null } }));
            await dueWatch(x.intentId);
            await shadow.drainOnce();
            expect(await financial()).toEqual(before);
            expect(await count('SELECT count(*) AS n FROM reliance_review WHERE "intentId" = $1', [x.intentId])).toBe(2);
          });

          it('BIL-36: the Owner\'s Company only, bounded and keyset-paged; a money movement links the existing exposure case live; no write route; Platform checked live', async () => {
            const x = await answered();
            await invalidations.consume(event(x, stated('refund_payout_verified')), `evt-${randomUUID()}`);
            await invalidations.consume(event(x, stated('certificate_expired')), `evt-${randomUUID()}`);
            const on = await createTestApp({ databaseUrl: db.url, env: { BILLING_RELIANCE_SHADOW: 'true' }, paymentRelianceClient: fake, relianceShadowWorker: false,
              ownerAuthority: new HttpOwnerAuthority({ baseUrl: auth.url }) });
            try {
              const get = (bearer: string, query = '') => send(request(on.app.getHttpServer()).get(`/billing/admin/reliance-reviews${query}`), bearer, null);
              const mine = ((await get('owner-tok', '?limit=50').expect(200)).body.items as Row[]).filter((r) => r.intentId === x.intentId);
              expect(mine.map((r) => [r.reason, r.kind, r.exposureCaseId, r.paymentMonitoring]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([['certificate_expired', 'note', null, null], ['refund_payout_verified', 'money_movement', null, null]]);
              expect(Object.keys(mine[0]!).sort()).toEqual(['detail', 'disputeId', 'effect', 'exposureCaseId', 'id', 'intentId', 'kind', 'observedAt', 'openedAt', 'paymentId',
                'paymentMonitoring', 'platformId', 'reason', 'receivedAt', 'source', 'statedAt']); // no amount, no figure, no fact
              const caseId = randomUUID(); // LABELLED FIXTURE (triggers off): the existing exposure handling opened its case; P2b never writes one
              await backdate(caseId, `INSERT INTO reconciliation_case (id, "caseType", "evidenceKey", "companyId", "paymentId", detail) VALUES ($1, 'chargeback_refund_exposure', $2, $3, $4, 'refund_money_verified')`,
                [x.disputeId, COMPANY, x.paymentId]);
              const linked = ((await get('owner-tok', '?kind=money_movement&limit=50').expect(200)).body.items as Row[]).filter((r) => r.intentId === x.intentId);
              expect(linked.map((r) => r.exposureCaseId)).toEqual([caseId]);
              expect(((await get('foreign-owner-tok', '?limit=50').expect(200)).body.items as Row[]).filter((r) => r.intentId === x.intentId)).toEqual([]);
              // LABELLED FIXTURE (triggers off): the note on a Platform this Owner cannot access (as an obligation's would be) is hidden; paging still moves past it
              await backdate(x.intentId, `UPDATE reliance_review SET "platformId" = $2 WHERE "intentId" = $1 AND reason = 'certificate_expired'`, [randomUUID()]);
              expect(((await get('owner-tok', '?limit=50').expect(200)).body.items as Row[]).filter((r) => r.intentId === x.intentId).map((r) => r.reason)).toEqual(['refund_payout_verified']);
              for (const q of ['?limit=51', '?limit=0', '?kind=other', '?after=x']) await get('owner-tok', q).expect(400);
              await get('operator-tok').expect(403);
              // keyset paging, one row a page: the rows are ordered by their random id and the live Platform check applies AFTER the page is cut, so a
              // full page of a hidden row is legitimately EMPTY with a cursor (paging moves past it). Walk every page: each is full (a cursor) until the
              // last; every visible row appears exactly once, in id order; the hidden note never appears.
              const visibleId = mine.find((r) => r.reason === 'refund_payout_verified')!.id as string;
              const hiddenId = mine.find((r) => r.reason === 'certificate_expired')!.id as string;
              const seen: string[] = [];
              let pages = 0;
              let emptyPages = 0;
              for (let after: string | null = null, first = true; first || after !== null; first = false) {
                const page = (await get('owner-tok', `?limit=1${after ? `&after=${after}` : ''}`).expect(200)).body as { items: Row[]; next: string | null };
                expect(page.items.length).toBeLessThanOrEqual(1);
                if (page.items.length === 0 && page.next !== null) emptyPages += 1;
                seen.push(...page.items.map((r) => r.id as string));
                expect(page.next === null || typeof page.next === 'string').toBe(true);
                if (page.next !== null) expect(page.next > (after ?? '')).toBe(true); // the cursor always moves forward
                after = page.next;
                expect((pages += 1)).toBeLessThan(1000); // bounded
              }
              expect(new Set(seen).size).toBe(seen.length);
              expect([...seen].sort()).toEqual(seen);
              expect(seen).toContain(visibleId);
              expect(seen).not.toContain(hiddenId);
              expect(pages).toBeGreaterThanOrEqual(2); // the hidden note was paged past (an empty full page, or one shared with no other visible row)
              expect(emptyPages).toBeGreaterThanOrEqual(1);
              for (const method of ['post', 'put', 'patch', 'delete'] as const) expect((await send(request(on.app.getHttpServer())[method]('/billing/admin/reliance-reviews'), 'owner-tok', key())).status).toBe(404);
            } finally {
              await on.app.close();
            }
          });

          it('the database derives the kind (D4), the scope and the times; every record is append-only; a watch closes only on Payment\'s closed', async () => {
            const x = await answered();
            const refused = async (sql: string, params: unknown[], expected: Row) => expect(admin.query(sql, params), sql).rejects.toMatchObject(expected);
            await refused(`INSERT INTO reliance_invalidation ("intentId", "relianceId", "invalidationId", reason, detail, "observedAt", source, "receivedAt") VALUES ($1, $2, gen_random_uuid(), 'scope_changed', 'x', now(), 'reread', now())`,
              [x.intentId, x.relianceId], { constraint: 'reliance_invalidation_supplied' });
            await refused(`INSERT INTO reliance_invalidation ("intentId", "relianceId", "invalidationId", reason, detail, "observedAt", source) VALUES ($1, gen_random_uuid(), gen_random_uuid(), 'scope_changed', 'x', now(), 'reread')`,
              [x.intentId], { constraint: 'reliance_invalidation_answer' }); // only the reliance Billing holds
            await admin.query(`INSERT INTO reliance_invalidation ("intentId", "relianceId", "invalidationId", reason, detail, "observedAt", source) VALUES ($1, $2, gen_random_uuid(), 'certificate_expired', 'x', now(), 'reread')`,
              [x.intentId, x.relianceId]);
            await refused(`INSERT INTO reliance_review ("intentId", reason, kind) VALUES ($1, 'certificate_expired', 'review')`, [x.intentId], { constraint: 'reliance_review_supplied' });
            await admin.query(`INSERT INTO reliance_review ("intentId", reason) VALUES ($1, 'certificate_expired')`, [x.intentId]);
            expect(await one(`SELECT kind, "companyId", "disputeId" FROM reliance_review WHERE "intentId" = $1`, [x.intentId])).toEqual({ kind: 'note', companyId: COMPANY, disputeId: x.disputeId });
            await refused(`INSERT INTO reliance_review ("intentId", reason) VALUES ($1, 'scope_changed')`, [x.intentId], { constraint: 'reliance_review_invalidation' }); // a review needs its invalidation
            await refused(`UPDATE reliance_watch SET "closedReason" = 'payment_closed' WHERE "intentId" = $1`, [x.intentId], { constraint: 'reliance_watch_state' });
            await admin.query(`UPDATE reliance_watch SET "paymentState" = 'closed', "closedReason" = 'payment_closed' WHERE "intentId" = $1`, [x.intentId]);
            await refused(`UPDATE reliance_watch SET "nextAt" = now() WHERE "intentId" = $1`, [x.intentId], { constraint: 'reliance_watch_immutable' });
            for (const table of P2B_TABLES) {
              for (const sql of [`DELETE FROM ${table}`, `TRUNCATE ${table} CASCADE`, ...(table === 'reliance_watch' ? [] : [`UPDATE ${table} SET "intentId" = "intentId"`])]) {
                await refused(sql, [], { code: '23514' });
                await expect(dbs[0]!.query(sql), sql).rejects.toMatchObject({ code: '42501' });
              }
            }
            await expect(dbs[0]!.query(`UPDATE reliance_watch SET "closedAt" = now()`)).rejects.toMatchObject({ code: '42501' }); // only its progress columns
          });
        });
      });

      // ─── Core V2 R3-F2 B-1c (migration 0058): durable, observation-only history of freshness refusals ───
      describe('R3-F2 B-1c freshness-refusal history (observation only)', () => {
        const TABLE = 'loss_effect_freshness_refusal';
        const H = (hour: string) => `2031-03-04T${hour}Z`;
        const rowsOf = async (disputeId: string) => (await admin.query(
          `SELECT effect, to_char(hour AT TIME ZONE 'UTC', 'HH24:MI:SS') AS hour, to_char("firstObservedAt" AT TIME ZONE 'UTC', 'HH24:MI:SS') AS first FROM ${TABLE} WHERE "disputeId" = $1 ORDER BY hour`,
          [disputeId])).rows as Row[];
        /**
         * LABELLED FIXTURE (schema owner, this disposable database only): the guard's clock is pinned to `at` while `fn` runs, then the real guard is put
         * back. The product has no way to choose the time.
         */
        const atHour = async <T>(at: string, fn: () => Promise<T>): Promise<T> => {
          const { def } = await one(`SELECT pg_get_functiondef('billing_loss_effect_freshness_refusal_guard()'::regprocedure) AS def`) as { def: string };
          expect(def.split('clock_timestamp()')).toHaveLength(2);
          await admin.query(def.replace('clock_timestamp()', `'${at}'::timestamptz`));
          try {
            return await fn();
          } finally {
            await admin.query(def);
          }
        };
        const moneyRows = (disputeId: string) => count(`SELECT (SELECT count(*) FROM financial_loss WHERE "disputeId" = $1) + (SELECT count(*) FROM recovery_obligation WHERE "disputeId" = $1)
          + (SELECT count(*) FROM loss_effect_attestation WHERE "disputeId" = $1) AS n`, [disputeId]);
        const logOf = (service: unknown) => (service as { log: { error: (m: string) => void; warn: (m: string) => void } }).log;
        const recorder = () => t.app.get(FreshnessRefusalRecorder);
        const unthrottleHistory = () => admin.query(`DELETE FROM kit_rate_limit WHERE bucket = 'billing-freshness-refusals'`);
        const history = async (query = 'limit=25', bearer = 'owner-tok', status = 200) => {
          await unthrottleHistory();
          return (await send(request(server()).get(`/billing/admin/freshness-refusals?${query}`), bearer, null).expect(status)).body;
        };
        /** Every page, as an Owner reads them. */
        const allItems = async (limit = 25, bearer = 'owner-tok') => {
          const items: Row[] = [];
          let next: { after: string | null; skip: number } | null = { after: null, skip: 0 };
          for (let pages = 0; next; pages++) {
            expect(pages).toBeLessThan(200);
            const body = await history(`limit=${limit}&skip=${next.skip}${next.after ? `&after=${next.after}` : ''}`, bearer);
            expect(body.items.length).toBeLessThanOrEqual(limit);
            items.push(...body.items);
            next = body.page.next;
          }
          return items;
        };
        const itemFor = async (disputeId: string) => (await allItems()).find((i) => i.disputeId === disputeId);
        /** A lost direct purchase ready for its write-off. */
        const directLoss = async () => {
          const d = await directPurchase();
          const disputeId = await loseAny(d.paymentId, d.amount);
          await agedLoss(disputeId);
          return { ...d, disputeId };
        };

        it('direct write-off: one row per loss and UTC hour whatever the retries, a new row in another hour, nothing financial; the later write-off happens once and the history stays', async () => {
          const d = await directLoss();
          const unrecorded = vi.spyOn(logOf(recorder()), 'error');
          const skew = staleRead((id) => (id === d.disputeId ? -600_000 : null));
          try {
            await atHour(H('05:06:07'), async () => {
              await reconciliation().drainOnce();
              expect(await rowsOf(d.disputeId)).toEqual([{ effect: 'direct_chargeback_write_off', hour: '05:00:00', first: '05:06:07' }]);
              await reconciliation().drainOnce();
            });
            await atHour(H('05:59:59.999999'), () => reconciliation().drainOnce());
            expect(await rowsOf(d.disputeId), 'the first report of the hour stays').toEqual([{ effect: 'direct_chargeback_write_off', hour: '05:00:00', first: '05:06:07' }]);
            await atHour(H('06:00:00'), () => reconciliation().drainOnce());
            expect((await rowsOf(d.disputeId)).map((x) => x.hour)).toEqual(['05:00:00', '06:00:00']);
            expect(await moneyRows(d.disputeId)).toBe(0);
            expect(unrecorded, 'a repeat is a no-op, not an error').not.toHaveBeenCalled();
            expect(await itemFor(d.disputeId)).toEqual({ disputeId: d.disputeId, paymentId: d.paymentId, amount: d.amount, currency: 'TND', lossRecordedAt: expect.any(String),
              effect: { category: 'direct_chargeback_write_off', state: 'not_applied' },
              observations: { earliestRecordedHour: H('05:00:00.000'), latestRecordedHour: H('06:00:00.000'), recordedObservationHours: 2 } });
          } finally {
            skew.mockRestore();
            unrecorded.mockRestore();
          }
          const kept = await rowsOf(d.disputeId);
          await reconciliation().drainOnce();
          await reconciliation().drainOnce();
          expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "disputeId" = $1`, [d.disputeId])).toBe(1);
          expect(await rowsOf(d.disputeId)).toEqual(kept);
          expect(await itemFor(d.disputeId)).toMatchObject({ effect: { state: 'applied' }, observations: { recordedObservationHours: 2 } });
        });

        it('recovery obligation: the real worker records the refusal and names it in its log; its outcome is unchanged, other failures record nothing, and the history survives the later obligation', async () => {
          const a = await assistedPaid();
          const disputeId = await lose(a.paymentId, a.amount);
          // LABELLED FIXTURE: the oldest loss, so it is in the worker's first batch
          await backdate(disputeId, `UPDATE payment_dispute_loss SET "recordedAt" = now() - interval '300 days' WHERE "disputeId" = $1`);
          const warned = vi.spyOn(logOf(recovery()), 'warn');
          const lines = () => warned.mock.calls.map((c) => c[0]).filter((m) => m.includes(`recovery_worker_retry dispute=${disputeId}`));
          try {
            const { check } = RefundEvidenceReader.prototype as unknown as { check: (id: string) => ReturnType<RefundEvidenceReader['check']> };
            const broken = vi.spyOn(RefundEvidenceReader.prototype, 'check').mockImplementation(async function (this: RefundEvidenceReader, id: string) {
              if (id === disputeId) throw new Error('injected failure');
              return check.call(this, id);
            });
            try {
              expect((await recovery().drainOnce()).failed).toBe(1);
            } finally {
              broken.mockRestore();
            }
            expect([lines().length, lines().some((m) => m.includes('attestation_stale'))]).toEqual([1, false]);
            expect(await rowsOf(disputeId), 'another failure is never a freshness refusal').toEqual([]);
            const skew = staleRead((id) => (id === disputeId ? -600_000 : null));
            try {
              await atHour(H('07:30:00'), async () => {
                for (let pass = 0; pass < 2; pass++) expect((await recovery().drainOnce()).failed).toBe(1);
              });
            } finally {
              skew.mockRestore();
            }
            expect(lines().filter((m) => m.includes('reason=attestation_stale'))).toHaveLength(2);
          } finally {
            warned.mockRestore();
          }
          const kept = await rowsOf(disputeId);
          expect(kept).toEqual([{ effect: 'recovery_obligation', hour: '07:00:00', first: '07:30:00' }]);
          expect(await moneyRows(disputeId)).toBe(0);
          expect(await itemFor(disputeId)).toMatchObject({ effect: { category: 'recovery_obligation', state: 'not_applied' } });
          expect(await recovery().visit(disputeId)).toBe('opened');
          expect(await rowsOf(disputeId)).toEqual(kept);
          expect(await itemFor(disputeId)).toMatchObject({ effect: { state: 'applied' } });
        });

        it('two instances: both records wait for a third that is uncommitted; whether it commits or rolls back, exactly one row remains and nothing is reported as failed', async () => {
          const dbs = [new DbService({ url: db.url, max: 1 }), new DbService({ url: db.url, max: 1 })];
          const instances = dbs.map((x) => new FreshnessRefusalRecorder(x, { isProduction: false } as BillingConfig));
          const errors = instances.map((x) => vi.spyOn(logOf(x), 'error'));
          try {
            for (const end of ['COMMIT', 'ROLLBACK']) {
              const d = await directLoss();
              const holder = await admin.connect();
              try {
                await atHour(H('08:15:00'), async () => {
                  await holder.query('BEGIN');
                  await holder.query(`INSERT INTO ${TABLE} ("disputeId", effect) VALUES ($1, 'direct_chargeback_write_off')`, [d.disputeId]);
                  const holderPid = await pidOf(holder);
                  const pending = Promise.all(instances.map((x) => x.record(d.disputeId, 'direct_chargeback_write_off')));
                  let waiting = 0;
                  for (let i = 0; i < 20_000 && waiting < 2; i++) waiting = await count('SELECT count(*) AS n FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))', [holderPid]);
                  await holder.query(end);
                  await pending;
                  expect(waiting, 'both instances really raced the holder').toBe(2);
                });
              } finally {
                holder.release(true);
              }
              expect(await rowsOf(d.disputeId), end).toEqual([{ effect: 'direct_chargeback_write_off', hour: '08:00:00', first: '08:15:00' }]);
            }
            for (const e of errors) expect(e).not.toHaveBeenCalled();
          } finally {
            for (const e of errors) e.mockRestore();
            for (const x of dbs) await x.onApplicationShutdown();
          }
        });

        it('the hour is the RECORDING hour: two refusals whose delayed records land in different hours give two recorded hours (never a bound on refusal hours)', async () => {
          const d = await directLoss();
          const { record } = FreshnessRefusalRecorder.prototype as unknown as { record: (id: string, effect: string) => Promise<void> };
          const delayed: (() => Promise<void>)[] = [];
          const held = vi.spyOn(FreshnessRefusalRecorder.prototype, 'record').mockImplementation(async function (this: FreshnessRefusalRecorder, id: string, effect: string) {
            // at the moment of recording, the refused transaction is already gone: nothing of it is visible or pending
            if (id === d.disputeId) {
              expect(await moneyRows(id)).toBe(0);
              delayed.push(() => record.call(this, id, effect));
            }
          });
          const skew = staleRead((id) => (id === d.disputeId ? -600_000 : null));
          try {
            await reconciliation().drainOnce();
            await reconciliation().drainOnce();
          } finally {
            skew.mockRestore();
            held.mockRestore();
          }
          expect(delayed).toHaveLength(2);
          await atHour(H('09:59:59'), delayed[0]!);
          await atHour(H('10:00:00'), delayed[1]!);
          expect((await rowsOf(d.disputeId)).map((x) => x.hour)).toEqual(['09:00:00', '10:00:00']);
        });

        it('a failed observation never permits or changes anything: the refusal stands, it is logged as an error, the pass goes on, and both workers retry as before', async () => {
          const [x, y] = [await directLoss(), await directLoss()];
          const a = await assistedPaid();
          const assisted = await lose(a.paymentId, a.amount);
          await backdate(assisted, `UPDATE payment_dispute_loss SET "recordedAt" = now() - interval '300 days' WHERE "disputeId" = $1`);
          const errors = vi.spyOn(logOf(recorder()), 'error');
          const skew = staleRead((id) => (id === x.disputeId || id === assisted ? -600_000 : null));
          // LABELLED FIXTURE: every insert of an observation fails (always dropped)
          await admin.query(`CREATE FUNCTION b1c_inject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected observation failure'; END $$`);
          await admin.query(`CREATE TRIGGER zz_b1c_inject BEFORE INSERT ON ${TABLE} FOR EACH ROW EXECUTE FUNCTION b1c_inject()`);
          try {
            await reconciliation().drainOnce(); // resolves
            expect((await recovery().drainOnce()).failed).toBe(1);
            expect([await moneyRows(x.disputeId), await moneyRows(assisted)], 'both refusals stand').toEqual([0, 0]);
            expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "disputeId" = $1`, [y.disputeId]), 'the other loss is written').toBe(1);
            const lines = errors.mock.calls.map((c) => c[0]);
            expect(lines.filter((m) => m.startsWith(`freshness_refusal_unrecorded dispute=${x.disputeId} effect=direct_chargeback_write_off`))).toHaveLength(1);
            expect(lines.filter((m) => m.startsWith(`freshness_refusal_unrecorded dispute=${assisted} effect=recovery_obligation`))).toHaveLength(1);
            expect([await rowsOf(x.disputeId), await rowsOf(assisted)]).toEqual([[], []]);
          } finally {
            await admin.query(`DROP TRIGGER zz_b1c_inject ON ${TABLE}`);
            await admin.query('DROP FUNCTION b1c_inject()');
            errors.mockRestore();
            skew.mockRestore();
          }
          await reconciliation().drainOnce();
          expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "disputeId" = $1`, [x.disputeId])).toBe(1);
          expect(await recovery().visit(assisted)).toBe('opened');
        });

        it('database, as a non-superuser role: unknown losses, another effect, supplied times, updates, deletes and truncation are refused; time is the database\'s, the hour is UTC, and an applied loss is accepted', async () => {
          const d = await directLoss();
          await reconciliation().drainOnce();
          expect(await count(`SELECT count(*) AS n FROM financial_loss WHERE "disputeId" = $1`, [d.disputeId])).toBe(1); // applied before the late report below
          const app = await asApp();
          try {
            const refused = (sql: string, params: unknown[], expected: Record<string, unknown>) => expect(tx(app, () => app.query(sql, params)), sql).rejects.toMatchObject(expected);
            const insert = `INSERT INTO ${TABLE} ("disputeId", effect) VALUES ($1, $2)`;
            await refused(insert, [randomUUID(), 'direct_chargeback_write_off'], { constraint: 'loss_effect_freshness_refusal_loss' });
            for (const effect of ['recovery_obligation', 'other', null]) await refused(insert, [d.disputeId, effect], { constraint: 'loss_effect_freshness_refusal_loss' });
            for (const column of ['hour', '"firstObservedAt"']) {
              await refused(`INSERT INTO ${TABLE} ("disputeId", effect, ${column}) VALUES ($1, 'direct_chargeback_write_off', now())`, [d.disputeId], { constraint: 'loss_effect_freshness_refusal_supplied' });
            }
            expect(await rowsOf(d.disputeId)).toEqual([]);
            // a session in a half-hour time zone still gets the UTC hour
            await atHour(H('11:45:00'), async () => {
              await app.query(`SET TIME ZONE 'Asia/Kolkata'`);
              await tx(app, () => app.query(insert, [d.disputeId, 'direct_chargeback_write_off']));
            });
            expect(await rowsOf(d.disputeId)).toEqual([{ effect: 'direct_chargeback_write_off', hour: '11:00:00', first: '11:45:00' }]);
            // the real clock: between two readings of the database's own clock
            const before = (await one('SELECT clock_timestamp()::text AS at')).at as string;
            await recorder().record(d.disputeId, 'direct_chargeback_write_off');
            expect(await count(`SELECT count(*) AS n FROM ${TABLE} WHERE "disputeId" = $1 AND "firstObservedAt" BETWEEN $2::timestamptz AND clock_timestamp()
              AND hour = date_trunc('hour', "firstObservedAt", 'UTC')`, [d.disputeId, before])).toBe(1);
            for (const sql of [`UPDATE ${TABLE} SET effect = 'recovery_obligation'`, `DELETE FROM ${TABLE}`]) await refused(sql, [], { code: '23514' });
            await refused(`TRUNCATE ${TABLE}`, [], { code: '42501' });
            await expect(admin.query(`TRUNCATE ${TABLE}`), 'not even the schema owner, with its triggers on').rejects.toMatchObject({ code: '23514' });
            expect(await rowsOf(d.disputeId)).toHaveLength(2);
          } finally {
            app.release(true);
          }
        });

        it('the current state: recovery_review and overlap, in the documented order, and always from the rows as they are now', async () => {
          const observe = (disputeId: string, effect: 'direct_chargeback_write_off' | 'recovery_obligation') => recorder().record(disputeId, effect);
          const state = async (disputeId: string) => (await itemFor(disputeId))!.effect.state as string;
          // a direct loss beside a refund that completes later: not applied, then overlap
          const d = await directPurchase();
          const rd = await relayed(d.paymentId);
          const direct = await loseAny(d.paymentId, d.amount);
          await observe(direct, 'direct_chargeback_write_off');
          expect(await state(direct)).toBe('not_applied');
          await completed(rd, d, 'direct_purchase');
          expect(await state(direct)).toBe('overlap');
          // an assisted loss in overlap, then also in review: the review wins
          const a = await assistedPaid();
          const ra = await relayed(a.paymentId);
          const reviewed = await lose(a.paymentId, a.amount);
          await observe(reviewed, 'recovery_obligation');
          await completed(ra, a);
          expect(await state(reviewed)).toBe('overlap');
          expect(await recovery().visit(reviewed)).toBe('review');
          expect((await one('SELECT billing_loss_overlap($1) AS o', [reviewed])).o).toBe(true);
          expect(await state(reviewed)).toBe('recovery_review');
          // an applied obligation whose refund completes afterwards: applied wins over the overlap
          const b = await assistedPaid();
          const rb = await failedRelay(b.paymentId);
          const applied = await lose(b.paymentId, b.amount);
          await observe(applied, 'recovery_obligation');
          expect(await recovery().visit(applied)).toBe('opened');
          await completed(rb, b);
          expect((await one('SELECT billing_loss_overlap($1) AS o', [applied])).o).toBe(true);
          expect(await state(applied)).toBe('applied');
        });

        it('Owner only: Company and Platform isolation, bounded pages, a rate limit, honest wording, no call to Payment and no row changed by reading', async () => {
          const mine: string[] = [];
          for (let i = 0; i < 3; i++) {
            const d = await directLoss();
            mine.push(d.disputeId);
            await recorder().record(d.disputeId, 'direct_chargeback_write_off');
          }
          const calls = [...(Object.keys(refundsAtPayment) as (keyof PaymentRefundClient)[]).map((k) => vi.spyOn(refundsAtPayment, k)),
            ...(Object.keys(paymentReconciliation) as (keyof PaymentReconciliationClient)[]).map((k) => vi.spyOn(paymentReconciliation, k)),
            ...(Object.keys(paymentDisputes) as (keyof PaymentDisputeClient)[]).map((k) => vi.spyOn(paymentDisputes, k))];
          const before = { ...(await ledger()), observations: await count(`SELECT count(*) AS n FROM ${TABLE}`) };
          try {
            const items = await allItems(1);
            const seen = items.map((i) => i.disputeId as string);
            expect(seen).toEqual([...new Set(seen)].sort()); // keyset order, no loss twice
            for (const id of mine) expect(seen).toContain(id);
            expect((await allItems(2)).map((i) => i.disputeId)).toEqual(seen);
            const res = await send(request(server()).get('/billing/admin/freshness-refusals'), 'owner-tok', null).expect(200);
            expect(res.headers['cache-control']).toBe('no-store');
            expect(res.body).toMatchObject({ kind: 'freshness_refusal_history', observationOnly: true, automaticAction: 'none',
              evidence: { completeness: 'incomplete', unit: 'recorded_utc_hours', meaning: expect.stringContaining('not a refusal count') } });
            // another Company's Owner: nothing; then with the upstream Platform check allowing them too: Billing's Company filter alone excludes every item
            const empty = { items: [], page: { limit: 25, next: null, stoppedAtSkipLimit: false } };
            expect(await history('limit=25', 'foreign-owner-tok')).toMatchObject(empty);
            auth.platforms.set(PLATFORM, OTHER_COMPANY);
            try {
              expect(await history('limit=25', 'foreign-owner-tok')).toMatchObject(empty);
              const hidden = await history(); // the Company's own Owner, a Platform they may not see
              expect(hidden.items).toEqual([]);
              for (const id of seen) expect(JSON.stringify(hidden)).not.toContain(id);
            } finally {
              auth.platforms.set(PLATFORM, COMPANY);
            }
            for (const q of ['limit=0', 'limit=26', 'after=nope', 'skip=-1', 'skip=1000001']) expect((await history(q, 'owner-tok', 400)).code).toBe('invalid_reconciliation_request');
            expect((await request(server()).get('/billing/admin/freshness-refusals')).status).toBe(401);
            for (const bearer of ['operator-tok', 'member-tok']) expect((await send(request(server()).get('/billing/admin/freshness-refusals'), bearer, null)).status, bearer).toBe(403);
            expect((await send(request(server()).get('/billing/admin/freshness-refusals'), producer.token, null)).status, 'a service token').toBe(401);
            expect((await send(request(server()).post('/billing/admin/freshness-refusals'), 'owner-tok', key())).status, 'no action exists').toBe(404);
            await unthrottleHistory();
            for (let i = 0; i < 20; i++) await send(request(server()).get('/billing/admin/freshness-refusals?limit=1'), 'owner-tok', null).expect(200);
            expect((await send(request(server()).get('/billing/admin/freshness-refusals?limit=1'), 'owner-tok', null)).status).toBe(429);
            for (const c of calls) expect(c).not.toHaveBeenCalled();
            expect({ ...(await ledger()), observations: await count(`SELECT count(*) AS n FROM ${TABLE}`) }).toEqual(before);
          } finally {
            for (const c of calls) c.mockRestore();
            await unthrottleHistory();
          }
        });

        it('isolation: only the recorder writes the table and only the Owner read reads it; no database function, view or other code uses it', async () => {
          const src = fileURLToPath(new URL('../src', import.meta.url));
          const using = (needle: string) => (readdirSync(src, { recursive: true }) as string[])
            .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && readFileSync(join(src, f), 'utf8').includes(needle)).sort();
          expect(using(TABLE)).toEqual(['reconciliation/freshness-refusal-report.service.ts', 'refunds/freshness-refusal-recorder.ts']);
          expect(using('FreshnessRefusalReport')).toEqual(['reconciliation/freshness-refusal-report.service.ts', 'reconciliation/reconciliation.controller.ts', 'reconciliation/reconciliation.module.ts']);
          expect(using('FreshnessRefusalRecorder')).toEqual(['reconciliation/reconciliation.service.ts', 'recovery/recovery.service.ts', 'refunds/freshness-refusal-recorder.ts', 'refunds/refund.module.ts']);
          expect(readFileSync(join(src, 'refunds/freshness-refusal-recorder.ts'), 'utf8')).not.toMatch(/\b(SELECT|RETURNING|UPDATE|DELETE)\b/); // write-only
          expect(readFileSync(join(src, 'reconciliation/freshness-refusal-report.service.ts'), 'utf8')).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b|PAYMENT_/);
          expect(readdirSync(billingMigrationsDir).filter((f) => readFileSync(join(billingMigrationsDir, f), 'utf8').includes(TABLE))).toEqual(['0058_r3f2_b1c_freshness_refusal.sql']);
          expect((await admin.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosrc LIKE '%' || $1 || '%'`, [TABLE])).rows)
            .toEqual([{ proname: 'billing_loss_effect_freshness_refusal_guard' }]);
          expect((await admin.query(`SELECT viewname FROM pg_views WHERE schemaname = 'public' AND definition LIKE '%' || $1 || '%'`, [TABLE])).rows).toEqual([]);
        });
      });
    });
  });

  it('production mounts no recovery route and no worker', () => {
    expect(RecoveryModule.register({ isProduction: true } as BillingConfig)).toEqual({ module: RecoveryModule });
  });
});

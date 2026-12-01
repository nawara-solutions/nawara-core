import { correlationHeaders } from '@nawara/service-kit';
import { PAYMENT_CERTIFICATE_STATUSES, PAYMENT_FINALITY_BASES } from '../refunds/payment-refund-client.js';

export const PAYMENT_RELIANCE_CLIENT = Symbol('BILLING_PAYMENT_RELIANCE_CLIENT');

/** The only advertised version that is support (PAY-08 J): exactly this number. */
export const RELIANCE_CONTRACT_VERSION = 1;
export const NOT_CLEAN_REASONS = ['dispute_not_lost', 'capture_mismatch', 'attempts_mismatch', 'attempt_live', 'refund_evidence', 'failure_evidence_unresolved'] as const;

/**
 * Why a call gave no answer. None ever means "Payment lacks the contract", a 404 least of all.
 *   denied        401, or 403 with `operation_not_permitted`
 *   not_found     404 with `not_found`: unknown, or not Billing's (one answer)
 *   temporary     no connection, a lost or timed-out answer, 429 or 5xx
 *   unrecognized  anything else, a malformed or mismatched 2xx included
 */
export type RelianceFailure = 'denied' | 'not_found' | 'temporary' | 'unrecognized';
/** `not_advertised` describes only the instance that answered. */
export type RelianceCapability = 'supported' | 'not_advertised' | 'unknown_version' | RelianceFailure;

export interface RelianceRequest {
  intentId: string;
  disputeId: string;
  effect: string;
  captureFactId: string | null;
  attempts: string[];
}
export interface AttemptStatement {
  refundAttemptId: string;
  finality: 'certified_final' | 'not_final';
  finalityBasis: string;
  certificate: { id: string; version: number; expiresAt: string | null; status: string } | null;
}
export interface RelianceRecorded { relianceId: string; evaluatedAt: string; validUntil: string; attempts: AttemptStatement[] }
export type RelianceRecordResult = { kind: 'recorded'; answer: RelianceRecorded } | { kind: 'not_clean'; reason: (typeof NOT_CLEAN_REASONS)[number] | 'unknown' }
  | { kind: 'conflict' } | { kind: RelianceFailure };
export type RelianceOutcomeResult = { kind: 'used'; outcomeAcceptedAt: string } | { kind: 'conflict' } | { kind: RelianceFailure };

export interface PaymentRelianceClient {
  capability(paymentId: string): Promise<RelianceCapability>;
  record(paymentId: string, request: RelianceRequest): Promise<RelianceRecordResult>;
  used(relianceId: string, intentId: string): Promise<RelianceOutcomeResult>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** An answer is read to this size at most; a longer one is unrecognized, never buffered. */
const MAX_BYTES = 1024 * 1024;

type Body = Record<string, unknown>;
type Answer = { status: number; body: Body | null };

const isObject = (v: unknown): v is Body => typeof v === 'object' && v !== null && !Array.isArray(v);
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
/** A real instant in its canonical form: `Date` would silently roll 30 February over into March. */
const isInstant = (v: unknown): v is string => typeof v === 'string' && INSTANT.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;

function failure(a: Answer): RelianceFailure {
  const code = a.body?.code;
  if (a.status === 0 || a.status === 429 || a.status >= 500) return 'temporary';
  if (a.status === 401 || (a.status === 403 && code === 'operation_not_permitted')) return 'denied';
  if (a.status === 404 && code === 'not_found') return 'not_found';
  return 'unrecognized';
}

function statement(raw: unknown): AttemptStatement | null {
  if (!isObject(raw) || !isUuid(raw.refundAttemptId) || !(PAYMENT_FINALITY_BASES as readonly unknown[]).includes(raw.finalityBasis)) return null;
  if (raw.finality !== 'certified_final' && raw.finality !== 'not_final') return null;
  if ((raw.finality === 'certified_final') !== (raw.finalityBasis === 'certified')) return null;
  const c = raw.certificate;
  let certificate: AttemptStatement['certificate'] = null;
  if (c !== null) {
    if (!isObject(c) || typeof c.id !== 'string' || !/^[a-z][a-z0-9-]{2,63}$/.test(c.id) || typeof c.version !== 'number' || !Number.isSafeInteger(c.version) || c.version < 1
      || !(c.expiresAt === null || isInstant(c.expiresAt)) || !(PAYMENT_CERTIFICATE_STATUSES as readonly unknown[]).includes(c.status)) return null;
    certificate = { id: c.id, version: c.version, expiresAt: c.expiresAt, status: c.status as string };
  }
  if (raw.finality === 'certified_final' && certificate?.status !== 'in_force') return null; // as Payment's 0043 requires
  return { refundAttemptId: raw.refundAttemptId, finality: raw.finality, finalityBasis: raw.finalityBasis as string, certificate };
}

/**
 * Core V2 R3-F2 M4b P1: the shadow's OWN client (PAY-08 for the advertised capability only, PAY-17, PAY-18), with Billing's own service token. It is
 * separate from `HttpPaymentRefundClient` on purpose: that client feeds financial decisions and reads any 404 as "no such payment". Never throws; never
 * follows a redirect; one deadline covers the headers and the body.
 */
export class HttpPaymentRelianceClient implements PaymentRelianceClient {
  constructor(private readonly opts: { baseUrl: string; serviceToken: string; timeoutMs: number }) {}

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Answer> {
    let text = '';
    let status: number;
    try {
      const res = await fetch(`${this.opts.baseUrl.replace(/\/+$/, '')}${path}`, {
        method, redirect: 'manual', signal: AbortSignal.timeout(this.opts.timeoutMs),
        headers: { authorization: `Bearer ${this.opts.serviceToken}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...correlationHeaders() },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      status = res.status;
      const decoder = new TextDecoder();
      let size = 0;
      if (res.body) {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          size += chunk.byteLength;
          if (size > MAX_BYTES) return { status, body: null }; // leaving the loop cancels the rest
          text += decoder.decode(chunk, { stream: true });
        }
      }
      text += decoder.decode();
    } catch {
      return { status: 0, body: null }; // no connection, the deadline, or an answer lost part-way
    }
    try {
      const parsed: unknown = JSON.parse(text);
      return { status, body: isObject(parsed) ? parsed : null };
    } catch {
      return { status, body: null };
    }
  }

  async capability(paymentId: string): Promise<RelianceCapability> {
    const a = await this.call('GET', `/payment/payments/${encodeURIComponent(paymentId)}/refunds`);
    if (a.status !== 200) return failure(a);
    if (!a.body || a.body.paymentId !== paymentId || !Array.isArray(a.body.attempts)) return 'unrecognized';
    if (!Object.hasOwn(a.body, 'relianceContractVersion')) return 'not_advertised';
    return a.body.relianceContractVersion === RELIANCE_CONTRACT_VERSION ? 'supported' : 'unknown_version';
  }

  async record(paymentId: string, request: RelianceRequest): Promise<RelianceRecordResult> {
    const { intentId, disputeId, effect, captureFactId, attempts } = request;
    const a = await this.call('POST', `/payment/payments/${encodeURIComponent(paymentId)}/reliances`, { intentId, disputeId, effect, captureFactId, attempts });
    if (a.status === 409 && a.body?.code === 'reliance_conflict') return { kind: 'conflict' };
    if (a.status === 409 && a.body?.code === 'reliance_scope_not_clean') {
      return { kind: 'not_clean', reason: NOT_CLEAN_REASONS.find((r) => r === a.body!.relianceReason) ?? 'unknown' };
    }
    if (a.status !== 200 && a.status !== 201) return { kind: failure(a) };
    const b = a.body;
    if (!b || b.contractVersion !== RELIANCE_CONTRACT_VERSION || !isUuid(b.relianceId) || b.intentId !== intentId || !isInstant(b.evaluatedAt) || !isInstant(b.validUntil)
      || Date.parse(b.validUntil) < Date.parse(b.evaluatedAt) || !Array.isArray(b.attempts)) return { kind: 'unrecognized' };
    const statements = b.attempts.map(statement);
    if (statements.some((s) => s === null)) return { kind: 'unrecognized' }; // a malformed statement is never an answer, even for an empty request
    const ids = statements.map((s) => s?.refundAttemptId ?? '').sort();
    if (new Set(ids).size !== ids.length || ids.join() !== [...attempts].sort().join()) return { kind: 'unrecognized' }; // a malformed statement never matches
    return { kind: 'recorded', answer: { relianceId: b.relianceId, evaluatedAt: b.evaluatedAt, validUntil: b.validUntil, attempts: statements as AttemptStatement[] } };
  }

  async used(relianceId: string, intentId: string): Promise<RelianceOutcomeResult> {
    const a = await this.call('POST', `/payment/reliances/${encodeURIComponent(relianceId)}/outcome`, { intentId, outcome: 'used' });
    if (a.status === 409 && a.body?.code === 'reliance_outcome_conflict') return { kind: 'conflict' };
    if (a.status !== 200) return { kind: failure(a) };
    const b = a.body;
    if (!b || b.contractVersion !== RELIANCE_CONTRACT_VERSION || b.relianceId !== relianceId || b.intentId !== intentId || b.state !== 'used' || !isInstant(b.outcomeAcceptedAt)) {
      return { kind: 'unrecognized' };
    }
    return { kind: 'used', outcomeAcceptedAt: b.outcomeAcceptedAt };
  }
}

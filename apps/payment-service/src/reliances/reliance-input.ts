import { paymentError } from '../errors.js';
import { PAYMENT_MESSAGES } from '../messages.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const RELIANCE_EFFECTS = ['direct_chargeback_write_off', 'recovery_obligation'] as const;
export type RelianceEffect = (typeof RELIANCE_EFFECTS)[number];
export const RELIANCE_OUTCOMES = ['used', 'abandoned'] as const;
export type RelianceOutcome = (typeof RELIANCE_OUTCOMES)[number];
/** More failed attempts than one captured movement can plausibly hold; a bound on the work of one request, not a rule. */
const MAX_ATTEMPTS = 100;

export interface RelianceRequestInput {
  intentId: string;
  disputeId: string;
  effect: RelianceEffect;
  captureFactId: string | null;
  /** The cleared failed attempts, sorted and distinct. */
  attempts: string[];
}

export const invalidReliance = () => paymentError(400, 'invalid_reliance_request', PAYMENT_MESSAGES.invalidRelianceRequest);
const uuid = (v: unknown): string => {
  if (typeof v !== 'string' || !UUID.test(v)) throw invalidReliance();
  return v;
};
const fields = (raw: unknown, names: readonly string[]): Record<string, unknown> => {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalidReliance();
  const v = raw as Record<string, unknown>;
  if (Object.keys(v).length !== names.length || names.some((k) => !Object.hasOwn(v, k))) throw invalidReliance();
  return v;
};

/** PAY-17's body: exactly these fields (lower-case uuids; `captureFactId` present, possibly null). No amount, Company, payer or finality. */
export function normaliseRelianceRequest(raw: unknown): RelianceRequestInput {
  const v = fields(raw, ['intentId', 'disputeId', 'effect', 'captureFactId', 'attempts']);
  if (!(RELIANCE_EFFECTS as readonly unknown[]).includes(v.effect) || !Array.isArray(v.attempts) || v.attempts.length > MAX_ATTEMPTS) throw invalidReliance();
  const attempts = v.attempts.map(uuid).sort();
  if (new Set(attempts).size !== attempts.length) throw invalidReliance();
  return {
    intentId: uuid(v.intentId), disputeId: uuid(v.disputeId), effect: v.effect as RelianceEffect,
    captureFactId: v.captureFactId === null ? null : uuid(v.captureFactId), attempts,
  };
}

/** PAY-18's body: exactly these fields. There is no non-terminal outcome. */
export function normaliseRelianceOutcome(raw: unknown): { intentId: string; outcome: RelianceOutcome } {
  const v = fields(raw, ['intentId', 'outcome']);
  if (!(RELIANCE_OUTCOMES as readonly unknown[]).includes(v.outcome)) throw invalidReliance();
  return { intentId: uuid(v.intentId), outcome: v.outcome as RelianceOutcome };
}

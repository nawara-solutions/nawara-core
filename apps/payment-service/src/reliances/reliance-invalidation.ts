import {
  REFUND_CAPABILITY_CERTIFICATES, REFUND_CAPABILITY_REVOCATIONS, certificateFingerprint, certificateWellFormed, evaluateRefundCapability,
  type RefundCapabilityCertificate, type RefundCapabilityRevocation, type RefundCapabilitySubject, type RefundFailureFinalityRecord,
} from '../providers/refund-capabilities.js';

/**
 * Core V2 R3-F2 M4b P2a (design Revision 17 §2; the Owner's D4 and P2-W of 2026-12-02): WHY a reliance's statement no longer holds. Pure: the
 * evaluator loads the rows, these functions classify them. Every reason is a POSITIVE observation of committed, permanent evidence (or of running
 * code, for `registry_ineligible`); none decides, permits or refuses anything, and none is a financial statement except `refund_payout_verified`,
 * which only names Payment's own authenticated refund fact.
 */
export const INVALIDATION_REASONS = ['certificate_revoked', 'registry_ineligible', 'certificate_expired', 'certificate_inconsistent', 'scope_changed',
  'refund_evidence', 'refund_payout_verified'] as const;
export type InvalidationReason = (typeof INVALIDATION_REASONS)[number];
export interface Invalidation {
  reason: InvalidationReason;
  /** A short code: which observation (`^[a-z][a-z0-9_]{0,63}$`, 0044). */
  detail: string;
  /** A time the SOURCE states (revokedAt, expiresAt), as data; never the moment of effect. */
  statedAt: Date | null;
}

/** The code registry the evaluator reads: the reviewed constants, or a test's own (never configuration). */
export interface RelianceRegistry {
  certificates: readonly RefundCapabilityCertificate[];
  revocations: readonly RefundCapabilityRevocation[];
}
export const REVIEWED_REGISTRY: RelianceRegistry = Object.freeze({ certificates: REFUND_CAPABILITY_CERTIFICATES, revocations: REFUND_CAPABILITY_REVOCATIONS });

/** One cleared attempt whose STORED statement was `certified_final`, with what the database holds for its stored certificate identity. */
export interface CertifiedStatement {
  certificateId: string;
  certificateVersion: number;
  /** The attempt's provider (the capture's). */
  provider: string;
  /** The attempt's immutable finality record (0037), or null if it cannot be found (never expected for a certified statement). */
  record: RefundFailureFinalityRecord | null;
  /** The database mirror's row for the record's id+version+fingerprint and this provider, or null. */
  mirror: { issuedAt: Date; expiresAt: Date | null; failureObservations: string[] } | null;
  /** A `refund_capability_revocation` row for that id+version: its revokedAt; undefined when there is none. */
  databaseRevokedAt: Date | undefined;
}

const SIMULATION = 'simulation';
const NEUTRAL_FROM = '1970-01-01T00:00:00.000Z';
const NEUTRAL_UNTIL = '9999-12-31T23:59:59.999Z';
const instantOf = (v: unknown): Date | null => {
  if (typeof v !== 'string') return null;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) && d.toISOString() === v ? d : null;
};

/**
 * The certificate reasons of ONE certified statement, each an INDEPENDENT check of the stored identity at `now` (never PAY-08's first-failure basis,
 * and whatever the attempt's status is now):
 *   certificate_revoked      a real revocation: a database mirror row (effective as soon as visible, whatever its revokedAt, as 0037) or a code entry
 *                            whose revokedAt has passed or is malformed (as `resolve`); a future-dated code revocation is not yet effective;
 *   certificate_expired      the mirror row's expiresAt has passed (a NOTE, D4);
 *   certificate_inconsistent the mirror row is missing, no longer covers the observation, or is not yet valid (mirror only);
 *   registry_ineligible      WITHDRAWAL (P2-W), never called a revocation: the structural predicate (a) + (b) below, in which ONLY the stored
 *                            certificate is time- and revocation-neutral, so its own expiry or revocation can neither decide nor mask it.
 */
export function certificateInvalidations(s: CertifiedStatement, subject: RefundCapabilitySubject | undefined,
  ctx: { now: Date; simulationEnvironment: boolean; registry: RelianceRegistry }): Invalidation[] {
  const out: Invalidation[] = [];
  const now = ctx.now.getTime();
  const same = (c: { id?: unknown; version?: unknown } | null | undefined) => !!c && c.id === s.certificateId && c.version === s.certificateVersion;

  if (s.databaseRevokedAt !== undefined) {
    out.push({ reason: 'certificate_revoked', detail: 'database', statedAt: s.databaseRevokedAt });
  } else {
    const code = ctx.registry.revocations.find((r) => same(r));
    if (code) {
      const at = instantOf(code.revokedAt);
      if (at === null || now >= at.getTime()) out.push({ reason: 'certificate_revoked', detail: 'code_registry', statedAt: at });
    }
  }

  if (s.record === null || s.record.certificateId !== s.certificateId || s.record.certificateVersion !== s.certificateVersion) {
    out.push({ reason: 'certificate_inconsistent', detail: 'finality_record_missing', statedAt: null });
    return out; // nothing below can be evaluated without the record
  }
  const record = s.record;
  if (s.mirror === null) out.push({ reason: 'certificate_inconsistent', detail: 'mirror_missing', statedAt: null });
  else {
    if (s.mirror.expiresAt !== null && now >= s.mirror.expiresAt.getTime()) out.push({ reason: 'certificate_expired', detail: 'mirror_expiry', statedAt: s.mirror.expiresAt });
    if (!s.mirror.failureObservations.includes(record.observation)) out.push({ reason: 'certificate_inconsistent', detail: 'mirror_not_covering', statedAt: null });
    else if (now < s.mirror.issuedAt.getTime()) out.push({ reason: 'certificate_inconsistent', detail: 'mirror_not_yet_valid', statedAt: null });
  }

  const ineligible = structuralRefusal(record, s.provider, subject, ctx);
  if (ineligible !== null) out.push({ reason: 'registry_ineligible', detail: ineligible, statedAt: null });
  return out;
}

/** (a) + (b) of Revision 17 §2: null when the reviewed code registry and the adapter still grant the stored finality, else the refusal. */
function structuralRefusal(record: RefundFailureFinalityRecord, provider: string, subject: RefundCapabilitySubject | undefined,
  ctx: { now: Date; simulationEnvironment: boolean; registry: RelianceRegistry }): string | null {
  const same = (c: unknown) => typeof c === 'object' && c !== null && (c as { id?: unknown }).id === record.certificateId
    && (c as { version?: unknown }).version === record.certificateVersion;
  // (a) the UNMODIFIED registry entry of the stored identity
  const exact = ctx.registry.certificates.filter(same);
  if (exact.length === 0) return 'registry_missing';
  if (exact.length > 1) return 'registry_duplicate';
  const c = exact[0]!;
  if (!certificateWellFormed(c)) return 'registry_malformed';
  if (c.providerId !== provider) return 'provider_mismatch';
  if (c.scope === SIMULATION && (provider !== SIMULATION || !ctx.simulationEnvironment)) return 'simulation_scope_outside_simulation';
  if (certificateFingerprint(c) !== record.fingerprint) return 'certificate_changed';
  if (!c.grants.terminalFailureFinality?.observations.includes(record.observation)) return 'observation_not_covered';
  // (b) the adapter's CURRENT declaration, with only the stored identity time- and revocation-neutral; every other certificate as it is now
  const registry = ctx.registry.certificates.map((x) => (same(x) ? { ...x, issuedAt: NEUTRAL_FROM, expiresAt: NEUTRAL_UNTIL } : x));
  const revocations = ctx.registry.revocations.filter((r) => !same(r));
  const e = evaluateRefundCapability(subject, 'terminalFailureFinality', { now: ctx.now, simulationEnvironment: ctx.simulationEnvironment, registry, revocations });
  if (!e.certified) return e.reason;
  if (e.certificate.id !== record.certificateId) return 'certificate_changed';
  return null;
}

/** What the evaluator loads about the workflow scope now (plain reads). */
export interface ScopeObservation {
  /** P0's `evaluatedAt` (rounded DOWN to milliseconds). */
  evaluatedAt: Date;
  /** The cleared set (P0's `attempts`). */
  cleared: readonly string[];
  /** The workflow scope re-derived by P0's own rule. */
  scope: ReadonlyArray<{ id: string; status: string; requestedAt: Date }>;
  /** Refund facts bound to a scope attempt, or matching a scope attempt's provider reference. */
  facts: ReadonlyArray<{ id: string; refundAttemptId: string; conflicted: boolean; allocationBlocked: boolean }>;
  /** The scope attempts with a completed or associated authorization (P0's evidence rule), each judged on its own. */
  authorizationEvidence: readonly string[];
  /** PAY-08's evidence state of each cleared attempt now (`none` when clean). */
  clearedEvidence: Readonly<Record<string, string>>;
}

const DEAD_UNCLEARED = new Set(['authorization_expired', 'authorization_refused']);

/**
 * The scope and money reasons (Revision 17 §2), for every reliance:
 *   scope_changed           a cleared attempt no longer `failed` (cleared_not_failed), a non-cleared scope attempt that is not expired/refused
 *                           (attempt_live), or any scope attempt requested at or after evaluatedAt + 1 ms (new_attempt); P0's cleared set was
 *                           exactly the failed subset and every other scope attempt was dead, so each is a change since evaluatedAt;
 *   refund_payout_verified  Payment's OWN authenticated refund fact bound to a scope attempt, with no conflict recorded: whatever the attempt's
 *                           status (`discrepancy`, RLSC-1's `failed`, `succeeded`). The only reason that states money moved;
 *   refund_evidence         any other refund evidence: a conflicted fact, a fact matched only by provider reference, an allocation block, an
 *                           attempt's authorization evidence without ITS OWN verified fact, a cleared `discrepancy` or evidence state without its own verified
 *                           fact. Review only: money movement NOT established. Never upgraded to a payout by inference.
 */
export function scopeInvalidations(o: ScopeObservation): Invalidation[] {
  const out: Invalidation[] = [];
  const cleared = new Set(o.cleared);
  const scopeIds = new Set(o.scope.map((a) => a.id));
  const status = new Map(o.scope.map((a) => [a.id, a.status]));
  const newAfter = o.evaluatedAt.getTime() + 1;

  const changed = [...cleared].some((id) => status.get(id) !== 'failed') ? 'cleared_not_failed'
    : o.scope.some((a) => !cleared.has(a.id) && !DEAD_UNCLEARED.has(a.status)) ? 'attempt_live'
      : o.scope.some((a) => a.requestedAt.getTime() >= newAfter) ? 'new_attempt' : null;
  if (changed) out.push({ reason: 'scope_changed', detail: changed, statedAt: null });

  const verifiedOwn = new Set(o.facts.filter((f) => scopeIds.has(f.refundAttemptId) && !f.conflicted).map((f) => f.refundAttemptId));
  if (verifiedOwn.size > 0) out.push({ reason: 'refund_payout_verified', detail: 'refund_fact', statedAt: null });

  const evidence = o.facts.some((f) => scopeIds.has(f.refundAttemptId) && f.conflicted) ? 'fact_conflicted'
    : o.facts.some((f) => !scopeIds.has(f.refundAttemptId)) ? 'reference_only'
      : o.facts.some((f) => f.allocationBlocked) ? 'allocation_blocked'
        : o.authorizationEvidence.some((id) => !verifiedOwn.has(id)) ? 'authorization_evidence'
          : [...cleared].some((id) => status.get(id) === 'discrepancy' && !verifiedOwn.has(id)) ? 'discrepancy_without_fact'
            : evidenceState(o, cleared, verifiedOwn);
  if (evidence) out.push({ reason: 'refund_evidence', detail: evidence, statedAt: null });
  return out;
}

function evidenceState(o: ScopeObservation, cleared: Set<string>, verifiedOwn: Set<string>): string | null {
  for (const id of [...cleared].sort()) {
    const state = o.clearedEvidence[id];
    if (state !== undefined && state !== 'none' && !verifiedOwn.has(id)) return /^[a-z][a-z0-9_]{0,54}$/.test(state) ? `evidence_${state}` : 'evidence_unknown';
  }
  return null;
}

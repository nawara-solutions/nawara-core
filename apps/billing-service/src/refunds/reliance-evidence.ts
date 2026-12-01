import type { Queryable } from '@nawara/service-kit';
import type { FailedAttemptEvidence, FailedAttemptFinalityRead } from './payment-refund-client.js';

/**
 * Core V2 R3-F2 M4a (migration 0060): what ONE PAY-08 answer stated about a failed relay an effect's attestation cleared. EVIDENCE ONLY: no decision
 * branches on it (Option A's gate stays the `none` evidence state); the effect writers only carry it into the same transaction as the effect.
 */
export interface RelianceStatement {
  relayId: string;
  answer: 'stated' | 'absent' | 'malformed' | 'missing';
  evidenceState: string | null;
  statedFinality: 'certified_final' | 'not_final' | 'unknown' | null;
  finalityBasis: string | null;
  certificateStatement: 'stated' | 'none' | 'not_stated' | 'malformed' | 'absent';
  certificate: { id: string; version: number; expiresAt: string | null; status: string } | null;
}

/** The statements for exactly the cleared relays, from the answer's own finality projection; total: anything unusable is recorded as such. */
export function relianceStatements(cleared: readonly string[], finality: FailedAttemptFinalityRead | undefined,
  evidence: readonly FailedAttemptEvidence[] | 'malformed' | null | undefined): RelianceStatement[] {
  const stateOf = (id: string) => (Array.isArray(evidence) ? evidence.find((e) => e.refundAttemptId === id)?.state ?? null : null);
  return cleared.map((relayId): RelianceStatement => {
    const none = { relayId, evidenceState: stateOf(relayId), statedFinality: null, finalityBasis: null, certificateStatement: 'absent' as const, certificate: null };
    if (!finality || finality.kind === 'finality_absent' || finality.kind === 'payment_not_found') return { ...none, answer: 'absent' };
    if (finality.kind === 'malformed') return { ...none, answer: 'malformed' };
    const e = finality.entries.find((x) => x.refundAttemptId === relayId);
    if (!e) return { ...none, answer: 'missing' };
    const c = e.certificate;
    return { relayId, answer: 'stated', evidenceState: stateOf(relayId), statedFinality: e.finality, finalityBasis: e.finalityBasis,
      certificateStatement: c === null ? 'none' : c === 'not_stated' || c === 'malformed' ? c : 'stated',
      certificate: c && typeof c === 'object' ? { id: c.id, version: c.version, expiresAt: c.expiresAt, status: c.status } : null };
  });
}

/**
 * In the effect's transaction, right after its version 2 attestation: one row per relay the DATABASE derived as cleared (`clearRelays`, a subset of what
 * the read cleared: a relay Billing's mirror has not yet seen fail is not part of the movement's failed relays, and is never recorded). The database
 * derives the scope and the finality and refuses anything else; a failure throws and rolls the effect back with the attestation (completeness is checked
 * again at COMMIT).
 */
export async function recordReliance(q: Queryable, attestation: { id: string; clearRelays: string[] }, statements: readonly RelianceStatement[]): Promise<void> {
  const attestationId = attestation.id;
  for (const relayId of attestation.clearRelays) {
    // the read cleared every one of them (the attestation guard checked it), so each has its statement; never invented
    const s = statements.find((x) => x.relayId === relayId);
    if (!s) throw new Error(`reliance_statement_missing relay=${relayId}`);
    await q.query(
      `INSERT INTO loss_effect_reliance ("attestationId", "relayId", answer, "evidenceState", "statedFinality", "finalityBasis", "certificateStatement",
         "certificateId", "certificateVersion", "certificateExpiresAt", "certificateStatus") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [attestationId, s.relayId, s.answer, s.evidenceState, s.statedFinality, s.finalityBasis, s.certificateStatement,
        s.certificate?.id ?? null, s.certificate?.version ?? null, s.certificate?.expiresAt ?? null, s.certificate?.status ?? null]);
  }
}

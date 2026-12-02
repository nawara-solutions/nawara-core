import { describe, expect, it } from 'vitest';
import {
  SIMULATION_REFUND_CONTRACT_CERTIFICATE, SIMULATION_REFUND_FAILURE_FINALITY_CERTIFICATE, certificateFingerprint, type RefundCapabilityCertificate,
  type RefundCapabilitySubject,
} from '../providers/refund-capabilities.js';
import { REVIEWED_REGISTRY, certificateInvalidations, scopeInvalidations, type CertifiedStatement, type RelianceRegistry, type ScopeObservation } from './reliance-invalidation.js';

/**
 * Core V2 R3-F2 M4b P2a (design Revision 17 §2): the pure classification of reliance invalidations. The database-backed evaluation is covered by
 * `test/r3f2-m4b-p2a-reliance-invalidation.e2e-spec.ts`; these cases reach states a simulation database cannot (expiring and provider certificates).
 */
const FINALITY = SIMULATION_REFUND_FAILURE_FINALITY_CERTIFICATE;
const REFS = [{ id: SIMULATION_REFUND_CONTRACT_CERTIFICATE.id, version: 1 }, { id: FINALITY.id, version: 1 }];
const adapter = (refs = REFS): RefundCapabilitySubject => ({ id: 'simulation', capabilities: { refundCapabilityCertificates: refs } });
const NOW = new Date('2027-01-01T00:00:00.000Z');
const record = (c: RefundCapabilityCertificate = FINALITY) => ({ certificateId: c.id, certificateVersion: c.version, fingerprint: certificateFingerprint(c),
  observation: 'provider_failed' as const, failureCode: 'declined' });
const statement = (over: Partial<CertifiedStatement> = {}, c: RefundCapabilityCertificate = FINALITY): CertifiedStatement => ({
  certificateId: c.id, certificateVersion: c.version, provider: 'simulation', record: record(c),
  mirror: { issuedAt: new Date(c.issuedAt), expiresAt: c.expiresAt ? new Date(c.expiresAt) : null, failureObservations: ['dispatch_rejected', 'provider_failed'] },
  databaseRevokedAt: undefined, ...over,
});
const ctx = (registry: RelianceRegistry = REVIEWED_REGISTRY, now = NOW) => ({ now, simulationEnvironment: true, registry });
const reasons = (xs: Array<{ reason: string; detail: string }>) => xs.map((x) => `${x.reason}:${x.detail}`);

/** A second version of the finality certificate, issued AFTER the reliance and EXPIRING (registry entries are reviewed constants; tests only). */
const v2: RefundCapabilityCertificate = Object.freeze({ ...FINALITY, version: 2, issuedAt: '2026-12-15T00:00:00.000Z', expiresAt: '2027-06-01T00:00:00.000Z' });
const expiring: RefundCapabilityCertificate = Object.freeze({ ...FINALITY, version: 3, issuedAt: '2026-11-23T00:00:00.000Z', expiresAt: '2026-12-20T00:00:00.000Z' });
const withCerts = (...cs: RefundCapabilityCertificate[]): RelianceRegistry => ({ certificates: [SIMULATION_REFUND_CONTRACT_CERTIFICATE, FINALITY, ...cs], revocations: [] });

describe('certificate reasons: independent checks of the stored identity (P2-W: withdrawal is never a revocation)', () => {
  it('nothing changed: no reason', () => {
    expect(certificateInvalidations(statement(), adapter(), ctx())).toEqual([]);
  });

  it('a database revocation is effective at once, whatever its revokedAt (0037); revokedAt is copied as statedAt, never the moment of effect', () => {
    const future = new Date('2030-01-01T00:00:00.000Z');
    const out = certificateInvalidations(statement({ databaseRevokedAt: future }), adapter(), ctx());
    expect(out).toEqual([{ reason: 'certificate_revoked', detail: 'database', statedAt: future }]); // revocation only: no registry_ineligible
  });

  it('a code revocation is effective only once its revokedAt has passed; a malformed revokedAt revokes (fail closed, as resolve)', () => {
    const at = (revokedAt: string): RelianceRegistry => ({ certificates: REVIEWED_REGISTRY.certificates, revocations: [{ id: FINALITY.id, version: 1, revokedAt, reason: 'test' }] });
    expect(certificateInvalidations(statement(), adapter(), ctx(at('2030-01-01T00:00:00.000Z')))).toEqual([]); // future-dated: not yet effective
    expect(reasons(certificateInvalidations(statement(), adapter(), ctx(at('2026-12-01T00:00:00.000Z'))))).toEqual(['certificate_revoked:code_registry']);
    expect(reasons(certificateInvalidations(statement(), adapter(), ctx(at('not-a-date'))))).toEqual(['certificate_revoked:code_registry']);
    expect(certificateInvalidations(statement(), adapter(), ctx(at('2026-12-01T00:00:00.000Z')))[0]!.statedAt).toEqual(new Date('2026-12-01T00:00:00.000Z'));
  });

  it('expiry alone is a NOTE only (certificate_expired), never registry_ineligible: the stored certificate is time-neutral in the structural check', () => {
    const s = statement({}, expiring);
    const out = certificateInvalidations(s, adapter([REFS[0]!, { id: FINALITY.id, version: 3 }]), ctx(withCerts(expiring)));
    expect(out).toEqual([{ reason: 'certificate_expired', detail: 'mirror_expiry', statedAt: new Date(expiring.expiresAt!) }]);
  });

  it('expiry does not MASK a later withdrawal: expired, then the adapter withdraws the declaration -> both reasons', () => {
    const s = statement({}, expiring);
    expect(reasons(certificateInvalidations(s, adapter([REFS[0]!]), ctx(withCerts(expiring))))).toEqual(['certificate_expired:mirror_expiry', 'registry_ineligible:not_granted']);
  });

  it('reasons are independent: revoked AND expired states both (one never hides the other)', () => {
    const s = statement({ databaseRevokedAt: new Date('2026-12-01T00:00:00.000Z') }, expiring);
    expect(reasons(certificateInvalidations(s, adapter([REFS[0]!, { id: FINALITY.id, version: 3 }]), ctx(withCerts(expiring)))))
      .toEqual(['certificate_revoked:database', 'certificate_expired:mirror_expiry']);
  });

  it('registry withdrawal: the certificate removed from the code registry, the adapter missing, another provider, content changed', () => {
    const noFinality: RelianceRegistry = { certificates: [SIMULATION_REFUND_CONTRACT_CERTIFICATE], revocations: [] };
    expect(reasons(certificateInvalidations(statement(), adapter(), ctx(noFinality)))).toEqual(['registry_ineligible:registry_missing']);
    expect(reasons(certificateInvalidations(statement(), undefined, ctx()))).toEqual(['registry_ineligible:not_declared']);
    expect(reasons(certificateInvalidations(statement({ provider: 'other' }), adapter(), ctx()))).toEqual(['registry_ineligible:provider_mismatch']);
    const changed = statement({ record: { ...record(), fingerprint: '0'.repeat(64) } });
    expect(reasons(certificateInvalidations(changed, adapter(), ctx()))).toEqual(['registry_ineligible:certificate_changed']);
    expect(reasons(certificateInvalidations(statement(), adapter(), { ...ctx(), simulationEnvironment: false })))
      .toEqual(['registry_ineligible:simulation_scope_outside_simulation']);
  });

  it('the adapter moved to a NEWER version of the same id issued after the reliance: nothing (as failureFinalityOf: a newer version neither ends nor widens)', () => {
    expect(certificateInvalidations(statement(), adapter([REFS[0]!, { id: FINALITY.id, version: 2 }]), ctx(withCerts(v2)))).toEqual([]);
  });

  it('a SECOND granting certificate declared today makes the declaration ambiguous: registry_ineligible, exactly as the current evaluation', () => {
    const other: RefundCapabilityCertificate = Object.freeze({ ...FINALITY, id: 'simulation-refund-failure-finality-b', issuedAt: '2026-12-15T00:00:00.000Z' });
    expect(reasons(certificateInvalidations(statement(), adapter([...REFS, { id: other.id, version: 1 }]), ctx(withCerts(other))))).toEqual(['registry_ineligible:ambiguous']);
  });

  it('a revoked stored certificate is certificate_revoked only: its own revocation neither decides nor masks the structural check', () => {
    const revoked: RelianceRegistry = { certificates: REVIEWED_REGISTRY.certificates, revocations: [{ id: FINALITY.id, version: 1, revokedAt: '2026-12-01T00:00:00.000Z', reason: 't' }] };
    expect(reasons(certificateInvalidations(statement({ databaseRevokedAt: new Date('2026-12-01T00:00:00.000Z') }), adapter(), ctx(revoked)))).toEqual(['certificate_revoked:database']);
  });

  it('database mirror inconsistencies are certificate_inconsistent (never a revocation or a withdrawal)', () => {
    expect(reasons(certificateInvalidations(statement({ mirror: null }), adapter(), ctx()))).toEqual(['certificate_inconsistent:mirror_missing']);
    const m = statement().mirror!;
    expect(reasons(certificateInvalidations(statement({ mirror: { ...m, failureObservations: ['dispatch_rejected'] } }), adapter(), ctx())))
      .toEqual(['certificate_inconsistent:mirror_not_covering']);
    expect(reasons(certificateInvalidations(statement({ mirror: { ...m, issuedAt: new Date('2030-01-01T00:00:00.000Z') } }), adapter(), ctx())))
      .toEqual(['certificate_inconsistent:mirror_not_yet_valid']);
    expect(reasons(certificateInvalidations(statement({ record: null }), adapter(), ctx()))).toEqual(['certificate_inconsistent:finality_record_missing']);
  });
});

const T0 = new Date('2026-12-02T10:00:00.123Z'); // P0's evaluatedAt, rounded DOWN to milliseconds
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const clean = (over: Partial<ScopeObservation> = {}): ScopeObservation => ({
  evaluatedAt: T0, cleared: [A], scope: [{ id: A, status: 'failed', requestedAt: new Date('2026-12-01T00:00:00.000Z') }], facts: [],
  authorizationEvidence: [], clearedEvidence: { [A]: 'none' }, ...over,
});

describe('scope and money reasons', () => {
  it('nothing changed: no reason', () => {
    expect(scopeInvalidations(clean())).toEqual([]);
  });

  it('scope_changed: a cleared attempt no longer failed, a live or newly failed non-cleared attempt, an unexpected (even dead) new attempt', () => {
    expect(reasons(scopeInvalidations(clean({ scope: [{ id: A, status: 'discrepancy', requestedAt: T0 }] })))).toContain('scope_changed:cleared_not_failed');
    for (const status of ['authorized', 'submitted', 'failed']) {
      expect(reasons(scopeInvalidations(clean({ scope: [...clean().scope, { id: B, status, requestedAt: new Date('2026-11-01T00:00:00.000Z') }] }))))
        .toEqual(['scope_changed:attempt_live']);
    }
    const dead = (requestedAt: Date) => clean({ scope: [...clean().scope, { id: B, status: 'authorization_refused', requestedAt }] });
    expect(reasons(scopeInvalidations(dead(new Date(T0.getTime() + 1))))).toEqual(['scope_changed:new_attempt']);
  });

  it('new_attempt compares at millisecond precision: requested within the millisecond P0 rounded down is NOT new (no false positive)', () => {
    const dead = (requestedAt: Date) => clean({ scope: [...clean().scope, { id: B, status: 'authorization_expired', requestedAt }] });
    expect(scopeInvalidations(dead(new Date(T0.getTime() + 0.4)))).toEqual([]); // T0 + 0.4 ms: the same millisecond as the evaluation
    expect(scopeInvalidations(dead(new Date(T0.getTime() - 5_000)))).toEqual([]);
  });

  it('refund_payout_verified: Payment\'s OWN unconflicted refund fact on a scope attempt, whatever the attempt status (RLSC-1 failed, discrepancy)', () => {
    for (const status of ['failed', 'discrepancy']) {
      const out = scopeInvalidations(clean({ scope: [{ id: A, status, requestedAt: T0 }], facts: [{ id: 'f1', refundAttemptId: A, conflicted: false, allocationBlocked: false }],
        clearedEvidence: { [A]: 'unmatched_fact' } }));
      expect(reasons(out)).toContain('refund_payout_verified:refund_fact');
      expect(reasons(out).filter((r) => r.startsWith('refund_evidence'))).toEqual([]); // fully explained by the verified fact
    }
  });

  it('refund_evidence, NEVER a payout: a conflicted fact, a fact matched only by reference, a blocked allocation, authorization evidence, discrepancy or evidence state alone', () => {
    const only = (o: Partial<ScopeObservation>) => reasons(scopeInvalidations(clean(o))).filter((r) => r.startsWith('refund_'));
    expect(only({ facts: [{ id: 'f', refundAttemptId: A, conflicted: true, allocationBlocked: false }] })).toEqual(['refund_evidence:fact_conflicted']);
    expect(only({ facts: [{ id: 'f', refundAttemptId: B, conflicted: false, allocationBlocked: false }] })).toEqual(['refund_evidence:reference_only']);
    expect(only({ authorizationEvidence: [A] })).toEqual(['refund_evidence:authorization_evidence']);
    expect(only({ scope: [{ id: A, status: 'discrepancy', requestedAt: T0 }] })).toEqual(['refund_evidence:discrepancy_without_fact']);
    expect(only({ clearedEvidence: { [A]: 'notification_pending' } })).toEqual(['refund_evidence:evidence_notification_pending']);
    expect(only({ clearedEvidence: { [A]: 'Weird State!' } })).toEqual(['refund_evidence:evidence_unknown']);
  });

  it('one attempt\'s verified payout never explains ANOTHER attempt\'s authorization evidence: both reasons', () => {
    const two = clean({ scope: [{ id: A, status: 'failed', requestedAt: T0 }, { id: B, status: 'failed', requestedAt: T0 }], cleared: [A, B],
      clearedEvidence: { [A]: 'none', [B]: 'none' }, facts: [{ id: 'f1', refundAttemptId: A, conflicted: false, allocationBlocked: false }] });
    expect(reasons(scopeInvalidations({ ...two, authorizationEvidence: [A, B] }))).toEqual(['refund_payout_verified:refund_fact', 'refund_evidence:authorization_evidence']);
    expect(reasons(scopeInvalidations({ ...two, authorizationEvidence: [A] }))).toEqual(['refund_payout_verified:refund_fact']); // A's own authorization: explained by A's fact
  });

  it('a verified fact AND a conflicted one: both reasons (one never hides or upgrades the other)', () => {
    const out = reasons(scopeInvalidations(clean({ scope: [{ id: A, status: 'failed', requestedAt: T0 }, { id: B, status: 'failed', requestedAt: T0 }], cleared: [A, B],
      clearedEvidence: { [A]: 'none', [B]: 'none' },
      facts: [{ id: 'f1', refundAttemptId: A, conflicted: false, allocationBlocked: false }, { id: 'f2', refundAttemptId: B, conflicted: true, allocationBlocked: false }] })));
    expect(out).toEqual(['refund_payout_verified:refund_fact', 'refund_evidence:fact_conflicted']);
  });
});

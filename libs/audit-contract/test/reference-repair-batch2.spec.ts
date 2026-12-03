import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACTOR_TYPES, AUDIT_ACTIONS, AUDIT_CATALOG, AUDIT_CATEGORIES, AUDIT_CONTRACT_VERSION, AUDIT_OUTCOMES, CORE_PRODUCERS,
  SUPPORTED_AUDIT_VERSIONS, USER_KINDS, validateAuditPayload,
} from '../src/index.js';
import { mayRetainRefusedAuditBody, validateAuditEvent } from '../src/consumer.js';
import { SAMPLE_IDS } from '../src/testing.js';

/**
 * A5.4-AC1 batch 2 (ADR-0064; docs/architecture/core-v2-a5-4-ac1-batch2-decisions.md): two more producer-less reference-repair
 * actions, added consumer-first. Pinned here: the change is additive only (the 56 earlier entries and every contract constant are as
 * before), each new entry accepts precisely the decided shape, and the collapsed-404 record cannot distinguish its three cases. That no
 * application names either action outside the approved producer scope is enforced by the repository check
 * `checkRepairAuditProducerScope` (`npm run check:repo`, A5.4-A3 O2).
 */
type P = Record<string, any>;
const here = dirname(fileURLToPath(import.meta.url));
const BEFORE: Record<string, unknown> = JSON.parse(readFileSync(join(here, 'support/catalog-before-ac1-batch2.json'), 'utf8'));
const UNRESOLVED = 'hierarchy.reference_repair_unresolved';
const MISMATCH = 'hierarchy.reference_anchor_mismatch_detected';
const OPERATIONS = ['reference_repair', 'join_code_creation', 'invitation_creation', 'platform_assignment_grant'];
const ID = SAMPLE_IDS.resource;
const user = (userKind: string) => ({ type: 'user', id: SAMPLE_IDS.user, userKind });
const DETECTOR = { type: 'system', id: 'hierarchy_anchor_detection' };

const unresolved = (over: P = {}): P => ({
  action: UNRESOLVED, actor: user('owner'), organizationId: null, resource: { type: 'organization', id: ID }, outcome: 'denied',
  changes: { reason: 'unresolved' }, ...over,
});
const mismatch = (over: P = {}): P => ({
  action: MISMATCH, actor: DETECTOR, organizationId: null, resource: { type: 'platform', id: ID }, outcome: 'denied',
  changes: { operation: 'reference_repair' }, ...over,
});
const valid = (p: P) => () => validateAuditPayload(p, 'auth-service');


/**
 * Core V2 S2-Audit.3 changed ONE earlier entry, additively: `platform_query.executed` (audit-service's own read record) admits an operator
 * actor, the targets `company` / `operator_platform` and the optional `company_id` / `platform_id` facts. Everything it had is kept.
 */
const S3G_OWNER_CATALOG = ['product.created', 'product.archived', 'price.created', 'price.retired'];
function expectEarlierEntry(action: string, entry: any): void {
  const now = JSON.parse(JSON.stringify(AUDIT_CATALOG.get(action as never)));
  if (S3G_OWNER_CATALOG.includes(action)) { // Core V2 S3g (D-CAT-9): ONLY the Owner user actor was added; everything else is as it was
    expect(entry.actors.user, action).toBeUndefined();
    expect(now.actors.user, action).toEqual(['owner']);
    expect({ ...now, actors: { ...now.actors, user: undefined } }, action).toEqual({ ...entry, actors: { ...(entry.actors as object), user: undefined } });
    return;
  }
  if (action !== 'platform_query.executed') {
    expect(now, action).toEqual(entry);
    return;
  }
  expect(now.actors.user).toEqual([...entry.actors.user, 'operator']);
  expect(now.changes.target.values).toEqual([...entry.changes.target.values, 'company', 'operator_platform']);
  expect(now.changes.company_id).toEqual({ type: 'uuid', shape: 'value', required: false });
  expect(now.changes.platform_id).toEqual({ type: 'uuid', shape: 'value', required: false });
  const strip = (e: any) => ({ ...e, purpose: undefined, actors: { ...e.actors, user: undefined },
    changes: { ...e.changes, target: { ...e.changes.target, values: undefined }, company_id: undefined, platform_id: undefined } });
  expect(JSON.parse(JSON.stringify(strip(now)))).toEqual(JSON.parse(JSON.stringify(strip(entry))));
}

describe('A5.4-AC1 batch 2: additive only', () => {
  it('the 56 earlier entries are exactly as they were (snapshot taken from main before batch 2)', () => {
    expect(Object.keys(BEFORE)).toHaveLength(56);
    for (const [action, entry] of Object.entries(BEFORE)) expectEarlierEntry(action, entry); // S2-Audit.3: one additive change, checked exactly
  });

  it('the catalog grows from 56 to 58 with exactly the two batch 2 actions', () => {
    // Core V2 S2-Audit.2 later added the three authorization receipt actions (D1); batch 2 added exactly its two
    // + the two legal-hold actions of Core V2 S2-Audit.4
    // + the two evidence-grant actions of Core V2 S2-File.1 , file.granted_read (S2-File.2) and the two hold actions (S2-File.3)
    // + the three assistance-request actions of Core V2 S5a (D-9)
    const S2_AUDIT_2 = ['fee_cap.set', 'fee_delegation.granted', 'fee_delegation.revoked', 'fee_proposal.created', 'fee_proposal.withdrawn', 'fee_proposal.approved', 'fee_proposal.rejected' /* Core V2 G6-A */, 'reconciliation_case.evidence_followed_up' /* Core V2 G2 */, 'refund_safety.state_exited' /* Core V2 G3 (DO-44) */, 'stalled_work.escalated', 'stalled_work.state_exited', 'stalled_work.auth_fault_escalated', 'stalled_work.auth_fault_exited' /* Core V2 G3 */, 'reliance_review.opened' /* Core V2 R3-F2 M4b P2b */, 'refund_safety.escalated' /* Core V2 DO-76 S1 */, 'refund_fact.allocation_blocked' /* Core V2 DO-73 (U-3) */, 'payment_dispute.conflict_recorded', 'authorization_receipt.consumed', 'authorization_receipt.issued', 'authorization_receipt.voided', 'audit_legal_hold.placed', 'audit_legal_hold.released', 'file.grant_issued', 'file.grant_revoked', 'file.granted_read', 'file.hold_placed', 'file.hold_released', 'assistance_request.cash_collection_reported', 'assistance_request.created', 'assistance_request.declined', 'assistance_request.settlement_requested', 'cash_return_obligation.opened', 'cash_return_obligation.return_reported', 'cash_return_obligation.confirmed', 'assistance_dispute.opened', 'assistance_dispute.responded', 'assistance_dispute.resolved', 'assistance_request.corrected', 'refund_case.opened', 'refund_case.cancelled', 'refund_case.authorization_relayed', 'refund_attempt.authorized', 'refund_attempt.failed', 'refund_attempt.succeeded', 'refund_authorization.completed', 'refund_case.completed', 'subscription_purchase.reversed', 'payment_dispute.opened', 'provider_fact.associated', 'provider_fact_conflict.recorded', 'payment_late_success.recorded', 'payment_capture_mismatch.recorded', 'reconciliation_case.opened', 'reconciliation_case.resolved', 'financial_loss.recorded', 'financial_loss.adjusted', 'recovery_obligation.written_off', 'payment_dispute.closed', 'payment_dispute.evidence_added', 'payment_dispute.decided', 'fraud_hold.placed', 'fraud_hold.released', 'fraud_hold.expired', 'recovery_obligation.opened', 'recovery_payment.recorded', 'recovery_obligation.recovered', 'recovery_surplus.recorded', 'recovery_surplus.resolved', 'recovery_surplus.recipient_confirmed', 'assistance_late_settlement.attested', 'assistance_late_settlement.applied', 'cash_return_obligation.superseded', 'recovery_restriction.suspended', 'recovery_restriction.suspension_revoked' /* + Core V2 S0-C14 WP A */, 'refund_attempt.discrepancy_recorded', 'refund_allocation.excess_recorded', 'provider_observation.quarantined', 'recovery_review.recorded' /* + Core V2 DO-64 (A1 to A4) */]; // + S5b (E-13); + S6f (R6F-6); + S6g (R6G-9)
    expect(AUDIT_ACTIONS).toHaveLength(58 + S2_AUDIT_2.length);
    expect(AUDIT_ACTIONS.filter((a) => !(a in BEFORE) && !S2_AUDIT_2.includes(a)).sort()).toEqual([MISMATCH, UNRESOLVED]);
  });

  it('no contract constant changes: version, supported versions, user kinds, outcomes, actor types, categories, producers', () => {
    expect(AUDIT_CONTRACT_VERSION).toBe(1);
    expect(SUPPORTED_AUDIT_VERSIONS).toEqual([1, 2]); // Core V2 S2-Audit.1 (ADR-0069 decision 2) added version 2; producers still emit 1
    expect(USER_KINDS).toEqual(['member', 'owner', 'operator']);
    expect(AUDIT_OUTCOMES).toEqual(['succeeded', 'denied']);
    expect(ACTOR_TYPES).toEqual(['user', 'service', 'system']);
    expect(AUDIT_CATEGORIES).toEqual(['security', 'business', 'commercial', 'administrative']);
    expect(CORE_PRODUCERS).toEqual(['auth-service', 'organization-service', 'billing-service', 'payment-service', 'file-service', 'audit-service', 'release-service']);
  });

  it('both actions are owned by auth-service, in the security category, introduced in contract version 1', () => {
    for (const a of [UNRESOLVED, MISMATCH] as const) {
      const e = AUDIT_CATALOG.get(a)!;
      expect([e.producer, e.category, e.since], a).toEqual(['auth-service', 'security', 1]);
    }
  });
});

describe(`${UNRESOLVED} (D1: the collapsed 404)`, () => {
  it('accepts the verified owner, outcome denied, the one reason, for each requested resource type, with organizationId null', () => {
    for (const type of ['company', 'platform', 'organization']) {
      expect(validateAuditPayload(unresolved({ resource: { type, id: ID } }), 'auth-service').organizationId, type).toBeNull();
    }
  });

  it('cannot distinguish its cases: one reason only, and never an organization, even for an Organization the caller named', () => {
    expect(AUDIT_CATALOG.get(UNRESOLVED)!.changes.reason).toMatchObject({ values: ['unresolved'] });
    for (const reason of ['not_found', 'other_company', 'out_of_scope', 'no_authority', 'Unresolved']) {
      expect(valid(unresolved({ changes: { reason } })), reason).toThrow('invalid_changes');
    }
    expect(valid(unresolved({ organizationId: ID }))).toThrow('invalid_organization');
    expect(valid(unresolved({ organizationId: SAMPLE_IDS.organization }))).toThrow('invalid_organization');
    const { organizationId: _, ...missing } = unresolved();
    expect(valid(missing)).toThrow('invalid_organization');
  });

  it('only a verified owner may be the actor', () => {
    for (const k of ['member', 'operator', 'steward', 'admin']) expect(valid(unresolved({ actor: user(k) })), k).toThrow('invalid_actor');
    expect(valid(unresolved({ actor: { type: 'service', id: 'auth-service' } }))).toThrow('invalid_actor');
    expect(valid(unresolved({ actor: DETECTOR }))).toThrow('invalid_actor');
  });

  it('refuses another outcome, missing or extra metadata, a subject and another resource type', () => {
    expect(valid(unresolved({ outcome: 'succeeded' }))).toThrow('invalid_outcome');
    expect(valid(unresolved({ outcome: 'failed' }))).toThrow('invalid_outcome');
    const { changes: _, ...noChanges } = unresolved();
    expect(valid(noChanges)).toThrow('invalid_changes');
    expect(valid(unresolved({ changes: { reason: 'unresolved', placed: false } }))).toThrow('invalid_changes');
    expect(valid(unresolved({ subject: { type: 'user', id: SAMPLE_IDS.subject } }))).toThrow('invalid_subject');
    expect(valid(unresolved({ resource: { type: 'user', id: ID } }))).toThrow('invalid_resource');
  });
});

describe(`${MISMATCH} (D3: the anchor-mismatch incident)`, () => {
  it('accepts the detecting process, outcome denied, each operation code, for a Platform or an Organization, with organizationId null', () => {
    for (const type of ['platform', 'organization']) {
      for (const operation of OPERATIONS) {
        expect(valid(mismatch({ resource: { type, id: ID }, changes: { operation } })), `${type} ${operation}`).not.toThrow();
      }
    }
  });

  it('the operation codes are a closed list (owner_bootstrap is not one: it ensures only a Company, which has no anchor)', () => {
    expect(AUDIT_CATALOG.get(MISMATCH)!.changes.operation).toMatchObject({ values: OPERATIONS });
    for (const operation of ['owner_bootstrap', 'membership_approval', 'Reference_Repair', 'join code creation']) {
      expect(valid(mismatch({ changes: { operation } })), operation).toThrow('invalid_changes');
    }
    const { changes: _, ...noChanges } = mismatch();
    expect(valid(noChanges)).toThrow('invalid_changes');
  });

  it('only the detecting process may be the actor: no user, no service, no other process', () => {
    for (const k of ['owner', 'operator', 'member']) expect(valid(mismatch({ actor: user(k) })), k).toThrow('invalid_actor');
    expect(valid(mismatch({ actor: { type: 'service', id: 'auth-service' } }))).toThrow('invalid_actor');
    expect(valid(mismatch({ actor: { type: 'system', id: 'refresh_reuse_detection' } }))).toThrow('invalid_actor');
  });

  it('refuses a Company resource, an organization, another outcome, a subject and any hierarchy payload beyond the code', () => {
    expect(valid(mismatch({ resource: { type: 'company', id: ID } }))).toThrow('invalid_resource');
    expect(valid(mismatch({ resource: { type: 'organization', id: ID }, organizationId: ID }))).toThrow('invalid_organization');
    expect(valid(mismatch({ outcome: 'succeeded' }))).toThrow('invalid_outcome');
    expect(valid(mismatch({ subject: { type: 'user', id: SAMPLE_IDS.subject } }))).toThrow('invalid_subject');
    expect(valid(mismatch({ changes: { operation: 'reference_repair', parent_id: SAMPLE_IDS.uuidA } }))).toThrow('invalid_changes');
  });
});

describe('consumer side and producers', () => {
  const envelope = (p: P, source = 'auth-service') => {
    const id = '7d6c5b4a-3f2e-4d1c-8b0a-9f8e7d6c5b22';
    return { id, name: `audit.${p.action}`, payload: p, headers: { eventId: id, source, occurredAt: '2026-10-10T10:00:00.000Z', version: 1 } };
  };

  it('audit-service would accept both only from auth-service, and the dead-letter screen keeps their bodies (every value a token)', () => {
    for (const p of [unresolved(), mismatch()]) {
      expect(validateAuditEvent(envelope(p)).category).toBe('security');
      expect(() => validateAuditEvent(envelope(p, 'organization-service'))).toThrow('producer_not_admitted');
      expect(mayRetainRefusedAuditBody(envelope(p))).toBe(true);
    }
  });
});

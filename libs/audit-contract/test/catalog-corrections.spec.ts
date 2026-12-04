import { AUDIT_ACTIONS, AUDIT_CATALOG, validateAuditPayload, type AuditAction } from '../src/index.js';
import { SAMPLE_IDS, sampleAuditPayload, sampleVersion } from '../src/testing.js';

/**
 * Stage 18.7 catalog corrections G1–G5, discovered during real producer integration (each justified by a code path or the persisted model;
 * see the Stage 18.7 record). These tests pin BOTH sides: what became valid, and the boundaries that must stay invalid. Nothing else in
 * the catalog was broadened.
 */
type P = Record<string, any>;
const producer = (a: AuditAction) => AUDIT_CATALOG.get(a)!.producer;
const base = (a: AuditAction): P => JSON.parse(JSON.stringify(sampleAuditPayload(a)));
const ok = (a: AuditAction, over: P) => () => validateAuditPayload({ ...base(a), ...over }, producer(a), sampleVersion(a)); // each action at its own version (S2-Audit.2)
const USER = { type: 'user', id: SAMPLE_IDS.user, userKind: 'member' };
const system = (id: string) => ({ type: 'system', id });

describe('G1: payment.succeeded / payment.failed accept a verified user and the attempt resolver', () => {
  it.each(['payment.succeeded', 'payment.failed'] as const)('%s: user (member / owner / operator), payment_attempt_resolver, and the prior service / webhook actors', (a) => {
    for (const userKind of ['member', 'owner', 'operator']) expect(ok(a, { actor: { ...USER, userKind } })).not.toThrow();
    for (const actor of [system('payment_attempt_resolver'), system('payment_webhook'), { type: 'service', id: 'billing-service' }]) expect(ok(a, { actor })).not.toThrow();
    expect(ok(a, { actor: system('payment_expiry_sweep') })).toThrow('invalid_actor');
    expect(ok(a, { actor: { ...USER, userKind: 'admin' } })).toThrow('invalid_actor');
  });

  it('only there: every other action refuses the resolver, and the other Payment actions still refuse a user', () => {
    for (const a of AUDIT_ACTIONS.filter((x) => x !== 'payment.succeeded' && x !== 'payment.failed')) {
      expect(ok(a, { actor: system('payment_attempt_resolver') }), a).toThrow('invalid_actor');
    }
    for (const a of ['payment.created', 'payment.cancelled', 'payment.expired'] as const) expect(ok(a, { actor: USER }), a).toThrow('invalid_actor');
  });
});

describe('G2: payment_request.cancelled accepts the payment-event consumer and the reconciler', () => {
  it('both processes, and still a user or a service', () => {
    for (const actor of [system('payment_event_consumer'), system('payment_reconciler'), USER, { type: 'service', id: 'some-product' }]) {
      expect(ok('payment_request.cancelled', { actor })).not.toThrow();
    }
    expect(ok('payment_request.cancelled', { actor: system('payment_expiry_sweep') })).toThrow('invalid_actor');
  });

  it('payment_request.created does NOT gain them (a request is only created by a user or a service)', () => {
    for (const id of ['payment_event_consumer', 'payment_reconciler']) expect(ok('payment_request.created', { actor: system(id) })).toThrow('invalid_actor');
  });

  it('the two process codes stay confined to the Billing actions that already had them, plus payment_request.cancelled (and refund_case.completed, Core V2 S6c R6C-11)', () => {
    // + Core V2 S6f (R6F-6): the verified recovery payment and its consequences, applied from Payment's verified success
    const allowed = new Set(['subscription.activated', 'subscription.renewed', 'invoice.paid', 'payment_request.cancelled', 'refund_case.completed', 'recovery_payment.recorded', 'recovery_obligation.recovered', 'recovery_surplus.recorded',
      'financial_loss.adjusted', // + Core V2 S6h-B (R6H-8): a later verified recovery adjusts a write-off
      'reliance_review.opened']); // + Core V2 R3-F2 M4b P2b: a non-financial reliance review from EVT-11 (consumer) or PAY-19 (reconciler)
    for (const a of AUDIT_ACTIONS.filter((x) => !allowed.has(x))) expect(ok(a, { actor: system('payment_event_consumer') }), a).toThrow('invalid_actor');
  });
});

describe('G3: invoice / payment_request actions record the invoice\'s organization, or null for an organization-less invoice', () => {
  const g3 = ['invoice.issued', 'invoice.discarded', 'invoice.paid', 'payment_request.created', 'payment_request.cancelled'] as const;
  it.each(g3)('%s: a UUID or null; never malformed, never a list', (a) => {
    expect(ok(a, { organizationId: SAMPLE_IDS.organization })).not.toThrow();
    expect(ok(a, { organizationId: null })).not.toThrow();
    for (const bad of ['*', 'all', SAMPLE_IDS.organization.toUpperCase(), [SAMPLE_IDS.organization]]) expect(ok(a, { organizationId: bad })).toThrow('invalid_organization');
    const { organizationId: _o, ...missing } = base(a);
    expect(() => validateAuditPayload(missing, producer(a), sampleVersion(a))).toThrow('invalid_organization'); // still explicit, even when null
  });

  it('the subscription actions keep organization REQUIRED (a subscription always belongs to one organization)', () => {
    for (const a of ['subscription.activated', 'subscription.renewed'] as const) expect(ok(a, { organizationId: null }), a).toThrow('invalid_organization');
  });
});

describe('G4: product / price actions record the seller organization, or null when the seller is not an organization', () => {
  it.each(['product.created', 'product.archived', 'price.created', 'price.retired'] as const)('%s: a UUID or null', (a) => {
    expect(ok(a, { organizationId: SAMPLE_IDS.organization })).not.toThrow();
    expect(ok(a, { organizationId: null })).not.toThrow();
    expect(ok(a, { organizationId: 'not-a-uuid' })).toThrow('invalid_organization');
  });

  it('genuinely platform-level actions keep organization NONE', () => {
    for (const a of ['company.created', 'platform.created', 'operator.created', 'owner.password_changed', 'platform_query.executed'] as const) {
      expect(ok(a, { organizationId: SAMPLE_IDS.organization }), a).toThrow('invalid_organization');
    }
  });
});

describe('Core V2 S3g (D-CAT-9): the four catalog actions additionally accept the verified Owner, and nothing else widens', () => {
  const CATALOG = ['product.created', 'product.archived', 'price.created', 'price.retired'] as const;
  const owner = { ...USER, userKind: 'owner' };
  it.each(CATALOG)('%s: the Owner with organization null, and still the producer service (with or without its seller organization)', (a) => {
    expect(ok(a, { actor: owner, organizationId: null })).not.toThrow();
    expect(ok(a, { actor: { type: 'service', id: 'some-product' }, organizationId: null })).not.toThrow();
    expect(ok(a, { actor: { type: 'service', id: 'some-product' }, organizationId: SAMPLE_IDS.organization })).not.toThrow();
  });

  it.each(CATALOG)('%s: a member, an operator, an unknown kind and every system actor are still refused; the meaning (category, changes) is unchanged', (a) => {
    for (const userKind of ['member', 'operator', 'admin']) expect(ok(a, { actor: { ...USER, userKind } }), userKind).toThrow('invalid_actor');
    for (const id of ['payment_event_consumer', 'payment_reconciler', 'billing-owner']) expect(ok(a, { actor: system(id) }), id).toThrow('invalid_actor');
    const entry = AUDIT_CATALOG.get(a)!;
    expect([entry.producer, entry.category, entry.organization, entry.since]).toEqual(['billing-service', 'administrative', 'optional', 1]);
    expect(entry.actors).toEqual({ user: ['owner'], service: true });
  });

  it('no other Billing action gains a user kind', () => {
    const billingWithUser = AUDIT_ACTIONS.filter((a) => AUDIT_CATALOG.get(a)!.producer === 'billing-service' && AUDIT_CATALOG.get(a)!.actors.user);
    // + the three member-only assistance-request actions Core V2 S5a added later (D-9): new actions, not a widening of an existing one
    const S5A = ['assistance_request.cash_collection_reported', 'assistance_request.created', 'assistance_request.declined', 'assistance_request.settlement_requested', 'cash_return_obligation.return_reported', // + S5b (E-13)
      'cash_return_obligation.confirmed', 'assistance_dispute.opened', 'assistance_dispute.responded']; // + S5c (H-3 to H-5): the beneficiary or the Organization actor
    const S5C_OWNER = ['assistance_dispute.resolved', 'assistance_request.corrected', // + S5c (H-2, H-6): the Owner only, with a dedicated step-up
      'refund_case.opened', 'refund_case.cancelled', // + S6a (R6A-2): the Owner of the seller Company
      'refund_case.authorization_relayed', // + S6b (R6B-7): the Owner of the seller Company relays a refund authorization
      'fraud_hold.placed', 'fraud_hold.released']; // + S6e-H (H-7): the Owner of the seller Company, with dedicated factor-only receipts
    // + Core V2 S6f (R6F-1, R6F-5, R6F-6): the Owner's evidenced external repayment (or the refund effect worker), and the receiving Organization's administrator
    const S6F = ['recovery_surplus.resolved', 'recovery_surplus.recipient_confirmed'];
    // + Core V2 S6g (R6G-9): the beneficiary's attestation (member); the Owner's application and the supersession it causes (owner)
    const S6G = ['assistance_late_settlement.attested', 'assistance_late_settlement.applied', 'cash_return_obligation.superseded'];
    // + Core V2 S6h-B (R6H-2, R6H-8): the Owner's acknowledgement of a review-only case, the write-off and its loss
    const S6H = ['reconciliation_case.resolved', 'financial_loss.recorded', 'recovery_obligation.written_off'];
    // + Core V2 S0-C14 WP A (items 10, 11): the Owner's T3 suspension and its revocation, each with its own factor-only receipt
    const S0C14 = ['recovery_restriction.suspended', 'recovery_restriction.suspension_revoked'];
    // + Core V2 G6-A (DO-67): the S3f fee command facts; the Owner sets caps, delegates and decides, a delegated operator proposes and withdraws
    const G6A_OWNER = ['fee_cap.set', 'fee_delegation.granted', 'fee_delegation.revoked', 'fee_proposal.approved', 'fee_proposal.rejected'];
    const G6A_OPERATOR = ['fee_proposal.created', 'fee_proposal.withdrawn'];
    expect(billingWithUser.sort()).toEqual(['invoice.discarded', 'invoice.issued', 'payment_request.cancelled', 'payment_request.created', ...CATALOG, ...S5A, ...S5C_OWNER, ...S6F, ...S6G, ...S6H, ...S0C14, ...G6A_OWNER, ...G6A_OPERATOR].sort());
    for (const a of G6A_OWNER) expect(AUDIT_CATALOG.get(a as never)!.actors).toEqual({ user: ['owner'] });
    for (const a of G6A_OPERATOR) expect(AUDIT_CATALOG.get(a as never)!.actors).toEqual({ user: ['operator'] });
    expect(AUDIT_CATALOG.get('assistance_late_settlement.attested' as never)!.actors).toEqual({ user: ['member'] });
    for (const a of ['assistance_late_settlement.applied', 'cash_return_obligation.superseded']) expect(AUDIT_CATALOG.get(a as never)!.actors).toEqual({ user: ['owner'] });
    expect(AUDIT_CATALOG.get('recovery_surplus.resolved' as never)!.actors).toEqual({ user: ['owner'], system: ['refund_effect_worker'] });
    expect(AUDIT_CATALOG.get('recovery_surplus.recipient_confirmed' as never)!.actors).toEqual({ user: ['member'] });
    for (const a of S0C14) expect(AUDIT_CATALOG.get(a as never)!.actors).toEqual({ user: ['owner'] });
    for (const a of S5C_OWNER) expect(AUDIT_CATALOG.get(a as never)!.actors).toEqual({ user: ['owner'] });
    for (const a of S5A) expect(AUDIT_CATALOG.get(a as never)!.actors).toEqual({ user: ['member'] });
    expect(AUDIT_CATALOG.get('cash_return_obligation.opened' as never)!.actors).toEqual({ system: ['assistance_sweep', 'refund_effect_worker'] }); // S5b: Billing's own sweep, never a user // + Core V2 S6d (R6D-2): the refund effect worker opens refund-origin obligations
  });
});

describe('G5: organization.updated accepts a member (an org-admin member of THAT organization, per Organization\'s own authorization)', () => {
  it('member, owner, operator and a service are accepted; the kind is recorded as given, never another kind', () => {
    for (const userKind of ['member', 'owner', 'operator']) {
      const p = validateAuditPayload({ ...base('organization.updated'), actor: { ...USER, userKind } }, producer('organization.updated'));
      expect(p.actor).toEqual({ ...USER, userKind });
    }
    expect(ok('organization.updated', { actor: { type: 'service', id: 'provisioning' } })).not.toThrow();
    expect(ok('organization.updated', { actor: { ...USER, userKind: 'admin' } })).toThrow('invalid_actor');
    expect(ok('organization.updated', { actor: system('payment_reconciler') })).toThrow('invalid_actor');
  });

  it('the organization is still the resource itself (self): another organization, or none, is refused', () => {
    const p = base('organization.updated');
    expect(ok('organization.updated', { actor: USER, organizationId: p.resource.id })).not.toThrow();
    expect(ok('organization.updated', { actor: USER, organizationId: SAMPLE_IDS.user })).toThrow('invalid_organization');
    expect(ok('organization.updated', { actor: USER, organizationId: null })).toThrow('invalid_organization');
  });

  it('only there: organization.created and every platform / company action still refuse a member', () => {
    for (const a of ['organization.created', 'platform.created', 'platform.updated'] as const) {
      expect(ok(a, { actor: USER }), a).toThrow('invalid_actor');
      expect(ok(a, { actor: { ...USER, userKind: 'owner' } }), a).not.toThrow();
    }
    for (const a of ['company.created', 'company.updated'] as const) expect(ok(a, { actor: USER }), a).toThrow('invalid_actor');
  });
});

describe('nothing else was broadened', () => {
  it('the catalog has the 50 actions of Stage 18.7 plus the two of Stage 20.3, the two of Stage 20.4 and the four of A5.4-AC1 (batches 1 and 2), and only the corrected entries changed their actor or organization rules (snapshot of the rest)', () => {
    expect(AUDIT_ACTIONS).toHaveLength(136); // + Core V2 DO-64: the four financial exception actions (A1 to A4); + Core V2 R3-F2 M4b P2b: reliance_review.opened; + Core V2 G6-A: the seven fee actions; // + Core V2 G2: reconciliation_case.evidence_followed_up; + Core V2 G3 (DO-44): refund_safety.state_exited; + Core V2 G3: the four stalled_work actions; + Core V2 DO-76 S1: refund_safety.escalated; + Core V2 DO-73 (U-3): refund_fact.allocation_blocked; + Core V2 S0-C14 WP A: recovery_restriction.suspended, recovery_restriction.suspension_revoked; + Core V2 S0-C13 Part A: payment_dispute.conflict_recorded; + Core V2 S0-C12 (item 10): payment_late_success.recorded, payment_capture_mismatch.recorded; + Core V2 S6h-B (R6H-11): the five reconciliation and loss actions; + Core V2 S6h-P (R6H-3): provider_fact.associated; + Core V2 S6g (R6G-9): the three late-settlement actions; + Core V2 S6f (R6F-6): the six recovery actions; + Core V2 S6e-H (H-7): the three fraud_hold actions; + Core V2 S6e-D (R6E-8): the four payment_dispute actions; + Core V2 S6c (R6C-11): refund_authorization.completed, refund_case.completed; + Core V2 S6d (R6D-5): subscription_purchase.reversed; // + the three assistance-request actions of Core V2 S5a (D-9), the three settlement / cash-return actions of S5b (E-13), the five confirmation / dispute / correction actions of S5c, the two refund-case actions of S6a and the four refund actions of S6b (R6B-7); + the three authorization receipt actions of Core V2 S2-Audit.2 (D1), the two legal-hold actions of S2-Audit.4, the two evidence-grant actions of S2-File.1, file.granted_read (S2-File.2) and the two hold actions of S2-File.3
    expect(AUDIT_ACTIONS.filter((a) => AUDIT_CATALOG.get(a)!.producer === 'release-service'))
      .toEqual(['release.registered', 'release.published', 'release.withdrawn', 'compatibility_policy.changed']); // Stages 20.3 / 20.4 (ADR-0051 §9), additive
    const corrected = new Set(['payment.succeeded', 'payment.failed', 'payment_request.cancelled', 'invoice.issued', 'invoice.discarded', 'invoice.paid', 'payment_request.created',
      'product.created', 'product.archived', 'price.created', 'price.retired']);
    const optional = AUDIT_ACTIONS.filter((a) => AUDIT_CATALOG.get(a)!.organization === 'optional' && !corrected.has(a));
    expect(optional.sort()).toEqual(['file.deleted', 'file.grant_issued', 'file.grant_revoked', 'file.granted_read', 'file.hold_placed', 'file.hold_released', 'file.integrity_incident', 'payment.cancelled', 'payment.created', 'payment.expired', 'payment.failed', 'payment.succeeded', 'refund_attempt.authorized', 'refund_attempt.discrepancy_recorded' /* + Core V2 DO-64 A1 */, 'refund_attempt.failed', 'refund_attempt.succeeded', 'refund_authorization.completed', 'refund_case.authorization_relayed', 'refund_case.cancelled', 'refund_case.completed', 'refund_case.opened', 'refund_fact.allocation_blocked', 'refund_safety.escalated', 'refund_safety.state_exited', 'stalled_work.escalated', 'stalled_work.state_exited', 'subscription_purchase.reversed', 'payment_dispute.opened', 'reconciliation_case.opened', 'reconciliation_case.resolved', 'refund_allocation.excess_recorded' /* + Core V2 DO-64 A2 */, 'reconciliation_case.evidence_followed_up', 'financial_loss.recorded', 'financial_loss.adjusted', 'provider_fact.associated', 'provider_fact_conflict.recorded', 'payment_late_success.recorded', 'payment_capture_mismatch.recorded', 'payment_dispute.closed', 'payment_dispute.conflict_recorded', 'payment_dispute.evidence_added', 'payment_dispute.decided'].filter((a) => !corrected.has(a)).sort());
    const withUser = AUDIT_ACTIONS.filter((a) => AUDIT_CATALOG.get(a)!.producer === 'payment-service' && AUDIT_CATALOG.get(a)!.actors.user);
    // + Core V2 S6e-D (R6E-8): the Owner's own dispute evidence and decision (owner only: no member or operator); + Core V2 S6h-P (R6H-3): the Owner's association
    expect(withUser.sort()).toEqual(['payment.failed', 'payment.succeeded', 'payment_dispute.decided', 'payment_dispute.evidence_added', 'provider_fact.associated']);
    for (const a of ['payment_dispute.decided', 'payment_dispute.evidence_added'] as const) expect(AUDIT_CATALOG.get(a)!.actors.user, a).toEqual(['owner']);
  });

  it('exactly these actions accept a member: the 13 of Stage 18.4, plus G1 (payment.succeeded / failed), G5 (organization.updated), the A5.4-AC1 repair denial and the three S5a assistance-request actions', () => {
    const member = AUDIT_ACTIONS.filter((a) => (AUDIT_CATALOG.get(a)!.actors.user ?? []).includes('member' as never));
    const stage184 = ['membership.approved', 'membership.rejected', 'membership.revoked', 'membership.admin_provisioned', 'join_code.created', 'join_code.revoked',
      'admin_invitation.created', 'admin_invitation.revoked', 'hierarchy.admin_operation_denied', 'invoice.issued', 'invoice.discarded', 'payment_request.created',
      'payment_request.cancelled'];
    expect(member.sort()).toEqual([...stage184, 'payment.succeeded', 'payment.failed', 'organization.updated', 'hierarchy.reference_repair_denied', 'assistance_request.cash_collection_reported', 'assistance_request.created', 'assistance_request.declined', 'assistance_request.settlement_requested', 'cash_return_obligation.return_reported',
      'cash_return_obligation.confirmed', 'assistance_dispute.opened', 'assistance_dispute.responded', 'recovery_surplus.recipient_confirmed', 'assistance_late_settlement.attested'].sort()); // + S6f (R6F-1); + S6g (R6G-2)
    // Every other action refuses a member outright.
    for (const a of AUDIT_ACTIONS.filter((x) => !member.includes(x))) expect(ok(a, { actor: USER }), a).toThrow('invalid_actor');
  });
});

describe('Stage 19.2: account.disabled accepts the closed suspension reason (ADR-0050 D6), and nothing else widens', () => {
  const owner = { type: 'user', id: SAMPLE_IDS.user, userKind: 'owner' };
  it.each(['compromised_account', 'security_incident', 'policy_violation'])('%s is accepted; no reason (the operator block) still is', (reason) => {
    expect(ok('account.disabled', { actor: owner, changes: { reason } })).not.toThrow();
    expect(ok('account.disabled', { actor: owner })).not.toThrow();
  });

  it('owner_request, free text, a non-string, another key and an empty object are refused', () => {
    for (const changes of [{ reason: 'owner_request' }, { reason: 'he was rude' }, { reason: 'x'.repeat(200) }, { reason: 7 }, { note: 'free text' }, { reason: 'compromised_account', note: 'x' }, {}]) {
      expect(ok('account.disabled', { actor: owner, changes }), JSON.stringify(changes)).toThrow('invalid_changes');
    }
  });

  it('the actor stays owner-only, the organization stays none, and account.enabled still carries no changes', () => {
    for (const userKind of ['operator', 'member']) expect(ok('account.disabled', { actor: { ...owner, userKind } }), userKind).toThrow('invalid_actor');
    expect(ok('account.disabled', { actor: owner, organizationId: SAMPLE_IDS.organization })).toThrow('invalid_organization');
    expect(ok('account.enabled', { actor: owner, changes: { reason: 'compromised_account' } })).toThrow('invalid_changes');
  });
});

describe('Stage 19.3: platform_query.executed accepts a verified Company owner (Audit-X) and the queried organization, nothing else widens', () => {
  const owner = { type: 'user', id: SAMPLE_IDS.user, userKind: 'owner' };
  const facts = { target: 'organization', window_days: 29, result_count: 3, page: 'first', filtered: false };
  it('an owner actor with organization_id, and the unchanged service reader without it', () => {
    expect(ok('platform_query.executed', { actor: owner, changes: { ...facts, organization_id: SAMPLE_IDS.organization } })).not.toThrow();
    expect(ok('platform_query.executed', { actor: { type: 'service', id: 'platform-reader' }, changes: { ...facts, target: 'all' } })).not.toThrow();
  });

  it('members and system actors are refused (an operator is admitted since S2-Audit.3); the record stays platform-level; organization_id is a UUID', () => {
    expect(ok('platform_query.executed', { actor: { ...owner, userKind: 'member' }, changes: facts })).toThrow('invalid_actor');
    expect(ok('platform_query.executed', { actor: { ...owner, userKind: 'operator' }, changes: { ...facts, target: 'operator_platform', platform_id: SAMPLE_IDS.uuidA } })).not.toThrow();
    expect(ok('platform_query.executed', { actor: system('audit_query'), changes: facts })).toThrow('invalid_actor');
    expect(ok('platform_query.executed', { actor: owner, organizationId: SAMPLE_IDS.organization, changes: facts })).toThrow('invalid_organization');
    for (const bad of ['*', 'all', [SAMPLE_IDS.organization]]) expect(ok('platform_query.executed', { actor: owner, changes: { ...facts, organization_id: bad } })).toThrow('invalid_changes');
  });

  it('no other audit-service action gains an owner actor', () => {
    // S2-Audit.4: the legal-hold records are an owner's by design (H1); no other audit-service action gains one
    for (const a of AUDIT_ACTIONS.filter((x) => producer(x) === 'audit-service' && x !== 'platform_query.executed' && !x.startsWith('audit_legal_hold.'))) expect(ok(a, { actor: owner }), a).toThrow('invalid_actor');
  });
});

import type { AuditCategory, AuditOutcome, UserKind } from './contract.js';

/**
 * THE Core audit catalog, version 1 (ADR-0049 A51). The only source of valid audit actions: an action that is not here does not exist,
 * for producers and for audit-service alike. Each entry is declarative, and the validator reads nothing else.
 *
 * Adding an action = a reviewed change to this file, justified against the A7 selection rule, plus the regenerated catalog document
 * (`npm run catalog:doc -w @nawara/audit-contract`; a test fails while the two differ). A rename is a new action plus a deprecation,
 * never an edit of a published name (A13). Audit-service is deployed with a new catalog BEFORE a producer emits the new action.
 *
 * The catalog records THAT an action occurred and who owns it; it is never business truth (the owning service remains the authority).
 */

/**
 * The Core services that may own catalog actions. notification-service owns none in V1 (no privileged capability exists). audit-service
 * owns exactly one (Stage 18.6): the record of a privileged platform-scope read, which it writes itself (never over the bus).
 * release-service (Stage 20.3, ADR-0051 §9) owns its release-management actions.
 */
export const CORE_PRODUCERS = ['auth-service', 'organization-service', 'billing-service', 'payment-service', 'file-service', 'audit-service', 'release-service'] as const;
export type CoreProducer = (typeof CORE_PRODUCERS)[number];

export type ChangeType = 'code' | 'uuid' | 'boolean' | 'integer' | 'timestamp' | 'token';

/**
 * One allowed change fact. `value`: a scalar. `transition`: exactly `{ from, to }` of scalars, which must differ.
 * `code` values are always a closed enumeration (`values`): no free text can reach a change. Core V2 S2-Audit.4: `token` is a bounded,
 * grammar-validated code (`^[a-z][a-z0-9_]{0,63}$`: lowercase, digits, underscore) for a value whose vocabulary is the recording
 * service's (the legal-hold reason code, Owner decision H6, validated like the receipt `reason`): never free text, never a space.
 */
export type ChangeSpec =
  | { type: 'code'; shape: 'value' | 'transition'; required: boolean; values: readonly string[] }
  | { type: 'integer'; shape: 'value' | 'transition'; required: boolean; min: number; max: number }
  | { type: 'uuid' | 'boolean' | 'timestamp' | 'token'; shape: 'value' | 'transition'; required: boolean };

/**
 * Where `organizationId` comes from (A11), always resolved by the producer from its own rows:
 * - `required`: the resource belongs to exactly one organization (a UUID);
 * - `none`: a platform-level record (`null`);
 * - `optional`: the resource may or may not belong to one (UUID or `null`, as recorded on the resource);
 * - `self`: the resource IS the organization (`organizationId` must equal `resource.id`);
 * - `resource`: the organization when `resource.type` is `organization` (then equal to `resource.id`), `null` otherwise.
 */
export type OrganizationRule = 'required' | 'none' | 'optional' | 'self' | 'resource';

export type SubjectRule = { rule: 'forbidden' } | { rule: 'required' | 'optional'; type: string };

/**
 * Core V2 S2-Audit.1 (ADR-0069 decisions 2 and 4): whether the action's producer may assert a Company and / or a Platform in a version-2
 * event (`required`: always; `optional`: when recorded on the resource). Absent = the field is refused for the action. Granting it to an
 * action is a reviewed catalog decision (like adding the action itself). A rule applies to version-2 events (Core V2 G6-C): the writer
 * emits version 2 for a scoped action, and a version-1 event of it carries no scope. An assertion becomes trusted scope only when the
 * producer's identity is broker-verified (decision 4); ownership is never inferred.
 */
export interface ScopeRule {
  company?: 'required' | 'optional';
  platform?: 'required' | 'optional';
}

/**
 * Core V2 S2-Audit.2 (ADR-0069 decision 3, D5): the action records a verified human approver as `approvedBy` (a user reference of one
 * of `userKinds`). Absent = `approvedBy` is refused for the action. The recording service must take it from its own verification.
 */
export interface ApprovalRule {
  required: boolean;
  userKinds: readonly UserKind[];
}

/** Core V2 F-22 / G6-B: the receipt attribution an action carries (see `CatalogEntry.attribution`). */
export interface AttributionRule {
  /** The tuple also names the consumer's reference (`consume_ref`): only the consumption. */
  consumeRef: boolean;
}

export interface ActorRule {
  /** Allowed user kinds when a verified user acts; absent = a user actor is not allowed. */
  user?: readonly UserKind[];
  /** A trusted service (its caller name) may be the actor. */
  service?: boolean;
  /** The producer's automated processes that may be the actor (their exact codes). */
  system?: readonly string[];
}

export interface CatalogEntry {
  /** The ONE service that may emit this action. */
  producer: CoreProducer;
  category: AuditCategory;
  /** The contract version that introduced the action. */
  since: number;
  actors: ActorRule;
  organization: OrganizationRule;
  /** The resource type(s); one in every entry except a denial that can target several kinds of object. */
  resource: readonly string[];
  subject: SubjectRule;
  outcomes: readonly AuditOutcome[];
  changes: Readonly<Record<string, ChangeSpec>>;
  /**
   * Core V2 S2-Audit.1: the scope a version-2 event of this action may assert. Granted to the three `authorization_receipt.*` actions
   * (S2-Audit.2, Owner decision D3: Company, from Auth's own Owner–Company row) and, Company only, to the Billing and Payment facts of the
   * approved G6-C matrix (`G6C_COMPANY_SCOPE`) and, optionally, to `financial_loss.recorded` (`CHECKOUT_LOSS_COMPANY_SCOPE`) and to the
   * refund safety exit (`RECEIPT_BOUND_OPTIONAL_COMPANY_SCOPE`, Core V2 DO-59, 2026-12-03) and, required, to the two Owner recovery restriction
   * suspension actions (`CONSUMED_RECEIPT_COMPANY_SCOPE`, Core V2 DO-64 package 3, 2026-12-06); every other action asserts none.
   */
  scope?: Readonly<ScopeRule>;
  /** Core V2 S2-Audit.2: whether the action records `approvedBy` (only `authorization_receipt.consumed`, D5). */
  approval?: Readonly<ApprovalRule>;
  /**
   * Core V2 F-22 / G6-B (DO-62; the Owner's D-F22-2, D-F22-3): the action may carry a receipt attribution tuple in its `changes`
   * (`operation`, `target_type`, `target_id`, and `consume_ref` when `consumeRef` is true). Absent entirely (an event written before the
   * attribution existed) or complete and consistent with `RECEIPT_OPERATIONS`; anything partial or contradictory is `invalid_changes`.
   */
  attribution?: Readonly<AttributionRule>;
  /** Why the action has central accountability value (A7); shown in the catalog document. */
  purpose: string;
}

const USERS_ALL = ['member', 'owner', 'operator'] as const;
const AUTHORITY = { type: 'code', shape: 'value', required: true, values: ['owner', 'operator', 'org_admin'] } as const;
const OK = ['succeeded'] as const;
const DENIED = ['denied'] as const;
const NO_SUBJECT = { rule: 'forbidden' } as const;
const SUBJECT_USER = { rule: 'required', type: 'user' } as const;
const NONE = {} as const;
/** Core V2 S2-Audit.2 (D3): the authorization receipts' scope: their Company, always. No Platform. */
const RECEIPT_SCOPE = { company: 'required' } as const;
/**
 * Core V2 F-22 / G6-B (DO-62; ADR-0070; the Owner's D-F22-1 to D-F22-4, 2026-11-22): the ten Auth receipt operations, each with the ONE
 * service that may consume it (Auth's `receipt-binding.ts` audience, F-7) and the binding identifier that names what the Owner approved
 * (`target_type`, `target_id`). The order is the operations' order in Auth's binding grammar. This table neither creates an operation nor
 * grants a consumer: it states, for Audit, the matrix Auth's binding already enforces (Auth's tests prove the two equal).
 *
 * `target_type` is the Audit resource type of the same entity where Audit has one (`refund_case`, `payment_dispute`,
 * `provider_transaction_fact`, `fraud_hold`, `recovery_surplus`, `assistance_late_settlement`, `recovery_obligation`); a recovery-restriction
 * suspension has no Audit resource of its own and is named as Billing records it (`recovery_restriction_suspension`).
 */
export const RECEIPT_OPERATIONS = {
  refund: { audience: 'payment-service', targetType: 'refund_case' },
  dispute_decision: { audience: 'payment-service', targetType: 'payment_dispute' },
  fraud_hold_place: { audience: 'billing-service', targetType: 'fraud_hold' },
  fraud_hold_release: { audience: 'billing-service', targetType: 'fraud_hold' },
  recovery_surplus_external: { audience: 'billing-service', targetType: 'recovery_surplus' },
  late_settlement_apply: { audience: 'billing-service', targetType: 'assistance_late_settlement' },
  provider_fact_associate: { audience: 'payment-service', targetType: 'provider_transaction_fact' },
  recovery_write_off: { audience: 'billing-service', targetType: 'recovery_obligation' },
  recovery_restriction_suspend: { audience: 'billing-service', targetType: 'recovery_restriction_suspension' },
  recovery_restriction_revoke: { audience: 'billing-service', targetType: 'recovery_restriction_suspension' },
} as const satisfies Record<string, { audience: CoreProducer; targetType: string }>;
export type ReceiptOperation = keyof typeof RECEIPT_OPERATIONS;
const RECEIPT_OPERATION_CODES = Object.keys(RECEIPT_OPERATIONS) as ReceiptOperation[];
const RECEIPT_TARGET_TYPES = [...new Set(Object.values(RECEIPT_OPERATIONS).map((o) => o.targetType))];
/**
 * The attribution change facts of the three receipt actions: all optional in the catalog (D-F22-3: a version-2 event written before them
 * stays valid), but present all together or not at all (the `attribution` rule; the validator enforces the tuple).
 */
const RECEIPT_ATTRIBUTION = {
  operation: { type: 'code', shape: 'value', required: false, values: RECEIPT_OPERATION_CODES },
  target_type: { type: 'code', shape: 'value', required: false, values: RECEIPT_TARGET_TYPES },
  target_id: { type: 'uuid', shape: 'value', required: false },
} as const;
const RECEIPT_CONSUMPTION_ATTRIBUTION = { ...RECEIPT_ATTRIBUTION, consume_ref: { type: 'uuid', shape: 'value', required: false } } as const;
/**
 * Core V2 G6-C (DO-59; the Owner's G6-C GO, 2026-11-20): the Company, required, of a Billing or Payment fact whose Company is
 * AUTHORITATIVE in the producer's own row: the Owner's Company per Auth's live answer (refund cases, fraud holds), the immutable
 * `billing_platform` of the fact's Platform (fee facts), or the Company of an Auth-consumed receipt (refund attempts). Never a Platform
 * (no operator visibility); never from a seller a service caller asserted. Granted per action by the reviewed matrix only.
 */
const G6C_COMPANY_SCOPE = { company: 'required' } as const;
/**
 * Core V2 G6 financial-loss provenance (the Owner's GO, 2026-11-21: D-FL-1 Option D, D-FL-2 to D-FL-5): the Company, OPTIONAL, of
 * `financial_loss.recorded` only. Billing asserts it solely for an `over_return` or `direct_chargeback_write_off` whose whole checkout
 * ownership chain it proves in the loss's transaction (the reserved `billing-checkout` invoice, its one product, the append-only
 * `billing_platform` Company agreeing with the invoice seller, the product seller and the loss); every other loss (a service caller's
 * invoice, assistance, recovery, a `recovery_write_off`) is emitted version 2 with no Company. Never a Platform. Audit cannot tell the
 * kinds apart: the proof is Billing's (`apps/billing-service/src/reconciliation/loss-scope.ts`).
 */
const CHECKOUT_LOSS_COMPANY_SCOPE = { company: 'optional' } as const;
/**
 * Core V2 DO-59 / DO-61 (the Owner's Financial Audit Completeness GO and scope decision, 2026-12-03): the Company, OPTIONAL, of a refund safety
 * EXIT (`refund_safety.state_exited`). Payment asserts it ONLY when the refund attempt's receipt was consumed by Auth (`refund_attempt.receiptId`
 * set: the Company Auth bound); otherwise the attempt's Company is only the seller Billing asserted, and the event carries no Company. Never a
 * Platform.
 *
 * Deliberate limitation (the Owner's PR #575 decision, Option B, 2026-12-04): `refund_safety.escalated` stays UNSCOPED, version 1. A recovery
 * session writes it, and the D-R1E recovery guard (Payment migration 0041, `refund_recovery_outbox`) binds that record byte-exact to version 1
 * with no Company; scoping it would make every escalation version 2 and the guard would refuse the recovery. The guard is kept unchanged; any
 * guard enhancement (Option A) is a separately reviewed proposal.
 */
const RECEIPT_BOUND_OPTIONAL_COMPANY_SCOPE = { company: 'optional' } as const;
/**
 * Core V2 DO-64 package 3 (the Owner's decision, Option A, 2026-12-06): the REQUIRED Company of an Owner's recovery restriction suspension and
 * its revocation: the Company Auth confirmed when it CONSUMED the dedicated `recovery_restriction_suspend` / `_revoke` receipt (the live
 * Owner of exactly that Company, allowed on the obligation's Platform), never a value Billing derived on its own.
 *
 * Deliberately NOT scoped (D-4, D-FL-3, D-FL-4; F7 gated): `recovery_obligation.opened`, `.recovered` and `.written_off`. An obligation's own
 * Company comes from `billing_platform` of the assistance request's Platform, which is anchored on the Organization reference; that reference
 * is not authoritative until F7, so an immutable row is not proof of authoritative ownership. Scoping them needs F7 and a separate decision.
 */
const CONSUMED_RECEIPT_COMPANY_SCOPE = { company: 'required' } as const;


const SPEC = {
  // ------------------------------------------------------------------------------------------------ auth-service (emits after its outbox, 18.7)
  'membership.approved': {
    producer: 'auth-service', category: 'business', since: 1, actors: { user: USERS_ALL }, organization: 'required',
    resource: ['membership'], subject: SUBJECT_USER, outcomes: OK, changes: { authority: AUTHORITY },
    purpose: 'A person is admitted into an organization: access is granted by an identified administrator.',
  },
  'membership.rejected': {
    producer: 'auth-service', category: 'business', since: 1, actors: { user: USERS_ALL }, organization: 'required',
    resource: ['membership'], subject: SUBJECT_USER, outcomes: OK, changes: { authority: AUTHORITY },
    purpose: 'A request to join an organization is refused by an identified administrator.',
  },
  'membership.revoked': {
    producer: 'auth-service', category: 'business', since: 1, actors: { user: USERS_ALL }, organization: 'required',
    resource: ['membership'], subject: SUBJECT_USER, outcomes: OK,
    changes: { authority: AUTHORITY, was_admin: { type: 'boolean', shape: 'value', required: true } },
    purpose: 'A member loses access to an organization (and any administrator capability with it).',
  },
  'membership.admin_granted': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'required',
    resource: ['membership'], subject: SUBJECT_USER, outcomes: OK, changes: NONE,
    purpose: 'An owner makes a member an organization administrator (a privilege grant, with step-up).',
  },
  'membership.admin_revoked': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'required',
    resource: ['membership'], subject: SUBJECT_USER, outcomes: OK, changes: NONE,
    purpose: 'An owner removes the administrator capability of a member.',
  },
  'membership.admin_provisioned': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['member'] }, organization: 'required',
    resource: ['membership'], subject: NO_SUBJECT, outcomes: OK,
    changes: { invitation_id: { type: 'uuid', shape: 'value', required: true } },
    purpose: 'An administrator invitation is consumed: a new organization administrator exists.',
  },
  'join_code.created': {
    producer: 'auth-service', category: 'administrative', since: 1, actors: { user: USERS_ALL }, organization: 'required',
    resource: ['join_code'], subject: NO_SUBJECT, outcomes: OK, changes: { authority: AUTHORITY },
    purpose: 'A new way to enter an organization is opened.',
  },
  'join_code.revoked': {
    producer: 'auth-service', category: 'administrative', since: 1, actors: { user: USERS_ALL }, organization: 'required',
    resource: ['join_code'], subject: NO_SUBJECT, outcomes: OK, changes: { authority: AUTHORITY },
    purpose: 'A way to enter an organization is closed.',
  },
  'admin_invitation.created': {
    producer: 'auth-service', category: 'administrative', since: 1, actors: { user: ['member', 'owner'] }, organization: 'required',
    resource: ['admin_invitation'], subject: NO_SUBJECT, outcomes: OK,
    changes: { authority: { type: 'code', shape: 'value', required: true, values: ['owner', 'org_admin'] } },
    purpose: 'An invitation that will mint an organization administrator is issued.',
  },
  'admin_invitation.revoked': {
    producer: 'auth-service', category: 'administrative', since: 1, actors: { user: ['member', 'owner'] }, organization: 'required',
    resource: ['admin_invitation'], subject: NO_SUBJECT, outcomes: OK,
    changes: { authority: { type: 'code', shape: 'value', required: true, values: ['owner', 'org_admin'] } },
    purpose: 'A pending administrator invitation is withdrawn.',
  },
  'operator.created': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['user'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'An owner creates a platform operator account (privileged, cross-organization staff).',
  },
  // Stage 19.2 (ADR-0050 decisions 5, 6): also an owner's suspension / restoration of a MEMBER of the owner's Company. The optional
  // `reason` is the closed D6 set: present on a member suspension, absent on the (unchanged) operator block. Additive under A50.
  'account.disabled': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['user'], subject: NO_SUBJECT, outcomes: OK,
    changes: { reason: { type: 'code', shape: 'value', required: false, values: ['compromised_account', 'security_incident', 'policy_violation'] } },
    purpose: 'An owner blocks an operator account, or suspends a member account of the owner\'s Company (every session revoked).',
  },
  'account.enabled': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['user'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'An owner unblocks an operator account, or restores a suspended member account of the owner\'s Company.',
  },
  'platform_assignment.granted': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['platform_assignment'], subject: SUBJECT_USER, outcomes: OK,
    changes: { platform_id: { type: 'uuid', shape: 'value', required: true } },
    purpose: 'An operator gains authority over a platform and its organizations.',
  },
  'platform_assignment.revoked': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['platform_assignment'], subject: SUBJECT_USER, outcomes: OK,
    changes: { platform_id: { type: 'uuid', shape: 'value', required: true } },
    purpose: 'An operator loses authority over a platform.',
  },
  'owner.password_changed': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['user'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'The most privileged credential changes.',
  },
  'owner.secret_key_rotated': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['user'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'The owner recovery secret is replaced.',
  },
  'owner.factor_enrolled': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['factor'], subject: NO_SUBJECT, outcomes: OK,
    changes: { method: { type: 'code', shape: 'value', required: true, values: ['totp', 'webauthn'] } },
    purpose: 'A second factor is added to an owner account.',
  },
  'owner.factor_removed': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['factor'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A second factor is removed from an owner account.',
  },
  'owner.recovery_started': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['user'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'Account recovery (factor reset) begins for an owner: the start of a takeover window.',
  },
  'owner.recovery_completed': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['user'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'Owner recovery completes: every factor and session is revoked and re-enrollment starts.',
  },
  'owner.recovery_cancelled': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['user'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A pending owner recovery is cancelled from a working session.',
  },
  'session.refresh_reuse_detected': {
    producer: 'auth-service', category: 'security', since: 1, actors: { system: ['refresh_reuse_detection'] }, organization: 'none',
    resource: ['user'], subject: NO_SUBJECT, outcomes: DENIED, changes: NONE,
    purpose: 'A rotated refresh token was replayed: a likely stolen session; the whole session family is revoked.',
  },
  'owner.webauthn_clone_suspected': {
    producer: 'auth-service', category: 'security', since: 1, actors: { system: ['webauthn_clone_detection'] }, organization: 'none',
    resource: ['factor'], subject: SUBJECT_USER, outcomes: DENIED, changes: NONE,
    purpose: 'A security key reported a signature counter that went backwards: a likely cloned authenticator, revoked.',
  },
  // A5.4-AC1 (ADR-0061 §4, §6; docs/architecture/core-v2-a5-4-ac1-repair-audit-contract.md): declared consumer-first, with NO producer
  // yet. The repair success covers a placement and an already-present reference (`placed` false), in the repair's own transaction. The
  // denial never names an organization: the requested id may be unknown or belong to another Company (ADR-0061 §5, §8). Additive (A50).
  'hierarchy.reference_repaired': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'resource',
    resource: ['company', 'platform', 'organization'], subject: NO_SUBJECT, outcomes: OK,
    changes: { placed: { type: 'boolean', shape: 'value', required: true } },
    purpose: 'The active Company owner repaired a hierarchy reference in Auth: a validated reference row was placed, or it was already present.',
  },
  'hierarchy.reference_repair_denied': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: USERS_ALL }, organization: 'none',
    resource: ['company', 'platform', 'organization'], subject: NO_SUBJECT, outcomes: DENIED,
    changes: { reason: { type: 'code', shape: 'value', required: true, values: ['no_authority', 'step_up_required'] } },
    purpose: 'A verified user was refused a hierarchy reference repair (no authority, or no valid fresh step-up).',
  },
  // A5.4-AC1 batch 2 (ADR-0064; docs/architecture/core-v2-a5-4-ac1-batch2-decisions.md): declared consumer-first, with NO producer yet.
  // D1: a repair answered with the collapsed 404 after the step-up was consumed. One reason for the nonexistent, out-of-scope and
  // other-Company cases, and never an organization, so the record cannot tell them apart. D3: a cached parent link (anchor) that
  // disagrees with the authority, seen by the repair or by a first touch; a Company has no anchor. Additive (A50).
  'hierarchy.reference_repair_unresolved': {
    producer: 'auth-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['company', 'platform', 'organization'], subject: NO_SUBJECT, outcomes: DENIED,
    changes: { reason: { type: 'code', shape: 'value', required: true, values: ['unresolved'] } },
    purpose: 'The active Company owner\'s hierarchy reference repair did not resolve: the requested id is unknown, outside Auth\'s scope or in another Company, and the record does not say which.',
  },
  'hierarchy.reference_anchor_mismatch_detected': {
    producer: 'auth-service', category: 'security', since: 1, actors: { system: ['hierarchy_anchor_detection'] }, organization: 'none',
    resource: ['platform', 'organization'], subject: NO_SUBJECT, outcomes: DENIED,
    changes: {
      operation: { type: 'code', shape: 'value', required: true, values: ['reference_repair', 'join_code_creation', 'invitation_creation', 'platform_assignment_grant'] },
    },
    purpose: 'A cached hierarchy parent link disagreed with the authority (a reused id or tampered data): the operation failed closed and nothing was overwritten.',
  },

  // Core V2 S2-Audit.2 (ADR-0067 decision 7; Owner decisions D1 to D5): the authorization receipts' lifecycle. Version 2 only (D2), the
  // Company always (D3), the receipt as the resource; never a secret, a digest, a step-up proof, a binding or an amount (D4). A REFUSED
  // consumption has no central action (D1): it stays an Auth-local record.
  'authorization_receipt.issued': {
    producer: 'auth-service', category: 'security', since: 2, actors: { user: ['owner'] }, organization: 'none',
    resource: ['authorization_receipt'], subject: NO_SUBJECT, outcomes: OK, changes: RECEIPT_ATTRIBUTION, scope: RECEIPT_SCOPE, attribution: { consumeRef: false },
    purpose: 'An Owner, after a fresh factor-only step-up, issued a single-use authorization receipt approving one exact operation of their Company (a refund or another receipt operation; the attribution names which and its target).',
  },
  'authorization_receipt.consumed': {
    producer: 'auth-service', category: 'security', since: 2, actors: { service: true }, organization: 'none',
    resource: ['authorization_receipt'], subject: NO_SUBJECT, outcomes: OK, changes: RECEIPT_CONSUMPTION_ATTRIBUTION, scope: RECEIPT_SCOPE, attribution: { consumeRef: true },
    approval: { required: true, userKinds: ['owner'] },
    purpose: 'The bound service consumed an authorization receipt: the commit point of the Owner\'s approval (approvedBy: the issuing Owner, verified by Auth; the attribution names the operation, its target and the consumer\'s reference).',
  },
  'authorization_receipt.voided': {
    producer: 'auth-service', category: 'security', since: 2, actors: { system: ['authorization_receipt_replay'] }, organization: 'none',
    resource: ['authorization_receipt'], subject: NO_SUBJECT, outcomes: OK, changes: RECEIPT_ATTRIBUTION, scope: RECEIPT_SCOPE, attribution: { consumeRef: false },
    purpose: 'A replayed issue request (its response possibly lost) voided an unconsumed receipt automatically, so a secret that may have leaked can never be used.',
  },

  // ----------------------------------------------------------------------------------------------------------------------- organization-service
  'company.created': {
    producer: 'organization-service', category: 'administrative', since: 1, actors: { service: true }, organization: 'none',
    resource: ['company'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A top-level tenant hierarchy root is created.',
  },
  'company.updated': {
    producer: 'organization-service', category: 'administrative', since: 1, actors: { service: true }, organization: 'none',
    resource: ['company'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A company record is changed.',
  },
  'platform.created': {
    producer: 'organization-service', category: 'administrative', since: 1, actors: { user: ['owner', 'operator'], service: true },
    organization: 'none', resource: ['platform'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A platform is created in the hierarchy.',
  },
  'platform.updated': {
    producer: 'organization-service', category: 'administrative', since: 1, actors: { user: ['owner', 'operator'], service: true },
    organization: 'none', resource: ['platform'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A platform record is changed.',
  },
  'organization.created': {
    producer: 'organization-service', category: 'administrative', since: 1, actors: { user: ['owner', 'operator'], service: true },
    organization: 'self', resource: ['organization'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A tenant organization comes into existence.',
  },
  'organization.updated': {
    // Catalog correction G5 (Stage 18.7.3): Organization's authorization lets a `member` who is an admin of THIS organization update it
    // (organization-service authorization-evaluator: kind 'member' + organizationAdminMemberships → org_admin). Only this action.
    producer: 'organization-service', category: 'administrative', since: 1, actors: { user: USERS_ALL, service: true },
    organization: 'self', resource: ['organization'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A tenant organization record is changed.',
  },
  'hierarchy.admin_operation_denied': {
    producer: 'organization-service', category: 'security', since: 1, actors: { user: USERS_ALL }, organization: 'resource',
    resource: ['company', 'platform', 'organization'], subject: NO_SUBJECT, outcomes: DENIED,
    changes: {
      operation: { type: 'code', shape: 'value', required: true, values: ['platform.create', 'platform.update', 'organization.create', 'organization.update'] },
      reason: { type: 'code', shape: 'value', required: true, values: ['no_authority', 'step_up_required'] },
    },
    purpose: 'A human was refused a hierarchy administration operation (no authority, or no fresh step-up).',
  },

  // ---------------------------------------------------------------------------------------------------------------------------- billing-service
  'subscription.activated': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['payment_event_consumer', 'payment_reconciler'] },
    organization: 'required', resource: ['subscription'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      product_id: { type: 'uuid', shape: 'value', required: true },
      price_id: { type: 'uuid', shape: 'value', required: true },
    },
    purpose: 'An organization first gains a paid entitlement (its subscription becomes active after a settled payment).',
  },
  'subscription.renewed': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['payment_event_consumer', 'payment_reconciler'] },
    organization: 'required', resource: ['subscription'], subject: NO_SUBJECT, outcomes: OK,
    changes: { period_end: { type: 'timestamp', shape: 'transition', required: true } },
    purpose: 'A paid entitlement is extended by a settled payment.',
  },
  'invoice.issued': {
    // 18.7 G3: an invoice may have no organization (its seller / payer is a user or company): the organization recorded on the invoice.
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: USERS_ALL, service: true }, organization: 'optional',
    resource: ['invoice'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'An invoice becomes a legal claim (numbered, immutable).',
  },
  'invoice.discarded': {
    // 18.7 G3: an invoice may have no organization (its seller / payer is a user or company): the organization recorded on the invoice.
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: USERS_ALL, service: true }, organization: 'optional',
    resource: ['invoice'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A draft invoice is abandoned before issue.',
  },
  'invoice.paid': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['payment_event_consumer', 'payment_reconciler'] },
    organization: 'optional', resource: ['invoice'], subject: NO_SUBJECT, outcomes: OK, changes: NONE, // 18.7 G3
    purpose: 'An issued invoice is settled.',
  },
  'payment_request.created': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: USERS_ALL, service: true }, organization: 'optional', // 18.7 G3
    resource: ['payment_request'], subject: NO_SUBJECT, outcomes: OK,
    changes: { invoice_id: { type: 'uuid', shape: 'value', required: true } },
    purpose: 'Collection of an invoice is requested.',
  },
  'payment_request.cancelled': {
    // 18.7 G2: a REQUESTED payment's cancellation completes when Payment's event (or the reconciler) confirms it; 18.7 G3: organization optional.
    producer: 'billing-service', category: 'commercial', since: 1,
    actors: { user: USERS_ALL, service: true, system: ['payment_event_consumer', 'payment_reconciler'] }, organization: 'optional',
    resource: ['payment_request'], subject: NO_SUBJECT, outcomes: OK,
    changes: { invoice_id: { type: 'uuid', shape: 'value', required: true } },
    purpose: 'A pending collection is withdrawn.',
  },
  'product.created': {
    // 18.7 G4: a product's seller may be an organization: that organization, else null (a user- or company-sold product).
    // Core V2 S3g (D-CAT-9): additively, the verified Owner of the Platform's Company (the Owner catalog; Billing records organization null for it).
    producer: 'billing-service', category: 'administrative', since: 1, actors: { user: ['owner'], service: true }, organization: 'optional',
    resource: ['product'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A sellable product enters the platform catalog.',
  },
  'product.archived': {
    // 18.7 G4: a product's seller may be an organization: that organization, else null (a user- or company-sold product).
    // Core V2 S3g (D-CAT-9): additively, the verified Owner of the Platform's Company (the Owner catalog; Billing records organization null for it).
    producer: 'billing-service', category: 'administrative', since: 1, actors: { user: ['owner'], service: true }, organization: 'optional',
    resource: ['product'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A product stops being sellable.',
  },
  'price.created': {
    // 18.7 G4: a product's seller may be an organization: that organization, else null (a user- or company-sold product).
    // Core V2 S3g (D-CAT-9): additively, the verified Owner of the Platform's Company (the Owner catalog; Billing records organization null for it).
    producer: 'billing-service', category: 'administrative', since: 1, actors: { user: ['owner'], service: true }, organization: 'optional',
    resource: ['price'], subject: NO_SUBJECT, outcomes: OK,
    changes: { product_id: { type: 'uuid', shape: 'value', required: true } },
    purpose: 'A price (what an organization will be charged) is published.',
  },
  'price.retired': {
    // 18.7 G4: a product's seller may be an organization: that organization, else null (a user- or company-sold product).
    // Core V2 S3g (D-CAT-9): additively, the verified Owner of the Platform's Company (the Owner catalog; Billing records organization null for it).
    producer: 'billing-service', category: 'administrative', since: 1, actors: { user: ['owner'], service: true }, organization: 'optional',
    resource: ['price'], subject: NO_SUBJECT, outcomes: OK,
    changes: { product_id: { type: 'uuid', shape: 'value', required: true } },
    purpose: 'A price stops being offered.',
  },
  // Core V2 S5a (register BIL-13 to BIL-15; the Owner's D-9): an Organization assistance request, consented by its beneficiary with frozen
  // terms, declined, or its physical cash collection reported. The actor is always the Auth-verified ordinary member (the beneficiary or
  // the Organization actor); the Organization is the request's own. A cash-collection report is evidence, never settlement.
  'assistance_request.created': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['member'] }, organization: 'required',
    resource: ['assistance_request'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      product_id: { type: 'uuid', shape: 'value', required: true },
      price_id: { type: 'uuid', shape: 'value', required: true },
      base_amount: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 },
      fee_amount: { type: 'integer', shape: 'value', required: true, min: 0, max: 9007199254740991 },
      fee_proposal_id: { type: 'uuid', shape: 'value', required: false },
    },
    purpose: 'A member consented to have an Organization pay for a personal product, on frozen financial terms (base price and approved fee).',
  },
  'assistance_request.declined': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['member'] }, organization: 'required',
    resource: ['assistance_request'], subject: NO_SUBJECT, outcomes: OK,
    changes: { declined_by: { type: 'code', shape: 'value', required: true, values: ['beneficiary', 'organization_actor'] } },
    purpose: 'A pending assistance request was finally declined, by its beneficiary or by an administrator of the Organization.',
  },
  'assistance_request.cash_collection_reported': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['member'] }, organization: 'required',
    resource: ['assistance_request'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      cash_collected_at: { type: 'timestamp', shape: 'value', required: true },
      settle_by: { type: 'timestamp', shape: 'value', required: true },
    },
    purpose: 'An Organization administrator declared the physical cash collection, starting the 72-hour settlement deadline (not a settlement).',
  },
  // Core V2 S5b (register BIL-16, BIL-17; the Owner's E-13): the Organization's electronic settlement of an assistance request is requested
  // (an invoice and a payment request, never a settlement: only Payment's verified success settles); the cash-return obligation opens past
  // the deadline without a settlement (Billing's own sweep); the Organization reports the full cash return (which does not discharge it).
  'assistance_request.settlement_requested': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['member'] }, organization: 'required',
    resource: ['assistance_request'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      invoice_id: { type: 'uuid', shape: 'value', required: true },
      payment_request_id: { type: 'uuid', shape: 'value', required: true },
    },
    purpose: 'An Organization administrator started the electronic settlement of an assistance request (an invoice and a payment request; not yet paid).',
  },
  'cash_return_obligation.opened': {
    // Core V2 S6d (R6D-2, R6D-5): also opened by the refund effect worker when a completed refund reverses an assisted purchase; `origin`
    // (optional, absent on the deadline origin's existing evidence) says which
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['assistance_sweep', 'refund_effect_worker'] }, organization: 'required',
    resource: ['cash_return_obligation'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      assistance_request_id: { type: 'uuid', shape: 'value', required: true },
      amount: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 },
      origin: { type: 'code', shape: 'value', required: false, values: ['deadline', 'refund_completion'] },
    },
    purpose: 'The Organization owes the beneficiary the full cash collected, fee included: the settlement deadline passed with no electronic settlement, or a completed refund reversed the assisted purchase.',
  },
  'cash_return_obligation.return_reported': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['member'] }, organization: 'required',
    resource: ['cash_return_obligation'], subject: NO_SUBJECT, outcomes: OK,
    changes: { returned_at: { type: 'timestamp', shape: 'value', required: true } },
    purpose: 'An Organization administrator declared the full cash returned to the beneficiary (awaiting the beneficiary\'s confirmation).',
  },
  // Core V2 S5c (register BIL-18 to BIL-22; the Owner's H-1 to H-7, J-1 to J-6): the beneficiary confirms the reported cash return (the
  // obligation's only discharge in S5c), opens a dispute (no cutoff), the Organization answers it (evidence only), and the Owner, with a
  // dedicated factor step-up each, appends a correction of an Organization-asserted time or closes a timestamp dispute on such a
  // correction (nonfinancial: no Owner action discharges, confirms, pays or reverses anything).
  'cash_return_obligation.confirmed': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['member'] }, organization: 'required',
    resource: ['cash_return_obligation'], subject: NO_SUBJECT, outcomes: OK,
    changes: { assistance_request_id: { type: 'uuid', shape: 'value', required: true } },
    purpose: 'The beneficiary confirmed receiving the full cash back: the obligation is discharged and the assistance request is returned.',
  },
  'assistance_dispute.opened': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['member'] }, organization: 'required',
    resource: ['assistance_dispute'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      assistance_request_id: { type: 'uuid', shape: 'value', required: true },
      reason_code: { type: 'code', shape: 'value', required: true, values: ['cash_not_returned', 'collection_not_made', 'collection_time_incorrect', 'return_time_incorrect'] },
    },
    purpose: 'The beneficiary disputed the cash evidence of an assistance request (it blocks the confirmation of a cash return while open).',
  },
  'assistance_dispute.responded': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['member'] }, organization: 'required',
    resource: ['assistance_dispute'], subject: NO_SUBJECT, outcomes: OK,
    changes: { position: { type: 'code', shape: 'value', required: true, values: ['accepts', 'contests'] } },
    purpose: 'An Organization administrator answered a dispute (evidence only: no state changes).',
  },
  'assistance_dispute.resolved': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'required',
    resource: ['assistance_dispute'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      outcome: { type: 'code', shape: 'value', required: true, values: ['timestamp_corrected'] },
      correction_id: { type: 'uuid', shape: 'value', required: true },
    },
    purpose: 'The Owner, with a factor step-up, closed a timestamp dispute on a correction of exactly that time (no financial effect).',
  },
  'assistance_request.corrected': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'required',
    resource: ['assistance_request'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      correction_id: { type: 'uuid', shape: 'value', required: true },
      field: { type: 'code', shape: 'value', required: true, values: ['cash_collected_at', 'returned_at'] },
      corrected_value: { type: 'timestamp', shape: 'value', required: true },
      superseded_value: { type: 'timestamp', shape: 'value', required: true },
      reason_code: { type: 'code', shape: 'value', required: true, values: ['actor_entry_error', 'evidence_contradicts_report'] },
    },
    purpose: 'The Owner, with a factor step-up, appended a correction of an Organization-asserted time (the original evidence is kept; no financial term changes).',
  },

  // Core V2 S6a (register BIL-23; ADR-0067 decision 6; the Owner's R6A-1 to R6A-9): the Owner of the seller Company opens a refund case for
  // one verified captured payment, in full, or cancels it while open. No money moves and no refund attempt exists: execution is S6b. Version
  // 1: the seller Company and the Platform are recorded as changes; granting them as trusted scope stays a separate catalog decision (D3).
  'refund_case.opened': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'optional',
    resource: ['refund_case'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      company_id: { type: 'uuid', shape: 'value', required: true },
      platform_id: { type: 'uuid', shape: 'value', required: true },
      amount: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 },
      // + Core V2 S6f (R6F-5 Path A): the recovery-surplus basis and its reason; + Core V2 R6H-5: the capture-specific basis (one verified capture)
      eligibility: { type: 'code', shape: 'value', required: true, values: ['personal_purchase', 'late_assisted_settlement', 'non_entitlement', 'recovery_surplus', 'capture_specific'] },
      reason: { type: 'code', shape: 'value', required: true, values: ['duplicate_charge', 'service_not_provided', 'customer_request', 'late_settlement_unapplied', 'legal_requirement', 'recovery_surplus'] },
      legal_override: { type: 'boolean', shape: 'value', required: true },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'The Owner of the seller Company opened a refund case for one verified captured payment, in full (no refund attempt yet; nothing moved).',
  },
  'refund_case.cancelled': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'optional',
    resource: ['refund_case'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      company_id: { type: 'uuid', shape: 'value', required: true },
      platform_id: { type: 'uuid', shape: 'value', required: true },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'The Owner of the seller Company cancelled an open refund case before any refund processing (the payment may get a new case).',
  },
  // Core V2 S6b (register BIL-24; ADR-0067 decision 5; the Owner's R6B-7, R6B-10): the Owner relayed an Auth refund authorization receipt for
  // the case to Payment, as one refund attempt Billing identified first. Version 1, no trusted scope (S2-Audit D3): the Company and Platform
  // are changes. The receipt and its secret never appear.
  'refund_case.authorization_relayed': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'optional',
    resource: ['refund_case'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      refund_attempt_id: { type: 'uuid', shape: 'value', required: true },
      company_id: { type: 'uuid', shape: 'value', required: true },
      platform_id: { type: 'uuid', shape: 'value', required: true },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'The Owner of the seller Company relayed a refund authorization for a case to Payment, as one identified refund attempt (money moves only after Auth confirms the authorization).',
  },

  // Core V2 S6c (register EVT-02; S0 FC-3; the Owner's R6C-9, R6C-11): Billing completes a refund case once, from Payment's verified
  // `refund.case_completed` (or Payment's status read when that event is lost). Version 1, no trusted scope; nothing is reversed (S6d).
  'refund_case.completed': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['payment_event_consumer', 'payment_reconciler'] }, organization: 'optional',
    resource: ['refund_case'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      refund_approval_id: { type: 'uuid', shape: 'value', required: true }, // Payment's refund authorization id (a key naming 'authorization' is screened as sensitive)
      refund_attempt_id: { type: 'uuid', shape: 'value', required: true },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'Payment\'s verified evidence shows the case\'s full refund was returned: the refund case is completed (no new attempt is ever accepted).',
  },

  // Core V2 S6d (register BIL-24; ADR-0044 B5; S0 FC-4, V-1; the Owner's R6D-1, R6D-5): a completed refund reversed a Personal purchase (once,
  // K-3 Option D re-lays the later periods). Version 1, no trusted scope; no billing.* domain event (EVT-05 is not approved).
  'subscription_purchase.reversed': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['refund_effect_worker', 'dispute_loss_worker'] }, organization: 'optional',
    resource: ['subscription_purchase'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      // Core V2 S6e-D (R6E-5, R6E-8): also written by the dispute loss worker for a direct purchase's final lost chargeback; exactly one of
      // refund_case_id (cause refund_completion) or dispute_id (cause final_lost_chargeback) is present
      refund_case_id: { type: 'uuid', shape: 'value', required: false },
      dispute_id: { type: 'uuid', shape: 'value', required: false },
      cause: { type: 'code', shape: 'value', required: true, values: ['refund_completion', 'final_lost_chargeback'] },
    },
    purpose: "A completed refund, or a direct purchase's verified final lost chargeback, reversed a Personal purchase: its span is removed and later paid periods are re-laid (the purchase record itself is kept).",
  },

  // Core V2 S6e-H (register BIL-27; the Owner's H-7): fraud holds. Version 1, no trusted scope, no organization (a Company-level control).
  // The Owner places and releases (with dedicated factor-only receipts); the sweep records a hold that reached its 14-day deadline.
  'fraud_hold.placed': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['fraud_hold'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      product_id: { type: 'uuid', shape: 'value', required: true },
      reason: { type: 'code', shape: 'value', required: true, values: ['account_takeover', 'stolen_payment_method', 'identity_fraud', 'chargeback_abuse', 'promotion_abuse'] },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: "The Owner of the seller Company suspended one beneficiary's Personal entitlement to one product, with verified evidence, for at most 14 days.",
  },
  'fraud_hold.released': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['fraud_hold'], subject: NO_SUBJECT, outcomes: OK, changes: { product_id: { type: 'uuid', shape: 'value', required: true } },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'The Owner released a fraud hold before its 14-day review deadline; the denied paid time is compensated.',
  },
  'fraud_hold.expired': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['fraud_hold_sweep'] }, organization: 'none',
    resource: ['fraud_hold'], subject: NO_SUBJECT, outcomes: OK, changes: { product_id: { type: 'uuid', shape: 'value', required: true } },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'A fraud hold reached its 14-day review deadline unreleased: its restriction ended there; the denied paid time is compensated.',
  },

  // Core V2 S6f (register BIL-28 to BIL-31; ADR-0044 B8, B10; S0 §3.5 R-1 to R-5; the Owner's R6F-6): Organization recovery. Version 1, no
  // trusted scope. The worker opens; a verified payment (Payment's event, applied by Billing) records and recovers; the Owner and the receiving
  // Organization's administrator resolve a surplus. Amounts are Billing's own computed values, never a client claim.
  'recovery_obligation.opened': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['recovery_worker'] }, organization: 'required',
    resource: ['recovery_obligation'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      dispute_id: { type: 'uuid', shape: 'value', required: true },
      assistance_request_id: { type: 'uuid', shape: 'value', required: true },
      base_amount: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 },
    },
    purpose: "A verified full final lost chargeback of an assisted purchase: the Organization owes the base amount only; the beneficiary keeps the entitlement; new assistance is restricted (T3).",
  },
  // Core V2 DO-64 A4: a lost chargeback of an assisted purchase sent to review instead of opening an obligation (`recovery_review`, append-only, keyed by
  // the dispute), once, in the decision's transaction. Version 1, no scope (the review row holds no Company). No amount.
  'recovery_review.recorded': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['recovery_worker'] }, organization: 'required',
    resource: ['recovery_review'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      assistance_request_id: { type: 'uuid', shape: 'value', required: true },
      reason: { type: 'code', shape: 'value', required: true, values: ['partial_chargeback', 'refund_completed', 'repeated_loss', 'chargeback_exceeds_capture'] },
    },
    purpose: 'A verified lost chargeback of an assisted purchase opened no recovery obligation and no restriction: it is kept for review, with no commercial effect.',
  },
  'recovery_payment.recorded': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['payment_event_consumer', 'payment_reconciler'] }, organization: 'required',
    resource: ['recovery_obligation'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_request_id: { type: 'uuid', shape: 'value', required: true },
      recovered_amount: { type: 'integer', shape: 'value', required: true, min: 0, max: 9007199254740991 },
      surplus_amount: { type: 'integer', shape: 'value', required: true, min: 0, max: 9007199254740991 },
    },
    purpose: 'A verified recovery-settlement payment, recorded once: the part recovering the base and the surplus beyond it.',
  },
  'recovery_obligation.recovered': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['payment_event_consumer', 'payment_reconciler'] }, organization: 'required',
    resource: ['recovery_obligation'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'Verified recoveries reached the base amount: the obligation is recovered once and its T3 restriction ends.',
  },
  'recovery_surplus.recorded': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['payment_event_consumer', 'payment_reconciler'] }, organization: 'required',
    resource: ['recovery_surplus'], subject: NO_SUBJECT, outcomes: OK,
    changes: { amount: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 } },
    purpose: 'A verified recovery payment beyond the base: a surplus owed to the Organization (not revenue, not a loss, no expiry, never offset).',
  },
  'recovery_surplus.resolved': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'], system: ['refund_effect_worker'] }, organization: 'required',
    resource: ['recovery_surplus'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      method: { type: 'code', shape: 'value', required: true, values: ['full_refund', 'external_execution_evidenced'] },
      refund_case_id: { type: 'uuid', shape: 'value', required: false },
      file_id: { type: 'uuid', shape: 'value', required: false },
    },
    purpose: 'A surplus resolution: the completed full refund of an entirely surplus payment, or the Owner\'s evidenced record of an external repayment (which the Organization then confirms).',
  },
  // Core V2 S6h-B (R6H-1, R6H-2, R6H-7, R6H-8, R6H-11): reconciliation cases, FinancialLoss and the Owner's recovery write-off
  'reconciliation_case.opened': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['reconciliation_worker'] }, organization: 'optional',
    resource: ['reconciliation_case'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      case_type: { type: 'code', shape: 'value', required: true, values: ['late_assisted_settlement', 'recovery_surplus', 'late_success', 'unmatched_capture',
        'unrouted_settlement', 'over_return', 'refund_discrepancy', 'partial_chargeback', 'second_reversal_cause', 'contradictory_effect', 'authorization_pending',
        'chargeback_refund_overlap', 'capture_contradiction', 'chargeback_loss_review',
        'chargeback_effect_waiting', // Core V2 S0-C14 item 12 (BIL-33 M): a loss effect waiting on a live refund
        'chargeback_refund_exposure', // Core V2 S0-C15A item 4 (BIL-33 N): a verified chargeback beside unresolved refund evidence
        'refund_fact_contested', // Core V2 S0-C15B (BIL-33 O): a verified refund fact a provider observation contradicts (interim: never acknowledged)
        'dispute_conflict_observed', // Core V2 S0-C15B (BIL-33 O): a preserved dispute conflict of the payment, redacted (interim: never acknowledged)
        'refund_fact_unallocated', // Core V2 DO-73 (BIL-33 P): a verified refund fact Payment could not allocate (interim: never acknowledged)
        'refund_observation_conflict'] }, // Core V2 DO-74 (BIL-33 Q): a refund attempt's own observation contradicting a fact not of its payment (no figures; interim: never acknowledged)
      evidence_id: { type: 'uuid', shape: 'value', required: true },
      amount: { type: 'integer', shape: 'value', required: false, min: 1, max: 9007199254740991 },
    },
    purpose: 'The reconciliation worker opened one durable case for one piece of unresolved financial evidence (deterministic per type and evidence; nothing is discarded).',
  },
  // Core V2 G2 (DO-75 V2, V3; the Owner's G2 GO, 2026-11-18): append-only follow-up evidence linked to an existing case, once per follow-up row, in its
  // transaction. Version 1, no trusted scope. FDR-08 level A only: it reopens, supersedes, allocates, refunds and reverses nothing.
  'reconciliation_case.evidence_followed_up': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['reconciliation_worker'] }, organization: 'optional',
    resource: ['reconciliation_case'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      followup_id: { type: 'uuid', shape: 'value', required: true },
      evidence_kind: { type: 'code', shape: 'value', required: true, values: ['refund_observation', 'refund_contest'] },
      evidence_id: { type: 'uuid', shape: 'value', required: true },
      after_resolution: { type: 'boolean', shape: 'value', required: true },
    },
    purpose: 'Payment stated further evidence about an existing reconciliation case (a later observation of its refund attempt or a later contest of its fact): linked to the case; the case and any resolution are unchanged.',
  },
  'reconciliation_case.resolved': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'], system: ['reconciliation_worker'] }, organization: 'optional',
    resource: ['reconciliation_case'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      resolution: { type: 'code', shape: 'value', required: true, values: ['refund_completed', 'late_settlement_applied', 'surplus_refunded', 'surplus_repaid',
        'recovery_counted', 'loss_recognized', 'effect_applied', 'authorization_resolved', 'acknowledged',
        'chargeback_returned'] }, // Core V2 S0-C9 (CB-4, BIL-33 H): an unsold late capture fully charged back by the provider
      reason: { type: 'code', shape: 'value', required: false, values: ['reviewed_no_financial_effect', 'provider_statement_reviewed', 'duplicate_evidence_reviewed'] },
    },
    purpose: 'A reconciliation case was resolved by the authoritative evidence its resolution names, or (review-only cases) acknowledged by the Owner; the evidence stays.',
  },
  'financial_loss.recorded': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'], system: ['reconciliation_worker'] }, organization: 'optional',
    resource: ['financial_loss'], subject: NO_SUBJECT, outcomes: OK,
    scope: CHECKOUT_LOSS_COMPANY_SCOPE,
    changes: {
      kind: { type: 'code', shape: 'value', required: true, values: ['over_return', 'direct_chargeback_write_off', 'recovery_write_off'] },
      amount: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 },
      evidence_id: { type: 'uuid', shape: 'value', required: true },
    },
    purpose: 'A FinancialLoss recognized once from recorded evidence of money not retained, or from the Owner\'s write-off of a recovery obligation (accounting only).',
  },
  'financial_loss.adjusted': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['payment_event_consumer', 'payment_reconciler'] }, organization: 'optional',
    resource: ['financial_loss'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      reason: { type: 'code', shape: 'value', required: true, values: ['recovered_after_write_off'] },
      amount: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 },
    },
    purpose: 'An append-only adjustment reduced a recognized loss by a later verified recovery (the original loss is never edited).',
  },
  'recovery_obligation.written_off': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'required',
    resource: ['recovery_obligation'], subject: NO_SUBJECT, outcomes: OK,
    changes: { amount: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 } },
    purpose: 'The Owner recognized a recovery obligation\'s outstanding principal as a loss, with a dedicated receipt: accounting only, never forgiveness; the obligation and T3 stay.',
  },
  // Core V2 S0-C14 WP A (S0 §1.5 S0-C14 items 10, 11; register AUTH-01 H): the Owner's suspension of T3 for ONE recovery obligation in a refund
  // and chargeback overlap, and its revocation, each with its own Auth receipt. Introduced as version 1 with no trusted scope (S2-Audit D3), off
  // the Company timeline (DO-59). Since Core V2 DO-64 package 3 (2026-12-06, #576) both REQUIRE the Company of Auth's consumed receipt: version 2,
  // the verified producer's trusted scope, on the Company timeline (proven cross-process by DO-68 PR 1, #578); `since` stays 1, so an earlier
  // version-1 event stays valid, unscoped. The Organization is stated, so an Organization read can reach them. The resource is the obligation;
  // the suspension's own id is a change. No amount: a suspension moves no money and never clears, forgives or resolves the debt.
  'recovery_restriction.suspended': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'required',
    resource: ['recovery_obligation'], subject: NO_SUBJECT, outcomes: OK,
    scope: CONSUMED_RECEIPT_COMPANY_SCOPE, // Core V2 DO-64 package 3 (2026-12-06): the Company of Auth's consumed receipt
    changes: {
      suspension_id: { type: 'uuid', shape: 'value', required: true },
      dispute_id: { type: 'uuid', shape: 'value', required: true },
      refund_case_id: { type: 'uuid', shape: 'value', required: true },
      reason_code: { type: 'code', shape: 'value', required: true, values: ['refund_chargeback_overlap'] },
    },
    purpose: 'The Owner suspended T3 for one recovery obligation in a refund and chargeback overlap, with a dedicated receipt: the debt, the collection freeze and the overlap case stay; nothing is forgiven or resolved.',
  },
  'recovery_restriction.suspension_revoked': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'required',
    resource: ['recovery_obligation'], subject: NO_SUBJECT, outcomes: OK,
    scope: CONSUMED_RECEIPT_COMPANY_SCOPE, // Core V2 DO-64 package 3 (2026-12-06): the Company of Auth's consumed receipt
    changes: {
      suspension_id: { type: 'uuid', shape: 'value', required: true },
      reason_code: { type: 'code', shape: 'value', required: true, values: ['owner_reinstated_restriction'] },
    },
    purpose: 'The Owner revoked an active T3 suspension of one recovery obligation, with a dedicated receipt: T3 applies again to new assistance requests only, never retroactively.',
  },
  'recovery_surplus.recipient_confirmed': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['member'] }, organization: 'required',
    resource: ['recovery_surplus'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: "The receiving Organization's administrator confirmed an external surplus repayment: the surplus is resolved.",
  },
  // Core V2 G6-A (DO-67; the Owner's G6-A GO, 2026-11-19): the committed facts of the S3f fee commands (BIL-04 to BIL-07), once per fact, in the
  // command's own idempotent transaction. Version 1, no trusted scope (no Company or Platform scope row is claimed). Identifiers, versions and the
  // integer amount only (the currency stays on the row). No event for a derived reading (a later approval superseding an earlier one; a fee
  // unusable under a lowered cap): those are G4 policy, not facts.
  'fee_cap.set': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['fee_cap'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      platform_id: { type: 'uuid', shape: 'value', required: true },
      version: { type: 'integer', shape: 'value', required: true, min: 1, max: 2147483647 },
      amount: { type: 'integer', shape: 'value', required: true, min: 0, max: 9007199254740991 },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: "The Owner set a new immutable version of a Platform's Organization fee cap.",
  },
  'fee_delegation.granted': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['fee_delegation'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      platform_id: { type: 'uuid', shape: 'value', required: true },
      operator_user_id: { type: 'uuid', shape: 'value', required: true },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'The Owner delegated proposing Organization fees on a Platform to one operator of their Company (no expiry).',
  },
  'fee_delegation.revoked': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['fee_delegation'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      platform_id: { type: 'uuid', shape: 'value', required: true },
      operator_user_id: { type: 'uuid', shape: 'value', required: true },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'The Owner revoked a fee delegation (final); pending proposals stay pending for the Owner to decide.',
  },
  'fee_proposal.created': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['operator'] }, organization: 'required',
    resource: ['fee_proposal'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      platform_id: { type: 'uuid', shape: 'value', required: true },
      product_id: { type: 'uuid', shape: 'value', required: true },
      delegation_id: { type: 'uuid', shape: 'value', required: true },
      amount: { type: 'integer', shape: 'value', required: true, min: 0, max: 9007199254740991 },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: "A delegated operator proposed an Organization fee for one Organization and one personal subscription product, within the Platform's current cap.",
  },
  'fee_proposal.withdrawn': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['operator'] }, organization: 'required',
    resource: ['fee_proposal'], subject: NO_SUBJECT, outcomes: OK,
    changes: { platform_id: { type: 'uuid', shape: 'value', required: true } },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'The proposing operator, still delegated, withdrew their own pending fee proposal.',
  },
  'fee_proposal.approved': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'required',
    resource: ['fee_proposal'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      platform_id: { type: 'uuid', shape: 'value', required: true },
      cap_version: { type: 'integer', shape: 'value', required: true, min: 1, max: 2147483647 },
      amount: { type: 'integer', shape: 'value', required: true, min: 0, max: 9007199254740991 },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: "The Owner of the proposal's Platform approved a pending fee proposal within the current cap version it records.",
  },
  'fee_proposal.rejected': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'required',
    resource: ['fee_proposal'], subject: NO_SUBJECT, outcomes: OK,
    changes: { platform_id: { type: 'uuid', shape: 'value', required: true } },
    scope: G6C_COMPANY_SCOPE,
    purpose: "The Owner of the proposal's Platform rejected a pending fee proposal.",
  },
  // Core V2 G3 (DO-31, DO-33, DO-41, DO-42; the Owner's G3 GO, 2026-11-18): escalation-only review evidence, once per review row, in its transaction.
  // Version 1, no trusted scope. Identifiers and codes only. A request for review: it closes, retries, releases, changes and assigns nothing.
  'stalled_work.escalated': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['stalled_work_sweep'] }, organization: 'optional',
    resource: ['stalled_work_review'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      kind: { type: 'code', shape: 'value', required: true, values: ['assistance_dispute_open', 'settlement_channel_uncertain', 'payment_request_sending', 'payment_event_conflict'] },
      subject_id: { type: 'uuid', shape: 'value', required: true },
      reason: { type: 'code', shape: 'value', required: true, values: ['elapsed', 'send_attempts', 'conflict_observed'] },
      payment_request_id: { type: 'uuid', shape: 'value', required: false },
      threshold_seconds: { type: 'integer', shape: 'value', required: true, min: 0, max: 31536000 },
    },
    purpose: 'Billing work stayed in a state with no exit past its threshold (a J-1 dispute, an uncertain settlement channel, a sending payment request, a conflicting payment event): a review item, with no commercial effect.',
  },
  'stalled_work.state_exited': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['stalled_work_sweep'] }, organization: 'optional',
    resource: ['stalled_work_review'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      kind: { type: 'code', shape: 'value', required: true, values: ['assistance_dispute_open', 'settlement_channel_uncertain', 'payment_request_sending'] },
      subject_id: { type: 'uuid', shape: 'value', required: true },
      exited_state: { type: 'code', shape: 'value', required: true, values: ['resolved', 'open', 'settled', 'closed', 'requested', 'rejected'] },
    },
    purpose: 'The subject of an escalated review item left the state it was escalated for: an observation only; the review item stays and nothing else changes.',
  },
  // Core V2 R3-F2 M4b P2b (the Owner's GO of 2026-12-02: D4, P2-V; register BIL-36, EVT-11): a NON-FINANCIAL reliance review, once per (intent, reason), in
  // the transaction that stores Payment's invalidation. Version 1, no trusted scope (as stalled_work). Identifiers and codes only. `money_movement` is Payment's
  // own verified late payout, linked to the EXISTING exposure handling; `review` never states that money moved. An expiry alone is a note: no audit record.
  'reliance_review.opened': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { system: ['payment_event_consumer', 'payment_reconciler'] }, organization: 'none',
    resource: ['reliance_review'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      intent_id: { type: 'uuid', shape: 'value', required: true },
      reason: { type: 'code', shape: 'value', required: true, values: ['certificate_revoked', 'registry_ineligible', 'certificate_inconsistent', 'scope_changed', 'refund_evidence', 'refund_payout_verified'] },
      kind: { type: 'code', shape: 'value', required: true, values: ['review', 'money_movement'] },
      dispute_id: { type: 'uuid', shape: 'value', required: true },
      effect: { type: 'code', shape: 'value', required: true, values: ['direct_chargeback_write_off', 'recovery_obligation'] },
    },
    purpose: "Payment stated that a reliance of an applied chargeback effect no longer holds: a review item (or, for Payment's verified late payout, a review linked to the existing exposure handling), with no commercial effect.",
  },
  // Core V2 G3 (DO-41; the Owner's G3 rule 3): Payment refused Billing's OWN service token while a request is sending. Billing-internal, never an
  // Organization's or a Company Owner's item; security. Once per request (escalation) and once when the request leaves `sending` (exit).
  'stalled_work.auth_fault_escalated': {
    producer: 'billing-service', category: 'security', since: 1, actors: { system: ['payment_dispatcher'] }, organization: 'none',
    resource: ['stalled_work_review'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_request_id: { type: 'uuid', shape: 'value', required: true },
      send_attempts: { type: 'integer', shape: 'value', required: true, min: 0, max: 2147483647 },
    },
    purpose: "Payment refused Billing's own service credential for a sending payment request (a configuration fault): a Billing-internal review item; the dispatcher keeps retrying.",
  },
  'stalled_work.auth_fault_exited': {
    producer: 'billing-service', category: 'security', since: 1, actors: { system: ['stalled_work_sweep'] }, organization: 'none',
    resource: ['stalled_work_review'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_request_id: { type: 'uuid', shape: 'value', required: true },
      exited_state: { type: 'code', shape: 'value', required: true, values: ['requested', 'rejected'] },
    },
    purpose: 'The payment request of a Billing-internal credential-fault review item left `sending`: an observation only; the review item stays.',
  },

  // Core V2 S6g (register BIL-32; S0 §3.4 L-4, L-6; ADR-0044 B14; the Owner's R6G-1 to R6G-9): the exceptional application of a verified late
  // assisted settlement. Version 1, no trusted scope. The beneficiary attests; the Owner (Auth `late_settlement_apply` receipt) applies, which
  // supersedes the request's open deadline obligation in the same transaction. No money moves; Payment's original instant is never rewritten.
  'assistance_late_settlement.attested': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['member'] }, organization: 'required',
    resource: ['assistance_late_settlement'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      assistance_request_id: { type: 'uuid', shape: 'value', required: true },
      statement: { type: 'code', shape: 'value', required: true, values: ['cash_not_returned', 'cash_returned'] },
    },
    purpose: "The beneficiary's own statement about the cash of a late assisted settlement's request: a statement, never a financial fact.",
  },
  'assistance_late_settlement.applied': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'required',
    resource: ['assistance_late_settlement'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      assistance_request_id: { type: 'uuid', shape: 'value', required: true },
      reason_code: { type: 'code', shape: 'value', required: true, values: ['cash_not_returned_attested', 'cash_not_returned_evidenced'] },
      purchase_id: { type: 'uuid', shape: 'value', required: true },
      superseded_obligation_id: { type: 'uuid', shape: 'value', required: false },
      evidence_count: { type: 'integer', shape: 'value', required: true, min: 0, max: 5 },
    },
    purpose: "The Owner applied a verified late assisted settlement as its request's single purchase (L-4), with the beneficiary's attestation or evidence that the cash was not returned.",
  },
  'cash_return_obligation.superseded': {
    producer: 'billing-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'required',
    resource: ['cash_return_obligation'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      assistance_request_id: { type: 'uuid', shape: 'value', required: true },
      late_settlement_id: { type: 'uuid', shape: 'value', required: true },
    },
    purpose: "An open deadline cash-return obligation closed as superseded_by_settlement by the Owner's L-4 application; it is kept as history.",
  },

  // ---------------------------------------------------------------------------------------------------------------------------- payment-service
  'payment.created': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { service: true }, organization: 'optional',
    resource: ['payment'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A service asks for money to be collected.',
  },
  'payment.cancelled': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { service: true }, organization: 'optional',
    resource: ['payment'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A pending collection is cancelled by its requester.',
  },
  'payment.succeeded': {
    // 18.7 G1: also settled by a verified user's attempt sync and by the attempt resolver.
    producer: 'payment-service', category: 'commercial', since: 1,
    actors: { user: USERS_ALL, service: true, system: ['payment_webhook', 'payment_attempt_resolver'] },
    organization: 'optional', resource: ['payment'], subject: NO_SUBJECT, outcomes: OK,
    changes: { settled_method: { type: 'code', shape: 'value', required: true, values: ['gateway'] } },
    purpose: 'Money is accepted as settled.',
  },
  'payment.failed': {
    producer: 'payment-service', category: 'commercial', since: 1, // 18.7 G1
    actors: { user: USERS_ALL, service: true, system: ['payment_webhook', 'payment_attempt_resolver'] },
    organization: 'optional', resource: ['payment'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A collection definitively failed.',
  },
  'payment.expired': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { system: ['payment_expiry_sweep'] }, organization: 'optional',
    resource: ['payment'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A collection lapsed unpaid.',
  },
  // Core V2 S6b (register PAY-07; ADR-0067 decisions 5 to 7; the Owner's R6B-7): a refund attempt's authorization by Auth's consumed receipt,
  // its provider-confirmed failure and its verified full-amount success. Version 1, no trusted scope and no `approvedBy` (the approver is kept
  // on Payment's own row; S2-Audit D3, D5). Allocation, completion and reversal are later stages (S6c, S6d).
  'refund_attempt.authorized': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { service: true, system: ['payment_refund_worker'] }, organization: 'optional',
    resource: ['refund_attempt'], subject: NO_SUBJECT, outcomes: OK,
    changes: { payment_id: { type: 'uuid', shape: 'value', required: true }, refund_case_id: { type: 'uuid', shape: 'value', required: true } },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'Auth confirmed the Owner\'s single-use refund authorization for exactly this refund attempt: the refund may now be sent to the provider.',
  },
  'refund_attempt.failed': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { system: ['payment_webhook', 'payment_refund_worker'] }, organization: 'optional',
    resource: ['refund_attempt'], subject: NO_SUBJECT, outcomes: OK,
    changes: { payment_id: { type: 'uuid', shape: 'value', required: true }, refund_case_id: { type: 'uuid', shape: 'value', required: true } },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'The provider definitively refused or failed an authorized refund (a further attempt needs a new authorization).',
  },
  // Core V2 DO-64 A1 (the Owner's Financial Audit Completeness GO, 2026-12-03): a refund attempt moved to `discrepancy` (verified refund evidence that
  // is not exactly this full refund), once per transition, in the evidence decision's transaction (`RefundEvidenceService.decideUnexactOrFailed`). An
  // attempt reaches it only after Auth consumed its receipt, so its Company is the receipt's (G6-C). Identifiers and codes only: never an amount.
  'refund_attempt.discrepancy_recorded': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { system: ['payment_webhook', 'payment_refund_worker'] }, organization: 'optional',
    resource: ['refund_attempt'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      refund_case_id: { type: 'uuid', shape: 'value', required: true },
      fact_id: { type: 'uuid', shape: 'value', required: true },
      from_status: { type: 'code', shape: 'value', required: true, values: ['dispatching', 'submitted', 'unknown', 'failed'] },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'Verified refund evidence for an authorized refund attempt is not exactly its full refund: the attempt is a discrepancy kept for reconciliation, with no further commercial effect.',
  },
  // Core V2 S6c (register EVT-02; S0 FC-2, FC-3; the Owner's R6C-7, R6C-11): the cumulative verified allocation of a refund authorization reached
  // its approved full amount; `refund.case_completed` is published with it. Version 1, no trusted scope, no `approvedBy`.
  // Core V2 S6e-D (register PAY-09 to PAY-11, EVT-03; the Owner's R6E-8): Payment disputes. Version 1, no trusted scope. A provider observation is
  // the verified webhook's (`payment_webhook`); evidence and decisions are the Owner's own. Identifiers and codes only: never an amount,
  // evidence content, a receipt or its secret.
  'payment_dispute.opened': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { system: ['payment_webhook'] }, organization: 'optional',
    resource: ['payment_dispute'], subject: NO_SUBJECT, outcomes: OK,
    changes: { payment_id: { type: 'uuid', shape: 'value', required: true } },
    purpose: "A verified provider dispute of a captured payment was recorded, in the exposure the provider states (it changes no entitlement).",
  },
  'payment_dispute.closed': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { system: ['payment_webhook'] }, organization: 'optional',
    resource: ['payment_dispute'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      outcome: { type: 'code', shape: 'value', required: true, values: ['won', 'lost'] },
    },
    purpose: "The provider's final outcome of a dispute, once (a later contradictory notification never replaces it).",
  },
  'payment_dispute.evidence_added': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'optional',
    resource: ['payment_dispute'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      file_id: { type: 'uuid', shape: 'value', required: true },
      grant_id: { type: 'uuid', shape: 'value', required: true },
    },
    purpose: 'The Owner of the seller Company added a reference to a file File granted Payment as evidence of this open dispute.',
  },
  'payment_dispute.decided': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'optional',
    resource: ['payment_dispute'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      decision: { type: 'code', shape: 'value', required: true, values: ['contest', 'accept'] },
    },
    purpose: "The Owner's contest-or-accept decision on a dispute, authorized by a consumed Auth dispute-decision receipt (the provider still decides the outcome).",
  },
  // Core V2 S0-C13 Part A (register PAY-09 J): a preserved conflict of a verified dispute notification. Version 1, no trusted scope. The resource is
  // the observation, since there may be no dispute; `dispute_id` only when that dispute belongs to this payment. Never an amount or a provider reference.
  'payment_dispute.conflict_recorded': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { system: ['payment_webhook'] }, organization: 'optional',
    resource: ['payment_dispute_observation'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      attempt_id: { type: 'uuid', shape: 'value', required: true },
      reason: { type: 'code', shape: 'value', required: true, values: ['capture_unverified', 'exposure_mismatch', 'payment_mismatch', 'terminal_contradiction', 'chargeback_mismatch', 'chargeback_unverifiable'] },
      notification_kind: { type: 'code', shape: 'value', required: true, values: ['opened', 'won', 'lost'] },
      dispute_id: { type: 'uuid', shape: 'value', required: false },
    },
    purpose: 'A verified provider dispute notification Payment could not apply was preserved as a conflict: it changes nothing, resolves nothing, and the payment\'s exposure stays unresolved.',
  },
  // Core V2 S6h (register PAY-13; the Owner's R6H-3, R6H-11): the Owner's association of an unmatched verified provider fact with one destination,
  // authorized by a consumed Auth provider_fact_associate receipt. Version 1, no trusted scope. The fact itself never changes.
  'provider_fact.associated': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { user: ['owner'] }, organization: 'optional',
    resource: ['provider_transaction_fact'], subject: NO_SUBJECT, outcomes: OK,
    scope: G6C_COMPANY_SCOPE, // Core V2 DO-59 (2026-12-03): the verified Owner's own Company, bound by the consumed provider_fact_associate receipt
    changes: {
      target_type: { type: 'code', shape: 'value', required: true, values: ['payment', 'refund_authorization'] },
      target_id: { type: 'uuid', shape: 'value', required: true },
      payment_id: { type: 'uuid', shape: 'value', required: true },
      association_id: { type: 'uuid', shape: 'value', required: true },
    },
    purpose: "The Owner associated an unmatched verified provider money fact with one payment or refund authorization of their Company (append-only; the fact never changes).",
  },
  // Core V2 S0-C11 item 8: an authenticated observation contradicted a recorded capture fact. The fact never changes, and nothing commercial follows.
  // Version 1, no trusted scope (S2-Audit D3).
  'provider_fact_conflict.recorded': {
    producer: 'payment-service', category: 'commercial', since: 1,
    actors: { system: ['payment_webhook', 'payment_status_read'] }, organization: 'optional',
    resource: ['provider_transaction_fact'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      conflict_id: { type: 'uuid', shape: 'value', required: true },
      payment_id: { type: 'uuid', shape: 'value', required: true },
      attempt_id: { type: 'uuid', shape: 'value', required: true },
      source: { type: 'code', shape: 'value', required: true, values: ['webhook', 'status_check'] },
      observed_amount: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 },
      // Core V2 S0-C15B (B-D5): present exactly when the contradicted fact is a refund fact: the refund attempt it was reported for (`attempt_id` stays the captured attempt)
      refund_attempt_id: { type: 'uuid', shape: 'value', required: false },
    },
    purpose: 'An authenticated provider observation contradicted a recorded capture or refund fact: the fact stays as first reported and is contested, with no commercial effect.',
  },
  // Core V2 DO-73 (U-3): a verified refund fact Payment permanently blocked from allocation (contested, in another currency than its authorization, or on
  // an attempt that was never authorized), once per block, in the block's transaction. Version 1, no trusted scope. Identifiers, the reason code and the
  // verified integer amount only: never the currency (the provider's own unvalidated text), a provider reference or the notification.
  'refund_fact.allocation_blocked': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { system: ['payment_webhook', 'payment_refund_worker'] }, organization: 'optional',
    resource: ['provider_transaction_fact'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      refund_attempt_id: { type: 'uuid', shape: 'value', required: true },
      reason: { type: 'code', shape: 'value', required: true, values: ['contested', 'currency_mismatch', 'no_authorization'] },
      amount: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 },
    },
    purpose: 'A verified provider refund fact can never be allocated to its refund authorization: it is kept unchanged and unallocated for reconciliation, with no commercial effect.',
  },
  // Core V2 DO-64 A2: a verified refund fact allocated with money beyond the approved refund (`excess > 0`), once per fact (one allocation per fact,
  // ever), in the allocation's transaction. An allocation exists only for an authorized attempt, so its Company is the receipt's (G6-C). Integers and
  // identifiers only: never the currency (the provider's own text), a provider reference or the notification. The attempt names its one refund
  // authorization (a key containing `authorization` is refused by the contract's sensitive-field screen).
  'refund_allocation.excess_recorded': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { system: ['payment_webhook', 'payment_refund_worker'] }, organization: 'optional',
    resource: ['provider_transaction_fact'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      refund_attempt_id: { type: 'uuid', shape: 'value', required: true },
      intended: { type: 'integer', shape: 'value', required: true, min: 0, max: 9007199254740991 },
      excess: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'A verified provider refund returned money beyond the approved refund: the excess is recorded once, unchanged, for reconciliation, with no commercial effect.',
  },
  // Core V2 DO-64 A3: an authenticated provider observation Payment could not store as a fact (an invalid currency) was quarantined, once per new
  // quarantine row, in its caller's transaction. A security record: the shapes of the defects only, NEVER the stored currency or amount evidence, the
  // provider reference, the provider event id or the evidence digest. No Organization and no scope (the observation proves no owner).
  'provider_observation.quarantined': {
    producer: 'payment-service', category: 'security', since: 1, actors: { system: ['payment_webhook', 'payment_status_read'] }, organization: 'none',
    resource: ['provider_observation_quarantine'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      source: { type: 'code', shape: 'value', required: true, values: ['webhook', 'status_check'] },
      classification: { type: 'code', shape: 'value', required: true, values: ['invalid_currency'] },
      currency_shape: { type: 'code', shape: 'value', required: true, values: ['missing', 'null', 'non_string', 'empty', 'overlength', 'unstorable'] },
      amount_shape: { type: 'code', shape: 'value', required: true, values: ['present', 'missing', 'invalid'] },
      payment_id: { type: 'uuid', shape: 'value', required: false },
    },
    purpose: 'An authenticated provider observation was held in quarantine instead of becoming a money fact: a request for investigation, with no commercial effect.',
  },
  // Core V2 DO-76 S1 (the Owner's D-76-1, D-76-4): a refund safety escalation for the Owner's review, once per escalation row, in its transaction. Version 1,
  // no trusted scope. `dispatch_held`: an authorized refund attempt NOT sent because refund evidence of its capture already exists; `refund_fact_without_authorization`:
  // a verified refund fact names an attempt with no refund authorization. Identifiers and codes only: never an amount, a currency or a provider reference.
  // A request for review, never a finding that a provider or a secret was compromised. Core V2 RLSC-1 (additive, same version): `failed_attempt_refund_evidence`,
  // a FAILED attempt's verified refund kept while another attempt of the same payment and capture is effective (`attempt_status` `failed`).
  // Core V2 D-R1A (the Owner's D-R1 Q4, Q5; additive, same version): `failure_after_refund_evidence`, a provider failure reported for an attempt that
  // already has its own verified refund fact (both kept; `attempt_status` in flight, `succeeded`, `discrepancy` or `failed`), and `idempotency_retention_unproven`,
  // a same-key resend withheld because no certified provider guarantee covers it (no fact; `dispatching` or `unknown`).
  'refund_safety.escalated': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { system: ['payment_webhook', 'payment_refund_worker'] }, organization: 'optional',
    resource: ['refund_attempt'], subject: NO_SUBJECT, outcomes: OK,
    // NO scope, version 1 (the Owner's PR #575 decision, Option B, 2026-12-04): the D-R1E recovery guard (Payment 0041) binds this record
    // byte-exact as version 1 without a Company; see RECEIPT_BOUND_OPTIONAL_COMPANY_SCOPE
    changes: {
      escalation_id: { type: 'uuid', shape: 'value', required: true },
      kind: { type: 'code', shape: 'value', required: true, values: ['dispatch_held', 'refund_fact_without_authorization', 'failed_attempt_refund_evidence',
        'dispatch_stalled', // Core V2 G3 (DO-44): dispatching / unknown, never submitted, 72 hours after the authorization
        'failure_after_refund_evidence', 'idempotency_retention_unproven', // Core V2 D-R1A (Q4, Q5)
        'dispatch_blocked'] }, // Core V2 D-R1C: an authorized attempt D-R1B refused to dispatch (no fact; `authorized`)
      payment_id: { type: 'uuid', shape: 'value', required: true },
      fact_id: { type: 'uuid', shape: 'value', required: false }, // Core V2 G3: absent only for dispatch_stalled and (D-R1A) idempotency_retention_unproven
      attempt_status: { type: 'code', shape: 'value', required: true, values: ['authorization_pending', 'authorized', 'authorization_expired', 'authorization_refused', 'failed',
        'dispatching', 'unknown', // Core V2 G3 (DO-44)
        'submitted', 'succeeded', 'discrepancy'] }, // Core V2 D-R1A (Q4)
    },
    purpose: 'A refund attempt is held from dispatch, a verified refund fact names an unauthorized attempt, a failed attempt\'s verified refund is kept while another attempt is effective, a dispatch outcome stays unknown past its threshold, a provider failure contradicts the attempt\'s verified refund evidence, a same-key resend is withheld without a certified idempotency guarantee, or the dispatch of an authorized attempt is refused while an earlier attempt may still pay: an escalation for review, with no commercial effect.',
  },
  // Core V2 G3 (DO-44; the Owner's G3 rule 1): the attempt of a dispatch_stalled escalation left the stuck state (submitted, or any status other than
  // dispatching / unknown). Once per escalation, in its exit row's transaction. An observation only: the escalation stays; nothing else changes.
  // Core V2 D-R1C (additive, same version): a dispatch_blocked escalation's attempt left `authorized` (never proof of finality, settlement or release).
  'refund_safety.state_exited': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { system: ['payment_refund_worker'] }, organization: 'optional',
    resource: ['refund_attempt'], subject: NO_SUBJECT, outcomes: OK,
    scope: RECEIPT_BOUND_OPTIONAL_COMPANY_SCOPE, // Core V2 DO-59 (2026-12-03): only when the attempt's receipt was consumed
    changes: {
      escalation_id: { type: 'uuid', shape: 'value', required: true },
      kind: { type: 'code', shape: 'value', required: true, values: ['dispatch_stalled', 'dispatch_blocked'] }, // Core V2 D-R1C: dispatch_blocked once not `authorized`
      payment_id: { type: 'uuid', shape: 'value', required: true },
      exited_status: { type: 'code', shape: 'value', required: true, values: ['authorized', 'dispatching', 'submitted', 'unknown', 'succeeded', 'failed', 'discrepancy'] },
    },
    purpose: 'The refund attempt of a stalled-dispatch or dispatch-blocked escalation left the escalated state: an observation only, never proof of finality, settlement or release; the escalation stays and nothing else changes.',
  },
  // Core V2 S0-C12 item 10: a verified late success of any kind (S4c F-4, S0-C11 item 6, S0-C12 items 2, 6, 7), in its row's transaction, once. Identifiers, the
  // observed integer amount and the payment's status at recording only; the currency stays on the row (S0-C12 item 10: never a non-ISO value here).
  // Version 1, no trusted scope (S2-Audit D3). Attributed to the observation's channel, or to the reconciliation pass that completed it.
  'payment_late_success.recorded': {
    producer: 'payment-service', category: 'commercial', since: 1,
    actors: { system: ['payment_webhook', 'payment_status_read', 'payment_capture_reconciler'] }, organization: 'optional',
    resource: ['payment_late_success'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      attempt_id: { type: 'uuid', shape: 'value', required: true },
      fact_id: { type: 'uuid', shape: 'value', required: true },
      observed_amount: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 },
      payment_status: { type: 'code', shape: 'value', required: true, values: ['failed', 'cancelled', 'expired', 'succeeded', 'created', 'pending', 'closing'] },
      matches_payment: { type: 'boolean', shape: 'value', required: true },
    },
    purpose: 'Payment recorded a verified late success: an uncontested capture of a payment whose workflow had ended. It settles nothing and sells nothing; when its figures differ from the payment it is refund-only.',
  },
  // Core V2 S0-C12 items 5, 8, 10: a capture whose amount or currency differs from its payment was recorded as a fact, once, in the fact's own transaction.
  // It settles nothing. Identifiers, the observed integer amount and a reason code only; never the observed currency text or provider data.
  'payment_capture_mismatch.recorded': {
    producer: 'payment-service', category: 'commercial', since: 1,
    actors: { system: ['payment_webhook', 'payment_status_read'] }, organization: 'optional',
    resource: ['provider_transaction_fact'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      attempt_id: { type: 'uuid', shape: 'value', required: true },
      source: { type: 'code', shape: 'value', required: true, values: ['webhook', 'status_check'] },
      observed_amount: { type: 'integer', shape: 'value', required: true, min: 1, max: 9007199254740991 },
      reason: { type: 'code', shape: 'value', required: true, values: ['amount_mismatch', 'currency_mismatch', 'unrecognized_currency'] },
    },
    purpose: 'An authenticated capture whose amount or currency differs from its payment was recorded as an immutable fact: no settlement, entitlement or refund follows from it.',
  },
  'refund_authorization.completed': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { system: ['payment_webhook', 'payment_refund_worker'] }, organization: 'optional',
    resource: ['refund_authorization'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      refund_case_id: { type: 'uuid', shape: 'value', required: true },
      refund_attempt_id: { type: 'uuid', shape: 'value', required: true },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'Verified provider refund evidence reached the full approved refund: the refund is financially complete, once.',
  },
  'refund_attempt.succeeded': {
    producer: 'payment-service', category: 'commercial', since: 1, actors: { system: ['payment_webhook', 'payment_refund_worker'] }, organization: 'optional',
    resource: ['refund_attempt'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      payment_id: { type: 'uuid', shape: 'value', required: true },
      refund_case_id: { type: 'uuid', shape: 'value', required: true },
      fact_id: { type: 'uuid', shape: 'value', required: true },
    },
    scope: G6C_COMPANY_SCOPE,
    purpose: 'The provider\'s verified evidence shows the full refund was made (money returned); its commercial effects are later stages.',
  },

  // ------------------------------------------------------------------------------------------------------------------------------- file-service
  'file.deleted': {
    producer: 'file-service', category: 'business', since: 1, actors: { service: true }, organization: 'optional',
    resource: ['file'], subject: NO_SUBJECT, outcomes: OK, changes: NONE,
    purpose: 'A stored document is deleted at its owner service\'s request (irreversible loss of content).',
  },
  'file.integrity_incident': {
    producer: 'file-service', category: 'security', since: 1, actors: { system: ['file_download_integrity_check', 'file_reconciliation'] },
    organization: 'optional', resource: ['file'], subject: NO_SUBJECT, outcomes: OK,
    changes: { reason: { type: 'code', shape: 'value', required: true, values: ['digest_mismatch', 'size_mismatch', 'object_missing'] } },
    purpose: 'Stored content no longer matches its record (altered, truncated or missing): possible tampering or loss.',
  },
  // Core V2 S2-File.1 (OD-FILE decided by the Owner, F1 / F2 / F6): a file's owner service grants ONE other Core service (fixed by the
  // purpose) the time-bounded use of one file as evidence of one case, or revokes that grant. Written in the grant's own transaction; the
  // grant is the resource; the file and the case are uuids; the purpose names the grantee (F2: one per purpose, so it is not repeated);
  // nothing of the file's content, name or bytes travels.
  'file.grant_issued': {
    producer: 'file-service', category: 'security', since: 1, actors: { service: true }, organization: 'optional',
    resource: ['file_evidence_grant'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      file_id: { type: 'uuid', shape: 'value', required: true },
      purpose: { type: 'code', shape: 'value', required: true, values: ['dispute_evidence', 'surplus_evidence', 'settlement_evidence', 'fraud_evidence'] },
      case_ref: { type: 'uuid', shape: 'value', required: true },
      expires_at: { type: 'timestamp', shape: 'value', required: true },
    },
    purpose: 'A file\'s owner service granted another Core service the time-bounded use of that file as evidence of one case.',
  },
  'file.grant_revoked': {
    producer: 'file-service', category: 'security', since: 1, actors: { service: true }, organization: 'optional',
    resource: ['file_evidence_grant'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      file_id: { type: 'uuid', shape: 'value', required: true },
      purpose: { type: 'code', shape: 'value', required: true, values: ['dispute_evidence', 'surplus_evidence', 'settlement_evidence', 'fraud_evidence'] },
    },
    purpose: 'A file\'s owner service revoked an evidence grant: the grantee can no longer use the file for that case.',
  },
  // Core V2 S2-File.2 (OD-FILE F6): every access to a file THROUGH an evidence grant, recorded in the transaction that authorizes it,
  // before any byte or metadata leaves. `access` says what was authorized; `content_authorized` and `ticket_redemption_authorized` are
  // NOT proof of delivery (a stream can still fail or be cut after authorization). S2-File.4 adds how a single-use grant ticket's
  // reservation settled: `ticket_redemption_committed` (the server finished writing the response; still not proof of receipt),
  // `ticket_redemption_uncertain` (bytes may have been sent, or the lease ran out unsettled: consumed, never reusable) and
  // `ticket_redemption_released` (failed before any header was sent: the ticket is usable again). The grantee service is the actor; a ticket redemption
  // has no authenticated caller, so its actor is File's redemption process. No ticket, token, secret, file name or byte travels.
  'file.granted_read': {
    producer: 'file-service', category: 'security', since: 1, actors: { service: true, system: ['file_granted_ticket_redemption'] },
    organization: 'optional', resource: ['file_evidence_grant'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      file_id: { type: 'uuid', shape: 'value', required: true },
      purpose: { type: 'code', shape: 'value', required: true, values: ['dispute_evidence', 'surplus_evidence', 'settlement_evidence', 'fraud_evidence'] },
      access: {
        type: 'code', shape: 'value', required: true,
        values: ['metadata', 'content_authorized', 'ticket_issued', 'ticket_redemption_authorized',
          // S2-File.4 (OD-FILE F5), additive: how a single-use grant ticket's reservation settled
          'ticket_redemption_committed', 'ticket_redemption_uncertain', 'ticket_redemption_released'],
      },
    },
    purpose: 'A Core service was authorized, through an active evidence grant, to read a file\'s metadata or content or to issue or redeem a download ticket for it (authorization, not proof of delivery).',
  },
  // Core V2 S2-File.3 (OD-FILE F4 / F6): a file's owner service places or releases an evidence hold (while any is active, the file cannot
  // be deleted by any path). Written in the transition's own transaction, once per transition (a repeated placement or release writes
  // nothing); the hold is the resource; the file and the holder's reference are uuids; no content, token or URL travels.
  'file.hold_placed': {
    producer: 'file-service', category: 'security', since: 1, actors: { service: true }, organization: 'optional',
    resource: ['file_hold'], subject: NO_SUBJECT, outcomes: OK,
    changes: { file_id: { type: 'uuid', shape: 'value', required: true }, hold_ref: { type: 'uuid', shape: 'value', required: true } },
    purpose: 'A file\'s owner service placed an evidence hold on it: the file can no longer be deleted while the hold is active.',
  },
  'file.hold_released': {
    producer: 'file-service', category: 'security', since: 1, actors: { service: true }, organization: 'optional',
    resource: ['file_hold'], subject: NO_SUBJECT, outcomes: OK,
    changes: { file_id: { type: 'uuid', shape: 'value', required: true }, hold_ref: { type: 'uuid', shape: 'value', required: true } },
    purpose: 'A file\'s owner service released one of its evidence holds: the file may be deleted again once no other hold is active.',
  },

  // ---------------------------------------------------------------------------------------------------------------------------- release-service
  // Stage 20.3 (ADR-0051 §9): CI automation registers and publishes releases with a narrow per-product service credential; the actor is
  // that service, never a human. Platform-level evidence (organization `none`: a release belongs to no tenant). Written in the mutation's
  // transaction through the outbox, only when the row actually changed (an idempotent retry writes nothing). Additive (A50).
  // The version text is deliberately not a change fact (no free text reaches a change): the record names the release by id, and
  // release-service is the authority for what that release is.
  'release.registered': {
    producer: 'release-service', category: 'administrative', since: 1, actors: { service: true }, organization: 'none',
    resource: ['release'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      product_id: { type: 'uuid', shape: 'value', required: true },
      component_id: { type: 'uuid', shape: 'value', required: true },
      kind: { type: 'code', shape: 'value', required: true, values: ['backend', 'web', 'desktop', 'mobile_ios', 'mobile_android'] },
    },
    purpose: 'Automation declares that a build of a product component exists (a new, immutable release; not yet offered to clients).',
  },
  'release.published': {
    producer: 'release-service', category: 'administrative', since: 1, actors: { service: true }, organization: 'none',
    resource: ['release'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      product_id: { type: 'uuid', shape: 'value', required: true },
      component_id: { type: 'uuid', shape: 'value', required: true },
      kind: { type: 'code', shape: 'value', required: true, values: ['backend', 'web', 'desktop', 'mobile_ios', 'mobile_android'] },
    },
    purpose: 'Automation publishes a registered release: it may become the latest version that clients are offered or required to use.',
  },

  // Stage 20.4 (ADR-0051 decisions 8, 9; the ADR-0050 human path): the verified owner of the configured operating Company, with a factor
  // step-up verified and consumed through Auth, withdraws a release or changes a client component's minimum supported version. The actor
  // is that human, never a service. Platform-level; written in the mutation's transaction, only when something changed. Additive (A50).
  'release.withdrawn': {
    producer: 'release-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['release'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      product_id: { type: 'uuid', shape: 'value', required: true },
      component_id: { type: 'uuid', shape: 'value', required: true },
      kind: { type: 'code', shape: 'value', required: true, values: ['backend', 'web', 'desktop', 'mobile_ios', 'mobile_android'] },
    },
    purpose: 'A published release is withdrawn: it stops being offered, and clients running it are required to update.',
  },
  // The policy row has no UUID of its own, so the resource is the component; the minimum is named by the release it designates (always a
  // published release when set), never by free version text.
  'compatibility_policy.changed': {
    producer: 'release-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['component'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      product_id: { type: 'uuid', shape: 'value', required: true },
      kind: { type: 'code', shape: 'value', required: true, values: ['web', 'desktop', 'mobile_ios', 'mobile_android'] },
      policy_version: { type: 'integer', shape: 'transition', required: true, min: 0, max: 2_147_483_647 },
      minimum_release_id: { type: 'uuid', shape: 'value', required: true },
      previous_minimum_release_id: { type: 'uuid', shape: 'value', required: false },
    },
    purpose: 'A client component\'s minimum supported version changes: clients below it are required to update.',
  },

  // ------------------------------------------------------------------------------------------------------------------------------ audit-service
  // Stage 18.6 (A57, named `audit.platform_query` in Stage 18.1; renamed to the A13 grammar, since an action never sits in the `audit.`
  // namespace that its event type adds). Written by audit-service itself, in the same transaction as the read it records.
  // Stage 19.3 (ADR-0050 decision 6, Audit-X): also a verified Company OWNER's read of one organization of their Company, the owner as the
  // actor (never the audit service); `organization_id` names that organization (the record itself stays platform-level). Additive (A50).
  // Core V2 S2-Audit.4 (ADR-0069 decision 6; OD-13 resolved, Owner decisions H1 to H7): an Owner places / releases a legal hold on their
  // Company's TRUSTED audit evidence (records with a trusted Company scope row), optionally within an occurrence window. Written by
  // audit-service itself, in the same transaction as the hold event, never over the bus. No factor proof, token or evidence travels.
  'audit_legal_hold.placed': {
    producer: 'audit-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['audit_legal_hold'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      company_id: { type: 'uuid', shape: 'value', required: true },
      reason_code: { type: 'token', shape: 'value', required: true },
      window_from: { type: 'timestamp', shape: 'value', required: false },
      window_to: { type: 'timestamp', shape: 'value', required: false },
    },
    purpose: 'A Company owner, after a fresh factor-only step-up, placed a legal hold on their Company\'s trusted audit evidence: retention can no longer purge it.',
  },
  'audit_legal_hold.released': {
    producer: 'audit-service', category: 'security', since: 1, actors: { user: ['owner'] }, organization: 'none',
    resource: ['audit_legal_hold'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      company_id: { type: 'uuid', shape: 'value', required: true },
      reason_code: { type: 'token', shape: 'value', required: true },
    },
    purpose: 'A Company owner, after a fresh factor-only step-up, released one legal hold of their Company: retention may purge that evidence again under its policy.',
  },
  // Core V2 S2-Audit.3 (ADR-0069 decision 5: every human read is recorded): additively, an operator may be the actor, and two targets record
  // the scoped human reads, `company` (AUD-03, the Owner's Company timeline, with `company_id`) and `operator_platform` (AUD-04, an
  // operator's assigned Platform, with `platform_id`). Written by audit-service itself only, never over the bus; nothing else changes.
  'platform_query.executed': {
    producer: 'audit-service', category: 'security', since: 1, actors: { service: true, user: ['owner', 'operator'] }, organization: 'none',
    resource: ['platform_query'], subject: NO_SUBJECT, outcomes: OK,
    changes: {
      target: { type: 'code', shape: 'value', required: true, values: ['all', 'organization', 'platform', 'company', 'operator_platform'] },
      window_days: { type: 'integer', shape: 'value', required: true, min: 1, max: 31 },
      result_count: { type: 'integer', shape: 'value', required: true, min: 0, max: 100 },
      page: { type: 'code', shape: 'value', required: true, values: ['first', 'next'] },
      filtered: { type: 'boolean', shape: 'value', required: true },
      organization_id: { type: 'uuid', shape: 'value', required: false },
      company_id: { type: 'uuid', shape: 'value', required: false },
      platform_id: { type: 'uuid', shape: 'value', required: false },
    },
    purpose: 'Audit evidence was read with a privileged scope: by a trusted service (across organizations or platform-level), by a Company owner (one organization of their Company, or their Company\'s trusted timeline), or by an operator (an assigned Platform\'s trusted records). Who, when, which scope, how broadly.',
  },
} as const satisfies Record<string, CatalogEntry>;

type Spec = typeof SPEC;
/** Every cataloged action. */
export type AuditAction = keyof Spec;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** Read-only view of the catalog, keyed by action. A `Map` (never an object lookup): `constructor` or `__proto__` can never resolve. */
export const AUDIT_CATALOG: ReadonlyMap<AuditAction, Readonly<CatalogEntry>> = new Map(
  (Object.keys(SPEC) as AuditAction[]).map((a) => [a, deepFreeze(SPEC[a]) as Readonly<CatalogEntry>]),
);
export const AUDIT_ACTIONS: readonly AuditAction[] = Object.freeze([...AUDIT_CATALOG.keys()]);

export function catalogEntry(action: string): Readonly<CatalogEntry> | undefined {
  return AUDIT_CATALOG.get(action as AuditAction);
}

/**
 * The envelope version a producer writes for an action (never the caller's choice): its `since`, and version 2 for an action whose
 * entry declares a `scope` rule (Core V2 G6-C, DO-59: scope travels only in version 2). An action keeps `since: 1` when it gains a rule,
 * so its earlier version-1 events (an outbox row written before the change, a replay) stay valid, unscoped.
 */
export function emittedVersion(action: string): number {
  const e = catalogEntry(action);
  if (!e) return 1;
  return Math.max(1, e.since, e.scope ? 2 : 1);
}

/** The actions a service owns (empty for a service that emits nothing). */
export function actionsOwnedBy(service: string): AuditAction[] {
  return AUDIT_ACTIONS.filter((a) => AUDIT_CATALOG.get(a)!.producer === service);
}

// ------------------------------------------------------------------------------------------------ compile-time view of one action

type ScalarOf<S> = S extends { type: 'code'; values: readonly (infer V)[] } ? V : S extends { type: 'boolean' } ? boolean : S extends { type: 'integer' } ? number : string;
type ChangeOf<S> = S extends { shape: 'transition' } ? { from: ScalarOf<S>; to: ScalarOf<S> } : ScalarOf<S>;
type ChangesSpec<A extends AuditAction> = Spec[A]['changes'];
type RequiredKeys<C> = { [K in keyof C]: C[K] extends { required: true } ? K : never }[keyof C];
type OptionalKeys<C> = Exclude<keyof C, RequiredKeys<C>>;
type ChangesOf<C> = { [K in RequiredKeys<C>]: ChangeOf<C[K]> } & { [K in OptionalKeys<C>]?: ChangeOf<C[K]> };

/** The `changes` an action accepts, typed from the catalog (runtime validation is still the authority). */
export type AuditChangesOf<A extends AuditAction> = keyof ChangesSpec<A> extends never ? never : ChangesOf<ChangesSpec<A>>;
export type AuditResourceTypeOf<A extends AuditAction> = Spec[A]['resource'][number];
export type AuditOutcomeOf<A extends AuditAction> = Spec[A]['outcomes'][number];
export type AuditSubjectOf<A extends AuditAction> = Spec[A]['subject'] extends { type: infer T } ? { type: T; id: string } : never;

import { Global, Inject, Injectable, Module } from '@nestjs/common';
import { AuditEventWriter, type AuditActor, type AuditChangesOf, type AuditEventInput } from '@nawara/audit-contract';
import { OutboxService, type Queryable } from '@nawara/service-kit';
import { deterministicEventId } from '../common/deterministic-id.js';
import type { TransitionContext } from '../domain/actors.js';

/** The ONE identity of this service as a producer: the outbox relay stamps it as `source`, the audit writer is bound to it. */
export const BILLING_SERVICE_NAME = 'billing-service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The kit correlation grammar. A correlation id is navigation only (A33): one outside it is dropped, never a reason to fail a change. */
const CORRELATION = /^[A-Za-z0-9._:-]{8,128}$/;

export type BillingAuditAction =
  | 'subscription.activated' | 'subscription.renewed'
  | 'invoice.issued' | 'invoice.discarded' | 'invoice.paid'
  | 'payment_request.created' | 'payment_request.cancelled'
  | 'product.created' | 'product.archived' | 'price.created' | 'price.retired'
  | 'assistance_request.created' | 'assistance_request.declined' | 'assistance_request.cash_collection_reported' // Core V2 S5a (D-9)
  | 'assistance_request.settlement_requested' | 'cash_return_obligation.opened' | 'cash_return_obligation.return_reported' // Core V2 S5b (E-13)
  | 'cash_return_obligation.confirmed' | 'assistance_dispute.opened' | 'assistance_dispute.responded' // Core V2 S5c (H-3 to H-5)
  | 'assistance_dispute.resolved' | 'assistance_request.corrected' // Core V2 S5c (H-2, H-6): the Owner, with a dedicated step-up
  | 'refund_case.opened' | 'refund_case.cancelled' // Core V2 S6a (R6A-2): the Owner of the seller Company
  | 'refund_case.authorization_relayed' // Core V2 S6b (R6B-7)
  | 'refund_case.completed' // Core V2 S6c (R6C-9, R6C-11): from Payment's verified completion
  | 'subscription_purchase.reversed' // Core V2 S6d (R6D-5): the refund effect worker
  | 'fraud_hold.placed' | 'fraud_hold.released' | 'fraud_hold.expired' // Core V2 S6e-H (H-7): the Owner; the expiry by the sweep
  | 'recovery_obligation.opened' | 'recovery_payment.recorded' | 'recovery_obligation.recovered' // Core V2 S6f (R6F-6)
  | 'recovery_review.recorded' // Core V2 DO-64 A4 (package 3): a lost assisted chargeback kept for review, unscoped
  | 'recovery_surplus.recorded' | 'recovery_surplus.resolved' | 'recovery_surplus.recipient_confirmed'
  | 'assistance_late_settlement.attested' | 'assistance_late_settlement.applied' | 'cash_return_obligation.superseded' // Core V2 S6g (R6G-9)
  | 'reconciliation_case.opened' | 'reconciliation_case.resolved' | 'financial_loss.recorded' | 'financial_loss.adjusted' | 'recovery_obligation.written_off' // Core V2 S6h-B (R6H-11)
  | 'recovery_restriction.suspended' | 'recovery_restriction.suspension_revoked' // Core V2 S0-C14 WP C (items 10, 11): the Owner, with dedicated receipts
  | 'stalled_work.escalated' | 'stalled_work.state_exited' // Core V2 G3 (DO-31, DO-33, DO-41, DO-42): escalation-only review evidence (commercial)
  | 'stalled_work.auth_fault_escalated' | 'stalled_work.auth_fault_exited' // Core V2 G3 (DO-41): Billing-internal credential faults (security)
  | 'reconciliation_case.evidence_followed_up' // Core V2 G2 (DO-75 V2, V3): follow-up evidence of an existing case
  | 'fee_cap.set' | 'fee_delegation.granted' | 'fee_delegation.revoked' // Core V2 G6-A (DO-67): the S3f fee command facts
  | 'fee_proposal.created' | 'fee_proposal.withdrawn' | 'fee_proposal.approved' | 'fee_proposal.rejected'
  | 'reliance_review.opened'; // Core V2 R3-F2 M4b P2b: a non-financial reliance review (or a verified-payout review linked to the existing exposure handling)

/**
 * The catalog actor of a Billing change, from Billing's own verified attribution (the `TransitionContext` the change already records in
 * `billing_transition`), never from a request value:
 * - a service caller: the authenticated service-token caller;
 * - a user caller: the Auth-verified user, with the kind Auth verified (`userKind`, set by the controller from the identity's admin tier);
 * - the Payment event consumer (`cause: payment_event`) and the reconciler (`cause: reconciliation`): Billing's own processes (A9).
 * Anything else has no catalog actor: a programming error that rolls the change back (no evidence is ever guessed).
 */
export function auditActor(ctx: TransitionContext): AuditActor {
  if (ctx.actor.type === 'service' && ctx.actor.id) return { type: 'service', id: ctx.actor.id };
  if (ctx.actor.type === 'user' && ctx.actor.id && ctx.actor.userKind) return { type: 'user', id: ctx.actor.id, userKind: ctx.actor.userKind };
  if (ctx.actor.type === 'system' && ctx.cause.type === 'payment_event') return { type: 'system', id: 'payment_event_consumer' };
  if (ctx.actor.type === 'system' && ctx.cause.type === 'reconciliation') return { type: 'system', id: 'payment_reconciler' };
  if (ctx.actor.type === 'system' && ctx.cause.type === 'sweep' && ctx.actor.id === 'assistance_sweep') return { type: 'system', id: 'assistance_sweep' }; // Core V2 S5b (E-6)
  if (ctx.actor.type === 'system' && ctx.cause.type === 'sweep' && ctx.actor.id === 'refund_effect_worker') return { type: 'system', id: 'refund_effect_worker' }; // Core V2 S6d
  if (ctx.actor.type === 'system' && ctx.cause.type === 'sweep' && ctx.actor.id === 'dispute_loss_worker') return { type: 'system', id: 'dispute_loss_worker' }; // Core V2 S6e-D
  if (ctx.actor.type === 'system' && ctx.cause.type === 'sweep' && ctx.actor.id === 'fraud_hold_sweep') return { type: 'system', id: 'fraud_hold_sweep' }; // Core V2 S6e-H
  if (ctx.actor.type === 'system' && ctx.cause.type === 'sweep' && ctx.actor.id === 'recovery_worker') return { type: 'system', id: 'recovery_worker' }; // Core V2 S6f
  if (ctx.actor.type === 'system' && ctx.cause.type === 'sweep' && ctx.actor.id === 'reconciliation_worker') return { type: 'system', id: 'reconciliation_worker' }; // Core V2 S6h-B
  if (ctx.actor.type === 'system' && ctx.cause.type === 'sweep' && ctx.actor.id === 'stalled_work_sweep') return { type: 'system', id: 'stalled_work_sweep' }; // Core V2 G3
  if (ctx.actor.type === 'system' && ctx.cause.type === 'dispatcher' && ctx.actor.id === 'payment_dispatcher') return { type: 'system', id: 'payment_dispatcher' }; // Core V2 G3 (auth_fault)
  throw new Error(`billing_audit_actor_not_cataloged actor=${ctx.actor.type} cause=${ctx.cause.type}`);
}

/**
 * Central audit intent of Billing's catalog actions (Stage 18.7.2), written through `AuditEventWriter` into the kit outbox ON THE
 * CHANGE'S TRANSACTION (`q`): the change, its `billing_transition` history row (Billing's authority, unchanged) and this evidence copy
 * commit or roll back together. `organizationId` is always the persisted one (the invoice's, the subscription's, the product seller's) —
 * the caller of `record` passes it from rows it just read or wrote, never from a request. A change caused by a Payment event carries that
 * event's id as `causationId`. Event ids derive from the entity and the action (and the revision, for a repeatable one), so a retried
 * change writes its evidence once.
 */
@Injectable()
export class BillingAudit {
  private readonly writer: AuditEventWriter<Queryable>;

  constructor(@Inject(OutboxService) outbox: OutboxService) {
    this.writer = new AuditEventWriter({ sourceService: BILLING_SERVICE_NAME, outbox });
  }

  async record<A extends BillingAuditAction>(
    q: Queryable,
    action: A,
    fact: {
      organizationId: string | null; resource: { type: string; id: string }; changes?: AuditChangesOf<A>; identity?: string;
      /**
       * Core V2 G6-C (DO-59): the AUTHORITATIVE Company of a scoped action (catalog `scope.company`), from the row the caller just read or
       * wrote in this transaction: never a request value, never a seller a service caller asserted. Refused for an unscoped action.
       */
      companyId?: string;
    },
    ctx: TransitionContext,
  ): Promise<void> {
    const causationId = ctx.cause.type === 'payment_event' && ctx.cause.id && UUID.test(ctx.cause.id) ? ctx.cause.id : undefined;
    const input = {
      action,
      actor: auditActor(ctx),
      organizationId: fact.organizationId,
      resource: fact.resource,
      outcome: 'succeeded',
      ...(fact.changes ? { changes: fact.changes } : {}),
      ...(causationId ? { causationId } : {}),
      ...(fact.companyId !== undefined ? { companyId: fact.companyId } : {}),
    } as unknown as AuditEventInput<A>;
    await this.writer.write(q, input, {
      eventId: deterministicEventId(fact.resource.id, `audit.${action}`, ...(fact.identity ? [fact.identity] : [])),
      ...(ctx.correlationId && CORRELATION.test(ctx.correlationId) ? { correlationId: ctx.correlationId } : {}),
    });
  }
}

/** The seller organization of a product (catalog correction G4): the seller when it is an organization, otherwise null. */
export function sellerOrganization(seller: { sellerType: string; sellerId: string }): string | null {
  return seller.sellerType === 'organization' ? seller.sellerId : null;
}

@Global()
@Module({ providers: [BillingAudit], exports: [BillingAudit] })
export class BillingAuditModule {}

import { Body, Controller, Get, Header, Headers, Inject, Param, ParseUUIDPipe, Post, Req, Res, UseGuards, type OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  CallerService, RequireServiceOperation, SERVICE_OPERATION_POLICY, ServiceOperationGuard, ServiceOrUserGuard, ServiceTokenGuard, type CallerRequest,
  type ServiceOperationPolicy,
} from '@nawara/service-kit';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { REFUND_CREATE_OPERATION } from '../authorization/caller-admission.policy.js';
import { requestContext } from '../events/payment-events.js';
import { notFound, paymentError } from '../errors.js';
import { PAYMENT_MESSAGES } from '../messages.js';
import { PaymentService } from '../payments/payment.service.js';
import { RELIANCE_CONTRACT, RELIANCE_INVALIDATION } from '../reliances/reliance-contract.js';
import { RefundAttemptService, type CaptureEvidence } from './refund-attempt.service.js';
import { normaliseRefundRequest } from './refund-input.js';
import type { RefundAttemptRow } from './refund.types.js';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

/** A refund attempt as Payment reports it: its authoritative state. Never the receipt secret or its digest. */
export function representRefundAttempt(a: RefundAttemptRow) {
  return {
    refundAttemptId: a.id, paymentId: a.paymentId, refundCaseId: a.refundCaseId, amount: Number(a.amount), currency: a.currency.trim(), reason: a.reason,
    legalOverride: a.legalOverride, status: a.status, approvedBy: a.approvedByUserId ? { userId: a.approvedByUserId } : null, receiptId: a.receiptId,
    authorizationRefusal: a.authorizationRefusal, providerRefundId: a.providerRefundId, failureCode: a.failureCode, requestedAt: iso(a.requestedAt),
    authorizedAt: iso(a.authorizedAt), submittedAt: iso(a.submittedAt), completedAt: iso(a.completedAt),
    // Core V2 R6H-5: the capture this attempt returns; `captureSpecific` when its receipt names it (an ordinary attempt returns the sale's capture)
    captureFactId: a.captureFactId, captureSpecific: a.captureSpecific,
  };
}

/**
 * Core V2 S6b refund attempts (register PAY-07, PAY-08; ADR-0067 decisions 5 to 7; the Owner's R6B-1 to R6B-10). DEVELOPMENT AND SIMULATION
 * ONLY: mounted only where `PAYMENT_SERVICE_POLICY` grants `payment.refund.create`, which production configuration refuses.
 */
@ApiTags('refunds')
@Controller('payment/payments/:paymentId/refunds')
export class RefundsController implements OnModuleInit {
  /** PAY-08 J: the reliance contract version this instance serves; undefined when its routes are not mounted here. */
  private relianceContractVersion: number | undefined;
  /** PAY-08 (Core V2 R3-F2 M4b P2a, P2-C): the reliance invalidation contract version; undefined when the evaluator is not mounted here. */
  private relianceInvalidationVersion: number | undefined;

  constructor(
    private readonly refunds: RefundAttemptService,
    private readonly payments: PaymentService,
    private readonly authorization: AuthorizationService,
    private readonly modules: ModuleRef,
  ) {}

  onModuleInit(): void {
    try {
      this.relianceContractVersion = this.modules.get<number>(RELIANCE_CONTRACT, { strict: false });
    } catch {
      this.relianceContractVersion = undefined; // ReliancesModule is not in this instance: nothing is advertised
    }
    try {
      this.relianceInvalidationVersion = this.modules.get<number>(RELIANCE_INVALIDATION, { strict: false });
    } catch {
      this.relianceInvalidationVersion = undefined; // the evaluator is not in this instance: nothing is advertised
    }
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @UseGuards(ServiceTokenGuard, ServiceOperationGuard)
  @RequireServiceOperation(REFUND_CREATE_OPERATION)
  @ApiBearerAuth()
  @ApiHeader({ name: 'Idempotency-Key', required: true, description: 'Class M (90 days). The replay fingerprint never covers the receipt secret.' })
  @ApiOperation({
    summary: 'PAY-07: relay an Owner refund authorization (an Auth receipt) as one durable refund attempt, then consume the receipt (the payment\'s producer, billing-service only).',
    description: 'Body {refundAttemptId, refundCaseId, amount, currency, reason, legalOverride, receiptSecret}. Payment verifies the payment and its verified capture '
      + 'itself, commits the intent (refundAttemptId = the receipt consumeRef = the provider idempotency key), consumes the receipt at Auth, then answers. '
      + 'The provider refund is sent asynchronously. Repeating the same request (same key and receipt) resumes the same attempt.',
  })
  @ApiResponse({ status: 201, description: 'The attempt, authorized (or later), created by this call.' })
  @ApiResponse({ status: 200, description: 'The existing attempt (Idempotent-Replayed: true): its current authoritative state.' })
  @ApiResponse({ status: 400, description: 'invalid_refund_request | idempotency_key_required' })
  @ApiResponse({ status: 401 })
  @ApiResponse({ status: 403, description: 'operation_not_permitted: the caller does not hold payment.refund.create' })
  @ApiResponse({ status: 404, description: 'not_found: an unknown payment, or not this caller\'s (one answer)' })
  @ApiResponse({ status: 409, description: 'payment_not_refundable | refund_capture_unverified | refund_dispute_open | refund_in_progress (Core V2 R3-F2: with refusalDetail prior_may_still_pay or prior_in_flight when known) | refund_already_recorded (each permanent for this refundAttemptId) | refund_attempt_conflict | refund_authorization_invalid | refund_authorization_expired (terminal for this attempt)' })
  @ApiResponse({ status: 422, description: 'refund_amount_not_full (permanent for this refundAttemptId) | idempotency_key_reused' })
  @ApiResponse({ status: 503, description: 'refund_authorization_unresolved: the attempt exists, its authorization is not yet confirmed (retry with the same key and receipt) | refund_dispute_unavailable: nothing was written' })
  async create(
    @CallerService() caller: string,
    @Param('paymentId', new ParseUUIDPipe()) paymentId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.refunds.assertEnabled();
    if (!key || !IDEMPOTENCY_KEY.test(key)) throw paymentError(400, 'idempotency_key_required', PAYMENT_MESSAGES.idempotencyKeyRequired);
    const input = normaliseRefundRequest(body);
    const { attempt, created } = await this.refunds.request(caller, key, paymentId.toLowerCase(), input, requestContext({ type: 'service', id: caller }));
    res.status(created ? 201 : 200);
    if (!created) res.setHeader('Idempotent-Replayed', 'true');
    return representRefundAttempt(attempt);
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  @UseGuards(ServiceOrUserGuard, ServiceOperationGuard)
  @RequireServiceOperation('payment.read')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'PAY-08: the refund attempts of a payment and their authoritative state, the refund authorizations with their verified allocations and completion; for its producer, also the refused refund attempt ids, the refund facts not allocated (pending or blocked) and, per refund attempt, its own observations that contradict a refund fact which is not this payment\'s (observationConflicts: the attempt, its own conflict ids, their count and first time; never the fact, its figures, reference or owner) and, per failed refund attempt, one state of the refund evidence left after its failure (failedAttemptEvidence: unmatched_fact, notification_pending, none or unknown; never a fact, notification, figure, reference or owner). Core V2 R3-F2 (additive): each failedAttemptEvidence entry also states, at read time, finality (certified_final or not_final, fail closed) and finalityBasis (certified, no_finality_record, finality_record_inconsistent, certificate_not_in_force, registry_not_final, evidence_unresolved, database_not_final, attempt_not_failed): information only, never an authorization; and each refusal carries refusalDetail (prior_may_still_pay, prior_in_flight, or null). Core V2 R3-F2 B-0 (additive): each failedAttemptEvidence entry also carries certificate: null when the attempt has no finality record consistent with it, otherwise { id, version, expiresAt (or null), status: in_force, revoked, expired, not_yet_valid, not_covering or unregistered } as the database mirror states it at the same read: never the fingerprint or content, never an authorization. Core V2 R3-F2 M4b (additive, producer only): relianceContractVersion (1) when this instance serves the reliance contract (PAY-17 to PAY-19); absent when it does not. It advertises a capability only: it grants nothing, and each route still requires its own operation. Core V2 R3-F2 M4b P2a (additive, producer only, a separate capability): relianceInvalidationVersion (1) when this instance also evaluates reliances (EVT-11, PAY-19 invalidations and monitoring); absent when it does not.' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 401 })
  @ApiResponse({ status: 403, description: 'operation_not_permitted' })
  @ApiResponse({ status: 404, description: 'collapsed: unknown, or no relation to the payment' })
  async list(@Param('paymentId', new ParseUUIDPipe()) paymentId: string, @Req() req: CallerRequest) {
    this.refunds.assertEnabled();
    const payment = await this.payments.findById(paymentId.toLowerCase());
    if (!payment || !req.caller) throw notFound();
    const relation = await this.authorization.assertCanRead(payment, req.caller);
    const { attempts, refusals, authorizations, allocations, unallocated, observationConflicts, failedAttemptEvidence } = await this.refunds.listForPayment(payment.id, relation === 'producer');
    return {
      paymentId: payment.id,
      attempts: attempts.map(representRefundAttempt),
      // Core V2 S6c (R6C-12): each authorization's approved amount, cumulative intended allocation, completion and verified allocations
      authorizations: authorizations.map((z) => ({
        refundAuthorizationId: z.id, refundAttemptId: z.refundAttemptId, refundCaseId: z.refundCaseId, approvedAmount: Number(z.approvedAmount), currency: z.currency.trim(),
        allocatedIntended: Number(z.allocatedIntended), completedAt: iso(z.completedAt),
        allocations: allocations.filter((a) => a.refundAuthorizationId === z.id).map((a) => ({
          factId: a.factId, amount: Number(a.amount), currency: a.currency.trim(), intended: Number(a.intended), excess: Number(a.excess), allocatedAt: iso(a.allocatedAt) })),
      })),
      ...(unallocated ? { unallocatedFacts: unallocated.map((f) => ({ factId: f.factId, refundAttemptId: f.refundAttemptId, amount: Number(f.amount), currency: f.currency,
        observedAt: iso(f.observedAt), state: f.blockedReason ? 'blocked' : 'pending', blockedReason: f.blockedReason })) } : {}),
      // Core V2 R3-F2 (0042): `refusalDetail` (nullable, additive): which earlier attempt shape refused it; NULL for every other code and every older refusal
      ...(refusals ? { refusals: refusals.map((r) => ({ refundAttemptId: r.id, refundCaseId: r.refundCaseId, code: r.code, refusedAt: iso(r.refusedAt),
        refusalDetail: r.refusalDetail ?? null })) } : {}),
      // Core V2 DO-74 (observer side): the producer's only; this payment's own rows alone (see listForPayment)
      ...(observationConflicts ? { observationConflicts: observationConflicts.map((o) => ({ refundAttemptId: o.refundAttemptId, conflictIds: o.conflictIds,
        observations: o.observations, firstObservedAt: iso(o.firstObservedAt) })) } : {}),
      // Core V2 R3 (PAY-08 I): the producer's only; per failed attempt of this payment, its id and one state (see listForPayment)
      // Core V2 R3-F2 (additive): its point-in-time finality statement and bounded basis (information only: no decision reads it; see finalityOf)
      ...(failedAttemptEvidence ? { failedAttemptEvidence: failedAttemptEvidence.map((e) => ({ refundAttemptId: e.refundAttemptId, state: e.state,
        finality: e.finality, finalityBasis: e.finalityBasis,
        // Core V2 R3-F2 B-0 (additive, information only): the consistent finality record's certificate id, version, expiry and mirror status; null when none
        certificate: e.certificate ? { id: e.certificate.id, version: e.certificate.version, expiresAt: e.certificate.expiresAt, status: e.certificate.status } : null })) } : {}),
      // Core V2 R3-F2 M4b (PAY-08 J, additive): the producer's only; this instance serves the reliance contract. Never an authorization
      ...(relation === 'producer' && this.relianceContractVersion !== undefined ? { relianceContractVersion: this.relianceContractVersion } : {}),
      // Core V2 R3-F2 M4b P2a (PAY-08, P2-C, additive): a SEPARATE capability, the producer's only; relianceContractVersion is unchanged. Never an authorization
      ...(relation === 'producer' && this.relianceInvalidationVersion !== undefined ? { relianceInvalidationVersion: this.relianceInvalidationVersion } : {}),
    };
  }
}

const representCapture = (c: CaptureEvidence) => ({
  factId: c.factId, paymentId: c.paymentId, provider: c.provider, amount: c.amount, currency: c.currency, paymentStatus: c.paymentStatus, basis: c.basis,
  conflicted: c.conflicted, refund: c.refund, refundableOnItsOwn: c.refundableOnItsOwn, attemptCaptures: c.attemptCaptures, observedAt: iso(c.observedAt),
});

const UUID_PARAM = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Core V2 S0-C11 item 7c (register PAY-16): the settling capture of a payment, for Billing's L-4 check of an E-7 record. Read-only (class R).
 * Authority: a valid service token (401 otherwise); then `payment.read` and the payment's own producer are checked HERE, so a caller without the
 * operation, an unknown, malformed or another producer's payment all receive ONE collapsed `404 not_found` that discloses nothing about the
 * payment. It takes no capture reference: the fact is derived. Mounted exactly where refunds are (never production). DEVELOPMENT AND SIMULATION ONLY.
 */
@ApiTags('refunds')
@Controller('payment/payments/:paymentId/settling-capture')
export class SettlingCaptureController {
  constructor(
    @Inject(RefundAttemptService) private readonly refunds: RefundAttemptService,
    @Inject(SERVICE_OPERATION_POLICY) private readonly policy: ServiceOperationPolicy,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @UseGuards(ServiceTokenGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'PAY-16: the settling capture of the caller\'s own succeeded payment (the single capture fact of its succeeded attempt): its identity, '
      + 'amount, currency and whether it is contested. Derived from Payment\'s committed records; no capture reference is accepted.',
  })
  @ApiResponse({ status: 200, description: '{ paymentId, attemptId, factId, amount, currency, conflicted }' })
  @ApiResponse({ status: 401, description: 'no valid service token' })
  @ApiResponse({ status: 404, description: 'not_found (collapsed: unknown, malformed, another producer\'s payment, or no payment.read) | settling_capture_not_found' })
  @ApiResponse({ status: 409, description: 'settling_capture_ambiguous (more than one capture fact on the succeeded attempt)' })
  async read(@Param('paymentId') paymentId: string, @CallerService() caller: string) {
    if (!UUID_PARAM.test(paymentId) || !this.policy.allows(caller, 'payment.read')) throw notFound();
    return this.refunds.settlingCapture(caller, paymentId.toLowerCase());
  }
}

/**
 * Core V2 R6H-5 (the Owner's decision, 2026-10-30): Payment's evidence of ONE verified capture of a payment, for the payment's own producer
 * (`payment.read`; another caller, or a fact that is not a capture of this payment, is 404). Billing reads it to bind a capture-specific
 * refund case to exactly that capture, with the amount and currency of the capture itself (never a caller's). DEVELOPMENT AND SIMULATION ONLY.
 */
@ApiTags('refunds')
@Controller('payment/payments/:paymentId/captures')
export class RefundCapturesController {
  constructor(@Inject(RefundAttemptService) private readonly refunds: RefundAttemptService) {}

  @Get(':factId')
  @Header('Cache-Control', 'no-store')
  @UseGuards(ServiceTokenGuard, ServiceOperationGuard)
  @RequireServiceOperation('payment.read')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'R6H-5: one verified capture of the caller\'s own payment: amount, currency, provider, the payment status, its basis '
      + '(settling_capture | duplicate_capture | other_attempt_capture | late_capture | associated_capture), whether it is contested, and the refund '
      + 'state of THIS captured money (none | in_progress | refunded). S0-C12 item 14: attemptCaptures, the capture facts Payment holds on its attempt (0 for an associated fact).',
  })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'operation_not_permitted' })
  @ApiResponse({ status: 404, description: 'not_found (the payment, or not its producer) | capture_not_found' })
  async read(@Param('paymentId', new ParseUUIDPipe()) paymentId: string, @Param('factId', new ParseUUIDPipe()) factId: string, @CallerService() caller: string) {
    return representCapture(await this.refunds.capture(caller, paymentId.toLowerCase(), factId.toLowerCase()));
  }
}

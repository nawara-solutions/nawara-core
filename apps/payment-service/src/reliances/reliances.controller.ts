import { Body, Controller, Get, Header, HttpCode, Inject, Optional, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CallerService, RequireServiceOperation, ServiceOperationGuard, ServiceOrUserGuard, ServiceTokenGuard, type CallerRequest } from '@nawara/service-kit';
import { RELIANCE_OUTCOME_OPERATION, RELIANCE_READ_OPERATION, RELIANCE_RECORD_OPERATION } from '../authorization/caller-admission.policy.js';
import { operationNotPermitted } from '../errors.js';
import { RELIANCE_INVALIDATION } from './reliance-contract.js';
import { normaliseRelianceOutcome, normaliseRelianceRequest } from './reliance-input.js';
import { RelianceService, type RelianceAttemptRow, type RelianceMonitoring, type RelianceRow, type RelianceState } from './reliance.service.js';

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

/** The stored statement: the same for the first answer and every replay. Never a fingerprint, an amount or a Company. */
const representRecorded = (r: RelianceRow, attempts: RelianceAttemptRow[]) => ({
  contractVersion: r.contractVersion, relianceId: r.id, intentId: r.intentId, evaluatedAt: iso(r.evaluatedAt), validUntil: iso(r.validUntil),
  attempts: attempts.map((a) => ({
    refundAttemptId: a.refundAttemptId, finality: a.finality, finalityBasis: a.finalityBasis,
    certificate: a.certificateId === null ? null
      : { id: a.certificateId, version: a.certificateVersion, expiresAt: iso(a.certificateExpiresAt), status: a.certificateStatus },
  })),
});
const representState = (r: RelianceState) => ({
  contractVersion: r.contractVersion, relianceId: r.id, intentId: r.intentId, state: r.outcome ?? 'recorded', outcomeAcceptedAt: iso(r.outcomeAcceptedAt),
  evaluatedAt: iso(r.evaluatedAt), validUntil: iso(r.validUntil), expired: r.expired,
});

/** Core V2 R3-F2 M4b P2a: PAY-19's additive invalidation and monitoring fields. */
const representMonitoring = (m: RelianceMonitoring) => ({
  invalidations: m.invalidations.map((i) => ({ invalidationId: i.id, reason: i.reason, detail: i.detail, statedAt: iso(i.statedAt), observedAt: iso(i.observedAt) })),
  monitoring: { state: m.state, closedReason: m.closedReason, closedAt: iso(m.closedAt) },
});

/**
 * Core V2 R3-F2 M4b P0 (register PAY-17 to PAY-19; the Owner's GO of 2026-12-01). DORMANT, DEVELOPMENT AND SIMULATION ONLY: mounted only where
 * refunds are (never production), each route behind its own operation, which no production configuration may hold. Evidence only: no answer
 * permits, refuses or delays anything in Payment.
 */
@ApiTags('reliances')
@Controller('payment')
@UseGuards(ServiceTokenGuard, ServiceOperationGuard)
@ApiBearerAuth()
export class RelianceServiceController {
  constructor(
    @Inject(RelianceService) private readonly reliances: RelianceService,
    /** Core V2 R3-F2 M4b P2a: present only where the evaluator is mounted; PAY-19 states invalidations and monitoring only then. */
    @Optional() @Inject(RELIANCE_INVALIDATION) private readonly invalidationVersion?: number,
  ) {}

  @Post('payments/:paymentId/reliances')
  @Header('Cache-Control', 'no-store')
  @RequireServiceOperation(RELIANCE_RECORD_OPERATION)
  @ApiOperation({
    summary: "PAY-17: record that a financial effect of a lost dispute relies on the payment's failed refund attempts (the payment's producer only). Evidence only.",
    description: 'Body {intentId, disputeId, effect: direct_chargeback_write_off | recovery_obligation, captureFactId (or null), attempts}. `attempts` must be exactly the failed '
      + 'attempts of the disputed movement, which Payment derives itself. Idempotent on intentId: the same content answers the stored statement, never re-evaluated or renewed. '
      + 'Finality and certificate are stated as PAY-08 states them, and never required.',
  })
  @ApiResponse({ status: 201, description: 'Recorded: {contractVersion, relianceId, intentId, evaluatedAt, validUntil, attempts[]}.' })
  @ApiResponse({ status: 200, description: 'The stored statement of this intent (Idempotent-Replayed: true).' })
  @ApiResponse({ status: 400, description: 'invalid_reliance_request' })
  @ApiResponse({ status: 401 })
  @ApiResponse({ status: 403, description: 'operation_not_permitted: the caller does not hold payment.reliance.record' })
  @ApiResponse({ status: 404, description: "not_found: an unknown payment or dispute, or not this caller's (one answer)" })
  @ApiResponse({ status: 409, description: 'reliance_conflict (the intent has other content) | reliance_scope_not_clean with relianceReason dispute_not_lost, capture_mismatch, attempts_mismatch, attempt_live, refund_evidence or failure_evidence_unresolved (nothing stored)' })
  async record(@CallerService() caller: string, @Param('paymentId', new ParseUUIDPipe()) paymentId: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const { reliance, attempts, created } = await this.reliances.record(caller, paymentId.toLowerCase(), normaliseRelianceRequest(body));
    res.status(created ? 201 : 200);
    if (!created) res.setHeader('Idempotent-Replayed', 'true');
    return representRecorded(reliance, attempts);
  }

  @Post('reliances/:relianceId/outcome')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequireServiceOperation(RELIANCE_OUTCOME_OPERATION)
  @ApiOperation({ summary: "PAY-18: the reliance's terminal outcome, once. Body {intentId, outcome: used | abandoned}. The first accepted outcome is final; there is no non-terminal one." })
  @ApiResponse({ status: 200, description: 'The reliance with its outcome (Idempotent-Replayed: true when it was already recorded).' })
  @ApiResponse({ status: 400, description: 'invalid_reliance_request' })
  @ApiResponse({ status: 401 })
  @ApiResponse({ status: 403, description: 'operation_not_permitted: the caller does not hold payment.reliance.outcome' })
  @ApiResponse({ status: 404, description: "not_found: unknown, another intent's, or not this caller's (one answer)" })
  @ApiResponse({ status: 409, description: "reliance_outcome_conflict: another outcome is final, or another reliance of this dispute's effect is already used" })
  async outcome(@CallerService() caller: string, @Param('relianceId', new ParseUUIDPipe()) relianceId: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const input = normaliseRelianceOutcome(body);
    const { reliance, created } = await this.reliances.outcome(caller, relianceId.toLowerCase(), input.intentId, input.outcome);
    if (!created) res.setHeader('Idempotent-Replayed', 'true');
    return representState(reliance);
  }

  @Get('reliances/:relianceId')
  @Header('Cache-Control', 'no-store')
  @RequireServiceOperation(RELIANCE_READ_OPERATION)
  @ApiOperation({
    summary: "PAY-19: one reliance of the caller's own payment: state (recorded | used | abandoned), outcomeAcceptedAt, evaluatedAt, validUntil and whether it has expired.",
    description: 'Core V2 R3-F2 M4b P2a (additive, only where this instance evaluates reliances, i.e. PAY-08 advertises relianceInvalidationVersion 1): '
      + 'invalidations [{ invalidationId, reason, detail, statedAt, observedAt }] in observation order, and monitoring { state: active | awaiting_outcome | closed, '
      + 'closedReason, closedAt }. Information only: an invalidation permits, refuses, holds or corrects nothing; only refund_payout_verified states that money moved. '
      + 'Without these fields nothing is stated: their absence says nothing about the evidence. An empty list says only that nothing was observed so far.',
  })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 401 })
  @ApiResponse({ status: 403, description: 'operation_not_permitted: the caller does not hold payment.reliance.read' })
  @ApiResponse({ status: 404, description: "not_found: unknown, or not this caller's (one answer)" })
  async get(@CallerService() caller: string, @Param('relianceId', new ParseUUIDPipe()) relianceId: string) {
    const state = await this.reliances.own(caller, relianceId.toLowerCase());
    if (this.invalidationVersion === undefined) return representState(state);
    return { ...representState(state), ...representMonitoring(await this.reliances.monitoring(state.id)) };
  }
}

/** PAY-20: the Owner of the payments' seller Company, with their OWN bearer verified live on every request; never a service token. Read-only. */
@ApiTags('reliances')
@Controller('payment/admin/reliances')
@UseGuards(ServiceOrUserGuard)
@ApiBearerAuth()
export class RelianceOwnerController {
  constructor(@Inject(RelianceService) private readonly reliances: RelianceService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "PAY-20: the Owner's Company's reliances still without an outcome after 15 minutes (a simulation default), by id (keyset). Listing resolves nothing." })
  @ApiQuery({ name: 'state', required: true, enum: ['unconfirmed'] })
  @ApiQuery({ name: 'after', required: false, description: 'the last relianceId of the previous page' })
  @ApiQuery({ name: 'limit', required: false, description: '1 to 200 (default 100)' })
  @ApiResponse({ status: 200, description: '{ items }' })
  @ApiResponse({ status: 400, description: 'invalid_reliance_request' })
  @ApiResponse({ status: 401 })
  @ApiResponse({ status: 403, description: 'operation_not_permitted: not an Owner (or a service)' })
  @ApiResponse({ status: 503, description: 'owner_authority_unavailable' })
  async list(@Req() req: CallerRequest, @Query('state') state?: string, @Query('after') after?: string, @Query('limit') limit?: string) {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!req.caller || req.caller.kind !== 'user' || !bearer) throw operationNotPermitted();
    const owner = await this.reliances.owner(bearer, req.caller.identity);
    const items = await this.reliances.unconfirmed(owner, state, after, limit === undefined ? 100 : Number(limit));
    return { items: items.map((r) => ({ relianceId: r.id, intentId: r.intentId, paymentId: r.paymentId, disputeId: r.disputeId, effect: r.effect,
      recordedAt: iso(r.recordedAt), validUntil: iso(r.validUntil) })) };
  }
}

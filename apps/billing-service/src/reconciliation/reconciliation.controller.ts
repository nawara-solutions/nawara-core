import { Body, Controller, Get, Header, Headers, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { requestTransitionContext } from '../domain/actors.js';
import { idempotencyKey } from '../fees/fee-input.js';
import { RefundOwner, RefundOwnerGuard, type VerifiedRefundOwner } from '../refunds/refund-owner.guard.js';
import { FRESHNESS_REFUSALS_MAX_LIMIT, FRESHNESS_REFUSALS_MEANING, FreshnessRefusalReport } from './freshness-refusal-report.service.js';
import { ACKNOWLEDGEMENT_REASONS, CASE_TYPES } from './reconciliation-cases.js';
import { OPTION_B_IMPACT_MAX_LIMIT, OptionBImpactReport } from './option-b-impact.service.js';
import { ReconciliationService } from './reconciliation.service.js';
import { RecoverySuspensionService } from './recovery-suspension.service.js';

const ID = { name: 'id', format: 'uuid' };
const R401 = { status: 401, description: 'no bearer, a bearer Auth refuses, or a SERVICE token (never forwarded to Auth)' };
const R403 = { status: 403, description: 'operation_not_permitted: not an Owner' };
const R503 = { status: 503, description: 'auth_timeout | auth_unavailable: nothing was changed' };
/** Core V2 R3-F1 (read-only): the one field the loss cases add; derived when read, never stored, never a resolution or acknowledgement rule. */
const F1_FIELD = 'chargeback_refund_overlap, chargeback_effect_waiting and chargeback_refund_exposure cases also state unreconciledFailedAttemptEvidence (boolean): '
  + 'true when failed-attempt refund evidence (an R3 marker) is recorded on the loss\'s captured movement and no approved evidence-resolution path has reconciled it. '
  + 'It asserts no further refund, double payment, liability or ownership, carries no fact, figure or provider reference, and changes no status, resolution or acknowledgement.';
// Core V2 R3-F2 (DISPLAY ONLY): the single-case read's current Payment finality observation
const F2_FIELD = '{ caseId, caseType, kind: current_observation, terminalFinancialFact: false, source: payment_pay08, observedAt, status (answered | unavailable | '
  + 'finality_absent | malformed | payment_not_found | loss_unknown), attempts: [{ refundAttemptId, finality (certified_final | not_final | unknown), finalityBasis '
  + '(Payment\'s bounded basis, or null) }] } for each refund relay of the loss\'s captured movement that Billing mirrors failed. Payment\'s point-in-time statement '
  + 'from a fresh read, never stored or cached; a later read may differ. No refund, relay or chargeback-effect decision reads it, and it authorizes, releases '
  + 'or overrides nothing.';
// Core V2 R3-F2 B-0 (REPORT ONLY): the hypothetical Option B impact report
const B0_FIELD = '{ kind: option_b_impact_report, reportOnly: true, policyInForce: option_a, terminalFinancialFact: false, source: payment_pay08, observedAt, '
  + 'evaluation: { losses, paymentReads: { attempted, answered, failed }, complete }, page: { limit, next: { after, skip } or null (pass both back; never a loss the Owner cannot see), stoppedAtSkipLimit }, items: [{ disputeId, paymentId, amount, currency, '
  + 'lossRecordedAt, effect: { category (direct_chargeback_write_off | recovery_obligation), state (applied | not_applied), waitingCaseId }, assessmentKind '
  + '(prospective | retrospective), automaticAction: none, refundAttempts: [{ refundAttemptId, finality, finalityBasis, certificateStated, certificate '
  + '({ id, version, expiresAt, status } or null), assessment (not_final | certified_final | unknown), reason }], optionB: { result (would_wait | could_proceed | '
  + 'unknown), reason } }] }. A hypothesis of what Option B\'s one added condition would conclude NOW, from fresh Payment reads: never stored or cached, read by '
  + 'no decision; missing, malformed, conflicting or unavailable evidence is unknown, never could_proceed; an applied effect is a retrospective risk observation, '
  + 'never a reversal candidate. It creates, holds, releases, overrides or allocates nothing.';
// Core V2 R3-F2 B-1c (OBSERVATION ONLY): the recorded freshness refusals
const B1C_FIELD = '{ kind: freshness_refusal_history, observationOnly: true, automaticAction: none, evidence: { completeness: incomplete, unit: recorded_utc_hours, meaning }, '
  + 'page: { limit, next: { after, skip } or null (pass both back; never a loss the Owner cannot see), stoppedAtSkipLimit }, items: [{ disputeId, paymentId, amount, currency, '
  + 'lossRecordedAt, effect: { category (direct_chargeback_write_off | recovery_obligation), state (applied | recovery_review | overlap | not_applied; derived now, first match '
  + 'wins; not_applied claims no eligibility, current refusal or retry) }, observations: { earliestRecordedHour, latestRecordedHour, recordedObservationHours } }] }. '
  + FRESHNESS_REFUSALS_MEANING;
const ownerContext = (owner: VerifiedRefundOwner) => requestTransitionContext({ type: 'user', id: owner.userId, userKind: 'owner' });
const asBody = (body: unknown): Record<string, unknown> => (body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {});

/**
 * Core V2 S6h-B (register BIL-33, BIL-34; the Owner's R6H-1, R6H-2, R6H-7, R6H-8). DEVELOPMENT AND SIMULATION ONLY: not mounted in production.
 * The Owner of the seller Company, with their OWN bearer verified live (`RefundOwnerGuard`), and the Platform verified live per record.
 */
@ApiTags('reconciliation')
@ApiBearerAuth()
@Controller('billing/admin')
@UseGuards(RefundOwnerGuard)
export class ReconciliationController {
  constructor(private readonly reconciliation: ReconciliationService, private readonly suspensions: RecoverySuspensionService, private readonly optionB: OptionBImpactReport,
    private readonly freshness: FreshnessRefusalReport) {}

  @Get('reconciliation-cases')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "BIL-33: the Owner's Company's reconciliation cases (keyset by id), each with its evidence and, once resolved, the resolution that settled it." })
  @ApiQuery({ name: 'status', required: false, enum: ['open', 'resolved'] })
  @ApiQuery({ name: 'type', required: false, enum: CASE_TYPES })
  @ApiQuery({ name: 'after', required: false, description: 'the last id of the previous page' })
  @ApiQuery({ name: 'limit', required: false, description: '1 to 200 (default 100)' })
  @ApiResponse({ status: 200, description: `{ items }. ${F1_FIELD}` })
  @ApiResponse({ status: 400, description: 'invalid_reconciliation_request' })
  @ApiResponse(R401)
  @ApiResponse(R403)
  @ApiResponse(R503)
  async list(@RefundOwner() owner: VerifiedRefundOwner, @Query('status') status?: string, @Query('type') type?: string, @Query('after') after?: string, @Query('limit') limit?: string) {
    return this.reconciliation.list(owner, { status, type, after, limit });
  }

  @Get('reconciliation-cases/:id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'BIL-33: one reconciliation case of the Owner\'s Company.' })
  @ApiParam(ID)
  @ApiResponse({ status: 200, description: F1_FIELD })
  @ApiResponse(R401)
  @ApiResponse(R403)
  @ApiResponse({ status: 404, description: 'not_found: unknown, or another Company\'s or Platform\'s (one answer)' })
  async read(@RefundOwner() owner: VerifiedRefundOwner, @Param('id') id: string) {
    return this.reconciliation.read(owner, id.toLowerCase());
  }

  // Core V2 R3-F2 (DISPLAY ONLY; the Owner's direction of 2026-11-29): the same Owner guard and Company check as the case read
  @Get('reconciliation-cases/:id/payment-finality')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "R3-F2: Payment's CURRENT finality statement for the failed refund attempts of one of the Owner's loss cases (overlap, waiting, exposure). Display only." })
  @ApiParam(ID)
  @ApiResponse({ status: 200, description: F2_FIELD })
  @ApiResponse(R401)
  @ApiResponse(R403)
  @ApiResponse({ status: 404, description: 'not_found: unknown, another Company\'s or Platform\'s, or not one of the three loss case types (one answer)' })
  async paymentFinality(@RefundOwner() owner: VerifiedRefundOwner, @Param('id') id: string) {
    return this.reconciliation.paymentFinality(owner, id.toLowerCase());
  }

  // Core V2 R3-F2 B-0 (REPORT ONLY; the Owner's GO of 2026-11-29): the same Owner guard; the Company is the verified Owner's, never a parameter
  @Get('option-b-impact')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "R3-F2 B-0: what Option B (not in force) would conclude now for the Owner's losses that qualify for an automatic chargeback effect. Report only." })
  @ApiQuery({ name: 'after', required: false, description: 'keyset cursor: the previous page\'s page.next.after (the last loss it returned, never one the Owner cannot see)' })
  @ApiQuery({ name: 'skip', required: false, description: 'with after: the previous page\'s page.next.skip (rows it scanned past without returning a loss)' })
  @ApiQuery({ name: 'limit', required: false, description: `1 to ${OPTION_B_IMPACT_MAX_LIMIT} losses (default 10); at most one Payment read per distinct payment` })
  @ApiQuery({ name: 'paymentId', required: false, description: 'only this payment\'s losses (a filter within the Owner\'s own Company, never a scope)' })
  @ApiResponse({ status: 200, description: B0_FIELD })
  @ApiResponse({ status: 400, description: 'invalid_reconciliation_request: a malformed cursor, limit or payment id' })
  @ApiResponse(R401)
  @ApiResponse(R403)
  @ApiResponse({ status: 429, description: 'rate_limited: at most 20 reports per Owner per minute' })
  @ApiResponse(R503)
  async optionBImpact(@RefundOwner() owner: VerifiedRefundOwner, @Query('after') after?: string, @Query('skip') skip?: string, @Query('limit') limit?: string,
    @Query('paymentId') paymentId?: string) {
    return this.optionB.report(owner, { after: after?.toLowerCase(), skip, limit, paymentId: paymentId?.toLowerCase() });
  }

  // Core V2 R3-F2 B-1c (OBSERVATION ONLY; the Owner's GO of 2026-12-01): the same Owner guard; the Company is the verified Owner's, never a parameter
  @Get('freshness-refusals')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "R3-F2 B-1c: the freshness refusals Billing recorded for the Owner's chargeback effects, by UTC hour. Incomplete evidence; read only; no action." })
  @ApiQuery({ name: 'after', required: false, description: 'keyset cursor: the previous page\'s page.next.after (the last loss it returned, never one the Owner cannot see)' })
  @ApiQuery({ name: 'skip', required: false, description: 'with after: the previous page\'s page.next.skip (rows it scanned past without returning a loss)' })
  @ApiQuery({ name: 'limit', required: false, description: `1 to ${FRESHNESS_REFUSALS_MAX_LIMIT} losses (default 10)` })
  @ApiResponse({ status: 200, description: B1C_FIELD })
  @ApiResponse({ status: 400, description: 'invalid_reconciliation_request: a malformed cursor, skip or limit' })
  @ApiResponse(R401)
  @ApiResponse(R403)
  @ApiResponse({ status: 429, description: 'rate_limited: at most 20 reads per Owner per minute' })
  @ApiResponse(R503)
  async freshnessRefusals(@RefundOwner() owner: VerifiedRefundOwner, @Query('after') after?: string, @Query('skip') skip?: string, @Query('limit') limit?: string) {
    return this.freshness.report(owner, { after: after?.toLowerCase(), skip, limit });
  }

  @Post('reconciliation-cases/:id/acknowledgement')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'R6H-2: acknowledge a REVIEW-ONLY case (refund_discrepancy, partial_chargeback, second_reversal_cause) with a bounded reason; the evidence stays.',
    description: `Body {reason: ${ACKNOWLEDGEMENT_REASONS.join(' | ')}}. Every other case is resolved only by its own financial evidence (a completed refund, an applied `
      + 'settlement, a resolved surplus, a recognized loss, an applied effect, a definitive authorization outcome): 409 reconciliation_case_not_acknowledgeable.',
  })
  @ApiParam(ID)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiResponse({ status: 200, description: 'The case, resolved (or the identical replay: Idempotent-Replayed: true).' })
  @ApiResponse({ status: 400, description: 'invalid_reconciliation_request | idempotency_key_required' })
  @ApiResponse(R401)
  @ApiResponse(R403)
  @ApiResponse({ status: 404, description: 'not_found' })
  @ApiResponse({ status: 409, description: 'reconciliation_case_not_acknowledgeable | reconciliation_case_in_overlap | reconciliation_case_in_exposure | reconciliation_case_contested | reconciliation_case_refund_unallocated | reconciliation_case_resolved | idempotency_key_conflict' })
  async acknowledge(@RefundOwner() owner: VerifiedRefundOwner, @Param('id') id: string, @Headers('idempotency-key') key: unknown, @Body() body: unknown,
    @Res({ passthrough: true }) res: Response) {
    const r = await this.reconciliation.acknowledge(owner, idempotencyKey(key), id.toLowerCase(), asBody(body), ownerContext(owner));
    res.status(r.status);
    if (r.replayed) res.setHeader('Idempotent-Replayed', 'true');
    return r.body;
  }

  @Get('financial-losses')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "BIL-34: the Owner's Company's FinancialLoss records (over_return, direct_chargeback_write_off, recovery_write_off), each with its append-only adjustments and net amount." })
  @ApiResponse({ status: 200, description: '{ items }' })
  @ApiResponse(R401)
  @ApiResponse(R403)
  async losses(@RefundOwner() owner: VerifiedRefundOwner) {
    return this.reconciliation.losses(owner);
  }

  @Post('recovery-obligations/:id/write-off')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: "R6H-8 (BIL-34): write off an open recovery obligation's OUTSTANDING principal as a loss, with Auth's recovery_write_off receipt (factor-only step-up).",
    description: 'Body {receiptSecret}. The receipt binds the Company, the obligation, its Organization, the outstanding amount and the currency; consumed once. '
      + 'Accounting only, never forgiveness: the obligation stays open and T3 stays until verified recoveries reach the base; a later recovery adjusts the loss.',
  })
  @ApiParam(ID)
  @ApiResponse({ status: 201, description: 'The write-off: {obligationId, lossId, amount, currency, receiptId, writtenOffBy, recordedAt, obligationStatus}.' })
  @ApiResponse({ status: 200, description: 'The same request again (same obligation and receipt): answered, nothing consumed again.' })
  @ApiResponse({ status: 400, description: 'invalid_reconciliation_request' })
  @ApiResponse(R401)
  @ApiResponse(R403)
  @ApiResponse({ status: 404, description: 'not_found' })
  @ApiResponse({ status: 409, description: 'write_off_not_permitted | recovery_authorization_refused' })
  @ApiResponse({ status: 503, description: 'recovery_authorization_unresolved (repeat the same request) | recovery_authorization_unavailable' })
  async writeOff(@RefundOwner() owner: VerifiedRefundOwner, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const r = await this.reconciliation.writeOff(owner, id.toLowerCase(), asBody(body), ownerContext(owner));
    res.status(r.created ? 201 : 200);
    return r.body;
  }

  @Post('recovery-obligations/:id/restriction-suspensions')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: "S0-C14 item 10 (BIL-28 H): suspend T3 for ONE recovery obligation in a refund and chargeback overlap, with Auth's recovery_restriction_suspend receipt (factor-only step-up).",
    description: 'Body {suspensionId, receiptSecret}. The suspension id is chosen before the receipt and bound into it; the receipt also binds the Company, the obligation, '
      + 'its Organization, the loss\'s dispute, the completed refund case of the overlap and reasonCode refund_chargeback_overlap (all from Billing\'s records, never the request). '
      + 'T3 no longer applies to that obligation. It never forgives, writes off or resolves the debt: the outstanding amount, the collection freeze, the overlap case, T1 and '
      + 'T2 are unchanged. One active suspension per obligation; no expiry. The same request again is answered once (200).',
  })
  @ApiParam(ID)
  @ApiResponse({ status: 201, description: 'The suspension: {obligationId, suspensionId, status: suspended, reasonCode, receiptId, recordedBy, recordedAt}.' })
  @ApiResponse({ status: 200, description: 'The same request again (same suspension id and receipt): answered, nothing consumed again.' })
  @ApiResponse({ status: 400, description: 'invalid_recovery_request' })
  @ApiResponse(R401)
  @ApiResponse(R403)
  @ApiResponse({ status: 404, description: 'not_found: unknown, or another Company\'s or Platform\'s obligation (one answer)' })
  @ApiResponse({ status: 409, description: 'recovery_restriction_not_suspendable (not open in an overlap, already suspended, or the id is used) | recovery_authorization_refused' })
  @ApiResponse({ status: 503, description: 'recovery_authorization_unresolved (repeat the same request) | recovery_authorization_unavailable | auth_unavailable' })
  async suspend(@RefundOwner() owner: VerifiedRefundOwner, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const r = await this.suspensions.suspend(owner, id.toLowerCase(), asBody(body), ownerContext(owner));
    res.status(r.created ? 201 : 200);
    return r.body;
  }

  @Post('recovery-obligations/:id/restriction-suspensions/:suspensionId/revocation')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: "S0-C14 item 11 (BIL-28 H): revoke an ACTIVE T3 suspension, with Auth's recovery_restriction_revoke receipt (factor-only step-up).",
    description: 'Body {receiptSecret}. The receipt binds the suspension\'s Company, obligation, Organization, dispute and refund case, the suspension id and reasonCode '
      + 'owner_reinstated_restriction. T3 applies again to NEW assistance requests only, never retroactively. A later fresh suspension is allowed.',
  })
  @ApiParam(ID)
  @ApiParam({ name: 'suspensionId', format: 'uuid' })
  @ApiResponse({ status: 201, description: 'The revocation: {obligationId, suspensionId, status: revoked, reasonCode, receiptId, recordedBy, recordedAt}.' })
  @ApiResponse({ status: 200, description: 'The same request again: answered, nothing consumed again.' })
  @ApiResponse({ status: 400, description: 'invalid_recovery_request' })
  @ApiResponse(R401)
  @ApiResponse(R403)
  @ApiResponse({ status: 404, description: 'not_found: unknown, or another Company\'s or Platform\'s obligation (one answer)' })
  @ApiResponse({ status: 409, description: 'recovery_suspension_not_active | recovery_authorization_refused' })
  @ApiResponse({ status: 503, description: 'recovery_authorization_unresolved (repeat the same request) | recovery_authorization_unavailable | auth_unavailable' })
  async revoke(@RefundOwner() owner: VerifiedRefundOwner, @Param('id') id: string, @Param('suspensionId') suspensionId: string, @Body() body: unknown,
    @Res({ passthrough: true }) res: Response) {
    const r = await this.suspensions.revoke(owner, id.toLowerCase(), suspensionId.toLowerCase(), asBody(body), ownerContext(owner));
    res.status(r.created ? 201 : 200);
    return r.body;
  }
}

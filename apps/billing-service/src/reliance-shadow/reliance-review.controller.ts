import { Controller, Get, Header, Inject, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { DbService } from '@nawara/service-kit';
import type { BillingConfig } from '../config/billing-config.js';
import { BILLING_CONFIG } from '../config/billing-config.token.js';
import { billingError, notFound } from '../domain/errors.js';
import { BILLING_MESSAGES } from '../messages.js';
import { OWNER_AUTHORITY, type OwnerAuthority } from '../platforms/owner-authority.client.js';
import { RefundOwner, RefundOwnerGuard, type VerifiedRefundOwner } from '../refunds/refund-owner.guard.js';
import { RelianceInvalidationService, type ReviewItem } from './reliance-invalidation.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KINDS = ['review', 'money_movement', 'note'];
/** P2-V: bounded. A page is at most MAX_LIMIT items; the default is the maximum. */
export const RELIANCE_REVIEWS_MAX_LIMIT = 50;
const invalid = () => billingError(400, 'invalid_reliance_review_request', BILLING_MESSAGES.invalidRelianceReviewRequest);
const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
const MEANING = 'NON-FINANCIAL REVIEW EVIDENCE ONLY. kind review: a revocation, a withdrawal, a certificate inconsistency, a scope change or UNRESOLVED refund evidence '
  + '(never proof that money moved); money_movement: Payment\'s own verified late refund payout, linked to the EXISTING exposure handling (exposureCaseId, read live; '
  + 'null while none exists), which this read never opens, changes or closes; note: a certificate expiry alone (information). paymentMonitoring is the last state '
  + 'Payment stated for the reliance (awaiting_outcome: no terminal outcome at Payment; the intent stays unresolved). There is no action on an item: nothing is '
  + 'acknowledged, resolved, held, released, corrected, overridden or reallocated.';

const represent = (r: ReviewItem) => ({
  id: r.id, intentId: r.intentId, disputeId: r.disputeId, paymentId: r.paymentId, effect: r.effect, reason: r.reason, kind: r.kind, detail: r.detail,
  platformId: r.platformId, statedAt: iso(r.statedAt), observedAt: iso(r.observedAt), receivedAt: iso(r.receivedAt), openedAt: iso(r.openedAt), source: r.source,
  exposureCaseId: r.exposureCaseId, paymentMonitoring: r.paymentMonitoring,
});

/**
 * Core V2 R3-F2 M4b P2b (register BIL-36; the Owner's P2-V of 2026-12-02): the Company Owner's READ-ONLY, bounded view of their Company's reliance reviews.
 * The Owner of the effect's Company, with their OWN bearer verified live (`RefundOwnerGuard`), and each item's Platform verified live (a write-off has no
 * Platform: the Company's). Mounted only with the shadow (never production). No acknowledgement, resolution, override or financial action exists.
 */
@ApiTags('reliance-reviews')
@ApiBearerAuth()
@Controller('billing/admin')
@UseGuards(RefundOwnerGuard)
export class RelianceReviewController {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(OWNER_AUTHORITY) private readonly owners: OwnerAuthority,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig,
  ) {}

  @Get('reliance-reviews')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "BIL-36 (R3-F2 M4b P2b): the Owner's Company's reliance reviews and notes (keyset by id); read-only, bounded." })
  @ApiQuery({ name: 'kind', required: false, enum: KINDS })
  @ApiQuery({ name: 'after', required: false, description: 'the last id of the previous page' })
  @ApiQuery({ name: 'limit', required: false, description: `1 to ${RELIANCE_REVIEWS_MAX_LIMIT} (default ${RELIANCE_REVIEWS_MAX_LIMIT})` })
  @ApiResponse({ status: 200, description: `{ items, next }: next is the last id when the page is full, else null. ${MEANING}` })
  @ApiResponse({ status: 400, description: 'invalid_reliance_review_request' })
  @ApiResponse({ status: 401, description: 'no bearer, a bearer Auth refuses, or a SERVICE token (never forwarded to Auth)' })
  @ApiResponse({ status: 403, description: 'operation_not_permitted: not an Owner' })
  @ApiResponse({ status: 503, description: 'auth_timeout | auth_unavailable' })
  async list(@RefundOwner() owner: VerifiedRefundOwner, @Query('kind') kind?: string, @Query('after') after?: string, @Query('limit') limit?: string) {
    if (this.config.isProduction) throw notFound();
    const n = limit === undefined ? RELIANCE_REVIEWS_MAX_LIMIT : Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > RELIANCE_REVIEWS_MAX_LIMIT || (after !== undefined && !UUID.test(after)) || (kind !== undefined && !KINDS.includes(kind))) throw invalid();
    const rows = await RelianceInvalidationService.listForCompany(this.db, owner.companyId, kind ?? null, after ?? null, n);
    const visible = [];
    for (const r of rows) {
      if (r.platformId === null || (await this.owners.platformAllowed(owner.bearer, r.platformId, AbortSignal.timeout(this.config.authTimeoutMs)))) visible.push(r);
    }
    // the cursor is the last row READ (visible or not), so a hidden Platform's item never stops paging and never shows
    return { items: visible.map(represent), next: rows.length === n ? rows[rows.length - 1]!.id : null };
  }
}

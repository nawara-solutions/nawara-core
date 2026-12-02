import { catalogProblems, renderMessage } from '@nawara/service-kit';
import { describe, expect, it } from 'vitest';
import { BILLING_MESSAGES } from './messages.js';

/** ADR-0054 D6 / D13 (Core V1 refactor R6.6): Billing's catalog is complete in en / fr / ar and its English is the pre-R6.6 text. */
describe('BILLING_MESSAGES', () => {
  it('is complete: every message has non-empty en, fr and ar text with identical placeholders', () => {
    expect(catalogProblems(BILLING_MESSAGES)).toEqual([]);
  });

  it('renders, with its parameters, exactly the English Billing returned before R6.6', () => {
    const en = (id: keyof typeof BILLING_MESSAGES, params?: Record<string, string | number>) => renderMessage(BILLING_MESSAGES[id], 'en', params).text;
    const before: [string, string][] = [
      [en('notFound'), 'Not found.'],
      [en('operationNotPermitted'), 'You may not perform this operation.'],
      [en('organizationNotPermitted'), "The organization is not within the calling service's scope."],
      [en('limitRange', { max: 100 }), 'limit must be an integer from 1 to 100'],
      [en('cursorInvalid'), 'cursor is not valid'],
      [en('requestMustBeObject'), 'the request must be an object'],
      [en('unknownField', { name: 'lines[0].foo' }), 'unknown field: lines[0].foo'],
      [en('mustBeObject', { field: 'seller' }), 'seller must be an object'],
      [en('mustBeUuid', { field: 'invoiceRequestId' }), 'invoiceRequestId must be a uuid'],
      [en('partyTypeValues', { field: 'payer.type' }), 'payer.type must be user, organization or company'],
      [en('lengthRange', { field: 'name', max: 140 }), 'name must be 1 to 140 characters'],
      [en('patternMatch', { field: 'code', pattern: '^[a-z][a-z0-9_-]{1,62}$' }), 'code must match ^[a-z][a-z0-9_-]{1,62}$'],
      [en('timestampWithOffset', { field: 'dueAt' }), 'dueAt must be an absolute timestamp with an offset'],
      [en('integerRange', { field: 'lines[2].quantity', max: 1000 }), 'lines[2].quantity must be an integer from 1 to 1000'],
      [en('notValid', { field: 'lines[1].sourceId' }), 'lines[1].sourceId is not valid'],
      [en('sourcePair', { field: 'lines[1]' }), 'lines[1] needs both sourceType and sourceId, or neither'],
      [en('sellerIdUuidWhenOrganization'), 'seller.id must be a uuid when seller.type is organization'],
      [en('entitlementKindValues'), 'entitlementKind must be none, organization_license or user_subscription'],
      [en('payerSellerDiffer'), 'payer and seller must differ'],
      [en('organizationIdEqualsSeller'), 'organizationId must equal seller.id when the seller is an organization'],
      [en('linesCount', { max: 100 }), 'lines must have 1 to 100 entries'],
      [en('localeTag'), 'locale must be a language tag such as fr or ar-TN'],
      [en('invoiceStatusValues'), 'status must be draft, open, paid or void'],
      [en('clientReferencePattern'), 'clientReference must be 1 to 128 characters of [A-Za-z0-9._:-]'],
      [en('currencyIso'), 'currency must be a three-letter ISO 4217 code'],
      [en('unitAmountPositive'), 'unitAmount must be a positive integer number of minor units'],
      [en('unitAmountMax', { max: '9007199254740991' }), 'unitAmount must be at most 9007199254740991'],
      [en('intervalValues'), 'interval must be one_time or recurring'],
      [en('intervalUnitValues'), 'intervalUnit must be day, week, month or year for a recurring price'],
      [en('intervalCountPositive'), 'intervalCount must be a positive integer for a recurring price'],
      [en('oneTimeNoInterval'), 'a one_time price cannot carry intervalUnit or intervalCount'],
      [en('productConflict'), 'This seller and code were used with different content.'],
      [en('priceConflict'), 'This productId and clientReference were used with different content.'],
      [en('currencyNotSupported'), 'The currency is not supported.'],
      [en('currencyNotEnabledForPlatform'), 'The currency is not enabled for this platform.'],
      [en('currencyDoesNotExist'), 'The currency does not exist.'],
      [en('priceNotAvailable'), 'A price is not available.'],
      [en('linesShareCurrency'), 'All lines of an invoice must share one currency.'],
      [en('oneRecurringLine'), 'An invoice may contain at most one recurring line.'],
      [en('invoiceRequestConflict'), 'The invoice request conflicts with another request.'],
      [en('invoiceRequestIdReused'), 'This invoiceRequestId was used with different content.'],
      [en('invoiceCannotBeIssued', { status: 'paid' }), 'An invoice that is paid cannot be issued.'],
      [en('invoiceCannotBeDiscarded', { status: 'void' }), 'An invoice that is void cannot be discarded.'],
      [en('onlyOpenInvoicePayable'), 'Only an open invoice can be paid.'],
      [en('onlyUserPayer'), 'Only a user payer can pay an invoice for now.'],
      [en('requestAlreadySent'), 'This request has already been sent; it cannot be cancelled locally.'],
      [en('requestNotCancellableYet'), 'This request cannot be cancelled yet.'],
      [en('paymentRefusedCancellation'), 'Payment refused the cancellation: a payment attempt or cash submission is in progress.'],
      [en('paymentCouldNotConfirm'), 'Payment could not confirm the cancellation. Retry the same request.'],
      [en('subscriptionRequestConflict'), 'The subscription request conflicts with another request.'],
      [en('subscriptionDifferentProduct'), 'This organization already has a subscription to a different product or price.'],
      [en('periodEndAfterStart'), 'currentPeriodEnd must be after currentPeriodStart.'],
      [en('pendingMustBeActivated'), 'A pending subscription must be activated before it can be renewed.'],
      [en('noGraceWindow'), 'This subscription has no grace window to enter.'],
      [en('subscriptionCannotBeActivated', { status: 'active' }), 'A subscription that is active cannot be activated.'],
      [en('subscriptionCannotEnterGrace', { status: 'grace' }), 'A subscription that is grace cannot enter grace.'],
      [en('subscriptionCannotExpire', { status: 'pending' }), 'A subscription that is pending cannot expire.'],
      [en('subscriptionCannotChangeCancellation', { status: 'expired' }), 'A subscription that is expired cannot change its cancellation.'],
      [en('subscriptionCannotBeTerminated', { status: 'pending' }), 'A subscription that is pending cannot be terminated.'],
      [en('subscriptionTargetValues'), 'subscriptionTarget must be none, organization or personal'],
      [en('platformIdUuid'), 'platformId must be a uuid'],
      [en('subscriptionProductNeedsPlatform'), 'a subscription product (organization or personal) requires platformId'],
      [en('platformNotPermitted'), 'This Platform is not permitted for the caller.'],
      [en('subscriptionPriceNotRecurring'), 'A subscription product has recurring prices only.'],
      [en('invoiceRoutingInvalid', { reason: 'organization_payer' }), 'The invoice cannot be routed (organization_payer).'],
      [en('platformNotConfigured'), 'The Platform has no billing configuration.'], // Core V2 S3d
      [en('billingPlatformExists'), 'This Platform already has a different billing configuration.'],
      [en('authorityUnverified'), 'The caller could not be verified. Nothing was changed.'],
      [en('feeAboveCap'), "The fee is above the Platform's cap."], // Core V2 S3f
      [en('feeProposalNotPending'), 'The fee proposal is no longer pending.'],
      [en('feeProposalPendingExists'), 'A fee proposal for this Organization and product is already pending.'],
      [en('productNotAvailable'), 'The product is not available.'],
      [en('idempotencyKeyRequired'), 'An Idempotency-Key header of 8 to 128 characters of [A-Za-z0-9._:-] is required.'],
      [en('idempotencyKeyConflict'), 'This Idempotency-Key was already used for a different request.'],
      [en('memberNotEligible'), 'Only an active member may check out.'], // Core V2 S3f checkout
      [en('checkoutUncertain'), 'A checkout for this product is still in progress.'],
      [en('feeAmountRange'), 'amount must be an integer number of minor units from 0 to 9007199254740991'],
      [en('assistanceMemberNotEligible'), 'Only an active member of the Organization may request assistance.'], // Core V2 S5a
      [en('assistanceConsentRequired'), 'consent must be true'],
      [en('mustBeTimestamp', { field: 'cashCollectedAt' }), 'cashCollectedAt must be an ISO 8601 date-time with a time zone'],
      [en('assistanceRequestOpen'), 'An assistance request for this product is already open with this Organization.'],
      [en('assistanceRequestNotPending'), 'The assistance request is no longer pending.'],
      [en('cashCollectionAlreadyReported'), 'Cash collection was already reported for this request.'],
      [en('cashCollectionTimeInvalid'), 'cashCollectedAt must be no earlier than the consent and no later than now.'],
      [en('feeNotUsable'), "The Organization's approved fee is above the Platform's current cap."],
      [en('assistanceRequestNotSettleable'), 'This assistance request cannot be settled electronically now.'], // Core V2 S5b
      [en('settlementChannelOpen'), 'A settlement of this assistance request is already in progress.'],
      [en('cashReturnNotOpen'), 'The cash-return obligation is not open.'],
      [en('cashReturnTimeInvalid'), 'returnedAt must be no earlier than the cash collection and no later than now.'],
      [en('valueOneOf', { field: 'reasonCode', values: 'a, b' }), 'reasonCode must be one of: a, b'], // Core V2 S5c
      [en('cashReturnNotReported'), 'The Organization has not reported the cash return yet.'],
      [en('cashReturnAlreadyConfirmed'), 'The cash return is already confirmed.'],
      [en('assistanceDisputeOpen'), 'A dispute of this assistance request is open.'],
      [en('assistanceDisputeNotOpen'), 'The dispute is not open.'],
      [en('disputeNotPermitted'), 'This dispute concerns no recorded evidence of the assistance request.'],
      [en('disputeResponseExists'), 'The dispute has already been answered.'],
      [en('correctionNotPermitted'), 'This time cannot be corrected: it has not been reported, or the value is unchanged.'],
      [en('correctionTimeInvalid'), 'The corrected time breaks the recorded time order.'],
      [en('resolutionNotPermitted'), 'This dispute has no permitted nonfinancial resolution with this correction.'],
      [en('stepUpRequired'), 'A fresh step-up for this operation is required.'],
      [en('assistanceRestricted'), 'This Organization cannot accept new assistance requests while a financial restriction applies.'], // Core V2 S5d
      [en('refundNotEligible'), 'This payment is not eligible for a refund case.'], // Core V2 S6a
      [en('refundCaseExists'), 'This payment already has an open or completed refund case.'],
      [en('refundDisputeOpen'), 'A dispute on this payment is open: no refund case can be opened.'],
      [en('invalidFraudHoldRequest'), 'The fraud hold request is invalid.'], // Core V2 S6e-H
      [en('fraudHoldActive'), 'Another fraud hold still restricts this entitlement.'], // Core V2 S6e-H
      [en('fraudHoldNotActive'), 'This fraud hold has already ended.'], // Core V2 S6e-H
      [en('fraudHoldConflict'), 'This hold identifier or evidence already belongs to another fraud hold.'], // Core V2 S6e-H
      [en('fraudEvidenceInvalid'), 'The evidence is not a fraud_evidence grant to Billing for exactly this hold, Company and beneficiary.'], // Core V2 S6e-H
      [en('fraudEvidenceUnavailable'), 'The evidence could not be verified; nothing was changed.'], // Core V2 S6e-H
      [en('fraudHoldAuthorizationRefused'), 'The authorization of this fraud hold operation was refused or has expired.'], // Core V2 S6e-H
      [en('fraudHoldAuthorizationUnresolved'), 'The authorization could not be confirmed; repeat the same request.'], // Core V2 S6e-H
      [en('fraudHoldUnavailable'), 'Fraud holds are not available; nothing was changed.'], // Core V2 S6e-H
      [en('invalidRecoveryRequest'), 'The recovery request is invalid.'], // Core V2 S6f
      [en('recoveryObligationClosed'), 'This recovery obligation is already recovered.'], // Core V2 S6f
      [en('surplusNotOwed'), 'This surplus is already resolved or being refunded.'], // Core V2 S6f
      [en('surplusNotEvidenced'), 'The Owner has not recorded an external repayment of this surplus.'], // Core V2 S6f
      [en('surplusEvidenceInvalid'), 'The evidence is not a surplus_evidence grant to Billing for exactly this surplus.'], // Core V2 S6f
      [en('surplusEvidenceUnavailable'), 'The surplus evidence could not be verified; nothing was changed.'], // Core V2 S6f
      [en('recoveryAuthorizationRefused'), 'The authorization of this external repayment record was refused or has expired.'], // Core V2 S6f
      [en('recoveryAuthorizationUnresolved'), 'The authorization could not be confirmed; repeat the same request.'], // Core V2 S6f
      [en('invalidReconciliationRequest'), 'The reconciliation request is invalid.'], // Core V2 S6h-B
      [en('invalidStalledWorkRequest'), 'The stalled-work review request is invalid.'], // Core V2 G3
      [en('invalidRelianceReviewRequest'), 'The reliance review request is invalid.'], // Core V2 R3-F2 M4b P2b (BIL-36)
      [en('reconciliationCaseNotAcknowledgeable'), 'This reconciliation case is resolved only by its financial evidence, never by an acknowledgement.'], // Core V2 S6h-B
      [en('reconciliationCaseResolved'), 'This reconciliation case is already resolved.'], // Core V2 S6h-B
      [en('recoveryCollectionFrozen'), 'This recovery obligation is in a refund and chargeback overlap: no new settlement can start. The debt stays open; a settlement already started continues.'], // Core V2 S0-C14
      [en('recoveryRestrictionNotSuspendable'), 'This recovery obligation cannot be suspended: it is not open in a refund and chargeback overlap, it already has an active suspension, or this suspension id is used.'], // Core V2 S0-C14
      [en('recoverySuspensionNotActive'), 'This suspension is not active for this recovery obligation: it does not exist or was already revoked.'], // Core V2 S0-C14
      [en('reconciliationCaseInOverlap'), 'A refund and chargeback overlap exists on this movement: it cannot be acknowledged as having no financial effect.'], // Core V2 S0-C14
      [en('reconciliationCaseInExposure'), 'Refund evidence beside a chargeback on this movement is unresolved: this reason cannot be stated. A reviewed provider statement can still be recorded.'], // Core V2 S0-C15A item 6
      [en('reconciliationCaseContested'), 'Contested provider evidence on this movement is unresolved: this reason cannot be stated. A reviewed provider statement can still be recorded.'], // Core V2 S0-C15B (B-D4)
      [en('writeOffNotPermitted'), 'This recovery obligation cannot be written off: it is recovered, already written off, or its outstanding amount changed since the authorization.'], // Core V2 S6h-B
      [en('recoveryAuthorizationUnavailable'), 'The external repayment record is not available; nothing was changed.'], // Core V2 S6f
      [en('invalidLateSettlementRequest'), 'The late settlement request is invalid.'], // Core V2 S6g
      [en('lateSettlementRefused', { reason: 'refund_exists' }), 'This late settlement cannot be applied (refund_exists).'], // Core V2 S6g
      [en('lateSettlementAlreadyAttested'), 'A statement about this late settlement was already recorded.'], // Core V2 S6g
      [en('lateSettlementEvidenceInvalid'), 'The evidence is not a settlement_evidence grant to Billing for exactly this late settlement.'], // Core V2 S6g
      [en('lateSettlementEvidenceUnavailable'), 'The evidence could not be verified; nothing was changed.'], // Core V2 S6g
      [en('lateSettlementAuthorizationRefused'), 'The authorization of this late settlement application was refused or has expired.'], // Core V2 S6g
      [en('lateSettlementAuthorizationUnresolved'), 'The authorization could not be confirmed; repeat the same request.'], // Core V2 S6g
      [en('lateSettlementAuthorizationUnavailable'), 'The late settlement application is not available; nothing was changed.'], // Core V2 S6g
      [en('lateSettlementCaptureUnavailable'), "The payment's capture evidence could not be verified; nothing was changed."],
      [en('lateSettlementDisputeUnavailable'), "The payment's dispute exposure could not be verified; nothing was changed."], // Core V2 S0-C9 (CB-3)
      [en('refundDisputeUnavailable'), 'The dispute status of this payment could not be verified; nothing was changed.'], // Core V2 S6e-D
      [en('refundCaseNotOpen'), 'The refund case is not open.'],
      [en('refundCaseCompleted'), 'The refund case is completed: it accepts no new refund attempt.'], // Core V2 S6b
      [en('refundAuthorizationInProgress'), 'A refund authorization for this case is still unresolved or in effect.'],
      [en('refundAuthorizationInvalid'), 'The refund authorization receipt is not valid for this refund case.'],
      [en('refundAuthorizationExpired'), 'The refund authorization receipt expired before it was used: authorize the refund again.'],
      [en('refundAuthorizationUnresolved'), 'The refund authorization is not confirmed yet; retry with the same Idempotency-Key and receipt.'],
      [en('refundAuthorizationConflict'), 'This refund authorization is already bound to another receipt.'],
      [en('refundRejectedByPayment', { reason: 'refund_dispute_open' }), 'The payment service refused this refund attempt (refund_dispute_open).'],
      [en('refundPaymentUnavailable'), 'The payment service did not confirm the refund attempt; its outcome will be confirmed from Payment, or retry with the same Idempotency-Key and receipt.'],
      [en('refundProcessingStarted'), 'Refund processing has begun for this case: it can no longer be cancelled.'],
      [en('refundCaseRefundEvidence'), 'Verified refund money is recorded on a refund attempt of this case: it cannot be cancelled. The reconciliation case stays visible.'], // Core V2 DO-73
      [en('reconciliationCaseRefundUnallocated'), 'Verified refund money that Payment could not allocate is recorded on this movement: this reason cannot be stated. A reviewed provider statement can still be recorded.'], // Core V2 DO-73
    ];
    expect(before).toHaveLength(Object.keys(BILLING_MESSAGES).length); // every entry is pinned
    for (const [rendered, expected] of before) expect(rendered).toBe(expected);
  });

  it('translates every message for real and never leaks a catalog key or sentinel', () => {
    for (const [id, texts] of Object.entries(BILLING_MESSAGES)) {
      expect(texts.fr, id).not.toBe(texts.en);
      expect(texts.ar, id).toMatch(/[؀-ۿ]/);
      for (const text of [texts.en, texts.fr, texts.ar]) expect(text, id).not.toMatch(/undefined|BILLING_MESSAGES/);
    }
  });

  it('holds no D10 message: the snapshot-validation and anchored-period messages stay English outside the catalog', () => {
    const all = Object.values(BILLING_MESSAGES).flatMap((t) => [t.en, t.fr, t.ar]).join('\n');
    expect(all).not.toMatch(/is longer than|not an allowed key|nested too deeply|billing anchor/);
  });
});

/**
 * Core V2 R3-F2 M4b: the ONE statement of a reliance's workflow scope and of its refund evidence, shared by P0's recording (PAY-17, which adds its own
 * `FOR UPDATE`) and P2a's evaluator (plain reads, no row lock). Text extracted unchanged from P0's `recordLocked` (design Revision 17 §4).
 *
 * Scope parameters: $1 paymentId, $2 the dispute's captureBasis, $3 the dispute's captureFactId, $4 the producer's named attempts (uuid[]).
 * The movement rule Billing attests with (Billing's 0050): a late capture's own attempts, or, for the settling capture, the ordinary attempts and
 * those of that capture; a capture-specific attempt the producer NAMES joins the scope (Billing's `unrouted_capture`).
 */
export const RELIANCE_SCOPE_WHERE = `"paymentId" = $1 AND CASE WHEN $2 = 'late_capture' THEN "captureSpecific" AND "captureFactId" = $3
                                        ELSE NOT "captureSpecific" OR "captureFactId" = $3 OR id = ANY ($4::uuid[]) END`;

/** Refund evidence on the scope's attempts ($1 uuid[]): a refund fact, an allocation, or a completed or associated authorization. */
export const RELIANCE_SCOPE_EVIDENCE_SQL =
  `SELECT EXISTS (SELECT 1 FROM provider_transaction_fact f WHERE f.kind = 'refund' AND f."refundAttemptId" = ANY ($1::uuid[]))
           OR EXISTS (SELECT 1 FROM refund_allocation l WHERE l."refundAttemptId" = ANY ($1::uuid[]))
           OR EXISTS (SELECT 1 FROM refund_authorization z WHERE z."refundAttemptId" = ANY ($1::uuid[]) AND (z."completedAt" IS NOT NULL
                OR EXISTS (SELECT 1 FROM provider_fact_association s WHERE s."refundAuthorizationId" = z.id AND s.status IN ('authorization_pending', 'associated')))) AS found`;

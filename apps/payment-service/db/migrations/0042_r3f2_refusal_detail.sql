-- 0042 — payment-service: an additive, nullable detail of the `refund_in_progress` refusal (Core V2 R3-F2, Payment-only contract; the Owner's GO of
-- 2026-11-28, design Revision 3). DEVELOPMENT AND SIMULATION ONLY. CONTRACT ONLY: the machine code `refund_in_progress`, its HTTP status and every
-- other refusal are unchanged; no refund, replacement, finality, allocation, chargeback-effect or hold rule changes; nothing is backfilled.
--
--   * "refusalDetail" says WHICH earlier attempt shape refused the new one, derived by Payment from the blocking attempt at the refusal:
--       `prior_may_still_pay`  the blocker is a FAILED attempt without certified finality in force (D-R1B: it may still pay);
--       `prior_in_flight`      the blocker is an attempt still in flight (authorized, dispatching, submitted, unknown, authorization pending).
--     It is information for the producer (Billing) and the Owner; no decision of Payment or Billing reads it.
--   * Only with `refund_in_progress` (the CHECK). Every row refused before this migration keeps NULL: an unknown detail, never inferred.
--   * The table stays append-only (0017): a detail is written with its refusal, once, and never changes.
--   * PAY-08's finality visibility for failed attempts (`finality`, `finalityBasis`) is computed at read time and persists nothing: no schema here.

ALTER TABLE refund_attempt_refusal ADD COLUMN "refusalDetail" text;
ALTER TABLE refund_attempt_refusal ADD CONSTRAINT refund_attempt_refusal_detail
  CHECK ("refusalDetail" IS NULL OR ("refusalDetail" IN ('prior_may_still_pay', 'prior_in_flight') AND code = 'refund_in_progress'));

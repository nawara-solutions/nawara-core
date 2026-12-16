-- 0063 — billing-service: the verified origin of Payment's `payment.reliance.invalidated` (EVT-11) can be recorded (Core V2 R3-F2 M4b P2b
-- corrective; the Owner's GO of 2026-12-07 for an isolated, forward-only fix). DEVELOPMENT AND SIMULATION ONLY. Constraint only: no table, row,
-- column, trigger, function, index or grant is created, edited or removed, and nothing financial changes.
--
-- Defect (found by DO-68 S3, 2026-12-07): 0062 made Billing bind and consume EVT-11 through the same strict trusted-envelope path as every other
-- Payment event (`trustedEnvelope` records the verified original in `payment_event_origin` before any handler runs), but the name CHECK of
-- `payment_event_origin` (0018, widened by 0035, 0037 and 0042) was never widened for it. Under strict broker enforcement the first verified
-- delivery failed to record its origin (a CHECK violation, retried as transient) and its verified replay then found no recorded origin and was
-- dead-lettered (`untrusted_origin_unavailable`): no EVT-11 ever reached the reliance-invalidation handler.
--
-- The fix widens the CHECK by exactly that one name, as 0042 did for `payment.late_success.recorded`. Strict origin validation is unchanged: the
-- origin is still recorded only from a verified delivery, append-only, and a replay is still accepted only against its stored original.

ALTER TABLE payment_event_origin DROP CONSTRAINT payment_event_origin_name;
ALTER TABLE payment_event_origin ADD CONSTRAINT payment_event_origin_name CHECK ("eventName" IN ('payment.succeeded', 'payment.failed', 'payment.cancelled',
  'payment.expired', 'refund.case_completed', 'payment.dispute.lost', 'payment.late_success.recorded', 'payment.reliance.invalidated'));

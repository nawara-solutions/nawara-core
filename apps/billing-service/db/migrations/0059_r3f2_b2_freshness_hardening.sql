-- 0059 — billing-service: freshness enforced again at the money-effect check, after its locks (Core V2 R3-F2 B-2; the Owner's GO and D2 of 2026-12-01;
-- design Revision 12 §8). DEVELOPMENT AND SIMULATION ONLY. Forward only: it REPLACES four functions created by 0055; 0055 itself is not edited, and no
-- table, column, row, trigger or other rule changes. Option A stays in force: no new effect, hold, release, amount, eligibility or retry rule.
--
--   * One payment lock per effect transaction: a transaction-scoped advisory lock keyed on the loss's payment, taken by the attestation guard (the first
--     effect statement of both effect transactions) and again, re-entrantly, by the effect guard. Nothing else takes it: marker writers and the relay mirror
--     keep only their relay row locks. Order inside an effect transaction: the Organization lock (recovery obligation only, taken by the worker before
--     the attestation, and again by recovery_obligation_05) -> the payment lock -> the movement's relays FOR SHARE (the 08 guards). (0049's capture-loss
--     lock is taken by the capture ledger in its OWN, earlier transaction; the 07 guards only read it.) A second effect writer of the same payment
--     therefore waits BEFORE its checks and before any unique-index wait on that payment.
--   * The 120 s rule is enforced TWICE: as before at the attestation (against the transaction's start), and again inside the 08 effect guard, after
--     every lock above, against clock_timestamp() (the wall clock, which advances even within a statement; now() and transaction_timestamp() stay at the transaction's start).
--     A read start that is missing, older than 120 s, or later than the database clock at that point is refused with SQLSTATE 23514 and constraint
--     `loss_effect_attestation_stale`, the refusal Billing's workers already isolate (B-1b) and record (B-1c). No timestamp is fresh by default.
--   * What it does NOT establish: nothing after the effect guard is re-checked (the effect row's own insert, audit and outbox writes, COMMIT); a
--     unique-index wait across DIFFERENT payments is not serialized; Billing's writer is trusted to report its read (the database cannot authenticate
--     Payment's answer); and Payment or the provider may change after the read. It is a freshness condition at the database validation point, not a
--     guaranteed maximum age at commit and not a proof that Payment's state is unchanged.

CREATE FUNCTION billing_loss_effect_payment_lock(p_payment uuid) RETURNS void LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('billing.loss_effect_payment:' || p_payment::text, 0));
$$;

-- 0055's attestation guard, unchanged except that it takes the payment lock right after reading the loss, BEFORE its checks
CREATE OR REPLACE FUNCTION billing_loss_effect_attestation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE l payment_dispute_loss%ROWTYPE;
BEGIN
  IF NEW."paymentId" IS NOT NULL OR NEW."captureFactId" IS NOT NULL OR NEW."captureBasis" IS NOT NULL OR NEW."clearRelays" IS NOT NULL OR NEW.xact IS NOT NULL THEN
    RAISE EXCEPTION 'attestation: the movement, its failed relays and the transaction are derived, never supplied' USING ERRCODE = '23514', CONSTRAINT = 'loss_effect_attestation_supplied';
  END IF;
  SELECT * INTO l FROM payment_dispute_loss WHERE "disputeId" = NEW."disputeId";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'attestation: no verified loss %', NEW."disputeId" USING ERRCODE = '23514', CONSTRAINT = 'loss_effect_attestation_loss';
  END IF;
  PERFORM billing_loss_effect_payment_lock(l."paymentId"); -- Core V2 R3-F2 B-2
  NEW."paymentId" := l."paymentId";
  NEW."captureFactId" := l."captureFactId";
  NEW."captureBasis" := l."captureBasis";
  NEW.xact := pg_current_xact_id();
  NEW."clearRelays" := billing_loss_movement_failed_relays(NEW."disputeId");
  IF NEW."clearedByRead" IS NULL OR NOT (NEW."clearedByRead" @> NEW."clearRelays") THEN
    RAISE EXCEPTION 'attestation: a failed relay of the movement was not stated clear by the read' USING ERRCODE = '23514', CONSTRAINT = 'loss_effect_attestation_relays';
  END IF;
  IF NEW."paymentReadStartedAt" < l."recordedAt" OR NEW."paymentReadStartedAt" < transaction_timestamp() - interval '120 seconds'
     OR NEW."paymentReadStartedAt" > clock_timestamp() THEN
    RAISE EXCEPTION 'attestation: the read did not start after the loss and recently' USING ERRCODE = '23514', CONSTRAINT = 'loss_effect_attestation_stale';
  END IF;
  NEW."recordedAt" := now();
  RETURN NEW;
END $$;

-- 0055's refusal, with the payment lock first and, LAST (after every lock), the freshness of this transaction's attestation against the statement clock
CREATE OR REPLACE FUNCTION billing_loss_effect_refusal(p_dispute uuid, p_effect text) RETURNS text LANGUAGE plpgsql VOLATILE AS $$
DECLARE fresh boolean;
BEGIN
  PERFORM billing_loss_effect_payment_lock(l."paymentId") FROM payment_dispute_loss l WHERE l."disputeId" = p_dispute; -- Core V2 R3-F2 B-2 (re-entrant)
  PERFORM 1 FROM refund_authorization_relay x WHERE x.id IN (SELECT billing_loss_movement_relays(p_dispute)) ORDER BY x.id FOR SHARE;
  IF billing_loss_movement_marked(p_dispute) THEN
    RETURN 'refund_evidence_after_failure';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM loss_effect_attestation a WHERE a."disputeId" = p_dispute AND a.effect = p_effect AND a.xact = pg_current_xact_id()
                    AND a."clearRelays" = billing_loss_movement_failed_relays(p_dispute)) THEN
    RETURN 'effect_not_attested';
  END IF;
  -- Core V2 R3-F2 B-2 (D2): the read is still at most 120 s old NOW, after the payment and relay locks (a missing value is never fresh)
  SELECT bool_and(a."paymentReadStartedAt" >= clock_timestamp() - interval '120 seconds' AND a."paymentReadStartedAt" <= clock_timestamp()) INTO fresh
    FROM loss_effect_attestation a WHERE a."disputeId" = p_dispute AND a.effect = p_effect AND a.xact = pg_current_xact_id();
  IF fresh IS NOT TRUE THEN
    RETURN 'attestation_stale';
  END IF;
  RETURN NULL;
END $$;

-- 0055's two effect guards, unchanged except that a stale read is refused under the freshness constraint name (B-1b, B-1c), never as a live refund
CREATE OR REPLACE FUNCTION billing_recovery_obligation_refund_live_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE why text;
BEGIN
  why := billing_loss_effect_refusal(NEW."disputeId", 'recovery_obligation');
  IF why = 'attestation_stale' THEN
    RAISE EXCEPTION 'recovery obligation: the read is no longer fresh for loss % (Core V2 R3-F2 B-2)', NEW."disputeId"
      USING ERRCODE = '23514', CONSTRAINT = 'loss_effect_attestation_stale';
  END IF;
  IF why IS NOT NULL THEN
    RAISE EXCEPTION 'recovery obligation: % for loss % (Core V2 R3)', why, NEW."disputeId" USING ERRCODE = '23514', CONSTRAINT = 'recovery_obligation_refund_live';
  END IF;
  IF billing_loss_refund_live(NEW."disputeId") OR billing_loss_overlap(NEW."disputeId") THEN
    RAISE EXCEPTION 'recovery obligation: a refund of the captured movement of loss % is live or completed (S0-C14 items 5, 6)', NEW."disputeId"
      USING ERRCODE = '23514', CONSTRAINT = 'recovery_obligation_refund_live';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION billing_financial_loss_refund_live_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE why text;
BEGIN
  IF NEW.kind = 'direct_chargeback_write_off' THEN
    why := billing_loss_effect_refusal(NEW."disputeId", 'direct_chargeback_write_off');
    IF why = 'attestation_stale' THEN
      RAISE EXCEPTION 'financial loss: the read is no longer fresh for loss % (Core V2 R3-F2 B-2)', NEW."disputeId"
        USING ERRCODE = '23514', CONSTRAINT = 'loss_effect_attestation_stale';
    END IF;
    IF why IS NOT NULL THEN
      RAISE EXCEPTION 'financial loss: % for loss % (Core V2 R3)', why, NEW."disputeId" USING ERRCODE = '23514', CONSTRAINT = 'financial_loss_refund_live';
    END IF;
    IF billing_loss_refund_live(NEW."disputeId") OR billing_loss_overlap(NEW."disputeId") THEN
      RAISE EXCEPTION 'financial loss: a refund of the captured movement of loss % is live or completed (S0-C14 items 5, 6)', NEW."disputeId"
        USING ERRCODE = '23514', CONSTRAINT = 'financial_loss_refund_live';
    END IF;
  END IF;
  RETURN NEW;
END $$;

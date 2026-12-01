-- 0058 — billing-service: durable, OBSERVATION-ONLY history of freshness refusals (Core V2 R3-F2 B-1c; the Owner's GO of 2026-12-01; design Revision 11).
-- DEVELOPMENT AND SIMULATION ONLY. Expand only: one append-only table and its guard. No existing table, row, guard, function or rule changes (0055 included).
--
--   * One row per loss, effect and UTC hour: Billing RECORDED, in that hour, at least one worker report that 0055 refused the effect's attestation as not
--     fresh (`loss_effect_attestation_stale`). The worker records it AFTER the refused transaction has rolled back, in its own transaction, so the hour is
--     the RECORDING hour. The caller supplies the loss and the effect only; both times are the database's clock.
--   * It is INCOMPLETE evidence: never a refusal count, a minimum number of refusal hours, a duration, a cause or a fact about Payment. A missing hour
--     proves nothing. The database cannot authenticate the report (the writer is trusted, as for 0055); it checks only that the loss exists and that its
--     recorded purchase effect is of this kind. It does not require the effect to be unapplied: another worker may apply it first, and the row stays true.
--   * Nothing reads it to decide anything: no guard, worker selection, eligibility, retry, hold, case or amount. Rows are never changed or deleted.

CREATE TABLE loss_effect_freshness_refusal (
  "disputeId"        uuid NOT NULL REFERENCES payment_dispute_loss ("disputeId"),
  effect             text NOT NULL,
  hour               timestamptz NOT NULL,   -- derived, never supplied: the UTC hour of "firstObservedAt"
  "firstObservedAt"  timestamptz NOT NULL,   -- derived, never supplied: the database's clock when this hour's first report was recorded
  CONSTRAINT loss_effect_freshness_refusal_once PRIMARY KEY ("disputeId", effect, hour),
  CONSTRAINT loss_effect_freshness_refusal_effect CHECK (effect IN ('direct_chargeback_write_off', 'recovery_obligation')),
  CONSTRAINT loss_effect_freshness_refusal_hour CHECK ("firstObservedAt" >= hour AND "firstObservedAt" < hour + interval '1 hour')
);

-- It runs before ON CONFLICT's arbiter, so a repeated report of the same hour is a no-op, not an error.
CREATE FUNCTION billing_loss_effect_freshness_refusal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.hour IS NOT NULL OR NEW."firstObservedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'freshness refusal: the times are the database''s, never supplied' USING ERRCODE = '23514', CONSTRAINT = 'loss_effect_freshness_refusal_supplied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM dispute_loss_effect e WHERE e."disputeId" = NEW."disputeId"
                    AND ((NEW.effect = 'direct_chargeback_write_off' AND e.outcome = 'reversed_purchase')
                      OR (NEW.effect = 'recovery_obligation' AND e.reason = 'assisted_purchase_preserved'))) THEN
    RAISE EXCEPTION 'freshness refusal: loss % has no recorded purchase effect for %', NEW."disputeId", NEW.effect
      USING ERRCODE = '23514', CONSTRAINT = 'loss_effect_freshness_refusal_loss';
  END IF;
  NEW."firstObservedAt" := clock_timestamp();
  NEW.hour := date_trunc('hour', NEW."firstObservedAt", 'UTC');
  RETURN NEW;
END $$;
CREATE TRIGGER loss_effect_freshness_refusal_05_guard BEFORE INSERT ON loss_effect_freshness_refusal
  FOR EACH ROW EXECUTE FUNCTION billing_loss_effect_freshness_refusal_guard();
CREATE TRIGGER loss_effect_freshness_refusal_10_append_only BEFORE UPDATE OR DELETE ON loss_effect_freshness_refusal
  FOR EACH ROW EXECUTE FUNCTION billing_append_only();
CREATE TRIGGER loss_effect_freshness_refusal_11_no_truncate BEFORE TRUNCATE ON loss_effect_freshness_refusal
  FOR EACH STATEMENT EXECUTE FUNCTION billing_append_only();

-- privileges: the runtime role reads and inserts, nothing else (0050's precedent)
DO $$
DECLARE r record;
BEGIN
  REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON loss_effect_freshness_refusal FROM PUBLIC;
  FOR r IN
    SELECT DISTINCT a.grantee::regrole::text AS role, a.privilege_type AS priv
      FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.oid = 'loss_effect_freshness_refusal'::regclass AND a.grantee <> c.relowner AND a.grantee <> 0
       AND a.privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
  LOOP
    EXECUTE format('REVOKE %s ON loss_effect_freshness_refusal FROM %s', r.priv, r.role);
  END LOOP;
END $$;

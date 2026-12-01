-- 0043 — payment-service: DORMANT reliance records (Core V2 R3-F2 M4b P0; the Owner's GO of 2026-12-01, D7 for development and simulation only; design
-- Revision 15, register PAY-17 to PAY-20). DEVELOPMENT AND SIMULATION ONLY. Expand only: three new tables, their guards, nothing else. No existing
-- table, function, trigger, index or rule is edited and nothing is backfilled. NOTHING READS THESE ROWS TO DECIDE: refunds, replacement, dispatch,
-- finality, allocation, disputes and reconciliation never join them. No caller exists yet; no event, no worker, no invalidation (P2 is NO-GO).
--
--   * `payment_reliance`: one per (producer, intent id): the producer stated that a financial effect of a lost dispute relies on the failed refund
--     attempts it names. Its payment, dispute, effect, capture reference and attempt ids; never an amount, a currency or a Company. Immutable.
--   * `payment_reliance_attempt`: what Payment itself stated about each named attempt at `evaluatedAt` (PAY-08's own values), so a replay answers the
--     stored statement. The certificate's identity, version, expiry and status; never its fingerprint or content. Immutable.
--   * `payment_reliance_outcome`: the first and only terminal outcome (`used` | `abandoned`), stamped here. A reliance without one is `recorded`: the
--     only transitions are recorded -> used and recorded -> abandoned. Nothing expires, resolves or deletes a reliance by time. At most one `used`
--     per dispute and effect; several reliances of one effect may coexist (a successor can be recorded before its predecessor's outcome is delivered).
--   * `validUntil` says until when the statement was meant to be usable: `evaluatedAt` + 120 s (D5a, a simulation default), or the earliest expiry of a
--     certificate a `certified_final` statement rests on, if sooner. A replay never moves it. It gates nothing in P0.
--
-- RETENTION (bounded by design, not implemented): the rows are kept for at least the monitoring horizon (D5d) plus the audit retention period; nothing
-- here deletes them and the guards refuse it. A later purge needs its own Owner decision and its own migration.
--
-- WHAT THE DATABASE CANNOT AUTHENTICATE: that the application evaluated the scope correctly. These constraints bind a record to this payment's own
-- lost dispute and own failed attempts, its completeness and its immutability. An owner or superuser can bypass any trigger.

CREATE TABLE payment_reliance (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "contractVersion"  smallint NOT NULL DEFAULT 1,
  "intentId"         uuid NOT NULL,
  producer           text NOT NULL,               -- derived from the payment, never supplied
  "paymentId"        uuid NOT NULL REFERENCES payment (id),
  "disputeId"        uuid NOT NULL REFERENCES payment_dispute (id),
  effect             text NOT NULL,
  "captureFactId"    uuid,                        -- as stated; when stated it is the dispute's own capture
  attempts           uuid[] NOT NULL,             -- the cleared failed attempts, sorted, distinct
  "evaluatedAt"      timestamptz NOT NULL,        -- Payment's database clock, read before the evaluation (milliseconds, rounded down)
  "validUntil"       timestamptz NOT NULL,
  "recordedAt"       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_reliance_intent UNIQUE (producer, "intentId"),
  CONSTRAINT payment_reliance_contract CHECK ("contractVersion" = 1),
  CONSTRAINT payment_reliance_effect CHECK (effect IN ('direct_chargeback_write_off', 'recovery_obligation')),
  CONSTRAINT payment_reliance_validity CHECK ("validUntil" >= "evaluatedAt" AND "validUntil" <= "evaluatedAt" + interval '120 seconds')
);
CREATE INDEX payment_reliance_payment_idx ON payment_reliance ("paymentId");
CREATE INDEX payment_reliance_dispute_idx ON payment_reliance ("disputeId", effect);

CREATE TABLE payment_reliance_attempt (
  "relianceId"            uuid NOT NULL REFERENCES payment_reliance (id),
  "refundAttemptId"       uuid NOT NULL REFERENCES refund_attempt (id),
  finality                text NOT NULL,
  "finalityBasis"         text NOT NULL,
  "certificateId"         text,
  "certificateVersion"    integer,
  "certificateExpiresAt"  timestamptz,
  "certificateStatus"     text,
  CONSTRAINT payment_reliance_attempt_once PRIMARY KEY ("relianceId", "refundAttemptId"),
  CONSTRAINT payment_reliance_attempt_finality CHECK (finality IN ('certified_final', 'not_final')
    AND (finality = 'certified_final') = ("finalityBasis" = 'certified')),
  CONSTRAINT payment_reliance_attempt_basis CHECK ("finalityBasis" IN ('attempt_not_failed', 'no_finality_record', 'finality_record_inconsistent',
    'certificate_not_in_force', 'registry_not_final', 'evidence_unresolved', 'database_not_final', 'certified')),
  CONSTRAINT payment_reliance_attempt_certificate CHECK (
    (("certificateId" IS NULL) = ("certificateVersion" IS NULL)) AND (("certificateId" IS NULL) = ("certificateStatus" IS NULL))
    AND ("certificateId" IS NOT NULL OR "certificateExpiresAt" IS NULL)
    AND ("certificateStatus" IS NULL OR "certificateStatus" IN ('in_force', 'revoked', 'expired', 'not_yet_valid', 'not_covering', 'unregistered'))
    AND (finality <> 'certified_final' OR COALESCE("certificateStatus" = 'in_force', false)))
);
CREATE INDEX payment_reliance_attempt_attempt_idx ON payment_reliance_attempt ("refundAttemptId");

CREATE TABLE payment_reliance_outcome (
  "relianceId"         uuid PRIMARY KEY REFERENCES payment_reliance (id), -- the first outcome is the only one
  outcome              text NOT NULL,
  "disputeId"          uuid NOT NULL,             -- derived from the reliance, never supplied
  effect               text NOT NULL,             -- derived from the reliance, never supplied
  "outcomeAcceptedAt"  timestamptz NOT NULL,      -- Payment's database clock, never supplied
  CONSTRAINT payment_reliance_outcome_value CHECK (outcome IN ('used', 'abandoned'))
);
CREATE UNIQUE INDEX payment_reliance_one_used ON payment_reliance_outcome ("disputeId", effect) WHERE outcome = 'used';

-- ─────────────────────────────────────────────────────────────────────────────────────────────── guards

CREATE FUNCTION payment_reliance_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE d payment_dispute%ROWTYPE;
BEGIN
  IF NEW.producer IS NOT NULL THEN
    RAISE EXCEPTION 'payment_reliance: the producer is derived, never supplied' USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_supplied';
  END IF;
  SELECT p.producer INTO NEW.producer FROM payment p WHERE p.id = NEW."paymentId";
  SELECT * INTO d FROM payment_dispute WHERE id = NEW."disputeId";
  IF d.id IS NULL OR d."paymentId" <> NEW."paymentId" OR d.status <> 'lost' OR d."chargebackFactId" IS NULL
     OR (NEW."captureFactId" IS NOT NULL AND NEW."captureFactId" <> d."captureFactId") THEN
    RAISE EXCEPTION 'payment_reliance: % is not a verified lost dispute of this payment and capture', NEW."disputeId"
      USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_dispute';
  END IF;
  IF NEW.attempts IS DISTINCT FROM (SELECT coalesce(array_agg(DISTINCT x ORDER BY x), '{}'::uuid[]) FROM unnest(NEW.attempts) AS x)
     OR EXISTS (SELECT 1 FROM unnest(NEW.attempts) AS x
          WHERE NOT EXISTS (SELECT 1 FROM refund_attempt a WHERE a.id = x AND a."paymentId" = NEW."paymentId" AND a.status = 'failed')) THEN
    RAISE EXCEPTION 'payment_reliance: the attempts are not sorted, distinct failed attempts of this payment' USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_attempts';
  END IF;
  IF NEW."evaluatedAt" < date_trunc('milliseconds', transaction_timestamp()) OR NEW."evaluatedAt" > clock_timestamp() THEN
    RAISE EXCEPTION 'payment_reliance: the evaluation is not this transaction''s' USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_evaluated';
  END IF;
  NEW."recordedAt" := now();
  RETURN NEW;
END $$;

-- a statement is written only with its reliance, in the same transaction (xmin of the reliance row is this transaction's own)
CREATE FUNCTION payment_reliance_attempt_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM payment_reliance r WHERE r.id = NEW."relianceId" AND NEW."refundAttemptId" = ANY (r.attempts)
                   AND r.xmin = pg_current_xact_id()::xid) THEN
    RAISE EXCEPTION 'payment_reliance_attempt: % is not an attempt of a reliance this transaction records', NEW."refundAttemptId"
      USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_attempt_scope';
  END IF;
  RETURN NEW;
END $$;

-- at COMMIT: exactly one statement per named attempt, and the validity those statements give; otherwise nothing is recorded
CREATE FUNCTION payment_reliance_commit_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE stated uuid[]; expiry timestamptz;
BEGIN
  SELECT coalesce(array_agg(a."refundAttemptId" ORDER BY a."refundAttemptId"), '{}'::uuid[]),
         min(a."certificateExpiresAt") FILTER (WHERE a.finality = 'certified_final')
    INTO stated, expiry FROM payment_reliance_attempt a WHERE a."relianceId" = NEW.id;
  IF stated IS DISTINCT FROM NEW.attempts THEN
    RAISE EXCEPTION 'payment_reliance %: its attempt statements are incomplete', NEW.id USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_incomplete';
  END IF;
  IF NEW."validUntil" IS DISTINCT FROM LEAST(NEW."evaluatedAt" + interval '120 seconds', expiry) THEN
    RAISE EXCEPTION 'payment_reliance %: its validity is not the one its statements give', NEW.id USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_valid_until';
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION payment_reliance_outcome_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW."disputeId" IS NOT NULL OR NEW.effect IS NOT NULL OR NEW."outcomeAcceptedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'payment_reliance_outcome: the scope and the time are derived, never supplied' USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_outcome_supplied';
  END IF;
  SELECT r."disputeId", r.effect INTO NEW."disputeId", NEW.effect FROM payment_reliance r WHERE r.id = NEW."relianceId";
  NEW."outcomeAcceptedAt" := clock_timestamp();
  RETURN NEW;
END $$;

CREATE TRIGGER payment_reliance_05_insert_guard BEFORE INSERT ON payment_reliance FOR EACH ROW EXECUTE FUNCTION payment_reliance_insert_guard();
CREATE TRIGGER payment_reliance_10_append_only BEFORE UPDATE OR DELETE ON payment_reliance FOR EACH ROW EXECUTE FUNCTION refund_append_only();
CREATE TRIGGER payment_reliance_11_no_truncate BEFORE TRUNCATE ON payment_reliance FOR EACH STATEMENT EXECUTE FUNCTION refund_append_only();
CREATE CONSTRAINT TRIGGER payment_reliance_20_complete AFTER INSERT ON payment_reliance DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION payment_reliance_commit_check();
CREATE TRIGGER payment_reliance_attempt_05_insert_guard BEFORE INSERT ON payment_reliance_attempt FOR EACH ROW EXECUTE FUNCTION payment_reliance_attempt_insert_guard();
CREATE TRIGGER payment_reliance_attempt_10_append_only BEFORE UPDATE OR DELETE ON payment_reliance_attempt FOR EACH ROW EXECUTE FUNCTION refund_append_only();
CREATE TRIGGER payment_reliance_attempt_11_no_truncate BEFORE TRUNCATE ON payment_reliance_attempt FOR EACH STATEMENT EXECUTE FUNCTION refund_append_only();
CREATE TRIGGER payment_reliance_outcome_05_insert_guard BEFORE INSERT ON payment_reliance_outcome FOR EACH ROW EXECUTE FUNCTION payment_reliance_outcome_insert_guard();
CREATE TRIGGER payment_reliance_outcome_10_append_only BEFORE UPDATE OR DELETE ON payment_reliance_outcome FOR EACH ROW EXECUTE FUNCTION refund_append_only();
CREATE TRIGGER payment_reliance_outcome_11_no_truncate BEFORE TRUNCATE ON payment_reliance_outcome FOR EACH STATEMENT EXECUTE FUNCTION refund_append_only();

-- ─────────────────────────────────────────────────────────────────────────────────────────────── privileges (0026's precedent): read and insert only

DO $$
DECLARE r record;
BEGIN
  REVOKE ALL ON payment_reliance, payment_reliance_attempt, payment_reliance_outcome FROM PUBLIC;
  FOR r IN
    SELECT c.relname AS tbl, a.grantee::regrole::text AS role, a.privilege_type AS priv
      FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.relnamespace = 'public'::regnamespace AND a.grantee <> c.relowner AND a.grantee <> 0
       AND c.relname IN ('payment_reliance', 'payment_reliance_attempt', 'payment_reliance_outcome') AND a.privilege_type NOT IN ('SELECT', 'INSERT')
  LOOP
    EXECUTE format('REVOKE %s ON %I FROM %s', r.priv, r.tbl, r.role);
  END LOOP;
END $$;

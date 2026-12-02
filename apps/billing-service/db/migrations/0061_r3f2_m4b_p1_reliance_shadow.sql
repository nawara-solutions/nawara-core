-- 0061 — billing-service: SHADOW reliance records (Core V2 R3-F2 M4b P1; the Owner's GO of 2026-12-01, P1-1 to P1-4; design Revision 16). DEVELOPMENT AND
-- SIMULATION ONLY. Expand only: six new tables and their guards. No existing table, row, trigger, function, index or rule is edited, and NO foreign key or
-- trigger touches an existing table: a foreign key to `recovery_obligation` would take KEY SHARE on a row a settlement locks FOR UPDATE, so the shadow
-- could make a financial step wait. Existing rows are read by plain SELECTs only. NOTHING READS THESE TABLES TO DECIDE anything financial.
--
--   * `reliance_shadow_start`: one row, the database time the shadow was first enabled. An effect whose transaction STARTED before it is never recorded
--     (P1-2), even if it committed after it; nothing is backfilled.
--   * `reliance_intent`: one per (dispute, effect), only for an effect that has COMMITTED (never in the transaction that
--     writes or updates it). The writer supplies the
--     dispute and the effect; everything else is DERIVED here. `basis`:
--       derived           exactly one attestation was written by the transaction that wrote the effect, and it is version 2 (M4a evidence);
--       legacy_unrecorded exactly one was, and it is version 1 (an older Billing recorded no evidence): never sent;
--       unattributed      none, or more than one, matches: never sent.
--     THE WRITER'S ATTESTATION. A committed attestation does not prove its transaction wrote the effect: a losing write-off pass commits its attestation
--     beside a no-op insert, possibly later and with other relays.
--       write-off:  `financial_loss` is insert-only (0042), so its `xmin` is its inserting transaction's id. The attestation must have that `xact` (its low
--                   32 bits) AND the loss's `recordedAt` (both are that transaction's now()). Any other transaction differs. After a dump and restore
--                   `xmin` no longer matches: `unattributed`, never a guess.
--       obligation: it is updated later (its `xmin` is replaced), so `xmin` is never used. Its writer returns before attesting when one exists, under the
--                   Organization lock. The dispute must have exactly ONE such attestation, whose `recordedAt` is the obligation's `openedAt`.
--   * `reliance_answer`, `reliance_outcome_ack`: Payment's first valid PAY-17 and PAY-18 answers. `reliance_observation`: one row per intent, step, class and
--     UTC recording hour: incomplete, never a count or a cause. `reliance_work` (the only mutable table): when the intent is next due, whether its first
--     PAY-17 may have been sent, and why its sending stopped. A stopped intent keeps every row. Nothing is ever deleted.
--
-- The database cannot authenticate what Payment answered; it checks shapes, ownership, immutability and order. Owners can bypass triggers.

CREATE TABLE reliance_shadow_start (
  singleton    boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  "startedAt"  timestamptz NOT NULL              -- derived: clock_timestamp()
);

CREATE TABLE reliance_intent (
  id               uuid PRIMARY KEY,              -- derived: random; Payment's idempotency key
  "disputeId"      uuid NOT NULL,
  effect           text NOT NULL,
  "effectId"       uuid NOT NULL,                 -- everything below is derived, never supplied
  "effectAt"       timestamptz NOT NULL,          -- the effect's transaction start: financial_loss."recordedAt" or recovery_obligation."openedAt"
  "companyId"      uuid NOT NULL,                 -- the effect's own Company (never sent)
  "platformId"     uuid,                          -- an obligation's own Platform (never sent)
  "paymentId"      uuid NOT NULL,
  basis            text NOT NULL,
  "attestationId"  uuid,
  "captureFactId"  uuid,
  attempts         uuid[],                        -- the attestation's cleared relays, as derived by 0055 (sorted)
  "recordedAt"     timestamptz NOT NULL,
  CONSTRAINT reliance_intent_once UNIQUE ("disputeId", effect),
  CONSTRAINT reliance_intent_effect_kind CHECK (effect IN ('direct_chargeback_write_off', 'recovery_obligation')),
  CONSTRAINT reliance_intent_basis CHECK (basis IN ('derived', 'legacy_unrecorded', 'unattributed')
    AND (basis = 'derived') = (attempts IS NOT NULL) AND (basis = 'unattributed') = ("attestationId" IS NULL) AND (basis = 'derived' OR "captureFactId" IS NULL))
);

CREATE TABLE reliance_work (
  "intentId"               uuid PRIMARY KEY REFERENCES reliance_intent (id),
  "nextAt"                 timestamptz NOT NULL DEFAULT clock_timestamp(), -- a claim moves it 15 minutes on: the pace AND the claim's exclusivity
  tries                    integer NOT NULL DEFAULT 0,
  "firstRequestStartedAt"  timestamptz,                                    -- written before the first PAY-17: from here it may exist at Payment
  "closedReason"           text,
  "closedAt"               timestamptz,
  CONSTRAINT reliance_work_closed CHECK (("closedReason" IS NULL) = ("closedAt" IS NULL)
    AND ("closedReason" IS NULL OR "closedReason" IN ('acknowledged', 'conflict', 'horizon'))),
  CONSTRAINT reliance_work_tries CHECK (tries >= 0)
);
CREATE INDEX reliance_work_due_idx ON reliance_work ("nextAt", "intentId") WHERE "closedReason" IS NULL;

CREATE TABLE reliance_answer (
  "intentId"     uuid PRIMARY KEY REFERENCES reliance_intent (id),
  "relianceId"   uuid NOT NULL UNIQUE,
  "evaluatedAt"  timestamptz NOT NULL,            -- Payment's clock: AFTER the effect; it says nothing about when the effect was written
  "validUntil"   timestamptz NOT NULL,
  attempts       jsonb NOT NULL,                  -- the validated statements: id, finality, basis and certificate identity
  "receivedAt"   timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT reliance_answer_identity UNIQUE ("intentId", "relianceId"),
  CONSTRAINT reliance_answer_shape CHECK ("validUntil" >= "evaluatedAt" AND jsonb_typeof(attempts) = 'array')
);

CREATE TABLE reliance_outcome_ack (
  "intentId"           uuid PRIMARY KEY,
  "relianceId"         uuid NOT NULL,
  "outcomeAcceptedAt"  timestamptz NOT NULL,      -- Payment's clock
  "recordedAt"         timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT reliance_outcome_ack_answer FOREIGN KEY ("intentId", "relianceId") REFERENCES reliance_answer ("intentId", "relianceId")
);

CREATE TABLE reliance_observation (
  "intentId"         uuid NOT NULL REFERENCES reliance_intent (id),
  step               text NOT NULL,
  class              text NOT NULL,
  hour               timestamptz NOT NULL,        -- derived
  "firstObservedAt"  timestamptz NOT NULL,        -- derived
  CONSTRAINT reliance_observation_once PRIMARY KEY ("intentId", step, class, hour),
  CONSTRAINT reliance_observation_step CHECK (step IN ('capability', 'record', 'outcome', 'horizon')),
  CONSTRAINT reliance_observation_class CHECK (class IN ('not_advertised', 'unknown_version', 'denied', 'not_found', 'temporary', 'unrecognized', 'conflict',
    'answer_mismatch', 'unresolved', 'not_clean:dispute_not_lost', 'not_clean:capture_mismatch', 'not_clean:attempts_mismatch', 'not_clean:attempt_live',
    'not_clean:refund_evidence', 'not_clean:failure_evidence_unresolved', 'not_clean:unknown'))
);

-- ─── guards ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

CREATE FUNCTION billing_reliance_shadow_start_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."startedAt" := clock_timestamp();
  RETURN NEW;
END $$;

CREATE FUNCTION billing_reliance_intent_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE started timestamptz; written bigint; matches uuid[]; a loss_effect_attestation%ROWTYPE; mine bigint := pg_current_xact_id()::text::bigint & 4294967295;
BEGIN
  IF num_nonnulls(NEW.id, NEW."effectId", NEW."effectAt", NEW."companyId", NEW."platformId", NEW."paymentId", NEW.basis, NEW."attestationId", NEW."captureFactId",
       NEW.attempts, NEW."recordedAt") > 0 THEN
    RAISE EXCEPTION 'reliance intent: only the dispute and the effect are supplied' USING ERRCODE = '23514', CONSTRAINT = 'reliance_intent_supplied';
  END IF;
  SELECT "startedAt" INTO started FROM reliance_shadow_start;
  -- plain reads: no row of an existing table is ever locked here
  IF NEW.effect = 'direct_chargeback_write_off' THEN
    SELECT f.id, f."recordedAt", f."companyId", f."paymentId", f.xmin::text::bigint INTO NEW."effectId", NEW."effectAt", NEW."companyId", NEW."paymentId", written
      FROM financial_loss f WHERE f.kind = 'direct_chargeback_write_off' AND f."disputeId" = NEW."disputeId";
    SELECT array_agg(x.id) INTO matches FROM loss_effect_attestation x
     WHERE x."disputeId" = NEW."disputeId" AND x.effect = NEW.effect AND x."recordedAt" = NEW."effectAt" AND x."paymentId" = NEW."paymentId"
       AND (x.xact::text::bigint & 4294967295) = written;
  ELSIF NEW.effect = 'recovery_obligation' THEN
    SELECT o.id, o."openedAt", o."companyId", o."platformId", l."paymentId", o.xmin::text::bigint
      INTO NEW."effectId", NEW."effectAt", NEW."companyId", NEW."platformId", NEW."paymentId", written
      FROM recovery_obligation o JOIN payment_dispute_loss l ON l."disputeId" = o."disputeId" WHERE o."disputeId" = NEW."disputeId";
    SELECT array_agg(x.id) INTO matches FROM loss_effect_attestation x WHERE x."disputeId" = NEW."disputeId" AND x.effect = NEW.effect;
    IF cardinality(matches) = 1 AND NOT EXISTS (SELECT 1 FROM loss_effect_attestation x
         WHERE x.id = matches[1] AND x."recordedAt" = NEW."effectAt" AND x."paymentId" = NEW."paymentId") THEN
      matches := NULL;
    END IF;
  END IF;
  -- never in the transaction that writes (or updates) the effect: it has not committed
  IF NEW."effectId" IS NULL OR written = mine OR started IS NULL OR NEW."effectAt" < started THEN
    RAISE EXCEPTION 'reliance intent: no committed effect of dispute % since the shadow started', NEW."disputeId"
      USING ERRCODE = '23514', CONSTRAINT = 'reliance_intent_effect';
  END IF;
  IF cardinality(matches) = 1 THEN
    SELECT * INTO a FROM loss_effect_attestation WHERE id = matches[1];
    NEW."attestationId" := a.id;
    NEW.basis := CASE WHEN a."evidenceVersion" = 2 THEN 'derived' ELSE 'legacy_unrecorded' END;
    IF NEW.basis = 'derived' THEN
      NEW."captureFactId" := a."captureFactId";
      NEW.attempts := a."clearRelays";
    END IF;
  ELSE
    NEW.basis := 'unattributed';
  END IF;
  NEW.id := gen_random_uuid();
  NEW."recordedAt" := clock_timestamp();
  RETURN NEW;
END $$;

-- only a derived intent has work, created with it and only there
CREATE FUNCTION billing_reliance_intent_work() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.basis = 'derived' THEN
    INSERT INTO reliance_work ("intentId") VALUES (NEW.id);
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION billing_reliance_work_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.tries <> 0 OR NEW."firstRequestStartedAt" IS NOT NULL OR NEW."closedReason" IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM reliance_intent i WHERE i.id = NEW."intentId" AND i.basis = 'derived') THEN
      RAISE EXCEPTION 'reliance work: only new work of a derived intent' USING ERRCODE = '23514', CONSTRAINT = 'reliance_work_insert';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."closedReason" IS NOT NULL OR NEW."intentId" <> OLD."intentId" OR NEW.tries < OLD.tries OR NEW."nextAt" < OLD."nextAt"
     OR (OLD."firstRequestStartedAt" IS NOT NULL AND NEW."firstRequestStartedAt" IS DISTINCT FROM OLD."firstRequestStartedAt") THEN
    RAISE EXCEPTION 'reliance work: closed work, its intent, its pace and its first request never go back' USING ERRCODE = '23514', CONSTRAINT = 'reliance_work_immutable';
  END IF;
  IF OLD."firstRequestStartedAt" IS NULL AND NEW."firstRequestStartedAt" IS NOT NULL THEN
    NEW."firstRequestStartedAt" := clock_timestamp();
  END IF;
  IF NEW."closedReason" = 'acknowledged' AND NOT EXISTS (SELECT 1 FROM reliance_outcome_ack k WHERE k."intentId" = NEW."intentId") THEN
    RAISE EXCEPTION 'reliance work: not acknowledged' USING ERRCODE = '23514', CONSTRAINT = 'reliance_work_acknowledged';
  END IF;
  NEW."closedAt" := CASE WHEN NEW."closedReason" IS NOT NULL THEN clock_timestamp() END;
  RETURN NEW;
END $$;

-- an answer exists only for an intent whose first request was started, and states exactly the intent's attempts
CREATE FUNCTION billing_reliance_answer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM reliance_work w WHERE w."intentId" = NEW."intentId" AND w."firstRequestStartedAt" IS NOT NULL)
     OR (SELECT i.attempts FROM reliance_intent i WHERE i.id = NEW."intentId") IS DISTINCT FROM
        (SELECT coalesce(array_agg((s ->> 'refundAttemptId')::uuid ORDER BY (s ->> 'refundAttemptId')::uuid), '{}'::uuid[]) FROM jsonb_array_elements(NEW.attempts) AS s) THEN
    RAISE EXCEPTION 'reliance answer: not an answer to this intent''s own request' USING ERRCODE = '23514', CONSTRAINT = 'reliance_answer_intent';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION billing_reliance_observation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.hour IS NOT NULL OR NEW."firstObservedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'reliance observation: the times are the database''s, never supplied' USING ERRCODE = '23514', CONSTRAINT = 'reliance_observation_supplied';
  END IF;
  NEW."firstObservedAt" := clock_timestamp();
  NEW.hour := date_trunc('hour', NEW."firstObservedAt", 'UTC');
  RETURN NEW;
END $$;

CREATE TRIGGER reliance_shadow_start_05_guard BEFORE INSERT ON reliance_shadow_start FOR EACH ROW EXECUTE FUNCTION billing_reliance_shadow_start_guard();
CREATE TRIGGER reliance_intent_05_guard BEFORE INSERT ON reliance_intent FOR EACH ROW EXECUTE FUNCTION billing_reliance_intent_guard();
CREATE TRIGGER reliance_intent_20_work AFTER INSERT ON reliance_intent FOR EACH ROW EXECUTE FUNCTION billing_reliance_intent_work();
CREATE TRIGGER reliance_work_05_guard BEFORE INSERT OR UPDATE ON reliance_work FOR EACH ROW EXECUTE FUNCTION billing_reliance_work_guard();
CREATE TRIGGER reliance_answer_05_guard BEFORE INSERT ON reliance_answer FOR EACH ROW EXECUTE FUNCTION billing_reliance_answer_guard();
CREATE TRIGGER reliance_observation_05_guard BEFORE INSERT ON reliance_observation FOR EACH ROW EXECUTE FUNCTION billing_reliance_observation_guard();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['reliance_shadow_start', 'reliance_intent', 'reliance_answer', 'reliance_outcome_ack', 'reliance_observation'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION billing_append_only()', t || '_10_append_only', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION billing_append_only()', t || '_11_no_truncate', t);
  END LOOP;
END $$;
CREATE TRIGGER reliance_work_10_no_delete BEFORE DELETE ON reliance_work FOR EACH ROW EXECUTE FUNCTION billing_append_only();
CREATE TRIGGER reliance_work_11_no_truncate BEFORE TRUNCATE ON reliance_work FOR EACH STATEMENT EXECUTE FUNCTION billing_append_only();

-- privileges: read and insert; on `reliance_work` also UPDATE of its own progress columns, for the roles that could update it
DO $$
DECLARE r record;
BEGIN
  REVOKE ALL ON reliance_shadow_start, reliance_intent, reliance_work, reliance_answer, reliance_outcome_ack, reliance_observation FROM PUBLIC;
  FOR r IN
    SELECT c.relname AS tbl, a.grantee::regrole::text AS role, a.privilege_type AS priv
      FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.relnamespace = 'public'::regnamespace AND a.grantee <> c.relowner AND a.grantee <> 0 AND a.privilege_type NOT IN ('SELECT', 'INSERT')
       AND c.relname IN ('reliance_shadow_start', 'reliance_intent', 'reliance_work', 'reliance_answer', 'reliance_outcome_ack', 'reliance_observation')
  LOOP
    EXECUTE format('REVOKE %s ON %I FROM %s', r.priv, r.tbl, r.role);
    IF r.tbl = 'reliance_work' AND r.priv = 'UPDATE' THEN
      EXECUTE format('GRANT UPDATE ("nextAt", tries, "firstRequestStartedAt", "closedReason") ON reliance_work TO %s', r.role);
    END IF;
  END LOOP;
END $$;

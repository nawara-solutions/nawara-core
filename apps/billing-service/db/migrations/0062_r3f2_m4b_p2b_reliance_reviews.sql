-- 0062 — billing-service: reliance INVALIDATIONS and their NON-FINANCIAL reviews (Core V2 R3-F2 M4b P2b; the Owner's GO of 2026-12-02, D4, D5 and D7
-- for P2, P2-V; design Revision 17 §5, Codex r4 NO FINDINGS; register BIL-36, EVT-11). DEVELOPMENT AND SIMULATION ONLY. Expand only: five new tables, their
-- guards, one NEW trigger on 0061's `reliance_answer` (a shadow table), and a backfill of the new watch table for existing answers. No financial table,
-- row, trigger, function, index or rule is edited, and NO foreign key or trigger touches a financial table: an exposure case is only READ (by the Owner's
-- read), never written or locked. NOTHING READS THESE TABLES TO DECIDE anything financial.
--
--   * `reliance_invalidation`: what Payment stated (EVT-11 or PAY-19), once per (intent, reason) and once per Payment invalidation id, for an intent whose
--     PAY-17 answer Billing holds. Payment's words and times, copied; `receivedAt` is Billing's clock.
--   * `reliance_review`: one per invalidation, its KIND derived here from the reason (the Owner's D4): a revocation, a withdrawal, an inconsistency, a scope
--     change or unresolved refund evidence is a `review`; a verified late payout is `money_movement` (a review linked to the EXISTING exposure handling,
--     which it never opens, changes or closes); an expiry alone is a `note`. Its Company and Platform are derived from the intent (the effect's own).
--   * `reliance_watch`: the PAY-19 backstop's schedule for one answered intent (the only mutable table). Closed ONLY when Payment says its monitoring is
--     `closed`; `awaiting_outcome` (no outcome at Payment: the intent stays unresolved) is never closed by Billing's clock.
--   * `reliance_watch_observation`, `reliance_event_unmatched`: why a re-read gave no answer; an EVT-11 delivery Billing could not attach yet (its PAY-17
--     answer not stored yet: the backstop recovers it). Incomplete by design: never a count or a cause.
--
-- The database cannot authenticate what Payment stated; it checks shapes, ownership, immutability and the D4 mapping. Owners can bypass triggers.

CREATE TABLE reliance_invalidation (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "intentId"        uuid NOT NULL,
  "relianceId"      uuid NOT NULL,
  "invalidationId"  uuid NOT NULL,                -- Payment's id (EVT-11 `invalidationId`, PAY-19 `invalidationId`)
  reason            text NOT NULL,
  detail            text NOT NULL,
  "statedAt"        timestamptz,                  -- a time a source states, as Payment copied it; never the moment of effect
  "observedAt"      timestamptz NOT NULL,         -- Payment's clock
  "receivedAt"      timestamptz NOT NULL,         -- derived: Billing's clock
  source            text NOT NULL,
  "eventId"         text,                         -- the verified EVT-11 delivery, when that is the source
  CONSTRAINT reliance_invalidation_answer FOREIGN KEY ("intentId", "relianceId") REFERENCES reliance_answer ("intentId", "relianceId"),
  CONSTRAINT reliance_invalidation_once UNIQUE ("intentId", reason),
  CONSTRAINT reliance_invalidation_payment_id UNIQUE ("invalidationId"),
  CONSTRAINT reliance_invalidation_reason CHECK (reason IN ('certificate_revoked', 'registry_ineligible', 'certificate_expired', 'certificate_inconsistent',
    'scope_changed', 'refund_evidence', 'refund_payout_verified')),
  CONSTRAINT reliance_invalidation_detail CHECK (detail ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT reliance_invalidation_source CHECK ((source = 'event') = ("eventId" IS NOT NULL) AND source IN ('event', 'reread')
    AND ("eventId" IS NULL OR char_length("eventId") BETWEEN 1 AND 128))
);

CREATE TABLE reliance_review (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "intentId"    uuid NOT NULL,
  reason        text NOT NULL,
  kind          text NOT NULL,                    -- derived (D4)
  "companyId"   uuid NOT NULL,                    -- derived: the effect's own Company
  "platformId"  uuid,                             -- derived: an obligation's own Platform; NULL for a write-off (the Company's)
  "disputeId"   uuid NOT NULL,                    -- derived
  "paymentId"   uuid NOT NULL,                    -- derived
  effect        text NOT NULL,                    -- derived
  "openedAt"    timestamptz NOT NULL,             -- derived
  CONSTRAINT reliance_review_invalidation FOREIGN KEY ("intentId", reason) REFERENCES reliance_invalidation ("intentId", reason),
  CONSTRAINT reliance_review_once UNIQUE ("intentId", reason),
  CONSTRAINT reliance_review_kind CHECK (kind IN ('review', 'money_movement', 'note'))
);
CREATE INDEX reliance_review_company_idx ON reliance_review ("companyId", id);

CREATE TABLE reliance_watch (
  "intentId"      uuid PRIMARY KEY,
  "nextAt"        timestamptz NOT NULL,
  tries           integer NOT NULL DEFAULT 0,
  "paymentState"  text,                           -- the last monitoring state PAY-19 stated
  "closedReason"  text,
  "closedAt"      timestamptz,
  CONSTRAINT reliance_watch_answer FOREIGN KEY ("intentId") REFERENCES reliance_answer ("intentId"),
  CONSTRAINT reliance_watch_state CHECK (("paymentState" IS NULL OR "paymentState" IN ('active', 'awaiting_outcome', 'closed'))
    -- null-safe: a NULL comparison satisfies a CHECK, so a watch could otherwise close before Payment ever said `closed`
    AND ("closedReason" IS NULL) = ("closedAt" IS NULL) AND ("closedReason" IS NULL OR ("closedReason" = 'payment_closed' AND "paymentState" IS NOT DISTINCT FROM 'closed'))
    AND tries >= 0)
);
CREATE INDEX reliance_watch_due_idx ON reliance_watch ("nextAt", "intentId") WHERE "closedReason" IS NULL;

CREATE TABLE reliance_watch_observation (
  "intentId"         uuid NOT NULL REFERENCES reliance_watch ("intentId"),
  class              text NOT NULL,
  hour               timestamptz NOT NULL,        -- derived
  "firstObservedAt"  timestamptz NOT NULL,        -- derived
  CONSTRAINT reliance_watch_observation_once PRIMARY KEY ("intentId", class, hour),
  CONSTRAINT reliance_watch_observation_class CHECK (class IN ('not_advertised', 'unknown_version', 'denied', 'not_found', 'temporary', 'unrecognized', 'mismatch', 'conflict'))
);

CREATE TABLE reliance_event_unmatched (
  "eventId"         text PRIMARY KEY,
  "intentId"        uuid NOT NULL REFERENCES reliance_intent (id),
  "relianceId"      uuid NOT NULL,
  "invalidationId"  uuid NOT NULL,
  reason            text NOT NULL,
  "receivedAt"      timestamptz NOT NULL,         -- derived
  CONSTRAINT reliance_event_unmatched_event CHECK (char_length("eventId") BETWEEN 1 AND 128)
);

-- ─── backfill: every answer already stored gets its watch, due now (simulation rows only) ─────────────────────────────────────────────────────────

INSERT INTO reliance_watch ("intentId", "nextAt") SELECT a."intentId", clock_timestamp() FROM reliance_answer a;

-- ─── guards ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

-- D4 (the Owner's decision of 2026-12-02), in ONE place: what each reason is for a used intent
CREATE FUNCTION billing_reliance_review_kind(p_reason text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_reason
    WHEN 'refund_payout_verified' THEN 'money_movement'
    WHEN 'certificate_expired' THEN 'note'
    WHEN 'certificate_revoked' THEN 'review' WHEN 'registry_ineligible' THEN 'review' WHEN 'certificate_inconsistent' THEN 'review'
    WHEN 'scope_changed' THEN 'review' WHEN 'refund_evidence' THEN 'review' END
$$;

CREATE FUNCTION billing_reliance_invalidation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."receivedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'reliance invalidation: the receipt time is the database''s, never supplied' USING ERRCODE = '23514', CONSTRAINT = 'reliance_invalidation_supplied';
  END IF;
  NEW."receivedAt" := clock_timestamp();
  RETURN NEW;
END $$;

-- everything but the intent and the reason is derived; the kind is D4's
CREATE FUNCTION billing_reliance_review_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE i reliance_intent%ROWTYPE;
BEGIN
  IF NEW.kind IS NOT NULL OR NEW."companyId" IS NOT NULL OR NEW."platformId" IS NOT NULL OR NEW."disputeId" IS NOT NULL OR NEW."paymentId" IS NOT NULL
     OR NEW.effect IS NOT NULL OR NEW."openedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'reliance review: its kind, scope and time are derived, never supplied' USING ERRCODE = '23514', CONSTRAINT = 'reliance_review_supplied';
  END IF;
  SELECT * INTO i FROM reliance_intent WHERE id = NEW."intentId";
  NEW.kind := billing_reliance_review_kind(NEW.reason);
  NEW."companyId" := i."companyId";
  NEW."platformId" := i."platformId";
  NEW."disputeId" := i."disputeId";
  NEW."paymentId" := i."paymentId";
  NEW.effect := i.effect;
  NEW."openedAt" := clock_timestamp();
  RETURN NEW;
END $$;

-- a watch is created with its answer (or by the backfill); afterwards its intent and tries never go back, a closed watch stays closed, and it closes only
-- when Payment said `closed`
CREATE FUNCTION billing_reliance_watch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.tries <> 0 OR NEW."paymentState" IS NOT NULL OR NEW."closedReason" IS NOT NULL OR NEW."closedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'reliance watch: only a new, open watch' USING ERRCODE = '23514', CONSTRAINT = 'reliance_watch_insert';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."closedReason" IS NOT NULL OR NEW."intentId" <> OLD."intentId" OR NEW.tries < OLD.tries THEN
    RAISE EXCEPTION 'reliance watch: a closed watch, its intent and its tries never go back' USING ERRCODE = '23514', CONSTRAINT = 'reliance_watch_immutable';
  END IF;
  NEW."closedAt" := CASE WHEN NEW."closedReason" IS NOT NULL THEN clock_timestamp() END;
  RETURN NEW;
END $$;

CREATE FUNCTION billing_reliance_watch_create() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO reliance_watch ("intentId", "nextAt") VALUES (NEW."intentId", clock_timestamp() + interval '15 minutes');
  RETURN NULL;
END $$;

CREATE FUNCTION billing_reliance_watch_observation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.hour IS NOT NULL OR NEW."firstObservedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'reliance watch observation: the times are the database''s, never supplied' USING ERRCODE = '23514', CONSTRAINT = 'reliance_watch_observation_supplied';
  END IF;
  NEW."firstObservedAt" := clock_timestamp();
  NEW.hour := date_trunc('hour', NEW."firstObservedAt", 'UTC');
  RETURN NEW;
END $$;

CREATE FUNCTION billing_reliance_event_unmatched_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."receivedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'reliance event: the receipt time is the database''s, never supplied' USING ERRCODE = '23514', CONSTRAINT = 'reliance_event_unmatched_supplied';
  END IF;
  NEW."receivedAt" := clock_timestamp();
  RETURN NEW;
END $$;

CREATE TRIGGER reliance_invalidation_05_guard BEFORE INSERT ON reliance_invalidation FOR EACH ROW EXECUTE FUNCTION billing_reliance_invalidation_guard();
CREATE TRIGGER reliance_review_05_guard BEFORE INSERT ON reliance_review FOR EACH ROW EXECUTE FUNCTION billing_reliance_review_guard();
CREATE TRIGGER reliance_watch_05_guard BEFORE INSERT OR UPDATE ON reliance_watch FOR EACH ROW EXECUTE FUNCTION billing_reliance_watch_guard();
CREATE TRIGGER reliance_watch_observation_05_guard BEFORE INSERT ON reliance_watch_observation FOR EACH ROW EXECUTE FUNCTION billing_reliance_watch_observation_guard();
CREATE TRIGGER reliance_event_unmatched_05_guard BEFORE INSERT ON reliance_event_unmatched FOR EACH ROW EXECUTE FUNCTION billing_reliance_event_unmatched_guard();
CREATE TRIGGER reliance_answer_30_watch AFTER INSERT ON reliance_answer FOR EACH ROW EXECUTE FUNCTION billing_reliance_watch_create();

-- append-only, as 0061 (`billing_append_only`); the watch may be updated, never deleted
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['reliance_invalidation', 'reliance_review', 'reliance_watch_observation', 'reliance_event_unmatched'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION billing_append_only()', t || '_10_append_only', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION billing_append_only()', t || '_11_no_truncate', t);
  END LOOP;
END $$;
CREATE TRIGGER reliance_watch_10_no_delete BEFORE DELETE ON reliance_watch FOR EACH ROW EXECUTE FUNCTION billing_append_only();
CREATE TRIGGER reliance_watch_11_no_truncate BEFORE TRUNCATE ON reliance_watch FOR EACH STATEMENT EXECUTE FUNCTION billing_append_only();

-- privileges: read and insert; on `reliance_watch` also UPDATE of its own progress columns, for the roles that could update it
DO $$
DECLARE r record;
BEGIN
  REVOKE ALL ON reliance_invalidation, reliance_review, reliance_watch, reliance_watch_observation, reliance_event_unmatched FROM PUBLIC;
  FOR r IN
    SELECT c.relname AS tbl, a.grantee::regrole::text AS role, a.privilege_type AS priv
      FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.relnamespace = 'public'::regnamespace AND a.grantee <> c.relowner AND a.grantee <> 0 AND a.privilege_type NOT IN ('SELECT', 'INSERT')
       AND c.relname IN ('reliance_invalidation', 'reliance_review', 'reliance_watch', 'reliance_watch_observation', 'reliance_event_unmatched')
  LOOP
    EXECUTE format('REVOKE %s ON %I FROM %s', r.priv, r.tbl, r.role);
    IF r.tbl = 'reliance_watch' AND r.priv = 'UPDATE' THEN
      EXECUTE format('GRANT UPDATE ("nextAt", tries, "paymentState", "closedReason") ON reliance_watch TO %s', r.role);
    END IF;
  END LOOP;
END $$;

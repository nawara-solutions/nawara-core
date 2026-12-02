-- 0044 — payment-service: reliance INVALIDATION evidence and its monitoring (Core V2 R3-F2 M4b P2a; the Owner's GO of 2026-12-02, D4, D5, D7 for P2,
-- P2-C, P2-W; design Revision 17, Codex r4 NO FINDINGS; register PAY-19, EVT-11). DEVELOPMENT AND SIMULATION ONLY. Forward-only, additive: two new
-- tables, their guards, two NEW triggers on 0043's tables (none of 0043's own triggers, constraints, functions or grants is edited), a backfill of
-- the new watch table for existing reliances only. NOTHING READS THESE ROWS TO DECIDE: refunds, replacement, dispatch, finality, allocation,
-- disputes and reconciliation never join them, and no reliance outcome is ever written here.
--
--   * `payment_reliance_invalidation`: Payment stated, at `observedAt` (its database clock, never supplied, never back-dated), that a reliance's
--     statement no longer holds for one reason. At most one per (reliance, reason); never changed or withdrawn. `statedAt` is a time a source
--     states (a revocation's `revokedAt`, a certificate's `expiresAt`), copied as data, never the moment the reason took effect.
--   * `payment_reliance_watch`: the monitoring schedule of one reliance, the only mutable row: `active` (evaluated on schedule), `awaiting_outcome`
--     (no outcome by recordedAt + HORIZON: not evaluated, not closed), `closed` (final: the outcome is `abandoned`, or `used` and its HORIZON after
--     outcomeAcceptedAt has passed). An outcome never changes (0043), so `closed` can never meet a later outcome.
--   * A PAY-18 outcome first locks its reliance's watch row (BEFORE INSERT) and, if the watch was `awaiting_outcome`, reactivates it (AFTER INSERT):
--     the evaluator holds that same row from its fence to its commit, so an outcome and a horizon decision are serialized on one row.
--
-- HORIZON = 120 days (D5d, a SIMULATION DEFAULT, not a production retention or guarantee). Records survive the end of monitoring; nothing deletes.
-- LOCK ORDER: a watch row before its reliance (PAY-18: this BEFORE trigger, then 0043's foreign-key check); the evaluator never locks a reliance,
-- payment, attempt, authorization, fact or allocation row.

CREATE TABLE payment_reliance_invalidation (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "relianceId"  uuid NOT NULL REFERENCES payment_reliance (id),
  reason        text NOT NULL,
  detail        text NOT NULL,
  "statedAt"    timestamptz,
  "observedAt"  timestamptz NOT NULL,
  CONSTRAINT payment_reliance_invalidation_once UNIQUE ("relianceId", reason),
  CONSTRAINT payment_reliance_invalidation_reason CHECK (reason IN ('certificate_revoked', 'registry_ineligible', 'certificate_expired',
    'certificate_inconsistent', 'scope_changed', 'refund_evidence', 'refund_payout_verified')),
  CONSTRAINT payment_reliance_invalidation_detail CHECK (detail ~ '^[a-z][a-z0-9_]{0,63}$')
);

CREATE TABLE payment_reliance_watch (
  "relianceId"   uuid PRIMARY KEY REFERENCES payment_reliance (id),
  state          text NOT NULL DEFAULT 'active',
  "nextAt"       timestamptz NOT NULL,
  tries          integer NOT NULL DEFAULT 0,
  "closedAt"     timestamptz,
  "closedReason" text,
  CONSTRAINT payment_reliance_watch_state CHECK (state IN ('active', 'awaiting_outcome', 'closed')
    AND (state = 'closed') = ("closedReason" IS NOT NULL) AND ("closedReason" IS NULL) = ("closedAt" IS NULL)
    AND ("closedReason" IS NULL OR "closedReason" IN ('horizon', 'abandoned')) AND tries >= 0)
);
CREATE INDEX payment_reliance_watch_due_idx ON payment_reliance_watch ("nextAt", "relianceId") WHERE state = 'active';

-- ─────────────────────────────────────────────────────────────────────────────────────────────── backfill (existing reliances only; simulation rows)

INSERT INTO payment_reliance_watch ("relianceId", "nextAt") SELECT r.id, now() FROM payment_reliance r;

-- ─────────────────────────────────────────────────────────────────────────────────────────────── guards

-- the time is Payment's, never supplied; a reason is stated only while the reliance is monitored (its watch active) and never for an abandoned one
CREATE FUNCTION payment_reliance_invalidation_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW."observedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'payment_reliance_invalidation: the observation time is the database''s, never supplied' USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_invalidation_supplied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM payment_reliance_watch w WHERE w."relianceId" = NEW."relianceId" AND w.state = 'active')
     OR EXISTS (SELECT 1 FROM payment_reliance_outcome o WHERE o."relianceId" = NEW."relianceId" AND o.outcome = 'abandoned') THEN
    RAISE EXCEPTION 'payment_reliance_invalidation: % is not a monitored reliance', NEW."relianceId" USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_invalidation_monitored';
  END IF;
  NEW."observedAt" := clock_timestamp();
  RETURN NEW;
END $$;

-- a watch is created only with its reliance (same transaction), active and untried; afterwards: its reliance, its tries never go back, a closed
-- watch stays closed, and every state change is the one its reliance's outcome and the database's clock allow
CREATE FUNCTION payment_reliance_watch_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE o payment_reliance_outcome%ROWTYPE; recorded timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'active' OR NEW.tries <> 0 OR NEW."closedReason" IS NOT NULL OR NEW."closedAt" IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM payment_reliance r WHERE r.id = NEW."relianceId" AND r.xmin = pg_current_xact_id()::xid) THEN
      RAISE EXCEPTION 'payment_reliance_watch: only a new, active watch of a reliance this transaction records' USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_watch_insert';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state = 'closed' OR NEW."relianceId" <> OLD."relianceId" OR NEW.tries < OLD.tries THEN
    RAISE EXCEPTION 'payment_reliance_watch: a closed watch, its reliance and its tries never go back' USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_watch_immutable';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    SELECT * INTO o FROM payment_reliance_outcome WHERE "relianceId" = NEW."relianceId";
    SELECT r."recordedAt" INTO recorded FROM payment_reliance r WHERE r.id = NEW."relianceId";
    -- IS NOT TRUE: with no outcome, a comparison is NULL, and NULL never allows a transition
    IF (
         (NEW.state = 'awaiting_outcome' AND OLD.state = 'active' AND o."relianceId" IS NULL AND clock_timestamp() >= recorded + interval '120 days')
      OR (NEW.state = 'active' AND OLD.state = 'awaiting_outcome' AND o."relianceId" IS NOT NULL)
      OR (NEW.state = 'closed' AND NEW."closedReason" = 'abandoned' AND o.outcome = 'abandoned')
      OR (NEW.state = 'closed' AND NEW."closedReason" = 'horizon' AND o.outcome = 'used' AND clock_timestamp() >= o."outcomeAcceptedAt" + interval '120 days')) IS NOT TRUE THEN
      RAISE EXCEPTION 'payment_reliance_watch: % -> % is not allowed for this reliance''s outcome and time', OLD.state, NEW.state
        USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_watch_transition';
    END IF;
  ELSIF NEW."closedReason" IS DISTINCT FROM OLD."closedReason" THEN
    RAISE EXCEPTION 'payment_reliance_watch: a close reason changes only with the state' USING ERRCODE = '23514', CONSTRAINT = 'payment_reliance_watch_transition';
  END IF;
  NEW."closedAt" := CASE WHEN NEW.state = 'closed' THEN clock_timestamp() END;
  RETURN NEW;
END $$;

-- 0043's reliance gains its watch in the transaction that records it (P0's code is unchanged)
CREATE FUNCTION payment_reliance_watch_create() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO payment_reliance_watch ("relianceId", "nextAt") VALUES (NEW.id, clock_timestamp() + interval '15 minutes');
  RETURN NULL;
END $$;

-- PAY-18, BEFORE its row exists: the watch row first (the evaluator's fence row), so an outcome and a horizon decision never interleave
CREATE FUNCTION payment_reliance_outcome_watch_lock() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM 1 FROM payment_reliance_watch WHERE "relianceId" = NEW."relianceId" FOR UPDATE;
  RETURN NEW;
END $$;

-- PAY-18, AFTER its row exists: a watch that was waiting for an outcome is monitored again from now (its horizon is now the outcome's)
CREATE FUNCTION payment_reliance_outcome_watch_resume() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE payment_reliance_watch SET state = 'active', "nextAt" = clock_timestamp() WHERE "relianceId" = NEW."relianceId" AND state = 'awaiting_outcome';
  RETURN NULL;
END $$;

CREATE TRIGGER payment_reliance_invalidation_05_guard BEFORE INSERT ON payment_reliance_invalidation FOR EACH ROW EXECUTE FUNCTION payment_reliance_invalidation_guard();
CREATE TRIGGER payment_reliance_invalidation_10_append_only BEFORE UPDATE OR DELETE ON payment_reliance_invalidation FOR EACH ROW EXECUTE FUNCTION refund_append_only();
CREATE TRIGGER payment_reliance_invalidation_11_no_truncate BEFORE TRUNCATE ON payment_reliance_invalidation FOR EACH STATEMENT EXECUTE FUNCTION refund_append_only();
CREATE TRIGGER payment_reliance_watch_05_guard BEFORE INSERT OR UPDATE ON payment_reliance_watch FOR EACH ROW EXECUTE FUNCTION payment_reliance_watch_guard();
CREATE TRIGGER payment_reliance_watch_10_no_delete BEFORE DELETE ON payment_reliance_watch FOR EACH ROW EXECUTE FUNCTION refund_append_only();
CREATE TRIGGER payment_reliance_watch_11_no_truncate BEFORE TRUNCATE ON payment_reliance_watch FOR EACH STATEMENT EXECUTE FUNCTION refund_append_only();
CREATE TRIGGER payment_reliance_30_watch AFTER INSERT ON payment_reliance FOR EACH ROW EXECUTE FUNCTION payment_reliance_watch_create();
CREATE TRIGGER payment_reliance_outcome_01_watch_lock BEFORE INSERT ON payment_reliance_outcome FOR EACH ROW EXECUTE FUNCTION payment_reliance_outcome_watch_lock();
CREATE TRIGGER payment_reliance_outcome_30_watch_resume AFTER INSERT ON payment_reliance_outcome FOR EACH ROW EXECUTE FUNCTION payment_reliance_outcome_watch_resume();

-- ─────────────────────────────────────────────────────────────────────────────────────────────── privileges (0043's precedent)
-- read and insert; on the watch also UPDATE of its own progress columns, for the roles that could update it (PAY-18's row lock needs it too)

DO $$
DECLARE r record;
BEGIN
  REVOKE ALL ON payment_reliance_invalidation, payment_reliance_watch FROM PUBLIC;
  FOR r IN
    SELECT c.relname AS tbl, a.grantee::regrole::text AS role, a.privilege_type AS priv
      FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.relnamespace = 'public'::regnamespace AND a.grantee <> c.relowner AND a.grantee <> 0
       AND c.relname IN ('payment_reliance_invalidation', 'payment_reliance_watch') AND a.privilege_type NOT IN ('SELECT', 'INSERT')
  LOOP
    EXECUTE format('REVOKE %s ON %I FROM %s', r.priv, r.tbl, r.role);
    IF r.tbl = 'payment_reliance_watch' AND r.priv = 'UPDATE' THEN
      EXECUTE format('GRANT UPDATE (state, "nextAt", tries, "closedReason") ON payment_reliance_watch TO %s', r.role);
    END IF;
  END LOOP;
END $$;

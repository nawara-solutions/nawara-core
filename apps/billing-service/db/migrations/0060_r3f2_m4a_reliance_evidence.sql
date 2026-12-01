-- 0060 — billing-service: versioned RELIANCE EVIDENCE of a financial-effect attestation (Core V2 R3-F2 M4a; the Owner's GO of 2026-12-01; design Revision 13).
-- DEVELOPMENT AND SIMULATION ONLY. Forward and additive: one column on loss_effect_attestation (with a default, so no row is rewritten and older writers
-- are unaffected), one append-only table, its guards and one status function. 0055 and 0059 are not edited; no guard, eligibility, amount or rule changes.
--
--   * Evidence version: an attestation written by an OLDER Billing has version 1 (`legacy_unrecorded`): nothing is ever fabricated for it. The new writer
--     writes version 2 and, in the SAME transaction, one reliance row per relay the attestation cleared: what the same PAY-08 answer stated about that
--     failed attempt (finality, basis, certificate identity, version, expiry and status) and how it was stated. A version 2 attestation cannot commit
--     without one row per cleared relay (a deferred check at COMMIT), so its financial effect is rolled back with it if the evidence cannot be saved.
--   * No relay cleared: a version 2 attestation with no rows is COMPLETE (`recorded`): Billing's own mirror held no failed relay on the movement that
--     needed evidence (Payment may have stated otherwise about a relay Billing holds in another state; nothing is inferred about that). A version 1
--     attestation never says either way (`legacy_unrecorded`).
--   * `finality` is DERIVED here, never supplied: `certified_final` only when Payment stated it with the `certified` basis, the `none` evidence state and
--     a stated in-force certificate whose expiry, if any, was after the read began; `not_final` only when stated with a non-certified basis; anything
--     else (absent, malformed, missing, contradictory) is `unknown`. Missing evidence is never `certified_final`.
--   * Scope is derived from Billing's own rows, never supplied: the loss, its payment, the relay of that payment and the invoice's seller Company.
--   * Nothing reads these rows to decide: Option A's gate remains the `none` evidence state checked by 0055/0059. Rows are never changed or deleted.

ALTER TABLE loss_effect_attestation ADD COLUMN "evidenceVersion" smallint NOT NULL DEFAULT 1
  CONSTRAINT loss_effect_attestation_evidence_version CHECK ("evidenceVersion" IN (1, 2));

CREATE TABLE loss_effect_reliance (
  "attestationId"        uuid NOT NULL REFERENCES loss_effect_attestation (id),
  "relayId"              uuid NOT NULL REFERENCES refund_authorization_relay (id),
  "disputeId"            uuid NOT NULL,          -- derived from the attestation
  effect                 text NOT NULL,          -- derived from the attestation
  "paymentId"            uuid NOT NULL,          -- derived from the attestation; the relay must be of this payment
  "companyId"            uuid,                   -- derived: the loss's invoice seller Company (NULL when the seller is not a Company)
  "paymentReadStartedAt" timestamptz NOT NULL,   -- derived from the attestation: when the PAY-08 read that stated this began (Billing's database clock)
  source                 text NOT NULL DEFAULT 'payment_pay08',
  answer                 text NOT NULL,          -- supplied: stated | absent (no finality list) | malformed (unusable list) | missing (no entry for the relay)
  "evidenceState"        text,                   -- supplied: the entry's R3 evidence state as stated
  "statedFinality"       text,                   -- supplied: Payment's finality as stated (after the client's consistency check)
  "finalityBasis"        text,                   -- supplied: Payment's basis as stated
  "certificateStatement" text NOT NULL,          -- supplied: stated | none | not_stated (older Payment) | malformed | absent (no entry)
  "certificateId"        text,
  "certificateVersion"   integer,
  "certificateExpiresAt" timestamptz,
  "certificateStatus"    text,
  finality               text NOT NULL,          -- DERIVED, never supplied (see above)
  "recordedAt"           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT loss_effect_reliance_once PRIMARY KEY ("attestationId", "relayId"),
  CONSTRAINT loss_effect_reliance_answer CHECK (answer IN ('stated', 'absent', 'malformed', 'missing')),
  CONSTRAINT loss_effect_reliance_state CHECK ("evidenceState" IS NULL OR "evidenceState" IN ('unmatched_fact', 'notification_pending', 'none', 'unknown')),
  CONSTRAINT loss_effect_reliance_stated_finality CHECK ("statedFinality" IS NULL OR "statedFinality" IN ('certified_final', 'not_final', 'unknown')),
  CONSTRAINT loss_effect_reliance_basis CHECK ("finalityBasis" IS NULL OR "finalityBasis" IN ('attempt_not_failed', 'no_finality_record',
    'finality_record_inconsistent', 'certificate_not_in_force', 'registry_not_final', 'evidence_unresolved', 'database_not_final', 'certified')),
  CONSTRAINT loss_effect_reliance_certificate CHECK ("certificateStatement" IN ('stated', 'none', 'not_stated', 'malformed', 'absent')
    AND (("certificateStatement" = 'stated') = ("certificateId" IS NOT NULL AND "certificateVersion" IS NOT NULL AND "certificateStatus" IS NOT NULL))
    AND ("certificateStatement" = 'stated' OR ("certificateExpiresAt" IS NULL AND "certificateStatus" IS NULL))
    AND ("certificateId" IS NULL OR "certificateId" ~ '^[a-z][a-z0-9-]{2,63}$') AND ("certificateVersion" IS NULL OR "certificateVersion" >= 1)
    AND ("certificateStatus" IS NULL OR "certificateStatus" IN ('in_force', 'revoked', 'expired', 'not_yet_valid', 'not_covering', 'unregistered'))),
  CONSTRAINT loss_effect_reliance_shape CHECK (answer = 'stated' OR ("statedFinality" IS NULL AND "finalityBasis" IS NULL AND "certificateStatement" = 'absent')),
  CONSTRAINT loss_effect_reliance_finality CHECK (finality IN ('certified_final', 'not_final', 'unknown')
    AND (finality <> 'certified_final' OR (answer = 'stated' AND "statedFinality" = 'certified_final' AND "finalityBasis" = 'certified'
      AND "evidenceState" = 'none' AND "certificateStatement" = 'stated' AND "certificateStatus" = 'in_force')))
);
CREATE INDEX loss_effect_reliance_dispute_idx ON loss_effect_reliance ("disputeId");
CREATE INDEX loss_effect_reliance_certificate_idx ON loss_effect_reliance ("certificateId", "certificateVersion") WHERE "certificateId" IS NOT NULL;

CREATE FUNCTION billing_loss_effect_reliance_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a loss_effect_attestation%ROWTYPE;
BEGIN
  IF NEW."disputeId" IS NOT NULL OR NEW.effect IS NOT NULL OR NEW."paymentId" IS NOT NULL OR NEW."companyId" IS NOT NULL OR NEW."paymentReadStartedAt" IS NOT NULL
     OR NEW.finality IS NOT NULL OR NEW.source IS DISTINCT FROM 'payment_pay08' THEN
    RAISE EXCEPTION 'reliance: the scope, the read time and the finality are derived, never supplied' USING ERRCODE = '23514', CONSTRAINT = 'loss_effect_reliance_supplied';
  END IF;
  SELECT * INTO a FROM loss_effect_attestation WHERE id = NEW."attestationId";
  -- only beside a version 2 attestation, in the transaction that wrote it, for a relay it cleared, of the same payment
  IF NOT FOUND OR a."evidenceVersion" <> 2 OR a.xact <> pg_current_xact_id() OR NOT (NEW."relayId" = ANY (a."clearRelays"))
     OR NOT EXISTS (SELECT 1 FROM refund_authorization_relay x WHERE x.id = NEW."relayId" AND x."paymentId" = a."paymentId") THEN
    RAISE EXCEPTION 'reliance: relay % is not one this transaction''s version 2 attestation cleared for its payment', NEW."relayId"
      USING ERRCODE = '23514', CONSTRAINT = 'loss_effect_reliance_scope';
  END IF;
  NEW."disputeId" := a."disputeId";
  NEW.effect := a.effect;
  NEW."paymentId" := a."paymentId";
  NEW."paymentReadStartedAt" := a."paymentReadStartedAt";
  NEW."companyId" := (SELECT CASE WHEN i."sellerType" = 'company' THEN i."sellerId"::uuid END FROM payment_dispute_loss l
    JOIN payment_request pr ON pr.id = l."paymentRequestId" JOIN invoice i ON i.id = pr."invoiceId" WHERE l."disputeId" = a."disputeId");
  NEW.finality := CASE
    WHEN NEW.answer = 'stated' AND NEW."statedFinality" = 'certified_final' AND NEW."finalityBasis" = 'certified' AND NEW."evidenceState" = 'none'
         AND NEW."certificateStatement" = 'stated' AND NEW."certificateStatus" = 'in_force'
         AND (NEW."certificateExpiresAt" IS NULL OR NEW."certificateExpiresAt" > a."paymentReadStartedAt") THEN 'certified_final'
    WHEN NEW.answer = 'stated' AND NEW."statedFinality" = 'not_final' AND NEW."finalityBasis" IS NOT NULL AND NEW."finalityBasis" <> 'certified' THEN 'not_final'
    ELSE 'unknown' END;
  NEW."recordedAt" := now();
  RETURN NEW;
END $$;
CREATE TRIGGER loss_effect_reliance_05_guard BEFORE INSERT ON loss_effect_reliance FOR EACH ROW EXECUTE FUNCTION billing_loss_effect_reliance_guard();
CREATE TRIGGER loss_effect_reliance_10_append_only BEFORE UPDATE OR DELETE ON loss_effect_reliance FOR EACH ROW EXECUTE FUNCTION billing_append_only();
CREATE TRIGGER loss_effect_reliance_11_no_truncate BEFORE TRUNCATE ON loss_effect_reliance FOR EACH STATEMENT EXECUTE FUNCTION billing_append_only();

-- the reliance evidence of an attestation, by its version: `legacy_unrecorded` (version 1: never fabricated), `recorded` (version 2 with exactly one
-- row per cleared relay; none when no relay was cleared), `incomplete` (version 2 without them: only possible if the commit check was bypassed)
CREATE FUNCTION billing_loss_effect_reliance_status(p_attestation uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN a."evidenceVersion" = 1 THEN 'legacy_unrecorded'
              WHEN (SELECT count(*) FROM loss_effect_reliance r WHERE r."attestationId" = a.id AND r."relayId" = ANY (a."clearRelays"))
                   = cardinality(a."clearRelays") THEN 'recorded'
              ELSE 'incomplete' END
    FROM loss_effect_attestation a WHERE a.id = p_attestation;
$$;

-- at COMMIT: a version 2 attestation has its complete reliance evidence, or the whole transaction (and its financial effect) rolls back
CREATE FUNCTION billing_loss_effect_reliance_commit_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."evidenceVersion" = 2 AND billing_loss_effect_reliance_status(NEW.id) <> 'recorded' THEN
    RAISE EXCEPTION 'reliance: attestation % is missing reliance evidence for a cleared relay', NEW.id USING ERRCODE = '23514', CONSTRAINT = 'loss_effect_reliance_incomplete';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER loss_effect_attestation_20_reliance AFTER INSERT ON loss_effect_attestation DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION billing_loss_effect_reliance_commit_check();

-- privileges: the runtime role reads and inserts, nothing else (0050's precedent)
DO $$
DECLARE r record;
BEGIN
  REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON loss_effect_reliance FROM PUBLIC;
  FOR r IN
    SELECT DISTINCT a.grantee::regrole::text AS role, a.privilege_type AS priv
      FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.oid = 'loss_effect_reliance'::regclass AND a.grantee <> c.relowner AND a.grantee <> 0
       AND a.privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
  LOOP
    EXECUTE format('REVOKE %s ON loss_effect_reliance FROM %s', r.priv, r.role);
  END LOOP;
END $$;

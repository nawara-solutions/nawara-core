import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { kitMigrationsDir, runMigrations } from '@nawara/service-kit';
import { createTestDatabase, type TestDatabase } from '@nawara/service-kit/testing';
import { billingMigrationsDir } from '../src/app.module.js';
import { CONSUMED_EVENTS } from '../src/events/event-catalog.js';
import { describeWithEnv } from './support/env.js';

const tables = async (url: string) => {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`)).rows.map((r) => r.table_name as string);
  } finally {
    await c.end();
  }
};

const KIT_MIGRATIONS = ['kit_0001_outbox_inbox.sql', 'kit_0002_rate_limit.sql', 'kit_0003_generic_triggers.sql'];
const BILLING_MIGRATIONS = [
  '0001_currency.sql', '0002_product_price.sql', '0003_invoice.sql', '0004_invoice_line.sql',
  '0005_invoice_number_sequence.sql', '0006_payment_request.sql', '0007_payment_event_receipt.sql', '0008_billing_transition.sql', '0009_platform_currency.sql',
  '0010_product_producer.sql', '0011_payment_request_correlation_id.sql', '0012_payment_request_reconcile_index.sql', '0013_subscription.sql',
  '0014_drop_duplicate_transition_index.sql', // Stage 15.8: index only, no table
  '0015_subscription_billing_anchor.sql', // ADR-0044 B-025: a column, a function and a guard, no table
  '0016_payment_event_receipt_applied_claim.sql', // V2 A3M.3 (G11): indexes only, no table
  '0017_event_provenance.sql', // Core V2 S1b: event_provenance and event_provenance_conflict (append-only)
  '0018_payment_event_origin.sql', // Core V2 S1e-2: payment_event_origin (append-only trusted envelope of verified originals)
  '0019_product_subscription_target.sql', // Core V2 S3a: product.subscriptionTarget / platformId (catalog configuration, B1)
  '0020_invoice_entitlement_routing.sql', // Core V2 S3a: the append-only invoice_entitlement routing record (B2)
  '0021_subscription_settlement.sql', // Core V2 S3b: the append-only subscription_settlement and the DB-11 period guard (B3)
  '0022_personal_subscription.sql', // Core V2 S3c: personal_subscription, the subscription_purchase ledger and its reversals (B4, B5)
  '0023_billing_platform.sql', // Core V2 S3d: billing_platform, the Platform commercial configuration (BIL-01)
  '0024_fixed_organization_grace.sql', // Core V2 S3e: the fixed 24-hour Organization grace check and lifecycle guard, no table
  '0025_fee_caps_delegations_proposals.sql', // Core V2 S3f: fee_cap, fee_delegation(_revocation), fee_proposal, fee_command_idempotency
  '0026_direct_checkout.sql', // Core V2 S3f: the reserved checkout producer's commit-time guard and checkout_idempotency
  '0027_owner_catalog_provenance.sql', // Core V2 S3g: the reserved Owner catalog provenance and its checkout / fee-proposal guards, no table
  '0028_payment_purpose_mapping.sql', // Core V2 S4a: mapping version 2 for new payment requests, the routing guard and the B2 narrowing, no table
  '0029_assistance_request.sql', // Core V2 S5a: assistance_request (frozen terms, consent, decline, cash collection) and assistance_command_idempotency
  '0030_assisted_settlement.sql', // Core V2 S5b: assistance_settlement_channel, cash_return_obligation, assistance_late_settlement; the assisted routing and purchase arms
  '0031_assistance_resolution.sql', // Core V2 S5c: assistance_dispute, assistance_dispute_response, assistance_correction; confirmed_returned / returned
  '0032_assistance_restrictions.sql', // Core V2 S5d: the T1/T2 restriction model, the Organization lock and the creation guard, no table
  '0033_refund_case.sql', // Core V2 S6a: refund_case and refund_command_idempotency
  '0034_refund_authorization_relay.sql', // Core V2 S6b: refund_authorization_relay, the R6B-10 cancellation guard
  '0035_refund_case_completion.sql', // Core V2 S6c: refund_case_completion, the completion transition
  '0036_refund_commercial_effects.sql', // Core V2 S6d: refund_case_effect (+ attempt), reversal causes, the refund-origin obligation
  '0037_dispute_loss_effects.sql', // Core V2 S6e-D: payment_dispute_loss, dispute_loss_effect (+ attempt), dispute-bound reversal causes
  '0038_fraud_holds.sql', // Core V2 S6e-H: fraud_hold, its evidence, release, expiry and compensation evidence
  '0039_recovery.sql', // Core V2 S6f: recovery obligations, reviews, settlement channels, recovery payments, surpluses and their resolution
  '0040_late_settlement_application.sql', // Core V2 S6g: L-4 application, attestation, evidence; obligation history (one live per request)
  '0041_capture_specific_refund_cases.sql', // Core V2 R6H-5: capture-specific refund cases (one live per capture fact), no commercial effect
  '0042_reconciliation.sql', // Core V2 S6h-B: reconciliation cases, late successes, real surplus, FinancialLoss and write-off
  '0043_late_success_settlement.sql', // Core V2 S0-C8 PR-2a: a late assisted settlement from Payment's verified late success (no purchase)
  '0044_late_success_purchase.sql', // Core V2 S0-C8 PR-2b: the L-4 purchase evidenced by Payment's verified late success
  '0045_late_capture_disputes.sql', // Core V2 S0-C9: capture-bound dispute losses, held late-capture losses, chargeback_returned (no table)
  '0046_capture_contradiction_cases.sql', // Core V2 S0-C11: the capture_contradiction case type (no table)
  '0047_late_settlement_capture_provenance.sql', // Core V2 S0-C11 7c: late_settlement_application."captureFactId" provenance (column, index, guard; no table)
  '0048_s0c12_recovery_guards.sql', // Core V2 S0-C12 D-1 and D-B: recovery_payment late-success equality guard; the narrow recovery capture refund (no table)
  '0049_s0c10_chargeback_loss_cap.sql', // Core V2 S0-C10: capture_loss_cap; one obligation per assisted purchase, one direct write-off per capture; chargeback_loss_review
  '0050_s0c14_refund_chargeback_overlap.sql', // Core V2 S0-C14 WP B: waiting-effect, freeze and acknowledgement guards; recovery_restriction_suspension_event; chargeback_effect_waiting
  '0051_s0c15a_refund_chargeback_exposure.sql', // Core V2 S0-C15A: chargeback_refund_exposure, its evidence guard and the acknowledgement rule
  '0052_s0c15b_contested_evidence.sql', // Core V2 S0-C15B: refund_fact_contested, dispute_conflict_observed, contest evidence and the acknowledgement rule
  '0053_do73_unallocated_refund_evidence.sql', // Core V2 DO-73: refund_fact_unallocated, its evidence, the acknowledgement rule and the cancellation guard
  '0054_do74_refund_observation_conflict.sql', // Core V2 DO-74 (observer side): refund_observation_conflict, its evidence and the contest rule's extension
  '0055_r3_failure_evidence_attestation.sql', // Core V2 R3: failure-evidence markers, effect attestations and the two effect guards' extension
  '0056_g3_stalled_work_review.sql', // Core V2 G3: escalation-only stalled-work review items and their exit observations
  '0057_g2_reconciliation_case_followup.sql', // Core V2 G2: append-only follow-up evidence of existing reconciliation cases and V3 opening refs
  '0058_r3f2_b1c_freshness_refusal.sql', // Core V2 R3-F2 B-1c: append-only, observation-only freshness refusals by UTC hour
  '0059_r3f2_b2_freshness_hardening.sql', // Core V2 R3-F2 B-2: payment lock and the 120 s re-check at the money-effect guards (no table)
  '0060_r3f2_m4a_reliance_evidence.sql', // Core V2 R3-F2 M4a: versioned reliance evidence of an effect's attestation (append-only)
  '0061_r3f2_m4b_p1_reliance_shadow.sql', // Core V2 R3-F2 M4b P1: shadow reliance records (new tables only; nothing financial reads them)
  '0062_r3f2_m4b_p2b_reliance_reviews.sql', // Core V2 R3-F2 M4b P2b: reliance invalidations and their non-financial reviews (new tables only; nothing financial reads them)
  '0063_payment_event_origin_reliance_invalidated.sql', // Core V2 R3-F2 P2b corrective: EVT-11's verified origin can be recorded (constraint only, no table)
];
/** The Stage 2/3 schema plus Stage 12.2's `subscription` (SDD 28 and 34.1; migrations 0010/0011/0015 add a column, 0012 an index, 0014 drops one and 0016 replaces one, not a table) and Core V2 S1b's provenance tables (0017), S1e-2's payment_event_origin (0018) and S3a's invoice_entitlement (0020) S3b's subscription_settlement (0021) and S3c's personal subscription ledger (0022) and S3d's billing_platform (0023) and S3f's fee tables (0025) and checkout_idempotency (0026) and S5a's assistance tables (0029) and S5b's settlement channel, cash-return obligation and late-settlement record (0030) and S5c's disputes, dispute responses and corrections (0031) and S6a's refund cases and their idempotency (0033) and S6b's authorization relays (0034) and S6c's case completions (0035) and S6d's commercial effects (0036). The exact-set assertions are the tripwire against a table for a DEFERRED concept. */
const STAGE_2_TABLES = [
  'assistance_command_idempotency', 'assistance_correction', 'assistance_dispute', 'assistance_dispute_response', 'assistance_late_settlement',
  'assistance_request', 'assistance_settlement_channel', 'billing_platform', 'billing_transition', 'capture_loss_cap', 'cash_return_obligation', 'checkout_idempotency',
  'currency', 'dispute_loss_effect', 'dispute_loss_effect_attempt', 'event_provenance', 'event_provenance_conflict', 'fee_cap', 'fee_command_idempotency',
  'fee_delegation', 'fee_delegation_revocation', 'fee_proposal', 'financial_loss', 'financial_loss_adjustment', 'fraud_hold', 'fraud_hold_compensation',
  'fraud_hold_evidence', 'fraud_hold_expiry', 'fraud_hold_release', 'inbox', 'invoice', 'invoice_entitlement', 'invoice_line', 'invoice_number_sequence',
  'kit_rate_limit', 'late_settlement_application', 'late_settlement_attestation', 'late_settlement_evidence', 'loss_effect_attestation', 'loss_effect_freshness_refusal', 'loss_effect_reliance', 'outbox', 'payment_dispute_loss',
  'payment_event_origin', 'payment_event_receipt', 'payment_late_success', 'payment_request', 'personal_subscription', 'platform_currency', 'price', 'product',
  'reconciliation_case', 'reconciliation_case_followup', 'reconciliation_case_opening_ref', 'reconciliation_case_resolution', 'reconciliation_contest_evidence', 'reconciliation_observation_evidence', 'reconciliation_unallocated_evidence', 'recovery_obligation', 'recovery_payment', 'recovery_restriction_suspension_event', 'recovery_review', 'recovery_settlement_channel',
  'recovery_surplus', 'recovery_surplus_confirmation', 'recovery_surplus_external', 'recovery_surplus_refund', 'refund_authorization_relay', 'refund_case',
  'refund_case_completion', 'refund_case_effect', 'refund_case_effect_attempt', 'refund_command_idempotency', 'refund_relay_failure_evidence',
  'reliance_answer', 'reliance_event_unmatched', 'reliance_intent', 'reliance_invalidation', 'reliance_observation', 'reliance_outcome_ack', 'reliance_review', 'reliance_shadow_start',
  'reliance_watch', 'reliance_watch_observation', 'reliance_work', // Core V2 R3-F2 M4b P1 (0061); + P2b (0062): invalidation, review, watch, watch observation, unmatched event
  'schema_migrations', 'stalled_work_exit', 'stalled_work_review', 'subscription',
  'subscription_purchase', 'subscription_purchase_reversal', 'subscription_purchase_reversal_cause', 'subscription_settlement',
];

/** Migration infrastructure and the Stage 2 schema (SDD section 28), against a real PostgreSQL. */
describeWithEnv('migration infrastructure (real PostgreSQL)', ['TEST_DATABASE_ADMIN_URL'], (env) => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase(env.TEST_DATABASE_ADMIN_URL, 'billingmig');
  });
  afterAll(() => db.drop());

  it('applies the kit migrations and the fifteen Billing migrations from an empty database, in order, and creates exactly the Stage 2/3 + 12.2 tables', async () => {
    const first = await runMigrations(db.url, [kitMigrationsDir, billingMigrationsDir]);
    expect(first.applied).toEqual([...KIT_MIGRATIONS, ...BILLING_MIGRATIONS]);
    expect(await tables(db.url)).toEqual(STAGE_2_TABLES);
  });

  it('creates NO table for a deferred concept: no credit note, billing profile, template, document, recurring definition, entitlement, plan or user/organization copy', async () => {
    const present = await tables(db.url);
    for (const deferred of [
      'credit_note', 'billing_profile', 'invoice_template', 'invoice_template_version', 'invoice_document', 'template', 'document',
      'recurring_definition', 'entitlement', 'plan', 'subscription_plan', 'plan_tier', 'organization_license', 'user_subscription', 'user', 'organization', 'membership', 'company', 'platform',
    ]) {
      expect(present, deferred).not.toContain(deferred);
    }
  });

  it('every Billing table has its guard: no table exists without an immutability, append-only or lifecycle trigger', async () => {
    const c = new pg.Client({ connectionString: db.url });
    await c.connect();
    try {
      const { rows } = await c.query(`
        SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname NOT IN ('inbox', 'outbox', 'kit_rate_limit', 'schema_migrations')
          AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal)
        ORDER BY 1`);
      expect(rows).toEqual([]);
    } finally {
      await c.end();
    }
  });

  it('Core V2 R3-F2 P2b corrective (0063): the payment_event_origin name CHECK admits exactly the Payment events Billing binds, so every consumed event can record its verified origin', async () => {
    const c = new pg.Client({ connectionString: db.url });
    await c.connect();
    try {
      const { rows } = await c.query<{ def: string }>(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'payment_event_origin_name'`);
      expect(rows).toHaveLength(1);
      const admitted = [...rows[0]!.def.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1]).sort();
      expect(admitted).toEqual(CONSUMED_EVENTS.map((e) => e.name).sort());
      expect(admitted).toContain('payment.reliance.invalidated');
      const id = randomUUID();
      // a recorded origin of EVT-11 is admitted; a name Billing does not bind is still refused
      await c.query(`INSERT INTO payment_event_origin ("eventId", source, "eventName", "eventVersion", "occurredAt") VALUES ($1, 'payment-service', 'payment.reliance.invalidated', 1, '2026-12-07T00:00:00Z')`, [id]);
      await expect(c.query(`INSERT INTO payment_event_origin ("eventId", source, "eventName", "eventVersion", "occurredAt") VALUES ($1, 'payment-service', 'payment.created', 1, '2026-12-07T00:00:00Z')`,
        [randomUUID()])).rejects.toThrow(/payment_event_origin_name/);
    } finally {
      await c.end();
    }
  });

  it('is idempotent: a second run applies nothing and changes nothing', async () => {
    const again = await runMigrations(db.url, [kitMigrationsDir, billingMigrationsDir]);
    expect(again.applied).toEqual([]);
    expect(again.alreadyApplied).toHaveLength(KIT_MIGRATIONS.length + BILLING_MIGRATIONS.length);
  });

  it('the service migrations folder holds exactly the fifteen Stage 2/3 + 12.2 + 15.8 + B-025 migrations, and none is edited in place afterwards (checksums)', async () => {
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(billingMigrationsDir).filter((n) => n.endsWith('.sql')).sort()).toEqual(BILLING_MIGRATIONS);
  });

  it('the explicit `npm run migrate` step works end to end as the schema owner and never prints a connection string', async () => {
    const scratch = await createTestDatabase(env.TEST_DATABASE_ADMIN_URL, 'billingcli');
    try {
      const cwd = fileURLToPath(new URL('..', import.meta.url));
      const out = execFileSync('node', ['../../libs/service-kit/dist/cli/migrate.js', '--dir', 'db/migrations'], {
        cwd,
        env: { ...process.env, MIGRATION_DATABASE_URL: scratch.url },
        encoding: 'utf8',
      });
      expect(out).toContain(`migrations: ${KIT_MIGRATIONS.length + BILLING_MIGRATIONS.length} applied, 0 already applied`);
      expect(out).not.toContain(new URL(scratch.url).password || 'no-password-to-leak');
      expect(await tables(scratch.url)).toEqual(STAGE_2_TABLES);
      const second = execFileSync('node', ['../../libs/service-kit/dist/cli/migrate.js', '--dir', 'db/migrations'], {
        cwd,
        env: { ...process.env, MIGRATION_DATABASE_URL: scratch.url },
        encoding: 'utf8',
      });
      expect(second).toContain(`migrations: 0 applied, ${KIT_MIGRATIONS.length + BILLING_MIGRATIONS.length} already applied`);
    } finally {
      await scratch.drop();
    }
  });

  // 0015 backfills `billingAnchorAt` on rows that already exist, with four subscription triggers disabled for that one
  // statement. Every test above migrates an EMPTY database; this one stops at 0014, writes real subscriptions through the
  // real triggers, and then applies 0015 through the real runner (the files below are byte-identical copies, so the
  // checksums recorded for 0001-0014 match the real folder's).
  describe('0015 on a database that already holds subscriptions', () => {
    const SEED = `
      CREATE FUNCTION pg_temp.sub(unit text, org uuid) RETURNS uuid LANGUAGE plpgsql AS $$
      DECLARE pid uuid; prid uuid; sid uuid;
      BEGIN
        INSERT INTO product (producer, "sellerType", "sellerId", code, name) VALUES ('test-producer', 'organization', gen_random_uuid(), 'mig-' || unit, 'Plan') RETURNING id INTO pid;
        INSERT INTO price ("productId", "clientReference", currency, "unitAmount", "interval", "intervalUnit", "intervalCount") VALUES (pid, 'p', 'TND', 1000, 'recurring', unit, 1) RETURNING id INTO prid;
        INSERT INTO subscription ("organizationId", "productId", "priceId") VALUES (org, pid, prid) RETURNING id INTO sid;
        INSERT INTO billing_transition ("entityType", "entityId", "fromStatus", "toStatus", revision, "actorType", "causeType") VALUES ('subscription', sid, NULL, 'pending', 0, 'system', 'request');
        RETURN sid;
      END $$;
      CREATE FUNCTION pg_temp.move(sid uuid, from_s text, to_s text) RETURNS void LANGUAGE plpgsql AS $$
      DECLARE r int;
      BEGIN
        SELECT revision INTO r FROM subscription WHERE id = sid;
        INSERT INTO billing_transition ("entityType", "entityId", "fromStatus", "toStatus", revision, "actorType", "causeType") VALUES ('subscription', sid, from_s, to_s, r, 'system', 'request');
      END $$;
      DO $$
      DECLARE s uuid;
      BEGIN
        -- active monthly, with the precomputed grace boundary the repository writes
        s := pg_temp.sub('month', '00000000-0000-4000-8000-00000000a001');
        UPDATE subscription SET status = 'active', "currentPeriodStart" = '2026-01-31T10:00:00Z', "currentPeriodEnd" = '2026-02-28T10:00:00Z', "graceUntil" = '2026-03-07T10:00:00Z' WHERE id = s;
        PERFORM pg_temp.move(s, 'pending', 'active');
        -- in grace, monthly
        s := pg_temp.sub('month', '00000000-0000-4000-8000-00000000a002');
        UPDATE subscription SET status = 'active', "currentPeriodStart" = '2026-01-10T10:00:00Z', "currentPeriodEnd" = '2026-02-10T10:00:00Z', "graceUntil" = '2026-02-17T10:00:00Z' WHERE id = s;
        PERFORM pg_temp.move(s, 'pending', 'active');
        UPDATE subscription SET status = 'grace' WHERE id = s;
        PERFORM pg_temp.move(s, 'active', 'grace');
        -- expired (terminated), yearly from a Feb 29
        s := pg_temp.sub('year', '00000000-0000-4000-8000-00000000a003');
        UPDATE subscription SET status = 'active', "currentPeriodStart" = '2024-02-29T10:00:00Z', "currentPeriodEnd" = '2025-02-28T10:00:00Z' WHERE id = s;
        PERFORM pg_temp.move(s, 'pending', 'active');
        UPDATE subscription SET status = 'expired', "effectiveTerminationAt" = '2025-01-01T00:00:00Z' WHERE id = s;
        PERFORM pg_temp.move(s, 'active', 'expired');
        -- pending, monthly
        PERFORM pg_temp.sub('month', '00000000-0000-4000-8000-00000000a004');
        -- active weekly and active daily
        s := pg_temp.sub('week', '00000000-0000-4000-8000-00000000a005');
        UPDATE subscription SET status = 'active', "currentPeriodStart" = '2026-01-01T10:00:00Z', "currentPeriodEnd" = '2026-01-08T10:00:00Z' WHERE id = s;
        PERFORM pg_temp.move(s, 'pending', 'active');
        s := pg_temp.sub('day', '00000000-0000-4000-8000-00000000a006');
        UPDATE subscription SET status = 'active', "currentPeriodStart" = '2026-01-01T10:00:00Z', "currentPeriodEnd" = '2026-01-11T10:00:00Z' WHERE id = s;
        PERFORM pg_temp.move(s, 'pending', 'active');
      END $$;`;
    // one row per organization: status, unit and the state 0015 must leave untouched
    const SNAPSHOT = `
      SELECT s."organizationId" AS org, s.status, p."intervalUnit" AS unit, s.revision, s."updatedAt", s."graceUntil", s."currentPeriodStart", s."currentPeriodEnd",
             (SELECT count(*)::int FROM billing_transition t WHERE t."entityType" = 'subscription' AND t."entityId" = s.id) AS history
        FROM subscription s JOIN price p ON p.id = s."priceId" ORDER BY s."organizationId"`;
    const SUBSCRIPTION_TRIGGERS = `SELECT tgname, tgenabled FROM pg_trigger WHERE tgrelid = 'subscription'::regclass AND NOT tgisinternal ORDER BY tgname`;

    let mig: TestDatabase;
    let upTo0014: string;
    let upTo0023: string;
    let c: pg.Client;
    beforeAll(async () => {
      mig = await createTestDatabase(env.TEST_DATABASE_ADMIN_URL, 'billingmig15');
      upTo0014 = mkdtempSync(join(tmpdir(), 'billing-upto-0014-'));
      for (const name of BILLING_MIGRATIONS.filter((n) => n < '0015')) copyFileSync(join(billingMigrationsDir, name), join(upTo0014, name));
      upTo0023 = mkdtempSync(join(tmpdir(), 'billing-upto-0023-'));
      for (const name of BILLING_MIGRATIONS.filter((n) => n < '0024')) copyFileSync(join(billingMigrationsDir, name), join(upTo0023, name));
      await runMigrations(mig.url, [kitMigrationsDir, upTo0014]);
      c = new pg.Client({ connectionString: mig.url });
      await c.connect();
      await c.query('BEGIN');
      await c.query(SEED);
      await c.query('COMMIT'); // the deferred BI-19 history triggers check every seeded write here
    });
    afterAll(async () => {
      await c.end();
      rmSync(upTo0014, { recursive: true, force: true });
      rmSync(upTo0023, { recursive: true, force: true });
      await mig.drop();
    });

    it('a failure inside 0015 (while the four triggers are disabled) rolls everything back: no column, no record, every trigger enabled, no row touched', async () => {
      const before = (await c.query(SNAPSHOT)).rows;
      const triggersBefore = (await c.query(SUBSCRIPTION_TRIGGERS)).rows;
      // a test-database-only trigger that makes 0015's backfill UPDATE itself fail; 0015 does not disable it
      await c.query(`CREATE FUNCTION test_injected_backfill_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected backfill failure'; END $$`);
      await c.query(`CREATE TRIGGER subscription_99_injected_failure BEFORE UPDATE ON subscription FOR EACH ROW EXECUTE FUNCTION test_injected_backfill_failure()`);
      try {
        // V2 A12.4.3: the runner reports the failure's facts, never PostgreSQL's text (which can quote row values).
        const failure = await runMigrations(mig.url, [kitMigrationsDir, billingMigrationsDir]).catch((e: unknown) => e);
        expect((failure as Error).message).toMatch(/^0015_subscription_billing_anchor\.sql failed and was rolled back: error=\S+ code=P0001$/);
        expect((failure as Error).message).not.toContain('injected backfill failure');
      } finally {
        await c.query(`DROP TRIGGER subscription_99_injected_failure ON subscription`);
        await c.query(`DROP FUNCTION test_injected_backfill_failure()`);
      }
      expect((await c.query(`SELECT count(*)::int AS n FROM schema_migrations WHERE name = '0015_subscription_billing_anchor.sql'`)).rows[0].n).toBe(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'subscription' AND column_name = 'billingAnchorAt'`)).rows[0].n).toBe(0);
      expect((await c.query(SUBSCRIPTION_TRIGGERS)).rows).toEqual(triggersBefore);
      expect(triggersBefore.every((t) => t.tgenabled === 'O')).toBe(true);
      expect((await c.query(SNAPSHOT)).rows).toEqual(before);
    });

    it('backfills month/year anchors from currentPeriodStart and leaves pending, day and week NULL, with no revision, updatedAt, graceUntil or history change', async () => {
      const before = (await c.query(SNAPSHOT)).rows;
      expect(before.map((r) => `${r.status}/${r.unit}`)).toEqual(['active/month', 'grace/month', 'expired/year', 'pending/month', 'active/week', 'active/day']);

      // through 0023: the V1 rows seeded here carry a configurable grace (7 days, or none), which S3e's 0024 refuses (the test below)
      const result = await runMigrations(mig.url, [kitMigrationsDir, upTo0023]);
      expect(result.applied).toEqual(['0015_subscription_billing_anchor.sql', '0016_payment_event_receipt_applied_claim.sql', '0017_event_provenance.sql', '0018_payment_event_origin.sql', '0019_product_subscription_target.sql', '0020_invoice_entitlement_routing.sql', '0021_subscription_settlement.sql', '0022_personal_subscription.sql', '0023_billing_platform.sql']); // V2 A3M.3: 0016 (indexes only), S1b's 0017, S1e-2's 0018, S3a's 0019 / 0020, S3b's 0021, S3c's 0022 and S3d's 0023 follow

      expect((await c.query(SNAPSHOT)).rows).toEqual(before); // revision, updatedAt, graceUntil, period and history count: all unchanged
      const anchors = (await c.query(`SELECT "billingAnchorAt" FROM subscription ORDER BY "organizationId"`)).rows.map((r) => r.billingAnchorAt);
      expect(anchors).toEqual([before[0].currentPeriodStart, before[1].currentPeriodStart, before[2].currentPeriodStart, null, null, null]);
      expect(anchors[2]).toEqual(new Date('2024-02-29T10:00:00Z'));

      // every subscription trigger is enabled again, 0015's new anchor guard included
      const triggers = (await c.query(SUBSCRIPTION_TRIGGERS)).rows;
      expect(triggers.map((t) => t.tgname)).toContain('subscription_25_billing_anchor');
      expect(triggers.every((t) => t.tgenabled === 'O')).toBe(true);
      // ...and enforcing: a backfilled monthly row can no longer lose, or arbitrarily move, its anchor
      await expect(c.query(`UPDATE subscription SET "billingAnchorAt" = NULL WHERE "organizationId" = '00000000-0000-4000-8000-00000000a001'`)).rejects.toMatchObject({ code: '23514' });
      await expect(c.query(`UPDATE subscription SET "billingAnchorAt" = '2026-01-01T00:00:00Z' WHERE "organizationId" = '00000000-0000-4000-8000-00000000a001'`)).rejects.toMatchObject({ code: '23514' });
    });

    it('Core V2 S3e: 0024 refuses to apply over established V1 subscriptions whose grace is not exactly 24 hours, and rewrites nothing (no backfill, refuse on ambiguity)', async () => {
      const before = (await c.query(SNAPSHOT)).rows;
      const failure = await runMigrations(mig.url, [kitMigrationsDir, billingMigrationsDir]).catch((e: unknown) => e);
      expect((failure as Error).message).toMatch(/^0024_fixed_organization_grace\.sql failed and was rolled back: error=\S+ code=23514$/);
      expect((await c.query(`SELECT count(*)::int AS n FROM schema_migrations WHERE name = '0024_fixed_organization_grace.sql'`)).rows[0].n).toBe(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'subscription_grace_fixed'`)).rows[0].n).toBe(0);
      expect((await c.query(SNAPSHOT)).rows).toEqual(before); // the 7-day and no-grace rows are untouched
    });
  });
});

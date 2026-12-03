# payment-service

Answers: **how was an obligation paid, by which method, and what is the payment state?** See
[`docs/sdd/payment-service.md`](../../docs/sdd/payment-service.md) for the full design (data model,
state machines, idempotency, authorization, events) and
[`docs/architecture/financial-architecture.md`](../../docs/architecture/financial-architecture.md)
for how it fits alongside billing-service and accounting-service. It is **not** the billing or
accounting system: it never decides what is owed and keeps no ledger.

## Caller admission (Stage 21.C.2, ADR-0052; ADR-0042 AD-2 and Amendment 3)

- `PAYMENT_SERVICE_POLICY` (the kit caller-policy mechanism, deny by default) names each registered caller's operations and
  `allowedPlatforms`. The approved V1 content: `billing-service` with `payment.create`, `payment.read` and `payment.cancel` only.
  `auth-service` has no Payment authority. No service may start or sync an attempt (payer-only routes).
- An Organization named on a create is verified through Organization Service's reference read (`ORGANIZATION_SERVICE_URL`,
  `ORGANIZATION_REFERENCE_TOKEN`, required in production) and must be in the caller's Platforms: otherwise `403
  organization_not_permitted`; if it cannot be verified (before the 21.x cutover it cannot), `503 hierarchy_unavailable` and nothing is
  written. A replay is answered from the stored payment. `ORGANIZATION_REFERENCE_FIXTURE` is non-production only.
- **Organization payers (Core V2 S4e, register PAY-03 F; Owner A-1 to A-7).** `assisted_settlement` / `recovery_settlement` with an
  Organization payer need the default-denied operation `payment.create.organization_payer` (never implied by `payment.create`; refused in
  production configuration; no configured producer holds it, so the capability is inactive until S5b / S6f and a separate Owner decision).
  **Core V2 S5b (Owner E-2, PAY-03 G):** the grant is purpose-bound. `assisted_settlement` needs exactly `payment.create.assisted_settlement`,
  which only `billing-service` may hold, in non-production configuration only. **Core V2 S6f (Owner R6F-2):** `recovery_settlement` likewise
  needs exactly `payment.create.recovery_settlement` (only `billing-service`, non-production configuration only); the broad operation admits
  neither purpose any more and stays default-denied. A captured `recovery_settlement` payment is refundable in full (reason `recovery_surplus`,
  migration `0020`; Billing refunds only an entirely-surplus one), and `refund.case_completed` may carry that purpose.
  The payer is the payment's `organizationId`. Its attempts are started and synced, and its payments read, only by an **Organization actor**:
  an ordinary member whom Auth's live `/auth/me` shows active with an `active` administrator membership in that Organization, on the
  Organization's authoritative Platform (the reference read). Everyone else gets the collapsed `404`; Auth or the reference unavailable is
  `503`. Active Organizations only: V-5 and OD-R6a stay open.

## Status: Phase 1 (technical foundation)

Gateway-settlement lifecycle only. No cash, no refunds — see the SDD's "Implementation readiness
gate" (section 22) and the `[B]`-gated decisions below. **Not production-ready**: no real gateway,
no production traffic can reach any of this (the test provider refuses to start when
`NODE_ENV=production`), and several `[B]` decisions remain open.

### Implemented in Phase 1

- Service foundation on `@nawara/service-kit`: configuration, database connection/migration wiring,
  `/health`/`/ready` (readiness is the database and migrations; since V2 A3M.3 it never depends on the broker: events wait in the
  outbox while RabbitMQ is unavailable, S21-5), service-token authentication, a combined service-token-or-user guard, the event
  bus (RabbitMQ by configuration and **required when `NODE_ENV=production`**; the in-memory bus is for development and tests only), a generic rate limiter, OpenAPI at
  `/payment/docs` (basic auth, unmounted unless a password is configured), and raw-body capture for
  the webhook route (Nest's `rawBody: true`, no kit change needed).
- Schema: `currency`, `payment`, `payment_attempt`, `idempotency_key`, `webhook_event` — financial
  invariants FI-01, FI-02, FI-03, FI-04, FI-09, FI-11 and the late-success edge of FI-12 enforced at
  the database level (CHECK constraints, immutability and state-transition triggers), not just in
  application code.
- Payment lifecycle: `created → pending → succeeded/failed → created (retry) → expired`, natural-key
  idempotency on `(producer, paymentRequestId)`, header-based idempotency for attempts.
- Endpoints 1, 2, 3, 4, 5, 9 of SDD section 9: create/get a payment, start/sync an attempt, provider
  webhooks, cancel (Stage 4: producer-only, `Idempotency-Key` required, refuses a terminal state or
  an open attempt with `payment_has_open_attempt`).
- The deterministic test provider (`success`, `failure`, `retry`, `timeout_before_accept`,
  `timeout_after_accept`, plus signature verification), the provider port, and three background jobs
  (`AttemptResolver`, `WebhookRetrier`, `ExpirySweeper`) with the same start/stop shape as the kit's
  `OutboxRelay`.
- **The `simulation` provider (Core V2 S4f, register PAY-14; OD-06 F-S1 to F-S7):** beside `test`, never in production (startup is
  refused; its routes are not mounted; its service refuses if reached). Payers cannot choose its outcomes: `providerOptions` is refused
  (`422 provider_options_not_accepted`) and, when it is enabled, it is the server's default provider while the test provider must be off.
  An authorized harness caller holding `payment.simulation.resolve` **alone** (granting it is refused unless the provider is enabled)
  instructs it through `POST /payment/simulation/payments/:paymentId/initiation` (`accepted | ambiguous | rejected`),
  `POST /payment/simulation/payments/:paymentId/attempts/:attemptId/outcomes` (`succeeded | amount_mismatch | failed | expired |
  no_record | pending`, delivered `immediate` or `held`) and `POST /payment/simulation/commands/:commandId/deliver` (delayed, duplicate,
  out-of-order delivery). A command only changes the simulated provider's own append-only records (`simulation_provider_command`, migration
  0015): Payment learns through the ordinary path, a notification signed with `PAYMENT_SIMULATION_WEBHOOK_SECRET` and verified by the
  webhook pipeline, or the status read, so a command is never itself a settlement fact. Money, currency and the provider transaction are
  derived from Payment's rows. Each `commandId` is a stable identity: an identical replay answers `200` (`Idempotent-Replayed`) and changes
  nothing; other content under it is `409 simulation_command_conflict`. A provider session expiry (`expired`) is now an evidence class of
  the shared pipeline: a submitted attempt expires definitively.
- **Refund attempts (Core V2 S6b, register PAY-07, PAY-08; ADR-0067 decisions 3 to 7; the Owner's R6B-1 to R6B-10), DEVELOPMENT AND
  SIMULATION ONLY** (`src/refunds/`, migration 0017). Mounted only where `PAYMENT_SERVICE_POLICY` grants `payment.refund.create` (to
  `billing-service` alone; production configuration refuses it, and then nothing is mounted). `POST /payment/payments/:paymentId/refunds`
  (`Idempotency-Key`, class M; the fingerprint never covers the secret) `{refundAttemptId, refundCaseId, amount, currency, reason,
  legalOverride, receiptSecret}`: Payment verifies the payment itself (succeeded, `gateway`, a Company seller, a refundable purpose,
  `liveMode=false`, exactly one uncontested S4d capture fact of the full amount, the full amount and currency, no refund fact and no other
  attempt that may still refund, no dispute exposure), commits the durable intent (the attempt id is the receipt `consumeRef` and the
  provider idempotency key; the attempt is bound to its receipt by a digest, never the secret), consumes the receipt at Auth (AUTH-02, with
  `AUTH_SERVICE_TOKEN`), then commits `authorized` with Auth's approver. Only Auth's definitive answers end an authorization
  (`receipt_invalid` / `receipt_binding_invalid` → `authorization_refused`, `receipt_expired` → `authorization_expired`); anything else
  stays `authorization_pending` (503 `refund_authorization_unresolved`), recovered by the same receipt or by the worker's AUTH-03 lookup; no
  expiry margin is invented. A refusal before any attempt is permanent for that id (`refund_attempt_refusal`). The `RefundWorker` dispatches
  with the stable key (`dispatching` is durable before the call), resends an `unknown` refund only with the same key, never fails one on "no
  record", and applies provider evidence: a verified refund is first an immutable `provider_transaction_fact` of kind `refund`; only a fact of
  exactly the full amount succeeds the attempt, anything else is `discrepancy`; a provider-confirmed failure is `failed`. `GET
  /payment/payments/:paymentId/refunds` (PAY-08): the producer (with its refusals) or the payer. Audit `refund_attempt.authorized`,
  `.failed`, `.succeeded` (version 1, no scope; the approver stays on Payment's row). **Core V2 S6c** (migration 0018,
  `src/refunds/refund-allocation.service.ts`): each authorization's verified refund facts are allocated (FC-2: cumulative, excess kept,
  contested or foreign-currency facts blocked, technical failures retried with backoff) and, at the approved amount, the authorization is
  completed once with `refund.case_completed` in the outbox and audit `refund_authorization.completed`; a completed case refuses every new
  attempt (`409 refund_case_completed`). No reversal (S6d). The simulation provider gains refunds: `POST /payment/simulation/payments/:paymentId/refund-dispatch-plan`
  (`accepted | ambiguous | rejected`), `POST /payment/simulation/refunds/:refundAttemptId/outcomes` (`succeeded | amount_mismatch | failed |
  no_record | pending`, `immediate | held`) and `POST /payment/simulation/refund-commands/:commandId/deliver`, under the same harness
  authority; refund outcomes reach Payment only through the signed notification or the status read.
- **Payment disputes (Core V2 S6e-D; register PAY-09 to PAY-11, EVT-03; the Owner's R6E-1 to R6E-6, R6E-8, R6E-9) — DEVELOPMENT AND SIMULATION
  ONLY** (`src/disputes/`, migration 0019; mounted exactly where refunds are). Signed `payment.dispute.opened | won | lost` notifications,
  through the same webhook pipeline, record a `payment_dispute` (unique `(provider, providerDisputeId)`, bound to the verified capture, in the
  provider's stated exposure, `open → won | lost` once) and keep every observation (`applied`, `duplicate`, or a `conflict` preserved for
  S6h: a contradictory terminal outcome, another exposure or chargeback for the same dispute, an unverified capture). A loss moves money only
  as a verified `chargeback` fact the provider reports with it (or later), linked once. Refund admission reads this exposure under the payment
  lock (an open dispute or a chargeback: `409 refund_dispute_open`; a conflict or a loss without its chargeback: `503`, nothing written;
  attempts in flight continue). Owner routes (live `/auth/grants`): `GET /payment/admin/disputes[/:id]`, `POST …/:id/evidence`
  `{grantId, fileId}` (File's `dispute_evidence` grant for exactly this dispute; `FILE_SERVICE_URL`/`FILE_SERVICE_TOKEN`) and `POST
  …/:id/decision` `{decision, receiptSecret}` (an Auth `dispute_decision` receipt, consumed once; the provider still decides the outcome).
  Producer reads (`payment.read`): `GET /payment/payments/:id/dispute-exposure` and `GET /payment/disputes/losses`. Events
  `payment.dispute.opened` / `payment.dispute.lost` (v1, outbox); audit `payment_dispute.opened`, `.closed`, `.evidence_added`, `.decided`.
  Harness: `POST /payment/simulation/payments/:paymentId/disputes` and `POST /payment/simulation/dispute-commands/:commandId/deliver`.
- **Reconciliation (Core V2 S6h-P; register PAY-12, PAY-13, EVT-10; the Owner's R6H-1 to R6H-12) — DEVELOPMENT AND SIMULATION ONLY**
  (`src/reconciliation/`, migration 0021; mounted exactly where refunds are). A signed capture or refund notification that names no attempt
  becomes an immutable unmatched fact after a 5-minute grace window. Owner routes (live Owner check): `GET
  /payment/admin/reconciliation-items?kind&after&limit`, `GET /payment/admin/balances`, `GET /payment/admin/payments/:id/balance` (signed,
  per currency, never clamped) and `POST /payment/admin/provider-facts/:id/associations` `{targetType, targetId, receiptSecret}` +
  `Idempotency-Key` (an Auth `provider_fact_associate` receipt, consumed once; append-only; audit `provider_fact.associated`). Billing:
  `GET /payment/reconciliation/items?kind` (`payment.reconciliation.read`, billing-service only, never in production). Event
  `payment.late_success.recorded` (v1).
- **Capture-specific refunds (Core V2 R6H-5; register PAY-07 H; migration 0022) — DEVELOPMENT AND SIMULATION ONLY:** PAY-07 with
  `captureFactId` refunds exactly one verified capture (a late, duplicate, other-attempt, associated or unrouted settling capture) in full
  under an Owner receipt whose binding names it; one potentially effective attempt and one completion per capture fact; the ordinary
  per-payment rules are unchanged. `GET /payment/payments/:paymentId/captures/:factId` (`payment.read`, the producer) is the evidence
  Billing binds a capture-specific case to.
- **Late-capture disputes (Core V2 S0-C9; register PAY-09 G, EVT-03 M, PAY-14 H; migration 0023) — DEVELOPMENT AND SIMULATION ONLY:**
  a verified provider dispute is also attributed to the single, uncontested capture of an attempt of a final `failed` / `cancelled` /
  `expired` payment that a recorded late success names (`captureBasis` `late_capture`); the payment, its attempts and its facts never
  change. `payment.dispute.opened` / `payment.dispute.lost` (v1) and `GET /payment/disputes/losses` carry `captureFactId` and
  `captureBasis`. A dispute notification whose capture is not verified yet is held (its webhook event stays retryable, outcome
  `dispute_held:capture_pending`) within the webhook retrier's existing bound, then becomes the `capture_unverified` conflict; while held
  the payment's dispute exposure is `unresolved`. The simulation dispute command takes an optional `attemptId`.
- Core V2 S0-C11 item 7c (PAY-16): `GET /payment/payments/:paymentId/settling-capture` answers Billing the settling capture of its own succeeded payment (the single capture fact of its succeeded attempt), derived from committed records; one collapsed `404` for anything not the caller's.
- Core V2 S0-C13 Part A (dispute conflicts; development and simulation only): every preserved conflict of a verified dispute notification is the seller Company's Owner's PAY-12 kind `dispute_conflict` (read-only; another payment's dispute is never named), with the audit record `payment_dispute.conflict_recorded` in the observation's transaction. It resolves nothing: exposure stays `unresolved`. Before any environment emits it, that environment needs the broker topic permission and an audit-service with this catalog.
- Core V2 S0-C15B (development and simulation only): the producer-only reconciliation kind `dispute_conflict_presence` states that a preserved dispute conflict of the producer's own payment exists (its id, payment and time only; never the reason, dispute, chargeback or a figure, which stay in the Owner-only `dispute_conflict`). A refund fact contradiction is audited with `provider_fact_conflict.recorded` (optional `refund_attempt_id`), once per recorded conflict. The Owner balance adds `unresolved.disputeConflicts`; `unresolved.conflicts` is unchanged.
- Core V2 S0-C11 (capture evidence): a capture has a commercial effect only when the observation equals its committed, uncontested fact; missing references, several references on an attempt and contradictions settle nothing and are enforced in the database too (`0024_capture_evidence.sql`). A contradiction is audited (`provider_fact_conflict.recorded`); nothing resolves it yet, so that capture stays non-refundable.
- Core V2 R3 (PAY-08 I, migration `0028`; development and simulation only, accepted by the Owner): PAY-08 adds, for the producer only, `failedAttemptEvidence` per failed refund attempt (`unmatched_fact`, `notification_pending`, `unknown`, `none`), compared exactly and only for an adapter declaring `refundReferenceScope` (simulation only); stored notifications carry a write-once evidence index (historical rows: an unscheduled, resumable backfill); unattributable signed evidence is kept and attributed to nobody.
- Core V2 O-2 (PAY-12 M; development and simulation only, accepted by the Owner; integration open): reconciliation item kind `refund_fact_contested` (Owner and producer), derived at read: one item per verified refund fact of the payment that a provider observation contradicts, with only the owner's own fact, figures, attempt and observedAt (never an observer, a count or the provider reference). The owner learns only that its own fact is contested.
- Core V2 DO-74 observer side (PAY-08 H; development and simulation only, pending the Owner's review when written; merged in #491 (`8d89bed`)): PAY-08 adds, for the producer only, `observationConflicts`: per refund attempt of the payment, its own recorded observations that contradict a refund fact which is not the payment's (unmatched, or another payment's): the attempt, its own observation ids, their count and the first time. Never the fact, its id, figures, provider reference, payment or Company. Read-only; no migration; every other field unchanged.
- Core V2 DO-70 (migration `0029`; development and simulation only, pending the Owner's review when written; merged in #503 (`50e4fd2`)): a stored provider notification (`webhook_event`) is never deleted or truncated, for any role, the owner included (a trigger, `23514`); the runtime role also loses `DELETE`, `TRUNCATE`, `REFERENCES` and `TRIGGER` on it. Delivery and processing bookkeeping stays updatable under its existing rules. Retention and privacy of raw bodies (SDD O-17) stays open: any future pruning or redaction needs its own approved migration.
- Core V2 DO-22 (migration `0030`; development and simulation only, pending the Owner's review when written; merged in #510 (`d6b5008`); the Owner's Option 1 of 2026-11-14): a stored notification that reached `processed`, `ignored` or `conflict` keeps its decision (`state`, `outcome`, `matchedAttemptId`) for every role (a trigger, `23514`, `webhook_event_terminal`). The same decision may be re-recorded and the bookkeeping stays updatable; `failed` (with `retries_exhausted` or `malformed_body` too), `received`, `processing` and `unmatched` are unrestricted, so redelivery and retry are unchanged.
- Core V2 DO-76 S2 (migration `0031`; development and simulation only, pending the Owner's merge review when written; merged via #518 (`a5818b6`) with #517; the Owner's D-76-3 of 2026-11-16): an attempt whose `receiptId` (Auth's consumption) is set must have its `refund_authorization` row for that receipt at COMMIT (a deferred constraint trigger, `23514`, `refund_attempt_authorization_row`); `commitAuthorized` already writes both in one transaction, so no application path changes. The migration refuses history that violates the rule and backfills nothing.
- Core V2 DO-76 S1 (migration `0032`; development and simulation only, pending the Owner's merge review when written; merged in #518 (`a5818b6`); the Owner's D-76-1, D-76-2, D-76-4 of 2026-11-16): the refund worker never moves an attempt from `authorized` to `dispatching` while refund evidence of its capture exists (`refund_capture_has_evidence`, under the payment's refund-dispatch advisory lock, which refund-fact writers hold shared; no other lock delays a refund fact); the attempt stays `authorized`, held by one append-only `refund_safety_escalation` (`dispatch_held`), audited as `refund_safety.escalated`, and is never picked up or released automatically. A refund fact blocked as `no_authorization` is escalated once (`refund_fact_without_authorization`). The database refuses the same dispatch (`refund_attempt_dispatch_hold`). Owner read: PAY-12 `refund_safety_escalation`.
- Core V2 RLSC-1 (migration `0033`; development and simulation only, pending the Owner's merge review when written; merged in #519 (`c4990f7`); the Owner's RLSC-1 GO of 2026-11-17): a verified refund success for a `failed` attempt while another attempt of the same payment and capture is effective leaves it `failed` and is kept once per fact as a `failed_attempt_refund_evidence` refund safety escalation with its `refund_safety.escalated` audit intent; the webhook answers 200 only after that commit. Billing and the Owner read it as `refund_failed_attempt_evidence`. Allocation is unchanged and the overlap it can produce stays an open Owner decision (OD-RLSC-1).
- Core V2 D-R3 (migration `0035`; development and simulation only, pending the Owner's merge review when written; merged in #546 (`a05702f`); the Owner's D-R3 GO of 2026-11-23): a `failed` attempt's own refund fact is allocated only after its RLSC-1 `failed_attempt_refund_evidence` row has committed; until then it stays pending (lease backoff, never blocked or resolved) and is listed as the Owner-only reconciliation item `refund_failed_attempt_evidence_pending`; if the report's processing never committed the decision, the refund worker makes the same decision from the stored fact, then allocates; the database refuses the allocation independently under the payment lock (`23514`, `refund_allocation_failed_attempt_evidence`). Allocation arithmetic, case completion, replacement eligibility and held dispatches are unchanged (contract register, D-R3 dated note).
- Core V2 G3 (migration `0034`; development and simulation only, pending the Owner's merge review when written; merged in #522 (`4f934c5`); DO-44; ESCALATION ONLY): a refund attempt still `dispatching` or `unknown`, never submitted, 72 hours after its authorization gets one `dispatch_stalled` refund safety escalation (`refund_safety.escalated`, no fact) and, once it leaves that state, one exit observation (`refund_safety.state_exited`); Owner-visible as PAY-12 `refund_safety_escalation`. It does not hold the attempt or change the worker's same-key retry; `authorization_pending` keeps S6h's 15-minute item.
- Core V2 D-R1A (migration `0036`; development and simulation only, pending the Owner's merge review when written; merged in #548 (`a2384bb`); the Owner's D-R1 direction of 2026-11-23): refund provider capabilities are versioned certificates in one reviewed registry (`src/providers/refund-capabilities.ts`). They fail closed, and no real provider is certified. A provider failure reported for an attempt that already has its own verified refund fact is kept beside the fact as one `failure_after_refund_evidence` escalation; the approved transitions are unchanged. The refund worker resends an attempt's key only while a certified idempotency-retention guarantee covers it; otherwise nothing is sent and one `idempotency_retention_unproven` escalation is kept. D-R1A changes no replacement eligibility (`docs/architecture/core-v2-d-r1-refund-finality.md`).
- Core V2 D-R1B (migration `0037`; development and simulation only, pending the Owner's merge review when written; merged in #549 (`1a7d2f0`); the Owner's GO of 2026-11-24): no refund replacement is created, sent or re-sent while an earlier attempt of the same captured money may still pay. A `failed` attempt (every one before `0037`, and any real provider's) blocks for ever unless append-only finality evidence, written with its own failure, names a certificate that is in force now in the migration-only database mirror and in the code registry. Expiry, revocation or withdrawal refuses again; the evidence stays. An attempt with its own verified refund fact never becomes `failed` (OD-DR1-1). No exception path, no release, no reallocation. Contract, lock order, privileges and limits: `docs/architecture/core-v2-d-r1-refund-finality.md` §4.
- Core V2 D-R1C (migration `0038`; development and simulation only; escalation only): when D-R1B refuses to dispatch an authorized attempt, one Owner-visible `dispatch_blocked` refund safety escalation per attempt and cause is written in the refusing transaction, with its `refund_safety.escalated` audit intent, and its exit is observed once when the attempt leaves `authorized` (never proof of finality, settlement or release). Database causes are recomputed by the database; registry and R3-evidence causes are labelled `producer_derived`. Nothing is sent, released, certified or reallocated (`docs/architecture/core-v2-d-r1-refund-finality.md` §4a).
- Core V2 D-R1D (migration `0039`; development and simulation only; evidence only): every refund send is recorded before the provider call, the provider's answer is stored in its own transaction before the decision, and each answer is applied once under the attempt lock. A stored answer no decision applied is applied by the separate recovery process (D-R1E) after `PAYMENT_REFUND_RESPONSE_RECOVERY_AFTER_MS` (default 30 s) without calling the provider and without recording finality. Owner-only PAY-12 items `refund_dispatch_send_unobserved` (UNKNOWN outcome) and `refund_dispatch_response_unapplied` appear after `PAYMENT_REFUND_RESPONSE_ITEM_AFTER_MINUTES` (default 15). Nothing new is sent, released, certified or reallocated (`docs/architecture/core-v2-d-r1-refund-finality.md` §4b).
- Core V2 D-R1E (migrations `0040` and `0041` (F1-F6); development and simulation only; authority only): recovery of stored dispatch answers runs ONLY as `npm run refund-recovery` (`REFUND_RECOVERY_DATABASE_URL`, the separate `payment_refund_recovery` role, created by `infra/postgres/init` when `PAYMENT_REFUND_RECOVERY_PASSWORD` is set and granted by `payment_grant_refund_recovery`). That role cannot record refund failure finality, sends or answers; the database derives `appliedBy` from the role. The service itself no longer runs recovery; without the recovery process, stored answers stay Owner-visible and unapplied. Everything a recovery session writes is checked against stored evidence (status transitions, application effects, exactly its two audit intents; never a payment, a schedule or a domain event). Runbook: `docs/runbooks/refund-response-recovery.md`.
- Core V2 R3-F2 (migration `0042`; development and simulation only, pending the Owner's merge review when written; merged in #555 (`1775b46`); contract only): PAY-08's failed-attempt entries also state, at read time and fail closed, `finality` (`certified_final` | `not_final`) and a bounded `finalityBasis`; `refund_in_progress` refusals carry a nullable `refusalDetail` (`prior_may_still_pay` | `prior_in_flight`) in the 409 body and PAY-08. No decision reads either; Billing's chargeback-effect eligibility is unchanged (`docs/architecture/core-v2-d-r1-refund-finality.md` §4c).
- Core V2 R3-F2 B-0 (no migration; development and simulation only; information only): each PAY-08 failed-attempt entry also carries `certificate`: `null` without a finality record consistent with the attempt, otherwise `{ id, version, expiresAt, status }` (`in_force`, `revoked`, `expired`, `not_yet_valid`, `not_covering`, `unregistered`) from the certificate mirror in the same locked read. Never the fingerprint or content; no decision reads it.
- Core V2 R3-F2 M4b P0 (migration `0043`; development and simulation only, pending the Owner's merge review when written; merged in #564 (`8a7655c`); DORMANT, evidence only): reliance records: PAY-17 `POST /payment/payments/:paymentId/reliances`, PAY-18 `POST /payment/reliances/:relianceId/outcome`, PAY-19 `GET /payment/reliances/:relianceId` (`payment.reliance.record`, `.outcome`, `.read`: billing-service only, never in production, granted by no policy yet) and PAY-20 `GET /payment/admin/reliances?state=unconfirmed` (the Owner's Company). Append-only; nothing in Payment reads them to decide; no caller, event, worker or invalidation exists (register PAY-17 to PAY-20).
- Core V2 R3-F2 M4b capability (no migration; development and simulation only, pending the Owner's merge review when written; merged in #565 (`f2e9a4e`)): PAY-08 also states `relianceContractVersion: 1` to the payment's producer when this instance has the reliance routes mounted (register PAY-08 J). A capability advertisement, never an authorization; a 404 never proves that support is missing.
- Core V2 R3-F2 M4b P2a (migration `0044`; development and simulation only, pending the Owner's merge review when written; merged in #567 (`6ff6e0e`); information only; design Revision 17): with `PAYMENT_RELIANCE_EVALUATOR` (off by default, refused in production) an evaluator re-evaluates every recorded reliance not abandoned, on schedule, and states at most once per reason why its statement no longer holds: `certificate_revoked`, `registry_ineligible` (a withdrawal, never called a revocation), `certificate_expired` (a note), `certificate_inconsistent`, `scope_changed`, `refund_evidence` (money movement NOT established) and `refund_payout_verified` (Payment's own unconflicted refund fact on a scope attempt: the only reason that states money moved). Each new invalidation is written with its `payment.reliance.invalidated` event (EVT-11) in one transaction. PAY-19 adds `invalidations` and `monitoring` and PAY-08 adds `relianceInvalidationVersion: 1` (a separate capability; `relianceContractVersion` stays 1) only where the evaluator runs. It locks no payment, attempt, authorization, fact or allocation row and never writes a reliance outcome or any financial state (register EVT-11, PAY-19).
- Core V2 DO-28 (B-026; the Owner's decision of 2026-11-14; development and simulation only; no migration): the named user payer of an `organization_subscription` starts a NEW attempt only while Auth's live `/auth/me` answer on that request shows them as an `active` administrator of the payment's exact Organization, on its authoritative Platform; otherwise `403 operation_not_permitted` (Auth or the Organization reference unavailable: `503`), before any idempotency reservation, attempt or provider call, so a replayed key is refused too. An attempt already started keeps its provider, webhook, retry, recovery and reconciliation lifecycle; nothing is checked at payment creation (`src/authorization/authorization.service.ts`, `test/subscription-payer.e2e-spec.ts`).
- Financial invariants FI-13 (provider amount/currency must match the snapshot) and the late-success
  rule (an inferred failure can still succeed later; a provider-confirmed one is a real conflict, never
  silently applied) — enforced by `AttemptService.applyStatus`, the single implementation `sync`, the
  resolver and the webhook path all share.
- Transactional outbox events: `payment.created`, `payment.succeeded`, `payment.failed`,
  `payment.expired`, `payment.cancelled`. Payloads follow SDD section 11 (common payload, `revision`,
  `actor`, `cause`, correlation id) plus `producer` (Stage 4: additional producer-isolation evidence
  for Billing's consumer, sourced only from the payment row, never overridable via event metadata —
  never a replacement for full snapshot validation).
- **Central audit intent (Stage 18.7.1, ADR-0049; `src/audit/payment-audit.ts`):** `payment.created`, `payment.cancelled`,
  `payment.expired`, `payment.succeeded`, `payment.failed` are written through `@nawara/audit-contract`'s `AuditEventWriter` into the SAME
  outbox, in the SAME transaction as the transition, and relayed to audit-service like every other event. The actor is the
  authenticated service, the Auth-verified user with the kind Auth verified (attempt start / sync), or Payment's own process
  (`payment_attempt_resolver`, `payment_expiry_sweep`, `payment_webhook`); the organization is the payment row's. Event ids derive from
  (payment, action), so a retried transition writes its evidence once. Identifiers only: no amount, reference, description or provider
  failure code. See the [Stage 18.7 record](../../docs/architecture/stage-18/stage-18-7-core-producer-integration.md).
- Baseline rate limits on payment creation (per producer) and attempts (per payer), `PAYMENT_RATE_LIMIT_*`.
- 52 unit + 107 integration/e2e tests (against a real PostgreSQL, including the service running as the restricted
  `payment_app`-style role) plus 47 database-level invariant assertions and 2 concurrency races in `db/tests/`.
  See `docs/tdd/payment-phase1-acceptance-fixes.md` for what the acceptance review found and fixed.

### Blocked by business decision (not implemented — see `docs/sdd/payment-service.md` section 19)

- Cash submissions and their confirm/reject flow — **O-4** (who may submit), **O-5** (who may
  confirm/reject).
- Refunds beyond Core V2 S6b's simulation scope: partial refunds stay deferred (S0 D4); real provider refunds, allocation and completion
  (S6c), reversal (S6d), disputes (S6e) and reconciliation cases and `FinancialLoss` (S6h-B) are later stages.
- Producer service-token scopes and non-test-fixture producers — **O-13**, **O-14**.
- Organization/platform/company hierarchy validation with no user context — **O-15**.
- Any currency beyond the configured list, and a default/maximum payment lifetime — **O-10**, **O-16**.
- Who may pay on behalf of an organization, and read access beyond producer/payer — **O-18**, **O-20**.

### Deferred (`[X]`, SDD section 18)

Real gateway adapters, organization payment accounts, settlement, payouts, fees, custody/wallet,
merchant-of-record behaviour, full periodic reconciliation, admin/support tooling.

### Known limitations

- The webhook route (`POST /payment/webhooks/{provider}`) has **no rate limit**: the kit limiter is
  database-backed, and an unauthenticated caller must not be able to write rows (SDD 4.6). Limit it at the
  gateway, or decide on an in-memory limiter.
- `submitted -> expired` (SDD 5.2, the attempt TTL) and the stuck-payment/alert machinery are not built:
  a payment whose attempt stays `submitted` at the provider is never expired and nothing alerts.
- Attempts resolved from `unknown` never record a `providerTransactionId` (the port's `fetchStatus` does not return
  one), so FI-09 cannot protect them. Add it to the port with the first real adapter.
- `returnUrl` is validated as a URL but ignored; the `PAYMENT_RETURN_URL_ALLOWLIST` check is not enforced yet.
- `unmatched` webhooks are retried with no upper bound and raise no alert (SDD 7 wants a bounded period).
- Webhook "out of order" handling relies on `applyStatus`'s own idempotent no-ops rather than a
  distinct `ignored_stale` outcome; functionally safe, less precisely observable than the SDD's fully
  detailed table.
- Observability (structured counters/alerts for stuck attempts, conflicts, outbox lag) is not built —
  the background jobs log via Nest's `Logger` only.

## Environment

Read once at startup by `src/config/payment-config.ts` (the kit's `EnvReader`); a missing or invalid value stops the process, and no
error repeats a value. This table is the reference; [`.env.example`](./.env.example) is a local-development template. **Every** value may
be given as `NAME_FILE=/path` instead of `NAME` (setting both is refused); surrounding whitespace is removed and a blank value is unset.
Rotation: [secret rotation runbook](../../docs/runbooks/secret-rotation.md).

| Variable | Required | Default | Secret | Meaning |
|---|---|---|---|---|
| `NODE_ENV`, `PORT`, `LOG_LEVEL`, `BODY_LIMIT_KB`, `CORS_ORIGINS`, `TRUST_PROXY_HOPS`, `HTTP_DRAIN_TIMEOUT_MS`, `DB_*`, `METRICS_*` | no | kit defaults (`NODE_ENV` = `production`) | no | the kit's base configuration |
| `DATABASE_URL` | yes | none | **yes** (password) | the runtime role `payment_app`; in production `postgres`, `root`, `*_migrator` and `*_admin` are refused |
| `AUTH_SERVICE_URL`, `AUTH_TIMEOUT_MS` | URL yes | none, 3000 | no | live identity for user bearers |
| `SERVICE_TOKENS` | no | none (every service call refused) | no (digests) | accepted callers, `<caller>:<sha256 digest>`, at most two per caller. In production a digest of the token published in the root `.env.example` is refused |
| `PAYMENT_SERVICE_POLICY` | when a token is registered | none | no | each caller's operations and `allowedPlatforms` (deny by default) |
| `ORGANIZATION_SERVICE_URL`, `ORGANIZATION_REFERENCE_TOKEN`, `ORGANIZATION_REFERENCE_TIMEOUT_MS` | **in production** | none, none, 2000 | token: **yes** | Organization verification (no bypass in production; `ORGANIZATION_REFERENCE_FIXTURE` is refused there) |
| `RABBITMQ_URL`, `RABBITMQ_CONFIRM_TIMEOUT_MS`, `RABBITMQ_HEARTBEAT_S` | URL **in production** | none, 5000, kit default | **yes** (URL password) | event bus; without it the in-memory bus (development and tests only) |
| `PAYMENT_SUPPORTED_CURRENCIES` | no | `TND` | no | ISO 4217 codes, comma-separated |
| `PAYMENT_MAX_ATTEMPTS` | no | 3 | no | attempts per payment (1 to 20). `IDEMPOTENCY_TTL_HOURS` was retired by Core V2 S4g and is refused: money-command idempotency is class M, retained 90 days by the database |
| `PAYMENT_RATE_LIMIT_CREATE_PER_MINUTE`, `PAYMENT_RATE_LIMIT_ATTEMPT_PER_MINUTE` | no | 300, 30 | no | per-caller limits |
| `PAYMENT_RETURN_URL_ALLOWLIST` | no | empty | no | allowed return-URL prefixes |
| `PAYMENT_TEST_PROVIDER` | no | `false` | no | the development test gateway (payer-chosen `scenario`s); **refused in production** |
| `PAYMENT_SIMULATION_PROVIDER` | no | `false` | no | Core V2 S4f: the `simulation` provider and its harness routes (certification only); **refused in production** and together with `PAYMENT_TEST_PROVIDER` |
| `AUTH_SERVICE_TOKEN` | when `PAYMENT_SERVICE_POLICY` grants `payment.refund.create` | none | **yes** | Payment's own service token for Auth's receipt consumption and lookup (AUTH-02, AUTH-03; Core V2 S6b); at least 32 characters, never a published value; refused in production |
| `FILE_SERVICE_URL`, `FILE_SERVICE_TOKEN` | no (only beside refunds) | none | token: **yes** | File Service and Payment's own service token for verifying an Owner's `dispute_evidence` grant (`read_granted`; Core V2 S6e-D, PAY-10); set together; the token at least 32 characters, never a published value; refused in production. Absent: dispute evidence is refused (503) and nothing recorded |
| `PAYMENT_SIMULATION_WEBHOOK_SECRET` | when the simulation provider is on | none | **yes** | the simulation provider's notification signing secret (at least 32 characters; a value published in this repository is refused); refused in production |
| `PAYMENT_SIMULATION_REFUND_FAILURE_FINALITY` | no | `false` | no | Core V2 D-R1A (Q6), used by D-R1B: the simulation provider explicitly MODELS terminal refund failure finality (it references the `simulation-refund-failure-finality` certificate); never a real-provider guarantee; refused without `PAYMENT_SIMULATION_PROVIDER` |
| `PAYMENT_REFUND_RESPONSE_RECOVERY_AFTER_MS` | no | 30000 | no | Core V2 D-R1D (Q2), read by the recovery process only (`npm run refund-recovery`): a stored refund dispatch answer no decision applied is applied after this long (1000 to 3600000 ms); never calls the provider, never records finality, authorizes nothing |
| `REFUND_RECOVERY_DATABASE_URL` | for `npm run refund-recovery` | none | **yes** | Core V2 D-R1E: the separate recovery role's connection (never the service's `DATABASE_URL`); the process refuses a role that can record finality, sends or answers |
| `PAYMENT_REFUND_RESPONSE_ITEM_AFTER_MINUTES` | no | 15 | no | Core V2 D-R1D (Q2): a refund send with no stored answer, or a stored answer not applied, becomes an Owner-visible PAY-12 item after this long (1 to 1440 minutes); visibility only |
| `PAYMENT_RELIANCE_EVALUATOR` | no | `false` | no | Core V2 R3-F2 M4b P2a (design Revision 17; migration `0044`; register EVT-11): re-evaluates recorded reliances every 15 minutes until 120 days after their outcome (simulation defaults) and states invalidations once per reason (PAY-19, EVT-11). Mounted only where the reliance routes are (refunds, never production); **refused in production**. Information only: it locks no payment, attempt or fact row, writes only its own two tables and the outbox, and never writes a reliance outcome or any financial state |
| `SWAGGER_USERNAME`, `SWAGGER_PASSWORD` | no | `docs`, none | password: **yes** | API docs; mounted only with a password of at least 16 characters |

No real gateway adapter exists yet, so there is no gateway credential to configure.

## Running locally

```bash
cd apps/payment-service
cp .env.example .env                  # edit AUTH_SERVICE_URL etc. for your setup (NODE_ENV=development is in the template)
set -a; . ./.env; set +a              # nothing loads .env for you: export it into this shell before starting
docker compose --profile db up -d --wait postgres   # from the repo root
npm run start:dev
```

Unset, `NODE_ENV` means **production**: the service then requires a broker and the runtime database role. Shared setup (Node 22, `npm run build:libs`, the environment, the test environment variables): [developer guide](../../docs/DEVELOPMENT.md).

## Migrations

```bash
MIGRATION_DATABASE_URL=postgres://payment_migrator:...@localhost:5433/payment npm run migrate -w payment-service
```

Nothing migrates automatically at service start; `/ready` fails while a migration is pending (see
`@nawara/service-kit`'s README for the full migration model).

## Tests

```bash
npm run test -w payment-service         # unit
npm run test:e2e -w payment-service      # integration, against a real PostgreSQL (TEST_DATABASE_ADMIN_URL: developer guide §6)
npm run test:db -w payment-service       # database-level invariants and concurrency races (needs PGHOST/PGPORT/PGUSER/PGPASSWORD)
npm run test:all -w payment-service      # all three
```

# Core V2 D-A2: contract register (proposed)

- **Status:** PROPOSED CONTRACT REGISTER, prepared 2026-10-22 under the architecture owner's D-A2 documentation authorization, on `main`
  at `42f3f8b01cc06f22ef8bc87bc4845ea62fef0f67` (the PR #321 merge of the [S1–S8 execution roadmap](./core-v2-s-execution-roadmap.md)).
- **Scope:** the eight Core services (Auth, Organization, Billing, Payment, File, Notification, Audit, Release) and the event families
  of the S1–S8 stages.
- **What it is:** documentation item DOC-2 ([roadmap](./core-v2-s-execution-roadmap.md) §1.4, §8): a **newly proposed** technical
  register of routes, events, DTOs, error codes and idempotency mechanics for the frozen Core V2 architecture.
- **What it is not:** a recovery of the original AR-04.6 register. That register exists only in the architecture-review packages,
  which are not in the repository ([S0 record](./core-v2-s0-architecture-freeze.md), labels note); its route, DTO, error and
  idempotency details could not be recovered and are **not** presented here as historical facts. It is not an ADR, an approval of any
  PROPOSED item, an implementation authorization or a change to S0. Documenting a proposal does not approve it. Where this register and
  the S0 record or an ADR differ, they govern. **No Core V2 contract in this register is implemented unless its entry says so.**
- **Companion:** the full Auth receipt contract is in
  [`core-v2-d-a2-auth-authorization-receipts.md`](./core-v2-d-a2-auth-authorization-receipts.md); entries AUTH-01 to AUTH-03 summarize
  it.

## 1. How to read an entry

Every entry has a stable identifier (`AUTH-nn`, `ORG-nn`, `BIL-nn`, `PAY-nn`, `FIL-nn`, `NOT-nn`, `AUD-nn`, `REL-nn`, `EVT-nn`) and five
parts:

| Part | Content |
|---|---|
| **A. Frozen behaviour** | what S0 or an S0-approved ADR requires, with its source; FROZEN |
| **B. Route and DTO** | caller and scope, route or event name, request and response; PROPOSED unless marked IMPLEMENTED or FROZEN |
| **C. Errors and idempotency** | stable error codes and the idempotency class with its permanent uniqueness guard |
| **D. Existing implementation** | what exists on `main` today, with its path; "none" when nothing exists |
| **E. Open decisions and gates** | open decisions (§7), implementation gates, planned stage, confidence |

Labels: **IMPLEMENTED** (in code on `main`), **FROZEN** (S0 or S0-approved ADR wording), **PROPOSED** (new here; Owner approval at
implementation review, S0 §3.10), **OPEN** (not safely definable from the sources; an Owner decision is required). A route is never
FROZEN because the behaviour behind it is; the only route named in a frozen source is BIL-11 (ADR-0044 B6).

Confidence: **H**, the source fixes both behaviour and shape; **M**, the behaviour is frozen and the shape proposed; **L**, the source
gives only a capability label, so most of the entry is OPEN.

Common rules, not repeated per entry:

- Every new error code needs a catalog entry and localized messages ([ADR-0054](../adr/0054-localized-error-messages-and-stable-error-codes.md)).
- Every route documents itself in OpenAPI (repository convention, `CLAUDE.md`).
- Every human authority is verified live through Auth per request; if it cannot be verified the request fails closed with `503` and
  no mutation (S0 §3.6, §8; [ADR-0050](../adr/0050-platform-administration-and-verified-human-authority.md)). Billing and Payment use
  the existing code `auth_unavailable` (IMPLEMENTED in Payment) or a Billing equivalent (PROPOSED).
- No receipt secret or step-up proof is ever stored in an idempotency record, a replay hash, a log line or an audit event (receipt
  contract §12).
- Production refuses non-live records and events: every money record and event carries `liveMode` (S0 §3.8 FC-10).

## 2. Idempotency classes

Only class M and the event rules are FROZEN. The taxonomy itself is **PROPOSED** and its approval is **OPEN (Q10)**.

| Class | Use | Mechanics | Label |
|---|---|---|---|
| **M** | money commands: anything that creates a payment, a settlement channel, a refund attempt or a money-bearing invoice | retention **90 days**, always backed by a permanent business or financial uniqueness key | FROZEN ([OD] D7; S0 §3.7) |
| | | `Idempotency-Key` required; record scoped by (caller, operation, key) with a replay hash; an identical replay returns the stored outcome; a different request under the same key `409 idempotency_key_reused`; a concurrent duplicate `409 idempotency_key_in_use` | PROPOSED (precedent IMPLEMENTED: Payment `apps/payment-service/src/idempotency/`, File `idempotency_key_in_use`) |
| **K** | administrative and authorization commands that move no money (decisions, corrections, configuration) | as M, without a money record; **retention OPEN (Q10)** | PROPOSED / OPEN |
| **N** | commands idempotent by a permanent natural key; no header (fact ingestion, consumption by `consumeRef`, a projection keyed by its id) | an identical repeat converges on the same row; a conflicting repeat is refused or recorded as a conflict | PROPOSED |
| **R** | reads | none | PROPOSED |
| **E** | events | deterministic event id; per-consumer provenance; broker-verified producer | FROZEN ([ADR-0057](../adr/0057-messaging-conventions.md) §13; S0 §3.7) |
| **X** | AUTH-01 only | the ADR-0067 replay rule: no stored response is ever returned, because the secret is never stored | FROZEN (ADR-0067 decision 2) |

Payment's current ceiling (`IDEMPOTENCY_TTL_HOURS`, default 24, maximum 720 hours, `apps/payment-service/src/config/payment-config.ts`)
is replaced by class M at implementation (S0 §3.7; roadmap S4g).

## 3. Frozen invariants preserved by every entry

| # | Invariant | Source |
|---|---|---|
| I-1 | Explicit, immutable routing: `organization_subscription → organization`, `direct_purchase → personal`, `assisted_settlement → personal`, `recovery_settlement → none`; the target is independent of `entitlementKind` | [ADR-0044](../adr/0044-subscription-entitlement-final-model.md) B1, B2; S0 §3.2 (DB-3, DB-4, DB-9); S-5 |
| I-2 | A recovery settlement has target `none` and never creates or changes a subscription or a purchase | S0 §1.4; ADR-0044 B2, B8 |
| I-3 | Organization Subscription grace exactly 24 hours, computed in UTC and frozen per period; Personal Subscription grace none | S0 §1.4, §3.9; ADR-0044 B13 |
| I-4 | Direct and assisted personal purchases are separate from the Organization Subscription: a personal or recovery invoice never changes `subscription` on any path; an Organization pays only for assisted or recovery purposes | ADR-0044 B3, B4, B7; S0 DB-9, DB-11, DB-15; S-4, S-6; roadmap §4.3 |
| I-5 | Full-purchase refunds only in initial Core V2; at most one entitlement reversal per purchase, causes appended separately | [OD] D4; S0 FC-4, V-1; ADR-0044 B5 |
| I-6 | Every distinct provider money movement is an immutable fact committed independently of allocation; facts are never refused, edited or deleted; raw webhooks stay in `webhook_event` | S0 FC-1, V-2; [ADR-0035](../adr/0035-financial-service-boundaries.md) C2 |
| I-7 | Late assisted settlement L-1 to L-6 | S0 §3.4; ADR-0044 B14 |
| I-8 | Recovery surplus R-1 to R-5: owed to the school, never revenue, loss or access, no expiry, never re-opens or extends T3 | S0 §3.5; ADR-0044 B8 |
| I-9 | `FinancialLoss` only from provider-fact evidence or an owner write-off of an unrecoverable recovery obligation | S0 §1.4, FC-6; ADR-0044 B11; ADR-0035 C3 |
| I-10 | No second checkout while a payment is uncertain | S0 §1.1 |
| I-11 | T1 (overdue settlement), T2 (overdue cash return), T3 (recovery after an assisted final-lost chargeback) and inactivity (D6) block **new** assistance requests only; discharge stays available *(narrowed by S0-C14 item 7, on one obligation only: a new recovery settlement channel is refused during a refund and chargeback overlap; recording verified money never is)* | S0 §1.2, FC-9; [OD] D6; DN-1; S0-C14 |
| I-12 | Actual physical cash collection starts the 72-hour deadline (`settleBy = cashCollectedAt + 72h`); report time is separate | S0 §1.2 (D-6), FC-8 |
| I-13 | No manual or trust-based cash settlement of Nawara-sold products | [ADR-0068](../adr/0068-no-cash-settlement-for-nawara-sold-products.md); S0 DB-16, S-7, FC-11 |
| I-14 | Core V2 is implemented and certified against a simulation provider only; production refuses the test or simulation provider | S0 §1.1, FC-10 |
| I-15 | Broker-verified producer provenance and per-family topic permissions for every event family | ADR-0057 §13; [ADR-0069](../adr/0069-verified-audit-producers-and-audit-contract-v2.md) decision 1; S0 §1.2 (D-2/D-3); S0-C5 (2026-10-23, ADR-0057 after §13.1): granted as exact generated keys of activated, declared events of the family owner; the default-exchange and shared-DLX residual is deferred (OD-BRK); S0-C6 (2026-10-23, ADR-0057 after §13.5): consumer enforcement decides trust before any handler and any business de-duplication |
| I-16 | No new refund case while a payment dispute is open; a completed refund case refuses every new attempt (`409 refund_case_completed`) | [OD] D3; S0 FC-3, V-3 |
| I-17 | A provisional dispute never cancels Premium; a direct purchase lost at final stage reverses only that purchase and is written off; an assisted purchase lost at final stage keeps the student protected and opens a school recovery obligation for the base amount only | S0 §1.1; ADR-0044 B10; [OD] D5 |
| I-18 | Fee caps set and approved by the Owner; delegated operators propose; operators never approve | S0 §1.1 |
| I-19 | One currency per Platform | S0 §1.1 |
| I-20 | Payment never calls Billing back | ADR-0035 C4 |

**Provider authenticity (I-6 with existing behaviour).** Today payment-service accepts a provider webhook only with a valid provider
signature (`401 webhook_signature_invalid` otherwise) and stores unparseable signed bodies without processing them
(`apps/payment-service/src/webhooks/webhook.service.ts`) (IMPLEMENTED). PROPOSED for S4d: a `provider_transaction_fact` is created only
from an authenticated provider message (a signature-verified, parsed webhook, or a provider status read over the provider's
authenticated channel); a malformed, unverified or forged input never becomes a verified financial fact, and an authenticated message
is preserved as evidence even when its commercial processing fails.

## 4. Contract index

| Id | Service | Route or event (label) | Stage | Conf. |
|---|---|---|---|---|
| AUTH-01 | Auth | `POST /auth/admin/authorization-receipts` (P) | S2-Auth | M |
| AUTH-02 | Auth | `POST /auth/service/authorization-receipts/consume` (P) | S2-Auth | M |
| AUTH-03 | Auth | `POST /auth/service/authorization-receipts/consumptions/lookup` (P) | S2-Auth | M |
| AUTH-04 | Auth | `POST /auth/admin/step-up`, new purposes (route I, purposes P) | S2-Auth | M |
| AUTH-05 | Auth | `POST /auth/step-up/verify` for new purposes (I) | S2-Auth | H |
| AUTH-06 | Auth | `AUTH_SERVICE_POLICY` and inbound service tokens (configuration, P) | S2-Auth | M |
| AUTH-07 | Auth | `GET /auth/me`, `GET /auth/platform-access/:platformId` (I) | S3d, S5 | H |
| AUTH-08 | Auth | `GET /auth/grants`: R-6a (I route; correction OPEN) | S2-Auth | L |
| AUTH-09 | Auth | Administrator tenure during suspension (OPEN; deferred with the lifecycle work, Owner 2026-11-01) | S7 (excluded) | L |
| ORG-00 | Organization | none in Core V2 (S8 excluded from this S-INT, Owner 2026-11-01) | — | H |
| BIL-01 | Billing | `POST /billing/admin/platforms/:platformId` (P) | S3d | M |
| BIL-02 | Billing | `POST /billing/admin/products` (P) | S3a, S3g | M |
| BIL-03 | Billing | `POST /billing/admin/prices` (P) | S3g | L |
| BIL-04 | Billing | `PUT /billing/admin/platforms/:platformId/fee-caps` (P) | S3f | L |
| BIL-05 | Billing | `POST /billing/admin/platforms/:platformId/fee-delegations` (P) | S3f | L |
| BIL-06 | Billing | `POST /billing/platforms/:platformId/fee-proposals` (P) | S3f | L |
| BIL-07 | Billing | `POST /billing/admin/fee-proposals/:id/approve` (P) | S3f | L |
| BIL-08 | Billing | `POST /billing/invoices/:id/issue` + routing record (route I) | S3a | M |
| BIL-09 | Billing | Organization settlement guard and fixed grace; `GET /billing/organizations/:organizationId/entitlement` (route I) | S3b, S3e | H |
| BIL-10 | Billing | `POST /billing/checkout/direct` (P) | S3f | M |
| BIL-11 | Billing | `GET /billing/users/:userId/platforms/:platformId/products/:productId/entitlement` (F, ADR-0044 B6) | S3c | H |
| BIL-12 | Billing | `GET /billing/me/platforms/:platformId/personal-subscriptions` (Owner-approved D-B1 to D-B7, 2026-11-01; IMPLEMENTED #424, development and simulation only) | S3c | H |
| BIL-13 | Billing | `POST /billing/assistance-requests` (P) | S5a | M |
| BIL-14 | Billing | `POST /billing/assistance-requests/:id/decline` (P) | S5a | L |
| BIL-15 | Billing | `POST /billing/assistance-requests/:id/cash-collection` (P); the assistance read `GET /billing/assistance-requests/:id` (S5a D-10, BIL-15 G) | S5a | M |
| BIL-16 | Billing | `POST /billing/assistance-requests/:id/settlement` (P) | S5b | M |
| BIL-17 | Billing | `POST /billing/cash-return-obligations/:id/return` (P) | S5b | M |
| BIL-18 | Billing | `POST /billing/cash-return-obligations/:id/confirm` (P) | S5c | M |
| BIL-19 | Billing | `POST /billing/admin/assistance-requests/:id/corrections` (P) | S5c | M |
| BIL-20 | Billing | `POST /billing/assistance-requests/:id/disputes` (P) | S5c | M |
| BIL-21 | Billing | `POST /billing/assistance-disputes/:id/responses` (P) | S5c | M |
| BIL-22 | Billing | `POST /billing/admin/assistance-disputes/:id/resolution` (P) | S5c | M |
| BIL-23 | Billing | `POST /billing/admin/refund-cases` (P) | S6a | M |
| BIL-24 | Billing | `POST /billing/admin/refund-cases/:id/authorizations` (P) | S6b | M |
| BIL-25 | Billing | `GET /billing/admin/refund-cases/:id` (P) | S6a | M |
| BIL-26 | Billing | `GET /billing/organizations/:organizationId/restrictions` (P) | S5d | M |
| BIL-27 | Billing | `POST /billing/admin/fraud-holds` (P) | S6e | L |
| BIL-28 | Billing | `GET /billing/recovery-obligations/:id` (P) | S6f | M |
| BIL-29 | Billing | `POST /billing/recovery-obligations/:id/settlement` (P) | S6f | M |
| BIL-30 | Billing | `POST /billing/admin/recovery-surpluses/:id/resolution` (P) | S6f | M |
| BIL-31 | Billing | `POST /billing/recovery-surpluses/:id/recipient-confirmation` (P) | S6f | M |
| BIL-32 | Billing | `POST /billing/admin/reconciliation-cases/:id/late-settlement-application` (P) | S6g | M |
| BIL-33 | Billing | `GET` / `POST /billing/admin/reconciliation-cases…` (P) | S6h | M |
| BIL-34 | Billing | `POST /billing/admin/recovery-obligations/:id/write-off`; `GET /billing/admin/financial-losses` (P) | S6h | M |
| BIL-35 | Billing | Legal remedies record (OPEN) | S6 | L |
| BIL-36 | Billing | `GET /billing/admin/reliance-reviews` (read-only; development and simulation) | R3-F2 M4b P2b | M |
| PAY-01 | Payment | `POST /payment/payments` extended (route I) | S4a | M |
| PAY-02 | Payment | `GET /payment/payments/:id` extended (route I) | S4c | M |
| PAY-03 | Payment | `POST /payment/payments/:paymentId/attempts` for an Organization payer (route I; S4e implemented, creation grant inactive) | S4e | M |
| PAY-04 | Payment | No second checkout under uncertainty (cross-cutting) | S4c | M |
| PAY-05 | Payment | `POST /payment/webhooks/:provider` → provider facts (route I) | S4d | H |
| PAY-06 | Payment | No cash settlement of a Company seller (database guard) | S4b | H |
| PAY-07 | Payment | `POST /payment/payments/:paymentId/refunds` (P) | S6b, S6c | M |
| PAY-08 | Payment | `GET /payment/payments/:paymentId/refunds` (P) | S6b | M |
| PAY-09 | Payment | `GET /payment/admin/disputes`, `GET /payment/admin/disputes/:id` (P) | S6e | L |
| PAY-10 | Payment | `POST /payment/admin/disputes/:id/evidence` (P) | S6e | L |
| PAY-11 | Payment | `POST /payment/admin/disputes/:id/decision` (P) | S6e | M |
| PAY-12 | Payment | `GET /payment/admin/reconciliation-items` (P) | S6h | M |
| PAY-13 | Payment | `POST /payment/admin/provider-facts/:id/associations` (P) | S6h | M |
| PAY-14 | Payment | Simulation adapter and harness; production refusal (OD-06 resolved, S4f implemented) | S4f | H |
| PAY-15 | Payment | Class-M idempotency of 90 days (cross-cutting) | S4g | H |
| PAY-16 | Payment | `GET /payment/payments/:paymentId/settling-capture` (P) | S0-C11 7c | M |
| PAY-17 | Payment | `POST /payment/payments/:paymentId/reliances` (dormant, development and simulation only) | R3-F2 M4b P0 | M |
| PAY-18 | Payment | `POST /payment/reliances/:relianceId/outcome` (dormant, development and simulation only) | R3-F2 M4b P0 | M |
| PAY-19 | Payment | `GET /payment/reliances/:relianceId` (dormant, development and simulation only) | R3-F2 M4b P0 | M |
| PAY-20 | Payment | `GET /payment/admin/reliances` (dormant, development and simulation only) | R3-F2 M4b P0 | M |
| FIL-01 | File | Evidence grant creation (OPEN) | S2-File | L |
| FIL-02 | File | Granted read (OPEN) | S2-File | L |
| FIL-03 | File | Ticket from a grant (OPEN) | S2-File | L |
| FIL-04 | File | Hold placement (OPEN) | S2-File | L |
| FIL-05 | File | Hold release (OPEN) | S2-File | L |
| FIL-06 | File | `DELETE /file/files/:id` refused while held (route I) | S2-File | M |
| FIL-07 | File | Ticket reservation lease (OPEN) | S2-File | L |
| NOT-00 | Notification | none in Core V2 | — | H |
| NOT-01 | Notification | Commercial IN_APP (excluded from Core V2, carried to V3, Owner 2026-11-01) | S7 (excluded) | L |
| AUD-01 | Audit | Audit contract v2 envelope | S2-Audit | H |
| AUD-02 | Audit | Verified-producer classification and non-live refusal (ingestion) | S2-Audit | H |
| AUD-03 | Audit | `GET /audit/owner/company/records` (P) | S2-Audit | M |
| AUD-04 | Audit | `GET /audit/operator/platforms/:platformId/records` (P) | S2-Audit | M |
| AUD-05 | Audit | Legal holds (OPEN route) | S2-Audit | L |
| AUD-06 | Audit | `GET /audit/platform/records` (I, unchanged) | — | H |
| AUD-07 | Audit | `GET /audit/owner/organizations/:organizationId/records` (I, scope rules) | S2-Audit | H |
| REL-01 | Release | `GET /release/admin/products` (P) | S2-Rel | M |
| REL-02 | Release | `GET /release/admin/products/:product/components/:component/releases` (P) | S2-Rel | M |
| REL-03 | Release | `GET /release/admin/products/:product/components/:component/compatibility-policy/history` (P) | S2-Rel | M |
| EVT-01 | Payment | `payment.*` version 1 plus additive fields | S4 | H |
| EVT-02 | Payment | `refund.*` | S6 | M |
| EVT-03 | Payment | dispute and chargeback events | S6e | L |
| EVT-04 | Billing | `invoice.created` version 1 | S3 | H |
| EVT-05 | Billing | `billing.subscription.*` | S3 | M |
| EVT-06 | Billing | `billing.recovery.*` | S6f | M |
| EVT-07 | all producers | `audit.*` version 1 and 2 | S1, S2-Audit | H |
| EVT-08 | Auth | Auth domain events | S1 | H |
| EVT-09 | producers | Owner-authorized re-emission of one outbox row (Payment-first mechanism decided, S0-C4; other producers OPEN) | S1c | M |
| EVT-10 | Payment | `payment.late_success.recorded` v1 (R6H-4) | S6h | H |
| EVT-11 | Payment | `payment.reliance.invalidated` v1 (information only; development and simulation) | R3-F2 M4b P2a | M |

## 5. Contracts by service

### 5.1 Auth

#### AUTH-01 Issue an authorization receipt

| Part | Contract |
|---|---|
| A. Frozen | Active Owner of `companyId`; factor-only `refund.authorize` step-up; binding of ADR-0067 decision 1; 10 minutes; digest-only storage; secret returned once; idempotency key; lost-response replay voids an `issued` receipt (`409 receipt_issued_response_lost`); a consumed receipt is never voided (`409 receipt_already_consumed`, no secret) ([ADR-0067](../adr/0067-auth-authorization-receipts-for-owner-approved-refunds.md) decisions 1, 2) |
| B. Route and DTO | PROPOSED: Owner bearer; `Idempotency-Key`; `{stepUpToken, binding}` → `201 {receiptId, secret, expiresAt}` (receipt contract §5.1) |
| C. Errors, idempotency | FROZEN codes above; PROPOSED `receipt_binding_invalid`, `idempotency_key_required`, `idempotency_key_reused`; IMPLEMENTED step-up codes. Class X; guards `UNIQUE(issuerUserId, idempotencyKey)`, `UNIQUE(secretDigest)`, `UNIQUE(stepUpId)` (PROPOSED) |
| D. Existing | Owner step-up only (`apps/auth-service/src/owner/step-up.service.ts`); no receipt code |
| E. Open, gates | Q1, Q2, Q3, Q4, Q5, Q6, Q12; G-1 naming ADR-0067; G-7 for production. Stage S2-Auth. Confidence M |
| F. S6e (the Owner's R6E-3, 2026-10-29) | **IMPLEMENTED**: a second binding operation, `dispute_decision`, issued after `payment.dispute.decide` (AUTH-04 G; receipt contract §17a) |
| G. R6H-5 (the Owner's decision, 2026-10-30) | **IMPLEMENTED in Auth only**: the `refund` binding gains ONE optional field, `captureFactId` (canonical lower-case UUID of a verified capture fact; absent, never null, for an ordinary refund, whose canonical form and digests are unchanged). Part of the canonical binding: a capture-specific receipt is never consumed as an ordinary one, nor the reverse, nor for another capture. Same `refund.authorize` factor-only step-up, lifetime, single consumption and lookup (receipt contract §17f). No migration; activates no Billing or Payment behaviour |
| H. S0-C14 (ADOPTED CONTRACT, the Owner's S0-C14 Step 0 GO, 2026-11-06; **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY (S0-C14 WP A to D, 2026-11-06, the Owner's WP GOs; local branch, integration checkpoint pending): not production-certified and not real-money ready**; S0 §1.5 S0-C14 items 10, 11) | Two factor-only purposes (`billing.recovery_restriction.suspend`, `billing.recovery_restriction.revoke`) and binding operations, `recovery_restriction_suspend` and `recovery_restriction_revoke`, each bound to audience `billing-service`, the Company, the suspension id (chosen by Billing's caller BEFORE issuance and part of the digest, as a fraud-hold placement's id is), the obligation, its Organization, the loss's dispute, the completed refund case of the overlap and a CLOSED `reasonCode`: `refund_chargeback_overlap` (suspend) or `owner_reinstated_restriction` (revoke); any other value, free text or field is `receipt_binding_invalid` (the Owner's WP A finalization, 2026-11-06). Same lifetime, single consumption and lookup. No migration. ADR-0067 is not edited; F-22 stays open and gains these two operations |

#### AUTH-02 Consume a receipt

| Part | Contract |
|---|---|
| A. Frozen | Bound audience only, under deny-by-default `AUTH_SERVICE_POLICY`; one conditional update (digests, `issued`, unexpired, issuer still active Owner of `companyId`); idempotent on `consumeRef`; a different `consumeRef` → `409`; consumption is the commit point; `authority_revoked` before it (ADR-0067 decisions 3, 4); `consumeRef` permanent (S0 §3.7) |
| B. Route and DTO | PROPOSED: service token; `{secret, binding, consumeRef}` → `200 {receiptId, consumeRef, consumedAt, approvedBy:{userId}, companyId}` (receipt contract §5.2) |
| C. Errors, idempotency | FROZEN `authority_revoked`, 409 on a different `consumeRef`; PROPOSED `consume_ref_conflict`, `receipt_invalid`, `receipt_expired`, `receipt_binding_invalid`. Class N on `consumeRef`; guard `UNIQUE(consumeRef)` |
| D. Existing | none; Auth has no service-callee route today |
| E. Open, gates | Q4, Q7, Q9, Q12. Stage S2-Auth. Confidence M |

#### AUTH-03 Look up a consumption

| Part | Contract |
|---|---|
| A. Frozen | A lookup by `consumeRef` recovers a lost consumption response without the secret (ADR-0067 decision 3) |
| B. Route and DTO | PROPOSED: service token of the consuming caller only; `{consumeRef, binding}` → `200` (the AUTH-02 response) or `404 not_found` when no consumption matches this `consumeRef`, caller and binding (receipt contract §5.3); a successful lookup never authorizes an attempt other than the one whose id is `consumeRef` |
| C. Errors, idempotency | `not_found` (IMPLEMENTED code); class R |
| D. Existing | none |
| E. Open, gates | Q8 (margin used by the caller), Q9; ADR-0035 C4 reading in receipt contract §11.3. Stage S2-Auth. Confidence M |

#### AUTH-04 New factor-only step-up purposes

| Part | Contract |
|---|---|
| A. Frozen | `refund.authorize`, factor only (ADR-0067 decision 1). A step-up is frozen for: cash corrections (S0 FC-8), the L-4 late-settlement application with factor step-up (S0 §3.4; ADR-0044 B14), fraud holds (S0 §1.1), refund authorization |
| B. Route and DTO | IMPLEMENTED route `POST /auth/admin/step-up`. PROPOSED purpose names: `refund.authorize` (name FROZEN), `billing.assistance.correct`, `billing.late_settlement.apply`, `billing.fraud_hold.place`, all factor-only |
| C. Errors, idempotency | IMPLEMENTED `step_up_unsupported`, `verification_failed`; class: existing step-up behaviour |
| D. Existing | `STEP_UP_METHODS` (`apps/auth-service/src/owner/step-up.service.ts`) |
| E. Open, gates | **Q11**: whether any other Owner action (fee caps, fee approval, Platform configuration, catalog changes, write-off, surplus resolution, dispute decision, fact association, legal hold, event re-emission) requires a step-up, and its purpose name. Stage S2-Auth. Confidence M |
| F. S5c prerequisite (Owner decision H-1, option B, 2026-10-28) | **IMPLEMENTED in Auth only** (`apps/auth-service/src/owner/step-up.service.ts`): two distinct factor-only purposes (TOTP or passkey, never the secret key), `billing.assistance.correct` (BIL-19) and `billing.assistance.dispute.resolve` (BIL-22; resolves Q11 for the assistance dispute decision only). Issued through the existing `POST /auth/admin/step-up` with the existing lifetime; verified and consumed by billing-service through `POST /auth/step-up/verify` with the Owner's own bearer: bound to that owner, session and exact purpose, single use, so a correction proof never resolves a dispute and vice versa. No new method, route or verification path. Declaring the purposes activates no Billing operation: BIL-19 and BIL-22 stay unimplemented until S5c's own decisions. Q11 stays open for every other Owner action |
| G. S6e prerequisite (the Owner's R6E-3, 2026-10-29) | **IMPLEMENTED in Auth only**: the dedicated factor-only purpose `payment.dispute.decide` (TOTP or passkey, never the secret key; resolves Q11 for the Payment dispute decision, PAY-11). Auth-local: consumed only by the issuance of an AUTH-01 receipt with the new `dispute_decision` binding `{operation, audience: payment-service, companyId, disputeId, paymentId, decision: contest \| accept}`, never by `POST /auth/step-up/verify`; each receipt operation consumes only its own purpose. The receipt is bound to the exact dispute, payment, decision, Company and audience (receipt contract §17a). No migration; activates no Payment operation |
| H. S6e-H prerequisite (the Owner's H-2, 2026-10-29) | **IMPLEMENTED in Auth only**: two distinct factor-only purposes, `billing.fraud_hold.place` and `billing.fraud_hold.release` (TOTP or passkey, never the secret key; resolves Q11 for BIL-27). Auth-local: each consumed only by the issuance of its own AUTH-01 receipt, `fraud_hold_place` `{companyId, holdId, beneficiaryUserId, productId, reason}` or `fraud_hold_release` `{companyId, holdId, beneficiaryUserId, productId}`, audience `billing-service`; never by `POST /auth/step-up/verify`. A placement proof never releases, nor the reverse, and neither issues a refund or dispute receipt. No migration; activates no Billing operation |
| I. S6f prerequisite (the Owner's R6F-5, 2026-10-29) | **IMPLEMENTED in Auth only**: the factor-only purpose `billing.recovery_surplus.record_external` (TOTP or passkey, never the secret key; resolves Q11 for BIL-30's external repayment record). Auth-local: consumed only by the issuance of an AUTH-01 `recovery_surplus_external` receipt `{companyId, surplusId, organizationId, amount, currency}`, audience `billing-service`; never by `POST /auth/step-up/verify`. No migration; activates no Billing operation |
| J. S6g prerequisite (the Owner's R6G-1, R6G-3, 2026-10-30) | **IMPLEMENTED in Auth only**: the factor-only purpose `billing.late_settlement.apply` (TOTP or passkey, never the secret key; resolves Q11 for BIL-32, S0 §3.4 L-4 condition 1). Auth-local: consumed only by the issuance of an AUTH-01 `late_settlement_apply` receipt `{companyId, lateSettlementId, assistanceRequestId, beneficiaryUserId, reasonCode}` (`reasonCode` ∈ `cash_not_returned_attested` / `cash_not_returned_evidenced`, closed), audience `billing-service`; never by `POST /auth/step-up/verify`. No migration; activates no Billing operation |
| K. S6h prerequisite (the Owner's R6H-3, R6H-8, 2026-10-30) | **IMPLEMENTED in Auth only**: the factor-only purposes `payment.provider_fact.associate` (PAY-13; Payment consumes it) and `billing.recovery.write_off` (BIL-34; Billing consumes it), TOTP or passkey, never the secret key (resolves Q11 for both). Auth-local: each consumed only by the issuance of its own AUTH-01 receipt, `provider_fact_associate` `{companyId, factId, kind, amount, currency, targetType: payment \| refund_authorization, targetId}` (audience `payment-service`) or `recovery_write_off` `{companyId, obligationId, organizationId, amount, currency}` (audience `billing-service`); never by `POST /auth/step-up/verify`. No AUTH-03b (R6H-9). No migration; activates no Payment or Billing operation |

#### AUTH-05 Step-up verification for services

| Part | Contract |
|---|---|
| A. Frozen | Verified human authority through Auth; no delegation of a reusable credential ([ADR-0050](../adr/0050-platform-administration-and-verified-human-authority.md); ADR-0067 Context) |
| B. Route and DTO | IMPLEMENTED `POST /auth/step-up/verify`; PROPOSED use by Billing and Payment for the AUTH-04 purposes they enforce |
| C. Errors, idempotency | IMPLEMENTED codes; the proof is single-use |
| D. Existing | `apps/auth-service/src/auth/auth.controller.ts`, `StepUpService.verifyForService` |
| E. Open, gates | Q11. Stage S2-Auth. Confidence H |

#### AUTH-06 `AUTH_SERVICE_POLICY` and inbound service tokens

| Part | Contract |
|---|---|
| A. Frozen | Deny by default; Auth's first service-callee route; payment-service admitted and recorded with the ADR-0042 admissions (ADR-0067 decision 3 and Consequences) |
| B. Route and DTO | PROPOSED configuration `{"callers":{"payment-service":{"operations":["authorization_receipt.consume","authorization_receipt.lookup"]}}}` through the generic service-kit caller policy (`libs/service-kit/src/service-auth/caller-policy.ts`); a new inbound `SERVICE_TOKENS` in Auth |
| C. Errors, idempotency | the service-kit caller-policy refusal (IMPLEMENTED mechanism); configuration errors at boot |
| D. Existing | none in Auth; the mechanism exists in other services (for example `RELEASE_SERVICE_POLICY`) |
| E. Open, gates | **Q9**. Stage S2-Auth. Confidence M |
| F. S6e-H (the Owner's H-2, 2026-10-29) | **IMPLEMENTED**: `AUTH_SERVICE_POLICY` may also admit `billing-service` (any other caller still refuses to boot). Each receipt binding names its ONE audience (`payment-service` for refunds and dispute decisions, `billing-service` for fraud holds) and AUTH-02 consumes only for that caller (`receipt_binding_invalid` otherwise) |

#### AUTH-07 Live membership and Platform checks used by Billing

| Part | Contract |
|---|---|
| A. Frozen | Billing checks memberships live through `/auth/me`; `billing_platform` is written only after a live `/auth/platform-access` check; failures are closed (`503`) (S0 §3.6) |
| B. Route and DTO | IMPLEMENTED `GET /auth/me`, `GET /auth/platform-access/:platformId`; PROPOSED Billing clients |
| C. Errors, idempotency | class R; an unavailable Auth gives `503` at the consumer with no mutation |
| D. Existing | `apps/auth-service/src/auth/auth.controller.ts`, `apps/auth-service/src/platform/platform.controller.ts` |
| E. Open, gates | OD-07 (which membership facts identify a school actor). Stage S3d, S5. Confidence H |
| F. S3d (Owner, 2026-10-26) | `billing_platform` written only after the live checks (BIL-01 F). Existing user-token routes keep the live `/auth/me` check per request (regression-tested: no cache; an inactive or revoked user `401`; Auth down `503`). No school membership authority added: **OD-07 deferred to S5** |

#### AUTH-08 Organization-administrator grant facts (R-6a)

| Part | Contract |
|---|---|
| A. Frozen | S0 §3.10 lists "the R-6a correction of the organization-administrator grant facts" in the Auth group; the roadmap makes its specification (DOC-1) a prerequisite of S2-Auth's R-6a work package (roadmap §1.4, G-3). Nothing else about R-6a is recoverable |
| B. Route and DTO | IMPLEMENTED `GET /auth/grants` → `GrantFacts {userId, kind, companyId, platformAssignments, organizationAdminMemberships}`; no change is proposed here |
| C. Errors, idempotency | class R; unchanged |
| D. Existing | `apps/auth-service/src/auth/grants.service.ts`: `organizationAdminMemberships` lists the member's `active`, admin-flagged memberships and does not consult Organization, Platform or Company lifecycle state. This observation is evidence only; it is **not** authority to define the correction |
| E. Open, gates | **OD-R6a**. Blocks the R-6a work package of S2-Auth only. Confidence L |
| F. Owner disposition D-2 (2026-10-30) | R-6a is not a dependency of the S1 to S6 pre-lifecycle certification scope. Its only current consumer, organization-service's `org_admin` metadata authority, is unreachable while organization-service is not authoritative. R-6a's specification (DOC-1) and certification are required no later than the **earlier** of (a) Organization authority activation (F6/F7) and (b) the first lifecycle-enabled release (V5-2). S2 may be certified for development without it; the R-6a work package stays **OPEN** and is not deferred to V3. Nothing about R-6a's content is decided here (DOC-1 is still not in the repository) |

#### AUTH-09 Administrator tenure during suspension

| Part | Contract |
|---|---|
| A. Frozen | Gate C-6, decided with C-3 (S0 §6); S7 conditional (roadmap §4.7) |
| B. Route and DTO | none proposed |
| C. Errors, idempotency | — |
| D. Existing | none |
| E. Open, gates | C-3, C-6. Excluded from initial Core V2 unless approved. Confidence L |
| F. Owner scope decision (2026-11-01) | S7 excluded from Core V2. C-6 stays an OPEN decision, deferred with the lifecycle work ([V3 roadmap](../CORE-V3-ROADMAP.md)); no semantics are defined here. In Core V2 no Company, Platform or Organization can be inactive (S0-C7); account suspension (`user.isActive`) is unchanged |

### 5.2 Organization

#### ORG-00 No Core V2 contract

| Part | Contract |
|---|---|
| A. Frozen | No Organization route in Core V2; human hierarchy reads deferred until authority activation; organization-service stays non-authoritative; G6 and F7 unchanged (S0 §3.6, §3.10, §5) |
| B. Route and DTO | none |
| C. Errors, idempotency | — |
| D. Existing | unchanged |
| E. Open, gates | S8 only if authorized (PR #319 reconciliation, C-5, A5.4-G1). Confidence H |
| F. Owner scope decision (2026-11-01) | S8 is excluded from this S-INT. C-5 (operator Organization creation) and human hierarchy reads are deferred with their F6/F7 dependencies ([V3 roadmap](../CORE-V3-ROADMAP.md)). PR #319 awaits a read-only, change-by-change A5.4-G1 assessment; its RED changes stay blocked and any reconciliation needs its own authorization. No Organization route in Core V2 (unchanged) |

### 5.3 Billing

Callers named "Owner" are the active Owner of the Company that owns the Platform, verified live (S0 §3.6). "School actor" is the
Organization-side actor of an assistance request: its identity in an active Organization is **OD-07**, and in an inactive one gate
**V-5** (S0 §6).

#### BIL-01 Platform commercial configuration (`billing_platform`)

| Part | Contract |
|---|---|
| A. Frozen | A commercial-configuration projection with an immutable `companyId`, written only by the Owner after a live `/auth/platform-access` check; fail closed `503`; one currency per Platform (S0 §3.6, §1.1) |
| B. Route and DTO | PROPOSED `POST /billing/admin/platforms/:platformId`; Owner bearer; `{currency}` → `201 {platformId, companyId, currency, createdAt}` (`companyId` taken from Auth, never from the body) |
| C. Errors, idempotency | PROPOSED `billing_platform_exists` (409); `503` when Auth is unavailable. Class N; guard primary key `platformId`; `companyId` immutable (trigger) |
| D. Existing | Billing has a Platform currency configuration (`apps/billing-service/db/migrations/0009_platform_currency.sql`) |
| E. Open, gates | OD-02 (relation to the existing configuration), Q11 (step-up). Stage S3d. Confidence M |
| F. S3d decisions (Owner, 2026-10-26) | **OD-02 resolved:** `billing_platform` is the authoritative Core V2 Platform currency configuration (the existing `currency` reference list); `platform_currency` (0009) is superseded for Core V2, kept with its data, no new callers, no destructive migration. **Q11 for BIL-01:** no step-up in S3d. **Route:** `POST` and `GET /billing/admin/platforms/:platformId` approved; `{currency}` → `201 {platformId, companyId, currency, createdAt}`; identical repeat `200`; another currency `409 billing_platform_exists`, only ever for the verified Owner's own Platform (an unknown or another Company's Platform is the collapsed `404`). **Authority:** live `/auth/grants` (Owner, their Company) then `/auth/platform-access/:platformId`; no new Auth route, purpose or permission. **Enforcement:** a new `organization` / `personal` product requires its Platform's row (`platform_not_configured`, 409) and its prices that currency; no backfill. Broader catalog rules: S3g. IMPLEMENTED S3d |

#### BIL-02 Owner product catalog

| Part | Contract |
|---|---|
| A. Frozen | Every recurring product declares `platformId` and `subscriptionTarget ∈ {none, organization, personal}`, immutable after its first sale, independent of `entitlementKind` (ADR-0044 B1; S-5; [ADR-0045](../adr/0045-commercial-entitlementkind-compatibility-fields.md)); no product for recovery (DB-4) |
| B. Route and DTO | PROPOSED `POST /billing/admin/products`; Owner; existing product fields plus `platformId`, `subscriptionTarget` → product |
| C. Errors, idempotency | IMPLEMENTED `product_conflict`, `invalid_product_request`; PROPOSED `product_target_immutable` (409). Class K; guard DB-4 composite key `(id, subscriptionTarget)` |
| D. Existing | `POST /billing/products`, producer service only (`apps/billing-service/src/catalog/products.controller.ts`) |
| E. Open, gates | Catalog gate (S0 §6); Q10, Q11. Stage S3a (fields), S3g (Owner route). Confidence M |
| F. S3g (Owner decisions D-CAT-1 to D-CAT-10, 2026-10-26) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (`0027_owner_catalog_provenance.sql`, `src/catalog/owner-catalog.*`). **D-CAT-1:** the catalog-management capability is built; every catalog VALUE (codes, names, descriptions, durations, amounts, availability dates) stays **OD-05** and nothing is configured. **D-CAT-5 routes (Platform-scoped):** `POST /billing/admin/platforms/:platformId/products` `{code, name, description?, entitlementKind?}` → `201` product (producer-route representation) / identical repeat `200 Idempotent-Replayed` / `409 product_conflict`; `POST .../products/:productId/archive` → `200` (repeat `200 Idempotent-Replayed`); `GET .../products` → `200 {products: [{...product, prices: [...]}]}` (every status). Unknown fields `400 invalid_product_request` (no seller, Platform, target, producer or status from the body). **Authority:** live `/auth/grants` (Owner, their Company) then `/auth/platform-access/:platformId`; fail closed `503`; operator / member `403`; a service token `401`, never forwarded; no step-up (**D-CAT-3**, Q11 answered for these commands). The Platform's `billing_platform` row is required (`409 platform_not_configured`); another Company's Platform, another Platform's product and a producer's product are one `404`. **D-CAT-5a:** `personal` products only; Owner Organization products are not built. **D-CAT-2:** seller `company:<billing_platform.companyId>`, a SIMULATION reference (B-001, B-007 open). **D-CAT-8 Option C:** reserved provenance `billing-owner` (refused as a `SERVICE_TOKENS` caller; never an invoice producer; the database refuses an Owner product of any other shape); producer routes and Organization workflows unchanged; ordinary producer invoices keep their existing scope (a producer asserting the same Company seller can still invoice an Owner price: B-029 / B-031, not redesigned here). **D-CAT-4:** natural key (Company, code), full immutable content (provenance and Platform included) compared before a replay (Q10 for these commands: no second mechanism; the rows are permanent). **D-CAT-10:** codes unique per Company across its Platforms. **D-CAT-9:** `product.created` / `product.archived` record the Owner (`user`, `owner`), organization `null` (an additive audit-contract widening; Audit's production deployment is separately authorized and must precede Billing's) |

#### BIL-03 Owner price catalog

| Part | Contract |
|---|---|
| A. Frozen | Prices and plan durations are decided at the catalog gate before any catalog configuration (S0 §6) |
| B. Route and DTO | PROPOSED `POST /billing/admin/prices`; Owner; existing price fields |
| C. Errors, idempotency | IMPLEMENTED `price_conflict`, `invalid_price_request`, `unsupported_currency`. Class K |
| D. Existing | `POST /billing/prices`, producer service only |
| E. Open, gates | Catalog gate (values); Q10, Q11. Stage S3g. Confidence L |
| F. S3g (Owner decisions D-CAT-1 to D-CAT-10, 2026-10-26) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (BIL-02 F for authority, isolation and provenance). `POST /billing/admin/platforms/:platformId/products/:productId/prices` `{clientReference, unitAmount, intervalUnit, intervalCount, effectiveFrom}` → `201` price; identical repeat `200 Idempotent-Replayed`; other terms `409 price_conflict`; unknown fields (`currency`, `interval`, `productId`, ...) `400 invalid_price_request`; the currency is the Platform's (S3d) and the interval `recurring`; a currency the deployment no longer supports `422 unsupported_currency`. `POST .../prices/:priceId/retire` → `200` (`retiredAt` set once; repeat `200 Idempotent-Replayed`). **D-CAT-6:** prices coexist (several periods, amounts and future start dates per product; every sale names its `priceId`); no single-active-price rule; every price write and retirement locks its product (`FOR NO KEY UPDATE`; archive `FOR UPDATE`; order product then price), also on the producer routes. **D-CAT-7:** unchanged: retiring blocks new invoices, checkouts and Organization subscriptions on that price (so renewals of a subscription fixed to it), archiving blocks every price of the product and new fee proposals; issued invoices, drafts created earlier, settlements, purchases and entitlements are untouched; no renewal-on-retired-price policy. **D-CAT-9:** `price.created` / `price.retired` record the Owner |

#### BIL-04 Fee caps

| Part | Contract |
|---|---|
| A. Frozen | The Owner sets caps and approves; the school fee is optional, approved, student-funded and ≥ 0 (S0 §1.1) |
| B. Route and DTO | PROPOSED `PUT /billing/admin/platforms/:platformId/fee-caps`; Owner; DTO **OPEN** |
| C. Errors, idempotency | OPEN; class K |
| D. Existing | none |
| E. Open, gates | **OD-03**, Q10, Q11. Stage S3f. Confidence L |
| F. S3f (Owner decisions A1 to A5, 2026-10-26) | IMPLEMENTED (`0025_fee_caps_delegations_proposals.sql`, `src/fees/`). One maximum FIXED fee per Platform in its S3d currency, minor units, ≥ 0; no percentage; no cap = permitted fee 0 (A1). `PUT` `{amount}` → `201 {platformId, version, amount, currency, createdAt}` (a new immutable version) or `200` (unchanged); versions are the database's (A2). Owner bearer live; no step-up (A5). Idempotency class K: required `Idempotency-Key` per actor, bound to the exact request, permanent (≥ 90 days), success replayed, `409 idempotency_key_conflict` otherwise (A5) |

#### BIL-05 Fee delegations

| Part | Contract |
|---|---|
| A. Frozen | Delegated operators propose; operators never approve in Core V2 (S0 §1.1) |
| B. Route and DTO | PROPOSED `POST /billing/admin/platforms/:platformId/fee-delegations`; Owner; DTO **OPEN** |
| C. Errors, idempotency | OPEN; class K |
| D. Existing | none |
| E. Open, gates | **OD-03**. Stage S3f. Confidence L |

| F. S3f (Owner decisions A1 to A5, 2026-10-26) | IMPLEMENTED (`0025_fee_caps_delegations_proposals.sql`, `src/fees/`). `POST` `{operatorUserId}` → `201 {id, platformId, operatorUserId, createdAt, revokedAt}` (`200` when active already): one operator, one Platform; the operator must be of the Owner's Company with an ACTIVE assignment to the Platform (live `GET /auth/admin/operators/:id/platform-assignments`, Owner bearer), else the collapsed 404; no expiry. Revocation (A3, route implied by the decision): `POST /billing/admin/platforms/:platformId/fee-delegations/:delegationId/revoke`, final, append-only |
#### BIL-06 Fee proposals

| Part | Contract |
|---|---|
| A. Frozen | A delegated operator proposes a fee within the Owner's caps (S0 §1.1) |
| B. Route and DTO | PROPOSED `POST /billing/platforms/:platformId/fee-proposals`; operator with an active Platform assignment and a delegation; DTO **OPEN** |
| C. Errors, idempotency | PROPOSED `fee_above_cap` (422); class K |
| D. Existing | none |
| E. Open, gates | **OD-03**. Stage S3f. Confidence L |

| F. S3f (Owner decisions A1 to A5, 2026-10-26) | IMPLEMENTED (`0025_fee_caps_delegations_proposals.sql`, `src/fees/`). `POST` `{organizationId, productId, amount}` → `201` pending. Live: the operator kind (`/auth/grants`), Platform access (`/auth/platform-access`), the Organization on this Platform (`/auth/admin/organizations/:id`, else `403 organization_not_permitted`); an active delegation (else `403 operation_not_permitted`); an ACTIVE `personal` subscription product of the Platform (else `409 product_not_available`); amount within the CURRENT cap (`422 fee_above_cap`); one pending per (Organization, product) (`409 fee_proposal_pending_exists`). Withdrawal by the proposer while delegated: `POST .../fee-proposals/:id/withdraw` (A4, route implied) |
| G. S3g (D-CAT-8 Option C, 2026-10-26) | A new proposal names an Owner product (provenance `billing-owner`) only: `409 product_not_available` otherwise, and `fee_proposal_06_owner_product` refuses any other at insert. An already-submitted proposal is never re-judged (insert-only guard; the Owner still decides it) |
#### BIL-07 Fee proposal approval

| Part | Contract |
|---|---|
| A. Frozen | Only the Owner approves (S0 §1.1) |
| B. Route and DTO | PROPOSED `POST /billing/admin/fee-proposals/:id/approve`; Owner |
| C. Errors, idempotency | PROPOSED `fee_proposal_not_pending` (409); class K |
| D. Existing | none |
| E. Open, gates | **OD-03**, Q11. Stage S3f. Confidence L |

| F. S3f (Owner decisions A1 to A5, 2026-10-26) | IMPLEMENTED (`0025_fee_caps_delegations_proposals.sql`, `src/fees/`). `approve` re-checks the CURRENT cap transactionally (`422 fee_above_cap`) and records `capVersion`; `reject` (A4, route implied: `POST /billing/admin/fee-proposals/:id/reject`); decisions once (`409 fee_proposal_not_pending`); an unknown or another Company's proposal is the collapsed 404. An approved fee is immutable; the latest approval supersedes prospectively; at the point of use (S5) `billing_fee_for_use` re-checks the current cap (`usable`) (A2). A Platform's fee writes are serialized by one advisory lock taken in the triggers |
#### BIL-08 Invoice routing record at issue

| Part | Contract |
|---|---|
| A. Frozen | When an invoice leaves `draft`, Billing records an immutable `invoice_entitlement` with a server-determined purpose and target; at most one entitlement-bearing line; malformed routing refused at issue; settled money on a malformed invoice changes no entitlement and opens reconciliation (ADR-0044 B2, B9; S0 DB-1 to DB-3, DB-9, DB-10) |
| B. Route and DTO | IMPLEMENTED `POST /billing/invoices/:id/issue`; PROPOSED: the routing record is internal and never client-supplied; the invoice representation gains `purpose` and `target` |
| C. Errors, idempotency | IMPLEMENTED `ambiguous_subscription_obligation`, `invalid_state_transition`; PROPOSED `invoice_routing_invalid` (422). Guards DB-1 to DB-3, DB-9, DB-10 |
| D. Existing | invoices and lines (`apps/billing-service/db/migrations/0003_invoice.sql`, `0004_invoice_line.sql`); no routing record |
| E. Open, gates | none beyond G-1, G-2 (DOC-3). Stage S3a. Confidence M |

#### BIL-09 Organization settlement guard and fixed grace

| Part | Contract |
|---|---|
| A. Frozen | The Organization Subscription starts or extends a period only with a same-transaction `subscription_settlement` of an `organization_subscription` routing record; the direct `activate()` / `renew()` are retired first (B3, S-4, DB-11). Grace exactly 24 hours after `currentPeriodEnd`, UTC, frozen per period; same-row check `status = 'pending' OR graceUntil = currentPeriodEnd + interval '24 hours'`; `SUBSCRIPTION_GRACE_DAYS` replaced (B13; S0 §3.9) |
| B. Route and DTO | IMPLEMENTED `GET /billing/organizations/:organizationId/entitlement` → `{valid, expiresAt}` (service token), shape unchanged; no new route |
| C. Errors, idempotency | IMPLEMENTED `subscription_grace_unavailable` becomes unreachable for Organization Subscriptions (PROPOSED disposition at review). Guard DB-11 |
| D. Existing | `apps/billing-service/src/subscriptions/`; optional `SUBSCRIPTION_GRACE_DAYS` (`apps/billing-service/src/config/billing-config.ts`) |
| E. Open, gates | DOC-5 before S3e (roadmap §8). Stage S3b, S3e. Confidence H |
| F. S3e (2026-10-26) | IMPLEMENTED (`0024_fixed_organization_grace.sql`): `graceUntil = currentPeriodEnd + interval '24 hours'` written by the settlement with the period; same-row check `subscription_grace_fixed` = `status = 'pending' OR (graceUntil IS NOT NULL AND graceUntil = currentPeriodEnd + interval '24 hours')` (the explicit `IS NOT NULL` closes SQL's NULL-passes-CHECK gap in the frozen wording); the lifecycle guard no longer clears `graceUntil` on an `active -> active` move (a cancellation toggle kept no grace in V1); `SUBSCRIPTION_GRACE_DAYS` retired and refused at startup; existing rows never rewritten (0024 refuses to apply over a different grace). `subscription_grace_unavailable`: unreachable, kept as a defensive refusal. Personal: no grace (unchanged). DOC-5 done |
| G. S3e implementation clarifications (Owner-confirmed, 2026-10-26) | (1) `subscription_grace_fixed` carries an explicit `graceUntil IS NOT NULL`: under PostgreSQL's three-valued logic a CHECK whose expression is NULL passes, so the frozen wording alone would admit an established Organization Subscription with no grace. This enforces the frozen invariant as written; S0 §3.9 is unchanged. (2) The Organization entitlement read's `expiresAt` is the **exclusive access-validity deadline**: `graceUntil` (the period end plus the 24-hour grace), or an earlier `effectiveTerminationAt`; it is not the paid-period end. `valid` holds while `currentPeriodStart <= now < expiresAt`. The Personal read (BIL-11) has no grace: its `expiresAt` is the end of the paid span run |

#### BIL-10 Direct checkout of personal Premium

| Part | Contract |
|---|---|
| A. Frozen | An authenticated, active, eligible member buys an active Platform-scoped product of a configured Platform; no membership required; no authorization granted; no school fee; purpose `direct_purchase`, payer = beneficiary (FC-12; [OD] D2; ADR-0044 B2); no second checkout while a payment is uncertain (I-10) |
| B. Route and DTO | PROPOSED `POST /billing/checkout/direct`; member bearer; `{platformId, productId, priceId}` → `201 {invoiceId, paymentRequestId, paymentId}` |
| C. Errors, idempotency | PROPOSED `product_not_available` (409), `platform_not_configured` (409), `checkout_uncertain` (409), `member_not_eligible` (403); IMPLEMENTED-style `503` when Auth is unavailable. Class M; guards `(producer, paymentRequestId)`, DB-3, DB-10 |
| D. Existing | none (invoice and payment-request creation exist for service producers) |
| E. Open, gates | **OD-01** (eligibility). Stage S3f; S3/S4 joint checkpoint (roadmap §4.4). Confidence M |

| F. S3f (2026-10-26) | Initially blocked (B-007 / B-028; then D4: the seller identity). Superseded by G |
| G. S3f checkout (Owner decisions D1 to D6, D4 Option A; 2026-10-26) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION CERTIFICATION ONLY** (`0026_direct_checkout.sql`, `src/checkout/`). `POST /billing/checkout/direct`, member bearer, `Idempotency-Key`, `{platformId, productId, priceId}` → `201 {invoiceId, paymentRequestId, paymentId: string \| null, status}` (`200` for the buyer's unfinished checkout of the same product and price, or a replay). Eligibility (B6): live `/auth/me`, active and `adminTier = null` (else `403 member_not_eligible`; a service token 401). **Seller (D4 Option A): the Platform's Company in S3d `billing_platform` is the SIMULATION COMMERCIAL SELLER REFERENCE, not a verified legal seller and not a claim that it is Nawara's registered operating Company**; the product's Company seller reference must equal it (else `409 product_not_available`). **Snapshots (D1): version-2 REFERENCE snapshots from verified facts only** (`companyId`, `platformId`; `userId`), `legalIdentity: not_determined`; not a legally certified invoice identity. B-028 narrowly (D2): this is the only user-initiated invoice; one line, quantity 1, `direct_purchase`, payer = beneficiary = the member, no Organization; invoice, issue, routing and payment request in one transaction; Billing issues as the reserved internal producer `billing-checkout` (D3: no service token may bear the name; a commit-time database guard refuses any other shape under it). Asynchronous (D5): the existing dispatcher sends the request; `paymentId` stays null until Payment returns one; polling via the payer's `GET /billing/payment-requests/:id`; another price while unfinished is `409 checkout_uncertain`; idempotency class M (per buyer, the exact request, permanent ≥ 90 days). Locale (D6): `system:1`, negotiated en/fr/ar. Settlement only through the verified `payment.succeeded` path (S3c). **Production refuses checkout** (the route is not mounted under `NODE_ENV=production` and the service refuses too); **B-001 and B-007 remain production blockers**; this does not resolve the legal issuer |
| H. S3g (D-CAT-8 Option C, 2026-10-26) | Checkout sells an Owner product (provenance `billing-owner`) only: `409 product_not_available` otherwise, and `invoice_line_96_checkout_owner_product` refuses any other line of a `billing-checkout` invoice at insert. An existing checkout invoice, its payment request and its settlement are never re-judged (insert-only guard) |
#### BIL-11 Personal entitlement read

| Part | Contract |
|---|---|
| A. Frozen | `GET /billing/users/:userId/platforms/:platformId/products/:productId/entitlement`, service-token only, `200 {valid, expiresAt}`; consumers treat an unavailable answer as not entitled; no Personal grace (ADR-0044 B6, B13.2) |
| B. Route and DTO | FROZEN route and response (ADR-0044 B6); caller policy operation name PROPOSED |
| C. Errors, idempotency | IMPLEMENTED-style `not_found` collapse; class R |
| D. Existing | none |
| E. Open, gates | none. Stage S3c. Confidence H |
| F. S3e (Owner-confirmed, 2026-10-26) | Zero grace preserved: `expiresAt` is the exclusive end of the uninterrupted run of paid spans containing `now`, never extended by a grace; unlike the Organization read (BIL-09 G), whose `expiresAt` includes the 24-hour grace |

#### BIL-12 A member's own personal subscriptions

| Part | Contract |
|---|---|
| A. Frozen | Personal Subscriptions are owned by the named user, per user + Platform + product, portable across that Platform's Organizations; leaving or losing an Organization membership never revokes one, and buying one grants no Platform authorization and no membership (S0 §1.1, D2, FC-12; ADR-0044 B4). No Personal grace (B13.2). Human authority is verified live through Auth per request, failing closed (S0 §3.6, §8) |
| B. Route and DTO | **Owner-approved (D-B2, D-B3, 2026-11-01); IMPLEMENTED (#424, `65aaaf1`), development and simulation only.** `GET /billing/me/platforms/:platformId/personal-subscriptions?limit=&cursor=`; the caller's own member bearer → `200 {items: [{productId, valid, expiresAt}], nextCursor}`, `Cache-Control: no-store`. Replaces the earlier unscoped proposal (`GET /billing/me/personal-subscriptions` → `{platformId, productId, validUntil}`) |
| C. Errors, idempotency | Owner-approved; IMPLEMENTED (#424); no new error code (§6): `401` (no, malformed, unknown or revoked bearer, or a service token, never forwarded to Auth); `403 member_not_eligible` (an inactive user, an Owner or an Operator); `503` when Auth cannot answer (the kit client's fail-closed answer, as BIL-10); `400` for a `platformId` that is not a UUID, a `limit` outside 1–100, or a cursor that is not exactly what Billing encodes (the existing localized messages). Class R; no audit record, no event, no rate limit |
| D. Existing | **IMPLEMENTED (#424, `65aaaf1`).** `apps/billing-service/src/subscriptions/member-personal-subscriptions.controller.ts` (route, guard, OpenAPI), `member-personal-subscriptions.service.ts`, `member-personal-subscriptions.module.ts`; B6's calculation shared unchanged as `PersonalSubscriptionRepository.entitlementOf` with `listForUser`; BIL-10's member rule shared as `src/auth/verified-member.ts` (`MemberVerifier`; checkout's answers and log lines unchanged) |
| E. Open, gates | none open. Development and simulation only until Billing's production activation is separately authorized (D-B6, DG-4): `MemberPersonalSubscriptionsModule.register` mounts nothing when `NODE_ENV=production`; B6 is unaffected. Stage S3c. Confidence H |
| F. Owner decisions D-B1 to D-B7 (2026-11-01) | **D-B1:** in Core V2, S3 personal-subscription scope. **D-B4, caller:** an authenticated, active, eligible member with no admin tier, verified live through Auth `/auth/me` on every request, as BIL-10. No Platform or Organization membership is required (S0 D2, FC-12; B4 portability). The user is taken only from Auth's answer, never from the path, the query or a cursor. **D-B5, items:** every recorded `personal_subscription` of that user on the path's Platform (a product with at least one recorded purchase), whatever its validity, including expired, reversed and held subscriptions and archived products. Organization Subscriptions and non-personal products are never listed. An unknown, unconfigured or other tenant's Platform is `200` with the caller's empty result, revealing nothing. **D-B3, values:** `valid` and `expiresAt` are exactly B6's `{valid, expiresAt}` for that user, Platform and product (the same calculation, `PersonalSubscriptionRepository.entitlement`), every item evaluated at one server instant per request; an invalid subscription is `valid: false, expiresAt: null`. No purchase history, period, payment amount, price, reversal cause or fraud-hold state or reason is exposed. **D-B6, pages:** Billing's strict unsigned cursor (ADR-0034, `src/common/pagination.ts`), newest subscription first (`createdAt`, then `id`), `limit` default 20, maximum 100. The verified user and the path's Platform filter every query independently of the cursor, so a cursor can only position within the caller's own rows. **D-B7:** this entry was recorded before any implementation (#423) and marked IMPLEMENTED once the code and its tests merged (#424) |
| G. Validity, as B6 computes it (Owner-approved conditions) | Expiry: `valid: false, expiresAt: null` once the run of kept periods has ended, never extended by a grace (B13.2). A purchase while a period is still running stacks at the end of that run and keeps the billing anchor; one after a lapse starts a new run (B-025 amendment, K-3 Option D). A completed refund or a direct purchase's final-lost chargeback reverses that purchase and re-lays later periods (B5, B10); a provisional dispute or a partial chargeback changes nothing. An assisted purchase is listed like a direct one; its final-lost chargeback keeps the student's entitlement (B10: the direct/assisted distinction is preserved). A fraud hold makes the subscription `valid: false` while it lasts; after release, the denied paid time is compensated, exactly as B6 computes (S6e-H C-1). An L-4-applied late settlement is included from its application instant (S6g). Pending assistance requests, cash-return obligations and recovery payments never create a purchase and never appear (B8). No new financial state, migration, event or lifecycle dependency |
| H. Not an access decision (Owner condition) | Informational, for the member's own view of their subscriptions; never the authority for application access. Product backends decide access through B6 (BIL-11), service-token only, and treat an unavailable answer as not entitled. The Platform in the path limits what one call returns; it does not isolate one client from another holding the same member bearer, whose Auth identity is global |
| I. Implementation evidence (#424, 2026-11-01) | As recorded above, verified against the merged source. "Newest first" compares the creation time at millisecond precision (the precision the cursor carries), then `id`, so subscriptions created in the same millisecond are neither skipped nor repeated across a page boundary. Tests on real PostgreSQL: `apps/billing-service/test/member-personal-subscriptions.e2e-spec.ts` (callers, isolation, validity states, the monthly calendar and no grace, pages and cursors, every table unchanged by the read, production refusal) and B6 parity at one instant (`test/support/member-read.ts`) inside the refund, chargeback, dispute and fraud-hold flows (`refund-cases.e2e-spec.ts`), the assisted purchase (`assisted-settlement.e2e-spec.ts`) and the L-4 late settlement (`late-settlements.e2e-spec.ts`). CI `core-ci-passed` 24/24 on `212b819` |

#### BIL-13 Assistance request (Pay with School)

| Part | Contract |
|---|---|
| A. Frozen | Student-initiated with consent; blocked while T1, T2, T3 or inactivity applies (new requests only); no wallets, seats or manual settlement (S0 §1.1, FC-9; [OD] D6; DN-1) |
| B. Route and DTO | PROPOSED `POST /billing/assistance-requests`; student bearer; `{organizationId, productId, priceId, consent: true}` → `201 {id, status, consentAt}` |
| C. Errors, idempotency | PROPOSED `assistance_restricted` (409, with `restriction ∈ {T1, T2, T3, inactive}`), `product_not_available` (409). Class K (no money moves until BIL-16); guard: one purchase per request later (DB-12) |
| D. Existing | none |
| E. Open, gates | **OD-04** (fee selection), V-4 (inactivity source). Stage S5a. Confidence M |
| F. S5a (Owner D-1 to D-3, D-7, 2026-10-27) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0029_assistance_request.sql`, `src/assistance/`; the Owner's D-1 to D-12, 2026-10-27). Not mounted under `NODE_ENV=production` and refused by the service too; no flag enables it (D-8, D-12). Live `/auth/me` for the caller's own bearer on every request (a service token 401; Auth or the Organization reference unavailable 503, nothing written); class-K idempotency (`Idempotency-Key` per actor, bound to the exact command, permanent, success replayed, `409 idempotency_key_conflict`) (D-10); audit intent in the same transaction (D-9). Valid only while no scope can be inactive (S0 §3.6.4): V-4, V-5 and OD-R6a remain open dependencies of any activation. **D-2:** the beneficiary is the caller: an active ordinary member (`adminTier` null) with an `active` membership in `organizationId` whose Platform is the Organization reference's Platform; else `403 member_not_eligible` (one answer, unknown Organization included); no domain role. **D-3:** `{organizationId, productId, priceId, consent: true}` (the literal boolean; anything else `400 invalid_assistance_request`); consent and its database time (`consentAt`) persist and cover the exact frozen terms; no separate consent step. **D-1 (OD-04):** Billing freezes the product, the authoritative price (an effective, unretired recurring price of an active Owner-catalog personal product of the Platform; `409 platform_not_configured` / `product_not_available`, `422 price_not_available`), `baseAmount` = its unit amount, the Organization's current approved fee from `billing_fee_for_use` (0 when none), the currency, `feeProposalId`, the Platform's current `feeCapVersion` and `totalAmount = baseAmount + feeAmount`; an approved fee above the current cap is `409 fee_not_usable` (never reduced); the database's insert guard re-derives every term under the Platform's fee lock and the terms never change afterwards; a later financial operation re-applies the cap rules without rewriting the consent. **D-7:** one unresolved request per (beneficiary, Organization, product), `409 assistance_request_open`, enforced by a lock and a partial unique index; only `declined` releases it (a cash report does not; S5b / S5c define resolution). → `201` the request (additive: its frozen terms). **D-8:** T1, T2, T3 and inactivity are not evaluated here (S5d); `assistance_restricted` is not yet returned. No invoice, payment request, payment, purchase, entitlement or domain event |
| H. S5d admission (Owner S5D-4, S5D-5, S5D-8, 2026-10-28) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0032_assistance_restrictions.sql`, `src/assistance/assistance-restrictions.ts`, `assistance-restriction.service.ts`, `restriction-reader.guard.ts`; the Owner's S5D-1 to S5D-8, 2026-10-28). Not mounted under `NODE_ENV=production`; the service refuses too. One authoritative model, `billing_assistance_restrictions(organization, at)`, derived from durable rows only (no restriction ledger, no repeat-violation state): **T1** (S5D-1) a request still `cash_collected` past `settleBy`, kept while its obligation is unresolved, cleared by a verified settlement or the beneficiary's confirmation (L-4 not implemented); **T2** (S5D-2) a cash-return obligation `open` or `return_reported`, cleared only by the beneficiary's confirmation (no return deadline). Organization scope only (S5D-3). **T3** (S6f) and **`inactive`** (D6, V-4) are reserved kinds with no source: D6 is NOT enforced, no lifecycle state is inferred from `/auth/me`, platform access or membership (S5D-7); V-4, V-5 and OD-R6a stay open. **S5D-4:** while any restriction applies to the request's Organization, creation is `409 assistance_restricted` with `restrictions` (every kind, deterministic order) and the compatible singular `restriction` (the first); kinds only, never another beneficiary's ids, amounts or payment references; it precedes the D-7 check. **S5D-5:** the Organization advisory lock (`billing_assistance_organization_lock`) is the first lock of creation, the late-report-capable cash-collection report, the sweep's obligation insert, the beneficiary's confirmation and the assisted purchase; order (payment rows) → Organization → request → obligation → dispute; the insert guard re-takes it and re-evaluates the model at `clock_timestamp()` (`assistance_request_restricted`). **S5D-8:** only creation is restricted: cash collection on an already-pending request, settlement, verified success, late evidence, return reports, confirmation, disputes, responses, Owner corrections and resolutions, decline, the sweep and reads never check restrictions |

#### BIL-14 Assistance request decline

| Part | Contract |
|---|---|
| A. Frozen | S0 §3.10 lists "decline" in the assistance group |
| B. Route and DTO | PROPOSED `POST /billing/assistance-requests/:id/decline`; actor **OPEN** |
| C. Errors, idempotency | PROPOSED `assistance_request_not_pending` (409); class K |
| D. Existing | none |
| E. Open, gates | **OD-09**. Stage S5a. Confidence L |
| F. S5a (Owner D-4, 2026-10-27) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0029_assistance_request.sql`, `src/assistance/`; the Owner's D-1 to D-12, 2026-10-27). Not mounted under `NODE_ENV=production` and refused by the service too; no flag enables it (D-8, D-12). Live `/auth/me` for the caller's own bearer on every request (a service token 401; Auth or the Organization reference unavailable 503, nothing written); class-K idempotency (`Idempotency-Key` per actor, bound to the exact command, permanent, success replayed, `409 idempotency_key_conflict`) (D-10); audit intent in the same transaction (D-9). Valid only while no scope can be inactive (S0 §3.6.4): V-4, V-5 and OD-R6a remain open dependencies of any activation. **D-4 (OD-09):** a `pending` request is declined by its beneficiary or by an Organization actor of its Organization (D-5); a beneficiary who is also an administrator declines as the beneficiary. The authenticated actor (`declinedBy`, `declinedByRole`) and the database time (`declinedAt`) are recorded; final. No body. No relation: the collapsed `404`; not pending (declined, or cash already reported): `409 assistance_request_not_pending` |

#### BIL-15 Cash collection report

| Part | Contract |
|---|---|
| A. Frozen | `cashCollectedAt` asserted by the school, `reportedAt` server time, `consentAt ≤ cashCollectedAt ≤ reportedAt`; `settleBy = cashCollectedAt + 72h`; a late report is born overdue; cash alone never activates and never settles a payment (FC-8; S0 §1.2 D-6; ADR-0035 C1; ADR-0068) |
| B. Route and DTO | PROPOSED `POST /billing/assistance-requests/:id/cash-collection`; school actor; `{cashCollectedAt}` → `{reportedAt, settleBy, overdue}` |
| C. Errors, idempotency | PROPOSED `cash_collection_time_invalid` (422), `cash_collection_already_reported` (409). Class K; one report per request (corrections only through BIL-19) |
| D. Existing | none |
| E. Open, gates | **OD-07**, V-5. Stage S5a. Confidence M |
| F. S5a (Owner D-5, D-6, D-11, 2026-10-27) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0029_assistance_request.sql`, `src/assistance/`; the Owner's D-1 to D-12, 2026-10-27). Not mounted under `NODE_ENV=production` and refused by the service too; no flag enables it (D-8, D-12). Live `/auth/me` for the caller's own bearer on every request (a service token 401; Auth or the Organization reference unavailable 503, nothing written); class-K idempotency (`Idempotency-Key` per actor, bound to the exact command, permanent, success replayed, `409 idempotency_key_conflict`) (D-10); audit intent in the same transaction (D-9). Valid only while no scope can be inactive (S0 §3.6.4): V-4, V-5 and OD-R6a remain open dependencies of any activation. **D-5 (OD-07, assistance cash collection):** the S4e A-2 actor: an active ordinary member with an `active` membership carrying `isOrganizationAdmin` in exactly the request's Organization, whose Platform is the Organization reference's and the request's; an Owner or Operator tier alone grants nothing; never the beneficiary of the same request (`403 operation_not_permitted`; the database also refuses it); no relation is the collapsed `404`. **D-6:** `pending → cash_collected` only; `{cashCollectedAt}` (RFC 3339 with a zone, at most milliseconds; `400` otherwise) is the asserted event time, `reportedAt` the database time, `settleBy = cashCollectedAt + 72 hours` exactly, `consentAt ≤ cashCollectedAt ≤ reportedAt` (`422 cash_collection_time_invalid`; database CHECKs); once only (`409 cash_collection_already_reported`); a declined request `409 assistance_request_not_pending`. **Overdue is derived**, never stored: unresolved and the database's current time past `settleBy` (`billing_assistance_overdue`); in S5a a `cash_collected` request is unresolved, so a late report is overdue from its first instant. → `200` the request with `{reportedAt, settleBy, overdue}`. **D-11:** the report is the complete frozen total (no caller amount, no partial collection); it never activates, settles, pays, emits a Payment success or discharges anything |
| G. S5a assistance read (Owner D-10, 2026-10-27) | **IMPLEMENTED (simulation only, as F).** `GET /billing/assistance-requests/:id`: the beneficiary (still an active ordinary member) or an Organization actor of the request's Organization (D-5), live; every other caller and an unknown id is the collapsed `404`. Returns the frozen terms, the timestamps, `declinedByRole` (no other actor identifier) and the derived `overdue`. Class R |

#### BIL-16 Assisted settlement

| Part | Contract |
|---|---|
| A. Frozen | The school pays Nawara the full base price electronically; purpose `assisted_settlement`, target `personal`, Organization payer, beneficiary the consenting student; at most one open or uncertain channel per request; one purchase per request; verified settlement activates (ADR-0044 B2, B7, B14; S0 DB-5, DB-12, DB-13; S0 §1.1) |
| B. Route and DTO | PROPOSED `POST /billing/assistance-requests/:id/settlement`; school actor → `201 {invoiceId, paymentRequestId, paymentId}`; amount and beneficiary server-determined |
| C. Errors, idempotency | PROPOSED `settlement_channel_open` (409), `assistance_request_not_settleable` (409). Class M; guards DB-5, DB-12, DB-13, `(producer, paymentRequestId)` |
| D. Existing | none |
| E. Open, gates | **OD-07**, **OD-08**, V-5. Stage S5b. Confidence M |
| F. S5b (Owner E-1 to E-7, E-10 to E-13, 2026-10-27) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0030_assisted_settlement.sql`, `src/assistance/`; Payment `caller-admission.policy.ts`, `payment.service.ts`; the Owner's E-1 to E-13, 2026-10-27). Not mounted under `NODE_ENV=production`; the services refuse too; the sweep never runs there; production Payment configuration refuses the grant. Valid only while no scope can be inactive (V-4, V-5, OD-R6a open). **E-1:** the S5a D-5 Organization actor of the request's Organization (live), never its beneficiary (`403`), anyone else the collapsed `404`; only `cash_collected`, before `settleBy`, no purchase, no obligation (`409 assistance_request_not_settleable`); no body; money-command idempotency (class M, permanent); `201 {invoiceId, paymentRequestId, paymentId: null}` — the existing asynchronous dispatcher contacts Payment and the request's read shows each channel's payment-request status and `paymentId` once Payment supplies it. **E-2:** Payment's narrow `payment.create.assisted_settlement` (only `billing-service` may hold it; refused in production configuration; no wildcard) is the ONLY grant admitting `assisted_settlement`; the broad `payment.create.organization_payer` no longer admits it and stays default-denied for `recovery_settlement` (S6f); the S4e Organization-scope check is unchanged. **E-3, E-4:** one transaction opens the channel, creates and issues an invoice under the reserved producer `billing-assistance` (no service token may bear the name; a commit-time guard refuses any other shape): Organization payer = `organizationId`, the Platform's Company as the simulation seller reference, reference snapshots (`legalIdentity: not_determined`), exactly one line of the request's FROZEN price, quantity 1, at the frozen base and currency (a price retired or a product archived since consent does not stop it; nothing else bypasses availability), never the fee; routed `assisted_settlement` → `personal`, beneficiary = the request's, `assistanceRequestId` with the DB-5 composite FK; its payment request is the single B-026 exception. **E-5 (DB-13):** `assistance_settlement_channel` = one invoice and its payment request; `open` (created / requested), `uncertain` (being sent), `closed` only on Payment's final failed / cancelled / expired (or a final refusal), never on time or retries, `settled` only with the purchase; one open or uncertain per request (`409 settlement_channel_open`); a closed channel may be retried before `settleBy`. **E-7:** a verified success on an open or uncertain channel, even past `settleBy`, records the beneficiary's purchase (B4 ledger, assisted arm, DB-12), settles the channel and the request; one that can no longer apply (channel closed, purchase or obligation exists) keeps the invoice `paid` and the provider evidence, creates no purchase, changes no obligation and is recorded append-only in `assistance_late_settlement` for S6h (L-1 to L-3; no L-4, no refund). Payment emits no `payment.succeeded` for a payment already final (S4c F-4): such a late success reaches Billing only through S6h, not as an event. **E-10:** `settled` resolves the request (frees the S5a D-7 slot; overdue clears). **E-11:** the fee is validated against the current cap when frozen and again when cash collection is recorded (`409 fee_not_usable`; the cap version is kept as `collectionFeeCapVersion`); settlement pays only the base and never re-checks or reprices it. **E-12:** no new event type; Payment never calls Billing. **E-13:** audit `assistance_request.settlement_requested` |

#### BIL-17 Cash return recorded by the school

| Part | Contract |
|---|---|
| A. Frozen | A failed settlement opens a full cash-return obligation including the school's fee (FC-8; S0 §1.1) |
| B. Route and DTO | PROPOSED `POST /billing/cash-return-obligations/:id/return`; school actor; `{returnedAt}` → obligation `{status}` |
| C. Errors, idempotency | PROPOSED `cash_return_not_open` (409). Class K; append-only |
| D. Existing | none |
| E. Open, gates | **OD-07**, V-5. Stage S5b. Confidence M |
| F. S5b (Owner E-6, E-8, E-9, E-13, 2026-10-27) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0030_assisted_settlement.sql`, `src/assistance/`; Payment `caller-admission.policy.ts`, `payment.service.ts`; the Owner's E-1 to E-13, 2026-10-27). Not mounted under `NODE_ENV=production`; the services refuse too; the sweep never runs there; production Payment configuration refuses the grant. Valid only while no scope can be inactive (V-4, V-5, OD-R6a open). **E-6:** `cash_return_obligation` is opened only by Billing's sweep, under the request row lock (the assisted purchase's lock), when ALL hold: the database time is past `settleBy`; no purchase; no open or uncertain channel (an uncertain Payment holds it back, with no release timeout); every attempted channel is definitively closed; no obligation exists; after the deadline no new channel starts. **E-8:** one per request; the Organization (debtor) owes the beneficiary (creditor) the frozen `totalAmount` (base + fee) in the frozen currency; `openedAt` is database time; statuses `open` and `return_reported` only (no `confirmed_returned`, dispute or `superseded_by_settlement` yet); never deleted. **E-9:** `POST /billing/cash-return-obligations/:id/return` `{returnedAt}` by the Organization actor, never the beneficiary (`403`; the database refuses it too); the complete frozen amount (no partial return, no amount field); `cashCollectedAt ≤ returnedAt ≤ reportedAt` (`422 cash_return_time_invalid`, additive); only from `open` (`409 cash_return_not_open`); `200` the obligation `return_reported`, which does NOT discharge it and does not resolve the request; class K. **E-13:** audit `cash_return_obligation.opened` (system actor `assistance_sweep`) and `cash_return_obligation.return_reported` |

#### BIL-18 Cash return confirmation by the student

| Part | Contract |
|---|---|
| A. Frozen | The student's confirmation or dispute is a discharge action that stays available (DN-1.2) |
| B. Route and DTO | PROPOSED `POST /billing/cash-return-obligations/:id/confirm`; student bearer → obligation `{status: 'confirmed_returned'}` |
| C. Errors, idempotency | PROPOSED `cash_return_not_reported` (409). Class K |
| D. Existing | none |
| E. Open, gates | none beyond S5. Stage S5c. Confidence M |
| F. S5c (Owner H-3, J-4, J-6, 2026-10-28) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0031_assistance_resolution.sql`, `src/assistance/assistance-resolution.service.ts`, `assistance-owner.guard.ts`; the Owner's H-1 to H-7 and J-1 to J-6, 2026-10-28). Not mounted under `NODE_ENV=production`; the service refuses too. Valid only while no scope can be inactive (V-4, V-5, OD-R6a open). Class-K idempotency (D-10, permanent); audit intent in the same transaction; lock order request → obligation → dispute (H-7). No S5c action creates, pays, refunds or reverses an invoice, payment, purchase or entitlement, or touches a settlement channel or a verified Payment fact; a late success stays with S6h (E-7). `resolved_by_owner` stays reserved and inactive (J-2). **H-3:** only the request's beneficiary (still an active ordinary member, live) confirms; the Organization actor is `403`, anyone else (an Owner included) the collapsed `404`; the database refuses any other `confirmedBy`. Only `return_reported` → `confirmed_returned` (`409 cash_return_not_reported` while `open`, additive `409 cash_return_already_confirmed`); no body. **J-4:** refused while a dispute of the request is open (`409 assistance_dispute_open`, also enforced by the database). **J-6:** the same transaction moves the request `cash_collected → returned` (a commit-time guard binds the two), which resolves it, frees the D-7 slot and clears overdue. `confirmedAt` is the database's time. Audit `cash_return_obligation.confirmed` |

#### BIL-19 Owner correction of an assistance record

| Part | Contract |
|---|---|
| A. Frozen | Corrections are append-only, Owner-only, with step-up; violations are never erased (`superseded_by_correction`) (FC-8) |
| B. Route and DTO | PROPOSED `POST /billing/admin/assistance-requests/:id/corrections`; Owner with step-up (AUTH-04 `billing.assistance.correct`); `{field, value, reasonCode}` → correction |
| C. Errors, idempotency | PROPOSED `correction_not_permitted` (409). Class K; append-only |
| D. Existing | none |
| E. Open, gates | Q11 (purpose name), correctable field set **OPEN** (OD-04 for fees). Stage S5c. Confidence M |
| F. S5c (Owner H-1, H-2 option A, 2026-10-28) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0031_assistance_resolution.sql`, `src/assistance/assistance-resolution.service.ts`, `assistance-owner.guard.ts`; the Owner's H-1 to H-7 and J-1 to J-6, 2026-10-28). Not mounted under `NODE_ENV=production`; the service refuses too. Valid only while no scope can be inactive (V-4, V-5, OD-R6a open). Class-K idempotency (D-10, permanent); audit intent in the same transaction; lock order request → obligation → dispute (H-7). No S5c action creates, pays, refunds or reverses an invoice, payment, purchase or entitlement, or touches a settlement channel or a verified Payment fact; a late success stays with S6h (E-7). `resolved_by_owner` stays reserved and inactive (J-2). **Route** `POST /billing/admin/assistance-requests/:id/corrections` `{field, value, reasonCode}`; the Owner (live `/auth/grants`; an operator or a member `403 operation_not_permitted`) of the request's Platform (live `/auth/platform-access`; else the collapsed `404`), with a fresh factor step-up `billing.assistance.correct` (header `X-Step-Up-Token`; Auth AUTH-04 F) consumed once through `POST /auth/step-up/verify` (`403 step_up_required` when missing or refused; a replay of the same key and command spends no proof). **H-2 option A:** `field ∈ {cashCollectedAt, returnedAt}` (the Organization-asserted times only; nothing monetary), `reasonCode ∈ {actor_entry_error, evidence_contradicts_report}`; the time must have been reported (`409 correction_not_permitted`, also for an unchanged value) and keep `consentAt ≤ cashCollectedAt ≤ reportedAt` and `cashCollectedAt ≤ returnedAt ≤ returnReportedAt` against the other effective time (`422 correction_time_invalid`); validation runs before the proof is spent. Append-only `assistance_correction` (sequence, superseded value, Owner, database time); the original evidence, `settleBy`, overdue, the obligation, channels, purchases and payments never change; the effective value is derived (`billing_assistance_effective_time`). Audit `assistance_request.corrected` (one record per correction). Voiding a report, monetary corrections, obligation cancellation and fact replacement are **not** implemented (H-2 limited) |

#### BIL-20 Student dispute

| Part | Contract |
|---|---|
| A. Frozen | Student disputes have no cutoff; 7 days is an escalation target only (FC-8) |
| B. Route and DTO | PROPOSED `POST /billing/assistance-requests/:id/disputes`; student bearer; `{reasonCode}` → dispute |
| C. Errors, idempotency | class K |
| D. Existing | none |
| E. Open, gates | dispute reason vocabulary **OPEN**. Stage S5c. Confidence M |
| F. S5c (Owner H-4, J-1, J-3, J-4, 2026-10-28) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0031_assistance_resolution.sql`, `src/assistance/assistance-resolution.service.ts`, `assistance-owner.guard.ts`; the Owner's H-1 to H-7 and J-1 to J-6, 2026-10-28). Not mounted under `NODE_ENV=production`; the service refuses too. Valid only while no scope can be inactive (V-4, V-5, OD-R6a open). Class-K idempotency (D-10, permanent); audit intent in the same transaction; lock order request → obligation → dispute (H-7). No S5c action creates, pays, refunds or reverses an invoice, payment, purchase or entitlement, or touches a settlement channel or a verified Payment fact; a late success stays with S6h (E-7). `resolved_by_owner` stays reserved and inactive (J-2). **H-4:** the beneficiary only (Organization actor `403`, anyone else `404`), no filing cutoff, `{reasonCode}` ∈ `cash_not_returned`, `collection_not_made`, `collection_time_incorrect`, `return_time_incorrect` (no free text, no evidence store); one open dispute per request (`409 assistance_dispute_open`, partial unique index). **J-3:** the request must carry cash evidence (`cash_collected`, `settled` or `returned`); `cash_not_returned` needs a cash-return obligation and `return_time_incorrect` a reported return (`409 dispute_not_permitted`); a dispute without an obligation is informational and changes nothing financial; a dispute of a resolved request never re-takes its D-7 slot. **J-4:** an open dispute blocks the beneficiary's confirmation only; it never blocks a verified Payment success or the sweep. `escalationDue` (open for more than seven days, database time) is a target only. Audit `assistance_dispute.opened` |

#### BIL-21 School dispute response

| Part | Contract |
|---|---|
| A. Frozen | The school's dispute response is a discharge action (DN-1.2) |
| B. Route and DTO | PROPOSED `POST /billing/assistance-disputes/:id/responses`; school actor → response |
| C. Errors, idempotency | class K |
| D. Existing | none |
| E. Open, gates | **OD-07**, V-5. Stage S5c. Confidence M |
| F. S5c (Owner H-5, J-5, 2026-10-28) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0031_assistance_resolution.sql`, `src/assistance/assistance-resolution.service.ts`, `assistance-owner.guard.ts`; the Owner's H-1 to H-7 and J-1 to J-6, 2026-10-28). Not mounted under `NODE_ENV=production`; the service refuses too. Valid only while no scope can be inactive (V-4, V-5, OD-R6a open). Class-K idempotency (D-10, permanent); audit intent in the same transaction; lock order request → obligation → dispute (H-7). No S5c action creates, pays, refunds or reverses an invoice, payment, purchase or entitlement, or touches a settlement channel or a verified Payment fact; a late success stays with S6h (E-7). `resolved_by_owner` stays reserved and inactive (J-2). **H-5:** the S5a D-5 Organization actor of the request's Organization, never its beneficiary (`403`); `{position: accepts | contests}`; once per dispute (`409 dispute_response_exists`), only while open (`409 assistance_dispute_not_open`); evidence only: it closes, discharges and changes nothing. **J-5:** the Organization may still report the cash return (BIL-17) while a dispute is open; the report is evidence and closes nothing. Audit `assistance_dispute.responded`. OD-07 is resolved for this response only; V-5 stays open |

#### BIL-22 Owner dispute resolution

| Part | Contract |
|---|---|
| A. Frozen | Owner resolutions are part of the discharge set (DN-1.2) |
| B. Route and DTO | PROPOSED `POST /billing/admin/assistance-disputes/:id/resolution`; Owner → resolution |
| C. Errors, idempotency | class K |
| D. Existing | none |
| E. Open, gates | Q11 (step-up). Stage S5c. Confidence M |
| F. S5c (Owner H-6, J-1, J-2, 2026-10-28) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0031_assistance_resolution.sql`, `src/assistance/assistance-resolution.service.ts`, `assistance-owner.guard.ts`; the Owner's H-1 to H-7 and J-1 to J-6, 2026-10-28). Not mounted under `NODE_ENV=production`; the service refuses too. Valid only while no scope can be inactive (V-4, V-5, OD-R6a open). Class-K idempotency (D-10, permanent); audit intent in the same transaction; lock order request → obligation → dispute (H-7). No S5c action creates, pays, refunds or reverses an invoice, payment, purchase or entitlement, or touches a settlement channel or a verified Payment fact; a late success stays with S6h (E-7). `resolved_by_owner` stays reserved and inactive (J-2). **Route** `POST /billing/admin/assistance-disputes/:id/resolution` `{outcome, correctionId}`; the Owner of the request's Platform (live), no Operator, with a fresh factor step-up `billing.assistance.dispute.resolve` (Q11 resolved for this action; a correction proof never resolves). **J-2:** the only outcome is the nonfinancial `timestamp_corrected`: a `collection_time_incorrect` or `return_time_incorrect` dispute, closed on an Owner correction of exactly that time appended after the dispute opened (`409 resolution_not_permitted` otherwise; the database enforces it too; `409 assistance_dispute_not_open`). **J-1:** a `cash_not_returned` or `collection_not_made` dispute has no resolution in S5c and stays open; no Owner action marks an obligation paid, manufactures a confirmation, releases a disputed debt, voids a report or changes Payment evidence. Audit `assistance_dispute.resolved` |

#### BIL-23 Refund case

| Part | Contract |
|---|---|
| A. Frozen | Owner-only; full purchase, or a full refund of a payment that produced no entitlement; no new case while a dispute on the payment is open (ADR-0067 decision 6; [OD] D3, D4; S0 §1.1) |
| B. Route and DTO | PROPOSED `POST /billing/admin/refund-cases`; Owner; `{paymentId, reason}` → `201 {id, paymentId, companyId, amount, currency, status}` (amount server-computed) |
| C. Errors, idempotency | PROPOSED `refund_dispute_open` (409), `refund_case_exists` (409). Class K; guard: one open case per payment (PROPOSED) |
| D. Existing | none |
| E. Open, gates | Q1, Q2 (`reason`, `legalOverride` origin). Stage S6a. Confidence M |
| F. S6a (Owner R6A-1 to R6A-7, 2026-10-28) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0033_refund_case.sql`, `src/refunds/`; the Owner's R6A-1 to R6A-9, 2026-10-28). Not mounted under `NODE_ENV=production`; the service refuses too. Opening or cancelling a case creates no refund attempt, contacts neither Payment nor Auth's receipts, moves no money and changes no invoice, payment request, purchase, entitlement or obligation (R6A-6, R6A-8); refund execution (S6b), completion (S6c) and reversal (S6d) are not implemented. **Route** `POST /billing/admin/refund-cases` `{paymentId, reason, legalOverride?}` + `Idempotency-Key` (class K, permanent) → `201 {id, paymentId, companyId, platformId, organizationId, amount, currency, status, eligibility, reason, legalOverride, openedAt, cancelledAt, completedAt, attempts: []}`. **R6A-2:** the Owner verified live (`/auth/grants`; an operator, a member or an Organization administrator `403 operation_not_permitted`) whose Company is the invoice's seller Company and to whose Company the sold Platform belongs (live `/auth/platform-access`); another Company's payment, an Organization-sold one or an unknown one is the collapsed `404`. **R6A-1:** a paid payment request with Payment's `paymentId` and an applied `payment.succeeded` receipt (the verified capture); its invoice's lines name one Platform; the basis is a `direct_purchase` / `assisted_settlement` purchase not reversed, a late assisted settlement held for reconciliation, or a `non_entitlement` invoice; an `organization_subscription` payment, an uncaptured one or one with no such basis is `409 refund_not_eligible`. The amount and currency are the payment request's full captured amount (no partial refund, no caller amount: `400 invalid_refund_request`). **R6A-3:** an open dispute is `409 refund_dispute_open`; an unanswerable dispute source `503`; the boundary (`PAYMENT_DISPUTE_EXPOSURE`) answers `none` only because Payment has no dispute records before S6e, which must supply authoritative status before disputes are active. **R6A-4, R6A-5:** `reason` ∈ `duplicate_charge`, `service_not_provided`, `customer_request`, `late_settlement_unapplied`, `legal_requirement`; `legalOverride` (default false) is stored and audited and bypasses nothing. **R6A-6:** at most one `open` or `completed` case per payment (`409 refund_case_exists`, a partial unique index); `POST /billing/admin/refund-cases/:id/cancel` (no body, class K) moves `open → cancelled` (`409 refund_case_not_open` otherwise), after which the payment may get a new case; `completed` is reserved for S6c (the database refuses it now) and terminal; S6b must refuse a cancellation once refund processing has begun (no attempt can exist before it; no conflict with a frozen rule was found). **R6A-7:** no step-up to open (the factor-only `refund.authorize` belongs to S6b). The database re-derives every reference, the full amount and the basis under the payment request's row lock. Audit `refund_case.opened` and `refund_case.cancelled` (Owner actor; version 1, the Company and Platform recorded as changes: granting them as trusted scope stays a separate catalog decision, S2-Audit D3) |
| G. R6H-5 (the Owner's decision, 2026-10-30; Auth #402) | **Capture-specific cases IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0041_capture_specific_refund_cases.sql`, `src/refunds/refund-case.service.ts`). `{paymentId, captureFactId, reason, legalOverride?}` opens eligibility `capture_specific` for ONE verified capture the ordinary refund cannot return; the amount and currency are the capture's, read from Payment's evidence (`GET /payment/payments/:id/captures/:factId`, `payment.read`, Billing's own token; never a request value; Payment unanswerable is 503 `refund_payment_unavailable`, nothing written). Basis (`captureBasis`): `late_capture` (the payment ended unpaid; the request too; no purchase), `duplicate_capture` (a further capture of a succeeded payment: another capture of the settling attempt, another attempt's, or an associated one), `unrouted_capture` (the settling capture of a paid request with no routing record; its applied receipt). A contested capture, one already refunded or in flight, and a basis Billing's own records contradict are refused. Uniqueness: one live case per capture fact; the S6a rule (one live case per payment) holds for ordinary cases; no capture-specific case while an ordinary case of the payment is open, no ordinary case while a capture-specific case is open or an `unrouted_capture` case exists. The relay names the capture (PAY-07 H); completion records `none / capture_refunded`: no purchase reversal, entitlement change, cash-return obligation or recovery debt. Audit `refund_case.opened` with eligibility `capture_specific` (one enum value; no new action or key) |
| H. S0-C8 (the Owner's LS-6, LS-7, 2026-11-01) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (#434, #435; Billing `0043_late_success_settlement.sql`, `0044_late_success_purchase.sql`; approved as the text below). A refund case of a late assisted settlement whose evidence is Payment's late success (S0-C8 item 1 b) carries that capture (`captureFactId`, basis `late_capture`) and no `payment.succeeded` receipt. It is executed by Payment's capture-specific refund (Payment and Auth unchanged) and completes with outcome `none` (L-3). After an L-4 application, such a purchase is refunded as a `personal_purchase` case carrying the same capture, with S6d's effects. **One live (not cancelled) refund case per `captureFactId`, whatever its eligibility**; the R6H-5 exclusions are kept |
| I. S0-C12 D-B (ADOPTED #467; IMPLEMENTED for Core V2 development and simulation only by the Owner's S0-C12 Billing GO: `0048` `billing_recovery_capture_refundable` and `billing_refund_case_insert_guard`; `refund-case.service.ts` `openCapture`) | S0-C12 item 4. The capture-specific refund case (`captureBasis` `late_capture`) becomes admissible for a `recovery_settlement` payment **only** when: its capture is that payment's own verified, uncontested fact (Payment's R6H-5 read); no `recovery_payment` names its late success; the amount and currency are that capture's own. Today `0041` refuses every `recovery_settlement` payment (`refund_case_not_eligible`) and `refund-case.service.ts` refuses it before. Everything else unchanged: Owner receipt, idempotency, dispute exposure, contradiction refusal, one active case per capture, Payment's own checks. Never a counted recovery payment, a surplus, a principal or another capture |
| J. S0-C12 FN-1 (ADOPTED CONTRACT, the Owner's FN-1 GO, 2026-11-04; S0 §1.5 S0-C12 items 14 to 20; **IMPLEMENTED for development and simulation only**) | **Item 14(d):** Billing opens no new capture-specific case for a fact of an ambiguous attempt unless the provider holds refund permission (`refund_not_eligible`), which Billing learns from Payment's `refundableOnItsOwn`; completed and already authorized refunds stand. `simulation` and `test` hold that permission, so R6H-5 simulation behaviour is unchanged; no real provider does. It does not override D-B (`0048`): a recovery capture with no eligible recorded late success stays in review with no refund route. **Item 17:** a well-formed read of that fact with a 1 to 16 character non-ISO currency is `409 refund_not_eligible`, no value in the answer; unavailable, invalid or inconsistent Payment evidence stays `503 refund_payment_unavailable`. |

#### BIL-24 Refund authorization relay

| Part | Contract |
|---|---|
| A. Frozen | Billing relays the receipt secret in memory only; a completed case refuses every new attempt (`409 refund_case_completed`) (ADR-0067 decision 5; FC-3) |
| B. Route and DTO | PROPOSED `POST /billing/admin/refund-cases/:id/authorizations`; Owner; `{receiptSecret, expiresAt}` → `{refundAttemptId, status: 'authorized'}`; Billing calls PAY-07 |
| C. Errors, idempotency | FROZEN `refund_case_completed`; relayed PAY-07 errors. Class M; replay hash excludes the secret; guard one attempt per consumption (S0 §3.7) |
| D. Existing | none |
| E. Open, gates | receipt contract §10.3. Stage S6b. Confidence M |
| F. S6b (Owner R6B-7, R6B-10, 2026-10-28) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Payment `0017_refund_attempt.sql`, `src/refunds/`; Billing `0034_refund_authorization_relay.sql`, `src/refunds/`; the Owner's R6B-1 to R6B-10 with the R6B-3, R6B-8, R6B-9 and R6B-10 amendments, 2026-10-28). Not mounted under `NODE_ENV=production`. **Route** `POST /billing/admin/refund-cases/:id/authorizations` `{receiptSecret}` (nothing else: no `expiresAt`, which Auth alone decides, R6B-9) + `Idempotency-Key` (class M; the fingerprint is the case only, never the secret). In order (R6B-10): the Owner verified live (as BIL-23) and the case's own binding (amount, currency, reason, `legalOverride`, payment, Company); the dispute boundary (an open dispute `409 refund_dispute_open`, an unanswerable one `503`); under the case's row lock a durable `refund_authorization_relay` with a refund attempt id Billing generates (one relay per case while it may still refund: `409 refund_authorization_in_progress`; a completed case `409 refund_case_completed`; not open `409 refund_case_not_open`) and the audit intent `refund_case.authorization_relayed` (Owner actor; version 1; payment, attempt, Company and Platform as changes), committed BEFORE PAY-07 is called with Billing's own service token and the secret in memory only (F-12). Payment's answer is mirrored only when it proves something (`attemptStatus`: Payment's attempt states, or `rejected` with Payment's permanent pre-attempt refusal); a timeout, a 5xx or an auth fault proves nothing: the relay stays `unconfirmed` (`503 refund_payment_unavailable`). The same key resumes the same relay and attempt id (PAY-07 then requires the same receipt: another one `409 refund_authorization_conflict`). Answers: `refund_authorization_invalid` / `refund_authorization_expired` (409), `refund_authorization_unresolved` (503), `refund_rejected_by_payment` (409, `{reason}` Payment's code). A `RefundRelayReconciler` keeps each mirror current from PAY-08 (monotonic; a backwards report is refused by the database). **Cancellation** (R6A-6 narrowed by R6B-10): `409 refund_processing_started` unless every relay of the case is PROVEN by Payment to have ended unconsumed and undispatched (`authorization_expired`, `authorization_refused`, `rejected`); enforced by a database trigger too. No completion (S6c), reversal (S6d) or obligation |
| G. S6c (Owner R6C-9, R6C-10, 2026-10-29) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Payment `0018_refund_allocation.sql`, `src/refunds/refund-allocation.service.ts`; Billing `0035_refund_case_completion.sql`, `src/refunds/refund-completion.service.ts`; the Owner's R6C-1 to R6C-12, 2026-10-29). Billing completes the case from Payment's authoritative completion only: its verified `refund.case_completed` (bound on `billing.payment-events`, verified-only, ADR-0057 §13.5) or, when the event is lost, Payment's PAY-08 read by the relay reconciler. Strict binding before anything is written: the case and its payment, the full amount and currency, a relay Billing itself recorded for the case and Payment's authorization; `liveMode` false. One transaction under the case lock: `refund_case_completion` (append-only; one per case and per authorization; the verified event id as its receipt, or `reconciliation`), `open → completed` at Payment's completion time (the database admits it only with that evidence), audit `refund_case.completed` (`payment_event_consumer` or `payment_reconciler`; v1, no scope; Payment's authorization id recorded as `refund_approval_id`, because a change key naming `authorization` is screened as sensitive). A redelivery or the event after the reconciler is a duplicate; a mismatch or another authorization is never applied (dead-lettered for review). A completed case refuses every new relay (`409 refund_case_completed`). **R6C-10**: no purchase reversal, entitlement change, obligation, chargeback, recovery or reconciliation case (S6d to S6h); `refund_case_completion` is the durable evidence S6d consumes once |
| H. S6d (Owner R6D-1 to R6D-6, 2026-10-29) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0036_refund_commercial_effects.sql`, `src/refunds/refund-effect.service.ts`; the Owner's R6D-1 to R6D-6 with amendments, 2026-10-29). The commercial effects of a completed case, applied once by Billing's refund effect worker from S6c's `refund_case_completion` only (never from a request, relay status or provider callback), in one transaction, recorded in append-only `refund_case_effect` (one per case). **R6D-1** (ADR-0044 B5, S0 FC-4, V-1, K-3 Option D): a refunded Personal purchase, direct or assisted, is reversed once (`subscription_purchase_reversal`, cause `refund_completion`; the purchase row kept; the entitlement re-derived by the ledger fold, later paid periods re-laid at full duration with no gap); each cause appended in `subscription_purchase_reversal_cause` (a refund reversal without its cause is refused at commit). **R6D-2 Option A** (S0 §1.1): an assisted purchase's refund also opens a `cash_return_obligation` of origin `refund_completion` (bound to the case) for the request's FULL FROZEN cash total (base + fee, never repriced, never netted with the electronic refund of the base); no deadline is manufactured; it is a T2 restriction while unresolved (S5d's model, unchanged); it is discharged by BIL-17, BIL-18 and BIL-20 to BIL-22 (the beneficiary's confirmation returns the SETTLED request: the one new origin-aware edge); outcome `reversed_purchase_and_obligation_opened`. `late_assisted_settlement` (L-3): `none`, its deadline obligation kept; `non_entitlement`: `none`. **R6D-3**: asynchronous, covers completions recorded before the worker existed; a technical failure rolls every effect back and is retried with backoff. **R6D-4**: a purchase already reversed by another cause gets no second reversal and no entitlement change; this refund cause is appended (`none`, `already_reversed`) for S6h; an assisted purchase can never already be reversed (FC-4), so that is a contradiction. **R6D-5**: audit `subscription_purchase.reversed` (new, v1, `refund_effect_worker`) and `cash_return_obligation.opened` with an optional `origin` change; no `billing.*` domain event (EVT-05 not approved). **R6D-6**: everything re-verified from Billing's rows first; a contradiction applies nothing and is kept as a NON-terminal `review` in `refund_case_effect_attempt`, re-checked hourly, and is applied once reconciled |

#### BIL-25 Refund case read

| Part | Contract |
|---|---|
| A. Frozen | — (supports FC-3 completion visibility) |
| B. Route and DTO | PROPOSED `GET /billing/admin/refund-cases/:id`; Owner → case with attempts and `completedAt` |
| C. Errors, idempotency | `not_found`; class R |
| D. Existing | none |
| E. Open, gates | none. Stage S6a. Confidence M |
| F. S6a (Owner R6A-2, 2026-10-28) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0033_refund_case.sql`, `src/refunds/`; the Owner's R6A-1 to R6A-9, 2026-10-28). Not mounted under `NODE_ENV=production`; the service refuses too. Opening or cancelling a case creates no refund attempt, contacts neither Payment nor Auth's receipts, moves no money and changes no invoice, payment request, purchase, entitlement or obligation (R6A-6, R6A-8); refund execution (S6b), completion (S6c) and reversal (S6d) are not implemented. `GET /billing/admin/refund-cases/:id`: the Owner of the case's Company and Platform (live); anyone else and an unknown case the collapsed `404`; `attempts` is empty until S6b |
| G. S6b | `attempts` lists the case's authorization relays `{refundAttemptId, status (Payment's authoritative attempt status as last confirmed, or `unconfirmed`), refusal, requestedAt, statusAt}`; never a receipt or secret |
| H. S6c | `status: completed`, `completedAt` (Payment's completion time) and `completion: {refundAuthorizationId, refundAttemptId, completedAt, source}` from Billing's own `refund_case_completion` (null while open) |
| I. S6d | `commercialEffect: {outcome, purchaseId, obligationId, reason, recordedAt}` once applied; until then `commercialEffectPending: {state: retry \| review, reason, firstSeenAt, lastSeenAt}` (null when none) |

#### BIL-26 Restrictions read

| Part | Contract |
|---|---|
| A. Frozen | Restrictions are derived from open T1, T2, T3 and inactivity; each clears on verified resolution when no other applies; no persistent repeat-violation state (FC-9) |
| B. Route and DTO | PROPOSED `GET /billing/organizations/:organizationId/restrictions`; Owner, school actor or service token → `{restrictions: [{kind, sourceId, since}]}` |
| C. Errors, idempotency | class R |
| D. Existing | none |
| E. Open, gates | **OD-07**, V-4. Stage S5d (T3 source in S6f). Confidence M |
| F. S5d (Owner S5D-6, S5D-7, 2026-10-28) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0032_assistance_restrictions.sql`, `src/assistance/assistance-restrictions.ts`, `assistance-restriction.service.ts`, `restriction-reader.guard.ts`; the Owner's S5D-1 to S5D-8, 2026-10-28). Not mounted under `NODE_ENV=production`; the service refuses too. One authoritative model, `billing_assistance_restrictions(organization, at)`, derived from durable rows only (no restriction ledger, no repeat-violation state): **T1** (S5D-1) a request still `cash_collected` past `settleBy`, kept while its obligation is unresolved, cleared by a verified settlement or the beneficiary's confirmation (L-4 not implemented); **T2** (S5D-2) a cash-return obligation `open` or `return_reported`, cleared only by the beneficiary's confirmation (no return deadline). Organization scope only (S5D-3). **T3** (S6f) and **`inactive`** (D6, V-4) are reserved kinds with no source: D6 is NOT enforced, no lifecycle state is inferred from `/auth/me`, platform access or membership (S5D-7); V-4, V-5 and OD-R6a stay open. **Route** `GET /billing/organizations/:organizationId/restrictions` → `{restrictions: [{kind, sourceId, since}]}` (`sourceId` the request for T1 or the obligation for T2; `since` its `settleBy` or `openedAt`; ordered kind, since, sourceId), read-only, `Cache-Control: no-store`. **S5D-6:** an Owner (live `/auth/grants`) whose Company owns the Organization's Platform (the Organization reference, then live `/auth/platform-access`); the Organization actor of exactly that Organization (live `/auth/me`, D-5); or a service holding the exact operation `restriction.read` (new in `BILLING_OPERATIONS`; no wildcard) with the Organization's Platform in its `allowedPlatforms` (`403 operation_not_permitted` / `organization_not_permitted` otherwise). Every other human (a beneficiary, a revoked administrator, another Organization's administrator, an operator, another Company's Owner) and an unknown Organization: the collapsed `404`; Auth or the reference unavailable: `503`. OD-07 is resolved for this read only |
| G. S6f (Owner R6F-3, R6F-4, 2026-10-29) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0039_recovery.sql`, `src/recovery/`; Payment `0020_recovery_refunds.sql`; the Owner's R6F-1 to R6F-8, 2026-10-29). **T3 is produced**: one `T3` per `open` `recovery_obligation` (`sourceId` the obligation, `since` its `openedAt`), derived by the same `billing_assistance_restrictions`; it clears when the obligation becomes `recovered` (verified recovered principal reaches the base), once. It composes with T1 and T2 (every applicable kind, deterministic order) and blocks only NEW assistance requests: every discharge action, including recovery settlement and surplus confirmation, stays available *(replaced for the future by part H, S0-C14 item 7; not yet implemented)*. A partial assisted chargeback (R6F-3 Option A) and a completed-refund conflict (R6F-4) create no obligation and no T3. `inactive` stays reserved (D6, V-4 open) |
| H. S0-C14 (ADOPTED CONTRACT, the Owner's S0-C14 Step 0 GO, 2026-11-06; **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY (S0-C14 WP A to D, 2026-11-06, the Owner's WP GOs; local branch, integration checkpoint pending): not production-certified and not real-money ready**; S0 §1.5 S0-C14 items 7, 10, 13, 17) | **Replaces part G's sentence for the future (Owner-approved).** It composes with T1 and T2 (every applicable kind, deterministic order) and blocks only NEW assistance requests. A restriction never blocks a discharge action. S0-C14 C7 is a collection rule, not a restriction: while a refund and chargeback overlap exists on a recovery obligation, no NEW recovery settlement channel may start (`409 recovery_collection_frozen`). A channel started before that refusal took effect continues, including new attempts on its payment, and every verified recovery payment and eligible late success of that channel is recorded and counted under S0 §3.5 and S0-C12 items 3 and 14. Surplus confirmation and every other discharge action stay available. **Route description (Step 5):** "Restrictions block NEW assistance requests only and never block a discharge action. A new recovery settlement is refused separately while a refund and chargeback overlap exists on that obligation (S0-C14 C7). Nothing here creates, clears or stores a restriction." **T3 and suspension:** a suspended obligation has no T3 row and appears in a new additive `suspended` list with its obligation id; the debt stays open. A-6 is not amended |

#### BIL-27 Fraud hold

| Part | Contract |
|---|---|
| A. Frozen | Evidence-based, Owner step-up, 14-day review, exact-duration compensation; the Owner decides contest or accept (S0 §1.1) |
| B. Route and DTO | PROPOSED `POST /billing/admin/fraud-holds`; Owner with step-up; DTO **OPEN** |
| C. Errors, idempotency | OPEN; class K |
| D. Existing | none |
| E. Open, gates | **OD-10**, Q11. Stage S6e. Confidence L |
| F. S6e-H prerequisites (the Owner's H-1 to H-7, 2026-10-29) | Auth (#393, AUTH-04 H): `billing.fraud_hold.place` / `.release` receipts consumed by billing-service. File (this prerequisite, FIL-01): the `fraud_evidence` purpose, grantee `billing-service`, whose grant must name the hold (`caseRef`), the Company (`companyId`) and the subject (`subjectUserId`), immutable; the granted read returns them so Billing binds evidence to exactly that hold, Company and beneficiary. The Billing hold lifecycle and C-1 compensation follow (OD-10 resolved by H-1 to H-7 and C-1) |
| G. S6e-H (the Owner's H-1 to H-7 and C-1, 2026-10-29) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0038_fraud_holds.sql`, `src/fraud-holds/`). `POST /billing/admin/fraud-holds` `{holdId, beneficiaryUserId, productId, reason, evidence: [{grantId, fileId}] (1-5), receiptSecret}`, `POST /billing/admin/fraud-holds/:id/release` `{receiptSecret}`, `GET /billing/admin/fraud-holds/:id`; the Owner of the seller Company, verified live. Scope from Billing's rows (the beneficiary's personal subscription to a personal product of a Platform of that Company). Evidence: each reference is a live File `fraud_evidence` grant to billing-service for exactly this hold (caseRef), Company and beneficiary; append-only. Authorization: an Auth `fraud_hold_place` / `fraud_hold_release` receipt consumed once (under the hold id / a per-hold release reference), issued by the requesting Owner. The hold restricts only that subscription from `placedAt` (database clock, ms) to the earlier of its release and `placedAt + 14 days`, applied directly by entitlement reads; no second restricting hold of a subscription. The sweep records an unreleased hold's expiry (`fraud_hold.expired`, `fraud_hold_sweep`) and each ended hold's compensation evidence once. **C-1:** the paid time a hold denied (the union of holds over the current paid spans, exact ms) is appended after the interrupted run, from the later of the run's end and the hold's end, up to the next paid run (the remainder after it); paid spans never move; a reversal removes its span and the compensation it earned; compensation is derived, never a purchase. Audit `fraud_hold.placed` / `.released` (Owner) / `.expired`; no `billing.*` event. Holds block no financial command (H-6) |

#### BIL-28 Recovery obligation read

| Part | Contract |
|---|---|
| A. Frozen | An assisted purchase lost at final stage opens a school recovery obligation for the base amount only; T3 clears only when verified recoveries reach the base amount (ADR-0044 B8, B10; [OD] D5; S0 §3.5) |
| B. Route and DTO | PROPOSED `GET /billing/recovery-obligations/:id`; Owner or school actor → `{baseAmount, recovered, outstanding, currency, status}` |
| C. Errors, idempotency | `not_found`; class R |
| D. Existing | none |
| E. Open, gates | **OD-07**. Stage S6f. Confidence M |
| F. S6f (Owner R6F-1, R6F-3, R6F-4, R6F-8, 2026-10-29) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0039_recovery.sql`, `src/recovery/`; Payment `0020_recovery_refunds.sql`; the Owner's R6F-1 to R6F-8, 2026-10-29). **Obligation (R6F-8):** the recovery worker visits every verified final loss that S6e-D recorded with `dispute_loss_effect` `assisted_purchase_preserved`, including losses recorded before S6f, exactly once: a FULL chargeback of a never-refunded payment opens `recovery_obligation` `{disputeId (unique), assistanceRequestId, purchaseId, organizationId, companyId, platformId, baseAmount, currency, status open \| recovered}` for the frozen BASE only (never the Organization fee or a chargeback fee) and audits `recovery_obligation.opened` (`recovery_worker`); a partial chargeback (R6F-3 Option A) or a payment refunded by a completed case (R6F-4) is recorded in append-only `recovery_review` (`partial_chargeback` / `refund_completed`) for S6h, with no debt and no T3. The database re-derives every condition (the verified loss of this Organization's assisted purchase, full chargeback, no completed refund, the base) under the Organization lock. The beneficiary keeps the entitlement; nothing is reversed. **Reads (R6F-1):** `GET /billing/recovery-obligations/:id` (the Organization's administrator, live `/auth/me`, D-5; the beneficiary `403`; anyone else the collapsed `404`) and `GET /billing/admin/recovery-obligations/:id` (the Owner of its Company and Platform, live; read only) → `{id, organizationId, companyId, platformId, assistanceRequestId, disputeId, baseAmount, recovered, outstanding, currency, status, openedAt, recoveredAt, payments, channels, surpluses}`. OD-07 is resolved for this read |
| G. S0-C10 (ADOPTED CONTRACT, the Owner's S0-C10 contract GO, 2026-11-05; S0 §1.5 S0-C10 items 3 to 8, 12, 13; **IMPLEMENTED for development and simulation only, not certified** (Billing `0049_s0c10_chargeback_loss_cap.sql`; the Owner's implementation decisions O-1 to O-5, 2026-11-05)) | **Amends part F's obligation rule (R6F-8):** an assisted purchase has at most ONE automated recovery obligation across its whole capture and dispute history, in any state (Constraint B), opened only by the first verified FULL loss within its capture's cap (Constraint A: cumulative verified loss of the capture, in its currency, not above its gross). Every later loss of that purchase, and any loss above the cap, opens no obligation or T3 and goes to `recovery_review` (`repeated_loss`, `chargeback_exceeds_capture`); an assisted chargeback above the payment becomes that review instead of a failing pass (F-07). Database: one `recovery_obligation` per `purchaseId` beside the per-dispute key, and the insert guard re-derives the cap. Committed obligations stand; historical duplicates are refused by the migration's preflight and reported, never rewritten. The read's DTO is unchanged. No liability is assigned to anyone by recognition (item 2). **As implemented:** each loss's place in its capture's cumulative loss is the append-only `capture_loss_cap`, whose columns the database derives under a per-capture lock; a loss that existed when `0049` ran is marked `beforeS0c10` (never ordered: a capture's only historical loss is provably first, several are never first and go to review, O-1 Option B); a historical loss already in review keeps that review; an L-4 capture's loss above it is this review, not an effect-stage one (O-2) |
| H. S0-C14 (ADOPTED CONTRACT, the Owner's S0-C14 Step 0 GO, 2026-11-06; **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY (S0-C14 WP A to D, 2026-11-06, the Owner's WP GOs; local branch, integration checkpoint pending): not production-certified and not real-money ready**; S0 §1.5 S0-C14 items 3 to 7, 10, 11, 13, 17) | **Clarifies parts A and F (R6F-4, R6F-8):** an obligation opens only when no refund of that movement is live or completed (items 5, 6); a committed obligation stands if a refund completes later (item 3), and T3 applies until recovery or an Owner suspension (items 10, 11). PROPOSED additive read fields: `collection` (`open`, `frozen_overlap`) and `restriction` (`active`, `suspended`, `none`); the Owner's read adds the suspension id, actor and time. `frozen_overlap` states that no new settlement may start. It does not state forgiveness or a final resolution, and an absent T3 never implies the debt ended (item 17). Waiting effects are Owner-only: no debt exists yet |

| Part | Contract |
|---|---|
| A. Frozen | Purpose `recovery_settlement`, target `none`; one open or uncertain channel per obligation; a new channel only after definitive closure, for the then-outstanding amount and the obligation's currency; the invoice amount equals the outstanding amount at issue and is never client-supplied; every verified success, including a late one, is a `RecoveryPayment`; never creates a purchase or touches entitlement (S0 §1.4, §3.5; ADR-0044 B2, B8; DB-6, DB-8, DB-13) |
| B. Route and DTO | PROPOSED `POST /billing/recovery-obligations/:id/settlement`; school actor → `201 {invoiceId, paymentRequestId, paymentId, amount}` |
| C. Errors, idempotency | PROPOSED `settlement_channel_open` (409), `recovery_obligation_closed` (409). Class M; guards DB-6, DB-8, DB-13 |
| D. Existing | none |
| E. Open, gates | **OD-07**, **OD-08**, V-5. Stage S6f. Confidence M |
| F. S6f (Owner R6F-1, R6F-2, 2026-10-29) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0039_recovery.sql`, `src/recovery/`; Payment `0020_recovery_refunds.sql`; the Owner's R6F-1 to R6F-8, 2026-10-29). `POST /billing/recovery-obligations/:id/settlement` (no body; `Idempotency-Key` class M, permanent) by the Organization's administrator (never the beneficiary, `403`; the Owner has no settlement route) → `201 {invoiceId, paymentRequestId, paymentId: null, amount}`. One transaction under the Organization lock: the obligation must be `open` (`409 recovery_obligation_closed`) with no active channel (`409 settlement_channel_open`; a channel is active until its request is paid, failed, cancelled, expired or rejected, derived); the Platform's reserved recovery product (producer `billing-recovery`, target `none`) gets a single-use one-time price of exactly the outstanding amount; the invoice (seller the Platform's Company, payer the Organization) is issued with routing `recovery_settlement` (target `none`, no product, no beneficiary, `recoveryObligationId`), and its payment request is created (`billing-recovery` is the second Organization-payer exception to B-026). The database refuses a channel that is not for exactly the outstanding amount, another invoice, or a second active channel. **R6F-2:** Payment admits `recovery_settlement` only from a caller holding the narrow `payment.create.recovery_settlement` (billing-service only; refused in production configuration; the broad Organization-payer grant no longer admits it). Only Payment's verified `payment.succeeded` becomes a `recovery_payment` (the database splits principal and surplus; never a response, timeout or submission); it never creates a purchase or touches entitlement; the obligation becomes `recovered` once when the recovered principal reaches the base (`recovery_payment.recorded`, `recovery_obligation.recovered`). OD-07 and OD-08 are resolved for this settlement |
| G. S0-C14 (ADOPTED CONTRACT, the Owner's S0-C14 Step 0 GO, 2026-11-06; **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY (S0-C14 WP A to D, 2026-11-06, the Owner's WP GOs; local branch, integration checkpoint pending): not production-certified and not real-money ready**; S0 §1.5 S0-C14 items 7, 17) | **Amends part A:** a new channel also requires that no refund and chargeback overlap exists on that obligation. PROPOSED code `recovery_collection_frozen` (409), refused by the service and by `billing_recovery_channel_insert_guard`. A channel already started continues, including new attempts on its payment, and every verified success stays a `RecoveryPayment`. If the channel closes during an overlap, no new one can start and the remainder stays open and visible (item 17) |

| Part | Contract |
|---|---|
| A. Frozen | An excess is a `recovery_surplus` `owed_to_school`; an owner reconciliation case; no expiry; resolution by a full refund of an entirely surplus payment (receipt flow) or by external repayment recorded as `external_execution_evidenced`; no offsetting in Core V2; the electronic partial-refund deferral never limits the obligation (R-1 to R-4) |
| B. Route and DTO | PROPOSED `POST /billing/admin/recovery-surpluses/:id/resolution`; Owner; `{kind: 'full_refund' \| 'external_execution_evidenced', evidenceFileId?}` |
| C. Errors, idempotency | PROPOSED `surplus_not_owed` (409), `surplus_refund_requires_entire_payment` (409). Class K |
| D. Existing | none |
| E. Open, gates | Q11; evidence through FIL-01 (**OD-FILE**). Stage S6f. Confidence M |
| F. S6f (Owner R6F-5, 2026-10-29) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0039_recovery.sql`, `src/recovery/`; Payment `0020_recovery_refunds.sql`; the Owner's R6F-1 to R6F-8, 2026-10-29). A `recovery_surplus` (the part of a verified recovery payment beyond the outstanding principal) is owed to the Organization (status `owed_to_organization`: the frozen `owed_to_school` in platform-neutral terms), never revenue, never offset, no expiry; it never re-opens T3. **Path A (full refund):** through the existing refund machinery, not this route: the Owner opens a refund case (BIL-23) with eligibility `recovery_surplus` and the new reason `recovery_surplus` (required for it, refused elsewhere), only for a recovery payment that is ENTIRELY surplus and has no external record (a mixed or principal payment `409 refund_not_eligible`, not the proposed `surplus_refund_requires_entire_payment`); the Owner's `refund.authorize` step-up, S6b relay and S6c completion apply unchanged; S6d's worker then records `recovery_surplus_refund` (effect `none`, `recovery_surplus_refunded`) and audits `recovery_surplus.resolved {method: full_refund, refund_case_id}`. Payment's refund guard and `refund.case_completed` now admit purpose `recovery_settlement`. **Path B:** `POST /billing/admin/recovery-surpluses/:id/resolution` `{kind: external_execution_evidenced, grantId, fileId, receiptSecret}` by the Owner of the surplus's Company and Platform: a live File `surplus_evidence` grant to billing-service for exactly this surplus (`caseRef`), and an Auth `recovery_surplus_external` receipt for exactly `{companyId, surplusId, organizationId, amount, currency}` issued by the requesting Owner, consumed once (its consume reference is derived from the surplus and the secret, so a refused receipt never blocks the surplus); recorded append-only (`recovery_surplus_external`), audited `recovery_surplus.resolved {method: external_execution_evidenced, file_id}`, `201` (the same record repeated `200`). It is NOT a provider fact and does not resolve the surplus alone. Only one path per surplus (the database serializes both on the surplus). Not class K: the receipt is the replay key (as BIL-27); errors `surplus_not_owed`, `surplus_evidence_invalid` (422), `surplus_evidence_unavailable` (503), `recovery_authorization_refused` (409), `recovery_authorization_unresolved` (503, repeat the same request), `invalid_recovery_request`. **Gap reported:** with one channel for exactly the outstanding amount, no S6f runtime path produces a surplus; it arises only from late successes, which S4c F-4 sends to S6h's reconciliation (the tests use a labelled S6h fixture) |

| Part | Contract |
|---|---|
| A. Frozen | External repayment is recorded `external_execution_evidenced` then `recipient_confirmed` (R-3b) |
| B. Route and DTO | PROPOSED `POST /billing/recovery-surpluses/:id/recipient-confirmation`; school actor |
| C. Errors, idempotency | PROPOSED `surplus_not_evidenced` (409). Class K |
| D. Existing | none |
| E. Open, gates | **OD-07**. Stage S6f. Confidence M |
| F. S6f (Owner R6F-1, R6F-5, 2026-10-29) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0039_recovery.sql`, `src/recovery/`; Payment `0020_recovery_refunds.sql`; the Owner's R6F-1 to R6F-8, 2026-10-29). `POST /billing/recovery-surpluses/:id/recipient-confirmation` (no body; `Idempotency-Key` class K, permanent) by the receiving Organization's administrator (never the beneficiary `403`, never the Owner or the recorder: the database refuses the recorder too); `409 surplus_not_evidenced` before the Owner's record; once (`recovery_surplus_confirmation`, append-only) → `200 {surplusId, status: resolved}`; audit `recovery_surplus.recipient_confirmed` (member). OD-07 is resolved for this confirmation |
| G. S0-C12 D-1 (ADOPTED #467; IMPLEMENTED for Core V2 development and simulation only by the Owner's S0-C12 Billing GO: `0048` `recovery_payment_06_late_success_equal`; `late-success.service.ts` counts an equal recovery late success only on Payment's uncontested R6H-5 statement, read outside the transaction (not a lock); contested or unverified: a refund-only case; Payment unanswerable: deferred, the worker reads again) | S0-C12 item 3. A late success of a `recovery_settlement` payment counts (a `recovery_payment`) only when its amount and currency equal the recovery invoice's total and currency exactly. Today the late-success branch of `billing_recovery_payment_insert_guard` (`0042`) checks only that the recovery payment equals the late success's own amount, and `late-success.service.ts` sends every recovery late success to `applyRecoveryPayment`; latent, because Payment emits no wrong-amount late success yet. Required: the classification sends an unequal one to a refund-only `late_success` case, and the database guard refuses a `recovery_payment` whose late success differs from the invoice total. §3.5 unchanged for an equal capture (including over-recovery) |
| H. S0-C12 FN-1 (ADOPTED CONTRACT, the Owner's FN-1 GO, 2026-11-04; S0 §1.5 S0-C12 items 14 to 20; **IMPLEMENTED for development and simulation only**) | **Item 14(c):** a capture of an ambiguous attempt is never counted, whatever its amount, including an equal capture following a wrong-amount one: no `recovery_payment`, principal, surplus or T3 change. A recovery already counted stands. Billing reads `attemptCaptures` from Payment's capture read: more than one is `unverified`, a refund-only case. Payment unanswerable, or a missing or inconsistent count, decides nothing; the worker reads again. |

#### BIL-32 Late assisted settlement application (L-4)

| Part | Contract |
|---|---|
| A. Frozen | L-1 to L-6: every verified success recorded; no purchase and no entitlement change on a definitively closed channel; default resolution a full refund to the school's card; the L-4 exception only with all five conditions (Owner authorization with factor step-up; student attestation or reliable independent evidence that cash was not returned; no existing purchase; cash return not confirmed; an auditable decision with reason code and evidence); refused when the cash return is confirmed or a purchase exists; closes the cash-return obligation `superseded_by_settlement`, keeps violations, clears T1 for that request only (S0 §3.4; ADR-0044 B14) |
| B. Route and DTO | PROPOSED `POST /billing/admin/reconciliation-cases/:id/late-settlement-application`; Owner with factor step-up (AUTH-04 `billing.late_settlement.apply`); `{reasonCode, attestationRef?, evidenceFileIds[]}` |
| C. Errors, idempotency | PROPOSED `late_settlement_refused` (409, with `reason ∈ {purchase_exists, cash_return_confirmed, evidence_insufficient}`). Class K; guard DB-12 |
| D. Existing | none |
| E. Open, gates | **OD-FILE** (evidence), Q11, the L-4 reason-code vocabulary **OPEN**. Stage S6g. Confidence M |
| F. S6g (Owner R6G-1 to R6G-9, Option A, 2026-10-30) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0040_late_settlement_application.sql`, `src/late-settlements/`; Auth #398; the Owner's R6G-1 to R6G-9 and the Option A obligation-history decision, 2026-10-30). **Already in place, unchanged:** L-1 / L-2 (S5b E-7: every verified success that cannot apply is an append-only `assistance_late_settlement`; no purchase, no entitlement change), L-3 (S6a to S6d: the full refund of that payment through the refund-case flow, eligibility `late_assisted_settlement`, the request keeping its obligation, violations and restrictions) and L-5 (DB-12). From S6g each new late record also keeps Payment's trusted original instant (`settledAt`); earlier ones read it from `payment_event_origin`; when neither exists L-4 is refused (`settlement_time_unavailable`), never invented. **Path A (R6G-2):** `POST /billing/assistance-late-settlements/:id/attestation` `{statement: cash_not_returned \| cash_returned}` + `Idempotency-Key` (class K): the live beneficiary of the request only (its Organization's administrator `403`; anyone else `404`), once per late settlement (`409 late_settlement_already_attested`), append-only; a statement, never a financial fact; `GET /billing/assistance-requests/:id/late-settlements` for the beneficiary and the Organization's administrator. **Route (R6G-4):** `POST /billing/admin/late-settlements/:id/application` `{reasonCode, receiptSecret, evidence?, ownerDetermination?}` + `Idempotency-Key` (class K, as proposed; a replay answers the stored application without spending the receipt) and `GET /billing/admin/late-settlements/:id` (decision and evidence state); the Owner of the seller Company and, live, of the request's Platform; no reconciliation-case table. **R6G-1:** an Auth `late_settlement_apply` receipt `{companyId, lateSettlementId, assistanceRequestId, beneficiaryUserId, reasonCode}` (factor-only `billing.late_settlement.apply`, AUTH-04 J) issued by the requesting Owner, consumed once (its consume reference derived from the late settlement and the secret). **R6G-3:** `reasonCode` ∈ `cash_not_returned_attested` (needs the beneficiary's `cash_not_returned` attestation) \| `cash_not_returned_evidenced` (needs 1 to 5 live File `settlement_evidence` grants for exactly this late settlement, and the Owner's explicit `ownerDetermination: cash_not_returned`; a file reference alone proves nothing); no other reason, no override. **L-6 and the contradiction rules (R6G-2, R6G-7)**, answered before the receipt is spent and re-checked by the database under the Organization, request, live obligation and payment-request locks: `409 late_settlement_refused` with body `reason` ∈ `purchase_exists`, `cash_return_confirmed`, `cash_return_reported`, `request_not_settleable`, `dispute_open`, `settlement_in_progress` (another channel open or uncertain), `refund_exists` (any refund case on the payment that is not cancelled, or that ever relayed an authorization: a cancelled case is not proof), `evidence_insufficient`, `evidence_contradictory` (a `cash_returned` attestation refuses both paths), `settlement_time_unavailable`, `already_applied`. **R6G-6:** one transaction records the application, supersedes the request's live deadline obligation (`superseded_by_settlement`, terminal, kept; audit `cash_return_obligation.superseded`), records the single purchase and settles the request (and its late channel); T1 and T2 end for that request only (derived); T3 and other requests are untouched; the deadline, overdue history, disputes and evidence are kept. A deferred check refuses an application that does not commit with all of them. **R6G-5 (the narrow K-3 exception):** the purchase keeps `settledAt` = Payment's original instant; its new `appliedAt` (the application instant) anchors its period, so the beneficiary receives the full paid duration from the application, never backdated; an existing paid period of the product is continued, never overlapped; ordinary purchases and renewals are unchanged (`appliedAt` NULL). **Option A (obligation history):** the absolute one-obligation-per-request rule is replaced by ONE LIVE (`open` / `return_reported`) obligation per request (partial unique index plus the insert guard); request-based reads, corrections, disputes and the effective return time use the request's CURRENT obligation (the latest not superseded); the request view adds the history `cashReturnObligations`. After an application the purchase is refundable only as a Personal purchase: a completed refund reverses it once (S6d) and opens a NEW `refund_completion` obligation for the full frozen cash total, so T2 returns, and the existing report and confirmation discharge it; the superseded obligation keeps its identity. **R6G-9:** audit `assistance_late_settlement.attested` (member), `assistance_late_settlement.applied` and `cash_return_obligation.superseded` (owner), version 1; no `billing.*` event; no trusted scope. **R6G-8:** no reconciliation cases (S6h); Payment-side late successes after Payment's finality (S4c F-4) stay with S6h |
| G. S0-C8 (the Owner's LS-1 to LS-10, 2026-11-01) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (#434, #435; Billing `0043_late_success_settlement.sql`, `0044_late_success_purchase.sql`; real-event evidence #436). **Input (clarification):** besides E-7, an `assistance_late_settlement` is recorded from Payment's verified late success (EVT-10), keyed by `lateSuccessId` (unique) with `receiptId` NULL, reason `channel_closed`, and `settledAt` = Payment's `recordedAt` (LS-2). This happens only when the payment and Billing's payment request both ended `failed` / `cancelled` / `expired`, the channel is `closed`, `factId` is present, the amount and currency equal the invoice total, and it is the first late settlement of the invoice (LS-4). **Unchanged:** the route, the Auth `late_settlement_apply` receipt and binding, the attestation and evidence paths, every R6G refusal, the lock order, the atomic commit and R6G-5. **On application (LS-3):** the purchase is evidenced by `lateSuccessId` (unique) instead of a receipt; the invoice becomes `paid` in the same transaction; the payment request stays final; the channel stays `closed`; Payment is untouched. **Before `settleBy` (LS-9):** no obligation is needed and none opens afterwards. **New refusal, an Owner-approved policy addition (LS-7, S0-C8 item 8):** `late_settlement_refused` reason `chargeback_recorded` when Billing holds a verified dispute loss on the payment (both inputs). L-6, R6G-7 (`refund_exists`) and DB-12 guarantee one purchase and never both a purchase and a refund of one capture |
| H. S0-C9 (the Owner's CB-3, 2026-11-01; an Owner-approved POLICY ADDITION) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (#439; `src/late-settlements/`, `src/refunds/payment-dispute-client.ts`; real-event evidence #443). Before the Owner's receipt is consumed, the application reads Payment's dispute exposure of the late payment (`GET /payment/payments/:paymentId/dispute-exposure`, the R6A-3 read, Billing's service token): `clear` continues; open disputes or open exposure refuse `409 late_settlement_refused` with `reason` `payment_dispute_open` (new); a chargeback at Payment refuses `reason` `chargeback_recorded` (S0-C8, unchanged; also re-checked by the database from Billing's recorded losses); `unresolved`, Payment unavailable or an unverifiable answer is `503 late_settlement_dispute_unavailable` (new). No refusal or 503 spends the receipt or changes any financial state. Applies to both inputs (E-7 and S0-C8 b). The read is not a lock: a dispute recorded after it is handled by EVT-03's capture binding (a later loss of the L-4 purchase: entitlement preserved, base-only recovery, T3). **As implemented:** only a well-formed `200` naming this payment counts; `clear` also needs `openDisputes`, `disputeExposure` and `chargedBack` all zero, and counts that disagree with the state are unverifiable (503); when a chargeback and an open dispute coexist the refusal is `chargeback_recorded`. Exposure is per payment, so a chargeback of another capture of the same payment also refuses L-4 |
| I. S0-C11 (the Owner's adoption, 2026-11-03) | **ADOPTED CONTRACT.** S0-C11 item 7. Beside part H's exposure read and before the receipt is consumed, the application reads Payment's capture evidence (the R6H-5 capture read). Fact contested: `409 late_settlement_refused` with reason `capture_contested` (PROPOSED). Missing or not equal to the late success and the invoice total: reason `capture_unverified` (PROPOSED). Payment unavailable or an invalid answer: `503 late_settlement_capture_unavailable` (PROPOSED). None spends the receipt or writes anything. **The read is not a cross-service lock:** a contradiction recorded after it doesn't refuse, doesn't undo the commit and doesn't reverse the purchase (FC-4); BIL-33 records it. **IMPLEMENTED for development and simulation only, input (b)** (`src/late-settlements/late-settlement.service.ts`, `captureEvidenceVerified`; Billing reads Payment's R6H-5 capture read with its own token). *(Input (b)'s collapsed `404 not_found` is clarified by part M: `503`, implemented.)* Codes: reasons `capture_contested`, `capture_unverified`; `503 late_settlement_capture_unavailable`. **Input (a), the S5b E-7 record: the Owner's INTERIM rule (2026-11-03): refused `409 capture_unverified` before the receipt, with no read, because Billing can name no capture fact; never bypassed. E-7 eligibility is not removed: it returns when a certified Payment read of the settling capture exists (separate contract proposal).** *(Superseded by part J's implementation: E-7 is now verified through PAY-16; the interim refusal is lifted.)* |
| J. S0-C11 7c and capture provenance (owner-approved 2026-11-03; ADOPTED CONTRACT; implemented in part K; acceptance corrected by part L) | **Both inputs satisfy S0-C11 item 7.** Input (b) uses the R6H-5 capture read for its late success's fact; input (a), the E-7 record, uses PAY-16 for the payment Billing's own payment request names. The same checks follow: uncontested; equal to the channel invoice's total and currency; for (b) equal to the late success; for (a) equal to Payment's payment and the payment request. Refusals and `503` as part I; the interim rule of part I stands until PAY-16 is implemented and certified. Order unchanged: precheck, evidence, Payment's dispute exposure (CB-3, held or unresolved exposure `503`), capture evidence, receipt. Replay of an applied application answers the stored result with no new read. **Provenance:** a new nullable column `late_settlement_application."captureFactId"` (uuid). No foreign key: the fact is Payment's (database per service). Written only in the application's own insert, only from Payment's verified answer in that application, and immutable under the existing append-only trigger. The insert guard requires it for every new application and, for input (b), requires it to equal the late success's `factId` that Billing recorded; for input (a) Billing holds no copy to compare, so its source is the verified read alone. A partial unique index on `captureFactId` (where not null) means one capture fact evidences at most one L-4 application; concurrent applications already serialize under the payment request's lock and the loser is refused. Applications recorded earlier keep NULL ("not recorded"), are never backfilled, and are read as having no recorded provenance. **Contradiction cases:** `l4Purchase` (BIL-33 I) is derived from the application's recorded `captureFactId` as well as from the late-success path, so it covers both inputs. Proposed ADR-0044 Part B stays Proposed: its acceptance is not required before or with this work (G-1). The 11 S6g scenarios paused by the interim rule are restored unchanged with the implementation. **Acceptance (implementation; paused or skipped tests never count as certification):** an E-7 application succeeding on verified evidence and recording its `captureFactId`; refusal for missing, legacy, ambiguous, unequal and contested evidence, each with the receipt unspent and nothing written; `503` for Payment unavailable and for an answer about another payment or fact; replay answering the stored application with no new read; concurrent applications giving one purchase; a second application relying on the same capture refused; a contradiction recorded before the read refusing, and one recorded after it keeping the purchase and opening the item 8 case with `l4Purchase: true`; the CB-3 exposure order unchanged; all 11 paused S6g scenarios passing; and ~~a real-process Payment → Billing E-7 application, one succeeding and one refused~~ *(withdrawn by part L: not producible by any approved real-event flow; replaced by part L's evidence combination)* |
| K. Implementation (the Owner's S0-C11 Billing E-7 restoration GO, 2026-11-03) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0047_late_settlement_capture_provenance.sql`; `src/late-settlements/late-settlement.service.ts` `captureEvidenceVerified`; `src/refunds/payment-refund-client.ts` `settlingCapture`; `src/reconciliation/reconciliation.service.ts`). The interim rule of part I is lifted. **Input (a):** the payment id comes from Billing's own `payment_request` of the late settlement; Billing reads PAY-16 with its own token. A `200` counts only when it names that payment and carries a uuid `factId` and `attemptId`, a safe integer amount ≥ 1, an ISO 4217 currency and a boolean `conflicted`. `404` (`settling_capture_not_found`, or the collapsed `not_found` *(superseded by part L, C-2: the collapsed answer is now `503`)*) and `409 settling_capture_ambiguous` refuse `capture_unverified`; `conflicted: true` refuses `capture_contested`; an amount or currency unequal to the payment request or the invoice refuses `capture_unverified`; anything else (unavailable, timeout, malformed, another payment) is `503 late_settlement_capture_unavailable`. **Input (b)** is unchanged and now also records its fact. Order unchanged: precheck, evidence, dispute exposure (S0-C9), capture evidence, receipt; a replay answers the stored application with no read. **Provenance:** `captureFactId` is written in the application's own insert from the verified answer; the insert trigger `late_settlement_application_06_capture` refuses a new row without it (`late_settlement_application_capture_required`) and, for input (b), one unequal to the late success's `factId` (`late_settlement_application_capture_mismatch`); the existing append-only trigger keeps it immutable; the partial unique index `late_settlement_application_capture_once` lets one fact evidence one application (a violation answers `purchase_exists`). Earlier rows keep NULL; no backfill; no foreign key. **Contradiction cases:** `l4Purchase` is true when an application recorded that `captureFactId` for a late settlement whose payment request names the case's observing payment, or through the late-success path; per-fact and per-observing-payment isolation (#453/#454) unchanged. **Restored:** the 11 S6g scenarios paused by the interim rule run again with their business assertions unchanged (their direct-SQL fixtures name a `captureFactId`, test plumbing only); the 3 interim-rule tests were replaced by the part J acceptance tests. **Real-process evidence:** the real Payment process answers PAY-16 to Billing's real credential in the shape Billing verifies, equal to Billing's own payment request, invoice and Payment's capture fact, with the contracted `404`s and `401` (`test/e2e-real-broker/s6b-refund-processing.e2e-spec.ts`). **Contract conflict (reported to the Owner; RESOLVED by part L):** part J's last acceptance item, a real-process E-7 *application*, is not produced: an E-7 record needs a verified success after the deadline while the channel is in flight with the deadline obligation open, and the obligation opens only when the channel closes, so real events never reach it (F-SINT-1); seeding it would be the inserted-obligation fixture the Owner excluded for G4. The application's use of PAY-16 is certified in-process (Billing's S6g suite) against the same wire shape. Also noted: PAY-16 returns no payment amount; equality with Payment's payment rests on #452's settlement constraint (`payment_settlement_capture_evidence`). Proposed ADR-0035 and ADR-0044 Part B stay Proposed (G-1) |
| L. S0-C11 evidence correction (the Owner's S0-C11 final evidence closure decision, 2026-11-03: C-1, C-2, C-3 approved, C-4 required) | **C-1, E-7 reachability and its acceptance (ADOPTED).** No approved real-event flow creates an S5b E-7 record of any reason, so none is ever L-4-eligible (closure review at `0c86181`; F-SINT-1 §2 and §8). (1) Billing applies `payment.succeeded` only while its payment request is `requested` (`src/domain/payment-event-decision.ts` `decidePaymentEvent`: any other status is `already_applied` or `request_already_terminal`), and a `requested` request keeps its channel `open` (`0030` `billing_assistance_channel_follow_request`); a channel closes only on a final unsuccessful outcome (`0030` `assistance_settlement_channel_closed_final`) and Payment's final states have no outgoing transition (S4c), so `channel_closed` is unreachable. (2) A channel is created only while the request is `cash_collected`, before `settleBy`, with no purchase and no obligation (`0030` `billing_assistance_channel_insert_guard`); a deadline obligation opens only with no `open` or `uncertain` channel, re-checked under the request lock (`0040` `billing_cash_return_obligation_insert_guard`, `cash_return_obligation_not_due`); a `refund_completion` obligation needs a `settled` request and a reversed purchase (same guard); so `cash_return_obligation_exists` is unreachable while a channel is in flight. (3) While a channel is open the request stays `cash_collected` with no purchase (`settled` needs a purchase; `returned` needs a confirmed obligation; `declined` precedes collection), so `purchase_exists` and `request_not_settleable` are unreachable, and the L-4 precheck refuses both anyway. (4) A verified success after `settleBy` with the channel in flight finds no obligation and is an ordinary purchase. **E-7 stays an approved defensive path:** its recording, its L-4 application and part K's PAY-16 verification are kept unchanged, fail closed, and are not removed. **Acceptance (replaces part J's withdrawn item):** the combination of (i) the controlled E-7 application-mechanics tests (Billing `test/late-settlements.e2e-spec.ts`, describe "S0-C11 item 7c"): in-process, on a SQL-seeded E-7 record with PAY-16 as a test double; evidence of the application mechanics only, NEVER of real-event reachability; (ii) the real-process PAY-16 authorization and response tests (`test/e2e-real-broker/s6b-refund-processing.e2e-spec.ts` "S0-C11 7c", with Payment's `test/settling-capture.e2e-spec.ts`); (iii) the genuine real-event input (b) L-4 tests (S-INT `s-int-assisted-loss-recovery` G4, `s-int-evidence-completeness` G4, `s-int-late-capture-disputes` A+E and B). **Future reachability:** any later lifecycle change that can make an E-7 record reachable (a change to `decidePaymentEvent`'s `requested` rule, the channel or obligation insert guards, the sweep, the request statuses, or Payment's finality) requires new end-to-end real-event tests of the E-7 application, succeeding and refused, before that change is certified. **C-2, PAY-16's collapsed `404 not_found` (ADOPTED; IMPLEMENTED for Core V2 development and simulation only by the Owner's C-2 Billing GO: `src/refunds/payment-refund-client.ts` `settlingCapture` reads only `settling_capture_not_found` as `none`; every other answer that is not a well-formed capture or `settling_capture_ambiguous` is `unknown`, so 503):** Billing names the payment from its own payment request, so the collapsed answer (Billing without `payment.read`, a payment Payment does not hold as Billing's, or a malformed id) is a configuration or consistency fault, not absent evidence: `503 late_settlement_capture_unavailable`. The full mapping: `404 settling_capture_not_found` → `409 capture_unverified`; collapsed `404 not_found` → `503`; `409 settling_capture_ambiguous` → `409 capture_unverified`; `conflicted: true` → `409 capture_contested`; authentication or authorization failure, unavailable service, timeout or malformed response → `503`. Part K's earlier mapping of the collapsed answer to `409 capture_unverified` is superseded. Input (b)'s R6H-5 capture read is unchanged by C-2 (every `404` there, collapsed or not, stays `409 capture_unverified`). **C-3:** PAY-16 states no payment amount; equality of the settling capture with Payment's payment amount rests on Payment's S0-C11 settlement guard (`0024_capture_evidence.sql` `payment_settlement_capture_evidence`: a `gateway` settlement needs exactly one equal, uncontested capture fact on the succeeded attempt), recorded in PAY-16 D. A settlement recorded before #452 is answered as it is. **C-4 (required; separate test-only GO after C-2):** real-event S0-C11 evidence with real Payment and Billing, authenticated provider notifications, real PostgreSQL and RabbitMQ: a valid capture then a contradictory provider notification; the original fact immutable and the contradiction recorded; L-4 refused `capture_contested`; the `capture_contradiction` case visible; no unauthorized financial or entitlement effect; the correct `captureFactId` of a genuine input (b) application; replay and cross-Company isolation where applicable. **G-1:** Proposed ADR-0035 (financial boundaries) and Proposed ADR-0044 Part B stay Proposed; their acceptance is required neither before nor with C-1 to C-4, and any acceptance is a later, separate Owner approval |
| M. S0-C11 input (b) failure semantics (the Owner's S0-C11 final consistency direction, 2026-11-03; ADOPTED CONTRACT (#464); IMPLEMENTED for Core V2 development and simulation only by the Owner's BIL-32 M Billing GO) | **As implemented:** `src/refunds/payment-refund-client.ts` `capture()` states which `404` Payment answered (`not_found` with `reason` `capture_not_found`, `collapsed` for Payment's `not_found`, or `unrecognized` for any other 404 body); `late-settlement.service.ts` `captureEvidenceVerified` maps only `capture_not_found` to `409 capture_unverified` and `collapsed` / `unrecognized` to `503`; the capture-specific refund case and the item 8 contradiction cases still read `kind` alone (unchanged). Tests: the client spec with Payment's exact bodies; Billing `late-success-settlement` "BIL-32 M" (the production client over real HTTP: both 404s, a retry with the same receipt and key, the unchanged refund-case and item 8 consumers). **Scope: the L-4 application's input (b) capture check only** (`src/late-settlements/late-settlement.service.ts` `captureEvidenceVerified`, the S0-C8 late success read through Payment's R6H-5 capture read `GET /payment/payments/:paymentId/captures/:factId`). It aligns input (b) with input (a)'s failure semantics (part L, C-2), as a clarification of S0-C11 item 7 ("Payment unavailable or an invalid answer: `503`"): Billing names the payment and the fact from its own verified late success, so a collapsed answer for them is Payment being unable to answer about Billing's own evidence, not absent evidence. **Mapping (input b):** `404 capture_not_found` (Payment states the named fact is not a capture of that payment) → `409 late_settlement_refused` reason `capture_unverified`; the collapsed `404 not_found` (an unknown payment, or one Payment does not hold as Billing's) → `503 late_settlement_capture_unavailable`; a well-formed capture with `conflicted: true` → `409 capture_contested`; a capture unequal to the late success or the channel invoice's total and currency → `409 capture_unverified` (unchanged); an unavailable, invalid or inconsistent answer (401, 403 `operation_not_permitted`, 400, 5xx, a timeout, a transport failure, a malformed `200`, or a `200` naming another payment or fact) → `503 late_settlement_capture_unavailable` (unchanged). **Not in scope, unchanged:** the same R6H-5 read where `not_found` has its own approved meaning: the capture-specific refund case (`refund-case.service.ts` `openCapture`: not eligible) and the item 8 `capture_contradiction` cases (`reconciliation.service.ts`: "a fact recorded elsewhere", the #453 tenant-isolation rule). An implementation therefore distinguishes the two `404`s in what the shared client reports (for example `not_found` with a reason `capture_not_found` or `collapsed`) and applies the `503` only in L-4 input (b); it never merges them into `unknown` for every consumer. **Invariants (unchanged):** S0-C8, S0-C9 and S0-C11 financial rules and refusal order (precheck, evidence, S0-C9 dispute exposure, capture evidence, receipt); every refusal and every `503` is answered before the Owner's receipt is consumed and writes nothing (no application, purchase, invoice, request, channel or obligation change); a `503` may be retried with the same unspent receipt and the same `Idempotency-Key` (no idempotent result is stored before consumption); a `409` is final for the evidence as it stands, the receipt staying unspent; a replay of an applied application answers the stored result with no new read; the read stays a point-in-time check, **not a cross-service lock** (S0-C11 item 7); provenance (part K, `0047`) unchanged. **Acceptance (implementation):** input (b) through Billing's production HTTP client against Payment's exact R6H-5 bodies: `capture_not_found` → `409 capture_unverified` and the collapsed `not_found` → `503`, both with the receipt unspent and nothing written; a `503` retried with the same receipt and key commits once when Payment answers; the refund-case and item 8 behaviours of `not_found` unchanged (existing tests pass unmodified); S0-C8, S0-C9 and the C-4 real-event suites green. **G-1:** Proposed ADR-0035 and ADR-0044 Part B stay Proposed; their acceptance is required neither before nor with this part |
| N. S0-C12 FN-1 (ADOPTED CONTRACT, the Owner's FN-1 GO, 2026-11-04; S0 §1.5 S0-C12 items 14 to 20; **IMPLEMENTED for development and simulation only**) | **S0-C11 item 7 and S0-C12 item 14(c):** L-4 refuses a capture of an ambiguous attempt at the last read, `409 capture_unverified`, no receipt spent: input (b) from `attemptCaptures`, after the exposure read and after `capture_contested`; input (a) from PAY-16, as S0-C11 7c already states. Unavailable or inconsistent evidence, including a non-ISO answer about Billing's own ISO late success: `503 late_settlement_capture_unavailable`. A committed application stands: its replay answers the stored result before any read. |

#### BIL-33 Reconciliation cases

| Part | Contract |
|---|---|
| A. Frozen | Reconciliation opens on a second reversal cause, a malformed invoice with settled money, a late settlement, a surplus, or an unmatched fact; no financial fact is discarded (S0 §3.1, §3.4, §3.5; ADR-0044 B5, B9) |
| B. Route and DTO | PROPOSED `GET /billing/admin/reconciliation-cases`, `GET …/:id`, `POST …/:id/resolution`; Owner |
| C. Errors, idempotency | class R (reads), K (resolution) |
| D. Existing | none |
| E. Open, gates | resolution kinds per case type **OPEN**. Stage S6h. Confidence M |
| F. S6h-B (the Owner's R6H-1, R6H-2, R6H-4, R6H-9, R6H-10, 2026-10-30) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0042_reconciliation.sql`, `src/reconciliation/`). `reconciliation_case`: one durable, append-only case per (type, evidence), opened by the reconciliation worker (replay-safe, concurrent passes open nothing twice) from Billing's records and Payment's PAY-12 read, new and historical alike. Types: `late_assisted_settlement`, `recovery_surplus`, `late_success`, `unmatched_capture`, `unrouted_settlement`, `over_return`, `refund_discrepancy`, `partial_chargeback`, `second_reversal_cause`, `contradictory_effect`, `authorization_pending` (Q8: never released on missing evidence), `chargeback_refund_overlap`. Resolution: a separate append-only row the DATABASE checks against the evidence its kind names (`refund_completed` incl. a capture-specific refund, `late_settlement_applied`, `surplus_refunded`, `surplus_repaid`, `loss_recognized`, `effect_applied`, `authorization_resolved`); only the review-only types (`refund_discrepancy`, `partial_chargeback`, `second_reversal_cause`) may be `acknowledged` by the Owner with a bounded reason. No generic close, no override. Owner routes: `GET /billing/admin/reconciliation-cases[?status&type&after&limit]`, `GET …/:id`, `POST …/:id/acknowledgement {reason}` + Idempotency-Key. Codes `invalid_reconciliation_request` (400), `reconciliation_case_not_acknowledgeable`, `reconciliation_case_resolved` (409) |
| G. S0-C8 (the Owner's LS-1, LS-5, LS-8, 2026-11-01) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (#434; Billing `0043_late_success_settlement.sql`). An eligible assisted late success (BIL-32 G) opens a `late_assisted_settlement` case (`evidenceKey` = the late settlement, `captureFactId` = its fact), never a `late_success` case: one provider fact, one case, one resolution (`refund_completed` through the capture-specific refund, or `late_settlement_applied`). Before Billing's payment request is final, classification is deferred and the reconciliation worker retries it; finality is never inferred (LS-5). Each late success evidences at most one effect: one late settlement, one recovery payment or one `late_success` case. Ineligible late successes, and every existing development or simulation `late_success` case, stay refund-only and are never reclassified (LS-8). Resolution kinds are unchanged by S0-C8 (S0-C9 adds `chargeback_returned`, part H) |
| H. S0-C9 (the Owner's CB-4, 2026-11-01; an Owner-approved POLICY ADDITION) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (#439; Billing `0045_late_capture_disputes.sql`, `src/reconciliation/`; real-event evidence #443). New resolution kind `chargeback_returned`, for `late_assisted_settlement` and `late_success` cases only, checked by the database: a verified Billing loss bound to exactly the case's capture (`captureFactId` equal, `captureBasis = late_capture`) with a chargeback fact equal to the capture's full amount in its currency; no purchase evidenced by that late success; no live or completed refund case of that capture. It records the loss as its evidence (`disputeId`); no refund case, provider refund, purchase, entitlement or obligation change (the request keeps its obligation, violations and restrictions). A chargeback after a completed refund of that capture is `chargeback_refund_overlap` (unchanged), never `chargeback_returned`. A PARTIAL chargeback never resolves the case: the case stays open and the loss opens a `partial_chargeback` review case; nothing is refunded or sold automatically. `chargeback_returned` is the provider's reversal and is distinct from `refund_completed`; loss, chargeback fact, case and resolution stay append-only |
| I. S0-C11 (the Owner's adoption, 2026-11-03) | **ADOPTED CONTRACT.** S0-C11 items 7, 8. New case type `capture_contradiction` (PROPOSED value), opened by the reconciliation worker from PAY-12's `fact_conflict` capture items (refund-fact contradictions excluded). **Tenant-isolation clarification (owner-approved 2026-11-03; S0-C11 item 8):** one case per contested fact and per observing payment (the payment whose attempt recorded the contradiction), scoped to that payment's seller Company from Billing's own payment request and invoice, never from provider data. `evidenceId` is a one-way, stable identity of (contested fact, observing payment), so `UNIQUE(caseType, evidenceKey)` deduplicates replays and retries and nothing correlates across Companies. Only when the fact belongs to the observing payment does the case carry `captureFactId` and the fact's figures; otherwise it carries only that payment's own observation and a marker that the contradicted fact is recorded elsewhere, never the other payment, Company, fact id, amount or currency. It records whether an L-4 purchase rests on the contested capture. It grants no authority over the fact. Not in the review-only types: an Owner can't acknowledge or close it, and part F's "no generic close, no override" stands. It reverses nothing and moves no money. **IMPLEMENTED for development and simulation only** (migration `0046_capture_contradiction_cases.sql`; `src/reconciliation/`). The worker reads PAY-12 `fact_conflict` items of Billing's own payments and Payment's R6H-5 capture read to tell an own fact from one elsewhere; `detail` `own_capture_contested` or `contradicts_capture_elsewhere`; the Owner read adds `l4Purchase`, derived when read (only on an own-fact case; null otherwise). Payment unanswerable: no case this pass. A contradiction item with an unusable currency is kept without figures |
| J. S0-C12 (ADOPTED #467; Billing part IMPLEMENTED for Core V2 development and simulation only: unequal recovery late successes are refund-only; a PAY-12 item stating another kind than requested is marked `otherKind`, logged and never processed, while paging moves past it) | S0-C12 items 2, 3, 9. A wrong-amount late success (any purpose, including `recovery_settlement` under D-1 and an ineligible `assisted_settlement`) is a refund-only `late_success` case with the fact's amount and currency; it never becomes an L-4 input. No Billing case for a `capture_mismatch` item or any PAY-12 kind or reason no contract names (logged only). Billing's D-1, D-B and allow-list work is certified **before** Payment emits a wrong-amount late success |
| K. S0-C12 FN-1 (ADOPTED CONTRACT, the Owner's FN-1 GO, 2026-11-04; S0 §1.5 S0-C12 items 9, 14 to 20) | `multiple_captures` opens no Billing case, nor does a late capture in review (item 9, item 14(f)). **R6H-5's existing `unmatched_capture` case for a further capture of a `succeeded` payment stays, unchanged and certified;** no other case is added. A `late_success` case opened before the ambiguity stays open and is not reinterpreted; while its attempt is ambiguous its refund follows item 14(d). A contradiction read that proves nothing, including a non-ISO answer, opens nothing and is read again. No acknowledgement route is added. |
| L. S0-C10 (ADOPTED CONTRACT, the Owner's S0-C10 contract GO, 2026-11-05; S0 §1.5 S0-C10 items 6, 7, 10; **IMPLEMENTED for development and simulation only, not certified** (Billing `0049_s0c10_chargeback_loss_cap.sql`; the Owner's implementation decisions O-1 to O-5, 2026-11-05)) | **New case type `chargeback_loss_review`:** one per assisted `recovery_review` with reason `repeated_loss` or `chargeback_exceeds_capture` (evidence the loss's dispute; amount and currency the loss's; the Organization, Company and Platform of the purchase). Not review-only and no resolution kind under S0-C10: it stays open; no acknowledgement, dismissal, liability assignment or automatic closure. A direct purchase's repeated or excess loss stays the existing `contradictory_effect` case (`dispute_effect_review`). `partial_chargeback` within the cap and its acknowledgement (part F) are unchanged. Reversals clear nothing (item 9). **As implemented:** the case's amount and currency are the loss's recorded chargeback, never clamped; opening it writes the existing `reconciliation_case.opened` audit, whose catalog `case_type` gains this value (an audit-service on the previous catalog refuses it as `invalid_changes`, so its upgrade comes first, O-5) |
| M. S0-C14 (ADOPTED CONTRACT, the Owner's S0-C14 Step 0 GO, 2026-11-06; **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY (S0-C14 WP A to D, 2026-11-06, the Owner's WP GOs; local branch, integration checkpoint pending): not production-certified and not real-money ready**; S0 §1.5 S0-C14 items 5, 6, 8, 9, 12) | **New case type `chargeback_effect_waiting`:** one per waiting effect of a qualifying loss, keyed by dispute, Owner-only, never acknowledgeable. It resolves only as `effect_applied` (the obligation or direct write-off of that loss exists) or `refund_completed` (the completed refund of the same captured movement, recorded in `refundCaseId`, when the effect will not be applied); otherwise it stays open. No new resolution kind; the audit `resolution` values are unchanged and the catalog `case_type` gains one value. The database check for this type refuses a capture-specific refund of another capture. **`chargeback_refund_overlap`** opens for every overlap, including an assisted settling capture (DO-51), and has no resolution kind. **Acknowledgement:** `reviewed_no_financial_effect` is refused while an overlap exists on that movement; R6H-2 otherwise unchanged |
| N. S0-C15A (ACCEPTED for Core V2 DEVELOPMENT AND SIMULATION within the locally tested scope, the Owner's decisions A1, A2 (partial), A3, 2026-11-07; **not production-certified and not real-money ready**; S0 §1.5 S0-C15A; finding DO-72) | **New case type `chargeback_refund_exposure`** (Billing `0051`): one per verified loss with a chargeback fact and unresolved refund evidence of its captured movement, no completed refund of it. Owner-only, never acknowledged. Evidence: the dispute; amount and currency: the chargeback's; `detail`, recorded once at opening: `refund_money_verified` (a fresh PAY-08 read shows a verified allocation on a relay of that movement) or `refund_evidence_unresolved` (anything else, which claims no money). Resolves only as `refund_completed`, of the same movement, once its `chargeback_refund_overlap` case exists. **Acknowledgement:** under an exposure `reviewed_no_financial_effect` and `duplicate_evidence_reviewed` answer `409 reconciliation_case_in_exposure`; `provider_statement_reviewed` stays available. The database guard and the service call one function, `billing_acknowledgement_refused_by_exposure`. Not a debt, loss, restriction or resolution; S0-C14 item 9 is unchanged |
| O. S0-C15B (IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION; merged by the Owner in #487 at `89cad7c`, 2026-11-08; decisions B-D1 to B-D11, 2026-11-08; **not production-certified and not real-money ready**; S0 §1.5 S0-C15B; findings DO-56, DO-57) | **Two new case types** (Billing `0052`), Owner-only, interim fail-closed (never acknowledged or resolved until P-2 and the FD decisions): `refund_fact_contested`, one per refund fact Payment holds as contested, opened only when Payment's producer item and PAY-08 agree, with the VERIFIED amount and `detail` `contested_after_allocation` or `contested_unallocated`, bound by `reconciliation_contest_evidence` to its payment, fact, Billing's relay and that relay's capture; `dispute_conflict_observed`, one per preserved dispute conflict, from Payment's producer-only `dispute_conflict_presence` (PAY-12 J: identity, payment, time), holding no figure, capture or detail. `reviewed_no_financial_effect` refused on a contested movement; `duplicate_evidence_reviewed` only on the contested attempt's own discrepancy case (`409 reconciliation_case_contested`). Not covered here: allocation blocks for currency_mismatch / no_authorization (DO-73, part P). | S0 §1.5 S0-C15B |
| P. DO-73 (IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION; local implementation and verification accepted by the Owner, 2026-11-09; the Owner's decisions U-1 to U-7, 2026-11-08; **not production-certified and not real-money ready**; S0 §1.5 DO-73) | **One new case type** (Billing `0053`), Owner-only, interim fail-closed (never acknowledged or resolved until FD-1 to FD-8): `refund_fact_unallocated`, one per verified refund fact Payment permanently blocked from allocation for `currency_mismatch` or `no_authorization` (`detail`), read from PAY-12's producer item `allocation_blocked` and opened only when PAY-08 states the same fact as `blocked` with the same reason and figures (B-D6 pattern). It holds the VERIFIED amount and currency, never converted; a currency that is not three capital letters is not held (figure-less case, Payment authoritative; U-4). `reconciliation_unallocated_evidence` binds it to its payment, fact (once), Payment's refund attempt, Billing's own relay of that attempt (derived) and that relay's capture (derived). A `contested` block is part O's; a fact both blocked and contested holds both cases (U-1). `reviewed_no_financial_effect` refused on the movement; `duplicate_evidence_reviewed` only on the blocked attempt's own discrepancy case; `provider_statement_reviewed` available (`409 reconciliation_case_refund_unallocated`); an acknowledgement recorded before the case opened stands (U-6). A refund case with such a case on one of its relays cannot be cancelled (`409 refund_case_refund_evidence`; database `refund_case_refund_evidence_unallocated`); this is Billing-local (U-2, O1): a cancellation committed before Billing learned of the fact stands, and the case still opens, linked to that relay. No allocation, loss, reversal, entitlement or obligation is written. PAY-08 is unchanged (U-5). | S0 §1.5 DO-73 |
| Q. DO-74 observer side (IMPLEMENTED FOR DEVELOPMENT AND SIMULATION, merged by the Owner in #491 at `8d89bed`, 2026-11-10; **not production-certified and not real-money ready**; S0 §1.5 DO-74) | **One new case type** (Billing `0054`), Owner-only, interim fail-closed (never acknowledged or resolved): `refund_observation_conflict`, one per refund attempt of a Billing-produced payment whose own provider observation contradicts a refund fact NOT of that payment (unmatched, or another payment's), opened when PAY-12's producer `fact_conflict` item and PAY-08's `observationConflicts` (part H) agree; identity the attempt; no amount, currency, detail or anything of the fact. Evidence `reconciliation_observation_evidence` (payment, attempt = Billing's own relay of that payment, the opening observation's id, derived capture; append-only, one per attempt, required at commit). Joins S0-C15B's contest rule: `reviewed_no_financial_effect` refused on the movement, `duplicate_evidence_reviewed` on the attempt's own `refund_discrepancy` (`409 reconciliation_case_contested`). R3, O-2 and F-29 stay open |
| R. R3 (IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION; accepted by the Owner, 2026-11-10; **not production-certified and not real-money ready**; S0 §1.5 R3) | **Two append-only tables, two replaced guards, one extended exposure rule** (migration `0055`): `refund_relay_failure_evidence` (one marker per failed relay with Payment's positive risk; never cleared) and `loss_effect_attestation` (per decision, per effect, current transaction); `financial_loss` (`direct_chargeback_write_off`) and `recovery_obligation` require this transaction's attestation and no marker on the movement (existing constraint names). S0-C14 reasons `refund_evidence_after_failure`, `failure_evidence_unknown` on the existing `chargeback_effect_waiting` case; a marker opens `chargeback_refund_exposure`. Nothing associates, allocates, writes off or rewrites anything; the hold has no exit until FD-1, FD-2/FD-3, FD-8 (and F-29). | Billing |
| S. R3-F1 (IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION; accepted by the Owner, 2026-11-10; read-only; **not production-certified**; the evidence itself stays unreconciled; S0 §1.5 R3 point 12a) | The Owner's case list and read add, on `chargeback_refund_overlap`, `chargeback_effect_waiting` and `chargeback_refund_exposure` only, `unreconciledFailedAttemptEvidence` (boolean, derived when read from Billing's own R3 markers on the loss's movement). No figures, fact or provider reference; no status, resolution, precedence, uniqueness or acknowledgement change; no migration. Asserts no further refund, double payment, liability or ownership. |
| T. O-2 fact-owner visibility (IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION; accepted by the Owner, 2026-11-11; integration open until merge and post-merge verification; the Owner's O2-a to O2-d; **not production-certified**; S0 §1.5 O-2) | Billing reads PAY-12 M (`refund_fact_contested`) in its own isolated reader and opens S0-C15B's EXISTING `refund_fact_contested` case and `reconciliation_contest_evidence` (one transaction) for the FACT OWNER, whoever observed the contradiction. Stricter than the observer path: the item is the fact; PAY-08 must state the same fact under the same attempt of the same payment with exactly the item's amount and currency; Billing must hold its own relay of that attempt; no DO-74 observer fallback. Fail closed otherwise (logged, retried). S0-C15B's existing acknowledgement refusal applies on the fact owner's movement only (O2-c); no new case type, resolution, closure or financial authority; no migration. The S0-C15B observer path now ends early only on the item's own payment's case, so DO-74's observer case still opens after the owner's. |

#### BIL-34 Write-off and financial losses

| Part | Contract |
|---|---|
| A. Frozen | A loss only from recorded facts showing money not retained or from an owner write-off of an unrecoverable recovery obligation; keyed per evidence fact and kind; corrected by append-only adjustments; a cause alone opens reconciliation, not a loss (FC-6; ADR-0044 B11; ADR-0035 C3) |
| B. Route and DTO | PROPOSED `POST /billing/admin/recovery-obligations/:id/write-off` (Owner) and `GET /billing/admin/financial-losses` (Owner) |
| C. Errors, idempotency | PROPOSED `write_off_not_permitted` (409). Class K; guard one loss per (evidence fact, kind) |
| D. Existing | none |
| E. Open, gates | Q11. Stage S6h. Confidence M |
| F. S6h-B (the Owner's R6H-7, R6H-8, 2026-10-30; Auth #400) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Billing `0042_reconciliation.sql`). `financial_loss`, one per (kind, evidence), append-only: `over_return` (Payment's verified allocation EXCESS only), `direct_chargeback_write_off` (a FULL final-lost chargeback of a DIRECT purchase, keyed by its verified chargeback fact, never with a completed refund of the payment: that overlap is a reconciliation case, never a second recognition), `recovery_write_off` (`POST /billing/admin/recovery-obligations/:id/write-off {receiptSecret}`, the live Owner of the obligation's Company and Platform with Auth's `recovery_write_off` receipt bound to the Company, obligation, Organization, outstanding amount and currency; consumed once under a deterministic reference; accounting only: the obligation stays open and T3 stays). `financial_loss_adjustment`: a later verified recovery reduces a write-off by the principal it recovered, append-only, never below zero. No fees or unsupported costs. `GET /billing/admin/financial-losses` (net amount per loss). Code `write_off_not_permitted` (409) |
| G. S0-C10 (ADOPTED CONTRACT, the Owner's S0-C10 contract GO, 2026-11-05; S0 §1.5 S0-C10 items 2, 4, 6, 12, 13; **IMPLEMENTED for development and simulation only, not certified** (Billing `0049_s0c10_chargeback_loss_cap.sql`; the Owner's implementation decisions O-1 to O-5, 2026-11-05)) | **Clarifies FC-6 and part F:** a `direct_chargeback_write_off` is recognized only for the loss whose effect reversed the direct purchase (FC-4), at most ONE per capture, enforced by the database beside `financial_loss_once`; a further full chargeback of that capture is recorded and reviewed (`reversed_by_another_chargeback`), never a second write-off. An excess or unassigned provider debit is never a `FinancialLoss` without a separately adopted liability policy; it stays recognized in Payment's balances, unclamped. Existing write-offs stand; a capture already holding two is refused by the migration's preflight and reported. **As implemented:** the reconciliation pass records a write-off only after the reversal is committed, on its next pass (O-4); the database refuses one without it (`financial_loss_reversal`) and a second for the payment (`financial_loss_direct_write_off_capture`) |
| H. S0-C14 (ADOPTED CONTRACT, the Owner's S0-C14 Step 0 GO, 2026-11-06; **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY (S0-C14 WP A to D, 2026-11-06, the Owner's WP GOs; local branch, integration checkpoint pending): not production-certified and not real-money ready**; S0 §1.5 S0-C14 items 3, 5, 6, 8, 15) | **Clarifies part F's "never with a completed refund":** a rule at recognition, widened so that a direct write-off also waits while a refund of that movement is live (item 5) and proceeds only under item 6. It is not an end-state guarantee: a write-off already recorded stands if a refund is reported afterwards, and `chargeback_refund_overlap` opens (DO-50). No liability is assigned (D15 open) |

#### BIL-35 Legal remedies

| Part | Contract |
|---|---|
| A. Frozen | S0 §3.10 lists legal remedies in the Billing group; their execution is deferred (S0 §5) |
| B. Route and DTO | **OPEN** |
| C. Errors, idempotency | OPEN |
| D. Existing | none |
| E. Open, gates | **OD-12**. Stage S6. Confidence L |

#### BIL-36 Reliance reviews (R3-F2 M4b P2b)

| Part | Contract |
|---|---|
| A. Basis | The Owner's GO of 2026-12-02 (D4, D5 and D7 for P2, P2-V; design Revision 17 §5, Codex r4 NO FINDINGS). Development and simulation only: mounted only with the reliance shadow (`BILLING_RELIANCE_SHADOW`, off by default, refused in production). **Non-financial:** nothing here decides, holds, releases, corrects, overrides or reallocates anything. Option A unchanged; P3 NO-GO |
| B. Inputs | EVT-11 (`payment.reliance.invalidated` v1) through the verified Payment consumer, and the PAY-19 backstop: one watch per stored PAY-17 answer (acknowledged or not), re-read every 15 minutes while Payment monitors it and every 24 hours while Payment states `awaiting_outcome` or does not evaluate (`not_advertised`, never read as "no invalidation"); simulation defaults. A watch closes ONLY when PAY-19 says `closed`, in the transaction that stores every invalidation of that answer; `awaiting_outcome` (no terminal outcome at Payment) stays unresolved and is never closed by Billing's clock |
| C. Storage | Migration `0062`: `reliance_invalidation` (once per Payment invalidation id and per intent and reason; Payment's words and times; never overwritten: a different statement is a conflict, dead-lettered for review from the event path, an observation from the backstop, and never closes the watch), `reliance_review` (one per invalidation), `reliance_watch`, `reliance_watch_observation`, `reliance_event_unmatched` (an event whose PAY-17 answer Billing has not stored yet; the backstop recovers it). Append-only except the watch's progress columns. No foreign key or trigger on a financial table |
| D. Kinds (D4, derived by the database) | `review`: certificate_revoked, registry_ineligible (a withdrawal), certificate_inconsistent, scope_changed, refund_evidence (unresolved: never proof that money moved). `money_movement`: refund_payout_verified (Payment's own verified late payout), linked LIVE to the EXISTING exposure handling (`chargeback_refund_exposure` case of the dispute, read only; null while none exists), which it never opens, changes or closes. `note`: certificate_expired (information). Audit `reliance_review.opened` (v1, unscoped, `payment_event_consumer` or `payment_reconciler`) for `review` and `money_movement` only, in the same transaction |
| E. Route | `GET /billing/admin/reliance-reviews?kind=&after=&limit=` (1 to 50, default 50; keyset by id; `next` is the last id read when the page is full). The Owner of the effect's Company with their own bearer verified live (`RefundOwnerGuard`); each item's Platform verified live (a write-off has none: the Company's). Items: `{id, intentId, disputeId, paymentId, effect, reason, kind, detail, platformId, statedAt, observedAt, receivedAt, openedAt, source, exposureCaseId, paymentMonitoring}`; no amount or fact. No write route: no acknowledgement, resolution, override or financial action. `400 invalid_reliance_review_request`, `401`, `403`, `503` |
| F. Isolation | Billing writes these rows with the shadow's own one-connection pool; its role needs no privilege on any financial table (it reads four, writes none) and writes only `outbox` rows for audit intents. The consumer injects the service OPTIONALLY: without the shadow, EVT-11 is acknowledged and ignored |

### 5.4 Payment

#### PAY-01 Payment creation with payer, purpose and scope

| Part | Contract |
|---|---|
| A. Frozen | Payer, purpose, beneficiary, amount, currency and seller immutable once requested; an Organization payer only for `assisted_settlement` or `recovery_settlement`, enforced by Payment independently of Billing; every money record carries `liveMode` (ADR-0044 B7; S-6; DB-15; FC-10) |
| B. Route and DTO | IMPLEMENTED `POST /payment/payments` (producer service only); PROPOSED additive fields `payerType`, `purpose`, `beneficiaryUserId?`, `platformId`; `liveMode` server-derived, never client-supplied |
| C. Errors, idempotency | IMPLEMENTED `invalid_payment_request`, `payment_request_conflict`, `unsupported_currency`; PROPOSED `payer_purpose_mismatch` (422). Class M; guards `(producer, paymentRequestId)` (S0 §3.7), DB-15 and the immutability trigger |
| D. Existing | `apps/payment-service/src/payments/` |
| E. Open, gates | DOC-6 before S4 review. Stage S4a. Confidence M |
| F. S4a (Owner decisions P-1 to P-8, 2026-10-26) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Payment `0010_payment_purpose_live_mode.sql`, `src/payments/`; Billing `0028_payment_purpose_mapping.sql`, mapping version 2). **P-1:** `purpose` = Billing's immutable routing purpose (ADR-0044 B2); DB-15 in the database (an Organization pays iff `assisted_settlement` / `recovery_settlement`); `organization_subscription` and `direct_purchase` paid by a user; `non_entitlement` by a user or a Company — the **prospective narrowing of B2's "any" payer**: new `non_entitlement` routing records refuse an Organization payer (Billing `422 invoice_routing_invalid` reason `organization_payer`; `invoice_entitlement_non_entitlement_payer` NOT VALID, so existing records are not re-judged). **P-2:** new payment requests pin mapping version 2 (`purpose`, and `beneficiaryUserId` for a direct purchase, from the routing record); a legacy invoice without a routing record cannot start a new request (`422 invoice_routing_invalid` reason `routing_missing`, and a database guard); requests made earlier keep version 1 and their bodies; Billing applies an event only if its purpose and beneficiary are exactly what the request's version sent. **P-3:** `beneficiaryUserId` exactly for `direct_purchase` (= payer) and `assisted_settlement`. **P-4:** no `platformId` (ADR-0042 DEC-5, unchanged); existing `organizationId` and producer scope unchanged; the Organization-payer scope rule is decided with the stage that opens Organization-payer purposes. **P-5:** the API refuses `assisted_settlement` / `recovery_settlement` (`400 invalid_payment_request`) until S4e / S5 / S6. **P-6:** `liveMode` server-derived, `false` on every new payment and attempt (database admits only `false`; attempts take their payment's), immutable; a body naming it is `400`; `payment.*` version 1 gains optional `purpose`, `beneficiaryUserId`, `liveMode` (ADR-0057 §5); Billing in production applies no non-live event (`conflict non_live_event`). **P-7:** `payer_purpose_mismatch` (422); `invalid_payment_request` (400) for a missing, unknown or not-yet-open purpose and a missing or extra beneficiary. Historical payments and attempts keep NULL (no backfill); a purpose-less body is accepted only as an identical replay of one. **P-8:** DOC-6 recorded in the Payment SDD and ADD; G-1: implements ADR-0044 B2 and B7 (Proposed) and ADR-0035 C4 (Payment never calls Billing) |

#### PAY-02 Payment read with finality

| Part | Contract |
|---|---|
| A. Frozen | Payment finality and a `closing` state; no second checkout while a payment is uncertain (S0 §3.10, §1.1) |
| B. Route and DTO | IMPLEMENTED `GET /payment/payments/:id`; PROPOSED representation fields `finality ∈ {open, uncertain, final}`, `purpose`, `payerType`, `liveMode` |
| C. Errors, idempotency | IMPLEMENTED collapsed `not_found`; class R |
| D. Existing | `apps/payment-service/src/payments/payment.representation.ts` |
| E. Open, gates | exact `closing` semantics at S4 review. Stage S4c. Confidence M |
| F. S4c (Owner decisions F-1 to F-8, 2026-10-26) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (`apps/payment-service/db/migrations/0012_payment_closing_finality.sql`, `src/payments/payment-closing.ts`). **F-1 closing:** a non-final status entered when a cancel or an expiry meets an uncertain payment (`closingReason` cancel \| expiry, `closingSince` database time, both set once); not payable, no new attempt; ends `succeeded` (verified success), or `cancelled` / `expired` per its reason once nothing is uncertain; never back to created / pending; database-enforced. **F-2 uncertain:** closing, or an attempt `initiated` / `submitted` / `unknown`, or failed only by inference with no provider confirmation since (`payment_is_uncertain`, the one definition). **F-3:** only a provider-confirmed failure (or provider-reported expiry) is definitive — an inferred failure is confirmed later (`failureConfirmedAt`, `confirmedFailureCode`) or never; a payment is never `cancelled`, `expired` or `failed` while uncertain (the limit reached on a guess keeps it `created`; `created -> failed` only after a confirmation); the resolver keeps asking about inferred failures, no time limit. **F-4:** a verified success during closing settles normally (`payment.succeeded`); after the workflow ended (or against a confirmed failure) it changes nothing, emits nothing, and is recorded once per (attempt, source, webhook event) in the append-only `payment_late_success` (S4d / S6h), with the existing conflict and warning. **F-5:** `finality ∈ {open, uncertain, final}` derived on every read; `final` is operational workflow finality only. **F-6:** `409 payment_uncertain` for a new attempt after an inferred failure or while closing (an open attempt keeps the implemented `409 payment_has_open_attempt`); the database refuses any attempt insert unless the payment is `created` and not uncertain, serialized on the payment row. **F-7:** no new event or callback; cancel while uncertain answers `202 {status: closing}` (a repeat the same), which Billing maps to its existing `in_flight`; the completion emits the existing `payment.cancelled` / `payment.expired`, audited as the requester (producer / expiry sweep). **F-8:** nothing backfilled; finality derived (an old `created` payment with an unconfirmed inferred failure is `uncertain`) |
| G. S0-C11 (the Owner's adoption, 2026-11-03) | **ADOPTED CONTRACT.** S0-C11 items 1, 2. A payment moves to `succeeded` only on a capture verified under item 1, equal to the payment in amount and currency, and the attempt's single capture fact. F-4 stands: a verified capture during `closing` settles; after the workflow ended, or against a confirmed failure, it changes nothing and is recorded. A missing, mismatched or contested fact, or several facts on one attempt, leaves the state unchanged, so the payment may stay non-final. Database guard on the move to `succeeded`, proposed at implementation. **Payment side IMPLEMENTED for development and simulation only** (`0024_capture_evidence.sql`, trigger `payment_07_settlement_capture_evidence`, gateway settlement only; `AttemptService.applyStatus`). Refused observations answer `502 provider_error`; on the webhook path they are a recorded `conflict` |
| H. S0-C12 (ADOPTED #467; IMPLEMENTED for Core V2 development and simulation only by the Owner's S0-C12 Payment GO: `attempt.service.ts` `applyStatus` takes a verified, uncontested, ISO-currency wrong-amount capture of a `failed` / `cancelled` / `expired` payment to the late-success path (FI-13 unchanged otherwise, including a `succeeded` payment's further capture); `payments/late-success-at-finality.ts` `recordQualifyingLateSuccesses`, called in the transaction of each of the four finality writers) | S0-C12 items 1, 2, 5, 6, 11. **FI-13 placement (A1):** a wrong-amount capture still never settles; on a payment `failed`, `cancelled` or `expired` its uncontested fact (currency `^[A-Z]{3}$`) takes the existing late-success path instead of being refused before it (today `attempt.service.ts` compares amount and currency before the finality branch, so no late success is ever recorded). **Atomic finality:** each of the four finality writers (`payment.service.ts` cancel, `expiry-sweeper.ts`, `payment-closing.ts`, `attempt.service.ts` failure settlement) records, in its own transaction under the payment lock, the late success, EVT-10 and audit of every qualifying capture fact without one (item 6). **Before finality (N1):** no state change; F-1 to F-3 unchanged; the payment may stay non-final (documented limitation); N3 future-gated (no new attempt state). F-4 exactly preserved |
| I. S0-C12 FN-1 (ADOPTED CONTRACT, the Owner's FN-1 GO, 2026-11-04; **IMPLEMENTED for development and simulation only**, `0026_multiple_captures_and_recovery.sql`; S0 §1.5 S0-C12 items 14 to 20) | **Item 14:** Payment settles as S0-C11 item 2 already states and records no new late success for a fact of an ambiguous attempt, at any finality writer or on any channel, whichever observation came first; the database refuses one (`payment_late_success_ambiguous_attempt`). A fact insert takes the payment's key-share lock, serializing it with every decision holding that payment. Facts stay immutable; committed effects stand; finality is unchanged. **FN-2 (item 11):** a capture seen while the payment is non-final is a fact only; its late success, EVT-10 and audit are decided in the finality transaction, from committed facts (`payment_late_success_not_final` refuses any other). |

#### PAY-03 Attempts for an Organization payer

| Part | Contract |
|---|---|
| A. Frozen | Organization-payer attempts for assisted and recovery purposes only (B7; roadmap S4e) |
| B. Route and DTO | IMPLEMENTED `POST /payment/payments/:paymentId/attempts` (payer only, `Idempotency-Key`); PROPOSED: for an Organization payer, the acting school actor verified live |
| C. Errors, idempotency | IMPLEMENTED `idempotency_key_required`, `payment_has_open_attempt`, `payment_not_payable`; PROPOSED `payment_uncertain` (409). Class M |
| D. Existing | `apps/payment-service/src/attempts/` |
| E. Open, gates | **OD-08**, V-5. Stage S4e. Confidence M |
| F. S4e (Owner decisions A-1 to A-7, 2026-10-26) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (`apps/payment-service/src/authorization/authorization.service.ts`, `src/payments/payment.service.ts`, migration `0016_organization_payer_scope.sql`). **A-1:** the PR #319 reconciliation gate covers S8 (Organization hierarchy authority in organization-service and Auth); S4e consumes existing live Auth facts in Payment only (no Auth or Organization Service change; #319 untouched). **A-2 (OD-07, active Organizations only):** the Organization actor is an ordinary member (`adminTier` null) whom Auth's live `/auth/me` for their own bearer shows `isActive`, with an `active` membership in the payer Organization carrying `isOrganizationAdmin`; checked on every request; an Owner or operator is not one; no domain-specific or finance role. **A-3 (OD-08):** that actor starts and syncs the Organization payer's attempts and reads its payments; the producer keeps its read and sync relation; a beneficiary, another member, Owner, operator or service is refused (collapsed `404`, AD-2 `403` for services). **A-4 (P-4):** `payer.type = organization` needs a uuid; `organizationId` = the payer (derived, or `400` if different); the producer's scope over it is the existing Organization reference check at creation (`403 organization_not_permitted`, `503` unavailable); the actor's membership is bound to that Organization and its Platform must equal the reference read's Platform (mandatory; unavailable `503`); the database refuses an Organization payer whose `organizationId` is not the payer (`payment_organization_payer_scope`, insert guard; the scope was already immutable); no `platformId`. **A-5:** `assisted_settlement` and `recovery_settlement` are accepted only from a caller holding `payment.create.organization_payer` (default-denied, not implied by `payment.create`, no wildcard, refused in production configuration; held only by isolated test policies), else `403 operation_not_permitted` before anything is written; Billing's B-026 is unchanged and no S5b / S6f producer exists, so no configured Billing flow reaches it. **A-6:** active actor set only; one authority function is the V-5 extension point; existing settlement and recovery must stay dischargeable. **A-7:** valid only while no Organization, Platform or Company scope can be inactive (S0 §3.6.4): R-6a and effective lifecycle enforcement must be implemented and certified no later than the V-4 activation. Finality (S4c), provider facts (S4d), class-M idempotency (S4g), simulation (S4f), DB-15 and DB-16 unchanged; audit records the actor (`user`, `member`) and the payer Organization. **Still open:** V-5, OD-R6a, O-20 seller-side reads |
| G. S5b (Owner E-2, 2026-10-27) | **Purpose-bound grant:** `assisted_settlement` is admitted only from a caller holding `payment.create.assisted_settlement` (only `billing-service` may hold it; refused in production configuration; no wildcard or prefix); the broad `payment.create.organization_payer` no longer admits it and remains default-denied, for `recovery_settlement` only (S6f). A-2 to A-4 and A-6, A-7 unchanged |
| H. DO-28 (B-026; the Owner's decision of 2026-11-14) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (`apps/payment-service/src/authorization/authorization.service.ts`; no migration). Same route, a USER payer: for an `organization_subscription`, a NEW attempt needs the authenticated caller to be the named payer AND, in Auth's live `/auth/me` answer read on that request (never cached, never a request value), to hold exactly one well-formed membership in the payment's exact `organizationId` that is `active` with `isOrganizationAdmin` true, whose Platform is the Organization's authoritative Platform (the Organization reference read; the Company follows from it). Refusal: `403 operation_not_permitted` (a non-payer stays `404`); Auth or the reference unable to answer: `503`; both before the idempotency reservation, so no attempt, event or provider call follows and a replayed key is refused the same way. Revocation or a removed flag refuses new attempts only; an attempt already started continues (provider, webhook, sync, retry, recovery, reconciliation). No check at invoice or payment creation; no billing-contact role and no per-Platform policy. O-18 unchanged |

#### PAY-04 No second checkout under uncertainty

| Part | Contract |
|---|---|
| A. Frozen | No second checkout while a payment is uncertain (S0 §1.1); one open or uncertain settlement channel per request or obligation (DB-13) |
| B. Route and DTO | PROPOSED rule applied by BIL-10, BIL-16, BIL-29 (Billing) and PAY-03 (Payment) |
| C. Errors, idempotency | PROPOSED `checkout_uncertain` (Billing), `payment_uncertain` (Payment), both 409 |
| D. Existing | `payment_has_open_attempt` covers one payment only (IMPLEMENTED) |
| E. Open, gates | the definition of "uncertain" at S4 review. Stage S4c. Confidence M |
| F. S4c (Owner F-2, F-6, F-7, 2026-10-26) | **IMPLEMENTED (Payment side):** "uncertain" is PAY-02 F's F-2; Payment refuses a new attempt while uncertain (`409 payment_uncertain`, database-enforced) and never closes an uncertain payment, so a Billing request stays unfinished until the final event and Billing's existing `checkout_uncertain` (BIL-10) and one-active-request rules keep holding. No Billing state was added |

#### PAY-05 Provider webhooks and provider transaction facts

| Part | Contract |
|---|---|
| A. Frozen | Every distinct provider money movement is an immutable `provider_transaction_fact` (identity `(provider, providerTxnId, kind)`) in its own transaction, independent of allocation; identical redeliveries are the same fact; facts are never refused, edited or deleted; raw webhooks stay in `webhook_event` (FC-1; V-2; ADR-0035 C2) |
| B. Route and DTO | IMPLEMENTED `POST /payment/webhooks/:provider`, authenticated only by the provider signature; PROPOSED: a fact only from an authenticated provider message (§3, provider authenticity) |
| C. Errors, idempotency | IMPLEMENTED `webhook_signature_invalid` (401). Class N; guard `UNIQUE(provider, providerTxnId, kind)` |
| D. Existing | `apps/payment-service/src/webhooks/`; `webhook_event` (`0005_webhook_event.sql`); no fact table |
| E. Open, gates | real-provider formats deferred (S0 §5). Stage S4d. Confidence H |
| H. S6h-P (Owner R6H-3, 2026-10-30) | **Unmatched facts IMPLEMENTED for simulation** (migration 0021): `paymentId` / `attemptId` nullable together; an unmatched fact is only a `capture` or `refund`, from a stored webhook of that movement (`provider_transaction_fact_unmatched_webhook`), with no refund attempt or dispute. Unverified webhooks never become facts (401, not stored). Association: PAY-13 F |
| F. S4d (2026-10-26) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (`apps/payment-service/db/migrations/0013_provider_transaction_fact.sql`, `AttemptService.recordCaptureFact`). Append-only `provider_transaction_fact`, `UNIQUE(provider, providerTxnId, kind)`, committed in its own transaction BEFORE any commercial processing (V-2); `kind = capture` only (FC-5's vocabulary; refunds and chargebacks are S6); failures, expiries, unknown and pending answers are not money movements and stay attempt / webhook evidence. **Provenance (the PROPOSED §3 rule, applied):** only from an authenticated provider message — a signature-verified, parsed webhook (`webhookEventId` of the SAME provider) or the provider status read (`status_check`); bound to its attempt, payment and provider by one composite key; `liveMode = false` and equal to the attempt's; `observedAt` the database time, `providerOccurredAt` the provider's stated time or NULL (never fabricated). Never refused: a capture Payment cannot apply (FI-13 amount mismatch, a finished workflow, a confirmed failure) is still the provider's fact. Identical redeliveries and the same capture through both channels are one fact; a contradicting observation never overwrites it and is kept once in `provider_transaction_fact_conflict` (no precedence rule). **ADR-0035 C2:** `payment_late_success` (S4c) is the commercial outcome layered on the fact and now references it (`factId`, bound to the same attempt and payment); rows written before S4d keep NULL. Runtime role: INSERT and SELECT only. The provider port's `succeeded` results carry `providerTransactionId` (and optionally `providerOccurredAt`), supplied by the adapter. **Deferred:** a provider notification that cannot be matched to an attempt (e.g. it names a provider transaction id Payment never learned) stays `unmatched` in `webhook_event` with no fact, until the append-only association of S6h (PAY-13, FC-2); real-provider formats (S0 §5) |
| G. S6b (Owner R6B-5, 2026-10-28) | **Refund facts IMPLEMENTED for simulation** (migration 0017): `kind = 'refund'` with a mandatory `refundAttemptId`, bound by one composite key to that refund attempt, its payment, the captured payment attempt and the provider; created only from an authenticated provider message (a signature-verified `refund.*` notification or the provider's refund status read), first and in its own transaction, never refused; a contradicting observation is kept once in `provider_transaction_fact_conflict` (now with `refundAttemptId`). An attempt succeeds only on a fact of exactly its amount and currency under its own provider refund reference with no contradiction; anything else is `discrepancy` (D4: unexpected partial outcomes are recorded, never a silent full refund); verified money after a provider-confirmed failure moves that failure to `discrepancy`. Audit `refund_attempt.succeeded` names the fact. Chargeback facts stay S6e |
| I. S0-C11 (the Owner's adoption, 2026-11-03) | **ADOPTED CONTRACT.** S0-C11 items 1 to 6, 8. Parts F and H stand: a contradicting observation stays one `provider_transaction_fact_conflict` row, with no precedence rule. New: it changes nothing commercially. An observation with no provider reference gets no fact and has no commercial effect (today it can settle: F-28). Distinct references on one attempt stay distinct facts; "potentially equivalent" is a derived report, never stored and with no financial effect. A late success states its fact's amount and currency, and only an observation equal to that fact records one (database guard proposed). A capture contradiction writes a commercial audit record in the conflict row's transaction; action name `provider_fact_conflict.recorded` PROPOSED. **Payment side IMPLEMENTED for development and simulation only** (`0024_capture_evidence.sql`, `AttemptService`). The conflict row stays once per notification (`provider_transaction_fact_conflict_once`). The audit action is `provider_fact_conflict.recorded`, category `commercial`, actor system `payment_webhook` or `payment_status_read`, written only for a capture contradiction, once per conflict row. A new late success must name its fact (`payment_late_success_fact_binding`); earlier rows are not rechecked. The derived "potentially equivalent" report is not built: nothing requires it |
| J. S0-C12 (ADOPTED #467; IMPLEMENTED for Core V2 development and simulation only: `payments/capture-reconciler.ts` `CaptureReconciler` (every 30 s, at most 100 facts per pass, `FOR UPDATE SKIP LOCKED`, actor `payment_capture_reconciler`); `payment_capture_mismatch.recorded` written in the capture fact's own insert transaction. The late success reuses the fact's own source and webhook event, so it is the row the observation's processing would write; **S0-C12 correction (`0025_late_success_one_per_fact.sql`, Owner GO 2026-11-04):** one capture fact has at most one late success (`payment_late_success_one_per_fact`), with the first observation's provenance; a second, different observation of the same capture (a new notification id or a status read) records no late success, EVT-10 or audit record, and its notification stays stored; until `0025` each observation recorded its own, while Billing already kept one per fact; a database already holding two late successes of one fact refuses `0025`, nothing changed) | S0-C12 items 7, 8. **Intake unchanged:** a capture fact is recorded first, as observed (currency 1 to 16 characters, `0013`); a value no fact can hold stays a stored notification only (S0-C11 item 4; O-2 documented limitation). **Interrupted-window recovery (item 7):** a durable, bounded, idempotent pass over committed capture facts with no outcome, under the payment lock, keyed by `payment_late_success_once`, deterministic event id; never settles, reopens, or duplicates a late success, event, audit, refund authorization or reconciliation effect. Its system actor needs a catalog name (proposed `payment_capture_reconciler`) |
| K. S0-C12 FN-1 (ADOPTED CONTRACT, the Owner's FN-1 GO, 2026-11-04; **IMPLEMENTED for development and simulation only**, `0026_multiple_captures_and_recovery.sql`; S0 §1.5 S0-C12 items 14 to 20) (item 18 NOT IMPLEMENTED, separately gated) | **Item 14(b):** several references on one attempt stay distinct facts, without a late success once the attempt is ambiguous, and the insert guard (`0026`, extending `0024`) refuses one. **Item 15:** `capture_recovery_state` and `CaptureReconciler`: at most 12 attempts per fact, schedule 2^n seconds (about 68 minutes, no cap), filtered before the batch limit, each fact in its own transaction; infrastructure pause (30 seconds to 15 minutes, consuming no attempts, no database work while paused, `capture_reconcile_pass_failure`, `capture_reconcile_snapshot`); durable, visible exhaustion (`capture_recovery_exhausted`); reactivation is NOT authorized and needs a separate security contract decision. **Item 16 (`0027_provider_observation_quarantine.sql`):** a verified capture observation whose currency no fact can hold (missing, `null`, non-string, empty, over 16 characters, or text PostgreSQL can't hold) is an append-only `provider_observation_quarantine` record, in one transaction with its event's terminal state (`conflict` / `quarantined_invalid_currency`), keeping the exact JSON values as bytes; `rawBody` stays the source of truth. It is no fact and has no financial effect. It is acknowledged only after that commit, as the adapter's `quarantineAcknowledgement` states: `simulated_received_200` for `simulation` and `test`, `{ received: true }`, meaning "held", never "processed"; anything else stays a retryable answer. A database failure is a retryable answer. One record per stored notification; a status read, one per attempt and exact evidence. Logs carry identifiers and the shape only; `capture_observation_quarantined`, and the count in `capture_reconcile_snapshot`. No Owner visibility or reconciliation (O-2, B4). **Item 18:** missing amounts and unparseable authenticated bodies stay separately gated, an unresolved risk. |

#### PAY-06 No cash settlement of a Company seller

| Part | Contract |
|---|---|
| A. Frozen | A same-row CHECK refusing `settledMethod = 'cash'` with a Company seller (ADR-0068 decision 3; DB-16; S-7) |
| B. Route and DTO | no route; database guard only |
| C. Errors, idempotency | a check-constraint violation (no API path sets `cash`) |
| D. Existing | `settledMethod ∈ {gateway, cash}` (`apps/payment-service/db/migrations/0002_payment.sql`); no code path sets `cash` |
| E. Open, gates | none. Stage S4b. Confidence H |
| F. S4b (2026-10-26) | **IMPLEMENTED** (`apps/payment-service/db/migrations/0011_no_company_cash_settlement.sql`): `payment_no_company_cash_settlement CHECK ("settledMethod" IS DISTINCT FROM 'cash' OR "sellerType" <> 'company')`, added VALIDATED (every existing row satisfies it; nothing rewritten), refusing every INSERT and UPDATE whatever the path. It reads the seller TYPE only (no legal identity inferred). No route, DTO or error code (no code path sets `cash`; a body naming `settledMethod` is an unknown field). Cash for other seller types unchanged in the schema and deferred (ADR-0068 decision 4): nothing enables a cash workflow |

#### PAY-07 Refund attempt

| Part | Contract |
|---|---|
| A. Frozen | Durable intent with `consumeRef` = attempt id → receipt consumption → `authorized`; asynchronous dispatch with a stable provider key; `authorization_expired` recovery; `approvedBy` only from Auth; allocation in its own transaction with lock order `payment → refund_authorization`, `0 ≤ allocatedIntended ≤ approvedAmount`, a deferred sum check; `completedAt` set once; a completed case refuses new attempts (ADR-0067 decisions 5 to 7; FC-2, FC-3; DB-17; V-3) |
| B. Route and DTO | PROPOSED `POST /payment/payments/:paymentId/refunds`; service token `billing-service`; `{refundCaseId, amount, currency, reason, legalOverride, receiptSecret, expiresAt}` → `201 {refundAttemptId, status: 'authorized', approvedBy: {userId}}` |
| C. Errors, idempotency | FROZEN `refund_case_completed` (409); PROPOSED `refund_amount_not_full` (422), `refund_authorization_invalid` (409), `refund_authorization_expired` (409); IMPLEMENTED `auth_unavailable` (503). Class M (replay hash excludes the secret); guards `UNIQUE(consumeRef)`, one allocation per fact |
| D. Existing | none (`apps/payment-service/src/providers/provider.port.ts`: refunds not implemented) |
| E. Open, gates | Q1, Q2, Q8. Stage S6b, S6c. Confidence M |
| F. S6b (Owner R6B-1 to R6B-6, R6B-8, R6B-9, 2026-10-28) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Payment `0017_refund_attempt.sql`, `src/refunds/`; Billing `0034_refund_authorization_relay.sql`, `src/refunds/`; the Owner's R6B-1 to R6B-10 with the R6B-3, R6B-8, R6B-9 and R6B-10 amendments, 2026-10-28). **Route** `POST /payment/payments/:paymentId/refunds`, service token holding `payment.refund.create` (only `billing-service`; never implied, no wildcard; refused in production configuration, where nothing is mounted), the payment's own producer only (`404` otherwise); `Idempotency-Key` class M (fingerprint without the secret); body `{refundAttemptId, refundCaseId, amount, currency, reason, legalOverride, receiptSecret}`. **R6B-2** under the payment's row lock: succeeded, `settledMethod = gateway`, a Company seller (uuid) that is the binding's `companyId`, purpose `direct_purchase` / `assisted_settlement` / `non_entitlement`, `liveMode = false`, exactly one uncontested S4d capture fact of the succeeded attempt for the payment's amount and currency (a pre-S4d capture has none and is never reconstructed), the request's amount and currency equal to the payment's (`422 refund_amount_not_full`), a refund-capable provider, no refund fact for the payment (`refund_already_recorded`), no other attempt that may still refund (`refund_in_progress`), no dispute exposure (`refund_dispute_open`; boundary below). Each refusal is PERMANENT for that refund attempt id (`refund_attempt_refusal`, append-only; the same id never becomes an attempt). **R6B-3** `refund_attempt` (id = Billing's refund attempt id = the receipt `consumeRef` = the provider idempotency key): `authorization_pending` → `authorized` / `authorization_expired` / `authorization_refused`; `authorized` → `dispatching` → `submitted` / `unknown` / `failed` / `succeeded` / `discrepancy`; `unknown` → `submitted` / `succeeded` / `failed` / `discrepancy`; `submitted` → `succeeded` / `failed` / `discrepancy`; `failed` → `discrepancy`; database transition, terminal, immutability, outcome-with-status and no-delete triggers; at most one potentially effective attempt per payment (partial unique index); one consumption per attempt (`UNIQUE receiptId`). The attempt is bound to its receipt by a SHA-256 digest of the secret (256 random bits), never the secret: a retry with another receipt is `409 refund_attempt_conflict`. **R6B-9 (amended)**: Payment commits the intent, consumes at Auth (AUTH-02, Payment's own `AUTH_SERVICE_TOKEN`), then commits `authorized` with `approvedBy`, the receipt and `consumedAt` from Auth's answer (audit `refund_attempt.authorized`). Only Auth's definitive answers end an authorization: `receipt_invalid` / `receipt_binding_invalid` → `authorization_refused` (`409 refund_authorization_invalid`), `receipt_expired` → `authorization_expired` (`409 refund_authorization_expired`). `authority_revoked`, `consume_ref_conflict`, `receipt_outcome_unknown`, `receipt_unavailable`, a timeout or an inconsistent answer leave it `authorization_pending` (`503 refund_authorization_unresolved`): the same receipt decides it later, or the refund worker's AUTH-03 lookup finds the consumption under this reference; a lookup that finds nothing proves nothing and no expiry margin is used (see Q8). **Dispatch (R6B-3, R6B-4)**: the `RefundWorker` commits `dispatching` before calling the provider with the stable key; accepted → `submitted`; the provider's definitive refusal → `failed` (audit `refund_attempt.failed`); anything ambiguous → `unknown`, which is only ever resent with the same key; a provider "no record" is never a failure. **R6B-8**: `REFUND_DISPUTE_EXPOSURE` is the one boundary (a new attempt only; an attempt in flight keeps its state; unanswerable → `503 refund_dispute_unavailable`, nothing written); the stand-in `NoDisputeSourceBeforeS6e` answers `none` only because Payment holds no dispute records; S6e must replace it with authoritative dispute facts and certify Billing and Payment before disputes activate. No `refund.*` domain event (R6B-7); allocation, completion and reversal stay S6c / S6d. |
| G. S6c (Owner R6C-1 to R6C-8, R6C-11, 2026-10-29) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Payment `0018_refund_allocation.sql`, `src/refunds/refund-allocation.service.ts`; Billing `0035_refund_case_completion.sql`, `src/refunds/refund-completion.service.ts`; the Owner's R6C-1 to R6C-12, 2026-10-29). **R6C-1** `refund_authorization` (one per authorized attempt, created with Auth's consumption: receipt, approver, approved full amount and currency, `allocatedIntended`, `completedAt`) and append-only `refund_allocation` (`UNIQUE factId`). **FC-2 / DB-17** in Payment: each verified `refund` fact is allocated in its own transaction, lock order payment → authorization, against its OWN attempt's authorization: `intended = min(amount, approvedAmount − allocatedIntended)` (0 once the case or payment is complete), `excess = amount − intended`, the provider's observed amount unchanged; same-row `0 ≤ allocatedIntended ≤ approvedAmount`, a deferred counter = sum check, a monotonic counter. **Option A (the Owner's "R6C-2", the report's R6C-3)**: cumulative over distinct verified facts; refund requests stay full-only. **R6C-4**: fact-based; an attempt in `discrepancy` does not block allocation and stays visible. **R6C-5**: excess, a fact after completion, a fact above the approved amount: recorded with intended 0 (or the remainder) and excess, no second completion. **Eligibility (the report's R6C-2, applied under R6C-6)**: a fact contested by a contradicting observation, in another currency, or without an authorization is recorded once in `refund_fact_allocation_block` (permanent; S6h) and never allocated. **R6C-6**: a technical failure leaves the fact pending with a bounded backoff (`refund_fact_allocation_lease`, 2^n seconds, at most 1 h); the refund worker retries with the same fact identity; no synthetic fact. **R6C-7 / FC-3**: `completedAt` set once in the allocation transaction that reaches the approved amount; at most one completed authorization per case and per payment (partial unique indexes); a completed case or payment refuses every new attempt (`409 refund_case_completed`, permanent refusal; a database insert guard too). **R6C-8**: `refund.case_completed` v1 in the completion transaction's outbox (id derived from the authorization), with audit `refund_authorization.completed` (R6C-11, v1, no scope) |
| H. R6H-5 (the Owner's decision, 2026-10-30; Auth #402) | **Capture-specific refunds IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Payment `0022_capture_specific_refunds.sql`, `src/refunds/`). PAY-07 accepts an optional `captureFactId`: the attempt (`captureSpecific`, immutable) returns exactly that verified capture in full, and its receipt binding names it, so an ordinary receipt never authorizes it, nor the reverse, nor another capture. Payment verifies under the payment lock: the payment ended or succeeded, the Company's simulation seller, the capture is this payment's (matched, or an unmatched fact associated with it, anchored on the payment's first attempt of its provider) and uncontested, the amount and currency are the capture's, the dispute exposure is clear, no refund of THIS captured money exists or is in flight, and a second capture of the settling attempt only while another capture of that attempt stays unrefunded (`refund_capture_not_eligible`, a new definitive refusal). Financial uniqueness replaced scope-correctly: one potentially effective attempt and one completed authorization per capture fact (any kind); the S6b/S6c per-payment rules hold for ordinary attempts and authorizations (same index names); refund evidence is scoped to the capture. Dispatch refunds the capture's own provider transaction with the stable key; allocation, completion and `refund.case_completed` are S6c's (the case id binds the case). The capture read: `GET /payment/payments/:paymentId/captures/:factId` (`payment.read`, the payment's producer only): amount, currency, provider, payment status, basis (`settling_capture` / `duplicate_capture` / `other_attempt_capture` / `late_capture` / `associated_capture`), `conflicted`, `refund` (`none` / `in_progress` / `refunded`), and (S6 certification, 2026-10-30) `refundableOnItsOwn`: false for the last capture backing the sale, so Billing never opens a case Payment would refuse |
| I. S0-C11 (the Owner's adoption, 2026-11-03) | **ADOPTED CONTRACT, already enforced by Payment** (parts F, H and their database guards; no code change was needed). S0-C11 items 7 to 9. A refund, ordinary or capture-specific, returns only an uncontested fact, for exactly its amount and currency: parts F and H already refuse a contested capture, and that stays. An authorized attempt continues under FC-2 and FC-3. While a capture is contested, the L-3 default refund waits, with no refund route until an approved contract resolves the contradiction |
| J. S0-C12 FN-1 (ADOPTED CONTRACT, the Owner's FN-1 GO, 2026-11-04; **IMPLEMENTED for development and simulation only**, `0026_multiple_captures_and_recovery.sql`; S0 §1.5 S0-C12 items 14 to 20) | R6H-5's capture read adds `attemptCaptures`, derived from Payment's committed facts: the capture facts on that fact's attempt, contested or not; a contradiction is not a fact; 0 for an associated fact, which has no attempt. Existing fields are unchanged. **Item 14(d), (e):** a new refund authorization for a fact of an ambiguous attempt requires the provider's explicit refund permission (`provider_capture_permission`, append-only, default-deny; its CHECKs admit only `refund_independent` on `simulation` and `test`, and the runtime role can't write it), checked at the intent and before a receipt is consumed: `refund_capture_not_eligible`, no receipt spent, and the database refuses the attempt (`refund_attempt_ambiguous_capture`). A consumption Auth already recorded under that attempt's exact binding and reference stands. `simulation` and `test` hold it, so `duplicate_capture` and the other R6H-5 simulation behaviour stay as certified. It authorizes nothing else. No real provider adapter holds it. |

#### PAY-08 Refund read

| Part | Contract |
|---|---|
| A. Frozen | — |
| B. Route and DTO | PROPOSED `GET /payment/payments/:paymentId/refunds`; producer service or payer → attempts with status and allocation |
| C. Errors, idempotency | IMPLEMENTED collapsed `not_found`; class R |
| D. Existing | read authorization already names "a payment or its refunds" (`apps/payment-service/src/authorization/authorization.service.ts`) |
| E. Open, gates | none. Stage S6b. Confidence M |
| F. S6b (Owner R6B-7, 2026-10-28) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Payment `0017_refund_attempt.sql`, `src/refunds/`; Billing `0034_refund_authorization_relay.sql`, `src/refunds/`; the Owner's R6B-1 to R6B-10 with the R6B-3, R6B-8, R6B-9 and R6B-10 amendments, 2026-10-28). `GET /payment/payments/:paymentId/refunds`: `payment.read` and a read relation (the producer, the user payer, an Organization payer's actor; the collapsed `404` otherwise) → `{paymentId, attempts: [{refundAttemptId, refundCaseId, amount, currency, reason, legalOverride, status, approvedBy, receiptId, authorizationRefusal, providerRefundId, failureCode, requestedAt, authorizedAt, submittedAt, completedAt}]}`, plus, for the producer only, `refusals: [{refundAttemptId, refundCaseId, code, refusedAt}]`. Billing's authoritative source for its relay mirror; no secret or receipt digest |
| G. S6c (Owner R6C-12, 2026-10-29) | Adds `authorizations: [{refundAuthorizationId, refundAttemptId, refundCaseId, approvedAmount, currency, allocatedIntended, completedAt, allocations: [{factId, amount, currency, intended, excess, allocatedAt}]}]` for every read relation and, for the producer only, `unallocatedFacts: [{factId, refundAttemptId, amount, currency, observedAt, state: pending \| blocked, blockedReason}]`; no receipt, digest or secret |
| H. DO-74 observer side (IMPLEMENTED FOR DEVELOPMENT AND SIMULATION, merged by the Owner in #491 at `8d89bed`, 2026-11-10) | Adds, for the PRODUCER only, `observationConflicts: [{refundAttemptId, conflictIds, observations, firstObservedAt}]`: per attempt of this payment, its own observations (`provider_transaction_fact_conflict` rows) contradicting a refund fact that is neither this payment's nor associated to it. Never the fact, its id, figures, provider reference, payment or Company, nor whether it is unmatched or another payment's. Additive and read-only; every other field and the collapsed `404` are unchanged; S0-C14 and S0-C15A never read it (BIL-33 Q) |
| I. R3 (IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION; accepted by the Owner, 2026-11-10) | Adds, for the PRODUCER only, `failedAttemptEvidence: [{refundAttemptId, state}]` per FAILED refund attempt: `unmatched_fact`, `notification_pending`, `unknown` or `none`, from the attempt's own provider refund reference compared exactly, and only for an adapter declaring `refundReferenceScope` (simulation only). Migration `0028` indexes each stored notification once (write-once; signed body unchanged; historical rows by an unscheduled backfill; pending rows read `unknown`). Unattributable signed evidence is attributed to nobody (B-1 option A). Never the fact, notification, figures, reference, payment or Company. | Payment |
| J. R3-F2 M4b reliance capability (the Owner's GO, 2026-12-01; development and simulation only, pending the Owner's merge review when written; merged in #565 (`f2e9a4e`); the Billing-consumer wording later via #566 (`a40b8ef`) and `relianceInvalidationVersion: 1` via #567 (`6ff6e0e`)) | Adds, for the PRODUCER only, `relianceContractVersion: 1` when the answering INSTANCE has the reliance routes (PAY-17 to PAY-19) mounted; otherwise the field is absent. `ReliancesModule` alone provides the value, beside the routes. **Capability advertisement, never authorization:** it says nothing about the caller's `payment.reliance.*` operations (no policy grants them), and each route still checks its own. The payer's answer, every other field, the service token, `payment.read`, the collapsed `404` and every decision are unchanged. No migration, endpoint or caller. **Consumer rule (Billing's P1 shadow reads it: PAY-17 to PAY-20 G; no decision does):** only a valid `200` whose value is exactly the number `1` is support. Missing means this instance does not advertise it; any other value is unknown and never support. A 401, 403, 404, 429, 5xx or timeout says nothing about support, and a 404 never proves its absence. It describes only the instance that answered: the next request may reach another. It does not say that migration `0043` is applied; `/ready` checks migrations. **P2a (P2-C):** a SEPARATE producer-only field `relianceInvalidationVersion: 1` where the reliance evaluator runs (PAY-17 to PAY-20 H); this field stays exactly `1` |

#### PAY-09 Dispute reads

| Part | Contract |
|---|---|
| A. Frozen | A provisional dispute never cancels Premium; Owner reads (S0 §1.1, §3.10) |
| B. Route and DTO | PROPOSED `GET /payment/admin/disputes`, `GET /payment/admin/disputes/:id`; Owner |
| C. Errors, idempotency | class R |
| D. Existing | none |
| E. Open, gates | **OD-11**. Stage S6e. Confidence L |
| F. S6e-D (Owner R6E-1, R6E-3) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Payment `0019_payment_dispute.sql`, `src/disputes/`; Billing `0037_dispute_loss_effects.sql`, `src/refunds/dispute-loss.service.ts`; the Owner's R6E-1 to R6E-6, R6E-8, R6E-9 with amendments, 2026-10-29; Auth prerequisite #391). `GET /payment/admin/disputes` (`?status`, `?limit`) and `GET /payment/admin/disputes/:id`: the Owner of the payment's seller Company, verified live (Auth `/auth/me` and `/auth/grants`, the Owner's own bearer); another Company's is the collapsed 404; a member 403; a service token 403; Auth unanswerable 503 `owner_authority_unavailable`. A dispute is Payment's `payment_dispute`, unique `(provider, providerDisputeId)`, bound to the payment, its captured attempt and that capture's verified fact, in the exposure the PROVIDER states (never the capture inferred, never above it); `open → won \| lost` once; every verified observation kept append-only with its disposition (`applied`, `duplicate`, `conflict` preserved for S6h). Service reads (producer only, `payment.read`): `GET /payment/payments/:id/dispute-exposure` (`clear` / `exposed` / `unresolved`; R6E-4, as corrected by part H) and `GET /payment/disputes/losses` (lost disputes with their verified chargeback, keyset; R6E-6 read recovery) |
| G. S0-C9 (the Owner's CB-1, CB-5, CB-6, 2026-11-01) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (#442; Payment `0023_late_capture_disputes.sql`, `src/disputes/`, `src/webhooks/`; real-event evidence #443). **Attribution (CB-1):** a new verified dispute is also bound to the referenced attempt's single, uncontested capture fact when the payment is final `failed` / `cancelled` / `expired` and Payment recorded a late success naming that fact; the provider's stated exposure, never above the capture, in its currency; the payment, its attempts and its facts are unchanged (no final state reopened). Two captures of one attempt, a contested fact, another payment's capture, an exposure mismatch and a further capture of a SUCCEEDED payment stay `conflict` as before. **Out of order (CB-5):** a notification whose capture is not yet verified is a retryable hold of Payment's webhook retrier (its existing bound), processed once on attribution; when the bound is exhausted, the observation is a `conflict` (`capture_unverified`): no chargeback fact, no event, exposure `unresolved`, visible for manual reconciliation; never a conflict while held. **Existing evidence (CB-6):** conflicts observed before implementation are never rewritten and keep counting toward `unresolved`; resolved only by explicit reconciliation. **Hold scope as implemented (the Owner's confirmation, 2026-11-02):** a notification is held when the attempt has no capture fact yet, or its one capture is not yet named by a late success, or the payment is not yet final, unless the payment succeeded; this includes an ordinary payment whose dispute arrives before its own success. The succeeded-payment rules are unchanged: the settling capture is bound at once, and a succeeded attempt with no single uncontested capture, or another attempt of a SUCCEEDED payment, is an immediate conflict. Ambiguous evidence is never held. A held notification is a retryable webhook event (`unmatched`, outcome `dispute_held:capture_pending`) with no observation; the bound counts processings (10, `WEBHOOK_RETRY_MAX_ATTEMPTS`), whether by the retrier or a provider redelivery |
| H. R6E-4 dispute exposure as implemented (corrected 2026-11-02; the Owner's confirmation that a held notification is unresolved exposure and that Billing fails closed on it) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (`disputeExposure`, `src/disputes/dispute.types.ts`). Per payment; response `{paymentId, currency, state, openDisputes, disputeExposure, chargedBack, conflicts, lostWithoutChargeback, asOf}`. `state` is `unresolved` if any row below says so, else `exposed` if any does, else `clear`. **Open dispute:** `exposed`; counted in `openDisputes`; `disputeExposure` is the stated amount net of chargeback facts linked to it. **Verified loss (lost, with its chargeback fact):** `exposed`, permanently; counted in `chargedBack`. **Lost without its chargeback fact:** `unresolved`; counted in `lostWithoutChargeback`. **Won dispute:** contributes nothing; with nothing else the state returns to `clear`. **Held or not-yet-processed notification:** `unresolved`; a verified `payment.dispute.*` webhook event whose `matchedAttemptId` is an attempt of this payment and whose state is not `processed`, `ignored` or `conflict` (held, a later transient failure, or `retries_exhausted`). It has no response field: it is the only cause of `unresolved` with `conflicts` and `lostWithoutChargeback` both zero. **Terminal unresolved conflict:** `unresolved`; every `conflict` observation, counted in `conflicts`, permanently (no implemented path clears one; S0-C9 item 8). **Not visible:** a notification naming no attempt of this provider, one not yet matched to an attempt (received, or failed transiently on its first processing before any hold; no attempt links it to a payment until a retry matches it), and an unreadable one (`malformed_dispute`, kept as a webhook conflict with no attempt and no observation). Refund admission (FC-5) and L-4 (BIL-32 H) read this same state: `unresolved` is 503 for both, never zero |
| I. Correction (2026-11-02, the Owner's documentation GO; audit finding F-02) | Part G's "visible for manual reconciliation" restates S0-C9 item 3's **requirement, not implemented behaviour**, and #442's description overstated it. As implemented: a conflict with no dispute id is stored in `payment_dispute_observation` and counted in the exposure `conflicts` field; no Owner API returns it; no audit record is written for it. A conflict on a known dispute appears in that dispute's detail. This clause is **OPEN**: no contract changes here, and S0-C9 item 3 stays the requirement. The remainder of part G stands |
| J. S0-C13 Part A (ADOPTED CONTRACT, the Owner's Part A GO, 2026-11-05; S0 §1.5 S0-C13; **IMPLEMENTED (#479); PASS FOR DEVELOPMENT AND SIMULATION ONLY**, the Owner's decision, 2026-11-05, at `069da1f`, `reconciliation.service.ts`, `dispute-ingestion.service.ts`) | Part I's open requirement gets its contract: every conflict observation is the seller Company's Owner's PAY-12 kind `dispute_conflict` (PAY-12 K), and recording one writes the audit action `payment_dispute.conflict_recorded`, in the observation's transaction. Earlier observations stay readable and get no audit record (CB-6). No conflict can be cleared, and exposure stays `unresolved`; resolution is Part B, not adopted. **Correction to this route's detail (the Owner's Part A implementation GO; ADR-0050):** `observations` lists a row naming the dispute only when its payment is sold by the same Company, so a notification of another Company's payment is no longer shown to this dispute's Owner. A same-Company row of another payment stays listed, with no payment, attempt, reference or amount. Nothing else in the route changes. |

#### PAY-10 Dispute evidence

| Part | Contract |
|---|---|
| A. Frozen | Evidence is part of the dispute group (S0 §3.10) |
| B. Route and DTO | PROPOSED `POST /payment/admin/disputes/:id/evidence`; Owner; `{fileId}` through an FIL-01 grant |
| C. Errors, idempotency | OPEN; class K |
| D. Existing | none |
| E. Open, gates | **OD-11**, **OD-FILE**. Stage S6e. Confidence L |
| F. S6e-D (Owner R6E-3) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Payment `0019_payment_dispute.sql`, `src/disputes/`; Billing `0037_dispute_loss_effects.sql`, `src/refunds/dispute-loss.service.ts`; the Owner's R6E-1 to R6E-6, R6E-8, R6E-9 with amendments, 2026-10-29; Auth prerequisite #391). `POST /payment/admin/disputes/:id/evidence` `{grantId, fileId}` (Owner): File's granted metadata read with Payment's own token proves the grant names Payment, this file and exactly this dispute as its `dispute_evidence` case (File now returns the grant it read through: an additive FIL-02 field); append-only `payment_dispute_evidence`, one per (dispute, file), the same file again `200`; open disputes only (`409 dispute_not_open`); `422 dispute_evidence_invalid`; File unanswerable or not configured `503 dispute_evidence_unavailable`, nothing recorded |

#### PAY-11 Dispute decision

| Part | Contract |
|---|---|
| A. Frozen | The Owner decides contest or accept (S0 §1.1) |
| B. Route and DTO | PROPOSED `POST /payment/admin/disputes/:id/decision`; Owner; `{decision: 'contest' \| 'accept'}` |
| C. Errors, idempotency | PROPOSED `dispute_not_open` (409). Class K |
| D. Existing | none |
| E. Open, gates | Q11, **OD-11**. Stage S6e. Confidence M |
| F. Auth prerequisite (the Owner's R6E-3, 2026-10-29) | Q11 resolved for this decision: a dedicated factor-only `payment.dispute.decide` step-up, consumed by an AUTH-01 `dispute_decision` receipt that Payment consumes (AUTH-02) for the exact dispute, payment, decision and Company. The route itself is the S6e dispute slice, after this prerequisite is merged |
| G. S6e-D (Owner R6E-3) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Payment `0019_payment_dispute.sql`, `src/disputes/`; Billing `0037_dispute_loss_effects.sql`, `src/refunds/dispute-loss.service.ts`; the Owner's R6E-1 to R6E-6, R6E-8, R6E-9 with amendments, 2026-10-29; Auth prerequisite #391). `POST /payment/admin/disputes/:id/decision` `{decision: contest \| accept, receiptSecret}` + `Idempotency-Key` (Owner): the durable intent (its id is the receipt `consumeRef`), then Auth's AUTH-02 consumption of a `dispute_decision` receipt bound to the Company, dispute, payment and decision (a refund receipt, another decision's, dispute's or Company's is refused, never consumed), then `recorded` with Auth's approver (who must be the requesting Owner). Only Auth's definitive answers end an intent; anything else is `503 dispute_decision_unresolved` (the same request resumes it; AUTH-03 recovers a lost consumption). One live decision per dispute (`409 dispute_decision_exists`); open disputes only. The decision never changes the dispute: the provider decides `won` or `lost` |

#### PAY-12 Reconciliation items

| Part | Contract |
|---|---|
| A. Frozen | A failed allocation leaves the fact `pending` with a reconciliation item (FC-2) |
| B. Route and DTO | PROPOSED `GET /payment/admin/reconciliation-items`; Owner |
| C. Errors, idempotency | class R |
| D. Existing | none |
| E. Open, gates | none. Stage S6h. Confidence M |
| F. S6h-P (the Owner's R6H-1 to R6H-12, 2026-10-30) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Payment `0021_reconciliation.sql`, `src/reconciliation/`; mounted exactly where refunds are, never in production). Owner (own bearer, live `OWNER_COMPANY_AUTHORITY`) `GET /payment/admin/reconciliation-items?kind&after&limit` (keyset by id, 1 to 200), kinds `unmatched_fact`, `fact_conflict`, `late_success`, `allocation_blocked`, `over_return` (amount = the allocation excess), `refund_discrepancy`, `authorization_pending` (Q8, fail closed: a refund attempt or dispute decision with no definitive Auth answer after 15 minutes; never released), `chargeback` (with `partial`), `association`, `capture_refund_unavailable`. Signed balances (R6H-12, FC-5) `GET /payment/admin/balances` and `GET /payment/admin/payments/:id/balance`: per currency (never summed across currencies) `captured`, `refundedNet`, `chargebackNet`, `netRetained = captured − refundedNet − chargebackNet`, never clamped, from matched and associated verified facts only (never from derived balances); in-flight refunds and unresolved evidence apart. Billing's read (R6H-6): `GET /payment/reconciliation/items?kind` with its own token and `payment.reconciliation.read` (billing-service only, never implied, refused in production): only its own payments' evidence (`late_success`, `chargeback`, `over_return`, `association`, `refund_discrepancy`, `authorization_pending`, `allocation_blocked`, `fact_conflict`, `capture_refund_unavailable`); `invalid_reconciliation_request` (400). Items are evidence only: no reconciliation case and no automatic refund authority (S6h-B) |
| G. F-29 tenant-isolation correction (the Owner's GO, 2026-11-02; Accepted ADR-0050, an Owner's authority is bounded by its own Company) | **Corrects part F's `unmatched_fact` kind, which returned every unmatched fact to any active Owner with no Company filter.** An unmatched fact has no payment, so nothing in Payment establishes its Company: no Company is inferred from provider data, a transaction reference, a destination, a receipt, or the existence of one Company. `unmatched_fact` is no longer an item kind: Owners and producers alike get `400 invalid_reconciliation_request`, until an approved authority and scope basis exists. Every other kind stays scoped through its payment, unchanged. The facts stay recorded and immutable (FC-1), and count in no balance unless already associated. No human reads an unmatched fact through an API until then |
| H. S0-C11 (the Owner's adoption, 2026-11-03) | **ADOPTED CONTRACT.** The Owner's `fact_conflict` read already exists; its audit record is PAY-05 I; Billing's case is BIL-33 I, not yet implemented. S0-C11 item 8. `fact_conflict` (part F, also in Billing's read) is the required Owner-readable visibility of a capture contradiction; it stays until an approved contract resolves it. Part G and all scoping are unchanged, and no kind is added. The kind also holds refund-fact contradictions (`refundAttemptId`), which S0-C11 doesn't cover |
| I. S0-C12 (ADOPTED #467; IMPLEMENTED for Core V2 development and simulation only: `reconciliation.service.ts` kind `capture_mismatch`, Owner and producer reads; `detail` `{reason, attemptId, source}`) | S0-C12 items 5, 8, 9. **New kind `capture_mismatch`** (owner-approved name): one item per wrong-amount capture fact of a payment that is not final, and (O-1, Owner confirmation required) per capture fact with an unrecognized currency whatever the payment's state; fields: the fact id, payment id, attempt id, observed amount, currency as observed, reason `amount_mismatch` / `currency_mismatch` / `unrecognized_currency`, observed instant. Scoped through its payment's seller Company (Owner) or producer (service), exactly as the existing kinds (G, F-29 unchanged). Read-only: it settles, finalizes, reopens, refunds and grants nothing; no Billing case reads it |
| J. S0-C12 FN-1 (ADOPTED CONTRACT, the Owner's FN-1 GO, 2026-11-04; **IMPLEMENTED for development and simulation only**, `0026_multiple_captures_and_recovery.sql`; S0 §1.5 S0-C12 items 14 to 20) | **Item 14(f):** kind `multiple_captures`: one row per capture fact of an ambiguous attempt, keyed by the fact id; **Owner only**, own bearer verified live, seller-Company scope through the fact's payment; no producer read; unmatched facts never appear; read-only, derived at read, no backfill; existing keyset paging. No financial effect. **Item 15:** kind `capture_recovery_exhausted`, Owner only: a fact recovery stopped retrying, until a late success names it. |
| K. S0-C13 Part A (ADOPTED CONTRACT, the Owner's Part A GO, 2026-11-05; S0 §1.5 S0-C13; **IMPLEMENTED (#479); PASS FOR DEVELOPMENT AND SIMULATION ONLY**, the Owner's decision, 2026-11-05, at `069da1f`, `reconciliation.service.ts`) | **New kind `dispute_conflict`, Owner only:** one row per `payment_dispute_observation` with disposition `conflict`, keyed by the observation id; own bearer verified live, seller-Company scope through the payment; no producer read (the same `400`); existing keyset paging; derived at read, no backfill. `amount` and `currency` as the notification stated them, `at` the observation time, `factId` null. `detail`: `reason`, `notificationKind`, `attemptId`, `providerDisputeId`, `disputeId` (null unless that dispute belongs to this payment, so `payment_mismatch` withholds it), `chargeback` (`{reference, amount, currency}` or null), `providerOccurredAt`. No raw body, headers, signature, credential or webhook event id, and no resolution or status field. Read-only: an item never means exposure has cleared. Unbound notifications and Organization-sold payments stay outside it. |
| L. DO-73 (IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION; local implementation and verification accepted by the Owner, 2026-11-09; U-3, U-5) | **Billing now reads the producer kind `allocation_blocked`** (unchanged: id = the fact, `detail.reason`, the fact's amount and currency) for BIL-33 P; Billing keeps an item whose currency is unusable without figures rather than refusing the page. **New audit action** `refund_fact.allocation_blocked` (Payment, version 1): once per newly recorded `refund_fact_allocation_block` row, `contested` included, in the block's transaction, event id derived from the fact; identifiers, `reason` and the verified `amount` only (never the currency, a provider reference or the notification); no historical backfill. PAY-08 is unchanged: an associated unmatched refund fact still pending is not in `unallocatedFacts` (DO-74, uncharacterized); it can never be blocked for `currency_mismatch` or `no_authorization` (the association guard and the frozen authorization currency), so DO-73 needs no PAY-08 change |
| M. O-2 fact-owner visibility (IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION; accepted by the Owner, 2026-11-11; integration open until merge and post-merge verification; the Owner's O2-a; **not production-certified**) | New kind `refund_fact_contested` (Owner and producer), derived at read, no persistence: ONE item per verified refund fact of the scoped payment that at least one provider observation contradicts (`EXISTS` over `provider_transaction_fact_conflict`, never a join). Identity: the fact id (unique within the kind; the same id as the fact's `allocation_blocked` item, by design). Ownership ONLY the fact's own `paymentId` and own refund attempt; an unmatched or associated fact has none (F-29). It carries only the owner's own fact, amount, currency, attempt and the fact's `observedAt`: never an observation, an observer's payment, attempt or Company, a count, an observation time or the provider reference. **One-bit disclosure (accepted, O2-a):** the fact owner learns that its own fact is contested, possibly by another Company's observation. Per-kind keyset paging; monotonic (facts and observations are append-only). An older Payment answers the kind as unknown (400). The observer-side `fact_conflict` item is unchanged (O2-d: its foreign fact id stays a separate privacy review). |

#### PAY-13 Provider fact association

| Part | Contract |
|---|---|
| A. Frozen | An unmatched fact is associated later only by an append-only association row; the fact itself never changes (FC-2; ADR-0035 C2) |
| B. Route and DTO | PROPOSED `POST /payment/admin/provider-facts/:id/associations`; Owner; `{paymentId}` or `{refundAuthorizationId}` |
| C. Errors, idempotency | PROPOSED `fact_already_associated` (409). Class N; guard one association per fact |
| D. Existing | none |
| E. Open, gates | Q11. Stage S6h. Confidence M |
| F. S6h-P (the Owner's R6H-3, R6H-5, 2026-10-30; Auth prerequisite #400) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (Payment `0021_reconciliation.sql`, `src/reconciliation/`). Unmatched facts (FC-1): a signature-verified `payment.succeeded` / `refund.succeeded` notification that names no attempt, with a provider transaction reference, a safe-integer amount and a currency, and older than the grace window (5 minutes; a younger one is an ordinary race the retrier revisits) becomes an immutable `capture` / `refund` fact with no payment (identity unchanged; an unkeyable one stays only an unmatched notification). A movement matched only after its unmatched fact was kept never rewrites it: the match is a `provider_transaction_fact_conflict` (`fact_conflict` item) and counts only once associated. `POST /payment/admin/provider-facts/:id/associations` `{targetType: payment \| refund_authorization, targetId, receiptSecret}` + `Idempotency-Key` (Owner): the durable intent (its id is the receipt `consumeRef`), then Auth consumes the `provider_fact_associate` receipt (exact Company, fact, kind, amount, currency, destination; approver = the requesting Owner), then the append-only `provider_fact_association` row is recorded and audited (`provider_fact.associated`). The database re-checks the destination: a capture only to a simulation payment of the Company with the same amount and currency and an attempt with the fact's provider; a refund only to an authorization of that payment, same currency, the refund attempt's provider. One live (pending or associated) association per fact; decided once; never deleted; the fact never changes. An associated refund fact is allocated by the refund worker under FC-2 (any amount beyond the authorization is excess: an `over_return` item) and the original-payment refund sees it. Codes `provider_fact_matched`, `fact_already_associated`, `provider_fact_association_invalid`, `provider_fact_association_refused`, `provider_fact_association_conflict` (409), `provider_fact_association_unresolved` (503, repeat the same request), `not_found` (404, another Company's or unknown) |
| G. R6H-5 (2026-10-30) | **R6H-5 specific-capture refund: STOPPED (narrow contract gap).** The merged Auth `refund` receipt binding is `{companyId, refundCaseId, paymentId, amount, currency, reason, legalOverride}`: it names no capture fact, and Billing admits one live refund case per payment (`refund_case_payment_active_unique`), so no Owner receipt can bind the return of one specific capture. Needed (Owner decision): either an Auth receipt operation for a capture refund, or an optional `captureFactId` in the `refund` binding, plus per-capture Billing refund cases. Until then the original-payment refund stays fail-closed (`refund_capture_unverified` when the capture is ambiguous) and every capture without a refund path is listed as a `capture_refund_unavailable` item (`associated_capture`, `late_capture`, `other_attempt_capture`, `duplicate_capture`). **Owner decision (2026-10-30): RESOLVED by the narrowly scoped optional `captureFactId` in the `refund` binding** (AUTH-01 G, receipt contract §17f); Auth prerequisite #402 merged; Billing capture-specific cases (BIL-23 G) and Payment capture-specific refunds (PAY-07 H) **IMPLEMENTED for simulation** (Billing 0041, Payment 0022) |
| H. F-29 tenant-isolation correction (the Owner's D-A, 2026-11-02; Accepted ADR-0050) | **Corrects part F: association looked a fact up with no Company check and checked only the destination, so an Owner holding a fact id could attach unscoped money to its own payment and then refund it.** Until an approved authority and scope basis exists, an unmatched fact answers `404 not_found` to every Owner, exactly as an unknown id does, as does another Company's matched fact; the Owner's own matched fact keeps `409 provider_fact_matched`. The refusal comes before any idempotency key, intent or receipt: a valid `provider_fact_associate` receipt proves who approved, not whose money it is, so it establishes nothing and is not spent. A replay of an earlier request is refused the same way. A capture-specific refund of an `associated_capture` is refused (`refund_capture_unverified`; capture read `refundableOnItsOwn: false`). Rows recorded before this correction stay as immutable evidence and keep their item, balance and allocation effects (development and simulation only; Payment is not in production). The mechanism stays dormant behind an authority whose only application wiring refuses; the Auth receipt operation is unchanged and unusable here |

#### PAY-14 Simulation adapter and harness

| Part | Contract |
|---|---|
| A. Frozen | Core V2 is certified on simulation only; production refuses to boot with the test or simulation provider or harness; production refuses non-live events; no client-chosen outcomes (S0 §1.1, FC-10) |
| B. Route and DTO | **Resolved (Owner OD-06 F-S1 to F-S3, S4f, 2026-10-26).** A dedicated `simulation` provider beside `test` (neither permitted in production). Service token only, operation `payment.simulation.resolve` held alone by a dedicated harness caller: `POST /payment/simulation/payments/:paymentId/initiation` `{commandId, mode: accepted \| ambiguous \| rejected, failureCode?}`; `POST /payment/simulation/payments/:paymentId/attempts/:attemptId/outcomes` `{commandId, outcome: succeeded \| amount_mismatch \| failed \| expired \| no_record \| pending, failureCode?, delivery?: immediate \| held}`; `POST /payment/simulation/commands/:commandId/deliver`. No money, currency, payer, provider transaction or settlement field exists |
| C. Errors, idempotency | **Resolved (F-S6).** `invalid_simulation_command` (400), `not_found` (404: unknown, cross-payment, cross-provider or live reference), `simulation_command_conflict` (409), `simulation_nothing_to_deliver` (409), `provider_options_not_accepted` (422, payer attempt). Each `commandId` is a stable command identity (permanent primary key): an identical replay answers 200 `Idempotent-Replayed` with no effect; other content under it is refused; distinct commands may observe one attempt in sequence. A notification's event id `sim_<commandId>` is deduplicated by the existing `webhook_event (provider, providerEventId)` key. No new global money-command idempotency class |
| D. Existing | the `test` provider (`apps/payment-service/src/providers/test-provider.ts`), kept for its existing workflows only (F-S7) |
| E. Open, gates | none for the simulation scope. Real providers, refunds, chargebacks (S6) remain out of scope. Stage S4f. Confidence H |
| F. S4f (2026-10-26) | **IMPLEMENTED** (`apps/payment-service/src/providers/simulation-provider.ts`, `src/simulation/`, migration `0015_simulation_provider.sql`). The harness changes only the simulated provider's own append-only records (`simulation_provider_command`, bound by a composite key to an attempt OF the simulation provider and its payment); Payment learns every outcome through the existing authenticated paths (a notification signed with `PAYMENT_SIMULATION_WEBHOOK_SECRET` and verified by the webhook pipeline, or the provider status read), so a harness instruction is never itself a verified settlement fact (F-S4). Evidence classes: verified success, provider-confirmed failure, provider expiry (new `expired` provider result: a submitted attempt expires definitively; it confirms an inferred failure), no record (inferred failure), pending, delayed, duplicate and out-of-order delivery, late verified success, amount mismatch, contradictory observation (S4d conflict). Configuration (F-S5): `PAYMENT_SIMULATION_PROVIDER` and its secret (at least 32 characters, never a repository-published value) are refused in production; the harness module is not mounted there and its service refuses when not enabled; granting `payment.simulation.resolve` is refused unless the provider is enabled; `liveMode` stays false. F-S7: the simulation and test providers are mutually exclusive; with simulation enabled it is the server's default provider and payer `providerOptions` are refused |
| G. S6b (Owner R6B-6, 2026-10-28) | **Refunds IMPLEMENTED in the simulation provider** (`capabilities.refunds`; migration 0017 `simulation_refund_command`, `simulation_refund_dispatch`): it keys each refund on the idempotency key (the attempt id) and keeps its first definitive answer for a repeat. Under the same `payment.simulation.resolve` harness authority: `POST /payment/simulation/payments/:paymentId/refund-dispatch-plan` `{commandId, mode: accepted \| ambiguous \| rejected, failureCode?}`; `POST /payment/simulation/refunds/:refundAttemptId/outcomes` `{commandId, outcome: succeeded \| amount_mismatch \| failed \| no_record \| pending, failureCode?, delivery?: immediate \| held}` (only for a refund the provider received; amount, currency and refund reference derived from Payment's attempt); `POST /payment/simulation/refund-commands/:commandId/deliver` (delayed, duplicate, out-of-order delivery). Outcomes reach Payment only as a notification signed with the operator's secret and verified by the webhook pipeline (`refund.succeeded`, `refund.failed`, event id `simr_<commandId>`) or the status read. No money, payer or settlement field exists; no real refund provider |
| H. S0-C9 (the Owner's CB-1, CB-5, 2026-11-01) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (#442; `src/simulation/`). The simulation dispute command (today: the payment's succeeded attempt only) may also target the capture of a final `failed` / `cancelled` / `expired` payment by its attempt (`attemptId`, optional, a uuid; absent = the succeeded attempt, unchanged; another payment's attempt is `not_found`; any other target is `simulation_nothing_to_dispute`), so real-event tests can dispute a late capture; it can also deliver a dispute before the capture is reported (out of order). Simulation only; production refuses it as every harness route |

#### PAY-15 Money-command idempotency

| Part | Contract |
|---|---|
| A. Frozen | Class M retention of 90 days, backed by permanent uniqueness (S0 §3.7; [OD] D7) |
| B. Route and DTO | applies to PAY-01, PAY-03, PAY-07 |
| C. Errors, idempotency | IMPLEMENTED `idempotency_key_required`, `idempotency_key_reused` |
| D. Existing | `IDEMPOTENCY_TTL_HOURS` (default 24, maximum 720 hours), to be replaced |
| E. Open, gates | none. Stage S4g. Confidence H |
| F. S4g (2026-10-26) | **IMPLEMENTED** (`apps/payment-service/db/migrations/0014_class_m_idempotency_retention.sql`). Every Payment header-idempotency record is a money command (attempt start, PAY-03; payment cancel, which ends a collection) and therefore class M: the database stamps `createdAt` and `expiresAt = createdAt + 90 days` whatever an INSERT supplies, never lets a record be rewritten, and never lets one be deleted inside its window (nothing purges today; a later purge of expired records needs its own authorization). `IDEMPOTENCY_TTL_HOURS` is retired and refused at startup (S3e precedent). Permanent uniqueness behind the window: PAY-01 by `(producer, paymentRequestId)`; a collection by one open attempt, no attempt while uncertain (S4c) and one succeeded attempt per payment. Records written before S4g keep their stored window (no backfill). PAY-07 (refunds) inherits class M when built in S6. Unchanged and still PROPOSED / OPEN: the rest of the §2 taxonomy (Q10) and `idempotency_key_in_use` |

#### PAY-16 Settling capture read

| Part | Contract |
|---|---|
| A. Frozen | S0-C11 items 1, 2 and 7c (owner-approved 2026-11-03): an E-7 payment's capture is its settling capture, the single capture fact on its committed succeeded attempt, identified only from Payment's committed records |
| B. Route and DTO | PROPOSED `GET /payment/payments/:paymentId/settling-capture`. Service token only, operation `payment.read`, answered only for a payment whose producer is the caller. It takes no capture reference: the fact is derived, never named by the caller. `200 {paymentId, attemptId, factId, amount, currency, conflicted}` |
| C. Errors, idempotency | Class R (read-only; no idempotency key; no audit record of its own). An unknown, malformed or another producer's payment, or a missing or unauthorized caller, is one collapsed answer (`401` without a valid token, else `404 not_found`), so nothing discloses another payment's existence. For the caller's own payment: `404 settling_capture_not_found` when it is not `succeeded`, has no succeeded attempt, or holds no capture fact on it (legacy); `409 settling_capture_ambiguous` when it holds more than one. A contested fact is answered with `conflicted: true` |
| D. Derivation | `payment.succeededAttemptId` → the facts of that attempt and payment of kind `capture`; `conflicted` from `provider_transaction_fact_conflict`. Never from a request parameter, the payment amount, provider metadata or an arbitrary capture reference. For settlements after #452 the database already required exactly one equal, uncontested fact at settlement (`payment_settlement_capture_evidence`); earlier ones are answered as they are. **Payment amount (BIL-32 L, C-3):** the answer carries no payment amount; a consumer's equality of the capture with the payment's own amount rests on that S0-C11 settlement guard (`0024_capture_evidence.sql`, `gateway` settlements), not on the read |
| E. Open, gates | Development and simulation only, mounted where refunds are; production enablement is separate. Proposed ADR-0035 (financial boundaries) stays Proposed during this work: its acceptance is not required before or with it, and any acceptance is a later, separate Owner approval (G-1). Stage: separate implementation GO. **Acceptance:** a succeeded payment's single uncontested fact answered; contested answered with `conflicted: true`; two facts `409`; no fact (a legacy settlement) `404 settling_capture_not_found`; a payment not `succeeded` `404`; another producer's payment, an unknown or malformed id, a caller without `payment.read` and no token all collapsed with nothing disclosed; no route accepts a capture reference; a contradiction recorded during the read answered from one committed state. Confidence M |
| F. Implementation (the Owner's PAY-16 GO, 2026-11-03) | **IMPLEMENTED for Core V2 DEVELOPMENT AND SIMULATION ONLY** (`src/refunds/refunds.controller.ts` `SettlingCaptureController`, `RefundAttemptService.settlingCapture`; mounted exactly where refunds are). The route sits behind the service-token guard only; `payment.read` and the payment's producer are checked in the handler, so a caller without the operation, an unknown, malformed or another producer's payment all receive the same `404 not_found`. One SQL statement reads the payment, its succeeded attempt and that attempt's capture facts (one committed state). Codes `settling_capture_not_found` (404) and `settling_capture_ambiguous` (409). No migration and no audit record (class R). Billing does not use it yet: BIL-32 J needs its own GO, and E-7 stays refused under the interim rule until then. *(Billing now uses it: BIL-32 K.)* |

#### PAY-17 to PAY-20 Reliance records (R3-F2 M4b P0)

| Part | Contract |
|---|---|
| A. Basis | The Owner's GO of 2026-12-01 (D7 for development and simulation P0 and P1; D5 values are simulation defaults; D4 classifications are design assumptions; P2 and P3 are NO-GO). Evidence only: no decision of Payment reads a reliance. Option A unchanged; Option B disabled |
| B. Routes | PAY-17 (`payment.reliance.record`), PAY-18 (`payment.reliance.outcome`), PAY-19 (`payment.reliance.read`): service token, each its own operation, held only by `billing-service`, never implied, refused in production, granted by no policy yet. The payment's producer is checked before any replay, conflict or refusal; unknown and foreign are one `404 not_found`. PAY-20: the live Owner of the payment's seller Company, never a service; `state=unconfirmed` (required), `after`, `limit` |
| C. PAY-17 | Body exactly `{intentId, disputeId, effect, captureFactId (or null), attempts}`. Idempotent per (producer, `intentId`): the same content answers the stored statement (`200`, `Idempotent-Replayed`), never re-evaluated or renewed; other content is `409 reliance_conflict`. The dispute must be this payment's, lost, with its chargeback fact. Payment derives the scope: a late capture's own attempts, or the ordinary attempts and those of the settling capture; a capture-specific attempt the producer names on a settling-capture loss joins it (Billing's `unrouted_capture`, which Payment cannot derive) and is checked the same way. `attempts` must be exactly the scope's failed attempts. `409 reliance_scope_not_clean` with `relianceReason` (`dispute_not_lost`, `capture_mismatch`, `attempts_mismatch`, `attempt_live`, `refund_evidence`, `failure_evidence_unresolved`) stores nothing. Finality and certificate are stated with PAY-08's values and never required. `validUntil` = `evaluatedAt` + 120 s, or the earliest expiry of a certificate a `certified_final` statement rests on |
| D. PAY-18, PAY-19, PAY-20 | `recorded` → `used` or `abandoned`; the first outcome is final (the same again is `200`, another is `409 reliance_outcome_conflict`), and at most one `used` per dispute and effect. An expired statement's outcome is still accepted. Several reliances of one effect may coexist (a successor's record can arrive before its predecessor's outcome). PAY-19 states no invalidation: nothing re-evaluates a reliance, so its absence proves nothing. PAY-20 lists reliances with no outcome after 15 minutes; only an outcome removes one |
| E. Stored data and retention | The intent, dispute, effect, stated capture and attempt ids, the producer, and, because a replay answers the stored statement, each attempt's finality, basis and certificate id, version, expiry and status. Never an amount, currency, Company, fingerprint or certificate content. Append-only; kept for at least the monitoring horizon (D5d) plus the audit retention period. No deletion exists: a purge needs its own Owner decision and migration |
| F. Not built | *(P2a, part H: EVT-11, the evaluator and invalidation evidence now exist in Payment; Billing's consumption and reviews are P2b.)* No EVT-11, worker, re-evaluation, invalidation or review (P2). No acknowledgement requirement, activation switch or eligibility gate (P3). No contract-version endpoint: PAY-08 J advertises the version, every PAY-17 and PAY-18 answer and PAY-19 carry `contractVersion`, and a 404 never means "unsupported" |
| G. Billing shadow caller (R3-F2 M4b P1; the Owner's GO, 2026-12-01: P1-1 to P1-4; development and simulation only, pending the Owner's merge review when written; merged in #566 (`a40b8ef`)) | Billing `0061_r3f2_m4b_p1_reliance_shadow.sql`, `src/reliance-shadow/`. Off by default (`BILLING_RELIANCE_SHADOW`), refused in production; Payment's policy must grant `payment.reliance.record` and `payment.reliance.outcome` separately (P1 never calls PAY-19, so `payment.reliance.read` is not needed). **After** an effect has committed, a separate worker records one intent per (dispute, effect) and calls PAY-08 (its own read, for the capability only), PAY-17 and PAY-18 `used`. Neither effect writer changes; no reliance result has financial authority. Payment's answer describes a moment after the effect. **Evidence:** the database alone selects the attestation written by the effect's own transaction (write-off: equal `xmin`/`xact` and time; obligation: its single attestation and time); otherwise `unattributed` or `legacy_unrecorded`, never sent. **Start:** an effect whose transaction began before the first enabled pass is never recorded. **Sending:** only PAY-08 J's exact number `1` allows the first PAY-17. From then on the SAME intent id is repeated whatever a later capability read says. Denied, not found, temporary and unrecognized answers stay distinct, and a 404 never proves missing support. One attempt per intent per 15 minutes; every write is fenced on its claim and no request starts in a claim's last 2 minutes, so a worker whose claim was superseded, or whose intent was closed, writes nothing (a process paused between that check and a request can send one duplicate, with the same intent id); nothing is sent from 120 days after the effect (simulation defaults, not production policy); every record is kept. Logs only: no route, event or audit record |
| H. Invalidation evidence (R3-F2 M4b P2a; the Owner's GO of 2026-12-02: D4, D5 and D7 for P2, P2-C, P2-V, P2-W; design Revision 17, Codex r4 NO FINDINGS; development and simulation only, pending the Owner's merge review when written; merged in #567 (`6ff6e0e`)) | Payment `0044_r3f2_m4b_p2a_reliance_invalidation.sql`, `src/reliances/reliance-evaluator.ts`, `reliance-invalidation.ts`, `reliance-scope.ts`. Off by default (`PAYMENT_RELIANCE_EVALUATOR`), refused in production, mounted only with the reliance routes. **What it states:** for every reliance not `abandoned`, on schedule (every 15 minutes at most 20 per minute, a simulation default; no latency promised), at most once per (reliance, reason), never withdrawn, with `observedAt` on Payment's clock (never back-dated) and `statedAt` only as a time a source states: `certificate_revoked` (a database revocation row, effective at once whatever its `revokedAt`, or a code revocation whose `revokedAt` has passed), `registry_ineligible` (the reviewed code registry or the adapter no longer grants the stored finality: a WITHDRAWAL, never called a revocation; only the stored certificate is time- and revocation-neutral in that check), `certificate_expired` (a note), `certificate_inconsistent` (database mirror only), `scope_changed` (`cleared_not_failed`, `attempt_live`, `new_attempt` at `evaluatedAt` + 1 ms; a dead attempt whose transaction started earlier but committed after P0's read is not detected), `refund_evidence` (money movement NOT established) and `refund_payout_verified` (Payment's own unconflicted refund fact bound to a scope attempt, whatever the attempt's status: the only reason that states money moved). Certificate reasons apply only to a statement that was `certified_final`. **Monitoring:** `active` -> `awaiting_outcome` (no outcome by `recordedAt` + 120 days; not closed) -> `active` again on a later PAY-18 (its BEFORE trigger locks the watch row first) -> `closed` only for `abandoned`, or `used` 120 days after `outcomeAcceptedAt`; records survive. **Isolation:** the evaluator's own one-connection pool; the capability lock SHARED first (as PAY-08's read), then its own watch row; no payment, attempt, authorization, fact or allocation row lock; it never writes a reliance outcome or any financial state; claims are fenced on their try. **PAY-19 (additive, only where the evaluator runs):** `invalidations [{invalidationId, reason, detail, statedAt, observedAt}]` and `monitoring {state, closedReason, closedAt}`; their absence states nothing. **PAY-08 (additive, producer only, P2-C):** `relianceInvalidationVersion: 1` where the evaluator runs, a separate capability; `relianceContractVersion` stays 1. EVT-11 is the event. *(P2b: Billing consumes it, with the PAY-19 backstop: BIL-36.)* Nothing holds, releases, corrects or reassigns anything (P3 NO-GO) |

### 5.5 File

S0 §3.10 lists "evidence grants, granted reads and tickets; holds; the ticket reservation lease" and the roadmap fixes three invariants:
a grant never widens Organization scope, a held file cannot be deleted, and tickets are single-purpose and bounded (roadmap §4.2
S2-File). [ADR-0048](../adr/0048-file-service-architecture.md) contains no grant, hold or lease design. The authorization model of
these contracts is therefore **OPEN (OD-FILE)** and no route or DTO is proposed beyond FIL-06.

| Id | Contract | A. Frozen | B. Route and DTO | C. Errors, idempotency | D. Existing | E. Open, gates |
|---|---|---|---|---|---|---|
| FIL-01 | Evidence grant creation | a grant never widens Organization scope | OPEN | OPEN | none | OD-FILE; S2-File; L |
| FIL-02 | Granted read | as FIL-01 | OPEN | OPEN | `GET /file/files/:id`, `GET /file/files/:id/content` (IMPLEMENTED, ungranted) | OD-FILE; S2-File; L |
| FIL-03 | Ticket from a grant | tickets single-purpose and bounded | OPEN | OPEN | `POST /file/files/:id/tickets`, `GET /file/t/:token` (IMPLEMENTED) | OD-FILE; S2-File; L |
| FIL-04 | Hold placement | a held file cannot be deleted | OPEN (caller: Billing, Payment, Owner or Audit) | OPEN | none | OD-FILE; S2-File; L |
| FIL-05 | Hold release | append-only history (roadmap §2.1) | OPEN | OPEN | none | OD-FILE; S2-File; L |
| FIL-06 | Deletion refused while held | a held file cannot be deleted | IMPLEMENTED `DELETE /file/files/:id`; PROPOSED refusal | PROPOSED `file_held` (409) | `apps/file-service/src/deletion/` | S2-File; M |
| FIL-07 | Ticket reservation lease | tickets bounded | OPEN | OPEN | none | OD-FILE; S2-File; L |

### 5.6 Notification

| Id | Contract | A. Frozen | B. Route and DTO | C. Errors, idempotency | D. Existing | E. Open, gates |
|---|---|---|---|---|---|---|
| NOT-00 | No Core V2 contract | Notification receives no route in Core V2 (S0 §3.10) | none | — | unchanged | none; H |
| NOT-01 | Commercial IN_APP notifications | excluded from initial V2; additive later (inbox, Auth tenure, an [ADR-0046](../adr/0046-notification-service-architecture.md) amendment) (S0 §5) | none proposed | — | none | **C-3**, C-6; S7 conditional; L. **Owner scope decision (2026-11-01):** excluded from Core V2 and carried to the [V3 roadmap](../CORE-V3-ROADMAP.md) with its requirements (inbox, Auth tenure, the ADR-0046 amendment, source-event approvals); DG-3 unchanged |

### 5.7 Audit

#### AUD-01 Audit contract v2

| Part | Contract |
|---|---|
| A. Frozen | Additive optional fields `platformId`, `companyId`, `liveMode`, `requestedBy`, `approvedBy`, `verifiedBy {service, mechanism, ref}`, `via`; stored `producerIdentityVerified`, `replayed`; versions 1 and 2 accepted; a version-1 event for a version-2 action refused; history never rewritten; new columns nullable (ADR-0069 decision 2) |
| B. Route and DTO | event envelope in `libs/audit-contract`; field names FROZEN, encodings PROPOSED |
| C. Errors, idempotency | class E; existing event-id deduplication |
| D. Existing | contract version 1 (`libs/audit-contract/src/catalog.ts`, `contract.ts`) |
| E. Open, gates | S1b. Stage S2-Audit. Confidence H |

#### AUD-02 Verified-producer classification and non-live refusal

| Part | Contract |
|---|---|
| A. Frozen | An `audit.*` event is producer-verified only if broker user = `sourceService` = the catalog owner, under ADR-0057 §13; topic-write permission limited to each producer's own actions; a human appears as `approvedBy` only from the recording service's own verification; production refuses `liveMode = false` (ADR-0069 decisions 1, 3, 7) |
| B. Route and DTO | ingestion behaviour; no route |
| C. Errors, idempotency | refusals are recorded per ADR-0057 §13 (dead letter, `provenance_conflict`) |
| D. Existing | asserted `source` header only (ADR-0049) |
| E. Open, gates | S1, C-4 before enforcement. Stage S2-Audit. Confidence H |

#### AUD-03 Owner Company timeline

| Part | Contract |
|---|---|
| A. Frozen | Scope applied before any limit; cursors bound to actor, scope, filters and window; `correlationId` and resource filters never widen scope; only records with a trusted scope row; ownership never inferred; every read recorded, `503` when it cannot be (ADR-0069 decisions 4, 5) |
| B. Route and DTO | PROPOSED `GET /audit/owner/company/records`; Owner bearer verified live; query `{from, to, action?, correlationId?, cursor?, limit?}` → `{records, nextCursor}` |
| C. Errors, idempotency | IMPLEMENTED-style `503` on an unrecordable read; PROPOSED `invalid_cursor` (400). Class R |
| D. Existing | Organization-scoped Owner read (AUD-07) |
| E. Open, gates | **OD-14**. Stage S2-Audit. Confidence M |

#### AUD-04 Operator Platform view

| Part | Contract |
|---|---|
| A. Frozen | As AUD-03, for an operator over a Platform (ADR-0069 decision 5) |
| B. Route and DTO | PROPOSED `GET /audit/operator/platforms/:platformId/records`; operator with an active assignment to the Platform, verified live; DTO as AUD-03 |
| C. Errors, idempotency | as AUD-03; class R |
| D. Existing | none |
| E. Open, gates | **OD-14**. Stage S2-Audit. Confidence M |

#### AUD-05 Legal holds

| Part | Contract |
|---|---|
| A. Frozen | Legal holds are append-only events; the retention role skips held records; no normal role can delete (ADR-0069 decision 6) |
| B. Route and DTO | **OPEN** (caller and route) |
| C. Errors, idempotency | OPEN; class N on the hold event id (PROPOSED) |
| D. Existing | retention (`apps/audit-service/db/migrations/0003_retention.sql`); no holds |
| E. Open, gates | **OD-13**, Q11. Stage S2-Audit. Confidence L |

#### AUD-06 Service platform read (unchanged)

| Part | Contract |
|---|---|
| A. Frozen | Records without a trusted scope row stay readable only by service callers with `read_platform` (ADR-0069 decision 4) |
| B. Route and DTO | IMPLEMENTED `GET /audit/platform/records` (`read_platform`; each page recorded as `platform_query.executed`) |
| C. Errors, idempotency | unchanged; class R |
| D. Existing | `apps/audit-service/src/query/` |
| E. Open, gates | none. Confidence H |

#### AUD-07 Owner Organization read (scope rules)

| Part | Contract |
|---|---|
| A. Frozen | Human-facing reads select only records with a trusted scope row (ADR-0069 decision 4) |
| B. Route and DTO | IMPLEMENTED `GET /audit/owner/organizations/:organizationId/records`; shape unchanged |
| C. Errors, idempotency | unchanged; class R |
| D. Existing | `apps/audit-service/src/owner/owner-query.controller.ts` |
| E. Open, gates | none. Stage S2-Audit (scope rows). Confidence H |
| F. Owner disposition D-4 (2026-10-30) | Audit Organization-reference scope rows depend on the Organization reference, which is not authoritative before F7 ([ADR-0069](../adr/0069-verified-audit-producers-and-audit-contract-v2.md) decision 4; the kit reference contract). They are bound to Organization authority activation, not deferred to V3. Until then the Owner Organization read shows only broker-verified records (this entry). Not an S2 certification-gate criterion; not an S0 §5 human hierarchy-read deferral |

### 5.8 Release

S0 §3.10 lists three Owner reads (products, releases, policy history), verified live under ADR-0050 (roadmap §4.2 S2-Rel). They are
reads: no step-up is proposed, and no receipt or idempotency applies. Production enablement stays MOVE V3 (roadmap G-2).

| Id | A. Frozen | B. Route and DTO (PROPOSED) | C. Errors, idempotency | D. Existing | E. Open, gates |
|---|---|---|---|---|---|
| REL-01 | Owner read of products | `GET /release/admin/products` → `[{product, components[]}]`; Owner of the operating Company, own bearer | existing Owner verification refusals; class R | Owner writes only (`apps/release-service/src/admin/admin.controller.ts`) | S2-Rel; M |
| REL-02 | Owner read of releases | `GET /release/admin/products/:product/components/:component/releases` → releases with state and timestamps | as REL-01 | as REL-01 | S2-Rel; M |
| REL-03 | Owner read of policy history | `GET /release/admin/products/:product/components/:component/compatibility-policy/history` → append-only policy entries | as REL-01 | append-only `CompatibilityPolicy` ([ADR-0051](../adr/0051-release-management-and-client-compatibility.md)) | S2-Rel; M |

### 5.9 Events

Every family follows ADR-0057 §13: publisher `user_id` = its broker user; per-consumer provenance committed before the handler;
default-exchange deliveries only against a stored row; financial consumers never process an unverified event; no backfilled
verification; production financial and notification consumers refuse missing or false `liveMode` (FROZEN). Existing version-1
`invoice.created` and `payment.*` stay compatible: additive fields only (S0 §3.7, FROZEN).

| Id | Event | A. Frozen | B. Names and payload | D. Existing | E. Open, gates; stage; conf. |
|---|---|---|---|---|---|
| EVT-01 | `payment.created`, `payment.succeeded`, `payment.failed`, `payment.cancelled`, `payment.expired` | version 1 compatible; `liveMode` on every event; Billing processes only verified deliveries, replays with the trusted tuple stored from the verified original (S0-C6) | names IMPLEMENTED; PROPOSED additive `payerType`, `purpose`, `platformId`, `liveMode` | `apps/payment-service/src/events/` | S1, S4; H |
| EVT-02 | `refund.*` | `refund.case_completed` emitted once (FC-3) | **`refund.case_completed` v1 IMPLEMENTED for simulation (Owner R6C-8, 2026-10-29)**: produced by payment-service in its completion transaction (id derived from the authorization), payload `{refundCaseId, refundAuthorizationId, refundAttemptId, paymentId, paymentRequestId, producer, approvedAmount, currency, completedAt, liveMode=false, organizationId, purpose}`; consumed verified-only by billing-service. `refund.authorized`, `refund.succeeded`, `refund.failed` are NOT declared. Grants generated in the repository only (`infra/rabbitmq/provision.sh`); deployed provisioning is a separately authorized step (ADR-0057 S0-C5) and the event is only ever written where refunds are configured (never production) | `apps/payment-service/src/events/event-catalog.ts`, `apps/billing-service/src/events/event-catalog.ts` | S6c; M |
| EVT-03 | dispute and chargeback facts to Billing | Billing applies B10 from verified Payment events only (§13.5) | **IMPLEMENTED (S6e-D, R6E-6; simulation only)**: `payment.dispute.opened` and `payment.dispute.lost` v1, Payment-owned, written to the outbox in the recording transaction (ids derived from the dispute); `lost` carries the verified chargeback fact or `null` (never implying money moved); Billing binds `lost` only; a chargeback reported after the loss reaches Billing through `GET /payment/disputes/losses`; topic grants generated in the repository only (no provisioning) | Payment `src/events/`, Billing consumer | S6e; M **S0-C9 (CB-2, approved 2026-11-01; IMPLEMENTED for simulation: Billing consumer #439 first, Payment producer #442):** both events gain, additively in version 1 and always present in new events, `captureFactId` (uuid: the disputed capture fact) and `captureBasis` (`settling_capture` \| `late_capture`). Compatibility: a version-1 event without them is legacy and means `settling_capture` (the only attribution before S0-C9); a `captureBasis` without a `captureFactId`, a `captureFactId` without a `captureBasis`, or an unknown basis, is a `binding_mismatch` (refused, never applied); Billing's catalog lists required fields only, so the producer may add them first only after Billing reads them (Billing first). Billing records both fields on `payment_dispute_loss` and binds the loss to that movement: `settling_capture` keeps the S6e rules; `late_capture` affects only the L-4 purchase evidenced by the late success naming that fact (B10 / FC-4 / S6f), otherwise no purchase effect (BIL-33 H); a `late_capture` loss before Billing recorded that late success is held, never applied to a purchase. `GET /payment/disputes/losses` items carry the same two fields. **As implemented at Billing:** a late-capture loss of a recovery settlement payment goes to review (`recovery_payment_capture`), never to a purchase effect |
| EVT-04 | `invoice.created` | version 1 compatible; still flows after S1 (S0 §8) | IMPLEMENTED (the only event Billing publishes today) | `apps/billing-service/src/events/event-catalog.ts` | S1, S3; H |
| EVT-05 | `billing.subscription.*` | produced only by B3 and B4/B5 effects; idempotent by deterministic identity (ADR-0044 B12) | family FROZEN; names PROPOSED (`billing.subscription.period_started`, `billing.subscription.period_extended`, `billing.personal_subscription.purchase_recorded`, `billing.personal_subscription.purchase_reversed`) | none | S3; M |
| EVT-06 | `billing.recovery.*` | recovery produces only `billing.recovery.*` (ADR-0044 B12) | names PROPOSED (`billing.recovery.payment_recorded`, `billing.recovery.completed`, `billing.recovery.surplus_recorded`); **NOT activated by S6f (Owner R6F-7, 2026-10-29)**: recovery emits no `billing.*` event; its facts are audit-only (six actions) until EVT-06 is separately approved | none | S6f; M |
| EVT-07 | `audit.*` | version 1 and 2 (AUD-01); broker-verified producers (AUD-02); admission first, then Audit's temporary compatibility phase until its S0-C6 exit conditions, then verified only | catalog-governed (`libs/audit-contract/src/catalog.ts`); new actions such as `authorization_receipt.issued` PROPOSED | version 1 | S1, S2-Audit; H |
| EVT-08 | Auth domain events (`user.*`, `membership.*`) | §13 applies (S0 §3.7); Notification consumes them verified-only and never keeps a code-bearing body on refusal (S0-C6) | IMPLEMENTED names unchanged | `apps/auth-service/src/events/event-catalog.ts`, `domain-events.ts` | S1; H |
| EVT-09 | Owner-authorized re-emission of one named outbox row | deterministic event ids; Owner authorization; an audit record (ADR-0057 §13.7) | mechanism **decided for payment-service** (S0-C4): a restricted command inside the producer, no route; Owner only, bound to the exact event; `payment.succeeded`, `payment.failed`, `payment.cancelled`, `payment.expired` version 1; serialization pipeline version 1; durable intent and producer audit evidence (PROPOSED action `payment.event_reemitted`) before publication; **OPEN** for every other producer | none | **OD-15** (resolved for Payment), Q11; S1c (R1, R2); M |
| EVT-10 | `payment.late_success.recorded` | v1, Payment's outbox; one per recorded late success (deterministic id; one late success per capture fact, `0025`; none for an ambiguous attempt under S0-C12 item 14; since `0026` always stating a terminal status, FN-2), never with `payment.succeeded`; the payment is never reopened; event-loss recovery through PAY-12's Billing read (`kind=late_success`) | **IMPLEMENTED for simulation** (S6h-P, R6H-4): payload `{lateSuccessId, paymentId, paymentRequestId, producer, organizationId, purpose, attemptId, factId, amount, currency, paymentStatus, recordedAt, liveMode}`; **Billing consumer IMPLEMENTED (S6h-B)**: verified-only, recorded once per late success and per provider fact (`payment_late_success`), Payment's read as the fallback; classified by Billing's own routing: a recovery settlement is a `recovery_payment` (principal, then surplus), anything else a `late_success` reconciliation case; never a `payment.succeeded`, the request keeps its terminal state. **S0-C8 (approved 2026-11-01; IMPLEMENTED for simulation, #434, #435; no payload or version change):** an eligible `assisted_settlement` late success becomes an L-4-ready late assisted settlement and its `late_assisted_settlement` case (BIL-32 G, BIL-33 G). Its identity is `lateSuccessId` plus `factId`; each late success has at most one effect; classification waits for Billing's final payment request state **S0-C11 (adopted 2026-11-03; Payment side implemented for development and simulation):** schema and version unchanged; only an observation equal to its fact records a late success, so a contradiction emits nothing *(S0-C12, PROPOSED 2026-11-04: v1 unchanged; also emitted for a wrong-amount capture on a final payment, with the fact's exact amount and a `^[A-Z]{3}$` currency only; never for an unrecognized currency; Billing's D-1, D-B and allow-list work precedes the first such emission)* |
| EVT-11 | `payment.reliance.invalidated` | v1, Payment's outbox, written in the transaction that stores the invalidation and only when it is new (deterministic id per invalidation; no event before its evidence commits; never re-emitted except by EVT-09) | **IMPLEMENTED for simulation** (R3-F2 M4b P2a; PAY-17 to PAY-20 H): payload `{invalidationId, relianceId, intentId, producer, paymentId, disputeId, effect, reason, detail, statedAt, observedAt, liveMode}`; no amount, Company or certificate content; consumers filter on `producer`. Information only: it permits, refuses, holds or corrects nothing. **Event loss:** PAY-19's `invalidations` is the lossless backstop. **Consumer (P2b, BIL-36):** Billing binds it and stores it once with its non-financial review; without the reliance shadow it is acknowledged and ignored; a Billing older than P2b binds an explicit list of names and never receives it |

## 6. New error codes proposed by this register

All are PROPOSED except those marked FROZEN or IMPLEMENTED; each needs ADR-0054 catalog and localization entries.

| Service | Codes |
|---|---|
| Auth | FROZEN `receipt_issued_response_lost`, `receipt_already_consumed`, `authority_revoked`; PROPOSED `consume_ref_conflict` (status FROZEN), `receipt_invalid`, `receipt_expired`, `receipt_binding_invalid`, `idempotency_key_required`, `idempotency_key_reused` (both new in Auth) |
| Billing | FROZEN `refund_case_completed`; IMPLEMENTED for simulation (S0-C8 LS-7, #435) the `late_settlement_refused` reason `chargeback_recorded`; IMPLEMENTED for simulation (S0-C9 CB-3, #439) the `late_settlement_refused` reason `payment_dispute_open` and `late_settlement_dispute_unavailable` (503); PROPOSED `billing_platform_exists`, `product_target_immutable`, `fee_above_cap`, `fee_proposal_not_pending`, `invoice_routing_invalid`, `product_not_available`, `platform_not_configured`, `checkout_uncertain`, `member_not_eligible`, `assistance_restricted`, `assistance_request_not_pending`, `cash_collection_time_invalid`, `cash_collection_already_reported`, `settlement_channel_open`, `assistance_request_not_settleable`, `cash_return_not_open`, `cash_return_not_reported`, `correction_not_permitted`, `refund_dispute_open`, `refund_case_exists`, `recovery_obligation_closed`, `surplus_not_owed`, `surplus_refund_requires_entire_payment`, `surplus_not_evidenced`, `late_settlement_refused`, `write_off_not_permitted` |
| Payment | FROZEN `refund_case_completed`; PROPOSED `payer_purpose_mismatch`, `payment_uncertain`, `refund_amount_not_full`, `refund_authorization_invalid`, `refund_authorization_expired`, `dispute_not_open`, `fact_already_associated`; IMPLEMENTED (S6h-P) `invalid_reconciliation_request`, `provider_fact_matched`, `fact_already_associated`, `provider_fact_association_invalid`, `provider_fact_association_refused`, `provider_fact_association_conflict`, `provider_fact_association_unresolved` |
| File | PROPOSED `file_held` |
| Audit | PROPOSED `invalid_cursor` |
| Release | none |

## 7. Open decision register

Nothing in this section is decided. Documenting a proposal elsewhere in this register does not resolve any item here.

| Id | Decision required | Blocks |
|---|---|---|
| **OD-R6a** | R-6a concerns Auth's organization-administrator grant facts (S0 §3.10). Its original behavioural contract was not recovered. The observed `GET /auth/grants` behaviour (AUTH-08 D) is evidence, not authority to define the correction. The Owner restates the requirement before any specification (DOC-1) is written. **Still OPEN.** S4e (Owner A-7, 2026-10-26) relies on today's membership facts only while no scope can be inactive; R-6a and effective lifecycle enforcement must be implemented and certified no later than the V-4 activation | S2-Auth R-6a work package |
| **OD-FILE** | The authorization design of evidence grants, granted reads, grant tickets, holds and the ticket reservation lease: grantor, grantee, scope, lifetime, revocation, hold callers; whether it needs a new ADR or a decision recorded against ADR-0048 | S2-File; S5/S6 evidence (BIL-30, BIL-32, PAY-10) |
| Q1 | `legalOverride`: meaning, type and source **Resolved for refund cases (Owner R6A-5, S6a, 2026-10-28):** a boolean, default false, stored in the case and its audit evidence; it grants no permission and bypasses no constraint (the S2-Auth binding shape). | AUTH-01, PAY-07, BIL-23 |
| Q2 | `reason`: closed reason-code vocabulary or free text, and its values **Resolved for refund cases (Owner R6A-4, S6a, 2026-10-28):** the closed codes `duplicate_charge`, `service_not_provided`, `customer_request`, `late_settlement_unapplied`, `legal_requirement`; no free text. | AUTH-01 canonical form; audit content; BIL-23 |
| Q3 | Retention of Auth issue idempotency keys and receipt rows; purge | AUTH-01 |
| Q4 | Scope of ADR-0067's "only digests …, the issuer and the session"; pepper custody and rotation | AUTH-01, AUTH-02 storage |
| Q5 | Content and contract version of the receipt audit actions; ordering with S2-Audit | AUTH-01 to AUTH-03 audit |
| Q6 | Answer to a same-key replay of an expired `issued` receipt | AUTH-01 |
| Q7 | Disposition of a receipt refused for `authority_revoked` | AUTH-02 |
| Q8 | Clock-skew margin before an unconsumed receipt is definitively expired for payment-service **Decided by the Owner (R6B-9 as amended, 2026-10-28): no margin.** Payment never derives expiry from its own clock or from a relayed `expiresAt`, and never reads an AUTH-03 `404` as expiry; only Auth's `receipt_expired` (or `receipt_invalid` / `receipt_binding_invalid`) to the SAME receipt ends an authorization. **Contract gap reported (S6b):** Auth offers no secret-free proof that a receipt was definitively NOT consumed under a `consumeRef` (AUTH-03 answers only a consumption or an indistinguishable `404`). An intent whose secret was lost before Auth gave a definitive answer therefore stays `authorization_pending` (holding its payment) until the Owner re-presents the same receipt or reconciliation (S6h) resolves it. Closing the gap needs an Auth contract change (for example a lookup that proves an expired, unconsumed receipt for the binding), which is NOT authorized. **Owner R6H-9 (2026-10-30): Option B.** No AUTH-03b in S6h: an ambiguous authorization stays an unresolved reconciliation item; a missing receipt, an unavailable Auth or an AUTH-03 `404` never establishes non-consumption; the payment's exclusivity is never released on missing evidence and no other receipt is consumed to bypass it. Q8 remains a documented fail-closed limitation and a possible future Auth contract | AUTH-03, PAY-07 recovery |
| Q9 | Inbound `SERVICE_TOKENS` in Auth and payment-service's admission record | AUTH-02, AUTH-03, AUTH-06 |
| Q10 | Approval of the idempotency taxonomy of §2, including the retention of the new administrative class K | every class K entry |
| Q11 | Step-up purposes beyond `refund.authorize` and those frozen by S0: which Owner actions require a step-up, and the purpose names | AUTH-04 and every Owner command **Resolved for S5c (Owner H-1, H-6, 2026-10-28):** `billing.assistance.correct` (BIL-19) and `billing.assistance.dispute.resolve` (BIL-22), factor-only, distinct (AUTH-04 F). **Resolved for S6e (Owner R6E-3, 2026-10-29):** `payment.dispute.decide` (PAY-11), factor-only, Auth-local, through a `dispute_decision` receipt (AUTH-04 G) **Resolved for S6e-H (Owner H-2, 2026-10-29):** `billing.fraud_hold.place` / `billing.fraud_hold.release` (BIL-27), factor-only, Auth-local, through `fraud_hold_place` / `fraud_hold_release` receipts consumed by billing-service (AUTH-04 H) **Resolved for S6f (Owner R6F-5, 2026-10-29):** `billing.recovery_surplus.record_external` (BIL-30), factor-only, Auth-local, through a `recovery_surplus_external` receipt consumed by billing-service (AUTH-04 I) **Resolved for S6g (Owner R6G-1, 2026-10-30):** `billing.late_settlement.apply` (BIL-32), factor-only, Auth-local, through a `late_settlement_apply` receipt consumed by billing-service (AUTH-04 J) **Resolved for S6h (Owner R6H-3, R6H-8, 2026-10-30):** `payment.provider_fact.associate` (PAY-13) and `billing.recovery.write_off` (BIL-34), factor-only, Auth-local, through `provider_fact_associate` (payment-service) and `recovery_write_off` (billing-service) receipts (AUTH-04 K) |
| Q12 | Effect of Company lifecycle state (ADR-0060) on receipt issue and consumption | AUTH-01, AUTH-02 |
| OD-01 | Meaning of "eligible member" for direct purchase (FC-12, [OD] D2). **Resolved (Owner B6, S3f, 2026-10-26):** an active, authenticated ordinary member verified live through `/auth/me`; checkout implemented for simulation only under D1 to D6 (BIL-10 G); B-001 / B-007 remain production blockers | BIL-10 |
| OD-02 | Relation of `billing_platform` to the existing Platform currency configuration (`0009_platform_currency.sql`). **Resolved (Owner, S3d, 2026-10-26):** `billing_platform` is authoritative; `platform_currency` superseded for Core V2, kept untouched (BIL-01 F) | BIL-01 |
| OD-03 | Fee cap, delegation and proposal model: scope (Platform or Organization), units, limits. **Resolved (Owner A1 to A5, S3f, 2026-10-26):** BIL-04 to BIL-07 F | BIL-04 to BIL-07 |
| OD-04 | How an assistance request selects and freezes its approved school fee. **Resolved (Owner D-1, S5a, 2026-10-27):** the Organization's current approved fee from `billing_fee_for_use`, re-checked against the current cap (above it refused, never reduced), 0 when none; frozen with the price, proposal and cap version (BIL-13 F). Correction of the fee stays with BIL-19 | BIL-13, BIL-19 |
| OD-05 | Premium catalog products, plan durations and prices (the catalog gate, S0 §6). **Split (Owner D-CAT-1, S3g, 2026-10-26):** the catalog-management capability is implemented (BIL-02 F, BIL-03 F); the catalog VALUES (product codes, names, descriptions, durations, amounts, initial availability dates) stay **OPEN** and are approved before the first real catalog configuration | BIL-02, BIL-03 configuration |
| OD-06 | Simulation adapter: new beside the `test` provider or replacing it; harness caller and shape (the simulation-adapter gate, roadmap §7). **Resolved (Owner F-S1 to F-S7, S4f, 2026-10-26):** a dedicated `simulation` provider beside `test`; a dedicated harness caller holding `payment.simulation.resolve` alone; commands with stable identities; outcomes only through the provider pipeline (PAY-14 F) | PAY-14 |
| OD-07 | School actor set for assistance, settlement, cash return, dispute response, restrictions and recovery in an **active** Organization; V-5 covers inactive Organizations only. **Resolved for the S4e active-Organization payer scope only (Owner A-2, 2026-10-26):** an ordinary member with an active administrator membership in the Organization, verified live through `/auth/me` (PAY-03 F); every other actor set (assistance, cash return, dispute response, restrictions, recovery) stays OPEN for S5 / S6. **Resolved for S5a assistance (Owner D-5, 2026-10-27):** the same actor reads, declines and reports cash collection, never as the beneficiary of the same request (BIL-14 F, BIL-15 F); cash return, dispute response, restrictions, settlement and recovery stay OPEN. **Resolved for S5b settlement and cash return (Owner E-1, E-9, 2026-10-27):** the same actor starts the electronic settlement and reports the cash return, never as the beneficiary; dispute response, restrictions and recovery stay OPEN **Resolved for the dispute response (Owner H-5, S5c, 2026-10-28):** the same Organization actor answers a dispute (BIL-21 F), never the beneficiary. **Resolved for the restriction read (Owner S5D-6, S5d, 2026-10-28):** the same Organization actor (with the Platform's Owner and a named service operation) reads its Organization's restrictions (BIL-26 F). **Resolved for recovery (Owner R6F-1, S6f, 2026-10-29):** the same Organization actor reads its recovery obligations, settles them and confirms an external surplus repayment, never as the beneficiary of the assisted purchase; the Owner reads and records an external repayment but never settles or confirms (BIL-28 to BIL-31 F). | BIL-15 to BIL-17, BIL-21, BIL-26, BIL-28, BIL-29, BIL-31 |
| OD-08 | The actor who starts an Organization-payer attempt. **Resolved for Payment (Owner A-3, S4e, 2026-10-26):** the Organization actor of the paying Organization (PAY-03 F); which Billing workflow creates such a payment stays with BIL-16 / BIL-29 under a separate Owner grant decision (A-5) **Resolved for BIL-16 (Owner E-1, E-2, S5b, 2026-10-27):** Billing's assisted-settlement workflow, started by the Organization actor, creates it under the narrow `payment.create.assisted_settlement` (development and simulation only). **Resolved for BIL-29 (Owner R6F-1, R6F-2, S6f, 2026-10-29):** Billing's recovery settlement workflow, started by the Organization actor, creates it under the narrow `payment.create.recovery_settlement` (billing-service only; development and simulation only) | BIL-16, BIL-29, PAY-03 |
| OD-09 | Who may decline an assistance request. **Resolved (Owner D-4, S5a, 2026-10-27):** the beneficiary or the Organization actor, while pending; final (BIL-14 F) | BIL-14 |
| OD-10 | Fraud-hold mechanics: what is held, the review clock, compensation computation. **Resolved by the Owner's H-1 to H-7 and compensation option C-1 (2026-10-29); implemented for simulation (BIL-27 G)** | BIL-27 |
| OD-11 | Dispute and chargeback lifecycle, evidence formats and event payloads (real-provider formats are deferred, S0 §5). **Resolved for simulation by the Owner's R6E-1 to R6E-6 (2026-10-29; PAY-09 F, PAY-10 F, PAY-11 G, EVT-03)**; real-provider formats stay deferred. **Gap reported:** the frozen rules define no threshold for a PARTIAL chargeback of a direct purchase, so such a loss is held for review (no reversal) | PAY-09 to PAY-11, EVT-03 |
| OD-12 | Legal-remedy record shape (execution deferred, S0 §5) | BIL-35 |
| OD-13 | Audit legal-hold caller and route | AUD-05 |
| OD-14 | Audit human-read cursor format, window limits and page size | AUD-03, AUD-04 |
| OD-15 | Re-emission mechanism (route or command) and its caller. **Resolved for payment-service (S0-C4, 2026-10-23): a command, Owner only; OPEN for every other producer** | EVT-09 |
| OD-BRK | Broker isolation beyond S1d (deferred by S0-C5, 2026-10-23): per-consumer retry and dead-letter exchanges, removing consumers' `amq.default` and shared-DLX write grants, a dedicated restricted replay identity, their C-4 dead-letter implications. Until decided, queue injection through the default exchange or the DLX is a residual risk carried by consumer enforcement (S1e). **Partially decided by OD-BRK-0** (2026-10-23, ADR-0057 §8 "OD-BRK-0"; D1 to D3): Notification has no broker dead-letter exchange and no shared-fanout binding or permission; the effective configuration is verified, so a policy cannot restore a dead-letter route; a privileged broker rejection or expiry may discard a Notification message; Billing follows before its first deployment and Audit through a separate migration; the fanout stays until OD-BRK-5. **Still open:** the Audit migration (OD-BRK-4), the fanout retirement (OD-BRK-5), the `amq.default` residual and a dedicated replay identity. OD-BRK-2a (Notification's isolation and first-activation gate, #345) is merged; OD-BRK-2b-1 (scheduled verification and containment) is implemented, not installed; OD-BRK-2 completes with OD-BRK-2b-2. The S1e-5 certification is blocked until OD-BRK-2 | complete broker-level isolation (not S1d); the D1 isolation (OD-BRK-2) before S1e-5 resumes |

Every route name, DTO, error code and idempotency class marked PROPOSED in §4 to §6 also awaits Owner approval at implementation
review (S0 §3.10), even when it is not listed here.

### 7.1 V-5: inactive-Organization discharge policy (Owner decisions V5-1 to V5-9, 2026-10-28)

**Status: V-5 policy Owner-approved. S5e runtime implementation DEFERRED (V5-9).** Nothing below is implemented or certified; behaviour is
unchanged, because no Organization, Platform or Company scope can be inactive until V-4 (S0 §3.6.4). V-4 is **open**, OD-R6a is **open**,
the D6 lifecycle restriction (`inactive`) is **not active**, and T3 is **deferred to S6f**. The policy refines DN-1 (S0 §3.6); it amends
no ADR.

| Id | Decision |
|---|---|
| V5-1 | **Classification.** New assistance activity (a new request, BIL-13; new cash collection on a pending request, V5-5) requires an effectively `ACTIVE` Organization. Existing obligations stay dischargeable in `ACTIVE`, `SUSPENDED` and `ARCHIVED` by their authorized actors: electronic settlement of collected cash (BIL-16, including the Organization actor's attempt at Payment, PAY-03), Payment synchronization and verified success, Billing's sweep and late evidence (L-1), the cash-return report (BIL-17), the beneficiary's confirmation (BIL-18) and disputes (BIL-20), the Organization's dispute response (BIL-21), the Owner's corrections and permitted resolutions (BIL-19, BIL-22), and recovery and reconciliation (S6). S5b's settlement-deadline rule is unchanged. Discharge authority grants no general administration (DN-1.2) |
| V5-2 | **Organization actor (V-5).** An Organization actor with a valid live membership and Organization-administrator authority in that Organization (the D-5 / A-2 actor, verified live per request) may perform the closed discharge set of V5-1 for an inactive Organization, and nothing more. Every existing Billing and Payment authorization, purpose and scope restriction stays mandatory. **Activation requires OD-R6a certification and authoritative V-4 lifecycle integration** |
| V5-3 | **Beneficiary.** The beneficiary acts on and reads their own existing assistance obligations even after leaving the Organization, subject to their own live account authorization (today's relation needs no current membership). A suspended account never bypasses Auth suspension; the debt is preserved. Resolution of obligations that cannot be confirmed because the beneficiary is suspended or unavailable is left to a future, separately authorized mechanism; none is created here |
| V5-4 | **Owner.** Only the existing, explicitly authorized correction, dispute-resolution and (S6) reconciliation powers, in every lifecycle state. No impersonation of the beneficiary or the Organization actor; no new financial-discharge authority (J-2) |
| V5-5 | **Cash collection.** Collecting new cash on an existing pending request is refused when the Organization is effectively `SUSPENDED` or `ARCHIVED` (new money intake, not discharge), enforced through the authoritative effective lifecycle state once V-4 exists; existing financial evidence is preserved. Until then S5D-8 applies unchanged |
| V5-6 | **Decline.** The beneficiary or the authorized Organization actor may decline an eligible pending request whatever the Organization's lifecycle state, under every existing request-state and authorization guard (BIL-14 F) |
| V5-7 | **Reads.** Authorized Organization actors may read the existing financial records needed to manage and discharge obligations in an inactive Organization, through the existing narrow relationships (the assistance read, BIL-26); no Organization-wide financial access |
| V5-8 | **Inactivity provenance.** The future V-4 / ADR-0060 L3 reference contract must supply the effective lifecycle status, an authoritative `effectiveSince`, and enough provenance to tell whether the Organization became effectively inactive through its own lifecycle or an ancestor's. Billing never infers status or timestamps from membership data. Once V-4 is active, unknown effective lifecycle information fails closed (ADR-0060 §8) |
| V5-9 | **Timing (option A).** No lifecycle-aware S5e runtime before V-4: no temporary always-active adapter, no unbound lifecycle port and no speculative operation registry. Existing discharge behaviour stays as implemented in S5a to S5d |

**Dependency sequence (each separately authorized; this decision starts none of them):** (1) OD-R6a, Auth's Organization-administrator
authority correction; (2) PR #319 reconciliation within its approved S8 boundary; (3) the F6 / F7 authority prerequisites; (4) ADR-0060
lifecycle authority and the V-4 / L2 / L3 contracts (V5-8); (5) the shared authoritative effective-lifecycle reference; (6) Billing and
Payment lifecycle-aware S5e integration (D6 for BIL-13, V5-5, the `inactive` kind of BIL-26, Payment's A-6 extension point); (7) the S0
§8 inactive-Organization discharge certification.

### 7.2 Financial Decision Register (FDR) v0 (structure approved by the Owner, 2026-11-11; NO financial decision approved; FDR-08 v1 approved as a closure-evidence framework only, 2026-11-12, §7.2.5; FDR-01 v1 and FDR-09 v1 approved as definitions only, 2026-11-12, §7.2.7 and §7.2.8; FDR-10 v1 and FDR-11 v1 approved as definitions only, 2026-11-12, §7.2.9 and §7.2.10)

**Status of this section.** The Owner approved, on 2026-11-11, this register's structure (v0), the identifiers FDR-01 to FDR-11 with their
provisional titles and coverage, and the legacy-reference crosswalk below **as a provenance record only**. **No financial policy, definition,
resolution kind, closure authority or implementation is approved by this section.** An entry is approved only by a later, dated Owner approval
recorded in the entry itself (field *Approval*). Appearing here approves nothing. The approvals recorded so far are FDR-08 v1 (§7.2.5,
2026-11-12): a reconciliation closure-evidence **framework**, which approves no resolution kind, financial reconciliation, liability or authority;
and FDR-01 v1 and FDR-09 v1 (§7.2.7, §7.2.8, 2026-11-12): **definitions only**, which approve no liability bearer, amount, recovery route,
correction, settlement behavior, fee-accounting model, schema, journal or uniqueness key; and FDR-10 v1 and FDR-11 v1 (§7.2.9, §7.2.10,
2026-11-12): **definitions only**, which approve no adapter, provider activation, association, reversal, conversion, rate, settlement or
financial effect.

**Why it exists.** The original definitions of the legacy identifiers FD-1 to FD-8 were not recovered (provenance gate, 2026-11-11): the
repository introduces them only as bare collective references (FD-1 to FD-5 in S0-C15A, `93ae45d`; FD-1 to FD-8 in S0-C15B, `c24c0f4`), and the
individual glosses later written into the R3 entries (`837f7b0`, `f13a0bb`) restate unverified session labels. FD-1 to FD-8 therefore stay
**unresolved legacy identifiers**; they are not redefined, renumbered or reinterpreted here. Future financial decisions use **FDR-NN** (S0 §1.5,
FDR entry). An FDR entry never retroactively approves, defines or satisfies an FD identifier.

**Distinct items kept outside the FDR.** F-29 (association authority for unmatched facts): **LOCKED** (PAY-12 G). R3-F2 (S0 §1.5 R3 point 13):
**OPEN**. P-2 (dispute-conflict resolution): a separate decision. Financial D9 ("partial refund beside a loss") and financial D15 ("final
liability for the overlap shortfall"), both S0-C14 item 15 (`43bd372`), keep their identifiers; "financial D15" is unrelated to the notification
decision D15 of stage 16.1 (`a8b580b`, 2026-09-24). FDR entries may *address* these items; they never replace them.

**Analytical vocabulary (Owner-accepted 2026-11-11, vocabulary only; no status changes).** Four meanings are kept apart in every FDR entry:
(1) a refund operation completed (`refund_case` `completed`, FC-3); (2) a reconciliation case resolved (a `reconciliation_case_resolution` row;
the Owner read's `status: resolved`); (3) the underlying financial evidence reconciled (no status represents it today); (4) final financial
liability assigned (nothing represents it today).

#### 7.2.1 Entry schema

| Field | Content |
|---|---|
| ID | `FDR-NN`, zero-padded, never reused or renumbered |
| Version | `v0` = proposed draft; a new version for each approved change, earlier versions kept |
| Title | Provisional title |
| Status | `PROPOSED — NOT APPROVED` → `under review` → `approved vN` / `rejected` / `superseded by FDR-NN`; only a dated Owner approval sets `approved` |
| Provenance | Sources (file, section, commit) for the items it covers |
| Legacy relation | Legacy gates it **may** help satisfy (§7.2.3); never "FD-n = FDR-NN" |
| Proposed definition | Placeholder until a definition is proposed and approved |
| Owner and authority | Decision owner; business, legal or contractual authority required |
| Current behavior | The enforced behavior today, with sources |
| Alternatives | Options only, once proposed; none binding |
| Consequences | Financial and accounting consequences per alternative |
| Evidence prerequisites | Including provider evidence and real-money data |
| Dependencies | Other FDR entries and distinct items (F-29, P-2, D9, D15, O-1, DO-37) |
| Certification | Required after approval, before any implementation counts |
| Approval | Date, version and reference; **empty until an actual Owner approval** |

#### 7.2.2 Entries (all `v0`, all `PROPOSED — NOT APPROVED`; FDR-08 also has a v1 framework approval, §7.2.5; FDR-01, FDR-09, FDR-10 and FDR-11 also have v1 definition approvals, §7.2.7 to §7.2.10)

Common to every entry below: *Proposed definition*, *Alternatives*, *Consequences* and *Certification*: **not yet proposed** (placeholders);
*Approval*: **none**. *Owner*: the Owner. No entry implies a financial policy. The FDR-08 `v0` row is kept unchanged as its earlier version;
FDR-08 `v1` (framework only) is recorded in §7.2.5. The FDR-01 and FDR-09 `v0` rows are likewise kept unchanged as their earlier versions;
FDR-01 `v1` and FDR-09 `v1` (definitions only) are recorded in §7.2.7 and §7.2.8. The FDR-10 and FDR-11 `v0` rows are likewise kept
unchanged; FDR-10 `v1` and FDR-11 `v1` (definitions only) are recorded in §7.2.9 and §7.2.10. These five `v1` rows are the only row-level
exceptions to these common statements.

| ID | Version | Status | Provisional title | Coverage | Provenance | Authority required | Current behavior (unchanged) | Evidence prerequisites | Dependencies |
|---|---|---|---|---|---|---|---|---|---|
| FDR-01 | v0 | PROPOSED — NOT APPROVED | Final financial liability for a shortfall | Who bears money not retained when one captured movement both returns by refund and leaves by a lost chargeback, or otherwise leaves retention | Financial D15 (S0-C14 item 15); S0-C15A item 10; DO-73 U-7 | Business and contractual | No liability is assigned anywhere (S0-C14 item 15; S0-C15A item 3) | Commercial and contractual terms; fee data (FDR-09) | FDR-09, FDR-10 |
| FDR-01 | v1 | **approved v1 — DEFINITION ONLY** (Owner, 2026-11-12; §7.2.7) | Financial liability: definition framework | The six analytical stages FDR-01 L1 to L6 and their separation (§7.2.7) | As v0; S0 §1.5 FDR-01 v1 and FDR-09 v1 pointer | Owner (definition); business and contractual authority for any later bearer decision | **Unchanged**: no liability is assigned anywhere; FC-6 write-offs and S6f recovery obligations unchanged and not reclassified | §7.2.7 | As v0; financial D15 stays a distinct unresolved decision; F-26 (§7.2.7) |
| FDR-02 | v0 | PROPOSED — NOT APPROVED | Assisted-purchase outcome in overlap or exposure | The recovery obligation and T3 when the movement is in overlap or exposure | S0-C14 items 4, 7, 10, 11 | Business | Obligation stands; new collection channel refused during an overlap (S0-C14 item 7) | The FDR-01 rule; the obligation's recorded facts | FDR-01 |
| FDR-03 | v0 | PROPOSED — NOT APPROVED | Direct-purchase outcome in overlap or exposure | The direct write-off when the movement is in overlap or exposure | S0-C14 items 5, 6; FC-6 | Business | Write-off waits while a refund may exist; a loss only from recorded facts | The FDR-01 rule | FDR-01 |
| FDR-04 | v0 | PROPOSED — NOT APPROVED | Collection-freeze exit | The condition that ends S0-C14 item 7's freeze | S0-C14 items 7, 17; S0-C15A item 10 ("the collection-freeze exit") | Business | No exit exists; item 17 is an explicit real-money blocker | An FDR-08 closure rule | FDR-02, FDR-08 |
| FDR-05 | v0 | PROPOSED — NOT APPROVED | Terminal partial refund beside a loss | Financial D9; DO-53 | S0-C14 item 15; S0-C15A item 5 | Business, plus provider evidence | Exposure resolves only as `refund_completed` once an overlap case exists | Real-provider partial-refund semantics (FDR-10) | FDR-01, FDR-10 |
| FDR-06 | v0 | PROPOSED — NOT APPROVED | Correction of a write-off overlapped by a refund | Whether and how an append-only adjustment (FC-6) applies when a completed refund follows a recorded write-off | S0-C14 items 3, 8; FC-6 | Business and accounting | The write-off stands; the overlap case opens; nothing is rewritten | The FDR-01 and FDR-03 rules | FDR-01, FDR-03 |
| FDR-07 | v0 | PROPOSED — NOT APPROVED | Acknowledgement restriction scope | Which acknowledgement reasons are refused on which movements while financial evidence is unresolved | S0-C14 item 9; S0-C15A item 6; S0-C15B; DO-73; DO-74; O-2 | Owner (governance) | As enforced by `billing_acknowledgement_refused_by_*` today | The FDR-08 closure rules | FDR-08 |
| FDR-08 | v0 | PROPOSED — NOT APPROVED | Reconciliation closure evidence | Per restricted case type (§7.2.4): the closed list of resolution kinds and the recorded evidence each requires | S0-C14 item 8; S0-C10 item 7; S0-C15B item 5; DO-73 item 4; DO-74 item 4; R3 point 6 | Owner, plus design | Seven types have no resolution kind; two resolve only by their evidence (§7.2.4) | Per kind; provider-statement kinds need DO-37 (FDR-10) | FDR-01 (liability-closing kinds), FDR-10, P-2, F-29 |
| FDR-08 | v1 | **approved v1 — FRAMEWORK ONLY** (Owner, 2026-11-12; §7.2.5) | Reconciliation closure evidence: framework | The A–D closure semantics, the per-kind evidence documentation requirements, safety invariants S1–S9 and the nine-type dependency framework (§7.2.5) | As v0; S0 §1.5 FDR-08 v1 pointer | Owner | **Unchanged**: no resolution kind, guard, worker or acknowledgement changes; every existing kind is an operational resolution (level B) only | §7.2.5 certification prerequisites | As v0; open findings DO-75 to DO-77 (§7.2.6) |
| FDR-09 | v0 | PROPOSED — NOT APPROVED | Fee accounting | DO-35 (absorbed provider and chargeback fees recorded nowhere); DO-36 (the Organization's kept fee not recorded) | Diagram workshop register DO-35, DO-36 | Business and accounting | No fee record exists | A fee data model | Feeds FDR-01 |
| FDR-09 | v1 | **approved v1 — DEFINITION ONLY** (Owner, 2026-11-12; §7.2.8) | Fee accounting: definition framework | Fee categories, principles 1 to 6, options A to C as alternatives, option D as the current interim limitation only (§7.2.8) | As v0; S0 §1.5 FDR-01 v1 and FDR-09 v1 pointer | Owner (definition); business, accounting and provider evidence for any later model | **Unchanged**: no fee record exists; principal-only movement accounting | §7.2.8 | As v0; FDR-10, FDR-11, F-26 |
| FDR-10 | v0 | PROPOSED — NOT APPROVED | Provider evidence basis | Which provider evidence may support a financial decision: statements (DO-37), reference scope (O-1), partial-refund semantics | DO-37; O-1; real-provider gates B2 to B8 | Owner, plus real-provider evidence | Only simulation and test providers exist; no statement input | Real-provider documentation and data | Real-provider gates |
| FDR-10 | v1 | **approved v1 — DEFINITION ONLY** (Owner, 2026-11-12; §7.2.9) | Provider evidence: definition framework | Evidence concepts FDR-10 E1 to E5 and safety rules FDR-10 V1 to V7 (§7.2.9) | As v0; S0 §1.5 FDR-10 v1 and FDR-11 v1 pointer | Owner (definition); real-provider contracts and certification for any later use | **Unchanged**: simulation and test providers only (`liveMode = false`); no real-provider activation | §7.2.9 | As v0; F-26, DO-37, DO-76, R3 O-1, B1 to B8; F-29 LOCKED |
| FDR-11 | v0 | PROPOSED — NOT APPROVED | Exchange-rate policy | Exchange-rate treatment named in DO-73 U-7; currency-mismatched refund facts | DO-73 U-7 (S0 §1.5 DO-73 point 10) | Business and accounting | No rate is ever applied or assumed (S0-C12 item 8); mismatched facts are blocked (DO-73) | Provider and accounting evidence | FDR-01, FDR-10 |
| FDR-11 | v1 | **approved v1 — DEFINITION ONLY** (Owner, 2026-11-12; §7.2.10) | Currency evidence: definition framework | Currency-evidence topics and safety principles FDR-11 C1 to C6 (§7.2.10) | As v0; S0 §1.5 FDR-10 v1 and FDR-11 v1 pointer | Owner (definition); business, provider and accounting authority for any later rate or conversion | **Unchanged**: no conversion, no rate; one currency per Platform (current behavior); mismatched refund facts blocked | §7.2.10 | As v0; FDR-09, FDR-10, DO-73, B6 |

#### 7.2.3 Legacy FD reference crosswalk (provenance record; every gate UNSATISFIED)

**The crosswalk maps potential decision coverage, not historical equivalence.** It does not state what any FD identifier originally meant. **No
legacy gate is satisfied by this register.** A gate is satisfied only by a separate, dated Owner adoption record naming the approved FDR versions
that together meet it and the certification evidence that proves the resulting behavior. Locations are at `5950443`.

| # | Location | Source wording (abridged) | Behavior it currently blocks | Possibly relevant FDR (coverage only) | Original intent | Future approvals required | Gate |
|---|---|---|---|---|---|---|---|
| 1 | Freeze S0 §1.5 S0-C15A item 10 | "D9, D15, FD-1 to FD-5 and the collection-freeze exit stay unresolved" | Exposure exit beyond `refund_completed`; liability | FDR-01, 02, 03, 04, 05 | Unknown | Several | UNSATISFIED |
| 2 | Freeze S0-C15B item 5 | "until P-2 … and the FD resolution decisions (FD-1 to FD-8) define the evidence that may close them" | Closure of `refund_fact_contested`, `dispute_conflict_observed` | FDR-08, FDR-10 (and P-2) | Unknown | P-2 and FDR-08, at least | UNSATISFIED |
| 3 | Freeze S0-C15B item 11 (limits) | "Financial D9, D15, FD-1 to FD-8, P-2 and the collection-freeze exit stay unresolved" | None of its own (limits statement) | FDR-01, 04, 05 | Unknown | — | UNSATISFIED |
| 4 | Freeze DO-73 item 4 | "until FD-1 to FD-8 define the evidence that may close it" | Closure of `refund_fact_unallocated` | FDR-08, FDR-11, FDR-01 | Unknown | Several | UNSATISFIED |
| 5 | Freeze DO-73 item 10 (U-7) | "Who bears the money, exchange-rate policy, purchase or entitlement treatment, and closure stay with D9, D15, FD-1 to FD-8 and P-2" | Liability, exchange rates, entitlement treatment, closure | FDR-01, 11, 02, 03, 08 | Unknown | Several | UNSATISFIED |
| 6 | Freeze DO-74 item 4 | "until the FD decisions define the evidence that may close it" | Closure of `refund_observation_conflict` | FDR-08 (and F-29 for associated facts) | Unknown | Several | UNSATISFIED |
| 7 | Freeze R3 point 6 | "non-resolvable until FD-1, FD-2/FD-3 and FD-8 (and the F-29 association authority for a completed refund)" | An R3-held waiting case's closure beyond `refund_completed` | FDR-01, 02, 03, 08 (and F-29) | Gloss written 2026-11-10 from unverified labels | Several | UNSATISFIED |
| 8 | Freeze R3 point 12a (R3-F1) | "R3-F1 stays OPEN for reconciliation (F-29, FD-6, FD-8)" | Reconciling R3 evidence | FDR-06, FDR-08 (and F-29) | Gloss from unverified labels | Several | UNSATISFIED |
| 9 | Freeze R3 point 13 (R3-F2) | "Deciding it needs F-29 … and FD-6 and FD-8 (write-off during an overlap; closed resolution kinds)" | The R3-F2 decision | FDR-06, 08, 01, 10 (and F-29) | Gloss from unverified labels | Several | UNSATISFIED |
| 10 | Freeze O-2 point 4 | "Open, unchanged: … R3-F2, FD-1 to FD-8 …" | None of its own | — | Unknown | — | UNSATISFIED |
| 11 | This register, BIL-33 P (DO-73) | "interim fail-closed (never acknowledged or resolved until FD-1 to FD-8)" | As #4 | FDR-08 | Unknown | Several | UNSATISFIED |
| 12 | This register, BIL-33 R (R3) | "the hold has no exit until FD-1, FD-2/FD-3, FD-8 (and F-29)" | As #7 | FDR-01, 02, 03, 08 (and F-29) | Gloss from unverified labels | Several | UNSATISFIED |
| 13 | Billing migration `0053` comment, line 12 (applied; immutable) | "until FD-1 to FD-8 define the evidence that may close it" | As #4 (comment beside the database guards) | FDR-08 | Unknown | Several | UNSATISFIED |
| 14 | Billing migrations `0053` line 23 and `0054` line 20 (applied) | "… or resolves … FD-1 to FD-8, P-2 or the collection freeze" (non-scope statements) | None | — | Unknown | — | UNSATISFIED |
| 15 | Billing migration `0055` line 22 (applied) | "… or resolves FD-1 to FD-8, D9, D15" (non-scope statement) | None | — | Unknown | — | UNSATISFIED |

#### 7.2.4 Restricted reconciliation case types (current behavior, unchanged)

Resolution kinds that exist (Billing `0045`, `reconciliation_case_resolution_kind`): `refund_completed`, `late_settlement_applied`, `surplus_refunded`,
`surplus_repaid`, `recovery_counted`, `loss_recognized`, `effect_applied`, `authorization_resolved`, `acknowledged`, `chargeback_returned`. Which kind
a type may receive is decided by the resolution guard (Billing `0053`, unchanged since). `acknowledged` is permitted only for the review-only
types `refund_discrepancy`, `partial_chargeback` and `second_reversal_cause` (R6H-2), subject to the existing overlap, exposure, contest and
unallocated refusals.

| Case type | Opened by | Permitted resolution today | Acknowledgement | Possible future dependencies (FDR) |
|---|---|---|---|---|
| `chargeback_refund_overlap` | S0-C14 item 8 | **None** (no resolution kind) | Never | FDR-01, 02, 03, 06, 08 |
| `capture_contradiction` | S0-C11 item 8 | **None** (visibility only) | Never | FDR-08, FDR-10 |
| `chargeback_loss_review` | S0-C10 item 7 | **None** (no resolution kind) | Never | FDR-01, FDR-08 |
| `refund_fact_contested` | S0-C15B (DO-57); O-2 (fact owner) | **None** (interim fail-closed, B-D3) | Never | FDR-08, FDR-10, P-2 |
| `dispute_conflict_observed` | S0-C15B (DO-56) | **None** (interim fail-closed, B-D3) | Never | P-2, FDR-08, FDR-10 |
| `refund_fact_unallocated` | DO-73 | **None** (interim fail-closed) | Never | FDR-08, FDR-11, FDR-01 |
| `refund_observation_conflict` | DO-74 | **None** (interim fail-closed) | Never | FDR-08 (and F-29) |
| `chargeback_effect_waiting` | S0-C14 item 12; R3 point 6 | `effect_applied` only when the loss's effect exists (the effect itself is refused while an R3 marker exists); otherwise `refund_completed` | Never | FDR-08 (R3-F2), F-29 |
| `chargeback_refund_exposure` | S0-C15A item 4; R3 marker | `refund_completed` only, once the movement's overlap case exists | Never | FDR-05, FDR-08, F-29 |

**R3-F2 caution (recorded, unchanged).** A `refund_completed` resolution records meaning (2), a case resolved after a refund operation
completed (meaning 1). It is **not** evidence that the financial evidence is reconciled (meaning 3) or that liability is assigned (meaning 4).
In particular, beside an R3 marker it can close `chargeback_effect_waiting` and `chargeback_refund_exposure` while the failed attempt's unmatched
fact stays unassociated and the provider may have returned the money twice (S0 §1.5 R3 point 13). The R3-F1 field
`unreconciledFailedAttemptEvidence` stays `true` on those cases.

#### 7.2.5 FDR-08 v1: reconciliation closure-evidence framework (approved as a FRAMEWORK ONLY, 2026-11-12)

**Approval.** FDR-08 `v1`, approved by the Owner on 2026-11-12 ("OWNER GO: FDR-08 v1 FRAMEWORK ADOPTION", on `main` at `ab058e9`), **as a
reconciliation closure-evidence framework only**. It approves: the A–D closure semantics; the per-resolution-kind evidence documentation
requirements; safety invariants S1–S9 as clarified below; the nine restricted case-type dependency framework; and the classification of every
existing resolution kind as an operational resolution (level B) only. The `v0` row in §7.2.2 is kept as the earlier version.

**Explicitly NOT approved (excluded authorities).** No new case type, resolution kind or acknowledgement reason; no new acknowledgement,
resolution or closure authority; no financial reconciliation (level C) or liability (level D) decision; no F-29 association authority (F-29 stays
**LOCKED**); no R3-F2 closure (R3-F2 stays **OPEN**); no release of any legacy FD gate (every gate in §7.2.3 stays **UNSATISFIED**); no change to
P-2, financial D9 or financial D15, or to any other FDR entry (all stay `v0`, PROPOSED — NOT APPROVED). It changes no code, migration, guard,
worker, acknowledgement rule or behavior.

**Definition.** FDR-08 states the conditions under which a reconciliation case may receive a resolution and what that resolution may assert.
For each case type it records the permitted resolution kinds, the evidence each requires, the evidence owner, the authorized writer, the scope,
the residual evidence that remains and where it is recorded, and the level (below) each kind establishes. FDR-08 itself creates no kind, writer
or authority, and it does **not** imply that every case can ultimately be closed: a case type may never receive a resolution kind.

**In scope:** the A–D semantics; the documentation requirements; S1–S9; the nine-type matrix; the open findings of §7.2.6. **Out of scope:** new
kinds or authorities; any guard, worker or acknowledgement change; liability (FDR-01); provider evidence (FDR-10); exchange rates (FDR-11); P-2;
F-29; R3-F2; acknowledgement scope (FDR-07); any reopening or supersession mechanism; real money and production.

**A–D closure semantics.** These refine the four meanings of §7.2 and are kept apart in every record:

| Level | Meaning | What represents it today |
|---|---|---|
| A | A refund operation completed | `refund_case.status = completed` (Payment's FC-3 completion, relayed to Billing) |
| B | A reconciliation case operationally resolved | One `reconciliation_case_resolution` row (the Owner read's `status: resolved`) |
| C | The financial evidence reconciled within a stated scope | **Nothing** |
| D | Final financial liability assigned | **Nothing** (FDR-01) |

A higher level never follows from a lower one: A does not establish B, B does not establish C, and C does not establish D. An operational
closure (B) never implies financial reconciliation (C) or assigned liability (D) without separately verified evidence. **`acknowledged`** means
that the Owner recorded a review acknowledgement of a review-only case (`refund_discrepancy`, `partial_chargeback`, `second_reversal_cause`,
with one of the existing reasons); it is level B and is **not** financial reconciliation.

**Per-kind evidence documentation (mandatory for every FUTURE resolution kind, before it may be proposed for approval):** (1) the case type;
(2) the resolution assertion, in one sentence; (3) the exact evidence required (rows, tables and conditions the database guard checks); (4) the
evidence owner (Payment or Billing); (5) the authorized writer (the reconciliation worker or a named human authority); (6) the Company and
payment scope; (7) the residual evidence left unresolved and where it is recorded; (8) whether the resolution establishes B, C or D;
(9) whether a later contradiction remains possible, and where it would be recorded.

**Safety invariants S1–S9.**

- **S1** The database resolution guard (`billing_reconciliation_resolution_guard`, last replaced in Billing `0053`) enforces which resolution
  writes are allowed; application code may only narrow it. The guard checks that a write is supported by recorded evidence; it does not by
  itself prove reconciliation. A future assertion of level C or D may need additional, separately approved controls.
- **S2** A resolution asserts level B only, unless its record separately proves C or D with verified evidence.
- **S3** No resolution creates, moves or assigns money.
- **S4** A human action alone never closes a restricted case type (§7.2.4).
- **S5** Every residual left by a closure has a named place where it is recorded. Recording is not visibility: S5 asserts no immediate or
  guaranteed Owner visibility without verified delivery and reconciliation evidence (see §7.2.6).
- **S6** An interim fail-closed type stays fail-closed until every prerequisite in its matrix row is approved and certified; this states no
  permanent business rule.
- **S7** Resolutions stay append-only and at most one per case, unless a later approved version decides otherwise (DO-75).
- **S8** No kind relies on provider statements before FDR-10 and DO-37 are approved.
- **S9** A flag derived from evidence (such as R3-F1's `unreconciledFailedAttemptEvidence`) is never cleared by a resolution.

**Existing resolution kinds: all level B (operational resolution) only.** `refund_completed`, `late_settlement_applied`, `surplus_refunded`,
`surplus_repaid`, `recovery_counted`, `loss_recognized`, `effect_applied`, `authorization_resolved`, `acknowledged` and `chargeback_returned`.
None establishes C or D. Their guard conditions and writers are unchanged.

**Restricted case-type matrix (current behavior, verified against the guard and the Billing worker at `ab058e9`; prerequisites are
dependencies, not approvals).**

*Seven types with no resolution kind.* None appears in any branch of the guard (every kind is refused), none is in the worker's resolution
pass, and none is review-only (an acknowledgement is refused, 409 `reconciliation_case_not_acknowledgeable`).

| Case type | Evidence key | Current resolution | Prerequisites before any closure could be proposed |
|---|---|---|---|
| `chargeback_refund_overlap` | dispute | None | FDR-01, FDR-06, FDR-02/03, DO-75 |
| `capture_contradiction` | fact and payment | None (visibility only) | FDR-10; FDR-01 where an L-4 purchase rests on the capture |
| `chargeback_loss_review` | dispute | None | FDR-01, FDR-10 |
| `refund_fact_contested` | refund fact | None (interim fail-closed) | P-2, FDR-10 (Payment owns the fact, O-2); DO-75 |
| `dispute_conflict_observed` | Payment item | None (interim fail-closed) | P-2, FDR-10 |
| `refund_fact_unallocated` (`currency_mismatch`) | refund fact | None (interim fail-closed) | FDR-11, FDR-01 |
| `refund_fact_unallocated` (`no_authorization`) | refund fact | None (interim fail-closed) | DO-76, FDR-10, FDR-01; **not** F-29 (DO-76) |
| `refund_observation_conflict` | refund attempt | None (interim fail-closed) | F-29 (LOCKED), DO-75 |

*Two types closable only by their evidence (operational, level B; not permanently fail-closed; written by the worker).*

| Case type | Current resolution (unchanged) | Residual after a `refund_completed` closure | Level C or D would need |
|---|---|---|---|
| `chargeback_effect_waiting` | `effect_applied` once `billing_loss_effect_applied(dispute)` holds (the worker prefers it); otherwise `refund_completed` with a completed refund on the loss's captured movement (`billing_refund_case_on_loss_movement`) and the effect **never applied** | The overlap condition (`billing_loss_overlap`) then holds, but the guard does not require an overlap case: a `chargeback_refund_overlap` case is **expected on a later discovery pass**, subject to its opening conditions (DO-75 V1); it is not guaranteed to be open at resolution | R3-F2, F-29, FDR-01 |
| `chargeback_refund_exposure` | `refund_completed` only: a completed refund on the loss's captured movement **and** an already-open `chargeback_refund_overlap` case with the same dispute key (the guard requires it); never acknowledged | The overlap case is **already open** at resolution (guard-checked) and has no resolution kind | FDR-05, R3-F2, F-29, FDR-01 |

Beside an R3 marker both paths stay available; the read keeps `unreconciledFailedAttemptEvidence: true` after resolution (S9; R3-F2 caution
above). A refund completing after `effect_applied` likewise makes the overlap condition hold; its overlap case is expected on a later pass.

**Existing versus proposed behavior.** Existing: unchanged in every respect (kinds, guard, worker, acknowledgement, case types, interim
fail-closed restrictions). Proposed by FDR-08 v1: documentation obligations, classifications and invariants for **future** kinds only. Nothing
is implemented.

**Certification prerequisites (before any future kind under FDR-08 counts; separately authorized):** a repository check that the guard's
permitted (kind, case type) pairs equal the FDR-08 matrix; negative controls that each of the seven types refuses every kind, including
`acknowledged`; that `chargeback_refund_exposure` refuses `refund_completed` without the completed refund or the overlap case, and
`chargeback_effect_waiting` refuses `effect_applied` without an applied effect and `refund_completed` after one; that the overlap case is
discovered after a waiting-case `refund_completed` closure where its opening conditions hold; that the R3-F1 flag survives resolution; and
each kind's level (B, C or D) recorded in this register.

#### 7.2.6 Open findings from FDR-08 v1 (all OPEN; no solution approved)

Identifiers were checked against the repository and the retained evidence on 2026-11-12: DO-75, DO-76 and DO-77 were unused (the adopted
inventory ends at DO-74).

- **DO-75 Post-closure contradictory evidence and visibility (OPEN).** Contradictory evidence can be recorded after a case is resolved (a
  provider observation contradicting a refund that closed a case, a second chargeback, a refund completing after `effect_applied`, a further
  observation on the same attempt). A resolution is final (one append-only row per case), and a case is unique per (type, evidence key)
  (`reconciliation_case_once`): discovery skips any key that already has a case, open or resolved, so the same type and key never reopen. Later
  evidence is recorded at Payment and, where it has its own type or key, may open its own case. Whether a new case, an explicit link to the
  resolved case or an append-only supersession record is needed is a **future design dependency**, required before any kind asserts level C or
  D. Three visibility gaps are recorded:
  - **DO-75 V1 Non-Company sellers.** `openForPayment` opens **no case of any type** when the payment request's seller is not a Company; the
    evidence stays in Billing's and Payment's own records with no Owner case. Its intended authority model is DO-77.
  - **DO-75 V2 Repeated observation on one attempt.** A further contradicting observation on an attempt that already has a
    `refund_observation_conflict` case opens nothing; `reconciliation_observation_evidence` holds only the first observation, and later ones are
    recorded only at Payment.
  - **DO-75 V3 Repeated contest of one refund fact.** Billing keeps one `refund_fact_contested` case per fact and payment, with the contest
    evidence of its opening only; later contest details are recorded only at Payment.
- **DO-76 Provider refund evidence on a known but unauthorized refund attempt (OPEN).** `refund_fact_unallocated` with `no_authorization`
  is a matched refund fact of a known payment and a known refund attempt for which no `refund_authorization` row exists. Payment records a
  matched refund fact only from an existing attempt, and a matched refund fact names its attempt exactly when it names its payment (Payment
  `0021`); an unmatched fact is never blocked (allocation refuses it before any block is written), and an associated one takes its attempt from
  an existing authorization. The authorization row is created only when Auth's consumption is committed (or by the `0018` backfill), so the
  attempt was never authorized there; the cause is not recorded. This is an **authorization-integrity anomaly, separate from F-29**
  unmatched-fact association; F-29 governs `refund_observation_conflict`, not this block. `currency_mismatch` stays with FDR-11.
- **DO-77 Non-Company seller case visibility: intended authority model (OPEN).** Who, if anyone, should see and act on reconciliation
  evidence for a seller that is not a Company. The gap itself is DO-75 V1 (cross-reference; not duplicated here).

**DO-76 characterization (dated note, 2026-11-16; the Owner's Evidence Integrity and Reliability GO; CHARACTERIZATION ONLY: DO-76 stays OPEN,
nothing in Payment or Billing changed; F-29 not involved and LOCKED).** Payment `test/do76-unauthorized-refund-fact.e2e-spec.ts`, through the
real application on PostgreSQL 16 and the simulation provider:
- *Invariant I-76.* A `refund_authorization` row exists for a refund attempt exactly when the attempt holds Auth's consumption (`receiptId`):
  `commitAuthorized` writes both in the authorizing transition's one transaction, the `0018` backfill gave every earlier consumption its row,
  and `refund_attempt_authorization_shape` ties `receiptId` to every state from `authorized` on. The worker dispatches only `authorized`
  attempts (then `dispatching`). So Payment never sends a refund without an authorization, and every `no_authorization` block is verified
  provider evidence of a refund Payment did not send, naming (by its id, the idempotency key) an attempt not authorized at `blockedAt`.
- *Paths, all reproduced.* The attempt was `authorization_expired`, `authorization_refused`, or still `authorization_pending` when the
  evidence arrived. Each gives one matched fact, one append-only block, one `audit.refund_fact.allocation_blocked` intent, no allocation, and an
  unchanged attempt; a redelivery is the same fact.
- *The cause is derivable, so no new record is written.* From immutable rows only: the attempt's authorization row compared with the block's
  `blockedAt`, otherwise the attempt's state (`authorization_expired`, `authorization_refused`, `authorization_pending`); a row created after
  `blockedAt` means `authorized_after_evidence`.
- *Consequences recorded under approved behaviour (not changed).* (1) A pending attempt authorized LATER (AUTH-03 recovery) keeps the early
  fact blocked for good, gets its authorization row with nothing allocated, and IS dispatched by the next worker pass, so a stray refund and
  the real one may both exist for one payment; a redelivery of the stray evidence then makes the in-flight attempt `discrepancy`. (2) The
  stray fact bars every later refund attempt for that payment (`refund_attempt_no_refund_fact`).
- *Limitation.* The authorization row is coupled to `authorized` by the application's single transaction; the database does not require it (a
  superuser fixture can write the consumption without the row). A database guard would need its own GO.
- *Negative controls.* The database refuses `authorization_pending` → `dispatching` (`refund_attempt_transition`) and an `authorized` state
  without the consumption (`refund_attempt_authorization_shape`); with the authorization-row insert removed from `commitAuthorized`, I-76 and
  the late-authorization case fail.

**DO-76 S2 authorization-row integrity (dated note, 2026-11-16; the Owner's D-76-3 in the DO-76 Safety Implementation GO; DEVELOPMENT AND
SIMULATION ONLY; DO-76 stays OPEN).** Payment migration `0031` closes the *Limitation* above at the database boundary: at COMMIT (a deferred
constraint trigger, so `commitAuthorized`'s order is unchanged), every refund attempt whose `receiptId` was set must have the
`refund_authorization` row of that attempt and that receipt, or the transaction is refused (`23514`, `refund_attempt_authorization_row`). The
migration refuses history that already violates I-76 and backfills nothing. No route, event, amount, allocation or liability changes. Limits:
a superuser can still bypass triggers (the runtime role cannot); stray provider evidence is not affected (DO-76 S1, separate). Evidence: Payment
`test/do76-authorization-row-integrity.e2e-spec.ts` and the updated S2 case of `test/do76-unauthorized-refund-fact.e2e-spec.ts`; with the trigger
removed, all four S2 cases fail.

**DO-76 S1 dispatch hold and safety escalation (dated note, 2026-11-16; the Owner's D-76-1, D-76-2 and D-76-4 in the DO-76 Safety Implementation
GO; DEVELOPMENT AND SIMULATION ONLY; DO-76 stays OPEN).** Payment migration `0032` and the refund worker. Consequence (1) of the characterization
above is closed for Core-originated refunds:
- *Rule (D-76-1).* `authorized` -> `dispatching` (the one step after which the provider can learn the attempt id) is not taken while
  `refund_capture_has_evidence(captureFactId)` holds (the frozen `0022` per-capture rule that already refuses a NEW attempt): the attempt is
  not sent and stays `authorized`. No new status, no terminal state, no amount, allocation, liability or refund-policy change.
- *Boundary.* The transition takes the payment's refund-dispatch advisory lock exclusively, then the payment row (`RefundWorker.startDispatch`;
  the `0032` guard takes both again on its own). A refund fact writer holds the advisory lock shared (`RefundEvidenceService`), an association
  the payment row (`0021`); nothing else waits on the advisory lock, so a payment row lock held by allocation or disputes never delays a refund
  fact (FC-1, unchanged). Evidence committed first is always seen; evidence written later waits for `dispatching` to be durable and then keeps the S6b
  semantics. The database refuses the transition independently (`23514`, `refund_attempt_dispatch_hold`).
- *Hold (D-76-2).* One append-only `refund_safety_escalation` row of kind `dispatch_held` per attempt, with its audit intent
  `refund_safety.escalated` in the same transaction. The worker never picks a held attempt again, and the database refuses its dispatch even
  if the evidence later stops counting. Nothing releases, retries, abandons, allocates or resolves it.
- *Escalation (D-76-4).* Every refund fact newly blocked as `no_authorization` gets one `refund_fact_without_authorization` row and audit
  intent in the block's transaction: a request for review, never a finding that a provider or a secret was compromised.
- *Visibility.* PAY-12 `refund_safety_escalation` (Owner only, Company-scoped through the payment; the producer's route refuses the kind).
- *Limits.* Evidence the provider has not reported yet is not visible to any rule; once `dispatching` is durable a second provider refund is
  prevented only by the provider's idempotency on the same key. A held attempt keeps its refund case in progress and bars new attempts on the
  payment (`refund_attempt_one_effective`) until an approved release contract exists. A superuser can bypass triggers.
- *Evidence.* Payment `test/do76-dispatch-hold.e2e-spec.ts` (H1 to H9), the C3 case of `test/do76-unauthorized-refund-fact.e2e-spec.ts`, and the
  do73 real-broker certification (the new action delivered to the live audit-service). Mutation controls: without the hold and the guard, nine
  cases fail (the attempt is dispatched); without the hold alone, the guard still prevents the dispatch (the escalation cases fail); without
  the guard's lock, or without the evidence writer's lock, the corresponding race case fails.

**RLSC-1 failed-attempt refund evidence (dated note, 2026-11-17; the Owner's RLSC-1 GO, Phase A; DEVELOPMENT AND SIMULATION ONLY).** RLSC-1
(refund late-success collision) is recorded OUTSIDE DO-1 to DO-77; the DO inventory is not renumbered. It was observed, unnamed, in S0 §1.5
(DO-74 item 10, DO-76 S1 item 5). Payment migration `0033`.
- *The defect.* A verified refund success for a `failed` attempt moves it to `discrepancy` (S6b). `discrepancy` is effective for
  `refund_attempt_one_effective` (per payment, ordinary attempts) and `refund_attempt_one_effective_capture` (per capture), so while another
  attempt of the same payment and capture is effective the move failed (`23505`). The webhook answered `500` until `retries_exhausted`,
  although the fact was durable; no `refund_discrepancy` ever appeared.
- *The correction.* Both indexes are unchanged. Under the payment row lock (the lock every refund attempt insert takes first), the `failed`
  attempt's OWN refund fact, while such a competing attempt exists, is kept as one append-only `refund_safety_escalation` row of kind
  `failed_attempt_refund_evidence` per fact, with one `refund_safety.escalated` audit intent (category `commercial`, unchanged) in the same
  transaction. The attempt stays `failed`. A savepoint around `failed` -> `discrepancy` is a backstop: only a `23505` from one of the two named
  indexes takes the same path; any other error propagates.
- *Database (0033).* Additive: the kind, `competingAttemptId` (validated: another attempt of the same payment and capture, effective at the
  recording boundary) and `competingAttemptStatus` (derived), a shape check, one row per fact. Payment, Company, capture and both statuses are
  derived from the attempts; the 0032 branches are unchanged.
- *Acknowledgement.* The webhook answers `200` (`processed`, outcome `failed_attempt_refund_evidence:<id>`) only after the fact, the row and the
  audit intent have committed: evidence held for review, never a resolution of the financial conflict. A failure of that transaction answers
  `500` and stays retryable.
- *Visibility (OD-RLSC-2, additive only).* PAY-12 / R6H-6 item kind `refund_failed_attempt_evidence` for Billing (its own payments) and the Owner
  (its Company; the row's Company must equal the payment's seller), with the refund case, both attempts and their statuses. Never
  `refund_discrepancy`. The Owner's `refund_safety_escalation` item lists the row too. Billing's allocation, completion, resolution and
  liability rules are unchanged.
- *Unchanged, NOT approved (OD-RLSC-1 open).* S6c / R6C-4 allocation is fact-based: the failed attempt's late fact is allocated to that attempt's
  authorization and can complete the refund case (`refund.case_completed`) while the competing refund is in flight; when that refund also
  succeeds it is an `over_return` and the payment's `netRetained` is negative. Since RLSC-1 the allocation runs in the webhook request, as for
  every refund fact, instead of the next worker pass. This is an UNRESOLVED financial-safety risk, pinned by a regression test. OD-RLSC-3
  (the timing-dependent `discrepancy` path, kept) and OD-RLSC-4 (no release or resolution) stay open; nothing releases, resolves, reverses or
  compensates anything.
- *Limits.* Evidence whose provider reference is already another attempt's fact is a recorded conflict, not this attempt's own refund: it is
  no exception and still fails as before. A superuser can bypass triggers.
- *Evidence.* Payment `test/rlsc1-failed-attempt-refund-evidence.e2e-spec.ts` (L1 to L15), H4 of `test/do76-dispatch-hold.e2e-spec.ts`, and the RLSC-1
  cases of `db/tests/invariants.sql`. Mutation controls: without the pre-check, the savepoint backstop alone passes every case; without
  either, ten cases fail; without the `ROLLBACK TO SAVEPOINT`, the same ten fail; without the guard's competing-attempt check, the guard
  case fails; answering `200` on a failure fails five cases.

**OD-RLSC-1 open policy record (dated note, 2026-11-18; the Owner's "NEXT BATCH" GO, Phase 4; DEVELOPMENT AND SIMULATION ONLY; NOTHING
APPROVED).** OD-RLSC-1, OD-RLSC-3, OD-RLSC-4 and DO-76 stay **OPEN**; F-29 stays **LOCKED**; R3-F2 stays **OPEN**. No refund hold, timing
threshold, allocation rule, case-completion rule or financial resolution is approved by this note.

- *The reproduced risk.* A captured 9000 payment; attempt A of a refund case is sent and the provider reports it `failed`; attempt B of the
  same case is authorized and sent; the provider then reports A's refund as succeeded. A's fact is allocated to A's authorization (intended
  9000), the case completes (`refund.case_completed`) while B is in flight; when B also succeeds it is allocated as excess (intended 0) and the
  payment shows an `over_return` of 9000 (`refundedNet` 18000, `netRetained` −9000). Two provider refunds left for one 9000 capture: a
  potential double refund. Reproduced before RLSC-1 (`a5818b6`) and after it (`c4990f7`); pinned by L15 of
  `test/rlsc1-failed-attempt-refund-evidence.e2e-spec.ts`.
- *Why allocation timing does not resolve it.* Before RLSC-1 the same fact was allocated by the refund worker's pending-facts sweep (its
  next pass); since RLSC-1 the unchanged allocation call runs in the webhook request, after the exception commits. Both reach the same
  allocation, completion and over-return. The money leaves at B's dispatch, before either allocation, so no change to when or how A's fact
  is allocated can prevent the second provider refund; it changes only how the overlap is recorded. The Owner's direction (2026-11-18):
  the allocation timing is not changed merely to restore the earlier behaviour.
- *Preferred direction, not authorized (Option D).* Do not dispatch a replacement refund on a capture while an earlier attempt's provider
  failure is still uncertain. It is the only option that can reduce the second outbound refund; holding allocation or deferring completion
  change only Core's records. (When A's evidence is recorded before B is dispatched, the DO-76 S1 hold already keeps B `authorized`, L3; the
  open window is a provider success that arrives only after B was sent.) It needs, first:
  - **provider evidence (FDR-10):** whether, and for how long, a provider's refund failure can still be followed by a success for the same
    refund; whether its refund idempotency key is honoured across a failure (a retry under the same key never pays twice); and which
    signal, if any, is final. Only simulation and test providers exist; none of this is established;
  - **closure evidence (FDR-08):** the resolution kind and the evidence that could close a `failed_attempt_refund_evidence` exception, an
    `over_return`, or release a held replacement (OD-RLSC-4: none exists);
  - **liability (FDR-01):** who bears a surplus refund (definition only; no bearer is assigned).
- *Until decided.* The behaviour recorded in the RLSC-1 note above is unchanged: the exception is durable and visible, allocation is
  fact-based (S6c / R6C-4), and nothing releases, resolves, reverses or compensates anything.

**D-R3 failed-attempt evidence before allocation (dated note, 2026-11-23; the Owner's D-R3 GO, a bounded technical safeguard; DEVELOPMENT AND
SIMULATION ONLY; OD-RLSC-1, DO-76, D-R1, D-R2 and D-R4 stay OPEN).** Payment migration `0035` and `RefundAllocationService`. It closes probe P2 of the
OD-RLSC-1 record above: a failed attempt's refund fact allocated, and its refund case completed, before (or without) its RLSC-1 escalation.
- *Rule.* A DIRECT refund fact (its own payment and refund attempt) whose attempt is `failed` is allocated only once that fact's
  `failed_attempt_refund_evidence` row exists. Until then the allocation transaction writes nothing and the fact stays pending (never blocked,
  discarded or resolved), retried with the lease's bounded backoff (`lastFailure` `failed_attempt_evidence_pending`). Once the evidence decision has
  committed (the row, or the attempt's move to `discrepancy` when nothing competes), allocation is the unchanged S6c / R6C-4 one: the same
  authorization, intended and excess amounts, case completion and balances. An associated unmatched fact (S6h, R6H-3) is not direct and is unchanged.
- *Boundary.* Every move to `failed` and the evidence decision take the payment row lock (`lockAttempt`); the allocation takes it before its check
  and insert (FC-2), on every instance. The database refuses the same insert independently (`23514`, `refund_allocation_failed_attempt_evidence`),
  taking the same payment lock itself first, so an insert that skips the application's check is serialized too. An escalation and an allocation in
  one transaction commit together.
- *Recovery (no starvation).* The evidence decision is the provider report's processing (the webhook and its retrier) and, since D-R3, also the
  refund worker for a stored fact whose decision never committed (for example after the notification's retries were exhausted): the SAME code
  (`decideUnexactOrFailed`: the RLSC-1 escalation while another attempt is effective, otherwise the S6b move to `discrepancy`), from the stored
  fact (its `providerTxnId` is the report's provider refund reference), under the same payment lock, then the unchanged allocation. The worker
  reaches the fact once its lease backoff has passed (at most one hour).
- *Visibility.* A new Owner-only PAY-12 / R6H-6 item kind `refund_failed_attempt_evidence_pending`: the Owner's own verified fact, its refund case and
  the failed attempt, and the number of allocation deferrals; derived from durable rows, it disappears when the decision commits. Billing visibility
  is not granted (an Owner decision, like OD-RLSC-2).
- *Unchanged.* No new status, escalation kind, audit action or category, allocation arithmetic, replacement eligibility, dispatch hold release or
  provider-finality assumption. The over-return overlap of the record above is unchanged and still NOT approved.
- *Limits.* While the decision itself keeps failing the fact stays pending and listed. A success fact allocated while its attempt was still in
  flight, before a contradicting provider failure report moved it to `failed`, is not a failed attempt's fact and is unchanged (how a failure report
  after verified success evidence is treated is provider finality, D-R1). A superuser can bypass triggers.
- *Evidence.* Payment `test/dr3-failed-attempt-evidence-before-allocation.e2e-spec.ts` (R1 to R16): a persistently failing escalation (P2), the
  worker's recovery, the retrier deciding first, restart on the other instance, retries exhausted with the lease at its one-hour backoff, the
  database backstop and its lock against an uncommitted move to `failed`, the no-competitor discrepancy branch, the P5 and P6 ledgers,
  duplicates, a two-instance race, replacement eligibility. Mutation controls: without both layers ten cases fail; without the application check,
  the trigger, the trigger's lock or the worker's recovery, the cases pinning each fail. RLSC-1's L13 creates its raw facts after its last worker
  drain (the worker would otherwise decide them).

**G3 Payment stalled refund dispatch (dated note, 2026-11-18; the Owner's G3 + G2 GO, package B; DEVELOPMENT AND SIMULATION ONLY;
ESCALATION ONLY; DO-44).** Payment migration `0034` extends `refund_safety_escalation`, following `0033`'s precedent.
- *Kind and threshold.* `dispatch_stalled`: the attempt is `dispatching` or `unknown`, has no `submittedAt`, and is at least 72 hours past
  `authorizedAt`. The threshold is a migration constant. One row per attempt: the R6B-4 retry happens inside `unknown`, so the whole stay
  counts from one authorization.
- *`authorization_pending` is not covered.* S6h's PAY-12 `authorization_pending` item (15 minutes) and Billing's case already surface it.
- *Schema.*
  - `factId` is optional for `dispatch_stalled` only; a shape check keeps it required for the three existing kinds.
  - The insert guard gains one branch, which refuses with `refund_safety_escalation_not_due`. Its three existing branches are textually
    unchanged.
  - `refund_safety_escalation_exit` holds one append-only row per `dispatch_stalled` escalation, refused while the attempt is still stuck.
- *Not changed.*
  - The row does **not** hold the attempt: the `0032` dispatch rule reads `dispatch_held` only.
  - The worker's same-key retry (R6B-4, R6B-9) is unchanged.
  - Nothing releases, cancels, resolves, allocates or refunds anything.
- *Audit.*
  - `refund_safety.escalated` is extended additively: kind `dispatch_stalled`, attempt statuses `dispatching` and `unknown`, and `fact_id`
    optional (absent only for this kind).
  - New commercial action `refund_safety.state_exited`, the exit's audit intent under the Owner's G3 rule 1.
  - Payment's topic grants are regenerated (write 29 -> 30).
- *Visibility.* PAY-12 `refund_safety_escalation` (Owner only, Company-scoped). The new kind carries no figures; its detail adds
  `authorizedAt` and `exit`.
- *Sweep.* Every 5 minutes (a code constant), with the refund worker's identity (`payment_refund_worker`), only where refunds are mounted
  (never in production).
- *Evidence.* Payment `test/g3-refund-dispatch-stalled.e2e-spec.ts`:
  - the threshold and two instances;
  - an unknown attempt still retried by the worker, then its exit;
  - the guards: not due, a forged fact, fact required for the existing kinds, an early exit, append-only;
  - a failed audit intent writing nothing;
  - Owner and producer isolation.
**D-R1A Payment refund capability foundation (dated note, 2026-11-23; the Owner's D-R1 direction, Q1 to Q6, Part B GO; DEVELOPMENT AND
SIMULATION ONLY; DO-76 and OD-RLSC-1 stay OPEN).** Full record: [`core-v2-d-r1-refund-finality.md`](./core-v2-d-r1-refund-finality.md).
- *Capabilities.* `src/providers/refund-capabilities.ts` is the one registry of versioned, attributable certificates. Adapters only reference
  them, and every absent, unknown, unverified, expired, revoked or ambiguous capability is uncertified.
  - Two simulation-scope certificates exist, honoured only for the `simulation` provider in a non-production simulation environment.
  - No real provider is certified.
  - `PAYMENT_SIMULATION_REFUND_FAILURE_FINALITY` (opt-in, refused without the simulation provider) adds the modelled finality reference.
- *Migration `0036`* extends `refund_safety_escalation`, following `0033` and `0034`.
  - Kind `failure_after_refund_evidence` (Q4): a provider failure (status, webhook, or a definitive dispatch refusal) for an attempt with
    its own verified refund fact. Both observations are kept, with `observedFailureCode`, once per attempt.
  - Kind `idempotency_retention_unproven` (Q5): a same-key resend withheld without a certified retention guarantee. No fact, once per attempt.
  - The insert guard gains two branches; its four existing branches are textually unchanged. The fact shape check is widened by one kind.
- *Not changed.* Replacement eligibility, allocation, case completion, held dispatches, the first send and every approved transition.
  - An in-flight attempt still becomes `failed` on such a report (OD-DR1-1 open).
  - The certified simulation contract keeps R6B-4's same-key resend.
- *Audit.* `refund_safety.escalated` is extended additively, in the same version: the two kinds, and attempt statuses `submitted`,
  `succeeded` and `discrepancy`. There is no new action and the topic grants are unchanged.
- *Evidence.*
  - Payment `test/dr1a-refund-capabilities.e2e-spec.ts` (C1-C9, R1-R6, E1, G1, V1; C9 pins the OD-DR1-6 limit), `src/providers/refund-capabilities.spec.ts`, and the
    `db/tests/run.sh` check that `0036` applies over escalations of all four existing kinds unchanged.
  - Mutation controls: without the evidence-service preservation five cases fail; without the dispatch-refusal preservation two fail; without the `failed`-state branch C8 fails;
    without the resend guard four fail.
- *Limit (OD-DR1-6).* A dispatch refusal whose decision transaction fails after a concurrent success is only logged
  (`refund_dispatch_refusal_unrecorded`); durable dispatch responses need a new table and the Owner's decision.
- *D-R1B* (the replacement guard) is a design awaiting the Owner's approval of its database contract.

**D-R1B Payment replacement guard (dated note, 2026-11-24; the Owner's GO, OD-DR1-1 GO, OD-DR1-3, OD-DR1-4, OD-DR1-5 NO-GO; DEVELOPMENT AND
SIMULATION ONLY; pending the Owner's merge review when written; merged in #549 (`1a7d2f0`)).** Payment migration `0037`; no route, event, audit action or error code is added.
- PAY-07: a new refund attempt is refused with the existing `409 refund_in_progress` (a permanent refusal of that attempt id) while an earlier
  attempt of the same money may still pay. That now includes a `failed` attempt without certified finality evidence in force. For a second
  capture of the settling attempt the existing `409 refund_capture_not_eligible` applies when the other capture is in doubt for that reason.
- The R6H-5 capture read: `refund` is `in_progress` for a capture whose failed attempt may still pay, and `refundableOnItsOwn` follows.
- An `authorized` attempt is re-evaluated at its dispatch and before every resend; a blocked one is not sent.
- An attempt with its own verified refund fact never becomes `failed` (OD-DR1-1). `failure_after_refund_evidence` keeps the failure as before.
- Details, lock order, privileges and limits: `core-v2-d-r1-refund-finality.md` §4. DO-76 and OD-RLSC-1 stay OPEN; OD-DR1-6 stays OPEN.

**D-R1C Payment dispatch-blocked escalation (dated note, 2026-11-24; the Owner's GO, Q5 and Q6; DEVELOPMENT AND SIMULATION ONLY; ESCALATION ONLY;
pending the Owner's merge review when written; merged in #551 (`a0f640f`)).** Payment migration `0038`. No route, event, error code or financial rule changes.
- PAY-12 `refund_safety_escalation` (Owner only): kind `dispatch_blocked`, one per attempt and cause, when D-R1B refuses to dispatch an authorized
  attempt; detail `blockingCause`, `causeBasis` (`database_verified` or `producer_derived`), `blockingReason`, the blocker, and the exit once observed.
- Audit: `refund_safety.escalated` and `refund_safety.state_exited` gain the value `dispatch_blocked` in their `kind` field (same version).
- Details: `core-v2-d-r1-refund-finality.md` §4a. DO-76, OD-RLSC-1, OD-DR1-6 and R3-F2 stay OPEN.

**D-R1D Payment durable dispatch responses (dated note, 2026-11-28; the Owner's conditional GO, OD-DR1-6, Q1 and Q2; DEVELOPMENT AND SIMULATION
ONLY; EVIDENCE ONLY; pending the Owner's merge review when written; merged in #552 (`e03295e`)).** Payment migration `0039`. No route, event, audit action, error code or financial rule changes.
- PAY-12 (Owner only): two new item kinds, `refund_dispatch_send_unobserved` (a refund send with no stored provider answer: outcome UNKNOWN) and
  `refund_dispatch_response_unapplied` (a stored answer not yet applied), each after a configurable window (default 15 minutes). Not producer kinds.
- Recovery applies a stored answer without calling the provider and never records finality; a `dispatch_response` finality names its own applied
  rejection. Details: `core-v2-d-r1-refund-finality.md` §4b. DO-76, OD-RLSC-1 and R3-F2 stay OPEN.

**R3-F2 Payment PAY-08 finality visibility and refusal detail (dated note, 2026-11-28; the Owner's GO, design Revision 3; DEVELOPMENT AND
SIMULATION ONLY; CONTRACT ONLY; pending the Owner's merge review when written; merged in #555 (`1775b46`)).** Payment migration `0042`.
- **Additive fields:**
  - PAY-08 `failedAttemptEvidence[]` entries gain `finality` (`certified_final` | `not_final`) and `finalityBasis` (bounded, see
    `core-v2-d-r1-refund-finality.md` §4c), computed at read time and failing closed.
  - PAY-08 `refusals[]` and the PAY-07 409 `refund_in_progress` body gain a nullable `refusalDetail` (`prior_may_still_pay` | `prior_in_flight`).
- **Unchanged:** no code, status, route, event or rule; no Billing decision reads the fields; chargeback-effect eligibility unchanged.
- **Compatibility:** older Billing ignores the fields (pinned by a Billing client test).
- **Status:** R3-F2 stays OPEN (policy A/B/C).

**R3-F2 Billing Owner-only finality display (dated note, 2026-11-29; the Owner's direction after #555; display only).** A new Owner read beside BIL-33,
`GET /billing/admin/reconciliation-cases/:id/payment-finality`, for the three loss case types (the case read itself is unchanged): Payment's current `finality` and `finalityBasis` for each failed relay of the loss's
movement, from a fresh PAY-08 read (never stored), with `observedAt` and `terminalFinancialFact: false`. Anything absent, malformed, unavailable or
inconsistent is `unknown`. Same Owner guard and Company check; Billing's existing service token; no new scope; no decision reads it; chargeback
eligibility (Option A) unchanged. Design: `core-v2-d-r1-refund-finality.md` §4d.

**R3-F2 B-0 certificate metadata and Option B impact report (dated note, 2026-11-29; the Owner's B-0 GO; report only).** PAY-08 (additive):
each `failedAttemptEvidence` entry carries `certificate` (`null`, or `{ id, version, expiresAt, status }` from the database mirror in the same read;
never the fingerprint; information only). BIL-33 (additive): `GET /billing/admin/option-b-impact`, the Owner's own Company only, bounded and
rate-limited, states per qualifying loss Option B's hypothetical result (`would_wait` | `could_proceed` | `unknown`) from fresh Payment reads;
unknown whenever evidence is missing, malformed, conflicting or unavailable. No decision reads either; Option A, every guard and every effect are
unchanged; no new scope. Design: `core-v2-d-r1-refund-finality.md` §4e.

**R3-F2 B-1c freshness-refusal history (dated note, 2026-12-01; the Owner's B-1c GO; observation only).** BIL-33 (additive):
`GET /billing/admin/freshness-refusals` lists, for the Owner's own Company only (every Platform known and verified; bounded, rate-limited, not in
production), the UTC hours in which Billing recorded at least one `loss_effect_attestation_stale` refusal of a chargeback effect (migration `0058`,
append-only), and the effect's state now. It is incomplete evidence, never a refusal count or a cause; no financial decision reads it and it offers no
action. 0055 and every effect rule are unchanged; no Payment call, event, audit action or new scope. Design: `core-v2-d-r1-refund-finality.md` §4f.

**R3-F2 B-2 freshness hardening (dated note, 2026-12-01; the Owner's B-2 GO and D2; no contract change).** Billing migration `0059`: the PAY-08 read
start comes from Billing's database clock, one payment lock serializes the two money-effect transactions of a payment, and the 120 s rule is checked
again at the effect guard after its locks (refusal `loss_effect_attestation_stale`). No route, event, audit action, field or eligibility rule changes.
Design: `core-v2-d-r1-refund-finality.md` §4g.

**R3-F2 M4a reliance evidence (dated note, 2026-12-01; the Owner's M4a GO; evidence only).** Billing migration `0060`: Billing keeps, from the same
PAY-08 answer it already reads (`failedAttemptEvidence` `finality`, `finalityBasis`, `certificate`; no new Payment field), one append-only reliance row
per relay an effect's attestation cleared, written with the effect (version 2 attestations; older writers' version 1 attestations stay
`legacy_unrecorded`). No route, event, audit action or eligibility rule changes; no decision reads the rows. Design: `core-v2-d-r1-refund-finality.md` §4h.

**D-R1E Payment recovery authority (dated note, 2026-11-28; the Owner's urgent post-merge direction; DEVELOPMENT AND SIMULATION ONLY; AUTHORITY
ONLY; pending the Owner's merge review when written; merged in #553 (`7285d9d`)).** Payment migration `0040`. No route, event, audit action, error code or financial rule changes.
- Recovery of stored dispatch answers runs only as the separate `payment_refund_recovery` database role in a separate process (`npm run
  refund-recovery`); that role cannot record refund failure finality, sends or answers. `appliedBy` is derived by the database from the role.
- Migration `0041` (F1-F6, pending the Owner's merge review when written; merged in #554 (`79ff80b`)): a recovery session's writes are bound to stored evidence; its outbox rows are only `audit.refund_attempt.failed` and `audit.refund_safety.escalated`, byte-exact
  (no event contract change). Runbook: `docs/runbooks/refund-response-recovery.md`.
- New local variables: `PAYMENT_REFUND_RECOVERY_PASSWORD` (infra), `REFUND_RECOVERY_DATABASE_URL` (the recovery process). Details:
  `core-v2-d-r1-refund-finality.md` §4b. OD-DR1-6 acceptance, DO-76, OD-RLSC-1 and R3-F2 stay OPEN.

**G3 Billing stalled-work review (dated note, 2026-11-18; the Owner's G3 + G2 GO, package A; DEVELOPMENT AND SIMULATION ONLY; ESCALATION
ONLY).** Billing migration `0056` and `src/stalled-work/` cover DO-31, DO-33, DO-41 and DO-42. DO-44 is Payment's (package B), and its
`authorization_pending` state keeps S6h's existing 15-minute PAY-12 item, which is not duplicated.
- *Kinds and thresholds* are constants of the migration, never configuration:
  - DO-31: an open `cash_not_returned` or `collection_not_made` dispute (J-1), 30 days after `openedAt`.
  - DO-33: an `uncertain` settlement channel (E-6), `settleBy` + 7 days. It is a separate kind linked to its payment request, and writes no
    second operational log line.
  - DO-41: a `sending` payment request at 20 send attempts or 24 hours after its append-only `billing_transition` into `sending`.
    `sendingSince` is re-stamped by every claim and is not the clock.
  - DO-41: `payment_request_auth_fault`, recorded immediately by the dispatcher. It is Billing-internal: its scope is NULL by a CHECK, and its
    audit category is security.
  - DO-42: a `conflict` receipt at the next sweep, one review per event id. Every delivery and every reconciler pass leaves its own receipt row.
- *Provenance.* The caller gives a kind and a subject; the database guard derives the episode, state, clock, threshold, reason, related request
  and scope, and refuses (`stalled_work_review_not_due`) unless the subject is in the qualifying state past its threshold. `(kind, episodeKey)`
  is unique. `stalled_work_exit` is one row per review, refused while the subject is still in the state; a conflict review has no exit.
  Both tables are append-only.
- *Scope.*
  - Assistance kinds take the request's Platform, Company and Organization.
  - Payment-request kinds take the invoice's Company only for a Company seller.
  - A conflict has a scope only when it names an existing Billing payment request whose `paymentId` equals the receipt's (the Owner's DO-42
    rule); otherwise it stays Billing-internal. Nothing is inferred.
- *Audit (additive catalog):*
  - `stalled_work.escalated` and `stalled_work.state_exited` are commercial.
  - `stalled_work.auth_fault_escalated` and `stalled_work.auth_fault_exited` are security, with organization `none`.
  - Each is written once, in its row's transaction, only by the insert that returned a row.
  - Billing's broker topic grants are regenerated (write 47 -> 51); nothing is provisioned or deployed.
- *Reads.*
  - `GET /billing/admin/stalled-work`: the Company Owner of the seller Company (live), each item's Platform checked live, payment kinds only.
  - `GET /billing/admin/assistance-stalled-work?platformId=`: the live Platform Owner under S5c's authority, assistance kinds only; another
    Platform answers `404`.
  - Read-only, no step-up, and no acknowledgement action in V1.
- *Not changed.* Nothing closes a case, stops or caps a retry, releases a hold, changes a status, assigns liability or moves money. The sweep
  (`BILLING_STALLED_WORK_SWEEP_INTERVAL_MS`, interval only) and the routes are not mounted in production.
- *Limits.* A superuser can bypass triggers (the runtime role cannot). The DO-42 candidate scan reads every conflict receipt each pass (bounded
  by the batch; conflict receipts grow with reconciler passes). A request whose invoice has lines on more than one Platform has no Platform
  scope and is visible to its Company Owner.
- *Evidence.* Billing `test/stalled-work.e2e-spec.ts`: thresholds and clocks, episodes and two instances, the DO-42 trust rule, auth_fault,
  exits, guards and append-only, a failed audit intent writing nothing, subjects byte-identical, and Owner isolation by Company and Platform.

**G2 Billing follow-up evidence (dated note, 2026-11-18; the Owner's G3 + G2 GO, package C; DEVELOPMENT AND SIMULATION ONLY; FDR-08 LEVEL A
ONLY; DO-75 V2 and V3).** Billing migration `0057`.
- *Record.* `reconciliation_case_followup` holds one append-only row per (case, kind, Payment item) for evidence Payment states after a case exists:
  - a later observation of the same refund attempt (`refund_observation`, a `refund_observation_conflict` case);
  - a later contest of the same verified fact (`refund_contest`, a `refund_fact_contested` case).
- *Identity.* The evidence is Payment's stable item id (`PaymentItem.id`, the provider-fact conflict id), with the observing attempt and, for V3,
  the fact.
- *Guard.*
  - It refuses another payment, another attempt (V2) or another fact (V3), so the capture follows from the attempt or fact.
  - It refuses the case's own opening item. For V2 that is `reconciliation_observation_evidence."observationId"`. For V3 it is the new
    append-only `reconciliation_case_opening_ref`, written in the opening transaction from `0057` on.
  - The Company is derived from the case.
- *Where.* At the two existing-case early exits (`refundContest`, `observationConflict`), and where `openForPayment` returns nothing because a
  concurrent pass opened the case. That case is looked up explicitly: an absent case (for example a non-Company seller, DO-77) is never a reason
  to open or infer one.
- *Audit.* One commercial `reconciliation_case.evidence_followed_up` intent per new row, written only by the insert that returned it (additive
  catalog; Billing write grants 51 -> 52).
- *Reads.* `GET /billing/admin/reconciliation-cases[/:id]` adds `followUps` and a derived `evidenceAfterResolution` for the two case types
  (level A only).
- *Not changed.* No case, resolution or opening evidence is rewritten. Nothing reopens, supersedes, reallocates, refunds, reverses, abandons or
  amends anything.
- *Limits.*
  - A V3 case opened before `0057` has no recorded opening item and takes no follow-up (never misattributed).
  - DO-75 V1 and DO-77 stay gated on Organization authority.
  - Discovery depends on Payment continuing to list the item; each pass rescans in full (DO-48).
- *Evidence.* Billing `test/recovery.e2e-spec.ts`, three G2 cases:
  - V2 follow-ups, concurrent writers, the Owner read, and refusal of foreign or opening evidence.
  - A post-resolution labelled fixture: after_resolution set, the resolution unchanged.
  - V3 follow-ups, refusal of another fact, and a pre-`0057` case taking none.

**G3 and G2 coverage status record (dated note, 2026-11-19; the Owner's G8 + G6 direction, Phase 1; main `96ff9fa`, Core CI 44509002557
FULL 30/30).** Merged by the Owner: #521 Billing G3 (`181bf36`), #522 Payment G3 (`4f934c5`), #523 Billing G2 (`96ff9fa`), and #524, the
release audit-test fix (`1b3e6f7`). Each is for development and simulation only. **No observation is closed by this record.**

| Observation | Safeguard implemented (development and simulation) | Underlying concern, still open |
|---|---|---|
| DO-31 | Escalation review item after 30 days, exit record, Platform Owner read | J-1 disputes still have no resolution, by decision; nothing acknowledges or resolves an item |
| DO-33 | Escalation review item at `settleBy` + 7 days, linked to its payment request | E-6: an uncertain channel still blocks the sweep with no release timeout, by decision |
| DO-41 | Escalation at 20 attempts or 24 h; auth_fault immediate and Billing-internal (security) | Dispatch still has no retry limit, by decision; the credential fault itself is operational |
| DO-42 | Escalation per conflicting event; scoped only through a trusted request | No route acts on a conflict; untrusted conflicts stay Billing-internal |
| DO-44 | `dispatch_stalled` escalation at 72 h (`dispatching` / `unknown`, never submitted); `authorization_pending` keeps S6h's 15-minute item | No timeout, by decision (R6B-4, R6B-9, Q8); nothing releases or resolves |
| DO-75 | V2 and V3: later evidence linked as append-only follow-ups (FDR-08 level A) | V1 (non-Company sellers, with DO-77); pre-`0057` V3 cases take none; supersession and financial consequence (FDR-01, FDR-08 C/D) |

DO-76, DO-77, OD-RLSC-1, OD-RLSC-3 and OD-RLSC-4 stay OPEN. F-29 stays LOCKED, R3-F2 stays OPEN. Production activation of any of these
safeguards is not authorized.

**G6-A fee audit actions (dated note, 2026-11-19; the Owner's G6-A GO; DEVELOPMENT AND SIMULATION ONLY; DO-67 stays OPEN until the
Owner's review).** The seven S3f fee command facts (BIL-04 to BIL-07) now have commercial audit actions. Each intent is written in the
command's own idempotent transaction, only when the command writes a new fact.

| Action | Fact | Actor | Organization | Changes |
|---|---|---|---|---|
| `fee_cap.set` | a new `fee_cap` version | owner | none | `platform_id`, `version`, `amount` |
| `fee_delegation.granted` | a new `fee_delegation` | owner | none | `platform_id`, `operator_user_id` |
| `fee_delegation.revoked` | its `fee_delegation_revocation` | owner | none | `platform_id`, `operator_user_id` |
| `fee_proposal.created` | a new `fee_proposal` | operator | the proposal's | `platform_id`, `product_id`, `delegation_id`, `amount` |
| `fee_proposal.withdrawn` / `.approved` / `.rejected` | its one-way decision | operator / owner / owner | the proposal's | `platform_id` (+ `cap_version`, `amount` when approved) |

- *Identity.* Each event id derives from the fact's row and the action. An unchanged cap, a repeated delegation or revocation, an
  idempotent replay and every refused command write no intent. A failed intent rolls its command back.
- *Minimization and provenance.* Identifiers, versions and integer amounts only; the currency stays on the row. The actor is the one Auth
  verified live for the command. No trusted Company or Platform scope row is claimed (DO-59 open).
- *Not events.* A later approval superseding an earlier one and a fee made unusable by a lowered cap are derived readings and G4 policy
  (DO-32, DO-35, DO-36), not facts.
- *Unchanged.* No command, authorization, cap, calculation or fee policy changes. Billing write grants go from 52 to 59; nothing is
  provisioned or deployed.
- *Evidence.* Billing `test/fees.e2e-spec.ts` (G6-A cases): the full lifecycle, no-op and replay, refused commands, concurrency, an
  audit-write failure rolling back, and no derived events.

**DO-67 closure for development and simulation (dated note, 2026-12-02; the Owner's DO Phase 1 GO, decision 4; DEVELOPMENT AND SIMULATION
ONLY; non-retroactive: the G6-A note above is unchanged; DO-68 stays OPEN).** DO-67 ("Fee cap, delegation and proposal decisions have no
audit action") is **CLOSED for development and simulation only**, on this linked evidence:
- *Contract.* The seven actions in `libs/audit-contract/src/catalog.ts` (`fee_cap.set` to `fee_proposal.rejected`, lines 836 to 897 at
  `de7355c`), as the G6-A note above specifies: one intent per new fact in the command's own transaction, none for a no-op, replay or
  refusal, the actor Auth verified live, identifiers, versions and integer amounts only, no derived events.
- *Change.* PR #528 (`3c39cc9`, merged as `d66266f` on 2026-11-19; its 30 PR checks passed at merge). The main run on `d66266f` (44548606165)
  was cancelled, not failed; the same tests pass in every later full main run, the latest 46909805707 (32/32) on `de7355c`.
- *Tests.* Billing `test/fees.e2e-spec.ts`, describe "Core V2 G6-A" (line 392): the lifecycle, no-op and replay, refused commands,
  concurrency, and an audit-write failure rolling the command back. Describe "Core V2 G6-C (DO-59)" (line 520): each intent carries its
  Platform's immutable Company as trusted scope (version 2, #532).
- *Not proven, and not part of this closure.* Delivery of these seven actions to `audit_record` through a real Audit process across
  processes: they are added to DO-68's outstanding scope (S0 freeze, DO-68 note of 2026-12-02). Nothing here proves production delivery,
  and nothing here is production-certified.

**G6-D outbox-to-Audit comparator (dated note, 2026-11-19; the Owner's G6-D GO; DEVELOPMENT AND CERTIFICATION TEST TOOL ONLY; DO-69 and
DO-43 stay OPEN).** `test/e2e-audit-producers/support/outbox-audit-comparator.ts` compares ONE producer's kit `outbox` audit intents
(`audit.*`) with `audit_record` where `"sourceService"` is that producer.
- *Boundaries.* Two READ ONLY transactions. It reads event ids, action names and times only. It writes, replays, deletes, requeues and
  redelivers nothing. It is never mounted in a service and never pointed at production.
- *Classes.* `present`, `missing` (published, past the grace window, not explained), `dead_lettered` (named by caller-supplied evidence),
  `within_grace` (the Owner's initial development window: 5 minutes), `unverifiable` (Audit's own retention cutoff for the action's
  category, or the producer's outbox retention horizon, reached the event), `not_eligible` (not yet published), and `orphan` (an Audit
  record of this source with no outbox row inside the producer's horizon).
- *Verdict.* `missing` and `orphan` are diagnostic failures only. A 5-minute delay is not proof of permanent loss or of production readiness.
- *Dead-letter inspection: STOPPED (the Owner's G6-D rule 5).* RabbitMQ classic queues offer no non-destructive browse. The management API's
  "get messages" requeues each message (`redelivered` set, position not guaranteed), and `basic.get` or a consumer consumes. No dead-letter
  source is therefore wired: `deadLettered` is an explicit input, empty unless a safe source supplies it. Safer sources are proposed for the
  Owner (a durable header-only observation written by audit-service when it dead-letters, or a development-only copy binding).
- *Evidence.* `test/e2e-audit-producers/outbox-audit-comparator.e2e-spec.ts`: pure classification cases, and a real PostgreSQL 16 case on the
  kit outbox and audit-service schemas (source isolation, read-only snapshots, a retention run turning `missing` into `unverifiable`).

**DO-43a dead-letter observation storage (dated note, 2026-11-20; the Owner's DO-43 GO, D43-1 to D43-8; DEVELOPMENT AND SIMULATION
DIAGNOSTICS ONLY; DO-43 and DO-65 stay OPEN).** audit-service migration `0009` and a service-token read; nothing observes yet (DO-43b adds the
kit hook, DO-43c wires audit-service and the G6-D verdicts).
- *Identity (D43-2).* One row per (physical transfer attempt, transition). The attempt id is minted per transfer by the bus, never derived from
  the event id, retry count, queue or failure class, so a replay, a duplicated publication or a crash redelivery that is transferred again is a
  separate attempt. An attempt has at most one outcome; every row of an attempt describes the same delivery.
- *Coverage (D43-3, D43-8).* Per process instance: `started`, `heartbeat` (cumulative counters: observed, persisted, dropped on overflow,
  dropped on sink failure, rejected), `stopped`. One forward sequence per instance: a counter reset can only appear as a new instance.
- *Read (D43-4).* `GET /audit/diagnostics/dead-letter/transitions` and `/coverage`: service token plus `read_dead_letter_diagnostics`, at most
  24 hours and 100 rows, mounted only with `AUDIT_DEAD_LETTER_OBSERVATION=enabled`, which production refuses. Every page says
  `best_effort_development_diagnostics`: an empty page never proves that no dead letter exists (D43-7).
- *Limits.* Header-only (no payload, body, digest, actor or tenant identifier). Append-only for every role; no purge until DO-65 (D43-5); not
  production retention or evidence certification.

**DO-43b/DO-43c dead-letter observation and G6-D verdicts (dated note, 2026-11-20; the Owner's DO-43 GO; DEVELOPMENT AND SIMULATION
DIAGNOSTICS ONLY; DO-43 and DO-65 stay OPEN).**
- *Kit (DO-43b).* `deadLetterObserver` on a subscription: called synchronously, never awaited, errors absorbed. A fresh UUID per physical
  transfer attempt is stamped on the copy as `x-nawara-dead-letter-attempt` (a diagnostic label, never identity) and stripped on replay.
  `BoundedObservationBuffer` drops and counts on overflow and on sink failure. `check:repo` allows only audit-service to opt in.
- *Audit (DO-43c).* With `AUDIT_DEAD_LETTER_OBSERVATION=enabled` (production refuses it), Audit's consumer observes its own transfers through a
  1000-item buffer flushed every second, and each process instance writes `started`, a `heartbeat` every 60 s and `stopped` after its final
  flush. A failed write is counted (transitions) or simply absent (coverage): the gap is the signal.
- *G6-D verdicts.* `test/e2e-audit-producers/support/dead-letter-verdicts.ts`: `confirmed`, `unconfirmed`, `within_grace`, `unresolved`
  (10 minutes), `coverage_unknown`, `not_observed`. Coverage requires an expected instance set established OUTSIDE the Audit database plus
  continuous facts (no gap over two intervals, nothing dropped, rejected or still buffered, no unexpected instance); otherwise
  `coverage_unknown`. Only `confirmed` explains an absence as `dead_lettered`; `not_observed` is never proof that no dead letter exists.
  Monitoring rules (15-minute window): observation dropped, heartbeat missing, instance restarted, unresolved attempt, observation
  unavailable. They read facts only and never settle a message.
- *Limitations.* An Audit database outage (Audit's main dead-letter cause) loses the observations and heartbeats of that period: it shows only
  as `coverage_unknown`. A crash loses the unflushed buffer, and a copy can exist without its fact. A delivery that never reached the consumer
  is outside what this sees. The facts and rules rest on the same Audit database. No retention or purge until DO-65.

**G6-C trusted Company scope, Billing and Payment receipt groups (dated note, 2026-11-20; the Owner's G6-C GO; DEVELOPMENT AND SIMULATION ONLY; DO-59, DO-60
and DO-61 stay OPEN).** Fourteen Billing and four Payment actions now assert their Company as trusted scope (catalog `scope.company: required`, never a
Platform). Each one's Company is authoritative in the producer's own row, written in the fact's transaction and immutable afterwards:

| Actions | The Company's source |
|---|---|
| `refund_case.opened` / `.cancelled` / `.authorization_relayed` / `.completed` | `refund_case.companyId`: the Owner's Company by Auth's live answer (with Auth's live Platform check); the database also requires it to equal the invoice seller; immutable |
| `fraud_hold.placed` / `.released` / `.expired` | `fraud_hold.companyId`: the Owner's Company, bound in the Auth receipt Billing consumed; append-only |
| `fee_cap.set`, `fee_delegation.granted` / `.revoked`, `fee_proposal.created` / `.withdrawn` / `.approved` / `.rejected` | the fact's Platform's `billing_platform.companyId` (append-only, never re-pointed), read in the command's transaction |
| Payment: `refund_attempt.authorized` / `.failed` / `.succeeded`, `refund_authorization.completed` | `refund_attempt.companyId` once Auth CONSUMED the Owner's receipt for exactly that Company (`receiptId` set once; the 0017 CHECK); without a consumed receipt the writer refuses (fail closed) |

- *Contract.* A scope rule is a version-2 rule: the writer emits version 2 for a scoped action (`emittedVersion`); each action keeps
  `since: 1`, so an earlier version-1 event of it stays valid and unscoped. Audit makes a trusted scope row only for a broker-verified
  delivery (unchanged).
- *Unchanged.* The read routes, their authority, retention and legal holds. Fee proposals stay Company-only (no operator read of other
  operators' proposals is established).
- *Deferred (kept unscoped).* Recovery, assistance, reconciliation, loss and stalled-work facts; products, prices, invoices, payment
  requests and subscriptions (a service caller asserts their seller, B-029 / B-031); Payment's other facts (`payment.*`, disputes, provider
  observations, `refund_safety.*`, `refund_fact.allocation_blocked`: their Company is Billing's unchecked assertion or the attempt may be unauthorized).
- *Evidence.* `libs/audit-contract/test/contract-v2.spec.ts` and `writer.spec.ts`; Billing `test/fees.e2e-spec.ts`,
  `test/refund-cases.e2e-spec.ts`, `test/refund-authorizations.e2e-spec.ts`; Payment `test/refunds.e2e-spec.ts`; audit-service `test/contract-v2.e2e-spec.ts` and
  `test/scoped-query.e2e-spec.ts`.

**G6 financial-loss provenance (dated note, 2026-11-21; the Owner's GO: D-FL-1 Option D, D-FL-2 to D-FL-5; DEVELOPMENT AND SIMULATION ONLY;
non-retroactive: the G6-C note above is unchanged; DO-59, DO-60, DO-61, F7 stay OPEN).** `financial_loss.recorded` gains an OPTIONAL Company
scope (`scope.company: optional`, `since: 1`, emitted version 2; never a Platform). Billing asserts it only for a loss whose checkout ownership
chain it proves in the loss's own transaction (`apps/billing-service/src/reconciliation/loss-scope.ts`); every other loss is emitted version 2
with no Company. The financial facts, amounts, cases and reads are unchanged.

| Loss | Company asserted |
|---|---|
| `over_return`, `direct_chargeback_write_off` of a `billing-checkout` invoice (the reserved producer no service token may hold) | the product's Platform's `billing_platform.companyId`, only when it equals the invoice seller, the product seller and the loss's Company; the invoice has exactly one line and no Organization; for a write-off, the verified dispute loss names the payment request |
| The same kinds on a service caller's invoice (the caller chooses the seller, B-029 / B-031) | none |
| Over-returns of assistance or recovery invoices (D-FL-4; pre-F7 ownership chains) | none |
| `recovery_write_off` (D-FL-3) | none, until F7 Organization authority is verified and separately authorized |

- *Uniqueness.* The over-return path finds the payment's request by `paymentId`, which the unique index `payment_request_payment_id_unique`
  (0006) and the set-once rule make at most one row: no Company is ever chosen among several.
- *Unchanged.* `financial_loss.adjusted` (version 1, unscoped); BIL-34 and every other read route; historical version-1 events (valid and
  permanently unscoped); retention; no migration. Legal holds now cover the scoped checkout losses through their trusted scope rows.
- *Limit.* Audit cannot distinguish a proven loss from an unproven one (the rule is optional); the proof is Billing's, held by tests that
  fail when the producer check is removed or the Company is taken from the invoice seller.
- *Evidence.* `libs/audit-contract/test/contract-v2.spec.ts`; Billing `test/recovery.e2e-spec.ts` (the `Core V2 G6` block); audit-service
  `test/contract-v2.e2e-spec.ts` and `test/scoped-query.e2e-spec.ts`.

**DO-64 package 2: Payment financial exception actions and Company scope (dated note, 2026-12-04; the Owner's Financial Audit Completeness GO
and scope decision, 2026-12-03, and PR #575 decision, Option B, 2026-12-04; DEVELOPMENT AND SIMULATION ONLY; non-retroactive: the notes above
are unchanged; DO-59, DO-60, DO-61, DO-68 and F7 stay OPEN).** Payment emits the three catalog actions of package 1 and two of the approved
Company scopes. Every Company comes from a durable Payment row bound by a receipt Auth consumed; none is taken from a caller. No financial fact,
state, dispatch, allocation, hold or read changes; no migration.

| Action | Version | Company asserted |
|---|---|---|
| `refund_attempt.discrepancy_recorded` (A1), `refund_allocation.excess_recorded` (A2) | 2 | required: the attempt's Company, only once its receipt was consumed (`receiptId` set, as on every attempt from `authorized` on); otherwise Payment refuses and the transaction rolls back |
| `provider_observation.quarantined` (A3) | 1 | none (no owner is proven; no Organization) |
| `provider_fact.associated` | 2 | required: the association row's Company, bound by the consumed `provider_fact_associate` receipt |
| `refund_safety.state_exited` | 2 | optional: the attempt's Company only when its receipt was consumed; otherwise none |
| `refund_safety.escalated` | 1 | **none: deliberate limitation** (below) |

- *Limitation (Option B).* `refund_safety.escalated` stays unscoped at version 1 on every path, recovery and non-recovery. A D-R1E recovery
  session writes it, and the recovery guard (Payment migration 0041, `refund_recovery_outbox`) binds that record byte-exact to version 1 with
  no Company; scoping the action would make every escalation version 2 and the guard would refuse the recovery. The guard is unchanged. Any
  guard enhancement that would let it carry a receipt-bound Company (Option A) is a separately reviewed proposal, not part of this package.
  Until then no Company-scoped read or legal hold covers a refund escalation.
- *Still unscoped (the Owner's decision, 2026-12-03).* `reconciliation_case.opened`, `.resolved`, `.evidence_followed_up` and
  `financial_loss.adjusted`. The Billing recovery scopes (`recovery_obligation.*`, `recovery_restriction.*`) are package 3.
- *Evidence.* `libs/audit-contract/test/contract-v2.spec.ts`; audit-service `test/contract-v2.e2e-spec.ts` (the `DO-64` case); Payment
  `test/dr1d-durable-dispatch-responses.e2e-spec.ts` (Y15-Y16, Y22), `dr1a`, `dr1c`, `do76`, `refunds`, `refund-allocation`, `reconciliation`,
  `wrong-amount-captures`, `dr3` and `rlsc1` e2e suites.

**DO-64 package 3: Billing recovery review and recovery restriction scope (dated note, 2026-12-06; the Owner's Phase A ownership review and
Option A decision, 2026-12-06; DEVELOPMENT AND SIMULATION ONLY; non-retroactive: the notes above are unchanged; DO-59, DO-60, DO-61, DO-68 and
F7 stay OPEN).** The ownership proof required each Company to rest on authoritative evidence, not only on an immutable row.

| Action | Version | Company asserted |
|---|---|---|
| `recovery_review.recorded` (A4) | 1 | none (the review has no Company; the worker records it once per dispute, in the review's transaction) |
| `recovery_restriction.suspended`, `.suspension_revoked` | 2 | required: the Company Auth answered when it CONSUMED the dedicated `recovery_restriction_suspend` / `_revoke` receipt (Auth consumes only for the active Owner of exactly that Company), equal to the bound Company; the Owner must also be allowed on the obligation's Platform, live. An absent or different answer is refused (503) before anything is written |
| `recovery_obligation.opened`, `.recovered`, `.written_off` | 1 | **none (F7 gated)** |

- *Why the obligation actions stay unscoped (D-4, D-FL-3, D-FL-4).* An obligation's Company is `billing_platform.companyId` of the assistance
  request's Platform; that Platform is anchored on the Organization reference, which is not authoritative until F7 (Organization Service
  answers `409 not_authoritative`). Auth's receipts prove the Owner's Company, not that an Organization belongs to it. An immutable row is
  therefore not proof of authoritative ownership; scoping these actions needs F7 and a separate decision. The write-off keeps its D-FL-3 rule
  for `financial_loss.recorded` as well.
- *Not added.* No Billing excess-allocation producer: `refund_allocation.excess_recorded` is Payment's (package 2, #575).
- *Unchanged.* Every recovery decision, write-off, suspension rule, financial loss and read; the database guards; no migration.
- *Evidence.* `libs/audit-contract/test/contract-v2.spec.ts`; audit-service `test/contract-v2.e2e-spec.ts` (G6-C Billing block); Billing
  `test/recovery.e2e-spec.ts` (the `DO-64` cases and the scope pins on the obligation, write-off, suspension and revocation cases) and
  `src/fraud-holds/fraud-hold-clients.spec.ts`.

**Cross-references (dated note, 2026-11-12, recorded with FDR-01 v1 and FDR-09 v1; non-retroactive: the findings above are unchanged and no
finding is duplicated).** These findings restate or extend limits already recorded elsewhere; each is one finding under one identifier.

- DO-75 V1 and DO-77: the same limit is recorded in S0 §1.5 S0-C15A item 10 ("a payment sold by an Organization, as with every Owner case
  kind") and DO-73 item 10 ("Payments not produced by Billing, or with no Company Owner, open no Billing case"). S0-C15B item 11 (B-D9) records
  the related but distinct scope "Payments not produced by Billing stay Payment-only". DO-75 V1 tracks the gap; DO-77 only its authority model.
- DO-75 V2: DO-74 point 6 (`reconciliation_observation_evidence`, bound "once per attempt").
- DO-75 V3: S0-C15B (`refund_fact_contested` and its contest evidence) and O-2 (the fact owner's case).
- DO-75 (post-closure evidence): R3 point 12a (R3-F1: `unreconciledFailedAttemptEvidence` stays `true` after resolution) and R3 point 13
  (R3-F2, OPEN: a `refund_completed` closure beside an unassociated unmatched fact).

**DO-75 V2/V3 and post-closure characterization (dated note, 2026-11-16; the Owner's Evidence Integrity and Reliability GO; CHARACTERIZATION
ONLY: DO-75 stays OPEN, no reopen, link, supersession or correction semantics are introduced, nothing in Payment or Billing changed; R3-F2
stays OPEN).** Through the real cross-process harnesses (real Auth, two Billing processes, Payment and audit-service, real RabbitMQ):
- *Already proven before this note.* `do74-observation-certification` D1-D3: two further observations on an attempt whose
  `refund_observation_conflict` case is OPEN add observations at Payment and leave one case and its first evidence (DO-75 V2); `o2-fact-owner-
  certification` O2C-2: repeated and multiple observers of one fact owner's contest open one case.
- *V3, added.* `s0c15b-contest-certification` "DO-75 V3": two LATER contradictions of the same refund fact (distinct notifications, other
  amounts, each redelivered) after its `refund_fact_contested` case opened: Payment records each distinct contradiction once (three conflict
  rows, three `provider_fact_conflict.recorded` audit records; a redelivery is the same observation); Billing keeps ONE case, byte-identical,
  with its opening `reconciliation_contest_evidence` only; none of the contradicting amounts enters Billing; the fact (the verified 100 under
  its own attempt) is unchanged; no money moves.
- *Post-closure, added.* `do74-observation-certification` "DO-75 (post-closure)": after the attempt's discrepancy case is RESOLVED
  (`provider_statement_reviewed`), two later contradicting reports: Payment records each; Billing adds no case and reopens none, the resolution
  row is unchanged and single, the observation case stays open with its first evidence, and no money moves.
- *What it rests on.* `reconciliation_case_once` (one case per type and evidence key: discovery skips a key that has a case, open or
  resolved), one resolution per case and append-only resolutions (Billing `db/tests/invariants.sql`, S6h-B: "resolved once", "a resolution is
  append-only"), the contest evidence bound to its case (S0-C15B), and Payment's `provider_transaction_fact_conflict_once`, keyed on the
  notification (`webhookEventId`), so each distinct notification is one observation and a redelivery is none.
- *Still open.* Whether later evidence needs a new case, a link to the resolved case or an append-only supersession record (DO-75; decision
  group G2) is unchanged; later details stay visible at Payment only.

#### 7.2.7 FDR-01 v1: financial-liability definition framework (approved as a DEFINITION ONLY, 2026-11-12)

**Approval.** FDR-01 `v1`, approved by the Owner on 2026-11-12 ("OWNER GO: FDR-01 v1 AND FDR-09 v1 DEFINITION ADOPTION", on `main` at
`1325c44`), **as a definition-only financial-liability framework**. It approves the six analytical stages below and the separations stated
with them. The `v0` row in §7.2.2 is kept as the earlier version.

**Explicitly NOT approved.** No liability bearer, amount, recovery route, collection action, write-off correction or settlement behavior; no
financial policy; no new record, authority, case type or resolution kind; no change to any existing effect. Financial D15 (S0-C14 item 15,
"final liability for the overlap shortfall") stays a **distinct, unresolved decision**; FDR-01 v1 neither decides nor replaces it. No legacy FD
gate is satisfied (§7.2.3); FD-1 to FD-8 are not reinterpreted.

**Namespace.** The stages are written **FDR-01 L1** to **FDR-01 L6**. They are unrelated to the late-settlement rules L-1 to L-6 (S0 §3.4) and
to the "L2"/"L3" evidence levels of ADR-0060 and S0-C11.

| Stage | Meaning | Core today (development and simulation; `liveMode = false`) |
|---|---|---|
| FDR-01 L1 Provider-movement recognition | A provider movement is recorded | Exists: verified provider facts (FC-1: `capture`, `refund`, `chargeback`) enter the FC-5 balances at once, never clamped (`netRetained` may be negative); Billing keeps each verified loss (`payment_dispute_loss`) |
| FDR-01 L2 Provider-movement evidence | Verified evidence that the money actually moved | Partial: signature-verified webhook or status-check facts; no provider statements (DO-37); simulation and test providers only |
| FDR-01 L3 Financial-evidence reconciliation | The financial evidence reconciled within a stated scope | Does not exist |
| FDR-01 L4 Contractual responsibility | Responsibility determined under contract or law | Does not exist; its inputs are unresolved business decisions (below) |
| FDR-01 L5 Authorized liability decision | An approved decision naming a bearer | Does not exist |
| FDR-01 L6 Collection, recovery or settlement | Money actually collected, recovered or settled | Partial: assisted recovery payments, the Organization's cash-return obligation, the Owner's dispute contest or accept decision (R6E-3); no payouts or settlement (Stage 6, deferred) |

**Separations (approved).**

- FDR-01 L1 to L6 are analytical distinctions, **not a mandatory or automated workflow**; nothing enforces an order between them.
- They do **not** map one-to-one to FDR-08's A to D levels (§7.2.5). FDR-08 classifies what a reconciliation resolution asserts; FDR-01
  separates the stages of financial liability.
- One stage never automatically establishes another.
- Recognition of a provider debit (FDR-01 L1) does not establish financial liability (as S0-C10 item 2: "Recognition is not liability").
- A reconciliation-case closure (FDR-08 level B) does not establish a contractual bearer.
- Legal and commercial responsibility requires separate authority (business, legal and contractual), not software behavior.
- Existing FC-6 losses (including the `direct_chargeback_write_off`) and S6f assisted recovery obligations (with T3) remain **unchanged** and are
  **not retroactively reclassified** as FDR-01 liability records.

**Business inputs still unresolved (no policy chosen; nothing inferred from code).** Legal issuer (`financial-architecture` §10.1; Billing SDD
B-001, B-007); merchant of record (§10.4; Payment SDD O-2); custody, settlement and payouts (§10.5; Payment SDD O-3); Nawara's seller
representation (§10.12; B-001); provider contracts, fees, refund and dispute rules (§10.4; Payment SDD O-1); the Organization's contractual
obligations and the payer and member protections (B-002, B-003, B-014). "Payment SDD O-1/O-2/O-3" are that document's open decisions and are
distinct from the open decisions O-1 (real-provider reference scope) and O-2 (fact-owner contest) of S0 §1.5.

**F-26 provider reversal (OPEN architecture dependency; existing identifier: S-INT certification F-26; S0-C10 item 9).** Five things are
kept distinct: (1) the provider reports a `won` dispute; (2) the provider confirms a reversal; (3) funds are actually returned; (4) Core records
the returned movement; (5) a separate approved rule corrects a loss or liability. No dispute outcome alone is proof of returned money. Today
Payment has no fact kind for a returned movement, a `won` after a `lost` stays a `terminal_contradiction` conflict, and nothing reduces a
cumulative loss, write-off, obligation or `FinancialLoss` (S0-C10 item 9). No reversal fact or correction is authorized.

**Preserved.** S0-C14 item 17 (real-money blocker); F-29 **LOCKED**; R3-F2 **OPEN**; DO-75, DO-76, DO-77 and F-26 **OPEN**; FDR-08 v1
unchanged; every other FDR entry unchanged.

#### 7.2.8 FDR-09 v1: fee-accounting definition framework (approved as a DEFINITION ONLY, 2026-11-12)

**Approval.** FDR-09 `v1`, approved by the Owner on 2026-11-12 (same GO as §7.2.7), **as a definition-only fee-accounting framework**. The
`v0` row in §7.2.2 is kept as the earlier version.

**Explicitly NOT approved.** No fee-accounting model, fee-record schema, ownership model, journal, ledger, database uniqueness or idempotency
key; no fee amount, recognition of income or correction; no currency conversion. Option D below is **not** a permanent accounting policy.

| Fee component | Current state (recorded facts only) |
|---|---|
| Provider processing fees | S0 §1.1 states "Nawara absorbs provider fees"; no amount is recorded anywhere (DO-35) |
| Chargeback fees | No rule and no record (DO-35) |
| Organization cash fees | Held as assistance terms (`assistance_request`: fee amount, fee proposal, fee-cap versions); collected in cash by the Organization; never part of the electronic settlement (E-11). Whether the Organization holds or earns it is not recorded (DO-36) |
| Fee refunds | The Organization fee is part of the full-cash `cash_return_obligation` (base and fee) opened by an assisted refund (R6D-2), never netted against the electronic base refund |
| Reversals and corrections | None exist for fees |
| Gross versus net provider reporting | Unknown: facts carry the amount the provider states; whether a real provider reports net of fees is unknown until real-provider evidence (FDR-10) |
| Currency provenance | Amounts in minor units of one currency per Platform; no rate is ever applied (S0-C12 item 8); mismatched refunds are blocked (DO-73) |
| Double-counting risks (identified, not resolved) | A separate fee beside an amount already net of it; the Organization fee counted both in the cash-return obligation and as income; a chargeback fee inside the chargeback amount and again as a line; netting the base refund against the cash obligation |

**Principles (approved as framework principles).**

1. No fee amount is inferred without an approved evidence or contractual basis.
2. Fee components stay distinguishable from principal.
3. Each fee amount has an unambiguous source of truth and provenance.
4. An assistance fee term is not automatically recognized income.
5. Future corrections require an approved append-only model.
6. No currency conversion without an approved FDR-11 policy.

**Fee-model options (alternatives only; none selected).** **A** append-only fee facts owned by Payment, per transaction; **B** fee records
from provider statements (DO-37); **C** future accounting-ledger entries. They may complement each other: A and B are evidence at two
granularities (B can verify A, or be the only source for a statement-only provider), and C records consequences derived from evidence (A, B
or Billing terms) and never replaces it.

**Option D: CURRENT INTERIM LIMITATION ONLY.** Principal-based movement accounting exists (FC-5); comprehensive fee accounting does not. This
records today's state; it is not an approved permanent policy.

**Dependencies.** FDR-10 (provider fee and gross-or-net reporting, statements), FDR-11 (currency), F-26 (reversals of fees with their
movement), the business inputs of §7.2.7, and the future accounting service (`financial-architecture` §9, Stage 5).

#### 7.2.9 FDR-10 v1: provider-evidence definition framework (approved as a DEFINITION ONLY, 2026-11-12)

**Approval.** FDR-10 `v1`, approved by the Owner on 2026-11-12 ("OWNER GO: FDR-10 v1 AND FDR-11 v1 DEFINITION ADOPTION", on `main` at
`2ce23ea`), **as a definition-only provider-evidence framework**. The `v0` row in §7.2.2 is kept as the earlier version.

**Explicitly NOT approved.** No real-provider financial policy, adapter, provider activation, matching or association authority (F-29 stays
**LOCKED**), reversal fact or loss correction (F-26 stays **OPEN**), statement ingestion, settlement or financial effect. No real-provider
activation follows from this approval.

**Evidence concepts.** FDR-10 E1 to E4 are evidence or verification concepts; FDR-10 E5 is a financial-processing **consequence**, not a
higher level of evidence quality. E3, E4 and E5 do not form an automatic progression.

| Concept | Meaning | Core today (development and simulation; `liveMode = false`) |
|---|---|---|
| FDR-10 E1 Provider assertion | Anything a provider states | Webhook bodies; one whose signature fails is refused (401) and nothing is stored |
| FDR-10 E2 Authenticated provider event or status observation | An assertion authenticated by signature or by an authenticated status read | Payment's provider facts (`capture`, `refund`, `chargeback`; FC-1, recorded before processing, V-2), dispute observations, preserved conflicts, quarantined evidence (S0-C12 item 16) |
| FDR-10 E3 Evidence supporting an actual money movement | Evidence that the money really moved | None beyond E2: no real provider; no statement |
| FDR-10 E4 Reconciliation against provider statements | Agreement with the provider's statements | None (DO-37) |
| FDR-10 E5 Core financial effect derived from approved evidence | Balances, allocations, losses, obligations, reversals derived from evidence under approved rules | FC-5 balances and the S6 effects, from E2 facts of the simulation and test providers under the currently authorized rules |

**Safety rules FDR-10 V1 to V7 (definition only).**

- **V1** No evidence concept automatically proves another; a provider assertion is not necessarily movement evidence.
- **V2** Authenticated events may support the existing simulation and test effects under the currently authorized rules; real-provider
  effects require separate adapter certification and the authorization of blockers B1 to B8 (S0 §1.5 S0-C12 item 19).
- **V3** Provider capabilities (for example `partialRefunds`, `notFoundIsAuthoritative`, `refundReferenceScope`) must be declared and
  certified; none is implied.
- **V4** A dispute outcome never independently proves a returned-money movement. **A won dispute does not by itself prove that funds were
  restored** (S0-C10 item 9). No reversal or loss correction is authorized.
- **V5** Unmatched and quarantined evidence remains financially inert.
- **V6** Contradictions are preserved, never overwritten (a terminal dispute outcome is never replaced; conflicts are kept).
- **V7** No real-provider activation follows from FDR-10 approval.

**Existing enforced rules (unchanged).** A fact is unique per provider and provider transaction id, immutable, and recorded on its own before
any processing (FC-1, V-2); each capture is its own fact (S0-C12 item 14). A matched refund fact names its attempt exactly when it names its
payment (Payment `0021`); an unmatched fact has no financial effect and is associated only by an append-only association (F-29 LOCKED). Only
`succeeded` and a provider-confirmed `failed` are definitive; `notFound` never proves a failure unless the adapter declares
`notFoundIsAuthoritative`. A `lost` dispute moves no money; only a verified `chargeback` fact does. Invalid currency or amount shapes are
quarantined and their acknowledgement means "held", never "processed" (S0-C12 item 16); a missing amount or an unparseable authenticated body
is an unresolved risk (S0-C12 item 18).

**Dependencies (all OPEN).**

- *Provider-reference scope (R3 O-1).* Only an adapter that explicitly declares `refundReferenceScope: 'provider'` (today the simulation
  adapter) is compared; any other reads `unknown` (S0 §1.5 R3 point 2). A real adapter's contract is undecided.
- *Gross and net amounts.* Facts carry the amount the provider states; whether a real provider reports net of fees is unknown (FDR-09).
- *Partial refunds.* `partialRefunds` is a capability flag only; real partial-refund and partial-capture semantics are undecided (FDR-05, B2).
- *Statements (DO-37).* No statement input exists; E4 is not available.
- *Authorization anomalies (DO-76).* A refund fact of a known attempt without a refund authorization stays blocked and Owner-visible.
- *Reversals (F-26).* No fact kind exists for a returned movement.
- *Certification (B1 to B8).* S0-C12 item 19; with Payment SDD O-1 (provider contracts) and O-3 (settlement).

**Certification prerequisites (before any real-provider evidence counts; separately authorized).** Per provider: contract documentation;
sandbox evidence for each fact kind, partial refunds, reversals and statements; negative controls (forged signature, reused reference, wrong
currency, unmatched fact); and B1 to B8 each authorized and certified.

#### 7.2.10 FDR-11 v1: currency-evidence definition framework (approved as a DEFINITION ONLY, 2026-11-12)

**Approval.** FDR-11 `v1`, approved by the Owner on 2026-11-12 (same GO as §7.2.9), **as a definition-only currency-evidence framework**.
The `v0` row in §7.2.2 is kept as the earlier version.

**Explicitly NOT approved.** No new currency, conversion, exchange rate, rate source, rounding rule, FX accounting, aggregation or financial
effect.

**Topics covered (definitions only).** Currency identity; the minor-unit exponent and its provenance; provider amount encoding and scale;
currency-mismatch handling; provider settlement currency; rate evidence and its timestamp; rounding provenance; FX differences; fee currencies
(FDR-09); cross-currency aggregation restrictions.

**Safety principles FDR-11 C1 to C6 (definition only).**

- **C1** An amount is meaningful only with its currency and the provenance of its exponent.
- **C2** Amounts in different currencies are never summed or netted.
- **C3** No conversion without an approved rate source, rate timestamp and rounding rule, each recorded with any result.
- **C4** A mismatch is never resolved silently; the provider-stated original figures stay preserved.
- **C5** Unmatched and quarantined currency evidence has no financial effect.
- **C6** A fee's currency is its own evidence, never assumed to be the principal's.

**Current behavior (preserved, unchanged).** Billing's `currency` table (Billing `0001`) is the only place an exponent lives (TND, exponent 3)
and an exponent never changes (BI-21). Amounts and currencies are recorded exactly; never converted, rounded or normalized; no exchange rate
is ever applied, inferred or assumed (S0-C12 item 8). One currency per Platform (`billing_platform`) is **current behavior, not a permanent
policy**. A currency-mismatched refund fact stays blocked, its figures never truncated or converted (DO-73, U-4); a refund of an ineligible
currency is refused (S0-C12 item 17); invalid currency shapes are quarantined (S0-C12 item 16); an automatic loss effect needs the loss in
its capture's currency (S0-C10 item 3); refunds in another currency need adapter support or fail closed (B6).

*Correction note (2026-11-13, non-retroactive; the approved FDR-11 v1 text above is kept as approved).* The first sentence above is inaccurate:
Billing's `currency` table is the only place an exponent lives **within Billing**. Payment has its own reference table with exponents (Payment
`0001`: TND 3, USD 2, EUR 2; Billing `0001` seeds TND 3), so there are two exponent sources and no shared one (diagram workshop DO-18). FDR-11 C1
(exponent provenance) applies to each service's own table; this note changes no rule, behavior or approval.

**Dependencies (all OPEN).** Supported currencies beyond TND (Billing SDD B-005; Payment SDD O-10); provider settlement currencies (Payment
SDD O-3); rate source and authority; FX accounting (a future accounting service); fee currencies (FDR-09); provider currency evidence
(FDR-10).

**Certification prerequisites (before any conversion or multi-currency behavior counts; separately authorized).** Mismatch negative controls,
aggregation-refusal tests, and recorded rate provenance.

#### 7.2.11 Identifier namespace note (2026-11-12; non-retroactive; no historical decision renamed or rewritten)

Several short identifiers recur with different meanings. FDR entries cite them qualified:

| Qualified citation | Meaning | Source |
|---|---|---|
| R3 O-1 | Real-provider refund-reference scope (open decision) | S0 §1.5 R3 point 2 |
| S0-C12 O-1, O-2 | The Owner's S0-C12 decisions (O-2: quarantined evidence, a documented limitation and blocker B4) | S0 §1.5 S0-C12 |
| S0-C10 O-1 to O-5 | The Owner's S0-C10 implementation decisions | S0 §1.5 S0-C10 item 16 |
| Freeze O-2 fact-owner finding | The fact owner of a contested verified refund fact (implemented as O-2) | S0 §1.5 DO-74 point 10; O-2 entry |
| Payment SDD O-1, O-2, O-3 | Provider contracts; merchant of record; settlement, custody, timing, currencies | `docs/sdd/payment-service.md` open decisions |
| FDR-01 L1 to L6 | FDR-01 analytical stages (unrelated to the late-settlement rules L-1 to L-6 and to ADR-0060 / S0-C11 L2, L3) | §7.2.7 |
| FDR-10 E1 to E5; FDR-10 V1 to V7 | FDR-10 evidence concepts and safety rules (unrelated to the V-n rules and to DO-75 V1 to V3) | §7.2.9 |
| FDR-11 C1 to C6 | FDR-11 safety principles (unrelated to S0-C14's C1 to C15 and to ADR-0035's C1 to C4) | §7.2.10 |

## 8. Gates and dependencies

The gates are those of the [roadmap](./core-v2-s-execution-roadmap.md) §7; this register adds only the open decisions of §7 above.

| Stage | Register entries | Open decisions | Roadmap gates |
|---|---|---|---|
| S1 | EVT-01, EVT-04, EVT-07 to EVT-09 | OD-15, OD-BRK (not blocking S1d); S0-C6: OD-BRK does not block S1e either, whose enforcement is its residual control | G-1, C-4 (before enforcement) |
| S2-Auth | AUTH-01 to AUTH-08 | Q1 to Q9, Q11, Q12, OD-R6a | G-1, G-3, G-7 (production) |
| S2-Audit | AUD-01 to AUD-05, AUD-07 | Q5, OD-13, OD-14 | S1b, G-1 |
| S2-File | FIL-01 to FIL-07 | OD-FILE | G-1 |
| S2-Rel | REL-01 to REL-03 | none | G-1 |
| S3 | BIL-01 to BIL-12, EVT-05 | OD-01 to OD-03, OD-05, Q10, Q11 | S1, G-2 (DOC-3), DOC-5, catalog |
| S4 | PAY-01 to PAY-06, PAY-14, PAY-15, EVT-01 | OD-06, OD-08 | S1, G-2 (DOC-3), DOC-6, simulation adapter |
| S5 | BIL-13 to BIL-22, BIL-26 | OD-04, OD-07 to OD-09 | V-4 (open), V-5 (policy Owner-approved, §7.1; S5e runtime deferred until V-4 and OD-R6a) |
| S6 | BIL-23 to BIL-25, BIL-27 to BIL-35, PAY-07 to PAY-13, EVT-02, EVT-03, EVT-06 | Q1, Q2, Q8, OD-10 to OD-12, OD-FILE | S2-Auth, S2-Audit, S2-File, S3 to S5, DOC-4 |
| S7 | AUTH-09, NOT-01 | — | C-3, C-6, DG-3. Excluded from Core V2 (Owner, 2026-11-01) |
| S8 | ORG-00 (no Core V2 contract) | — | PR #319, C-5, A5.4-G1, F7. Excluded from this S-INT (Owner, 2026-11-01) |

## 9. Related documents

- [S0 architecture freeze](./core-v2-s0-architecture-freeze.md) and [S1–S8 execution roadmap](./core-v2-s-execution-roadmap.md).
- [Auth authorization receipts](./core-v2-d-a2-auth-authorization-receipts.md) (companion contract).
- ADRs: [0035](../adr/0035-financial-service-boundaries.md), [0036](../adr/0036-money-parties-and-source-references.md),
  [0044](../adr/0044-subscription-entitlement-final-model.md), [0045](../adr/0045-commercial-entitlementkind-compatibility-fields.md),
  [0046](../adr/0046-notification-service-architecture.md), [0048](../adr/0048-file-service-architecture.md),
  [0049](../adr/0049-audit-trail-architecture.md), [0050](../adr/0050-platform-administration-and-verified-human-authority.md),
  [0051](../adr/0051-release-management-and-client-compatibility.md),
  [0054](../adr/0054-localized-error-messages-and-stable-error-codes.md), [0057](../adr/0057-messaging-conventions.md),
  [0060](../adr/0060-company-platform-organization-lifecycle.md),
  [0067](../adr/0067-auth-authorization-receipts-for-owner-approved-refunds.md),
  [0068](../adr/0068-no-cash-settlement-for-nawara-sold-products.md),
  [0069](../adr/0069-verified-audit-producers-and-audit-contract-v2.md).

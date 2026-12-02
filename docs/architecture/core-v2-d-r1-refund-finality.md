# Core V2 D-R1: fail-closed refund finality

Status: **D-R1A merged (#548) and D-R1B implemented (migration `0037`, the Owner's GO of 2026-11-24, pending the Owner's merge review when written; merged in #549 (`1a7d2f0`));
both for development and simulation only.** DO-76 and OD-RLSC-1 stay OPEN. No real provider is certified; no provider is activated;
nothing here is a production change.

Source: the Owner's D-R1 direction of 2026-11-23 (Q1 to Q6). Related: S6b (PAY-07, R6B-3, R6B-4), RLSC-1 (`0033`), DO-76 S1 (`0032`),
G3 (`0034`), D-R3 (`0035`), FDR-10 (provider evidence, V3).

## 1. The problem

A `failed` refund attempt is not effective (`NOT_EFFECTIVE`, `refund_attempt_one_effective`, `refund_attempt_one_effective_capture`).
A fresh Owner receipt then authorizes a replacement. If the provider later pays the first attempt anyway, two refunds of one capture
move money (the RLSC-1 P5 and P6 reproductions). An existing `failed` status is not proof that no later success is possible. Only a
provider guarantee can establish that, and none is certified.

## 2. Part A: architecture

1. **Authoritative source of capabilities.** One reviewed registry in code:
   `apps/payment-service/src/providers/refund-capabilities.ts` (`REFUND_CAPABILITY_CERTIFICATES`).
   - A change to it is a pull request that the Owner merges.
   - An adapter only references certificates (`ProviderCapabilities.refundCapabilityCertificates`), so it can never certify itself.
   - There is no environment variable, database row or runtime path that grants a capability.
2. **Provenance, versioning and revocation.** Each certificate has:
   - an id and an integer version; a changed grant or basis is a new version, never an edit;
   - the provider id it applies to (never transferable) and a scope (`simulation` or `provider`);
   - an issue instant, and an expiry (mandatory for `provider` scope);
   - the authorization, the documentary basis and the verified adapter mapping;
   - a SHA-256 content fingerprint.

   `REFUND_CAPABILITY_REVOCATIONS` lists revoked id and version pairs. A revocation is permanent, and a malformed revocation still
   revokes.
3. **Historical attempts.** A finality decision must name the certificate, version and fingerprint it was made under
   (`refund_attempt_failure_finality`, D-R1B). Every `failed` row from before `0037` has no such record, so it is never final
   (`failureFinalityOf(null)` gives `no_finality_record`). Certification is never applied retroactively to history.
4. **Failed-attempt transitions** (unchanged in D-R1A; D-R1B refuses the second one for an attempt with its own refund fact, OD-DR1-1):
   - a definitive dispatch refusal (`RefundWorker.dispatch`, `rejected`) gives `failed`;
   - a provider-confirmed failure of an in-flight attempt (`RefundEvidenceService.applyStatus`) gives `failed`;
   - a verified success of a `failed` attempt gives `discrepancy`, or the RLSC-1 escalation while another attempt is effective.
5. **Effective-attempt unique indexes** (`0017`, `0022`) count every status except `authorization_expired`, `authorization_refused` and
   `failed`. D-R1B makes an uncertified `failed` attempt count as potentially effective for new attempts (§4). The indexes
   themselves cannot do that, because a `failed` attempt that later becomes `discrepancy` must stay representable.
6. **Capture-level evidence guard.** `refund_capture_has_evidence` (`0022`) refuses a new attempt or dispatch once the capture has refund
   evidence. It does not see an attempt that may still pay but has no evidence yet. D-R1B closes that gap.
7. **Concurrency and transactions.** Every attempt insert takes the payment row lock first (`0017`). The dispatch transition holds the
   payment's refund-dispatch advisory lock exclusively, and refund-fact writers hold it shared (`0032`). D-R1B's guard runs inside the
   insert trigger under the same payment row lock, so two workers or requests cannot both pass it.
8. **Missing capability data.** Every refusal reason is `certified: false`:
   - `not_declared`, `unknown_certificate`, `version_mismatch`, `duplicate_certificate`, `malformed_certificate`;
   - `provider_mismatch`, `simulation_scope_outside_simulation`;
   - `not_yet_valid`, `expired`, `revoked`, `not_granted`, `ambiguous`.

   An unreadable database time also certifies nothing.
9. **Escalation and Audit contracts.** Two additive kinds of `refund_safety.escalated`, in the same version, following G3's precedent
   (§3). There is no new action, so the topic grants are unchanged.
10. **Rollout.**
    - Production has no refund-capable provider and no certificate, so every evaluation there is `certified: false`.
    - The simulation's references are honoured only for provider id `simulation` in a non-production simulation environment.
    - The registry holds no `provider`-scope certificate.
    - A provider configuration change or certificate removal takes effect at the next evaluation, including for existing records.

**What a finality capability must guarantee.** No later success is possible for that attempt's key, amount and observed failure kind
(`dispatch_rejected`, `provider_failed`). A fresh status read alone never establishes this.

## 3. D-R1A: the foundation (implemented, development and simulation only)

*As merged in #548. D-R1B (§4) has since changed replacement eligibility and, under OD-DR1-1, the last transition of Q4.*

**Not changed by D-R1A:** replacement eligibility, allocation, case completion, held dispatches, the first send, and every approved state
transition. D-R1A did **not** solve double refunds; E1 of `test/dr1a-refund-capabilities.e2e-spec.ts` is now the negative control.

**Capability model (Q1, Q3)** in `refund-capabilities.ts`:

| Capability | Grant | Used in D-R1A |
| --- | --- | --- |
| `terminalFailureFinality` | `observations` (`dispatch_rejected`, `provider_failed`) | No; D-R1B uses it |
| `authoritativeNotFound` | `granted` | No: refunds never act on "no record" (Rule 3) |
| `idempotencyKeyRetention` | `lifetimeMs`, or `unbounded` (simulation scope only) | Yes: same-key resend (Q5) |
| `cancellation` | `granted` | No |
| `statusAuthority` | `webhook`, `statusRead` | No: conflicting observations are always preserved, never ranked |

**Simulation certificates (Q6):**
- `simulation-refund-contract` v1 grants unbounded key retention and both authenticated channels. Its basis is the append-only
  `simulation_refund_dispatch` table (`0017`). The simulation always references it, so R6B-4 is unchanged.
- `simulation-refund-failure-finality` v1 models terminal failure finality. It is referenced only with
  `PAYMENT_SIMULATION_REFUND_FAILURE_FINALITY=true`, which is refused without the simulation provider. Nothing reads it in D-R1A.

**Q4 conflict preservation (migration `0036`, kind `failure_after_refund_evidence`):**
- **When:** a provider-confirmed failure (a status read, a verified webhook, or a definitive dispatch refusal that races a
  success) arrives for an attempt that already has its own verified refund fact. The attempt is in flight, `succeeded`,
  `discrepancy`, or `failed` with a late verified success already kept by RLSC-1 or D-R3.
- **What is kept:** the failure is recorded once per attempt, before any transition, with its bounded code (`observedFailureCode`),
  its derived status and its audit intent. The fact is never touched.
- **What is unchanged:** the approved transitions.
  - A `succeeded` or `discrepancy` attempt stays as it is.
  - An in-flight attempt still becomes `failed`, and D-R3 then decides its fact.

  **Whether that last transition should be refused is an open Owner decision (§6, OD-DR1-1).**

**Q5 retry safeguard (kind `idempotency_retention_unproven`):**
- **Rule:** the worker sends an attempt's key again (`dispatching` after a crash, or `unknown` answered "no record") only while
  `idempotencyKeyRetention` is certified. The window is measured in database time from `authorizedAt`, which is no later than the first
  send.
- **Otherwise:** nothing is sent and the attempt stays unresolved. One escalation is kept per attempt (no fact; status `dispatching` or
  `unknown`), and the provider's status is still read and applied.
- **What it is not:** never a new key, a failure, a hold or a release. The first send from `authorized` is unchanged.

**Limit (closed by D-R1D, §4b):** a definitive dispatch refusal whose decision transaction failed after a concurrent success used to be only logged
(OD-DR1-6). It is now stored before the decision and applied by recovery (C9 is a positive test).

**Visibility:** both kinds appear in the Owner-only PAY-12 `refund_safety_escalation`. The detail carries `observedFailureCode` or
`authorizedAt`.

**Database guard (`0036`):**
- Two branches are added to the escalation insert guard; its four existing branches are textually unchanged.
- The existing kinds keep their shapes. `observedFailureCode` belongs to `failure_after_refund_evidence` only, and `factId` is null
  exactly for `dispatch_stalled` and `idempotency_retention_unproven`.
- The escalation table stays append-only. No row is rewritten and nothing is backfilled.

## 4. D-R1B: the replacement guard (implemented, development and simulation only)

**Invariant.** No replacement attempt is created or sent while another attempt of the same payment or capture could still move funds
enough to cause an unauthorized excess.

**Database contract (migration `0037`).** It is additive. No existing guard, index, row or allocation rule is edited, and nothing is
backfilled.

1. **`refund_capability_certificate`: the mirror of the code registry.**
   - Each row stores the certificate's canonical content. The fingerprint is re-computed from that content by a CHECK, and the id,
     version, provider, scope, window and covered observations are bound to it.
   - A CHECK allows the `simulation` provider and scope only. A real provider needs another reviewed migration that changes it.
   - Two certificates are seeded, exactly the code registry. A test compares them both ways (T1).
2. **`refund_capability_revocation`:** one permanent row per certificate version. A row ends that version at once.
3. **`refund_attempt_failure_finality`: at most one row per attempt.**
   - It names the attempt, its key (the attempt id), the observation and its source (`dispatch_response`, `status_check`, or `webhook`
     with the stored notification), the failure code and the exact certificate (id, version, fingerprint and provider, by foreign key).
   - Accepted only while the attempt is in flight. A deferred check then requires the same transaction to commit it as `failed` with that
     code, so an attempt that already failed (all history) can never be given one.
   - Refused when the certificate is not in force for that provider and observation, or the capture has refund evidence. Payment, capture,
     provider, key and time are derived, never taken from the caller.
   - When a claim is not admissible, the application records the failure without finality. A failure observation is never lost over it.
4. **`refund_attempt_may_still_pay`.** Everything may still pay except `authorization_expired`, `authorization_refused`, and a `failed`
   attempt for which all of these hold at this instant:
   - its finality row's certificate is registered, inside its window and not revoked;
   - it has no refund fact of its own;
   - no refund fact exists under its exact provider reference, whoever that fact is bound to. Such a fact is ambiguous and therefore not
     final. It is read only and attributes nothing (F-29 stays locked).
5. **The guard** (`refund_attempt_22_...` after insert, `refund_attempt_09b_...` at `authorized` to `dispatching`). It refuses
   (`23514`, `refund_attempt_prior_may_still_pay`) while any other attempt of the same capture may still pay, or, for an ordinary attempt,
   any other ordinary attempt of the payment. The two one-effective indexes still answer first for an effective attempt, unchanged.
6. **The last capture.** R6H-5 lets a second capture of the settling attempt be refunded only while another stays unrefunded. It used to
   count a capture whose refund attempt had failed as unrefunded. A failed attempt that may still pay no longer counts
   (`refund_attempt_last_capture_may_still_pay`).
7. **OD-DR1-1.** An attempt with its own verified refund fact never moves to `failed` (`refund_attempt_failed_after_refund_fact`).

**Application layer** (`RefundFinalityService`). It decides the same question a second time against the code registry and the adapter's
declaration (`failureFinalityOf`). An attempt is out of the way only if both layers say so.
- It also treats R3's `notification_pending` and `unknown` evidence states as not final.
- It runs at admission (refused as the existing `refund_in_progress`), at the dispatch, and before every same-key resend.
- A blocked `authorized` attempt stays `authorized`. Nothing is sent, released or reassigned, and it is re-evaluated later.
- The R6H-5 capture read reports such money as `in_progress`, so Billing does not open a case Payment would refuse.

**Lock order (always this order, all transaction-scoped):**
1. the payment's refund-dispatch advisory lock (dispatch only, `0032`);
2. the payment row;
3. the attempt row;
4. the capability advisory lock, last: shared for finality inserts, attempt inserts and dispatches; exclusive for writers of the two
   mirror tables.

A mirror writer takes no payment or attempt lock, so there is no cycle. A revocation transaction must do nothing else. Each guard reads
after its locks, in a new READ COMMITTED snapshot, and judges validity at `clock_timestamp()`. Any other isolation level is refused
(`refund_finality_isolation`).

| Race | Outcome |
| --- | --- |
| Revocation first, then a replacement insert or a dispatch | It waits, then is refused. |
| Replacement insert first, then a revocation | The revocation waits. The attempt is then refused at its dispatch. |
| Dispatch first, then a revocation | The revocation waits for `dispatching` to commit. The send is not recalled, and any resend is withheld. |
| Revocation first, then a failure being recorded | The failure is kept without finality. |
| Failure report and success report | The fact's foreign key takes KEY SHARE on the attempt row; the move to `failed` takes FOR UPDATE, so it sees the fact. |

**Boundary.** The database decides before `dispatching` commits, and the provider is called after that. A revocation that commits later
cannot recall the call. Money that the provider has not reported to Payment is visible to no rule.

**Supersession (explicit).** None is implied. Evidence belongs to the exact version it was recorded under and is never re-read under
another. A newer version neither ends nor rescues nor widens it. Ending it takes a revocation of that version, in the database and in
code. The adapter must still declare the same certificate id, so withdrawing the declaration also refuses.

**Privileges.** The migrator owns the tables and functions. The runtime role has SELECT on the two mirror tables, and SELECT and INSERT on
the finality table; every other privilege is revoked. All functions are SECURITY INVOKER with `search_path = pg_catalog, public, pg_temp`.
The runtime role is trusted for what the provider answered, as for every provider fact, but never for what a certificate says. An owner
or superuser who can disable a trigger can bypass these rules.

**Case coverage:**

| Case | Behaviour |
| --- | --- |
| Uncertified `failed` (every historical row; any real provider) | Blocks for ever. No elapsed time, receipt or status read releases it (Q2). |
| Certified simulation failure, declared and in force | The existing, separately authorized replacement is permitted (a fresh Owner receipt is still needed). |
| Expired, revoked, changed or withdrawn certificate | Blocks again at the next insert, dispatch or resend. The evidence row stays. |
| Success, then failure | Success and fact stand. The failure is kept (Q4). Never `failed`, and its key is not sent again. |
| Failure, then late success | Both are kept (S6b, RLSC-1, D-R3, unchanged). The late fact makes the attempt not final. |
| Exception path | None (OD-DR1-5 NO-GO). |

**Limits, recorded:**
- OD-DR1-6: closed for development and simulation by D-R1D (§4b): the dispatch answer is stored before its decision. A database outage between
  the provider call and that write still leaves an UNKNOWN outcome (inherent: the call is not atomic with the database).
- An `authorized` replacement blocked at its dispatch is visible in the logs (`refund_dispatch_blocked`) and as an `authorized` attempt.
  It has no escalation kind of its own.
- An in-flight attempt with its own fact whose success report never arrives again stays in flight, escalated and blocking.
- Billing's own reading of a `failed` attempt as dead (S0-C14, R3) is unchanged; R3-F2 stays OPEN.

**Tests:** `test/dr1b-replacement-guard.e2e-spec.ts` (two instances as the runtime role), `refund-capabilities.spec.ts`,
`db/tests/invariants.sql`, and the `0037` history section of `db/tests/run.sh`. Suites whose scenarios replace a failed attempt declare
the simulation's modelled finality explicitly.

## 4a. D-R1C: the dispatch-blocked escalation (implemented, development and simulation only)

The Owner's GO of 2026-11-24 (Q5, Q6), migration `0038`. ESCALATION ONLY. Nothing is sent, released, certified or reallocated, and no replacement,
finality, allocation, case or hold rule changes.

- **When:** the refund worker's dispatch transaction refuses an `authorized`, not held, attempt under D-R1B
  (`RefundFinalityService.dispatchRefusal`). In that SAME transaction it writes one `dispatch_blocked` `refund_safety_escalation` per attempt and
  cause, with its `refund_safety.escalated` audit intent. That transaction calls no provider, so a failure rolls everything back: the attempt stays
  `authorized` (the refusal stands) and the next pass decides and escalates again.
- **Causes** (`blockingCause`), each the exact D-R1B decision path; the blocker is in `competingAttemptId`, with its status:

| Cause | `causeBasis` | D-R1B path | What the database checks |
| --- | --- | --- | --- |
| `prior_may_still_pay` | `database_verified` | `0037`'s refusal is the prior check | It recomputes the refusal (exactly this cause) and that the blocker, in scope, may still pay |
| `last_capture_may_still_pay` | `database_verified` | `0037`'s refusal is the last-capture check | Same, for a failed attempt on a sibling capture of the settling attempt |
| `prior_registry_not_final` | `producer_derived` | the code registry no longer certifies the blocker's finality | Scope only, and that the blocker is `failed` |
| `last_capture_registry_not_final` | `producer_derived` | the same, on the sibling capture | Scope only, and `failed` |
| `prior_evidence_unresolved` | `producer_derived` | R3 evidence under the blocker is `notification_pending` or `unknown` | Scope only, and `failed` |
| `last_capture_evidence_unresolved` | `producer_derived` | the same, on the sibling capture | Scope only, and `failed` |

  A `producer_derived` row is the Payment worker's own decision: the database cannot recompute it, and the row permits nothing. `blockingReason` is
  the producer's bounded reason code.
- **Derived, never taken from the caller:** payment, Company, capture, both statuses and `causeBasis`.
- **Lock order:** the dispatch lock, payment, attempt (the caller), then the capability lock shared (the guard), as in `0037`.
- **Exit:** the existing exit table and `refund_safety.state_exited`, once, when the attempt is no longer `authorized` (observed by the existing sweep).
  An exit is an observation only: never provider finality, settlement, financial resolution or release.
- **Visibility:** the Owner-only PAY-12 `refund_safety_escalation` item adds `blockingCause`, `causeBasis`, `blockingReason` and `exit`.
- **Audit:** one more value of the existing `kind` field of `refund_safety.escalated` and `refund_safety.state_exited` (same version). No new action
  or field; the topic grants are unchanged.
- **Unchanged:** a held attempt (DO-76) is never escalated this way; a dispatch D-R1B permits writes nothing.

## 4b. D-R1D: durable dispatch responses (implemented, development and simulation only)

The Owner's conditional GO of 2026-11-28 (OD-DR1-6; Q1, Q2 of 2026-11-24), migration `0039`. EVIDENCE ONLY: no new send, no replacement
eligibility, no finality rule, no release, no allocation change. Three append-only tables; the runtime role may insert and read them, nothing else.

| Table | Written | Holds | Never |
| --- | --- | --- | --- |
| `refund_dispatch_send` | before each provider call: in the `authorized` -> `dispatching` transaction (`first_send`, once), or before a same-key resend the existing D-R1A rule permits (`same_key_resend`, while `dispatching` or `unknown`) | the attempt, its own payment, provider and key (checked), a derived send number and database time | proof that the provider received the call |
| `refund_dispatch_observation` | after the call, in its OWN transaction, before any decision (bounded retries with the same send) | one per send: `accepted` (with the provider reference), `rejected` (with the bounded code), `ambiguous` or `transport_error` (the call threw); a derived digest and database time | overwritten: a repeat of the same answer is idempotent; a different answer for the same send is logged and the stored one kept |
| `refund_dispatch_application` | in the deciding transaction, under the payment and attempt locks | once per observation: `transitioned` (to the status the classification names), `preserved_contradiction` (D-R1A) or `no_effect`; the statuses before and after (after checked); `appliedBy` | written twice (primary key) |

- **Decision:** exactly the approved dispatch logic (accepted -> `submitted`; rejected -> D-R1A preservation, OD-DR1-1, else `failed`;
  ambiguous or transport error -> `unknown` while `dispatching`), now applied to the STORED answer, with its application row.
- **Finality (Q1):** a new `dispatch_response` finality must name the attempt's own `rejected` observation with the same code, and at commit that
  observation must have been applied by the dispatch as the transition to `failed`. 0037's certificate, fingerprint, revocation and evidence rules
  are unchanged and still apply. Existing finality rows keep a NULL observation (no backfill).
- **Recovery** (since D-R1E the separate recovery process, below): each pass applies stored answers no transaction applied, once they are older than
  `PAYMENT_REFUND_RESPONSE_RECOVERY_AFTER_MS` (default 30 s; 1 s to 1 h): the same decision with `appliedBy = recovery`, WITHOUT calling the
  provider and WITHOUT recording finality (a recovered rejection is an uncertified failure, which D-R1B treats as possibly payable). Two instances
  apply it once (attempt lock, primary key). While an attempt has a stored answer not yet applied, it is not worked at all (no resend, no status
  read) until that answer is applied.
- **Owner visibility** (PAY-12, Owner only, Company-scoped through the payment; read-only), after `PAYMENT_REFUND_RESPONSE_ITEM_AFTER_MINUTES`
  (default 15; 1 to 1440): `refund_dispatch_send_unobserved` (a send with no stored answer: outcome UNKNOWN; the attempt's current status beside it;
  never inferred from it) and `refund_dispatch_response_unapplied` (a stored answer not yet applied). Neither window establishes provider finality
  or authorizes another dispatch (Q2).
- **The external-call boundary (limit, recorded):** the provider call is not atomic with the database. A crash or database outage after the call and
  before the observation commits leaves a send with no answer: UNKNOWN, Owner-visible, resolved only by the existing status reads (and, where D-R1A
  permits, the same-key resend). The in-memory answer survives only in the `refund_dispatch_response_unrecorded` error log.
- **Recovery authority (D-R1E, `0040`, the A1 correction):** under 0039 alone `appliedBy` was the worker's label, and a recovery mislabelled
  `dispatch` recorded certified finality (reproduced on main e03295e). Since `0040` recovery is a SEPARATE process
  (`npm run refund-recovery`, `cli/refund-response-recovery.ts`) connected ONLY as the separate recovery role (`payment_refund_recovery`), which
  has no INSERT on `refund_attempt_failure_finality`, `refund_dispatch_send` or `refund_dispatch_observation`. The database DERIVES `appliedBy`
  from the connected role's authority (`dispatch` only for a role that can record finality) and refuses a different value or a switched role.
  `payment_grant_refund_recovery(role)` refuses any role with that authority (column-level grants included), the schema owner, a superuser and any
  member of another role, and REGISTERS the role (`refund_recovery_role`, owner-written, append-only). A registered recovery role, as the current or
  the session role, is refused every insert into the finality (any source), send and answer tables and is always `recovery`, whatever it is granted
  later: its identity decides, not its privileges (Codex round 1, P1 and P2). No SECURITY DEFINER function exists.
  What a recovery session may write is bound to stored evidence (migration `0041`; the Owner's F1-F6 GO of 2026-11-28, after PR #553 merged `0040`):
  - **F2:** an attempt changes only by a status transition, with that transition's own columns at database time, matched at commit by its own
    recovery application of a stored answer of that attempt, provider and key (failure code and provider reference included).
  - **F3, both roles:** an application's effect must be the one the approved decision gives. A false `no_effect` cannot hide an applicable
    answer, and `preserved_contradiction` needs the attempt's own verified refund fact and its D-R1A row.
  - **F1:** its outbox rows are only the two audit intents of its decision (`audit.refund_attempt.failed`, `audit.refund_safety.escalated`). Each is
    byte-exact to the payload the database derives from the stored rows, unpublished, at database time, one per resource per transaction, and its
    decision must commit with it. No other event is accepted, never `payment.succeeded` or `refund.case_completed`. The deterministic event id is
    not recomputed: core PostgreSQL has no SHA-1.
  - **F4:** it never updates a payment and never writes `workAfter`.
  - **Ownership and both directions (Codex round 3):**
    - "This transaction" is proven by the row's own `xmin`, never by a time comparison.
    - A recovered failure must write its audit intent, and a new D-R1A escalation must write its own, with the stored answer's code.
    - A `transitioned` application needs the attempt row updated by the same transaction; this holds for both roles.
    - Whatever a recovery session is granted later, it never updates, deletes or truncates an outbox row.
  - **Codex review of b954a3e (PR #554):**
    - Every row a recovery session writes must belong to the top-level transaction, so a savepoint cannot hide a duplicate.
    - A login that switched INTO a recovery role writes nothing; the refusal is at write time, so `RESET ROLE` before commit gains nothing.
    - Recovery is recognised by membership of a registered role, so a different login that merely inherits it gets every recovery check
      (Codex review of af43237). Superusers are excluded; they are trusted, as recorded.
    - Each recovery write is noted at write time, by trigger only, in the append-only `refund_recovery_write` (top-level transaction id). The
      commit checks then run whatever membership remains at commit (Codex review of b469c75).
    - A `transitioned` application must name a real status change of the same transaction, with the same from and to. The change is recorded by
      trigger in the append-only `refund_attempt_status_change`, which nothing else may write. This holds for both roles.
    - One status change backs exactly one `transitioned` application per attempt and transaction, so a second answer cannot reuse it
      (Codex review of 14b2cbb). Every application row, of either role, must also belong to the top-level transaction (Codex review of 80e944f).
  - Operations: [`docs/runbooks/refund-response-recovery.md`](../runbooks/refund-response-recovery.md). The recovery process refuses to start as such a role. The Payment service no longer runs recovery.
  Remaining trust: the runtime role (the service that made the provider call) keeps the authority D-R1B gave it.

| Crash point | Durable state | Result |
| --- | --- | --- |
| Before the send commits | nothing | not sent; the next pass sends once |
| After the send, before the call | send, no answer | UNKNOWN item; existing status read or certified same-key resend |
| After the call, before the answer commits | send, no answer | UNKNOWN (the boundary above) |
| After the answer, before its application | answer | nothing else happens to the attempt; recovery applies it once, no provider call |
| The decision transaction fails | answer | recovery applies it (C9 is now a positive test) |
| Two instances recover | answer | applied once |
| A verified success races the answer | fact and answer | `preserved_contradiction` (D-R1A); the success stands |
| Two sends, different answers | two answers | both kept, applied in order |

**Tests:** `test/dr1d-durable-dispatch-responses.e2e-spec.ts` (two instances as the runtime role), the rewritten C9 of
`test/dr1a-refund-capabilities.e2e-spec.ts`, and the `0039` history section of `db/tests/run.sh`.

## 4c. R3-F2: PAY-08 finality visibility and refusal detail (implemented, development and simulation only; contract only)

The Owner's GO of 2026-11-28 (design Revision 3), migration `0042`. No decision of Payment or Billing reads either field. Billing's chargeback-effect
eligibility is unchanged (NO-GO), and so are D-R1B, D-R1C and D-R1D/E.

- **PAY-08 `failedAttemptEvidence[]`** (producer only, failed attempts only) gains `finality` (`certified_final` | `not_final`) and `finalityBasis`.
  - **When computed:** at read time (`RefundFinalityService.finalityOf`), in a READ ONLY transaction whose first statement takes the capability lock,
    shared: no revocation can commit during the read.
  - **Which evidence:** exactly the evidence D-R1B decides with, failing closed. The first failing check is the basis:

    | Basis | Meaning |
    | --- | --- |
    | `attempt_not_failed` | the attempt is no longer `failed` |
    | `no_finality_record` | every historical, uncertified or recovered failure |
    | `finality_record_inconsistent` | the record does not match the attempt (provider or failure code) |
    | `certificate_not_in_force` | the certificate is revoked, expired or unknown |
    | `registry_not_final` | the code registry or adapter no longer grants it |
    | `evidence_unresolved` | a refund fact, or an R3 state other than `none`, under the attempt or its exact reference |
    | `database_not_final` | `refund_attempt_may_still_pay` still says it may pay |
    | `certified` | every check passed |

  - **Consistency:** the entry's `state` and its evidence check are one computation. Between statements only changes that make an attempt less final
    can commit, so a `certified_final` never comes from two disagreeing moments.
  - **Writes:** nothing is persisted.
  - **What it is:** a point-in-time statement, never an authorization.
- **`refusalDetail`** (`refund_attempt_refusal."refusalDetail"`, nullable): `prior_may_still_pay` when the blocker is a failed attempt that may still
  pay, `prior_in_flight` when it is still in flight.
  - Allowed only with `refund_in_progress` (CHECK); historical rows stay NULL.
  - Returned in the 409 body (through `PaymentExceptionFilter`, an allow-list of this one field), in PAY-08 refusal entries (`null` when absent) and on
    replay.
  - The code, its HTTP status and every other refusal are unchanged.
- **Compatibility:** Billing's current client ignores the additive fields; a contract test proves its parsed view is unchanged. A newer Billing reads
  an absent field as unknown.
- **Chargeback effects (unchanged):**
  - Option A (proceed and detect) stays the documented interim double-loss risk.
  - Option B (fail-closed waiting) is a proposal.
  - Option C (Owner risk acceptance) is deferred.

  B or C each needs a separate Owner policy GO.

### 4d. R3-F2: Billing Owner-only finality display (implemented, development and simulation only; display only)

The Owner's direction of 2026-11-29. `GET /billing/admin/reconciliation-cases/:id/payment-finality`: a read beside BIL-33's case read, under the same
controller-level `RefundOwnerGuard` and the same Company and Platform check (`ownedCase`), for the three loss case types (`chargeback_refund_overlap`,
`chargeback_effect_waiting`, `chargeback_refund_exposure`); any other case is `not_found` and asks Payment nothing.

- **Why a separate read:** the case read represents stored evidence, and R3-F1's certification requires it to read identically on every process
  and in the list. A live observation (its `observedAt` differs on every read) is kept out of it, so no existing response changes.

- **What it shows:** for each refund relay of the loss's captured movement that Billing mirrors `failed`, Payment's `finality` and `finalityBasis`.
  The observation also carries `observedAt` (Billing's clock as the read starts), `status`, `kind: current_observation` and
  `terminalFinancialFact: false`.
- **Where it comes from:** a fresh PAY-08 read on every case read, through Billing's existing service-token client (`failedAttemptFinality`), never
  stored or cached. The route stays `no-store`. No new scope; an Owner's bearer is never forwarded; Payment's producer access is unchanged.
- **Fail closed:** Payment unavailable, an older Payment, a malformed list, a missing entry or an inconsistent statement (`certified_final` without
  the `certified` basis) shows `unknown` with no basis.
- **Not read by any decision:** `refunds()`, `judgeRefundEvidence`, the reconciliation and recovery workers and every effect guard are unchanged
  and never call it. Tests show `certified_final` never releases a held effect and `not_final` never holds a clean one (Option A unchanged).
- **Scope:** this read only; the case read and the list are unchanged and make no Payment read. A foreign Owner is refused before any Payment read.

### 4e. R3-F2 B-0: certificate metadata and the Owner-only Option B impact report (implemented, development and simulation only; report only)

The Owner's GO of 2026-11-29 ("R3-F2 B-0 report-only package"). Option A stays in force; no automatic hold, guard, eligibility, Payment replacement,
dispatch, recovery or allocation behaviour changes. No migration.

- **PAY-08 (Payment, additive):** each `failedAttemptEvidence` entry also carries `certificate`: `null` when the failed attempt has no finality record
  consistent with it (every historical, uncertified or recovered failure), otherwise `{ id, version, expiresAt, status }` for the certificate that
  record names, as the database mirror states it in the same read, instant and capability lock as `finality`. `status` is `in_force`, `revoked`,
  `expired`, `not_yet_valid`, `not_covering` or `unregistered` (the record names an identity the mirror lacks); `in_force` agrees with the
  in-force check or nothing is stated, and `certified_final` additionally requires it. Never the fingerprint, content or approval reference; never
  an authorization; no decision reads it. An older Billing ignores the field.
- **Billing report:** `GET /billing/admin/option-b-impact?after=&skip=&limit=&paymentId=` under the same `RefundOwnerGuard`. For the verified Owner's
  Company (the invoice's Company seller, never a parameter), each verified loss qualifying for one of the two effects Option B would hold
  (`direct_chargeback_write_off`; the assisted first full loss's `recovery_obligation`): the effect's state (`applied` = retrospective risk
  observation, never a reversal candidate; `not_applied` = prospective, with its waiting case), each failed relay of the movement with Payment's
  current `finality`, `finalityBasis` and certificate, and Option B's hypothetical result `would_wait` | `could_proceed` | `unknown` with a reason.
  Only Option B's added condition is assessed; Option A's gates are not re-evaluated. A not-applied loss qualifies exactly as its worker would
  decide it: for the recovery obligation, any completed refund case of the loss's payment request (on any capture) excludes it, as the recovery
  worker makes it a `refund_completed` review (R6F-4; a test with two captures of one request).
- **Fail closed:** missing, malformed, conflicting (a certificate contradicting the basis, an expired or non-`in_force` certificate beside
  `certified_final`, an attempt Payment says is not failed) or unavailable evidence is `unknown`, never `could_proceed`. A failed Payment read is
  counted in `evaluation.paymentReads.failed` and the page is `complete: false`.
- **Bounded:** keyset pages of 1 to 25 losses (scanned 25 rows per SQL statement, at most 200 rows per report). `page.next` is `{ after, skip }`:
  `after` is the last RETURNED loss, never one the Owner cannot see; `skip` counts rows a page scanned past without a visible loss, so paging
  always progresses (a count only; see the residual risk below). At most one PAY-08
  read per distinct payment per page, EVERY Platform of the loss's invoice lines verified live
  BEFORE Payment is asked about a loss, 20 reports per Owner per minute (a constant; 429). Nothing is stored or cached (`no-store`).
- **Residual risk (privacy, accepted Low, recorded 2026-11-29):** `page.next.skip` is a plain count. An Owner who pages can learn that
  qualifying losses of THEIR OWN Company exist on invoices with a Platform they are not allowed to see, and how many lie between two visible ones. It never reveals
  which (no dispute, payment, amount, Platform id or Payment read), and nothing of another Company: the Company is the verified Owner's, its
  rows are filtered in SQL before any count, and a foreign Owner's report is empty. Removing the signal needs an opaque, server-signed cursor
  (a Billing signing key and its rotation), which is NOT part of this change and needs its own Owner decision.
- **Isolation:** no worker, guard, evidence reader or decision path imports the report (a source test); tests show its answers never change an
  effect and a foreign Owner sees no item, count or Payment read.

### 4f. R3-F2 B-1b and B-1c: freshness refusals are isolated per loss and recorded (implemented, development and simulation only)

The Owner's GOs of 2026-12-01. Option A stays in force. 0055, eligibility, retry, hold, allocation and amount rules are unchanged; alerting and
escalation (D3) are not decided.

- **B-1b:** a direct write-off whose attestation 0055 refuses as not fresh (`loss_effect_attestation_stale`) waits on its own, logged as an error. The
  rest of the reconciliation pass continues. Any other failure is handled as before.
- **B-1c, the record:** `loss_effect_freshness_refusal` (migration 0058, append-only) holds at most one row per loss, effect and UTC hour. Both
  effect workers report ONLY that refusal, after its transaction has rolled back, in a separate transaction. The database sets both times. A
  failed record is an error in the log; it never permits an effect and changes no refusal, retry or other loss, though database waits can delay the pass.
- **B-1c, the meaning:** incomplete evidence. A row says Billing RECORDED at least one refusal report in that hour. It is never a refusal count, a minimum
  number of refusal hours, a duration, a cause or a fact about Payment; a missing hour proves nothing. No financial decision, database
  function or worker selection reads it (a source and catalog test). Rows stay after the effect applies. Nothing deletes them: a retention period must be
  decided before any production use.
- **B-1c, the Owner's read:** `GET /billing/admin/freshness-refusals?after=&skip=&limit=` under `RefundOwnerGuard`, not in production. It returns the
  verified Owner's Company only. EVERY product of the invoice must name a Platform, each verified live; otherwise the loss is not listed (stricter
  than B-0). Each item has its earliest and latest recorded hours, `recordedObservationHours`, and the state now (`applied`, `recovery_review`,
  `overlap`, `not_applied`; the first match wins). It calls neither Payment nor a provider, offers no action, allows 20 reads per Owner per minute and
  uses B-0's bounded paging, including its accepted Low residual (`skip`, §4e).
- **Deployment:** the migration first, then Billing. An older Billing records nothing, so the history is partial until every instance is updated.

### 4g. R3-F2 B-2: freshness re-checked at the money-effect guard (implemented, development and simulation only)

The Owner's GO and decisions of 2026-12-01 (P1 Option A stays; D1 the residual is accepted for development and simulation only; D2 the 120 s rule is
enforced again at the effect check; D3 repeated refusals keep failing closed, no escalation; D6 stronger coordination before any real-provider Option B).
Migration `0059` replaces four functions created by 0055 and leaves 0055's file and every other rule untouched.

- **Read start:** Billing takes it from its DATABASE clock (`clock_timestamp()`, truncated down to milliseconds) immediately before asking Payment, never
  from the process clock, and never refreshes it after the answer.
- **Payment lock:** a transaction-scoped advisory lock keyed on the loss's payment, taken by the attestation guard (the first effect statement) and again
  by the effect guard. Nothing else takes it. Order inside an effect transaction: the Organization lock (recovery obligation only) -> the payment lock
  -> the movement's relays `FOR SHARE` (0049's capture-loss lock belongs to the capture ledger's own, earlier transaction). A second effect writer of the
  same payment waits at its attestation, before its checks.
- **Effect-time check:** after those locks, the 08 effect guards refuse a read that is missing, older than 120 s, or later than `clock_timestamp()`
  (the wall clock; now() would stay at the transaction's start), with SQLSTATE 23514 and constraint `loss_effect_attestation_stale`. B-1b isolates and B-1c records it
  exactly as before; the check at the attestation (from the transaction start) stays.
- **What it does not establish:** nothing after the effect guard is re-checked (the effect row's insert, audit and outbox writes, `COMMIT`); unique-index
  waits across different payments are not serialized; the database cannot authenticate Payment's answer; and Payment or the provider can change after
  the read. It is a freshness condition at the database validation point, not a maximum age at commit and not proof that Payment's state is unchanged.
- **Unchanged:** every eligibility, attestation, refusal, retry, hold, amount and allocation rule, and Option A. A competing write-off pass that loses
  the race may still commit an unused attestation (its insert is `ON CONFLICT DO NOTHING`), as before.

### 4h. R3-F2 M4a: reliance evidence of a financial-effect attestation (implemented, development and simulation only; EVIDENCE ONLY)

The Owner's GO of 2026-12-01 (design Revision 13). Option A stays in force; Option B is not enforced; D4, D5 and D7 stay open. Migration `0060`.

- **What is recorded:** for each relay an effect's attestation cleared, one append-only `loss_effect_reliance` row stating what the SAME PAY-08 answer
  said: the evidence state, finality, basis and certificate identity, version, expiry and status, how it was stated (`stated`, `absent`, `malformed`,
  `missing`), and the read's start (Billing's database clock). The scope (loss, effect, payment, Company) and the `finality` are derived by the
  database, never supplied: `certified_final` only when Payment stated it with the `certified` basis, the `none` state and an in-force certificate not
  expired when the read began; `not_final` only with a stated non-certified basis; anything else is `unknown`. Missing evidence is never certified.
- **Versions:** `loss_effect_attestation."evidenceVersion"` (default 1). Version 1 is every attestation an OLDER Billing writes (and every one before
  0060): `legacy_unrecorded`, with no rows, and nothing is ever fabricated for it. The new writers write version 2 and, in the same transaction, one
  row per relay the database derived as cleared (`clearRelays`). A version 2 attestation with no cleared relay is `recorded` with no rows: Billing's
  own mirror held no failed relay on the movement that needed evidence (it says nothing about what Payment stated for a relay Billing holds otherwise). `billing_loss_effect_reliance_status` states `recorded`, `legacy_unrecorded` or `incomplete` (only possible if
  the commit check were bypassed).
- **Atomicity:** the rows are written in the effect's transaction; a row that cannot be saved throws, and a version 2 attestation cannot commit without
  its complete rows (a deferred check at COMMIT), so the effect rolls back with them and is retried on a later pass as any other failure (it is not a
  freshness refusal, so B-1b does not isolate it). A relay Billing's mirror does not hold as failed is not in `clearRelays` and gets no row.
- **Coexistence:** older Billing writers keep inserting version 1 attestations and their effects commit exactly as before; new writers insert version
  2. Rollout: the migration first, then Billing.
- **Unchanged:** no decision, guard, worker selection or database function other than the three reliance functions reads the rows; Option A's
  gate stays the `none` evidence state; eligibility, amounts, retries, holds and allocation are unchanged.

### 4i. R3-F2 M4b P0: dormant Payment reliance records (implemented, development and simulation only; DORMANT, EVIDENCE ONLY)

The Owner's GO of 2026-12-01 (design Revision 15; register PAY-17 to PAY-20). Migration `0043`. P2 and P3 are NO-GO; Option B stays disabled.

- **What exists:** three append-only tables and four routes, mounted only where refunds are (never production). No policy grants the operations, no
  service calls the routes, and no event, worker, re-evaluation or invalidation exists.
- **Locks of a recording:** the payment row, the scope's attempt rows in id order, then the capability lock, SHARED, last (0037's order). An outcome
  takes none of them. No network call is made in a transaction.
- **The database enforces:** a record names its own payment's lost dispute, that dispute's capture (when stated) and failed attempts of that payment; it
  commits only with one statement per named attempt and the validity those statements give; statements are never added later; the producer, the
  outcome's scope and every time are derived. The first outcome is the only one, with one `used` per dispute and effect. Nothing is changed or deleted.
- **Unknown COMMIT:** the producer repeats the same request. A stored record or outcome answers it; otherwise it is evaluated as new.
- **Unchanged:** replacement, dispatch, finality, allocation, disputes and reconciliation never read these tables. Recording briefly locks the payment
  and the scope's attempts like any refund command, so a concurrent refund step can wait for it but never decides differently.
- **Rollout:** the migration first, then Payment. An older Payment ignores the tables. A rollback keeps them.

### 4j. R3-F2 M4b: PAY-08 advertises the reliance contract (implemented, development and simulation only; CAPABILITY ONLY)

The Owner's GO of 2026-12-01 (register PAY-08 J). No migration, endpoint, caller or decision.

- **What it states:** `relianceContractVersion: 1`, to the payment's producer only, when the answering instance has the PAY-17 to PAY-19 routes mounted.
  `ReliancesModule` alone provides the value, so an instance without the routes cannot state it. It is never mounted in production.
- **What it does not state:** any permission (each route still requires its own operation, which no policy grants), migration readiness (`/ready`), or
  anything about another instance.
- **Why:** a 404 cannot distinguish a missing route from a proxy error or an unknown resource, so it never proves that support is missing.

### 4k. R3-F2 M4b P1: the Billing reliance shadow (implemented, development and simulation only; NO FINANCIAL AUTHORITY)

The Owner's GO of 2026-12-01 (design Revision 16, Option POST). Migration `0061`. Off by default, refused in production. P2 and P3 stay NO-GO; Option A
is unchanged and Option B stays disabled.

- **After the effect, never with it:** neither effect writer, nor any existing table, trigger, guard, lock or worker, changes. A separate worker reads
  committed effects and writes only its own six tables. The database refuses an intent in the transaction that writes the effect. Payment's answer
  describes a LATER moment; what the effect relied on is M4a's evidence. P1 does not rehearse P3's "acknowledged before the effect".
- **The writer's evidence:** a committed attestation does not prove that its transaction wrote the effect (a losing write-off pass commits its own,
  possibly later and with other relays). The database selects it. A write-off's attestation must have its insert-only row's `xmin` and its time. An
  obligation's must be the dispute's only one, with its time (recoveries replace its `xmin`). Anything else is `unattributed`; an older writer's is
  `legacy_unrecorded`. Neither is sent or guessed. A dump and restore changes `xmin`, so a write-off not yet derived then is `unattributed`.
- **Start (P1-2):** the database time of the first enabled pass, recorded once. An effect whose transaction began before it is never recorded, even if
  it committed later. Turning the flag off and on again does not move it: effects from the gap are recorded.
- **Sending:** a claim moves the intent's next attempt 15 minutes on, which paces it and keeps other workers off it. Every write of a handling is fenced
  on its claim (the same `tries`, still open, under the row lock), so a worker whose claim was superseded, or whose intent was closed, writes nothing; one
  whose claim merely ran out (nobody claimed it since) may still store what it received. No request starts in a claim's last 2 minutes, which is longer
  than one call (`PAYMENT_TIMEOUT_MS`, 60 s at most). A process paused between that check and the start of a request could still send one duplicate: the
  same intent id, which Payment answers idempotently; once another claim has taken over, the fence discards its answer. "May have been sent" is stored before the first PAY-17; from then on the same id is repeated until
  it is answered, conflicts or reaches 120 days after the effect. Nothing is resolved by time, and stopped intents keep every record.
- **Isolation:** a pool of one connection of its own with short limits (2 s lock wait, 5 s statement), its own timer, no `FinancialWorkerGate`, no
  readiness check, no foreign key or row lock on an existing table, and no transaction, connection or lock held during a Payment call.
- **Shared capacity (stated, not removed):** it shares Billing's process, the database server (one more connection per instance) and Payment's capacity.
  Each instance runs one pass a minute after the last one ended: at most 20 new intents, then 20 intents one after another. Every pass also scans all
  applied effects for missing intents, which grows with history; that is accepted for simulation and must be reviewed before any other use. PAY-17
  briefly locks its payment and attempts at Payment (section 4i), so a Payment refund step for that payment can wait for it.
- **Reporting:** logs with ids and bounded classes, and one durable observation per intent, step, class and hour. They are incomplete evidence, never a
  count, a cause or a decision.
- **Rollout:** the migration, then Billing with the flag off, then Payment's grants (`payment.reliance.record` and `payment.reliance.outcome` only), then the flag. An older Billing needs no change and ignores the
  tables. Turning the flag off, or rolling back, keeps them; later work resumes from the rows.

## 5. Provider certification requirements (Q3)

A `provider`-scope certificate is added only by a reviewed PR that the Owner merges, with:
1. a documentary provider guarantee for the exact capability, quoted with its version and date;
2. a verified adapter mapping: the adapter code and its contract tests mapping each provider answer to Payment's result;
3. the Owner's explicit authorization, recorded in the certificate;
4. a version, an expiry and a fingerprint. Any change is a new version.

None exists. Simulation behaviour is never evidence for a real provider.

## 6. Owner decisions (2026-11-24)

- **OD-DR1-1:** GO, implemented in D-R1B. An attempt with its own verified refund fact never becomes `failed`.
- **OD-DR1-2:** approved. The simulation contract certificate models unbounded key retention, in simulation only.
- **OD-DR1-3:** approved direction, implemented. Expiry and revocation end what evidence permits; the evidence itself is never changed.
- **OD-DR1-4:** approved for a bounded development-only D-R1B, including the permanent blocking of historical `failed` rows.
- **OD-DR1-5:** NO-GO. No exception path exists and none is designed.
- **OD-DR1-6:** conditional GO of 2026-11-28 for one development-only PR, implemented as D-R1D (migration `0039`, §4b), merged as e03295e. Its
  acceptance stays PENDING until the A1 correction (D-R1E: `0040` merged in #553; `0041`, F1-F6) is reviewed and integrated. Recovery never records finality (Q1); the 30 s and 15 min windows are configurable technical defaults that authorize nothing (Q2).

### 4l. R3-F2 M4b P2a: Payment states reliance invalidations (implemented, development and simulation only; INFORMATION ONLY)

The Owner's GO of 2026-12-02 (design Revision 17, independently reviewed: Codex r4 NO FINDINGS; D4, D5 and D7 for P2, P2-C, P2-V, P2-W). Migration `0044`.
Off by default (`PAYMENT_RELIANCE_EVALUATOR`), refused in production, mounted only with the reliance routes. P3 stays NO-GO; Option A is unchanged and
Option B stays disabled. Register: PAY-17 to PAY-20 H, EVT-11, PAY-08 J.

- **What it states, and what it never does:** for each recorded reliance not abandoned, on schedule, at most once per reason, why the statement no
  longer holds. It never writes a reliance outcome, a refund, an attempt, a fact, an allocation or a dispute, and it takes no row lock on any of them:
  only the capability lock, SHARED (as PAY-08's read), and its own watch row. No reason permits, refuses, holds, releases or corrects anything.
- **Money:** only `refund_payout_verified` says money moved, and only from Payment's own unconflicted refund fact bound to a scope attempt. A cleared
  attempt that later pays is `discrepancy` or, under RLSC-1, stays `failed`: the fact decides, never the status. Every weaker signal (a contested fact,
  a fact matched only by reference, an authorization's evidence, a `discrepancy` or evidence state without such a fact) is `refund_evidence`: review
  only, money movement not established.
- **Certificates (P2-W):** `certificate_revoked` for a real revocation (a database row, effective at once whatever its `revokedAt`; a code entry once its
  `revokedAt` has passed); `registry_ineligible` for a withdrawal by the code registry or the adapter, never called a revocation, checked with only the
  stored certificate time- and revocation-neutral so its own expiry or revocation can neither decide nor mask it; `certificate_expired` (a note);
  `certificate_inconsistent` (database mirror only). No certificate event is invented: each reason names what Payment observes now.
- **Honest limits:** EVAL_INTERVAL is a minimum spacing, not a freshness promise (at most 20 evaluations a minute, oldest first, the backlog logged);
  a transient state undone between two evaluations is missed; an instance on older code may miss `registry_ineligible`; after the horizon only the
  existing money-evidence paths see changes. A reliance with no outcome by its horizon waits (`awaiting_outcome`) and is never closed by time.
- **Delivery:** each new invalidation and its EVT-11 outbox row commit together; PAY-19 states the same list as the lossless backstop. No Billing
  consumer exists yet (P2b, after this is merged and its main CI passes).

### 4m. R3-F2 M4b P2b: Billing's non-financial reliance reviews (implemented, development and simulation only; NO FINANCIAL AUTHORITY)

The Owner's GO of 2026-12-02 (design Revision 17 §5; D4, D5, D7 for P2, P2-V). Billing migration `0062`; register BIL-36, EVT-11. Only with the reliance
shadow (`BILLING_RELIANCE_SHADOW`, off by default, refused in production). P3 stays NO-GO; Option A is unchanged.

- **Two inputs, one record:** EVT-11 through the verified Payment consumer, and the PAY-19 backstop for every stored PAY-17 answer. Each invalidation is
  stored once (by Payment's id and by intent and reason), whichever arrives first; a different statement is a conflict and changes nothing. An event
  whose PAY-17 answer Billing has not stored yet is recorded as unmatched; the backstop reads it once the answer is stored.
- **What each means (D4):** a verified late payout is a `money_movement` review linked live to the existing exposure handling, which is unchanged;
  revocation, withdrawal, inconsistency, a scope change and unresolved refund evidence are `review`s (never proof that money moved); an expiry alone is
  a `note`. Nothing is acknowledged, resolved, held, released, corrected, overridden or reallocated, and no route can do it.
- **Unresolved stays unresolved:** the backstop closes a watch only when Payment says its monitoring is `closed`; `awaiting_outcome` (no terminal
  outcome at Payment) is re-read every 24 hours and never closed by Billing's clock; a Payment that does not evaluate is never read as "no invalidation".
- **Isolation:** the shadow's own pool and role; no foreign key, trigger or lock on a financial table; audit intents in the same transaction.

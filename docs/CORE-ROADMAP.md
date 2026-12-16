# Nawara Core roadmap: Core V1 (current), Core V2 (planned), Core V3 (deferred), Nawara Admin

- **Status:** Authoritative. This is the one roadmap for Nawara Core: the current Core V1 state and checkpoint, the planned Core V2
  roadmap, the boundary between them, and the relationship with Nawara Admin. Other documents are the authority for their own
  subjects (see [Where the detail lives](#where-the-detail-lives)); when a statement about *status* or *direction* here conflicts with
  an older document, this one wins and the older one is the historical record.
- **Last verified:** 2026-10-30, `main` at `18b0089` (DOC-3: the Core V2 S-track entered in the [current checkpoint](#current-checkpoint)
  and reconciled with A10, A11 and the Release / Payment dispositions; G6 CERTIFIED by PR #311, `64b5030`, unchanged). **Rescoped
  2026-10-13:** Core V2 is the minimal production-safe Core needed to launch Nawara Drive ([V2 release scope](#core-v2-release-scope-the-nawara-drive-pilot));
  the deferred work is in the [Core V3 roadmap](CORE-V3-ROADMAP.md).
- **Maintenance:** update the [current checkpoint](#current-checkpoint) when a checkpoint closes. Keep this document short: no run
  ids, test counts, branch names or session history. Evidence belongs in the stage records, not here.

## Agent / developer: start here

Before making changes:

1. Read this document.
2. Decide whether the task is **Core V1** (current), **Core V2** (planned; [release scope](#core-v2-release-scope-the-nawara-drive-pilot))
   or **Core V3** (deferred; [V3 roadmap](CORE-V3-ROADMAP.md)). V3 work does not start without its own owner authorization. If it is
   unclear, ask.
3. Check the [current checkpoint](#current-checkpoint).
4. Distinguish **CURRENT** implementation from **PLANNED** architecture. Planned behaviour is not evidence that it exists.
5. Do not reopen a CLOSED checkpoint without evidence of a regression.
6. Do not implement a Core V2 concept inside Core V1 implicitly.
7. Preserve V1 compatibility (status, `code`, response shape, events) unless the owner explicitly authorizes a change.
8. Treat Nawara Admin mocks as provisional contracts, never as Core contracts.
9. Every production mutation needs its own explicit owner authorization.
10. Final Core Validation is the **absolute last** full Core validation (see [Final Core Validation](#final-core-validation)). Do not
    run it as part of any other task.
11. Every Core V2 work item carries a G6 label (🟢 / 🟡 / 🔴 / ⚪, see [G6](#g6-production-like-rehearsal)). A 🔴 item stops V2
    work until the production track has run.

```text
NAWARA CORE
│
├── CORE V1   CURRENT / REAL       implemented, partly in production; stabilization and refactor active
│
├── CORE V2   FUTURE / PLANNED     architecture roadmap A0–A19, RESCOPED 2026-10-13 to the minimal production-safe Core for the Nawara Drive pilot
│                                  (foundations certified; remaining: production ownership track, Drive provisioning, File Service, pilot gate)
│
└── CORE V3   DEFERRED             the stages and substages moved out of V2, with their original IDs (CORE-V3-ROADMAP.md); NOT AUTHORIZED
```

---

## Core V1: current / real

Core V1 is the platform that exists in this repository today. Its services, boundaries and principles are described in
[`CLAUDE.md`](../CLAUDE.md) and [`docs/architecture/core-architecture.md`](architecture/core-architecture.md). Its capability set
was closed by [ADR-0052](adr/0052-core-v1-capability-closure.md).

### Production context

| Item | State |
|---|---|
| In production | auth-service, organization-service (**not authoritative**: Auth still owns the hierarchy), audit-service, RabbitMQ (the Auth → Audit relay) |
| Implemented, not in production | billing-service, payment-service, notification-service, file-service, release-service |
| Outside Core | AI runtime: the separate future `nawara-ia` repository ([ADR-0055](adr/0055-ai-service-repository-boundary.md)); Core's `ai-service` scaffold was removed |
| Ownership cutover | gates G1–G5 and steps F1–F5 executed; **G6 CERTIFIED** (2026-10-14, the G6 record approved by its merge, `64b5030`; see below); next M2 (pre-G7 backup, verification, schedule), **NOT CERTIFIED**; G7, F6, F7 locked, each behind its own authorization |
| Organization and Audit deployment | **by exact index digest** (V2 A0): a merge only builds a revision-labelled image; a deployment verifies and deploys a selected digest after approval, never rebuilding. Production still runs their legacy images, which the new workflows refuse ([runbook](runbooks/digest-deployments.md)) |
| Auth deployment | **build ≠ deploy** (V2-A.2): a merge touching Auth, `libs/service-kit`, the package files or the Auth image workflow only builds a revision-labelled image; production changes only by an explicit, owner-authorized deployment of an exact index digest ([runbook](runbooks/auth-service-deploy.md)). Before V2-A.2, seven automatic deployments followed the cutover record's certified revision, so production Auth has drifted from the recorded digest ([V2-A record](architecture/core-v2-a-baseline-and-change-safety.md) §1, §6); it was observed on 2026-10-02 running the legacy image `sha256:26164d42…5eaf`, unchanged by the V2-A.2 merge ([certification record](architecture/core-v2-a-2-certification.md) §6) |
| `main` protection | **repository ruleset `main` active** (V2-A.3 / A3.3): pull request required (0 approvals, sole maintainer), required check `core-ci-passed` on an up-to-date branch, conversation resolution, no force push, no deletion; administrator bypass on pull requests only ([record](architecture/core-v2-a-3-ci-and-ruleset.md)) |
| Production credentials and approval | the protected `production` environment (A3.4: owner as required reviewer, administrator bypass off, `main` only) holds the four `DEPLOY_SSH_*` credentials; **every production SSH job waits for its approval** and is dispatch-only (A3.5). Backups are manual only (no schedule). **Until A3.7** the organization-level `DEPLOY_SSH_*` secrets still exist and are readable by a workflow that does not declare the environment ([record](architecture/core-v2-a-3-ci-and-ruleset.md)) |
| Evidence record | [`stage-21-x-cutover-record.md`](architecture/stage-21/stage-21-x-cutover-record.md) (production facts, gates, digests) |

Production facts change only through authorized checkpoints; re-verify against the cutover record and the
[runbooks](runbooks/) rather than trusting this summary.

### G6: production-like rehearsal

G6 is **one successful rehearsal of the complete ownership-transition procedure in an isolated, disposable, production-like Ubuntu
environment** ([G6 plan](architecture/stage-21/stage-21-x-g6-rehearsal-plan.md), decision D-1). The rehearsal **passed** on
2026-10-14 and **G6 is CERTIFIED**: the owner approved the [G6 record](architecture/stage-21/stage-21-x-g6-rehearsal-record.md) by
merging it (PR #311, merge commit `64b503095674a8227527c7f0b68819cdf703669d`, 2026-10-14T23:05:44Z). The **G7 reference** is
`G6-REHEARSAL-20261014@64b503095674a8227527c7f0b68819cdf703669d` (G6 record §14). G6 certification authorizes no production step.

**Update (2026-10-12):**
- The read-only **G6 baseline refresh passed** on production (owner-supplied evidence; [cutover record](architecture/stage-21/stage-21-x-cutover-record.md) §14).
- A certified digest set is **conditionally approved**. Final approval waits on the cryptographic attestation check and the
  packaged-image configuration checks. The set is not deployable.
- The plan is refreshed in its §15: the source-first F6 mirror, the seven readiness cases, restore checkpoint X outside any freeze,
  and §2.8 items 3 and 7 deferred.
- G6 stays **not certified** and the rehearsal is **not authorized**.

**Update (2026-10-12, owner decisions; G6 plan §16):**
- The digest set is **finally approved for isolated G6 rehearsal use only**. Attestations passed 3/3, Tier A checks passed 5/5 for
  Auth and 5/5 for Organization, and the production configuration-name inventory is complete. This is **not** a production deployment
  authorization: production Tier B and the other G7 checks remain.
- PostgreSQL: 16.15 on both, images not identical. Accepted as a documented rehearsal limitation; G6-C assesses ICU and collation.
- G6-B is done: QEMU/KVM guest `g6-rehearsal-01` on `nawara-lab-01`, R3 preserved. G6-BV-I passed with limitations; G6-BV-S has not
  started. G6-C is **not authorized**.

**Update (2026-10-13, G6 plan §17):**
- **G6-BV-I passed.** Kernel enforcement of the IP filter is proven. The guest's IPv6 default route was removed by restarting the VM
  with QEMU `ipv6=off`, which is now required for every G6 VM.
- **Order (B1):** G6-BV-I → G6-S1 (offline images, Docker) → G6-S2 (initial guest-only deployment) → G6-BV-S → G6-C. G1–G3 is
  accepted only within G6-C.
- **MinIO:** internal HTTP is accepted for the rehearsal only (B2). The Chainguard MinIO digest is approved for the isolated rehearsal
  only (B3); its S3 compatibility is not yet verified.
- G6-S1, G6-S2 and G6-C are **not authorized**.

**Update (2026-10-13, G6 plan §18):** **G6-S1 passed**, owner-authorized and owner-run: the seven pinned images are loaded in the
guest by exact digest, Docker was installed offline, and the Server 2 and R3 fingerprints are identical before and after. G6-S2, G6-BV-S and G6-C are **not authorized**.

**Update (2026-10-13, G6 plan §19):** **G6-S2 passed**, owner-authorized and owner-run: eight guest containers run on their pinned
digests, the MinIO S3 probe passed (B3, for the rehearsal only), and the Server 2 and R3 fingerprints are unchanged. It is supporting
evidence, not a G1–G3 PASS. **G6-BV-S has not run:** a corrected script is prepared, and it still needs its production-name inputs, a
verified production recipient fingerprint, its own authorization and separately authorized production fingerprint evidence. G6-C is
**not authorized**.

**Update (2026-10-14, G6 plan §21–§22; G6 record):**
- **G6-BV-S passed**, then **G6-C, G6-D and G6-E passed** on the isolated guest, each step owner-authorized and owner-run: the full
  fresh path through ACTIVATE and F7 (`RETIRED`, MATCH, digest unchanged), every monitoring signal, and a restore with RPO and RTO well
  inside 24 h and 4 h.
- The ICU and collation assessment passed with recorded limitations (PostgreSQL 16.15 on both, images not identical, collation versions
  not tracked, production capture owner-reported). The rehearsal migration fingerprints equal production's, except Audit's planned
  migration 0004.
- Cutover record §8 (image pinning) is closed **for G6 only**; production's first digest deployment, G7, F6 and F7 each still need
  their own authorization.
- **G6 is certified only when the owner approves the G6 record by merging it.**

**Update (2026-10-14, G6 CERTIFIED; G6 record §14):**
- The owner approved the G6 record by merging PR #311 (`64b5030`). **G6 is CERTIFIED.** The G7 reference is fixed:
  `G6-REHEARSAL-20261014@64b503095674a8227527c7f0b68819cdf703669d` (UTC rehearsal date; the merge commit of the certified record).
- The next checkpoint is **M2**, the fresh pre-G7 backup, its verification and the backup schedule
  ([M2 design](architecture/stage-21/stage-21-x-m2-pre-g7-backup-design.md), PROPOSED). M2 is **NOT CERTIFIED**; G7, F6 and F7 stay
  **locked**, each behind its own owner authorization.

G6 is not tied to any particular hardware. The plan requires an isolated, disposable Ubuntu VM; where it runs is an owner decision,
for example:

- a disposable local Ubuntu VM;
- a temporary isolated Ubuntu cloud server;
- a spare physical Ubuntu machine.

Whatever the host, the plan's isolation rules apply (no production credentials, network path or backup destination; see the plan
§6.1 and the cutover record §6).

**What G6 gated:** G7, F6, F7, the backup schedule and the pre-G7 backups (cutover record §7), every Core V2 item labelled 🔴, the
production activation of 🟡 items that depend on the cutover, and Final Core Validation. G6 is now certified; that removes the G6
gate only. Each of these still needs its own owner authorization, and the cutover steps follow the order M2 → G7 → F6 → F7 (cutover
record §7, §16).
**What G6 did not block:** Core V2 development of 🟢 and 🟡 items, and Nawara Admin development.

**G6 is a dependency gate, not a calendar phase** (owner decision, V2-A). It is certified (2026-10-14, PR #311).
Every Core V2 work item carries one label:

| Label | Meaning |
|---|---|
| 🟢 G6-INDEPENDENT | developed, validated and (when separately authorized) released without G6, F6 or F7 |
| 🟡 DEVELOPMENT ALLOWED / PRODUCTION GATED | built and certified locally; production activation waits for the cutover or another deferred gate |
| 🔴 REQUIRES G6/F6/F7 FIRST | needs the post-F6/F7 ownership state: **STOP** and resume the production track |
| ⚪ UNKNOWN | needs evidence before it is classified |

When the first 🔴 item is reached, the production track resumes, in this order and never shortened:

```text
refresh the G6 baseline → G6 → fresh pre-G7 Auth + Organization backup → verify → enable the required backup schedule
→ G7 → F6 → F7 → fresh post-F7 backup → verify → open the remaining callers and gates
```

The refresh re-establishes every production fact G6 depends on (images and digests, migrations, PostgreSQL, RabbitMQ, retained
containers, artifact pinning, deployment automation) for the system as it is then, including whatever Core V2 changed.

### Core V1 refactor (localization and stabilization)

The refactor implements [ADR-0054](adr/0054-localized-error-messages-and-stable-error-codes.md): stable machine `code`s, human
messages in English, French and Arabic, with English byte-compatible. It changes no business behaviour. Each service is implemented,
tested, reviewed and merged separately; services are never batched.

```text
CORE V1 REFACTOR

R0  Architecture inventory                 ✅ CLOSED
R1  Localization architecture (ADR-0054)   ✅ CLOSED
R2  Billing safe logging                   ✅ CLOSED
R3  Shared localization foundation         ✅ CLOSED
R4  Validation localization                ✅ CLOSED
R5  Auth localization adoption             ✅ CLOSED
R6  Remaining services                     ✅ CLOSED
    R6.1 Audit                             ✅ CLOSED
    R6.2 Organization                      ✅ CLOSED
    R6.3 Release                           ✅ CLOSED
         └─ Audit timing-test stabilization ✅ CLOSED
    R6.4 File                              ✅ CLOSED
    R6.5 Payment                           ✅ CLOSED
    R6.6 Billing                           ✅ CLOSED
    R6.7 Notification                      ✅ CLOSED
R7  Shared cleanup                         ✅ CLOSED (no material cleanup required)
R8  Legacy/type cleanup                    ✅ CLOSED (Release error helpers narrowed to MessageTexts)
R9  Refactor regression validation         ✅ CLOSED (merged R3–R8 state verified; negative controls detected)
R10 Documentation + error catalog          ✅ CLOSED (guide and per-service catalog index; no runtime change)
R11 Refactor certification                 ✅ CLOSED / CERTIFIED (refactor only; Core V1 not yet complete)

Final Core Validation (Stage 22)           🔒 ABSOLUTE LAST
```

### Current checkpoint

The Core V1 refactor (R0–R11) is closed and certified ([certification record](architecture/core-v1-refactor-certification.md)).
**Core V1 is not complete:** the remaining work is the production ownership cutover (G6 certified; next M2, the pre-G7 backup, then
G7, F6 and F7; see [Production context](#production-context)), and Final Core Validation stays last.

Core V2 has started with **V2-A, baseline and change safety** ([V2-A record](architecture/core-v2-a-baseline-and-change-safety.md)):

```text
V2-A  Baseline and change safety
  V2-A.1  Documentation formalization          ✅ CLOSED / CERTIFIED
  V2-A.2  Auth deployment safety transition    ✅ CLOSED / CERTIFIED (build ≠ deploy; no production deployment performed)
  V2-A.3  main ruleset, production environment ✅ CLOSED / CERTIFIED (records-based, A3.8; A3.6 and A3.7 deferred)
    A3.1  design and owner decisions           ✅
    A3.2  core-ci-passed aggregate check       ✅ verified on main
    A3.3  main ruleset                         ✅ active; verified by API readback; pull-request behaviour observed (PR #190)
    A3.4  production environment               ✅ created and verified (secrets entered by the owner; not yet used)
    A3.5  environment on production SSH jobs   ✅ implemented: all six bound to `production` (Auth verify → deploy; backup manual only)
    A3.6  production access proof              ⏸ DEFERRED (D-3)
    A3.7  organization-secret restriction      ⏸ DEFERRED (D-4; required eventually, not waived)
    A3.8  certification                        ✅ certified 2026-10-07 (limitation: the environment is not proven as the sole
                                                  production credential holder)
  A0 immutable-digest deployment (Org, Audit)  ✅ CLOSED / CERTIFIED
A0  stage (V2-A.1 – V2-A.3 + immutable digests) ✅ CERTIFIED, with A3.6 and A3.7 deferred
A12 Observability
  A12.2 – A12.5                                ✅ CLOSED (A12.5: local collection certified)
  A12.6 dashboards, alerting, integration      ✅ LOCAL OBSERVABILITY FORMALLY CERTIFIED / CLOSED ON MAIN (PR #217)
  A12.7 – A12.9                                scope not yet defined
  A12.10 production observability              not started (production scope)
A13 Audit backup / restore                     ✅ certified (tooling, local, CI; production evidence gated)
A14 Supply chain and build provenance          ✅ certified
A1 Architecture                                ✅ CERTIFIED / CLOSED (PR #222, merge 321ec0b)
  A1.0  discovery                              ✅ closed
  A1.1  decisions, ADR governance (Q-ADR-1)    ✅ closed on main (PR #219)
  A1.2  consolidated conventions ADR           ✅ closed on main (PR #219; ADR-0056 Accepted; ADR-0034 superseded)
  A1.3  caller-policy migration                ✅ closed on main (PR #220)
  A1.4  architecture guards                    ✅ closed on main (PR #221)
  A1.5  certification                          ✅ closed on main (PR #222)
A2 Configuration & Secrets                     ✅ CERTIFIED / CLOSED (PR #228, merge 869100d)
  A2.0  discovery, owner decisions             ✅ complete
  A2.1  service-kit configuration hardening    ✅ closed on main (PR #223)
  A2.2  seven-service adoption                 ✅ closed on main (PR #224)
  A2.3  targeted Auth hardening                ✅ closed on main (PR #225)
  A2.4  hygiene, environment reference, rotation ✅ closed on main (PR #226)
  A2.5  repository guards                      ✅ closed on main (PR #227)
  A2.6  certification                          ✅ closed on main (PR #228)
A15 Developer / Platform Experience            ✅ CERTIFIED / CLOSED (PR #233, merge e2adc20)
  A15.0  discovery, owner decisions            ✅ complete (owner-reviewed)
  A15.1  generic CLI configuration hygiene     ✅ closed on main (PR #229)
  A15.2  developer path (guide, Node version)  ✅ closed on main (PR #230)
  A15.3  local environment, test determinism   ✅ closed on main (PR #231)
  A15.4  new-service checklist, localization   ✅ closed on main (PR #232)
  A15.5  certification                         ✅ closed on main (PR #233)
A3 Messaging (A3M; not V2-A.3's A3.6 / A3.7)   🔄 OPEN
  A3M.0  discovery, decision review            ✅ complete (owner-reviewed; OD-A3M-0 to OD-A3M-7 approved)
  A3M.1  records and policy (ADR-0057 Proposed) ✅ closed on main (PR #234)
  G7 proof  isolated dead-letter broker test   ✅ complete: G7 confirmed locally
  A3M.2  event contracts and versioning        ✅ closed on main (PR #236)
  A3M.3  producer and consumer conventions     ✅ closed on main (PR #237; G11 fixed, S21-5 aligned)
  A3M.4  retry, dead letters, idempotency      ✅ closed on main (G7 PR #235; idempotency matrix PR #239)
  A3M.5  outbox / de-duplication retention     ✅ closed on main (PR #240; manual dry-run CLI, runs nowhere)
  A3M.6  deterministic broker evidence         ✅ closed on main (PR #241)
  A3M.7  local certification                   ✅ closed on main (PR #242)
  A3M.8  production messaging                  not started (each item separately authorized)
A4 Authentication                              ✅ CLOSED / CERTIFIED (record: core-v2-a4-authentication.md; nothing deployed in A4)
  A4.0  discovery                              ✅ complete (owner-reviewed; OD-A4-1 to OD-A4-8 approved)
  A4.1  architecture record                    ✅ closed on main (PR #243)
  A4.2  configuration convergence              ✅ closed on main (PR #244)
  A4.3  CLI configuration                      ✅ closed on main (PR #245)
  A4.4  bootstrap convergence (kit filter option) ✅ closed on main (PR #246)
  A4.5  genericity exemption narrowing         ✅ closed on main (PR #247)
  A4.6  JWT key-ring design                    ✅ closed on main (PR #248; ADR-0058 Accepted, PR #249)
  A4.7  JWT key-ring implementation            ✅ closed on main (PR #250)
  A4.8  deployment-readiness tooling           ✅ closed on main (PR #251)
  A4.9  local certification                    ✅ closed on main (PR #252; 24/24 checks, real-image config check passed)
  A4 production checkpoints                    not started (Auth deploy, minimum-image gate, JWT ring activation: each separately authorized)
A5 Organization                                🔄 OPEN, 🔴 (design 🟡) (record: core-v2-a5-organization.md)
  A5.0  discovery                              ✅ complete (read-only inventory, recorded in the A5 record)
  A5.1  architecture and scope record          ✅ closed on main (PR #253; 24/24 checks, core-ci-passed)
  A5.2  ADR reviews (one ADR at a time)        ✅ COMPLETED 2026-10-09: 0039 (#255), 0026, 0028, 0029, 0030, 0031 (#256), 0023 (#257) Accepted; 0017 and 0020 superseded (0059, 0040); 0022 and 0024 Proposed, deferred to A6 (#263)
  A5.3  post-F7 design                         ✅ CLOSED 2026-10-09 (architecture only, #263): OD-A5-1 to OD-A5-5 decided (ADR-0059 to 0063, #258–#262); runtime not implemented, production not activated
  A5.4  implementation                         ⛔ blocked until F7 (proposed; 🔴) for RED work; GREEN / YELLOW / RED governance (A5.4-G1) ACCEPTED 2026-10-09 (A5 record §9.1; ADR-0063 §11 clarification recorded): each task separately authorized; production activation stays blocked
    A5.4-A5 readiness check (R1)               merged (PR #291); not deployed; certified only in G6; merge approval NOT VERIFIED
    R2 frozen-backup restore-drill change      merged (PR #292); source review PASS WITH LIMITATIONS; packaged-image probe PASSED (2026-10-12, lab); real drill not done; not certified
    R3 Auth readiness alert carrier            ✅ CERTIFIED — PASS WITH LIMITATIONS (NONPRODUCTION, 2026-10-11); not installed in production
  A5.5  certification                          not started; acceptance criteria ADOPTED 2026-10-12 (C1–C6 binding, C7 production boundary)

Core V2 S-track (development and simulation only; nothing deployed; ◐ = conditional, its conditions in the stage record)
  S0    architecture freeze                    ✅ FROZEN (PR #320); execution roadmap and contract register merged
  S1    event security                         ◐ CONDITIONAL PASS (development); S1-R rollout NOT STARTED (C-4, AP-R, NP-K, G-7);
                                                  OD-BRK-2b-L real-systemd half ⛔ BLOCKED — HARDWARE MAINTENANCE
  S2    independent foundations                ◐ CONDITIONAL PASS (development); R-6a OPEN, due before F6/F7 or the first lifecycle
                                                  release (D-2); Audit Organization scope rows bound to authority activation (D-4)
  S3    Billing                                ◐ CONDITIONAL PASS (development, simulation); joint checkpoint one cross-process run (#410);
                                                  BIL-12 implemented and tested (#423 contract, #424; simulation only)
  S4    Payment                                ◐ CONDITIONAL PASS (development, simulation); joint checkpoint (#410); Organization-payer grant inactive
  S5    assistance and cash obligations        ◐ CONDITIONAL PASS (development, simulation, pre-lifecycle; S0-C7, T-A1–T-A4); the inactive-scope
                                                  criterion, V-4, S5e and D6 ⏸ with the first lifecycle-enabled release
  S6    refunds, disputes, recovery, losses    ◐ CONDITIONAL PASS (simulation); Q8 and partial chargebacks open
  S7    Notification inbox, Auth tenure        EXCLUDED from Core V2 (Owner scope decision 2026-11-01): C-3 commercial IN_APP carried to
                                                  V3; C-6 open, deferred with lifecycle; DG-3 unchanged and independent
  S8    Organization authority changes         EXCLUDED from this S-INT (Owner scope decision 2026-11-01): C-5 and human hierarchy reads
                                                  deferred (F6/F7); PR #319 awaits a read-only A5.4-G1 assessment, no GO
  S-INT integration certification              executed at 3e73097; scope S1 to S6 (final Core V2 S-INT); record proposed with the verdict
                                                  CONDITIONAL PASS (development, simulation), awaiting the Owner
                                                  (core-v2-s-int-certification.md); promotes no stage verdict; not production readiness

G6                                             ✅ CERTIFIED 2026-10-14 (PR #311, 64b5030); G7 reference G6-REHEARSAL-20261014@64b5030…
M2 pre-G7 backup, verification, schedule       design APPROVED IN PRINCIPLE; B1 scheduled path implemented, inactive; E2 and E3 prepared, not installed; NOT CERTIFIED
G7, F6, F7                                     🔒
Final Core Validation (Stage 22)               🔒 ABSOLUTE LAST
```

V2.0 discovery and the V2-A design are accepted. V2-A.1 formalized them, and V2-A.2 made the Auth deployment explicit (build on
merge, deploy an exact index digest only on owner authorization; [runbook](runbooks/auth-service-deploy.md)). Both are certified in
the [V2-A.2 certification record](architecture/core-v2-a-2-certification.md), which also records what stays open: no digest
deployment has been performed yet, and production still runs a legacy image. V2-A.3 has added the stable `core-ci-passed` check, the `main` ruleset,
the protected `production` environment and its approval on every production SSH job, and is **certified records-based by A3.8**
([record](architecture/core-v2-a-3-ci-and-ruleset.md) §8) with A3.6 (production access proof) and A3.7 (organization-secret
restriction) deferred: the environment has not been proven as the sole production credential holder, and the organization-level
credentials still coexist until A3.7. Every change to `main` goes through a pull request with a green `core-ci-passed`. **A0's
immutable-digest deployment work** extends exact-digest deployment to organization-service and audit-service and is certified
([record](architecture/core-v2-a0-immutable-deployments.md): PR #192, first labelled artifacts of all three services built on the
merge); no digest deployment of any of them has been performed (built ≠ deployed; the first one is A3.6, deferred). With V2-A.1 to
V2-A.3, **stage A0 is certified, with A3.6 and A3.7 deferred**. **V2 A13** (Audit
backup and restore coverage) is certified for its tooling, local proof and CI (PR #194, [record](architecture/core-v2-a13-audit-backup.md)
§9); production Audit backup and restore evidence is **not** complete: no production Audit backup or drill has been performed, the first
one is blocked until an authorized Audit deployment applies migration 0004, and scheduled backups are not enabled (M2; G6 is
certified, the schedule design is proposed, not approved). **V2 A14** (supply chain
and build provenance) is certified (PR #196, [record](architecture/core-v2-a14-supply-chain.md) §12): the post-merge Auth,
Organization and Audit images carry verified GitHub artifact attestations and SBOMs, and the strict verifier refuses every pre-A14
image; built / attested ≠ deployed: no post-A14 image has been deployed (A3.6-class), and its GitHub settings (secret scanning, push
protection, full-SHA requirement) are not enabled. **V2 A12** (observability): the kit metrics, service and messaging metrics, logging
and PII contract (A12.2–A12.4) and the local collection layer (A12.5) are closed, and the **A12.6 local observability** layer (Grafana
dashboards, Prometheus alert rules, the allowlisted self-scrape, integrated validation) is **formally certified and closed on `main`**
(PR #217, [record](architecture/core-v2-a12-observability.md) §4R). It is LOCAL only: production observability (A12.10) has not
started, and the scope of A12.7–A12.9 is not yet defined. **A1 Architecture** is **certified and closed** (PR #222, merge
`321ec0bedccedb0bbee98b5c05c538ca69e5b1ca`; [record](architecture/core-v2-a1-architecture.md)): A1.0 discovery is complete and A1.1 has recorded the owner decisions OD-A1-1 to
OD-A1-6 (an ADR is Accepted on the architecture owner's explicit approval; one consolidated conventions ADR will supersede ADR-0034;
the five hand-written caller-policy parsers move to the kit; Auth code convergence belongs to A4). A1.2 has written the consolidated
conventions ADR, [ADR-0056](adr/0056-core-architecture-and-api-conventions.md), Accepted by the architecture owner on 2026-10-07; it
supersedes ADR-0034 and is the current Core architecture and API convention. A1.3 moved the five hand-written caller-policy parsers to
the kit's `parseCallerPolicy` (PR #220; Organization's stricter grammar by owner decision OD-A1-3a, with a runbook pre-deploy check
before its first such deployment), and A1.4 enforces the caller-policy delegation of all seven consumers and the dependency direction
in `check:repo` (PR #221). A1.5 certified the stage; its certification PR (#222) is merged
([record](architecture/core-v2-a1-architecture.md) §12). **A2 Configuration & Secrets**
([record](architecture/core-v2-a2-configuration-and-secrets.md)): A2.1 hardened the kit's configuration primitives (PR #223), A2.2
adopted them in the seven kit-based services (PR #224), A2.3 hardened Auth inside its own loader (PR #225; loader convergence stays
A4), A2.4 fixed the ignore policy, the environment reference and the rotation runbook (PR #226), and A2.5 guards those invariants in
`check:repo` (PR #227). The A2.6 certification (record §10) found no A2-owned blocker; **A2 is open until its certification PR is
merged, and is certified and closed by that merge.** It is repository and local: activating A2 in the deployed services stays
separately authorized production work, and A2 has no G6 dependency. (The certification PR, #228, has since merged: A2 is certified and
closed.) **A15 Developer / Platform Experience** is open ([record](architecture/core-v2-a15-developer-experience.md)): A15.0 fixed its
scope and decisions, A15.1 put the generic operator CLIs on the kit's configuration reader (PR #229), A15.2 added the canonical
[developer guide](DEVELOPMENT.md) and declared Node 22 (PR #230), A15.3 made the infrastructure test suites deterministic (PR #231),
and A15.4 added the [new-service checklist](NEW-SERVICE-CHECKLIST.md) and two repository guards (PR #232). The A15.5 certification
(record §8) found no A15-owned blocker; **A15 is open until its certification PR is merged, and is certified and closed by that
merge.** It is repository and local, with no production work and no G6 dependency. (The certification PR, #233, has since merged: A15
is certified and closed.) **A3 Messaging** is open as **A3M**
([record](architecture/core-v2-a3m-messaging.md); the substages are named A3M.0 to A3M.8 so they are never confused with V2-A.3's
deferred A3.6 and A3.7): A3M.0 inventoried the messaging implementation and found G1–G10, and the owner approved OD-A3M-0 to OD-A3M-7.
A3M.1 (documentation only, PR #234) added [ADR-0057](adr/0057-messaging-conventions.md), **Proposed**, which states the current
conventions and reconciles ADR-0018 and ADR-0037 by forward notes. An isolated broker proof then **confirmed G7** (a cross-consumer
dead-letter copy through the shared fanout exchange); its code remediation (A3M.4, R1) merged with PR #235, and the rest of A3M.4 is not
started. A3M.2 (per-service event catalogs, a contract guard, Billing's version check) merged with PR #236. A3M.3 (PR #237) proved
and fixed finding G11 (a forged message could claim a Payment event id in Billing and block the genuine outcome) and removed Payment's
broker readiness dependency (S21-5). The rest of A3M.4 (PR #239) records the idempotency matrix of every producer and consumer
and the open findings F1 to F7; F1 (forged events to Notification) and F2 (Audit's first-writer residual) are **not resolved** and are
security prerequisites to review before the corresponding production activation (P-A1 / A14, A7). A3M.5 (PR #240) records the
retention policy (every consumer de-duplication record is kept) and adds a manual, dry-run-first `nawara-outbox-retention` CLI for
published outbox rows; it runs nowhere and is not scheduled. A3M.6 (PR #241) records the 16-scenario real-broker
evidence matrix and proves Billing's version and source refusals and the G11 fix over a real broker, plus Notification's refusal of an
unmapped source; a broker restarted mid-flow stays a documented limitation (A3M record §15). A3M.7 (PR #242) certifies the local and repository implementation on reused CI evidence, keeps F1 and F2 open, and
certifies nothing in production (A3M record §16). A3M is local; every production messaging change (`AUTH_EVENTS`, broker identities, topology,
retention activation) is separately authorized (A3M.8).

A4 (authentication; [A4 record](architecture/core-v2-a4-authentication.md)) converges the existing Auth implementation on the kit
(configuration, CLIs, bootstrap with its exception filter, the genericity exemption) and adds a JWT signing-key ring designed in A4.6
before it is built in A4.7 (OD-A4-1 to OD-A4-8). It adds no new authentication feature, deploys nothing (each merge only builds an Auth
image) and leaves `AUTH_EVENTS` to A3M.8. A4 is closed: A4.1 to A4.9 are merged (PRs #243 to #252, ADR-0058 Accepted) and A4 is
certified on repository, CI and local evidence (record §18), not on production evidence. Production Auth still runs a pre-V2-A.2 image; its next
deployment is a separate, owner-authorized checkpoint with its own compatibility review, and a production JWT key ring is not
activated before a separately authorized minimum-image gate exists (record §15, §18.7).

A5 (organization; [A5 record](architecture/core-v2-a5-organization.md)) is labelled 🔴 (design 🟡). Auth remains the hierarchy authority
and organization-service is implemented but inactive; after F7 organization-service is the only authority for Company, Platform and
Organization while Auth keeps identities, memberships, join codes and invitations. A5.0 and A5.1 record the inventory, the authority
map and proposed sub-stages and owner decisions; the A5.2 review of the ten Organization ADRs is recorded (A5 record §11). ADR-0039 was
accepted (PR #255); on 2026-10-09 the owner accepted ADR-0031, 0026, 0028, 0029 and 0030, each separately, with the related ADR-0001
and ADR-0004 metadata, merged as the grouped A5.2 documentation pull request (#256; A5 record §11.9); ADR-0023 was accepted on
2026-10-09 (A5.2-I) and merged (#257), which resolves OD-A4-8; OD-A5-3 is decided by ADR-0059 (merged, #258); the OD-A5-1
lifecycle policy is decided by ADR-0060 (merged, #259; no lifecycle runtime exists); OD-A5-4(a)–(d), the Auth hierarchy-reference repair
and diagnostics, are decided by ADR-0061 (merged, #260; no repair functionality exists);
the OD-A5-2 initial-hierarchy policy is decided by ADR-0062 (merged, #261; no
Platform or Organization exists in production; provisioning-credential retirement and `allowedPlatforms` scope tooling are future
prerequisites); the OD-A5-5 and OD-A5-4(e) policies are decided by ADR-0063 (merged, #262; the
readiness check, static boundary test, `EnvReader` convergence, diagnostic CLI and command retirement are not implemented; no production
transition has occurred); ADR-0017 is superseded by ADR-0059 and ADR-0020 by ADR-0040, and ADR-0022 (partially superseded by ADR-0040)
and ADR-0024 stay Proposed, deferred to A6; **A5.3's architecture design is complete** (runtime not implemented, production not
activated): **A5.2 is COMPLETED and A5.3 CLOSED (architecture only) on 2026-10-09** (closure PR #263); A5.4 and A5.5 stay gated; design and ADR reviews proceed now, and every runtime or authority change waits for
G6 → pre-G7 backup → G7 → F6 → F7 → post-F7 backup.

**Core V2 S-track (DOC-3, 2026-10-30).** The Owner-approved [S0 architecture freeze](architecture/core-v2-s0-architecture-freeze.md)
(PR #320) fixes the Core V2 architecture of the eight services, and the [execution roadmap](architecture/core-v2-s-execution-roadmap.md)
orders it as S1 to S8, S-INT and Final Core Validation. **The frozen S0 contracts govern:** this roadmap records status only and changes
no acceptance criterion; where they differ, the S0 record governs and the execution roadmap orders it. Each stage is certified on its
own by the [V2 validation protocol](architecture/core-v2-a-baseline-and-change-safety.md#8-v2-per-capability-validation-protocol)
and its stage record: [S1](architecture/core-v2-s1-event-security.md) (with the
[S1e-5 report](architecture/core-v2-s1e5-integrated-certification.md)), [S2](architecture/core-v2-s2-independent-foundations.md),
[S3](architecture/core-v2-s3-billing.md), [S4](architecture/core-v2-s4-payment.md),
[S5](architecture/core-v2-s5-assistance-and-cash-obligations.md), [S6](architecture/core-v2-s6-financial-certification.md). Every
verdict is development (repository, CI, local and disposable real-broker) evidence on simulation, never production evidence and never
an ADR acceptance; the Proposed ADRs stay Proposed (G-1). S1 and S2 are mapped to A3, A4, A7, A9 and Release; S3 to S6 to A10 and A11;
S7 to A8; S8 to A5 (execution roadmap §11).

- **G-2, reconciled (A10, A11, Release / Payment).** Billing and Payment **development and simulation** (S3 to S6) are Core V2 work, done
  under the S0 freeze. Their **production** dispositions are unchanged and still decide production: A10 **DECISION REQUIRED (DG-4)**,
  A11 **MOVE V3**, Release and Payment production enablement **MOVE V3** (see the dispositions below and the
  [V3 roadmap](CORE-V3-ROADMAP.md)). No Billing, Payment or Release production deployment, configuration or credential is in scope of
  any S-stage; their routes are unmounted in production where the stage records say so.
- **S7 and S8: Owner scope decision (2026-11-01).** The frozen Core V2 architecture is kept (S0 §3.10: no Notification and no
  Organization route in Core V2; S0 §5 deferrals). **S7 is excluded from Core V2:** commercial IN_APP (C-3; NOT-01) is carried to the
  [V3 roadmap](CORE-V3-ROADMAP.md) with its requirements intact; administrator tenure (C-6; AUTH-09) stays an open decision, deferred
  with the lifecycle work; DG-3 (Notification e-mail and SMS production) stays an independent, unresolved decision that neither deploys
  nor disables the existing Notification Service. **S8 is excluded from this S-INT:** operator Organization creation (C-5) and human
  hierarchy reads are deferred with their F6/F7 dependencies (V3 roadmap); PR #319 is neither classified nor merged: a read-only,
  change-by-change A5.4-G1 assessment comes first, its RED changes stay blocked, and any reconciliation needs its own GO. R-6a (OD-R6a)
  stays **required Core V2 work** before the earlier of F6/F7 and the first lifecycle-enabled release (D-2); S-INT does not waive it.
- **S-INT** certifies the cross-service paths together on simulation, under its own authorization and record, only after S1 to S6 are
  each certified, under the strict entry rule of the execution roadmap §5 (D-3). **The final Core V2 S-INT covers S1 to S6**: S7 and S8
  are out of its scope by the Owner's explicit decision of 2026-11-01 (above). Every remaining condition of S1
  to S6 is classified in the [condition matrix](architecture/core-v2-stage-condition-matrix.md); S5 is certified pre-lifecycle under S0-C7;
  no development-level item is OPEN (BIL-12 was implemented, #424; F-INV-1, the invoice list's cursor, was fixed by #426, and its
  records close in the [S-INT readiness record](architecture/core-v2-s-int-readiness.md)). No verdict is promoted automatically: entry
  needs the Owner-approved S-INT readiness record. S-INT is not a production certification. **Its record, with a proposed verdict that takes
  effect only by the Owner's merge, is the [S-INT certification record](architecture/core-v2-s-int-certification.md).**
- **Production-track gates are unchanged and separate:** S1-R (with C-4, AP-R, NP-K), G-7 (no S-stage Auth, Organization or Audit image
  in production before M3 or a G6 baseline refresh), M2 → G7 → F6 → F7 → post-F7 backup, the pilot readiness gate M13 / A19 (DG-7).
  No S-stage shortens or reorders them.
- **Final Core Validation (Stage 22)** stays the absolute last full validation: after S-INT, the production track and the pilot or A19
  certification; never part of an S-stage or of S-INT.

### Compatibility and safety rules for V1 work

- Existing public contracts are preserved: HTTP status, `code`, response shape, event payloads, success bodies. Existing code-less
  errors stay code-less. Default English stays byte-identical.
- No breaking redesign inside V1. A change that would break a contract stops and goes to the owner.
- No production action (deploy, restart, `.env`, secrets, migrations, container changes) without a separate explicit authorization.
  Since V2-A.2, merging to `main` on the Auth paths (`apps/auth-service/**`, `libs/service-kit/**`, `package.json`,
  `package-lock.json`, `auth-service-docker-build.yml`) **builds** an Auth image and never deploys it; deploying an exact index digest
  is a separate, owner-authorized production mutation ([runbook](runbooks/auth-service-deploy.md)). Organization and audit-service
  deployments are manual and still rebuild `main` at dispatch; know a change's workflow impact before it merges.

### Final Core Validation

Final Core Validation (Stage 22) is the **absolute last** full Core validation: the expensive, platform-wide run that happens
**once**, only after the planned Core/platform work (including Core V2's committed scope), the required production gates (G6, G7,
F6, F7 and what follows them) and the appropriate V2 capability certifications are complete (owner decision, V2-A). Earlier records
that place it at the end of Core V1 or immediately after the cutover are historical and are superseded by this decision.

It is **not** re-run after each service, checkpoint or V2 phase. Each checkpoint gets its own focused validation instead: its tests,
negative controls, risk-based regression and CI (the [V2 validation protocol](architecture/core-v2-a-baseline-and-change-safety.md#8-v2-per-capability-validation-protocol)).

---

## Core V2: future / planned

> **PLANNED. NOT YET IMPLEMENTED.** Nothing in this section exists in the code unless a V1 section above says so. A Core V2 stage
> starts only when the owner authorizes it. No completion percentages are tracked here. (The Core V2 S-track's development and
> simulation work is in the [current checkpoint](#current-checkpoint) and its stage records; it is not production.)

Core V2 is the next platform architecture. It may redesign contracts deliberately, but only through explicit design documents
(ADR/ADD/SDD/TDD) and a migration plan, never by drift.

> **Rescoped 2026-10-13 (owner direction).** The table below is the original V2 stage list, kept unchanged for traceability. What
> remains in the V2 release, what is done and what moved to V3 is decided per stage in
> [Core V2 release scope: the Nawara Drive pilot](#core-v2-release-scope-the-nawara-drive-pilot).

| Stage | Scope (planned) | G6 label |
|---|---|---|
| **A0 Baseline** | the certified V1 baseline: service versions, API compatibility, deployment topology, infrastructure assumptions | 🟢 |
| **A1 Architecture** | service boundaries; standard bootstrap and service-kit adoption; Auth convergence; common request context; compatibility and migration strategy | 🟢 |
| **A2 Configuration & Secrets** | typed and validated configuration; environment separation; secret lifecycle and rotation; deployment contracts | 🟢 |
| **A3 Messaging** | broker conventions; event envelopes and versioning; retry, DLQ, idempotency; producer and consumer conventions; real-broker certification | 🟢 / 🟡 production |
| **A4 Authentication** | sessions, MFA/TOTP, recovery, WebAuthn, cookies, rate limits, service authentication, account lifecycle and security | 🟢 |
| **A5 Organization** | companies and organizations, memberships, ownership, invitations, organization lifecycle, the Auth–Organization interaction | 🔴 (design 🟡) |
| **A6 Authorization** | roles, permissions, policy evaluation, caller and service policies, ownership-aware authorization, cross-service enforcement | 🟡 |
| **A7 Audit** | event schema, accountability, producers, retention and querying, correlation, cross-service coverage | 🟢 |
| **A8 Notification** | templates, content localization, channels, delivery lifecycle, retries and fairness, preferences, observability, product contracts | 🟡 |
| **A9 File** | upload and download, authorization, metadata, limits, storage abstraction, failure handling, cleanup and lifecycle, security | 🟢 |
| **A10 Billing** | plans, subscriptions, billing entities, lifecycle and state, invoices and records, reconciliation, product integration | 🟡 |
| **A11 Payment** | provider architecture, webhooks, idempotency, reconciliation, failures, security, the Billing–Payment interaction | 🟡 |
| **A12 Observability** | logs, metrics, tracing, correlation, dashboards, health, alerts, redaction and privacy | 🟢 |
| **A13 Backup / Disaster Recovery** | automation, off-server storage, integrity, retention, restore automation and rehearsal, runbooks, RPO/RTO | 🟢 / 🟡 schedule |
| **A14 Security** | Auth/Authz, service authentication, secrets, rate limits, proxy trust, input handling, F13 (opaque internal errors), dependencies and supply chain, security regression | 🟢 |
| **A15 Developer / Platform Experience** | service templates, shared libraries, local environment, testing and CI conventions, documentation, generators, localization conventions | 🟢 |
| **A16 Product Integration** | for Nawara School, Nawara Drive and future products: API contracts, authentication, authorization, organization/tenant context, files, notifications, billing and payment, audit | 🟡 / 🔴 |
| **A17 Product Readiness** | end-to-end product workflows, failure paths, onboarding, permissions, operations, deployment readiness | 🔴 |
| **A18 Performance** | load testing, bottlenecks, database and broker behaviour, connection pools, caching, scaling, capacity and load balancing | 🟢 local / ⚪ production |
| **A19 Release Certification** | final V2 certification across architecture, services, security, integration, observability, DR, performance, product readiness, documentation and CI | 🔴 |

The G6 labels are defined under [G6](#g6-production-like-rehearsal); the reasons are in the
[V2-A record](architecture/core-v2-a-baseline-and-change-safety.md) §4. A0 includes **V2-A.2** (the Auth deployment transition:
a merge builds an immutable image, and production is deployed only by an explicit, owner-authorized deployment of an exact digest)
and **V2-A.3** (the `main` ruleset and the `production` environment). V2-A.2 is certified ([record](architecture/core-v2-a-2-certification.md)); V2-A.3 is certified records-based by A3.8, with A3.6 and A3.7 deferred ([record](architecture/core-v2-a-3-ci-and-ruleset.md) §8). **A0's immutable-digest deployment work (Organization and Audit)** follows the Auth model and is certified, with no production deployment ([record](architecture/core-v2-a0-immutable-deployments.md)). Stage A0 as a whole is certified with A3.6 and A3.7 deferred. The items left open by the retired 21.R1/21.R2 umbrella are placed in
A1, A3, A6, A12, A13, A14, A15 and A16 by the [V2-A record](architecture/core-v2-a-baseline-and-change-safety.md) §5.

**Ordering.** Stages are numbered by theme, not by order. Work is sequenced by dependency: A0 first; foundations (A1, A2, A3, A15)
before the services that adopt them; 🟢 and 🟡 work continues while G6 is deferred; the first 🔴 item stops V2 work until the
production track has run. Every capability is certified on its own by the
[V2 validation protocol](architecture/core-v2-a-baseline-and-change-safety.md#8-v2-per-capability-validation-protocol); A19 certifies
V2, and Final Core Validation follows it, last.

**Outside committed V2 scope: FUTURE / IDEA / REQUIRES SEPARATE SCOPE DECISION.** `accounting-service`, `location-service`,
`search-service` and `analytics-service`. They appear in
[`core-architecture.md`](architecture/core-architecture.md) as later services; that is not a V2 commitment. AI is not a Core
service at all: its runtime belongs to the separate future `nawara-ia` repository ([ADR-0055](adr/0055-ai-service-repository-boundary.md)).

### Core V2 release scope: the Nawara Drive pilot

**Owner direction (2026-10-13).** **Core V2** is the minimal, production-safe Core needed to launch Nawara Drive with its first paying
client. **Core V3** holds the capabilities that are not needed for that first delivery ([Core V3 roadmap](CORE-V3-ROADMAP.md)). The
rescoping moves work; it weakens nothing:

- Accepted [ADR-0062](adr/0062-initial-hierarchy-provisioning-and-first-platform-sequencing.md) stands. No Platform or Organization
  exists before F7 and the verified post-F7 backup, and Auth has no route that creates one. A real Drive client organization therefore
  needs the complete production ownership track: **G6 → pre-G7 backup → G7 → F6 → F7 → post-F7 backup**. Any change to that track
  needs its own analysis and explicit owner approval.
- An implemented or certified service is **not** production-ready until its production prerequisites are met and it is deployed under
  its own authorization.
- Controls that protect client identity data and client files stay in V2: authorization, tenant isolation, credentials, migrations,
  rollback, backup and restore.
- Final Core Validation stays the single, last, platform-wide validation ([Final Core Validation](#final-core-validation)). It is not
  repeated per service.
- Every moved stage keeps its original ID. Nothing is renumbered or erased; the original stage table above stays the requirement list.

#### Done and reused (not repeated)

| Work | State | Record |
|---|---|---|
| A0 (V2-A.1, V2-A.2, V2-A.3, immutable digests) | certified; A3.6 and A3.7 deferred (remaining work below) | V2-A records |
| A1, A2, A4, A15 | certified (repository, CI, local) | stage records |
| A3M.0 to A3M.7 | certified locally; F1 and F2 open | A3M record |
| A12.2 to A12.6 (local observability) | certified | A12 record |
| A13 Audit backup tooling; A14 supply chain and provenance | certified (production evidence gated) | A13, A14 records |
| Cutover G1–G5, F1–F5 | executed in production; never re-run | cutover record |
| G6-A, the G6 baseline refresh, the digest-set approval (rehearsal only), G6-B, G6-BV-I, G6-S1, G6-S2, G6-BV-S, G6-C, G6-D, G6-E, G6-F; **G6 CERTIFIED** (PR #311, `64b5030`) | certified, done or PASS | G6 plan §15–§22; G6 record (§14: certification and G7 reference) |
| A5.1 to A5.3; the merged A5.4 work (T1, D1, D2, AC1, A1, A2, A3, A5, R2); R3 alert carrier | merged or certified as recorded; not deployed, not activated | A5 record §9.2 |
| File Service V1 lifecycle (Stages 17.2–17.10) | certified; not in production | 17.10 record |

#### Remaining mandatory V2 work

| # | Work (original stage) | Depends on | Security relevance |
|---|---|---|---|
| M1 | G6 remainder: BV-S → C (F1–F7 rehearsal, including the F6 first-touch `ensure()` / marker item, A5 record §9.2) → D → E (restore, RPO and RTO) → F (G6). Rehearsal passed (2026-10-14), the first-touch item as the F6 readiness safeguard (the A5 code item stays open). **Done: G6 CERTIFIED 2026-10-14** (record approved by merge, PR #311, `64b5030`) | G6-S2 (done) | proves rollback, activation and restore before production |
| M2 | Fresh pre-G7 Auth + Organization backup, verification, `CORE_BACKUP_SCHEDULE` (cutover record §7; the removed variable's role is now taken by the schedule design, [M2 design](architecture/stage-21/stage-21-x-m2-pre-g7-backup-design.md), approved in principle 2026-10-15; B1, the scheduled path, implemented and inactive; E2, the restricted identity, and E3, its credentials, prepared in the repository; nothing installed or set). **NOT CERTIFIED**; no production step authorized | M1 (done) | recovery point before the one-way door |
| M3 | G7, then F6 (one-way door) and F7, then the post-F7 backup and its verification (cutover record §7; A4 production checkpoint: the Auth digest deployment, inside the certified digest set) | M2 | authority transition; production Tier B configuration check before each digest deployment (G6 plan §16.1) |
| M4 | A3.7 organization-secret restriction; A3.6 production access proof (performed with the first digest deployment) | none (A3.7); M3 (A3.6) | production credentials held only by the protected environment |
| M5 | A5.4 post-F7 prerequisites of ADR-0062: the corrected and certified `register-caller.sh` (`allowedPlatforms` reset), the attended `allowedPlatforms` scope procedure, the retirement of the Company-provisioning credential | M3 (decision gate DG-5 for early development) | least-privilege service scope; no standing provisioning credential |
| M6 | The Drive Platform and the pilot client's Organization, created by the active Owner with step-up through Organization Service (ADR-0062 §4) | M3, M5 | the tenant boundary of the client |
| M7 | A5.5 certification (C1–C6), with the A5 scope register recording each item moved to V3 by a dated owner record | M3 | authorization traceability |
| M8 | A9 File Service production enablement: register P1 (provider, DG-2), P2, P4, P5, P6, P7, P8, P11 (17.10 record §10); image and digest-deploy workflows on the A0 / A14 model (none exists for File Service today); its broker identity for the audit relay (an A3M.8 item) | DG-2; P3 and P10 decisions | client files: private bucket, encryption at rest, least privilege, backup, retention |
| M9 | A7 / A13: Audit kept running with its production backup (needs the Audit deployment that applies migration 0004); the A3M F2 finding (Audit first-writer residual) reviewed and dispositioned | M3 | accountability for security-relevant actions |
| M10 | A12.10 minimal: the R3 readiness-alert carrier installed in production (required before the first Auth image containing the readiness check); backup-failure alerting; File Service alert routing (P6) | M3, M8 | detection of an unready authority state or a failed backup |
| M11 | A16 Drive slice: the Drive ↔ Core API and authorization contract (endpoints, token claims, organization context, the platform-access check, the File Service policy entry, error codes). **Written 2026-12-16:** [Contract v1](architecture/core-product-integration-contract-v1.md); Drive has still to confirm it covers its first milestone | none | the contract the tenant-isolation tests verify |
| M12 | A17 Drive slice: cross-tenant isolation tests (organization A cannot read or act in organization B; a non-Drive Platform is refused; File access stays organization-scoped). **Test contract written 2026-12-16, nothing run:** [M12](architecture/core-product-acceptance-tests-m12.md) | M11 | tenant isolation |
| M13 | The pilot readiness gate (below), a focused subset of A19 | M1–M12 | single go / no-go for client data |

**V2, nonblocking** (alongside the pilot work): A14's repository settings (secret scanning, push protection, full-SHA requirement);
A13's production restore drill of the post-F7 backup is part of the pilot gate below.

#### Parallel Nawara Drive development

Drive does not wait for the production track. It builds against a local Core (the [developer guide](DEVELOPMENT.md); A15), through
Core's APIs only, never its libraries; it owns its business roles (ADR-0029); it uses the existing organization context (join codes and
memberships, ADR-0028 and ADR-0030; ADR-0043 is Proposed). M11 is written first, so both sides develop against one contract. No real
client data enters any environment before the pilot readiness gate passes.

#### Pilot readiness gate

**Proposed criteria; their acceptance is owner decision DG-7.** Before real client data:

1. G6 certified, including G6-E restore with RPO and RTO.
2. The pre-G7 and post-F7 backups verified; one isolated restore drill of the post-F7 backup.
3. F7 post-activation verification MATCH; Auth ready in production.
4. M12's tenant-isolation tests pass against the deployed digests.
5. M4 and M5 done: production credentials only in the protected environment; the provisioning credential retired; `register-caller.sh`
   corrected and certified; temporary registry tokens revoked.
6. The production Tier B configuration check passed before each digest deployment; migrations forward-only, roles before migrations.
7. M10 alerting live; the Auth → Audit relay healthy; M9 Audit backup taken.
8. M8 File Service prerequisites met, its restore procedure demonstrated, and decisions P3 and P10 recorded.
9. Every decision gate the pilot depends on (DG-1 to DG-8) is decided and recorded.

#### Owner decision gates (unresolved; nothing here is approved)

| Gate | Question | Blocks |
|---|---|---|
| DG-1 | Shared production (after the cutover) or a separate pilot deployment? A separate deployment would need its own complete fresh-path transition. | M6 onward |
| DG-2 | File storage provider (O2; register P1), together with P3 (malware scanning of user uploads) and P10 (legal retention durations) | M8 |
| DG-3 | Does the pilot need email or SMS? If yes: the Notification deployment, its provider credentials and the A3M F1 finding (forged events) become V2 work. **Still open;** which flows need delivery was verified 2026-12-16 ([Contract v1](architecture/core-product-integration-contract-v1.md) §10). | Notification's disposition |
| DG-4 | Manual (contractual) billing for the pilot, or automated entitlement checks (Billing, ADR-0044)? **Approved for design 2026-12-16:** both, through Owner-authorized contractual or pilot grants in Billing that create no payment ([ADR-0071](adr/0071-organization-license-periods-and-owner-grants.md)); not implemented, and production use stays undecided. | Billing's disposition |
| DG-5 | A narrow pre-F7 development exception for the `register-caller.sh` / `allowedPlatforms` correction (RED under A5.4-G1)? Without it, M5 starts after F7. | M5 timing |
| DG-6 | Any simplification of G6-D (monitoring demonstrations), for example limiting it to the signals production has? Needs its own analysis; until decided, G6 plan §8 and §13 apply unchanged. | M1 scope |
| DG-7 | Acceptance of the pilot readiness gate's criteria, and whether pilot onboarding requires A19 (Final Core Validation stays last either way) | client onboarding |
| DG-8 | Deferring Owner transfer and exceptional recovery (ADR-0059) to V3, and the mitigation for a lost single Owner (for example several registered MFA factors) | ADR-0059's disposition |

#### Disposition of every V2 stage

`KEEP V2 — BLOCKING`, `KEEP V2 — NONBLOCKING`, `MOVE V3` or `DECISION REQUIRED`. Moved items keep their IDs in the
[V3 roadmap](CORE-V3-ROADMAP.md).

| Stage | Disposition | Reason / dependency |
|---|---|---|
| A0 | done; A3.7 and A3.6 **KEEP V2 — BLOCKING** (M4) | credential protection |
| A1, A2, A15 | done | reused |
| A3 | A3M.0–A3M.7 done; File's broker identity **KEEP V2 — BLOCKING** (M8); F2 review **KEEP V2 — BLOCKING** (M9); F1 **DECISION REQUIRED** (DG-3); the rest of A3M.8 **MOVE V3** | production messaging only as the pilot needs it |
| A4 | done; the Auth digest deployment **KEEP V2 — BLOCKING** (M3); JWT key-ring activation and its minimum-image gate **MOVE V3** | the existing signing configuration serves the pilot |
| A5 | the production track and ADR-0062 prerequisites **KEEP V2 — BLOCKING** (M1–M7); ADR-0060 lifecycle runtime, ADR-0061 repair activation, the ADR-0063 remainder, A5.4-AS1, A5.4-K1 **MOVE V3**; ADR-0059 **DECISION REQUIRED** (DG-8) | authority transition is mandatory; advanced lifecycle is not |
| A6 | **MOVE V3** (full policy evaluation); tenant isolation stays in V2 through M12 | Drive owns its roles; Core enforces membership and platform access |
| A7 | basic Audit **KEEP V2 — BLOCKING** (M9); retention, querying and cross-service coverage **MOVE V3** | accountability now, extensions later |
| A8 | **DECISION REQUIRED** (DG-3); **MOVE V3** if not needed | depends on the pilot's channels |
| A9 | production enablement **KEEP V2 — BLOCKING** (M8); default tuning (P9) and later features **MOVE V3** | client files |
| A10 | **DECISION REQUIRED** (DG-4); **MOVE V3** if billing is manual. Development and simulation: Core V2 S3, S5, S6 (G-2, DOC-3); this production disposition is unchanged | — |
| A11 | **MOVE V3**. Development and simulation (simulation provider only): Core V2 S4 to S6 (G-2, DOC-3); this production disposition is unchanged | no real gateway exists; the client pays outside Core |
| A12 | A12.2–A12.6 done; minimal A12.10 **KEEP V2 — BLOCKING** (M10); A12.7–A12.9 and the rest of A12.10 **MOVE V3** | detection of failures that endanger data |
| A13 | Auth + Organization schedule and backups **KEEP V2 — BLOCKING** (M2, M3); File and Audit backups (M8, M9); restore automation beyond that **MOVE V3** | recovery of client data |
| A14 | done; repository settings **KEEP V2 — NONBLOCKING** | secret leakage prevention |
| A16 | Drive slice **KEEP V2 — BLOCKING** (M11); other products **MOVE V3** | — |
| A17 | Drive slice **KEEP V2 — BLOCKING** (M12, M13); other products **MOVE V3** | — |
| A18 | **MOVE V3** | pilot scale |
| A19 | the pilot readiness gate **KEEP V2 — BLOCKING** (M13); the relation of A19 to pilot onboarding **DECISION REQUIRED** (DG-7) | — |
| Final Core Validation | unchanged: absolute last | — |
| Release, Payment services | **MOVE V3** (production enablement). Development: Release owner reads (S2-Rel), Payment (S4 to S6), not production (G-2, DOC-3) | not Drive pilot dependencies |

---

## The V1 / V2 boundary

| Area | Core V1 | Core V2 |
|---|---|---|
| Status | current, real, partly in production | planned, future |
| Purpose | stabilize, refactor and certify the existing platform | the next platform architecture |
| Compatibility | existing contracts preserved | deliberate migrations may be designed |
| Breaking redesign | avoided; stops and goes to the owner | only through explicit design and a migration plan |
| Localization | the R0–R11 refactor program (ADR-0054) | a native platform convention (A15) |
| Authentication | the existing Auth implementation | planned convergence and evolution (A1, A4) |
| Admin integration | existing APIs where they exist | the primary future target |
| New contracts | only when explicitly required | designed systematically |

**Rules:**

- Do not implement a Core V2 roadmap item while working on Core V1 unless the owner explicitly authorizes it.
- Planned Core V2 behaviour is not evidence that the behaviour already exists in Core V1.
- Accepted ADRs remain binding for V1. A V2 design that departs from one supersedes it with a new ADR; it is never edited away.

---

## Nawara Admin

**Nawara Admin** (`nawara-admin`) is a **separate repository**: an operator frontend that consumes Core APIs. It is not a Core
microservice and holds no Core business rule. It may be developed in parallel with Core.

```text
                 NAWARA PLATFORM

       ┌─────────────────────────────┐
       ▼                             ▼
   nawara-core                  nawara-admin
   backend platform             operator frontend
       │                             │
       └────── API CONTRACTS ────────┘
```

Two accepted decisions already govern it:

- [ADR-0041](adr/0041-administrative-capabilities-are-domain-owned-client-neutral-apis.md): administrative capabilities are APIs of
  the domain service that owns the data, client-neutral, and authorized by the server on every request. Any access or composition
  layer holds no business rule, authority or state.
- [ADR-0050](adr/0050-platform-administration-and-verified-human-authority.md): a privileged human presents their **own** Auth bearer
  to the target service, which verifies them live. Headers, body fields and links are never authority. There is no delegated-human
  token system.

> **Terminology.** "Operator" in this section means a person using Nawara Admin. In Core V1, `operator` is also a specific Auth
> account kind (`owner | operator | member`, [ADR-0012](adr/0012-owner-managed-operator-schedule-and-blocking.md)), and today's
> human platform administration (Release, Audit) is performed by the **owner** of the operating Company. Which Core identities may
> use which Admin capability is an authorization decision for Core (A6), not an Admin assumption.

### Contract states

Every Admin feature declares which state its backend contract is in.

| State | Meaning | Admin may |
|---|---|---|
| 🟢 **EXISTING / CONFIRMED** | the endpoint exists in Core today; its contract is the service's OpenAPI at `GET /<service>/docs` (mounted only when `SWAGGER_PASSWORD` is set, behind basic authentication) | integrate directly (and check whether that service is in production) |
| 🟡 **PLANNED V2 / MOCKED** | the capability is in the accepted V2 direction; no real endpoint yet | build UI, domain models, an API interface, a mock adapter and mock data. **The mock is not the backend contract.** |
| 🔴 **UNDEFINED** | Core has not established the contract | design UX, placeholders and frontend-only view models. **No permanent backend API or schema may be declared;** a Core design decision comes first. |

Existing human-facing administration in Core V1 (🟢; exact routes in each service's `/docs`):

| Service | Human administration that exists | In production |
|---|---|---|
| auth-service | authentication (password, TOTP, WebAuthn, step-up), grants, owner administration of operators and members | yes |
| organization-service | Company/Platform/Organization reads and admin writes (`/organization/admin/…`) | yes, not authoritative |
| audit-service | owner read of one organization's audit records (`/audit/owner/…`) | yes |
| release-service | owner withdrawal and minimum-version administration (`/release/admin/…`) | no |
| billing-service | Owner routes for Platform configuration, the personal catalog, fees, and financial cases (`/billing/admin/…`); **no license administration yet** | no |
| payment-service | Owner routes for financial cases; see its `/docs` | no |

### Frontend structure (mock versus real)

```text
Angular component
       │
       ▼
Facade / store
       │
       ▼
Domain API interface
       ├──── Mock adapter          (🟡 PLANNED, 🔴 UNDEFINED)
       └──── Core HTTP adapter     (🟢 EXISTING)
```

Components never know whether their data is mocked or real. Moving a feature from mock to real replaces an adapter, not the UI.
This document prescribes the layering, not a state library; that choice belongs to the Admin project.

### Organization context (Admin / V2 product direction, not implemented)

```text
Global context
 ├── Platform overview · Organizations · Users/identity · Licenses
 ├── Billing · Payments · Services · Audit · Platform operations
 │
 ▼ select an organization
Organization context
 └── Overview · Users · Roles/permissions · Licenses · Billing · Payments · Files · Notifications · Audit
```

Selecting an organization is **context selection, not authentication**. The operator stays the same authenticated human; Core
authorizes each request from the operator, the organization and the requested action (ADR-0050). No token claim, header or
endpoint for "switching" exists or is implied.

### Licenses: ownership decided, operator contract undefined

The intended Admin flow is: Licenses → Create → select organization → select product (Nawara School, Nawara Drive, future
products) → plan / entitlements → validity / limits → review → activate.

What exists today:

- **Ownership is decided:** entitlement belongs to **billing-service**
  ([ADR-0038](adr/0038-entitlement-in-billing-service.md), shape in
  [ADR-0044](adr/0044-subscription-entitlement-final-model.md): one organization-scoped Subscription; there is no `License` or
  `UserSubscription` entity). Authentication never depends on entitlement ([ADR-0026](adr/0026-authentication-is-not-entitlement.md)).
- **No human API exists** to create or change an Organization's subscription or entitlement. Billing's existing Owner routes cover Platform
  configuration, the personal catalog, fees and financial cases, not licenses.

The license-management contract was **defined on 2026-12-16 and is not implemented**:
[Contract v1](architecture/core-product-integration-contract-v1.md) §2 and §7.2 (Owner only; packages CP-2 to CP-7). Fields
such as `maxUsers`, `storageQuota`, `features`, `validity`, `plan` or API access are **not** backend fields because a screen
needs them; features and limits are opaque keys in a versioned entitlement profile. "License" is only the product-facing word for Billing's
subscription, grant and entitlement: there is no License entity ([ADR-0071](adr/0071-organization-license-periods-and-owner-grants.md), Proposed).

### Domain boundaries (not collapsed for the UI)

| Domain | Owns |
|---|---|
| Release | products, components, releases, client compatibility (ADR-0051); never entitlement |
| Billing | what is owed and what is entitled: catalog, prices, invoices, Subscription/Entitlement |
| Payment | how money moved: payments, attempts, provider webhooks, reconciliation |
| Auth / Organization | who the actor is, and which organization and authority they act in |

An Admin screen may combine several of these; the backend contracts stay separate.

### Authorization

Admin should be permission-aware: it may hide or disable actions the operator cannot perform. **Frontend authorization is not
security enforcement.** Core is authoritative, and every privileged operation is enforced server-side by the owning service.

### Localization

Admin is designed for English, French and Arabic, with an RTL-capable layout for Arabic. Frontend localization is the Admin
project's concern. Core's localized `message` is for display only. Application behaviour keys on stable machine values
(`code`, status, enums), **never on parsing a Core human message** (ADR-0054).

---

## Where the detail lives

| Subject | Authority |
|---|---|
| Status and direction (this roadmap), V1/V2 boundary, Admin relationship | this document |
| Core V3: the work deferred from V2 by the 2026-10-13 rescoping, with original stage IDs, reasons, dependencies and security notes | [`CORE-V3-ROADMAP.md`](CORE-V3-ROADMAP.md) |
| Decisions | [`docs/adr/`](adr/) |
| Service architecture and boundaries | [`core-architecture.md`](architecture/core-architecture.md), [`financial-architecture.md`](architecture/financial-architecture.md) |
| One service's design | [`docs/sdd/`](sdd/) and the service's README |
| Exact API contract | the service's OpenAPI at `GET /<service>/docs` (JSON at `/<service>/docs-json`; mounted only when `SWAGGER_PASSWORD` is set, behind basic authentication) |
| Production facts and gates | [`stage-21-x-cutover-record.md`](architecture/stage-21/stage-21-x-cutover-record.md), [`docs/runbooks/`](runbooks/) |
| Product integration | [`core-product-integration-guide.md`](architecture/core-product-integration-guide.md) |
| Error localization and the per-service error-code index | [`core-error-localization.md`](architecture/core-error-localization.md) |
| Core V1 refactor certification (R11) | [`core-v1-refactor-certification.md`](architecture/core-v1-refactor-certification.md) |
| Core V2 baseline, G6 labels, V2 scope, 21.R1/21.R2 disposition, deployment and `main` risks, V2 validation protocol | [`core-v2-a-baseline-and-change-safety.md`](architecture/core-v2-a-baseline-and-change-safety.md) |
| V2-A.1 closure and V2-A.2 certification (Auth build ≠ deploy; gate history; production evidence) | [`core-v2-a-2-certification.md`](architecture/core-v2-a-2-certification.md) |
| V2-A.3 A3.1 to A3.8: owner decisions, the `core-ci-passed` check, the `main` ruleset, the `production` environment, the A3.8 certification (A3.6 / A3.7 deferred) | [`core-v2-a-3-ci-and-ruleset.md`](architecture/core-v2-a-3-ci-and-ruleset.md) |
| V2 A0: Organization and Audit immutable-digest deployment; generic build and deploy guards | [`core-v2-a0-immutable-deployments.md`](architecture/core-v2-a0-immutable-deployments.md) |
| V2 A14: supply chain and build provenance (SHA-pinned actions, pinned bases, SBOM, GitHub artifact attestations, attestation-verifying deploys) | [`core-v2-a14-supply-chain.md`](architecture/core-v2-a14-supply-chain.md) |
| V2 A13: Audit backup and restore coverage (O1–O6, the O3-B privilege finding, design, evidence) | [`core-v2-a13-audit-backup.md`](architecture/core-v2-a13-audit-backup.md) |
| V2 A12: observability (kit metrics, logging and PII, local collection, Grafana dashboards, alert rules, integration, local certification) | [`core-v2-a12-observability.md`](architecture/core-v2-a12-observability.md) |
| V2 A1: architecture (scope, A1.0 findings, owner decisions OD-A1-1 to OD-A1-6, the review of every Proposed ADR, A1 targets) | [`core-v2-a1-architecture.md`](architecture/core-v2-a1-architecture.md) |
| V2 A2: configuration and secrets (findings, owner decisions, A2.1 to A2.5, the A2 certification) | [`core-v2-a2-configuration-and-secrets.md`](architecture/core-v2-a2-configuration-and-secrets.md) |
| V2 A15: developer and platform experience (A15.0 scope and owner decisions, the phases, A15.1 CLI configuration hygiene, A15.2 developer path, A15.3 test determinism, A15.4 conventions, the A15 certification) | [`core-v2-a15-developer-experience.md`](architecture/core-v2-a15-developer-experience.md) |
| V2 A4: authentication (A4.0 inventory, preserved guarantees, owner decisions OD-A4-1 to OD-A4-8, convergence and key-ring requirements, the A4.1 to A4.9 stages, validation, deployment exclusion) | [`core-v2-a4-authentication.md`](architecture/core-v2-a4-authentication.md) |
| V2 A5: organization (A5.0 inventory, authority today and after F7, the Auth ↔ Organization interaction, classification, the production gate, proposed sub-stages A5.1 to A5.5, owner decisions OD-A5-1 to OD-A5-5 (OD-A5-3 decided through ADR-0059; OD-A5-1 decided through ADR-0060; OD-A5-4(a)–(d) decided through ADR-0061; OD-A5-2 decided through ADR-0062; OD-A5-4(e) and OD-A5-5 decided through ADR-0063; A5.2 completed and A5.3 closed, architecture only, 2026-10-09 (#263); ADR-0017 and 0020 superseded, 0022 and 0024 deferred to A6), ADR review priorities, the A5.2 review record of the ten Organization ADRs) | [`core-v2-a5-organization.md`](architecture/core-v2-a5-organization.md) |
| V2 A5.4-D1: implementation specifications for ADR-0059 to ADR-0063 (lifecycle, owner transfer and recovery, reference repair, provisioning and the authority transition, shared-service contracts; draft, documentation only, decides nothing) | [`core-v2-a5-4-implementation-specifications.md`](architecture/core-v2-a5-4-implementation-specifications.md) |
| V2 A5.4-D2: operational runbook drafts and readiness specifications (G6 preparation, F7 and post-F7 recovery, provisioning tooling, lifecycle and ownership operations; draft, documentation only, executes and authorizes nothing) | [`core-v2-a5-4-operational-runbooks.md`](architecture/core-v2-a5-4-operational-runbooks.md) |
| V2 A5.4-D2: Auth readiness during the F6 transition (decision record: six approaches compared; owner rulings in principle of 2026-10-10: not ready with direction-specific reasons, source-first mirroring; nothing implemented) | [`core-v2-a5-4-f6-transitional-readiness.md`](architecture/core-v2-a5-4-f6-transitional-readiness.md) |
| V2 A5.4-AC1: reference-repair audit contract (decision record: two producer-less actions; failure and mismatch semantics open, decided in principle by batch 2; no library change) | [`core-v2-a5-4-ac1-repair-audit-contract.md`](architecture/core-v2-a5-4-ac1-repair-audit-contract.md) |
| V2 A5.4-AC1 batch 2: reference-repair failure and incident audit decisions (collapsed 404, operational failures, anchor mismatch, denial write mode; no catalog change) | [`core-v2-a5-4-ac1-batch2-decisions.md`](architecture/core-v2-a5-4-ac1-batch2-decisions.md) |
| V2 A5.4-A2: `ensure` resolve/place split (design and test plan, merged as PR #278; implementation merged as PR #279 and validated, behavior unchanged; not deployed, not activated; the G6 baseline-refresh timing rule of the A5 record §9.3 A.3 still applies) | [`core-v2-a5-4-a2-ensure-split-design.md`](architecture/core-v2-a5-4-a2-ensure-split-design.md) |
| V2 A5.4-A3: reference repair route with S1 and S2 (design and test plan, merged as PR #280; the architecture-owner decisions are documented (rulings of 2026-10-10); the producer-scope check O2 is merged as PR #283; the A3 rulings are merged (PRs #284 and #286); **A3 is merged as PR #287 (`fcf5806`), not deployed and not activated** (pull-request CI green; the RED-exception merge approval is NOT VERIFIED; deployed-image compatibility O1 was not demonstrated before the merge); the next G6 baseline refresh must include it; O7 requires operational monitoring before activation; deployment and activation remain separate gated actions) | [`core-v2-a5-4-a3-reference-repair-design.md`](architecture/core-v2-a5-4-a3-reference-repair-design.md) |
| V2 A5.4-A5: Auth hierarchy-authority readiness check (design and test plan, documentation only: the source/marker matrix, direction-specific reasons, monitoring only, test and mutation plan, G6 timing; the implementation stays a RED exception, not authorized; owner rulings R1 to R4 of 2026-10-10: `frozen` is not ready in every environment, a frozen backup stays valid, a reviewed alert mechanism is required before the first production deployment of an Auth image containing the check and for later Auth deployments, including F6-related redeployments, the diagnostics are confirmed; implementation committed as `da0fd957` (tests T1 to T19 and the mutation checks pass, T20's static part holds and `test:deploy` was not run); **merged as PR #291 (`64ad8e3`, 2026-10-10; 24/24 checks), not deployed, not activated**; the compatibility evidence and the image-pinning statement are in the pull request; the explicit RED-exception merge approval is **NOT VERIFIED — approval evidence unavailable**; certified only in G6 (reconciled 2026-10-12, the design's §15)) | [`core-v2-a5-4-a5-readiness-design.md`](architecture/core-v2-a5-4-a5-readiness-design.md) |
| V2 A5.4-A5 R3: operational alert carrier (design record: production has no alerting today; a lightweight host-local `/ready` carrier with one private receiver and an independent heartbeat proposed as the certified equivalent R3 allows; the design's owner decisions approved on 2026-10-11 for provider-neutral code only, the provider and demonstration decisions still open; implemented under `infra/alerting/` with tests and a runbook (PRs #294–#296; Pushover and Healthchecks.io); **demonstrated on the nonproduction lab host on 2026-10-11 and owner-certified CERTIFIED — PASS WITH LIMITATIONS (NONPRODUCTION)** (the record's §17; deviations D1–D4 accepted; S1 remediated for the lab, owner-attested); **not installed in production**: installation and every Auth deployment stay separately authorized) | [`core-v2-a5-r3-alert-carrier.md`](architecture/core-v2-a5-r3-alert-carrier.md) |
| V2 A5 R2: independent source review of the frozen-backup restore-drill change (PR #292; PASS WITH LIMITATIONS for the source only; no code change required; packaged-image capability probe PASSED 2026-10-12 (§5); a real restore drill is not done; R2 not certified) | [`core-v2-a5-r2-restore-drill-review.md`](architecture/core-v2-a5-r2-restore-drill-review.md) |
| V2 A5.5: acceptance criteria (ADOPTED 2026-10-12: C1–C6 binding, C7 production boundary; A5.5 not started) | [`core-v2-a5-5-acceptance-proposal.md`](architecture/core-v2-a5-5-acceptance-proposal.md) |
| V2 A3M: messaging (A3M.0 inventory and findings G1–G10, owner decisions OD-A3M-0 to OD-A3M-7, the A3M.0 to A3M.8 phases, the G7 proof, A3M.1 records and policy) | [`core-v2-a3m-messaging.md`](architecture/core-v2-a3m-messaging.md) |
| Core V2 S0: the frozen architecture of the eight services (owner decisions, invariants FC-n / DB-n, deferral register) | [`core-v2-s0-architecture-freeze.md`](architecture/core-v2-s0-architecture-freeze.md) |
| Core V2 S1–S8, S-INT and Final Core Validation: execution order, certification gates, gate register, DOC register | [`core-v2-s-execution-roadmap.md`](architecture/core-v2-s-execution-roadmap.md) |
| Core V2 contracts: D-A2 receipts and the AR-04.6 contract register (routes, errors, idempotency, per-slice implementation status) | [`core-v2-d-a2-auth-authorization-receipts.md`](architecture/core-v2-d-a2-auth-authorization-receipts.md), [`core-v2-d-a2-contract-register.md`](architecture/core-v2-d-a2-contract-register.md) |
| Core V2 stage records and certification evidence: S1 (and S1e-5), S2, S3, S4, S5, S6; the S1–S6 condition matrix ([`core-v2-stage-condition-matrix.md`](architecture/core-v2-stage-condition-matrix.md)); the S-INT certification record ([`core-v2-s-int-certification.md`](architecture/core-v2-s-int-certification.md)) | [`S1`](architecture/core-v2-s1-event-security.md), [`S1e-5`](architecture/core-v2-s1e5-integrated-certification.md), [`S2`](architecture/core-v2-s2-independent-foundations.md), [`S3`](architecture/core-v2-s3-billing.md), [`S4`](architecture/core-v2-s4-payment.md), [`S5`](architecture/core-v2-s5-assistance-and-cash-obligations.md), [`S6`](architecture/core-v2-s6-financial-certification.md) |
| On-demand real-broker certification in GitHub Actions | [`real-broker-certification.md`](runbooks/real-broker-certification.md) |

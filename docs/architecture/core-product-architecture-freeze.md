# Core product architecture: freeze checklist and gate register

- **Status:** 2026-12-16. The architecture is **not frozen yet**.
- **Scope:** what Nawara Admin, Nawara Drive and later products need from Core. It approves no implementation and no production use.
- Contract: [Contract v1](./core-product-integration-contract-v1.md). Tests: [M12](./core-product-acceptance-tests-m12.md).

## 1. Freeze checklist

| # | Criterion | State |
|---|---|---|
| 1 | D1 to D4 are decided and recorded | **Done** 2026-12-16 (D3 conditional: design only) |
| 2 | The Owner accepts ADR-0071, and sets the status of ADR-0043, ADR-0044 and ADR-0045 | **Open:** texts prepared, all four `Proposed` |
| 3 | Contract v1.0 is merged; every route is E, N with a package, or G | **Open:** this change |
| 4 | The three licensing concepts and their one source of truth are accepted | **Done** (B1, D1) |
| 5 | The freshness rules and the product identity rule are accepted | **Done** (D4, B4) |
| 6 | The browser session specification is accepted | Direction **done** (D2); the specification (contract §4) is **open** until this change is accepted |
| 7 | DG-4 is closed for the pilot's scope, and the external accounting question has an owner | **Open:** approved for design; accounting review not assigned |
| 8 | DG-3 is closed for the pilot's scope | **Open:** facts verified (contract §10) |
| 9 | M12 is accepted as the list every package is measured against | **Open:** this change |
| 10 | Admin's license mocks match contract §7.2 | **Open** (Admin repository) |
| 11 | Drive confirms that contract §3 to §7 cover its first milestone | **Open** (Drive repository) |

After the freeze, a Core change for a product needs a contract entry and an Owner decision.

The freeze does **not** need the code packages to be finished, D3's safeguards to be approved, F7, or any production approval. **Product
work does not wait for the freeze** either: what can start, and when, is in contract §9.

## 2. Gate register: development or production?

**Blocks development** means that work in development or simulation must wait. Every gate blocks production use of what it covers.

### 2.1 Gates that block some development

| Gate | Blocks in development | Does not block | State |
|---|---|---|---|
| **CP packages' own approval** | each package until its Owner GO | Admin and Drive work on existing routes | CP-1 to CP-10 not started |
| **D3 safeguards** | CP-10 | everything else | conditional |
| **F7** (Organization Service becomes the authority) | human Organization reads (ORG-00) and the changes A5.4-G1 locks | entry, membership, licensing, Admin with a labelled fixture | gated |
| **DG-5** (early correction of `register-caller.sh`) | that script only | local callers, which are configured directly | open |
| **F-29** | provider-fact association | product work | locked |
| **Option B, P3** | those designs | product work | disabled; deferred |

### 2.2 Gates for production only

| Gate | Needed before | State |
|---|---|---|
| **PG-1** G7, F6 and **F7** | any production entitlement read, so any licensed product | gated |
| **PG-2** production deployment of Billing (digest workflow, database, roles, backups, alerting) | production licensing | not started |
| **PG-3** File storage provider, and its retention and malware decisions (DG-2) | production files | open |
| **PG-4** a real payment provider and real-money approval | electronic payment; **not** contractual grants | no provider; not approved |
| **PG-5** professional review of contractual invoicing outside Core | the first real contractual grant | open |
| **PG-6** catalog values (OD-05) | the first real catalog | open |
| **PG-7** strict-mode Audit acceptance, and the audit producers' production certification | production licensing audit | open |
| **PG-8** Notification in production, or a documented pilot without it (DG-3) | operators, contact verification, messages | open |
| **PG-9** the user's address behind a product backend (contract §4) | any web product with real users | open; needs a design decision |
| **PG-10** M12 run B on the deployed digests | any real client data | not run |
| **PG-11** the product identity environment check | each product's go-live | not built |
| **PG-12** the pilot readiness gate (M13; criteria under DG-7) | any real client data | open |
| **PG-13** Final Core Validation | the end of Core V2; always last | not run |

### 2.3 Open decisions that affect neither product's development

R3-F2, OD-RLSC-1 and DO-76 stay **open**. They concern refund and reconciliation policy, not licensing by grant.

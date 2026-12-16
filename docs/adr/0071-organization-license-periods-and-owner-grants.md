# 0071. Organization license periods and Owner-authorized grants

- **Status:** Proposed <!-- Proposed | Accepted | Rejected | Superseded by ADR-000X --> (the Owner approved the direction on 2026-12-16,
  decisions B1, DG-4 and D1 with an invariant clarification; this text awaits explicit acceptance. **Not implemented.**)
- **Date:** 2026-12-16
- **Deciders:** Anwar (project owner)

> **Amends [ADR-0044](./0044-subscription-entitlement-final-model.md)** when accepted: Part A's single mutable period row and its immutable
> product and price, B3's guard, and B-023 for a change **between** periods only. ADR-0044's ownership, its derived entitlement, its
> `{ valid, expiresAt }` result, its calendar rules and its routing record stand. It does not change ADR-0038's ownership principle, ADR-0045
> or any refund, dispute or settlement rule. Contract: [Core Product Integration Contract v1](../architecture/core-product-integration-contract-v1.md).

## Context

Nawara needs to license an Organization under a contract or a pilot before any payment provider exists, and to suspend, revoke and renew that
license. Billing already owns the Organization Subscription and derives entitlement from it, so a second licensing service would create a
second source of truth. The current shape cannot carry the need:

1. **Early renewal removes access (defect).** There is one row per Organization, with one period. An early renewal moves
   `currentPeriodStart` to the old period's end, which is in the future, and entitlement then answers "not started" until that day. Billing
   is not in production; no customer is affected.
2. One row cannot hold a queued period, a profile for each period, or history.
3. Product and price can never change. A payment for another price is recorded as a conflict and gives no license.
4. A period may exist only with a settlement (B3), so a contract without a payment cannot be expressed honestly.
5. A settlement moves `expired` back to `active` and clears a termination, so a late payment could undo a revocation.

## Options considered

1. **A separate license service or a License entity.** A second source of truth beside Billing. Rejected.
2. **Keep the single row and stop only its start date from moving.** Small, and it fixes the defect, but there is still no history, no profile
   per period, no change of price, and no place for a grant. Rejected.
3. **Record grants as fabricated settlements or zero-amount payments.** It would reuse B3 as it is, but it falsifies financial evidence.
   Rejected.
4. **An append-only list of periods, each with exactly one source.** Chosen.

## Decision

We choose **option 4**, inside billing-service.

### 1. Three concepts

The **commercial subscription** (which offering), the **license grant** (who authorized a period without a payment) and the **effective
entitlement** (access now) stay distinct. Entitlement is derived from the period list and the access blocks, and from nothing else. It is not
stored.

### 2. Periods

A **period** is one immutable row: Organization, Platform, product, price, original start and end, billing anchor, profile version, and
**exactly one source**: a verified settlement **or** a grant. Ending a period early never edits it. A separate append-only **end record**
says that it was **cut** at an instant (it was running), **cancelled** (it had not started), or that its **grace was ended** (it was over and in
grace). A period's **effective span** is:

| Period | Effective span |
|---|---|
| no end record | `[original start, original end)` |
| cut at *t* | `[original start, t)` |
| cancelled | empty |
| grace ended at *t* | unchanged: `[original start, original end)`; its grace stops at *t* for good |

### 3. Invariants

| # | Invariant |
|---|---|
| **L-1** | **No overlap.** For one Organization on its licensed Platform, the effective spans of any two periods never share an instant, **whatever their product, price, profile version or source**. The scope is `(organizationId, platformId)`, never one subscription row or one product. Original spans may overlap when the earlier period was cut or cancelled |
| **L-2** | **One Platform.** A period's product belongs to the Organization's own Platform. An Organization never holds a period on another Platform |
| **L-3** | **One source.** A period has a settlement or a grant, never both, never neither, recorded in the same transaction. A source creates at most one period |
| **L-4** | **No lost access.** Adding a period never shortens, moves or hides an existing one. If access is valid before an early renewal, it is valid immediately after it |
| **L-5** | **History is permanent.** Periods, end records, grants and access blocks are never updated or deleted, except that a block is closed once by a separate lift record |
| **L-6** | **No return.** A cut or cancelled period, or an ended grace, never becomes effective again, by a lift, a renewal, a settlement or a migration |
| **L-7** | **Revocation barrier.** While an access block is open, entitlement is not valid, whatever arrives. A settlement never closes a block |
| **L-8** | **Financial integrity.** No command here creates, changes or refunds an invoice, payment, settlement or provider fact. A verified settlement is always recorded, even when it gives no access |

The **database** must enforce L-1 to L-3 and L-5 under concurrent transactions; a check in code alone is not enough. All changes for one
Organization are serialized by one lock per Organization, not per subscription row. CP-4 chooses the mechanism and proves it.

### 4. Start, end and anchor

- **Start.** A new period starts at the effective end of the last one when renewal is early, on time or inside a grace that
  was not ended. Otherwise it starts at the settlement or grant instant. It never starts before the effective end of a period or before the
  latest revocation. Cancelled periods do not
  count. A different product or price follows the same rule: it is queued after existing periods, with no proration.
- **End.** The existing calendar function, from the period's start, anchor and price. A grant's term is a whole number of the price's
  intervals.
- **Anchor.** Each period stores its own. A monthly or yearly period that **follows without a gap** keeps the previous monthly or yearly
  anchor, **also when the product, price or profile changes**, so 31 January → 28 February → 31 March is preserved. A new anchor (the period's
  start) is set after a gap, after a revocation, or when the previous period had no calendar anchor. Day and week prices have none.
- **Grace.** The fixed 24 hours (ADR-0044 B13) follow only the last consecutive period that ended normally. A cut or cancelled period gives
  none, a revocation during grace ends that grace permanently, and grace never overlaps or delays a later period.

### 5. Commands

Owner only, under a Platform of the Owner's Company:

| Command | Effect |
|---|---|
| **Grant** (`contract` or `pilot`) | adds a period with a contract reference; the price names the offering and its interval, and **nothing is charged** |
| **Renew** | a further grant, or a settlement |
| **Expiry** | no command: it follows from the spans and grace, and needs no job |
| **Suspend / lift** | opens or closes an access block. Periods keep running and are not extended (B-024 stays deferred) |
| **Revoke** | in one transaction: cuts the current period (or ends the current grace), cancels every later one, and opens a block with reason `revoked`. It works in every state, also after expiry. No refund is implied |

After a revocation, a late settlement is recorded and may add a period (L-8), but gives no access until the Owner lifts the block (L-7). That
period's time runs while the block is open. Whether money is returned is a separate decision under the existing refund rules.

Each command needs the Owner's own bearer, verified live; a step-up by **TOTP or passkey only**; a single-use Auth receipt bound to that exact
command; an `Idempotency-Key`; and one audit record in the same transaction.

### 6. Profile versions

A period keeps the profile version that was current when the period was added. Publishing a new version never changes an existing period, and
a profile change alone never creates or splits a period.

### 7. Migration requirements (CP-4; not designed or run here)

Forward-only. Every existing established row becomes one period with its own anchor and latest settlement. An existing termination becomes an
end record, so no ended access returns (L-6). A row that cannot be explained stops the migration. The columns on `subscription` that hold a
period stop deciding access. The uniqueness of one row per Organization, the immutable product and price, the settlement's foreign keys and
B3's deferred guard change together, in one reviewed package.

Rows that were renewed early need care: their single period no longer shows the earlier, still running one. The migration rebuilds it from the
append-only settlements and transitions, or refuses.

## Consequences

- **Easier:** early renewal is safe, history is complete, a price can change between periods, and contractual and pilot licenses exist
  without false financial records.
- **Harder:** Billing's settlement write, entitlement read and lifecycle guards all move to the period list, in a migration that must be
  proven against existing development data. `terminate()` cannot be reused as it is: it refuses some states and opens its own transaction.
- **Given up for now:** changes inside a period, proration, pause and resume, operator commands, and paid licenses for Owner-created products.
- **Accounting:** how contractual invoices are issued and recorded outside Core needs professional review before real use.
- **Follow-up:** packages CP-2 to CP-7; the Billing SDD is updated by the package that changes the behaviour.

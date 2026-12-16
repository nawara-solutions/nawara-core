# M12: product acceptance test contract

- **Status:** contract only. **No test below exists as an M12 test yet, and none is claimed as passed.**
- **Source:** the Owner's decision of 2026-12-16 that these tests are mandatory. Rules tested:
  [Contract v1](./core-product-integration-contract-v1.md) and [ADR-0071](../adr/0071-organization-license-periods-and-owner-grants.md).

## Two runs

| Run | Where | What it allows |
|---|---|---|
| **A. Development** (CP-9) | real services, databases and broker, in CI. The product side is a test client that follows §3 to §6 of the contract | declaring the licensing packages complete for development and simulation |
| **B. Pilot gate** | the **deployed digests** and the real product backend | one of the conditions before any real client data (roadmap, pilot readiness gate, item 4) |

Run A never replaces run B. §7 is run by each web product in its own repository.

**Rules.** Each test proves the refusal **and** that nothing was written. Each group has at least one negative control: with the protection
removed, the test must fail. No fixture may stand in for the check being tested. A package delivers the tests for what it adds; CP-9 runs
them together.

## 1. Tenant isolation

| ID | Must be proven |
|---|---|
| T-1 | A member of Organization A is refused on Organization B: membership, data, files and entitlement |
| T-2 | Changing the Organization in a request path never gives access to another Organization |
| T-3 | A member of both A and B sees only the selected one in each request |
| T-4 | A `pending`, `rejected` or `revoked` membership is refused on the next request |

## 2. Company and Platform authority

| ID | Must be proven |
|---|---|
| C-1 | An Owner of another Company gets `404` on every license route |
| C-2 | An operator is refused on every license route |
| C-3 | A caller admitted for another Platform gets `403` |
| C-4 | An Organization of another Platform of the same Company is refused by the product |
| C-5 | A product caller with two Platforms is rejected by the identity check |
| C-6 | A wrong product key, another Platform's id or an unlisted product is detected |

## 3. Access needs all three

| ID | Must be proven |
|---|---|
| A-1 | Membership without a license is refused |
| A-2 | A license without membership is refused |
| A-3 | Both, for the wrong Platform, are refused |

## 4. License lifecycle

| ID | Must be proven | Invariant |
|---|---|---|
| L-01 | **Access stays valid immediately after one, and after several, early renewals**, by grant and by settlement | L-4 |
| L-02 | Renewal on time, inside grace, and late, each with the right start | — |
| L-03 | **No overlap**, also for two concurrent commands, and for periods of different product, price, profile version or source | L-1 |
| L-04 | A period on a Platform other than the Organization's own is refused by the database | L-2 |
| L-05 | A change of product or price starts after the existing periods | L-1 |
| L-06 | Month-end anchor: 31 January → 28 February → 31 March, also across a price, product or profile change, and from monthly to yearly | — |
| L-07 | Expiry at the exact instant; grace of exactly 24 hours; no grace after a cut or cancelled period | — |
| L-08 | Suspend and lift: refused, then valid again, with the period's end unchanged | L-7 |
| L-09 | Revoke with a queued period: current cut, queued cancelled, and neither returns after a lift | L-6 |
| L-10 | Revoke works in every state, also after expiry and while suspended. **Revoked during grace, then lifted: the old grace does not return** | L-6, L-7 |
| L-11 | **A settlement after a revocation is recorded and gives no access** until the Owner lifts the block | L-7, L-8 |
| L-12 | Periods, end records, grants and blocks cannot be updated or deleted by the service's own database role | L-5 |
| L-13 | A new profile version does not change an existing period | — |
| L-14 | Migration: an active, an early-renewed, an in-grace, an expired and a terminated row keep the right access, except that the early-renewal defect is corrected; an unexplained row stops it | L-4, L-6 |

## 5. Grants, replay and money

| ID | Must be proven |
|---|---|
| G-1 | A period without a settlement or a grant is refused by the database |
| G-2 | A grant creates no invoice, payment, settlement or provider event |
| G-3 | Same key and same command: one effect, and the first answer again |
| G-4 | Same key and a different command: refused |
| G-5 | A used, expired or differently bound receipt is refused; a secret-key step-up is refused |
| G-6 | Two concurrent grants with different keys give two periods, one after the other |
| G-7 | Each command leaves exactly one audit record, and a command that failed leaves no effect |
| G-8 | An invoice for an Owner-created Organization product is refused |

## 6. Freshness and failure

| ID | Must be proven |
|---|---|
| F-1 | A suspension or revocation applies to the next protected write, download and limit-using operation |
| F-2 | It applies to protected reads within 60 seconds |
| F-3 | A cached positive answer is not used after `expiresAt`, even inside 60 seconds |
| F-4 | A negative or failed answer is not cached |
| F-5 | Auth unavailable: every protected request is refused |
| F-6 | Billing unavailable: protected writes, downloads and limit-using operations are refused and nothing is written; reads stop after 60 seconds |
| F-7 | Organization Service unavailable: refused when the Organization's Platform was never resolved; an already resolved link stays usable if every live check succeeds |
| F-8 | Every upload and download of licensed content makes the live checks itself: access is refused when the membership, the license or the authority is lost between two downloads, and no File ticket is issued for licensed content |

## 7. Browser sessions (each web product)

| ID | Must be proven |
|---|---|
| S-1 | No token reaches the browser: cookie, body, storage, URL, log or error |
| S-2 | The cookie is `HttpOnly`, `Secure`, `__Host-` and `SameSite` as specified |
| S-3 | A state-changing request with a foreign or missing `Origin`, or without the custom header, is refused |
| S-4 | The session id changes at sign-in and the old one stops working |
| S-5 | Parallel requests with an expired access token cause one refresh, and the session survives |
| S-6 | Logout ends the session in Auth as well, also when the access token had expired |
| S-7 | Idle and absolute expiry are enforced by the server |
| S-8 | A suspended or revoked user is refused on the next request |
| S-9 | Signing out on one device leaves another signed in |
| S-10 | A `503` from Auth refuses the request and does not delete the session |

## 8. Member password recovery (gated: only if D3 is approved)

| ID | Must be proven |
|---|---|
| R-1 | A code works once, for one account, for 15 minutes; a new code cancels the old one |
| R-2 | Attempt and issuance limits hold under concurrency |
| R-3 | Issuing needs a TOTP or passkey step-up |
| R-4 | An account with a membership in another Company is refused with the same answer as an unknown account |
| R-5 | An Owner or operator account is refused |
| R-6 | Redeeming ends every existing session and returns none |
| R-7 | Every outcome is audited, without the code or a contact |

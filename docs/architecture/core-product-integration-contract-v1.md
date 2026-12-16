# Core Product Integration Contract v1

- **Status:** v1.0, documentation of the Owner's decisions of 2026-12-07 and 2026-12-16 (B1–B5, D1–D4). **Nothing marked N is
  implemented**, and nothing here approves production use.
- **Basis:** `main` at `0ede7d0`.
- **Labels:** **E** exists on `main` · **N** new Core work, with its package (§9) · **G** gated; not approved for implementation or use.
- **Precedence:** accepted ADRs, then each service's OpenAPI document for **E** routes, then this contract. A route marked N becomes exact
  in its own package; that package may not weaken a rule stated here.
- **Companions:** [ADR-0071](../adr/0071-organization-license-periods-and-owner-grants.md) (licensing),
  [acceptance tests M12](./core-product-acceptance-tests-m12.md), [freeze checklist and gate register](./core-product-architecture-freeze.md),
  [integration guide](./core-product-integration-guide.md).

Core stays generic. Nawara Admin and Nawara Drive are named only as the first two consumers.

## 1. Owner decisions recorded here

| Decision | Outcome |
|---|---|
| **B1, DG-4** | Licensing reuses Billing's Organization Subscription. Owner-authorized contractual and pilot grants, with no invoice, payment, settlement or provider event created |
| **D1** | **Approved with an invariant clarification:** append-only Organization license periods; no overlap for one Organization on its licensed Platform (§2, ADR-0071) |
| **D2** | **Approved:** a same-origin backend session for each web product; mobile clients keep bearer tokens (§4) |
| **D3** | **Conditional, design only:** Owner-assisted recovery of a member's password (§5). No implementation and no operational use until its safeguards are approved separately |
| **D4** | **Approved:** a positive entitlement answer may serve protected reads for at most 60 seconds, never past `expiresAt` (§6) |
| **B4** | The Platform is the product identity, enforced by automated checks (§8) |
| **B5** | License administration is V1 work, for the Owner only (§7.2) |

## 2. Licensing model

| Concept | Question | Where it lives | Status |
|---|---|---|---|
| **Commercial subscription** | Which offering does this Organization hold? | Billing `subscription` | E |
| **Authorized license grant** | Who allowed a period without a payment, and on what contract? | Billing `subscription_grant`, append-only | N |
| **Effective entitlement** | May this Organization use the product *now*, with which features and limits? | derived on each read, never stored | E for `{ valid, expiresAt }`; N for the rest |

There is no License entity and no license service: "license" is the product-facing word for the three together. ADR-0071 holds the rules:
the period list, non-overlap, anchors, commands, revocation and the migration requirements.

**Features and limits.** An entitlement profile `{ features: [key], limits: { key: integer } }` belongs to a Billing product, in append-only
numbered versions. A period keeps the version it was given. Keys are opaque to Core. **The product enforces its own limits**; Core enforces
none in v1. A missing key means the feature is off, or the limit is zero. `entitlementKind` decides nothing
([ADR-0045](../adr/0045-commercial-entitlementkind-compatibility-fields.md)).

## 3. Entry and access

**Entry (E):** `POST /auth/onboarding/resolve` → `POST /auth/register` (or `POST /auth/onboarding/join` for an existing account) →
`POST /auth/login` → `GET /auth/me` → the user selects an Organization whose `platform.id` is the product's own. The selection is client
context only: it travels in the product's own request path and is checked again on every request.

**Access needs all three, or the product refuses:**

| Check | Source | Status |
|---|---|---|
| 1. Active membership of this Organization | `GET /auth/organizations/:id/membership` with the user's bearer → `204` or `404` | E |
| 2. The Organization belongs to **this** product's Platform | Billing refuses an Organization outside the caller's `allowedPlatforms`. That proves the right Platform only when the list holds exactly one, so a product caller has **exactly one** Platform (§8) | E; the one-Platform check N |
| 3. A valid entitlement | Billing entitlement read (§7.1) | E; details N |

The product then applies its own roles. Core never learns them.

Before F7, Billing's entitlement read answers `503 hierarchy_unavailable` **in production**, by design. A product can be developed, but
cannot go live on it.

## 4. Browser sessions (D2)

Each web product has a small backend on **the same origin** as its web client. Auth does not change: no Core cookie session is added. The
backend holds the user's tokens, calls Core with the user's bearer, and **holds no authority of its own**.

| Topic | Rule |
|---|---|
| **Cookie** | One opaque, random session id (at least 128 bits), stored only as a hash on the server. `__Host-` name prefix, `HttpOnly`, `Secure`, `Path=/`, no `Domain`. `SameSite=Strict` by default; `Lax` only where a product must open signed-in from an external link. Never `None` |
| **Tokens** | The refresh and access tokens stay on the server, encrypted at rest. They never reach browser code, a URL, a log or an error. No token is stored in browser storage |
| **CSRF** | `SameSite` is not enough alone. Every request that can change state needs an `Origin` equal to the product's own (missing or different: refuse) **and** a custom request header that a cross-site form cannot send. `GET` and `HEAD` never change state. No cross-origin credentials (CORS) |
| **Session id rotation** | A new id at sign-in and at any change of identity; the old id stops working at once. An id supplied before sign-in is never kept |
| **Refresh** | Auth rotates the refresh token on every use and **revokes the whole session if an old one is presented again** (E). So the backend refreshes one at a time per session, across all of its instances, and stores the new pair before using it. If the outcome of a refresh is unknown, the user signs in again; the old token is not retried |
| **Logout** | `POST /auth/logout` needs a valid bearer **and** the refresh token (E). The backend refreshes first when the access token has expired, calls it, then deletes its session and expires the cookie. If Auth is unreachable, the local session is still deleted and revocation is retried from a server-side queue |
| **Expiry** | Auth's refresh token lasts 14 days by default and renews on use, with **no absolute limit for members or Owners** (E). So the backend enforces both limits itself. Defaults, configurable only downward without a new decision: Admin 30 minutes idle and 12 hours absolute; other products 7 days idle and 30 days absolute. An operator's session ceiling (E) always wins |
| **Revocation** | Auth checks the user and the session live on every call (E), so suspension or revocation applies to the next request. On `401` the backend tries one refresh; if refused, it deletes the session. A `503` is not a revocation: refuse the request and keep the session |
| **Several devices** | Each browser or device has its own session; signing out ends only that one. The backend can end all of **its own** sessions for a user. Auth has no route for a member to list sessions or sign out everywhere; that is an additive later item, not part of v1 |
| **Step-up** | A step-up proof or receipt passes through the backend for one command. It is never stored, logged or reused |

**Mobile and desktop clients keep the existing bearer flow (E)**, with the refresh token in the operating system's secure storage.

**Open before a web product goes live (not before development): client addresses.** Auth limits sign-ins, registrations, join-code lookups
and refreshes per client address (for example 120 refreshes per 15 minutes), and records that address in its security log. Behind a product
backend every user would share **one** address: normal use would be blocked, and the log would name the backend. Locally the limits are
configurable. For production, Auth needs a way to accept the user's address from an **authenticated** product backend, and from nobody else.
A client-written `X-Forwarded-For` must never be trusted. This is gate **PG-9**; its design needs its own decision.

## 5. Member password recovery (D3): conditional, design only

**Status: G.** No member recovery exists today (E: absent). This section states the safeguards the Owner asked for, so they can be reviewed.
It approves neither code nor a manual workaround: until it is approved, a forgotten member password has **no** supported recovery.

| Safeguard | Proposed rule |
|---|---|
| **Scope** | `member` accounts only. Never an Owner or operator. A suspended account is refused |
| **Cross-Organization protection** | One account can belong to several Organizations. The existing suspension rule is reused: every active or pending membership must be in the Owner's own Company, otherwise the same `404`. If the account has several Organizations, or administers one, **one Organization's word is never enough** (next row). The Organization's administrator never receives the code |
| **Independent identity check** | Two checks, neither using a contact supplied in the request: (1) an administrator of the Organization, reached through a contact Nawara already holds, confirms the person; (2) the person answers at the e-mail or phone **already on the account**. For an account with several Organizations, check 1 is needed from each. For an administrator, it comes from another administrator or the contract's signatory. If a check cannot be done, refuse. The Owner records which checks were done, not the evidence itself |
| **Code** | Single use, at least 80 bits of randomness, stored only as a keyed hash, shown once to the Owner, given only to the person checked. Bound to one account |
| **Expiry** | 15 minutes. A new code cancels the previous one |
| **Limits** | 5 attempts per code, then it is void. 2 codes per account in 24 hours; 10 per Owner per hour. Redemption is also limited per address. Every failure gives the same answer |
| **Step-up** | Issuing a code needs the Owner's own bearer and a new purpose-bound step-up, TOTP or passkey only |
| **Redemption** | One transaction: use the code, set the password, **end every session of the account**. It returns no session: the person signs in normally. Memberships and roles do not change |
| **Audit** | Issued, redeemed, refused, expired and cancelled, each with the Owner, the account and the checks done. Never the code or a contact |
| **Notice** | The account holder is told that the password changed. Without Notification this is a manual step of the procedure |

**Needed before any implementation:** the Owner approves these safeguards and the numbers above. **Needed before any use:** a written
procedure, the acceptance tests (M12 §8) and a second, separate approval.

## 6. Freshness and failure (D4)

| Fact | Rule | If the authority cannot answer |
|---|---|---|
| Identity, membership, administrator status | **Live on every request.** Never cached | Refuse (`503`) |
| Entitlement for a **protected write, a download, or an operation that uses a limit** | **Fresh on every operation.** A suspension or revocation applies to the next one | Refuse (`503`); nothing is written |
| Entitlement for a **protected read** | A **positive** answer may be reused for at most **60 seconds** and never past `expiresAt`. A negative or failed answer is never stored as an answer | After that, refuse (`503`) |
| Feature and limit values for **display** | Cached by `(productId, profileVersion)`, which never changes | Keep showing the known version |
| Feature and limit values for **enforcement** | The profile version named by the fresh entitlement answer | Refuse (`503`) |
| Organization → Platform link | May be kept: ids are never reused and the link never changes | Refuse if it was never resolved |

**Unknown authority means refuse.** No product setting may turn a `503`, a timeout or an unreadable answer into access.

**The 60-second entry** belongs to one Organization and one product, is measured from when Billing's answer was **requested**, and is not
extended by use.

**Licensed files go through the product's backend.** On every upload and download the backend makes the live checks of §3, then calls File's
service routes itself (`POST /file/files`, `GET /file/files/:id/content`, E). **File tickets are not used for licensed content in v1:** whoever
holds a ticket can use it for up to 5 minutes with no check of the user, the membership or the license (E), so a suspension in between would
not apply. Allowing them would be an exception to D4 and needs its own Owner decision.

**Consequence:** protected writes depend on Auth and Billing being up. The guide's earlier advice to keep an answer until `expiresAt` is
withdrawn.

## 7. Contract surface

### 7.1 Product-facing

| Purpose | Route | Status |
|---|---|---|
| Register, join, sign in, refresh, log out | `/auth/onboarding/*`, `/auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout` | E |
| Who am I, with memberships | `GET /auth/me` | E |
| Membership check | `GET /auth/organizations/:id/membership` | E |
| Staff Platform check | `GET /auth/platform-access/:platformId` | E |
| Organization administration | `/auth/organizations/:organizationId/…` | E |
| Entitlement | `GET /billing/organizations/:id/entitlement` → `{ valid, expiresAt }`, shape frozen | E |
| Entitlement detail | `GET /billing/organizations/:id/entitlement/details` → `{ valid, expiresAt, state, platformId, productId, profileVersion, features, limits, evaluatedAt }` | N |
| Files | File Service upload, metadata and content routes, for an admitted caller (no tickets for licensed content, §6) | E |
| Client compatibility | Release's public decision | E |

`state` is `none`, `active`, `grace`, `suspended`, `revoked` or `expired`. **Only `valid` decides access.**

### 7.2 License administration (Owner only; under `/billing/admin/platforms/:platformId`)

| Workflow | Route | Status |
|---|---|---|
| Configure the Platform for billing | existing Platform configuration routes | E |
| List products and prices; create prices; archive and retire | `/products…` | E (personal products) |
| Create an **Organization** product | `POST /products` with an optional `target` (default `personal`) | N |
| Publish a profile version | `POST /products/:productId/entitlement-profiles` | N |
| List licenses | `GET /licenses?state=&cursor=` | N |
| Read one license and its history | `GET /organizations/:organizationId/license` | N |
| Grant or renew | `POST /organizations/:organizationId/license/grants` | N |
| Suspend / lift | `POST …/license/suspensions` · `POST …/license/suspensions/:id/lift` | N |
| Revoke | `POST …/license/revocation` | N |

- The list returns Organization **ids**, and only Organizations that have a subscription. Names come from the hierarchy read (§7.3).
- Another Company's Platform answers `404`. Operators are refused in v1.
- **Paid licenses for Owner-created Organization products are outside v1.** Today a service caller may invoice any available product of the
  seller, not only its own. So CP-3 makes invoices refuse these products until the paid path is designed.

### 7.3 Organization reads for Admin

**Until F7, with no bypass:**

| Need | Source |
|---|---|
| Check an Organization id and its Platform | `GET /auth/admin/organizations/:id` → `{ id, platformId }`, Owner or assigned operator (E; no name) |
| The caller's own authority | `GET /auth/grants` (E) |
| Names, lists, counts | a development fixture in the Admin repository, visibly labelled, never in a production build |
| Billing and Payment resolving an Organization locally | `ORGANIZATION_REFERENCE_FIXTURE`, refused in production (E) |

**Minimum future Owner read (G: after F7; register entry ORG-00 is unchanged):** cursor-paged `id, key, name` of Platforms; `id, name` of a
Platform's Organizations; `id, name, platformId` of one Organization. An Owner sees their own Company, an operator only assigned Platforms,
and anything else is `404`.

### 7.4 Errors, idempotency, events, versions

- **Errors:** a stable `code` and a localized message ([ADR-0054](../adr/0054-localized-error-messages-and-stable-error-codes.md)). The
  `403` codes differ by service (guide §4). `503` and transport errors mean **unknown**: never grant.
- **Idempotency:** every license command needs an `Idempotency-Key`. Same key and same command: the first success is returned. Same key and
  a different command: refused.
- **Events:** none for products in v1. Entitlement is read, not pushed.
- **Versions:** within v1, additive changes only; clients ignore unknown fields. A breaking change needs a new route and an ADR.
- **Caller admission:** Billing admits no service caller today. Each product's entry (`entitlement.read`, its one Platform) is an explicit
  Owner approval, per environment.

## 8. Product identity

**The Platform is the product.** `Platform.id` is the machine identity and `Platform.key` the readable one. No product registry is created.

| Place | Must equal | Enforced today | New check (N) |
|---|---|---|---|
| Billing `product.platformId` | `Platform.id` | reference to a configured `billing_platform` | environment check |
| Release product key | `Platform.key` | nothing: the first CI registration creates any key | Release refuses a key that is not in the product list |
| `allowedPlatforms` of a product caller | exactly one: its own `Platform.id` | format only | environment check |
| Release caller policy | `Platform.key` values | format only | `check:repo`, for checked-in policies |

1. **One checked-in product list** (keys only, since ids differ by environment), checked by `check:repo` against the Platform key format.
2. **A CI contract test on real services** that creates a Platform, configures Billing, registers with Release and admits a caller, then
   proves that all four agree. It includes a wrong key, another Platform's id, an unlisted product and a caller with two Platforms.
3. **A read-only environment check** that resolves each listed key and compares Billing's and each caller's configuration. Required before a
   product goes live.

A Platform that is a product must have a key (the column is nullable today).

## 9. Core packages and what depends on them

Each package is its own pull request, for development and simulation only, with negative controls, an independent review, full CI and an Owner
merge. **CP-1 to CP-10 are not started.**

| Pkg | Core change | Needs | Status |
|---|---|---|---|
| **CP-0** | These documents | — | this change |
| **CP-1** | Local product stack: one documented command that creates a development Company, Owner, Platform, two Organizations, join codes and matching references; refused in production | CP-0 | not started |
| **CP-2** | Auth and the audit contract: receipt operations and step-up purposes for grant, suspend, lift and revoke | CP-0 | not started |
| **CP-3** | Billing: Organization products on the Owner catalog, refused on invoices; profile versions | CP-0 | not started |
| **CP-4** | Billing: the period list, its migration, and the fix of the early-renewal defect (ADR-0071) | CP-3 | not started |
| **CP-5** | Billing: grants | CP-2, CP-4 | not started |
| **CP-6** | Billing: suspend, lift, revoke; the existing `{ valid, expiresAt }` read honours them | CP-5 | not started |
| **CP-7** | Billing: entitlement detail read; Owner license list and read | CP-6 | not started |
| **CP-8** | Product identity checks (§8) | CP-0 | not started |
| **CP-9** | The M12 suite in development | CP-1, CP-7, CP-8 | not started |
| **CP-10** | Auth: member password recovery | separate approval of §5 | **gated** |

| Product work | Can start |
|---|---|
| **Admin** license screens, on mocks that match §7.2 exactly | now |
| **Admin** session backend and sign-in, step-up, member and operator actions, on real routes | after CP-1 |
| **Drive** entry, Organization selection, member approval, its own roles and domain, on real routes | after CP-1; its own domain now |
| **Drive** license gate on `{ valid, expiresAt }` with the rules of §6 | after CP-1 |
| Plan features and limits; real license commands | after CP-7 |
| Organization names and lists in Admin | fixture until F7 |

**Mocks** are allowed only where the real route is N or G. They use this contract's names and shapes, are labelled, and never ship in a
production build.

## 10. E-mail and SMS (DG-3): verified facts

| Flow | Needs delivery? |
|---|---|
| Member registration, join code, sign-in, refresh | **No**, while `REQUIRE_CONTACT_VERIFICATION=false` (the default) |
| Organization administrator invitation | **No**: the code is returned once to its creator, who passes it on |
| Owner sign-in and step-up | **No**: password plus TOTP or passkey; step-up with TOTP or passkey (some existing purposes also accept the secret key) |
| Contact verification | **Yes** |
| **Operator** confirmation and every operator sign-in | **Yes**: the code leaves Auth only in an event |
| Member password recovery | Does not exist (§5) |

Development needs no Notification. DG-3 stays **open** for the pilot: without Notification there can be no operators, member contacts stay
unverified, and forgotten member passwords have no answer until §5 is approved.

## 11. Deferred (additive later; they do not block the freeze)

Operator license rights · proration and changes inside a period · pause and resume · paid licenses for Owner-created products ·
license-change events · limits enforced or seats counted by Core · listing sessions and signing out everywhere · self-service password reset.

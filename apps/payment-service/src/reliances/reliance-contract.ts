/**
 * Core V2 R3-F2 M4b (PAY-08 J; the Owner's GO of 2026-12-01): the version of the reliance contract (PAY-17 to PAY-19) this Payment INSTANCE serves.
 * Provided ONLY by `ReliancesModule`, beside the routes themselves, so it exists exactly where they are mounted. It advertises a capability and is
 * never an authorization: each route still requires its own operation.
 */
export const RELIANCE_CONTRACT = Symbol('PAYMENT_RELIANCE_CONTRACT');
export const RELIANCE_CONTRACT_VERSION = 1;

/**
 * Core V2 R3-F2 M4b P2a (PAY-08, the Owner's P2-C of 2026-12-02): the version of the reliance INVALIDATION contract (EVT-11, PAY-19's
 * `invalidations` and `monitoring`) this instance serves: provided only where the evaluator is mounted. A SEPARATE capability: the reliance
 * contract version above stays 1, so a P1 Billing (which accepts exactly 1) is unaffected.
 */
export const RELIANCE_INVALIDATION = Symbol('PAYMENT_RELIANCE_INVALIDATION');
export const RELIANCE_INVALIDATION_VERSION = 1;

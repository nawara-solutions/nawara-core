/**
 * Core V2 R3-F2 M4b (PAY-08 J; the Owner's GO of 2026-12-01): the version of the reliance contract (PAY-17 to PAY-19) this Payment INSTANCE serves.
 * Provided ONLY by `ReliancesModule`, beside the routes themselves, so it exists exactly where they are mounted. It advertises a capability and is
 * never an authorization: each route still requires its own operation.
 */
export const RELIANCE_CONTRACT = Symbol('PAYMENT_RELIANCE_CONTRACT');
export const RELIANCE_CONTRACT_VERSION = 1;

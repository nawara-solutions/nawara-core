import { billingError } from '../domain/errors.js';
import { BILLING_MESSAGES } from '../messages.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const invalidOwnerLossRequest = () => billingError(400, 'invalid_reconciliation_request', BILLING_MESSAGES.invalidReconciliationRequest);
export const isOwnerLossId = (v: string): boolean => UUID.test(v);

/** Rows read per SQL statement, and at most per request (so at most 8 statements; Auth is asked once per distinct Platform). */
const SCAN_CHUNK = 25;
export const OWNER_LOSS_SCAN_ROWS = 200;
/** The largest `skip` accepted (a count of rows a page scanned past without a visible loss). */
export const OWNER_LOSS_MAX_SKIP = 1_000_000;

export interface OwnerLossPage { after: string | null; skip: number; limit: number }

/** The validated page of an Owner's loss list (Core V2 R3-F2 B-0, B-1c): a keyset by dispute id, a skip count and a bounded limit; otherwise 400. */
export function ownerLossPage(q: { after?: string; skip?: string; limit?: string }, bounds: { defaultLimit: number; maxLimit: number }): OwnerLossPage {
  const limit = q.limit === undefined ? bounds.defaultLimit : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > bounds.maxLimit || (q.after !== undefined && !UUID.test(q.after))) throw invalidOwnerLossRequest();
  const skip = q.skip === undefined ? 0 : Number(q.skip);
  if (!/^\d{1,7}$/.test(q.skip ?? '0') || !Number.isInteger(skip) || skip > OWNER_LOSS_MAX_SKIP) throw invalidOwnerLossRequest();
  return { after: q.after ?? null, skip, limit };
}

/** Whether EVERY given Platform is allowed, each asked at most once per request (an invoice spanning several is never treated as Platform-less). */
export function everyPlatformAllowed(ask: (platformId: string) => Promise<boolean>): (platformIds: Iterable<string>) => Promise<boolean> {
  const allowed = new Map<string, boolean>();
  return async (platformIds) => {
    for (const platformId of new Set(platformIds)) {
      if (!allowed.has(platformId)) allowed.set(platformId, await ask(platformId));
      if (!allowed.get(platformId)) return false;
    }
    return true;
  };
}

/**
 * The page's visible losses. Hidden ones are skipped by scanning on, in chunks, at most OWNER_LOSS_SCAN_ROWS rows per request; a hidden loss's id never
 * leaves Billing (the cursor is the last VISIBLE loss).
 */
export async function scanVisibleLosses<T extends { disputeId: string }>(page: OwnerLossPage, read: (after: string | null, limit: number, offset: number) => Promise<T[]>,
  isVisible: (row: T) => Promise<boolean>): Promise<{ visible: T[]; next: { after: string | null; skip: number } | null; stoppedAtSkipLimit: boolean }> {
  const { after, skip, limit } = page;
  const visible: T[] = [];
  let scanFrom = after;
  let offset = skip; // only the first statement skips: the rows a previous page scanned past without returning anything
  let scanned = 0;
  let exhausted = false;
  while (visible.length < limit && scanned < OWNER_LOSS_SCAN_ROWS) {
    const rows = await read(scanFrom, SCAN_CHUNK, offset);
    offset = 0;
    scanned += rows.length;
    for (const r of rows) {
      const seen = await isVisible(r);
      if (seen && visible.length < limit) visible.push(r);
    }
    if (rows.length < SCAN_CHUNK) {
      exhausted = true;
      break;
    }
    scanFrom = rows[rows.length - 1]!.disputeId;
  }
  // more may follow: after the last returned loss (scanned-but-unreturned visible losses are read again by the next page; hidden ones are skipped
  // again). No visible loss within the scan bound: the same cursor and how many rows to skip past it, so the next page always progresses and
  // no hidden loss's id is ever returned (`skip` is a count only)
  const more = !exhausted || visible.length === limit;
  const continuation = !more ? null : visible.length > 0 ? { after: visible[visible.length - 1]!.disputeId, skip: 0 } : { after, skip: skip + scanned };
  // never a continuation the route would refuse: past the skip bound the list stops and says so
  const stoppedAtSkipLimit = continuation !== null && continuation.skip > OWNER_LOSS_MAX_SKIP;
  return { visible, next: stoppedAtSkipLimit ? null : continuation, stoppedAtSkipLimit };
}

import { describe, expect, it } from 'vitest';
import type { DbService, RateLimitService } from '@nawara/service-kit';
import type { BillingConfig } from '../config/billing-config.js';
import type { OwnerAuthority } from '../platforms/owner-authority.client.js';
import { FRESHNESS_REFUSALS_MEANING, FreshnessRefusalReport } from './freshness-refusal-report.service.js';
import { OWNER_LOSS_MAX_SKIP, OWNER_LOSS_SCAN_ROWS } from './owner-loss-page.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER = { userId: id(999_001), companyId: id(999_002), bearer: 'owner' };
const HOUR = new Date('2031-03-04T05:00:00.000Z');

/** Core V2 R3-F2 B-1c: the read's visibility and paging, against an in-memory list (no database). */
function harness(platforms: ((string | null)[] | null)[], o: { production?: boolean; limited?: boolean } = {}) {
  const data = platforms.map((p, k) => ({ disputeId: id(k + 1), paymentId: id(k + 500_001), effect: 'recovery_obligation', amount: '100', currency: 'TND', lossRecordedAt: HOUR,
    firstHour: HOUR, lastHour: HOUR, hours: 1, state: 'not_applied', platforms: p }));
  const statements: unknown[][] = [];
  const db = { query: async (_sql: string, p: unknown[]) => {
    statements.push(p);
    const [, after, limit, offset] = p as [string, string | null, number, number];
    return { rows: data.filter((r) => after === null || r.disputeId > after).slice(offset, offset + limit) };
  } } as unknown as DbService;
  const asked: string[] = [];
  const owners = { platformAllowed: async (_b: string, platformId: string) => (asked.push(platformId), platformId.startsWith('seen')) } as unknown as OwnerAuthority;
  const rateLimit = { assert: async () => { if (o.limited) throw new Error('rate_limited'); } } as unknown as RateLimitService;
  const report = new FreshnessRefusalReport(db, rateLimit, owners, { isProduction: o.production ?? false, authTimeoutMs: 1000 } as BillingConfig);
  return { report, statements, asked };
}

describe('R3-F2 B-1c freshness-refusal history', () => {
  it('reaches a visible loss past more than one full scan bound of hidden ones, returns no hidden id, and stays bounded', async () => {
    const hidden = OWNER_LOSS_SCAN_ROWS * 2 + 50;
    for (const limit of ['1', '2', '25']) {
      const h = harness([...Array.from({ length: hidden }, () => ['hidden']), ['seen'], ['hidden'], ['seen']]);
      const seen: string[] = [];
      let next: { after: string | null; skip: number } | null = { after: null, skip: 0 };
      for (let pages = 0; next; pages++) {
        expect(pages).toBeLessThan(20);
        const [statements, asked] = [h.statements.length, h.asked.length];
        const r = await h.report.report(OWNER, { limit, ...(next.after ? { after: next.after } : {}), skip: String(next.skip) });
        expect(h.statements.length - statements).toBeLessThanOrEqual(OWNER_LOSS_SCAN_ROWS / 25);
        expect(h.asked.length - asked).toBeLessThanOrEqual(2); // once per distinct Platform per request
        expect(r).toMatchObject({ observationOnly: true, automaticAction: 'none', evidence: { completeness: 'incomplete', unit: 'recorded_utc_hours', meaning: FRESHNESS_REFUSALS_MEANING } });
        for (const n of [1, hidden, hidden + 2]) expect(JSON.stringify(r)).not.toContain(id(n));
        seen.push(...r.items.map((i) => i.disputeId));
        next = r.page.next;
      }
      expect(seen).toEqual([id(hidden + 1), id(hidden + 3)]);
      expect(h.statements.every((p) => p[0] === OWNER.companyId)).toBe(true);
    }
  });

  it('lists a loss only when every Platform is known and allowed', async () => {
    const h = harness([['seen-a', 'seen-b'], ['seen-a', 'hidden'], ['hidden', 'seen-a'], [null], ['seen-a', null], [], null]);
    expect((await h.report.report(OWNER, { limit: '25' })).items.map((i) => i.disputeId)).toEqual([id(1)]);
  });

  it('stops at the skip bound and says so; malformed input, a refused rate limit and production each read nothing', async () => {
    const long = harness(Array.from({ length: 30 }, () => ['hidden']));
    (long.report as unknown as { db: unknown }).db = { query: async () => ({ rows: Array.from({ length: 25 }, (_, k) => ({ disputeId: id(k + 1), platforms: ['hidden'] })) }) };
    expect((await long.report.report(OWNER, { skip: String(OWNER_LOSS_MAX_SKIP) })).page).toEqual({ limit: 10, next: null, stoppedAtSkipLimit: true });
    const h = harness([['seen']]);
    for (const q of [{ limit: '0' }, { limit: '26' }, { limit: 'x' }, { after: 'nope' }, { skip: '-1' }, { skip: '1.5' }, { skip: String(OWNER_LOSS_MAX_SKIP + 1) }]) {
      await expect(h.report.report(OWNER, q), JSON.stringify(q)).rejects.toMatchObject({ status: 400 });
    }
    expect([h.statements, h.asked]).toEqual([[], []]);
    const limited = harness([['seen']], { limited: true });
    await expect(limited.report.report(OWNER, {})).rejects.toThrow('rate_limited');
    const production = harness([['seen']], { production: true });
    await expect(production.report.report(OWNER, {})).rejects.toMatchObject({ status: 404 });
    expect([limited.statements, production.statements]).toEqual([[], []]);
  });
});

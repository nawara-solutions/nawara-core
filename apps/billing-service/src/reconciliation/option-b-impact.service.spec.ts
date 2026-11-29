import { describe, expect, it } from 'vitest';
import type { DbService, RateLimitService } from '@nawara/service-kit';
import type { BillingConfig } from '../config/billing-config.js';
import type { OwnerAuthority } from '../platforms/owner-authority.client.js';
import type { PaymentRefundClient } from '../refunds/payment-refund-client.js';
import { OPTION_B_IMPACT_SCAN_ROWS, OptionBImpactReport } from './option-b-impact.service.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER = { userId: id(999_001), companyId: id(999_002), bearer: 'owner' };

/** Core V2 R3-F2 B-0: the report's paging over Platform-hidden losses, against an in-memory qualifying-loss list (no database). */
function harness(rows: { n: number; platform: 'seen' | 'hidden'; platforms?: (string | null)[] }[]) {
  const data = rows.map((r) => ({ disputeId: id(r.n), paymentId: id(r.n + 500_000), amount: '100', currency: 'TND', lossRecordedAt: new Date(), effect: 'direct_chargeback_write_off',
    applied: true, failed: [] as string[], waitingCaseId: null, platforms: r.platforms ?? [r.platform] }));
  const statements: unknown[][] = [];
  const db = { query: async (_sql: string, p: unknown[]) => {
    statements.push(p);
    const [, after, , limit, offset] = p as [string, string | null, string | null, number, number];
    return { rows: data.filter((r) => after === null || r.disputeId > after).slice(offset, offset + limit) };
  } } as unknown as DbService;
  const authCalls: string[] = [];
  const owners = { platformAllowed: async (_b: string, platformId: string) => (authCalls.push(platformId), platformId === 'seen') } as unknown as OwnerAuthority;
  const payment = { failedAttemptFinality: async () => { throw new Error('not asked: no failed attempt'); } } as unknown as PaymentRefundClient;
  const rateLimit = { assert: async () => undefined } as unknown as RateLimitService;
  const report = new OptionBImpactReport(db, rateLimit, payment, owners, { isProduction: false, authTimeoutMs: 1000 } as BillingConfig);
  return { report, statements, authCalls };
}

async function pageAll(h: ReturnType<typeof harness>, limit: number) {
  const seen: string[] = [];
  const bodies: string[] = [];
  let next: { after: string | null; skip: number } | null = { after: null, skip: 0 };
  for (let pages = 0; next; pages++) {
    if (pages > 1000) throw new Error('did not terminate');
    const before = h.statements.length;
    const r = await h.report.report(OWNER, { limit: String(limit), ...(next.after ? { after: next.after } : {}), ...(next.skip ? { skip: String(next.skip) } : {}) });
    expect(h.statements.length - before).toBeLessThanOrEqual(OPTION_B_IMPACT_SCAN_ROWS / 25 + 1); // bounded statements per report
    expect(r.items.length).toBeLessThanOrEqual(limit);
    seen.push(...r.items.map((i) => i.disputeId));
    bodies.push(JSON.stringify(r));
    next = r.page.next;
  }
  return { seen, bodies };
}

describe('R3-F2 B-0 Option B impact report paging', () => {
  it('reaches every visible loss past more hidden ones than the scan bound, never returns a hidden id, and asks Auth once per Platform per report', async () => {
    const rows = [...Array.from({ length: 450 }, (_, k) => ({ n: k + 1, platform: 'hidden' as const })), { n: 451, platform: 'seen' as const },
      ...Array.from({ length: 30 }, (_, k) => ({ n: 452 + k, platform: 'hidden' as const })), { n: 482, platform: 'seen' as const }, { n: 483, platform: 'seen' as const }];
    for (const limit of [1, 2, 25]) {
      const h = harness(rows);
      const { seen, bodies } = await pageAll(h, limit);
      expect(seen).toEqual([id(451), id(482), id(483)]);
      for (const r of rows.filter((x) => x.platform === 'hidden')) for (const b of bodies) expect(b).not.toContain(id(r.n));
      expect(h.authCalls.length).toBeLessThanOrEqual(bodies.length * 2); // memoized: at most the two Platforms per report
    }
  });

  it('an empty, an all-visible and an all-hidden list each terminate; nothing visible is skipped or repeated', async () => {
    expect((await pageAll(harness([]), 10)).seen).toEqual([]);
    const visible = Array.from({ length: 60 }, (_, k) => ({ n: k + 1, platform: 'seen' as const }));
    expect((await pageAll(harness(visible), 7)).seen).toEqual(visible.map((r) => id(r.n)));
    expect((await pageAll(harness(Array.from({ length: 401 }, (_, k) => ({ n: k + 1, platform: 'hidden' as const }))), 5)).seen).toEqual([]);
  });

  it('never returns a continuation it would refuse: past the skip bound it stops, says so and is not complete', async () => {
    const h = harness(Array.from({ length: 30 }, (_, k) => ({ n: k + 1, platform: 'hidden' as const })));
    const r = await h.report.report(OWNER, { skip: '999990' }); // the in-memory list is shorter than the offset: model a longer one
    expect(r.page).toEqual({ limit: 10, next: null, stoppedAtSkipLimit: false }); // exhausted (nothing left after the offset): not a stop
    const long = harness([]);
    (long as unknown as { report: OptionBImpactReport }).report = new OptionBImpactReport(
      { query: async () => ({ rows: Array.from({ length: 25 }, (_, k) => ({ disputeId: id(k + 1), paymentId: id(k + 1), amount: '1', currency: 'TND', lossRecordedAt: new Date(),
        effect: 'direct_chargeback_write_off', applied: true, failed: [], waitingCaseId: null, platforms: ['hidden'] })) }) } as unknown as DbService,
      { assert: async () => undefined } as unknown as RateLimitService, {} as PaymentRefundClient,
      { platformAllowed: async () => false } as unknown as OwnerAuthority, { isProduction: false, authTimeoutMs: 1000 } as BillingConfig);
    const s = await long.report.report(OWNER, { skip: '999900' });
    expect(s.page).toEqual({ limit: 10, next: null, stoppedAtSkipLimit: true });
    expect(s.evaluation.complete).toBe(false);
    const ok = await long.report.report(OWNER, { skip: '999700' });
    expect(ok.page).toEqual({ limit: 10, next: { after: null, skip: 999900 }, stoppedAtSkipLimit: false }); // a continuation it accepts
    await expect(long.report.report(OWNER, { skip: String(ok.page.next!.skip) })).resolves.toBeTruthy();
  });

  it('an invoice spanning several Platforms is shown only when EVERY one is allowed; a line without a Platform needs no check', async () => {
    const h = harness([{ n: 1, platform: 'seen', platforms: ['seen', 'hidden'] }, { n: 2, platform: 'seen', platforms: ['seen', null] }, { n: 3, platform: 'seen', platforms: [null] },
      { n: 4, platform: 'seen', platforms: ['hidden', null] }]);
    const r = await h.report.report(OWNER, { limit: '10' });
    expect(r.items.map((i) => i.disputeId)).toEqual([id(2), id(3)]);
    expect(JSON.stringify(r)).not.toContain(id(1));
    expect(JSON.stringify(r)).not.toContain(id(4));
  });

  it('refuses a malformed skip before reading anything', async () => {
    for (const skip of ['-1', '1.5', 'x', '1000001', '']) {
      const h = harness([{ n: 1, platform: 'seen' }]);
      await expect(h.report.report(OWNER, { skip }), skip).rejects.toMatchObject({ status: 400 });
      expect(h.statements).toEqual([]);
    }
  });
});

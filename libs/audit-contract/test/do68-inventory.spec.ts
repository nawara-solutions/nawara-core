import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { actionsOwnedBy, catalogEntry, emittedVersion } from '../src/index.js';

/**
 * Core V2 DO-68 S5 (the Owner's GO of 2026-12-06): `test/e2e-real-broker/do68-action-inventory.json` is the frozen DO-68 acceptance inventory
 * of EVERY Billing and Payment audit action. It may never drift from the catalog: exactly these actions, each with its producer, the version
 * its producer emits and its cataloged scope (what Core CI's real-broker verify job checks the per-action delivery evidence against). A
 * classification is checked for shape here; whether a proven action was really delivered is decided by the verify job, per CI run.
 */
const ROOT = resolve(__dirname, '../../..');
type Entry = { producer: string; version: number; scope: string; status: string; suite?: string; lane?: string; reason?: string };
const inventory = JSON.parse(readFileSync(resolve(ROOT, 'test/e2e-real-broker/do68-action-inventory.json'), 'utf8')) as { actions: Record<string, Entry> };
const PRODUCERS = ['billing-service', 'payment-service'] as const;
const STATUSES = ['proven_named', 'proven_generic', 'unproven', 'gated_or_excluded'];

function scopeOf(action: string): string {
  const s = catalogEntry(action)!.scope;
  if (!s) return 'none';
  return s.platform ? `company_${s.company ?? 'none'}+platform_${s.platform}` : `company_${s.company}`;
}

describe('DO-68 action inventory (S5)', () => {
  it('holds exactly the Billing and Payment catalog actions, with each one\'s producer, emitted version and cataloged scope', () => {
    const catalog = PRODUCERS.flatMap((p) => actionsOwnedBy(p).map((a) => [a, p] as const));
    expect(Object.keys(inventory.actions).sort()).toEqual(catalog.map(([a]) => a).sort());
    for (const [action, producer] of catalog) {
      expect(inventory.actions[action], action).toMatchObject({ producer, version: emittedVersion(action), scope: scopeOf(action) });
    }
  });

  it('classifies every action, and a named proof names an existing real-broker suite that names the action', () => {
    for (const [action, e] of Object.entries(inventory.actions)) {
      expect(STATUSES, action).toContain(e.status);
      if (e.status === 'proven_named') {
        const suite = resolve(ROOT, 'test/e2e-real-broker', e.suite ?? '');
        expect(e.suite && existsSync(suite), `${action}: its named suite`).toBeTruthy();
        expect(readFileSync(suite, 'utf8').includes(`'${action}'`), `${action}: named in ${e.suite}`).toBe(true);
      }
      if (e.status === 'gated_or_excluded') expect(e.reason, `${action}: why it is gated or excluded`).toBeTruthy();
      if (e.lane !== undefined) {
        expect(['file', 'reliance'], action).toContain(e.lane);
        expect(e.status, `${action}: a separate lane is not proven here`).toBe('unproven');
      }
    }
  });

  it('keeps provider_fact.associated excluded while F-29 is LOCKED (the Owner\'s S2)', () => {
    expect(inventory.actions['provider_fact.associated']?.status).toBe('gated_or_excluded');
  });
});

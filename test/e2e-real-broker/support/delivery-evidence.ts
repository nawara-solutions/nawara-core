import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';
import type pg from 'pg';
import { expect } from 'vitest';

/**
 * Core V2 DO-68 S4 (the Owner's GO of 2026-12-06: "explicit per-action delivery counts in CI evidence"): one JSON line per audit record a
 * real-broker suite PROVED delivered, appended to the file Core CI names in `AUDIT_DELIVERY_EVIDENCE` (scripts/real-broker-groups.mjs `run`
 * sets it to `<report dir>/<group>.audit-delivery.jsonl`, uploaded with the group's JUnit report). Locally, without the variable, nothing
 * is written. A line is evidence only of what it states, read back from the live audit-service's own rows:
 *   * `basis: 'named'`  — a case asserted THIS action by name: its producer's single outbox intent, published, stored once under the same
 *     event id, a redelivery of the same envelope stored nothing more, and its version and scope asserted (`deliveredOnce` of the DO-68 suites);
 *   * `basis: 'generic'` — the suite's whole-run check (`assertAuditDelivery`, s0c14's): every intent its producers committed was stored
 *     exactly once as the action its outbox recorded, and none dead-lettered.
 * `verified`, `schemaVersion` and the trusted scope come from Audit's stored record, never from the producer's intent. The verify job
 * (`real-broker-groups.mjs verify`) counts them per action and checks them against `do68-action-inventory.json`.
 */
export type DeliveryBasis = 'named' | 'generic';
export interface DeliveryEvidence {
  suite: string;
  basis: DeliveryBasis;
  action: string;
  source: string;
  eventId: string;
  schemaVersion: number;
  verified: boolean;
  scopeCompany: boolean;
  scopePlatform: boolean;
}

function suiteName(): string {
  const p = expect.getState().testPath;
  return p ? basename(p) : 'unknown';
}

/** Appends the evidence lines (one per record) when Core CI asked for them; a no-op otherwise. */
export function writeDeliveryEvidence(lines: ReadonlyArray<Omit<DeliveryEvidence, 'suite'>>): void {
  const file = process.env.AUDIT_DELIVERY_EVIDENCE;
  if (!file || lines.length === 0) return;
  const suite = suiteName();
  appendFileSync(file, lines.map((l) => JSON.stringify({ suite, ...l } satisfies DeliveryEvidence)).join('\n') + '\n');
}

/**
 * Reads back, from the live audit-service, the stored records of `(source, eventId)` pairs a suite proved, and writes them as evidence of
 * `basis`. Only records stored exactly once are written (the caller already asserted it; a pair stored 0 or 2+ times is never evidence).
 */
export async function recordDeliveryEvidence(auditAdmin: pg.Pool, basis: DeliveryBasis, proved: ReadonlyArray<{ source: string; eventId: string; action: string }>): Promise<void> {
  if (!process.env.AUDIT_DELIVERY_EVIDENCE || proved.length === 0) return;
  const rows = (await auditAdmin.query<{ k: string; action: string; source: string; eventId: string; schemaVersion: number; verified: boolean | null; scopeCompany: boolean; scopePlatform: boolean; n: number }>(
    `SELECT r."sourceService" || ':' || r."eventId"::text AS k, r.action, r."sourceService" AS source, r."eventId"::text AS "eventId", r."schemaVersion",
            r."producerIdentityVerified" AS verified,
            EXISTS (SELECT 1 FROM audit_record_scope s WHERE s."recordId" = r.id AND s.basis = 'verified_producer' AND s."companyId" IS NOT NULL) AS "scopeCompany",
            EXISTS (SELECT 1 FROM audit_record_scope s WHERE s."recordId" = r.id AND s.basis = 'verified_producer' AND s."platformId" IS NOT NULL) AS "scopePlatform",
            count(*) OVER (PARTITION BY r."sourceService", r."eventId")::int AS n
       FROM audit_record r WHERE r."sourceService" || ':' || r."eventId"::text = ANY($1::text[])`,
    [proved.map((p) => `${p.source}:${p.eventId}`)])).rows;
  const want = new Map(proved.map((p) => [`${p.source}:${p.eventId}`, p.action]));
  writeDeliveryEvidence(rows.filter((r) => r.n === 1 && want.get(r.k) === r.action).map((r) => ({
    basis, action: r.action, source: r.source, eventId: r.eventId, schemaVersion: r.schemaVersion, verified: r.verified === true, scopeCompany: r.scopeCompany, scopePlatform: r.scopePlatform,
  })));
}

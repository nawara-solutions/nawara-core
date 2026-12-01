import { Inject, Injectable, Logger } from '@nestjs/common';
import { DbService, describeFailure } from '@nawara/service-kit';
import { BILLING_CONFIG } from '../config/billing-config.token.js';
import type { BillingConfig } from '../config/billing-config.js';

export type FreshnessRefusedEffect = 'direct_chargeback_write_off' | 'recovery_obligation';

/** The database's freshness refusal of an effect's attestation (0055): the ONLY refusal this recorder is for. */
export const FRESHNESS_REFUSAL = 'loss_effect_attestation_stale';

/**
 * Core V2 R3-F2 B-1c (migration 0058; OBSERVATION ONLY): one durable row per loss, effect and UTC recording hour. A worker calls it only after the
 * transaction the database refused with `FRESHNESS_REFUSAL` has rolled back; this is its own transaction, so it can neither keep nor undo anything of the
 * refused one. Write-only: it returns nothing, so no caller can decide anything from it. It never throws: a failed record is an ERROR in the log, and the
 * refusal, the retry and the rest of the pass are unchanged (a database wait can still delay the pass, within the existing timeouts).
 */
@Injectable()
export class FreshnessRefusalRecorder {
  private readonly log = new Logger('BillingFreshnessRefusal');
  constructor(
    private readonly db: DbService,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig,
  ) {}

  async record(disputeId: string, effect: FreshnessRefusedEffect): Promise<void> {
    if (this.config.isProduction) return;
    try {
      await this.db.tx((q) => q.query(
        `INSERT INTO loss_effect_freshness_refusal ("disputeId", effect) VALUES ($1, $2) ON CONFLICT ("disputeId", effect, hour) DO NOTHING`, [disputeId, effect]));
    } catch (e) {
      this.log.error(`freshness_refusal_unrecorded dispute=${disputeId} effect=${effect} ${describeFailure(e)} — the refusal stands; only this observation may be missing`);
    }
  }
}

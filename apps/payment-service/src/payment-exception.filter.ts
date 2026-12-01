import { Catch } from '@nestjs/common';
import { KitExceptionFilter, type JsonLogger } from '@nawara/service-kit';
import { REFUSAL_DETAILS } from './refunds/refund-attempt.service.js';
import { RELIANCE_REFUSAL_REASONS } from './reliances/reliance.service.js';
import { WEBHOOK_PATH_PREFIX } from './webhooks/webhooks.controller.js';

/**
 * The kit's `KitExceptionFilter` exactly as Payment installed it before (ADR-0054 localization on, the webhook path excluded, D12), plus TWO extra
 * response fields, each on one code and only with a documented value: `refusalDetail` on `refund_in_progress` (Core V2 R3-F2, 0042) and `relianceReason`
 * on `reliance_scope_not_clean` (Core V2 R3-F2 M4b P0, PAY-17). Every other body is unchanged; nothing else on an exception's response object ever reaches a body (Billing's S5d precedent).
 */
@Catch()
export class PaymentExceptionFilter extends KitExceptionFilter {
  constructor(logger: JsonLogger) {
    super(logger, { localize: true, excludedPathPrefixes: [WEBHOOK_PATH_PREFIX] });
  }

  protected override extraResponseFields(raw: unknown): Record<string, unknown> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    const r = raw as Record<string, unknown>;
    if (r.code === 'reliance_scope_not_clean') return (RELIANCE_REFUSAL_REASONS as readonly unknown[]).includes(r.relianceReason) ? { relianceReason: r.relianceReason } : {};
    return r.code === 'refund_in_progress' && (REFUSAL_DETAILS as readonly unknown[]).includes(r.refusalDetail) ? { refusalDetail: r.refusalDetail } : {};
  }
}

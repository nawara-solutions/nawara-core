import { Catch } from '@nestjs/common';
import { KitExceptionFilter, type JsonLogger } from '@nawara/service-kit';
import { REFUSAL_DETAILS } from './refunds/refund-attempt.service.js';
import { WEBHOOK_PATH_PREFIX } from './webhooks/webhooks.controller.js';

/**
 * The kit's `KitExceptionFilter` exactly as Payment installed it before (ADR-0054 localization on, the webhook path excluded, D12), plus ONE extra
 * response field (Core V2 R3-F2, 0042): `refusalDetail` on `refund_in_progress`, and only one of its two documented values. Every other body is
 * unchanged; nothing else on an exception's response object ever reaches a body (Billing's S5d precedent).
 */
@Catch()
export class PaymentExceptionFilter extends KitExceptionFilter {
  constructor(logger: JsonLogger) {
    super(logger, { localize: true, excludedPathPrefixes: [WEBHOOK_PATH_PREFIX] });
  }

  protected override extraResponseFields(raw: unknown): Record<string, unknown> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    const r = raw as Record<string, unknown>;
    return r.code === 'refund_in_progress' && (REFUSAL_DETAILS as readonly unknown[]).includes(r.refusalDetail) ? { refusalDetail: r.refusalDetail } : {};
  }
}

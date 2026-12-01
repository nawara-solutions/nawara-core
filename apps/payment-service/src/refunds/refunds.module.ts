import { Global, Module, type DynamicModule } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import type { PaymentConfig } from '../config/payment-config.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { HttpReceiptAuthority, RECEIPT_AUTHORITY, type ReceiptAuthority } from './receipt-authority.js';
import { RefundAllocationService } from './refund-allocation.service.js';
import { RefundAttemptService } from './refund-attempt.service.js';
import { RefundDispatchResponseService } from './refund-dispatch-response.service.js';
import { RefundEvidenceService } from './refund-evidence.service.js';
import { RefundFinalityService } from './refund-finality.service.js';
import { RefundSafetyService } from './refund-safety.service.js';
import { RefundStalledDispatchSweep, RefundStalledDispatchSweepService } from './refund-stalled-dispatch.sweep.js';
import { RefundWorker, RefundWorkerService } from './refund-worker.js';
import { RefundCapturesController, RefundsController, SettlingCaptureController } from './refunds.controller.js';

/**
 * Core V2 S6b refund attempts (register PAY-07, PAY-08; the Owner's R6B-1 to R6B-10). PRODUCTION REFUSAL, first line: without refunds in the
 * configuration (production refuses them) the module provides NOTHING: no route, no worker, no evidence service, so a refund notification is
 * not applied anywhere. Global when enabled, so the webhook pipeline can apply refund evidence. `receiptAuthority` and `worker: false` are
 * for tests only. Core V2 S6e-D: refund admission reads Payment's own dispute exposure (no boundary to replace).
 */
@Global()
@Module({})
export class RefundsModule {
  static register(config: PaymentConfig, opts: { receiptAuthority?: ReceiptAuthority; worker?: boolean } = {}): DynamicModule {
    if (!config.refunds || config.isProduction) return { module: RefundsModule };
    const refunds = config.refunds;
    return {
      module: RefundsModule,
      imports: [AuthModule, PaymentsModule],
      controllers: [RefundsController, RefundCapturesController, SettlingCaptureController],
      providers: [
        RefundAttemptService, RefundEvidenceService, RefundAllocationService, RefundSafetyService, RefundFinalityService, RefundWorker, IdempotencyService,
        RefundDispatchResponseService, // Core V2 D-R1D (0039): durable dispatch sends, answers and their applications
        RefundStalledDispatchSweep, // Core V2 G3 (DO-44): escalation-only review of dispatches whose outcome stays unknown
        ...(opts.worker === false ? [] : [RefundWorkerService, RefundStalledDispatchSweepService]),
        {
          provide: RECEIPT_AUTHORITY,
          useValue: opts.receiptAuthority ?? new HttpReceiptAuthority({ baseUrl: config.authServiceUrl, serviceToken: refunds.authServiceToken, timeoutMs: config.authTimeoutMs }),
        },
      ],
      exports: [RefundEvidenceService, RefundWorker, RefundAttemptService, RefundAllocationService, RefundStalledDispatchSweep, RECEIPT_AUTHORITY,
        RefundFinalityService], // Core V2 R3-F2 M4b P0: PAY-08's statement, for the dormant reliance records
    };
  }
}

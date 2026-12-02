import { Module, type DynamicModule } from '@nestjs/common';
import { DbService } from '@nawara/service-kit';
import type { BillingConfig } from '../config/billing-config.js';
import { HttpPaymentRelianceClient, PAYMENT_RELIANCE_CLIENT, type PaymentRelianceClient } from './payment-reliance-client.js';
import { RELIANCE_SHADOW_APPLICATION, RELIANCE_SHADOW_DB, RelianceShadowService, RelianceShadowWorker } from './reliance-shadow.service.js';

/** The shadow's own pool: ONE connection and short limits, so it can neither take the application's connections nor hold a statement for long. */
export const relianceShadowDb = (databaseUrl: string): DbService => new DbService({
  url: databaseUrl, max: 1, applicationName: RELIANCE_SHADOW_APPLICATION,
  connectionTimeoutMs: 5_000, statementTimeoutMs: 5_000, queryTimeoutMs: 8_000, idleInTransactionTimeoutMs: 10_000,
});

/**
 * Core V2 R3-F2 M4b P1: the reliance SHADOW. PRODUCTION REFUSAL, first line, and off by default (`BILLING_RELIANCE_SHADOW`): otherwise the module provides
 * NOTHING (no pool, client, worker or write). It exports nothing, so nothing financial can inject it. It imports no financial module.
 */
@Module({})
export class RelianceShadowModule {
  static register(config: BillingConfig, opts: { worker?: boolean; client?: PaymentRelianceClient } = {}): DynamicModule {
    if (config.isProduction || !config.relianceShadow) return { module: RelianceShadowModule };
    return {
      module: RelianceShadowModule,
      providers: [
        // a factory: the pool exists only with the module, and the kit's own shutdown hook closes it. No ReadinessRegistry: it can never make Billing unready
        { provide: RELIANCE_SHADOW_DB, useFactory: () => relianceShadowDb(config.databaseUrl) },
        { provide: PAYMENT_RELIANCE_CLIENT, useValue: opts.client
          ?? new HttpPaymentRelianceClient({ baseUrl: config.paymentServiceUrl, serviceToken: config.paymentServiceToken, timeoutMs: config.paymentTimeoutMs }) },
        RelianceShadowService,
        ...(opts.worker === false ? [] : [RelianceShadowWorker]),
      ],
    };
  }
}

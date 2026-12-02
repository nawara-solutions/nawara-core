import { Module, type DynamicModule } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import type { PaymentConfig } from '../config/payment-config.js';
import { HttpOwnerCompanyAuthority, OWNER_COMPANY_AUTHORITY, type OwnerCompanyAuthority } from '../disputes/owner-company.authority.js';
import { RelianceOwnerController, RelianceServiceController } from './reliances.controller.js';
import { DbService } from '@nawara/service-kit';
import { RELIANCE_CONTRACT, RELIANCE_CONTRACT_VERSION, RELIANCE_INVALIDATION, RELIANCE_INVALIDATION_VERSION } from './reliance-contract.js';
import { RELIANCE_EVALUATOR_APPLICATION, RELIANCE_EVALUATOR_DB, RELIANCE_REGISTRY, RelianceEvaluator, RelianceEvaluatorWorker } from './reliance-evaluator.js';
import type { RelianceRegistry } from './reliance-invalidation.js';
import { RelianceService } from './reliance.service.js';

/** The evaluator's own pool: ONE connection and short limits, so it can neither take the application's connections nor hold a statement for long. */
export const relianceEvaluatorDb = (databaseUrl: string): DbService => new DbService({
  url: databaseUrl, max: 1, applicationName: RELIANCE_EVALUATOR_APPLICATION,
  connectionTimeoutMs: 5_000, statementTimeoutMs: 5_000, queryTimeoutMs: 8_000, idleInTransactionTimeoutMs: 10_000,
});

/**
 * Core V2 R3-F2 M4b P0 (register PAY-17 to PAY-20): dormant reliance records. PRODUCTION REFUSAL, first line: exactly where refunds exist (never
 * production), else the module provides NOTHING: no route. It has no worker, consumer or emitter. It reads the refunds module's finality service
 * (PAY-08's own statement). `ownerAuthority` is for tests only.
 */
@Module({})
export class ReliancesModule {
  static register(config: PaymentConfig, opts: { ownerAuthority?: OwnerCompanyAuthority; evaluatorWorker?: boolean; registry?: RelianceRegistry } = {}): DynamicModule {
    if (!config.refunds || config.isProduction) return { module: ReliancesModule };
    // Core V2 R3-F2 M4b P2a: the evaluator, only here and only when `PAYMENT_RELIANCE_EVALUATOR` is on (refused in production by the configuration)
    const evaluator = config.relianceEvaluator ? [
      { provide: RELIANCE_EVALUATOR_DB, useFactory: () => relianceEvaluatorDb(config.databaseUrl) },
      ...(opts.registry ? [{ provide: RELIANCE_REGISTRY, useValue: opts.registry }] : []),
      RelianceEvaluator,
      ...(opts.evaluatorWorker === false ? [] : [RelianceEvaluatorWorker]),
      { provide: RELIANCE_INVALIDATION, useValue: RELIANCE_INVALIDATION_VERSION }, // PAY-08: exists only where the evaluator is mounted
    ] : [];
    return {
      module: ReliancesModule,
      imports: [AuthModule],
      controllers: [RelianceServiceController, RelianceOwnerController],
      providers: [
        RelianceService,
        { provide: RELIANCE_CONTRACT, useValue: RELIANCE_CONTRACT_VERSION }, // PAY-08 J: exists only where these routes are mounted
        { provide: OWNER_COMPANY_AUTHORITY, useValue: opts.ownerAuthority ?? new HttpOwnerCompanyAuthority({ baseUrl: config.authServiceUrl }) },
        ...evaluator,
      ],
    };
  }
}

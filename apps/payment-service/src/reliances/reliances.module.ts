import { Module, type DynamicModule } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import type { PaymentConfig } from '../config/payment-config.js';
import { HttpOwnerCompanyAuthority, OWNER_COMPANY_AUTHORITY, type OwnerCompanyAuthority } from '../disputes/owner-company.authority.js';
import { RelianceOwnerController, RelianceServiceController } from './reliances.controller.js';
import { RELIANCE_CONTRACT, RELIANCE_CONTRACT_VERSION } from './reliance-contract.js';
import { RelianceService } from './reliance.service.js';

/**
 * Core V2 R3-F2 M4b P0 (register PAY-17 to PAY-20): dormant reliance records. PRODUCTION REFUSAL, first line: exactly where refunds exist (never
 * production), else the module provides NOTHING: no route. It has no worker, consumer or emitter. It reads the refunds module's finality service
 * (PAY-08's own statement). `ownerAuthority` is for tests only.
 */
@Module({})
export class ReliancesModule {
  static register(config: PaymentConfig, opts: { ownerAuthority?: OwnerCompanyAuthority } = {}): DynamicModule {
    if (!config.refunds || config.isProduction) return { module: ReliancesModule };
    return {
      module: ReliancesModule,
      imports: [AuthModule],
      controllers: [RelianceServiceController, RelianceOwnerController],
      providers: [
        RelianceService,
        { provide: RELIANCE_CONTRACT, useValue: RELIANCE_CONTRACT_VERSION }, // PAY-08 J: exists only where these routes are mounted
        { provide: OWNER_COMPANY_AUTHORITY, useValue: opts.ownerAuthority ?? new HttpOwnerCompanyAuthority({ baseUrl: config.authServiceUrl }) },
      ],
    };
  }
}

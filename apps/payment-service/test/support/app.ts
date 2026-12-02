import { PaymentExceptionFilter } from '../../src/payment-exception.filter.js';
import { Controller, Global, Module, Post, Req, type RawBodyRequest } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import {
  AUTH_CLIENT, DbModule, EventsModule, HealthModule, InMemoryEventBus, JsonLogger, RateLimitModule, ReadinessRegistry, ServiceAuthModule, type EventBus,
  configureApp, kitMigrationsDir, type AuthClient, type OrganizationReferenceResolver, type ServiceTokenEntry,
} from '@nawara/service-kit';
import { AttemptsModule } from '../../src/attempts/attempts.module.js';
import { CallerAdmissionModule } from '../../src/authorization/caller-admission.module.js';
import { loadPaymentConfig, type PaymentConfig } from '../../src/config/payment-config.js';
import { PaymentConfigModule } from '../../src/config/payment-config.module.js';
import { PaymentsModule } from '../../src/payments/payments.module.js';
import { ProvidersModule } from '../../src/providers/providers.module.js';
import { RefundsModule } from '../../src/refunds/refunds.module.js';
import type { ReceiptAuthority } from '../../src/refunds/receipt-authority.js';
import { DisputesModule } from '../../src/disputes/disputes.module.js';
import { ReconciliationModule } from '../../src/reconciliation/reconciliation.module.js';
import { ReliancesModule } from '../../src/reliances/reliances.module.js';
import type { RelianceRegistry } from '../../src/reliances/reliance-invalidation.js';
import type { UnmatchedFactAuthority } from '../../src/reconciliation/unmatched-fact-authority.js';
import type { DisputeEvidenceFiles } from '../../src/disputes/dispute-evidence-files.js';
import type { OwnerCompanyAuthority } from '../../src/disputes/owner-company.authority.js';
import { SimulationModule } from '../../src/simulation/simulation.module.js';
import { WebhooksModule } from '../../src/webhooks/webhooks.module.js';

/** The Platform every Organization resolves to under the default test reference (a test double, never production code). */
export const TEST_PLATFORM = 'aaaaaaaa-0000-4000-8000-00000000a11f';
export const TEST_COMPANY = 'aaaaaaaa-0000-4000-8000-00000000c0de';
/** Default test reference: any uuid is an Organization of TEST_PLATFORM. Suites that test verification pass their own. */
export const anyOrganizationReference: OrganizationReferenceResolver = {
  resolve: async (organizationId) => ({ organizationId: organizationId.toLowerCase(), platformId: TEST_PLATFORM, companyId: TEST_COMPANY }),
};
/**
 * Stage 21.C.2: the pre-enforcement suites exercise producers' OBJECT rules (their own payments, another producer's), so by default every
 * test caller holds every Payment operation within TEST_PLATFORM. The admission suite passes its own `PAYMENT_SERVICE_POLICY`.
 */
export function allOperationsPolicy(tokens: ServiceTokenEntry[]): string {
  const callers = [...new Set(tokens.map((t) => t.caller))];
  return JSON.stringify({ callers: Object.fromEntries(callers.map((c) => [c, { operations: ['payment.create', 'payment.read', 'payment.cancel'], allowedPlatforms: [TEST_PLATFORM] }])) });
}

export interface TestApp {
  app: NestExpressApplication;
  config: PaymentConfig;
  registry: ReadinessRegistry;
  logs: Record<string, unknown>[];
}

const noopAuthClient: AuthClient = {
  getIdentity: async () => null,
  hasPlatformAccess: async () => false,
};

/** Proves `rawBody: true` (main.ts) actually captures the exact bytes, ahead of the webhook feature that needs them. */
@Controller('probe')
class RawBodyProbeController {
  @Post('raw-body')
  echo(@Req() req: RawBodyRequest<Request>) {
    return { rawBodyBase64: req.rawBody ? req.rawBody.toString('base64') : null, parsedBody: req.body };
  }
}

/** Global, like `AuthClientModule` in production, so feature modules (PaymentsModule) can inject AUTH_CLIENT. */
@Global()
@Module({})
class TestAuthClientModule {
  static forRoot(authClient: AuthClient) {
    return { module: TestAuthClientModule, providers: [{ provide: AUTH_CLIENT, useValue: authClient }], exports: [AUTH_CLIENT] };
  }
}

/** Builds a real Nest app wired the same way `AppModule` is, but with test-controlled config/DB/Auth — no network calls. */
export async function createTestApp(opts: {
  databaseUrl: string;
  tokens?: ServiceTokenEntry[];
  authClient?: AuthClient;
  env?: NodeJS.ProcessEnv;
  migrationsDirs?: string[];
  /** Replaces the Organization reference source (default: `anyOrganizationReference`). */
  reference?: OrganizationReferenceResolver;
  /** The event bus (default: in memory). V2 A3M.3: a RabbitMQ bus, to prove readiness does not depend on the broker. */
  bus?: EventBus;
  /** Core V2 S6b: Auth's receipt boundary for refunds (default: the HTTP client); `refundWorker` false: no background passes. */
  receiptAuthority?: ReceiptAuthority;
  refundWorker?: boolean;
  /** Core V2 S6e-D: the live Owner check (`GET /auth/grants`) and File's evidence-grant read (defaults: the HTTP clients). */
  ownerAuthority?: OwnerCompanyAuthority;
  /** F-29: only for tests of the dormant PAY-13 mechanism. Absent: the application's own wiring, which refuses every Owner. */
  unmatchedFactAuthority?: UnmatchedFactAuthority;
  evidenceFiles?: DisputeEvidenceFiles;
  /** Core V2 R3-F2 M4b: false leaves ReliancesModule out, as a Payment older than P0 (PAY-08 J then advertises nothing). */
  reliances?: boolean;
  /** Core V2 R3-F2 M4b P2a: the evaluator's options (mounted only with PAYMENT_RELIANCE_EVALUATOR): no background passes, a test code registry. */
  evaluator?: { worker?: boolean; registry?: RelianceRegistry };
}): Promise<TestApp> {
  const logs: Record<string, unknown>[] = [];
  const config = loadPaymentConfig({
    NODE_ENV: 'test',
    DATABASE_URL: opts.databaseUrl,
    AUTH_SERVICE_URL: 'http://auth.invalid',
    SERVICE_TOKENS: (opts.tokens ?? []).map((t) => `${t.caller}:${t.digest}`).join(','),
    PAYMENT_SERVICE_POLICY: allOperationsPolicy(opts.tokens ?? []),
    ...opts.env,
  });
  const logger = new JsonLogger(config.serviceName, 'error', (l) => logs.push(JSON.parse(l)));

  const moduleRef = await Test.createTestingModule({
    imports: [
      HealthModule.forRoot({ checkTimeoutMs: 1500 }),
      DbModule.forRoot({ url: opts.databaseUrl, migrations: { dirs: opts.migrationsDirs ?? [kitMigrationsDir] } }),
      ServiceAuthModule.forRoot(opts.tokens ?? []),
      TestAuthClientModule.forRoot(opts.authClient ?? noopAuthClient),
      PaymentConfigModule.forRoot(config),
      CallerAdmissionModule.forRoot(config, opts.reference ?? anyOrganizationReference),
      EventsModule.forRoot({ source: 'payment-service', bus: opts.bus ?? new InMemoryEventBus() }),
      RateLimitModule,
      ProvidersModule,
      PaymentsModule,
      AttemptsModule,
      RefundsModule.register(config, { receiptAuthority: opts.receiptAuthority, worker: opts.refundWorker }), // Core V2 S6b: as AppModule
      DisputesModule.register(config, { ownerAuthority: opts.ownerAuthority, evidenceFiles: opts.evidenceFiles }), // Core V2 S6e-D: as AppModule
      ReconciliationModule.register(config, { ownerAuthority: opts.ownerAuthority, unmatchedFactAuthority: opts.unmatchedFactAuthority }), // Core V2 S6h-P: as AppModule
      ...(opts.reliances === false ? [] : [ReliancesModule.register(config, { ownerAuthority: opts.ownerAuthority, evaluatorWorker: opts.evaluator?.worker, registry: opts.evaluator?.registry })]), // Core V2 R3-F2 M4b P0/P2a: as AppModule
      WebhooksModule,
      ...(config.simulation && !config.isProduction ? [SimulationModule] : []), // Core V2 S4f: as AppModule
    ],
    controllers: [RawBodyProbeController],
  }).compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false, rawBody: true, logger: false });
  configureApp(app, config, logger, { exceptionFilter: new PaymentExceptionFilter(logger) }); // as main.ts (ADR-0054 D12; R3-F2 refusalDetail)
  await app.listen(0, '127.0.0.1');
  return { app, config, registry: app.get(ReadinessRegistry), logs };
}

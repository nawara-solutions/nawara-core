import type { PaymentRelianceClient } from '../../src/reliance-shadow/payment-reliance-client.js';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  EVENT_BUS, JsonLogger, ReadinessRegistry, configureApp, kitMigrationsDir, type AuthClient, type OrganizationReferenceResolver, type ServiceTokenEntry,
} from '@nawara/service-kit';
import { AppModule, billingMigrationsDir } from '../../src/app.module.js';
import { loadBillingConfig, type BillingConfig } from '../../src/config/billing-config.js';
import { mountDocs } from '../../src/docs/mount-docs.js';
import { PAYMENT_CLIENT } from '../../src/payment-integration/payment-client.token.js';
import type { PaymentClient } from '../../src/payment-integration/payment-client.js';
import { ProbeModule } from './probe.js';
import { BILLING_OPERATIONS } from '../../src/admission/caller-admission.policy.js';
import { TrustedDeliveryBus } from './trusted-delivery-bus.js';
import { BillingExceptionFilter } from '../../src/errors/billing-exception.filter.js';
import { AuthDependencyError, type OwnerAuthority } from '../../src/platforms/owner-authority.client.js';
import type { DisputeExposure, LateSettlementExposure } from '../../src/refunds/dispute-exposure.js';
import type { PaymentRefundClient } from '../../src/refunds/payment-refund-client.js';
import type { PaymentDisputeClient } from '../../src/refunds/payment-dispute-client.js';
import type { PaymentReconciliationClient } from '../../src/reconciliation/payment-reconciliation-client.js';

/** Core V2 S6h-B: Payment's reconciliation read, unreachable by default (a suite that needs it passes its own). */
const unreachablePaymentReconciliation: PaymentReconciliationClient = { items: async () => { throw new Error('payment reconciliation read not configured in this test'); } };
import type { FraudEvidenceFiles, FraudHoldReceipts } from '../../src/fraud-holds/fraud-hold-clients.js';

export interface TestApp {
  app: NestExpressApplication;
  config: BillingConfig;
  registry: ReadinessRegistry;
  /** Every structured log line the application wrote, at DEBUG level. */
  logs: Record<string, unknown>[];
  /** Typed as the concrete in-memory bus (tests only ever run against it) so a test can inspect `.published`/`.deadLettered`. */
  bus: TrustedDeliveryBus;
}

/** No network in tests: an Owner check that is not replaced fails closed, as an unreachable Auth would. */
const unavailable = async (): Promise<never> => { throw new AuthDependencyError('auth_unavailable'); };
const unreachableOwnerAuthority: OwnerAuthority = {
  verifyPlatformOwner: unavailable, actor: unavailable, platformAllowed: unavailable, organizationPlatform: unavailable, operatorAssigned: unavailable, consumeStepUp: unavailable,
};

const noopAuthClient: AuthClient = {
  getIdentity: async () => null,
  hasPlatformAccess: async () => false,
};

/**
 * Builds the REAL application module (`AppModule.register`, the same function `main.ts` uses) plus the test-only probe routes,
 * wired exactly as `main.ts` wires the HTTP baseline (`configureApp`, docs). Only what a test must control is replaced: the Auth
 * client (no network) and the event bus (in memory).
 */
/** The Platform every Organization resolves to under the default test reference (a test double, never production code). */
export const TEST_PLATFORM = 'aaaaaaaa-0000-4000-8000-00000000a11f';
/** Default test reference: any uuid is an Organization of TEST_PLATFORM. Suites that test verification pass their own. */
export const anyOrganizationReference: OrganizationReferenceResolver = {
  resolve: async (organizationId) => ({ organizationId: organizationId.toLowerCase(), platformId: TEST_PLATFORM, companyId: 'aaaaaaaa-0000-4000-8000-00000000c0de' }),
};
/**
 * Stage 21.C.2: Core V1 admits NO service caller to Billing. The pre-enforcement suites exercise producers' OBJECT rules, so by default
 * every TEST caller holds every Billing operation within TEST_PLATFORM (a test fixture, never the approved configuration). The admission
 * suite passes its own `BILLING_SERVICE_POLICY`.
 */
export function allOperationsPolicy(tokens: ServiceTokenEntry[]): string {
  const callers = [...new Set(tokens.map((t) => t.caller))];
  return JSON.stringify({ callers: Object.fromEntries(callers.map((c) => [c, { operations: [...BILLING_OPERATIONS], allowedPlatforms: [TEST_PLATFORM] }])) });
}

/** The CB-3 read derived from a suite's R6A-3 fake, so suites written before S0-C9 keep their meaning (an open dispute refuses L-4). */
export function lateSettlementFrom(d: DisputeExposure): LateSettlementExposure {
  return {
    lateSettlement: async (paymentId, deadline) => {
      try {
        return (await d.status(paymentId, deadline)) === 'none' ? 'clear' : 'dispute_open';
      } catch {
        return 'unavailable';
      }
    },
  };
}

export async function createTestApp(opts: {
  databaseUrl: string;
  tokens?: ServiceTokenEntry[];
  authClient?: AuthClient;
  /** A test double for the Payment client (SDD 21.2 port): no network, full control over dispatch/reconcile outcomes. Defaults to the real HTTP client against an invalid host (used only by tests that never call it). */
  paymentClient?: PaymentClient;
  env?: NodeJS.ProcessEnv;
  migrationsDirs?: string[];
  /** Replaces the Organization reference source (default: `anyOrganizationReference`). */
  organizationReference?: OrganizationReferenceResolver;
  /** Core V2 S3d: the Owner check of the Platform configuration (default: an Auth that answers nothing, so every Owner call is a 503). */
  ownerAuthority?: OwnerAuthority;
  /** Core V2 S6a: the refund cases' dispute-exposure boundary (default: the pre-S6e adapter). */
  disputeExposure?: DisputeExposure;
  /**
   * Core V2 S0-C9 (CB-3): the L-4 application's exposure read. Default: derived from `disputeExposure` when a suite gives one (`none` → clear,
   * `open` → dispute_open, a throw → unavailable), else Payment's HTTP read against the unreachable test URL (always `unavailable`).
   */
  lateSettlementExposure?: LateSettlementExposure;
  /** Core V2 S6b: the refund port to Payment (default: the HTTP client on the configured URL) and no relay-reconciler passes unless asked. */
  paymentRefundClient?: PaymentRefundClient;
  /** Core V2 R3-F2 M4b P1: the reliance shadow's Payment client (only with `BILLING_RELIANCE_SHADOW`). */
  paymentRelianceClient?: PaymentRelianceClient;
  /** Core V2 R3-F2 M4b P2b: false mounts the shadow without its timer (tests drive passes themselves). */
  relianceShadowWorker?: boolean;
  paymentDisputeClient?: PaymentDisputeClient;
  fraudHoldReceipts?: FraudHoldReceipts;
  fraudEvidenceFiles?: FraudEvidenceFiles;
  refundRelayReconciler?: boolean;
  /** Core V2 S6h-B: Payment's reconciliation read under test control (default: Payment unreachable, so the worker reads nothing). */
  paymentReconciliationClient?: PaymentReconciliationClient;
}): Promise<TestApp> {
  const logs: Record<string, unknown>[] = [];
  const config = loadBillingConfig({
    NODE_ENV: 'test',
    DATABASE_URL: opts.databaseUrl,
    AUTH_SERVICE_URL: 'http://auth.invalid',
    BILLING_SUPPORTED_CURRENCIES: 'TND',
    PAYMENT_SERVICE_URL: 'http://payment.invalid',
    PAYMENT_SERVICE_TOKEN: 'test-only-payment-service-token-not-a-real-secret-000',
    // Long by default so the auto-started dispatcher/reconciler never race an assertion mid-test; tests that exercise
    // them call `dispatchOnce()`/`reconcileOnce()` directly (the same pattern Payment's own AttemptResolver tests use).
    // `BILLING_DISPATCH_INTERVAL_MS` is capped at 300_000 (dispatch's own configured max); `BILLING_RECONCILE_INTERVAL_MS`
    // allows up to an hour, so it is set further out.
    BILLING_DISPATCH_INTERVAL_MS: '300000',
    BILLING_ASSISTANCE_SWEEP_INTERVAL_MS: '3600000', // Core V2 S5b: tests call sweepOnce() directly
    BILLING_RECONCILE_INTERVAL_MS: '3600000',
    ...(opts.tokens?.length ? { SERVICE_TOKENS: opts.tokens.map((t) => `${t.caller}:${t.digest}`).join(','), BILLING_SERVICE_POLICY: allOperationsPolicy(opts.tokens) } : {}),
    ...opts.env,
  });
  const logger = new JsonLogger(config.serviceName, 'debug', (l) => logs.push(JSON.parse(l)));
  const bus = new TrustedDeliveryBus(); // Core V2 S1e-2: Billing's strict payment-event subscription needs explicit trust in tests

  let builder = Test.createTestingModule({
    imports: [
      AppModule.register(config, {
        authClient: opts.authClient ?? noopAuthClient,
        bus,
        migrationsDirs: opts.migrationsDirs ?? [kitMigrationsDir, billingMigrationsDir],
        organizationReference: opts.organizationReference ?? anyOrganizationReference,
        ownerAuthority: opts.ownerAuthority ?? unreachableOwnerAuthority,
        disputeExposure: opts.disputeExposure,
        lateSettlementExposure: opts.lateSettlementExposure ?? (opts.disputeExposure ? lateSettlementFrom(opts.disputeExposure) : undefined),
        paymentRefundClient: opts.paymentRefundClient,
        paymentDisputeClient: opts.paymentDisputeClient,
        fraudHoldReceipts: opts.fraudHoldReceipts,
        fraudEvidenceFiles: opts.fraudEvidenceFiles,
        refundRelayReconciler: opts.refundRelayReconciler ?? false,
        paymentReconciliationClient: opts.paymentReconciliationClient ?? unreachablePaymentReconciliation,
        paymentRelianceClient: opts.paymentRelianceClient, // Core V2 R3-F2 M4b P1: used only with BILLING_RELIANCE_SHADOW
        relianceShadowWorker: opts.relianceShadowWorker,
      }),
      ProbeModule,
    ],
  });
  if (opts.paymentClient) builder = builder.overrideProvider(PAYMENT_CLIENT).useValue(opts.paymentClient);
  const moduleRef = await builder.compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false, logger: false });
  configureApp(app, config, logger, { exceptionFilter: new BillingExceptionFilter(logger) }); // Core V2 S5d: the default filter plus BIL-13's documented fields
  mountDocs(app, config);
  await app.listen(0, '127.0.0.1');
  return { app, config, registry: app.get(ReadinessRegistry), logs, bus: app.get<TrustedDeliveryBus>(EVENT_BUS) };
}

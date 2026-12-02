import {
  ConfigError, DEFAULT_RABBITMQ_HEARTBEAT_S, EnvReader, RABBITMQ_HEARTBEAT_BOUNDS, assertNoPublishedServiceTokens, assertRuntimeDatabaseRole, isPublishedDevelopmentSecret,
  loadBaseConfig, loadOrganizationReferenceConfig, parseServiceTokens, readDocsCredentials, registeredCallers, type BaseConfig, type CallerPolicyMap, type OrganizationReferenceConfig, type ServiceTokenEntry,
} from '@nawara/service-kit';
import { assertOrganizationPayerGrant, assertSimulationGrant, parsePaymentServicePolicy, refundGranted, type PaymentCallerPolicy } from '../authorization/caller-admission.policy.js';


/** payment-service configuration, layered on the kit's shared `BaseConfig` (SDD section 16). */
export interface PaymentConfig extends BaseConfig {
  databaseUrl: string;
  serviceTokens: ServiceTokenEntry[];
  /** `PAYMENT_SERVICE_POLICY` (Stage 21.C.2, ADR-0052, ADR-0042 D3/AD-2): what each registered caller may do, deny by default. */
  servicePolicy: CallerPolicyMap<PaymentCallerPolicy>;
  organizationReference: OrganizationReferenceConfig;
  authServiceUrl: string;
  authTimeoutMs: number;
  /** Unset means "use the in-memory event bus" (local/dev/test only); set means RabbitMQ. Required when `NODE_ENV=production`. */
  rabbitmqUrl?: string;
  /** `RABBITMQ_CONFIRM_TIMEOUT_MS` (default 5000, 100-60000): bound on a publisher confirm; past it the publish fails and the outbox retries it. */
  rabbitmqConfirmTimeoutMs: number;
  /**
   * `RABBITMQ_HEARTBEAT_S` (Stage 15.3; default 10, 5-60): the AMQP heartbeat this service requests. A broker that goes silent is
   * detected within about 3 x this value whatever the broker proposes (including heartbeats turned off), ending every channel operation
   * still waiting on it.
   */
  rabbitmqHeartbeatS: number;
  /** ISO 4217 codes accepted for `payment.currency`. No code default: configuration only (O-10). */
  supportedCurrencies: string[];
  maxAttempts: number;
  /** Refused when true and `isProduction` is also true (SDD section 13.2). */
  testProviderEnabled: boolean;
  /**
   * Core V2 S4f (PAY-14; the Owner's F-S1, F-S5, F-S7): the `simulation` provider and its harness, for non-production certification only.
   * `undefined` when disabled; the webhook signing secret is the operator's own (never a published development value).
   */
  simulation?: {
    webhookSecret: string;
    /**
     * Core V2 D-R1A (the Owner's D-R1 Q6): the simulation provider explicitly MODELS terminal refund failure finality (it then references the
     * `simulation-refund-failure-finality` certificate). Off by default; refused without the simulation provider; never a real-provider guarantee.
     */
    refundFailureFinality: boolean;
  };
  /**
   * Core V2 S6b (register PAY-07; ADR-0067 decisions 3 and 5; R6B-1): refund attempts, present only when `PAYMENT_SERVICE_POLICY` grants
   * `payment.refund.create` (never in production). `authServiceToken` is Payment's own service credential for Auth's receipt consumption and
   * recovery lookup (AUTH-02, AUTH-03), the only Payment -> Auth service call (ADR-0035 C4). Never echoed or logged.
   */
  refunds?: { authServiceToken: string };
  /**
   * Core V2 S6e-D (PAY-10; the Owner's R6E-3): File Service, for verifying an Owner's `dispute_evidence` grant with Payment's OWN service token
   * (`read_granted`). Only beside refunds (never production); absent, an evidence reference is refused (503) and nothing is recorded.
   */
  disputeEvidence?: { fileServiceUrl: string; fileServiceToken: string };
  /**
   * Core V2 D-R1D (0039; the Owner's Q2): `itemAfterMinutes` (default 15): a send with no stored answer, or a stored answer not applied, becomes an
   * Owner-visible item after this long. It establishes no provider finality and authorizes no dispatch. (The recovery window is the separate recovery
   * process's own setting since Core V2 D-R1E: `cli/refund-response-recovery.ts`.)
   */
  refundResponses: { itemAfterMinutes: number };
  /**
   * Core V2 R3-F2 M4b P2a (`PAYMENT_RELIANCE_EVALUATOR`, default false; refused in production; design Revision 17): the reliance evaluator, which
   * re-evaluates recorded reliances and states invalidations (EVT-11). Mounted only where the reliance routes are (refunds, never production). It
   * decides nothing: it locks no payment, attempt or fact row and writes only its own two tables and the outbox.
   */
  relianceEvaluator: boolean;
  returnUrlAllowlist: string[];
  /** Baseline abuse limits (SDD section 16): requests per minute per authenticated caller. Technical values, no business meaning. */
  rateLimits: { createPerMinute: number; attemptPerMinute: number };
  docs: { username: string; password?: string };
}

export function loadPaymentConfig(env: NodeJS.ProcessEnv = process.env): PaymentConfig {
  const reader = new EnvReader(env);
  const base = loadBaseConfig('payment-service', env, reader);
  const testProviderEnabled = reader.bool('PAYMENT_TEST_PROVIDER', false);
  if (testProviderEnabled && base.isProduction) {
    throw new ConfigError('PAYMENT_TEST_PROVIDER must not be enabled when NODE_ENV=production');
  }
  // Core V2 S4f (F-S5, F-S7): the simulation provider is non-production only, needs its own signing secret, and never runs beside the test
  // provider (whose client-chosen scenarios would let an ordinary caller influence outcomes in a deployed simulation environment)
  const simulationEnabled = reader.bool('PAYMENT_SIMULATION_PROVIDER', false);
  if (simulationEnabled && base.isProduction) throw new ConfigError('PAYMENT_SIMULATION_PROVIDER must not be enabled when NODE_ENV=production');
  if (simulationEnabled && testProviderEnabled) {
    throw new ConfigError('PAYMENT_SIMULATION_PROVIDER and PAYMENT_TEST_PROVIDER are mutually exclusive: a simulation environment refuses client-chosen outcomes');
  }
  let simulation: PaymentConfig['simulation'];
  if (simulationEnabled) {
    const secret = reader.optional('PAYMENT_SIMULATION_WEBHOOK_SECRET');
    if (secret === undefined || secret.length < 32) throw new ConfigError('PAYMENT_SIMULATION_WEBHOOK_SECRET is required (at least 32 characters) when PAYMENT_SIMULATION_PROVIDER is enabled');
    if (isPublishedDevelopmentSecret(secret)) throw new ConfigError('PAYMENT_SIMULATION_WEBHOOK_SECRET must not be a development value published in this repository');
    simulation = { webhookSecret: secret, refundFailureFinality: reader.bool('PAYMENT_SIMULATION_REFUND_FAILURE_FINALITY', false) };
  } else if (reader.optional('PAYMENT_SIMULATION_REFUND_FAILURE_FINALITY') !== undefined) {
    // Core V2 D-R1A (Q6): a modelled capability exists only for the simulation provider; anywhere else it is refused, never ignored
    throw new ConfigError('PAYMENT_SIMULATION_REFUND_FAILURE_FINALITY requires PAYMENT_SIMULATION_PROVIDER (a modelled simulation capability, never a real-provider guarantee)');
  } else if (reader.optional('PAYMENT_SIMULATION_WEBHOOK_SECRET') !== undefined && base.isProduction) {
    throw new ConfigError('PAYMENT_SIMULATION_WEBHOOK_SECRET must not be configured when NODE_ENV=production');
  }
  const rabbitmqUrl = reader.optional('RABBITMQ_URL');
  if (rabbitmqUrl !== undefined) reader.url('RABBITMQ_URL', ['amqp:', 'amqps:']);
  if (base.isProduction && rabbitmqUrl === undefined) {
    // Without a broker the service would fall back to the in-memory bus: the outbox relay would mark every event published while
    // nothing reaches Billing. A development convenience that must not survive into production (same rule as billing-service).
    throw new ConfigError('RABBITMQ_URL is required in production (the in-memory event bus is for development and tests only)');
  }
  const databaseUrl = reader.url('DATABASE_URL', ['postgres:', 'postgresql:']);
  // ADR-0032: the runtime role is DML-only; production refuses a superuser, schema-owner or bootstrap-admin login (V2 A2.2: the kit rule).
  assertRuntimeDatabaseRole(databaseUrl, { isProduction: base.isProduction });
  const supportedCurrencies = (reader.optional('PAYMENT_SUPPORTED_CURRENCIES', 'TND') ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (supportedCurrencies.length === 0 || supportedCurrencies.some((c) => !/^[A-Z]{3}$/.test(c))) {
    throw new ConfigError('PAYMENT_SUPPORTED_CURRENCIES must list three-letter ISO 4217 codes, comma-separated');
  }
  // Core V2 S4g (register PAY-15; S0 §3.7, [OD] D7): money-command idempotency is class M, retained for 90 days by the database itself and
  // not configurable. The retired setting is refused rather than ignored, so a deployment that still sets it learns it has no effect.
  if (reader.optional('IDEMPOTENCY_TTL_HOURS') !== undefined) {
    throw new ConfigError('IDEMPOTENCY_TTL_HOURS was retired by Core V2 S4g: money-command idempotency is class M (90 days, set by the database); remove the setting');
  }
  const serviceTokens = parseServiceTokens(reader.get('SERVICE_TOKENS'));
  // V2 A2.2 (OD-A2.2-1, the callee side): production refuses a registered digest of a token published in this repository.
  assertNoPublishedServiceTokens(serviceTokens, { isProduction: base.isProduction });
  const servicePolicy = parsePaymentServicePolicy(reader.get('PAYMENT_SERVICE_POLICY'), registeredCallers(serviceTokens));
  assertSimulationGrant(servicePolicy, simulation !== undefined);
  assertOrganizationPayerGrant(servicePolicy, base.isProduction);
  // Core V2 S6b (R6B-1): refunds exist only where Billing holds the relay (never production) and Payment can authenticate to Auth
  let refunds: PaymentConfig['refunds'];
  if (refundGranted(servicePolicy, base.isProduction)) {
    const token = reader.secret('AUTH_SERVICE_TOKEN', 32);
    if (isPublishedDevelopmentSecret(token)) throw new ConfigError('AUTH_SERVICE_TOKEN must not be a development value published in this repository');
    refunds = { authServiceToken: token };
  } else if (base.isProduction && reader.optional('AUTH_SERVICE_TOKEN') !== undefined) {
    throw new ConfigError('AUTH_SERVICE_TOKEN must not be configured when NODE_ENV=production (Core V2 S6b: refunds are simulation only)');
  }
  // Core V2 S6e-D (PAY-10): File Service for dispute evidence, only where refunds (and so disputes) exist; set together or not at all
  let disputeEvidence: PaymentConfig['disputeEvidence'];
  const fileUrl = reader.optional('FILE_SERVICE_URL');
  const fileToken = reader.optional('FILE_SERVICE_TOKEN');
  if ((fileUrl === undefined) !== (fileToken === undefined)) throw new ConfigError('FILE_SERVICE_URL and FILE_SERVICE_TOKEN are set together or not at all');
  if (fileUrl !== undefined && base.isProduction) throw new ConfigError('FILE_SERVICE_URL must not be configured when NODE_ENV=production (Core V2 S6e: disputes are simulation only)');
  if (fileUrl !== undefined && refunds) {
    const token = reader.secret('FILE_SERVICE_TOKEN', 32);
    if (isPublishedDevelopmentSecret(token)) throw new ConfigError('FILE_SERVICE_TOKEN must not be a development value published in this repository');
    disputeEvidence = { fileServiceUrl: reader.url('FILE_SERVICE_URL', ['http:', 'https:']), fileServiceToken: token };
  }
  const relianceEvaluator = reader.bool('PAYMENT_RELIANCE_EVALUATOR', false);
  if (relianceEvaluator && base.isProduction) {
    throw new ConfigError('PAYMENT_RELIANCE_EVALUATOR must not be enabled when NODE_ENV=production (Core V2 R3-F2 M4b P2a: the reliance evaluator is simulation only)');
  }
  return {
    ...base,
    databaseUrl,
    serviceTokens,
    servicePolicy,
    organizationReference: loadOrganizationReferenceConfig(reader, base.isProduction),
    authServiceUrl: reader.url('AUTH_SERVICE_URL', ['http:', 'https:']),
    authTimeoutMs: reader.int('AUTH_TIMEOUT_MS', { default: 3000, min: 100, max: 30_000 }),
    rabbitmqUrl,
    rabbitmqConfirmTimeoutMs: reader.int('RABBITMQ_CONFIRM_TIMEOUT_MS', { default: 5_000, min: 100, max: 60_000 }),
    rabbitmqHeartbeatS: reader.int('RABBITMQ_HEARTBEAT_S', { default: DEFAULT_RABBITMQ_HEARTBEAT_S, ...RABBITMQ_HEARTBEAT_BOUNDS }),
    supportedCurrencies: [...new Set(supportedCurrencies)],
    maxAttempts: reader.int('PAYMENT_MAX_ATTEMPTS', { default: 3, min: 1, max: 20 }),
    testProviderEnabled,
    ...(simulation ? { simulation } : {}),
    ...(refunds ? { refunds } : {}),
    ...(disputeEvidence ? { disputeEvidence } : {}),
    refundResponses: {
      itemAfterMinutes: reader.int('PAYMENT_REFUND_RESPONSE_ITEM_AFTER_MINUTES', { default: 15, min: 1, max: 1_440 }),
    },
    relianceEvaluator,
    returnUrlAllowlist: (reader.optional('PAYMENT_RETURN_URL_ALLOWLIST', '') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    rateLimits: {
      createPerMinute: reader.int('PAYMENT_RATE_LIMIT_CREATE_PER_MINUTE', { default: 300, min: 1, max: 100_000 }),
      attemptPerMinute: reader.int('PAYMENT_RATE_LIMIT_ATTEMPT_PER_MINUTE', { default: 30, min: 1, max: 100_000 }),
    },
    // A password that protects financial API documentation must not be trivial: at least 16 characters (the kit rule).
    docs: readDocsCredentials(reader),
  };
}

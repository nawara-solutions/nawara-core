import {
  ConfigError, DEFAULT_RABBITMQ_HEARTBEAT_S, EnvReader, RABBITMQ_HEARTBEAT_BOUNDS, assertRuntimeDatabaseRole, isPublishedDevelopmentSecret, loadBaseConfig,
  loadOrganizationReferenceConfig, parseServiceTokens, readDocsCredentials,
  registeredCallers, type BaseConfig, type CallerPolicyMap, type OrganizationReferenceConfig, type ServiceTokenEntry,
} from '@nawara/service-kit';
import { parseBillingServicePolicy, type BillingCallerPolicy } from '../admission/caller-admission.policy.js';

/** Core V2 S3f (D3): the reserved internal producer of direct-checkout invoices (never a service-token caller). */
export const CHECKOUT_PRODUCER = 'billing-checkout';

/** Core V2 S5b (E-3): the reserved internal producer of assisted-settlement invoices (never a service-token caller). */
export const ASSISTANCE_PRODUCER = 'billing-assistance';

/** Core V2 S3g (D-CAT-8): the reserved provenance of a product the verified Owner created (never a service-token caller). */
export const OWNER_CATALOG_PRODUCER = 'billing-owner';

/** Core V2 S6f (R6F-1, R6F-2): the reserved internal producer of recovery-settlement invoices and their product (never a service-token caller). */
export const RECOVERY_PRODUCER = 'billing-recovery';

/**
 * billing-service configuration, layered on the kit's shared `BaseConfig` (SDD section 16 lists the settings a Core
 * service needs). Stage 1 carries ONLY what the foundation itself uses; every later stage adds its own values with the feature
 * that needs them (for example the Payment URL and token arrive with the Payment integration, Stage 4).
 */
export interface BillingConfig extends BaseConfig {
  /** Runtime connection: the least-privilege `billing_app` role (ADR-0032), never the schema owner or a superuser. */
  databaseUrl: string;
  /** Accepted callers, `<caller>:<sha256 digest>` (ADR-0033). May be empty: every service call is then refused. */
  serviceTokens: ServiceTokenEntry[];
  /**
   * `BILLING_SERVICE_POLICY` (Stage 21.C.2, ADR-0052; ADR-0042 D3/A.3): what each registered caller may do, deny by default. Core V1
   * admits NO service caller, so the approved configuration is an empty policy with no registered token.
   */
  servicePolicy: CallerPolicyMap<BillingCallerPolicy>;
  /** Where an asserted Organization is resolved (ADR-0052 decision 3). Required in production once any caller is admitted. */
  organizationReference: OrganizationReferenceConfig;
  /** Live identity and membership: user bearers are sent to Auth ONLY (ADR-0033). */
  authServiceUrl: string;
  authTimeoutMs: number;
  /** Set means RabbitMQ; unset means the in-memory bus, which is refused in production (below). */
  rabbitmqUrl?: string;
  /** `RABBITMQ_CONFIRM_TIMEOUT_MS` (default 5000, 100-60000): bound on a publisher confirm; past it the publish fails and the outbox retries it. */
  rabbitmqConfirmTimeoutMs: number;
  /**
   * `RABBITMQ_HEARTBEAT_S` (Stage 15.3; default 10, 5-60): the AMQP heartbeat this service requests. A broker that goes silent is
   * detected within about 3 x this value whatever the broker proposes (including heartbeats turned off), ending every channel operation
   * still waiting on it.
   */
  rabbitmqHeartbeatS: number;
  /**
   * ISO 4217 codes this deployment accepts on an invoice or price (BI-11). NO code default: which currencies are supported is B-005, so
   * an operator must say. A code must also exist in the immutable `currency` table (BI-21), which is seeded by migration.
   */
  supportedCurrencies: string[];
  /** OpenAPI is mounted at /billing/docs behind basic auth, and only when a password is configured. */
  docs: { username: string; password?: string };
  /** Baseline abuse limits (SDD section 29): requests per minute per AUTHENTICATED caller. Technical values, no business meaning. */
  rateLimits: { invoiceCreatePerMinute: number; paymentRequestCreatePerMinute: number };
  /** Stage 4: the one outbound dependency Billing has. Billing's OWN service token for the pair billing -> payment (ADR-0033, SDD section 20) — never a user's JWT, never forwarded from anywhere else. */
  paymentServiceUrl: string;
  paymentServiceToken: string;
  paymentTimeoutMs: number;
  /**
   * Core V2 S6e-H (BIL-27; H-2, H-3): fraud holds' outbound credentials, DEVELOPMENT AND SIMULATION ONLY: Billing's own service token for
   * Auth's receipt consumption (AUTH-02, AUTH-03; fraud-hold receipts only) and File Service with Billing's token for the `fraud_evidence`
   * granted read. Set together or not at all; refused in production. Absent: hold placement and release answer 503, nothing changes.
   */
  fraudHolds?: { authServiceToken: string; fileServiceUrl: string; fileServiceToken: string };
  /**
   * Dispatcher polling (SDD section 21.5): technical tuning, no business meaning. `staleSendingMs` is also the
   * dispatcher's own retry threshold — a `sending` row older than this is re-claimed and re-sent (safe: the natural
   * key makes a repeated create idempotent), so a stuck dispatch never needs the reconciler at all.
   */
  dispatch: { intervalMs: number; batchSize: number; staleSendingMs: number };
  /** Reconciler polling and staleness threshold for `requested` rows with no terminal event yet (SDD section 21.5): technical tuning, no business meaning. */
  reconcile: { intervalMs: number; staleRequestedMs: number };
  /** Core V2 S5b (E-6): how often the cash-return sweep looks for requests past their deadline (never mounted in production). */
  assistanceSweep: { intervalMs: number };
  /**
   * Core V2 R3-F2 M4b P1 (`BILLING_RELIANCE_SHADOW`, default false; refused in production): the reliance shadow. It grants nothing and decides nothing;
   * Payment's own policy must grant the reliance operations separately, in development and simulation only.
   */
  relianceShadow: boolean;
  /** Core V2 G3: how often the stalled-work review sweep runs (never mounted in production). Its thresholds are code constants, never configuration. */
  stalledWorkSweep: { intervalMs: number };
  /**
   * Retry policy of the Payment event consumer's RabbitMQ bus (audit M-07): how many times a possibly-transient processing failure is retried
   * (0 = dead-letter on the first failure) and how long each retry waits in `billing.payment-events.retry`. Technical tuning, no business meaning.
   */
  paymentEventRetry: { maxRetries: number; delayMs: number };
}

export function loadBillingConfig(env: NodeJS.ProcessEnv = process.env): BillingConfig {
  const reader = new EnvReader(env);
  const base = loadBaseConfig('billing-service', env, reader);

  const databaseUrl = reader.url('DATABASE_URL', ['postgres:', 'postgresql:']);
  // ADR-0032: the runtime role is DML-only; production refuses a superuser, schema-owner or bootstrap-admin login (V2 A2.2: the kit rule).
  assertRuntimeDatabaseRole(databaseUrl, { isProduction: base.isProduction });

  const rabbitmqUrl = reader.optional('RABBITMQ_URL');
  if (rabbitmqUrl !== undefined) reader.url('RABBITMQ_URL', ['amqp:', 'amqps:']);
  if (base.isProduction && rabbitmqUrl === undefined) {
    // The in-memory bus loses every event on restart: a development convenience that must not survive into production.
    throw new ConfigError('RABBITMQ_URL is required in production (the in-memory event bus is for development and tests only)');
  }

  const supportedCurrencies = reader
    .required('BILLING_SUPPORTED_CURRENCIES')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (supportedCurrencies.length === 0 || supportedCurrencies.some((c) => !/^[A-Z]{3}$/.test(c))) {
    throw new ConfigError('BILLING_SUPPORTED_CURRENCIES must list three-letter ISO 4217 codes, comma-separated');
  }

  // Core V2 S3e (ADR-0044 B13): grace is fixed (Organization exactly 24 hours, Personal none) and no longer configurable. The retired V1
  // setting is refused rather than ignored, so a deployment that still sets it learns it has no effect instead of believing it does.
  if (reader.optional('SUBSCRIPTION_GRACE_DAYS') !== undefined) {
    throw new ConfigError('SUBSCRIPTION_GRACE_DAYS was retired by Core V2 S3e: Organization grace is fixed at 24 hours and Personal has none; remove the setting');
  }

  const serviceTokens = parseServiceTokens(reader.get('SERVICE_TOKENS'));
  // Core V2 S3f (D3): `billing-checkout` is Billing's own reserved producer for direct checkout; no service may hold a token in its name.
  if (serviceTokens.some((t) => t.caller === CHECKOUT_PRODUCER)) throw new ConfigError(`SERVICE_TOKENS: the caller name ${CHECKOUT_PRODUCER} is reserved by Billing`);
  // Core V2 S5b (E-3): `billing-assistance` is Billing's own reserved producer for assisted settlements; no service may hold a token in its name.
  if (serviceTokens.some((t) => t.caller === ASSISTANCE_PRODUCER)) throw new ConfigError(`SERVICE_TOKENS: the caller name ${ASSISTANCE_PRODUCER} is reserved by Billing`);
  // Core V2 S3g (D-CAT-8): so is `billing-owner`, the provenance of the Owner's products; a producer can never act as the Owner's catalog.
  if (serviceTokens.some((t) => t.caller === OWNER_CATALOG_PRODUCER)) throw new ConfigError(`SERVICE_TOKENS: the caller name ${OWNER_CATALOG_PRODUCER} is reserved by Billing`);
  // Core V2 S6f: so is `billing-recovery`, the producer of recovery-settlement invoices
  if (serviceTokens.some((t) => t.caller === RECOVERY_PRODUCER)) throw new ConfigError(`SERVICE_TOKENS: the caller name ${RECOVERY_PRODUCER} is reserved by Billing`);
  const servicePolicy = parseBillingServicePolicy(reader.get('BILLING_SERVICE_POLICY'), registeredCallers(serviceTokens));
  const config = {
    ...base,
    databaseUrl,
    supportedCurrencies: [...new Set(supportedCurrencies)],
    serviceTokens,
    servicePolicy,
    organizationReference: loadOrganizationReferenceConfig(reader, base.isProduction, servicePolicy.size > 0),
    authServiceUrl: reader.url('AUTH_SERVICE_URL', ['http:', 'https:']),
    authTimeoutMs: reader.int('AUTH_TIMEOUT_MS', { default: 3000, min: 100, max: 30_000 }),
    rabbitmqUrl,
    rabbitmqConfirmTimeoutMs: reader.int('RABBITMQ_CONFIRM_TIMEOUT_MS', { default: 5_000, min: 100, max: 60_000 }),
    rabbitmqHeartbeatS: reader.int('RABBITMQ_HEARTBEAT_S', { default: DEFAULT_RABBITMQ_HEARTBEAT_S, ...RABBITMQ_HEARTBEAT_BOUNDS }),
    // A password that protects financial API documentation must not be trivial: at least 16 characters (the kit rule).
    docs: readDocsCredentials(reader),
    rateLimits: {
      invoiceCreatePerMinute: reader.int('BILLING_RATE_LIMIT_INVOICE_CREATE_PER_MINUTE', { default: 300, min: 1, max: 100_000 }),
      paymentRequestCreatePerMinute: reader.int('BILLING_RATE_LIMIT_PAYMENT_REQUEST_CREATE_PER_MINUTE', { default: 30, min: 1, max: 100_000 }),
    },
    paymentServiceUrl: reader.url('PAYMENT_SERVICE_URL', ['http:', 'https:']),
    paymentServiceToken: paymentServiceToken(reader, base.isProduction),
    paymentTimeoutMs: reader.int('PAYMENT_TIMEOUT_MS', { default: 5000, min: 100, max: 60_000 }),
    dispatch: {
      intervalMs: reader.int('BILLING_DISPATCH_INTERVAL_MS', { default: 2000, min: 100, max: 300_000 }),
      batchSize: reader.int('BILLING_DISPATCH_BATCH_SIZE', { default: 50, min: 1, max: 1000 }),
      staleSendingMs: reader.int('BILLING_DISPATCH_STALE_SENDING_MS', { default: 60_000, min: 1000, max: 3_600_000 }),
    },
    assistanceSweep: {
      intervalMs: reader.int('BILLING_ASSISTANCE_SWEEP_INTERVAL_MS', { default: 60_000, min: 1000, max: 3_600_000 }),
    },
    relianceShadow: reader.bool('BILLING_RELIANCE_SHADOW', false),
    stalledWorkSweep: {
      intervalMs: reader.int('BILLING_STALLED_WORK_SWEEP_INTERVAL_MS', { default: 300_000, min: 1000, max: 3_600_000 }),
    },
    reconcile: {
      intervalMs: reader.int('BILLING_RECONCILE_INTERVAL_MS', { default: 30_000, min: 1000, max: 3_600_000 }),
      staleRequestedMs: reader.int('BILLING_RECONCILE_STALE_REQUESTED_MS', { default: 300_000, min: 1000, max: 86_400_000 }),
    },
    paymentEventRetry: {
      maxRetries: reader.int('BILLING_PAYMENT_EVENT_RETRY_MAX', { default: 3, min: 0, max: 10 }),
      delayMs: reader.int('BILLING_PAYMENT_EVENT_RETRY_DELAY_MS', { default: 5000, min: 100, max: 300_000 }),
    },
  };
  // Stage 15.8: the dispatcher renews its unsent claims every quarter of the stale window, so a claim's age when its send ends is at most
  // stale / 4 + one send (bounded by PAYMENT_TIMEOUT_MS). Twice the timeout keeps another instance from ever re-claiming a request that is
  // being sent; a smaller stale window would make a slow send look abandoned and duplicate it.
  // Core V2 S6e-H: fraud holds' credentials, together or not at all, never in production
  const fraud = ['AUTH_SERVICE_TOKEN', 'FILE_SERVICE_URL', 'FILE_SERVICE_TOKEN'].map((k) => reader.optional(k));
  if (fraud.some((v) => v !== undefined)) {
    if (base.isProduction) throw new ConfigError('AUTH_SERVICE_TOKEN, FILE_SERVICE_URL and FILE_SERVICE_TOKEN must not be configured when NODE_ENV=production (Core V2 S6e-H: fraud holds are simulation only)');
    if (fraud.some((v) => v === undefined)) throw new ConfigError('AUTH_SERVICE_TOKEN, FILE_SERVICE_URL and FILE_SERVICE_TOKEN are set together or not at all');
    const authServiceToken = reader.secret('AUTH_SERVICE_TOKEN', 32);
    const fileServiceToken = reader.secret('FILE_SERVICE_TOKEN', 32);
    for (const [k, v] of [['AUTH_SERVICE_TOKEN', authServiceToken], ['FILE_SERVICE_TOKEN', fileServiceToken]] as const) {
      if (isPublishedDevelopmentSecret(v)) throw new ConfigError(`${k} must not be a development value published in this repository`);
    }
    (config as BillingConfig).fraudHolds = { authServiceToken, fileServiceUrl: reader.url('FILE_SERVICE_URL', ['http:', 'https:']), fileServiceToken };
  }
  if (config.relianceShadow && base.isProduction) {
    throw new ConfigError('BILLING_RELIANCE_SHADOW must not be enabled when NODE_ENV=production (Core V2 R3-F2 M4b P1: the shadow is simulation only)');
  }
  if (config.dispatch.staleSendingMs < 2 * config.paymentTimeoutMs) {
    throw new ConfigError('BILLING_DISPATCH_STALE_SENDING_MS must be at least twice PAYMENT_TIMEOUT_MS');
  }
  return config;
}

/**
 * Billing's raw credential for Payment. V2 A2.2 (the caller side of OD-A2.2-1): production refuses a token published in this repository
 * (`.env.example`), which anyone could present; Payment refuses its digest on the callee side. Never echoed.
 */
function paymentServiceToken(reader: EnvReader, isProduction: boolean): string {
  const token = reader.secret('PAYMENT_SERVICE_TOKEN', 32);
  if (isProduction && isPublishedDevelopmentSecret(token)) {
    throw new ConfigError('PAYMENT_SERVICE_TOKEN is a published development token and is refused in production');
  }
  return token;
}

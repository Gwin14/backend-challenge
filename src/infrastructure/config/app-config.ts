import { hostname } from 'node:os';
import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');
const int = (min: number) => z.coerce.number().int().min(min);

const EnvSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: int(0).default(3000),
  INSTANCE_ID: z.string().min(1).default(hostname()),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.string().min(1).default('postgresql://wagering:wagering@localhost:5432/wagering'),
  DB_POOL_MAX: int(1).default(10),
  DB_LOCK_TIMEOUT_MS: int(1).default(5_000),
  DB_STATEMENT_TIMEOUT_MS: int(1).default(15_000),

  AWS_REGION: z.string().default('us-east-1'),
  AWS_ENDPOINT_URL: z.string().default('http://localhost:4566'),
  AWS_ACCESS_KEY_ID: z.string().default('test'),
  AWS_SECRET_ACCESS_KEY: z.string().default('test'),
  SQS_WAGER_QUEUE_NAME: z.string().default('wager-transactions.fifo'),
  SQS_WAGER_DLQ_NAME: z.string().default('wager-transactions-dlq.fifo'),
  SQS_EVENTS_QUEUE_NAME: z.string().default('wagering-events.fifo'),
  SQS_REQUEST_TIMEOUT_MS: int(100).default(10_000),

  SQS_CONSUMER_ENABLED: bool.default(true),
  SQS_CONSUMER_NAME: z.string().default('wager-transactions-consumer'),
  SQS_WAIT_TIME_SECONDS: int(0).default(20),
  SQS_BATCH_SIZE: int(1).default(10),
  SQS_VISIBILITY_TIMEOUT_SECONDS: int(1).default(30),
  SQS_MAX_ATTEMPTS: int(1).default(5),
  SQS_RETRY_BASE_SECONDS: int(1).default(2),
  SQS_RETRY_MAX_SECONDS: int(1).default(120),

  OUTBOX_PUBLISHER_ENABLED: bool.default(true),
  OUTBOX_POLL_INTERVAL_MS: int(10).default(500),
  OUTBOX_BATCH_SIZE: int(1).default(10),
  OUTBOX_RETRY_BASE_MS: int(1).default(1_000),
  OUTBOX_RETRY_MAX_MS: int(1).default(60_000),

  PENDING_REFERENCE_WORKER_ENABLED: bool.default(true),
  PENDING_REFERENCE_POLL_INTERVAL_MS: int(10).default(1_000),
  PENDING_REFERENCE_BATCH_SIZE: int(1).default(50),
  PENDING_REFERENCE_MAX_ATTEMPTS: int(1).default(10),
  PENDING_REFERENCE_BASE_DELAY_MS: int(1).default(1_000),
  PENDING_REFERENCE_MAX_DELAY_MS: int(1).default(300_000),

  SHUTDOWN_GRACE_MS: int(0).default(20_000),
  /** Test-only fault injection, e.g. `crash-after-commit-before-ack`. Never set in production. */
  FAULT_INJECTION: z.string().optional(),
});

export interface AppConfig {
  env: string;
  port: number;
  instanceId: string;
  logLevel: string;
  database: {
    url: string;
    poolMax: number;
    lockTimeoutMs: number;
    statementTimeoutMs: number;
  };
  aws: {
    region: string;
    endpoint: string;
    accessKeyId: string;
    secretAccessKey: string;
    requestTimeoutMs: number;
  };
  sqs: {
    wagerQueueName: string;
    wagerDlqName: string;
    eventsQueueName: string;
    consumerEnabled: boolean;
    consumerName: string;
    waitTimeSeconds: number;
    batchSize: number;
    visibilityTimeoutSeconds: number;
    maxAttempts: number;
    retryBaseSeconds: number;
    retryMaxSeconds: number;
  };
  outbox: {
    enabled: boolean;
    pollIntervalMs: number;
    batchSize: number;
    retryBaseMs: number;
    retryMaxMs: number;
  };
  pendingReferences: {
    enabled: boolean;
    pollIntervalMs: number;
    batchSize: number;
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
  };
  shutdownGraceMs: number;
  faultInjection: string | undefined;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`invalid configuration: ${issues}`);
  }
  const e = parsed.data;
  return {
    env: e.NODE_ENV,
    port: e.PORT,
    instanceId: e.INSTANCE_ID,
    logLevel: e.LOG_LEVEL,
    database: {
      url: e.DATABASE_URL,
      poolMax: e.DB_POOL_MAX,
      lockTimeoutMs: e.DB_LOCK_TIMEOUT_MS,
      statementTimeoutMs: e.DB_STATEMENT_TIMEOUT_MS,
    },
    aws: {
      region: e.AWS_REGION,
      endpoint: e.AWS_ENDPOINT_URL,
      accessKeyId: e.AWS_ACCESS_KEY_ID,
      secretAccessKey: e.AWS_SECRET_ACCESS_KEY,
      requestTimeoutMs: e.SQS_REQUEST_TIMEOUT_MS,
    },
    sqs: {
      wagerQueueName: e.SQS_WAGER_QUEUE_NAME,
      wagerDlqName: e.SQS_WAGER_DLQ_NAME,
      eventsQueueName: e.SQS_EVENTS_QUEUE_NAME,
      consumerEnabled: e.SQS_CONSUMER_ENABLED,
      consumerName: e.SQS_CONSUMER_NAME,
      waitTimeSeconds: e.SQS_WAIT_TIME_SECONDS,
      batchSize: Math.min(e.SQS_BATCH_SIZE, 10),
      visibilityTimeoutSeconds: e.SQS_VISIBILITY_TIMEOUT_SECONDS,
      maxAttempts: e.SQS_MAX_ATTEMPTS,
      retryBaseSeconds: e.SQS_RETRY_BASE_SECONDS,
      retryMaxSeconds: e.SQS_RETRY_MAX_SECONDS,
    },
    outbox: {
      enabled: e.OUTBOX_PUBLISHER_ENABLED,
      pollIntervalMs: e.OUTBOX_POLL_INTERVAL_MS,
      batchSize: Math.min(e.OUTBOX_BATCH_SIZE, 10),
      retryBaseMs: e.OUTBOX_RETRY_BASE_MS,
      retryMaxMs: e.OUTBOX_RETRY_MAX_MS,
    },
    pendingReferences: {
      enabled: e.PENDING_REFERENCE_WORKER_ENABLED,
      pollIntervalMs: e.PENDING_REFERENCE_POLL_INTERVAL_MS,
      batchSize: e.PENDING_REFERENCE_BATCH_SIZE,
      maxAttempts: e.PENDING_REFERENCE_MAX_ATTEMPTS,
      baseDelayMs: e.PENDING_REFERENCE_BASE_DELAY_MS,
      maxDelayMs: e.PENDING_REFERENCE_MAX_DELAY_MS,
    },
    shutdownGraceMs: e.SHUTDOWN_GRACE_MS,
    faultInjection: e.FAULT_INJECTION,
  };
}

export const APP_CONFIG = Symbol('AppConfig');

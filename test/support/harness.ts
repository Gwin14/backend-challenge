import {
  GetQueueAttributesCommand,
  PurgeQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  DeleteMessageCommand,
  type Message,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { INestApplication } from '@nestjs/common';
import { SQL, type Subprocess } from 'bun';
import { expect } from 'bun:test';
import { loadConfig, type AppConfig } from '../../src/infrastructure/config/app-config';
import { createSqsClient, provisionQueues, type QueueUrls } from '../../src/infrastructure/messaging/sqs';
import { createRootLogger } from '../../src/infrastructure/observability/logger';
import { createApp } from '../../src/main';

export const ROOT = new URL('../../', import.meta.url).pathname;

/** Environment shared by every test process (set up by preload.ts). */
export function baseTestEnv(): Record<string, string> {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
    DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgresql://wagering:wagering@localhost:5432/wagering_test',
    AWS_ENDPOINT_URL: process.env.TEST_AWS_ENDPOINT_URL ?? 'http://localhost:4566',
    AWS_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
    DB_POOL_MAX: '10',
    SQS_WAGER_QUEUE_NAME: 'test-wager-transactions.fifo',
    SQS_WAGER_DLQ_NAME: 'test-wager-transactions-dlq.fifo',
    SQS_EVENTS_QUEUE_NAME: 'test-wagering-events.fifo',
    SQS_WAIT_TIME_SECONDS: '1',
    SQS_VISIBILITY_TIMEOUT_SECONDS: '5',
    SQS_RETRY_BASE_SECONDS: '1',
    SQS_RETRY_MAX_SECONDS: '2',
    SQS_MAX_ATTEMPTS: '3',
    OUTBOX_POLL_INTERVAL_MS: '50',
    OUTBOX_RETRY_BASE_MS: '100',
    OUTBOX_RETRY_MAX_MS: '500',
    PENDING_REFERENCE_POLL_INTERVAL_MS: '100',
    PENDING_REFERENCE_BASE_DELAY_MS: '200',
    PENDING_REFERENCE_MAX_DELAY_MS: '1000',
    PENDING_REFERENCE_MAX_ATTEMPTS: '5',
    SHUTDOWN_GRACE_MS: '5000',
    // background loops are opt-in per test
    SQS_CONSUMER_ENABLED: 'false',
    OUTBOX_PUBLISHER_ENABLED: 'false',
    PENDING_REFERENCE_WORKER_ENABLED: 'false',
  };
}

/** Unique queue names so that test files never consume each other's messages. */
export function queueEnv(prefix: string): Record<string, string> {
  const tag = `${prefix}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  return {
    SQS_WAGER_QUEUE_NAME: `${tag}-wager.fifo`,
    SQS_WAGER_DLQ_NAME: `${tag}-wager-dlq.fifo`,
    SQS_EVENTS_QUEUE_NAME: `${tag}-events.fifo`,
  };
}

export function testConfig(env: Record<string, string> = {}): AppConfig {
  return loadConfig({ ...process.env, ...baseTestEnv(), PORT: '0', ...env });
}

export async function provisionTestQueues(config: AppConfig): Promise<QueueUrls> {
  const client = createSqsClient(config.aws);
  try {
    return await provisionQueues(client, config.sqs);
  } finally {
    client.destroy();
  }
}

export interface RunningApp {
  app: INestApplication;
  url: string;
  config: AppConfig;
  close(): Promise<void>;
}

/** Full Nest application in this process, listening on a random port. */
export async function startApp(env: Record<string, string> = {}): Promise<RunningApp> {
  const config = testConfig(env);
  const logger = createRootLogger({ level: config.logLevel, instanceId: config.instanceId });
  const app = await createApp(config, logger);
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  let closed = false;
  return {
    app,
    config,
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      if (!closed) {
        closed = true;
        await app.close();
      }
    },
  };
}

export async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, fetch: () => new Response('') });
  const port = server.port as number;
  await server.stop(true);
  return port;
}

export interface Instance {
  url: string;
  process: Subprocess;
  exited: Promise<number>;
  kill(signal?: NodeJS.Signals): void;
}

/** A real, separate OS process running `src/main.ts` — used for multi-instance and crash tests. */
export async function spawnInstance(env: Record<string, string>, name: string): Promise<Instance> {
  const port = await freePort();
  const child = Bun.spawn(['bun', 'src/main.ts'], {
    cwd: ROOT,
    env: { ...process.env, ...baseTestEnv(), INSTANCE_ID: name, PORT: String(port), ...env },
    stdout: process.env.TEST_INSTANCE_LOGS ? 'inherit' : 'ignore',
    stderr: 'inherit',
  });
  const url = `http://127.0.0.1:${port}`;
  const instance: Instance = {
    url,
    process: child,
    exited: child.exited,
    kill: (signal = 'SIGKILL') => child.kill(signal),
  };
  await waitFor(
    async () => {
      if (child.exitCode !== null) {
        throw new Error(`${name} exited with ${child.exitCode} before becoming ready`);
      }
      const response = await fetch(`${url}/health/ready`).catch(() => undefined);
      return response?.ok === true;
    },
    { timeoutMs: 30_000, intervalMs: 100, what: `${name} ready` },
  );
  return instance;
}

export async function waitFor(
  condition: () => Promise<boolean> | boolean,
  options: { timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  for (;;) {
    if (await condition()) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${options.what ?? 'condition'}`);
    }
    await Bun.sleep(options.intervalMs ?? 50);
  }
}

// ---------------------------------------------------------------------------------------------
// HTTP helpers

export interface ApiResponse<T = Record<string, unknown>> {
  status: number;
  body: T;
  headers: Headers;
}

export async function call<T = Record<string, unknown>>(
  url: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<ApiResponse<T>> {
  const response = await fetch(url, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    ...(init.body !== undefined ? { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as T, headers: response.headers };
}

export interface WalletRef {
  id: string;
  playerId: string;
}

export async function createWallet(baseUrl: string, amount = '100.00', currency = 'BRL'): Promise<WalletRef> {
  const playerId = crypto.randomUUID();
  const response = await call<{ id: string }>(`${baseUrl}/wallets`, {
    method: 'POST',
    body: { playerId, initialBalance: { amount, currency } },
  });
  expect(response.status).toBe(201);
  return { id: response.body.id, playerId };
}

export function wagerBody(
  wallet: WalletRef,
  kind: string,
  amount: string,
  extra: Record<string, unknown> = {},
): WagerBody {
  return {
    providerId: 'provider-a',
    externalTransactionId: `tx-${crypto.randomUUID()}`,
    playerId: wallet.playerId,
    walletId: wallet.id,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind,
    money: { amount, currency: 'BRL' },
    ...extra,
  } as WagerBody;
}

export type WagerBody = Record<string, unknown> & {
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  kind: string;
  money: { amount: string; currency: string };
};

export async function submit(
  baseUrl: string,
  body: { providerId: string; externalTransactionId: string } & Record<string, unknown>,
  idempotencyKey = `${body.providerId}:${body.externalTransactionId}`,
): Promise<ApiResponse<{ transactionId: string; status: string; balance: { amount: string } | null; failureCode: string | null; idempotentReplay: boolean }>> {
  // Like a real provider: on a network failure (no answer at all) resend with the SAME key.
  // Under heavy fan-out the OS accept backlog (macOS somaxconn=128) resets some connections.
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call(`${baseUrl}/wagering/transactions`, {
        method: 'POST',
        body,
        headers: { 'Idempotency-Key': idempotencyKey },
      });
    } catch (error) {
      if (attempt >= 8 || !(error instanceof TypeError)) throw error;
      await Bun.sleep(20 * attempt);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Database assertions (independent client — never the application's pool)

let sqlClient: SQL | undefined;
export function db(): SQL {
  sqlClient ??= new SQL(baseTestEnv().DATABASE_URL as string, { max: 5 });
  return sqlClient;
}

export async function walletRow(walletId: string): Promise<{ balance: string; version: number }> {
  const [row] = await db()`select balance_amount::text as balance, version from wallets where id = ${walletId}`;
  return { balance: row.balance as string, version: Number(row.version) };
}

export async function ledgerEntries(walletId: string): Promise<Array<{ direction: string; amount: string; transaction_id: string; wallet_version: number }>> {
  return db()`select direction, amount::text as amount, transaction_id, wallet_version
                from wallet_ledger_entries where wallet_id = ${walletId} order by wallet_version`;
}

/**
 * The invariant every test ends with: wallet.balance == balance rebuilt from the ledger,
 * wallet.version == last ledger version, and the ledger is a gap-free chain.
 */
export async function assertWalletMatchesLedger(walletIds: string[]): Promise<void> {
  if (walletIds.length === 0) return;
  const rows = await db()`
    select w.id,
           w.balance_amount::text as stored,
           w.version,
           coalesce(sum(case when e.direction = 'CREDIT' then e.amount else -e.amount end), 0)::numeric(20,2)::text as rebuilt,
           coalesce(max(e.wallet_version), 0) as last_version,
           count(e.id) as entries,
           coalesce(min(e.wallet_version), 0) as first_version
      from wallets w
      left join wallet_ledger_entries e on e.wallet_id = w.id
     where w.id in ${db()(walletIds)}
     group by w.id`;
  expect(rows.length).toBe(walletIds.length);
  for (const row of rows) {
    expect({ id: row.id, balance: row.rebuilt }).toEqual({ id: row.id, balance: row.stored });
    const entries = Number(row.entries);
    if (entries > 0) {
      expect(Number(row.last_version)).toBe(Number(row.version));
      const first = Number(row.first_version);
      // gap-free chain starting at 1 (opening) or 2 (zero-balance opening)
      expect(Number(row.last_version) - first + 1).toBe(entries);
    } else {
      expect(Number(row.version)).toBe(1);
    }
  }
}

/** Same invariant over the whole database, plus "no transaction left in PENDING". */
export async function assertGlobalConsistency(): Promise<void> {
  const divergent = await db()`
    select w.id from wallets w
      left join wallet_ledger_entries e on e.wallet_id = w.id
     group by w.id, w.balance_amount
    having w.balance_amount <> coalesce(sum(case when e.direction = 'CREDIT' then e.amount else -e.amount end), 0)`;
  expect(divergent).toHaveLength(0);
  const stuck = await db()`select count(*)::int as n from wager_transactions where status = 'PENDING'`;
  expect(Number(stuck[0].n)).toBe(0);
}

// ---------------------------------------------------------------------------------------------
// SQS helpers

export function sqsClient(config: AppConfig): SQSClient {
  return createSqsClient(config.aws);
}

export function wagerMessage(
  data: Record<string, unknown> & { providerId: string; externalTransactionId: string },
  messageId = `msg-${crypto.randomUUID()}`,
): { messageId: string; body: string } {
  const envelope = {
    messageId,
    type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    data: { idempotencyKey: `${data.providerId}:${data.externalTransactionId}`, ...data },
  };
  return { messageId, body: JSON.stringify(envelope) };
}

export async function sendRaw(
  client: SQSClient,
  queueUrl: string,
  body: string,
  groupId: string,
  deduplicationId: string = crypto.randomUUID(),
): Promise<void> {
  await client.send(
    new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body, MessageGroupId: groupId, MessageDeduplicationId: deduplicationId }),
  );
}

/** Receives (and deletes) everything currently visible on a queue. */
export async function drain(client: SQSClient, queueUrl: string, options: { idleRounds?: number } = {}): Promise<Message[]> {
  const all: Message[] = [];
  let idle = 0;
  while (idle < (options.idleRounds ?? 2)) {
    const result = await client.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
        MessageAttributeNames: ['All'],
        MessageSystemAttributeNames: ['All'],
      }),
    );
    const messages = result.Messages ?? [];
    if (messages.length === 0) {
      idle += 1;
      continue;
    }
    idle = 0;
    all.push(...messages);
    await Promise.all(
      messages.map((message) =>
        client.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle })),
      ),
    );
  }
  return all;
}

export async function queueDepth(client: SQSClient, queueUrl: string): Promise<{ visible: number; inFlight: number }> {
  const attributes = (
    await client.send(
      new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
      }),
    )
  ).Attributes;
  return {
    visible: Number(attributes?.ApproximateNumberOfMessages ?? 0),
    inFlight: Number(attributes?.ApproximateNumberOfMessagesNotVisible ?? 0),
  };
}

export async function purge(client: SQSClient, queueUrl: string): Promise<void> {
  await client.send(new PurgeQueueCommand({ QueueUrl: queueUrl })).catch(() => undefined);
}

export async function metricValue(baseUrl: string, name: string, labels: Record<string, string> = {}): Promise<number> {
  const text = await (await fetch(`${baseUrl}/metrics`)).text();
  let total = 0;
  for (const line of text.split('\n')) {
    if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) continue;
    if (Object.entries(labels).every(([key, value]) => line.includes(`${key}="${value}"`))) {
      total += Number(line.split(' ').at(-1));
    }
  }
  return total;
}

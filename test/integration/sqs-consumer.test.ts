import type { SQSClient } from '@aws-sdk/client-sqs';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { TransientInfrastructureError } from '../../src/application/errors';
import { APP_LOGGER, METRICS, type Metrics } from '../../src/application/ports/system';
import {
  SubmitWagerTransactionUseCase,
  type SubmitOptions,
  type SubmitWagerTransactionCommand,
} from '../../src/application/use-cases/submit-wager-transaction';
import type { QueueUrls } from '../../src/infrastructure/messaging/sqs';
import { WagerQueueConsumer } from '../../src/interfaces/sqs/wager-queue-consumer';
import {
  assertWalletMatchesLedger,
  createWallet,
  db,
  drain,
  metricValue,
  provisionTestQueues,
  queueDepth,
  queueEnv,
  sendRaw,
  sqsClient,
  startApp,
  waitFor,
  wagerBody,
  wagerMessage,
  walletRow,
  type RunningApp,
} from '../support/harness';

let api: RunningApp;
let queues: QueueUrls;
let client: SQSClient;
const wallets: string[] = [];
const consumers: WagerQueueConsumer[] = [];

type Behaviour = (
  real: SubmitWagerTransactionUseCase,
  command: SubmitWagerTransactionCommand,
  options: SubmitOptions,
) => ReturnType<SubmitWagerTransactionUseCase['execute']>;

/** A consumer wired to the real use case, optionally wrapped to inject failures. */
function startConsumer(behaviour?: Behaviour): WagerQueueConsumer {
  const real = api.app.get(SubmitWagerTransactionUseCase);
  const submit = behaviour
    ? ({ execute: (command, options) => behaviour(real, command, options) } as Pick<SubmitWagerTransactionUseCase, 'execute'>)
    : real;
  const consumer = new WagerQueueConsumer(
    client,
    api.config.sqs,
    async () => ({ wager: queues.wager, deadLetter: queues.wagerDlq }),
    submit as SubmitWagerTransactionUseCase,
    api.app.get(METRICS as never) as Metrics,
    api.app.get(APP_LOGGER as never),
    undefined,
  );
  consumer.start();
  consumers.push(consumer);
  return consumer;
}

async function stopConsumers(): Promise<void> {
  await Promise.all(consumers.splice(0).map((consumer) => consumer.stop(5_000)));
}

async function wallet(amount = '100.00') {
  const created = await createWallet(api.url, amount);
  wallets.push(created.id);
  return created;
}

async function transactionStatus(externalTransactionId: string): Promise<string | undefined> {
  const [row] = await db()`select status from wager_transactions where external_transaction_id = ${externalTransactionId}`;
  return row?.status;
}

beforeAll(async () => {
  const env = queueEnv('sqs-consumer');
  api = await startApp(env);
  queues = await provisionTestQueues(api.config);
  client = sqsClient(api.config);
});

afterEach(async () => {
  await stopConsumers();
});

afterAll(async () => {
  await assertWalletMatchesLedger(wallets);
  client.destroy();
  await api.close();
});

describe('inbox and redelivery', () => {
  test('same messageId delivered twice is applied once', async () => {
    startConsumer();
    const w = await wallet();
    const body = wagerBody(w, 'BET', '10.00');
    const message = wagerMessage(body);
    const before = await metricValue(api.url, 'wagering_duplicates_detected_total', { source: 'inbox' });
    // Two SQS deliveries (different broker dedup ids) of the same logical message.
    await sendRaw(client, queues.wager, message.body, w.id);
    await sendRaw(client, queues.wager, message.body, w.id);
    await waitFor(async () => (await metricValue(api.url, 'wagering_duplicates_detected_total', { source: 'inbox' })) > before);
    expect(await walletRow(w.id)).toEqual({ balance: '90.00', version: 2 });
    const [inbox] = await db()`select processed_at from inbox_messages where message_id = ${message.messageId}`;
    expect(inbox.processed_at).not.toBeNull();
    await stopConsumers();
  });

  test('committed but not acknowledged → redelivered → no second effect', async () => {
    let calls = 0;
    // First attempt commits and then "crashes" before the ack (throws after the commit).
    startConsumer(async (real, command, options) => {
      calls += 1;
      const result = await real.execute(command, options);
      if (calls === 1) throw new Error('process died before ack');
      return result;
    });
    const w = await wallet();
    const body = wagerBody(w, 'BET', '30.00');
    await sendRaw(client, queues.wager, wagerMessage(body).body, w.id);
    await waitFor(async () => calls >= 2, { timeoutMs: 20_000, what: 'redelivery' });
    await waitFor(async () => (await queueDepth(client, queues.wager)).inFlight === 0 && (await queueDepth(client, queues.wager)).visible === 0, { timeoutMs: 10_000 });
    expect(await walletRow(w.id)).toEqual({ balance: '70.00', version: 2 });
    const entries = await db()`select count(*)::int as n from wallet_ledger_entries where wallet_id = ${w.id} and direction = 'DEBIT'`;
    expect(Number(entries[0].n)).toBe(1);
    await stopConsumers();
  });
});

describe('error classification', () => {
  test('business rejection is terminal: persisted REJECTED and acked (not dead-lettered)', async () => {
    startConsumer();
    const w = await wallet('5.00');
    const body = wagerBody(w, 'BET', '50.00');
    await sendRaw(client, queues.wager, wagerMessage(body).body, w.id);
    await waitFor(async () => (await transactionStatus(body.externalTransactionId)) === 'REJECTED');
    await waitFor(async () => (await queueDepth(client, queues.wager)).inFlight === 0);
    await stopConsumers();
  });

  test('transient failures are retried with backoff and then succeed', async () => {
    let failures = 0;
    startConsumer(async (real, command, options) => {
      if (failures < 2) {
        failures += 1;
        throw new TransientInfrastructureError('database_unavailable');
      }
      return real.execute(command, options);
    });
    const w = await wallet();
    const body = wagerBody(w, 'BET', '1.00');
    const startedAt = Date.now();
    await sendRaw(client, queues.wager, wagerMessage(body).body, w.id);
    await waitFor(async () => (await transactionStatus(body.externalTransactionId)) === 'PROCESSED', { timeoutMs: 20_000 });
    // backoff: 1s after the first failure, 2s after the second
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_500);
    expect(failures).toBe(2);
    await stopConsumers();
  });

  test('retries exhausted → DLQ with reason, no financial effect', async () => {
    startConsumer(async () => {
      throw new TransientInfrastructureError('database_unavailable');
    });
    const w = await wallet();
    const body = wagerBody(w, 'BET', '1.00');
    const message = wagerMessage(body);
    await sendRaw(client, queues.wager, message.body, w.id);
    let dead: Awaited<ReturnType<typeof drain>> = [];
    await waitFor(
      async () => {
        dead.push(...(await drain(client, queues.wagerDlq, { idleRounds: 1 })));
        return dead.some((m) => m.Body === message.body);
      },
      { timeoutMs: 30_000, what: 'message in DLQ' },
    );
    const parked = dead.find((m) => m.Body === message.body);
    expect(parked?.MessageAttributes?.failureReason?.StringValue).toBe('max_attempts_exceeded');
    expect(await walletRow(w.id)).toEqual({ balance: '100.00', version: 1 });
    dead = [];
    await stopConsumers();
  });

  test('permanent errors go straight to the DLQ', async () => {
    startConsumer();
    const w = await wallet();
    const conflicting = wagerBody(w, 'BET', '1.00');
    const original = wagerMessage(conflicting);
    const cases = [
      { body: '{"not": "json"', reason: 'malformed_json' },
      { body: JSON.stringify({ messageId: 'x', type: 'Other', data: {} }), reason: 'invalid_schema' },
      { body: wagerMessage(wagerBody({ id: crypto.randomUUID(), playerId: 'p' }, 'BET', '1.00')).body, reason: 'wallet_not_found' },
      { body: wagerMessage({ ...conflicting, money: { amount: '2.00', currency: 'BRL' } }).body, reason: 'idempotency_key_conflict' },
    ];
    await sendRaw(client, queues.wager, original.body, w.id);
    await waitFor(async () => (await transactionStatus(conflicting.externalTransactionId)) === 'PROCESSED');
    for (const item of cases) {
      await sendRaw(client, queues.wager, item.body, `g-${crypto.randomUUID()}`);
    }
    const dead: Awaited<ReturnType<typeof drain>> = [];
    await waitFor(
      async () => {
        dead.push(...(await drain(client, queues.wagerDlq, { idleRounds: 1 })));
        return cases.every((item) => dead.some((m) => m.Body === item.body));
      },
      { timeoutMs: 20_000, what: 'all permanent failures dead-lettered' },
    );
    for (const item of cases) {
      expect(dead.find((m) => m.Body === item.body)?.MessageAttributes?.failureReason?.StringValue).toBe(item.reason);
    }
    expect(await walletRow(w.id)).toEqual({ balance: '99.00', version: 2 });
    await stopConsumers();
  });
});

describe('graceful shutdown', () => {
  test('stop() lets the in-flight message finish and acks it', async () => {
    let started = false;
    const consumer = startConsumer(async (real, command, options) => {
      started = true;
      await Bun.sleep(1_000);
      return real.execute(command, options);
    });
    const w = await wallet();
    const body = wagerBody(w, 'BET', '5.00');
    await sendRaw(client, queues.wager, wagerMessage(body).body, w.id);
    await waitFor(() => started, { timeoutMs: 10_000 });
    await consumer.stop(5_000);
    expect(await transactionStatus(body.externalTransactionId)).toBe('PROCESSED');
    const depth = await queueDepth(client, queues.wager);
    expect(depth).toEqual({ visible: 0, inFlight: 0 });
  });
});

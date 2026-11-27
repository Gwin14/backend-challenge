import type { SQSClient } from '@aws-sdk/client-sqs';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { QueueUrls } from '../../src/infrastructure/messaging/sqs';
import {
  assertGlobalConsistency,
  assertWalletMatchesLedger,
  call,
  createWallet,
  db,
  drain,
  metricValue,
  provisionTestQueues,
  queueDepth,
  queueEnv,
  sendRaw,
  spawnInstance,
  sqsClient,
  submit,
  testConfig,
  waitFor,
  wagerBody,
  wagerMessage,
  walletRow,
  type Instance,
  type WalletRef,
} from '../support/harness';

/**
 * Three separate OS processes (`bun src/main.ts`), each with its own connection pool, HTTP server,
 * SQS consumer, outbox publisher and pending-reference worker, sharing one PostgreSQL and one SQS.
 */
let env: Record<string, string>;
let queues: QueueUrls;
let client: SQSClient;
let instances: Instance[] = [];
const wallets: string[] = [];

const workersOn = {
  SQS_CONSUMER_ENABLED: 'true',
  OUTBOX_PUBLISHER_ENABLED: 'true',
  PENDING_REFERENCE_WORKER_ENABLED: 'true',
};

async function startInstances(count: number, extra: Record<string, string> = {}): Promise<Instance[]> {
  const started = await Promise.all(
    Array.from({ length: count }, (_, i) => spawnInstance({ ...env, ...workersOn, ...extra }, `instance-${i + 1}-${Date.now()}`)),
  );
  instances.push(...started);
  return started;
}

async function stopAll(): Promise<void> {
  for (const instance of instances) instance.kill('SIGTERM');
  await Promise.all(instances.map((instance) => instance.exited));
  instances = [];
}

const pick = <T>(items: T[], index: number): T => items[index % items.length] as T;

async function wallet(url: string, amount: string): Promise<WalletRef> {
  const created = await createWallet(url, amount);
  wallets.push(created.id);
  return created;
}

async function outboxDrainedFor(walletIds: string[]): Promise<boolean> {
  const [row] = await db()`select count(*)::int as n from outbox_messages
                            where published_at is null and payload->'data'->>'walletId' in ${db()(walletIds)}`;
  return Number(row.n) === 0;
}

beforeAll(async () => {
  env = queueEnv('multi');
  queues = await provisionTestQueues(testConfig(env));
  client = sqsClient(testConfig(env));
});

afterAll(async () => {
  await stopAll();
  await assertWalletMatchesLedger(wallets);
  await assertGlobalConsistency();
  client.destroy();
});

describe('three instances at the same time', () => {
  test('hot wallet, duplicates and queue traffic spread over 3 processes stay consistent', async () => {
    const nodes = await startInstances(3);
    const urls = nodes.map((node) => node.url);

    // 1) section 8 across instances, 15 rounds
    for (let round = 0; round < 15; round += 1) {
      const w = await wallet(pick(urls, round), '100.00');
      const results = await Promise.all([0, 1].map((i) => submit(pick(urls, round + i), wagerBody(w, 'BET', '80.00'))));
      expect(results.map((r) => r.body.status).sort()).toEqual(['PROCESSED', 'REJECTED']);
      expect(await walletRow(w.id)).toEqual({ balance: '20.00', version: 2 });
    }

    // 2) the same bet 60 times, round-robin over the three processes
    const dup = await wallet(urls[0] as string, '1000.00');
    const body = wagerBody(dup, 'BET', '10.00');
    const responses = await Promise.all(Array.from({ length: 60 }, (_, i) => submit(pick(urls, i), body)));
    expect(new Set(responses.map((r) => r.body.transactionId)).size).toBe(1);
    expect(responses.filter((r) => !r.body.idempotentReplay)).toHaveLength(1);
    expect(await walletRow(dup.id)).toEqual({ balance: '990.00', version: 2 });

    // 3) hot wallet hammered from all instances via HTTP *and* SQS at once
    const hot = await wallet(urls[1] as string, '300.00');
    const httpOps = Array.from({ length: 90 }, (_, i) => wagerBody(hot, 'BET', `${(i % 9) + 1}.00`));
    const sqsOps = Array.from({ length: 30 }, () => wagerBody(hot, 'WIN', '2.50'));
    const sqsMessages = sqsOps.map((op) => wagerMessage(op));
    // every SQS message is also sent twice (duplicate delivery)
    await Promise.all(
      sqsMessages.flatMap((m) => [sendRaw(client, queues.wager, m.body, hot.id), sendRaw(client, queues.wager, m.body, hot.id)]),
    );
    const httpResults = await Promise.all(httpOps.map((op, i) => submit(pick(urls, i), op)));
    await waitFor(
      async () => {
        const [row] = await db()`select count(*)::int as n from wager_transactions
                                  where wallet_id = ${hot.id} and kind = 'WIN' and status = 'PROCESSED'`;
        return Number(row.n) === 30;
      },
      { timeoutMs: 60_000, what: 'all queued WINs processed' },
    );
    let expectedCents = 30_000n + 30n * 250n;
    httpResults.forEach((result, i) => {
      if (result.body.status === 'PROCESSED') {
        expectedCents -= BigInt((httpOps[i]?.money.amount ?? '0').replace('.', ''));
      }
    });
    const hotRow = await walletRow(hot.id);
    expect(BigInt(hotRow.balance.replace('.', ''))).toBe(expectedCents);

    // 4) every instance published part of the outbox; nothing left behind
    await waitFor(() => outboxDrainedFor(wallets), { timeoutMs: 30_000, what: 'outbox drained by 3 publishers' });
    const published = await Promise.all(urls.map((url) => metricValue(url, 'wagering_outbox_published_total')));
    expect(published.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    // 30 messages × 2 deliveries: all acknowledged, 30 of them recognised as inbox duplicates
    await waitFor(async () => {
      const d = await queueDepth(client, queues.wager);
      return d.visible + d.inFlight === 0;
    }, { timeoutMs: 30_000, what: 'wager queue empty' });
    const sum = async (name: string, labels: Record<string, string>) =>
      (await Promise.all(urls.map((url) => metricValue(url, name, labels)))).reduce((a, b) => a + b, 0);
    expect(await sum('wagering_sqs_messages_total', { result: 'acked' })).toBe(60);
    expect(await sum('wagering_duplicates_detected_total', { source: 'inbox' })).toBe(30);

    await assertWalletMatchesLedger(wallets);
    await stopAll();
  });

  test('ROLLBACK / REFUND delivered before their reference, across instances', async () => {
    const nodes = await startInstances(3);
    const urls = nodes.map((node) => node.url);
    const cases = await Promise.all(Array.from({ length: 10 }, (_, i) => wallet(pick(urls, i), '100.00')));
    for (const [i, w] of cases.entries()) {
      const bet = wagerBody(w, 'BET', '40.00');
      const reversalKind = i % 2 === 0 ? 'ROLLBACK' : 'REFUND';
      const reversal = wagerBody(w, reversalKind, '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
      // reversal goes through the queue first, the bet arrives later over HTTP on another instance
      await sendRaw(client, queues.wager, wagerMessage(reversal).body, w.id);
      await waitFor(async () => {
        const [row] = await db()`select status from wager_transactions where external_transaction_id = ${reversal.externalTransactionId}`;
        return row?.status === 'PENDING_REFERENCE';
      }, { what: 'reversal pending' });
      expect((await submit(pick(urls, i + 1), bet)).status).toBe(201);
    }
    await waitFor(async () => {
      const [row] = await db()`select count(*)::int as n from wager_transactions
                                where wallet_id in ${db()(cases.map((w) => w.id))} and status = 'PROCESSED' and kind in ('ROLLBACK', 'REFUND')`;
      return Number(row.n) === 10;
    }, { timeoutMs: 30_000, what: 'all reversals resolved' });
    for (const w of cases) {
      expect(await walletRow(w.id)).toEqual({ balance: '100.00', version: 3 });
    }
    await stopAll();
  });
});

describe('crashes', () => {
  test('worker killed after the commit and before the ack: redelivery is absorbed by the inbox', async () => {
    const [crashing] = await startInstances(1, {
      FAULT_INJECTION: 'crash-after-commit-before-ack',
      SQS_VISIBILITY_TIMEOUT_SECONDS: '3',
    });
    const w = await wallet((crashing as Instance).url, '100.00');
    const body = wagerBody(w, 'BET', '35.00');
    const message = wagerMessage(body);
    await sendRaw(client, queues.wager, message.body, w.id);

    const exitCode = await (crashing as Instance).exited;
    expect(exitCode).not.toBe(0); // SIGKILL
    instances = instances.filter((instance) => instance !== crashing);

    // committed: transaction, debit and inbox row exist — but the message was never acknowledged
    const [tx] = await db()`select status from wager_transactions where external_transaction_id = ${body.externalTransactionId}`;
    expect(tx.status).toBe('PROCESSED');
    const [inbox] = await db()`select count(*)::int as n from inbox_messages where message_id = ${message.messageId}`;
    expect(Number(inbox.n)).toBe(1);
    const depth = await queueDepth(client, queues.wager);
    expect(depth.visible + depth.inFlight).toBe(1);

    // a healthy instance gets the redelivery, recognises it, acks it — no second debit
    const [healthy] = await startInstances(1);
    await waitFor(async () => {
      const d = await queueDepth(client, queues.wager);
      return d.visible + d.inFlight === 0;
    }, { timeoutMs: 30_000, what: 'redelivered message acknowledged' });
    expect(await metricValue((healthy as Instance).url, 'wagering_duplicates_detected_total', { source: 'inbox' })).toBe(1);
    expect(await walletRow(w.id)).toEqual({ balance: '65.00', version: 2 });
    await stopAll();
  });

  test('all instances killed mid-load, restarted: final state is consistent and complete', async () => {
    const nodes = await startInstances(3);
    const urls = nodes.map((node) => node.url);
    const group = await Promise.all(Array.from({ length: 8 }, (_, i) => wallet(pick(urls, i), '500.00')));
    const httpOps = group.flatMap((w) => Array.from({ length: 15 }, () => wagerBody(w, 'BET', '3.00')));
    const sqsOps = group.flatMap((w) => Array.from({ length: 10 }, () => wagerBody(w, 'WIN', '1.00')));
    await Promise.all(sqsOps.map((op) => sendRaw(client, queues.wager, wagerMessage(op).body, op.walletId)));

    // fire HTTP load and kill -9 every process while it is running
    const inflight = httpOps.map((op, i) => submit(pick(urls, i), op).then(
      (response) => ({ op, response }),
      () => ({ op, response: undefined }),
    ));
    await Bun.sleep(150);
    for (const node of nodes) node.kill('SIGKILL');
    await Promise.all(nodes.map((node) => node.exited));
    instances = [];
    const firstRound = await Promise.all(inflight);

    // restart (new processes) and let the providers retry what never got an answer — same keys
    const restarted = await startInstances(2);
    const restartedUrls = restarted.map((node) => node.url);
    const unanswered = firstRound.filter((item) => !item.response || item.response.status >= 500);
    await Promise.all(unanswered.map((item, i) => submit(pick(restartedUrls, i), item.op)));

    await waitFor(async () => {
      const [row] = await db()`select count(*)::int as n from wager_transactions
                                where wallet_id in ${db()(group.map((w) => w.id))} and kind = 'WIN'`;
      return Number(row.n) === sqsOps.length;
    }, { timeoutMs: 60_000, what: 'queued WINs completed after restart' });
    await waitFor(() => outboxDrainedFor(group.map((w) => w.id)), { timeoutMs: 30_000, what: 'outbox drained after restart' });

    // every operation exists exactly once and every wallet is exact
    for (const w of group) {
      const [counts] = await db()`select count(*) filter (where kind = 'BET')::int as bets,
                                         count(*) filter (where kind = 'WIN')::int as wins
                                    from wager_transactions where wallet_id = ${w.id}`;
      expect({ bets: Number(counts.bets), wins: Number(counts.wins) }).toEqual({ bets: 15, wins: 10 });
      expect(await walletRow(w.id)).toEqual({ balance: `${500 - 45 + 10}.00`, version: 26 });
    }
    const reconciliation = await call<{ consistent: boolean }>(`${restartedUrls[0]}/wallets/${group[0]?.id}/reconciliation`, {
      method: 'POST',
    });
    expect(reconciliation.body.consistent).toBe(true);
    await assertWalletMatchesLedger(group.map((w) => w.id));
    await stopAll();
    await drain(client, queues.wagerDlq, { idleRounds: 1 }).then((dead) => expect(dead).toHaveLength(0));
  });
});

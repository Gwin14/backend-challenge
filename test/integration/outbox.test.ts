import type { Message, SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { EventPublisher } from '../../src/application/ports/system';
import { PublishOutboxUseCase } from '../../src/application/use-cases/publish-outbox';
import type { AppConfig } from '../../src/infrastructure/config/app-config';
import { createSqsClient, type QueueUrls } from '../../src/infrastructure/messaging/sqs';
import { SqsEventPublisher } from '../../src/infrastructure/messaging/sqs-event-publisher';
import { createOrm, MikroOrmUnitOfWork } from '../../src/infrastructure/persistence/orm';
import { SystemClock } from '../../src/infrastructure/system';
import { noopMetrics, silentLogger } from '../support/in-memory';
import {
  createWallet,
  db,
  drain,
  provisionTestQueues,
  queueEnv,
  sqsClient,
  startApp,
  submit,
  wagerBody,
  type RunningApp,
} from '../support/harness';

let api: RunningApp;
let queues: QueueUrls;
let client: SQSClient;
const orms: MikroORM[] = [];

/** An independent publisher = its own connection pool, exactly like another instance would have. */
async function publisher(config: AppConfig, eventPublisher?: EventPublisher): Promise<PublishOutboxUseCase> {
  const orm = await createOrm(config.database);
  orms.push(orm);
  return new PublishOutboxUseCase(
    new MikroOrmUnitOfWork(orm, config.database),
    eventPublisher ?? new SqsEventPublisher(client, async () => queues.events),
    new SystemClock(),
    noopMetrics,
    silentLogger,
    { baseDelayMs: 100, maxDelayMs: 200 },
  );
}

/** Generates committed-but-unpublished events (the app's own publisher is disabled). */
async function generateEvents(wallets: number): Promise<string[]> {
  const walletIds: string[] = [];
  for (let i = 0; i < wallets; i += 1) {
    const w = await createWallet(api.url, '50.00');
    walletIds.push(w.id);
    await submit(api.url, wagerBody(w, 'BET', '10.00'));
    await submit(api.url, wagerBody(w, 'BET', '100.00')); // rejected
  }
  return walletIds;
}

async function expectedEventIds(walletIds: string[]): Promise<string[]> {
  const rows = await db()`select id from outbox_messages
                           where (payload->'data'->>'walletId') in ${db()(walletIds)}`;
  return rows.map((row: { id: string }) => row.id).sort();
}

function eventIdsOf(messages: Message[], walletIds: Set<string>): string[] {
  return messages
    .map((message) => JSON.parse(message.Body ?? '{}') as { eventId: string; data: { walletId?: string } })
    .filter((event) => event.data.walletId && walletIds.has(event.data.walletId))
    .map((event) => event.eventId);
}

async function runUntilDrained(use: PublishOutboxUseCase): Promise<number> {
  let published = 0;
  for (;;) {
    const summary = await use.runOnce(10);
    published += summary.published;
    if (summary.claimed === 0) return published;
  }
}

beforeAll(async () => {
  api = await startApp(queueEnv('outbox'));
  queues = await provisionTestQueues(api.config);
  client = sqsClient(api.config);
  // Start from an empty outbox for this file: publish whatever earlier suites left behind.
  await runUntilDrained(await publisher(api.config));
  await drain(client, queues.events);
});

afterAll(async () => {
  await Promise.all(orms.map((orm) => orm.close(true)));
  client.destroy();
  await api.close();
});

describe('transactional outbox', () => {
  test('events are committed together with the transaction and only published afterwards', async () => {
    const [walletId] = await generateEvents(1);
    const ids = await expectedEventIds([walletId as string]);
    // OPENING processed + balance changed, BET processed + balance changed, BET rejected
    expect(ids).toHaveLength(5);
    const pending = await db()`select count(*)::int as n from outbox_messages where id in ${db()(ids)} and published_at is null`;
    expect(Number(pending[0].n)).toBe(5);
    expect(eventIdsOf(await drain(client, queues.events, { idleRounds: 1 }), new Set([walletId as string]))).toHaveLength(0);
    await runUntilDrained(await publisher(api.config));
    const received = eventIdsOf(await drain(client, queues.events), new Set([walletId as string]));
    expect(received.sort()).toEqual(ids);
  });

  test('two concurrent publishers on the same outbox: every event published exactly once', async () => {
    const walletIds = await generateEvents(12);
    const ids = await expectedEventIds(walletIds);
    expect(ids.length).toBe(12 * 5);
    const [a, b] = await Promise.all([publisher(api.config), publisher(api.config)]);
    const [publishedByA, publishedByB] = await Promise.all([runUntilDrained(a as PublishOutboxUseCase), runUntilDrained(b as PublishOutboxUseCase)]);
    // SKIP LOCKED splits the work: nobody publishes a row someone else holds.
    expect(publishedByA + publishedByB).toBe(ids.length);
    expect(publishedByA).toBeGreaterThan(0);
    expect(publishedByB).toBeGreaterThan(0);

    const received = eventIdsOf(await drain(client, queues.events), new Set(walletIds));
    expect(received.sort()).toEqual(ids);
    const unpublished = await db()`select count(*)::int as n from outbox_messages where id in ${db()(ids)} and published_at is null`;
    expect(Number(unpublished[0].n)).toBe(0);
  });

  test('crash after publishing but before committing → republished by another publisher, safe for consumers', async () => {
    const walletIds = await generateEvents(2);
    const ids = await expectedEventIds(walletIds);
    const real = new SqsEventPublisher(client, async () => queues.events);
    // Publishes for real, then dies before the outbox rows are marked (transaction rolls back).
    const dying: EventPublisher = {
      publishBatch: async (messages) => {
        await real.publishBatch(messages);
        throw new Error('process died after publishing');
      },
    };
    await (await publisher(api.config, dying)).runOnce(10);
    const retried = await db()`select count(*)::int as n from outbox_messages where id in ${db()(ids)} and attempts > 0`;
    expect(Number(retried[0].n)).toBeGreaterThan(0);

    await Bun.sleep(250); // let the retry backoff expire
    await runUntilDrained(await publisher(api.config));

    const received = eventIdsOf(await drain(client, queues.events), new Set(walletIds));
    // Every event arrived; duplicates (if the broker window did not absorb them) carry the same
    // eventId and identical payload, so a consumer deduplicating by eventId sees each event once.
    expect([...new Set(received)].sort()).toEqual(ids);
  });

  test('broker unavailable → retry with backoff, nothing lost, published once it is back', async () => {
    const walletIds = await generateEvents(1);
    const ids = await expectedEventIds(walletIds);
    const unreachable = createSqsClient({ ...api.config.aws, endpoint: 'http://127.0.0.1:9', requestTimeoutMs: 500 });
    const broken = await publisher(api.config, new SqsEventPublisher(unreachable, async () => queues.events));
    const summary = await broken.runOnce(10);
    expect(summary.published).toBe(0);
    expect(summary.failed).toBeGreaterThan(0);
    const rows = await db()`select attempts, last_error, next_attempt_at from outbox_messages where id in ${db()(ids)} and attempts > 0`;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].last_error).toBeTruthy();
    unreachable.destroy();

    await Bun.sleep(250);
    await runUntilDrained(await publisher(api.config));
    const received = eventIdsOf(await drain(client, queues.events), new Set(walletIds));
    expect([...new Set(received)].sort()).toEqual(ids);
  });

  test('lag sampling reports pending events and their age', async () => {
    await generateEvents(1);
    const use = await publisher(api.config);
    const before = await use.sampleLag();
    expect(before.pending).toBeGreaterThan(0);
    expect(before.lagSeconds).toBeGreaterThanOrEqual(0);
    await runUntilDrained(use);
    expect((await use.sampleLag()).pending).toBe(0);
    await drain(client, queues.events);
  });
});

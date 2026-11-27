import { describe, expect, test } from 'bun:test';
import {
  assertWalletMatchesLedger,
  call,
  createWallet,
  db,
  queueEnv,
  provisionTestQueues,
  startApp,
  submit,
  testConfig,
  waitFor,
  wagerBody,
  walletRow,
} from '../support/harness';

describe('recovery after restart', () => {
  test('work committed before a restart is completed by the next process', async () => {
    const env = queueEnv('recovery');
    await provisionTestQueues(testConfig(env));

    // Process #1: accepts work but its background loops are off (as if it died right after commit).
    const first = await startApp(env);
    const wallet = await createWallet(first.url, '100.00');
    const lateBet = wagerBody(wallet, 'BET', '40.00');
    const rollback = await submit(
      first.url,
      wagerBody(wallet, 'ROLLBACK', '40.00', { referenceExternalTransactionId: lateBet.externalTransactionId }),
    );
    expect(rollback.status).toBe(202);
    expect((await submit(first.url, lateBet)).status).toBe(201);
    const pendingEvents = await db()`select count(*)::int as n from outbox_messages
                                      where payload->'data'->>'walletId' = ${wallet.id} and published_at is null`;
    expect(Number(pendingEvents[0].n)).toBeGreaterThan(0);
    await first.close();

    // Process #2 starts with the workers on: it resolves the pending reference and drains the outbox.
    const second = await startApp({
      ...env,
      OUTBOX_PUBLISHER_ENABLED: 'true',
      PENDING_REFERENCE_WORKER_ENABLED: 'true',
    });
    try {
      await waitFor(async () => {
        const [row] = await db()`select status from wager_transactions where id = ${rollback.body.transactionId}`;
        return row?.status === 'PROCESSED';
      }, { what: 'pending reference resolved after restart' });
      await waitFor(async () => {
        const [row] = await db()`select count(*)::int as n from outbox_messages
                                  where payload->'data'->>'walletId' = ${wallet.id} and published_at is null`;
        return Number(row.n) === 0;
      }, { what: 'outbox drained after restart' });

      expect(await walletRow(wallet.id)).toEqual({ balance: '100.00', version: 3 });
      const reconciliation = await call<{ consistent: boolean }>(`${second.url}/wallets/${wallet.id}/reconciliation`, {
        method: 'POST',
      });
      expect(reconciliation.body.consistent).toBe(true);
      await assertWalletMatchesLedger([wallet.id]);
    } finally {
      await second.close();
    }
  });

  test('reference that never arrives is rejected with REFERENCE_NOT_FOUND after the retry budget', async () => {
    const app = await startApp({
      PENDING_REFERENCE_WORKER_ENABLED: 'true',
      PENDING_REFERENCE_MAX_ATTEMPTS: '3',
      PENDING_REFERENCE_BASE_DELAY_MS: '50',
      PENDING_REFERENCE_MAX_DELAY_MS: '200',
    });
    try {
      const wallet = await createWallet(app.url, '10.00');
      const refundBody = wagerBody(wallet, 'REFUND', '5.00', { referenceExternalTransactionId: 'ghost' });
      const refund = await submit(app.url, refundBody);
      expect(refund.status).toBe(202);
      await waitFor(async () => {
        const [row] = await db()`select status, failure_code, reference_attempts from wager_transactions where id = ${refund.body.transactionId}`;
        return row?.status === 'REJECTED';
      }, { what: 'pending reference expired' });
      const [row] = await db()`select failure_code, reference_attempts from wager_transactions where id = ${refund.body.transactionId}`;
      expect(row).toEqual({ failure_code: 'REFERENCE_NOT_FOUND', reference_attempts: 3 });
      const events = await db()`select event_type from outbox_messages where aggregate_id = ${refund.body.transactionId} order by occurred_at`;
      expect(events.map((e: { event_type: string }) => e.event_type)).toEqual([
        'WagerTransactionPendingReference',
        'WagerTransactionRejected',
      ]);
      // an identical retry by the provider now replays the terminal outcome
      const replay = await submit(app.url, refundBody);
      expect(replay.status).toBe(422);
      expect(replay.body).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_NOT_FOUND', idempotentReplay: true });
      expect(await walletRow(wallet.id)).toEqual({ balance: '10.00', version: 1 });
    } finally {
      await app.close();
    }
  });
});

describe('infrastructure unavailable', () => {
  test('database down → 503 with Retry-After, readiness down, liveness up', async () => {
    const app = await startApp({ DATABASE_URL: 'postgresql://wagering:wagering@127.0.0.1:1/wagering_test' });
    try {
      const create = await call(`${app.url}/wallets`, {
        method: 'POST',
        body: { playerId: crypto.randomUUID(), initialBalance: { amount: '1.00', currency: 'BRL' } },
      });
      expect(create.status).toBe(503);
      expect(create.body).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
      expect(create.headers.get('retry-after')).toBe('1');

      const bet = await submit(app.url, wagerBody({ id: crypto.randomUUID(), playerId: 'p' }, 'BET', '1.00'));
      expect(bet.status).toBe(503);

      expect((await call(`${app.url}/health/live`)).status).toBe(200);
      const ready = await call<{ checks: { postgres: { status: string } } }>(`${app.url}/health/ready`);
      expect(ready.status).toBe(503);
      expect(ready.body.checks.postgres.status).toBe('down');
    } finally {
      await app.close();
    }
  });
});

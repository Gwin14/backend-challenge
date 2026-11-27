import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  assertWalletMatchesLedger,
  call,
  createWallet,
  startApp,
  submit,
  wagerBody,
  type RunningApp,
  type WalletRef,
} from '../support/harness';

let api: RunningApp;
let base: string;
const touched: string[] = [];

beforeAll(async () => {
  api = await startApp();
  base = api.url;
});

afterAll(async () => {
  await assertWalletMatchesLedger(touched);
  await api.close();
});

async function wallet(amount = '100.00'): Promise<WalletRef> {
  const created = await createWallet(base, amount);
  touched.push(created.id);
  return created;
}

describe('POST /wallets', () => {
  test('creates a wallet with an OPENING credit in the ledger', async () => {
    const playerId = crypto.randomUUID();
    const created = await call<{ id: string; balance: unknown; version: number; playerId: string }>(`${base}/wallets`, {
      method: 'POST',
      body: { playerId, initialBalance: { amount: '1000.00', currency: 'BRL' } },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ playerId, balance: { amount: '1000.00', currency: 'BRL' }, version: 1 });
    touched.push(created.body.id);

    const ledger = await call<{ items: Array<{ direction: string; walletVersion: number }> }>(
      `${base}/wallets/${created.body.id}/ledger`,
    );
    expect(ledger.body.items).toHaveLength(1);
    expect(ledger.body.items[0]).toMatchObject({ direction: 'CREDIT', walletVersion: 1 });
  });

  test('zero initial balance creates no ledger entry', async () => {
    const created = await wallet('0.00');
    const ledger = await call<{ items: unknown[] }>(`${base}/wallets/${created.id}/ledger`);
    expect(ledger.body.items).toHaveLength(0);
  });

  test('duplicate player + currency is a 409 conflict, another currency is fine', async () => {
    const playerId = crypto.randomUUID();
    const body = (currency: string) => ({ playerId, initialBalance: { amount: '1.00', currency } });
    const results = await Promise.all([1, 2, 3].map(() => call(`${base}/wallets`, { method: 'POST', body: body('BRL') })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(results.find((r) => r.status === 409)?.body).toMatchObject({ error: { code: 'WALLET_ALREADY_EXISTS' } });
    const usd = await call<{ id: string }>(`${base}/wallets`, { method: 'POST', body: body('USD') });
    expect(usd.status).toBe(201);
    touched.push(usd.body.id, (results.find((r) => r.status === 201)?.body as { id: string }).id);
  });

  test.each([
    ['number amount', { amount: 10, currency: 'BRL' }],
    ['three decimals', { amount: '1.001', currency: 'BRL' }],
    ['negative', { amount: '-1.00', currency: 'BRL' }],
    ['scientific', { amount: '1e2', currency: 'BRL' }],
    ['bad currency', { amount: '1.00', currency: 'reais' }],
  ])('rejects %s with 400 INVALID_PAYLOAD', async (_label, initialBalance) => {
    const response = await call(`${base}/wallets`, {
      method: 'POST',
      body: { playerId: crypto.randomUUID(), initialBalance },
    });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'INVALID_PAYLOAD' } });
  });
});

describe('POST /wagering/transactions — status mapping', () => {
  test('201 PROCESSED, then identical replay: same status/body with idempotentReplay=true', async () => {
    const w = await wallet();
    const body = wagerBody(w, 'BET', '25.00');
    const first = await submit(base, body);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '75.00' }, idempotentReplay: false });
    const replay = await submit(base, body);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual({ ...first.body, idempotentReplay: true });
    expect(replay.headers.get('idempotent-replay')).toBe('true');
  });

  test('409 IDEMPOTENCY_KEY_CONFLICT for the same key with a different payload', async () => {
    const w = await wallet();
    const body = wagerBody(w, 'BET', '25.00');
    await submit(base, body);
    const conflict = await submit(base, { ...body, money: { amount: '26.00', currency: 'BRL' } });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_CONFLICT' } });
    const sameExternalOtherKey = await submit(base, body, 'some-other-key');
    expect(sameExternalOtherKey.status).toBe(409);
    expect(sameExternalOtherKey.body).toMatchObject({ error: { code: 'EXTERNAL_TRANSACTION_CONFLICT' } });
  });

  test('422 REJECTED for business rules, distinct failure codes', async () => {
    const w = await wallet('10.00');
    const rejected = await submit(base, wagerBody(w, 'BET', '10.01'));
    expect(rejected.status).toBe(422);
    expect(rejected.body).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS', balance: { amount: '10.00' } });

    const currency = await submit(base, wagerBody(w, 'BET', '1.00', { money: { amount: '1.00', currency: 'USD' } }));
    expect(currency.status).toBe(422);
    expect(currency.body.failureCode).toBe('CURRENCY_MISMATCH');

    const player = await submit(base, wagerBody(w, 'BET', '1.00', { playerId: 'someone-else' }));
    expect(player.body.failureCode).toBe('WALLET_PLAYER_MISMATCH');

    const replay = await submit(base, wagerBody(w, 'BET', '1.00', { playerId: 'someone-else', externalTransactionId: 'x' }));
    expect(replay.status).toBe(422);
  });

  test('202 PENDING_REFERENCE when the reference has not arrived', async () => {
    const w = await wallet();
    const pending = await submit(base, wagerBody(w, 'ROLLBACK', '5.00', { referenceExternalTransactionId: 'not-yet' }));
    expect(pending.status).toBe(202);
    expect(pending.body).toMatchObject({ status: 'PENDING_REFERENCE', balance: { amount: '100.00' } });
  });

  test('400 for invalid payloads and a missing Idempotency-Key', async () => {
    const w = await wallet();
    const body = wagerBody(w, 'BET', '1.00');
    const missingKey = await call(`${base}/wagering/transactions`, { method: 'POST', body });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' } });

    for (const invalid of [
      { ...body, kind: 'OPENING' },
      { ...body, kind: 'JACKPOT' },
      { ...body, money: { amount: '1.001', currency: 'BRL' } },
      { ...body, walletId: 'not-a-uuid' },
      { ...body, providerId: '__internal__' },
      { ...body, unexpected: 'field' },
      wagerBody(w, 'REFUND', '1.00'),
      wagerBody(w, 'BET', '1.00', { referenceExternalTransactionId: 'x' }),
    ]) {
      const response = await submit(base, invalid as typeof body);
      expect({ status: response.status, code: (response.body as unknown as { error: { code: string } }).error?.code }).toEqual({
        status: 400,
        code: 'INVALID_PAYLOAD',
      });
    }
    const malformed = await call(`${base}/wagering/transactions`, {
      method: 'POST',
      body: '{"broken": ',
      headers: { 'Idempotency-Key': 'k' },
    });
    expect(malformed.status).toBe(400);
  });

  test('404 for an unknown wallet', async () => {
    const response = await submit(base, wagerBody({ id: crypto.randomUUID(), playerId: 'p' }, 'BET', '1.00'));
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'WALLET_NOT_FOUND' } });
  });
});

describe('queries', () => {
  test('GET transaction by id and by provider external id', async () => {
    const w = await wallet();
    const body = wagerBody(w, 'BET', '3.00');
    const created = await submit(base, body);
    const byId = await call<{ externalTransactionId: string; status: string }>(
      `${base}/wagering/transactions/${created.body.transactionId}`,
    );
    expect(byId.status).toBe(200);
    expect(byId.body).toMatchObject({ externalTransactionId: body.externalTransactionId, status: 'PROCESSED' });
    const byExternal = await call<{ id: string }>(
      `${base}/providers/${body.providerId}/wagering/transactions/${body.externalTransactionId}`,
    );
    expect(byExternal.body.id).toBe(created.body.transactionId);
    expect((await call(`${base}/wagering/transactions/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await call(`${base}/wagering/transactions/nope`)).status).toBe(400);
    expect((await call(`${base}/wallets/${crypto.randomUUID()}`)).status).toBe(404);
  });

  test('ledger pagination: stable opaque cursor, bound to its wallet', async () => {
    const w = await wallet('100.00');
    for (let i = 0; i < 7; i += 1) {
      await submit(base, wagerBody(w, 'BET', '1.00'));
    }
    const versions: number[] = [];
    let cursor: string | null = null;
    do {
      const page: { body: { items: Array<{ walletVersion: number }>; nextCursor: string | null } } = await call(
        `${base}/wallets/${w.id}/ledger?limit=3${cursor ? `&cursor=${cursor}` : ''}`,
      );
      versions.push(...page.body.items.map((item) => item.walletVersion));
      cursor = page.body.nextCursor;
    } while (cursor);
    expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const firstPage = await call<{ nextCursor: string }>(`${base}/wallets/${w.id}/ledger?limit=1`);
    const other = await wallet();
    const misuse = await call(`${base}/wallets/${other.id}/ledger?cursor=${firstPage.body.nextCursor}`);
    expect(misuse.status).toBe(400);
    expect((await call(`${base}/wallets/${w.id}/ledger?limit=500`)).status).toBe(400);
  });

  test('reconciliation reports consistency', async () => {
    const w = await wallet('50.00');
    await submit(base, wagerBody(w, 'BET', '20.00'));
    await submit(base, wagerBody(w, 'WIN', '5.00'));
    const response = await call(`${base}/wallets/${w.id}/reconciliation`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      walletId: w.id,
      storedBalance: { amount: '35.00', currency: 'BRL' },
      calculatedBalance: { amount: '35.00', currency: 'BRL' },
      difference: { amount: '0.00', currency: 'BRL' },
      consistent: true,
      checkedEntries: 3,
    });
  });
});

describe('observability', () => {
  test('health endpoints, correlation id and metrics', async () => {
    expect((await call(`${base}/health/live`)).status).toBe(200);
    const ready = await call<{ checks: { postgres: { status: string }; sqs: { status: string } } }>(`${base}/health/ready`);
    expect(ready.status).toBe(200);
    expect(ready.body.checks.postgres.status).toBe('up');
    expect(ready.body.checks.sqs.status).toBe('up');

    const echoed = await call(`${base}/wallets/${crypto.randomUUID()}`, { headers: { 'X-Correlation-Id': 'corr-abc' } });
    expect(echoed.headers.get('x-correlation-id')).toBe('corr-abc');
    expect(echoed.body).toMatchObject({ correlationId: 'corr-abc' });

    const metrics = await (await fetch(`${base}/metrics`)).text();
    for (const name of [
      'wagering_transactions_total',
      'wagering_duplicates_detected_total',
      'wagering_wallet_lock_wait_seconds',
      'wagering_processing_duration_seconds',
    ]) {
      expect(metrics).toContain(name);
    }
  });
});

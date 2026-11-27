import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  assertWalletMatchesLedger,
  createWallet,
  db,
  ledgerEntries,
  metricValue,
  startApp,
  submit,
  wagerBody,
  walletRow,
  type RunningApp,
} from '../support/harness';

/**
 * Real parallelism: every request below is in flight at the same time, each one in its own SQL
 * transaction on its own pooled connection. PostgreSQL decides the interleaving.
 */
let api: RunningApp;
const wallets: string[] = [];

beforeAll(async () => {
  api = await startApp({ DB_POOL_MAX: '20' });
});

afterAll(async () => {
  await assertWalletMatchesLedger(wallets);
  await api.close();
});

describe('same bet sent 50 times in parallel', () => {
  test('exactly one debit; 49 identical replays', async () => {
    const wallet = await createWallet(api.url, '1000.00');
    wallets.push(wallet.id);
    const body = wagerBody(wallet, 'BET', '25.00');
    const responses = await Promise.all(Array.from({ length: 50 }, () => submit(api.url, body)));

    expect(new Set(responses.map((r) => r.status))).toEqual(new Set([201]));
    expect(new Set(responses.map((r) => r.body.transactionId)).size).toBe(1);
    expect(responses.filter((r) => !r.body.idempotentReplay)).toHaveLength(1);
    expect(new Set(responses.map((r) => r.body.balance?.amount))).toEqual(new Set(['975.00']));

    expect(await walletRow(wallet.id)).toEqual({ balance: '975.00', version: 2 });
    const debits = (await ledgerEntries(wallet.id)).filter((e) => e.direction === 'DEBIT');
    expect(debits).toHaveLength(1);
    const [count] = await db()`select count(*)::int as n from wager_transactions where external_transaction_id = ${body.externalTransactionId}`;
    expect(Number(count.n)).toBe(1);
  });

  test('same key raced against different wallets: one winner, the rest are conflicts', async () => {
    const first = await createWallet(api.url, '100.00');
    const second = await createWallet(api.url, '100.00');
    wallets.push(first.id, second.id);
    const external = `race-${crypto.randomUUID()}`;
    const bodies = Array.from({ length: 20 }, (_, i) =>
      wagerBody(i % 2 === 0 ? first : second, 'BET', '10.00', { externalTransactionId: external }),
    );
    const responses = await Promise.all(bodies.map((body) => submit(api.url, body)));
    const created = responses.filter((r) => r.status === 201);
    const conflicts = responses.filter((r) => r.status === 409);
    expect(created.length + conflicts.length).toBe(20);
    expect(new Set(created.map((r) => r.body.transactionId)).size).toBe(1);
    expect(conflicts.length).toBeGreaterThanOrEqual(9);
    const balances = [await walletRow(first.id), await walletRow(second.id)].map((w) => w.balance).sort();
    expect(balances).toEqual(['100.00', '90.00']);
  });
});

describe('section 8: two bets of 80.00 against 100.00, simultaneously', () => {
  test('one PROCESSED, one REJECTED(INSUFFICIENT_FUNDS), balance 20.00, one debit — 25 rounds', async () => {
    for (let round = 0; round < 25; round += 1) {
      const wallet = await createWallet(api.url, '100.00');
      wallets.push(wallet.id);
      const bodies = [wagerBody(wallet, 'BET', '80.00'), wagerBody(wallet, 'BET', '80.00')];
      const pair = await Promise.all(bodies.map((body) => submit(api.url, body)));
      const statuses = pair.map((r) => r.body.status).sort();
      expect(statuses).toEqual(['PROCESSED', 'REJECTED']);
      const rejected = pair.find((r) => r.body.status === 'REJECTED');
      expect(rejected?.status).toBe(422);
      expect(rejected?.body.failureCode).toBe('INSUFFICIENT_FUNDS');
      expect(await walletRow(wallet.id)).toEqual({ balance: '20.00', version: 2 });
      expect((await ledgerEntries(wallet.id)).filter((e) => e.direction === 'DEBIT')).toHaveLength(1);

      // concurrent retries of both requests replay the original answers and change nothing
      const retries = await Promise.all([...bodies, ...bodies].map((body) => submit(api.url, body)));
      expect(retries.every((r) => r.body.idempotentReplay)).toBe(true);
      expect(retries.map((r) => r.body.status).sort()).toEqual(['PROCESSED', 'PROCESSED', 'REJECTED', 'REJECTED']);
      expect(await walletRow(wallet.id)).toEqual({ balance: '20.00', version: 2 });
    }
  });
});

describe('hot wallet under a mixed concurrent workload', () => {
  test('200 concurrent operations: no lost update, never negative, ledger == balance', async () => {
    const wallet = await createWallet(api.url, '500.00');
    wallets.push(wallet.id);
    const operations = Array.from({ length: 200 }, (_, i) => {
      const kind = i % 5 === 0 ? 'WIN' : i % 7 === 0 ? 'LOSS' : 'BET';
      const amount = `${(i % 13) + 1}.${String(i % 100).padStart(2, '0')}`;
      return wagerBody(wallet, kind, amount);
    });
    const responses = await Promise.all(operations.map((body) => submit(api.url, body)));
    expect(responses.every((r) => r.status === 201 || r.status === 422)).toBe(true);

    // Recompute the expected balance from what the service says it accepted, in cents.
    let expected = 50_000n;
    responses.forEach((response, index) => {
      if (response.body.status !== 'PROCESSED') return;
      const op = operations[index] as unknown as { kind: string; money: { amount: string } };
      const cents = BigInt(op.money.amount.replace('.', ''));
      if (op.kind === 'BET') expected -= cents;
      if (op.kind === 'WIN') expected += cents;
    });
    const row = await walletRow(wallet.id);
    expect(BigInt(row.balance.replace('.', ''))).toBe(expected);
    expect(expected >= 0n).toBe(true);
    const moving = responses.filter((r, i) => r.body.status === 'PROCESSED' && (operations[i] as unknown as { kind: string }).kind !== 'LOSS');
    expect(row.version).toBe(1 + moving.length);
    expect(await metricValue(api.url, 'wagering_wallet_lock_wait_seconds_count')).toBeGreaterThan(0);
  });
});

describe('distinct wallets in parallel', () => {
  test('30 wallets × 10 bets concurrently, each wallet exact', async () => {
    const group = await Promise.all(Array.from({ length: 30 }, () => createWallet(api.url, '100.00')));
    wallets.push(...group.map((w) => w.id));
    const startedAt = performance.now();
    const responses = await Promise.all(
      group.flatMap((wallet) => Array.from({ length: 10 }, () => submit(api.url, wagerBody(wallet, 'BET', '7.00')))),
    );
    const elapsed = performance.now() - startedAt;
    expect(responses.every((r) => r.status === 201)).toBe(true);
    for (const wallet of group) {
      expect(await walletRow(wallet.id)).toEqual({ balance: '30.00', version: 11 });
    }
    // 300 requests on independent wallets must not be serialised behind one lock.
    expect(elapsed).toBeLessThan(15_000);
  });
});

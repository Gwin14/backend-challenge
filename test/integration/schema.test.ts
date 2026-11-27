import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createOrm } from '../../src/infrastructure/persistence/orm';
import { createWallet, db, startApp, submit, testConfig, wagerBody, type RunningApp, type WalletRef } from '../support/harness';

/**
 * The database is the final authority: these tests bypass the application completely and try to
 * break the invariants with plain SQL.
 */
let api: RunningApp;

async function tables(): Promise<string[]> {
  const rows = await db()`select table_name from information_schema.tables where table_schema = 'public' order by 1`;
  return rows.map((row: { table_name: string }) => row.table_name);
}

async function expectSqlError(work: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  let error: unknown;
  try {
    await work();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeDefined();
  expect(String((error as Error).message)).toMatch(pattern);
}

/** Inserts a wager transaction row directly (bypassing the domain). */
function insertTransaction(
  sql: ReturnType<typeof db>,
  wallet: WalletRef,
  overrides: Record<string, unknown>,
) {
  const external = `raw-${crypto.randomUUID()}`;
  const row = {
    id: Bun.randomUUIDv7(),
    provider_id: 'provider-a',
    external_transaction_id: external,
    idempotency_key: `provider-a:${external}`,
    payload_hash: 'a'.repeat(64),
    wallet_id: wallet.id,
    player_id: wallet.playerId,
    round_id: 'round-1',
    game_id: 'game',
    kind: 'BET',
    amount: '1.00',
    currency: 'BRL',
    status: 'PROCESSED',
    processed_at: new Date(),
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
  return sql`insert into wager_transactions ${sql(row)} returning id`;
}

beforeAll(async () => {
  // Reversibility: roll everything back, check it is gone, apply again.
  const orm = await createOrm(testConfig().database);
  try {
    await orm.migrator.down({ to: 0 });
    expect(await tables()).toEqual(['mikro_orm_migrations']);
    await orm.migrator.up();
    expect(await tables()).toEqual([
      'inbox_messages',
      'mikro_orm_migrations',
      'outbox_messages',
      'wager_transactions',
      'wallet_ledger_entries',
      'wallets',
    ]);
  } finally {
    await orm.close(true);
  }
  api = await startApp();
});

afterAll(async () => {
  await api.close();
});

describe('wallet constraints', () => {
  test('balance can never be negative', async () => {
    const w = await createWallet(api.url, '0.00');
    await expectSqlError(() => db()`update wallets set balance_amount = -0.01, version = 2 where id = ${w.id}`, /check/i);
  });

  test('one wallet per (player, currency)', async () => {
    const w = await createWallet(api.url, '0.00');
    await expectSqlError(
      () => db()`insert into wallets (id, player_id, currency, balance_amount, version, created_at, updated_at)
                 values (${Bun.randomUUIDv7()}, ${w.playerId}, 'BRL', 0, 1, now(), now())`,
      /wallets_player_currency_uq/,
    );
  });

  test('balance cannot change without a matching ledger entry (checked at commit)', async () => {
    const w = await createWallet(api.url, '10.00');
    await expectSqlError(
      () => db().begin((sql) => sql`update wallets set balance_amount = 1000, version = 2 where id = ${w.id}`),
      /not backed by its ledger/,
    );
    await expectSqlError(
      () => db()`update wallets set balance_amount = 5 where id = ${w.id}`,
      /version must increase by exactly one/,
    );
    await expectSqlError(() => db()`delete from wallets where id = ${w.id}`, /cannot be deleted/);
  });
});

describe('ledger constraints', () => {
  test('entries are append-only (no UPDATE, DELETE or TRUNCATE)', async () => {
    const w = await createWallet(api.url, '10.00');
    await expectSqlError(() => db()`update wallet_ledger_entries set amount = 1 where wallet_id = ${w.id}`, /immutable/);
    await expectSqlError(() => db()`delete from wallet_ledger_entries where wallet_id = ${w.id}`, /immutable/);
    await expectSqlError(() => db()`truncate wallet_ledger_entries cascade`, /immutable/);
  });

  test('chain, arithmetic, currency and transaction status are enforced', async () => {
    const w = await createWallet(api.url, '10.00');
    const attempt = (entry: Record<string, unknown>, txOverrides: Record<string, unknown> = {}) =>
      db().begin(async (sql) => {
        const [tx] = await insertTransaction(sql, w, txOverrides);
        await sql`update wallets set balance_amount = 9, version = 2 where id = ${w.id}`;
        await sql`insert into wallet_ledger_entries ${sql({
          id: Bun.randomUUIDv7(),
          wallet_id: w.id,
          transaction_id: tx.id,
          direction: 'DEBIT',
          amount: '1.00',
          currency: 'BRL',
          balance_before_amount: '10.00',
          balance_after_amount: '9.00',
          wallet_version: 2,
          created_at: new Date(),
          ...entry,
        })}`;
      });

    // sanity: the well-formed version commits
    await attempt({});
    const ok = await db()`select count(*)::int as n from wallet_ledger_entries where wallet_id = ${w.id}`;
    expect(Number(ok[0].n)).toBe(2);

    const w2 = await createWallet(api.url, '10.00');
    const attempt2 = (entry: Record<string, unknown>, txOverrides: Record<string, unknown> = {}) =>
      db().begin(async (sql) => {
        const [tx] = await insertTransaction(sql, w2, txOverrides);
        await sql`insert into wallet_ledger_entries ${sql({
          id: Bun.randomUUIDv7(),
          wallet_id: w2.id,
          transaction_id: tx.id,
          direction: 'DEBIT',
          amount: '1.00',
          currency: 'BRL',
          balance_before_amount: '10.00',
          balance_after_amount: '9.00',
          wallet_version: 2,
          created_at: new Date(),
          ...entry,
        })}`;
      });
    await expectSqlError(() => attempt2({ balance_before_amount: '11.00', balance_after_amount: '10.00' }), /chain broken/);
    await expectSqlError(() => attempt2({ balance_after_amount: '8.00' }), /ledger_arithmetic_ck/);
    await expectSqlError(() => attempt2({ wallet_version: 3 }), /chain broken/);
    await expectSqlError(() => attempt2({ currency: 'USD' }, { currency: 'USD' }), /ledger_wallet_currency_fk/);
    await expectSqlError(() => attempt2({ amount: '2.00', balance_after_amount: '8.00' }), /ledger_transaction_match_fk/);
    await expectSqlError(
      () => attempt2({}, { status: 'REJECTED', failure_code: 'INSUFFICIENT_FUNDS', processed_at: null }),
      /status REJECTED/,
    );
    await expectSqlError(() => attempt2({ direction: 'CREDIT', balance_after_amount: '11.00' }), /not valid for a BET/);
    // and without updating the wallet the deferred check refuses the commit
    await expectSqlError(() => attempt2({}), /not backed by its ledger/);
  });
});

describe('wager transaction constraints', () => {
  test('idempotency key and (provider, external id) are unique', async () => {
    const w = await createWallet(api.url, '10.00');
    const body = wagerBody(w, 'BET', '1.00');
    await submit(api.url, body);
    await expectSqlError(
      () => insertTransaction(db(), w, { idempotency_key: `${body.providerId}:${body.externalTransactionId}` }),
      /wager_tx_idempotency_key_uq/,
    );
    await expectSqlError(
      () => insertTransaction(db(), w, { external_transaction_id: body.externalTransactionId }),
      /wager_tx_provider_external_uq/,
    );
  });

  test('terminal transactions are immutable and nothing is deletable', async () => {
    const w = await createWallet(api.url, '10.00');
    const created = await submit(api.url, wagerBody(w, 'BET', '1.00'));
    const id = created.body.transactionId;
    await expectSqlError(() => db()`update wager_transactions set status = 'REJECTED', failure_code = 'X' where id = ${id}`, /terminal/);
    await expectSqlError(() => db()`delete from wager_transactions where id = ${id}`, /cannot be deleted/);
  });

  test('a transaction can be reversed only once (partial unique index)', async () => {
    const w = await createWallet(api.url, '10.00');
    const bet = wagerBody(w, 'BET', '1.00');
    const betResult = await submit(api.url, bet);
    await submit(api.url, wagerBody(w, 'REFUND', '1.00', { referenceExternalTransactionId: bet.externalTransactionId }));
    await expectSqlError(
      () =>
        insertTransaction(db(), w, {
          kind: 'ROLLBACK',
          reference_external_transaction_id: bet.externalTransactionId,
          reference_transaction_id: betResult.body.transactionId,
        }),
      /wager_tx_single_reversal_uq/,
    );
  });

  test('kind rules: OPENING is internal, reversals need a reference, references stay in the wallet', async () => {
    const w = await createWallet(api.url, '10.00');
    const other = await createWallet(api.url, '10.00');
    await expectSqlError(() => insertTransaction(db(), w, { kind: 'OPENING' }), /wager_tx_internal_namespace_ck/);
    await expectSqlError(() => insertTransaction(db(), w, { kind: 'REFUND' }), /wager_tx_reference_required_ck/);
    await expectSqlError(() => insertTransaction(db(), w, { amount: '-1.00' }), /check/);
    const foreign = await submit(api.url, wagerBody(other, 'BET', '1.00'));
    await expectSqlError(
      () =>
        insertTransaction(db(), w, {
          kind: 'ROLLBACK',
          reference_external_transaction_id: 'x',
          reference_transaction_id: foreign.body.transactionId,
        }),
      /wager_tx_reference_same_wallet_fk/,
    );
  });
});

describe('outbox constraints', () => {
  test('pending events cannot be altered or deleted', async () => {
    await createWallet(api.url, '10.00'); // publisher is disabled: events stay pending
    const [row] = await db()`select id from outbox_messages where published_at is null limit 1`;
    await expectSqlError(() => db()`update outbox_messages set payload = '{}'::jsonb where id = ${row.id}`, /immutable/);
    await expectSqlError(() => db()`delete from outbox_messages where id = ${row.id}`, /cannot be deleted/);
  });
});

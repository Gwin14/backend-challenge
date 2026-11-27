import { describe, expect, test } from 'bun:test';
import {
  ConcurrencyConflictError,
  ExternalTransactionConflictError,
  IdempotencyKeyConflictError,
  TransientInfrastructureError,
  WalletNotFoundError,
} from '../../src/application/errors';
import { withConcurrencyRetry } from '../../src/application/services/concurrency-retry';
import { OutcomeRecorder } from '../../src/application/services/outcome-recorder';
import {
  SubmitWagerTransactionUseCase,
  type SubmitWagerTransactionCommand,
} from '../../src/application/use-cases/submit-wager-transaction';
import { Money } from '../../src/domain/money/money';
import { DomainValidationError } from '../../src/domain/shared/domain-error';
import { WagerProcessor } from '../../src/domain/wagering/wager-processor';
import { WagerTransactionKind } from '../../src/domain/wagering/wager-transaction';
import { Wallet } from '../../src/domain/wallet/wallet';
import { translateDatabaseError } from '../../src/infrastructure/persistence/db-errors';
import { UuidV7Generator } from '../../src/infrastructure/system';
import { policy } from '../support/domain-fixtures';
import { InMemoryUnitOfWork, noopMetrics, silentLogger } from '../support/in-memory';

function setup() {
  const uow = new InMemoryUnitOfWork();
  const ids = new UuidV7Generator();
  const useCase = new SubmitWagerTransactionUseCase(
    uow,
    new WagerProcessor(),
    new OutcomeRecorder(ids),
    policy,
    { now: () => new Date() },
    ids,
    noopMetrics,
    silentLogger,
  );
  const { wallet, openingEntry } = Wallet.open({
    id: 'wallet-1',
    playerId: 'player-1',
    initialBalance: Money.from({ amount: '100.00', currency: 'BRL' }),
    at: new Date(),
    opening: { transactionId: 'opening', ledgerEntryId: 'opening-entry' },
  });
  uow.wallets.set(wallet.id, wallet);
  if (openingEntry) uow.ledger.push(openingEntry);
  return { uow, useCase };
}

const bet = (overrides: Partial<SubmitWagerTransactionCommand> = {}): SubmitWagerTransactionCommand => ({
  idempotencyKey: 'provider-a:tx-1',
  providerId: 'provider-a',
  externalTransactionId: 'tx-1',
  playerId: 'player-1',
  walletId: 'wallet-1',
  roundId: 'round-1',
  gameId: 'game-1',
  kind: WagerTransactionKind.Bet,
  money: { amount: '25.00', currency: 'BRL' },
  ...overrides,
});

const http = { channel: 'http' as const, correlationId: 'c' };

describe('SubmitWagerTransactionUseCase idempotency', () => {
  test('identical request → original result with idempotentReplay=true, single debit', async () => {
    const { uow, useCase } = setup();
    const first = await useCase.execute(bet(), http);
    const second = await useCase.execute(bet(), http);
    expect(first.type === 'RESULT' && first.result.idempotentReplay).toBe(false);
    expect(second.type === 'RESULT' && second.result).toEqual({
      ...(first.type === 'RESULT' ? first.result : ({} as never)),
      idempotentReplay: true,
    });
    expect(uow.wallets.get('wallet-1')?.balance.toString()).toBe('75.00');
    expect(uow.ledger.filter((e) => e.direction === 'DEBIT')).toHaveLength(1);
  });

  test('replay returns the balance observed at the time, not the current one', async () => {
    const { useCase } = setup();
    await useCase.execute(bet(), http);
    await useCase.execute(bet({ idempotencyKey: 'k2', externalTransactionId: 'tx-2' }), http);
    const replay = await useCase.execute(bet(), http);
    expect(replay.type === 'RESULT' && replay.result.balance?.amount).toBe('75.00');
  });

  test('same key with a divergent payload is a conflict, not a replay', async () => {
    const { uow, useCase } = setup();
    await useCase.execute(bet(), http);
    await expect(useCase.execute(bet({ money: { amount: '26.00', currency: 'BRL' } }), http)).rejects.toBeInstanceOf(
      IdempotencyKeyConflictError,
    );
    await expect(useCase.execute(bet({ roundId: 'round-2' }), http)).rejects.toBeInstanceOf(IdempotencyKeyConflictError);
    expect(uow.wallets.get('wallet-1')?.balance.toString()).toBe('75.00');
  });

  test('amount normalisation: "25" and "25.00" are the same payload', async () => {
    const { useCase } = setup();
    await useCase.execute(bet(), http);
    const replay = await useCase.execute(bet({ money: { amount: '25', currency: 'BRL' } }), http);
    expect(replay.type === 'RESULT' && replay.result.idempotentReplay).toBe(true);
  });

  test('same external id under another key is a conflict', async () => {
    const { useCase } = setup();
    await useCase.execute(bet(), http);
    await expect(useCase.execute(bet({ idempotencyKey: 'another-key' }), http)).rejects.toBeInstanceOf(
      ExternalTransactionConflictError,
    );
  });

  test('unknown wallet and invalid payloads are refused without side effects', async () => {
    const { uow, useCase } = setup();
    await expect(useCase.execute(bet({ walletId: 'nope' }), http)).rejects.toBeInstanceOf(WalletNotFoundError);
    await expect(useCase.execute(bet({ money: { amount: '1.001', currency: 'BRL' } }), http)).rejects.toBeInstanceOf(
      DomainValidationError,
    );
    await expect(useCase.execute(bet({ kind: WagerTransactionKind.Refund }), http)).rejects.toBeInstanceOf(DomainValidationError);
    expect(uow.transactions.size).toBe(0);
    expect(uow.outbox).toHaveLength(0);
  });

  test('currency conflict is persisted as REJECTED (auditable) with CURRENCY_MISMATCH', async () => {
    const { uow, useCase } = setup();
    const result = await useCase.execute(bet({ money: { amount: '1.00', currency: 'USD' } }), http);
    expect(result.type === 'RESULT' && result.result).toMatchObject({ status: 'REJECTED', failureCode: 'CURRENCY_MISMATCH' });
    expect(uow.outbox.map((m) => m.eventType)).toEqual(['WagerTransactionRejected']);
    expect(uow.ledger).toHaveLength(1); // only the opening entry
  });

  test('inbox duplicates are acknowledged without reprocessing', async () => {
    const { useCase } = setup();
    const sqs = { channel: 'sqs' as const, correlationId: 'c', inbox: { consumerName: 'c', messageId: 'm-1', payloadHash: 'h' } };
    expect((await useCase.execute(bet(), sqs)).type).toBe('RESULT');
    expect((await useCase.execute(bet(), sqs)).type).toBe('DUPLICATE_MESSAGE');
  });
});

describe('withConcurrencyRetry', () => {
  test('retries lost races and gives up as transient', async () => {
    let calls = 0;
    const result = await withConcurrencyRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new ConcurrencyConflictError('deadlock');
        return 'ok';
      },
      { operation: 't', maxAttempts: 4, metrics: noopMetrics },
    );
    expect(result).toBe('ok');
    await expect(
      withConcurrencyRetry(async () => Promise.reject(new ConcurrencyConflictError('serialization')), {
        operation: 't',
        maxAttempts: 2,
        metrics: noopMetrics,
      }),
    ).rejects.toBeInstanceOf(TransientInfrastructureError);
  });
});

describe('translateDatabaseError', () => {
  const pg = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error('pg'), { code, ...extra });

  test('maps races to ConcurrencyConflictError and unavailability to transient errors', () => {
    const unique = translateDatabaseError(pg('23505', { constraint: 'wallets_player_currency_uq' }));
    expect(unique).toBeInstanceOf(ConcurrencyConflictError);
    expect((unique as ConcurrencyConflictError).constraint).toBe('wallets_player_currency_uq');
    expect((translateDatabaseError(pg('40P01')) as ConcurrencyConflictError).kind).toBe('deadlock');
    expect((translateDatabaseError(pg('40001')) as ConcurrencyConflictError).kind).toBe('serialization');
    expect((translateDatabaseError(pg('55P03')) as TransientInfrastructureError).reason).toBe('lock_timeout');
    expect(translateDatabaseError(pg('ECONNREFUSED'))).toBeInstanceOf(TransientInfrastructureError);
    expect(translateDatabaseError(pg('08006'))).toBeInstanceOf(TransientInfrastructureError);
  });

  test('leaves integrity violations untouched (they must surface loudly)', () => {
    const check = pg('23514');
    expect(translateDatabaseError(check)).toBe(check);
  });
});

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { UNIT_OF_WORK, type TransactionalRepositories, type UnitOfWork } from '../../src/application/ports/repositories';
import { APP_LOGGER, CLOCK, ID_GENERATOR, METRICS } from '../../src/application/ports/system';
import { OutcomeRecorder } from '../../src/application/services/outcome-recorder';
import { SubmitWagerTransactionUseCase } from '../../src/application/use-cases/submit-wager-transaction';
import { WagerProcessor } from '../../src/domain/wagering/wager-processor';
import { WagerTransactionKind } from '../../src/domain/wagering/wager-transaction';
import { REFERENCE_RETRY_POLICY } from '../../src/tokens';
import {
  assertWalletMatchesLedger,
  createWallet,
  db,
  startApp,
  walletRow,
  type RunningApp,
} from '../support/harness';

/** Keeps the repository's prototype methods and replaces only the given ones. */
function override<T extends object>(target: T, methods: Partial<T>): T {
  return Object.assign(Object.create(target) as T, methods);
}

type FailurePoint = 'after_ledger' | 'outbox' | 'inbox_mark';

/** Real PostgreSQL unit of work whose repositories blow up at a chosen point, after earlier writes. */
class FaultyUnitOfWork implements UnitOfWork {
  constructor(
    private readonly inner: UnitOfWork,
    private readonly failAt: FailurePoint,
  ) {}

  transactional<T>(work: (repositories: TransactionalRepositories) => Promise<T>): Promise<T> {
    return this.inner.transactional((repositories) => work(this.sabotage(repositories)));
  }

  read<T>(work: (repositories: TransactionalRepositories) => Promise<T>): Promise<T> {
    return this.inner.read(work);
  }

  private sabotage(repositories: TransactionalRepositories): TransactionalRepositories {
    const boom = () => {
      throw new Error(`injected failure at ${this.failAt}`);
    };
    return {
      ...repositories,
      ledger: override(repositories.ledger, {
        insert: async (entry) => {
          await repositories.ledger.insert(entry);
          if (this.failAt === 'after_ledger') boom();
        },
      }),
      outbox: override(repositories.outbox, {
        insert: async (messages) => {
          if (this.failAt === 'outbox') boom();
          await repositories.outbox.insert(messages);
        },
      }),
      inbox: override(repositories.inbox, {
        markProcessed: async (message) => {
          if (this.failAt === 'inbox_mark') boom();
          await repositories.inbox.markProcessed(message);
        },
      }),
    };
  }
}

let api: RunningApp;
const wallets: string[] = [];

function useCaseWith(uow: UnitOfWork): SubmitWagerTransactionUseCase {
  const get = <T>(token: unknown) => api.app.get(token as never) as T;
  return new SubmitWagerTransactionUseCase(
    uow,
    get<WagerProcessor>(WagerProcessor),
    get<OutcomeRecorder>(OutcomeRecorder),
    get(REFERENCE_RETRY_POLICY),
    get(CLOCK),
    get(ID_GENERATOR),
    get(METRICS),
    get(APP_LOGGER),
  );
}

beforeAll(async () => {
  api = await startApp();
});

afterAll(async () => {
  await assertWalletMatchesLedger(wallets);
  await api.close();
});

describe('wallet, transaction, ledger, inbox and outbox commit or roll back together', () => {
  test.each<FailurePoint>(['after_ledger', 'outbox', 'inbox_mark'])('failure at %s leaves no trace', async (failAt) => {
    const wallet = await createWallet(api.url, '100.00');
    wallets.push(wallet.id);
    const realUow = api.app.get(UNIT_OF_WORK as never) as UnitOfWork;
    const externalTransactionId = `atomic-${crypto.randomUUID()}`;
    const messageId = `msg-${crypto.randomUUID()}`;
    const command = {
      idempotencyKey: `provider-a:${externalTransactionId}`,
      providerId: 'provider-a',
      externalTransactionId,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: 'round-1',
      gameId: 'game',
      kind: WagerTransactionKind.Bet,
      money: { amount: '40.00', currency: 'BRL' },
    };
    const options = {
      channel: 'sqs' as const,
      correlationId: 'atomicity',
      inbox: { consumerName: 'atomicity-test', messageId, payloadHash: 'f'.repeat(64) },
    };
    const outboxBefore = await db()`select count(*)::int as n from outbox_messages`;

    await expect(useCaseWith(new FaultyUnitOfWork(realUow, failAt)).execute(command, options)).rejects.toThrow(
      'injected failure',
    );

    expect(await walletRow(wallet.id)).toEqual({ balance: '100.00', version: 1 });
    const [tx] = await db()`select count(*)::int as n from wager_transactions where external_transaction_id = ${externalTransactionId}`;
    expect(Number(tx.n)).toBe(0);
    const [ledger] = await db()`select count(*)::int as n from wallet_ledger_entries where wallet_id = ${wallet.id}`;
    expect(Number(ledger.n)).toBe(1); // only the opening credit
    const [inbox] = await db()`select count(*)::int as n from inbox_messages where message_id = ${messageId}`;
    expect(Number(inbox.n)).toBe(0);
    const outboxAfter = await db()`select count(*)::int as n from outbox_messages`;
    expect(Number(outboxAfter[0].n)).toBe(Number(outboxBefore[0].n));

    // The redelivery with a healthy unit of work applies it exactly once.
    const healthy = useCaseWith(realUow);
    const result = await healthy.execute(command, options);
    expect(String(result.type === 'RESULT' ? result.result.status : result.type)).toBe('PROCESSED');
    expect((await healthy.execute(command, options)).type).toBe('DUPLICATE_MESSAGE');
    expect(await walletRow(wallet.id)).toEqual({ balance: '60.00', version: 2 });
    const transactionId = result.type === 'RESULT' ? result.result.transactionId : '';
    const events = await db()`select event_type from outbox_messages
                               where payload->'data'->>'transactionId' = ${transactionId}`;
    expect(events.map((row: { event_type: string }) => row.event_type).sort()).toEqual([
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
  });
});

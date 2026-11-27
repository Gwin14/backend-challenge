import type {
  TransactionalRepositories,
  UnitOfWork,
} from '../../src/application/ports/repositories';
import type { AppLogger, Metrics } from '../../src/application/ports/system';
import type { WalletLedgerEntry } from '../../src/domain/ledger/wallet-ledger-entry';
import type { InboxMessage } from '../../src/domain/messaging/inbox-message';
import type { OutboxMessage } from '../../src/domain/messaging/outbox-message';
import { Money } from '../../src/domain/money/money';
import type { WagerTransaction } from '../../src/domain/wagering/wager-transaction';
import type { Wallet } from '../../src/domain/wallet/wallet';

/**
 * Sequential, in-memory unit of work used ONLY by unit tests of application logic (idempotency
 * replay/conflict decisions). Every concurrency/persistence guarantee is tested against real
 * PostgreSQL and SQS in test/integration and test/concurrency.
 */
export class InMemoryUnitOfWork implements UnitOfWork {
  readonly wallets = new Map<string, Wallet>();
  readonly transactions = new Map<string, WagerTransaction>();
  readonly ledger: WalletLedgerEntry[] = [];
  readonly inbox = new Map<string, InboxMessage>();
  readonly outbox: OutboxMessage[] = [];

  async transactional<T>(work: (repositories: TransactionalRepositories) => Promise<T>): Promise<T> {
    return work(this.repositories());
  }

  async read<T>(work: (repositories: TransactionalRepositories) => Promise<T>): Promise<T> {
    return work(this.repositories());
  }

  private repositories(): TransactionalRepositories {
    const find = (predicate: (t: WagerTransaction) => boolean) => [...this.transactions.values()].find(predicate);
    return {
      wallets: {
        findById: async (id) => this.wallets.get(id),
        lockById: async (id) => ({ wallet: this.wallets.get(id), waitMs: 0 }),
        insert: async (wallet) => void this.wallets.set(wallet.id, wallet),
        saveMovement: async (wallet) => void this.wallets.set(wallet.id, wallet),
      },
      transactions: {
        findById: async (id) => this.transactions.get(id),
        lockById: async (id) => this.transactions.get(id),
        findByIdempotencyKey: async (key) => find((t) => t.idempotencyKey === key),
        findByProviderExternalId: async (provider, external) =>
          find((t) => t.providerId === provider && t.externalTransactionId === external),
        insert: async (transaction) => void this.transactions.set(transaction.id, transaction),
        update: async (transaction) => void this.transactions.set(transaction.id, transaction),
        isReversed: async (id) =>
          [...this.transactions.values()].some((t) => t.referenceTransactionId === id && t.isReversal()),
        findDuePendingReferences: async () => [],
        expediteDependents: async () => 0,
      },
      ledger: {
        insert: async (entry) => void this.ledger.push(entry),
        page: async () => ({ items: [], nextAfterVersion: undefined }),
        totals: async (walletId, currency) => ({
          credits: Money.zero(currency),
          debits: Money.zero(currency),
          entries: this.ledger.filter((e) => e.walletId === walletId).length,
        }),
      },
      inbox: {
        tryInsert: async (message) => {
          const key = `${message.consumerName}/${message.messageId}`;
          if (this.inbox.has(key)) return false;
          this.inbox.set(key, message);
          return true;
        },
        find: async (consumer, id) => this.inbox.get(`${consumer}/${id}`),
        markProcessed: async () => undefined,
      },
      outbox: {
        insert: async (messages) => void this.outbox.push(...messages),
        claimDue: async () => [],
        markPublished: async () => undefined,
        saveRetry: async () => undefined,
        stats: async () => ({ pending: 0, oldestPendingAt: undefined }),
      },
    };
  }
}

export const silentLogger: AppLogger = { debug() {}, info() {}, warn() {}, error() {} };

export const noopMetrics: Metrics = {
  transactionOutcome() {},
  duplicateDetected() {},
  idempotencyConflict() {},
  retry() {},
  lockConflict() {},
  lockWait() {},
  processingDuration() {},
  sqsMessage() {},
  deadLettered() {},
  outboxPublished() {},
  outboxPublishFailed() {},
  outboxState() {},
  pendingReferenceAttempt() {},
  reconciliation() {},
};

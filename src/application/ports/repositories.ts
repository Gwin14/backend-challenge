import type { WalletLedgerEntry } from '../../domain/ledger/wallet-ledger-entry';
import type { InboxMessage } from '../../domain/messaging/inbox-message';
import type { OutboxMessage } from '../../domain/messaging/outbox-message';
import type { Money } from '../../domain/money/money';
import type { WagerTransaction, WagerTransactionStatus } from '../../domain/wagering/wager-transaction';
import type { Wallet } from '../../domain/wallet/wallet';

export interface LockedWallet {
  wallet: Wallet | undefined;
  /** Time spent waiting for the row lock (contention signal). */
  waitMs: number;
}

export interface WalletRepository {
  findById(id: string): Promise<Wallet | undefined>;
  /** `SELECT … FOR UPDATE` — serialises every balance change of this wallet across all instances. */
  lockById(id: string): Promise<LockedWallet>;
  insert(wallet: Wallet): Promise<void>;
  /**
   * Persists a balance movement. Conditional on `expectedVersion` (defense in depth on top of the row
   * lock): throws `ConcurrencyConflictError` when no row matched.
   */
  saveMovement(wallet: Wallet, expectedVersion: number): Promise<void>;
}

export interface DuePendingReference {
  id: string;
  walletId: string;
}

export interface WagerTransactionRepository {
  findById(id: string): Promise<WagerTransaction | undefined>;
  /** Row lock on the transaction. Callers must already hold the wallet lock (lock order: wallet → transaction). */
  lockById(id: string): Promise<WagerTransaction | undefined>;
  findByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | undefined>;
  findByProviderExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined>;
  insert(transaction: WagerTransaction): Promise<void>;
  /** Updates a non-terminal row. Throws `ConcurrencyConflictError` if the stored status is not `expectedStatus`. */
  update(transaction: WagerTransaction, expectedStatus: WagerTransactionStatus): Promise<void>;
  /** True if a PROCESSED REFUND/ROLLBACK already points at `transactionId`. */
  isReversed(transactionId: string): Promise<boolean>;
  findDuePendingReferences(now: Date, limit: number): Promise<DuePendingReference[]>;
  /** Pulls forward the next attempt of same-wallet transactions waiting on (providerId, externalTransactionId). */
  expediteDependents(walletId: string, providerId: string, externalTransactionId: string, now: Date): Promise<number>;
}

export interface LedgerPage {
  items: WalletLedgerEntry[];
  /** Wallet version of the last item when more items exist. */
  nextAfterVersion: number | undefined;
}

export interface LedgerTotals {
  credits: Money;
  debits: Money;
  entries: number;
}

export interface LedgerRepository {
  insert(entry: WalletLedgerEntry): Promise<void>;
  page(walletId: string, afterVersion: number, limit: number): Promise<LedgerPage>;
  totals(walletId: string, currency: string): Promise<LedgerTotals>;
}

export interface InboxRepository {
  /** `INSERT … ON CONFLICT DO NOTHING`. False when the message was already recorded. */
  tryInsert(message: InboxMessage): Promise<boolean>;
  find(consumerName: string, messageId: string): Promise<InboxMessage | undefined>;
  markProcessed(message: InboxMessage): Promise<void>;
}

export interface OutboxStats {
  pending: number;
  oldestPendingAt: Date | undefined;
}

export interface OutboxRepository {
  insert(messages: OutboxMessage[]): Promise<void>;
  /**
   * Claims due messages with `FOR UPDATE SKIP LOCKED`: concurrent publishers never pick the same row
   * while its claim (the surrounding transaction) is alive. A crash releases the claim automatically.
   */
  claimDue(now: Date, limit: number): Promise<OutboxMessage[]>;
  markPublished(messages: OutboxMessage[]): Promise<void>;
  saveRetry(messages: OutboxMessage[], lastError: string): Promise<void>;
  stats(): Promise<OutboxStats>;
}

export interface TransactionalRepositories {
  wallets: WalletRepository;
  transactions: WagerTransactionRepository;
  ledger: LedgerRepository;
  inbox: InboxRepository;
  outbox: OutboxRepository;
}

export interface UnitOfWork {
  /**
   * Runs `work` inside one SQL transaction (READ COMMITTED + explicit row locks).
   * Everything written through the given repositories commits or rolls back together.
   * Database failures are translated into `ConcurrencyConflictError` / `TransientInfrastructureError`.
   */
  transactional<T>(work: (repositories: TransactionalRepositories) => Promise<T>): Promise<T>;
  /** Read-only access outside an explicit transaction. */
  read<T>(work: (repositories: TransactionalRepositories) => Promise<T>): Promise<T>;
}

export const UNIT_OF_WORK = Symbol('UnitOfWork');

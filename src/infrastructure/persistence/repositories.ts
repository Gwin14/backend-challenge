import { LockMode, type EntityManager } from '@mikro-orm/postgresql';
import { ConcurrencyConflictError } from '../../application/errors';
import type {
  DuePendingReference,
  InboxRepository,
  LedgerPage,
  LedgerRepository,
  LedgerTotals,
  LockedWallet,
  OutboxRepository,
  OutboxStats,
  TransactionalRepositories,
  WagerTransactionRepository,
  WalletRepository,
} from '../../application/ports/repositories';
import type { WalletLedgerEntry } from '../../domain/ledger/wallet-ledger-entry';
import type { InboxMessage } from '../../domain/messaging/inbox-message';
import type { OutboxMessage } from '../../domain/messaging/outbox-message';
import { Money } from '../../domain/money/money';
import {
  WagerTransactionKind,
  WagerTransactionStatus,
  type WagerTransaction,
} from '../../domain/wagering/wager-transaction';
import type { Wallet } from '../../domain/wallet/wallet';
import {
  InboxMessageRecord,
  LedgerEntryRecord,
  OutboxMessageRecord,
  WagerTransactionRecord,
  WalletRecord,
} from './entities';
import {
  InboxMessageMapper,
  LedgerEntryMapper,
  OutboxMessageMapper,
  WagerTransactionMapper,
  WalletMapper,
  type OutboxRow,
} from './mappers';

/**
 * Every read bypasses the identity map (`disableIdentityMap`): inside a transaction that just waited on
 * a row lock we must see the row as committed by the previous lock holder, never a cached copy.
 * Writes are explicit (`em.insert` / conditional `nativeUpdate` / native SQL) so their order and their
 * WHERE guards are visible — see ARCHITECTURE.md §"Why not flush()".
 */
const FRESH = { disableIdentityMap: true } as const;

class MikroOrmWalletRepository implements WalletRepository {
  constructor(private readonly em: EntityManager) {}

  async findById(id: string): Promise<Wallet | undefined> {
    const record = await this.em.findOne(WalletRecord, { id }, FRESH);
    return record ? WalletMapper.toDomain(record) : undefined;
  }

  async lockById(id: string): Promise<LockedWallet> {
    const startedAt = performance.now();
    const record = await this.em.findOne(WalletRecord, { id }, { ...FRESH, lockMode: LockMode.PESSIMISTIC_WRITE });
    return { wallet: record ? WalletMapper.toDomain(record) : undefined, waitMs: performance.now() - startedAt };
  }

  async insert(wallet: Wallet): Promise<void> {
    await this.em.insert(WalletRecord, WalletMapper.toRecord(wallet));
  }

  async saveMovement(wallet: Wallet, expectedVersion: number): Promise<void> {
    const affected = await this.em.nativeUpdate(
      WalletRecord,
      { id: wallet.id, version: expectedVersion },
      { balanceAmount: wallet.balance.toString(), version: wallet.version, updatedAt: wallet.updatedAt },
    );
    if (affected !== 1) {
      throw new ConcurrencyConflictError('version_conflict', 'wallets.version');
    }
  }
}

class MikroOrmWagerTransactionRepository implements WagerTransactionRepository {
  constructor(private readonly em: EntityManager) {}

  async findById(id: string): Promise<WagerTransaction | undefined> {
    return this.one({ id });
  }

  async lockById(id: string): Promise<WagerTransaction | undefined> {
    const record = await this.em.findOne(
      WagerTransactionRecord,
      { id },
      { ...FRESH, lockMode: LockMode.PESSIMISTIC_WRITE },
    );
    return record ? WagerTransactionMapper.toDomain(record) : undefined;
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | undefined> {
    return this.one({ idempotencyKey });
  }

  async findByProviderExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined> {
    return this.one({ providerId, externalTransactionId });
  }

  async insert(transaction: WagerTransaction): Promise<void> {
    await this.em.insert(WagerTransactionRecord, WagerTransactionMapper.toRecord(transaction));
  }

  async update(transaction: WagerTransaction, expectedStatus: WagerTransactionStatus): Promise<void> {
    const affected = await this.em.nativeUpdate(
      WagerTransactionRecord,
      { id: transaction.id, status: expectedStatus },
      WagerTransactionMapper.toLifecycle(transaction),
    );
    if (affected !== 1) {
      throw new ConcurrencyConflictError('version_conflict', 'wager_transactions.status');
    }
  }

  async isReversed(transactionId: string): Promise<boolean> {
    const count = await this.em.count(WagerTransactionRecord, {
      referenceTransactionId: transactionId,
      status: WagerTransactionStatus.Processed,
      kind: { $in: [WagerTransactionKind.Refund, WagerTransactionKind.Rollback] },
    });
    return count > 0;
  }

  async findDuePendingReferences(now: Date, limit: number): Promise<DuePendingReference[]> {
    const rows = await this.em.execute<Array<{ id: string; wallet_id: string }>>(
      `select id, wallet_id
         from wager_transactions
        where status = 'PENDING_REFERENCE' and next_reference_attempt_at <= ?
        order by next_reference_attempt_at
        limit ?`,
      [now, limit],
    );
    return rows.map((row) => ({ id: row.id, walletId: row.wallet_id }));
  }

  async expediteDependents(walletId: string, providerId: string, externalTransactionId: string, now: Date): Promise<number> {
    return this.em.nativeUpdate(
      WagerTransactionRecord,
      {
        walletId,
        providerId,
        referenceExternalTransactionId: externalTransactionId,
        status: WagerTransactionStatus.PendingReference,
        nextReferenceAttemptAt: { $gt: now },
      },
      { nextReferenceAttemptAt: now },
    );
  }

  private async one(where: Partial<WagerTransactionRecord>): Promise<WagerTransaction | undefined> {
    const record = await this.em.findOne(WagerTransactionRecord, where, FRESH);
    return record ? WagerTransactionMapper.toDomain(record) : undefined;
  }
}

class MikroOrmLedgerRepository implements LedgerRepository {
  constructor(private readonly em: EntityManager) {}

  async insert(entry: WalletLedgerEntry): Promise<void> {
    await this.em.insert(LedgerEntryRecord, LedgerEntryMapper.toRecord(entry));
  }

  async page(walletId: string, afterVersion: number, limit: number): Promise<LedgerPage> {
    const records = await this.em.find(
      LedgerEntryRecord,
      { walletId, walletVersion: { $gt: afterVersion } },
      { ...FRESH, orderBy: { walletVersion: 'asc' }, limit: limit + 1 },
    );
    const items = records.slice(0, limit).map((record) => LedgerEntryMapper.toDomain(record));
    const last = items.at(-1);
    return { items, nextAfterVersion: records.length > limit && last ? last.walletVersion : undefined };
  }

  async totals(walletId: string, currency: string): Promise<LedgerTotals> {
    // SUM over numeric is exact; cast to text so no float conversion happens in the driver.
    const [row] = await this.em.execute<Array<{ credits: string; debits: string; entries: number | string }>>(
      `select coalesce(sum(amount) filter (where direction = 'CREDIT'), 0)::text as credits,
              coalesce(sum(amount) filter (where direction = 'DEBIT'), 0)::text  as debits,
              count(*)::int as entries
         from wallet_ledger_entries
        where wallet_id = ?`,
      [walletId],
    );
    return {
      credits: Money.fromTrusted(row?.credits ?? '0', currency),
      debits: Money.fromTrusted(row?.debits ?? '0', currency),
      entries: Number(row?.entries ?? 0),
    };
  }
}

class MikroOrmInboxRepository implements InboxRepository {
  constructor(private readonly em: EntityManager) {}

  async tryInsert(message: InboxMessage): Promise<boolean> {
    const rows = await this.em.execute<Array<{ message_id: string }>>(
      `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
       values (?, ?, ?, ?, null)
       on conflict (consumer_name, message_id) do nothing
       returning message_id`,
      [message.consumerName, message.messageId, message.payloadHash, message.receivedAt],
    );
    return rows.length === 1;
  }

  async find(consumerName: string, messageId: string): Promise<InboxMessage | undefined> {
    const record = await this.em.findOne(InboxMessageRecord, { consumerName, messageId }, FRESH);
    return record ? InboxMessageMapper.toDomain(record) : undefined;
  }

  async markProcessed(message: InboxMessage): Promise<void> {
    if (!message.processedAt) {
      return;
    }
    await this.em.nativeUpdate(
      InboxMessageRecord,
      { consumerName: message.consumerName, messageId: message.messageId, processedAt: null },
      { processedAt: message.processedAt },
    );
  }
}

class MikroOrmOutboxRepository implements OutboxRepository {
  constructor(private readonly em: EntityManager) {}

  async insert(messages: OutboxMessage[]): Promise<void> {
    if (messages.length === 0) {
      return;
    }
    await this.em.insertMany(
      OutboxMessageRecord,
      messages.map((message) => OutboxMessageMapper.toRecord(message)),
    );
  }

  async claimDue(now: Date, limit: number): Promise<OutboxMessage[]> {
    const rows = await this.em.execute<OutboxRow[]>(
      `select id, aggregate_id, event_type, payload, occurred_at, attempts, next_attempt_at, published_at
         from outbox_messages
        where published_at is null and next_attempt_at <= ?
        order by occurred_at, id
        limit ?
        for update skip locked`,
      [now, limit],
    );
    return rows.map((row) => OutboxMessageMapper.fromRow(row));
  }

  async markPublished(messages: OutboxMessage[]): Promise<void> {
    for (const message of messages) {
      await this.em.nativeUpdate(
        OutboxMessageRecord,
        { id: message.id, publishedAt: null },
        { publishedAt: message.publishedAt ?? null, nextAttemptAt: null, lastError: null },
      );
    }
  }

  async saveRetry(messages: OutboxMessage[], lastError: string): Promise<void> {
    for (const message of messages) {
      await this.em.nativeUpdate(
        OutboxMessageRecord,
        { id: message.id, publishedAt: null },
        { attempts: message.attempts, nextAttemptAt: message.nextAttemptAt ?? null, lastError: lastError.slice(0, 1000) },
      );
    }
  }

  async stats(): Promise<OutboxStats> {
    const [row] = await this.em.execute<Array<{ pending: number | string; oldest: Date | string | null }>>(
      `select count(*)::int as pending, min(occurred_at) as oldest
         from outbox_messages
        where published_at is null`,
    );
    const oldest = row?.oldest;
    return {
      pending: Number(row?.pending ?? 0),
      oldestPendingAt: oldest == null ? undefined : oldest instanceof Date ? oldest : new Date(oldest),
    };
  }
}

export function createRepositories(em: EntityManager): TransactionalRepositories {
  return {
    wallets: new MikroOrmWalletRepository(em),
    transactions: new MikroOrmWagerTransactionRepository(em),
    ledger: new MikroOrmLedgerRepository(em),
    inbox: new MikroOrmInboxRepository(em),
    outbox: new MikroOrmOutboxRepository(em),
  };
}

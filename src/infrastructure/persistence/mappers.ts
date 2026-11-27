import { LedgerDirection, WalletLedgerEntry } from '../../domain/ledger/wallet-ledger-entry';
import { InboxMessage } from '../../domain/messaging/inbox-message';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import { Money } from '../../domain/money/money';
import type { FailureCode } from '../../domain/wagering/failure-code';
import {
  WagerTransaction,
  type WagerTransactionKind,
  type WagerTransactionStatus,
} from '../../domain/wagering/wager-transaction';
import { Wallet } from '../../domain/wallet/wallet';
import type {
  InboxMessageRecord,
  LedgerEntryRecord,
  OutboxMessageRecord,
  WagerTransactionRecord,
  WalletRecord,
} from './entities';

/** Database decimals come back as strings ("975.00"); `Money.fromTrusted` keeps them exact. */
const money = (amount: string, currency: string): Money => Money.fromTrusted(amount, currency.trim());

export const WalletMapper = {
  toDomain(record: WalletRecord): Wallet {
    return Wallet.rehydrate({
      id: record.id,
      playerId: record.playerId,
      currency: record.currency.trim(),
      balance: money(record.balanceAmount, record.currency),
      version: record.version,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
  },
  toRecord(wallet: Wallet): WalletRecord {
    return {
      id: wallet.id,
      playerId: wallet.playerId,
      currency: wallet.currency,
      balanceAmount: wallet.balance.toString(),
      version: wallet.version,
      createdAt: wallet.createdAt,
      updatedAt: wallet.updatedAt,
    };
  },
};

export const WagerTransactionMapper = {
  toDomain(record: WagerTransactionRecord): WagerTransaction {
    const observedBalance =
      record.observedBalanceAmount != null && record.observedBalanceCurrency != null
        ? money(record.observedBalanceAmount, record.observedBalanceCurrency)
        : undefined;
    return WagerTransaction.rehydrate({
      id: record.id,
      providerId: record.providerId,
      externalTransactionId: record.externalTransactionId,
      idempotencyKey: record.idempotencyKey,
      payloadHash: record.payloadHash,
      walletId: record.walletId,
      playerId: record.playerId,
      roundId: record.roundId,
      gameId: record.gameId,
      kind: record.kind as WagerTransactionKind,
      money: money(record.amount, record.currency),
      ...(record.referenceExternalTransactionId != null
        ? { referenceExternalTransactionId: record.referenceExternalTransactionId }
        : {}),
      createdAt: record.createdAt,
      status: record.status as WagerTransactionStatus,
      ...(record.referenceTransactionId != null ? { referenceTransactionId: record.referenceTransactionId } : {}),
      ...(record.failureCode != null ? { failureCode: record.failureCode as FailureCode } : {}),
      ...(record.processedAt != null ? { processedAt: record.processedAt } : {}),
      ...(observedBalance ? { observedBalance } : {}),
      referenceAttempts: record.referenceAttempts,
      ...(record.nextReferenceAttemptAt != null ? { nextReferenceAttemptAt: record.nextReferenceAttemptAt } : {}),
      updatedAt: record.updatedAt,
    });
  },
  /** Mutable lifecycle columns (what an UPDATE may touch). */
  toLifecycle(transaction: WagerTransaction): Partial<WagerTransactionRecord> {
    return {
      status: transaction.status,
      referenceTransactionId: transaction.referenceTransactionId ?? null,
      failureCode: transaction.failureCode ?? null,
      observedBalanceAmount: transaction.observedBalance?.toString() ?? null,
      observedBalanceCurrency: transaction.observedBalance?.currency ?? null,
      referenceAttempts: transaction.referenceAttempts,
      nextReferenceAttemptAt: transaction.nextReferenceAttemptAt ?? null,
      updatedAt: transaction.updatedAt,
      processedAt: transaction.processedAt ?? null,
    };
  },
  toRecord(transaction: WagerTransaction): WagerTransactionRecord {
    return {
      id: transaction.id,
      providerId: transaction.providerId,
      externalTransactionId: transaction.externalTransactionId,
      idempotencyKey: transaction.idempotencyKey,
      payloadHash: transaction.payloadHash,
      walletId: transaction.walletId,
      playerId: transaction.playerId,
      roundId: transaction.roundId,
      gameId: transaction.gameId,
      kind: transaction.kind,
      amount: transaction.money.toString(),
      currency: transaction.money.currency,
      referenceExternalTransactionId: transaction.referenceExternalTransactionId ?? null,
      createdAt: transaction.createdAt,
      ...(WagerTransactionMapper.toLifecycle(transaction) as Required<
        Pick<WagerTransactionRecord, 'status' | 'referenceAttempts' | 'updatedAt'>
      >),
    };
  },
};

export const LedgerEntryMapper = {
  toDomain(record: LedgerEntryRecord): WalletLedgerEntry {
    return WalletLedgerEntry.rehydrate({
      id: record.id,
      walletId: record.walletId,
      transactionId: record.transactionId,
      direction: record.direction as LedgerDirection,
      money: money(record.amount, record.currency),
      balanceBefore: money(record.balanceBeforeAmount, record.currency),
      balanceAfter: money(record.balanceAfterAmount, record.currency),
      walletVersion: record.walletVersion,
      createdAt: record.createdAt,
    });
  },
  toRecord(entry: WalletLedgerEntry): LedgerEntryRecord {
    return {
      id: entry.id,
      walletId: entry.walletId,
      transactionId: entry.transactionId,
      direction: entry.direction,
      amount: entry.money.toString(),
      currency: entry.money.currency,
      balanceBeforeAmount: entry.balanceBefore.toString(),
      balanceAfterAmount: entry.balanceAfter.toString(),
      walletVersion: entry.walletVersion,
      createdAt: entry.createdAt,
    };
  },
};

export const InboxMessageMapper = {
  toDomain(record: InboxMessageRecord): InboxMessage {
    return InboxMessage.rehydrate({
      consumerName: record.consumerName,
      messageId: record.messageId,
      payloadHash: record.payloadHash,
      receivedAt: record.receivedAt,
      ...(record.processedAt != null ? { processedAt: record.processedAt } : {}),
    });
  },
};

/** Raw row shape of `outbox_messages` (used by the SKIP LOCKED native query). */
export interface OutboxRow {
  id: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown> | string;
  occurred_at: Date | string;
  attempts: number;
  next_attempt_at: Date | string | null;
  published_at: Date | string | null;
}

const toDate = (value: Date | string): Date => (value instanceof Date ? value : new Date(value));

export const OutboxMessageMapper = {
  fromRow(row: OutboxRow): OutboxMessage {
    return OutboxMessage.rehydrate({
      id: row.id,
      aggregateId: row.aggregate_id,
      eventType: row.event_type,
      payload: typeof row.payload === 'string' ? (JSON.parse(row.payload) as Record<string, unknown>) : row.payload,
      occurredAt: toDate(row.occurred_at),
      attempts: row.attempts,
      ...(row.next_attempt_at != null ? { nextAttemptAt: toDate(row.next_attempt_at) } : {}),
      ...(row.published_at != null ? { publishedAt: toDate(row.published_at) } : {}),
    });
  },
  toRecord(message: OutboxMessage): OutboxMessageRecord {
    return {
      id: message.id,
      aggregateId: message.aggregateId,
      eventType: message.eventType,
      payload: { ...message.payload },
      occurredAt: message.occurredAt,
      attempts: message.attempts,
      nextAttemptAt: message.nextAttemptAt ?? null,
      publishedAt: message.publishedAt ?? null,
      lastError: null,
    };
  },
};

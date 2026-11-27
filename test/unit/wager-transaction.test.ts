import { describe, expect, test } from 'bun:test';
import { LedgerDirection } from '../../src/domain/ledger/wallet-ledger-entry';
import { DomainValidationError, InvalidTransactionStateError } from '../../src/domain/shared/domain-error';
import { FailureCode } from '../../src/domain/wagering/failure-code';
import { ReferenceRetryPolicy } from '../../src/domain/wagering/reference-retry-policy';
import {
  INTERNAL_PROVIDER_ID,
  WagerTransaction,
  WagerTransactionStatus,
} from '../../src/domain/wagering/wager-transaction';
import { brl, Kind, policy, T0, wager } from '../support/domain-fixtures';

describe('WagerTransaction.create', () => {
  test('is born PENDING', () => {
    const bet = wager(Kind.Bet, '10.00');
    expect(bet.status).toBe(WagerTransactionStatus.Pending);
    expect(bet.isTerminal()).toBe(false);
  });

  test('REFUND and ROLLBACK require a reference; BET cannot have one', () => {
    expect(() => wager(Kind.Refund, '10.00')).toThrow(DomainValidationError);
    expect(() => wager(Kind.Rollback, '10.00')).toThrow(DomainValidationError);
    expect(() => wager(Kind.Bet, '10.00', { referenceExternalTransactionId: 'x' })).toThrow(DomainValidationError);
    expect(wager(Kind.Refund, '10.00', { referenceExternalTransactionId: 'bet-1' }).requiresReference()).toBe(true);
    expect(wager(Kind.Win, '10.00', { referenceExternalTransactionId: 'bet-1' }).requiresReference()).toBe(false);
  });

  test('OPENING and the internal provider namespace cannot be submitted', () => {
    expect(() => wager(Kind.Opening, '10.00')).toThrow(DomainValidationError);
    expect(() => wager(Kind.Bet, '10.00', { providerId: INTERNAL_PROVIDER_ID })).toThrow(DomainValidationError);
  });

  test('amounts must be positive (LOSS may be zero)', () => {
    expect(() => wager(Kind.Bet, '0')).toThrow(DomainValidationError);
    expect(() => wager(Kind.Win, '0.00')).toThrow(DomainValidationError);
    expect(wager(Kind.Loss, '0').affectsBalance()).toBe(false);
  });

  test('cannot reference itself', () => {
    expect(() =>
      wager(Kind.Rollback, '1.00', { externalTransactionId: 'same', referenceExternalTransactionId: 'same' }),
    ).toThrow(DomainValidationError);
  });

  test('matchesPayload compares the payload hash (same key + other payload = conflict)', () => {
    const bet = wager(Kind.Bet, '10.00', { payloadHash: 'b'.repeat(64) });
    expect(bet.matchesPayload('b'.repeat(64))).toBe(true);
    expect(bet.matchesPayload('c'.repeat(64))).toBe(false);
  });
});

describe('WagerTransaction transitions', () => {
  test('PROCESSED, REJECTED and FAILED are terminal', () => {
    const processed = wager(Kind.Bet, '1.00');
    processed.markProcessed(undefined, T0, brl('9.00'));
    expect(processed.isTerminal()).toBe(true);
    expect(() => processed.reject(FailureCode.InsufficientFunds, T0, brl('0'))).toThrow(InvalidTransactionStateError);
    expect(() => processed.fail(FailureCode.ProcessingError, T0)).toThrow(InvalidTransactionStateError);
    expect(() => processed.markProcessed(undefined, T0, brl('0'))).toThrow(InvalidTransactionStateError);

    const rejected = wager(Kind.Bet, '1.00');
    rejected.reject(FailureCode.InsufficientFunds, T0, brl('0'));
    expect(rejected.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(() => rejected.markProcessed(undefined, T0, brl('0'))).toThrow(InvalidTransactionStateError);

    const failed = wager(Kind.Bet, '1.00');
    failed.fail(FailureCode.ProcessingError, T0);
    expect(() => failed.reject(FailureCode.InsufficientFunds, T0, brl('0'))).toThrow(InvalidTransactionStateError);
  });

  test('PENDING → PENDING_REFERENCE → retries with exponential backoff → EXHAUSTED', () => {
    const rollback = wager(Kind.Rollback, '5.00', { referenceExternalTransactionId: 'bet-x' });
    rollback.markPendingReference(T0, policy, brl('100.00'));
    expect(rollback.status).toBe(WagerTransactionStatus.PendingReference);
    expect(rollback.nextReferenceAttemptAt?.getTime()).toBe(T0.getTime() + 1_000);
    expect(() => rollback.markPendingReference(T0, policy, brl('1'))).toThrow(InvalidTransactionStateError);

    expect(rollback.registerReferenceMiss(T0, policy)).toBe('RESCHEDULED');
    expect(rollback.nextReferenceAttemptAt?.getTime()).toBe(T0.getTime() + 2_000);
    expect(rollback.registerReferenceMiss(T0, policy)).toBe('RESCHEDULED');
    expect(rollback.nextReferenceAttemptAt?.getTime()).toBe(T0.getTime() + 4_000);
    expect(rollback.registerReferenceMiss(T0, policy)).toBe('EXHAUSTED');
    expect(rollback.referenceAttempts).toBe(3);

    rollback.reject(FailureCode.ReferenceNotFound, T0, brl('100.00'));
    expect(rollback.status).toBe(WagerTransactionStatus.Rejected);
    expect(rollback.nextReferenceAttemptAt).toBeUndefined();
  });

  test('a transaction without reference cannot wait for one', () => {
    expect(() => wager(Kind.Bet, '1.00').markPendingReference(T0, policy, brl('1'))).toThrow(InvalidTransactionStateError);
  });

  test('rehydrate keeps the persisted state verbatim', () => {
    const original = wager(Kind.Bet, '1.00');
    original.markProcessed(undefined, T0, brl('9.00'));
    const copy = WagerTransaction.rehydrate({
      id: original.id,
      providerId: original.providerId,
      externalTransactionId: original.externalTransactionId,
      idempotencyKey: original.idempotencyKey,
      payloadHash: original.payloadHash,
      walletId: original.walletId,
      playerId: original.playerId,
      roundId: original.roundId,
      gameId: original.gameId,
      kind: original.kind,
      money: original.money,
      createdAt: original.createdAt,
      status: original.status,
      processedAt: T0,
      observedBalance: brl('9.00'),
      referenceAttempts: 0,
      updatedAt: T0,
    });
    expect(copy.status).toBe(WagerTransactionStatus.Processed);
    expect(copy.observedBalance?.toString()).toBe('9.00');
  });
});

describe('ledgerDirectionFor', () => {
  test('BET debits, WIN/REFUND credit, LOSS has no entry', () => {
    expect(wager(Kind.Bet, '1').ledgerDirectionFor()).toBe(LedgerDirection.Debit);
    expect(wager(Kind.Win, '1').ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    expect(wager(Kind.Refund, '1', { referenceExternalTransactionId: 'b' }).ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    expect(() => wager(Kind.Loss, '1').ledgerDirectionFor()).toThrow(InvalidTransactionStateError);
  });

  test('ROLLBACK is the inverse of its reference', () => {
    const rollback = wager(Kind.Rollback, '1', { referenceExternalTransactionId: 'r' });
    expect(rollback.ledgerDirectionFor(wager(Kind.Bet, '1'))).toBe(LedgerDirection.Credit);
    expect(rollback.ledgerDirectionFor(wager(Kind.Win, '1'))).toBe(LedgerDirection.Debit);
    expect(rollback.ledgerDirectionFor(wager(Kind.Refund, '1', { referenceExternalTransactionId: 'b' }))).toBe(
      LedgerDirection.Debit,
    );
    expect(() => rollback.ledgerDirectionFor()).toThrow(InvalidTransactionStateError);
  });
});

describe('ReferenceRetryPolicy', () => {
  test('doubles up to the cap', () => {
    const p = ReferenceRetryPolicy.of({ maxAttempts: 10, baseDelayMs: 1_000, maxDelayMs: 5_000 });
    expect([0, 1, 2, 3, 4, 50].map((n) => p.delayFor(n))).toEqual([1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);
    expect(p.isExhausted(9)).toBe(false);
    expect(p.isExhausted(10)).toBe(true);
  });

  test('rejects nonsensical configuration', () => {
    expect(() => ReferenceRetryPolicy.of({ maxAttempts: 0, baseDelayMs: 1, maxDelayMs: 1 })).toThrow(DomainValidationError);
    expect(() => ReferenceRetryPolicy.of({ maxAttempts: 1, baseDelayMs: 10, maxDelayMs: 5 })).toThrow(DomainValidationError);
  });
});

import type { WalletLedgerEntry } from '../ledger/wallet-ledger-entry';
import { InsufficientFundsError } from '../shared/domain-error';
import type { Wallet } from '../wallet/wallet';
import { FailureCode } from './failure-code';
import type { ReferenceRetryPolicy } from './reference-retry-policy';
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from './wager-transaction';

export interface ProcessWagerInput {
  /** Wallet loaded under an exclusive lock. */
  wallet: Wallet;
  /** Transaction in PENDING (fresh) or PENDING_REFERENCE (scheduled retry). */
  transaction: WagerTransaction;
  /** Transaction found by (providerId, referenceExternalTransactionId), if any. */
  reference: WagerTransaction | undefined;
  /** True when `reference` already has a PROCESSED REFUND or ROLLBACK pointing at it. */
  referenceAlreadyReversed: boolean;
  /** Id to use for the ledger entry, if one is produced. */
  ledgerEntryId: string;
  now: Date;
  retryPolicy: ReferenceRetryPolicy;
}

export type ProcessingOutcome =
  | { type: 'PROCESSED'; entry: WalletLedgerEntry | undefined }
  | { type: 'REJECTED'; failureCode: FailureCode }
  /** Reference missing for the first time: now PENDING_REFERENCE. */
  | { type: 'PENDING_REFERENCE' }
  /** Still waiting for the reference; next attempt scheduled. */
  | { type: 'REFERENCE_RESCHEDULED' };

/**
 * Applies the business rules of section 7 to one transaction against its wallet.
 *
 * Pure domain logic: mutates the given `Wallet` and `WagerTransaction` and reports what happened.
 * Persisting the result (atomically) is the application layer's job.
 */
export class WagerProcessor {
  process(input: ProcessWagerInput): ProcessingOutcome {
    const { wallet, transaction, now } = input;

    if (transaction.playerId !== wallet.playerId) {
      return this.reject(input, FailureCode.WalletPlayerMismatch);
    }
    if (transaction.money.currency !== wallet.currency) {
      return this.reject(input, FailureCode.CurrencyMismatch);
    }

    let resolvedReference: WagerTransaction | undefined;
    if (transaction.referenceExternalTransactionId !== undefined) {
      const reference = input.reference;
      if (!reference || reference.status === WagerTransactionStatus.PendingReference || reference.status === WagerTransactionStatus.Pending) {
        return this.waitForReference(input);
      }
      const failure = this.validateReference(transaction, reference, input.referenceAlreadyReversed);
      if (failure) {
        return this.reject(input, failure);
      }
      resolvedReference = reference;
    }

    if (!transaction.affectsBalance()) {
      transaction.markProcessed(resolvedReference?.id, now, wallet.balance);
      return { type: 'PROCESSED', entry: undefined };
    }

    const direction = transaction.ledgerDirectionFor(resolvedReference);
    let entry: WalletLedgerEntry;
    try {
      entry = wallet.apply(direction, transaction.money, {
        transactionId: transaction.id,
        ledgerEntryId: input.ledgerEntryId,
        at: now,
      });
    } catch (error) {
      if (error instanceof InsufficientFundsError) {
        // A reversal that cannot be applied is operationally different from a bet without funds.
        const code =
          transaction.kind === WagerTransactionKind.Bet
            ? FailureCode.InsufficientFunds
            : FailureCode.ReversalInsufficientFunds;
        return this.reject(input, code);
      }
      throw error;
    }
    transaction.markProcessed(resolvedReference?.id, now, wallet.balance);
    return { type: 'PROCESSED', entry };
  }

  private validateReference(
    transaction: WagerTransaction,
    reference: WagerTransaction,
    alreadyReversed: boolean,
  ): FailureCode | undefined {
    const sameScope =
      reference.providerId === transaction.providerId &&
      reference.walletId === transaction.walletId &&
      reference.playerId === transaction.playerId &&
      reference.money.currency === transaction.money.currency &&
      reference.roundId === transaction.roundId;
    if (!sameScope) {
      return FailureCode.ReferenceMismatch;
    }
    if (!transaction.canReference(reference.kind)) {
      return FailureCode.ReferenceKindNotAllowed;
    }
    if (reference.status !== WagerTransactionStatus.Processed) {
      return FailureCode.ReferenceNotProcessed;
    }
    if (alreadyReversed) {
      return FailureCode.ReferenceAlreadyReversed;
    }
    if (transaction.isReversal() && !reference.money.equals(transaction.money)) {
      return FailureCode.ReferenceAmountMismatch;
    }
    return undefined;
  }

  private waitForReference(input: ProcessWagerInput): ProcessingOutcome {
    const { transaction, wallet, now, retryPolicy } = input;
    if (transaction.status === WagerTransactionStatus.Pending) {
      transaction.markPendingReference(now, retryPolicy, wallet.balance);
      return { type: 'PENDING_REFERENCE' };
    }
    if (transaction.registerReferenceMiss(now, retryPolicy) === 'EXHAUSTED') {
      return this.reject(input, FailureCode.ReferenceNotFound);
    }
    return { type: 'REFERENCE_RESCHEDULED' };
  }

  private reject(input: ProcessWagerInput, code: FailureCode): ProcessingOutcome {
    input.transaction.reject(code, input.now, input.wallet.balance);
    return { type: 'REJECTED', failureCode: code };
  }
}

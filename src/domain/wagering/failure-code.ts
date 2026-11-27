/**
 * Stable, machine-readable reasons a transaction ended REJECTED or FAILED.
 *
 * Every code tells the provider what to do next:
 * - `retryable: false` → resending the same payload will always give the same answer;
 * - the provider must fix the payload (new external id) or give up.
 * See ARCHITECTURE.md §"Failure codes" for the full table.
 */
export enum FailureCode {
  /** BET larger than the available balance. */
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  /** ROLLBACK of a credit (WIN/REFUND) after the player already spent the money. */
  ReversalInsufficientFunds = 'REVERSAL_INSUFFICIENT_FUNDS',
  /** Operation currency differs from the wallet currency. */
  CurrencyMismatch = 'CURRENCY_MISMATCH',
  /** `walletId` does not belong to `playerId`. */
  WalletPlayerMismatch = 'WALLET_PLAYER_MISMATCH',
  /** Referenced transaction never arrived within the retry budget. */
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  /** Reference exists but belongs to another provider/player/wallet/currency/round. */
  ReferenceMismatch = 'REFERENCE_MISMATCH',
  /** Reference kind cannot be targeted by this operation (e.g. REFUND of a WIN). */
  ReferenceKindNotAllowed = 'REFERENCE_KIND_NOT_ALLOWED',
  /** Reference exists but ended REJECTED/FAILED, so there is nothing to reverse. */
  ReferenceNotProcessed = 'REFERENCE_NOT_PROCESSED',
  /** Reference was already reversed (by a REFUND or a ROLLBACK). */
  ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
  /** REFUND/ROLLBACK amount differs from the referenced amount (partial reversal is out of scope). */
  ReferenceAmountMismatch = 'REFERENCE_AMOUNT_MISMATCH',
  /** Permanent infrastructure/processing failure in asynchronous processing (status FAILED). */
  ProcessingError = 'PROCESSING_ERROR',
}

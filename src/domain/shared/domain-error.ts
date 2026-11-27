/**
 * Base class for every error raised by the domain layer.
 *
 * `code` is stable and machine readable; callers map it to transport concerns
 * (HTTP status, SQS ack/DLQ) without parsing messages.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Input that can never become valid (bad format, impossible combination of fields). */
export class DomainValidationError extends DomainError {
  readonly code = 'INVALID_PAYLOAD';

  constructor(message: string) {
    super(message);
  }
}

/** Operation mixing two currencies. */
export class CurrencyMismatchError extends DomainError {
  readonly code = 'CURRENCY_MISMATCH';

  constructor(expected: string, actual: string) {
    super(`currency mismatch: expected ${expected}, got ${actual}`);
  }
}

/** Debit would make the balance negative. */
export class InsufficientFundsError extends DomainError {
  readonly code = 'INSUFFICIENT_FUNDS';

  constructor() {
    super('insufficient funds');
  }
}

/**
 * A transition was attempted from a state that does not allow it (for example a terminal state).
 * This is a programming error, never a business path.
 */
export class InvalidTransactionStateError extends DomainError {
  readonly code = 'INVALID_TRANSACTION_STATE';

  constructor(message: string) {
    super(message);
  }
}

/** Ledger arithmetic or structure is broken. Programming error / data corruption. */
export class LedgerInvariantViolationError extends DomainError {
  readonly code = 'LEDGER_INVARIANT_VIOLATION';

  constructor(message: string) {
    super(message);
  }
}

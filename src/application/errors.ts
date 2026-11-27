/**
 * Application-level errors. Each carries a stable `code` and a `category` the transports map to
 * HTTP statuses / SQS handling — never by parsing messages.
 */
export type ErrorCategory =
  /** Payload can never succeed as sent. HTTP 400; SQS → DLQ. */
  | 'invalid'
  /** Referenced resource does not exist. HTTP 404; SQS → DLQ. */
  | 'not_found'
  /** Same idempotency key / message id / external id with a different payload, or duplicate wallet. HTTP 409; SQS → DLQ. */
  | 'conflict'
  /** Temporary infrastructure problem: retry with backoff. HTTP 503; SQS → visibility backoff. */
  | 'transient'
  /** Missing/invalid credentials. HTTP 401. */
  | 'unauthenticated'
  /** Valid credentials that cannot act on this resource. HTTP 403. */
  | 'forbidden';

export abstract class ApplicationError extends Error {
  abstract readonly code: string;
  abstract readonly category: ErrorCategory;

  protected constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class InvalidRequestError extends ApplicationError {
  readonly code = 'INVALID_PAYLOAD';
  readonly category = 'invalid' as const;

  constructor(
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export class WalletNotFoundError extends ApplicationError {
  readonly code = 'WALLET_NOT_FOUND';
  readonly category = 'not_found' as const;

  constructor(walletId: string) {
    super(`wallet ${walletId} not found`);
  }
}

export class TransactionNotFoundError extends ApplicationError {
  readonly code = 'TRANSACTION_NOT_FOUND';
  readonly category = 'not_found' as const;

  constructor(reference: string) {
    super(`transaction ${reference} not found`);
  }
}

export class WalletAlreadyExistsError extends ApplicationError {
  readonly code = 'WALLET_ALREADY_EXISTS';
  readonly category = 'conflict' as const;

  constructor(playerId: string, currency: string) {
    super(`player ${playerId} already has a ${currency} wallet`);
  }
}

/** Same Idempotency-Key, different payload hash: a conflict, never a replay. */
export class IdempotencyKeyConflictError extends ApplicationError {
  readonly code = 'IDEMPOTENCY_KEY_CONFLICT';
  readonly category = 'conflict' as const;

  constructor(public readonly existingTransactionId: string) {
    super('idempotency key was already used with a different payload');
  }
}

/** (providerId, externalTransactionId) already recorded under another Idempotency-Key. */
export class ExternalTransactionConflictError extends ApplicationError {
  readonly code = 'EXTERNAL_TRANSACTION_CONFLICT';
  readonly category = 'conflict' as const;

  constructor(public readonly existingTransactionId: string) {
    super('externalTransactionId was already submitted under a different idempotency key');
  }
}

/** Same (consumer, messageId) with a different body: producer bug. */
export class InboxMessageConflictError extends ApplicationError {
  readonly code = 'MESSAGE_ID_CONFLICT';
  readonly category = 'conflict' as const;

  constructor(messageId: string) {
    super(`message ${messageId} was already consumed with a different payload`);
  }
}

/** Temporary infrastructure failure (database/queue unreachable, lock wait timeout, retries exhausted). */
export class TransientInfrastructureError extends ApplicationError {
  readonly code = 'SERVICE_UNAVAILABLE';
  readonly category = 'transient' as const;

  constructor(
    public readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(`temporarily unavailable: ${reason}`, options);
  }
}

/**
 * Lost a race that the database detected (unique constraint, deadlock, serialization failure,
 * optimistic version check). The whole unit of work is safe to retry.
 */
export class ConcurrencyConflictError extends Error {
  constructor(
    public readonly kind: 'unique_race' | 'deadlock' | 'serialization' | 'version_conflict',
    public readonly constraint?: string,
    options?: { cause?: unknown },
  ) {
    super(`concurrency conflict (${kind}${constraint ? `: ${constraint}` : ''})`, options);
    this.name = 'ConcurrencyConflictError';
  }
}

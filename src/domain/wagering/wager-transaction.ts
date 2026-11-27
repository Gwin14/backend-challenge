import { LedgerDirection, invertDirection } from '../ledger/wallet-ledger-entry';
import { Money } from '../money/money';
import { DomainValidationError, InvalidTransactionStateError } from '../shared/domain-error';
import { FailureCode } from './failure-code';
import type { ReferenceRetryPolicy } from './reference-retry-policy';

export enum WagerTransactionKind {
  /** Internal: credit created together with a wallet that opens with a positive balance. */
  Opening = 'OPENING',
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

export enum WagerTransactionStatus {
  /** Accepted, not applied yet. Exists only in memory inside the processing transaction. */
  Pending = 'PENDING',
  /** Waiting for the referenced transaction to arrive. */
  PendingReference = 'PENDING_REFERENCE',
  /** Applied (terminal). */
  Processed = 'PROCESSED',
  /** Business rule violation (terminal). */
  Rejected = 'REJECTED',
  /** Permanent infrastructure/processing error (terminal, auditable). */
  Failed = 'FAILED',
}

/** Namespace reserved for transactions created by the system itself (OPENING). */
export const INTERNAL_PROVIDER_ID = '__internal__';

const TERMINAL_STATUSES: ReadonlySet<WagerTransactionStatus> = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);

/**
 * Kinds a given kind may reference. REFUND/ROLLBACK must reference something;
 * WIN/LOSS may optionally reference the BET of the round; BET/OPENING never reference.
 */
const ALLOWED_REFERENCE_KINDS: Readonly<Record<WagerTransactionKind, readonly WagerTransactionKind[]>> = {
  [WagerTransactionKind.Opening]: [],
  [WagerTransactionKind.Bet]: [],
  [WagerTransactionKind.Win]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Loss]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Refund]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Rollback]: [WagerTransactionKind.Bet, WagerTransactionKind.Win, WagerTransactionKind.Refund],
};

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt: Date;
}

export interface WagerTransactionState extends CreateWagerTransactionProps {
  status: WagerTransactionStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  processedAt?: Date;
  /** Wallet balance observed when the transaction reached its current state (replayed verbatim). */
  observedBalance?: Money;
  referenceAttempts: number;
  nextReferenceAttemptAt?: Date;
  updatedAt: Date;
}

/** Result of a failed attempt to resolve a missing reference. */
export type ReferenceAttemptResult = 'RESCHEDULED' | 'EXHAUSTED';

/**
 * A provider operation (or the internal OPENING credit) and its processing lifecycle.
 *
 * Valid transitions:
 *
 *   PENDING ──► PENDING_REFERENCE ──► PENDING_REFERENCE (reschedule)
 *      │               │
 *      ├───────────────┼──► PROCESSED   (terminal)
 *      ├───────────────┼──► REJECTED    (terminal)
 *      └───────────────┴──► FAILED      (terminal)
 *
 * Any transition out of a terminal state throws `InvalidTransactionStateError`.
 */
export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    /** Id at the provider — not the internal id. */
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId: string | undefined,
    private _failureCode: FailureCode | undefined,
    private _processedAt: Date | undefined,
    private _observedBalance: Money | undefined,
    private _referenceAttempts: number,
    private _nextReferenceAttemptAt: Date | undefined,
    private _updatedAt: Date,
  ) {}

  /** A provider operation. Born PENDING. Validates the reference requirements of its kind. */
  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (props.kind === WagerTransactionKind.Opening) {
      throw new DomainValidationError('OPENING is internal and cannot be submitted');
    }
    if (props.providerId === INTERNAL_PROVIDER_ID) {
      throw new DomainValidationError(`providerId "${INTERNAL_PROVIDER_ID}" is reserved`);
    }
    WagerTransaction.assertRequired(props);

    const isLoss = props.kind === WagerTransactionKind.Loss;
    if (props.money.isNegative() || (!isLoss && !props.money.isPositive())) {
      throw new DomainValidationError(
        isLoss ? 'LOSS amount cannot be negative' : `${props.kind} amount must be greater than zero`,
      );
    }

    const reference = props.referenceExternalTransactionId;
    const allowedReferenceKinds = ALLOWED_REFERENCE_KINDS[props.kind];
    if (reference !== undefined) {
      if (allowedReferenceKinds.length === 0) {
        throw new DomainValidationError(`${props.kind} cannot reference another transaction`);
      }
      if (reference.length === 0) {
        throw new DomainValidationError('referenceExternalTransactionId cannot be empty');
      }
      if (reference === props.externalTransactionId) {
        throw new DomainValidationError('a transaction cannot reference itself');
      }
    } else if (WagerTransaction.kindRequiresReference(props.kind)) {
      throw new DomainValidationError(`${props.kind} requires referenceExternalTransactionId`);
    }

    return WagerTransaction.pending(props);
  }

  /** Internal OPENING credit created together with a wallet. Applied immediately by the caller. */
  static createOpening(props: {
    id: string;
    walletId: string;
    playerId: string;
    money: Money;
    payloadHash: string;
    createdAt: Date;
  }): WagerTransaction {
    if (!props.money.isPositive()) {
      throw new DomainValidationError('OPENING amount must be greater than zero');
    }
    return WagerTransaction.pending({
      id: props.id,
      providerId: INTERNAL_PROVIDER_ID,
      externalTransactionId: `opening:${props.walletId}`,
      idempotencyKey: `${INTERNAL_PROVIDER_ID}:opening:${props.walletId}`,
      payloadHash: props.payloadHash,
      walletId: props.walletId,
      playerId: props.playerId,
      roundId: 'opening',
      gameId: 'opening',
      kind: WagerTransactionKind.Opening,
      money: props.money,
      createdAt: props.createdAt,
    });
  }

  /** Reconstruction from persistence — does not re-validate transitions. */
  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt,
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt,
      state.observedBalance,
      state.referenceAttempts,
      state.nextReferenceAttemptAt,
      state.updatedAt,
    );
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  get observedBalance(): Money | undefined {
    return this._observedBalance;
  }

  get referenceAttempts(): number {
    return this._referenceAttempts;
  }

  get nextReferenceAttemptAt(): Date | undefined {
    return this._nextReferenceAttemptAt;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  // ---- transitions -------------------------------------------------------------------------

  markProcessed(referenceTransactionId: string | undefined, at: Date, balanceAfter: Money): void {
    this.assertNotTerminal('markProcessed');
    if (referenceTransactionId === this.id) {
      throw new InvalidTransactionStateError('a transaction cannot reference itself');
    }
    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = referenceTransactionId;
    this._processedAt = at;
    this._observedBalance = balanceAfter;
    this._nextReferenceAttemptAt = undefined;
    this._updatedAt = at;
  }

  /** First time the reference is found missing: PENDING → PENDING_REFERENCE. */
  markPendingReference(at: Date, policy: ReferenceRetryPolicy, observedBalance: Money): void {
    if (this._status !== WagerTransactionStatus.Pending) {
      throw new InvalidTransactionStateError(`markPendingReference is not allowed from ${this._status}`);
    }
    if (this.referenceExternalTransactionId === undefined) {
      throw new InvalidTransactionStateError('transaction has no reference to wait for');
    }
    this._status = WagerTransactionStatus.PendingReference;
    this._referenceAttempts = 0;
    this._nextReferenceAttemptAt = policy.nextAttemptAt(at, 0);
    this._observedBalance = observedBalance;
    this._updatedAt = at;
  }

  /**
   * A scheduled resolution attempt did not find the reference.
   * Returns EXHAUSTED when the retry budget is spent — the caller then rejects with REFERENCE_NOT_FOUND.
   */
  registerReferenceMiss(at: Date, policy: ReferenceRetryPolicy): ReferenceAttemptResult {
    if (this._status !== WagerTransactionStatus.PendingReference) {
      throw new InvalidTransactionStateError(`registerReferenceMiss is not allowed from ${this._status}`);
    }
    this._referenceAttempts += 1;
    this._updatedAt = at;
    if (policy.isExhausted(this._referenceAttempts)) {
      return 'EXHAUSTED';
    }
    this._nextReferenceAttemptAt = policy.nextAttemptAt(at, this._referenceAttempts);
    return 'RESCHEDULED';
  }

  reject(code: FailureCode, at: Date, observedBalance: Money): void {
    this.assertNotTerminal('reject');
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    this._observedBalance = observedBalance;
    this._nextReferenceAttemptAt = undefined;
    this._updatedAt = at;
  }

  fail(code: FailureCode, at: Date): void {
    this.assertNotTerminal('fail');
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._nextReferenceAttemptAt = undefined;
    this._updatedAt = at;
  }

  // ---- domain queries ----------------------------------------------------------------------

  isTerminal(): boolean {
    return TERMINAL_STATUSES.has(this._status);
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return WagerTransaction.kindRequiresReference(this.kind);
  }

  isReversal(): boolean {
    return this.requiresReference();
  }

  canReference(kind: WagerTransactionKind): boolean {
    return ALLOWED_REFERENCE_KINDS[this.kind].includes(kind);
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  /**
   * Direction of the ledger entry this transaction produces.
   * ROLLBACK is the inverse of its reference; LOSS produces no entry.
   */
  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback:
        if (!reference) {
          throw new InvalidTransactionStateError('ROLLBACK direction depends on its reference');
        }
        if (reference.kind === WagerTransactionKind.Rollback || reference.kind === WagerTransactionKind.Loss) {
          throw new InvalidTransactionStateError(`ROLLBACK cannot reverse a ${reference.kind}`);
        }
        return invertDirection(reference.ledgerDirectionFor());
      case WagerTransactionKind.Loss:
        throw new InvalidTransactionStateError('LOSS does not produce ledger entries');
    }
  }

  private assertNotTerminal(operation: string): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(
        `${operation} is not allowed: transaction ${this.id} is already ${this._status}`,
      );
    }
  }

  private static kindRequiresReference(kind: WagerTransactionKind): boolean {
    return kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback;
  }

  private static assertRequired(props: CreateWagerTransactionProps): void {
    const required: Array<[string, string]> = [
      ['id', props.id],
      ['providerId', props.providerId],
      ['externalTransactionId', props.externalTransactionId],
      ['idempotencyKey', props.idempotencyKey],
      ['payloadHash', props.payloadHash],
      ['walletId', props.walletId],
      ['playerId', props.playerId],
      ['roundId', props.roundId],
      ['gameId', props.gameId],
    ];
    for (const [field, value] of required) {
      if (typeof value !== 'string' || value.length === 0) {
        throw new DomainValidationError(`${field} is required`);
      }
    }
  }

  private static pending(props: CreateWagerTransactionProps): WagerTransaction {
    return new WagerTransaction(
      props.id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      props.referenceExternalTransactionId,
      props.createdAt,
      WagerTransactionStatus.Pending,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      props.createdAt,
    );
  }
}

import { LedgerDirection, WalletLedgerEntry } from '../ledger/wallet-ledger-entry';
import { Money } from '../money/money';
import {
  CurrencyMismatchError,
  DomainValidationError,
  InsufficientFundsError,
} from '../shared/domain-error';

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Identifiers the wallet needs to record a movement. The domain never generates ids itself. */
export interface MovementContext {
  transactionId: string;
  ledgerEntryId: string;
  at: Date;
}

export interface OpenWalletProps {
  id: string;
  playerId: string;
  initialBalance: Money;
  at: Date;
  /** Required when the initial balance is positive: the internal OPENING transaction and its entry. */
  opening?: { transactionId: string; ledgerEntryId: string };
}

export interface WalletOpening {
  wallet: Wallet;
  /** Present only when the initial balance is positive. */
  openingEntry?: WalletLedgerEntry;
}

/**
 * Aggregate root for a player's balance in one currency.
 *
 * Invariants kept here (and mirrored by the database schema):
 * - the balance is never negative;
 * - every balance change produces exactly one ledger entry and bumps `version` by exactly one;
 * - `version` starts at 1 and does not move when the balance does not move;
 * - movements must be in the wallet currency.
 */
export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: OpenWalletProps): WalletOpening {
    if (!props.playerId) {
      throw new DomainValidationError('playerId is required');
    }
    if (props.initialBalance.isNegative()) {
      throw new DomainValidationError('initial balance cannot be negative');
    }
    const currency = props.initialBalance.currency;

    if (props.initialBalance.isZero()) {
      return {
        wallet: new Wallet(props.id, props.playerId, currency, props.initialBalance, 1, props.at, props.at),
      };
    }

    if (!props.opening) {
      throw new DomainValidationError('a positive initial balance requires an OPENING transaction');
    }
    const zero = Money.zero(currency);
    const openingEntry = WalletLedgerEntry.create({
      id: props.opening.ledgerEntryId,
      walletId: props.id,
      transactionId: props.opening.transactionId,
      direction: LedgerDirection.Credit,
      money: props.initialBalance,
      balanceBefore: zero,
      balanceAfter: props.initialBalance,
      walletVersion: 1,
      createdAt: props.at,
    });
    const wallet = new Wallet(props.id, props.playerId, currency, props.initialBalance, 1, props.at, props.at);
    return { wallet, openingEntry };
  }

  /** Reconstruction from persistence — does not re-validate transitions. */
  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  /** Removes `money` from the balance. Throws `InsufficientFundsError` instead of going negative. */
  debit(money: Money, ctx: MovementContext): WalletLedgerEntry {
    return this.apply(LedgerDirection.Debit, money, ctx);
  }

  credit(money: Money, ctx: MovementContext): WalletLedgerEntry {
    return this.apply(LedgerDirection.Credit, money, ctx);
  }

  /** Applies a movement in the given direction (used by reversals whose direction is computed). */
  apply(direction: LedgerDirection, money: Money, ctx: MovementContext): WalletLedgerEntry {
    this.assertSameCurrency(money);
    if (!money.isPositive()) {
      throw new DomainValidationError('movement amount must be positive');
    }
    const before = this._balance;
    const after = direction === LedgerDirection.Credit ? before.add(money) : before.subtract(money);
    if (after.isNegative()) {
      throw new InsufficientFundsError();
    }
    const nextVersion = this._version + 1;
    const entry = WalletLedgerEntry.create({
      id: ctx.ledgerEntryId,
      walletId: this.id,
      transactionId: ctx.transactionId,
      direction,
      money,
      balanceBefore: before,
      balanceAfter: after,
      walletVersion: nextVersion,
      createdAt: ctx.at,
    });
    // State changes only after the entry was validated: a failed movement leaves the wallet untouched.
    this._balance = after;
    this._version = nextVersion;
    this._updatedAt = ctx.at;
    return entry;
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, money.currency);
    }
  }
}

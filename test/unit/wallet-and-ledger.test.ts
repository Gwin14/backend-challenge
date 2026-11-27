import { describe, expect, test } from 'bun:test';
import { LedgerDirection, WalletLedgerEntry } from '../../src/domain/ledger/wallet-ledger-entry';
import { Money } from '../../src/domain/money/money';
import {
  CurrencyMismatchError,
  DomainValidationError,
  InsufficientFundsError,
  LedgerInvariantViolationError,
} from '../../src/domain/shared/domain-error';
import { Wallet } from '../../src/domain/wallet/wallet';
import { brl, nextId, openWallet, T0, usd } from '../support/domain-fixtures';

const movement = () => ({ transactionId: nextId(), ledgerEntryId: nextId(), at: new Date(T0.getTime() + 1000) });

describe('Wallet', () => {
  test('opens with a positive balance at version 1 with an OPENING credit entry', () => {
    const { wallet, openingEntry } = Wallet.open({
      id: 'w',
      playerId: 'p',
      initialBalance: brl('1000.00'),
      at: T0,
      opening: { transactionId: 't', ledgerEntryId: 'e' },
    });
    expect(wallet.version).toBe(1);
    expect(wallet.balance.toString()).toBe('1000.00');
    expect(openingEntry?.direction).toBe(LedgerDirection.Credit);
    expect(openingEntry?.balanceBefore.toString()).toBe('0.00');
    expect(openingEntry?.balanceAfter.toString()).toBe('1000.00');
    expect(openingEntry?.walletVersion).toBe(1);
  });

  test('opens with zero balance at version 1 without ledger entry', () => {
    const { wallet, openingEntry } = Wallet.open({ id: 'w', playerId: 'p', initialBalance: brl('0'), at: T0 });
    expect(wallet.version).toBe(1);
    expect(openingEntry).toBeUndefined();
  });

  test('a positive opening balance requires an OPENING transaction', () => {
    expect(() => Wallet.open({ id: 'w', playerId: 'p', initialBalance: brl('1'), at: T0 })).toThrow(DomainValidationError);
  });

  test('debit and credit produce balanced entries and bump the version by one', () => {
    const wallet = openWallet('100.00');
    const debit = wallet.debit(brl('80.00'), movement());
    expect(wallet.balance.toString()).toBe('20.00');
    expect(wallet.version).toBe(2);
    expect(debit.isBalanced()).toBe(true);
    expect(debit.walletVersion).toBe(2);
    expect(debit.balanceBefore.toString()).toBe('100.00');

    const credit = wallet.credit(brl('5.50'), movement());
    expect(wallet.balance.toString()).toBe('25.50');
    expect(wallet.version).toBe(3);
    expect(credit.direction).toBe(LedgerDirection.Credit);
  });

  test('never goes negative and leaves state untouched on failure', () => {
    const wallet = openWallet('100.00');
    expect(() => wallet.debit(brl('100.01'), movement())).toThrow(InsufficientFundsError);
    expect(wallet.balance.toString()).toBe('100.00');
    expect(wallet.version).toBe(1);
    wallet.debit(brl('100.00'), movement());
    expect(wallet.balance.isZero()).toBe(true);
  });

  test('rejects movements in another currency without changing state', () => {
    const wallet = openWallet('100.00');
    expect(() => wallet.credit(usd('1.00'), movement())).toThrow(CurrencyMismatchError);
    expect(wallet.version).toBe(1);
  });

  test('rejects zero movements (version only moves when the balance moves)', () => {
    const wallet = openWallet('100.00');
    expect(() => wallet.credit(brl('0'), movement())).toThrow(DomainValidationError);
    expect(wallet.version).toBe(1);
  });

  test('rehydrate restores state without re-validating', () => {
    const wallet = Wallet.rehydrate({
      id: 'w',
      playerId: 'p',
      currency: 'BRL',
      balance: brl('3.00'),
      version: 7,
      createdAt: T0,
      updatedAt: T0,
    });
    expect(wallet.version).toBe(7);
    expect(wallet.balance.toString()).toBe('3.00');
  });
});

describe('WalletLedgerEntry', () => {
  const base = {
    id: 'e',
    walletId: 'w',
    transactionId: 't',
    direction: LedgerDirection.Debit,
    money: brl('10.00'),
    balanceBefore: brl('30.00'),
    balanceAfter: brl('20.00'),
    walletVersion: 2,
    createdAt: T0,
  };

  test('create verifies the arithmetic', () => {
    expect(WalletLedgerEntry.create(base).isBalanced()).toBe(true);
    expect(() => WalletLedgerEntry.create({ ...base, balanceAfter: brl('21.00') })).toThrow(LedgerInvariantViolationError);
    expect(() => WalletLedgerEntry.create({ ...base, direction: LedgerDirection.Credit })).toThrow(
      LedgerInvariantViolationError,
    );
  });

  test('rejects non-positive amounts, mixed currencies, negative balances and bad versions', () => {
    expect(() => WalletLedgerEntry.create({ ...base, money: brl('0'), balanceAfter: brl('30.00') })).toThrow(
      LedgerInvariantViolationError,
    );
    expect(() => WalletLedgerEntry.create({ ...base, balanceAfter: usd('20.00') })).toThrow(LedgerInvariantViolationError);
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        balanceBefore: brl('5.00'),
        balanceAfter: Money.fromTrusted('-5.00', 'BRL'),
      }),
    ).toThrow(LedgerInvariantViolationError);
    expect(() => WalletLedgerEntry.create({ ...base, walletVersion: 0 })).toThrow(LedgerInvariantViolationError);
  });

  test('is structurally immutable', () => {
    const entry = WalletLedgerEntry.create(base);
    expect(Object.isFrozen(entry)).toBe(true);
    expect(() => {
      (entry as unknown as { walletVersion: number }).walletVersion = 9;
    }).toThrow();
    expect(entry.signedAmount().toString()).toBe('-10.00');
  });
});

import { describe, expect, test } from 'bun:test';
import { LedgerDirection } from '../../src/domain/ledger/wallet-ledger-entry';
import { FailureCode } from '../../src/domain/wagering/failure-code';
import { WagerProcessor, type ProcessWagerInput } from '../../src/domain/wagering/wager-processor';
import { WagerTransactionStatus, type WagerTransaction } from '../../src/domain/wagering/wager-transaction';
import type { Wallet } from '../../src/domain/wallet/wallet';
import { brl, Kind, nextId, openWallet, PLAYER, policy, T0, usd, wager } from '../support/domain-fixtures';

const processor = new WagerProcessor();

function run(
  wallet: Wallet,
  transaction: WagerTransaction,
  reference?: WagerTransaction,
  referenceAlreadyReversed = false,
) {
  const input: ProcessWagerInput = {
    wallet,
    transaction,
    reference,
    referenceAlreadyReversed,
    ledgerEntryId: nextId(),
    now: T0,
    retryPolicy: policy,
  };
  return processor.process(input);
}

/** A BET processed against the wallet, ready to be referenced. */
function processedBet(wallet: Wallet, amount = '10.00', externalTransactionId = `bet-${nextId()}`) {
  const bet = wager(Kind.Bet, amount, { externalTransactionId });
  expect(run(wallet, bet).type).toBe('PROCESSED');
  return bet;
}

describe('BET', () => {
  test('debits the wallet with one DEBIT entry', () => {
    const wallet = openWallet('100.00');
    const bet = wager(Kind.Bet, '25.00');
    const outcome = run(wallet, bet);
    expect(outcome.type).toBe('PROCESSED');
    expect(outcome.type === 'PROCESSED' && outcome.entry?.direction).toBe(LedgerDirection.Debit);
    expect(wallet.balance.toString()).toBe('75.00');
    expect(bet.status).toBe(WagerTransactionStatus.Processed);
    expect(bet.observedBalance?.toString()).toBe('75.00');
  });

  test('is rejected with INSUFFICIENT_FUNDS and leaves the wallet untouched', () => {
    const wallet = openWallet('100.00');
    const bet = wager(Kind.Bet, '100.01');
    expect(run(wallet, bet)).toEqual({ type: 'REJECTED', failureCode: FailureCode.InsufficientFunds });
    expect(wallet.balance.toString()).toBe('100.00');
    expect(wallet.version).toBe(1);
    expect(bet.observedBalance?.toString()).toBe('100.00');
  });

  test('section 8 scenario, sequentially: 100.00 and two bets of 80.00', () => {
    const wallet = openWallet('100.00');
    expect(run(wallet, wager(Kind.Bet, '80.00')).type).toBe('PROCESSED');
    expect(run(wallet, wager(Kind.Bet, '80.00'))).toEqual({ type: 'REJECTED', failureCode: FailureCode.InsufficientFunds });
    expect(wallet.balance.toString()).toBe('20.00');
  });
});

describe('WIN / LOSS', () => {
  test('WIN credits', () => {
    const wallet = openWallet('10.00');
    const outcome = run(wallet, wager(Kind.Win, '50.00'));
    expect(outcome.type === 'PROCESSED' && outcome.entry?.direction).toBe(LedgerDirection.Credit);
    expect(wallet.balance.toString()).toBe('60.00');
  });

  test('WIN may reference the BET of the same round', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet);
    const win = wager(Kind.Win, '30.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(run(wallet, win, bet).type).toBe('PROCESSED');
    expect(win.referenceTransactionId).toBe(bet.id);
  });

  test('LOSS is processed without moving the balance or producing an entry', () => {
    const wallet = openWallet('100.00');
    const loss = wager(Kind.Loss, '10.00');
    expect(run(wallet, loss)).toEqual({ type: 'PROCESSED', entry: undefined });
    expect(wallet.balance.toString()).toBe('100.00');
    expect(wallet.version).toBe(1);
    expect(loss.status).toBe(WagerTransactionStatus.Processed);
  });
});

describe('REFUND', () => {
  test('credits back a PROCESSED BET once', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '40.00');
    const refund = wager(Kind.Refund, '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(run(wallet, refund, bet).type).toBe('PROCESSED');
    expect(wallet.balance.toString()).toBe('100.00');
    expect(refund.referenceTransactionId).toBe(bet.id);

    const again = wager(Kind.Refund, '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(run(wallet, again, bet, true)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceAlreadyReversed });
    expect(wallet.balance.toString()).toBe('100.00');
  });

  test('only references BET', () => {
    const wallet = openWallet('100.00');
    const win = wager(Kind.Win, '5.00');
    run(wallet, win);
    const refund = wager(Kind.Refund, '5.00', { referenceExternalTransactionId: win.externalTransactionId });
    expect(run(wallet, refund, win)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceKindNotAllowed });
  });

  test('amount must equal the reference amount', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '40.00');
    const refund = wager(Kind.Refund, '39.99', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(run(wallet, refund, bet)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceAmountMismatch });
  });

  test('cannot reverse a REJECTED reference', () => {
    const wallet = openWallet('10.00');
    const bet = wager(Kind.Bet, '50.00');
    run(wallet, bet); // rejected: insufficient funds
    const refund = wager(Kind.Refund, '50.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(run(wallet, refund, bet)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceNotProcessed });
    expect(wallet.balance.toString()).toBe('10.00');
  });
});

describe('ROLLBACK', () => {
  test('of a BET credits it back', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '30.00');
    const rollback = wager(Kind.Rollback, '30.00', { referenceExternalTransactionId: bet.externalTransactionId });
    const outcome = run(wallet, rollback, bet);
    expect(outcome.type === 'PROCESSED' && outcome.entry?.direction).toBe(LedgerDirection.Credit);
    expect(wallet.balance.toString()).toBe('100.00');
  });

  test('of a WIN debits it back', () => {
    const wallet = openWallet('0');
    const win = wager(Kind.Win, '20.00');
    run(wallet, win);
    const rollback = wager(Kind.Rollback, '20.00', { referenceExternalTransactionId: win.externalTransactionId });
    const outcome = run(wallet, rollback, win);
    expect(outcome.type === 'PROCESSED' && outcome.entry?.direction).toBe(LedgerDirection.Debit);
    expect(wallet.balance.toString()).toBe('0.00');
  });

  test('that would make the balance negative is rejected with REVERSAL_INSUFFICIENT_FUNDS', () => {
    const wallet = openWallet('0');
    const win = wager(Kind.Win, '20.00');
    run(wallet, win);
    run(wallet, wager(Kind.Bet, '15.00')); // player spent the win
    const rollback = wager(Kind.Rollback, '20.00', { referenceExternalTransactionId: win.externalTransactionId });
    expect(run(wallet, rollback, win)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReversalInsufficientFunds });
    expect(wallet.balance.toString()).toBe('5.00');
    expect(FailureCode.ReversalInsufficientFunds).not.toBe(FailureCode.InsufficientFunds);
  });

  test('of a REFUND debits it back; ROLLBACK of LOSS/ROLLBACK is not allowed', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '10.00');
    const refund = wager(Kind.Refund, '10.00', { referenceExternalTransactionId: bet.externalTransactionId });
    run(wallet, refund, bet);
    const rollbackRefund = wager(Kind.Rollback, '10.00', { referenceExternalTransactionId: refund.externalTransactionId });
    expect(run(wallet, rollbackRefund, refund).type).toBe('PROCESSED');
    expect(wallet.balance.toString()).toBe('90.00');

    const loss = wager(Kind.Loss, '10.00');
    run(wallet, loss);
    const rollbackLoss = wager(Kind.Rollback, '10.00', { referenceExternalTransactionId: loss.externalTransactionId });
    expect(run(wallet, rollbackLoss, loss)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceKindNotAllowed });
  });

  test('a reference reversed by REFUND cannot also be rolled back (no double credit)', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '10.00');
    const rollback = wager(Kind.Rollback, '10.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(run(wallet, rollback, bet, true)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceAlreadyReversed });
  });

  test('reference must belong to the same wallet, player, currency and round', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '10.00');
    const otherRound = wager(Kind.Rollback, '10.00', {
      referenceExternalTransactionId: bet.externalTransactionId,
      roundId: 'round-2',
    });
    expect(run(wallet, otherRound, bet)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceMismatch });
  });
});

describe('out-of-order references', () => {
  test('missing reference → PENDING_REFERENCE, then resolved when it arrives', () => {
    const wallet = openWallet('100.00');
    const rollback = wager(Kind.Rollback, '30.00', { referenceExternalTransactionId: 'late-bet' });
    expect(run(wallet, rollback, undefined)).toEqual({ type: 'PENDING_REFERENCE' });
    expect(rollback.status).toBe(WagerTransactionStatus.PendingReference);
    expect(wallet.version).toBe(1);

    const bet = processedBet(wallet, '30.00', 'late-bet');
    expect(run(wallet, rollback, bet).type).toBe('PROCESSED');
    expect(wallet.balance.toString()).toBe('100.00');
  });

  test('a reference that is itself still pending keeps the dependant waiting', () => {
    const wallet = openWallet('100.00');
    const refund = wager(Kind.Refund, '5.00', { referenceExternalTransactionId: 'bet-z' });
    run(wallet, refund, undefined);
    const rollback = wager(Kind.Rollback, '5.00', { referenceExternalTransactionId: refund.externalTransactionId });
    expect(run(wallet, rollback, refund)).toEqual({ type: 'PENDING_REFERENCE' });
  });

  test('retry budget exhausted → REJECTED with REFERENCE_NOT_FOUND', () => {
    const wallet = openWallet('100.00');
    const refund = wager(Kind.Refund, '5.00', { referenceExternalTransactionId: 'never' });
    run(wallet, refund, undefined);
    expect(run(wallet, refund, undefined)).toEqual({ type: 'REFERENCE_RESCHEDULED' });
    expect(run(wallet, refund, undefined)).toEqual({ type: 'REFERENCE_RESCHEDULED' });
    expect(run(wallet, refund, undefined)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceNotFound });
    expect(wallet.balance.toString()).toBe('100.00');
  });
});

describe('wallet scope', () => {
  test('currency conflict is rejected with CURRENCY_MISMATCH', () => {
    const wallet = openWallet('100.00');
    const bet = wager(Kind.Bet, '1.00', { money: usd('1.00') });
    expect(run(wallet, bet)).toEqual({ type: 'REJECTED', failureCode: FailureCode.CurrencyMismatch });
    expect(wallet.balance.toString()).toBe('100.00');
  });

  test('wallet of another player is rejected with WALLET_PLAYER_MISMATCH', () => {
    const wallet = openWallet('100.00');
    const bet = wager(Kind.Bet, '1.00', { playerId: `${PLAYER}-other` });
    expect(run(wallet, bet)).toEqual({ type: 'REJECTED', failureCode: FailureCode.WalletPlayerMismatch });
  });

  test('rejected transactions never produce ledger entries', () => {
    const wallet = openWallet('1.00');
    const outcome = run(wallet, wager(Kind.Bet, '2.00'));
    expect(outcome.type).toBe('REJECTED');
    expect('entry' in outcome).toBe(false);
    expect(brl('1.00').equals(wallet.balance)).toBe(true);
  });
});

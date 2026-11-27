import { describe, expect, test } from 'bun:test';
import { canonicalJson, wagerPayloadHash } from '../../src/application/services/payload-hash';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WalletBalanceChanged,
} from '../../src/domain/events/wagering-events';
import { InboxMessage } from '../../src/domain/messaging/inbox-message';
import { OutboxMessage } from '../../src/domain/messaging/outbox-message';
import { InvalidTransactionStateError } from '../../src/domain/shared/domain-error';
import { brl, Kind, nextId, openWallet, policy, T0, wager } from '../support/domain-fixtures';

const ctx = () => ({ eventId: nextId(), correlationId: 'corr-1', causationId: 'msg-1', occurredAt: T0 });

describe('payload hash', () => {
  const fields = {
    providerId: 'provider-a',
    externalTransactionId: 'transaction-123',
    playerId: 'p',
    walletId: 'w',
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: 'BET',
    money: { amount: '25.00', currency: 'BRL' },
  };

  test('canonical JSON sorts keys recursively and drops undefined', () => {
    expect(canonicalJson({ b: '1', a: { d: true, c: null }, z: undefined })).toBe('{"a":{"c":null,"d":true},"b":"1"}');
  });

  test('key order does not change the hash; any business field does', () => {
    const reordered = Object.fromEntries(Object.entries(fields).reverse()) as typeof fields;
    expect(wagerPayloadHash(reordered)).toBe(wagerPayloadHash(fields));
    expect(wagerPayloadHash(fields)).toMatch(/^[0-9a-f]{64}$/);
    expect(wagerPayloadHash({ ...fields, money: { amount: '25.01', currency: 'BRL' } })).not.toBe(wagerPayloadHash(fields));
    expect(wagerPayloadHash({ ...fields, roundId: 'other' })).not.toBe(wagerPayloadHash(fields));
    expect(wagerPayloadHash({ ...fields, referenceExternalTransactionId: 'x' })).not.toBe(wagerPayloadHash(fields));
  });

  test('absent and undefined reference hash the same', () => {
    expect(wagerPayloadHash({ ...fields, referenceExternalTransactionId: undefined })).toBe(wagerPayloadHash(fields));
  });

  test('canonical JSON refuses numbers (no float formatting in hashes)', () => {
    expect(() => canonicalJson({ amount: 1 as unknown as string })).toThrow(TypeError);
  });
});

describe('InboxMessage', () => {
  test('records processing once and detects payload divergence', () => {
    const message = InboxMessage.receive({ messageId: 'm', consumerName: 'c', payloadHash: 'h', receivedAt: T0 });
    expect(message.isProcessed()).toBe(false);
    message.markProcessed(T0);
    expect(message.isProcessed()).toBe(true);
    expect(() => message.markProcessed(T0)).toThrow(InvalidTransactionStateError);
    expect(message.hasSamePayload('h')).toBe(true);
    expect(message.hasSamePayload('other')).toBe(false);
  });
});

describe('OutboxMessage', () => {
  test('enqueue stores the serialized envelope and is due immediately', () => {
    const wallet = openWallet('100.00');
    const entry = wallet.debit(brl('10.00'), { transactionId: 't', ledgerEntryId: 'e', at: T0 });
    const event = WalletBalanceChanged.from(wallet, entry, ctx());
    const message = OutboxMessage.enqueue(event);
    expect(message.id).toBe(event.eventId);
    expect(message.isDue(T0)).toBe(true);
    expect(message.payload).toEqual(JSON.parse(JSON.stringify(event.toJSON())));
  });

  test('retry uses capped exponential backoff and publication is final', () => {
    const message = OutboxMessage.enqueue(WagerTransactionProcessed.from(processedBet(), ctx()));
    message.scheduleRetry(T0, { baseDelayMs: 100, maxDelayMs: 250 });
    expect(message.attempts).toBe(1);
    expect(message.nextAttemptAt?.getTime()).toBe(T0.getTime() + 100);
    expect(message.isDue(T0)).toBe(false);
    message.scheduleRetry(T0, { baseDelayMs: 100, maxDelayMs: 250 });
    expect(message.nextAttemptAt?.getTime()).toBe(T0.getTime() + 200);
    message.scheduleRetry(T0, { baseDelayMs: 100, maxDelayMs: 250 });
    expect(message.nextAttemptAt?.getTime()).toBe(T0.getTime() + 250);
    message.markPublished(T0);
    expect(message.isPending()).toBe(false);
    expect(() => message.markPublished(T0)).toThrow(InvalidTransactionStateError);
    expect(() => message.scheduleRetry(T0)).toThrow(InvalidTransactionStateError);
  });
});

function processedBet() {
  const bet = wager(Kind.Bet, '10.00');
  bet.markProcessed(undefined, T0, brl('90.00'));
  return bet;
}

describe('integration events', () => {
  test('envelope carries type and version from the class and money as strings', () => {
    const event = WagerTransactionProcessed.from(processedBet(), ctx());
    const json = event.toJSON();
    expect(json.eventType).toBe('WagerTransactionProcessed');
    expect(json.version).toBe(1);
    expect(json.occurredAt).toBe(T0.toISOString());
    expect(json.causationId).toBe('msg-1');
    expect(json.data.money).toEqual({ amount: '10.00', currency: 'BRL' });
    expect(json.data.balanceAfter).toEqual({ amount: '90.00', currency: 'BRL' });
    expect(Object.isFrozen(event.data)).toBe(true);
  });

  test('WalletBalanceChanged mirrors the ledger entry', () => {
    const wallet = openWallet('100.00');
    const entry = wallet.credit(brl('5.00'), { transactionId: 't', ledgerEntryId: 'e', at: T0 });
    const data = WalletBalanceChanged.from(wallet, entry, ctx()).toJSON().data;
    expect(data).toMatchObject({
      walletId: wallet.id,
      transactionId: 't',
      direction: 'CREDIT',
      balanceBefore: { amount: '100.00', currency: 'BRL' },
      balanceAfter: { amount: '105.00', currency: 'BRL' },
      walletVersion: 2,
    });
  });

  test('PendingReference carries the next attempt', () => {
    const refund = wager(Kind.Refund, '1.00', { referenceExternalTransactionId: 'b' });
    refund.markPendingReference(T0, policy, brl('1.00'));
    const data = WagerTransactionPendingReference.from(refund, ctx()).toJSON().data;
    expect(data.nextAttemptAt).toBe(new Date(T0.getTime() + 1_000).toISOString());
    expect(data.referenceExternalTransactionId).toBe('b');
  });
});

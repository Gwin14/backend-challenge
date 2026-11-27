import { Money } from '../../src/domain/money/money';
import { ReferenceRetryPolicy } from '../../src/domain/wagering/reference-retry-policy';
import {
  WagerTransaction,
  WagerTransactionKind,
  type CreateWagerTransactionProps,
} from '../../src/domain/wagering/wager-transaction';
import { Wallet } from '../../src/domain/wallet/wallet';

export const T0 = new Date('2026-07-29T15:00:00.000Z');
export const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
export const usd = (amount: string) => Money.from({ amount, currency: 'USD' });

let counter = 0;
export const nextId = () => {
  counter += 1;
  return `00000000-0000-7000-8000-${counter.toString().padStart(12, '0')}`;
};

export const PLAYER = 'player-1';
export const PROVIDER = 'provider-a';

export function openWallet(initial = '100.00', currency = 'BRL'): Wallet {
  const money = Money.from({ amount: initial, currency });
  const { wallet } = Wallet.open({
    id: 'wallet-1',
    playerId: PLAYER,
    initialBalance: money,
    at: T0,
    ...(money.isPositive() ? { opening: { transactionId: nextId(), ledgerEntryId: nextId() } } : {}),
  });
  return wallet;
}

export function wager(
  kind: WagerTransactionKind,
  amount: string,
  overrides: Partial<CreateWagerTransactionProps> = {},
): WagerTransaction {
  const externalTransactionId = overrides.externalTransactionId ?? `ext-${nextId()}`;
  return WagerTransaction.create({
    id: nextId(),
    providerId: PROVIDER,
    externalTransactionId,
    idempotencyKey: `${PROVIDER}:${externalTransactionId}`,
    payloadHash: 'a'.repeat(64),
    walletId: 'wallet-1',
    playerId: PLAYER,
    roundId: 'round-1',
    gameId: 'game-1',
    kind,
    money: brl(amount),
    createdAt: T0,
    ...overrides,
  });
}

export const policy = ReferenceRetryPolicy.of({ maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 10_000 });

export { WagerTransactionKind as Kind };

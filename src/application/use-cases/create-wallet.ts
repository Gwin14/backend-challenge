import { WagerTransactionProcessed, WalletBalanceChanged } from '../../domain/events/wagering-events';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import { Money, type MoneyProps } from '../../domain/money/money';
import { WagerTransaction } from '../../domain/wagering/wager-transaction';
import { Wallet } from '../../domain/wallet/wallet';
import { WalletAlreadyExistsError } from '../errors';
import type { UnitOfWork } from '../ports/repositories';
import type { AppLogger, Clock, IdGenerator, Metrics } from '../ports/system';
import { withConcurrencyRetry } from '../services/concurrency-retry';
import { enrichContext } from '../services/execution-context';
import type { CausalMetadata, OutcomeRecorder } from '../services/outcome-recorder';
import { canonicalJson, sha256Hex } from '../services/payload-hash';
import { toWalletView, type WalletView } from '../views';

export interface CreateWalletCommand {
  playerId: string;
  initialBalance: MoneyProps;
}

/** Name of the unique constraint guaranteeing one wallet per (player, currency). */
export const WALLET_PLAYER_CURRENCY_CONSTRAINT = 'wallets_player_currency_uq';

/**
 * Opens a wallet. A positive initial balance is recorded as an internal OPENING transaction with its
 * CREDIT ledger entry in the same SQL transaction, so balance and ledger agree from the first commit.
 */
export class CreateWalletUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly recorder: OutcomeRecorder,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly metrics: Metrics,
    private readonly logger: AppLogger,
  ) {}

  async execute(command: CreateWalletCommand, meta: CausalMetadata): Promise<WalletView> {
    const initialBalance = Money.from(command.initialBalance);

    const wallet = await withConcurrencyRetry(
      () =>
        this.uow.transactional(async (repositories) => {
          const now = this.clock.now();
          const walletId = this.ids.next();
          const opening = initialBalance.isPositive()
            ? { transactionId: this.ids.next(), ledgerEntryId: this.ids.next() }
            : undefined;
          const { wallet: opened, openingEntry } = Wallet.open({
            id: walletId,
            playerId: command.playerId,
            initialBalance,
            at: now,
            ...(opening ? { opening } : {}),
          });
          enrichContext({ walletId });
          await repositories.wallets.insert(opened);

          if (opening && openingEntry) {
            const openingTransaction = WagerTransaction.createOpening({
              id: opening.transactionId,
              walletId,
              playerId: command.playerId,
              money: initialBalance,
              payloadHash: sha256Hex(
                canonicalJson({
                  walletId,
                  playerId: command.playerId,
                  initialBalance: { amount: initialBalance.toString(), currency: initialBalance.currency },
                }),
              ),
              createdAt: now,
            });
            openingTransaction.markProcessed(undefined, now, opened.balance);
            await repositories.transactions.insert(openingTransaction);
            await repositories.ledger.insert(openingEntry);
            await repositories.outbox.insert([
              OutboxMessage.enqueue(WagerTransactionProcessed.from(openingTransaction, this.recorder.context({ meta, now }))),
              OutboxMessage.enqueue(WalletBalanceChanged.from(opened, openingEntry, this.recorder.context({ meta, now }))),
            ]);
            this.metrics.transactionOutcome({
              kind: openingTransaction.kind,
              status: openingTransaction.status,
              channel: 'http',
              replay: false,
            });
          }
          return opened;
        }),
      {
        operation: 'create_wallet',
        maxAttempts: 3,
        metrics: this.metrics,
        translate: (error) =>
          error.kind === 'unique_race' && error.constraint === WALLET_PLAYER_CURRENCY_CONSTRAINT
            ? new WalletAlreadyExistsError(command.playerId, initialBalance.currency)
            : undefined,
      },
    );

    this.logger.info({ walletId: wallet.id, currency: wallet.currency }, 'wallet created');
    return toWalletView(wallet);
  }
}

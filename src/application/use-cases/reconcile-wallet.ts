import { WalletNotFoundError } from '../errors';
import type { UnitOfWork } from '../ports/repositories';
import type { AppLogger, Metrics } from '../ports/system';
import type { ReconciliationView } from '../views';

/**
 * Recomputes the balance from the ledger and compares it with the materialised balance.
 *
 * Divergences are never corrected here: they are logged at error level, counted in a metric and
 * reported in the response. Fixing money requires a human decision and a compensating entry.
 */
export class ReconcileWalletUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly metrics: Metrics,
    private readonly logger: AppLogger,
  ) {}

  async execute(walletId: string): Promise<ReconciliationView> {
    // Holding the wallet lock gives a consistent (balance, ledger) pair without SERIALIZABLE.
    const view = await this.uow.transactional(async (repositories) => {
      const { wallet } = await repositories.wallets.lockById(walletId);
      if (!wallet) {
        throw new WalletNotFoundError(walletId);
      }
      const totals = await repositories.ledger.totals(walletId, wallet.currency);
      const calculated = totals.credits.subtract(totals.debits);
      const difference = wallet.balance.subtract(calculated);
      return {
        walletId,
        storedBalance: wallet.balance.toJSON(),
        calculatedBalance: calculated.toJSON(),
        difference: difference.toJSON(),
        consistent: difference.isZero(),
        checkedEntries: totals.entries,
      } satisfies ReconciliationView;
    });

    this.metrics.reconciliation(view.consistent);
    if (view.consistent) {
      this.logger.info({ walletId, checkedEntries: view.checkedEntries }, 'wallet reconciled');
    } else {
      this.logger.error(
        { walletId, checkedEntries: view.checkedEntries, difference: view.difference.amount },
        'wallet reconciliation divergence detected',
      );
    }
    return view;
  }
}

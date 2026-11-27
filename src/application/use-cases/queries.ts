import { InvalidRequestError, TransactionNotFoundError, WalletNotFoundError } from '../errors';
import type { UnitOfWork } from '../ports/repositories';
import {
  toLedgerEntryView,
  toTransactionView,
  toWalletView,
  type LedgerEntryView,
  type TransactionView,
  type WalletView,
} from '../views';

export interface LedgerPageView {
  items: LedgerEntryView[];
  /** Opaque cursor for the next page; null on the last page. */
  nextCursor: string | null;
}

export const LEDGER_DEFAULT_LIMIT = 50;
export const LEDGER_MAX_LIMIT = 200;

interface LedgerCursor {
  /** Wallet the cursor was issued for — a cursor cannot be replayed against another wallet. */
  w: string;
  /** Last wallet version returned. Versions are unique and gap-free per wallet → stable keyset pagination. */
  v: number;
}

function encodeCursor(cursor: LedgerCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string, walletId: string): LedgerCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<LedgerCursor>;
    if (parsed.w === walletId && Number.isInteger(parsed.v) && (parsed.v as number) >= 0) {
      return { w: parsed.w, v: parsed.v as number };
    }
  } catch {
    // fall through
  }
  throw new InvalidRequestError('cursor is invalid');
}

export class WalletQueries {
  constructor(private readonly uow: UnitOfWork) {}

  async getWallet(walletId: string): Promise<WalletView> {
    const wallet = await this.uow.read((repositories) => repositories.wallets.findById(walletId));
    if (!wallet) {
      throw new WalletNotFoundError(walletId);
    }
    return toWalletView(wallet);
  }

  async getLedger(walletId: string, cursor: string | undefined, limit: number = LEDGER_DEFAULT_LIMIT): Promise<LedgerPageView> {
    if (!Number.isInteger(limit) || limit < 1 || limit > LEDGER_MAX_LIMIT) {
      throw new InvalidRequestError(`limit must be an integer between 1 and ${LEDGER_MAX_LIMIT}`);
    }
    const afterVersion = cursor === undefined ? 0 : decodeCursor(cursor, walletId).v;
    return this.uow.read(async (repositories) => {
      const wallet = await repositories.wallets.findById(walletId);
      if (!wallet) {
        throw new WalletNotFoundError(walletId);
      }
      const page = await repositories.ledger.page(walletId, afterVersion, limit);
      return {
        items: page.items.map(toLedgerEntryView),
        nextCursor: page.nextAfterVersion === undefined ? null : encodeCursor({ w: walletId, v: page.nextAfterVersion }),
      };
    });
  }
}

export class TransactionQueries {
  constructor(private readonly uow: UnitOfWork) {}

  async getById(transactionId: string): Promise<TransactionView> {
    const transaction = await this.uow.read((repositories) => repositories.transactions.findById(transactionId));
    if (!transaction) {
      throw new TransactionNotFoundError(transactionId);
    }
    return toTransactionView(transaction);
  }

  async getByExternalId(providerId: string, externalTransactionId: string): Promise<TransactionView> {
    const transaction = await this.uow.read((repositories) =>
      repositories.transactions.findByProviderExternalId(providerId, externalTransactionId),
    );
    if (!transaction) {
      throw new TransactionNotFoundError(`${providerId}/${externalTransactionId}`);
    }
    return toTransactionView(transaction);
  }
}

import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { currentContext } from '../../../application/services/execution-context';
import { CreateWalletUseCase } from '../../../application/use-cases/create-wallet';
import { WalletQueries, type LedgerPageView } from '../../../application/use-cases/queries';
import { ReconcileWalletUseCase } from '../../../application/use-cases/reconcile-wallet';
import type { ReconciliationView, WalletView } from '../../../application/views';
import { CreateWalletBodySchema, LedgerQuerySchema, UuidSchema } from '../../contracts';
import { parseOrThrow } from '../validation';

@Controller('wallets')
export class WalletsController {
  constructor(
    @Inject(CreateWalletUseCase) private readonly createWallet: CreateWalletUseCase,
    @Inject(WalletQueries) private readonly queries: WalletQueries,
    @Inject(ReconcileWalletUseCase) private readonly reconcileWallet: ReconcileWalletUseCase,
  ) {}

  @Post()
  @HttpCode(201)
  async create(@Body() body: unknown): Promise<WalletView> {
    const command = parseOrThrow(CreateWalletBodySchema, body, 'wallet');
    return this.createWallet.execute(command, { correlationId: currentContext()?.correlationId ?? 'unknown' });
  }

  @Get(':walletId')
  async get(@Param('walletId') walletId: string): Promise<WalletView> {
    return this.queries.getWallet(parseOrThrow(UuidSchema, walletId, 'walletId'));
  }

  @Get(':walletId/ledger')
  async ledger(@Param('walletId') walletId: string, @Query() query: unknown): Promise<LedgerPageView> {
    const id = parseOrThrow(UuidSchema, walletId, 'walletId');
    const { cursor, limit } = parseOrThrow(LedgerQuerySchema, query, 'query');
    return this.queries.getLedger(id, cursor, limit);
  }

  @Post(':walletId/reconciliation')
  @HttpCode(200)
  async reconcile(@Param('walletId') walletId: string): Promise<ReconciliationView> {
    return this.reconcileWallet.execute(parseOrThrow(UuidSchema, walletId, 'walletId'));
  }
}

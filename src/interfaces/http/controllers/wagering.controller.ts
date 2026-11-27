import { Body, Controller, Get, Headers, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { currentContext } from '../../../application/services/execution-context';
import { TransactionQueries } from '../../../application/use-cases/queries';
import { SubmitWagerTransactionUseCase } from '../../../application/use-cases/submit-wager-transaction';
import type { TransactionResultView, TransactionView } from '../../../application/views';
import { WagerTransactionStatus } from '../../../domain/wagering/wager-transaction';
import { IdempotencyKeySchema, SubmitWagerBodySchema, UuidSchema } from '../../contracts';
import { assertActsAsProvider } from '../auth/provider-auth';
import { MissingIdempotencyKeyError, parseOrThrow } from '../validation';

/**
 * Status code is a pure function of the transaction status, so an idempotent replay returns exactly
 * the same status and body as the original answer (plus `idempotentReplay: true`).
 */
const STATUS_CODE: Record<WagerTransactionStatus, number> = {
  [WagerTransactionStatus.Processed]: 201,
  [WagerTransactionStatus.PendingReference]: 202,
  [WagerTransactionStatus.Rejected]: 422,
  [WagerTransactionStatus.Failed]: 422,
  [WagerTransactionStatus.Pending]: 202,
};

@Controller()
export class WageringController {
  constructor(
    @Inject(SubmitWagerTransactionUseCase) private readonly submit: SubmitWagerTransactionUseCase,
    @Inject(TransactionQueries) private readonly queries: TransactionQueries,
  ) {}

  @Post('wagering/transactions')
  async submitTransaction(
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TransactionResultView> {
    if (idempotencyKey === undefined || idempotencyKey === '') {
      throw new MissingIdempotencyKeyError();
    }
    const key = parseOrThrow(IdempotencyKeySchema, idempotencyKey, 'Idempotency-Key header');
    const command = parseOrThrow(SubmitWagerBodySchema, body, 'wager transaction');
    assertActsAsProvider(request, command.providerId);

    const result = await this.submit.execute(
      { ...command, idempotencyKey: key },
      { channel: 'http', correlationId: currentContext()?.correlationId ?? key },
    );
    if (result.type !== 'RESULT') {
      throw new Error('unexpected inbox result on the HTTP channel');
    }
    response.status(STATUS_CODE[result.result.status]);
    response.setHeader('Idempotent-Replay', String(result.result.idempotentReplay));
    return result.result;
  }

  @Get('wagering/transactions/:transactionId')
  async getTransaction(@Param('transactionId') transactionId: string): Promise<TransactionView> {
    return this.queries.getById(parseOrThrow(UuidSchema, transactionId, 'transactionId'));
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  async getByExternalId(
    @Param('providerId') providerId: string,
    @Param('externalTransactionId') externalTransactionId: string,
    @Req() request: Request,
  ): Promise<TransactionView> {
    assertActsAsProvider(request, providerId);
    return this.queries.getByExternalId(providerId, externalTransactionId);
  }
}

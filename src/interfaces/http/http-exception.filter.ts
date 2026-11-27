import { Catch, HttpException, Inject, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { ApplicationError, InvalidRequestError, type ErrorCategory } from '../../application/errors';
import { APP_LOGGER, type AppLogger } from '../../application/ports/system';
import { currentContext } from '../../application/services/execution-context';
import { DomainValidationError } from '../../domain/shared/domain-error';

/**
 * One error shape and one status mapping for every endpoint:
 *
 * | situation                                        | status | retry?                     |
 * |--------------------------------------------------|--------|----------------------------|
 * | invalid payload / missing Idempotency-Key        | 400    | no — fix the request       |
 * | unknown resource                                 | 404    | no                         |
 * | idempotency / external id conflict, dup. wallet  | 409    | no — different payload     |
 * | business rejection (transaction REJECTED/FAILED) | 422    | no — terminal outcome      |
 * | accepted, waiting for a reference                | 202    | no — poll the transaction  |
 * | transient infrastructure failure                 | 503    | yes, same request + key    |
 * | unexpected                                       | 500    | yes, with the same key     |
 *
 * (422/202/201 come from the transaction controller; this filter handles thrown errors.)
 */
const STATUS_BY_CATEGORY: Record<ErrorCategory, number> = {
  invalid: 400,
  not_found: 404,
  conflict: 409,
  transient: 503,
  unauthenticated: 401,
  forbidden: 403,
};

interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
  correlationId?: string;
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  constructor(@Inject(APP_LOGGER) private readonly logger: AppLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const { status, body } = this.describe(exception);
    const correlationId = currentContext()?.correlationId;
    if (correlationId) {
      body.correlationId = correlationId;
    }
    if (status === 503) {
      response.setHeader('Retry-After', '1');
    }
    if (status >= 500) {
      this.logger.error({ err: exception, status, code: body.error.code }, 'request failed');
    } else {
      this.logger.info({ status, code: body.error.code }, 'request rejected');
    }
    response.status(status).json(body);
  }

  private describe(exception: unknown): { status: number; body: ErrorBody } {
    if (exception instanceof ApplicationError) {
      const details = exception instanceof InvalidRequestError ? exception.details : undefined;
      return {
        status: STATUS_BY_CATEGORY[exception.category],
        body: { error: { code: exception.code, message: exception.message, ...(details ? { details } : {}) } },
      };
    }
    if (exception instanceof DomainValidationError) {
      return { status: 400, body: { error: { code: exception.code, message: exception.message } } };
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code =
        status === 400 ? 'INVALID_PAYLOAD' : status === 404 ? 'NOT_FOUND' : status === 413 ? 'PAYLOAD_TOO_LARGE' : 'HTTP_ERROR';
      return { status, body: { error: { code, message: status === 400 ? 'malformed request body' : exception.message } } };
    }
    return { status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'unexpected error' } } };
  }
}

import type { LoggerService } from '@nestjs/common';
import pino, { type Logger } from 'pino';
import { currentContext } from '../../application/services/execution-context';
import type { AppLogger } from '../../application/ports/system';

/**
 * JSON logs on stdout. Every line automatically carries the correlation fields of the current
 * request/message (correlationId, messageId, transactionId, walletId, providerId) through
 * AsyncLocalStorage. Payloads and amounts are never logged; known sensitive keys are redacted.
 */
export function createRootLogger(options: { level: string; instanceId: string; service?: string }): Logger {
  return pino({
    level: options.level,
    base: { service: options.service ?? 'wagering-processor', instanceId: options.instanceId },
    timestamp: pino.stdTimeFunctions.isoTime,
    messageKey: 'message',
    formatters: { level: (label) => ({ level: label }) },
    mixin: () => ({ ...currentContext() }),
    redact: {
      paths: [
        'authorization',
        'headers.authorization',
        'payload',
        'body',
        'data',
        'money',
        'balance',
        'password',
        'token',
        '*.payload',
        '*.body',
        '*.money',
      ],
      censor: '[redacted]',
    },
    serializers: { err: pino.stdSerializers.err },
  });
}

export class PinoAppLogger implements AppLogger {
  constructor(private readonly logger: Logger) {}

  debug(fields: Record<string, unknown>, message: string): void {
    this.logger.debug(fields, message);
  }

  info(fields: Record<string, unknown>, message: string): void {
    this.logger.info(fields, message);
  }

  warn(fields: Record<string, unknown>, message: string): void {
    this.logger.warn(fields, message);
  }

  error(fields: Record<string, unknown>, message: string): void {
    this.logger.error(fields, message);
  }
}

/** Routes NestJS framework logs through the same JSON logger. */
export class NestPinoLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, context?: string): void {
    this.logger.info({ context }, String(message));
  }

  error(message: unknown, trace?: string, context?: string): void {
    this.logger.error({ context, trace }, String(message));
  }

  warn(message: unknown, context?: string): void {
    this.logger.warn({ context }, String(message));
  }

  debug(message: unknown, context?: string): void {
    this.logger.debug({ context }, String(message));
  }

  verbose(message: unknown, context?: string): void {
    this.logger.trace({ context }, String(message));
  }
}

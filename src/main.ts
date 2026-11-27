import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';
import { AppModule } from './app.module';
import { runWithContext } from './application/services/execution-context';
import { loadConfig, type AppConfig } from './infrastructure/config/app-config';
import { createRootLogger, NestPinoLogger } from './infrastructure/observability/logger';
import { CorrelationIdSchema } from './interfaces/contracts';

/**
 * Opens a correlation scope per request: `X-Correlation-Id` is honoured when well-formed, otherwise
 * generated, echoed back, and attached to every log line written while handling the request.
 */
function correlationMiddleware(logger: Logger) {
  return (request: Request, response: Response, next: NextFunction): void => {
    const header = request.headers['x-correlation-id'];
    const parsed = CorrelationIdSchema.safeParse(Array.isArray(header) ? header[0] : header);
    const correlationId = parsed.success ? parsed.data : randomUUID();
    response.setHeader('X-Correlation-Id', correlationId);
    const startedAt = performance.now();
    response.on('finish', () => {
      if (request.path.startsWith('/health') || request.path === '/metrics') {
        return;
      }
      logger.info(
        {
          correlationId,
          method: request.method,
          path: request.route?.path ?? request.path,
          status: response.statusCode,
          durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
        },
        'http request',
      );
    });
    runWithContext({ correlationId }, () => next());
  };
}

export async function createApp(config: AppConfig, rootLogger?: Logger): Promise<INestApplication> {
  const logger = rootLogger ?? createRootLogger({ level: config.logLevel, instanceId: config.instanceId });
  const app = await NestFactory.create(AppModule.register(config, logger), {
    logger: new NestPinoLogger(logger),
    abortOnError: false,
  });
  app.use(correlationMiddleware(logger));
  return app;
}

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const logger = createRootLogger({ level: config.logLevel, instanceId: config.instanceId });
  const app = await createApp(config, logger);
  // SIGTERM/SIGINT → Nest shutdown hooks: stop workers, drain/release messages, close HTTP, close pool.
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
  await app.listen(config.port, '0.0.0.0');
  logger.info({ port: config.port }, 'wagering processor started');
}

if (import.meta.main) {
  bootstrap().catch((error: unknown) => {
    console.error(JSON.stringify({ level: 'fatal', message: 'bootstrap failed', error: String(error) }));
    process.exit(1);
  });
}

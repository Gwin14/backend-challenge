import type { SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import type { Logger } from 'pino';
import { UNIT_OF_WORK, type UnitOfWork } from './application/ports/repositories';
import {
  APP_LOGGER,
  CLOCK,
  EVENT_PUBLISHER,
  ID_GENERATOR,
  METRICS,
  type AppLogger,
  type Clock,
  type EventPublisher,
  type IdGenerator,
  type Metrics,
} from './application/ports/system';
import { OutcomeRecorder } from './application/services/outcome-recorder';
import { CreateWalletUseCase } from './application/use-cases/create-wallet';
import { PublishOutboxUseCase } from './application/use-cases/publish-outbox';
import { TransactionQueries, WalletQueries } from './application/use-cases/queries';
import { ReconcileWalletUseCase } from './application/use-cases/reconcile-wallet';
import { ResolvePendingReferencesUseCase } from './application/use-cases/resolve-pending-references';
import { SubmitWagerTransactionUseCase } from './application/use-cases/submit-wager-transaction';
import { ReferenceRetryPolicy } from './domain/wagering/reference-retry-policy';
import { WagerProcessor } from './domain/wagering/wager-processor';
import { APP_CONFIG, type AppConfig } from './infrastructure/config/app-config';
import { createSqsClient, resolveQueueUrl, type QueueUrls } from './infrastructure/messaging/sqs';
import { SqsEventPublisher } from './infrastructure/messaging/sqs-event-publisher';
import { PinoAppLogger } from './infrastructure/observability/logger';
import { PrometheusMetrics } from './infrastructure/observability/prometheus-metrics';
import { createOrm, MikroOrmUnitOfWork } from './infrastructure/persistence/orm';
import { SystemClock, UuidV7Generator } from './infrastructure/system';
import { BackgroundWorkers, InfrastructureLifecycle } from './infrastructure/workers/lifecycle';
import { PollingWorker } from './infrastructure/workers/polling-worker';
import { AllowAllProviderIdentity, PROVIDER_IDENTITY, ProviderAuthGuard } from './interfaces/http/auth/provider-auth';
import { HealthController } from './interfaces/http/controllers/health.controller';
import { WageringController } from './interfaces/http/controllers/wagering.controller';
import { WalletsController } from './interfaces/http/controllers/wallets.controller';
import { HttpExceptionFilter } from './interfaces/http/http-exception.filter';
import { WagerQueueConsumer } from './interfaces/sqs/wager-queue-consumer';
import {
  ORM,
  OUTBOX_WORKER,
  PENDING_REFERENCE_WORKER,
  QUEUE_RESOLVER,
  REFERENCE_RETRY_POLICY,
  ROOT_LOGGER,
  SQS_CLIENT,
} from './tokens';

type QueueResolver = () => Promise<QueueUrls>;

/** Resolves queue URLs once (lazily, so the app can boot while SQS is still starting). */
function memoizedQueueResolver(client: SQSClient, config: AppConfig): QueueResolver {
  let cached: Promise<QueueUrls> | undefined;
  return () => {
    cached ??= Promise.all([
      resolveQueueUrl(client, config.sqs.wagerQueueName),
      resolveQueueUrl(client, config.sqs.wagerDlqName),
      resolveQueueUrl(client, config.sqs.eventsQueueName),
    ])
      .then(([wager, wagerDlq, events]) => ({ wager, wagerDlq, events }))
      .catch((error: unknown) => {
        cached = undefined;
        throw error;
      });
    return cached;
  };
}

/**
 * Composition root. The domain and application layers are framework-free; Nest only wires them with
 * factory providers here.
 */
@Module({})
export class AppModule {
  static register(config: AppConfig, rootLogger: Logger): DynamicModule {
    return {
      module: AppModule,
      controllers: [WalletsController, WageringController, HealthController],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: ROOT_LOGGER, useValue: rootLogger },
        { provide: APP_LOGGER, useFactory: (root: Logger) => new PinoAppLogger(root), inject: [ROOT_LOGGER] },
        { provide: PrometheusMetrics, useFactory: () => new PrometheusMetrics({ instance: config.instanceId }) },
        { provide: METRICS, useExisting: PrometheusMetrics },
        { provide: CLOCK, useClass: SystemClock },
        { provide: ID_GENERATOR, useClass: UuidV7Generator },

        // persistence
        { provide: ORM, useFactory: () => createOrm(config.database) },
        {
          provide: UNIT_OF_WORK,
          useFactory: (orm: MikroORM) => new MikroOrmUnitOfWork(orm, config.database),
          inject: [ORM],
        },

        // messaging
        { provide: SQS_CLIENT, useFactory: () => createSqsClient(config.aws) },
        {
          provide: QUEUE_RESOLVER,
          useFactory: (client: SQSClient) => memoizedQueueResolver(client, config),
          inject: [SQS_CLIENT],
        },
        {
          provide: EVENT_PUBLISHER,
          useFactory: (client: SQSClient, queues: QueueResolver) =>
            new SqsEventPublisher(client, async () => (await queues()).events),
          inject: [SQS_CLIENT, QUEUE_RESOLVER],
        },

        // domain services & policies
        { provide: WagerProcessor, useValue: new WagerProcessor() },
        {
          provide: REFERENCE_RETRY_POLICY,
          useValue: ReferenceRetryPolicy.of({
            maxAttempts: config.pendingReferences.maxAttempts,
            baseDelayMs: config.pendingReferences.baseDelayMs,
            maxDelayMs: config.pendingReferences.maxDelayMs,
          }),
        },
        { provide: OutcomeRecorder, useFactory: (ids: IdGenerator) => new OutcomeRecorder(ids), inject: [ID_GENERATOR] },

        // use cases
        {
          provide: SubmitWagerTransactionUseCase,
          useFactory: (
            uow: UnitOfWork,
            processor: WagerProcessor,
            recorder: OutcomeRecorder,
            policy: ReferenceRetryPolicy,
            clock: Clock,
            ids: IdGenerator,
            metrics: Metrics,
            logger: AppLogger,
          ) => new SubmitWagerTransactionUseCase(uow, processor, recorder, policy, clock, ids, metrics, logger),
          inject: [UNIT_OF_WORK, WagerProcessor, OutcomeRecorder, REFERENCE_RETRY_POLICY, CLOCK, ID_GENERATOR, METRICS, APP_LOGGER],
        },
        {
          provide: ResolvePendingReferencesUseCase,
          useFactory: (
            uow: UnitOfWork,
            processor: WagerProcessor,
            recorder: OutcomeRecorder,
            policy: ReferenceRetryPolicy,
            clock: Clock,
            ids: IdGenerator,
            metrics: Metrics,
            logger: AppLogger,
          ) => new ResolvePendingReferencesUseCase(uow, processor, recorder, policy, clock, ids, metrics, logger),
          inject: [UNIT_OF_WORK, WagerProcessor, OutcomeRecorder, REFERENCE_RETRY_POLICY, CLOCK, ID_GENERATOR, METRICS, APP_LOGGER],
        },
        {
          provide: CreateWalletUseCase,
          useFactory: (uow: UnitOfWork, recorder: OutcomeRecorder, clock: Clock, ids: IdGenerator, metrics: Metrics, logger: AppLogger) =>
            new CreateWalletUseCase(uow, recorder, clock, ids, metrics, logger),
          inject: [UNIT_OF_WORK, OutcomeRecorder, CLOCK, ID_GENERATOR, METRICS, APP_LOGGER],
        },
        {
          provide: ReconcileWalletUseCase,
          useFactory: (uow: UnitOfWork, metrics: Metrics, logger: AppLogger) => new ReconcileWalletUseCase(uow, metrics, logger),
          inject: [UNIT_OF_WORK, METRICS, APP_LOGGER],
        },
        {
          provide: PublishOutboxUseCase,
          useFactory: (uow: UnitOfWork, publisher: EventPublisher, clock: Clock, metrics: Metrics, logger: AppLogger) =>
            new PublishOutboxUseCase(uow, publisher, clock, metrics, logger, {
              baseDelayMs: config.outbox.retryBaseMs,
              maxDelayMs: config.outbox.retryMaxMs,
            }),
          inject: [UNIT_OF_WORK, EVENT_PUBLISHER, CLOCK, METRICS, APP_LOGGER],
        },
        { provide: WalletQueries, useFactory: (uow: UnitOfWork) => new WalletQueries(uow), inject: [UNIT_OF_WORK] },
        { provide: TransactionQueries, useFactory: (uow: UnitOfWork) => new TransactionQueries(uow), inject: [UNIT_OF_WORK] },

        // background processing
        {
          provide: WagerQueueConsumer,
          useFactory: (
            client: SQSClient,
            queues: QueueResolver,
            submit: SubmitWagerTransactionUseCase,
            metrics: Metrics,
            logger: AppLogger,
          ) =>
            new WagerQueueConsumer(
              client,
              config.sqs,
              async () => {
                const urls = await queues();
                return { wager: urls.wager, deadLetter: urls.wagerDlq };
              },
              submit,
              metrics,
              logger,
              config.faultInjection,
            ),
          inject: [SQS_CLIENT, QUEUE_RESOLVER, SubmitWagerTransactionUseCase, METRICS, APP_LOGGER],
        },
        {
          provide: OUTBOX_WORKER,
          useFactory: (publish: PublishOutboxUseCase, logger: AppLogger) => {
            let lastSample = 0;
            return new PollingWorker({
              name: 'outbox-publisher',
              intervalMs: config.outbox.pollIntervalMs,
              logger,
              tick: async () => {
                const summary = await publish.runOnce(config.outbox.batchSize);
                if (Date.now() - lastSample >= 1_000) {
                  lastSample = Date.now();
                  await publish.sampleLag();
                }
                return summary.claimed === config.outbox.batchSize && summary.failed === 0;
              },
            });
          },
          inject: [PublishOutboxUseCase, APP_LOGGER],
        },
        {
          provide: PENDING_REFERENCE_WORKER,
          useFactory: (resolve: ResolvePendingReferencesUseCase, logger: AppLogger) =>
            new PollingWorker({
              name: 'pending-reference-resolver',
              intervalMs: config.pendingReferences.pollIntervalMs,
              logger,
              tick: async () => {
                const summary = await resolve.runOnce(config.pendingReferences.batchSize);
                return summary.examined === config.pendingReferences.batchSize;
              },
            }),
          inject: [ResolvePendingReferencesUseCase, APP_LOGGER],
        },
        BackgroundWorkers,
        InfrastructureLifecycle,

        // HTTP cross-cutting concerns
        { provide: PROVIDER_IDENTITY, useClass: AllowAllProviderIdentity },
        { provide: APP_GUARD, useClass: ProviderAuthGuard },
        { provide: APP_FILTER, useClass: HttpExceptionFilter },
      ],
    };
  }
}

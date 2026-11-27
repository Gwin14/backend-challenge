import type { SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import {
  Inject,
  Injectable,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { APP_LOGGER, type AppLogger } from '../../application/ports/system';
import { WagerQueueConsumer } from '../../interfaces/sqs/wager-queue-consumer';
import { OUTBOX_WORKER, ORM, PENDING_REFERENCE_WORKER, SQS_CLIENT } from '../../tokens';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import type { PollingWorker } from './polling-worker';

/**
 * Starts background loops once the application is bootstrapped and stops them first on shutdown
 * (SIGTERM): stop polling → finish in-flight work / give messages back → then the HTTP server and
 * finally the database pool close (see `InfrastructureLifecycle`).
 */
@Injectable()
export class BackgroundWorkers implements OnApplicationBootstrap, BeforeApplicationShutdown {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(WagerQueueConsumer) private readonly consumer: WagerQueueConsumer,
    @Inject(OUTBOX_WORKER) private readonly outbox: PollingWorker,
    @Inject(PENDING_REFERENCE_WORKER) private readonly pendingReferences: PollingWorker,
    @Inject(APP_LOGGER) private readonly logger: AppLogger,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.sqs.consumerEnabled) {
      this.consumer.start();
    }
    if (this.config.outbox.enabled) {
      this.outbox.start();
    }
    if (this.config.pendingReferences.enabled) {
      this.pendingReferences.start();
    }
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    this.logger.info({ signal }, 'shutting down background workers');
    const grace = this.config.shutdownGraceMs;
    await Promise.all([this.consumer.stop(grace), this.outbox.stop(grace), this.pendingReferences.stop(grace)]);
  }
}

@Injectable()
export class InfrastructureLifecycle implements OnApplicationShutdown {
  constructor(
    @Inject(ORM) private readonly orm: MikroORM,
    @Inject(SQS_CLIENT) private readonly sqs: SQSClient,
    @Inject(APP_LOGGER) private readonly logger: AppLogger,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    await this.orm.close(true);
    this.sqs.destroy();
    this.logger.info({}, 'infrastructure connections closed');
  }
}

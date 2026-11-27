import type { OutboxRetryPolicy } from '../../domain/messaging/outbox-message';
import type { UnitOfWork } from '../ports/repositories';
import type { AppLogger, Clock, EventPublisher, Metrics } from '../ports/system';

export interface PublishSummary {
  claimed: number;
  published: number;
  failed: number;
}

/**
 * Publishes committed outbox events (at-least-once).
 *
 * Claim, publish and mark happen inside one SQL transaction holding `FOR UPDATE SKIP LOCKED` row locks:
 * - concurrent publishers (any number of instances) never claim the same row at the same time;
 * - if the process dies after publishing but before committing, the locks vanish with the connection
 *   and another instance publishes again — a duplicate, which consumers drop by `eventId`
 *   (and SQS FIFO also drops within its 5-minute deduplication window, as an optimisation).
 */
export class PublishOutboxUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly publisher: EventPublisher,
    private readonly clock: Clock,
    private readonly metrics: Metrics,
    private readonly logger: AppLogger,
    private readonly retryPolicy: OutboxRetryPolicy,
  ) {}

  async runOnce(batchSize: number): Promise<PublishSummary> {
    return this.uow.transactional(async (repositories) => {
      const batch = await repositories.outbox.claimDue(this.clock.now(), batchSize);
      if (batch.length === 0) {
        return { claimed: 0, published: 0, failed: 0 };
      }

      let publishedIds: Set<string>;
      let failures: Map<string, string>;
      try {
        const result = await this.publisher.publishBatch(batch);
        publishedIds = new Set(result.publishedIds);
        failures = new Map(result.failed.map((failure) => [failure.id, failure.error]));
      } catch (error) {
        publishedIds = new Set();
        const message = error instanceof Error ? error.message : String(error);
        failures = new Map(batch.map((message_) => [message_.id, message]));
        this.logger.warn({ err: error, batch: batch.length }, 'outbox batch publish failed');
      }

      const now = this.clock.now();
      const published = batch.filter((message) => publishedIds.has(message.id));
      const failed = batch.filter((message) => !publishedIds.has(message.id));
      for (const message of published) {
        message.markPublished(now);
      }
      for (const message of failed) {
        message.scheduleRetry(now, this.retryPolicy);
      }
      await repositories.outbox.markPublished(published);
      if (failed.length > 0) {
        const reason = failures.values().next().value ?? 'not acknowledged by broker';
        await repositories.outbox.saveRetry(failed, reason);
      }

      this.metrics.outboxPublished(published.length);
      if (failed.length > 0) {
        this.metrics.outboxPublishFailed(failed.length);
      }
      return { claimed: batch.length, published: published.length, failed: failed.length };
    });
  }

  /** Samples pending count and lag (age of the oldest unpublished event) for metrics. */
  async sampleLag(): Promise<{ pending: number; lagSeconds: number }> {
    const stats = await this.uow.read((repositories) => repositories.outbox.stats());
    const lagSeconds = stats.oldestPendingAt
      ? Math.max(0, (this.clock.now().getTime() - stats.oldestPendingAt.getTime()) / 1000)
      : 0;
    this.metrics.outboxState(stats.pending, lagSeconds);
    return { pending: stats.pending, lagSeconds };
  }
}

import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Channel, LockConflictKind, Metrics } from '../../application/ports/system';

/** Prometheus implementation of the application's metrics port. Exposed on GET /metrics. */
export class PrometheusMetrics implements Metrics {
  readonly registry = new Registry();

  private readonly transactions = new Counter({
    name: 'wagering_transactions_total',
    help: 'Wager transactions by kind, final status, entry channel and whether the answer was an idempotent replay',
    labelNames: ['kind', 'status', 'channel', 'replay'] as const,
    registers: [this.registry],
  });
  private readonly duplicates = new Counter({
    name: 'wagering_duplicates_detected_total',
    help: 'Duplicate deliveries detected (idempotency key replay or inbox hit)',
    labelNames: ['source'] as const,
    registers: [this.registry],
  });
  private readonly idempotencyConflicts = new Counter({
    name: 'wagering_idempotency_conflicts_total',
    help: 'Same key / message id / external id reused with a different payload',
    labelNames: ['type'] as const,
    registers: [this.registry],
  });
  private readonly retries = new Counter({
    name: 'wagering_retries_total',
    help: 'Unit-of-work retries after a lost race',
    labelNames: ['operation', 'reason'] as const,
    registers: [this.registry],
  });
  private readonly lockConflicts = new Counter({
    name: 'wagering_lock_conflicts_total',
    help: 'Concurrency conflicts reported by the database (lock timeout, deadlock, serialization, unique race, version)',
    labelNames: ['kind'] as const,
    registers: [this.registry],
  });
  private readonly lockWaitHistogram = new Histogram({
    name: 'wagering_wallet_lock_wait_seconds',
    help: 'Time spent waiting for the wallet row lock',
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });
  private readonly duration = new Histogram({
    name: 'wagering_processing_duration_seconds',
    help: 'End-to-end processing latency of a wager transaction submission',
    labelNames: ['channel', 'outcome'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });
  private readonly sqsMessages = new Counter({
    name: 'wagering_sqs_messages_total',
    help: 'Queue messages by handling result',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });
  private readonly dlq = new Counter({
    name: 'wagering_sqs_dead_lettered_total',
    help: 'Messages moved to the DLQ by reason',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });
  private readonly outboxPublishedCounter = new Counter({
    name: 'wagering_outbox_published_total',
    help: 'Outbox events published',
    registers: [this.registry],
  });
  private readonly outboxFailedCounter = new Counter({
    name: 'wagering_outbox_publish_failures_total',
    help: 'Outbox events whose publication failed and was rescheduled',
    registers: [this.registry],
  });
  private readonly outboxPending = new Gauge({
    name: 'wagering_outbox_pending',
    help: 'Unpublished outbox events',
    registers: [this.registry],
  });
  private readonly outboxLag = new Gauge({
    name: 'wagering_outbox_lag_seconds',
    help: 'Age of the oldest unpublished outbox event',
    registers: [this.registry],
  });
  private readonly pendingReference = new Counter({
    name: 'wagering_pending_reference_attempts_total',
    help: 'Scheduled resolution attempts of PENDING_REFERENCE transactions by result',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });
  private readonly reconciliations = new Counter({
    name: 'wagering_reconciliations_total',
    help: 'Wallet reconciliations by result',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });
  private readonly divergences = new Counter({
    name: 'wagering_reconciliation_divergences_total',
    help: 'Reconciliations where the stored balance differed from the ledger',
    registers: [this.registry],
  });

  constructor(defaultLabels: Record<string, string> = {}) {
    this.registry.setDefaultLabels(defaultLabels);
    try {
      collectDefaultMetrics({ register: this.registry });
    } catch {
      // Some runtime probes may be unavailable; business metrics do not depend on them.
    }
  }

  transactionOutcome(labels: { kind: string; status: string; channel: Channel; replay: boolean }): void {
    this.transactions.inc({ ...labels, replay: String(labels.replay) });
  }

  duplicateDetected(source: 'idempotency_key' | 'inbox'): void {
    this.duplicates.inc({ source });
  }

  idempotencyConflict(type: 'payload_mismatch' | 'external_id' | 'message_id'): void {
    this.idempotencyConflicts.inc({ type });
  }

  retry(operation: string, reason: string): void {
    this.retries.inc({ operation, reason });
  }

  lockConflict(kind: LockConflictKind): void {
    this.lockConflicts.inc({ kind });
  }

  lockWait(seconds: number): void {
    this.lockWaitHistogram.observe(seconds);
  }

  processingDuration(labels: { channel: Channel; outcome: string }, seconds: number): void {
    this.duration.observe(labels, seconds);
  }

  sqsMessage(result: 'acked' | 'retry' | 'dead_lettered' | 'released'): void {
    this.sqsMessages.inc({ result });
  }

  deadLettered(reason: string): void {
    this.dlq.inc({ reason });
  }

  outboxPublished(count: number): void {
    if (count > 0) {
      this.outboxPublishedCounter.inc(count);
    }
  }

  outboxPublishFailed(count: number): void {
    if (count > 0) {
      this.outboxFailedCounter.inc(count);
    }
  }

  outboxState(pending: number, lagSeconds: number): void {
    this.outboxPending.set(pending);
    this.outboxLag.set(lagSeconds);
  }

  pendingReferenceAttempt(result: string): void {
    this.pendingReference.inc({ result });
  }

  reconciliation(consistent: boolean): void {
    this.reconciliations.inc({ result: consistent ? 'consistent' : 'divergent' });
    if (!consistent) {
      this.divergences.inc();
    }
  }
}

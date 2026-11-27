import type { OutboxMessage } from '../../domain/messaging/outbox-message';

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** Time-ordered unique id (UUIDv7). */
  next(): string;
}

export interface AppLogger {
  debug(fields: Record<string, unknown>, message: string): void;
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface PublishBatchResult {
  publishedIds: string[];
  failed: Array<{ id: string; error: string }>;
}

/** Destination of integration events (SQS in production). Must be safe to call more than once per event. */
export interface EventPublisher {
  publishBatch(messages: OutboxMessage[]): Promise<PublishBatchResult>;
}

export type Channel = 'http' | 'sqs' | 'worker';

export type LockConflictKind = 'lock_timeout' | 'deadlock' | 'serialization' | 'unique_race' | 'version_conflict';

/** Metrics the application emits. Implemented with Prometheus in infrastructure. */
export interface Metrics {
  transactionOutcome(labels: { kind: string; status: string; channel: Channel; replay: boolean }): void;
  duplicateDetected(source: 'idempotency_key' | 'inbox'): void;
  idempotencyConflict(type: 'payload_mismatch' | 'external_id' | 'message_id'): void;
  retry(operation: string, reason: string): void;
  lockConflict(kind: LockConflictKind): void;
  lockWait(seconds: number): void;
  processingDuration(labels: { channel: Channel; outcome: string }, seconds: number): void;
  sqsMessage(result: 'acked' | 'retry' | 'dead_lettered' | 'released'): void;
  deadLettered(reason: string): void;
  outboxPublished(count: number): void;
  outboxPublishFailed(count: number): void;
  outboxState(pending: number, lagSeconds: number): void;
  pendingReferenceAttempt(result: string): void;
  reconciliation(consistent: boolean): void;
}

export const CLOCK = Symbol('Clock');
export const ID_GENERATOR = Symbol('IdGenerator');
export const APP_LOGGER = Symbol('AppLogger');
export const EVENT_PUBLISHER = Symbol('EventPublisher');
export const METRICS = Symbol('Metrics');

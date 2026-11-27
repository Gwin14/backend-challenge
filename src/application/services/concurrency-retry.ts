import { setTimeout as sleep } from 'node:timers/promises';
import { ConcurrencyConflictError, TransientInfrastructureError } from '../errors';
import type { Metrics } from '../ports/system';

export interface RetryOptions {
  operation: string;
  maxAttempts: number;
  metrics: Metrics;
  /** Lets the caller turn a specific conflict into a domain answer instead of a retry. */
  translate?: (error: ConcurrencyConflictError) => Error | undefined;
}

/**
 * Re-runs a whole unit of work when the database reports a lost race (unique violation, deadlock,
 * serialization failure, version mismatch). Each attempt is a brand-new SQL transaction, so a retry
 * observes the winner's committed state (e.g. finds the transaction inserted by the concurrent request
 * and answers with an idempotent replay). Bounded: after `maxAttempts` the error surfaces as transient.
 */
export async function withConcurrencyRetry<T>(work: () => Promise<T>, options: RetryOptions): Promise<T> {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof ConcurrencyConflictError)) {
        throw error;
      }
      options.metrics.lockConflict(error.kind);
      const translated = options.translate?.(error);
      if (translated) {
        throw translated;
      }
      if (attempt >= options.maxAttempts) {
        throw new TransientInfrastructureError(
          `${options.operation}: ${error.kind} persisted after ${attempt} attempts`,
          { cause: error },
        );
      }
      options.metrics.retry(options.operation, error.kind);
      // Small jittered pause so racing workers do not collide again in lock-step.
      await sleep(5 + Math.floor(Math.random() * 20) * attempt);
    }
  }
}

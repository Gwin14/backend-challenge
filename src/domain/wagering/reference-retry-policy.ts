import { DomainValidationError } from '../shared/domain-error';

/**
 * Exponential backoff for transactions waiting on a referenced transaction (PENDING_REFERENCE).
 *
 * delay(n) = min(baseDelayMs * 2^n, maxDelayMs), where n is the number of failed resolution attempts
 * so far. After `maxAttempts` failed attempts the transaction is REJECTED with REFERENCE_NOT_FOUND.
 */
export class ReferenceRetryPolicy {
  private constructor(
    public readonly maxAttempts: number,
    public readonly baseDelayMs: number,
    public readonly maxDelayMs: number,
  ) {}

  static of(props: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number }): ReferenceRetryPolicy {
    const { maxAttempts, baseDelayMs, maxDelayMs } = props;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new DomainValidationError('maxAttempts must be a positive integer');
    }
    if (!Number.isInteger(baseDelayMs) || baseDelayMs < 1 || !Number.isInteger(maxDelayMs) || maxDelayMs < baseDelayMs) {
      throw new DomainValidationError('delays must be positive integers with maxDelayMs >= baseDelayMs');
    }
    return new ReferenceRetryPolicy(maxAttempts, baseDelayMs, maxDelayMs);
  }

  delayFor(failedAttempts: number): number {
    // 2^30 already exceeds any sane max delay; clamp the exponent to avoid Infinity.
    const exponent = Math.min(Math.max(failedAttempts, 0), 30);
    return Math.min(this.baseDelayMs * 2 ** exponent, this.maxDelayMs);
  }

  nextAttemptAt(now: Date, failedAttempts: number): Date {
    return new Date(now.getTime() + this.delayFor(failedAttempts));
  }

  isExhausted(failedAttempts: number): boolean {
    return failedAttempts >= this.maxAttempts;
  }
}

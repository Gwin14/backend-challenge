import { WagerTransactionFailed } from '../../domain/events/wagering-events';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import { FailureCode } from '../../domain/wagering/failure-code';
import type { ReferenceRetryPolicy } from '../../domain/wagering/reference-retry-policy';
import type { WagerProcessor } from '../../domain/wagering/wager-processor';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction';
import { ConcurrencyConflictError, TransientInfrastructureError } from '../errors';
import type { UnitOfWork } from '../ports/repositories';
import type { AppLogger, Clock, IdGenerator, Metrics } from '../ports/system';
import { withConcurrencyRetry } from '../services/concurrency-retry';
import { runWithContext } from '../services/execution-context';
import type { OutcomeRecorder } from '../services/outcome-recorder';

export type ResolutionResult =
  | 'PROCESSED'
  | 'REJECTED'
  | 'RESCHEDULED'
  | 'FAILED'
  /** Another instance handled it first, or it is not due anymore. */
  | 'SKIPPED'
  /** Unexpected error: attempt counted, retried later. */
  | 'ERROR';

export interface ResolutionSummary {
  examined: number;
  results: Partial<Record<ResolutionResult, number>>;
}

/**
 * Scheduled resolution of PENDING_REFERENCE transactions (operations that arrived before the
 * operation they reference). Safe with any number of concurrent workers: each candidate is
 * re-read under the wallet lock and skipped if someone else already moved it.
 */
export class ResolvePendingReferencesUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly processor: WagerProcessor,
    private readonly recorder: OutcomeRecorder,
    private readonly retryPolicy: ReferenceRetryPolicy,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly metrics: Metrics,
    private readonly logger: AppLogger,
  ) {}

  async runOnce(limit: number): Promise<ResolutionSummary> {
    const candidates = await this.uow.read((repositories) =>
      repositories.transactions.findDuePendingReferences(this.clock.now(), limit),
    );
    const summary: ResolutionSummary = { examined: candidates.length, results: {} };
    for (const candidate of candidates) {
      const result = await runWithContext(
        { correlationId: `pending-reference:${candidate.id}`, transactionId: candidate.id, walletId: candidate.walletId },
        () => this.resolve(candidate.id, candidate.walletId),
      );
      summary.results[result] = (summary.results[result] ?? 0) + 1;
      this.metrics.pendingReferenceAttempt(result);
    }
    return summary;
  }

  async resolve(transactionId: string, walletId: string): Promise<ResolutionResult> {
    try {
      return await withConcurrencyRetry(() => this.attempt(transactionId, walletId), {
        operation: 'resolve_pending_reference',
        maxAttempts: 3,
        metrics: this.metrics,
      });
    } catch (error) {
      if (error instanceof TransientInfrastructureError) {
        // Nothing was written; the candidate stays due and is picked up again on the next tick.
        this.logger.warn({ transactionId, reason: error.reason }, 'pending reference resolution deferred');
        return 'ERROR';
      }
      return this.recordUnexpectedFailure(transactionId, walletId, error);
    }
  }

  private async attempt(transactionId: string, walletId: string): Promise<ResolutionResult> {
    return this.uow.transactional(async (repositories) => {
      const now = this.clock.now();
      // Lock order is always wallet → transaction, the same as the submit path: no deadlock cycle.
      const { wallet, waitMs } = await repositories.wallets.lockById(walletId);
      this.metrics.lockWait(waitMs / 1000);
      const transaction = await repositories.transactions.lockById(transactionId);
      if (
        !wallet ||
        !transaction ||
        transaction.status !== WagerTransactionStatus.PendingReference ||
        (transaction.nextReferenceAttemptAt && transaction.nextReferenceAttemptAt.getTime() > now.getTime())
      ) {
        return 'SKIPPED';
      }

      const referenceExternalId = transaction.referenceExternalTransactionId;
      const reference =
        referenceExternalId === undefined
          ? undefined
          : await repositories.transactions.findByProviderExternalId(transaction.providerId, referenceExternalId);
      const referenceAlreadyReversed = reference ? await repositories.transactions.isReversed(reference.id) : false;

      const expectedWalletVersion = wallet.version;
      const outcome = this.processor.process({
        wallet,
        transaction,
        reference,
        referenceAlreadyReversed,
        ledgerEntryId: this.ids.next(),
        now,
        retryPolicy: this.retryPolicy,
      });
      await this.recorder.record(repositories, {
        wallet,
        expectedWalletVersion,
        transaction,
        outcome,
        isNew: false,
        meta: { correlationId: `pending-reference:${transaction.id}`, causationId: transaction.id },
        now,
      });

      if (outcome.type !== 'REFERENCE_RESCHEDULED') {
        this.metrics.transactionOutcome({
          kind: transaction.kind,
          status: transaction.status,
          channel: 'worker',
          replay: false,
        });
      }
      this.logger.info(
        {
          transactionId: transaction.id,
          status: transaction.status,
          failureCode: transaction.failureCode,
          referenceAttempts: transaction.referenceAttempts,
        },
        'pending reference attempt',
      );
      switch (outcome.type) {
        case 'PROCESSED':
          return 'PROCESSED';
        case 'REJECTED':
          return 'REJECTED';
        default:
          return 'RESCHEDULED';
      }
    });
  }

  /**
   * A non-transient, unexpected error (bug, data problem). Counts as an attempt; when the budget is
   * spent the transaction becomes FAILED (terminal, auditable) instead of looping forever.
   */
  private async recordUnexpectedFailure(transactionId: string, walletId: string, cause: unknown): Promise<ResolutionResult> {
    this.logger.error({ transactionId, err: cause }, 'pending reference resolution failed unexpectedly');
    try {
      return await this.uow.transactional(async (repositories) => {
        const now = this.clock.now();
        await repositories.wallets.lockById(walletId);
        const transaction = await repositories.transactions.lockById(transactionId);
        if (!transaction || transaction.status !== WagerTransactionStatus.PendingReference) {
          return 'SKIPPED';
        }
        if (transaction.registerReferenceMiss(now, this.retryPolicy) === 'EXHAUSTED') {
          transaction.fail(FailureCode.ProcessingError, now);
          await repositories.transactions.update(transaction, WagerTransactionStatus.PendingReference);
          const context = this.recorder.context({
            meta: { correlationId: `pending-reference:${transaction.id}`, causationId: transaction.id },
            now,
          });
          await repositories.outbox.insert([OutboxMessage.enqueue(WagerTransactionFailed.from(transaction, context))]);
          this.metrics.transactionOutcome({ kind: transaction.kind, status: transaction.status, channel: 'worker', replay: false });
          return 'FAILED';
        }
        await repositories.transactions.update(transaction, WagerTransactionStatus.PendingReference);
        return 'ERROR';
      });
    } catch (error) {
      if (error instanceof ConcurrencyConflictError || error instanceof TransientInfrastructureError) {
        return 'ERROR';
      }
      this.logger.error({ transactionId, err: error }, 'could not record pending reference failure');
      return 'ERROR';
    }
  }
}

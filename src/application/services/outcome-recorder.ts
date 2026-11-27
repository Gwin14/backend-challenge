import type { EventContext, IntegrationEvent } from '../../domain/events/integration-event';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../../domain/events/wagering-events';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import type { ProcessingOutcome } from '../../domain/wagering/wager-processor';
import { WagerTransactionStatus, type WagerTransaction } from '../../domain/wagering/wager-transaction';
import type { Wallet } from '../../domain/wallet/wallet';
import type { TransactionalRepositories } from '../ports/repositories';
import type { IdGenerator } from '../ports/system';

export interface CausalMetadata {
  correlationId: string;
  causationId?: string;
}

export interface RecordOutcomeInput {
  wallet: Wallet;
  /** Wallet version read under the lock, before processing. */
  expectedWalletVersion: number;
  transaction: WagerTransaction;
  outcome: ProcessingOutcome;
  /** Fresh transaction (insert) or a PENDING_REFERENCE retry (conditional update). */
  isNew: boolean;
  meta: CausalMetadata;
  now: Date;
}

/**
 * Writes everything a processing outcome implies — transaction row, wallet balance, ledger entry and
 * outbox events — through the repositories of ONE unit of work. Used by every entry point (HTTP, SQS,
 * pending-reference worker) so the persistence rules exist in a single place.
 *
 * Write order matters for the schema guarantees: transaction → wallet → ledger (the ledger trigger
 * checks the transaction status and the chain), then the outbox.
 */
export class OutcomeRecorder {
  constructor(private readonly ids: IdGenerator) {}

  async record(repositories: TransactionalRepositories, input: RecordOutcomeInput): Promise<void> {
    const { transaction, outcome, wallet } = input;

    if (input.isNew) {
      await repositories.transactions.insert(transaction);
    } else {
      await repositories.transactions.update(transaction, WagerTransactionStatus.PendingReference);
    }

    const events: Array<IntegrationEvent<unknown>> = [];
    switch (outcome.type) {
      case 'PROCESSED':
        events.push(WagerTransactionProcessed.from(transaction, this.context(input)));
        if (outcome.entry) {
          await repositories.wallets.saveMovement(wallet, input.expectedWalletVersion);
          await repositories.ledger.insert(outcome.entry);
          events.push(WalletBalanceChanged.from(wallet, outcome.entry, this.context(input)));
        }
        break;
      case 'REJECTED':
        events.push(WagerTransactionRejected.from(transaction, this.context(input)));
        break;
      case 'PENDING_REFERENCE':
        events.push(WagerTransactionPendingReference.from(transaction, this.context(input)));
        break;
      case 'REFERENCE_RESCHEDULED':
        // Internal bookkeeping only: the PendingReference event was published on the first miss.
        break;
    }

    if (events.length > 0) {
      await repositories.outbox.insert(events.map((event) => OutboxMessage.enqueue(event)));
    }

    if (outcome.type === 'PROCESSED') {
      // Operations that arrived before this one (out of order) can now be resolved: wake them up.
      await repositories.transactions.expediteDependents(
        wallet.id,
        transaction.providerId,
        transaction.externalTransactionId,
        input.now,
      );
    }
  }

  context(input: { meta: CausalMetadata; now: Date }): EventContext {
    const context: EventContext = {
      eventId: this.ids.next(),
      correlationId: input.meta.correlationId,
      occurredAt: input.now,
    };
    if (input.meta.causationId !== undefined) {
      context.causationId = input.meta.causationId;
    }
    return context;
  }
}

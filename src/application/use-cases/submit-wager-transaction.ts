import { InboxMessage } from '../../domain/messaging/inbox-message';
import { Money, type MoneyProps } from '../../domain/money/money';
import type { ReferenceRetryPolicy } from '../../domain/wagering/reference-retry-policy';
import type { WagerProcessor } from '../../domain/wagering/wager-processor';
import { WagerTransaction, type WagerTransactionKind } from '../../domain/wagering/wager-transaction';
import {
  ExternalTransactionConflictError,
  IdempotencyKeyConflictError,
  InboxMessageConflictError,
  WalletNotFoundError,
} from '../errors';
import type { TransactionalRepositories, UnitOfWork } from '../ports/repositories';
import type { AppLogger, Clock, IdGenerator, Metrics } from '../ports/system';
import { withConcurrencyRetry } from '../services/concurrency-retry';
import { enrichContext } from '../services/execution-context';
import type { OutcomeRecorder } from '../services/outcome-recorder';
import { wagerPayloadHash } from '../services/payload-hash';
import { toTransactionResultView, type TransactionResultView } from '../views';

export interface SubmitWagerTransactionCommand {
  idempotencyKey: string;
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  referenceExternalTransactionId?: string | undefined;
}

export interface SubmitOptions {
  channel: 'http' | 'sqs';
  correlationId: string;
  causationId?: string;
  /** Present for queue deliveries: deduplicated through the persistent inbox in the same SQL transaction. */
  inbox?: { consumerName: string; messageId: string; payloadHash: string };
}

export type SubmitWagerResult =
  | { type: 'RESULT'; result: TransactionResultView }
  /** The inbox already holds this message id: its effects are committed, just acknowledge it. */
  | { type: 'DUPLICATE_MESSAGE' };

const MAX_ATTEMPTS = 4;

/**
 * The single write path for provider operations (HTTP and SQS share it).
 *
 * One SQL transaction contains: inbox row (queue only) → wallet row lock → idempotency lookup →
 * transaction row → wallet balance → ledger entry → outbox events. Either all of it commits or none.
 */
export class SubmitWagerTransactionUseCase {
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

  async execute(command: SubmitWagerTransactionCommand, options: SubmitOptions): Promise<SubmitWagerResult> {
    const startedAt = performance.now();
    enrichContext({ walletId: command.walletId, providerId: command.providerId });

    // Validate everything that does not need the database first (throws DomainValidationError).
    const money = Money.from(command.money);
    const payloadHash = wagerPayloadHash({ ...command, money: money.toJSON() });
    this.build(command, money, payloadHash, this.clock.now());

    let result: SubmitWagerResult | undefined;
    if (!options.inbox) {
      // Fast path for HTTP replays: no wallet lock needed to answer a request we already processed.
      const existing = await this.uow.read((repositories) =>
        repositories.transactions.findByIdempotencyKey(command.idempotencyKey),
      );
      if (existing) {
        result = this.replay(existing, payloadHash, options);
      }
    }

    result ??= await withConcurrencyRetry(
      () => this.uow.transactional((repositories) => this.process(repositories, command, money, payloadHash, options)),
      { operation: 'submit_wager_transaction', maxAttempts: MAX_ATTEMPTS, metrics: this.metrics },
    );

    const outcome = result.type === 'RESULT' ? result.result.status : 'DUPLICATE_MESSAGE';
    this.metrics.processingDuration(
      { channel: options.channel, outcome },
      (performance.now() - startedAt) / 1000,
    );
    return result;
  }

  private async process(
    repositories: TransactionalRepositories,
    command: SubmitWagerTransactionCommand,
    money: Money,
    payloadHash: string,
    options: SubmitOptions,
  ): Promise<SubmitWagerResult> {
    const now = this.clock.now();

    let inboxMessage: InboxMessage | undefined;
    if (options.inbox) {
      inboxMessage = InboxMessage.receive({ ...options.inbox, receivedAt: now });
      const inserted = await repositories.inbox.tryInsert(inboxMessage);
      if (!inserted) {
        const existing = await repositories.inbox.find(options.inbox.consumerName, options.inbox.messageId);
        if (existing && !existing.hasSamePayload(options.inbox.payloadHash)) {
          this.metrics.idempotencyConflict('message_id');
          throw new InboxMessageConflictError(options.inbox.messageId);
        }
        this.metrics.duplicateDetected('inbox');
        this.logger.info({ messageId: options.inbox.messageId }, 'duplicate message ignored (inbox)');
        return { type: 'DUPLICATE_MESSAGE' };
      }
    }

    // Unit of concurrency: the wallet row. Every write to this wallet queues here, on every instance.
    const { wallet, waitMs } = await repositories.wallets.lockById(command.walletId);
    this.metrics.lockWait(waitMs / 1000);

    // Under the lock the idempotency answer is definitive (READ COMMITTED sees every committed row).
    const existing = await repositories.transactions.findByIdempotencyKey(command.idempotencyKey);
    if (existing) {
      const replay = this.replay(existing, payloadHash, options);
      await this.completeInbox(repositories, inboxMessage, now);
      return replay;
    }
    if (!wallet) {
      throw new WalletNotFoundError(command.walletId);
    }
    const sameExternal = await repositories.transactions.findByProviderExternalId(
      command.providerId,
      command.externalTransactionId,
    );
    if (sameExternal) {
      this.metrics.idempotencyConflict('external_id');
      throw new ExternalTransactionConflictError(sameExternal.id);
    }

    const transaction = this.build(command, money, payloadHash, now);
    enrichContext({ transactionId: transaction.id });

    const reference =
      transaction.referenceExternalTransactionId === undefined
        ? undefined
        : await repositories.transactions.findByProviderExternalId(
            transaction.providerId,
            transaction.referenceExternalTransactionId,
          );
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
      isNew: true,
      meta: { correlationId: options.correlationId, ...(options.causationId ? { causationId: options.causationId } : {}) },
      now,
    });
    await this.completeInbox(repositories, inboxMessage, now);

    this.metrics.transactionOutcome({
      kind: transaction.kind,
      status: transaction.status,
      channel: options.channel,
      replay: false,
    });
    this.logger.info(
      {
        transactionId: transaction.id,
        kind: transaction.kind,
        status: transaction.status,
        failureCode: transaction.failureCode,
      },
      'wager transaction handled',
    );
    return { type: 'RESULT', result: toTransactionResultView(transaction, false) };
  }

  private replay(existing: WagerTransaction, payloadHash: string, options: SubmitOptions): SubmitWagerResult {
    enrichContext({ transactionId: existing.id });
    if (!existing.matchesPayload(payloadHash)) {
      this.metrics.idempotencyConflict('payload_mismatch');
      this.logger.warn({ transactionId: existing.id }, 'idempotency key reused with a different payload');
      throw new IdempotencyKeyConflictError(existing.id);
    }
    this.metrics.duplicateDetected('idempotency_key');
    this.metrics.transactionOutcome({
      kind: existing.kind,
      status: existing.status,
      channel: options.channel,
      replay: true,
    });
    return { type: 'RESULT', result: toTransactionResultView(existing, true) };
  }

  private async completeInbox(
    repositories: TransactionalRepositories,
    inboxMessage: InboxMessage | undefined,
    now: Date,
  ): Promise<void> {
    if (!inboxMessage) {
      return;
    }
    inboxMessage.markProcessed(now);
    await repositories.inbox.markProcessed(inboxMessage);
  }

  private build(command: SubmitWagerTransactionCommand, money: Money, payloadHash: string, now: Date): WagerTransaction {
    return WagerTransaction.create({
      id: this.ids.next(),
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
      idempotencyKey: command.idempotencyKey,
      payloadHash,
      walletId: command.walletId,
      playerId: command.playerId,
      roundId: command.roundId,
      gameId: command.gameId,
      kind: command.kind,
      money,
      ...(command.referenceExternalTransactionId !== undefined
        ? { referenceExternalTransactionId: command.referenceExternalTransactionId }
        : {}),
      createdAt: now,
    });
  }
}

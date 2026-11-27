import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type Message,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApplicationError, TransientInfrastructureError } from '../../application/errors';
import type { AppLogger, Metrics } from '../../application/ports/system';
import { runWithContext } from '../../application/services/execution-context';
import { canonicalJson, sha256Hex } from '../../application/services/payload-hash';
import type { SubmitWagerTransactionUseCase } from '../../application/use-cases/submit-wager-transaction';
import { DomainError } from '../../domain/shared/domain-error';
import type { AppConfig } from '../../infrastructure/config/app-config';
import { WagerTransactionRequestedSchema, type WagerTransactionRequested } from '../contracts';

type HandleResult = 'acked' | 'retry' | 'dead_lettered';

export interface ConsumerQueues {
  wager: string;
  deadLetter: string;
}

/**
 * Long-polling consumer of wager-transactions.fifo.
 *
 * Error policy:
 * - business outcome (PROCESSED / REJECTED / PENDING_REFERENCE / replay / inbox duplicate) → committed → ack;
 * - permanent (malformed JSON, schema violation, unknown wallet, idempotency/message-id conflict)
 *   → copied to the DLQ with the reason, then deleted;
 * - transient (database/queue unavailable, lock timeout, unexpected error) → not acked; visibility is
 *   extended with exponential backoff; after `maxAttempts` receives the message goes to the DLQ
 *   (the queue's redrive policy is a second safety net).
 *
 * The ack (DeleteMessage) happens strictly after the SQL transaction committed. A crash between the
 * two leads to a redelivery that the inbox turns into a no-op.
 *
 * Shutdown: polling stops, messages already being processed finish, messages received but not started
 * get their visibility reset to 0 so another instance takes them immediately.
 */
export class WagerQueueConsumer {
  private running = false;
  private loop: Promise<void> | undefined;
  private queues: ConsumerQueues | undefined;

  constructor(
    private readonly client: SQSClient,
    private readonly config: AppConfig['sqs'],
    private readonly resolveQueues: () => Promise<ConsumerQueues>,
    private readonly submit: SubmitWagerTransactionUseCase,
    private readonly metrics: Metrics,
    private readonly logger: AppLogger,
    private readonly faultInjection: string | undefined,
  ) {}

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.loop = this.run();
  }

  async stop(graceMs: number): Promise<void> {
    if (!this.running) {
      return;
    }
    // The current long poll is NOT aborted: SQS would still hand messages to the abandoned request,
    // hiding them for a full visibility timeout and inflating their receive count. Instead the poll
    // finishes (≤ WaitTimeSeconds) and whatever it returns is released immediately below.
    this.running = false;
    const loop = this.loop ?? Promise.resolve();
    const finished = await Promise.race([loop.then(() => true), sleep(graceMs).then(() => false)]);
    if (!finished) {
      this.logger.warn({ graceMs }, 'consumer did not drain within the grace period; in-flight messages will reappear after their visibility timeout');
    }
  }

  private async run(): Promise<void> {
    let failures = 0;
    while (this.running) {
      try {
        this.queues ??= await this.resolveQueues();
        const messages = await this.receive(this.queues.wager);
        failures = 0;
        if (messages.length === 0) {
          continue;
        }
        if (!this.running) {
          await this.release(messages);
          break;
        }
        await this.handleBatch(messages);
      } catch (error) {
        if (!this.running) {
          break;
        }
        failures += 1;
        const delay = Math.min(250 * 2 ** Math.min(failures, 6), 10_000);
        this.logger.warn({ err: error, delayMs: delay }, 'queue polling failed; backing off');
        await sleep(delay);
      }
    }
  }

  private async receive(queueUrl: string): Promise<Message[]> {
    const result = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: this.config.batchSize,
        WaitTimeSeconds: this.config.waitTimeSeconds,
        VisibilityTimeout: this.config.visibilityTimeoutSeconds,
        MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
      }),
    );
    return result.Messages ?? [];
  }

  /** Groups run in parallel; messages of one group (one wallet) run in order. */
  private async handleBatch(messages: Message[]): Promise<void> {
    const groups = new Map<string, Message[]>();
    for (const message of messages) {
      const groupId = message.Attributes?.MessageGroupId ?? message.MessageId ?? 'ungrouped';
      const group = groups.get(groupId) ?? [];
      group.push(message);
      groups.set(groupId, group);
    }
    await Promise.all([...groups.values()].map((group) => this.handleGroup(group)));
  }

  private async handleGroup(group: Message[]): Promise<void> {
    for (let index = 0; index < group.length; index += 1) {
      if (!this.running) {
        await this.release(group.slice(index));
        return;
      }
      const result = await this.handleMessage(group[index] as Message);
      if (result === 'retry') {
        // Preserve per-wallet order: later messages of the group go back and wait for this one.
        await this.release(group.slice(index + 1));
        return;
      }
    }
  }

  private async handleMessage(message: Message): Promise<HandleResult> {
    const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? '1');

    let envelope: WagerTransactionRequested;
    try {
      const raw: unknown = JSON.parse(message.Body ?? '');
      const parsed = WagerTransactionRequestedSchema.safeParse(raw);
      if (!parsed.success) {
        return this.deadLetter(message, 'invalid_schema', parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
      }
      envelope = parsed.data;
    } catch {
      return this.deadLetter(message, 'malformed_json', 'body is not valid JSON');
    }

    const { data } = envelope;
    const correlationId = envelope.correlationId ?? envelope.messageId;
    return runWithContext(
      { correlationId, messageId: envelope.messageId, providerId: data.providerId, walletId: data.walletId },
      async () => {
        try {
          await this.submit.execute(
            {
              idempotencyKey: data.idempotencyKey,
              providerId: data.providerId,
              externalTransactionId: data.externalTransactionId,
              playerId: data.playerId,
              walletId: data.walletId,
              roundId: data.roundId,
              gameId: data.gameId,
              kind: data.kind,
              money: data.money,
              referenceExternalTransactionId: data.referenceExternalTransactionId,
            },
            {
              channel: 'sqs',
              correlationId,
              causationId: envelope.messageId,
              inbox: {
                consumerName: this.config.consumerName,
                messageId: envelope.messageId,
                // Business content only: a producer re-sending the same messageId with a regenerated
                // occurredAt/correlationId is still the same message.
                payloadHash: sha256Hex(canonicalJson({ type: envelope.type, data: envelope.data })),
              },
            },
          );
        } catch (error) {
          return this.handleFailure(message, error, receiveCount);
        }

        // The financial transaction is committed at this point.
        this.injectFault('crash-after-commit-before-ack');
        await this.ack(message);
        this.metrics.sqsMessage('acked');
        return 'acked';
      },
    );
  }

  private async handleFailure(message: Message, error: unknown, receiveCount: number): Promise<HandleResult> {
    if (error instanceof DomainError) {
      return this.deadLetter(message, 'invalid_payload', `${error.code}: ${error.message}`);
    }
    if (error instanceof ApplicationError && error.category !== 'transient') {
      return this.deadLetter(message, error.code.toLowerCase(), error.message);
    }

    const reason = error instanceof TransientInfrastructureError ? error.reason : 'unexpected_error';
    if (receiveCount >= this.config.maxAttempts) {
      return this.deadLetter(message, 'max_attempts_exceeded', `${reason} after ${receiveCount} attempts`);
    }
    const delaySeconds = Math.min(
      this.config.retryBaseSeconds * 2 ** Math.max(receiveCount - 1, 0),
      this.config.retryMaxSeconds,
    );
    const fields = { err: error, reason, receiveCount, retryInSeconds: delaySeconds };
    if (error instanceof TransientInfrastructureError) {
      this.logger.warn(fields, 'transient failure; message will be retried');
    } else {
      this.logger.error(fields, 'unexpected failure; message will be retried');
    }
    this.metrics.retry('sqs_message', reason);
    this.metrics.sqsMessage('retry');
    await this.changeVisibility(message, delaySeconds);
    return 'retry';
  }

  private async deadLetter(message: Message, reason: string, detail: string): Promise<HandleResult> {
    const queues = this.queues;
    if (!queues) {
      throw new Error('queues are not resolved');
    }
    try {
      await this.client.send(
        new SendMessageCommand({
          QueueUrl: queues.deadLetter,
          MessageBody: message.Body ?? '',
          MessageGroupId: message.Attributes?.MessageGroupId ?? 'dead-letter',
          // Stable per original message: re-dead-lettering the same delivery is deduplicated by SQS.
          MessageDeduplicationId: message.MessageId ?? sha256Hex(message.Body ?? ''),
          MessageAttributes: {
            failureReason: { DataType: 'String', StringValue: reason },
            failureDetail: { DataType: 'String', StringValue: detail.slice(0, 1000) || reason },
            originalMessageId: { DataType: 'String', StringValue: message.MessageId ?? 'unknown' },
            receiveCount: {
              DataType: 'Number',
              StringValue: message.Attributes?.ApproximateReceiveCount ?? '1',
            },
          },
        }),
      );
    } catch (error) {
      // Could not park it: leave it on the main queue; it will be retried and dead-lettered later.
      this.logger.warn({ err: error, reason }, 'could not move message to the DLQ; will retry');
      await this.changeVisibility(message, this.config.retryBaseSeconds);
      this.metrics.sqsMessage('retry');
      return 'retry';
    }
    await this.ack(message);
    this.metrics.deadLettered(reason);
    this.metrics.sqsMessage('dead_lettered');
    this.logger.warn({ reason, sqsMessageId: message.MessageId }, 'message moved to the DLQ');
    return 'dead_lettered';
  }

  private async ack(message: Message): Promise<void> {
    if (!this.queues || !message.ReceiptHandle) {
      return;
    }
    try {
      await this.client.send(new DeleteMessageCommand({ QueueUrl: this.queues.wager, ReceiptHandle: message.ReceiptHandle }));
    } catch (error) {
      // Effects are committed; a redelivery will be absorbed by the inbox.
      this.logger.warn({ err: error, sqsMessageId: message.MessageId }, 'ack failed; redelivery will be deduplicated');
    }
  }

  private async changeVisibility(message: Message, seconds: number): Promise<void> {
    if (!this.queues || !message.ReceiptHandle) {
      return;
    }
    try {
      await this.client.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: this.queues.wager,
          ReceiptHandle: message.ReceiptHandle,
          VisibilityTimeout: seconds,
        }),
      );
    } catch (error) {
      this.logger.warn({ err: error }, 'could not change message visibility; default timeout applies');
    }
  }

  private async release(messages: Message[]): Promise<void> {
    await Promise.all(
      messages.map(async (message) => {
        await this.changeVisibility(message, 0);
        this.metrics.sqsMessage('released');
      }),
    );
  }

  private injectFault(point: string): void {
    if (this.faultInjection === point) {
      this.logger.error({ point }, 'fault injection: killing the process');
      process.kill(process.pid, 'SIGKILL');
    }
  }
}

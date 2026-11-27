import { SendMessageBatchCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { EventPublisher, PublishBatchResult } from '../../application/ports/system';
import type { OutboxMessage } from '../../domain/messaging/outbox-message';

/**
 * Publishes outbox events to the events FIFO queue.
 * - MessageDeduplicationId = eventId: a re-publication within SQS's 5-minute window is dropped by the
 *   broker (optimisation only — consumers still deduplicate by eventId).
 * - MessageGroupId = walletId when the event carries one, so a wallet's events share an ordered group.
 */
export class SqsEventPublisher implements EventPublisher {
  constructor(
    private readonly client: SQSClient,
    private readonly queueUrl: () => Promise<string>,
  ) {}

  async publishBatch(messages: OutboxMessage[]): Promise<PublishBatchResult> {
    if (messages.length === 0) {
      return { publishedIds: [], failed: [] };
    }
    if (messages.length > 10) {
      throw new Error('SQS batches are limited to 10 messages');
    }
    const result = await this.client.send(
      new SendMessageBatchCommand({
        QueueUrl: await this.queueUrl(),
        Entries: messages.map((message, index) => ({
          Id: String(index),
          MessageBody: JSON.stringify(message.payload),
          MessageGroupId: groupIdOf(message),
          MessageDeduplicationId: message.id,
          MessageAttributes: {
            eventType: { DataType: 'String', StringValue: message.eventType },
            eventId: { DataType: 'String', StringValue: message.id },
          },
        })),
      }),
    );
    const publishedIds = (result.Successful ?? []).map((entry) => messages[Number(entry.Id)]?.id).filter(isString);
    const failed = (result.Failed ?? []).flatMap((entry) => {
      const id = messages[Number(entry.Id)]?.id;
      return id ? [{ id, error: `${entry.Code ?? 'error'}: ${entry.Message ?? 'publish failed'}` }] : [];
    });
    return { publishedIds, failed };
  }
}

function groupIdOf(message: OutboxMessage): string {
  const data = (message.payload as { data?: { walletId?: unknown } }).data;
  return typeof data?.walletId === 'string' ? data.walletId : message.aggregateId;
}

function isString(value: string | undefined): value is string {
  return typeof value === 'string';
}

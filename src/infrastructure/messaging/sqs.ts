import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import type { AppConfig } from '../config/app-config';

export function createSqsClient(aws: AppConfig['aws']): SQSClient {
  return new SQSClient({
    region: aws.region,
    endpoint: aws.endpoint,
    credentials: { accessKeyId: aws.accessKeyId, secretAccessKey: aws.secretAccessKey },
    maxAttempts: 3,
    requestHandler: { requestTimeout: aws.requestTimeoutMs, connectionTimeout: 3_000 },
  });
}

export interface QueueUrls {
  wager: string;
  wagerDlq: string;
  events: string;
}

/**
 * Idempotent queue provisioning (CreateQueue returns the existing queue when attributes match).
 * - wager-transactions.fifo: MessageGroupId = walletId (per-wallet ordering), explicit deduplication id,
 *   redrive to the DLQ after `maxReceiveCount` as a safety net (the consumer moves messages itself first).
 * - wagering-events.fifo: destination of the transactional outbox; deduplication id = eventId.
 */
export async function provisionQueues(client: SQSClient, sqs: AppConfig['sqs']): Promise<QueueUrls> {
  const fifo = { FifoQueue: 'true', ContentBasedDeduplication: 'false' };
  const dlq = await client.send(
    new CreateQueueCommand({
      QueueName: sqs.wagerDlqName,
      Attributes: { ...fifo, MessageRetentionPeriod: String(14 * 24 * 3600) },
    }),
  );
  const dlqArn = (
    await client.send(new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ['QueueArn'] }))
  ).Attributes?.QueueArn;
  if (!dlq.QueueUrl || !dlqArn) {
    throw new Error(`could not provision ${sqs.wagerDlqName}`);
  }
  const wager = await client.send(
    new CreateQueueCommand({
      QueueName: sqs.wagerQueueName,
      Attributes: {
        ...fifo,
        VisibilityTimeout: String(sqs.visibilityTimeoutSeconds),
        RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: sqs.maxAttempts + 2 }),
      },
    }),
  );
  const events = await client.send(
    new CreateQueueCommand({ QueueName: sqs.eventsQueueName, Attributes: { ...fifo } }),
  );
  if (!wager.QueueUrl || !events.QueueUrl) {
    throw new Error('could not provision queues');
  }
  return { wager: wager.QueueUrl, wagerDlq: dlq.QueueUrl, events: events.QueueUrl };
}

export async function resolveQueueUrl(client: SQSClient, queueName: string): Promise<string> {
  const result = await client.send(new GetQueueUrlCommand({ QueueName: queueName }));
  if (!result.QueueUrl) {
    throw new Error(`queue ${queueName} not found`);
  }
  return result.QueueUrl;
}

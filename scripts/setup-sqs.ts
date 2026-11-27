/** Creates (idempotently) the SQS queues used by the service. */
import { loadConfig } from '../src/infrastructure/config/app-config';
import { createSqsClient, provisionQueues } from '../src/infrastructure/messaging/sqs';

const config = loadConfig();
const client = createSqsClient(config.aws);
try {
  const urls = await provisionQueues(client, config.sqs);
  console.log(`queues ready:\n  ${urls.wager}\n  ${urls.wagerDlq}\n  ${urls.events}`);
} finally {
  client.destroy();
}

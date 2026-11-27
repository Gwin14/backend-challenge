/** DI tokens for infrastructure objects that have no class of their own. */
export const ORM = Symbol('MikroORM');
export const SQS_CLIENT = Symbol('SQSClient');
export const QUEUE_RESOLVER = Symbol('QueueResolver');
export const ROOT_LOGGER = Symbol('RootLogger');
export const REFERENCE_RETRY_POLICY = Symbol('ReferenceRetryPolicy');
export const OUTBOX_WORKER = Symbol('OutboxWorker');
export const PENDING_REFERENCE_WORKER = Symbol('PendingReferenceWorker');

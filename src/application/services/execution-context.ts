import { AsyncLocalStorage } from 'node:async_hooks';

/** Correlation fields attached to every log line emitted while handling one request/message. */
export interface ExecutionContext {
  correlationId: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
}

const storage = new AsyncLocalStorage<ExecutionContext>();

export function runWithContext<T>(context: ExecutionContext, work: () => T): T {
  return storage.run({ ...context }, work);
}

export function currentContext(): ExecutionContext | undefined {
  return storage.getStore();
}

/** Adds identifiers discovered while processing (e.g. the internal transaction id). */
export function enrichContext(fields: Partial<Omit<ExecutionContext, 'correlationId'>>): void {
  const store = storage.getStore();
  if (!store) {
    return;
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      (store as unknown as Record<string, unknown>)[key] = value;
    }
  }
}

import type { z } from 'zod';
import { ApplicationError, InvalidRequestError } from '../../application/errors';

export function parseOrThrow<S extends z.ZodType>(schema: S, value: unknown, what = 'request'): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new InvalidRequestError(
      `invalid ${what}`,
      result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    );
  }
  return result.data;
}

export class MissingIdempotencyKeyError extends ApplicationError {
  readonly code = 'IDEMPOTENCY_KEY_REQUIRED';
  readonly category = 'invalid' as const;

  constructor() {
    super('the Idempotency-Key header is required');
  }
}

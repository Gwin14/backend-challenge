import { ConcurrencyConflictError, TransientInfrastructureError } from '../../application/errors';

const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ConnectionRefused',
]);

const CONNECTION_MESSAGE_HINTS = [
  'connection terminated',
  'connection refused',
  'timeout exceeded when trying to connect',
  'client has encountered a connection error',
  'cannot use a pool after calling end',
  'connection ended',
  'socket closed',
];

function sqlState(error: unknown): string | undefined {
  const candidate = error as { code?: unknown; sqlState?: unknown };
  if (typeof candidate?.sqlState === 'string') {
    return candidate.sqlState;
  }
  return typeof candidate?.code === 'string' ? candidate.code : undefined;
}

/**
 * Maps a PostgreSQL / driver failure onto the application's vocabulary:
 * - lost races the unit of work may simply retry → `ConcurrencyConflictError`;
 * - temporary unavailability → `TransientInfrastructureError` (HTTP 503 / SQS backoff);
 * - anything else is returned unchanged (bugs and integrity violations must surface loudly).
 */
export function translateDatabaseError(error: unknown): unknown {
  if (error instanceof ConcurrencyConflictError || error instanceof TransientInfrastructureError) {
    return error;
  }
  const code = sqlState(error);
  const constraint = (error as { constraint?: unknown })?.constraint;

  switch (code) {
    case '23505':
      return new ConcurrencyConflictError('unique_race', typeof constraint === 'string' ? constraint : undefined, {
        cause: error,
      });
    case '40P01':
      return new ConcurrencyConflictError('deadlock', undefined, { cause: error });
    case '40001':
      return new ConcurrencyConflictError('serialization', undefined, { cause: error });
    case '55P03':
      return new TransientInfrastructureError('lock_timeout', { cause: error });
    case '57014':
      return new TransientInfrastructureError('statement_timeout', { cause: error });
    case '53300':
    case '57P01':
    case '57P02':
    case '57P03':
      return new TransientInfrastructureError('database_unavailable', { cause: error });
  }
  if (code?.startsWith('08') || (code && CONNECTION_ERROR_CODES.has(code))) {
    return new TransientInfrastructureError('database_unavailable', { cause: error });
  }
  const name = (error as { name?: unknown })?.name;
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  if (name === 'ConnectionException' || CONNECTION_MESSAGE_HINTS.some((hint) => message.includes(hint))) {
    return new TransientInfrastructureError('database_unavailable', { cause: error });
  }
  return error;
}

import { createHash } from 'node:crypto';
import type { MoneyProps } from '../../domain/money/money';

/**
 * Business fields that define "the same operation". Transport metadata (Idempotency-Key header,
 * correlation ids, SQS message ids, timestamps) is deliberately excluded.
 */
export interface WagerPayloadFields {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  /** Must already be normalised (scale 2), e.g. via `Money.from(...).toJSON()`. */
  money: MoneyProps;
  referenceExternalTransactionId?: string | undefined;
}

export type CanonicalValue = string | boolean | null | CanonicalValue[] | { [key: string]: CanonicalValue | undefined };

/**
 * Canonical JSON: object keys sorted by UTF-16 code unit order (`Array.prototype.sort`),
 * no insignificant whitespace, `undefined` members omitted, strings escaped by `JSON.stringify`.
 * Numbers are refused on purpose — every value in the contract is a string, so no float formatting
 * ambiguity can leak into the hash.
 */
export function canonicalJson(value: CanonicalValue): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const members = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] as CanonicalValue)}`);
    return `{${members.join(',')}}`;
  }
  throw new TypeError(`canonicalJson: unsupported value of type ${typeof value}`);
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * payloadHash = lower-case hex SHA-256 of the canonical JSON of the business fields.
 * `referenceExternalTransactionId` is always present (null when absent) so that "absent" and
 * "explicitly null" hash the same.
 */
export function wagerPayloadHash(fields: WagerPayloadFields): string {
  return sha256Hex(
    canonicalJson({
      providerId: fields.providerId,
      externalTransactionId: fields.externalTransactionId,
      playerId: fields.playerId,
      walletId: fields.walletId,
      roundId: fields.roundId,
      gameId: fields.gameId,
      kind: fields.kind,
      money: { amount: fields.money.amount, currency: fields.money.currency },
      referenceExternalTransactionId: fields.referenceExternalTransactionId ?? null,
    }),
  );
}

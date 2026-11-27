import { z } from 'zod';
import { Money } from '../domain/money/money';
import { INTERNAL_PROVIDER_ID, WagerTransactionKind } from '../domain/wagering/wager-transaction';

/** Printable ASCII without spaces: ids must be unambiguous in logs, keys and hashes. */
const identifier = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[\x21-\x7E]+$/, 'must be printable ASCII without spaces');

/** `{ amount: "25.00", currency: "BRL" }` — validated by the domain `Money.from` rules. */
export const MoneySchema = z
  .object({ amount: z.string(), currency: z.string() })
  .strict()
  .superRefine((value, ctx) => {
    try {
      Money.from(value);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : 'invalid money' });
    }
  });

/** Kinds a provider may submit. OPENING is internal and therefore not accepted here. */
export const SubmittableKindSchema = z.enum([
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
]);

export const IdempotencyKeySchema = identifier(255);

const wagerFields = {
  providerId: identifier(64).refine((value) => value !== INTERNAL_PROVIDER_ID, 'providerId is reserved'),
  externalTransactionId: identifier(128),
  playerId: identifier(128),
  walletId: z.uuid(),
  roundId: identifier(128),
  gameId: identifier(128),
  kind: SubmittableKindSchema,
  money: MoneySchema,
  referenceExternalTransactionId: identifier(128).optional(),
};

/** Body of POST /wagering/transactions (the idempotency key travels in the header). */
export const SubmitWagerBodySchema = z.object(wagerFields).strict();
export type SubmitWagerBody = z.infer<typeof SubmitWagerBodySchema>;

/** Message on wager-transactions.fifo. */
export const WagerTransactionRequestedSchema = z.object({
  messageId: identifier(256),
  type: z.literal('WagerTransactionRequested'),
  occurredAt: z.iso.datetime({ offset: true }),
  correlationId: identifier(128).optional(),
  data: z.object({ ...wagerFields, idempotencyKey: IdempotencyKeySchema }).strict(),
});
export type WagerTransactionRequested = z.infer<typeof WagerTransactionRequestedSchema>;

export const CreateWalletBodySchema = z
  .object({
    playerId: identifier(128),
    initialBalance: MoneySchema,
  })
  .strict();

export const UuidSchema = z.uuid();

export const LedgerQuerySchema = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const CorrelationIdSchema = identifier(128);

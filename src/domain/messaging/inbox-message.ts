import { DomainValidationError, InvalidTransactionStateError } from '../shared/domain-error';

export interface ReceiveInboxProps {
  messageId: string;
  consumerName: string;
  payloadHash: string;
  receivedAt: Date;
}

export interface InboxMessageState extends ReceiveInboxProps {
  processedAt?: Date;
}

/**
 * Persistent record of a message consumed by `consumerName`.
 * Its primary key `(consumerName, messageId)` is what makes redelivery harmless: the row is written
 * in the same SQL transaction as the financial effect, so "row exists" ⇔ "effect committed".
 */
export class InboxMessage {
  private constructor(
    public readonly messageId: string,
    public readonly consumerName: string,
    public readonly payloadHash: string,
    public readonly receivedAt: Date,
    private _processedAt?: Date,
  ) {}

  static receive(props: ReceiveInboxProps): InboxMessage {
    if (!props.messageId || !props.consumerName || !props.payloadHash) {
      throw new DomainValidationError('messageId, consumerName and payloadHash are required');
    }
    return new InboxMessage(props.messageId, props.consumerName, props.payloadHash, props.receivedAt);
  }

  static rehydrate(state: InboxMessageState): InboxMessage {
    return new InboxMessage(state.messageId, state.consumerName, state.payloadHash, state.receivedAt, state.processedAt);
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  isProcessed(): boolean {
    return this._processedAt !== undefined;
  }

  /** Same message id carrying a different body is a producer bug, never a duplicate. */
  hasSamePayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  markProcessed(at: Date): void {
    if (this._processedAt !== undefined) {
      throw new InvalidTransactionStateError(`inbox message ${this.messageId} is already processed`);
    }
    this._processedAt = at;
  }
}

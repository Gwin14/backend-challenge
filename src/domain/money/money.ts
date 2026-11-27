import { CurrencyMismatchError, DomainValidationError } from '../shared/domain-error';

/** Wire / persistence representation of an amount. */
export interface MoneyProps {
  /** Decimal string with exactly two fraction digits, e.g. "25.00". */
  amount: string;
  /** ISO-4217 alphabetic code, e.g. "BRL". */
  currency: string;
}

const SCALE = 2;
const SCALE_FACTOR = 10n ** BigInt(SCALE);
/** numeric(20,2) → at most 18 integer digits. */
const MAX_INTEGER_DIGITS = 18;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
/**
 * Accepted input amounts: plain non-negative decimal, no sign, no exponent, no leading zeros,
 * no whitespace, at most two fraction digits. "25", "25.5" and "25.50" are valid; they are
 * normalised to scale 2. Anything with more than two fraction digits is rejected — never rounded.
 */
const INPUT_AMOUNT_PATTERN = new RegExp(`^(0|[1-9]\\d{0,${MAX_INTEGER_DIGITS - 1}})(\\.\\d{1,${SCALE}})?$`);
/** Trusted representation (persistence / internal arithmetic): may be negative and unbounded. */
const TRUSTED_AMOUNT_PATTERN = new RegExp(`^-?(0|[1-9]\\d*)(\\.\\d{1,${SCALE}})?$`);

/**
 * Immutable monetary value with fixed scale 2.
 *
 * Internally the amount is held as an integer number of minor units (`bigint`), so every operation
 * is exact. JavaScript `number` is never used for money — not even transiently.
 */
export class Money {
  private constructor(
    /** Minor units (cents). */
    private readonly minorUnits: bigint,
    public readonly currency: string,
  ) {}

  /**
   * Parses an input contract. Rejects negative values, NaN/Infinity, scientific notation,
   * empty strings and more than two decimal places.
   */
  static from(props: MoneyProps): Money {
    if (props === null || typeof props !== 'object') {
      throw new DomainValidationError('money must be an object with amount and currency');
    }
    const currency = Money.parseCurrency(props.currency);
    if (typeof props.amount !== 'string') {
      throw new DomainValidationError('money.amount must be a decimal string');
    }
    if (!INPUT_AMOUNT_PATTERN.test(props.amount)) {
      throw new DomainValidationError(
        `money.amount "${Money.preview(props.amount)}" is not a non-negative decimal with at most ${SCALE} fraction digits`,
      );
    }
    return new Money(Money.toMinorUnits(props.amount), currency);
  }

  /**
   * Rebuilds a value that was produced by this system (database columns, aggregates).
   * Accepts negative values; still refuses anything that is not an exact decimal with scale ≤ 2.
   */
  static fromTrusted(amount: string, currency: string): Money {
    if (typeof amount !== 'string' || !TRUSTED_AMOUNT_PATTERN.test(amount)) {
      throw new DomainValidationError(`"${Money.preview(String(amount))}" is not an exact decimal amount`);
    }
    return new Money(Money.toMinorUnits(amount), Money.parseCurrency(currency));
  }

  static zero(currency: string): Money {
    return new Money(0n, Money.parseCurrency(currency));
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minorUnits + other.minorUnits, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minorUnits - other.minorUnits, this.currency);
  }

  negate(): Money {
    return new Money(-this.minorUnits, this.currency);
  }

  isZero(): boolean {
    return this.minorUnits === 0n;
  }

  isPositive(): boolean {
    return this.minorUnits > 0n;
  }

  isNegative(): boolean {
    return this.minorUnits < 0n;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minorUnits < other.minorUnits;
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.minorUnits === other.minorUnits;
  }

  hasSameCurrency(other: Money): boolean {
    return this.currency === other.currency;
  }

  toJSON(): MoneyProps {
    return { amount: this.toString(), currency: this.currency };
  }

  /** Decimal string with exactly two fraction digits ("-12.30", "0.00"). */
  toString(): string {
    const negative = this.minorUnits < 0n;
    const absolute = negative ? -this.minorUnits : this.minorUnits;
    const integerPart = absolute / SCALE_FACTOR;
    const fractionPart = (absolute % SCALE_FACTOR).toString().padStart(SCALE, '0');
    return `${negative ? '-' : ''}${integerPart.toString()}.${fractionPart}`;
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  private static parseCurrency(currency: unknown): string {
    if (typeof currency !== 'string' || !CURRENCY_PATTERN.test(currency)) {
      throw new DomainValidationError('money.currency must be an ISO-4217 code (three upper-case letters)');
    }
    return currency;
  }

  private static toMinorUnits(amount: string): bigint {
    const negative = amount.startsWith('-');
    const unsigned = negative ? amount.slice(1) : amount;
    const [integerPart = '0', fractionPart = ''] = unsigned.split('.');
    const minor = BigInt(integerPart) * SCALE_FACTOR + BigInt(fractionPart.padEnd(SCALE, '0'));
    return negative ? -minor : minor;
  }

  private static preview(value: string): string {
    return value.length > 32 ? `${value.slice(0, 32)}…` : value;
  }
}

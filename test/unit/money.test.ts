import { describe, expect, test } from 'bun:test';
import { Money } from '../../src/domain/money/money';
import { CurrencyMismatchError, DomainValidationError } from '../../src/domain/shared/domain-error';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

describe('Money', () => {
  test('normalises to scale 2 and serialises as decimal string', () => {
    expect(brl('25').toString()).toBe('25.00');
    expect(brl('25.5').toString()).toBe('25.50');
    expect(brl('25.05').toJSON()).toEqual({ amount: '25.05', currency: 'BRL' });
    expect(brl('0').toString()).toBe('0.00');
    expect(brl('999999999999999999.99').toString()).toBe('999999999999999999.99');
  });

  test('arithmetic is exact (no binary floating point)', () => {
    expect(brl('0.10').add(brl('0.20')).toString()).toBe('0.30');
    expect(brl('100.00').subtract(brl('80.01')).toString()).toBe('19.99');
    expect(brl('1.00').subtract(brl('1.01')).toString()).toBe('-0.01');
    expect(brl('12.30').negate().toString()).toBe('-12.30');
    let total = Money.zero('BRL');
    for (let i = 0; i < 1000; i += 1) total = total.add(brl('0.01'));
    expect(total.toString()).toBe('10.00');
  });

  test('is immutable: operations return new instances', () => {
    const a = brl('10.00');
    const b = a.add(brl('5.00'));
    expect(a.toString()).toBe('10.00');
    expect(b).not.toBe(a);
  });

  test('never rounds: more than two decimals is rejected', () => {
    expect(() => brl('10.005')).toThrow(DomainValidationError);
    expect(() => brl('0.001')).toThrow(DomainValidationError);
  });

  test.each([
    ['empty', ''],
    ['NaN', 'NaN'],
    ['Infinity', 'Infinity'],
    ['scientific', '1e3'],
    ['scientific with decimals', '1.5E2'],
    ['negative', '-1.00'],
    ['explicit plus', '+1.00'],
    ['whitespace', ' 1.00'],
    ['trailing dot', '1.'],
    ['leading dot', '.50'],
    ['leading zeros', '007.00'],
    ['comma decimal', '1,00'],
    ['hex', '0x10'],
    ['too many integer digits', '1000000000000000000.00'],
  ])('rejects %s input', (_label, amount) => {
    expect(() => brl(amount)).toThrow(DomainValidationError);
  });

  test('rejects non-string amounts and invalid currencies', () => {
    expect(() => Money.from({ amount: 10 as unknown as string, currency: 'BRL' })).toThrow(DomainValidationError);
    expect(() => Money.from({ amount: '10.00', currency: 'brl' })).toThrow(DomainValidationError);
    expect(() => Money.from({ amount: '10.00', currency: 'REAL' })).toThrow(DomainValidationError);
    expect(() => Money.from({ amount: '10.00', currency: '' })).toThrow(DomainValidationError);
  });

  test('operations across currencies throw a domain error', () => {
    const usd = Money.from({ amount: '1.00', currency: 'USD' });
    expect(() => brl('1.00').add(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl('1.00').subtract(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl('1.00').isLessThan(usd)).toThrow(CurrencyMismatchError);
    expect(brl('1.00').equals(usd)).toBe(false);
  });

  test('comparisons and predicates', () => {
    expect(brl('0.00').isZero()).toBe(true);
    expect(brl('0.01').isPositive()).toBe(true);
    expect(brl('0.00').subtract(brl('0.01')).isNegative()).toBe(true);
    expect(brl('1.00').isLessThan(brl('1.01'))).toBe(true);
    expect(brl('1.10').equals(brl('1.1'))).toBe(true);
  });

  test('fromTrusted accepts persisted/aggregated values (incl. negative), still exact', () => {
    expect(Money.fromTrusted('0', 'BRL').toString()).toBe('0.00');
    expect(Money.fromTrusted('-5.5', 'BRL').toString()).toBe('-5.50');
    expect(Money.fromTrusted('12345678901234567890123.45', 'BRL').toString()).toBe('12345678901234567890123.45');
    expect(() => Money.fromTrusted('1.234', 'BRL')).toThrow(DomainValidationError);
    expect(() => Money.fromTrusted('1e2', 'BRL')).toThrow(DomainValidationError);
  });
});

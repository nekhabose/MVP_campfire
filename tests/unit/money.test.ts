import { describe, expect, it } from 'vitest'
import * as Money from '@/lib/money'

describe('parsing', () => {
  it('parses plain decimals exactly', () => {
    expect(Money.fromDecimal('1234.56')).toBe(12_345_600n)
    expect(Money.fromDecimal('0.0001')).toBe(1n)
    expect(Money.fromDecimal('-5')).toBe(-50_000n)
    expect(Money.fromDecimal('0')).toBe(0n)
  })

  it('tolerates the shapes real CSV exports use', () => {
    expect(Money.fromDecimal('$1,234.56')).toBe(12_345_600n)
    expect(Money.fromDecimal('(1,234.56)')).toBe(-12_345_600n)
    expect(Money.fromDecimal('  $ 42 ')).toBe(420_000n)
  })

  it('refuses to silently round away precision', () => {
    expect(() => Money.fromDecimal('1.00001')).toThrow(Money.MoneyError)
    // ...but trailing zeros past the scale are not a loss.
    expect(Money.fromDecimal('1.00000')).toBe(10_000n)
  })

  it('rejects things that are not numbers', () => {
    for (const bad of ['', 'abc', '1.2.3', '--5', '$']) {
      expect(() => Money.fromDecimal(bad), bad).toThrow(Money.MoneyError)
    }
  })

  it('round-trips through the Postgres wire format', () => {
    for (const value of ['0.0000', '1234.5600', '-98765.4321', '99999999999999.9999']) {
      expect(Money.toPg(Money.fromPg(value))).toBe(value)
    }
  })

  it('never produces a float', () => {
    // The canonical demonstration. 0.1 + 0.2 !== 0.3 in IEEE 754.
    const sum = Money.add(Money.fromDecimal('0.1'), Money.fromDecimal('0.2'))
    expect(sum).toBe(Money.fromDecimal('0.3'))
    expect(Money.toDecimal(sum)).toBe('0.3000')
    expect(0.1 + 0.2).not.toBe(0.3)
  })
})

describe('arithmetic', () => {
  it('sums a large ledger without drift', () => {
    // A hundred thousand cents, added one at a time, is exactly one thousand dollars.
    const cents = Array.from({ length: 100_000 }, () => Money.fromDecimal('0.01'))
    expect(Money.sum(cents)).toBe(Money.fromDecimal('1000'))
  })

  it('rounds half away from zero, symmetrically across the sign', () => {
    // 100.005 * 1/2 -> 50.0025, exact. Use a case that actually needs rounding:
    expect(Money.mulRatio(Money.fromDecimal('1'), 1n, 3n)).toBe(Money.fromDecimal('0.3333'))
    expect(Money.mulRatio(Money.fromDecimal('-1'), 1n, 3n)).toBe(Money.fromDecimal('-0.3333'))
    expect(Money.mulRatio(Money.fromDecimal('2'), 1n, 3n)).toBe(Money.fromDecimal('0.6667'))
    expect(Money.mulRatio(Money.fromDecimal('-2'), 1n, 3n)).toBe(Money.fromDecimal('-0.6667'))
  })

  it('refuses division by zero', () => {
    expect(() => Money.mulRatio(Money.fromDecimal('1'), 1n, 0n)).toThrow(Money.MoneyError)
  })

  it('computes percentage change, and declines to when the base is zero', () => {
    expect(Money.pctChange(Money.fromDecimal('100'), Money.fromDecimal('150'))).toBeCloseTo(0.5)
    expect(Money.pctChange(Money.fromDecimal('-100'), Money.fromDecimal('-150'))).toBeCloseTo(-0.5)
    expect(Money.pctChange(Money.ZERO, Money.fromDecimal('150'))).toBeNull()
  })
})

describe('formatting', () => {
  it('groups, rounds, and signs', () => {
    expect(Money.format(Money.fromDecimal('1234567.891'))).toBe('$1,234,567.89')
    expect(Money.format(Money.fromDecimal('1234567.895'))).toBe('$1,234,567.90')
    expect(Money.format(Money.fromDecimal('-1234.5'), { parens: true })).toBe('($1,234.50)')
    expect(Money.format(Money.fromDecimal('1234.5'), { signed: true })).toBe('+$1,234.50')
    expect(Money.format(Money.fromDecimal('1234.5'), { symbol: '', places: 0 })).toBe('1,235')
  })

  it('rounds half away from zero at the presentation boundary too', () => {
    expect(Money.format(Money.fromDecimal('-0.005'))).toBe('-$0.01')
    expect(Money.format(Money.fromDecimal('0.005'))).toBe('$0.01')
  })

  it('collapses large figures on request', () => {
    expect(Money.format(Money.fromDecimal('1500000'), { compact: true })).toBe('$1.5M')
    expect(Money.format(Money.fromDecimal('45300'), { compact: true })).toBe('$45.3K')
    expect(Money.format(Money.fromDecimal('-2100000000'), { compact: true })).toBe('-$2.1B')
  })

  it('renders an em dash rather than an infinite percentage', () => {
    expect(Money.formatPct(null)).toBe('—')
    expect(Money.formatPct(Infinity)).toBe('—')
    expect(Money.formatPct(0.0734)).toBe('+7.3%')
    expect(Money.formatPct(-0.5)).toBe('-50.0%')
  })
})

describe('number conversion', () => {
  it('accepts values that survive the round trip', () => {
    expect(Money.fromNumber(1234.56)).toBe(12_345_600n)
    expect(Money.fromNumber(0)).toBe(0n)
  })

  it('rejects values that do not', () => {
    expect(() => Money.fromNumber(NaN)).toThrow(Money.MoneyError)
    expect(() => Money.fromNumber(Infinity)).toThrow(Money.MoneyError)
    expect(() => Money.fromNumber(1e18)).toThrow(Money.MoneyError)
  })
})

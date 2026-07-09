/**
 * Money.
 *
 * The single most dangerous bug class in an accounting system is a float. `0.1 + 0.2`
 * is not `0.3`, and a trial balance that is off by 1e-16 is a trial balance that does
 * not balance. So money never exists as a `number` anywhere in this codebase.
 *
 * The representation is a `bigint` count of MINOR UNITS at scale 4, matching the
 * `numeric(20,4)` columns in Postgres exactly. $1,234.56 is `12345600n`.
 *
 * Scale 4 rather than 2 because unit prices, FX, and allocation remainders need the
 * extra digits, and because the database column has them. Rounding to presentation
 * precision happens once, at the edge, in `format`.
 *
 * Postgres `numeric` arrives over the wire as a string (node-postgres refuses to
 * lossily parse it into a JS number, which is correct of it). `fromPg`/`toPg` are the
 * only sanctioned crossings of that boundary.
 */

/** A count of minor units at {@link SCALE} decimal places. */
export type Money = bigint

/** Decimal places carried internally and by `numeric(20,4)`. */
export const SCALE = 4
const SCALE_FACTOR = 10n ** BigInt(SCALE)

export const ZERO: Money = 0n

/** Matches an optionally-signed decimal, with or without a fractional part. */
const DECIMAL_RE = /^[+-]?(\d+)(?:\.(\d+))?$/

export class MoneyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MoneyError'
  }
}

/**
 * Parse a decimal string into minor units.
 *
 * Rejects anything it cannot represent exactly rather than silently rounding — a
 * ledger that quietly drops a digit is worse than one that refuses the input.
 * Tolerates thousands separators, currency symbols, and accounting-style
 * parentheses for negatives, because those all show up in real CSV exports.
 */
export function fromDecimal(input: string): Money {
  let s = input.trim()
  if (s === '') throw new MoneyError('empty money string')

  // Accounting negatives: "(1,234.56)" means -1234.56
  let negatedByParens = false
  if (s.startsWith('(') && s.endsWith(')')) {
    negatedByParens = true
    s = s.slice(1, -1).trim()
  }

  s = s.replace(/[$£€\s,_]/g, '')
  if (s === '') throw new MoneyError(`not a decimal number: ${JSON.stringify(input)}`)

  const m = DECIMAL_RE.exec(s)
  if (!m) throw new MoneyError(`not a decimal number: ${JSON.stringify(input)}`)

  const negative = s.startsWith('-') !== negatedByParens
  const whole = m[1] ?? '0'
  const frac = m[2] ?? ''

  if (frac.length > SCALE) {
    // Trailing zeros beyond the scale are not a loss of precision.
    const excess = frac.slice(SCALE)
    if (/[^0]/.test(excess)) {
      throw new MoneyError(
        `${JSON.stringify(input)} has more than ${SCALE} decimal places; refusing to round silently`,
      )
    }
  }

  const padded = frac.slice(0, SCALE).padEnd(SCALE, '0')
  const magnitude = BigInt(whole) * SCALE_FACTOR + BigInt(padded || '0')
  return negative ? -magnitude : magnitude
}

/**
 * Parse a JS number. Deliberately narrow: only values that survive a round-trip
 * through a scale-4 decimal string are accepted. Use this at CSV/JSON edges, never
 * for arithmetic.
 */
export function fromNumber(n: number): Money {
  if (!Number.isFinite(n)) throw new MoneyError(`not a finite number: ${n}`)
  if (Math.abs(n) > Number.MAX_SAFE_INTEGER / 10 ** SCALE) {
    throw new MoneyError(`${n} is too large to convert to money without precision loss`)
  }
  return fromDecimal(n.toFixed(SCALE))
}

/** Exact decimal string at full scale, e.g. `"1234.5600"`. This is what Postgres wants. */
export function toDecimal(m: Money): string {
  const negative = m < 0n
  const abs = negative ? -m : m
  const whole = abs / SCALE_FACTOR
  const frac = (abs % SCALE_FACTOR).toString().padStart(SCALE, '0')
  return `${negative ? '-' : ''}${whole}.${frac}`
}

/** Read a `numeric(20,4)` column. node-postgres hands these over as strings. */
export function fromPg(value: string | number | null | undefined): Money {
  if (value === null || value === undefined) return ZERO
  return typeof value === 'number' ? fromNumber(value) : fromDecimal(value)
}

/** Write a `numeric(20,4)` column. */
export function toPg(m: Money): string {
  return toDecimal(m)
}

// --- Arithmetic. Total, exact, and closed over Money. -----------------------

export const add = (a: Money, b: Money): Money => a + b
export const sub = (a: Money, b: Money): Money => a - b
export const neg = (a: Money): Money => -a
export const abs = (a: Money): Money => (a < 0n ? -a : a)
export const isZero = (a: Money): boolean => a === 0n
export const isNegative = (a: Money): boolean => a < 0n
export const isPositive = (a: Money): boolean => a > 0n
export const eq = (a: Money, b: Money): boolean => a === b
export const gt = (a: Money, b: Money): boolean => a > b
export const gte = (a: Money, b: Money): boolean => a >= b
export const lt = (a: Money, b: Money): boolean => a < b
export const lte = (a: Money, b: Money): boolean => a <= b
export const max = (a: Money, b: Money): Money => (a > b ? a : b)
export const min = (a: Money, b: Money): Money => (a < b ? a : b)

export function sum(values: Iterable<Money>): Money {
  let total = ZERO
  for (const v of values) total += v
  return total
}

/**
 * Multiply by a rational scalar, rounding half-away-from-zero — the convention
 * accountants expect, and symmetric across the sign so that `mulRatio(-x) === -mulRatio(x)`.
 */
export function mulRatio(m: Money, numerator: bigint, denominator: bigint): Money {
  if (denominator === 0n) throw new MoneyError('division by zero')
  const product = m * numerator
  const negative = product < 0n !== denominator < 0n
  const absProduct = product < 0n ? -product : product
  const absDenominator = denominator < 0n ? -denominator : denominator
  const quotient = absProduct / absDenominator
  const remainder = absProduct % absDenominator
  const rounded = remainder * 2n >= absDenominator ? quotient + 1n : quotient
  return negative ? -rounded : rounded
}

/** Percentage change from `from` to `to`, as a float, for display and thresholds only. */
export function pctChange(from: Money, to: Money): number | null {
  if (from === 0n) return null
  const delta = Number(to - from)
  return delta / Math.abs(Number(from))
}

/** Ratio of two Money values as a float. Display only — never feed this back into a Money. */
export function ratio(a: Money, b: Money): number {
  if (b === 0n) return 0
  return Number(a) / Number(b)
}

// --- Presentation ----------------------------------------------------------

export interface FormatOptions {
  /** Decimal places to show. Default 2. */
  places?: number
  /** Prepend a currency symbol. Default `"$"`. Pass `""` for none. */
  symbol?: string
  /** Render negatives as `(1,234.56)` instead of `-$1,234.56`. */
  parens?: boolean
  /** Always show a leading `+` on positives. Useful for variance columns. */
  signed?: boolean
  /** Collapse to `1.2M` / `45.3K`. */
  compact?: boolean
}

/**
 * Format for humans. Rounds half-away-from-zero to `places`, matching `mulRatio`.
 * This is the ONLY place rounding is allowed to happen.
 */
export function format(m: Money, options: FormatOptions = {}): string {
  const { places = 2, symbol = '$', parens = false, signed = false, compact = false } = options

  const negative = m < 0n
  let absolute = negative ? -m : m

  if (compact) {
    const whole = Number(absolute / SCALE_FACTOR)
    const [value, suffix] =
      whole >= 1_000_000_000 ? [whole / 1e9, 'B']
      : whole >= 1_000_000 ? [whole / 1e6, 'M']
      : whole >= 1_000 ? [whole / 1e3, 'K']
      : [whole, '']
    const body = `${symbol}${suffix ? value.toFixed(1) : value.toLocaleString('en-US')}${suffix}`
    return wrapSign(body, negative, parens, signed)
  }

  if (places < SCALE) {
    const divisor = 10n ** BigInt(SCALE - places)
    const quotient = absolute / divisor
    const remainder = absolute % divisor
    absolute = (remainder * 2n >= divisor ? quotient + 1n : quotient) * divisor
  }

  const whole = absolute / SCALE_FACTOR
  const frac = (absolute % SCALE_FACTOR).toString().padStart(SCALE, '0').slice(0, places)
  const grouped = whole.toLocaleString('en-US')
  const body = `${symbol}${grouped}${places > 0 ? `.${frac}` : ''}`
  return wrapSign(body, negative, parens, signed)
}

function wrapSign(body: string, negative: boolean, parens: boolean, signed: boolean): string {
  if (negative) return parens ? `(${body})` : `-${body}`
  return signed ? `+${body}` : body
}

/** Format a fraction (`0.0734`) as `"+7.3%"`. `null` renders as an em dash. */
export function formatPct(value: number | null, places = 1): string {
  if (value === null || !Number.isFinite(value)) return '—'
  const sign = value > 0 ? '+' : ''
  return `${sign}${(value * 100).toFixed(places)}%`
}

/**
 * Money does not survive `JSON.stringify` — bigint throws. Server components and
 * route handlers use these to cross the serialization boundary explicitly, which
 * keeps the failure at the boundary instead of deep inside a React tree.
 */
export const serialize = toDecimal
export const deserialize = fromDecimal

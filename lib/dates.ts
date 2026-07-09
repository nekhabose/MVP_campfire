/**
 * Dates are `YYYY-MM-DD` strings end to end.
 *
 * `Date` is a timestamp, and a timestamp has a timezone, and a timezone will
 * eventually move a journal entry into the wrong accounting period. Entry dates are
 * calendar dates. They stay strings.
 */

export type IsoDate = string

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function assertIsoDate(value: string): IsoDate {
  if (!ISO_DATE_RE.test(value)) throw new Error(`not a YYYY-MM-DD date: ${JSON.stringify(value)}`)
  return value
}

/** UTC-anchored so the result never shifts under a local timezone. */
function toUtc(date: IsoDate): Date {
  return new Date(`${assertIsoDate(date)}T00:00:00Z`)
}

function fromUtc(d: Date): IsoDate {
  return d.toISOString().slice(0, 10)
}

export function addDays(date: IsoDate, days: number): IsoDate {
  const d = toUtc(date)
  d.setUTCDate(d.getUTCDate() + days)
  return fromUtc(d)
}

export function addMonths(date: IsoDate, months: number): IsoDate {
  const d = toUtc(date)
  const targetDay = d.getUTCDate()
  d.setUTCDate(1)
  d.setUTCMonth(d.getUTCMonth() + months)
  // Clamp: 2026-01-31 plus one month is 2026-02-28, not 2026-03-03.
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
  d.setUTCDate(Math.min(targetDay, lastDay))
  return fromUtc(d)
}

export function daysBetween(a: IsoDate, b: IsoDate): number {
  return Math.round((toUtc(b).getTime() - toUtc(a).getTime()) / 86_400_000)
}

/** `'2026-04'` for `'2026-04-17'`. */
export function monthKey(date: IsoDate): string {
  return assertIsoDate(date).slice(0, 7)
}

export function monthStart(month: string): IsoDate {
  return `${month}-01`
}

export function monthEnd(month: string): IsoDate {
  const [year, mon] = month.split('-').map(Number) as [number, number]
  return fromUtc(new Date(Date.UTC(year, mon, 0)))
}

export function dayOf(month: string, day: number): IsoDate {
  const end = Number(monthEnd(month).slice(8))
  return `${month}-${String(Math.min(day, end)).padStart(2, '0')}`
}

/** `'2026-04'` -> `'2026-03'`. */
export function priorMonth(month: string): string {
  return monthKey(addMonths(monthStart(month), -1))
}

export function nextMonth(month: string): string {
  return monthKey(addMonths(monthStart(month), 1))
}

export function monthRange(month: string): { from: IsoDate; to: IsoDate } {
  return { from: monthStart(month), to: monthEnd(month) }
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const

/** `'2026-04'` -> `'April 2026'`. */
export function formatMonth(month: string): string {
  const [year, mon] = month.split('-').map(Number) as [number, number]
  return `${MONTH_NAMES[mon - 1]} ${year}`
}

/** `'2026-04-17'` -> `'Apr 17, 2026'`. */
export function formatDate(date: IsoDate): string {
  const [year, mon, day] = assertIsoDate(date).split('-').map(Number) as [number, number, number]
  return `${MONTH_NAMES[mon - 1]!.slice(0, 3)} ${day}, ${year}`
}

export function formatDateTime(value: Date | string): string {
  const d = typeof value === 'string' ? new Date(value) : value
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

/** Inclusive list of month keys from `from` to `to`. */
export function monthsBetween(from: string, to: string): string[] {
  const months: string[] = []
  let cursor = from
  for (let guard = 0; guard < 600 && cursor <= to; guard++) {
    months.push(cursor)
    cursor = nextMonth(cursor)
  }
  return months
}

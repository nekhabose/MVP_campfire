/**
 * A standing check on the books.
 *
 * The trial balance must balance, the balance sheet must balance, and the variances
 * the seed deliberately planted must actually be there. Run after any change to the
 * seed, the chart of accounts, or the query layer. `npm run test` asserts the same
 * things; this prints them.
 */
import './_env'
import { db, pool } from '@/db/client'
import {
  balanceSheet,
  monthlySeries,
  periodVariances,
  trailingStats,
  trialBalance,
  vendorCodingHistory,
} from '@/lib/ledger/queries'
import * as Money from '@/lib/money'
import { monthRange } from '@/lib/dates'

const AS_OF = '2026-06-30'
let failures = 0

const check = (label: string, ok: boolean, detail = '') => {
  if (!ok) failures++
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  ${detail}` : ''}`)
}

console.log('\nTRIAL BALANCE')
const tb = await trialBalance(db, AS_OF)
console.log(`  debits   ${Money.format(tb.totalDebits).padStart(16)}`)
console.log(`  credits  ${Money.format(tb.totalCredits).padStart(16)}`)
check('debits equal credits', tb.balanced, `out by ${Money.format(tb.outOfBalanceBy)}`)

console.log('\nBALANCE SHEET')
const bs = await balanceSheet(db, AS_OF)
console.log(`  assets              ${Money.format(bs.totalAssets).padStart(16)}`)
console.log(`  liabilities         ${Money.format(bs.totalLiabilities).padStart(16)}`)
console.log(`  contributed equity  ${Money.format(bs.totalContributedEquity).padStart(16)}`)
console.log(`  current-year earnings ${Money.format(bs.currentYearEarnings).padStart(14)}`)
check('assets = liabilities + equity', bs.balanced, `out by ${Money.format(bs.outOfBalanceBy)}`)

console.log('\nMONTHLY P&L')
for (const p of await monthlySeries(db, '2026-01-01', AS_OF)) {
  console.log(
    `  ${p.month}   revenue ${Money.format(p.revenue).padStart(13)}` +
      `   expenses ${Money.format(p.expenses).padStart(13)}` +
      `   net ${Money.format(p.netIncome, { parens: true }).padStart(14)}`,
  )
}

console.log('\nFLUX — May 2026 vs April 2026 (material only)')
const may = await periodVariances(db, monthRange('2026-05'), monthRange('2026-04'))
const materialMay = may.filter((v) => v.material)
for (const v of materialMay) {
  console.log(
    `  ${v.code}  ${v.name.padEnd(28)} ${Money.format(v.delta, { signed: true }).padStart(14)}  ${Money.formatPct(v.pctChange).padStart(8)}`,
  )
}
check(
  'exactly the three planted May variances are material',
  materialMay.map((v) => v.code).join(',') === '6210,6300,6500',
  `got [${materialMay.map((v) => v.code).join(',')}]`,
)

console.log('\nFLUX — April 2026 vs March 2026 (material only)')
const april = await periodVariances(db, monthRange('2026-04'), monthRange('2026-03'))
const materialApril = april.filter((v) => v.material)
for (const v of materialApril) {
  console.log(
    `  ${v.code}  ${v.name.padEnd(28)} ${Money.format(v.delta, { signed: true }).padStart(14)}  ${Money.formatPct(v.pctChange).padStart(8)}`,
  )
}
check(
  'the April hosting jump is material',
  materialApril.some((v) => v.code === '5000' && Money.isPositive(v.delta)),
)

console.log('\nTRAILING DISTRIBUTION — AWS, before 2026-06-01')
const aws = await trailingStats(db, 'AWS', '2026-06-01')
if (aws) {
  console.log(
    `  n=${aws.sampleSize}  mean ${Money.format(aws.mean)}  median ${Money.format(aws.median)}` +
      `  max ${Money.format(aws.max)}  p95 ${Money.format(aws.p95)}`,
  )
}
check('AWS has a trailing distribution to compare against', (aws?.sampleSize ?? 0) >= 3)

console.log('\nVENDOR CODING HISTORY')
for (const vendor of ['GOOGLE CLOUD', 'WEWORK', 'STRIPE', 'APPLE', 'NOTION LABS']) {
  const history = await vendorCodingHistory(db, vendor)
  const summary = history.codings.map((c) => `${c.code}×${c.count}`).join(' ') || '(none)'
  console.log(`  ${vendor.padEnd(16)} ${String(history.totalCoded).padStart(3)} coded   ${summary}`)
}

const googleCloud = await vendorCodingHistory(db, 'GOOGLE CLOUD')
const apple = await vendorCodingHistory(db, 'APPLE')
check('GOOGLE CLOUD has enough history to auto-apply', googleCloud.totalCoded >= 3)
check('APPLE is a first-time vendor and must go to a human', apple.totalCoded === 0)

await pool.end()

console.log(failures === 0 ? '\nBooks verified.\n' : `\n${failures} check(s) FAILED.\n`)
process.exit(failures === 0 ? 0 : 1)

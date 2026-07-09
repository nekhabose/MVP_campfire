/**
 * Ask — on-demand, Opus 4.8.
 *
 * Natural language over the ledger. The model gets a set of `strict: true` read-only
 * tools and composes them. It never receives raw SQL access, it never writes anything,
 * and it never states a number that did not come back from a tool call.
 *
 * That last property is the one that matters, and it is enforced rather than requested:
 * `verifyCitations` scans the final answer for currency figures and checks each against
 * the set of amounts that actually appeared in tool results. A figure the model invented
 * is reported to the user as unverified rather than rendered as fact. The tool calls that
 * produced each figure are returned alongside the answer so a reader can check the work.
 *
 * This agent lives outside the AgentSpec/proposal machinery on purpose: it proposes
 * nothing, applies nothing, and cannot mutate the ledger. It is a reader.
 */
import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import { db, type Queryable } from '@/db/client'
import { record, AUDIT_ACTIONS } from '@/lib/audit'
import {
  accountActivity,
  incomeStatement,
  trialBalance,
  vendorSpend,
  periodVariances,
} from '@/lib/ledger/queries'
import { ACCOUNTING_POLICY, REASONING, activeProvider, isOffline, modelFor } from '@/lib/llm/client'
import { toolLoopDeepSeek, type DeepSeekTool } from '@/lib/llm/deepseek'
import * as Money from '@/lib/money'
import { formatMonth, monthRange, priorMonth } from '@/lib/dates'

const MAX_TURNS = 8

// --- The read-only tool surface ---------------------------------------------
//
// `strict: true` with `additionalProperties: false` and an explicit `required` array
// guarantees the model cannot hand back an input shape we did not ask for. The tool
// bodies are the same query functions the UI renders from, so a number in an Ask answer
// and the same number on the ledger page cannot disagree.

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'trial_balance',
    description:
      'Every account and its balance as of a date, cumulative from the beginning of the ledger. Use when asked about a balance-sheet position or an account balance at a point in time.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { asOf: { type: 'string', description: 'YYYY-MM-DD, inclusive.' } },
      required: ['asOf'],
      additionalProperties: false,
    },
  },
  {
    name: 'income_statement',
    description:
      'Revenue, cost of revenue, operating expenses, and net income over a date range. Use for questions about profitability or spend in a period.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'YYYY-MM-DD, inclusive.' },
        to: { type: 'string', description: 'YYYY-MM-DD, inclusive.' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
  },
  {
    name: 'account_activity',
    description:
      'Every journal line hitting one account over a date range, with a running balance. Use to see what drove an account.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        accountCode: { type: 'string', description: 'The four-digit account code, e.g. "5000".' },
        from: { type: 'string', description: 'YYYY-MM-DD, inclusive.' },
        to: { type: 'string', description: 'YYYY-MM-DD, inclusive.' },
      },
      required: ['accountCode', 'from', 'to'],
      additionalProperties: false,
    },
  },
  {
    name: 'vendor_spend',
    description:
      'Total outflows to a counterparty over a date range, broken out by month. Matches on a substring of the counterparty name.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        vendor: { type: 'string', description: 'Counterparty name or a fragment of it.' },
        from: { type: 'string', description: 'YYYY-MM-DD, inclusive.' },
        to: { type: 'string', description: 'YYYY-MM-DD, inclusive.' },
      },
      required: ['vendor', 'from', 'to'],
      additionalProperties: false,
    },
  },
  {
    name: 'period_variance',
    description:
      'Every profit-and-loss account compared between a month and the month before it, with the change and percentage. Use for "why did X change" questions.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { month: { type: 'string', description: 'YYYY-MM, e.g. "2026-04".' } },
      required: ['month'],
      additionalProperties: false,
    },
  },
]

const ToolInput = {
  trial_balance: z.object({ asOf: z.string() }),
  income_statement: z.object({ from: z.string(), to: z.string() }),
  account_activity: z.object({ accountCode: z.string(), from: z.string(), to: z.string() }),
  vendor_spend: z.object({ vendor: z.string(), from: z.string(), to: z.string() }),
  period_variance: z.object({ month: z.string() }),
}

export interface ToolCall {
  name: string
  input: unknown
  result: unknown
  /** Every money figure this call returned. The citation check draws from these. */
  amounts: string[]
}

/** Walks a tool result and collects every Money value it contains, as a decimal string. */
function collectAmounts(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (typeof value === 'bigint') into.add(Money.toDecimal(value))
  else if (Array.isArray(value)) for (const item of value) collectAmounts(item, into)
  else if (value && typeof value === 'object') for (const v of Object.values(value)) collectAmounts(v, into)
  return into
}

/** Money is bigint and does not survive JSON.stringify. Render it for the model. */
function renderForModel(value: unknown): unknown {
  if (typeof value === 'bigint') return Money.format(value)
  if (Array.isArray(value)) return value.map(renderForModel)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderForModel(v)]))
  }
  return value
}

async function runTool(name: string, rawInput: unknown, conn: Queryable): Promise<unknown> {
  switch (name) {
    case 'trial_balance': {
      const { asOf } = ToolInput.trial_balance.parse(rawInput)
      const tb = await trialBalance(conn, asOf)
      return {
        asOf: tb.asOf,
        balanced: tb.balanced,
        totalDebits: tb.totalDebits,
        totalCredits: tb.totalCredits,
        accounts: tb.rows
          .filter((r) => !Money.isZero(r.balance))
          .map((r) => ({ code: r.code, name: r.name, type: r.type, balance: r.balance })),
      }
    }
    case 'income_statement': {
      const { from, to } = ToolInput.income_statement.parse(rawInput)
      const is = await incomeStatement(conn, from, to)
      return {
        from: is.from,
        to: is.to,
        totalRevenue: is.totalRevenue,
        totalCostOfRevenue: is.totalCostOfRevenue,
        grossProfit: is.grossProfit,
        totalOperatingExpenses: is.totalOperatingExpenses,
        netIncome: is.netIncome,
        lines: [...is.revenue, ...is.costOfRevenue, ...is.operatingExpenses].map((l) => ({
          code: l.code,
          name: l.name,
          amount: l.amount,
        })),
      }
    }
    case 'account_activity': {
      const { accountCode, from, to } = ToolInput.account_activity.parse(rawInput)
      const activity = await accountActivity(conn, accountCode, { from, to })
      return {
        code: activity.code,
        name: activity.name,
        total: activity.total,
        lines: activity.lines.map((l) => ({
          date: l.entryDate,
          memo: l.memo,
          lineMemo: l.lineMemo,
          debit: l.debit,
          credit: l.credit,
        })),
      }
    }
    case 'vendor_spend': {
      const { vendor, from, to } = ToolInput.vendor_spend.parse(rawInput)
      return vendorSpend(conn, vendor, { from, to })
    }
    case 'period_variance': {
      const { month } = ToolInput.period_variance.parse(rawInput)
      const prior = priorMonth(month)
      const variances = await periodVariances(conn, monthRange(month), monthRange(prior))
      return {
        month,
        priorMonth: prior,
        accounts: variances.map((v) => ({
          code: v.code,
          name: v.name,
          current: v.current,
          prior: v.prior,
          delta: v.delta,
          pctChange: v.pctChange === null ? null : `${(v.pctChange * 100).toFixed(1)}%`,
          material: v.material,
        })),
      }
    }
    default:
      throw new Error(`unknown tool: ${name}`)
  }
}

const SYSTEM = `You answer questions about a company's general ledger by calling read-only tools. You have no
other access to the books, and you cannot change them.

${ACCOUNTING_POLICY}

# The rule you must not break

Every number in your answer must have come back from a tool call in this conversation.
Not a number you derived from one, not a number you rounded, not a number you remember, and
not a number that is obviously implied. If you want to state a figure, call a tool that
returns it. If no tool returns it, say that you cannot determine it rather than estimating.

You may not add, subtract, or compute percentages. If a question requires arithmetic the
tools do not perform, say which tool would be needed. The database exists to do arithmetic
and it is not wrong; you are capable of being wrong, so you do not do arithmetic.

# How to answer

Call the tools you need — several if the question needs several. Then answer in prose, in
two or three sentences. Name the account, the counterparty, and the period. Explain the
cause, not just the number. Where a variance has an obvious driver in the transactions you
retrieved, say what it is. Where it does not, say that.

Write for a finance lead who is competent and busy.`

export interface AskResult {
  answer: string
  toolCalls: ToolCall[]
  /** Currency figures in the answer that no tool result contained. Should always be empty. */
  unverifiedFigures: string[]
  usage: { inputTokens: number; outputTokens: number }
}

/**
 * Extract every currency figure the answer states, normalized to a decimal string so it
 * can be compared against the amounts tools actually returned.
 */
function figuresIn(answer: string): string[] {
  const matches = answer.match(/\$[\d,]+(?:\.\d{1,2})?/g) ?? []
  return [...new Set(matches)]
}

/**
 * The whole-dollar part of an amount, unsigned, grouped: `-1234.5600` → `1,234`.
 *
 * Truncated rather than rounded. `format({places: 0})` would round $1,234.56 up to
 * `1,235`, which no longer matches the `1,234` the prose leads with — and the citation
 * check would then accuse the model of inventing a figure it read correctly.
 */
function wholeDollars(money: Money.Money): string {
  const abs = Money.abs(money)
  const truncated = abs - (abs % 10_000n) // 10_000 minor units = $1 at scale 4
  return Money.format(truncated, { symbol: '', places: 0 })
}

/**
 * The citation check. Any figure in the prose must appear in some tool result.
 *
 * Comparison is on the whole-dollar amount, because the model formats to cents and the
 * ledger carries four decimal places. Sign is ignored: the ledger stores an expense as a
 * positive debit, and the model may narrate the same fact as a decrease.
 *
 * A figure that fails this check is not silently dropped — it is surfaced, because a model
 * inventing numbers is exactly the failure this whole architecture exists to make visible.
 */
export function verifyCitations(answer: string, toolCalls: ToolCall[]): string[] {
  const known = new Set<string>()
  for (const call of toolCalls) {
    for (const amount of call.amounts) {
      known.add(wholeDollars(Money.fromDecimal(amount)))
    }
  }

  return figuresIn(answer).filter((figure) => {
    const whole = figure.replace(/^\$/, '').split('.')[0]!
    return !known.has(whole)
  })
}

/** The same five tools, in the OpenAI shape DeepSeek expects. One source, two renderings. */
function deepSeekTools(): DeepSeekTool[] {
  return TOOLS.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.input_schema as Record<string, unknown>,
    },
  }))
}

/**
 * Ask, on DeepSeek. The loop is the provider's; the guarantees are ours — the same
 * `runTool` bodies, the same citation check on the way out. A tool the model calls here
 * reads exactly what the ledger page reads.
 */
async function askDeepSeek(question: string): Promise<AskResult> {
  const toolCalls: ToolCall[] = []

  const { answer, usage } = await toolLoopDeepSeek({
    model: modelFor(REASONING),
    system: SYSTEM,
    question,
    tools: deepSeekTools(),
    maxTurns: MAX_TURNS,
    render: renderForModel,
    async onToolCall(name, input) {
      const result = await runTool(name, input, db)
      toolCalls.push({
        name,
        input,
        result: renderForModel(result),
        amounts: [...collectAmounts(result)],
      })
      return result
    },
  })

  const unverifiedFigures = verifyCitations(answer, toolCalls)
  const totals = { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 }

  await record(db, {
    actorType: 'agent',
    actor: 'ask',
    action: AUDIT_ACTIONS.ASK_ANSWERED,
    detail: {
      question,
      provider: 'deepseek',
      model: modelFor(REASONING),
      toolCalls: toolCalls.map((c) => ({ name: c.name, input: c.input })),
      unverifiedFigures,
      usage: totals,
    },
  })

  return { answer, toolCalls, unverifiedFigures, usage: totals }
}

export async function ask(question: string): Promise<AskResult> {
  if (isOffline()) {
    return {
      answer:
        'Ask needs a model. Set DEEPSEEK_API_KEY (or ANTHROPIC_API_KEY) and restart. Every other part of ' +
        'this application — the ledger, the agents, the approval gate, the close — works without one.',
      toolCalls: [],
      unverifiedFigures: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    }
  }

  if (activeProvider() === 'deepseek') return askDeepSeek(question)

  const client = new Anthropic()
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: question }]
  const toolCalls: ToolCall[] = []
  let inputTokens = 0
  let outputTokens = 0

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await client.messages.create({
      model: modelFor(REASONING),
      max_tokens: 4096,
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      messages,
      tools: TOOLS,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    })

    inputTokens += response.usage.input_tokens
    outputTokens += response.usage.output_tokens

    if (response.stop_reason !== 'tool_use') {
      const answer = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim()

      const unverifiedFigures = verifyCitations(answer, toolCalls)

      await record(db, {
        actorType: 'agent',
        actor: 'ask',
        action: AUDIT_ACTIONS.ASK_ANSWERED,
        detail: {
          question,
          toolCalls: toolCalls.map((c) => ({ name: c.name, input: c.input })),
          unverifiedFigures,
          usage: { inputTokens, outputTokens },
        },
      })

      return { answer, toolCalls, unverifiedFigures, usage: { inputTokens, outputTokens } }
    }

    messages.push({ role: 'assistant', content: response.content })

    const results: Anthropic.ToolResultBlockParam[] = []
    for (const block of response.content) {
      if (block.type !== 'tool_use') continue

      try {
        const result = await runTool(block.name, block.input, db)
        toolCalls.push({
          name: block.name,
          input: block.input,
          result: renderForModel(result),
          amounts: [...collectAmounts(result)],
        })
        results.push({
          type: 'tool_result',
          tool_use_id: block.id,
          content: JSON.stringify(renderForModel(result)),
        })
      } catch (error) {
        results.push({
          type: 'tool_result',
          tool_use_id: block.id,
          content: `Error: ${(error as Error).message}`,
          is_error: true,
        })
      }
    }

    messages.push({ role: 'user', content: results })
  }

  throw new Error(`Ask exceeded ${MAX_TURNS} turns without producing an answer`)
}

/** Questions the ledger can actually answer, offered as starting points in the UI. */
export const SUGGESTED_QUESTIONS = [
  'Why did hosting cost jump in April?',
  'What drove the increase in professional fees in May?',
  `What did we spend with AWS between January and June?`,
  `What was net income in ${formatMonth('2026-05')}?`,
] as const

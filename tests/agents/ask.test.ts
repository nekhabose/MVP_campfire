/**
 * The citation check.
 *
 * `ask` is the one place a model's prose reaches a user directly, so the one defence is
 * that every currency figure in that prose must have come out of a tool result. These
 * tests are the defence's defence: they pin the behaviour that a fabricated number is
 * caught, and that a real one is not falsely accused.
 */
import { describe, expect, it } from 'vitest'
import { ask, verifyCitations, SUGGESTED_QUESTIONS, type ToolCall } from '@/lib/agents/ask'

function call(amounts: string[]): ToolCall {
  return { name: 'income_statement', input: {}, result: {}, amounts }
}

describe('verifyCitations', () => {
  it('accepts figures a tool actually returned', () => {
    const answer = 'Hosting rose to $78,900.00 in April from $44,600.00 in March.'
    expect(verifyCitations(answer, [call(['78900.0000', '44600.0000'])])).toEqual([])
  })

  it('catches a figure no tool returned', () => {
    const answer = 'Hosting rose to $78,900.00, driven by a $12,345 overage.'
    expect(verifyCitations(answer, [call(['78900.0000'])])).toEqual(['$12,345'])
  })

  it('does not care about the sign a figure was stored with', () => {
    // The ledger carries an expense as a positive debit; the model may narrate a decrease.
    const answer = 'Travel fell by $9,400.00.'
    expect(verifyCitations(answer, [call(['-9400.0000'])])).toEqual([])
  })

  it('compares whole dollars, because the model rounds to cents and the ledger does not', () => {
    const answer = 'Total spend was $1,234.56.'
    expect(verifyCitations(answer, [call(['1234.5600'])])).toEqual([])
  })

  it('reports every fabrication, not just the first', () => {
    const answer = 'It was $100 in May, $200 in June, and $300 in July.'
    expect(verifyCitations(answer, [call(['200.0000'])])).toEqual(['$100', '$300'])
  })

  it('finds nothing to check in an answer with no figures', () => {
    expect(verifyCitations('Hosting rose because usage rose.', [call([])])).toEqual([])
  })

  it('has nowhere to source a figure when no tool ran at all', () => {
    expect(verifyCitations('Spend was $500.', [])).toEqual(['$500'])
  })
})

describe('ask, without any provider', () => {
  it('says so plainly rather than guessing', async () => {
    // `tests/setup.ts` removes every provider key, so this is the offline path.
    const result = await ask('Why did hosting cost jump in April?')

    // Names both keys, because either one would light it up.
    expect(result.answer).toMatch(/DEEPSEEK_API_KEY/)
    expect(result.answer).toMatch(/ANTHROPIC_API_KEY/)
    expect(result.toolCalls).toEqual([])
    expect(result.unverifiedFigures).toEqual([])
    // Nothing was fabricated, because nothing was asserted.
    expect(result.answer).not.toMatch(/\$[\d,]/)
  })
})

describe('suggested questions', () => {
  it('exist, and are questions', () => {
    expect(SUGGESTED_QUESTIONS.length).toBeGreaterThan(2)
    for (const question of SUGGESTED_QUESTIONS) expect(question).toMatch(/\?$/)
  })
})

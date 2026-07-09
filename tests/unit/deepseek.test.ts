/**
 * The DeepSeek adapter, with `fetch` stubbed.
 *
 * DeepSeek has no schema-enforced output — only "valid JSON, some shape". That gap is
 * where a bad proposal would enter the system, so the repair-and-refuse behaviour is
 * pinned here. A malformed response must never become a proposal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { structuredDeepSeek, toolLoopDeepSeek, DeepSeekError } from '@/lib/llm/deepseek'

const Schema = z.object({ accountCode: z.string(), confidence: z.number().min(0).max(1) })

/** One DeepSeek chat-completion response carrying `content`. */
function reply(content: string, usage?: Record<string, number>) {
  return {
    ok: true,
    json: async () => ({
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: usage ?? { prompt_tokens: 10, completion_tokens: 5, prompt_cache_hit_tokens: 4 },
    }),
  }
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  process.env.DEEPSEEK_API_KEY = 'ds-test'
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.DEEPSEEK_API_KEY
})

const request = { model: 'deepseek-chat', cachedSystem: 'policy', user: 'code this row', schema: Schema }

describe('structuredDeepSeek', () => {
  it('parses a clean object and reports cache hits as read tokens', async () => {
    fetchMock.mockResolvedValueOnce(reply('{"accountCode":"5100","confidence":0.8}'))

    const { value, usage } = await structuredDeepSeek(request)

    expect(value).toEqual({ accountCode: '5100', confidence: 0.8 })
    expect(usage.inputTokens).toBe(10)
    expect(usage.cacheReadInputTokens).toBe(4)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('sends json_object mode and puts the schema in the system turn', async () => {
    fetchMock.mockResolvedValueOnce(reply('{"accountCode":"5100","confidence":0.8}'))
    await structuredDeepSeek(request)

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
    expect(body.response_format).toEqual({ type: 'json_object' })
    // JSON mode errors unless the prompt contains the literal word "json".
    expect(body.messages[0].content.toLowerCase()).toContain('json')
    expect(body.messages[0].content).toContain('accountCode')
  })

  it('digs the object out of a code fence, which models emit despite instructions', async () => {
    fetchMock.mockResolvedValueOnce(reply('```json\n{"accountCode":"6100","confidence":0.5}\n```'))
    const { value } = await structuredDeepSeek(request)
    expect(value.accountCode).toBe('6100')
  })

  it('ignores prose the reasoner prepends before the object', async () => {
    fetchMock.mockResolvedValueOnce(reply('Let me think. Here it is:\n{"accountCode":"6500","confidence":0.9}'))
    const { value } = await structuredDeepSeek(request)
    expect(value.accountCode).toBe('6500')
  })

  it('repairs once, showing the model its own validation error', async () => {
    fetchMock
      .mockResolvedValueOnce(reply('{"accountCode":"5100","confidence":4}')) // out of range
      .mockResolvedValueOnce(reply('{"accountCode":"5100","confidence":0.7}'))

    const { value, usage } = await structuredDeepSeek(request)

    expect(value.confidence).toBe(0.7)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // Usage accumulates across the repair; a retry is not free and is not hidden.
    expect(usage.inputTokens).toBe(20)

    const repair = JSON.parse(fetchMock.mock.calls[1]![1].body)
    expect(repair.messages.at(-1).content).toMatch(/did not validate/)
  })

  it('throws rather than guess when the second attempt also fails', async () => {
    fetchMock
      .mockResolvedValueOnce(reply('{"accountCode":"5100"}'))
      .mockResolvedValueOnce(reply('still not valid'))

    // The runner treats a throwing `propose` as a decline. No proposal is better than a wrong one.
    await expect(structuredDeepSeek(request)).rejects.toThrow(DeepSeekError)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('surfaces an API error with its status', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 429, text: async () => 'rate limited' })
    await expect(structuredDeepSeek(request)).rejects.toThrow(/429/)
  })

  it('refuses to run without a key', async () => {
    delete process.env.DEEPSEEK_API_KEY
    await expect(structuredDeepSeek(request)).rejects.toThrow(/DEEPSEEK_API_KEY is not set/)
  })
})

describe('toolLoopDeepSeek', () => {
  const tools = [
    { type: 'function' as const, function: { name: 'trial_balance', description: '', parameters: {} } },
  ]

  function toolCallReply(name: string, args: string) {
    return {
      ok: true,
      json: async () => ({
        choices: [
          {
            message: { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: args } }] },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 2 },
      }),
    }
  }

  it('calls a tool, feeds the result back, and returns the prose answer', async () => {
    fetchMock
      .mockResolvedValueOnce(toolCallReply('trial_balance', '{"asOf":"2026-06-30"}'))
      .mockResolvedValueOnce(reply('Cash is $1,000.00.'))

    const onToolCall = vi.fn().mockResolvedValue({ cash: 1000n })

    const { answer, usage } = await toolLoopDeepSeek({
      model: 'deepseek-reasoner',
      system: 'sys',
      question: 'what is cash?',
      tools,
      maxTurns: 4,
      onToolCall,
      render: (v) => (typeof v === 'bigint' ? v.toString() : v),
    })

    expect(answer).toBe('Cash is $1,000.00.')
    expect(onToolCall).toHaveBeenCalledWith('trial_balance', { asOf: '2026-06-30' })
    expect(usage.inputTokens).toBe(18)

    // The tool result must come back as a `tool` message keyed to the call id.
    const second = JSON.parse(fetchMock.mock.calls[1]![1].body)
    expect(second.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'call_1' })
  })

  it('reports a failing tool back to the model instead of crashing the answer', async () => {
    fetchMock
      .mockResolvedValueOnce(toolCallReply('trial_balance', '{"asOf":"nonsense"}'))
      .mockResolvedValueOnce(reply('I could not determine that.'))

    const onToolCall = vi.fn().mockRejectedValue(new Error('bad date'))
    const { answer } = await toolLoopDeepSeek({
      model: 'deepseek-reasoner',
      system: 'sys',
      question: 'q',
      tools,
      maxTurns: 4,
      onToolCall,
      render: (v) => v,
    })

    expect(answer).toBe('I could not determine that.')
    const second = JSON.parse(fetchMock.mock.calls[1]![1].body)
    expect(second.messages.at(-1).content).toMatch(/Error: bad date/)
  })

  it('gives up rather than loop forever', async () => {
    fetchMock.mockResolvedValue(toolCallReply('trial_balance', '{}'))

    await expect(
      toolLoopDeepSeek({
        model: 'deepseek-reasoner',
        system: 'sys',
        question: 'q',
        tools,
        maxTurns: 3,
        onToolCall: vi.fn().mockResolvedValue({}),
        render: (v) => v,
      }),
    ).rejects.toThrow(/exceeded 3 turns/)
  })
})

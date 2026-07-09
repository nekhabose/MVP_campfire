/**
 * DeepSeek, over its OpenAI-compatible endpoint.
 *
 * Two things differ from Anthropic in ways that matter to this codebase, and neither is
 * cosmetic:
 *
 * 1. **There is no schema-enforced output.** Anthropic validates the response against a
 *    Zod schema at the tool-call layer and makes the model retry on a mismatch. DeepSeek
 *    offers `response_format: { type: 'json_object' }` — valid JSON, but any shape. So we
 *    validate here and retry once, handing the model its own Zod error. A second failure
 *    throws, which the runner counts as a decline. The agent does not get to guess.
 *
 * 2. **Caching is automatic, not declared.** There is no `cache_control` breakpoint and no
 *    4096-token minimum to clear. DeepSeek caches long prefixes server-side and reports
 *    `prompt_cache_hit_tokens`. The `cachedSystem` prefix still belongs first in the
 *    message list, which is all the cache needs.
 *
 * JSON mode has a documented trap: the prompt must contain the word "json", or the request
 * errors. `jsonInstruction` guarantees it, and also carries the schema, because a JSON
 * object of unspecified shape is not useful to us.
 */
import { z } from 'zod'
import type { TokenUsage } from '@/db/schema'
import { DEEPSEEK_BASE_URL } from '@/lib/llm/provider'

export class DeepSeekError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'DeepSeekError'
  }
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: ToolCallMessage[]
  tool_call_id?: string
}

export interface ToolCallMessage {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface DeepSeekTool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

interface Choice {
  message: { content: string | null; tool_calls?: ToolCallMessage[] }
  finish_reason: string
}

interface CompletionResponse {
  choices: Choice[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_cache_hit_tokens?: number
    prompt_cache_miss_tokens?: number
  }
}

function usageOf(usage: CompletionResponse['usage']): TokenUsage {
  return {
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
    // DeepSeek reports cache hits directly; there is no "creation" phase to bill for.
    cacheReadInputTokens: usage?.prompt_cache_hit_tokens ?? 0,
    cacheCreationInputTokens: 0,
  }
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: (a.inputTokens ?? 0) + (b.inputTokens ?? 0),
    outputTokens: (a.outputTokens ?? 0) + (b.outputTokens ?? 0),
    cacheReadInputTokens: (a.cacheReadInputTokens ?? 0) + (b.cacheReadInputTokens ?? 0),
    cacheCreationInputTokens: (a.cacheCreationInputTokens ?? 0) + (b.cacheCreationInputTokens ?? 0),
  }
}

interface CompletionRequest {
  model: string
  messages: ChatMessage[]
  maxTokens?: number
  jsonMode?: boolean
  tools?: DeepSeekTool[]
}

async function complete(request: CompletionRequest): Promise<CompletionResponse> {
  const key = process.env.DEEPSEEK_API_KEY
  if (!key) throw new DeepSeekError('DEEPSEEK_API_KEY is not set')

  const response = await fetch(`${DEEPSEEK_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: request.model,
      messages: request.messages,
      max_tokens: request.maxTokens ?? 4096,
      ...(request.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      ...(request.tools ? { tools: request.tools, tool_choice: 'auto' } : {}),
    }),
  })

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new DeepSeekError(`DeepSeek API error ${response.status}: ${body.slice(0, 400)}`)
  }

  const body = (await response.json()) as CompletionResponse
  if (!body.choices?.[0]) throw new DeepSeekError('DeepSeek returned no choices')
  return body
}

/**
 * `deepseek-reasoner` prepends its reasoning to the content in some configurations, and
 * models in JSON mode occasionally fence the object. Pull out the first balanced object
 * rather than trusting `JSON.parse` on the whole string.
 */
function extractJson(text: string): string {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) return trimmed

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fenced?.[1]) return fenced[1].trim()

  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start !== -1 && end > start) return trimmed.slice(start, end + 1)

  return trimmed
}

function jsonInstruction(schema: z.ZodType): string {
  // The literal word "json" must appear, or json_object mode rejects the request.
  const shape = JSON.stringify(z.toJSONSchema(schema), null, 2)
  return [
    'Respond with a single json object and nothing else. No prose, no code fence.',
    'It must validate against this JSON Schema:',
    shape,
  ].join('\n')
}

export interface StructuredOptions<TSchema extends z.ZodType> {
  model: string
  cachedSystem: string
  user: string
  schema: TSchema
  maxTokens?: number
}

/**
 * One structured call, validated against `schema`, with exactly one repair attempt.
 *
 * The repair turn shows the model its own output and the validation error. If it fails
 * again we throw: a proposal built from a shape we did not ask for is worse than no
 * proposal, and `runAgent` treats a throwing `propose` as a decline.
 */
export async function structuredDeepSeek<TSchema extends z.ZodType>(
  options: StructuredOptions<TSchema>,
): Promise<{ value: z.infer<TSchema>; usage: TokenUsage }> {
  const messages: ChatMessage[] = [
    { role: 'system', content: `${options.cachedSystem}\n\n${jsonInstruction(options.schema)}` },
    { role: 'user', content: options.user },
  ]

  let usage: TokenUsage = {}
  let lastRaw = ''

  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await complete({
      model: options.model,
      messages,
      maxTokens: options.maxTokens,
      jsonMode: true,
    })
    usage = addUsage(usage, usageOf(response.usage))

    lastRaw = response.choices[0]!.message.content ?? ''
    const parsed = options.schema.safeParse(safeJsonParse(extractJson(lastRaw)))
    if (parsed.success) return { value: parsed.data as z.infer<TSchema>, usage }

    if (attempt === 0) {
      messages.push({ role: 'assistant', content: lastRaw })
      messages.push({
        role: 'user',
        content:
          `That json did not validate: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}. ` +
          'Reply with the corrected json object only.',
      })
    } else {
      throw new DeepSeekError(
        `DeepSeek output failed schema validation twice: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      )
    }
  }

  throw new DeepSeekError('unreachable')
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null // let Zod produce the error message; it is more useful than SyntaxError
  }
}

export interface ToolLoopOptions {
  model: string
  system: string
  question: string
  tools: DeepSeekTool[]
  maxTurns: number
  /** Runs a tool and returns its result. Throwing is reported back to the model. */
  onToolCall(name: string, input: unknown): Promise<unknown>
  /** Rendered result as the model should see it (Money is a bigint and will not stringify). */
  render(value: unknown): unknown
}

export interface ToolLoopResult {
  answer: string
  usage: TokenUsage
}

/**
 * The read-only tool loop, OpenAI-shaped. Mirrors Ask's Anthropic loop exactly: the model
 * may call tools until it has what it needs, then answers in prose. It cannot write.
 */
export async function toolLoopDeepSeek(options: ToolLoopOptions): Promise<ToolLoopResult> {
  const messages: ChatMessage[] = [
    { role: 'system', content: options.system },
    { role: 'user', content: options.question },
  ]
  let usage: TokenUsage = {}

  for (let turn = 0; turn < options.maxTurns; turn++) {
    const response = await complete({ model: options.model, messages, tools: options.tools })
    usage = addUsage(usage, usageOf(response.usage))

    const choice = response.choices[0]!
    const calls = choice.message.tool_calls ?? []

    if (calls.length === 0) {
      return { answer: (choice.message.content ?? '').trim(), usage }
    }

    messages.push({ role: 'assistant', content: choice.message.content ?? null, tool_calls: calls })

    for (const call of calls) {
      let content: string
      try {
        const input = safeJsonParse(call.function.arguments) ?? {}
        const result = await options.onToolCall(call.function.name, input)
        content = JSON.stringify(options.render(result))
      } catch (error) {
        content = `Error: ${(error as Error).message}`
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content })
    }
  }

  throw new DeepSeekError(`Ask exceeded ${options.maxTurns} turns without producing an answer`)
}

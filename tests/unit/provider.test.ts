/**
 * Which provider runs, and what the audit trail is told about it.
 *
 * These rules are load-bearing in a way that is easy to break silently: a stray key in a
 * developer's shell must not turn a hermetic test run into a billed one, and an audit row
 * must never name a model that did not do the work.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { activeProvider, isOffline, modelFor, providerLabel, CLASSIFY, REASONING } from '@/lib/llm/provider'

const KEYS = ['DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'LLM_PROVIDER'] as const
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

describe('provider precedence', () => {
  it('is offline when no key is set', () => {
    expect(activeProvider()).toBe('offline')
    expect(isOffline()).toBe(true)
    expect(providerLabel()).toMatch(/offline/i)
  })

  it('prefers DeepSeek — it is the primary provider', () => {
    process.env.DEEPSEEK_API_KEY = 'ds-test'
    process.env.ANTHROPIC_API_KEY = 'sk-test'

    expect(activeProvider()).toBe('deepseek')
    expect(isOffline()).toBe(false)
    expect(modelFor(REASONING)).toBe('deepseek-reasoner')
    expect(modelFor(CLASSIFY)).toBe('deepseek-chat')
  })

  it('falls back to Anthropic when only its key is present', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-test'

    expect(activeProvider()).toBe('anthropic')
    expect(modelFor(REASONING)).toBe('claude-opus-4-8')
    expect(modelFor(CLASSIFY)).toBe('claude-haiku-4-5')
  })

  it('lets an explicit LLM_PROVIDER override the inferred one', () => {
    process.env.DEEPSEEK_API_KEY = 'ds-test'
    process.env.ANTHROPIC_API_KEY = 'sk-test'
    process.env.LLM_PROVIDER = 'anthropic'

    expect(activeProvider()).toBe('anthropic')
    expect(modelFor(REASONING)).toBe('claude-opus-4-8')
  })

  it('refuses an explicit provider whose key is missing, rather than silently falling back', () => {
    process.env.LLM_PROVIDER = 'deepseek'
    expect(() => activeProvider()).toThrow(/DEEPSEEK_API_KEY is not set/)

    process.env.LLM_PROVIDER = 'anthropic'
    expect(() => activeProvider()).toThrow(/ANTHROPIC_API_KEY is not set/)
  })

  it('can be forced offline even with keys present', () => {
    process.env.DEEPSEEK_API_KEY = 'ds-test'
    process.env.LLM_PROVIDER = 'offline'
    expect(isOffline()).toBe(true)
  })
})

describe('model resolution', () => {
  it('refuses to name a model when nothing is configured', () => {
    // A caller reaching for a model id offline has already skipped its isOffline() check.
    expect(() => modelFor(REASONING)).toThrow(/check isOffline/)
  })

  it('names the provider and both models, so a reviewer can see what thought', () => {
    process.env.DEEPSEEK_API_KEY = 'ds-test'
    expect(providerLabel()).toContain('deepseek-reasoner')
    expect(providerLabel()).toContain('deepseek-chat')
  })
})

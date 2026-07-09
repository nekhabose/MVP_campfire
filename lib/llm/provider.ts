/**
 * Which brain is running.
 *
 * The agents do not name a model. They name a *role* — `REASONING` for judgment calls,
 * `CLASSIFY` for the high-volume coding pass — and this module resolves that role to a
 * concrete model on whichever provider is configured. An agent that hard-coded
 * `claude-opus-4-8` would be a provider decision buried in a business rule.
 *
 * Precedence, and the reason for it:
 *
 *   1. `LLM_PROVIDER`, if set, wins. Explicit beats inferred.
 *   2. `DEEPSEEK_API_KEY` — DeepSeek is the primary provider.
 *   3. `ANTHROPIC_API_KEY` — the fallback.
 *   4. Neither: offline. Every agent takes a deterministic rules path.
 *
 * The resolved model id is what gets written to `agent_runs.model` and into the audit
 * log. An audit trail that says `claude-opus-4-8` while DeepSeek did the work is worse
 * than one that says nothing.
 */

export type Provider = 'deepseek' | 'anthropic' | 'offline'

/**
 * What the model is *for*, not what it is. Agents declare a role; the provider decides
 * which model serves it.
 */
export type ModelRole = 'reasoning' | 'classify'

export const REASONING: ModelRole = 'reasoning'
export const CLASSIFY: ModelRole = 'classify'

/**
 * `deepseek-reasoner` is DeepSeek's chain-of-thought model; `deepseek-chat` is the fast
 * general one. They map onto the same split Opus/Haiku serve: judgment versus volume.
 */
const MODELS: Record<Exclude<Provider, 'offline'>, Record<ModelRole, string>> = {
  deepseek: { reasoning: 'deepseek-reasoner', classify: 'deepseek-chat' },
  anthropic: { reasoning: 'claude-opus-4-8', classify: 'claude-haiku-4-5' },
}

export const DEEPSEEK_BASE_URL = process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com'

export function activeProvider(): Provider {
  const forced = process.env.LLM_PROVIDER?.toLowerCase()
  if (forced === 'deepseek' || forced === 'anthropic' || forced === 'offline') {
    // An explicit choice that cannot be honoured is a misconfiguration, not a fallback.
    if (forced === 'deepseek' && !process.env.DEEPSEEK_API_KEY) {
      throw new Error('LLM_PROVIDER=deepseek but DEEPSEEK_API_KEY is not set')
    }
    if (forced === 'anthropic' && !process.env.ANTHROPIC_API_KEY) {
      throw new Error('LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set')
    }
    return forced
  }

  if (process.env.DEEPSEEK_API_KEY) return 'deepseek'
  if (process.env.ANTHROPIC_API_KEY) return 'anthropic'
  return 'offline'
}

/** No provider, no model calls. Every agent has a deterministic path for this case. */
export function isOffline(): boolean {
  return activeProvider() === 'offline'
}

/**
 * The concrete model id serving a role right now. Throws offline: a caller asking for a
 * model id has already failed to check `isOffline()`.
 */
export function modelFor(role: ModelRole): string {
  const provider = activeProvider()
  if (provider === 'offline') {
    throw new Error(`modelFor(${role}) with no provider configured; check isOffline() first`)
  }
  return MODELS[provider][role]
}

/** For the UI: what to tell a reviewer is doing the thinking. */
export function providerLabel(): string {
  switch (activeProvider()) {
    case 'deepseek':
      return `DeepSeek · ${MODELS.deepseek.reasoning} / ${MODELS.deepseek.classify}`
    case 'anthropic':
      return `Anthropic · ${MODELS.anthropic.reasoning} / ${MODELS.anthropic.classify}`
    default:
      return 'Offline — deterministic rules'
  }
}

/** Does this provider's reasoning model support a separate "effort"/thinking control? */
export function supportsThinking(model: string): boolean {
  // Opus 4.8 takes adaptive thinking + effort. Haiku 4.5 rejects both.
  // deepseek-reasoner thinks by construction and takes no knob; deepseek-chat does not think.
  return model.startsWith('claude-opus')
}

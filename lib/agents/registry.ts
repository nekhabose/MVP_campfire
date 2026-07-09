/**
 * The agent registry.
 *
 * A proposal stores only its agent's name. When a human approves it — possibly days
 * later, in a different process — the gate looks the spec up here to find the `apply`
 * that knows how to carry it out. Nothing else in the system needs to know which
 * agents exist.
 */
import type { AnyAgentSpec } from './types'

const registry = new Map<string, AnyAgentSpec>()

export function registerAgent(spec: AnyAgentSpec): void {
  if (registry.has(spec.name)) {
    throw new Error(`agent ${spec.name} is already registered`)
  }
  if (spec.autoApplyAbove <= 0) {
    throw new Error(`agent ${spec.name} has a nonsensical autoApplyAbove: ${spec.autoApplyAbove}`)
  }
  registry.set(spec.name, spec)
}

export function getAgent(name: string): AnyAgentSpec {
  const spec = registry.get(name)
  if (!spec) throw new Error(`no agent registered under the name ${JSON.stringify(name)}`)
  return spec
}

export function hasAgent(name: string): boolean {
  return registry.has(name)
}

export function listAgents(): AnyAgentSpec[] {
  return [...registry.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export function continuousAgents(): AnyAgentSpec[] {
  return listAgents().filter((a) => a.kind === 'continuous')
}

export function onDemandAgents(): AnyAgentSpec[] {
  return listAgents().filter((a) => a.kind === 'on_demand')
}

/** Test-only. Production code never removes an agent. */
export function __resetRegistry(): void {
  registry.clear()
}

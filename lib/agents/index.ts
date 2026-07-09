/**
 * Registers the six agents.
 *
 * Importing this module is what makes an agent findable by name, which is what lets the
 * approval gate resolve `proposal.agent` back to an `apply` implementation days after
 * the run that produced it. Anything that decides a proposal must import from here.
 */
import { registerAgent, hasAgent } from './registry'
import { duplicateDetector } from './duplicate-detector'
import { categorizer } from './categorizer'
import { matcher } from './matcher'
import { anomalyDetector } from './anomaly-detector'
import { fluxAnalyst } from './flux-analyst'

// Idempotent: Next.js re-evaluates modules across hot reloads, and registerAgent throws
// on a duplicate name by design.
for (const spec of [duplicateDetector, categorizer, matcher, anomalyDetector, fluxAnalyst]) {
  if (!hasAgent(spec.name)) registerAgent(spec)
}

export { duplicateDetector, categorizer, matcher, anomalyDetector, fluxAnalyst }
export * from './registry'
export * from './types'
export { runAgent, agentUsageTotals } from './runner'
export { approveProposal, rejectProposal, decideMany, GateError } from './gate'

/**
 * The order continuous agents run in, and it matters.
 *
 * The duplicate detector goes first because it needs no model and proves the runner.
 * The matcher goes before the categorizer: a bank line that reconciles to an existing
 * entry must not also be booked as a new one. Both agents derive that split from
 * `candidateCounts`, but running the matcher first means a line it reconciles is gone
 * from the categorizer's queue by the time the categorizer looks.
 * The anomaly detector goes last: it reads flags, not balances, and nothing depends on it.
 */
export const CONTINUOUS_ORDER = ['duplicate-detector', 'matcher', 'categorizer', 'anomaly-detector'] as const

// What of the agents' at-limit rules syncs. A step may name an agent added on this device, which
// no other device has, so such steps stay here and are put back when a synced rule comes in.

import { isDeepStrictEqual } from 'node:util'
import { isPortableAgent } from '@shared/config-sync-bridge'

type Rule = Record<string, unknown> & { to: Record<string, unknown>[] }

function ruleOf(value: unknown): Rule | null {
  if (typeof value !== 'object' || value === null) return null
  const { to } = value as Record<string, unknown>
  if (!Array.isArray(to)) return null
  const steps = to.filter((step) => typeof step === 'object' && step !== null)
  return { ...(value as Record<string, unknown>), to: steps as Record<string, unknown>[] }
}

const isShared = (step: Record<string, unknown>): boolean =>
  typeof step.agent === 'string' && isPortableAgent(step.agent)

/** The part of a rule that syncs, or null when it switches to agents of this device alone. */
function sharedRule(value: unknown): Rule | null {
  const rule = ruleOf(value)
  if (!rule) return null
  const to = rule.to.filter(isShared)
  if (rule.mode === 'swap' && to.length === 0 && rule.to.length > 0 && rule.autoNext !== true) {
    return null
  }
  return { ...rule, to }
}

/** The rules as they leave this device. */
export function portableAtLimit(rules: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [agentId, value] of Object.entries(rules)) {
    const rule = isPortableAgent(agentId) ? sharedRule(value) : null
    if (rule) out[agentId] = structuredClone(rule)
  }
  return out
}

/**
 * The rules of this device with `incoming` in them: a rule left out stays, `null` clears one, and
 * what never left this device is kept.
 */
export function withPortableAtLimit(
  current: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current }
  for (const [agentId, value] of Object.entries(incoming)) {
    if (!isPortableAgent(agentId)) continue
    const own = ruleOf(current[agentId])
    const shared = own && sharedRule(own)
    const next = ruleOf(value)
    if (!next) {
      if (!own || shared) out[agentId] = null
    } else if (!isDeepStrictEqual(shared, next)) {
      const local = own?.to.filter((step) => !isShared(step)) ?? []
      out[agentId] = { ...next, to: [...next.to, ...local] }
    }
  }
  return structuredClone(out)
}

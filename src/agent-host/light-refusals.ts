// When a lightweight task tries another model: only after a provider said that the account cannot
// use the one it asked. Which models were refused is kept until the app stops, so that the next
// title or summary does not ask them first again.

import { classifyTurnError } from '@shared/plan-limits'
import type { AgentId } from '@shared/thread'
import { AgentRequestError } from './connection'
import { hasQuotaOrRateLimitJsonError } from './errors'

/** An error body's own code, also where the body is a string inside another one. */
const REFUSED_CODE =
  /\\*"(?:code|type|subreason)\\*"\s*:\s*\\*"(model_not_found|model_not_in_accessible_catalog)\\*"/

/** Whole sentences for agents that pass on no code; one added needs a real error with it. */
const REFUSED_TEXT: readonly (readonly [RegExp, string])[] = [
  [
    /The '[^'\n]+' model is not supported when using Codex with a ChatGPT account/,
    'not supported by the account',
  ],
  [
    /There's an issue with the selected model \([^)\n]*\)\. It may not exist or you may not have access to it/,
    'not available to the account',
  ],
]

/** Refused for the key, for want of credit or for too many requests, whatever the body says. */
const OTHER_STATUS = new Set<unknown>([401, 402, 429])

/**
 * Why the account cannot use the model it asked, in words of Kettu's that are safe to log; null
 * for every other failure, such as a used up quota, the network or a lost sign-in.
 */
export function modelRefusal(error: unknown): string | null {
  if (!(error instanceof AgentRequestError) || error.kind !== 'agent_error') return null
  const { message, data } = error
  if (OTHER_STATUS.has((data as { status?: unknown } | null | undefined)?.status)) return null
  const said = `${message}\n${JSON.stringify(data) ?? ''}`
  if (hasQuotaOrRateLimitJsonError(said)) return null
  if (classifyTurnError({ message, data }).kind !== 'generic') return null
  const code = REFUSED_CODE.exec(said)?.[1]
  if (code) return code
  return REFUSED_TEXT.find(([pattern]) => pattern.test(said))?.[1] ?? null
}

/** The models refused since the app started, for each agent and each account or provider of it. */
export class RefusedLightModels {
  private readonly agents = new Map<AgentId, Map<string, Set<string>>>()

  /**
   * The set for one owner, to read before a request and add to after it. A request that `clear`
   * overtakes adds to a set nobody reads any more.
   */
  of(agentId: AgentId, owner: string): Set<string> {
    let owners = this.agents.get(agentId)
    if (!owners) this.agents.set(agentId, (owners = new Map()))
    let models = owners.get(owner)
    if (!models) owners.set(owner, (models = new Set()))
    return models
  }

  /** Forgets an agent's, after a sign-in or a new model list, or everyone's without one. */
  clear(agentId?: AgentId): void {
    if (agentId === undefined) this.agents.clear()
    else this.agents.delete(agentId)
  }
}

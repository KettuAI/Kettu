// What the row under the composer tells a theme that draws it, in a session and before one.

import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { changedFileCount, type GitStatus } from '@shared/git'
import { planAccountKeys } from '@shared/plan-accounts'
import { selectActiveModelLimit } from '@shared/plan-limits'
import type { ComponentData } from '@shared/theme-components/catalog'
import type { TemplateNode } from '@shared/theme-components/template'
import { usageTone } from '@renderer/features/sidebar/plan-usage'
import { limitShort } from '@renderer/lib/format'
import { accountAgents, accountCardKey } from '@renderer/lib/plan-readings'
import { planTier } from '@renderer/lib/plan-tier'
import { usePlanReadings } from '@renderer/stores/agents'
import { useShownHostAgents } from '@renderer/stores/window-host'
import { METER } from './context-reading'

type FootData = ComponentData<'composer.foot'>

/** Whether a template has a place of its own for the part called `name`. */
export const placesPart = (nodes: readonly TemplateNode[], name: string): boolean =>
  nodes.some(
    (node) =>
      node.type === 'element' &&
      ((node.tag === 'k-part' && node.attributes['name'] === name) ||
        placesPart(node.children, name)),
  )

const secondsUntil = (at: number | null | undefined, now: number): { resetsIn?: number } =>
  at && at > now ? { resetsIn: Math.round((at - now) / 1000) } : {}

const limitData = (limit: PlanLimit, now: number) => {
  const used = Math.min(100, Math.max(0, limit.usedPercent ?? 0))
  return {
    id: limit.window,
    label: limitShort(limit),
    used,
    left: 100 - used,
    level: METER[usageTone(limit)],
    reached: limit.state === 'reached',
    ...secondsUntil(limit.resetsAt, now),
    ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}),
  }
}

export function limitsData(
  limits: readonly PlanLimit[],
  now: number,
): Pick<FootData, 'limits' | 'tightest'> {
  const known = limits.filter((limit) => limit.usedPercent !== null)
  const tightest =
    selectActiveModelLimit(limits, now) ??
    known.toSorted((a, b) => b.usedPercent! - a.usedPercent!)[0]
  return {
    limits: known.map((limit) => limitData(limit, now)),
    ...(tightest ? { tightest: limitData(tightest, now) } : {}),
  }
}

export const branchData = (git: GitStatus | null | undefined): Pick<FootData, 'branch'> =>
  git?.head.branch
    ? {
        branch: {
          name: git.head.branch,
          changed: changedFileCount(git.changes),
          added: git.changes.insertions,
          removed: git.changes.deletions,
          ahead: git.upstream?.ahead ?? 0,
          behind: git.upstream?.behind ?? 0,
        },
      }
    : {}

/** Every account with plan limits, `own` first. */
export function useAccountsData(
  own: AgentStatus | null | undefined,
  now: number,
): FootData['accounts'] {
  const hosts = useShownHostAgents()
  const accounts = accountAgents(hosts, usePlanReadings())
  const ownAccount = own ? planAccountKeys(hosts.flatMap(({ agents }) => agents)).of(own) : null
  return accounts
    .flatMap(({ key, agent, name, limits }) => {
      const limit = selectActiveModelLimit(limits, now) ?? limits[0]
      if (!limit || limit.usedPercent === null) return []
      const { used, left, level, resetsIn } = limitData(limit, now)
      const plan = planTier(agent.account)
      return {
        name,
        agent: agent.harnessId,
        ...(plan ? { plan } : {}),
        current: own
          ? agent.id === own.id || (ownAccount !== null && key === accountCardKey(ownAccount))
          : false,
        used,
        left,
        level,
        ...(resetsIn === undefined ? {} : { resetsIn }),
      }
    })
    .sort((a, b) => Number(b.current) - Number(a.current))
}

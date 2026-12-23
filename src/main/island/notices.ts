// The island's notices under the sessions: Kettu's own update, the agents' updates and the
// tightest plan limit window, each one line, with what a click on it does. The words are main's,
// as everywhere on the island.

import type { AgentStatus } from '@shared/agent-host'
import { updateAgents, updateOffer } from '@shared/agent-update-offer'
import { sharesEmailAcrossWorkspaces } from '@shared/plan-accounts'
import {
  limitLevel,
  resetTimeText,
  shownPercent,
  summarizeAgentPlanLimits,
  type AgentPlanLimitSummary,
  type LimitView,
} from '@shared/plan-limits'
import type { PlacedEntry } from '@shared/plugin-placed'
import type { PluginSlotKey } from '@shared/plugin-slot-key'
import { isUpdateSilenced, type UpdateStatus } from '@shared/updates'
import { islandT, locale } from '../i18n'
import type { IslandMark, IslandNotice } from './protocol'
import type { HostState } from './view'
import { exhaustedSecondaryText, limitCompactLabel, limitLabel } from './windows'

/**
 * What a notice does when clicked: restart into the downloaded update, open a page, or go where a
 * plugin's line leads.
 */
export type NoticeAction =
  'restart' | 'updates' | 'usage' | { kind: 'plugin'; entry: PluginSlotKey; item?: string }

export interface BuiltNotices {
  notices: IslandNotice[]
  actions: ReadonlyMap<string, NoticeAction>
}

/** The marks a notice about agents leads with, as many as the island stacks. */
const MAX_MARKS = 3

/** The update Kettu offers now, unless it was dismissed or skipped: downloaded, or a step of the user's. */
export function appUpdate(status: UpdateStatus | null): { version: string; ready: boolean } | null {
  if (!status) return null
  const { state } = status
  if (state.kind === 'ready' && !isUpdateSilenced(status, state.version)) {
    return { version: state.version, ready: true }
  }
  if (state.kind === 'available' && !isUpdateSilenced(status, state.version)) {
    return { version: state.version, ready: false }
  }
  return null
}

function markOf(status: AgentStatus): IslandMark {
  return { harness: status.harnessId, color: status.color ?? null }
}

function appNotice(status: UpdateStatus | null): [IslandNotice, NoticeAction] | null {
  const update = appUpdate(status)
  if (!update) return null
  const { version, ready } = update
  return [
    {
      key: 'app-update',
      kind: 'app_update',
      marks: [],
      title: islandT(ready ? 'notice.appReady' : 'notice.appAvailable', { version }),
      detail: ready ? islandT('notice.appReadyNote') : null,
      meter: null,
      trailing: null,
      button: ready ? islandT('notice.restart') : null,
      link: ready ? null : islandT('notice.update'),
    },
    ready ? 'restart' : 'updates',
  ]
}

/** Online hosts' harnesses with an update on offer (local first, deduplicated by harness). */
function agentNotice(hosts: readonly HostState[]): [IslandNotice, NoticeAction] | null {
  const ordered = [...hosts].sort((a, b) => {
    if (a.host === null && b.host !== null) return -1
    if (a.host !== null && b.host === null) return 1
    return 0
  })
  const seen = new Set<string>()
  const offering: AgentStatus[] = []
  for (const state of ordered) {
    if (state.host?.offline) continue
    for (const status of updateAgents(state.agents.values())) {
      if (
        status.updateSkipped ||
        (status.task?.kind === 'update' && status.task.state === 'running') ||
        updateOffer(status) === null ||
        seen.has(status.harnessId)
      ) {
        continue
      }
      seen.add(status.harnessId)
      offering.push(status)
    }
  }
  if (offering.length === 0) return null
  const names = offering.map((status) => status.harnessName)
  const title =
    names.length === 1
      ? islandT('notice.agentOne', { name: names[0] })
      : names.length === 2
        ? islandT('notice.agentTwo', { first: names[0], second: names[1] })
        : islandT('notice.agentMany', {
            name: names[0],
            count: names.length,
            others: names.length - 1,
          })
  return [
    {
      key: 'agent-updates',
      kind: 'agent_update',
      marks: offering.slice(0, MAX_MARKS).map(markOf),
      title,
      detail: null,
      meter: null,
      trailing: null,
      button: null,
      link: islandT('notice.view'),
    },
    'updates',
  ]
}

/** The account's plan, with the agent's name when its email has another workspace. */
function limitAccountName(status: AgentStatus, hosts: readonly HostState[]): string {
  const label = status.account?.label || status.name
  const shared = hosts.some(({ agents }) =>
    [...agents.values()].some((other) => sharesEmailAcrossWorkspaces(status, other)),
  )
  return shared ? `${label} · ${status.name}` : label
}

/**
 * The highest-priority plan limit notice across every online host's agents, using the unified
 * summary selector: a genuinely exhausted or near-limit primary pool ranks ahead of a
 * secondary-pool-only exhaustion warning (such as Antigravity's Claude/GPT pool while Gemini still
 * has quota). Expired windows are excluded.
 */
function limitNotice(
  hosts: readonly HostState[],
  now: number,
  limitView: LimitView,
): [IslandNotice, NoticeAction] | null {
  let best: {
    status: AgentStatus
    summary: AgentPlanLimitSummary
    rank: number
  } | null = null
  for (const state of hosts) {
    if (state.host?.offline) continue
    for (const status of state.agents.values()) {
      if (status.disabled || status.registered === false || status.officialDisabled === true) {
        continue
      }
      const summary = summarizeAgentPlanLimits(status.limits, {
        harnessId: status.harnessId,
        now,
      })
      const primary = summary.primary
      if (!primary) continue
      const level = limitLevel(primary)
      const used = Math.round(primary.usedPercent ?? 0)
      const hasSecondary = !summary.primaryReached && summary.exhaustedSecondary.length > 0
      const rank = summary.primaryReached
        ? 2000
        : level === 'bad'
          ? 1000 + used
          : hasSecondary
            ? 100 + used
            : -1
      if (rank < 0) continue
      if (!best || rank > best.rank) best = { status, summary, rank }
    }
  }
  if (!best) return null
  const { status, summary } = best
  const primary = summary.primary
  if (!primary) return null
  const reached = summary.primaryReached
  const used = Math.min(100, Math.max(0, Math.round(primary.usedPercent ?? 0)))
  const shown = shownPercent(used, limitView)
  const level = limitLevel(primary)
  const secondaryNote = !reached ? exhaustedSecondaryText(summary.exhaustedSecondary) : null
  const trailing = secondaryNote
    ? secondaryNote
    : primary.resetsAt !== null
      ? islandT('notice.resets', { time: resetTimeText(primary.resetsAt, now, locale()) })
      : null
  return [
    {
      key: 'limit',
      kind: 'limit',
      marks: [markOf(status)],
      title: limitAccountName(status, hosts),
      detail: secondaryNote ? limitCompactLabel(primary) : limitLabel(primary),
      meter: {
        percent: reached ? 100 : shown,
        reached,
        text: reached
          ? islandT('notice.usedUp')
          : limitView === 'left'
            ? islandT('notice.left', { percent: shown })
            : `${shown}%`,
        level: reached ? 'bad' : level,
      },
      trailing,
      ...(secondaryNote ? { trailingTone: 'warn' as const } : {}),
      button: null,
      link: null,
    },
    'usage',
  ]
}

/**
 * A plugin's line. It leads with no mark of an agent, so the plugin's name always stands beside its
 * words: nothing a script says may pass for Kettu's own.
 */
function lineNotice({
  key,
  title,
  plugin,
  shows,
}: PlacedEntry): [IslandNotice, NoticeAction] | null {
  const item = shows?.ok ? shows.items[0] : undefined
  if (!shows || (shows.ok && !item)) return null
  const value =
    item?.value ?? (item?.progress === undefined ? undefined : `${Math.round(item.progress)}%`)
  const says = item ? value : islandT('notice.pluginFailed')
  return [
    {
      key,
      kind: 'app_update',
      marks: [],
      title: item?.text ?? title,
      detail: [says, plugin].filter(Boolean).join(' · '),
      meter: null,
      trailing: null,
      button: null,
      link: islandT('notice.view'),
    },
    { kind: 'plugin', entry: key, ...(item?.id === undefined ? {} : { item: item.id }) },
  ]
}

export function buildNotices(
  update: UpdateStatus | null,
  hosts: readonly HostState[],
  now: number,
  limitView: LimitView = 'used',
  lines: readonly PlacedEntry[] = [],
): BuiltNotices {
  const built = [
    appNotice(update),
    agentNotice(hosts),
    limitNotice(hosts, now, limitView),
    ...lines.map(lineNotice),
  ].filter((entry) => entry !== null)
  return {
    notices: built.map(([notice]) => notice),
    actions: new Map(built.map(([notice, action]) => [notice.key, action])),
  }
}

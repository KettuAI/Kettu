import { useMemo } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import { subagentRunning } from '@shared/session-groups'
import {
  assignSwarmMemberColors,
  swarmMemberColorOf,
  type SwarmMemberColorKey,
  type SwarmSnapshot,
} from '@shared/swarm'

export interface SwarmSidebarMember {
  name: string
  colorKey: SwarmMemberColorKey
  sessionId: string | null
  summary: SessionSummary | null
  working: boolean
  needsYou: boolean
}

const EMPTY_MEMBERS: SwarmSidebarMember[] = []

function normalizeMemberName(raw: string | null | undefined): string {
  return raw?.trim().replace(/^@+/, '').toLowerCase() ?? ''
}

/**
 * Derives the ordered list of Swarm member rows for a Coordinator sidebar row using the live
 * `SwarmSnapshot` when loaded, falling back to the Coordinator's `subagents` summaries before the
 * thread is opened. Colors match the lanes and message board exactly.
 */
export function useSwarmSidebarMembers(
  hasSwarm: boolean,
  snapshot: SwarmSnapshot | null,
  subagents: readonly SessionSummary[],
): SwarmSidebarMember[] {
  return useMemo(() => {
    if (!hasSwarm) return EMPTY_MEMBERS

    const bySessionId = new Map<string, SessionSummary>()
    const byConversationId = new Map<string, SessionSummary>()
    const byNormalizedName = new Map<string, SessionSummary>()
    for (const sub of subagents) {
      bySessionId.set(sub.id, sub)
      if (sub.acpSessionId) byConversationId.set(sub.acpSessionId, sub)
      const norm = normalizeMemberName(sub.title)
      if (norm && !byNormalizedName.has(norm)) byNormalizedName.set(norm, sub)
    }

    if (snapshot) {
      const liveMembers = snapshot.members.filter((m) => m.state !== 'killed')
      const colors = assignSwarmMemberColors(liveMembers)
      const out: SwarmSidebarMember[] = []
      for (const member of liveMembers) {
        if (member.role === 'coordinator') continue
        const matched =
          (member.sessionId ? bySessionId.get(member.sessionId) : undefined) ??
          (member.conversationId ? byConversationId.get(member.conversationId) : undefined) ??
          byNormalizedName.get(normalizeMemberName(member.name)) ??
          null
        const needsYou = (matched?.permissionCount ?? 0) > 0
        const working =
          !needsYou && (member.state === 'working' || (matched ? subagentRunning(matched) : false))
        out.push({
          name: member.name,
          colorKey: swarmMemberColorOf(colors, member.name),
          sessionId: matched?.id ?? member.sessionId ?? null,
          summary: matched,
          working,
          needsYou,
        })
      }
      return out.length > 0 ? out : EMPTY_MEMBERS
    }

    // Snapshot not loaded yet: fall back to Swarm subagents (createdAt ascending = join order).
    const prefixed = subagents.filter((sub) => sub.title?.trim().startsWith('@'))
    const candidates = prefixed.length > 0 ? prefixed : subagents
    if (candidates.length === 0) return EMPTY_MEMBERS

    const names = candidates.map((sub) => sub.title?.trim().replace(/^@+/, '') || sub.id)
    const colors = assignSwarmMemberColors([
      { name: 'coordinator', role: 'coordinator' },
      ...names.map((name) => ({ name, role: 'worker' as const })),
    ])
    return candidates.map((sub, i) => {
      const name = names[i]!
      const needsYou = sub.permissionCount > 0
      return {
        name,
        colorKey: swarmMemberColorOf(colors, name),
        sessionId: sub.id,
        summary: sub,
        working: !needsYou && subagentRunning(sub),
        needsYou,
      }
    })
  }, [hasSwarm, snapshot, subagents])
}

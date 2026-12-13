// Swarm renderer-side pure helpers: root coordinator lookup, member session lookup,
// coordinator draft builders, slash command helpers, and worker DM bar mode.

import type { SessionSummary } from '@shared/agent-host'
import type {
  SwarmBadgeSummary,
  SwarmMember,
  SwarmMemberColorKey,
  SwarmMemberInfo,
} from '@shared/swarm'
import type { SlashCommand, ThreadState } from '@shared/thread'

/** Safe control action routed to the Coordinator composer (never writes disk directly). */
export type SwarmCoordinatorAction = 'switch-model' | 'kill'

/** Minimal replica interface for pure lookup helpers. */
export interface SwarmReplicaLike {
  state?: Pick<ThreadState, 'session'> | null
}

/**
 * Resolves the root Coordinator session ID for a session or any of its Swarm worker subagents.
 */
export function resolveSwarmCoordinatorSessionId(
  sessionId: string | null | undefined,
  sessionsById: Readonly<Record<string, SessionSummary | undefined>>,
  replicas: Readonly<Record<string, SwarmReplicaLike | undefined>>,
): string | null {
  if (!sessionId) return null

  const ownReplica = replicas[sessionId]?.state?.session
  const ownSummary = sessionsById[sessionId]
  if (ownReplica?.swarm || ownSummary?.swarm) return sessionId

  const directCoord = ownReplica?.subagent?.swarmMember?.coordinatorSessionId
  if (directCoord) return directCoord

  const visited = new Set<string>([sessionId])
  let cursor = ownSummary?.parentId ?? ownReplica?.parentId ?? null
  for (let depth = 0; depth < 12 && cursor; depth++) {
    if (visited.has(cursor)) break
    visited.add(cursor)
    const ancestorReplica = replicas[cursor]?.state?.session
    const ancestorSummary = sessionsById[cursor]
    if (ancestorReplica?.swarm || ancestorSummary?.swarm) return cursor
    const ancestorCoord = ancestorReplica?.subagent?.swarmMember?.coordinatorSessionId
    if (ancestorCoord) return ancestorCoord
    cursor = ancestorSummary?.parentId ?? ancestorReplica?.parentId ?? null
  }
  return null
}

/** Resolves the Swarm lightweight badge summary for a coordinator or worker session. */
export function resolveSwarmBadgeSummary(
  sessionId: string | null | undefined,
  sessionsById: Readonly<Record<string, SessionSummary | undefined>>,
  replicas: Readonly<Record<string, SwarmReplicaLike | undefined>>,
): SwarmBadgeSummary | null {
  const coordId = resolveSwarmCoordinatorSessionId(sessionId, sessionsById, replicas)
  if (!coordId) return null
  return sessionsById[coordId]?.swarm ?? null
}

/** Resolves a Swarm member's Kettu session ID by direct id, ACP conversation id, or title fallback. */
export function resolveMemberSessionId(
  member: Pick<SwarmMember, 'name' | 'role' | 'sessionId' | 'conversationId'>,
  coordinatorSessionId: string,
  sessionsById: Readonly<Record<string, SessionSummary | undefined>>,
): string | null {
  if (member.role === 'coordinator') return coordinatorSessionId
  if (member.sessionId && sessionsById[member.sessionId]) return member.sessionId
  if (member.conversationId) {
    for (const summary of Object.values(sessionsById)) {
      if (!summary) continue
      if (summary.acpSessionId && summary.acpSessionId === member.conversationId) {
        return summary.id
      }
    }
  }
  const normalizedName = member.name.trim().toLowerCase()
  for (const summary of Object.values(sessionsById)) {
    if (!summary || summary.origin !== 'subagent') continue
    if (summary.parentId !== coordinatorSessionId) continue
    const title = summary.title?.trim().toLowerCase()
    if (title === normalizedName || title === `@${normalizedName}`) {
      return summary.id
    }
  }
  return null
}

/** Builds a safe control draft prefilled into the Coordinator composer for user review. */
export function buildCoordinatorActionDraft(
  action: SwarmCoordinatorAction,
  memberName: string,
  currentModel: string | null,
  locale: string,
): string {
  const isZh = locale.toLowerCase().startsWith('zh')
  if (action === 'switch-model') {
    if (isZh) {
      return currentModel
        ? `请将 Swarm 成员 @${memberName}（当前模型：${currentModel}）切换到更合适的可用模型，并在切换后继续未完成的工作。`
        : `请将 Swarm 成员 @${memberName} 切换到合适的可用模型，并在切换后继续未完成的工作。`
    }
    return currentModel
      ? `Please switch Swarm member @${memberName} (currently on ${currentModel}) to another available model and resume any unfinished work.`
      : `Please switch Swarm member @${memberName} to another available model and resume any unfinished work.`
  }
  if (isZh) {
    return `请先确认 Swarm 成员 @${memberName} 的改动已合入或不再需要，再调用原生 swarm(action="kill") 移除 @${memberName} 并清理其工作区。`
  }
  return `Please verify @${memberName}'s work is landed or no longer needed, then remove @${memberName} via swarm(action="kill") and clean up its workspace.`
}

const SWARM_BOARD_CMD_RE = /^\s*\/swarm\s+board\s*$/i
const SWARM_TOOL_TITLE_RE = /^(?:Run\s+)?(swarm|post_message|read_board|swarm_wait)\b/i

/** Returns true when a thread tool entry represents a Swarm protocol tool call. */
export function isSwarmToolEntry(entry: { kind: string; title?: string }): boolean {
  return (
    entry.kind === 'tool' &&
    typeof entry.title === 'string' &&
    SWARM_TOOL_TITLE_RE.test(entry.title)
  )
}

/** Returns true when the input is the locally intercepted `/swarm board` command. */
export function isSwarmBoardCommand(text: string): boolean {
  return SWARM_BOARD_CMD_RE.test(text)
}

/** Returns true when a slash command belongs to the pinned multi-agent group. */
export function isMultiAgentSlashCommand(command: Pick<SlashCommand, 'name'>): boolean {
  const name = command.name.trim().toLowerCase()
  return name === 'swarm' || name === 'swarm board'
}

/** Moves `/swarm board` and `/swarm` to the top of the slash command menu while preserving other order. */
export function prioritizeSlashCommands(commands: readonly SlashCommand[]): SlashCommand[] {
  const multiAgent: SlashCommand[] = []
  const others: SlashCommand[] = []
  for (const command of commands) {
    if (isMultiAgentSlashCommand(command)) multiAgent.push(command)
    else others.push(command)
  }
  if (multiAgent.length === 0) return [...commands]
  multiAgent.sort((a, b) => {
    const score = (name: string) => (name.toLowerCase() === 'swarm board' ? 0 : 1)
    return score(a.name) - score(b.name)
  })
  return [...multiAgent, ...others]
}

/** Worker sub-session footer bar mode. */
export type SwarmWorkerBarMode = 'direct' | 'killed' | 'readonly'

/** Resolves whether a subagent session shows the direct DM bar, killed banner, or readonly bar. */
export function resolveSwarmWorkerBarMode(input: {
  swarmMember: SwarmMemberInfo | null | undefined
  archived: boolean
  away: boolean
}): SwarmWorkerBarMode {
  const member = input.swarmMember
  if (!member) return 'readonly'
  if (member.killed) return 'killed'
  if (member.directPromptable && !input.archived && !input.away) return 'direct'
  return 'readonly'
}

const SWARM_COLOR_VAR: Record<SwarmMemberColorKey, string> = {
  blue: 'var(--swarm-member-blue)',
  purple: 'var(--swarm-member-purple)',
  green: 'var(--swarm-member-green)',
  cyan: 'var(--swarm-member-cyan)',
  pink: 'var(--swarm-member-pink)',
}

/** Resolves a Swarm member palette key to its CSS custom property reference. */
export function swarmMemberColorVar(colorKey: SwarmMemberColorKey): string {
  return SWARM_COLOR_VAR[colorKey]
}

/** First letter or digit of a member name (ignoring any leading `@`), uppercased. */
export function swarmMemberInitial(name: string): string {
  const cleaned = name.trim().replace(/^@+/, '')
  const char = Array.from(cleaned).find((c) => /[\p{L}\p{N}]/u.test(c)) ?? Array.from(cleaned)[0]
  return (char ?? '?').toUpperCase()
}

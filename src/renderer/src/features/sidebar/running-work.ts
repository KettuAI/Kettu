import type { RunningWork } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { terminalsAtStake, treeIds } from '@renderer/app/actions'
import { hostAt, sessionHost, terminalHost } from '@renderer/lib/host'
import { sessionTitle } from '@renderer/stores/sessions'

export type WorkKind =
  'turn' | 'waiting' | 'command' | 'task' | 'subagent' | 'scheduled' | 'background' | 'terminal'

/** One thing ending a session's agent or its terminals would stop, as a confirmation lists it. */
export interface WorkItem {
  key: string
  kind: WorkKind
  /** The command or subagent, or for a turn, requests, jobs and unnamed work, the session. */
  name: string
  count: number
  agentId: AgentId | null
  hostId: string | null
  /** The session it belongs to; a subagent's work is its session's. */
  sessionId: string | null
}

/** One host whose `sessions.runningWork` query did not return a confirmed list. */
export interface RunningWorkFailure {
  hostId: string | null
  sessionIds: string[]
  error: unknown
}

/**
 * Result of asking each session's host what ending those sessions would stop. Only hosts that
 * explicitly answer with a session list are verified; RPC failures, timeouts, unsupported hosts,
 * and malformed replies stay in `failures` so callers fail closed instead of treating them as idle.
 */
export interface RunningWorkResult {
  sessions: RunningWork[]
  failures: RunningWorkFailure[]
}

/**
 * What archiving or deleting sessions would stop, paired with any hosts or sessions whose running
 * work could not be verified. Callers must never treat `unverified: true` as confirmed empty.
 */
export interface WorkAtStake {
  items: WorkItem[]
  failedHosts: RunningWorkFailure[]
  unverifiedSessionIds: string[]
  unverified: boolean
}

export const EMPTY_WORK_AT_STAKE: WorkAtStake = {
  items: [],
  failedHosts: [],
  unverifiedSessionIds: [],
  unverified: false,
}

/**
 * What ending these sessions and their sub-sessions would stop, asked of each one's host. Any host
 * that fails, times out, or does not implement `sessions.runningWork` is reported in `failures`.
 */
export async function runningWorkOf(sessionIds: readonly string[]): Promise<RunningWorkResult> {
  const byHost = new Map<string | null, string[]>()
  for (const id of sessionIds) {
    const hostId = sessionHost(id)
    const ids = byHost.get(hostId)
    if (ids) {
      if (!ids.includes(id)) ids.push(id)
    } else {
      byHost.set(hostId, [id])
    }
  }
  const sessions: RunningWork[] = []
  const failures: RunningWorkFailure[] = []
  await Promise.all(
    [...byHost].map(async ([hostId, ids]) => {
      try {
        const result = await hostAt(hostId, 'sessions.runningWork', { sessionIds: ids })
        if (!Array.isArray(result?.sessions)) {
          failures.push({
            hostId,
            sessionIds: ids,
            error: new Error('Invalid sessions.runningWork response'),
          })
          return
        }
        sessions.push(...result.sessions)
      } catch (error) {
        failures.push({ hostId, sessionIds: ids, error })
      }
    }),
  )
  return { sessions, failures }
}

/** The rows of one session's running work; `background` leaves out its turn and requests. */
export function workItems(work: RunningWork, background = false): WorkItem[] {
  const hostId = sessionHost(work.sessionId)
  const session = sessionTitle(work)
  const item = (kind: WorkKind, name: string, index = 0, count = 0): WorkItem => ({
    key: `${work.sessionId}:${kind}:${index}`,
    kind,
    name,
    count,
    agentId: work.agentId,
    hostId,
    sessionId: work.sessionId,
  })
  return [
    ...(work.turn && !background ? [item('turn', session)] : []),
    ...(work.waiting > 0 && !background ? [item('waiting', session, 0, work.waiting)] : []),
    ...work.commands.map((name, i) => item('command', name, i)),
    ...work.tasks.map((name, i) => item('task', name, i)),
    ...work.subagents.map((name, i) => item('subagent', name, i)),
    ...(work.scheduled > 0 ? [item('scheduled', session, 0, work.scheduled)] : []),
    ...(work.unnamed ? [item('background', session)] : []),
  ]
}

/**
 * What archiving or deleting these sessions would stop: their agents' running work, then the
 * commands of their terminals, which end with them, plus any unverified hosts or sessions.
 */
export async function workAtStake(sessionIds: readonly string[]): Promise<WorkAtStake> {
  const [work, terminalStake] = await Promise.all([
    runningWorkOf(sessionIds),
    terminalsAtStake(sessionIds),
  ])
  const unverifiedIds = new Set<string>()
  for (const failure of work.failures) {
    for (const id of failure.sessionIds) {
      for (const member of treeIds(id)) unverifiedIds.add(member)
    }
  }
  for (const id of terminalStake.unverifiedSessionIds) {
    unverifiedIds.add(id)
  }
  const items: WorkItem[] = [
    ...work.sessions.flatMap((item) => workItems(item)),
    ...terminalStake.terminals.map((terminal): WorkItem => {
      const sid = terminal.sessionId ?? terminal.owner?.sessionId ?? null
      return {
        key: `terminal:${terminal.id}`,
        kind: 'terminal',
        name: terminal.name ?? terminal.title,
        count: 0,
        agentId: null,
        hostId: terminalHost(terminal.id) ?? (sid ? sessionHost(sid) : null),
        sessionId: sid,
      }
    }),
  ]
  const unverifiedSessionIds = [...unverifiedIds]
  return {
    items,
    failedHosts: work.failures,
    unverifiedSessionIds,
    unverified: work.failures.length > 0 || unverifiedSessionIds.length > 0,
  }
}

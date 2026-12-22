// The session calls of the plugin API. A plugin sees a session's summary with its permission and
// reads a conversation only with the high one. It starts sessions and messages the ones it
// started by the same paths an agent's start_session and send_message take, so a session it
// starts is held to Auto at most and one it did not start gets nothing from it.

import type { AgentStatus, SessionSummary } from '@shared/agent-host'
import { START_MODE_CHARS, harnessOf, isAgentId } from '@shared/agents'
import { pluginStarter } from '@shared/plugins'
import type { AgentId } from '@shared/thread'
import type { HistoryPage } from '../carried-context'
import { LIST_DEFAULT, LIST_LIMIT, TEXT_CHARS, TITLE_CHARS } from '../session-tools/limits'
import { startLimit, toolAgentStatus } from '../session-tools/status'
import type { StartCandidate, ToolDelivery, ToolSession } from '../session-tools/types'
import { isRanked, startableModes, STARTED_MAX } from '../started-mode'
import type { PluginSessionFilter } from '../sessions/plugin-sessions'
import { flag, optionalText, options, someOf, text, whole, type Args } from './args'
import type { PluginApiCall } from './call'
import type { PluginSessionInfos } from './session-info'
import { pluginTurn, turnsWithTools } from './tool-text'

const READ_DEFAULT = 5
const READ_LIMIT = 20
const OUTPUT_DEFAULT = 4_000
const OUTPUT_LIMIT = 64_000
export const ID_CHARS = 200
const KEY_CHARS = 500
const PATH_CHARS = 4_096

export const SESSION_ORIGINS = [
  'user',
  'subagent',
  'routine',
  'task',
  'bot_main',
  'bot_work',
] as const satisfies readonly SessionSummary['origin'][]

export interface PluginSessionsDeps {
  /** The sessions plugins may know of that pass the filter, the latest changed first. */
  list(filter: PluginSessionFilter): SessionSummary[]
  /** One of them; null for any other. */
  get(sessionId: string): SessionSummary | null
  /** `limit` of a session's turns ending before turn `before`, numbered from its first. */
  turns(
    sessionId: string,
    before: number | undefined,
    limit: number,
    tools: boolean,
  ): Promise<HistoryPage>
  infos: PluginSessionInfos
  /** The folders of the projects with this key. */
  projectFolders(projectKey: string): Promise<string[]>
  /** The sessions started under `startedBy`, for the limits. */
  startedBy(startedBy: string): ToolSession[]
  agents(): AgentStatus[]
  /** The agent new sessions start with; null when there is none. */
  defaultAgent(): AgentId | null
  /** The folder of a project the user has, canonical; throws for any other folder. */
  project(path: string): string
  start(
    pluginId: string,
    params: {
      prompt: string
      projectPath: string | null
      agentId: AgentId
      mode?: string
      title?: string
    },
  ): Promise<string>
  send(pluginId: string, sessionId: string, text: string): Promise<ToolDelivery>
  now(): number
}

/** Independent concurrency cap for plugin-started sessions, unaffected by user agent settings. */
export const PLUGIN_WORKING_LIMIT = 3
/** Rolling 24-hour cap on sessions a single plugin may start via `sessions.start`. */
export const PLUGIN_DAILY_START_LIMIT = 10
export const PLUGIN_DAILY_START_WINDOW_MS = 24 * 60 * 60_000

interface RecordedStart {
  id: string | null
  at: number
}

/**
 * Enforces both the concurrency cap (3 working at once) and the rolling 24-hour daily cap
 * (10 starts in 24h) for `sessions.start`, reserving an in-flight slot so parallel calls
 * cannot race past the cap. Does not affect `bots.inbound`.
 */
function reserveStartSlot(
  pluginId: string,
  deps: PluginSessionsDeps,
  recentStarts: Map<string, RecordedStart[]>,
): { commit(sessionId: string): void; release(): void } {
  const starter = pluginStarter(pluginId)
  const existing = deps.startedBy(starter)
  const recorded = recentStarts.get(pluginId) ?? []
  const inFlight: StartCandidate[] = []
  for (const entry of recorded) {
    if (entry.id === null) {
      inFlight.push({ status: 'starting', startedBy: starter, archived: false })
    }
  }
  const workingCandidates: readonly StartCandidate[] =
    inFlight.length > 0 ? [...existing, ...inFlight] : existing
  const limit = startLimit(starter, workingCandidates, { working: PLUGIN_WORKING_LIMIT })
  if (limit?.kind === 'working') {
    throw new Error(
      `This plugin has ${limit.limit} sessions working, the most at once. ` +
        'It can start another when one of them ends.',
    )
  }

  const now = deps.now()
  const cutoff = now - PLUGIN_DAILY_START_WINDOW_MS
  const entries = recorded.filter((entry) => entry.id === null || entry.at > cutoff)
  const recentIds = new Set(
    existing
      .filter((session) => session.startedBy === starter && session.createdAt > cutoff)
      .map((session) => session.id),
  )
  let extraCount = 0
  for (const entry of entries) {
    if (entry.id === null || !recentIds.has(entry.id)) extraCount++
  }
  const dailyTotal = recentIds.size + extraCount
  if (dailyTotal >= PLUGIN_DAILY_START_LIMIT) {
    if (entries.length > 0) recentStarts.set(pluginId, entries)
    else recentStarts.delete(pluginId)
    throw new Error(
      `This plugin has started ${PLUGIN_DAILY_START_LIMIT} sessions in the last 24 hours, the daily limit. ` +
        'Try again later.',
    )
  }

  const slot: RecordedStart = { id: null, at: now }
  entries.push(slot)
  recentStarts.set(pluginId, entries)
  let settled = false
  return {
    commit: (sessionId: string) => {
      if (settled) return
      settled = true
      slot.id = sessionId
      slot.at = deps.now()
    },
    release: () => {
      if (settled) return
      settled = true
      const list = recentStarts.get(pluginId)
      if (!list) return
      const index = list.indexOf(slot)
      if (index >= 0) list.splice(index, 1)
      if (list.length === 0) recentStarts.delete(pluginId)
    },
  }
}

/** The agent to start with: the one named, else the user's default; it must be able to start. */
function startAgent(o: Args, deps: PluginSessionsDeps): AgentId {
  const named = o.agent
  if (named !== undefined && !isAgentId(named)) throw new Error('agent must be an agent id')
  const agentId = named ?? deps.defaultAgent()
  if (agentId === null) throw new Error('There is no default agent; name one with agent')
  const status = deps.agents().find((item) => item.id === agentId)
  const state = status ? toolAgentStatus(status) : null
  if (!status || !state) throw new Error(`No agent ${agentId} can be started here`)
  if (state === 'not_installed') {
    throw new Error(`${status.name} is not installed on this computer`)
  }
  return agentId
}

/** A mode a session started for a plugin may have, which is never wider than Auto. */
function startMode(o: Args, agentId: AgentId): string | undefined {
  const mode = o.mode
  if (mode === undefined) return undefined
  if (typeof mode !== 'string' || mode === '' || mode.length > START_MODE_CHARS) {
    throw new Error('mode must be a mode id')
  }
  const harness = harnessOf(agentId)
  if (!isRanked(harness) || !startableModes(harness, STARTED_MAX).includes(mode)) {
    throw new Error(`${agentId} has no mode ${mode} that a plugin can start a session in`)
  }
  return mode
}

export function sessionCalls(deps: PluginSessionsDeps): Record<string, PluginApiCall> {
  const recentStarts = new Map<string, RecordedStart[]>()
  const known = (id: string): SessionSummary => {
    const summary = deps.get(id)
    if (!summary) throw new Error(`No session ${id}`)
    return summary
  }
  return {
    'sessions.list': {
      permission: 'sessions.summary',
      run: async ({ permissions }, [input]) => {
        const o = options(input, [
          'project',
          'projectKey',
          'origins',
          'includeSubagents',
          'parentId',
          'includeArchived',
          'limit',
        ])
        const project = optionalText(o, 'project', PATH_CHARS)
        const projectKey = optionalText(o, 'projectKey', KEY_CHARS)
        if (project !== undefined && projectKey !== undefined) {
          throw new Error('Give project or projectKey, not both')
        }
        const parentId = optionalText(o, 'parentId', ID_CHARS)
        // What a session started is of any kind, so a parent alone asks for all of them.
        const origins = new Set<(typeof SESSION_ORIGINS)[number]>(
          someOf(
            o,
            'origins',
            SESSION_ORIGINS,
            parentId === undefined ? ['user'] : SESSION_ORIGINS,
          ),
        )
        if (flag(o, 'includeSubagents')) origins.add('subagent')
        const archived = flag(o, 'includeArchived')
        const limit = whole(o, 'limit', 1, LIST_LIMIT, LIST_DEFAULT)
        const folders =
          project !== undefined
            ? [project]
            : projectKey !== undefined
              ? await deps.projectFolders(projectKey)
              : undefined
        const sessions = deps
          .list({
            origins,
            archived,
            ...(parentId === undefined ? {} : { parentId }),
            ...(folders === undefined ? {} : { folders }),
          })
          .slice(0, limit)
        return { sessions: await deps.infos.of(sessions, permissions) }
      },
    },
    'sessions.read': {
      permission: 'sessions.content',
      run: async (_, [input]) => {
        const o = options(input, ['id', 'before', 'limit', 'tools', 'toolOutput'])
        const id = text(o, 'id', ID_CHARS)
        const before = o.before === undefined ? undefined : whole(o, 'before', 1, 1e9, 1)
        const limit = whole(o, 'limit', 1, READ_LIMIT, READ_DEFAULT)
        const tools = flag(o, 'tools')
        const output = whole(o, 'toolOutput', 0, OUTPUT_LIMIT, OUTPUT_DEFAULT)
        if (o.toolOutput !== undefined && !tools) {
          throw new Error('toolOutput cuts the output of tool calls; ask for them with tools: true')
        }
        known(id)
        const { turns: page, total } = await deps.turns(id, before, limit, tools)
        const turns = tools ? turnsWithTools(page, output) : page.map(pluginTurn)
        const first = turns[0]?.number ?? null
        return { total, turns, moreBefore: first !== null && first > 1 ? first : null }
      },
    },
    'sessions.start': {
      permission: 'sessions.start',
      run: async ({ pluginId, permissions, record }, [input]) => {
        const o = options(input, ['prompt', 'project', 'agent', 'mode', 'title'])
        const prompt = text(o, 'prompt', TEXT_CHARS)
        const title = o.title === undefined ? undefined : text(o, 'title', TITLE_CHARS)
        if (o.project !== undefined && typeof o.project !== 'string') {
          throw new Error('project must be a folder path')
        }
        const slot = reserveStartSlot(pluginId, deps, recentStarts)
        try {
          const agentId = startAgent(o, deps)
          const mode = startMode(o, agentId)
          // Only a project the user has: a session reads and edits the folder it starts in.
          const projectPath = o.project === undefined ? null : deps.project(o.project as string)
          const id = await deps.start(pluginId, {
            prompt,
            projectPath,
            agentId,
            ...(mode === undefined ? {} : { mode }),
            ...(title === undefined ? {} : { title }),
          })
          slot.commit(id)
          const summary = known(id)
          record?.({ kind: 'session', target: summary.title ?? '' })
          return deps.infos.one(summary, permissions)
        } catch (error) {
          slot.release()
          throw error
        }
      },
    },
    'sessions.send': {
      permission: 'sessions.start',
      run: async ({ pluginId, record }, [input]) => {
        const o = options(input, ['id', 'text'])
        const id = text(o, 'id', ID_CHARS)
        const delivery = await deps.send(pluginId, id, text(o, 'text', TEXT_CHARS))
        record?.({ kind: 'session', target: deps.get(id)?.title ?? '' })
        return { id, delivered: delivery.delivered }
      },
    },
  }
}

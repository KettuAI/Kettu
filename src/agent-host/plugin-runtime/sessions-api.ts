// The session calls of the plugin API. A plugin sees a session's summary with its permission and
// reads a conversation only with the high one. It starts and messages sessions by the same paths an
// agent's start_session and send_message take. A session it starts goes no further than the user
// lets the plugin's sessions go, and one it did not start hears from it only when the plugin may
// control any session; `domains/session-control.ts` holds the rest of what that permission brings.

import type { AgentStatus, SessionSummary } from '@shared/agent-host'
import { START_MODE_CHARS, harnessOf, isAgentId } from '@shared/agents'
import type { PluginWidestMode } from '@shared/plugin-controls'
import { FULL_ACCESS_RANK, normalizeModeAlias } from '@shared/permission-modes'
import type { AgentId } from '@shared/thread'
import type { HistoryPage } from '../carried-context'
import {
  ID_CHARS,
  LIST_DEFAULT,
  LIST_LIMIT,
  TEXT_CHARS,
  TITLE_CHARS,
} from '../session-tools/limits'
import { toolAgentStatus } from '../session-tools/status'
import type { ToolDelivery, ToolSession } from '../session-tools/types'
import { isRanked, startableModes } from '../started-mode'
import type { PluginSessionFilter } from '../sessions/plugin-sessions'
import { flag, optionalText, options, someOf, text, whole, type Args } from './args'
import type { PluginApiCall } from './call'
import type { PluginProjectRefs } from './project-refs'
import type { PluginSessionInfos } from './session-info'
import { SessionStarts, type PluginStartLimits } from './session-starts'
import { pluginTurn, turnsWithTools } from './tool-text'

const READ_DEFAULT = 5
const READ_LIMIT = 20
const OUTPUT_DEFAULT = 4_000
const OUTPUT_LIMIT = 64_000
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
  refs: Pick<PluginProjectRefs, 'name'>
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
  /** `any` when the plugin may message a session it did not start. */
  send(
    pluginId: string,
    sessionId: string,
    text: string,
    how: { any: boolean; now: boolean },
  ): Promise<ToolDelivery>
  /** A new session from one the user can see, as the plugin's own; resolves to its id. */
  fork(pluginId: string, sessionId: string, entryId: string | undefined): Promise<string>
  /** What the user set on the plugin's page. */
  limits(pluginId: string): PluginStartLimits
  widestMode(pluginId: string): PluginWidestMode
  now(): number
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

/**
 * The mode asked for, by its own id or as `ask`, `accept-edits`, `auto` or `full-access`. One wider
 * than the user lets the plugin's sessions go is narrowed as the session starts.
 */
export function modeFor(value: unknown, agentId: AgentId): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value === '' || value.length > START_MODE_CHARS) {
    throw new Error('mode must be a mode id')
  }
  const harness = harnessOf(agentId)
  if (!isRanked(harness)) {
    throw new Error(`${agentId} has no mode ${value} that a plugin can set; leave mode out`)
  }
  const mode = normalizeModeAlias(harness, value)
  const modes = startableModes(harness, FULL_ACCESS_RANK)
  if (!modes.includes(mode)) {
    throw new Error(`${agentId} has no mode ${value}. It has ${modes.join(', ')}`)
  }
  return mode
}

/**
 * What a call that starts, messages or changes a session leaves in the plugin's activity: its
 * project, or its folder without one. Its title says what the user works on.
 */
export function sessionTarget(
  summary: Pick<SessionSummary, 'projectOwner' | 'projectPath'>,
  refs: Pick<PluginProjectRefs, 'name'>,
): string {
  return refs.name(summary.projectOwner ?? summary.projectPath)
}

export function sessionCalls(deps: PluginSessionsDeps): Record<string, PluginApiCall> {
  const starts = new SessionStarts(deps)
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
        const title = optionalText(o, 'title', TITLE_CHARS)
        if (o.project !== undefined && typeof o.project !== 'string') {
          throw new Error('project must be a folder path')
        }
        const slot = starts.reserve(pluginId)
        try {
          const agentId = startAgent(o, deps)
          const mode = modeFor(o.mode, agentId)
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
          record?.({ kind: 'session', target: sessionTarget(summary, deps.refs) })
          return deps.infos.one(summary, permissions)
        } catch (error) {
          slot.release()
          throw error
        }
      },
    },
    'sessions.limits': {
      permission: ['sessions.start', 'sessions.control'],
      run: ({ pluginId }) => {
        const { atOnce, perDay } = deps.limits(pluginId)
        const { working, today } = starts.counts(pluginId)
        return {
          atOnce,
          perDay,
          working,
          startedToday: today,
          widestMode: deps.widestMode(pluginId),
        }
      },
    },
    'sessions.send': {
      permission: ['sessions.start', 'sessions.control'],
      run: async ({ pluginId, permissions, record }, [input]) => {
        const o = options(input, ['id', 'text', 'now'])
        const id = text(o, 'id', ID_CHARS)
        const message = text(o, 'text', TEXT_CHARS)
        const now = flag(o, 'now')
        const any = permissions.includes('sessions.control')
        const { delivered } = await deps.send(pluginId, id, message, { any, now })
        record?.({ kind: 'session', target: sessionTarget(known(id), deps.refs) })
        return { id, delivered }
      },
    },
    // A fork is a session more, so it counts as one the plugin started.
    'sessions.fork': {
      permission: 'sessions.control',
      run: async ({ pluginId, permissions, record }, [input]) => {
        const o = options(input, ['id', 'entry'])
        const id = text(o, 'id', ID_CHARS)
        const entry = optionalText(o, 'entry', ID_CHARS)
        const slot = starts.reserve(pluginId)
        try {
          const made = await deps.fork(pluginId, id, entry)
          slot.commit(made)
          const summary = known(made)
          record?.({ kind: 'session', target: sessionTarget(summary, deps.refs) })
          return await deps.infos.one(summary, permissions)
        } catch (error) {
          slot.release()
          throw error
        }
      },
    },
  }
}

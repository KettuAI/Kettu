// The session calls of the plugin API. A plugin sees a session's summary with its permission and
// reads a conversation only with the high one. It starts and messages sessions by the same paths an
// agent's start_session and send_message take. A session it starts goes no further than the user
// lets the plugin's sessions go, and one it did not start hears from it only when the plugin may
// control any session; `domains/session-control.ts` holds the rest of what that permission brings.

import type { AgentStatus, SessionSummary } from '@shared/agent-host'
import { harnessOf, isAgentId } from '@shared/agents'
import { WIDEST_MODE_PERMISSIONS, type PluginWidestMode } from '@shared/plugin-controls'
import { FULL_ACCESS_RANK, normalizeModeAlias } from '@shared/permission-modes'
import type { AgentId } from '@shared/thread'
import type { HistoryPage } from '../carried-context'
import { toolAgentStatus } from '../session-tools/status'
import type { ToolDelivery } from '../session-tools/types'
import { isRanked, startableModes } from '../started-mode'
import type { PluginSessionFilter } from '../sessions/plugin-sessions'
import { sessions as checks, type SESSION_ORIGINS } from './args'
import type { PluginApiCall } from './call'
import type { PluginProjectRefs } from './project-refs'
import type { PluginSessionInfos } from './session-info'
import type { PluginStartLimits, SessionStarts } from './session-starts'
import { pluginTurn, turnsWithTools } from './tool-text'

/** Every origin is one a plugin may ask for. */
export type PluginSessionOrigin = (typeof SESSION_ORIGINS)[number] & SessionSummary['origin']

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
  /** The sessions plugins started, against the limits the user set. */
  starts: Pick<SessionStarts, 'counts' | 'reserve'>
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
}

/** The agent to start with: the one named, else the user's default; it must be able to start. */
function startAgent(named: string | undefined, deps: PluginSessionsDeps): AgentId {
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
export function modeFor(value: string | undefined, agentId: AgentId): string | undefined {
  if (value === undefined) return undefined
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
  const known = (id: string): SessionSummary => {
    const summary = deps.get(id)
    if (!summary) throw new Error(`No session ${id}`)
    return summary
  }
  return {
    'sessions.list': {
      permission: 'sessions.summary',
      run: async ({ permissions }, [input]) => {
        const { project, projectKey, parentId, origins, archived, limit } =
          checks['sessions.list'](input)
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
        const { id, before, limit, tools, output } = checks['sessions.read'](input)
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
        const { prompt, title, project, agent, mode: asked } = checks['sessions.start'](input)
        const slot = deps.starts.reserve(pluginId)
        try {
          const agentId = startAgent(agent, deps)
          const mode = modeFor(asked, agentId)
          // Only a project the user has: a session reads and edits the folder it starts in.
          const projectPath = project === undefined ? null : deps.project(project)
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
      permission: [...WIDEST_MODE_PERMISSIONS],
      run: ({ pluginId }) => {
        const { atOnce, perDay } = deps.limits(pluginId)
        const { working, today } = deps.starts.counts(pluginId)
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
        const { id, message, now } = checks['sessions.send'](input)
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
        const { id, entry } = checks['sessions.fork'](input)
        const slot = deps.starts.reserve(pluginId)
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

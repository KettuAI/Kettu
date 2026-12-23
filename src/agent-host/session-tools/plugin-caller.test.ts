import { describe, expect, it, vi } from 'vitest'
import type { PluginWidestMode } from '@shared/plugin-controls'
import type { AgentId } from '@shared/thread'
import type { SessionDispatcher } from '../session-dispatcher'
import { SessionTools } from '../session-tools'
import { PluginSteering, type PluginSteeringHost } from '../sessions/plugin-steering'
import type { ModeRank } from '../started-mode'
import type { SessionToolsDeps } from './types'

const PLUGIN = 'p0123456789ab'
const caller = {
  sessionId: `plugin-caller:1:${PLUGIN}`,
  project: '',
  external: { starterId: `plugin:${PLUGIN}`, label: 'Digest', transport: 'plugin' as const },
}

const remoteHost = {
  hostId: 'peer',
  name: 'Studio',
  platform: 'darwin' as const,
  online: true,
  self: false,
  projects: [{ path: '/srv/app', name: 'app' }],
  agents: [],
  load: null,
}

const claude = {
  id: 'claude-code' as AgentId,
  name: 'Claude Code',
  harnessId: 'claude-code' as const,
  harnessName: 'Claude Code',
  status: 'ready' as const,
  offersFullAccess: true,
  models: null,
  efforts: null,
}

function elsewhere(ceiling: ModeRank, startMode?: string, origin = 'user') {
  const summary = {
    id: 'there',
    agentId: 'claude-code',
    projectPath: '/srv/app',
    title: 'There',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin,
    archivedAt: null,
  }
  const start = vi.fn(async () => ({ summary, delegationId: 'd1' }))
  const rename = vi.fn(async () => summary)
  const switched = vi.fn(async () => ({
    summary,
    previousAgentId: 'claude-code',
    switched: true,
    mode: null,
    choices: { model: null, effort: null },
  }))
  const dispatcher = {
    listTargets: async () => [remoteHost],
    resolveHost: async () => remoteHost,
    resolveTarget: async () => remoteHost,
    resolveProject: () => ({ path: '/srv/app', name: 'app' }),
    listRemoteAgents: async () => ({
      agents: [{ ...claude, ...(startMode ? { startMode } : {}) }],
      roles: [],
    }),
    listRemoteSessions: async () => [],
    isRemoteStartedBy: () => false,
    inspectRemoteSession: async () => ({
      summary,
      mode: { id: 'default', name: 'Ask' },
      choices: { model: null, effort: null },
    }),
    startRemoteFromTool: start,
    renameRemoteSessionFromTool: rename,
    switchRemoteSessionAgentFromTool: switched,
  } as unknown as SessionDispatcher
  const tools = new SessionTools({
    info: () => null,
    list: () => [],
    started: () => [],
    limits: () => ({ working: 0, unarchived: 0 }),
    agents: () => [],
    starterRank: () => null,
    dispatcher,
    plugins: () => ({
      reach: () => true,
      ceiling: async () => 4,
      ceilingOn: async () => 4,
      ceilingElsewhere: async (pluginId: string, agentId: AgentId) =>
        pluginId === PLUGIN && agentId === 'claude-code' ? ceiling : 1,
    }),
  } as unknown as SessionToolsDeps)
  const call = (name: string, input: Record<string, unknown>) =>
    tools.call(caller, name, { host: 'peer', ...input })
  return { call, start, switched, rename }
}

describe('a plugin that starts and switches sessions on another computer', () => {
  it('starts one as the user’s own would there, no wider than they let the plugin go', async () => {
    for (const [ceiling, usual, asked, mode, permissionMode] of [
      [2, undefined, 'auto', 'acceptEdits', 'accept-edits'],
      [2, 'bypassPermissions', undefined, 'acceptEdits', 'accept-edits'],
      [4, undefined, undefined, 'default', 'ask'],
      [4, 'auto', 'bypassPermissions', 'bypassPermissions', 'full-access'],
    ] as const) {
      const { call, start } = elsewhere(ceiling, usual)
      const input = { project: 'app', prompt: 'Go', agent: 'claude-code', mode: asked }
      const answer = await call('start_session', input)
      expect(answer.isError, JSON.stringify(answer.content)).toBeUndefined()
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ permissionMode, options: { mode } }),
      )
    }
  })

  it('switches one to no wider mode, and says who can change that', async () => {
    const { call, switched } = elsewhere(2)
    const refused = await call('switch_session_agent', { id: 'there', mode: 'auto' })
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.content)).toContain("on the plugin's page")
    expect(switched).not.toHaveBeenCalled()
    const set = await call('switch_session_agent', { id: 'there', mode: 'acceptEdits' })
    expect(set.isError, JSON.stringify(set.content)).toBeUndefined()
    expect(switched).toHaveBeenCalledWith(expect.objectContaining({ maxRank: 2 }))
  })

  it('reaches only the user’s own sessions there', async () => {
    for (const origin of ['bot_work', 'bot_main', 'routine', 'task']) {
      const { call, rename, switched } = elsewhere(4, undefined, origin)
      for (const answer of [
        await call('rename_session', { id: 'there', title: 'Mine' }),
        await call('switch_session_agent', { id: 'there', mode: 'default' }),
      ]) {
        expect(answer.isError, origin).toBe(true)
      }
      expect(rename).not.toHaveBeenCalled()
      expect(switched).not.toHaveBeenCalled()
    }
  })
})

describe('how far a plugin’s sessions go on another computer', () => {
  it('is past Auto only where the user chose a mode for the plugin', async () => {
    const steering = (widestMode: PluginWidestMode) =>
      new PluginSteering({
        deps: {
          settings: () => ({ startModes: { 'claude-code': 'bypassPermissions' } }),
          agents: {},
          plugins: { controls: () => ({ widestMode }) },
        },
        hold: () => null,
      } as unknown as PluginSteeringHost)
    const here = (mode: PluginWidestMode) => steering(mode).ceiling(PLUGIN, 'claude-code', null)
    const there = (mode: PluginWidestMode) => steering(mode).ceilingElsewhere(PLUGIN, 'claude-code')
    expect([await here('default'), await there('default')]).toEqual([4, 3])
    expect([await here('full-access'), await there('full-access')]).toEqual([4, 4])
    expect([await here('ask'), await there('ask')]).toEqual([1, 1])
  })
})

// How far a Bot's own work may go when `switch_session_agent` moves it, on another computer too
// (#13887).

import { describe, expect, it, vi } from 'vitest'
import type { BotGrantLevel } from '@shared/bots'
import type { AgentId } from '@shared/thread'
import { HostError } from '../errors'
import type { SessionDispatcher } from '../session-dispatcher'
import { SessionTools } from '../session-tools'
import type { ModeRank } from '../started-mode'
import { resolveBotSwitchElevation, sessionModeRank } from './bot-elevation'
import type { SessionToolsDeps } from './types'

it('ranks what a session runs with, not only what it was started at', () => {
  const modes = ['default', 'edit', 'yolo'].map((id) => ({ id, name: id }))
  const rank = (agentId: AgentId, id: string, held: ModeRank | null = 4) =>
    sessionModeRank(agentId, { id, name: id }, held, modes)
  expect(rank('zcode', 'yolo')).toBe(4)
  expect(rank('zcode', 'edit')).toBe(3)
  expect(rank('zcode', 'edit', 2)).toBe(2)
  expect(rank('zcode', 'default')).toBe(1)
  expect(rank('opencode', 'build', null)).toBe(4)
  // An agent with no full access of its own to pick: what it was started at says.
  expect(sessionModeRank('zcode', { id: 'edit', name: 'Edit' }, 4)).toBe(4)
  expect(rank('claude-code', 'auto', 3)).toBe(3)
})

describe('resolveBotSwitchElevation', () => {
  const ceilingOf = async (params: {
    elevates: boolean
    modeGiven: boolean
    currentRank: ModeRank | null
    baseCeiling?: ModeRank
    given?: BotGrantLevel
  }) => {
    const { elevates, modeGiven, currentRank, baseCeiling = 4, given = 'commands' } = params
    const { ceiling } = await resolveBotSwitchElevation({
      deps: { botCanElevateWork: async () => elevates },
      callerSessionId: 'chat',
      isOwnerDirect: true,
      botId: 'bot-1',
      targetHostId: null,
      session: { id: 'work', origin: 'bot_work', botId: 'bot-1' },
      effectiveBotGrant: given,
      baseCeiling,
      scope: 'same-scope',
      modeGiven,
      currentRank,
    })
    return ceiling
  }

  it('lets work go further than it has only when the call names a mode', async () => {
    expect(await ceilingOf({ elevates: true, modeGiven: true, currentRank: 1 })).toBe(4)
    expect(await ceilingOf({ elevates: true, modeGiven: false, currentRank: 1 })).toBe(1)
    const full = { elevates: true, modeGiven: false, currentRank: 4 } as const
    expect(await ceilingOf({ ...full, given: 'full', baseCeiling: 3 })).toBe(4)
    // The mode it was put in by hand does not raise the order.
    expect(await ceilingOf(full)).toBe(3)
    // What the work has is not known, so the grant for it stays the limit.
    expect(await ceilingOf({ elevates: true, modeGiven: false, currentRank: null })).toBe(3)
    expect(await ceilingOf({ elevates: false, modeGiven: true, currentRank: 1 })).toBe(3)
    expect(await ceilingOf({ elevates: false, modeGiven: false, currentRank: 1 })).toBe(1)
    expect(
      await ceilingOf({ elevates: false, modeGiven: true, currentRank: 4, baseCeiling: 2 }),
    ).toBe(2)
  })
})

describe('an unranked agent on another computer', () => {
  const REMOTE = {
    hostId: 'far',
    name: 'Far',
    platform: 'linux',
    online: true,
    self: false,
    projects: [{ path: '/srv/app', name: 'app' }],
  }
  const catalog = {
    agents: [
      { id: 'claude-code', name: 'Claude Code', status: 'ready', offersFullAccess: true },
      {
        id: 'opencode',
        name: 'OpenCode',
        status: 'ready',
        offersFullAccess: true,
        modes: ['build', 'plan'].map((id) => ({ id, name: id, description: '' })),
      },
    ].map((agent) => ({ models: null, efforts: null, serviceTiers: null, ...agent })),
    roles: [],
  }

  /** A caller at `rank` whose session `there` runs `agentId` in `mode`, a Bot's work with `bot`. */
  function far(
    rank: ModeRank,
    agentId: AgentId,
    mode: string,
    bot?: Partial<SessionToolsDeps>,
    /** The mode the other computer opens OpenCode in when the call says none. */
    remembered = 'build',
  ) {
    const summary = {
      id: 'there',
      agentId,
      projectPath: '/srv/app',
      title: 'There',
      status: 'ready',
      attention: 'none',
      permissionCount: 0,
      createdAt: 1,
      updatedAt: 1,
      parentId: null,
      origin: bot ? 'bot_work' : 'user',
      ...(bot ? { bot: { botId: 'bot-1', role: 'work' } } : {}),
      archivedAt: null,
    }
    const switched = vi.fn(
      async (params: { agentId: AgentId; mode?: string; maxRank?: ModeRank }) => {
        const kept = (params.maxRank ?? 4) >= 4 ? remembered : 'plan'
        const id = params.mode ?? (params.agentId === 'opencode' ? kept : 'default')
        return {
          summary: { ...summary, agentId: params.agentId },
          previousAgentId: agentId,
          switched: true,
          mode: { id, name: id },
          choices: { model: null, effort: null },
        }
      },
    )
    const start = vi.fn(async () => ({ summary, delegationId: 'd1' }))
    const sent = vi.fn<(params: object) => Promise<object>>(async () => ({ delivered: 'sent' }))
    const tools = new SessionTools({
      info: () => ({ id: 'caller', agentId: 'claude-code', startedBy: null, parentId: null }),
      list: () => [],
      started: () => [],
      limits: () => ({ maxWorking: 8, maxUnarchived: 24 }),
      agents: () => [],
      starterRank: () => rank,
      inheritanceScope: () => 'same-scope',
      dispatcher: {
        listTargets: async () => [REMOTE],
        resolveHost: async () => REMOTE,
        resolveTarget: async () => REMOTE,
        resolveProject: () => ({ path: '/srv/app', name: 'app' }),
        listRemoteAgents: async () => catalog,
        listRemoteSessions: async () => [{ ...summary, acpSessionId: 'acp-there' }],
        isRemoteStartedBy: () => true,
        inspectRemoteSession: async (_hostId: string, id: string) => {
          if (id !== summary.id) throw new HostError('not_found', 'No such session')
          const choices = { model: null, effort: null }
          return { summary, mode: { id: mode, name: mode }, choices }
        },
        startRemoteFromTool: start,
        switchRemoteSessionAgentFromTool: switched,
        sendRemoteFromTool: sent,
      } as unknown as SessionDispatcher,
      ...bot,
    } as unknown as SessionToolsDeps)
    const call = (name: string, input: Record<string, unknown>) =>
      tools.call({ sessionId: 'caller', project: '/repo' }, name, { host: 'far', ...input })
    return { call, switched, start, sent }
  }

  it('takes full-access for its widest mode, within the ceiling', async () => {
    const full = far(4, 'claude-code', 'bypassPermissions')
    const input = { id: 'there', agent: 'opencode', mode: 'full-access' }
    const out = await full.call('switch_session_agent', input)
    expect(out.isError, JSON.stringify(out.content)).toBeUndefined()
    expect(full.switched).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'build', maxRank: 4 }),
    )
    const job = { project: 'app', prompt: 'Go', agent: 'opencode', mode: 'full-access' }
    const started = await full.call('start_session', job)
    expect(started.isError, JSON.stringify(started.content)).toBeUndefined()
    expect(full.start).toHaveBeenCalledWith(
      expect.objectContaining({ options: { mode: 'build' }, permissionMode: 'full-access' }),
    )

    const held = far(3, 'claude-code', 'auto')
    expect((await held.call('switch_session_agent', input)).isError).toBe(true)
    expect((await held.call('start_session', job)).isError).toBe(true)
    expect(held.switched).not.toHaveBeenCalled()
    expect(held.start).not.toHaveBeenCalled()
  })

  it('says when the ceiling made the session read-only, and only then', async () => {
    const to = (agent: AgentId) => ({ id: 'there', agent })
    const lowered = await far(3, 'claude-code', 'auto').call('switch_session_agent', to('opencode'))
    expect(lowered.structuredContent).toMatchObject({ mode: { id: 'plan' }, mode_lowered: true })
    expect(JSON.stringify(lowered.content)).toContain('narrowed')

    const kept = await far(4, 'claude-code', 'auto').call('switch_session_agent', to('opencode'))
    expect(kept.structuredContent).not.toHaveProperty('mode_lowered')
    const asking = await far(3, 'claude-code', 'default').call(
      'switch_session_agent',
      to('opencode'),
    )
    expect(asking.structuredContent).not.toHaveProperty('mode_lowered')
  })

  it('keeps full access over the mode the other computer remembers', async () => {
    const input = { id: 'there', agent: 'opencode' }
    const full = far(4, 'claude-code', 'bypassPermissions', undefined, 'plan')
    const kept = await full.call('switch_session_agent', input)
    expect(kept.structuredContent).toMatchObject({ mode: { id: 'build' } })
    expect(kept.structuredContent).not.toHaveProperty('mode_lowered')

    // Less than full access has no equal there, so its own mode stays, and the result says so.
    const auto = far(4, 'claude-code', 'auto', undefined, 'plan')
    const lowered = await auto.call('switch_session_agent', input)
    expect(auto.switched).toHaveBeenCalledWith(expect.not.objectContaining({ mode: 'build' }))
    expect(lowered.structuredContent).toMatchObject({ mode: { id: 'plan' }, mode_lowered: true })
  })

  it('does not widen a plan session by switching it to a ranked agent', async () => {
    const h = far(4, 'opencode', 'plan')
    await h.call('switch_session_agent', { id: 'there', agent: 'claude-code' })
    expect(h.switched).toHaveBeenCalledWith(expect.objectContaining({ mode: 'default' }))
  })

  it('says so when open work was switched there but may no longer be raised', async () => {
    const h = far(4, 'claude-code', 'plan', {
      botIdOfSession: () => 'bot-1',
      isOwnerDirectBot: () => true,
      botUserSessionLevel: () => 'full',
      botWorkSwitchLevel: async () => 'read',
      botCanElevateWork: async () => true,
      elevateBotWorkPermission: async () => false,
      holdBotWork: async () => false,
    })
    const input = { id: 'there', agent: 'opencode', mode: 'full-access' }
    const out = await h.call('switch_session_agent', input)
    expect(out.isError).toBe(true)
    expect(JSON.stringify(out.content)).toContain('The session was switched')
  })

  it('keeps full access of open work there, and says when it cannot', async () => {
    const work = (open: boolean) =>
      far(3, 'opencode', 'build', {
        botIdOfSession: () => 'bot-1',
        isOwnerDirectBot: () => true,
        botUserSessionLevel: () => 'full',
        botWorkSwitchLevel: async () => 'full',
        botCanElevateWork: async () => open,
      })
    const input = { id: 'there', agent: 'claude-code' }
    const kept = await work(true).call('switch_session_agent', input)
    expect(kept.structuredContent).toMatchObject({ mode: { id: 'bypassPermissions' } })
    expect(kept.structuredContent).not.toHaveProperty('mode_lowered')
    const lowered = await work(false).call('switch_session_agent', input)
    expect(lowered.structuredContent).toMatchObject({ mode: { id: 'auto' }, mode_lowered: true })
  })

  it('sends the message only once the work was raised, and not when it was not', async () => {
    const steps: string[] = []
    const rollback = vi.fn(async () => {})
    let raises = false
    const h = far(4, 'claude-code', 'plan', {
      botIdOfSession: () => 'bot-1',
      isOwnerDirectBot: () => true,
      botUserSessionLevel: () => 'full',
      botWorkSwitchLevel: async () => 'read',
      botCanElevateWork: async () => true,
      elevateBotWorkPermission: async () => {
        steps.push('raise')
        return raises
      },
      holdBotWork: async () => false,
      rearmBotWork: async () => ({ rollback }),
    })
    h.sent.mockImplementation(async () => {
      steps.push('send')
      return { delivered: 'sent' }
    })
    const input = { id: 'there', agent: 'opencode', mode: 'full-access', text: 'Fix it' }
    expect((await h.call('switch_session_agent', input)).isError).toBe(true)
    expect(h.switched).toHaveBeenCalledWith(expect.not.objectContaining({ text: 'Fix it' }))
    expect(steps).toEqual(['raise'])
    expect(rollback).toHaveBeenCalledOnce()

    raises = true
    steps.length = 0
    const out = await h.call('switch_session_agent', input)
    expect(out.structuredContent).toMatchObject({ mode: { id: 'build' }, delivered: 'sent' })
    expect(steps).toEqual(['raise', 'send'])
    expect(h.sent).toHaveBeenCalledWith(
      expect.objectContaining({ targetSessionId: 'there', text: 'Fix it', ownBotWork: true }),
    )
    expect(rollback).toHaveBeenCalledOnce()
    // Without a raise the message goes along with the switch, as before.
    await h.call('switch_session_agent', { id: 'there', agent: 'claude-code', text: 'Look' })
    expect(h.switched).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Look' }))
    expect(h.sent).toHaveBeenCalledOnce()
  })

  it("holds a Bot's work to the level it was given under a wider grant", async () => {
    const work = (level: BotGrantLevel, agentId: AgentId, mode: string) =>
      far(4, agentId, mode, {
        botIdOfSession: () => 'bot-1',
        isOwnerDirectBot: () => true,
        botUserSessionLevel: () => 'full',
        botWorkSwitchLevel: async (_caller, hostId) => (hostId === 'far' ? level : null),
        botCanElevateWork: async () => false,
      })
    const reported = work('read', 'claude-code', 'plan')
    for (const agent of ['claude-code', 'opencode']) {
      const input = { id: 'there', agent, mode: 'full-access' }
      expect((await reported.call('switch_session_agent', input)).isError).toBe(true)
    }
    expect(reported.switched).not.toHaveBeenCalled()

    const building = work('commands', 'opencode', 'build')
    const out = await building.call('switch_session_agent', { id: 'there', agent: 'claude-code' })
    expect(out.isError, JSON.stringify(out.content)).toBeUndefined()
    expect(building.switched).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'auto', maxRank: 3 }),
    )
  })
})

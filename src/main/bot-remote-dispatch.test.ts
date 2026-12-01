// Unit tests for cross-host Bot work dispatch: scope/bot propagation and fail-closed checks
// against older remote hosts that do not advertise SESSION_SCOPE_FEATURE.

import { describe, expect, it, vi } from 'vitest'
import { countHostWorkingSessions } from '@shared/bots'
import type { HostStatus } from '@shared/remote/hosts'
import { LOAD_FEATURE, SESSION_SCOPE_FEATURE } from '@shared/remote/protocol'
import {
  dispatchRemoteBotSession,
  listRemoteBotTargets,
  type BotDispatchRemoteCall,
} from './bot-remote-dispatch'

function makeHost(features?: string[]): HostStatus {
  return {
    id: '0123456789abcdef0123456789abcdef',
    publicKey: 'AAAA',
    name: 'Linux Build Box',
    platform: 'linux',
    version: '0.1.30',
    addresses: [],
    deviceName: 'MacBook Pro',
    addedAt: 1,
    lastOnlineAt: 2,
    removed: false,
    connection: {
      state: 'online',
      relay: 'https://relay.kettu.sh',
      ...(features ? { features } : {}),
    },
  }
}

function makeCall(overrides: Partial<BotDispatchRemoteCall> = {}): BotDispatchRemoteCall {
  return {
    kind: 'dispatch_session',
    hostId: '0123456789abcdef0123456789abcdef',
    projectPath: '/srv/api',
    agentId: 'codex',
    model: 'o3',
    prompt: 'Run integration tests',
    title: 'Integration tests',
    scope: { level: 'read', web: false },
    worktree: true,
    bot: {
      botId: 'bot-aabbcc112233',
      role: 'work',
      requestId: 'req-001122334455',
      homeHostId: null,
      botName: 'Reviewer',
      botHandle: 'reviewer',
      sourceKind: 'main',
    },
    ...overrides,
  }
}

describe('dispatchRemoteBotSession', () => {
  it('forwards scope, bot metadata, title, model, and worktree when the remote host supports SESSION_SCOPE_FEATURE', async () => {
    const callHost = vi.fn(async () => ({ id: 'remote-session-1', branch: 'feat/tests' }))
    const call = makeCall()
    const res = await dispatchRemoteBotSession({
      call,
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })

    expect(res).toEqual({
      ok: true,
      data: { sessionId: 'remote-session-1', branch: 'feat/tests' },
    })
    expect(callHost).toHaveBeenCalledTimes(1)
    expect(callHost).toHaveBeenCalledWith(call.hostId, 'sessions.create', {
      agentId: 'codex',
      projectPath: '/srv/api',
      prompt: [{ type: 'text', text: 'Run integration tests' }],
      title: 'Integration tests',
      scope: { level: 'read', web: false },
      bot: call.bot,
      options: { model: 'o3' },
      worktree: { base: 'HEAD' },
    })
  })

  it('fails closed without calling sessions.create when an older remote host lacks SESSION_SCOPE_FEATURE', async () => {
    const callHost = vi.fn(async () => ({ id: 'should-not-happen', branch: null }))

    for (const scope of [
      { level: 'read' as const, web: false },
      { level: 'edit' as const, web: true },
      { level: 'commands' as const, web: true },
    ]) {
      const res = await dispatchRemoteBotSession({
        call: makeCall({ scope }),
        host: makeHost([LOAD_FEATURE]),
        callHost,
      })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.code).toBe('failed')
        expect(res.message).toMatch(/upgrade kettu/i)
        expect(res.message).toContain('Linux Build Box')
      }
    }

    // Also refuses when features are completely absent on an older host record.
    const noFeatures = await dispatchRemoteBotSession({
      call: makeCall(),
      host: makeHost(undefined),
      callHost,
    })
    expect(noFeatures.ok).toBe(false)
    expect(callHost).not.toHaveBeenCalled()
  })

  it('never falls back to stripping scope when the remote host rejects scope with invalid_params', async () => {
    const callHost = vi.fn(async () => {
      throw { code: 'invalid_params', message: 'scope is not supported' }
    })
    const res = await dispatchRemoteBotSession({
      call: makeCall(),
      host: makeHost([SESSION_SCOPE_FEATURE]),
      callHost,
    })

    expect(callHost).toHaveBeenCalledTimes(1)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('failed')
      expect(res.message).toMatch(/upgrade kettu/i)
    }
  })

  it('forwards owner permissionMode, explicit mode, and serviceTier only for main-origin dispatches and strips them for external channels', async () => {
    const callHost = vi.fn<
      (
        hostId: string,
        method: string,
        payload: unknown,
      ) => Promise<{ id: string; branch: string | null }>
    >(async () => ({ id: 'remote-session-2', branch: null }))
    const ownerRes = await dispatchRemoteBotSession({
      call: makeCall({
        permissionMode: 'full-access',
        mode: 'agent-full-access',
        serviceTier: 'fast',
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(ownerRes.ok).toBe(true)
    expect(callHost).toHaveBeenCalledWith(
      expect.any(String),
      'sessions.create',
      expect.objectContaining({
        permissionMode: 'full-access',
        options: { model: 'o3', mode: 'agent-full-access', service_tier: 'fast' },
      }),
    )

    callHost.mockClear()
    const channelRes = await dispatchRemoteBotSession({
      call: makeCall({
        permissionMode: 'full-access',
        mode: 'agent-full-access',
        serviceTier: 'fast',
        bot: {
          ...makeCall().bot,
          sourceKind: 'channel',
        },
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(channelRes.ok).toBe(true)
    const sentPayload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(sentPayload?.permissionMode).toBeUndefined()
    expect(sentPayload?.options).toEqual({ model: 'o3', service_tier: 'fast' })
  })
})

describe('listRemoteBotTargets workingSessions consistency (#3272)', () => {
  it('counts starting, running, and awaiting_permission listed sessions identically to local countHostWorkingSessions', async () => {
    const onlineHost = makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE])
    const offlineHost: HostStatus = {
      ...makeHost(),
      id: 'fedcba9876543210fedcba9876543210',
      name: 'Offline Mac',
      platform: 'darwin',
      connection: { state: 'offline' },
    }
    const sampleSessions = [
      { id: 's1', status: 'starting', origin: 'user' },
      { id: 's2', status: 'running', origin: 'bot_main' },
      { id: 's3', status: 'awaiting_permission', origin: 'bot_work' },
      { id: 's4', status: 'ready', origin: 'user' },
      { id: 's5', status: 'closed', origin: 'user' },
      { id: 's6', status: 'failed', origin: 'bot_work' },
      { id: 's7', status: 'running', origin: 'routine' },
      { id: 's8', status: 'running', origin: 'task' },
      { id: 's9', status: 'running', origin: 'user', prepared: { token: 'p1' } },
    ]

    const callHost = vi.fn(async (_hostId: string, method: string) => {
      if (method === 'projects.list') {
        return [
          { path: '/srv/api', name: 'api', missing: false },
          { path: '/srv/gone', name: 'gone', missing: true },
        ]
      }
      if (method === 'agents.list') {
        return [
          {
            id: 'codex',
            name: 'Codex',
            state: 'ready',
            disabled: false,
            uninstalled: false,
            kettuServer: { runs: true },
            capabilities: { mcpHttp: true },
          },
        ]
      }
      if (method === 'sessions.list') return sampleSessions
      return []
    })

    const targets = await listRemoteBotTargets({
      hosts: [onlineHost, offlineHost],
      openHostIds: new Set([onlineHost.id]),
      callHost,
    })

    expect(targets).toHaveLength(2)
    expect(targets[0]).toMatchObject({
      hostId: onlineHost.id,
      name: 'Linux Build Box',
      online: true,
      self: false,
      projects: [{ path: '/srv/api', name: 'api' }],
      load: { cpuPct: null, memPct: null, workingSessions: 3 },
    })
    expect(targets[0]?.load?.workingSessions).toBe(countHostWorkingSessions(sampleSessions))
    expect(targets[1]).toEqual({
      hostId: offlineHost.id,
      name: 'Offline Mac',
      platform: 'darwin',
      online: false,
      self: false,
      projects: [],
      agents: [],
      load: null,
    })
  })
})

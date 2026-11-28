// Unit tests for cross-host Bot work dispatch: scope/bot propagation and fail-closed checks
// against older remote hosts that do not advertise SESSION_SCOPE_FEATURE.

import { describe, expect, it, vi } from 'vitest'
import type { HostStatus } from '@shared/remote/hosts'
import { LOAD_FEATURE, SESSION_SCOPE_FEATURE } from '@shared/remote/protocol'
import { dispatchRemoteBotSession, type BotDispatchRemoteCall } from './bot-remote-dispatch'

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
})

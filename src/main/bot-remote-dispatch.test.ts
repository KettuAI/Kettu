// Unit tests for cross-host Bot work dispatch: scope/bot propagation and fail-closed checks
// against older remote hosts that do not advertise SESSION_SCOPE_FEATURE.

import { describe, expect, it, vi } from 'vitest'
import { countHostWorkingSessions } from '@shared/bots'
import { PortRequestError } from '@shared/port-rpc'
import type { HostStatus } from '@shared/remote/hosts'
import { LOAD_FEATURE, SESSION_SCOPE_FEATURE } from '@shared/remote/protocol'
import {
  checkRemoteBotFolder,
  deleteRemoteBotSession,
  dispatchRemoteBotSession,
  listRemoteBotTargets,
  stopRemoteBotSession,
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
  it('forwards scope, bot metadata, title, model, and worktree for write-capable dispatches when the remote host supports SESSION_SCOPE_FEATURE', async () => {
    const callHost = vi.fn<
      (
        hostId: string,
        method: string,
        payload: unknown,
      ) => Promise<{ id: string; branch: string | null }>
    >(async () => ({ id: 'remote-session-1', branch: 'feat/tests' }))
    const call = makeCall({ scope: { level: 'edit', web: false }, worktree: false })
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
      scope: { level: 'edit', web: false },
      bot: call.bot,
      options: { model: 'o3' },
      worktree: { base: 'HEAD' },
    })

    // Read-only dispatches run in the project folder even when the caller passed worktree: true.
    callHost.mockClear()
    const readCall = makeCall({ scope: { level: 'read', web: false }, worktree: true })
    await dispatchRemoteBotSession({
      call: readCall,
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    const readPayload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(readPayload?.worktree).toBeUndefined()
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

  it('forwards registerProject: false when dispatching to an extra authorized folder (#3472)', async () => {
    const callHost = vi.fn<
      (
        hostId: string,
        method: string,
        payload: unknown,
      ) => Promise<{ id: string; branch: string | null }>
    >(async () => ({ id: 'remote-extra-1', branch: null }))
    const res = await dispatchRemoteBotSession({
      call: makeCall({
        projectPath: '/data/reports',
        scope: { level: 'edit', web: true },
        extraFolder: true,
        worktree: true,
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(res.ok).toBe(true)
    expect(callHost).toHaveBeenCalledWith(
      expect.any(String),
      'sessions.create',
      expect.objectContaining({
        projectPath: '/data/reports',
        registerProject: false,
      }),
    )
    const extraPayload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(extraPayload?.worktree).toBeUndefined()

    callHost.mockClear()
    await dispatchRemoteBotSession({
      call: makeCall({ projectPath: '/srv/api', extraFolder: false }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    const normalPayload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(normalPayload?.registerProject).toBeUndefined()
  })
})

describe('checkRemoteBotFolder (#3472)', () => {
  it('blocks dangerous paths locally without issuing any remote RPC', async () => {
    const callHost = vi.fn()
    const host = makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE])
    const res = await checkRemoteBotFolder({
      call: { kind: 'check_folder', hostId: host.id, path: '/etc' },
      host,
      callHost,
    })
    expect(res).toMatchObject({
      ok: true,
      data: { ok: false, code: 'system_directory' },
    })
    expect(callHost).not.toHaveBeenCalled()
  })

  it('uses remote bots.checkFolder directly when supported by the remote host', async () => {
    const callHost = vi.fn(async () => ({
      ok: true,
      path: '/data/reports',
      name: 'reports',
    }))
    const host = makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE])
    const res = await checkRemoteBotFolder({
      call: { kind: 'check_folder', hostId: host.id, path: '/data/reports' },
      host,
      callHost,
    })
    expect(callHost).toHaveBeenCalledWith(host.id, 'bots.checkFolder', {
      hostId: null,
      path: '/data/reports',
    })
    expect(res).toEqual({
      ok: true,
      data: {
        ok: true,
        path: '/data/reports',
        name: 'reports',
      },
    })
  })

  it('falls back to paths.complete on older remote hosts without bots.checkFolder', async () => {
    const host = makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE])
    const callHost = vi.fn(async (_hostId: string, method: string, payload?: unknown) => {
      if (method === 'bots.checkFolder') {
        throw { code: 'unknown_method', message: 'Unknown method bots.checkFolder' }
      }
      if (method === 'paths.complete') {
        const input = (payload as { path: string }).path
        if (input === '~/workspace/docs') {
          return {
            folder: '/home/dev/workspace',
            exact: { kind: 'folder', path: '/home/dev/workspace/docs', name: 'docs' },
            entries: [],
          }
        }
        if (input === '~/workspace/docs/') {
          return {
            folder: '/home/dev/workspace/docs',
            exact: { kind: 'folder', path: '/home/dev/workspace/docs', name: 'docs' },
            entries: [],
          }
        }
        if (input === '/data/readme.txt') {
          return {
            folder: '/data',
            exact: { kind: 'file', path: '/data/readme.txt', name: 'readme.txt' },
            entries: [],
          }
        }
        if (input === '~/secret-alias') {
          return {
            folder: '/home/dev',
            exact: { kind: 'folder', path: '/home/dev/secret-alias', name: 'secret-alias' },
            entries: [],
          }
        }
        if (input === '~/secret-alias/') {
          return {
            folder: '/home/dev/.ssh',
            exact: { kind: 'folder', path: '/home/dev/.ssh', name: '.ssh' },
            entries: [],
          }
        }
        return { folder: null, exact: null, entries: [] }
      }
      throw new Error(`Unexpected method ${method}`)
    })

    // Existing folder with ~ expansion succeeds and returns expanded path.
    const okRes = await checkRemoteBotFolder({
      call: { kind: 'check_folder', hostId: host.id, path: '~/workspace/docs' },
      host,
      callHost,
    })
    expect(okRes).toEqual({
      ok: true,
      data: {
        ok: true,
        path: '/home/dev/workspace/docs',
        name: 'docs',
      },
    })

    // File path returns not_directory.
    const fileRes = await checkRemoteBotFolder({
      call: { kind: 'check_folder', hostId: host.id, path: '/data/readme.txt' },
      host,
      callHost,
    })
    expect(fileRes).toMatchObject({
      ok: true,
      data: { ok: false, code: 'not_directory' },
    })

    // Missing path returns not_found.
    const missingRes = await checkRemoteBotFolder({
      call: { kind: 'check_folder', hostId: host.id, path: '/data/missing' },
      host,
      callHost,
    })
    expect(missingRes).toMatchObject({
      ok: true,
      data: { ok: false, code: 'not_found' },
    })

    // Expanded path landing on a secret directory is blocked as secret_directory.
    const expandedSecret = await checkRemoteBotFolder({
      call: { kind: 'check_folder', hostId: host.id, path: '~/secret-alias' },
      host,
      callHost,
    })
    expect(expandedSecret).toMatchObject({
      ok: true,
      data: { ok: false, code: 'secret_directory' },
    })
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

describe('stopRemoteBotSession (#3712)', () => {
  it('stops the work session with every sub-session it started on that computer', async () => {
    const callHost = vi.fn(async () => ({ stoppedTurn: true }))
    const res = await stopRemoteBotSession({
      call: { kind: 'stop_session', hostId: 'devbox', sessionId: 'work-1' },
      callHost,
    })
    expect(res.ok).toBe(true)
    expect(callHost).toHaveBeenCalledTimes(1)
    expect(callHost).toHaveBeenCalledWith('devbox', 'sessions.toolStop', {
      sessionId: 'work-1',
      cascade: true,
    })
  })

  it('cancels the turn on a computer too old to stop a session tree', async () => {
    const callHost = vi.fn(async (_hostId: string, method: string) => {
      if (method === 'sessions.toolStop') {
        throw new PortRequestError({
          code: 'unknown_method',
          message: 'Unknown method sessions.toolStop',
        })
      }
      return null
    })
    await stopRemoteBotSession({
      call: { kind: 'stop_session', hostId: 'devbox', sessionId: 'work-1' },
      callHost,
    })
    expect(callHost).toHaveBeenLastCalledWith('devbox', 'sessions.cancel', { sessionId: 'work-1' })
  })
})

describe('deleteRemoteBotSession', () => {
  it('deletes the remote Bot work session via sessions.deleteBotWork', async () => {
    const callHost = vi.fn(async () => null)
    const res = await deleteRemoteBotSession({
      call: { kind: 'delete_session', hostId: 'devbox', sessionId: 'work-1' },
      callHost,
    })
    expect(res.ok).toBe(true)
    expect(callHost).toHaveBeenCalledTimes(1)
    expect(callHost).toHaveBeenCalledWith('devbox', 'sessions.deleteBotWork', {
      sessionId: 'work-1',
    })
  })

  it('falls back to archiving on an older computer that lacks sessions.deleteBotWork', async () => {
    const callHost = vi.fn(async (_hostId: string, method: string) => {
      if (method === 'sessions.deleteBotWork') {
        throw new PortRequestError({
          code: 'unknown_method',
          message: 'Unknown method sessions.deleteBotWork',
        })
      }
      return null
    })
    const res = await deleteRemoteBotSession({
      call: { kind: 'delete_session', hostId: 'devbox', sessionId: 'work-1' },
      callHost,
    })
    expect(res.ok).toBe(true)
    expect(callHost).toHaveBeenLastCalledWith('devbox', 'sessions.toolArchive', {
      sessionId: 'work-1',
      subSessions: true,
    })
  })
})

describe('remote host displayName formatting in Bot dispatch and folder checks', () => {
  it('uses hostDisplayName in dispatchRemoteBotSession error messages when a custom alias is set', async () => {
    const aliasedHost: HostStatus = {
      ...makeHost([LOAD_FEATURE]),
      name: 'DESKTOP-RAW',
      displayName: 'Build Box',
    }
    const callHost = vi.fn()
    const unsupported = await dispatchRemoteBotSession({
      call: makeCall(),
      host: aliasedHost,
      callHost,
    })
    expect(unsupported.ok).toBe(false)
    if (!unsupported.ok) {
      expect(unsupported.message).toContain('"Build Box"')
      expect(unsupported.message).not.toContain('DESKTOP-RAW')
    }

    const rejectedHost: HostStatus = {
      ...makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      name: 'DESKTOP-RAW',
      displayName: 'Build Box',
    }
    const rejected = await dispatchRemoteBotSession({
      call: makeCall(),
      host: rejectedHost,
      callHost: vi.fn(async () => {
        throw new PortRequestError({ code: 'invalid_params', message: 'scope unsupported' })
      }),
    })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.message).toContain('"Build Box"')
      expect(rejected.message).not.toContain('DESKTOP-RAW')
    }
  })

  it('uses hostDisplayName in checkRemoteBotFolder fallback not_found messages', async () => {
    const aliasedHost: HostStatus = {
      ...makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      name: 'DESKTOP-RAW',
      displayName: 'Build Box',
    }
    const callHost = vi.fn(async (_hostId: string, method: string) => {
      if (method === 'bots.checkFolder') {
        throw new PortRequestError({
          code: 'unknown_method',
          message: 'Unknown method bots.checkFolder',
        })
      }
      return { folder: null, exact: null, entries: [] }
    })
    const res = await checkRemoteBotFolder({
      call: { kind: 'check_folder', hostId: aliasedHost.id, path: '/data/missing' },
      host: aliasedHost,
      callHost,
    })
    expect(res).toMatchObject({
      ok: true,
      data: {
        ok: false,
        code: 'not_found',
      },
    })
    if (res.ok) {
      const data = res.data as { ok: false; reason: string }
      expect(data.reason).toContain('"Build Box"')
      expect(data.reason).not.toContain('DESKTOP-RAW')
    }
  })
})

// Unit tests for cross-host Bot work dispatch: scope/bot propagation and fail-closed checks
// against older remote hosts that do not advertise SESSION_SCOPE_FEATURE.

import { describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import {
  countHostWorkingSessions,
  type BotAccountContextData,
  type BotMoveBundle,
  type BotRemoteCall,
  type BotWorkSessionState,
} from '@shared/bots'
import { PortRequestError } from '@shared/port-rpc'
import { hostDisplayName, type HostStatus } from '@shared/remote/hosts'
import {
  ARCHIVED_SESSIONS_LAZY_FEATURE,
  LOAD_FEATURE,
  SESSION_AUTHORIZED_ROOT_FEATURE,
  SESSION_SCOPE_FEATURE,
} from '@shared/remote/protocol'
import {
  botRemoteErrorAnswer,
  botRemoteSessionUpdateEvent,
  checkRemoteBotFolder,
  deleteRemoteBotSession,
  dispatchRemoteBotSession,
  handleBotRemoteCall,
  readRemoteBotSessionReply,
  listRemoteBotTargets,
  readRemoteBotSessionState,
  REMOTE_HOST_DISCOVERY_TIMEOUT_MS,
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
        role: 'reviewer',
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
        role: 'reviewer',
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

  it('derives worktree allocation from owner permissionMode tier and guards non-full tiers on older hosts', async () => {
    const callHost = vi.fn<
      (
        hostId: string,
        method: string,
        payload: unknown,
      ) => Promise<{ id: string; branch: string | null }>
    >(async () => ({ id: 'remote-tier-1', branch: 'feat/tier' }))

    // Owner 'auto' and 'accept-edits' forward permissionMode and allocate a worktree.
    for (const tier of ['auto', 'accept-edits'] as const) {
      callHost.mockClear()
      const res = await dispatchRemoteBotSession({
        call: makeCall({
          scope: { level: tier === 'auto' ? 'commands' : 'edit', web: true },
          permissionMode: tier,
          worktree: true,
        }),
        host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
        callHost,
      })
      expect(res.ok).toBe(true)
      const payload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
      expect(payload?.permissionMode).toBe(tier)
      expect(payload?.worktree).toEqual({ base: 'HEAD' })
    }

    // Owner 'ask' maps to read-only (no worktree even if scope/worktree hinted otherwise).
    callHost.mockClear()
    const askRes = await dispatchRemoteBotSession({
      call: makeCall({
        scope: { level: 'read', web: true },
        permissionMode: 'ask',
        worktree: true,
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(askRes.ok).toBe(true)
    const askPayload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(askPayload?.permissionMode).toBe('ask')
    expect(askPayload?.worktree).toBeUndefined()

    // Older remote host lacking SESSION_SCOPE_FEATURE still fails closed for 'auto' / 'accept-edits' / 'ask'.
    callHost.mockClear()
    const oldAuto = await dispatchRemoteBotSession({
      call: makeCall({
        scope: { level: 'commands', web: true },
        permissionMode: 'auto',
      }),
      host: makeHost([LOAD_FEATURE]),
      callHost,
    })
    expect(oldAuto.ok).toBe(false)
    expect(callHost).not.toHaveBeenCalled()
  })

  it('forwards native permissionMode and narrowed mode for trusted handoff dispatches while keeping external/routine sources scoped (#5780, #6722)', async () => {
    const callHost = vi.fn<
      (
        hostId: string,
        method: string,
        payload: unknown,
      ) => Promise<{ id: string; branch: string | null }>
    >(async () => ({ id: 'remote-handoff-1', branch: 'kettu/handoff' }))

    const fullHandoff = await dispatchRemoteBotSession({
      call: makeCall({
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        worktree: true,
        bot: {
          ...makeCall().bot,
          sourceKind: 'handoff',
        },
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(fullHandoff.ok).toBe(true)
    const fullPayload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(fullPayload?.permissionMode).toBe('full-access')
    expect(fullPayload?.worktree).toEqual({ base: 'HEAD' })

    // Non-full trusted handoffs forward matching native permissionMode (auto / accept-edits)
    // and narrowed mode, while still refusing older hosts without SESSION_SCOPE_FEATURE.
    callHost.mockClear()
    const autoHandoff = await dispatchRemoteBotSession({
      call: makeCall({
        agentId: 'claude-code',
        scope: { level: 'commands', web: true },
        permissionMode: 'auto',
        mode: 'acceptEdits',
        worktree: true,
        bot: {
          ...makeCall().bot,
          sourceKind: 'handoff',
        },
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(autoHandoff.ok).toBe(true)
    const autoPayload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(autoPayload?.permissionMode).toBe('accept-edits')
    expect(autoPayload?.scope).toEqual({ level: 'edit', web: true })
    expect(autoPayload?.options).toMatchObject({ mode: 'acceptEdits' })
    expect(autoPayload?.worktree).toEqual({ base: 'HEAD' })

    // Widening mode on a handoff dispatch never escalates permissionMode.
    callHost.mockClear()
    const clampedHandoff = await dispatchRemoteBotSession({
      call: makeCall({
        agentId: 'claude-code',
        scope: { level: 'commands', web: true },
        permissionMode: 'auto',
        mode: 'bypassPermissions',
        worktree: true,
        bot: {
          ...makeCall().bot,
          sourceKind: 'handoff',
        },
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(clampedHandoff.ok).toBe(true)
    const clampedPayload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(clampedPayload?.permissionMode).toBe('auto')

    // Non-full handoffs still fail closed against older remote hosts lacking SESSION_SCOPE_FEATURE.
    callHost.mockClear()
    const oldHostHandoff = await dispatchRemoteBotSession({
      call: makeCall({
        agentId: 'claude-code',
        scope: { level: 'commands', web: true },
        permissionMode: 'auto',
        worktree: true,
        bot: {
          ...makeCall().bot,
          sourceKind: 'handoff',
        },
      }),
      host: makeHost([LOAD_FEATURE]),
      callHost,
    })
    expect(oldHostHandoff.ok).toBe(false)
    expect(callHost).not.toHaveBeenCalled()

    // Trusted non-outside routine dispatches forward their configured permissionMode and narrowing
    // mode (matching main/handoff), while enforcing SESSION_SCOPE_FEATURE on non-full tiers (#13479).
    callHost.mockClear()
    const routineFull = await dispatchRemoteBotSession({
      call: makeCall({
        agentId: 'claude-code',
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        worktree: true,
        bot: {
          ...makeCall().bot,
          sourceKind: 'routine',
        },
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(routineFull.ok).toBe(true)
    const routineFullPayload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(routineFullPayload?.permissionMode).toBe('full-access')
    expect(routineFullPayload?.scope).toEqual({ level: 'commands', web: true })

    // Narrowing mode on a trusted routine narrows permissionMode cleanly; widening is ignored.
    callHost.mockClear()
    const routineNarrow = await dispatchRemoteBotSession({
      call: makeCall({
        agentId: 'claude-code',
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        mode: 'accept-edits',
        worktree: true,
        bot: {
          ...makeCall().bot,
          sourceKind: 'routine',
        },
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(routineNarrow.ok).toBe(true)
    const routineNarrowPayload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(routineNarrowPayload?.permissionMode).toBe('accept-edits')
    expect((routineNarrowPayload?.options as Record<string, unknown> | undefined)?.mode).toBe(
      'accept-edits',
    )

    callHost.mockClear()
    const routineCapped = await dispatchRemoteBotSession({
      call: makeCall({
        agentId: 'claude-code',
        scope: { level: 'commands', web: true },
        permissionMode: 'auto',
        mode: 'bypassPermissions',
        worktree: true,
        bot: {
          ...makeCall().bot,
          sourceKind: 'routine',
        },
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(routineCapped.ok).toBe(true)
    const routineCappedPayload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(routineCappedPayload?.permissionMode).toBe('auto')

    // Older remote hosts lacking SESSION_SCOPE_FEATURE still reject non-full routine dispatches.
    callHost.mockClear()
    const oldHostRoutine = await dispatchRemoteBotSession({
      call: makeCall({
        agentId: 'claude-code',
        scope: { level: 'commands', web: true },
        permissionMode: 'auto',
        worktree: true,
        bot: {
          ...makeCall().bot,
          sourceKind: 'routine',
        },
      }),
      host: makeHost([LOAD_FEATURE]),
      callHost,
    })
    expect(oldHostRoutine.ok).toBe(false)
    expect(callHost).not.toHaveBeenCalled()

    // External channel/webhook and outside-held routine dispatches stay strictly scope-gated
    // without forwarding an owner permissionMode or explicit mode.
    for (const [sourceKind, outside] of [
      ['channel', false],
      ['webhook', false],
      ['routine', true],
    ] as const) {
      callHost.mockClear()
      const res = await dispatchRemoteBotSession({
        call: makeCall({
          agentId: 'claude-code',
          scope: { level: 'commands', web: true },
          permissionMode: 'full-access',
          mode: 'bypassPermissions',
          worktree: true,
          bot: {
            ...makeCall().bot,
            sourceKind,
          },
          ...(outside
            ? { from: { sessionId: 'ext-rt', title: 'Outside Routine', outside: true as const } }
            : {}),
        }),
        host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
        callHost,
      })
      expect(res.ok).toBe(true)
      const payload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
      expect(payload?.permissionMode).toBeUndefined()
      expect((payload?.options as Record<string, unknown> | undefined)?.mode).toBeUndefined()
    }
  })

  it('narrows explicit read-only mode to read scope and skips worktree allocation (#5701)', async () => {
    const callHost = vi.fn<
      (
        hostId: string,
        method: string,
        payload: unknown,
      ) => Promise<{ id: string; branch: string | null }>
    >(async () => ({ id: 'remote-ro-1', branch: null }))

    const roRes = await dispatchRemoteBotSession({
      call: makeCall({
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        mode: 'read-only',
        worktree: true,
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(roRes.ok).toBe(true)
    const payload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(payload?.permissionMode).toBeUndefined()
    expect(payload?.scope).toEqual({ level: 'read', web: true })
    expect(payload?.worktree).toBeUndefined()
    expect(payload?.options).toEqual({ model: 'o3', mode: 'read-only' })

    // Explicit read-only still fails closed against older hosts without SESSION_SCOPE_FEATURE.
    callHost.mockClear()
    const oldHost = await dispatchRemoteBotSession({
      call: makeCall({
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        mode: 'read-only',
        worktree: true,
      }),
      host: makeHost([LOAD_FEATURE]),
      callHost,
    })
    expect(oldHost.ok).toBe(false)
    expect(callHost).not.toHaveBeenCalled()
  })

  it('narrows permissionMode, scope, and worktree for explicit non-read-only and plan/default modes (#7424)', async () => {
    const callHost = vi.fn<
      (
        hostId: string,
        method: string,
        payload: unknown,
      ) => Promise<{ id: string; branch: string | null }>
    >(async () => ({ id: 'remote-narrow-1', branch: 'feat/narrow' }))

    // Explicit mode="auto" narrows full-access to auto and keeps worktree isolation.
    const autoRes = await dispatchRemoteBotSession({
      call: makeCall({
        agentId: 'antigravity',
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        mode: 'auto',
        worktree: true,
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(autoRes.ok).toBe(true)
    expect(callHost.mock.calls[0]?.[2]).toMatchObject({
      permissionMode: 'auto',
      scope: { level: 'commands', web: true },
      worktree: { base: 'HEAD' },
      options: { model: 'o3', mode: 'auto' },
    })

    // Explicit mode="auto" fails closed on older remote hosts lacking SESSION_SCOPE_FEATURE.
    callHost.mockClear()
    const oldAuto = await dispatchRemoteBotSession({
      call: makeCall({
        agentId: 'antigravity',
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        mode: 'auto',
        worktree: true,
      }),
      host: makeHost([LOAD_FEATURE]),
      callHost,
    })
    expect(oldAuto.ok).toBe(false)
    expect(callHost).not.toHaveBeenCalled()

    // Explicit mode="accept-edits" narrows to accept-edits + edit scope + worktree.
    callHost.mockClear()
    const editRes = await dispatchRemoteBotSession({
      call: makeCall({
        agentId: 'claude-code',
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        mode: 'accept-edits',
        worktree: true,
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(editRes.ok).toBe(true)
    expect(callHost.mock.calls[0]?.[2]).toMatchObject({
      permissionMode: 'accept-edits',
      scope: { level: 'edit', web: true },
      worktree: { base: 'HEAD' },
      options: { model: 'o3', mode: 'accept-edits' },
    })

    // Explicit mode="plan" and mode="default" narrow to read scope without worktree.
    for (const mode of ['plan', 'default'] as const) {
      callHost.mockClear()
      const res = await dispatchRemoteBotSession({
        call: makeCall({
          agentId: 'antigravity',
          scope: { level: 'commands', web: true },
          permissionMode: 'full-access',
          mode,
          worktree: true,
        }),
        host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
        callHost,
      })
      expect(res.ok).toBe(true)
      const payload = callHost.mock.calls[0]?.[2] as Record<string, unknown> | undefined
      expect(payload?.permissionMode).toBeUndefined()
      expect(payload?.scope).toEqual({ level: 'read', web: true })
      expect(payload?.worktree).toBeUndefined()
      expect(payload?.options).toEqual({ model: 'o3', mode })
    }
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

  it('透传并按远端平台解析 repositories，且不把 worktree/repositories 报错误包成升级提示 (#4476)', async () => {
    const callHost = vi.fn<
      (
        hostId: string,
        method: string,
        payload: unknown,
      ) => Promise<{ id: string; branch: string | null }>
    >(async () => ({ id: 'remote-multi-1', branch: 'kettu/fix' }))

    const okRes = await dispatchRemoteBotSession({
      call: makeCall({
        projectPath: '/srv/Projects',
        scope: { level: 'edit', web: true },
        worktree: true,
        repositories: ['kettu', '/srv/Projects/relay'],
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(okRes.ok).toBe(true)
    expect(callHost).toHaveBeenCalledWith(
      expect.any(String),
      'sessions.create',
      expect.objectContaining({
        worktree: {
          base: 'HEAD',
          repositories: ['/srv/Projects/kettu', '/srv/Projects/relay'],
        },
      }),
    )

    // 远端抛出 tooManyRepos 时，应保留原始可选仓库报错，不能被误包成 "Upgrade Kettu" 提示。
    const tooManyMsg =
      'Select which repositories to include in this worktree (12 Git repositories found). Pass `repositories` to `start_session`.'
    const failHost = vi.fn(async () => {
      throw { code: 'invalid_params', message: tooManyMsg }
    })
    const errRes = await dispatchRemoteBotSession({
      call: makeCall({
        projectPath: '/srv/Projects',
        scope: { level: 'edit', web: true },
        worktree: true,
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost: failHost,
    })
    expect(errRes.ok).toBe(false)
    if (!errRes.ok) {
      expect(errRes.message).toContain('repositories')
      expect(errRes.message).not.toContain('Upgrade Kettu')
    }
  })

  it('forwards explicit baseBranch, returns normalized worktree baseBranch, and preserves remote base errors (#7492)', async () => {
    const callHost = vi.fn(async () => ({
      id: 'remote-dev-1',
      branch: 'kettu/dev-fix',
      worktree: {
        path: '/srv/Projects-worktrees/dev-fix',
        branch: 'kettu/dev-fix',
        base: 'origin/dev',
        baseOid: 'a'.repeat(40),
        state: 'ready',
      },
    }))

    const okRes = await dispatchRemoteBotSession({
      call: makeCall({
        projectPath: '/srv/api',
        scope: { level: 'edit', web: true },
        worktree: true,
        baseBranch: 'dev',
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(okRes).toEqual({
      ok: true,
      data: {
        sessionId: 'remote-dev-1',
        branch: 'kettu/dev-fix',
        worktree: true,
        baseBranch: 'dev',
      },
    })
    expect(callHost).toHaveBeenCalledWith(
      expect.any(String),
      'sessions.create',
      expect.objectContaining({
        worktree: { base: 'dev' },
      }),
    )

    // Remote invalid baseBranch errors must stay verbatim rather than being wrapped as Upgrade Kettu.
    const badBaseHost = vi.fn(async () => {
      throw { code: 'invalid_params', message: 'Base branch "nope" not found in repository.' }
    })
    const badBaseRes = await dispatchRemoteBotSession({
      call: makeCall({
        projectPath: '/srv/api',
        scope: { level: 'edit', web: true },
        worktree: true,
        baseBranch: 'nope',
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost: badBaseHost,
    })
    expect(badBaseRes.ok).toBe(false)
    if (!badBaseRes.ok) {
      expect(badBaseRes.message).toContain('nope')
      expect(badBaseRes.message).not.toContain('Upgrade Kettu')
    }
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
  /**
   * The timers of this length that were set and not cleared since. The clock's own count takes in
   * those that tests of other files left running in this worker.
   */
  function watchTimers(ms: number): () => number {
    const set = vi.spyOn(globalThis, 'setTimeout')
    const cleared = vi.spyOn(globalThis, 'clearTimeout')
    return () => {
      const timers = set.mock.calls.flatMap(([, delay], i) =>
        delay === ms ? [set.mock.results[i]!.value as unknown] : [],
      )
      expect(timers.length).toBeGreaterThan(0)
      const gone = new Set(cleared.mock.calls.map(([timer]) => timer as unknown))
      return timers.filter((timer) => !gone.has(timer)).length
    }
  }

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
      version: '0.1.30',
      online: false,
      self: false,
      projects: [],
      agents: [],
      load: null,
    })
  })

  it('bounds discovery per host so one hung remote host degrades only itself without blocking healthy hosts (#5862)', async () => {
    vi.useFakeTimers()
    try {
      const healthyHost: HostStatus = {
        ...makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
        id: 'host-healthy-1',
        name: 'Healthy Linux',
        platform: 'linux',
      }
      const hungHost: HostStatus = {
        ...makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
        id: 'host-hung-2',
        name: 'Stalled Mac',
        platform: 'darwin',
      }
      const partialHost: HostStatus = {
        ...makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
        id: 'host-partial-3',
        name: 'Slow Sessions Box',
        platform: 'linux',
      }

      const lateRejectors: ((err: Error) => void)[] = []
      const callHost = vi.fn((hostId: string, method: string): Promise<unknown> => {
        if (hostId === hungHost.id) {
          if (method === 'projects.list') {
            return new Promise((_resolve, reject) => {
              lateRejectors.push(reject)
            })
          }
          return new Promise(() => {})
        }
        if (hostId === partialHost.id) {
          if (method === 'projects.list') {
            return Promise.resolve([{ path: '/srv/partial', name: 'partial', missing: false }])
          }
          if (method === 'agents.list') {
            return Promise.resolve([
              {
                id: 'codex',
                name: 'Codex',
                state: 'ready',
                disabled: false,
                uninstalled: false,
                kettuServer: { runs: true },
                capabilities: { mcpHttp: true },
              },
            ])
          }
          return new Promise(() => {})
        }
        if (method === 'projects.list') {
          return Promise.resolve([{ path: '/srv/api', name: 'api', missing: false }])
        }
        if (method === 'agents.list') {
          return Promise.resolve([
            {
              id: 'claude-code',
              name: 'Claude Code',
              state: 'ready',
              disabled: false,
              uninstalled: false,
              kettuServer: { runs: true },
              capabilities: { mcpHttp: true },
            },
          ])
        }
        if (method === 'sessions.list') {
          return Promise.resolve([{ id: 's1', status: 'running', origin: 'user' }])
        }
        return Promise.resolve([])
      })

      expect(REMOTE_HOST_DISCOVERY_TIMEOUT_MS).toBeGreaterThan(0)
      expect(REMOTE_HOST_DISCOVERY_TIMEOUT_MS).toBeLessThan(10_000)

      const left = watchTimers(250)
      const pending = listRemoteBotTargets({
        hosts: [healthyHost, hungHost, partialHost],
        openHostIds: new Set([healthyHost.id, hungHost.id, partialHost.id]),
        callHost,
        perHostTimeoutMs: 250,
      })

      await vi.advanceTimersByTimeAsync(250)
      const targets = await pending

      expect(left()).toBe(0)
      expect(targets).toHaveLength(3)
      expect(targets[0]).toMatchObject({
        hostId: healthyHost.id,
        name: 'Healthy Linux',
        online: true,
        projects: [{ path: '/srv/api', name: 'api' }],
        agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
        load: { cpuPct: null, memPct: null, workingSessions: 1 },
      })
      expect(targets[1]).toEqual({
        hostId: hungHost.id,
        name: 'Stalled Mac',
        platform: 'darwin',
        version: '0.1.30',
        online: false,
        self: false,
        projects: [],
        agents: [],
        load: null,
      })
      expect(targets[2]).toMatchObject({
        hostId: partialHost.id,
        name: 'Slow Sessions Box',
        online: true,
        projects: [{ path: '/srv/partial', name: 'partial' }],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: { cpuPct: null, memPct: null, workingSessions: 0 },
      })

      // Late rejection after timeout must be safely absorbed without unhandled rejection.
      for (const reject of lateRejectors) reject(new Error('late disconnect'))
      await Promise.resolve()
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  })

  it('clears discovery timers immediately when hosts settle early and degrades all-failed probes to offline (#5862)', async () => {
    vi.useFakeTimers()
    try {
      const okHost: HostStatus = { ...makeHost(), id: 'host-ok', name: 'Fast Box' }
      const failingHost: HostStatus = { ...makeHost(), id: 'host-fail', name: 'Broken Box' }

      const callHost = vi.fn(async (hostId: string, method: string) => {
        if (hostId === failingHost.id) {
          throw new PortRequestError({ code: 'host_offline', message: 'Host disconnected' })
        }
        if (method === 'projects.list') return [{ path: '/srv/fast', name: 'fast', missing: false }]
        return []
      })

      const left = watchTimers(5_000)
      const res = await handleBotRemoteCall({
        call: { kind: 'list_targets' },
        hosts: [okHost, failingHost],
        openHostIds: new Set([okHost.id, failingHost.id]),
        getAccountContext: async () => ({
          hostId: 'home',
          accessToken: null,
          webhookRoute: null,
          webhookUnavailable: null,
        }),
        callHost,
        perHostTimeoutMs: 5_000,
      })

      expect(left()).toBe(0)
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.data).toEqual([
          {
            hostId: 'host-ok',
            name: 'Fast Box',
            platform: 'linux',
            version: '0.1.30',
            online: true,
            self: false,
            projects: [{ path: '/srv/fast', name: 'fast' }],
            agents: [],
            load: { cpuPct: null, memPct: null, workingSessions: 0 },
          },
          {
            hostId: 'host-fail',
            name: 'Broken Box',
            platform: 'linux',
            version: '0.1.30',
            online: false,
            self: false,
            projects: [],
            agents: [],
            load: null,
          },
        ])
      }
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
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

describe('handleBotRemoteCall exhaustive dispatcher', () => {
  const HOST_ID = '0123456789abcdef0123456789abcdef'
  const OFFLINE_HOST_ID = 'fedcba9876543210fedcba9876543210'

  const sampleMoveBundle: BotMoveBundle = {
    toHostId: HOST_ID,
    bot: {
      id: 'bot-move-1',
      name: 'Mover',
      handle: 'mover',
      description: '',
      avatar: { kind: 'preset', preset: 'fox', palette: 'indigo' },
      agentId: 'codex',
      model: null,
      effort: null,
      grants: [],
      limits: {
        maxConcurrent: null,
        maxDaily: null,
        timeLimitMinutes: null,
        maxUnattendedRounds: null,
      },
      paused: false,
      mainSessionId: null,
      chats: [],
      unread: false,
      createdAt: 1,
      updatedAt: 2,
    },
    roleMarkdown: '# Role',
    avatar: null,
    memory: [],
    workspace: [],
    requests: [],
  }

  it('覆盖全部 16 种 BotRemoteCall 分支并正确路由到对应远端 RPC 与结果形态', async () => {
    const onlineHost = { ...makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]), version: '0.1.109' }
    const accountContext: BotAccountContextData = {
      hostId: 'home-host',
      accessToken: 'tok-123',
    }
    const rpcCalls: { hostId: string; method: string; payload: unknown }[] = []

    const callHost = vi.fn(async (hostId: string, method: string, payload: unknown) => {
      rpcCalls.push({ hostId, method, payload })
      switch (method) {
        case 'projects.list':
          return [{ path: '/srv/api', name: 'api', missing: false }]
        case 'agents.list':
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
        case 'sessions.list':
          return [
            {
              id: 'work-1',
              status: 'awaiting_permission',
              permissionCount: 1,
              origin: 'bot_work',
              archivedAt: null,
              workPending: true,
              lastTurn: { endedAt: 1234, reason: 'end_turn', error: null },
            },
          ]
        case 'sessions.create':
          return { id: 'remote-work-1', branch: 'bot/fix' }
        case 'bots.checkFolder':
          return { ok: true, path: '/srv/api', name: 'api' }
        case 'sessions.toolSend':
        case 'sessions.toolArchive':
        case 'sessions.deleteBotWork':
        case 'bots.detachSession':
        case 'sessions.toolStop':
        case 'bots.moveIn':
          return null
        case 'sessions.snapshot':
          return {
            entries: [
              { kind: 'agent', markdown: 'First reply' },
              { kind: 'agent', markdown: '   ' },
              { kind: 'agent', markdown: 'Latest reply' },
            ],
          }
        case 'sessions.requests':
          return { entries: [{ kind: 'tool', id: 'entry-1', permission: { requestId: 'perm-1' } }] }
        case 'sessions.toolRespondPermission':
          return { permissionResult: { optionId: 'allow', kind: 'allow_once' } }
        case 'sessions.copyBotWork':
          return { session: { id: 'copy-1', title: 'Copied' } }
        case 'bots.list':
          return { bots: [], requests: [], channels: [] }
        case 'bots.agentHandoff':
          return {
            handoffId: 'ho-remote-1',
            botId: 'bot-1',
            botName: 'Helper',
            botHandle: 'helper',
            botSessionId: 'remote-ho-sess-1',
          }
        case 'bots.agentHandoffResult':
          return { found: true, status: 'running', botSessionId: 'remote-ho-sess-1' }
        case 'bots.agentHandoffFollowUp':
          return { delivered: 'sent' }
        case 'sessions.botWorkDelivery':
          return { delivery: null }
        default:
          throw new Error(`Unexpected RPC method: ${method}`)
      }
    })

    const run = (call: BotRemoteCall) =>
      handleBotRemoteCall({
        call,
        hosts: [onlineHost],
        openHostIds: new Set([HOST_ID]),
        getAccountContext: async () => accountContext,
        callHost,
      })

    const allCalls: Record<BotRemoteCall['kind'], BotRemoteCall> = {
      account_context: { kind: 'account_context' },
      list_targets: { kind: 'list_targets' },
      dispatch_session: makeCall({ hostId: HOST_ID }),
      check_folder: { kind: 'check_folder', hostId: HOST_ID, path: '/srv/api' },
      send_session: {
        kind: 'send_session',
        hostId: HOST_ID,
        sessionId: 'work-1',
        text: 'Please continue',
        from: { sessionId: 'main-1', title: 'Bot' },
      },
      archive_session: { kind: 'archive_session', hostId: HOST_ID, sessionId: 'work-1' },
      delete_session: { kind: 'delete_session', hostId: HOST_ID, sessionId: 'work-1' },
      detach_session: { kind: 'detach_session', hostId: HOST_ID, sessionId: 'work-1' },
      stop_session: { kind: 'stop_session', hostId: HOST_ID, sessionId: 'work-1' },
      read_session_reply: { kind: 'read_session_reply', hostId: HOST_ID, sessionId: 'work-1' },
      read_work_requests: { kind: 'read_work_requests', hostId: HOST_ID, sessionId: 'work-1' },
      respond_permission: {
        kind: 'respond_permission',
        hostId: HOST_ID,
        sessionId: 'work-1',
        requestId: 'perm-1',
        answer: { optionId: 'allow', note: 'ok' },
      },
      copy_work_session: { kind: 'copy_work_session', hostId: HOST_ID, sessionId: 'work-1' },
      session_state: { kind: 'session_state', hostId: HOST_ID, sessionId: 'work-1' },
      find_request_session: {
        kind: 'find_request_session',
        hostId: HOST_ID,
        botId: 'bot-1',
        requestId: 'req-1',
      },
      move_bot: { kind: 'move_bot', hostId: HOST_ID, bundle: sampleMoveBundle },
      work_delivery: { kind: 'work_delivery', hostId: HOST_ID, sessionId: 'work-1', op: 'read' },
      list_remote_bots: { kind: 'list_remote_bots' },
      agent_handoff: {
        kind: 'agent_handoff',
        hostId: HOST_ID,
        payload: {
          botId: 'bot-1',
          sourceSessionId: 'sess-a',
          sourceHostId: 'host-a',
          text: 'Take over this task',
          callerLevel: 'commands',
          origin: 'owner',
          chain: [],
          fromBotId: null,
        },
      },
      read_remote_handoff: {
        kind: 'read_remote_handoff',
        hostId: HOST_ID,
        handoffId: 'ho-remote-1',
      },
      agent_handoff_follow_up: {
        kind: 'agent_handoff_follow_up',
        hostId: HOST_ID,
        payload: {
          handoffId: 'ho-remote-1',
          sourceSessionId: 'sess-a',
          text: 'One more detail',
          now: false,
        },
      },
    }

    const kinds = Object.keys(allCalls) as BotRemoteCall['kind'][]
    expect(kinds).toHaveLength(21)

    const results = {} as Record<BotRemoteCall['kind'], Awaited<ReturnType<typeof run>>>
    for (const kind of kinds) {
      results[kind] = await run(allCalls[kind])
      expect(results[kind].ok, `kind=${kind} should succeed`).toBe(true)
    }

    expect(results.account_context).toEqual({ ok: true, data: accountContext })
    expect(results.dispatch_session).toEqual({
      ok: true,
      data: { sessionId: 'remote-work-1', branch: 'bot/fix' },
    })
    expect(results.read_session_reply).toEqual({ ok: true, data: 'Latest reply' })
    expect(results.read_work_requests).toEqual({
      ok: true,
      data: [{ kind: 'tool', id: 'entry-1', permission: { requestId: 'perm-1' } }],
    })
    expect(results.respond_permission).toEqual({
      ok: true,
      data: { permissionResult: { optionId: 'allow', kind: 'allow_once' } },
    })
    expect(results.copy_work_session).toEqual({ ok: true, data: { id: 'copy-1', title: 'Copied' } })
    expect(results.work_delivery).toEqual({ ok: true, data: { delivery: null } })
    expect(results.list_remote_bots).toEqual({
      ok: true,
      data: [
        {
          hostId: HOST_ID,
          hostName: onlineHost.name,
          platform: onlineHost.platform,
          online: true,
          bots: [],
        },
      ],
    })
    expect(results.agent_handoff).toEqual({
      ok: true,
      data: {
        handoffId: 'ho-remote-1',
        botId: 'bot-1',
        botName: 'Helper',
        botHandle: 'helper',
        botSessionId: 'remote-ho-sess-1',
      },
    })
    expect(results.read_remote_handoff).toEqual({
      ok: true,
      data: { found: true, status: 'running', botSessionId: 'remote-ho-sess-1' },
    })
    expect(results.agent_handoff_follow_up).toEqual({ ok: true, data: { delivered: 'sent' } })

    // Outdated remote host rejecting bots.agentHandoff with unknown_method fails closed as outdated.
    const outdated = await handleBotRemoteCall({
      call: allCalls.agent_handoff,
      hosts: [onlineHost],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: async () => accountContext,
      callHost: async () => {
        throw { code: 'unknown_method', message: 'Unknown method: bots.agentHandoff' }
      },
    })
    expect(outdated).toMatchObject({ ok: false, code: 'outdated' })
    if (!outdated.ok) {
      expect(outdated.message).toMatch(/older version of Kettu/i)
    }

    // Explicit <kettu-bot-work-rules> context is forwarded even on non-worktree remote dispatches (#11661).
    let forwardedNonWtPayload: Record<string, unknown> | undefined
    const nonWtRes = await handleBotRemoteCall({
      call: makeCall({
        hostId: HOST_ID,
        scope: { level: 'read', web: true },
        worktree: false,
        context:
          '<kettu-bot-work-rules>\n## Work rules (from ROLE.md)\n- Keep files small.\n</kettu-bot-work-rules>',
      }),
      hosts: [onlineHost],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: async () => accountContext,
      callHost: async (_hostId, method, payload) => {
        if (method === 'sessions.create') forwardedNonWtPayload = payload as Record<string, unknown>
        return { id: 'remote-ro-1', branch: null }
      },
    })
    expect(nonWtRes.ok).toBe(true)
    expect(forwardedNonWtPayload?.botContext).toContain('<kettu-bot-work-rules>')
    expect(results.session_state).toEqual({
      ok: true,
      data: {
        status: 'awaiting_permission',
        permissionCount: 1,
        model: null,
        error: null,
        lastTurnEndedAt: 1234,
        lastTurnReason: 'end_turn',
        workPending: true,
      },
    })

    // 校验 send_session 精确透传 from，work_delivery 去掉 kind/hostId 仅透传业务字段
    expect(rpcCalls.find((c) => c.method === 'sessions.toolSend')?.payload).toEqual({
      sessionId: 'work-1',
      text: 'Please continue',
      from: { sessionId: 'main-1', title: 'Bot' },
      now: false,
    })
    expect(rpcCalls.find((c) => c.method === 'sessions.botWorkDelivery')?.payload).toEqual({
      sessionId: 'work-1',
      op: 'read',
    })
    expect(rpcCalls.find((c) => c.method === 'bots.moveIn')?.payload).toEqual(sampleMoveBundle)

    // move_bot must return bots.moveIn's verification payload rather than discarding it.
    const moveRes = await handleBotRemoteCall({
      call: { kind: 'move_bot', hostId: HOST_ID, bundle: sampleMoveBundle },
      hosts: [onlineHost],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: async () => ({ hostId: 'local-host', accessToken: null }),
      callHost: async () => ({
        id: 'bot-move-1',
        moveVerification: {
          workspace: [],
          memory: [],
          avatars: [],
          preservesExecutable: true,
        },
      }),
    })
    expect(moveRes).toEqual({
      ok: true,
      data: {
        id: 'bot-move-1',
        moveVerification: {
          workspace: [],
          memory: [],
          avatars: [],
          preservesExecutable: true,
        },
      },
    })

    // Older target hosts (< 0.1.109) must be rejected before sending bots.moveIn.
    const oldCallHost = vi.fn(async () => ({ id: 'should-not-run' }))
    const oldMoveRes = await handleBotRemoteCall({
      call: { kind: 'move_bot', hostId: HOST_ID, bundle: sampleMoveBundle },
      hosts: [{ ...makeHost([SESSION_SCOPE_FEATURE]), version: '0.1.108' }],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: async () => ({ hostId: 'local-host', accessToken: null }),
      callHost: oldCallHost,
    })
    expect(oldCallHost).not.toHaveBeenCalled()
    expect(oldMoveRes).toMatchObject({ ok: false, code: 'outdated', unsent: true })
    if (!oldMoveRes.ok) {
      expect(oldMoveRes.message).toContain('Linux Build Box')
      expect(oldMoveRes.message).toContain('0.1.109')
    }
  })

  it('在旧版远端主机缺失新 RPC 时，archive_session / respond_permission 自动回退兼容方法', async () => {
    const unknown = (method: string) =>
      new PortRequestError({ code: 'unknown_method', message: `Unknown method ${method}` })
    const methods: string[] = []
    const callHost = vi.fn(async (_hostId: string, method: string) => {
      methods.push(method)
      if (method === 'sessions.toolArchive' || method === 'sessions.toolRespondPermission') {
        throw unknown(method)
      }
      return null
    })

    const base = {
      hosts: [makeHost([SESSION_SCOPE_FEATURE])],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: async () => ({ hostId: 'home', accessToken: null }),
      callHost,
    }

    expect(
      await handleBotRemoteCall({
        ...base,
        call: { kind: 'archive_session', hostId: HOST_ID, sessionId: 's1' },
      }),
    ).toEqual({ ok: true, data: null })

    expect(
      await handleBotRemoteCall({
        ...base,
        call: {
          kind: 'archive_session',
          hostId: HOST_ID,
          sessionId: 's1',
          summary: { title: 'Done', context: 'Finished.' },
        },
      }),
    ).toEqual({
      ok: false,
      code: 'failed',
      message: expect.stringContaining('Unknown method sessions.toolArchive'),
    })

    expect(
      await handleBotRemoteCall({
        ...base,
        call: {
          kind: 'respond_permission',
          hostId: HOST_ID,
          sessionId: 's1',
          requestId: 'req-1',
          answer: { optionId: 'allow' },
        },
      }),
    ).toEqual({ ok: true, data: null })

    expect(methods).toEqual([
      'sessions.toolArchive',
      'sessions.archive',
      'sessions.toolArchive',
      'sessions.toolRespondPermission',
      'permissions.respond',
    ])
  })

  it.each([
    ['from a Bot', { from: { sessionId: 'main-1', title: 'Bot' } }],
    ['from the owner', {}],
  ])('sends nothing %s to a computer without the method, and names it', async (_who, from) => {
    const host = makeHost([SESSION_SCOPE_FEATURE])
    const callHost = vi.fn(async (_hostId: string, method: string) => {
      if (method !== 'sessions.toolSend') return null
      throw new PortRequestError({ code: 'unknown_method', message: `Unknown method ${method}` })
    })
    const answer = await handleBotRemoteCall({
      hosts: [host],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: async () => ({ hostId: 'home', accessToken: null }),
      callHost,
      call: { kind: 'send_session', hostId: HOST_ID, sessionId: 's1', text: 'hi', ...from },
    })
    expect(answer).toEqual({
      ok: false,
      code: 'outdated',
      message: expect.stringContaining(`Update Kettu on ${hostDisplayName(host)} to 0.1.43`),
    })
    expect(callHost.mock.calls.map(([, method]) => method)).toEqual(['sessions.toolSend'])
  })

  it('目标主机离线时返回 offline，并准确映射纯对象 PortError 避免出现 [object Object] 或误报离线', async () => {
    const callHost = vi.fn()
    const offline = await handleBotRemoteCall({
      call: { kind: 'session_state', hostId: OFFLINE_HOST_ID, sessionId: 's1' },
      hosts: [makeHost([SESSION_SCOPE_FEATURE])],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: async () => ({ hostId: 'home', accessToken: null }),
      callHost,
    })
    expect(offline).toEqual({
      ok: false,
      code: 'offline',
      message: `Host ${OFFLINE_HOST_ID} is offline.`,
    })
    expect(callHost).not.toHaveBeenCalled()

    // 纯对象 PortError：host_offline / host_restarted -> offline；not_found -> not_found；internal -> failed
    expect(botRemoteErrorAnswer({ code: 'host_offline', message: 'Host is offline.' })).toEqual({
      ok: false,
      code: 'offline',
      message: 'Host is offline.',
    })
    expect(
      botRemoteErrorAnswer({
        code: 'host_restarted',
        message: 'The connection to the host ended.',
      }),
    ).toEqual({ ok: false, code: 'offline', message: 'The connection to the host ended.' })
    expect(botRemoteErrorAnswer({ code: 'not_found', message: 'Session not found.' })).toEqual({
      ok: false,
      code: 'not_found',
      message: 'Session not found.',
    })
    expect(botRemoteErrorAnswer({ code: 'internal', message: 'Database locked' })).toEqual({
      ok: false,
      code: 'failed',
      message: 'Database locked',
    })
  })

  it.each([
    'Stream closed',
    'Stream closed: EOF',
    'Host "Office Linux" is unavailable',
    'Disconnected from host',
    'Connection reset by peer',
    'Relay disconnected',
    'Not connected',
    'Host "Office Linux" is currently offline.',
    'Host devbox offline',
    'Stream 42 is closed',
    'Stream 9 closed',
    'WebSocket is not open: readyState 3 (CLOSED)',
    'WebSocket closed',
    'Host "Office Linux" is offline.',
    'Host devbox is offline.',
    'Peer disconnected',
    'Transport closed',
    'Channel closed',
  ])('recognizes a lost remote connection: %s', (message) => {
    expect(
      botRemoteErrorAnswer(new PortRequestError({ code: 'unavailable', message })),
    ).toMatchObject({
      code: 'offline',
    })
  })

  it('distinguishes a storage outage from a disconnected host', () => {
    for (const message of [
      'Storage offline',
      'Storage unavailable',
      'Attachment store closed',
      'File stream unavailable',
      'File stream closed',
    ]) {
      expect(botRemoteErrorAnswer({ code: 'unavailable', message })).toMatchObject({
        code: 'failed',
      })
    }
    expect(botRemoteErrorAnswer({ code: 'unavailable', message: 'Host is offline' })).toMatchObject(
      { code: 'offline' },
    )
  })

  it.each([
    'Prompt exceeds the byte limit',
    'Too many attachments',
    'Invalid attachment ID',
    'text[1].text must be a string',
  ])('keeps a remote attachment validation error: %s', async (message) => {
    const host = makeHost()
    const text = [{ type: 'text' as const, text: 'Check' }]
    const options = {
      hosts: [host],
      openHostIds: new Set([host.id]),
      getAccountContext: vi.fn(),
      callHost: async () => {
        throw new PortRequestError({ code: 'invalid_params', message })
      },
    }
    const sent = await handleBotRemoteCall({
      ...options,
      call: { kind: 'send_session', hostId: host.id, sessionId: 'work', text },
    })
    const followUp = await handleBotRemoteCall({
      ...options,
      call: {
        kind: 'agent_handoff_follow_up',
        hostId: host.id,
        payload: { handoffId: 'job', sourceSessionId: 'owner', text },
      },
    })
    for (const answer of [sent, followUp]) {
      expect(answer).toMatchObject({ ok: false, code: 'failed', message })
    }
  })

  it('explains an older host rejecting an attachment handoff follow-up', async () => {
    const host = makeHost()
    const callHost = vi.fn(async () => {
      throw new PortRequestError({
        code: 'invalid_params',
        message: 'text must be a string of at most 10000 characters',
      })
    })
    const answer = await handleBotRemoteCall({
      call: {
        kind: 'agent_handoff_follow_up',
        hostId: host.id,
        payload: {
          handoffId: 'job',
          sourceSessionId: 'owner',
          text: [{ type: 'text', text: 'Check' }],
        },
      },
      hosts: [host],
      openHostIds: new Set([host.id]),
      getAccountContext: vi.fn(),
      callHost,
    })
    expect(callHost).toHaveBeenCalledWith(host.id, 'bots.agentHandoffFollowUp', expect.anything())
    expect(answer).toMatchObject({
      ok: false,
      code: 'outdated',
      message: expect.stringMatching(/newer.*attachments/),
    })
  })

  it('botRemoteSessionUpdateEvent 完整保留 deliveryAt、interrupted 与当前智能体、模型和强度', () => {
    const summary = {
      id: 'work-9',
      status: 'awaiting_permission',
      agentId: 'codex',
      model: 'gpt-a',
      effort: 'low',
      permissionCount: 2,
      title: 'Fix build',
      branch: 'bot/fix-build',
      archivedAt: null,
      workPending: true,
      lastTurn: { endedAt: 5000, reason: 'end_turn', error: null },
      interrupted: { reason: 'restart', at: 4500 },
      botDeliveryAt: 6000,
    } as unknown as SessionSummary

    expect(botRemoteSessionUpdateEvent(HOST_ID, summary)).toEqual({
      kind: 'session_update',
      hostId: HOST_ID,
      sessionId: 'work-9',
      status: 'awaiting_permission',
      agentId: 'codex',
      model: 'gpt-a',
      effort: 'low',
      permissionCount: 2,
      error: null,
      title: 'Fix build',
      branch: 'bot/fix-build',
      archivedAt: null,
      workPending: true,
      lastTurnEndedAt: 5000,
      lastTurnReason: 'end_turn',
      interrupted: { reason: 'restart', at: 4500 },
      deliveryAt: 6000,
    })
  })

  it('says a session runs each call at its own level only when its computer says so', async () => {
    const read = async (more: Partial<SessionSummary>) => {
      const work = { id: 'work-1', status: 'ready', permissionCount: 0, ...more }
      const answer = await readRemoteBotSessionState({
        call: { kind: 'session_state', hostId: HOST_ID, sessionId: 'work-1' },
        callHost: async () => [work],
      })
      return answer.ok && (answer.data as BotWorkSessionState).outsideTurns
    }
    expect(await read({ botOutsideTurns: true })).toBe(true)
    expect(await read({ botOutsideOnly: true })).toBeUndefined()
  })

  it('forwards now=true and returns ToolDelivery on sendRemoteBotSession (#6061)', async () => {
    const callHost = vi.fn(async () => ({ delivered: 'interrupted' }))
    const answer = await handleBotRemoteCall({
      call: {
        kind: 'send_session',
        hostId: HOST_ID,
        sessionId: 'work-1',
        text: 'Stop and deliver',
        from: { sessionId: 'orch-1', title: 'Orchestrator', report: false },
        now: true,
      },
      hosts: [makeHost([SESSION_SCOPE_FEATURE])],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: async () => ({ hostId: 'home', accessToken: null }),
      callHost,
    })
    expect(callHost).toHaveBeenCalledWith(HOST_ID, 'sessions.toolSend', {
      sessionId: 'work-1',
      text: 'Stop and deliver',
      from: { sessionId: 'orch-1', title: 'Orchestrator', report: false },
      now: true,
    })
    expect(answer).toEqual({ ok: true, data: { delivered: 'interrupted' } })
  })

  it('forwards `from` on dispatch_session and retries without `from` on legacy remote hosts', async () => {
    const from = {
      sessionId: 'chat-1',
      title: 'Issue #6594',
      hostName: 'Home Mac',
      bot: {
        id: 'bot-1',
        name: 'Issue Bot',
        avatar: { kind: 'preset' as const, preset: 'owl' as const, palette: 'indigo' as const },
        level: 'commands' as const,
      },
    }
    const callHost = vi.fn(async () => ({ id: 'remote-sess-1', branch: 'bot/fix' }))
    const ok = await dispatchRemoteBotSession({
      call: makeCall({ from }),
      host: makeHost([SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(ok).toEqual({ ok: true, data: { sessionId: 'remote-sess-1', branch: 'bot/fix' } })
    expect(callHost).toHaveBeenCalledWith(
      HOST_ID,
      'sessions.create',
      expect.objectContaining({ from }),
    )

    // Older remote host rejecting `from` falls back cleanly without `from`.
    const legacyPayloads: Record<string, unknown>[] = []
    const legacyCallHost = vi.fn(async (_hostId: string, _method: string, payload: unknown) => {
      const record = { ...(payload as Record<string, unknown>) }
      legacyPayloads.push(record)
      if ('from' in record) {
        throw { code: 'invalid_params', message: 'from must be a valid session origin' }
      }
      return { id: 'legacy-sess-1', branch: null }
    })
    const fallback = await dispatchRemoteBotSession({
      call: makeCall({ from }),
      host: makeHost([SESSION_SCOPE_FEATURE]),
      callHost: legacyCallHost,
    })
    expect(fallback).toEqual({ ok: true, data: { sessionId: 'legacy-sess-1', branch: null } })
    expect(legacyPayloads).toHaveLength(2)
    expect(legacyPayloads[0]?.from).toEqual(from)
    expect(legacyPayloads[1]?.from).toBeUndefined()

    // What someone else's text opened is never started as if it were the owner's.
    const outside = await dispatchRemoteBotSession({
      call: makeCall({ from: { ...from, outside: true } }),
      host: makeHost([SESSION_SCOPE_FEATURE]),
      callHost: legacyCallHost,
    })
    expect(outside).toMatchObject({
      ok: false,
      message: expect.stringContaining('from must be a valid session origin'),
    })
    expect(legacyPayloads).toHaveLength(3)
  })

  it('reports real worktree status from remote SessionSummary for non-Git and Git projects (#6622)', async () => {
    const plainCallHost = vi.fn(async () => ({
      id: 'remote-plain-1',
      origin: 'bot_work',
      branch: null,
    }))
    const plainRes = await dispatchRemoteBotSession({
      call: makeCall(),
      host: makeHost([SESSION_SCOPE_FEATURE]),
      callHost: plainCallHost,
    })
    expect(plainRes).toEqual({
      ok: true,
      data: { sessionId: 'remote-plain-1', branch: null, worktree: false },
    })

    const gitCallHost = vi.fn(async () => ({
      id: 'remote-git-1',
      origin: 'bot_work',
      branch: 'kettu/remote-fix',
      worktree: {
        path: '/tmp/wt-1',
        branch: 'kettu/remote-fix',
        base: 'dev',
        baseOid: 'a'.repeat(40),
        state: 'copying',
      },
    }))
    const gitRes = await dispatchRemoteBotSession({
      call: makeCall(),
      host: makeHost([SESSION_SCOPE_FEATURE]),
      callHost: gitCallHost,
    })
    expect(gitRes).toEqual({
      ok: true,
      data: {
        sessionId: 'remote-git-1',
        branch: 'kettu/remote-fix',
        worktree: true,
        baseBranch: 'dev',
      },
    })
  })

  it('exposes multi-repo metadata and default worktree hints in listRemoteBotTargets (#7726)', async () => {
    const repoNames = Array.from({ length: 12 }, (_, i) => `svc-${String(i + 1).padStart(2, '0')}`)
    const host: HostStatus = { ...makeHost(), id: 'host-mono', name: 'Mono Box' }
    const callHost = vi.fn(async (_hostId: string, method: string, payload: unknown) => {
      if (method === 'projects.list') {
        return [
          {
            path: '/srv/mono',
            name: 'mono',
            missing: false,
            repositories: [
              { path: '/srv/mono', name: 'mono', source: 'root', git: false },
              ...repoNames.map((name) => ({
                path: `/srv/mono/${name}`,
                name,
                source: 'discovered',
                git: true,
              })),
            ],
          },
          {
            path: '/srv/mono-all',
            name: 'mono-all',
            missing: false,
            repositories: [
              { path: '/srv/mono-all', name: 'mono-all', source: 'root', git: false },
              ...repoNames.map((name) => ({
                path: `/srv/mono-all/${name}`,
                name,
                source: 'discovered',
                git: true,
              })),
            ],
            worktreeRepositories: 'all',
          },
        ]
      }
      if (method === 'projects.worktreeSettings') {
        expect(payload).toEqual({ path: '/srv/mono' })
        return { branchTemplate: 'kettu/{slug}', copy: [], setup: null, waitForSetup: true }
      }
      return []
    })

    const targets = await listRemoteBotTargets({
      hosts: [host],
      openHostIds: new Set([host.id]),
      callHost,
    })
    expect(targets[0]?.projects).toEqual([
      {
        path: '/srv/mono',
        name: 'mono',
        multiRepo: true,
        repositories: repoNames,
        defaultWorktreeRepositories: 'explicit_required',
      },
      {
        path: '/srv/mono-all',
        name: 'mono-all',
        multiRepo: true,
        repositories: repoNames,
        defaultWorktreeRepositories: 'all',
      },
    ])
    // Only /srv/mono (which omitted worktreeRepositories) triggers the fallback settings probe.
    expect(callHost.mock.calls.filter(([, m]) => m === 'projects.worktreeSettings')).toHaveLength(1)
  })

  it('finds existing remote Bot work sessions by (botId, requestId), excludes prior attempts, and preserves bot metadata on session_update (#7705)', async () => {
    const onlineHost = makeHost([SESSION_SCOPE_FEATURE])
    const callHost = vi.fn(async (_hostId: string, method: string) => {
      expect(method).toBe('sessions.list')
      return [
        {
          id: 'remote-old-failed',
          origin: 'bot_work',
          status: 'failed',
          permissionCount: 0,
          branch: 'kettu/old-attempt',
          createdAt: 1000,
          updatedAt: 1100,
          archivedAt: null,
          error: 'Old failure',
          bot: { botId: 'bot-1', role: 'work', requestId: 'req-7705', homeHostId: 'home-1' },
        },
        {
          id: 'remote-newest-closed',
          origin: 'bot_work',
          status: 'closed',
          permissionCount: 0,
          branch: 'kettu/new-attempt',
          createdAt: 2000,
          updatedAt: 2500,
          archivedAt: null,
          lastTurn: { endedAt: 2450, reason: 'end_turn', error: null },
          botDeliveryAt: 2400,
          worktree: { path: 'C:\\worktrees\\new-attempt', base: 'dev', state: 'active' },
          bot: { botId: 'bot-1', role: 'work', requestId: 'req-7705', homeHostId: 'home-1' },
        },
        {
          id: 'remote-other-bot',
          origin: 'bot_work',
          status: 'running',
          permissionCount: 0,
          branch: 'kettu/other',
          createdAt: 3000,
          updatedAt: 3000,
          archivedAt: null,
          bot: { botId: 'bot-2', role: 'work', requestId: 'req-7705', homeHostId: 'home-1' },
        },
      ] as unknown as SessionSummary[]
    })

    const matched = await handleBotRemoteCall({
      call: {
        kind: 'find_request_session',
        hostId: HOST_ID,
        botId: 'bot-1',
        requestId: 'req-7705',
      },
      hosts: [onlineHost],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: async () => ({ hostId: 'home', accessToken: null }),
      callHost,
    })
    expect(matched).toEqual({
      ok: true,
      data: {
        sessionId: 'remote-newest-closed',
        branch: 'kettu/new-attempt',
        worktree: true,
        baseBranch: 'dev',
        createdAt: 2000,
        deliveryAt: 2400,
        state: {
          status: 'closed',
          permissionCount: 0,
          model: null,
          error: null,
          lastTurnEndedAt: 2450,
          lastTurnReason: 'end_turn',
          workPending: false,
        },
      },
    })

    // Excluding both prior session ids reports `{ ok: true, data: null }` while host stays online.
    const noneLeft = await handleBotRemoteCall({
      call: {
        kind: 'find_request_session',
        hostId: HOST_ID,
        botId: 'bot-1',
        requestId: 'req-7705',
        excludeSessionIds: ['remote-old-failed', 'remote-newest-closed'],
      },
      hosts: [onlineHost],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: async () => ({ hostId: 'home', accessToken: null }),
      callHost,
    })
    expect(noneLeft).toEqual({ ok: true, data: null })

    // botRemoteSessionUpdateEvent preserves botId, botRequestId, visibility, createdAt, worktree, and baseBranch.
    const event = botRemoteSessionUpdateEvent(HOST_ID, {
      id: 'remote-newest-closed',
      status: 'running',
      permissionCount: 0,
      title: 'Fix multi-repo',
      branch: 'kettu/new-attempt',
      archivedAt: null,
      createdAt: 2000,
      worktree: { path: 'C:\\worktrees\\new-attempt', base: 'dev', state: 'active' },
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-7705',
        homeHostId: 'home-1',
        visibility: 'project',
      },
    } as unknown as SessionSummary)
    expect(event).toMatchObject({
      kind: 'session_update',
      hostId: HOST_ID,
      sessionId: 'remote-newest-closed',
      botId: 'bot-1',
      botRequestId: 'req-7705',
      visibility: 'project',
      createdAt: 2000,
      worktree: true,
      baseBranch: 'dev',
    })

    const stateRes = await readRemoteBotSessionState({
      call: { kind: 'session_state', hostId: HOST_ID, sessionId: 'remote-newest-closed' },
      host: makeHost([ARCHIVED_SESSIONS_LAZY_FEATURE]),
      callHost: async () => ({
        summary: {
          id: 'remote-newest-closed',
          status: 'ready',
          permissionCount: 0,
          archivedAt: null,
          bot: { botId: 'bot-1', role: 'work', requestId: 'req-7705', visibility: 'project' },
        },
      }),
    })
    expect(stateRes).toMatchObject({
      ok: true,
      data: { status: 'ready', visibility: 'project' },
    })

    // Timeout PortErrors map to `timeout` (not `offline`), and explicit application errors stay `failed`.
    expect(botRemoteErrorAnswer({ code: 'timeout', message: 'Request timed out' })).toEqual({
      ok: false,
      code: 'timeout',
      message: 'Request timed out',
    })
    expect(
      botRemoteErrorAnswer({
        code: 'invalid_params',
        message: 'Target repository unavailable or closed',
      }),
    ).toEqual({
      ok: false,
      code: 'failed',
      message: 'Target repository unavailable or closed',
    })
  })

  it('forwards authorizedRoots when supported and fails closed on older hosts lacking SESSION_AUTHORIZED_ROOT_FEATURE (#8109)', async () => {
    const callHost = vi.fn(async () => ({ id: 'remote-sub-1', branch: null }))
    const subCall = makeCall({
      projectPath: '/srv/app/packages/core',
      extraFolder: true,
      authorizedRoots: ['/srv/app'],
      scope: { level: 'commands', web: true },
      permissionMode: 'full-access',
    })

    // 1. Upgraded remote host advertising SESSION_AUTHORIZED_ROOT_FEATURE receives authorizedRoots.
    const ok = await dispatchRemoteBotSession({
      call: subCall,
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE, SESSION_AUTHORIZED_ROOT_FEATURE]),
      callHost,
    })
    expect(ok).toEqual({ ok: true, data: { sessionId: 'remote-sub-1', branch: null } })
    expect(callHost).toHaveBeenCalledWith(
      subCall.hostId,
      'sessions.create',
      expect.objectContaining({
        projectPath: '/srv/app/packages/core',
        registerProject: false,
        authorizedRoots: ['/srv/app'],
      }),
    )

    // 2. Older remote host lacking SESSION_AUTHORIZED_ROOT_FEATURE fails closed WITHOUT calling
    //    sessions.create, even when it has SESSION_SCOPE_FEATURE and owner permissionMode is full-access.
    callHost.mockClear()
    const olderHost = await dispatchRemoteBotSession({
      call: subCall,
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE]),
      callHost,
    })
    expect(olderHost.ok).toBe(false)
    if (!olderHost.ok) {
      expect(olderHost.code).toBe('failed')
      expect(olderHost.message).toMatch(/upgrade kettu/i)
      expect(olderHost.message).toContain('Linux Build Box')
    }
    expect(callHost).not.toHaveBeenCalled()

    // 3. Empty authorizedRoots array fails closed immediately without calling sessions.create.
    const emptyRoots = await dispatchRemoteBotSession({
      call: makeCall({
        projectPath: '/srv/app/sub',
        extraFolder: true,
        authorizedRoots: [],
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE, SESSION_AUTHORIZED_ROOT_FEATURE]),
      callHost,
    })
    expect(emptyRoots.ok).toBe(false)
    expect(callHost).not.toHaveBeenCalled()

    // 4. Remote host rejecting symlink escape with `forbidden` surfaces the authorization error
    //    verbatim without misclassifying as offline or scope mismatch.
    const rejectEscape = vi.fn(async () => {
      throw new PortRequestError({
        code: 'forbidden',
        message: 'Path "/srv/app/escape" resolves outside the authorized root.',
      })
    })
    const escaped = await dispatchRemoteBotSession({
      call: makeCall({
        projectPath: '/srv/app/escape',
        extraFolder: true,
        authorizedRoots: ['/srv/app'],
      }),
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE, SESSION_AUTHORIZED_ROOT_FEATURE]),
      callHost: rejectEscape,
    })
    expect(escaped).toEqual({
      ok: false,
      code: 'failed',
      message: 'Path "/srv/app/escape" resolves outside the authorized root.',
    })

    // 5. Never strips authorizedRoots when retrying without `from`, and reports upgrade-required
    //    if a remote host rejects authorizedRoots with invalid_params.
    const rejectRoots = vi.fn(async () => {
      throw new PortRequestError({
        code: 'invalid_params',
        message: 'authorizedRoots is not supported',
      })
    })
    const rejectedParam = await dispatchRemoteBotSession({
      call: subCall,
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE, SESSION_AUTHORIZED_ROOT_FEATURE]),
      callHost: rejectRoots,
    })
    expect(rejectRoots).toHaveBeenCalledTimes(1)
    expect(rejectedParam.ok).toBe(false)
    if (!rejectedParam.ok) {
      expect(rejectedParam.code).toBe('failed')
      expect(rejectedParam.message).toMatch(/upgrade kettu/i)
    }

    const retryFrom = vi
      .fn()
      .mockRejectedValueOnce(
        new PortRequestError({ code: 'invalid_params', message: 'from is invalid' }),
      )
      .mockResolvedValueOnce({ id: 'remote-sub-2', branch: null })
    const retried = await dispatchRemoteBotSession({
      call: {
        ...subCall,
        from: { sessionId: 'main-1', title: 'Ops' },
      },
      host: makeHost([LOAD_FEATURE, SESSION_SCOPE_FEATURE, SESSION_AUTHORIZED_ROOT_FEATURE]),
      callHost: retryFrom,
    })
    expect(retried).toEqual({ ok: true, data: { sessionId: 'remote-sub-2', branch: null } })
    expect(retryFrom).toHaveBeenCalledTimes(2)
    expect(retryFrom.mock.calls[1]?.[2]).toMatchObject({
      authorizedRoots: ['/srv/app'],
    })
  })

  it('uses lazy archived RPCs for find_request_session, session_state, and list_targets when supported and fails closed on malformed or truncated probes (#8130)', async () => {
    const lazyHost = makeHost([SESSION_SCOPE_FEATURE, ARCHIVED_SESSIONS_LAZY_FEATURE])
    const legacyHost = makeHost([SESSION_SCOPE_FEATURE])
    const accountContext = async (): Promise<BotAccountContextData> => ({
      hostId: 'home',
      accessToken: null,
    })

    // 1. listRemoteBotTargets passes excludeArchived: true for hosts advertising lazy archived support.
    const discoveryCalls: Array<{ method: string; payload: unknown }> = []
    await listRemoteBotTargets({
      hosts: [lazyHost],
      openHostIds: new Set([HOST_ID]),
      callHost: async (_hostId, method, payload) => {
        discoveryCalls.push({ method, payload })
        if (method === 'projects.list') return []
        if (method === 'agents.list') return []
        if (method === 'sessions.list') return []
        return null
      },
    })
    expect(discoveryCalls.find((c) => c.method === 'sessions.list')?.payload).toEqual({
      excludeArchived: true,
    })

    // 2. find_request_session matches active sessions via excludeArchived: true without touching archives.
    const activeOnlyCalls: string[] = []
    const activeRes = await handleBotRemoteCall({
      call: {
        kind: 'find_request_session',
        hostId: HOST_ID,
        botId: 'bot-1',
        requestId: 'req-active',
      },
      hosts: [lazyHost],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: accountContext,
      callHost: async (_hostId, method, payload) => {
        activeOnlyCalls.push(method)
        expect(method).toBe('sessions.list')
        expect(payload).toEqual({ excludeArchived: true })
        return [
          {
            id: 'remote-active-1',
            origin: 'bot_work',
            status: 'running',
            permissionCount: 0,
            branch: 'kettu/active',
            createdAt: 1000,
            updatedAt: 1100,
            archivedAt: null,
            bot: { botId: 'bot-1', role: 'work', requestId: 'req-active', homeHostId: 'home' },
          },
        ] as unknown as SessionSummary[]
      },
    })
    expect(activeRes).toMatchObject({
      ok: true,
      data: { sessionId: 'remote-active-1', branch: 'kettu/active' },
    })
    expect(activeOnlyCalls).toEqual(['sessions.list'])

    // 3. When no active match exists and archivedStats shows 0 archived work sessions for this Bot,
    //    returns { ok: true, data: null } without paginating sessions.listArchived.
    const zeroArchiveCalls: string[] = []
    const zeroArchiveRes = await handleBotRemoteCall({
      call: {
        kind: 'find_request_session',
        hostId: HOST_ID,
        botId: 'bot-1',
        requestId: 'req-none',
      },
      hosts: [lazyHost],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: accountContext,
      callHost: async (_hostId, method) => {
        zeroArchiveCalls.push(method)
        if (method === 'sessions.list') return []
        if (method === 'sessions.archivedStats') {
          return {
            total: 5000,
            topLevel: 4900,
            lastUserStartedAt: 100,
            byProject: {},
            byProjectTopLevel: {},
            byBot: { 'other-bot': { mainChats: 1, workSessions: 20 } },
          }
        }
        throw new Error(`Unexpected RPC ${method}`)
      },
    })
    expect(zeroArchiveRes).toEqual({ ok: true, data: null })
    expect(zeroArchiveCalls).toEqual(['sessions.list', 'sessions.archivedStats'])

    // 4. When archivedStats reports archived work for this Bot, paginates sessions.listArchived
    //    and locates an archived match while honoring excludeSessionIds.
    const pagedCalls: Array<{ method: string; payload: unknown }> = []
    const archivedMatchRes = await handleBotRemoteCall({
      call: {
        kind: 'find_request_session',
        hostId: HOST_ID,
        botId: 'bot-1',
        requestId: 'req-archived',
        excludeSessionIds: ['remote-excluded'],
      },
      hosts: [lazyHost],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: accountContext,
      callHost: async (_hostId, method, payload) => {
        pagedCalls.push({ method, payload })
        if (method === 'sessions.list') return []
        if (method === 'sessions.archivedStats') {
          return {
            total: 3,
            topLevel: 3,
            lastUserStartedAt: null,
            byProject: {},
            byProjectTopLevel: {},
            byBot: { 'bot-1': { mainChats: 0, workSessions: 2 } },
          }
        }
        if (method === 'sessions.listArchived') {
          const cursor = (payload as { cursor?: string }).cursor
          if (!cursor) {
            return {
              items: [
                {
                  summary: {
                    id: 'remote-excluded',
                    origin: 'bot_work',
                    status: 'failed',
                    permissionCount: 0,
                    branch: 'kettu/old',
                    createdAt: 1000,
                    updatedAt: 1500,
                    archivedAt: 1600,
                    bot: {
                      botId: 'bot-1',
                      role: 'work',
                      requestId: 'req-archived',
                      homeHostId: 'home',
                    },
                  },
                  parentTitle: null,
                  subSessionCount: 0,
                },
              ],
              nextCursor: '1500:remote-excluded',
              total: 2,
              totalArchived: 2,
              projectFacets: [],
              agentFacets: [],
            }
          }
          return {
            items: [
              {
                summary: {
                  id: 'remote-archived-2',
                  origin: 'bot_work',
                  status: 'closed',
                  permissionCount: 0,
                  branch: 'kettu/archived-2',
                  createdAt: 2000,
                  updatedAt: 2100,
                  archivedAt: 2200,
                  lastTurn: { endedAt: 2050, reason: 'end_turn', error: null },
                  bot: {
                    botId: 'bot-1',
                    role: 'work',
                    requestId: 'req-archived',
                    homeHostId: 'home',
                  },
                },
                parentTitle: null,
                subSessionCount: 0,
              },
            ],
            nextCursor: null,
            total: 2,
            totalArchived: 2,
            projectFacets: [],
            agentFacets: [],
          }
        }
        throw new Error(`Unexpected RPC ${method}`)
      },
    })
    expect(archivedMatchRes).toMatchObject({
      ok: true,
      data: {
        sessionId: 'remote-archived-2',
        branch: 'kettu/archived-2',
        state: { status: 'closed', archivedAt: 2200 },
      },
    })
    expect(pagedCalls.filter((c) => c.method === 'sessions.listArchived')).toHaveLength(2)

    // 5. Looping cursor or malformed sessions.list response fails closed (code: 'failed'), never not_found.
    const loopingRes = await handleBotRemoteCall({
      call: {
        kind: 'find_request_session',
        hostId: HOST_ID,
        botId: 'bot-1',
        requestId: 'req-loop',
      },
      hosts: [lazyHost],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: accountContext,
      callHost: async (_hostId, method) => {
        if (method === 'sessions.list') return []
        if (method === 'sessions.archivedStats') {
          return {
            total: 2,
            topLevel: 2,
            lastUserStartedAt: null,
            byProject: {},
            byProjectTopLevel: {},
            byBot: { 'bot-1': { mainChats: 0, workSessions: 2 } },
          }
        }
        return {
          items: [],
          nextCursor: '100:stuck',
          total: 2,
          totalArchived: 2,
          projectFacets: [],
          agentFacets: [],
        }
      },
    })
    expect(loopingRes).toMatchObject({
      ok: false,
      code: 'failed',
      message: expect.stringContaining('cursor'),
    })

    const malformedLegacy = await handleBotRemoteCall({
      call: {
        kind: 'find_request_session',
        hostId: HOST_ID,
        botId: 'bot-1',
        requestId: 'req-bad',
      },
      hosts: [legacyHost],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: accountContext,
      callHost: async () => ({ notAnArray: true }),
    })
    expect(malformedLegacy).toMatchObject({
      ok: false,
      code: 'failed',
      message: expect.stringContaining('Invalid sessions.list'),
    })

    // 6. session_state uses single-session sessions.summary on hosts advertising lazy archived support.
    const summaryCall = vi.fn(async (_hostId: string, method: string, payload: unknown) => {
      expect(method).toBe('sessions.summary')
      expect(payload).toEqual({ sessionId: 'remote-work-9' })
      return {
        summary: {
          id: 'remote-work-9',
          status: 'running',
          permissionCount: 0,
          archivedAt: null,
          workPending: false,
          lastTurn: null,
        },
      }
    })
    const stateRes = await handleBotRemoteCall({
      call: {
        kind: 'session_state',
        hostId: HOST_ID,
        sessionId: 'remote-work-9',
      },
      hosts: [lazyHost],
      openHostIds: new Set([HOST_ID]),
      getAccountContext: accountContext,
      callHost: summaryCall,
    })
    expect(stateRes).toEqual({
      ok: true,
      data: {
        status: 'running',
        permissionCount: 0,
        model: null,
        error: null,
        lastTurnEndedAt: null,
        lastTurnReason: null,
        workPending: false,
      },
    })
  })
})

describe('the reply of work on another computer', () => {
  const user = (id: string) => ({ kind: 'user', id, content: [{ type: 'text', text: 'Go on' }] })
  const agent = (id: string, markdown: string) => ({ kind: 'agent', id, markdown, attachments: [] })
  const end = (id: string) => ({ kind: 'turn_end', id, stopReason: 'end_turn', durationMs: 1 })
  const first = [user('u1'), agent('a1', 'First reply'), end('e1')]

  it.each([
    ['its latest turn', [...first, user('u2'), agent('a2', 'Second'), end('e2')], 'Second'],
    ['nothing at all', [...first, user('u2'), agent('a2', '\n'), end('e2')], { empty: true }],
    ['work without words', [...first, user('u2'), { kind: 'tool', id: 't2' }, end('e2')], null],
    ['the turn that ended', [...first, user('u2'), { kind: 'tool', id: 't2' }], 'First reply'],
  ])('is that of %s', async (_what, entries, data) => {
    const call = { kind: 'read_session_reply', hostId: 'far', sessionId: 'work-1' } as const
    const answer = await readRemoteBotSessionReply({ call, callHost: async () => ({ entries }) })
    expect(answer).toEqual({ ok: true, data })
  })
})

describe('Bot remote dispatch on-demand SSH wake', () => {
  const standbyHost: HostStatus = {
    id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    publicKey: 'pub-a',
    name: 'CloudSandbox',
    platform: 'linux',
    version: '0.1.90',
    addresses: [],
    deviceName: 'Mac',
    addedAt: 1,
    lastOnlineAt: null,
    removed: false,
    ssh: { target: 'dev@sandbox', port: 47821, startup: 'on_demand' },
    connection: { state: 'offline', sshPaused: 'idle' },
  }
  const accountContext = async () => ({
    hostId: 'local',
    accessToken: null,
    webhookRoute: null,
    webhookUnavailable: null,
  })

  it('marks standby hosts onDemand on list_targets, skips wake on session_state, and wakes on explicit sends', async () => {
    const ensureHostOnline = vi.fn(async () => true)
    const callHost = vi.fn(async (_hostId: string, method: string) => {
      if (method === 'sessions.toolSend') return { delivered: 'sent' }
      return null
    })

    const listed = await handleBotRemoteCall({
      call: { kind: 'list_targets' },
      hosts: [standbyHost],
      openHostIds: new Set(),
      getAccountContext: accountContext,
      callHost,
      ensureHostOnline,
    })
    expect(listed.ok).toBe(true)
    expect(ensureHostOnline).not.toHaveBeenCalled()
    if (listed.ok) {
      expect(listed.data).toEqual([
        expect.objectContaining({ hostId: standbyHost.id, online: false, onDemand: true }),
      ])
    }

    const polled = await handleBotRemoteCall({
      call: { kind: 'session_state', hostId: standbyHost.id, sessionId: 'work-1' },
      hosts: [standbyHost],
      openHostIds: new Set(),
      getAccountContext: accountContext,
      callHost,
      ensureHostOnline,
    })
    expect(polled).toMatchObject({ ok: false, code: 'offline' })
    expect(ensureHostOnline).not.toHaveBeenCalled()

    const sent = await handleBotRemoteCall({
      call: {
        kind: 'send_session',
        hostId: standbyHost.id,
        sessionId: 'work-1',
        text: 'hello',
      },
      hosts: [standbyHost],
      openHostIds: new Set(),
      getAccountContext: accountContext,
      callHost,
      ensureHostOnline,
    })
    expect(ensureHostOnline).toHaveBeenCalledWith(standbyHost.id)
    expect(sent).toEqual({ ok: true, data: { delivered: 'sent' } })
  })

  it('filters relocated former-host stubs from list_remote_bots responses (#14116)', async () => {
    const host = makeHost()
    const liveBot = { id: 'bot-live', name: 'Live', handle: 'live' }
    const relocatedStub = {
      id: 'bot-stub',
      name: 'Relocated',
      handle: 'relocated',
      paused: true,
      relocatedTo: { hostId: 'host-a', hostName: 'Host A', at: 10 },
    }
    const res = await handleBotRemoteCall({
      call: { kind: 'list_remote_bots' },
      hosts: [host],
      openHostIds: new Set([host.id]),
      getAccountContext: accountContext,
      callHost: async (_hostId, method) =>
        method === 'bots.list' ? { bots: [liveBot, relocatedStub], requests: [] } : null,
    })
    expect(res).toEqual({
      ok: true,
      data: [
        {
          hostId: host.id,
          hostName: host.name,
          platform: host.platform,
          online: true,
          bots: [liveBot],
        },
      ],
    })
  })
})

// 主进程通用跨机调度桥（host-bridge）单元测试：
// 验证已配对主机列表发现、10 种跨主机操作路由、以及对旧版目标机的向后兼容降级。

import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus, Project, SessionSummary } from '@shared/agent-host'
import type { RemoteSessionInspect } from '@shared/host-dispatch'
import { PortRequestError } from '@shared/port-rpc'
import { sendRemoteBotSession } from './bot-remote-dispatch'
import type { HostBridgeCall } from '@shared/host-dispatch'
import type { HostStatus } from '@shared/remote/hosts'
import type { SessionSnapshot } from '@shared/thread'
import {
  handleHostBridgeCall,
  listBridgeTargets,
  REMOTE_HOST_DISCOVERY_TIMEOUT_MS,
} from './host-bridge'

function makeHost(overrides: Partial<HostStatus> & { id: string }): HostStatus {
  return {
    name: overrides.name ?? overrides.id,
    platform: overrides.platform ?? 'linux',
    connection: overrides.connection ?? { state: 'connected' },
    ...overrides,
  } as unknown as HostStatus
}

describe('main host-bridge', () => {
  it.each([
    'Stream 3 is closed',
    'WebSocket closed',
    'Host "Office Linux" is offline.',
    'Peer disconnected',
  ])('classifies an interrupted attachment upload as offline: %s', async (message) => {
    const answer = await handleHostBridgeCall({
      hosts: [makeHost({ id: 'box' })],
      openHostIds: new Set(['box']),
      call: {
        kind: 'upload_attachment',
        hostId: 'box',
        source: { name: 'note.txt', mimeType: 'text/plain', dataBase64: 'YQ==' },
      },
      callHost: async () => {
        throw new PortRequestError({ code: 'unavailable', message })
      },
    })
    expect(answer).toMatchObject({ ok: false, code: 'offline', remoteCode: 'unavailable' })
  })

  it('does not mark a connected host offline for an unavailable attachment store', async () => {
    const answer = await handleHostBridgeCall({
      hosts: [makeHost({ id: 'box' })],
      openHostIds: new Set(['box']),
      call: {
        kind: 'upload_attachment',
        hostId: 'box',
        source: { name: 'note.txt', mimeType: 'text/plain', dataBase64: 'YQ==' },
      },
      callHost: async () => {
        throw new PortRequestError({ code: 'unavailable', message: 'Storage unavailable' })
      },
    })
    expect(answer).toMatchObject({ ok: false, code: 'failed' })
  })

  it('explains attachment incompatibility without retrying as plain text', async () => {
    const call = {
      kind: 'send_session' as const,
      hostId: 'old',
      sessionId: 'work',
      text: [{ type: 'text' as const, text: 'See file' }],
    }
    const callHost = vi.fn(async () => {
      throw new PortRequestError({ code: 'invalid_params', message: 'text must be a string' })
    })
    const params = {
      call,
      callHost,
      hosts: [makeHost({ id: 'old' })],
      openHostIds: new Set(['old']),
    }
    for (const answer of [await handleHostBridgeCall(params), await sendRemoteBotSession(params)]) {
      expect(answer).toMatchObject({
        ok: false,
        message: expect.stringMatching(/newer.*attachments/),
      })
    }
    expect(callHost).toHaveBeenCalledTimes(2)
    const from = {
      sessionId: 'origin',
      title: 'Origin',
      bot: { id: 'bot', name: 'Bot', level: 'read' as const },
    }
    const answer = await handleHostBridgeCall({ ...params, call: { ...call, from, now: true } })
    expect(answer).toMatchObject({
      ok: false,
      code: 'invalid',
      message: expect.stringMatching(/newer.*attachments/),
    })
    expect(callHost).toHaveBeenCalledTimes(3)
  })

  it('keeps the remote validation message for an invalid attachment ID', async () => {
    const error = { code: 'invalid_params', message: 'Invalid attachment ID' } as const
    const result = await handleHostBridgeCall({
      call: {
        kind: 'send_session',
        hostId: 'box',
        sessionId: 's',
        text: [{ type: 'text', text: 'Check' }],
      },
      hosts: [makeHost({ id: 'box' })],
      openHostIds: new Set(['box']),
      callHost: async () => {
        throw new PortRequestError(error)
      },
    })
    expect(result).toMatchObject({
      code: 'invalid',
      remoteCode: error.code,
      message: error.message,
    })
  })

  it('lists paired hosts transparently with projects, agents, load, and offline status while excluding removed/other-account hosts', async () => {
    const hosts: HostStatus[] = [
      makeHost({ id: 'host-online', name: 'Office Linux', platform: 'linux' }),
      makeHost({
        id: 'host-offline',
        name: 'Home Mac',
        platform: 'darwin',
        connection: { state: 'offline' },
      }),
      makeHost({ id: 'host-removed', name: 'Old PC', removed: true }),
      makeHost({
        id: 'host-other',
        name: 'Other User',
        connection: { state: 'stopped', reason: 'other_account' },
      }),
    ]
    const projects: Project[] = [
      { path: '/srv/api', name: 'api', missing: false } as Project,
      { path: '/srv/archived', name: 'archived', missing: false, archivedAt: 100 } as Project,
      { path: '/srv/gone', name: 'gone', missing: true } as Project,
    ]
    const agents = [
      {
        id: 'claude-code',
        name: 'Claude Code',
        harnessId: 'claude-code',
        harnessName: 'Claude Code',
        signIn: 'signed_in',
      },
      {
        id: 'codex',
        name: 'Codex',
        harnessId: 'codex',
        harnessName: 'Codex',
        disabled: true,
      },
    ] as unknown as AgentStatus[]
    const sessions: SessionSummary[] = [
      { id: 's1', status: 'running' } as SessionSummary,
      { id: 's2', status: 'ready' } as SessionSummary,
    ]

    const targets = await listBridgeTargets({
      hosts,
      openHostIds: new Set(['host-online']),
      callHost: async (_hostId, method) => {
        if (method === 'projects.list') return projects
        if (method === 'agents.list') return agents
        if (method === 'sessions.list') return sessions
        return null
      },
    })

    expect(targets).toHaveLength(2)
    expect(targets[0]).toMatchObject({
      hostId: 'host-online',
      name: 'Office Linux',
      online: true,
      self: false,
      projects: [{ path: '/srv/api', name: 'api' }],
      load: { workingSessions: 1 },
    })
    expect(targets[0]!.agents.map((a) => a.id)).toEqual(['claude-code'])
    expect(targets[1]).toMatchObject({
      hostId: 'host-offline',
      name: 'Home Mac',
      online: false,
      projects: [],
      agents: [],
    })
  })

  it('names the paired hosts without asking any of them', async () => {
    const callHost = vi.fn(async () => null)
    const answer = await handleHostBridgeCall({
      call: { kind: 'list_targets', hostsOnly: true },
      hosts: [
        makeHost({ id: 'host-online', name: 'Office Linux', platform: 'linux' }),
        makeHost({ id: 'host-offline', name: 'Home Mac', connection: { state: 'offline' } }),
        makeHost({ id: 'host-removed', name: 'Old PC', removed: true }),
      ],
      openHostIds: new Set(['host-online']),
      callHost,
    })
    expect(answer).toMatchObject({
      ok: true,
      data: [
        { hostId: 'host-online', name: 'Office Linux', online: true },
        { hostId: 'host-offline', name: 'Home Mac', online: false },
      ],
    })
    expect(callHost).not.toHaveBeenCalled()
  })

  it('lists a host’s roles, and tells a host too old to answer from one without any (#8623)', async () => {
    const ask = (callHost: () => Promise<unknown>) =>
      handleHostBridgeCall({
        call: { kind: 'list_roles', hostId: 'mini' },
        hosts: [makeHost({ id: 'mini', name: 'Mini' })],
        openHostIds: new Set(['mini']),
        callHost,
      })
    expect(await ask(async () => ({ roles: [] }))).toEqual({ ok: true, data: [] })
    const old = await ask(async () => {
      throw new PortRequestError({ code: 'unknown_method', message: 'Unknown method' })
    })
    expect(old).toEqual({ ok: true, data: null })
  })

  it('degrades gracefully when calling an older target host that lacks the new tool RPCs', async () => {
    const hosts: HostStatus[] = [makeHost({ id: 'old-host', name: 'Legacy Host' })]
    const openHostIds = new Set(['old-host'])
    const calls: { method: string; payload: unknown }[] = []

    const legacySnapshot: SessionSnapshot = {
      session: {
        id: 'sess-1',
        agentId: 'claude-code',
        projectPath: '/srv/app',
        acpSessionId: null,
        status: 'ready',
        title: 'Legacy Session',
        config: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            value: 'bypassPermissions',
            choices: [{ value: 'bypassPermissions', name: 'Full access' }],
          },
        ],
        commands: [],
        usage: null,
        error: null,
        turnStartedAt: null,
        turnStartUsed: null,
        createdAt: 1,
        updatedAt: 2,
        parentId: null,
        origin: 'user',
        subagent: null,
        routine: null,
        queue: [],
        queuePaused: false,
      },
      entries: [
        { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Check tests' }] },
        { kind: 'agent', id: 'a1', markdown: 'All green!', attachments: [], streaming: false },
      ],
    } as unknown as SessionSnapshot

    const callHost = vi.fn(async (_hostId: string, method: string, payload: unknown) => {
      calls.push({ method, payload })
      if (
        method === 'sessions.toolCatalog' ||
        method === 'sessions.toolInspect' ||
        method === 'sessions.toolHistory' ||
        method === 'sessions.toolSend' ||
        method === 'sessions.toolStop'
      ) {
        throw new PortRequestError({ code: 'unknown_method', message: `Unknown method ${method}` })
      }
      if (method === 'agents.list') {
        return [
          {
            id: 'claude-code',
            name: 'Claude Code',
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            signIn: 'signed_in',
          },
        ]
      }
      if (method === 'sessions.snapshot') return legacySnapshot
      if (method === 'sessions.queue') return undefined
      if (method === 'sessions.cancel') return undefined
      if (method === 'sessions.create') {
        const body = payload as Record<string, unknown>
        if ('from' in body || 'remoteStartedBy' in body) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: 'unknown field remoteStartedBy',
          })
        }
        return { id: 'created-legacy', title: 'Legacy' }
      }
      return undefined
    })

    const run = (call: Parameters<typeof handleHostBridgeCall>[0]['call']) =>
      handleHostBridgeCall({ hosts, openHostIds, callHost, call })

    // 1. list_agents 降级到 agents.list
    const catalog = await run({ kind: 'list_agents', hostId: 'old-host' })
    expect(catalog.ok).toBe(true)
    if (catalog.ok) {
      expect((catalog.data as { agents: { id: string }[] }).agents[0]?.id).toBe('claude-code')
    }

    // 2. inspect_session 降级到 sessions.snapshot
    const inspected = await run({
      kind: 'inspect_session',
      hostId: 'old-host',
      sessionId: 'sess-1',
    })
    expect(inspected.ok).toBe(true)
    if (inspected.ok) {
      expect(inspected.data).toMatchObject({
        lastReply: 'All green!',
        mode: { id: 'bypassPermissions', name: 'Full access' },
      })
      // A snapshot does not say whether the session is pinned, so neither does this.
      expect((inspected.data as RemoteSessionInspect).summary).not.toHaveProperty('pinnedAt')
    }

    // 3. read_history 降级到 sessions.snapshot
    const history = await run({
      kind: 'read_history',
      hostId: 'old-host',
      sessionId: 'sess-1',
    })
    expect(history.ok).toBe(true)
    if (history.ok) {
      expect((history.data as { text: string }[])[0]?.text).toContain('All green!')
    }

    // 4. send_session 降级到 sessions.queue
    const sent = await run({
      kind: 'send_session',
      hostId: 'old-host',
      sessionId: 'sess-1',
      text: 'follow up',
      now: true,
    })
    expect(sent.ok).toBe(true)
    if (sent.ok) {
      expect(sent.data).toMatchObject({ delivered: 'queued' })
    }

    // 5. stop_session 降级到 sessions.cancel
    const stopped = await run({
      kind: 'stop_session',
      hostId: 'old-host',
      sessionId: 'sess-1',
      cascade: true,
    })
    expect(stopped.ok).toBe(true)
    if (stopped.ok) {
      expect(stopped.data).toMatchObject({ stoppedTurn: true })
    }

    // 6. create_session 剥离旧版不认识的 from / remoteStartedBy 后重试成功
    const created = await run({
      kind: 'create_session',
      hostId: 'old-host',
      params: {
        agentId: 'claude-code',
        projectPath: '/srv/app',
        prompt: [{ type: 'text', text: 'hello' }],
        permissionMode: 'ask',
        from: { sessionId: 's0', title: 'Origin', hostId: 'h0', hostName: 'Mac' },
        remoteStartedBy: { hostId: 'h0', hostName: 'Mac', sessionId: 's0' },
      },
    })
    expect(created.ok).toBe(true)
    expect(calls.filter((c) => c.method === 'sessions.create')).toHaveLength(2)
    // 重试时权限级别必须保留。
    expect(calls.filter((c) => c.method === 'sessions.create')[1]?.payload).toMatchObject({
      permissionMode: 'ask',
    })

    // 7. 目标主机离线直接返回 offline 错误
    const offline = await handleHostBridgeCall({
      hosts,
      openHostIds: new Set(),
      callHost,
      call: { kind: 'list_sessions', hostId: 'old-host' },
    })
    expect(offline.ok).toBe(false)
    if (!offline.ok) expect(offline.code).toBe('offline')
  })

  it('路由 mark_session_read 到 sessions.toolMarkRead，透传 conflict，并对旧版主机执行安全降级', async () => {
    const hosts: HostStatus[] = [
      makeHost({ id: 'new-host', name: 'New Host', platform: 'linux' }),
      makeHost({ id: 'old-host', name: 'Old Host', platform: 'linux' }),
    ]
    const openHostIds = new Set(['new-host', 'old-host'])
    const markedUnreadCalls: unknown[] = []

    const callHost = vi.fn(async (hostId: string, method: string, payload: unknown) => {
      if (hostId === 'new-host' && method === 'sessions.toolMarkRead') {
        const { sessionId } = payload as { sessionId: string }
        if (sessionId === 'waiting-1') {
          throw new PortRequestError({ code: 'conflict', message: 'waiting for permission' })
        }
        return { cleared: true, attention: 'none', when: 'now' }
      }
      if (hostId === 'old-host' && method === 'sessions.toolMarkRead') {
        throw new PortRequestError({
          code: 'unknown_method',
          message: 'Unknown method sessions.toolMarkRead',
        })
      }
      if (hostId === 'old-host' && method === 'sessions.list') {
        return [
          {
            id: 'old-unread',
            title: 'Unread',
            origin: 'user',
            status: 'ready',
            attention: 'unread',
            permissionCount: 0,
          },
          {
            id: 'old-read',
            title: 'Read',
            origin: 'user',
            status: 'ready',
            attention: 'none',
            permissionCount: 0,
          },
          {
            id: 'old-waiting',
            title: 'Waiting',
            origin: 'user',
            status: 'awaiting_permission',
            attention: 'permission',
            permissionCount: 1,
          },
          {
            id: 'old-error',
            title: 'Errored',
            origin: 'user',
            status: 'failed',
            attention: 'error',
            permissionCount: 0,
          },
          {
            id: 'old-bot-main',
            title: 'Bot',
            origin: 'bot_main',
            status: 'ready',
            attention: 'unread',
            permissionCount: 0,
          },
        ]
      }
      if (hostId === 'old-host' && method === 'sessions.markUnread') {
        markedUnreadCalls.push(payload)
        return undefined
      }
      return undefined
    })

    const run = (hostId: string, sessionId: string) =>
      handleHostBridgeCall({
        hosts,
        openHostIds,
        callHost,
        call: { kind: 'mark_session_read', hostId, sessionId },
      })

    // 新版主机走 sessions.toolMarkRead 并正确透传 conflict。
    expect(await run('new-host', 'sess-1')).toEqual({
      ok: true,
      data: { cleared: true, attention: 'none', when: 'now' },
    })
    expect(await run('new-host', 'waiting-1')).toEqual({
      ok: false,
      code: 'conflict',
      message: 'waiting for permission',
      remoteCode: 'conflict',
    })

    // 旧版主机：仅对 unread 调用 sessions.markUnread(false)，已读幂等，待审批/错误/bot_main 均被安全拦截。
    expect(await run('old-host', 'old-unread')).toEqual({
      ok: true,
      data: { cleared: true, attention: 'none', when: 'now' },
    })
    expect(await run('old-host', 'old-read')).toEqual({
      ok: true,
      data: { cleared: false, attention: 'none', when: 'now' },
    })
    const oldWaiting = await run('old-host', 'old-waiting')
    expect(oldWaiting.ok).toBe(false)
    if (!oldWaiting.ok) expect(oldWaiting.code).toBe('conflict')

    const oldError = await run('old-host', 'old-error')
    expect(oldError.ok).toBe(false)
    if (!oldError.ok) expect(oldError.code).toBe('failed')

    const oldBotMain = await run('old-host', 'old-bot-main')
    expect(oldBotMain.ok).toBe(false)
    if (!oldBotMain.ok) expect(oldBotMain.code).toBe('failed')

    const oldMissing = await run('old-host', 'does-not-exist')
    expect(oldMissing.ok).toBe(false)
    if (!oldMissing.ok) expect(oldMissing.code).toBe('not_found')

    expect(markedUnreadCalls).toEqual([{ sessionId: 'old-unread', unread: false }])
  })

  it('路由 unarchive_session 到 sessions.unarchive，支持幂等、保护 bot_main 并兼容旧版主机降级 (#4647)', async () => {
    const hosts: HostStatus[] = [
      makeHost({ id: 'new-host', name: 'New Host', platform: 'linux' }),
      makeHost({ id: 'old-host', name: 'Old Host', platform: 'linux' }),
    ]
    const openHostIds = new Set(['new-host', 'old-host'])
    const unarchiveCalls: { hostId: string; sessionId: string }[] = []

    const newSummaries: Record<
      string,
      {
        id: string
        origin: string
        parentId: string | null
        archivedAt: number | null
      }
    > = {
      'arch-1': { id: 'arch-1', origin: 'user', parentId: null, archivedAt: 100 },
      'active-1': { id: 'active-1', origin: 'user', parentId: null, archivedAt: null },
      'bot-main-arch': { id: 'bot-main-arch', origin: 'bot_main', parentId: null, archivedAt: 100 },
      'child-under-bot-main': {
        id: 'child-under-bot-main',
        origin: 'bot_work',
        parentId: 'bot-main-arch',
        archivedAt: null,
      },
      'child-under-user': {
        id: 'child-under-user',
        origin: 'user',
        parentId: 'arch-1',
        archivedAt: null,
      },
      'sub-1': { id: 'sub-1', origin: 'subagent', parentId: 'active-1', archivedAt: 100 },
    }

    const callHost = vi.fn(async (hostId: string, method: string, payload: unknown) => {
      if (hostId === 'new-host' && method === 'sessions.toolInspect') {
        const { sessionId } = payload as { sessionId: string }
        const found = newSummaries[sessionId]
        if (!found) {
          throw new PortRequestError({
            code: 'not_found',
            message: `Session ${sessionId} not found.`,
          })
        }
        return {
          summary: found,
          lastReply: null,
          mode: null,
          choices: { model: null, effort: null },
          held: false,
        }
      }
      if (hostId === 'old-host' && method === 'sessions.toolInspect') {
        throw new PortRequestError({
          code: 'unknown_method',
          message: 'Unknown method sessions.toolInspect',
        })
      }
      if (hostId === 'old-host' && method === 'sessions.list') {
        return [
          { id: 'old-arch', origin: 'user', parentId: null, archivedAt: 200 },
          { id: 'old-active', origin: 'user', parentId: null, archivedAt: null },
          { id: 'old-bot-main', origin: 'bot_main', parentId: null, archivedAt: 200 },
        ]
      }
      if (method === 'sessions.unarchive') {
        const { sessionId } = payload as { sessionId: string }
        if (sessionId === 'old-missing' || (hostId === 'new-host' && !newSummaries[sessionId])) {
          throw new PortRequestError({ code: 'not_found', message: 'Session not found' })
        }
        unarchiveCalls.push({ hostId, sessionId })
        return undefined
      }
      return undefined
    })

    const run = (hostId: string, sessionId: string) =>
      handleHostBridgeCall({
        hosts,
        openHostIds,
        callHost,
        call: { kind: 'unarchive_session', hostId, sessionId },
      })

    // 新版主机：已归档正常恢复，未归档幂等不发 unarchive RPC，随父归档的子会话也会触发恢复。
    expect(await run('new-host', 'arch-1')).toEqual({ ok: true, data: { unarchived: true } })
    expect(await run('new-host', 'active-1')).toEqual({ ok: true, data: { unarchived: false } })
    expect(await run('new-host', 'child-under-user')).toEqual({
      ok: true,
      data: { unarchived: true },
    })

    // 禁止恢复 bot_main 或位于已归档 bot_main 下的子会话；subagent 与不存在的会话返回 not_found。
    const botMainDenied = await run('new-host', 'bot-main-arch')
    expect(botMainDenied.ok).toBe(false)
    if (!botMainDenied.ok) expect(botMainDenied.code).toBe('failed')

    const underBotMainDenied = await run('new-host', 'child-under-bot-main')
    expect(underBotMainDenied.ok).toBe(false)
    if (!underBotMainDenied.ok) expect(underBotMainDenied.code).toBe('failed')

    const subagentMissing = await run('new-host', 'sub-1')
    expect(subagentMissing.ok).toBe(false)
    if (!subagentMissing.ok) expect(subagentMissing.code).toBe('not_found')

    const missingNew = await run('new-host', 'missing-1')
    expect(missingNew.ok).toBe(false)
    if (!missingNew.ok) expect(missingNew.code).toBe('not_found')
    // 新版主机 sessions.toolInspect 返回会话不存在时，不应误判为旧版主机而回落 sessions.list。
    expect(callHost).not.toHaveBeenCalledWith('new-host', 'sessions.list', expect.anything())

    // 旧版主机：缺少 sessions.toolInspect 时自动降级 sessions.list + sessions.unarchive。
    expect(await run('old-host', 'old-arch')).toEqual({ ok: true, data: { unarchived: true } })
    expect(await run('old-host', 'old-active')).toEqual({ ok: true, data: { unarchived: false } })
    const oldBotMainDenied = await run('old-host', 'old-bot-main')
    expect(oldBotMainDenied.ok).toBe(false)
    if (!oldBotMainDenied.ok) expect(oldBotMainDenied.code).toBe('failed')

    const oldMissing = await run('old-host', 'old-missing')
    expect(oldMissing.ok).toBe(false)
    if (!oldMissing.ok) expect(oldMissing.code).toBe('not_found')

    expect(unarchiveCalls).toEqual([
      { hostId: 'new-host', sessionId: 'arch-1' },
      { hostId: 'new-host', sessionId: 'child-under-user' },
      { hostId: 'old-host', sessionId: 'old-arch' },
    ])
  })

  it('bounds discovery per host in listBridgeTargets so one hung peer degrades only itself (#5862)', async () => {
    vi.useFakeTimers()
    try {
      const hosts: HostStatus[] = [
        makeHost({ id: 'host-healthy', name: 'Office Linux', platform: 'linux' }),
        makeHost({ id: 'host-hung', name: 'Stalled Mac', platform: 'darwin' }),
        makeHost({ id: 'host-partial', name: 'Partial Win', platform: 'win32' }),
      ]
      const lateRejectors: ((err: Error) => void)[] = []
      const callHost = vi.fn((hostId: string, method: string): Promise<unknown> => {
        if (hostId === 'host-hung') {
          if (method === 'projects.list') {
            return new Promise((_resolve, reject) => {
              lateRejectors.push(reject)
            })
          }
          return new Promise(() => {})
        }
        if (hostId === 'host-partial') {
          if (method === 'projects.list') {
            return Promise.resolve([{ path: 'C:\\repo', name: 'repo', missing: false }])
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
              harnessId: 'claude-code',
              harnessName: 'Claude Code',
              signIn: 'signed_in',
            },
          ])
        }
        if (method === 'sessions.list') {
          return Promise.resolve([{ id: 's1', status: 'running' }])
        }
        return Promise.resolve([])
      })

      expect(REMOTE_HOST_DISCOVERY_TIMEOUT_MS).toBeGreaterThan(0)
      expect(REMOTE_HOST_DISCOVERY_TIMEOUT_MS).toBeLessThan(10_000)

      const pending = handleHostBridgeCall({
        call: { kind: 'list_targets' },
        hosts,
        openHostIds: new Set(['host-healthy', 'host-hung', 'host-partial']),
        callHost,
        perHostTimeoutMs: 250,
      })

      await vi.advanceTimersByTimeAsync(250)
      const res = await pending

      expect(vi.getTimerCount()).toBe(0)
      expect(res.ok).toBe(true)
      if (res.ok) {
        const targets = res.data as Awaited<ReturnType<typeof listBridgeTargets>>
        expect(targets).toHaveLength(3)
        expect(targets[0]).toMatchObject({
          hostId: 'host-healthy',
          name: 'Office Linux',
          online: true,
          projects: [{ path: '/srv/api', name: 'api' }],
          load: { workingSessions: 1 },
        })
        expect(targets[0]!.agents.map((a) => a.id)).toEqual(['claude-code'])
        expect(targets[1]).toEqual({
          hostId: 'host-hung',
          name: 'Stalled Mac',
          platform: 'darwin',
          online: false,
          self: false,
          projects: [],
          agents: [],
          load: null,
        })
        expect(targets[2]).toMatchObject({
          hostId: 'host-partial',
          name: 'Partial Win',
          platform: 'win32',
          online: true,
          projects: [{ path: 'C:\\repo', name: 'repo' }],
          agents: [],
          load: { cpuPct: null, memPct: null, workingSessions: 0 },
        })
      }

      for (const reject of lateRejectors) reject(new Error('late timeout rejection'))
      await Promise.resolve()
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('clears discovery timers immediately on fast settlement and degrades all-failed host probes (#5862)', async () => {
    vi.useFakeTimers()
    try {
      const hosts: HostStatus[] = [
        makeHost({ id: 'host-ok', name: 'Fast Linux', platform: 'linux' }),
        makeHost({ id: 'host-broken', name: 'Broken Mac', platform: 'darwin' }),
      ]
      const targets = await listBridgeTargets({
        hosts,
        openHostIds: new Set(['host-ok', 'host-broken']),
        callHost: async (hostId, method) => {
          if (hostId === 'host-broken') {
            throw new PortRequestError({ code: 'host_offline', message: 'disconnected' })
          }
          if (method === 'projects.list') {
            return [{ path: '/srv/app', name: 'app', missing: false }]
          }
          return []
        },
        perHostTimeoutMs: 5_000,
      })

      expect(vi.getTimerCount()).toBe(0)
      expect(targets).toHaveLength(2)
      expect(targets[0]).toMatchObject({
        hostId: 'host-ok',
        online: true,
        projects: [{ path: '/srv/app', name: 'app' }],
      })
      expect(targets[1]).toEqual({
        hostId: 'host-broken',
        name: 'Broken Mac',
        platform: 'darwin',
        online: false,
        self: false,
        projects: [],
        agents: [],
        load: null,
      })
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('routes computer_call and computer_control to target desktop host and reports clear fallback on older hosts (#5903)', async () => {
    const hosts: HostStatus[] = [
      makeHost({ id: 'mac-new', name: 'Studio Mac', platform: 'darwin' }),
      makeHost({ id: 'mac-old', name: 'Old Mac', platform: 'darwin' }),
    ]
    const openHostIds = new Set(['mac-new', 'mac-old'])
    const calls: { hostId: string; method: string; payload: unknown }[] = []
    const callHost = vi.fn(async (hostId: string, method: string, payload: unknown) => {
      calls.push({ hostId, method, payload })
      if (hostId === 'mac-old') {
        throw new PortRequestError({ code: 'unknown_method', message: `Unknown method ${method}` })
      }
      if (method === 'computer.remoteCall') {
        return { content: [{ type: 'text', text: 'ok' }], hold: null }
      }
      if (method === 'computer.remoteControl') {
        return { hold: null }
      }
      return undefined
    })

    const caller = {
      sourceHostName: 'Office Mac',
      sourceSessionId: 's1',
      agentId: 'claude-code',
      agentName: 'Claude Code',
      sessionTitle: 'Cross-host',
    }
    const callRes = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      call: {
        kind: 'computer_call',
        hostId: 'mac-new',
        caller,
        tool: 'computer_list_apps',
        input: {},
      },
    })
    expect(callRes).toEqual({
      ok: true,
      data: { content: [{ type: 'text', text: 'ok' }], hold: null },
    })

    const ctlRes = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      call: {
        kind: 'computer_control',
        hostId: 'mac-new',
        sourceSessionId: 's1',
        action: 'stop',
      },
    })
    expect(ctlRes).toEqual({ ok: true, data: { hold: null } })
    expect(calls.map((c) => c.method)).toEqual(['computer.remoteCall', 'computer.remoteControl'])

    const oldCallRes = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      call: {
        kind: 'computer_call',
        hostId: 'mac-old',
        caller,
        tool: 'computer_list_apps',
        input: {},
      },
    })
    expect(oldCallRes.ok).toBe(false)
    if (!oldCallRes.ok) expect(oldCallRes.message).toMatch(/newer version of Kettu/i)
  })

  it('routes remote_desktop_agent_call and remote_desktop_agent_control hooks locally and fails cleanly when unavailable (#5904)', async () => {
    const caller = {
      sourceHostName: 'Office Mac',
      sourceSessionId: 's-vision',
      agentId: 'claude-code',
      agentName: 'Claude Code',
      sessionTitle: 'Vision',
    }
    const callHook = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'snapshot ok' }],
      hold: null,
    }))
    const controlHook = vi.fn(() => ({ hold: null }))

    const okCall = await handleHostBridgeCall({
      hosts: [],
      openHostIds: new Set(),
      callHost: vi.fn(),
      remoteDesktopAgentCall: callHook,
      remoteDesktopAgentControl: controlHook,
      call: {
        kind: 'remote_desktop_agent_call',
        deviceId: 'dev-1',
        caller,
        tool: 'computer_screen_snapshot',
        input: {},
      },
    })
    expect(okCall).toEqual({
      ok: true,
      data: { content: [{ type: 'text', text: 'snapshot ok' }], hold: null },
    })
    expect(callHook).toHaveBeenCalledWith({
      kind: 'remote_desktop_agent_call',
      deviceId: 'dev-1',
      caller,
      tool: 'computer_screen_snapshot',
      input: {},
    })

    const okControl = await handleHostBridgeCall({
      hosts: [],
      openHostIds: new Set(),
      callHost: vi.fn(),
      remoteDesktopAgentCall: callHook,
      remoteDesktopAgentControl: controlHook,
      call: {
        kind: 'remote_desktop_agent_control',
        deviceId: 'dev-1',
        sourceSessionId: 's-vision',
        action: 'hand-back',
      },
    })
    expect(okControl).toEqual({ ok: true, data: { hold: null } })
    expect(controlHook).toHaveBeenCalledWith({
      kind: 'remote_desktop_agent_control',
      deviceId: 'dev-1',
      sourceSessionId: 's-vision',
      action: 'hand-back',
    })

    // Headless daemon without Remote Desktop desktop hooks fails cleanly.
    const noHook = await handleHostBridgeCall({
      hosts: [],
      openHostIds: new Set(),
      callHost: vi.fn(),
      call: {
        kind: 'remote_desktop_agent_call',
        deviceId: 'local',
        caller,
        tool: 'computer_screen_snapshot',
        input: {},
      },
    })
    expect(noHook.ok).toBe(false)
    if (!noHook.ok) expect(noHook.code).toBe('failed')
  })

  it('preserves plain PortError details without [object Object] and forwards scratch projectPath: null (#6529)', async () => {
    const hosts: HostStatus[] = [
      makeHost({ id: 'win-box', name: 'Office Windows', platform: 'win32' }),
    ]
    const openHostIds = new Set(['win-box'])
    const receivedParams: unknown[] = []

    // 1. Scratch session creation (projectPath: null) forwards cleanly.
    const okCall = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost: async (_hostId, method, payload) => {
        if (method === 'sessions.create') {
          receivedParams.push(payload)
          return {
            id: 'win-scratch-1',
            agentId: 'codex',
            projectPath: 'C:\\Users\\dev\\AppData\\Roaming\\Kettu\\scratch\\s1',
            scratch: true,
            status: 'starting',
          }
        }
        return null
      },
      call: {
        kind: 'create_session',
        hostId: 'win-box',
        params: {
          agentId: 'codex',
          projectPath: null,
          prompt: [{ type: 'text', text: 'Check Windows environment' }],
          options: { mode: 'read-only' },
          permissionMode: 'ask',
          from: { sessionId: 's0', title: 'Origin', hostId: 'mac-1', hostName: 'Mac' },
          remoteStartedBy: { hostId: 'mac-1', hostName: 'Mac', sessionId: 's0' },
        },
      },
    })
    expect(okCall.ok).toBe(true)
    expect(receivedParams).toEqual([
      expect.objectContaining({
        agentId: 'codex',
        projectPath: null,
        options: { mode: 'read-only' },
        permissionMode: 'ask',
      }),
    ])

    // 2. Plain PortError objects (as rejected by HostSessions.call / DaemonHostPool.call)
    // preserve their real message, code, and data instead of serializing as "[object Object]".
    const cases: Array<{
      thrown: unknown
      expected: Record<string, unknown>
    }> = [
      {
        thrown: {
          code: 'agent_error',
          message: 'Codex app-server exited with code 1',
          data: { detail: 'spawn ENOENT' },
        },
        expected: {
          ok: false,
          code: 'failed',
          message: 'Codex app-server exited with code 1',
          remoteCode: 'agent_error',
          data: { detail: 'spawn ENOENT' },
        },
      },
      {
        thrown: {
          code: 'invalid_params',
          message: 'projectPath must be null or an absolute path',
        },
        expected: {
          ok: false,
          code: 'invalid',
          message: 'projectPath must be null or an absolute path',
          remoteCode: 'invalid_params',
        },
      },
      {
        thrown: {
          code: 'host_restarted',
          message: 'The connection to the host ended',
        },
        expected: {
          ok: false,
          code: 'offline',
          message: 'The connection to the host ended',
          remoteCode: 'host_restarted',
        },
      },
      {
        thrown: {
          code: 'restricted',
          message: 'Mode exceeds remote policy ceiling',
        },
        expected: {
          ok: false,
          code: 'failed',
          message: 'Mode exceeds remote policy ceiling',
          remoteCode: 'restricted',
        },
      },
      {
        thrown: { error: { reason: 'Nested transport error' } },
        expected: {
          ok: false,
          code: 'failed',
          message: 'Nested transport error',
        },
      },
    ]

    for (const item of cases) {
      const answer = await handleHostBridgeCall({
        hosts,
        openHostIds,
        callHost: async () => {
          throw item.thrown
        },
        call: {
          kind: 'create_session',
          hostId: 'win-box',
          params: {
            agentId: 'codex',
            projectPath: null,
            prompt: [{ type: 'text', text: 'Check' }],
          },
        },
      })
      expect(answer).toEqual(item.expected)
      if (!answer.ok) expect(answer.message).not.toContain('[object Object]')
    }
  })

  it('routes ownBotWork send_session through sessions.toolSend while keeping sessions.botSend for user sessions', async () => {
    const hosts: HostStatus[] = [
      {
        id: 'devbox',
        name: 'DevBox',
        platform: 'linux',
        connection: { state: 'online', features: [] },
      } as unknown as HostStatus,
    ]
    const openHostIds = new Set(['devbox'])
    const calls: Array<{ method: string; payload: unknown }> = []
    const callHost = vi.fn(async (_hostId: string, method: string, payload: unknown) => {
      calls.push({ method, payload })
      return { delivered: 'sent' }
    })
    const from = {
      sessionId: 'bot-main',
      title: 'Issue #6594',
      hostId: 'home-host',
      hostName: 'Home Mac',
      bot: {
        id: 'bot-1',
        name: 'Dev Bot',
        avatar: { kind: 'preset' as const, preset: 'fox' as const, palette: 'fox' as const },
        level: 'commands' as const,
      },
    }

    const ownRes = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      call: {
        kind: 'send_session',
        hostId: 'devbox',
        sessionId: 'remote-work-1',
        text: 'Follow up',
        from,
        ownBotWork: true,
      },
    })
    expect(ownRes).toEqual({ ok: true, data: { delivered: 'sent' } })
    expect(calls[0]).toEqual({
      method: 'sessions.toolSend',
      payload: {
        sessionId: 'remote-work-1',
        text: 'Follow up',
        from,
        requestId: expect.any(String),
      },
    })

    const userRes = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      call: {
        kind: 'send_session',
        hostId: 'devbox',
        sessionId: 'remote-user-1',
        text: 'Check status',
        from,
      },
    })
    expect(userRes).toEqual({ ok: true, data: { delivered: 'sent' } })
    expect(calls[1]).toEqual({
      method: 'sessions.botSend',
      payload: {
        sessionId: 'remote-user-1',
        text: 'Check status',
        from,
        requestId: expect.any(String),
      },
    })
  })

  it('tries one message or start under one id, and another under its own', async () => {
    const tried: Array<{ method: string; requestId: unknown }> = []
    const refuse = (code: 'unknown_method' | 'invalid_params') => () =>
      Promise.reject(new PortRequestError({ code, message: 'Not known here' }))
    let answers: Array<() => Promise<unknown>> = []
    const run = async (call: HostBridgeCall, ...given: typeof answers) => {
      answers = given
      tried.length = 0
      const answer = await handleHostBridgeCall({
        hosts: [makeHost({ id: 'box' })],
        openHostIds: new Set(['box']),
        callHost: (_hostId, method, payload) => {
          tried.push({ method, requestId: (payload as { requestId?: string }).requestId })
          return answers.shift()!()
        },
        call,
      })
      expect(answer.ok).toBe(true)
      expect(tried.map(({ requestId }) => requestId)).toEqual(tried.map(() => tried[0]!.requestId))
      expect(tried[0]!.requestId).toEqual(expect.any(String))
      return { id: tried[0]!.requestId, methods: tried.map(({ method }) => method) }
    }
    const ok = async () => ({ delivered: 'sent' })
    const from = { sessionId: 'origin', title: 'Origin' }
    const bot = {
      id: 'bot-1',
      name: 'Dev',
      avatar: { kind: 'preset' as const, preset: 'fox' as const, palette: 'fox' as const },
      level: 'commands' as const,
    }
    const send = { kind: 'send_session' as const, hostId: 'box', sessionId: 's1', text: 'hi' }

    const plain = await run(send, refuse('unknown_method'), ok)
    expect(plain.methods).toEqual(['sessions.toolSend', 'sessions.queue'])
    const byBot = { ...send, from: { ...from, bot }, now: true }
    const asBot = await run(byBot, refuse('invalid_params'), ok)
    expect(asBot.methods).toEqual(['sessions.botSend', 'sessions.botSend'])
    const params = { agentId: 'pi' as const, projectPath: null, from }
    const create = { kind: 'create_session' as const, hostId: 'box', params }
    const made = await run(create, refuse('invalid_params'), ok)
    expect(made.methods).toEqual(['sessions.create', 'sessions.create'])
    expect(new Set([plain.id, asBot.id, made.id, (await run(send, ok)).id]).size).toBe(4)
  })

  it('aligns remote Pi readiness with officialDisabled and hasUsableProvider flags (#6793)', async () => {
    const hosts = [makeHost({ id: 'win-box', name: 'Win Desktop', platform: 'win32' })]
    const openHostIds = new Set(['win-box'])
    const callHost = vi.fn(async (_hostId: string, method: string) => {
      if (method === 'projects.list') return []
      if (method === 'sessions.list') return []
      if (method === 'agents.list') {
        return [
          {
            id: 'pi',
            name: 'Pi',
            harnessId: 'pi',
            harnessName: 'Pi',
            state: 'available',
            signIn: 'required',
            officialDisabled: true,
            hasUsableProvider: true,
          },
          {
            id: 'codex',
            name: 'Codex',
            harnessId: 'codex',
            harnessName: 'Codex',
            state: 'available',
            signIn: 'signed-in',
            officialDisabled: true,
          },
        ]
      }
      throw new Error('unknown method')
    })

    const targets = await listBridgeTargets({ hosts, openHostIds, callHost })
    expect(targets[0]!.agents).toEqual([
      expect.objectContaining({ id: 'pi', ready: true, status: 'ready' }),
      expect.objectContaining({ id: 'codex', ready: false, status: 'needs_sign_in' }),
    ])

    const legacyCatalog = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      call: { kind: 'list_agents', hostId: 'win-box' },
    })
    expect(legacyCatalog.ok).toBe(true)
    if (legacyCatalog.ok) {
      expect(legacyCatalog.data).toMatchObject({
        agents: [
          expect.objectContaining({ id: 'pi', status: 'ready' }),
          expect.objectContaining({ id: 'codex', status: 'needs_sign_in' }),
        ],
      })
    }
  })

  it('exposes multi-repo project metadata and probes worktreeSettings for >8-repo legacy remote projects (#7726)', async () => {
    const hosts = [makeHost({ id: 'linux-box', name: 'Linux Box', platform: 'linux' })]
    const openHostIds = new Set(['linux-box'])
    const repoNames = Array.from({ length: 10 }, (_, i) => `repo-${String(i + 1).padStart(2, '0')}`)
    const makeRepos = (root: string) => [
      { path: root, name: 'mono', source: 'root', git: false },
      ...repoNames.map((name) => ({
        path: `${root}/${name}`,
        name,
        source: 'discovered',
        git: true,
      })),
    ]

    const callHost = vi.fn(async (_hostId: string, method: string, payload: unknown) => {
      if (method === 'projects.list') {
        return [
          {
            path: '/srv/single',
            name: 'single',
            missing: false,
            repositories: [{ path: '/srv/single', name: 'single', source: 'root', git: true }],
          },
          {
            path: '/srv/mono-unconfigured',
            name: 'mono-unconfigured',
            missing: false,
            repositories: makeRepos('/srv/mono-unconfigured'),
          },
          {
            path: '/srv/mono-legacy-default',
            name: 'mono-legacy-default',
            missing: false,
            repositories: makeRepos('/srv/mono-legacy-default'),
          },
        ]
      }
      if (method === 'projects.worktreeSettings') {
        const { path } = payload as { path: string }
        if (path === '/srv/mono-legacy-default') {
          return { repositories: ['/srv/mono-legacy-default/repo-01'] }
        }
        return { branchTemplate: 'kettu/{slug}', copy: [], setup: null, waitForSetup: true }
      }
      return []
    })

    const targets = await listBridgeTargets({ hosts, openHostIds, callHost })
    expect(targets[0]!.projects).toEqual([
      { path: '/srv/single', name: 'single' },
      {
        path: '/srv/mono-unconfigured',
        name: 'mono-unconfigured',
        multiRepo: true,
        repositories: repoNames,
        defaultWorktreeRepositories: 'explicit_required',
      },
      {
        path: '/srv/mono-legacy-default',
        name: 'mono-legacy-default',
        multiRepo: true,
        repositories: repoNames,
        defaultWorktreeRepositories: ['repo-01'],
      },
    ])
  })

  it('routes switch_session_agent to sessions.toolSwitchAgent, preserves session not_found, and fails closed on older hosts (#7573)', async () => {
    const hosts = [
      makeHost({ id: 'new-host', name: 'New Host' }),
      makeHost({ id: 'old-host', name: 'Old Host' }),
    ]
    const openHostIds = new Set(['new-host', 'old-host'])
    const callHost = vi.fn(async (hostId: string, method: string, payload: unknown) => {
      if (hostId === 'new-host' && method === 'sessions.toolSwitchAgent') {
        const req = payload as { sessionId: string; agentId: string }
        if (req.sessionId === 'missing-1') {
          throw new PortRequestError({
            code: 'not_found',
            message: 'Session missing-1 was not found.',
          })
        }
        return {
          summary: { id: req.sessionId, agentId: req.agentId, status: 'closed' },
          previousAgentId: 'claude-code',
          switched: true,
          mode: { id: 'workspace-write', name: 'Workspace write' },
          choices: { model: { id: 'gpt-5', name: 'GPT-5' }, effort: null },
        }
      }
      if (hostId === 'old-host' && method === 'sessions.toolSwitchAgent') {
        throw new PortRequestError({
          code: 'unknown_method',
          message: 'Unknown method sessions.toolSwitchAgent',
        })
      }
      throw new Error(`unexpected ${hostId} ${method}`)
    })

    const ok = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      call: {
        kind: 'switch_session_agent',
        hostId: 'new-host',
        sessionId: 'sess-1',
        agentId: 'codex',
        options: { model: 'gpt-5' },
        mode: 'workspace-write',
        maxRank: 2,
        summarize: true,
        text: 'Continue here',
      },
    })
    expect(ok).toEqual({
      ok: true,
      data: expect.objectContaining({
        previousAgentId: 'claude-code',
        switched: true,
      }),
    })
    expect(callHost).toHaveBeenCalledWith('new-host', 'sessions.toolSwitchAgent', {
      sessionId: 'sess-1',
      agentId: 'codex',
      options: { model: 'gpt-5' },
      mode: 'workspace-write',
      maxRank: 2,
      summarize: true,
      text: 'Continue here',
    })

    // Missing session on a modern host must remain not_found (enabling acpSessionId fallback).
    const missing = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      call: {
        kind: 'switch_session_agent',
        hostId: 'new-host',
        sessionId: 'missing-1',
        agentId: 'codex',
      },
    })
    expect(missing).toMatchObject({
      ok: false,
      code: 'not_found',
      remoteCode: 'not_found',
    })

    // Older remote host without sessions.toolSwitchAgent fails closed cleanly.
    const legacy = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      call: {
        kind: 'switch_session_agent',
        hostId: 'old-host',
        sessionId: 'sess-1',
        agentId: 'codex',
      },
    })
    expect(legacy.ok).toBe(false)
    if (!legacy.ok) {
      expect(legacy.code).toBe('failed')
      expect(legacy.message).toContain('too old')
    }
  })

  describe('on a computer without the newer methods', () => {
    const origin = { sessionId: 's0', title: 'Origin', hostId: 'h0', hostName: 'Mac' }
    const bot = {
      id: 'bot-1',
      name: 'Ops',
      avatar: { kind: 'preset' as const, preset: 'owl' as const, palette: 'indigo' as const },
      level: 'read' as const,
    }
    const old = {
      id: 'old-host',
      name: 'Old Mac',
      platform: 'darwin',
      paired: true,
    } as unknown as HostStatus
    const run = async (
      call: Parameters<typeof handleHostBridgeCall>[0]['call'],
      error: { code: 'unknown_method' | 'not_found' | 'invalid_params'; message: string },
    ) => {
      const callHost = vi.fn(async (_hostId: string, method: string) => {
        if (method === 'sessions.queue') return undefined
        throw new PortRequestError(error)
      })
      const openHostIds = new Set(['old-host'])
      const answer = await handleHostBridgeCall({ hosts: [old], openHostIds, callHost, call })
      return { answer, methods: callHost.mock.calls.map(([, method]) => method) }
    }
    const send = { kind: 'send_session' as const, hostId: 'old-host', sessionId: 's1', text: 'hi' }
    const unknown = { code: 'unknown_method' as const, message: 'Unknown method' }

    it.each([
      ['another session', { from: origin }, 'sessions.toolSend', '0.1.43'],
      [
        'a workflow',
        { from: { ...origin, outside: true as const } },
        'sessions.toolSend',
        '0.1.43',
      ],
      [
        "a Bot's work",
        { from: { ...origin, bot }, ownBotWork: true },
        'sessions.toolSend',
        '0.1.43',
      ],
      ['a Bot', { from: { ...origin, bot } }, 'sessions.botSend', '0.1.45'],
    ])('sends nothing from %s, and names it', async (_who, more, method, version) => {
      const { answer, methods } = await run({ ...send, ...more }, unknown)
      expect(answer).toMatchObject({
        ok: false,
        code: 'failed',
        message: expect.stringContaining(`Update Kettu on Old Mac to ${version}`),
      })
      expect(methods).toEqual([method])
    })

    it.each([
      ['another session', { from: origin }],
      ['a Bot', { from: { ...origin, bot } }],
    ])('tells a missing session from it for %s', async (_who, more) => {
      const missing = { code: 'not_found' as const, message: 'Session s1 not found' }
      const { answer } = await run({ ...send, ...more }, missing)
      expect(answer).toMatchObject({ ok: false, code: 'not_found' })
    })

    it.each([
      ['its level', { permissionMode: 'read-only' as const }],
      ["someone else's text", { from: { ...origin, outside: true as const } }],
      ["a Bot's level", { from: { ...origin, bot } }],
    ])('starts no session without %s', async (_what, more) => {
      const { answer, methods } = await run(
        {
          kind: 'create_session',
          hostId: 'old-host',
          params: {
            agentId: 'codex',
            projectPath: '/srv/app',
            prompt: [{ type: 'text', text: 'hi' }],
            ...more,
          } as never,
        },
        { code: 'invalid_params', message: 'unknown field' },
      )
      expect(answer).toMatchObject({ ok: false, message: 'unknown field' })
      expect(methods).toEqual(['sessions.create'])
    })
  })

  it('forwards allowedPaths on create_session and never strips restrictions on invalid_params (#8064)', async () => {
    const hosts: HostStatus[] = [
      makeHost({ id: 'new-host', name: 'New Host', platform: 'linux' }),
      makeHost({ id: 'strict-host', name: 'Strict Host', platform: 'linux' }),
    ]
    const openHostIds = new Set(['new-host', 'strict-host'])
    const payloads: Array<{ hostId: string; payload: unknown }> = []

    const callHost = vi.fn(async (hostId: string, method: string, payload: unknown) => {
      if (method === 'sessions.create') {
        payloads.push({ hostId, payload })
        if (hostId === 'strict-host') {
          throw new PortRequestError({
            code: 'invalid_params',
            message: 'allowedPaths[0] must be a relative path',
          })
        }
        return { id: 'remote-allowed-1', agentId: 'opencode', projectPath: '/srv/app' }
      }
      throw new Error(`unexpected ${method}`)
    })

    const ok = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      call: {
        kind: 'create_session',
        hostId: 'new-host',
        params: {
          agentId: 'opencode',
          projectPath: '/srv/app',
          permissionMode: 'auto',
          allowedPaths: ['docs/guide.md', 'README.md'],
          prompt: [{ type: 'text', text: 'Edit docs only' }],
          remoteStartedBy: { hostId: 'local-1', hostName: 'Mac', sessionId: 'task-1' },
        },
      },
    })
    expect(ok).toEqual({
      ok: true,
      data: { id: 'remote-allowed-1', agentId: 'opencode', projectPath: '/srv/app' },
    })
    expect(payloads[0]).toEqual({
      hostId: 'new-host',
      payload: expect.objectContaining({
        agentId: 'opencode',
        projectPath: '/srv/app',
        permissionMode: 'auto',
        allowedPaths: ['docs/guide.md', 'README.md'],
        remoteStartedBy: { hostId: 'local-1', hostName: 'Mac', sessionId: 'task-1' },
      }),
    })

    // When allowedPaths is set, invalid_params must fail closed without stripping fields and retrying.
    const rejected = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      call: {
        kind: 'create_session',
        hostId: 'strict-host',
        params: {
          agentId: 'opencode',
          projectPath: '/srv/app',
          permissionMode: 'auto',
          allowedPaths: ['../outside.ts'],
          prompt: [{ type: 'text', text: 'Should fail closed' }],
          remoteStartedBy: { hostId: 'local-1', hostName: 'Mac', sessionId: 'task-1' },
        },
      },
    })
    expect(rejected).toMatchObject({
      ok: false,
      code: 'invalid',
      remoteCode: 'invalid_params',
    })
    expect(payloads.filter((item) => item.hostId === 'strict-host')).toHaveLength(1)
  })

  it('keeps standby on_demand hosts asleep on list_targets and wakes them on wake_host or targeted calls', async () => {
    const standby: HostStatus = {
      ...makeHost({ id: 'ssh-standby', name: 'CloudSandbox', platform: 'linux' }),
      ssh: { target: 'dev@sandbox', port: 47821, startup: 'on_demand' },
      connection: { state: 'offline', sshPaused: 'idle' },
    }
    const disconnected: HostStatus = {
      ...makeHost({ id: 'ssh-disc', name: 'ManualOff', platform: 'linux' }),
      ssh: { target: 'dev@off', port: 47821, startup: 'on_demand' },
      connection: { state: 'offline', disconnected: true },
    }
    const hosts = [standby, disconnected]
    const openHostIds = new Set<string>()
    const ensureHostOnline = vi.fn(async (hostId: string) => {
      if (hostId === 'ssh-standby') {
        openHostIds.add(hostId)
        return true
      }
      return false
    })
    const callHost = vi.fn(async (_hostId: string, method: string) => {
      if (method === 'projects.list') return [{ path: '/srv/app', name: 'app' }]
      if (method === 'agents.list') return []
      if (method === 'sessions.list') return []
      if (method === 'sessions.create') {
        return { id: 'sess-woken', agentId: 'codex', projectPath: '/srv/app' }
      }
      return null
    })

    // 1. list_targets must report onDemand: true without waking the standby host.
    const listed = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      ensureHostOnline,
      call: { kind: 'list_targets' },
    })
    expect(listed.ok).toBe(true)
    expect(ensureHostOnline).not.toHaveBeenCalled()
    if (listed.ok) {
      expect(listed.data).toEqual([
        expect.objectContaining({ hostId: 'ssh-standby', online: false, onDemand: true }),
        expect.not.objectContaining({ onDemand: true }),
      ])
    }

    // 2. Manually disconnected host is never auto-woken.
    const discRes = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      ensureHostOnline,
      call: { kind: 'list_sessions', hostId: 'ssh-disc' },
    })
    expect(discRes).toMatchObject({ ok: false, code: 'offline' })
    expect(ensureHostOnline).not.toHaveBeenCalled()

    // 3. wake_host wakes the standby on_demand host and returns its live projects.
    await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      ensureHostOnline,
      call: { kind: 'remove_attachments', hostId: standby.id, ids: ['unused'] },
    })
    expect(ensureHostOnline).not.toHaveBeenCalled()
    const woken = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      ensureHostOnline,
      call: { kind: 'wake_host', hostId: 'ssh-standby' },
    })
    expect(ensureHostOnline).toHaveBeenCalledWith('ssh-standby')
    expect(woken).toEqual({
      ok: true,
      data: expect.objectContaining({
        hostId: 'ssh-standby',
        online: true,
        projects: [expect.objectContaining({ path: '/srv/app' })],
      }),
    })

    // 4. Targeted create_session on a standby host transparently wakes it and succeeds.
    openHostIds.clear()
    ensureHostOnline.mockClear()
    const created = await handleHostBridgeCall({
      hosts,
      openHostIds,
      callHost,
      ensureHostOnline,
      call: {
        kind: 'create_session',
        hostId: 'ssh-standby',
        params: { agentId: 'codex', projectPath: '/srv/app' },
      },
    })
    expect(ensureHostOnline).toHaveBeenCalledWith('ssh-standby')
    expect(created).toEqual({
      ok: true,
      data: { id: 'sess-woken', agentId: 'codex', projectPath: '/srv/app' },
    })
  })
})

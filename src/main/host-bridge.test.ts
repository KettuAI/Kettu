// 主进程通用跨机调度桥（host-bridge）单元测试：
// 验证已配对主机列表发现、10 种跨主机操作路由、以及对旧版目标机的向后兼容降级。

import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus, Project, SessionSummary } from '@shared/agent-host'
import { PortRequestError } from '@shared/port-rpc'
import type { HostStatus } from '@shared/remote/hosts'
import type { SessionSnapshot } from '@shared/thread'
import { handleHostBridgeCall, listBridgeTargets } from './host-bridge'

function makeHost(overrides: Partial<HostStatus> & { id: string }): HostStatus {
  return {
    name: overrides.name ?? overrides.id,
    platform: overrides.platform ?? 'linux',
    connection: overrides.connection ?? { state: 'connected' },
    ...overrides,
  } as unknown as HostStatus
}

describe('main host-bridge', () => {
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
        from: { sessionId: 's0', title: 'Origin', hostId: 'h0', hostName: 'Mac' },
        remoteStartedBy: { hostId: 'h0', hostName: 'Mac', sessionId: 's0' },
      },
    })
    expect(created.ok).toBe(true)
    expect(calls.filter((c) => c.method === 'sessions.create')).toHaveLength(2)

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
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLI_AGENTS_PATH, CLI_AGENTS_STARTER } from '@shared/cli-agents'
import { EXTERNAL_MCP_STARTER } from '@shared/external-mcp'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { cliAgentsCommand, type CliSessionEvent } from './cli-agents'
import { ArtifactService, type ArtifactServiceDeps } from './artifacts/service'
import type { RenderedTurn } from './carried-context'
import type { ToolSession } from './session-tools/types'

const services: ArtifactService[] = []

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()))
})

interface MockSessionState {
  session: ToolSession
  reply: string | null
  turns: RenderedTurn[]
  mode: { id: string; name: string } | null
  model: { id: string; name: string } | null
  effort: { id: string; name: string } | null
  held: boolean
  permissionCount: number
  pendingCount: number
}

function createAgentStatus(id: AgentId, name: string): AgentStatus {
  return {
    id,
    name,
    harnessId: id === 'codex' ? 'codex' : 'claude-code',
    harnessName: id === 'codex' ? 'Codex' : 'Claude Code',
    installed: true,
    ready: true,
    version: '1.0.0',
    path: `/usr/local/bin/${id}`,
    capabilities: { mcpHttp: true },
    kettuServer: { runs: true },
  } as unknown as AgentStatus
}

async function createCliHarness() {
  const store = new Map<string, MockSessionState>()
  const listeners = new Set<(event: CliSessionEvent) => void>()
  const startCalls: Array<{ callerId: string; params: Record<string, unknown> }> = []
  const sendCalls: Array<{ sessionId: string; text: string; now: boolean }> = []
  let seq = 1

  const emit = (event: CliSessionEvent) => {
    for (const listener of [...listeners]) listener(event)
  }

  const addSession = (
    id: string,
    overrides: Partial<ToolSession> & {
      reply?: string | null
      turns?: RenderedTurn[]
      held?: boolean
      permissionCount?: number
      pendingCount?: number
      mode?: { id: string; name: string } | null
    } = {},
  ): MockSessionState => {
    const now = Date.now()
    const state: MockSessionState = {
      session: {
        id,
        title: overrides.title ?? `Session ${id}`,
        agentId: overrides.agentId ?? 'codex',
        status: overrides.status ?? 'ready',
        updatedAt: overrides.updatedAt ?? now,
        createdAt: overrides.createdAt ?? now,
        parentId: overrides.parentId ?? null,
        startedBy: overrides.startedBy !== undefined ? overrides.startedBy : CLI_AGENTS_STARTER,
        archived: overrides.archived ?? false,
        projectPath: overrides.projectPath ?? '/repo/app',
        ...(overrides.error !== undefined ? { error: overrides.error } : {}),
        ...(overrides.origin !== undefined ? { origin: overrides.origin } : {}),
      },
      reply: overrides.reply ?? null,
      turns: overrides.turns ?? [],
      mode: overrides.mode ?? { id: 'auto', name: 'Auto' },
      model: { id: 'gpt-5', name: 'GPT-5' },
      effort: { id: 'high', name: 'High' },
      held: overrides.held ?? false,
      permissionCount: overrides.permissionCount ?? 0,
      pendingCount: overrides.pendingCount ?? 0,
    }
    store.set(id, state)
    return state
  }

  const terminalKey = 'local-terminal-bridge-key-0123456789'
  const deps = {
    appVersion: '0.1.86',
    log: () => {},
    plan: { set: () => true },
    report: { add: () => 'added' },
    terminal: {
      key: () => terminalKey,
      caller: () => null,
    },
    cliAgents: {
      permissionCount: (id: string) => store.get(id)?.permissionCount ?? 0,
      pendingCount: (id: string) => store.get(id)?.pendingCount ?? 0,
      subscribeSessionEvents: (listener: (event: CliSessionEvent) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    sessions: {
      info: (id: string) => store.get(id)?.session ?? null,
      list: (projectPath: string) =>
        [...store.values()]
          .map((item) => item.session)
          .filter((s) => s.projectPath === projectPath),
      listAll: () => [...store.values()].map((item) => item.session),
      lastReply: async (id: string) => store.get(id)?.reply ?? null,
      history: async (id: string, before: number | undefined, limit: number) => {
        const turns = store.get(id)?.turns ?? []
        const bounded = before === undefined ? turns : turns.filter((t) => t.number < before)
        return { turns: bounded.slice(-limit), total: turns.length }
      },
      rename: () => {},
      work: () => [],
      archiveAfterTurn: () => {},
      archiveNow: async () => {},
      unarchive: async () => {},
      markRead: () => ({ cleared: true, attention: 'none' as const, when: 'now' as const }),
      start: async (callerId: string, params: Record<string, unknown>) => {
        startCalls.push({ callerId, params })
        const id = `cli-sess-${seq++}`
        const modeId = typeof params.mode === 'string' ? params.mode : 'auto'
        addSession(id, {
          title: typeof params.title === 'string' ? params.title : 'CLI Task',
          agentId: (params.agentId as AgentId) ?? 'codex',
          status: 'running',
          startedBy: callerId,
          projectPath: typeof params.projectPath === 'string' ? params.projectPath : '/repo/app',
          mode: { id: modeId, name: modeId },
          turns: [
            {
              number: 1,
              agentId: (params.agentId as AgentId) ?? 'codex',
              user: String(params.prompt ?? ''),
              assistant: '',
            },
          ],
        })
        return id
      },
      carried: () => ({}),
      agentOptions: (agentId: AgentId) => ({
        agentId,
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'gpt-5',
            choices: [
              { value: 'gpt-5', name: 'GPT-5' },
              { value: 'gpt-5-mini', name: 'GPT-5 Mini' },
            ],
          },
          {
            id: 'reasoning_effort',
            name: 'Effort',
            category: 'thought_level',
            type: 'select',
            value: 'high',
            choices: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
        levels: {},
      }),
      readOptions: async () => {},
      choices: async (id: string) => ({
        model: store.get(id)?.model ?? null,
        effort: store.get(id)?.effort ?? null,
      }),
      held: (id: string) => store.get(id)?.held ?? false,
      send: async (sessionId: string, text: string, _from: unknown, now: boolean) => {
        sendCalls.push({ sessionId, text, now })
        const entry = store.get(sessionId)!
        if (entry.session.status === 'running') {
          entry.pendingCount += 1
          return { delivered: 'queued' as const }
        }
        const nextNum = entry.turns.length + 1
        entry.turns.push({
          number: nextNum,
          agentId: entry.session.agentId,
          user: text,
          assistant: '',
        })
        entry.session.status = 'running'
        return { delivered: 'sent' as const }
      },
      stop: async () => ({
        stoppedTurn: false,
        clearedQueue: 0,
        stoppedSubagents: [],
        stoppedSessions: [],
        stoppedTasks: [],
        alreadyIdle: true,
      }),
      started: (callerId: string) =>
        [...store.values()].map((item) => item.session).filter((s) => s.startedBy === callerId),
      limits: () => ({ concurrent: 10, perDay: 100 }),
      name: () => 'Kettu CLI',
      agentName: () => 'Codex',
      agentLabel: (agentId: AgentId) => (agentId === 'codex' ? 'Codex' : 'Claude Code'),
      agents: () => [
        createAgentStatus('codex', 'Codex'),
        createAgentStatus('claude-code', 'Claude Code'),
      ],
      roles: async () => [],
      role: async () => null,
      mode: async (id: string) => store.get(id)?.mode ?? null,
      starterRank: () => null,
      offersFullAccess: () => true,
      startMode: () => 'full-access',
    },
  } as unknown as ArtifactServiceDeps

  const service = new ArtifactService(deps)
  services.push(service)
  await service.start()
  const baseUrl = `http://127.0.0.1:${service.listeningPort!}${CLI_AGENTS_PATH}`

  const post = async (
    body: unknown,
    options?: { headers?: Record<string, string>; signal?: AbortSignal },
  ) => {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${terminalKey}`,
        ...(options?.headers ?? {}),
      },
      body: JSON.stringify(body),
      ...(options?.signal ? { signal: options.signal } : {}),
    })
    return {
      status: res.status,
      json: (await res.json().catch(() => null)) as Record<string, unknown> | null,
    }
  }

  return {
    service,
    baseUrl,
    terminalKey,
    store,
    listeners,
    startCalls,
    sendCalls,
    addSession,
    emit,
    post,
  }
}

describe('CliAgentsService & ArtifactService /cli/agents security and RPC flows', () => {
  it('enforces default-disabled opt-in independently of external MCP', async () => {
    const h = await createCliHarness()

    // Status works when disabled and reports enabled: false
    const statusOff = await h.post({ action: 'status' })
    expect(statusOff.status).toBe(200)
    expect(statusOff.json).toEqual({ ok: true, data: { enabled: false } })

    // All operational actions are rejected with 403 disabled by default
    for (const req of [
      { action: 'list' },
      { action: 'sessions' },
      { action: 'run', project: '/repo/app', agent: 'codex', prompt: 'hi' },
      { action: 'show', id: 's1' },
      { action: 'history', id: 's1' },
      { action: 'send', id: 's1', prompt: 'hi' },
      { action: 'wait', id: 's1' },
    ]) {
      const res = await h.post(req)
      expect(res.status).toBe(403)
      expect(res.json).toMatchObject({ ok: false, code: 'disabled' })
    }

    // Enabling external MCP MUST NOT enable CLI agents
    await h.service.configureExternal({ enabled: true, httpEnabled: false, port: 0 }, null)
    const stillDisabled = await h.post({ action: 'list' })
    expect(stillDisabled.status).toBe(403)
    expect(stillDisabled.json).toMatchObject({ ok: false, code: 'disabled' })

    // Disabling external MCP and enabling CLI agents MUST allow /cli/agents while external stays off
    await h.service.configureExternal({ enabled: false, httpEnabled: false, port: 0 }, null)
    h.service.configureCliAgents({ enabled: true })
    const statusOn = await h.post({ action: 'status' })
    expect(statusOn.status).toBe(200)
    expect(statusOn.json).toEqual({ ok: true, data: { enabled: true } })

    const listRes = await h.post({ action: 'list' })
    expect(listRes.status).toBe(200)
    expect(listRes.json).toMatchObject({ ok: true })
  })

  it('stops working the moment it is turned off, a running wait included', async () => {
    const h = await createCliHarness()
    h.service.configureCliAgents({ enabled: true })
    h.addSession('cli-sess', { status: 'running' })
    const waiting = h.post({ action: 'wait', id: 'cli-sess', timeoutSec: 5 })
    await vi.waitFor(() => expect(h.listeners.size).toBe(1))

    h.service.configureCliAgents({ enabled: false })
    const waited = await waiting
    expect(waited.status).toBe(403)
    expect(waited.json).toMatchObject({ ok: false, code: 'disabled' })
    expect(h.listeners.size).toBe(0)
    const listed = await h.post({ action: 'list' })
    expect(listed.json).toMatchObject({ ok: false, code: 'disabled' })
    expect(String(listed.json?.message)).toContain('Command line')

    h.service.configureCliAgents({ enabled: true })
    expect((await h.post({ action: 'list' })).status).toBe(200)
  })

  it('names a command for each way Kettu is installed', () => {
    const none = { daemonCommand: null, bridge: null, appImage: null, dataArg: null }
    expect(cliAgentsCommand(none)).toBeNull()
    expect(cliAgentsCommand({ ...none, bridge: '/app/bridge', dataArg: '/my data' })).toEqual({
      command: '/app/bridge',
      args: ['agents', '--data', '/my data'],
    })
    expect(cliAgentsCommand({ ...none, daemonCommand: '/d/kettu', bridge: '/d/bridge' })).toEqual({
      command: '/d/kettu',
      args: ['agents'],
    })
    // The bridge's own path is inside the mount, which is gone after a restart.
    const image = cliAgentsCommand({
      ...none,
      bridge: '/tmp/.mount_Kettu/resources/helpers/kettu-mcp-bridge',
      appImage: '/home/me/Kettu.AppImage',
    })!
    expect(JSON.stringify(image)).not.toContain('.mount_')
    expect(image.args).toContain('/home/me/Kettu.AppImage')
    expect(image.args.at(-1)).toBe('agents')
  })

  it('rejects unauthenticated, wrong-token, browser Origin, and non-POST requests', async () => {
    const h = await createCliHarness()
    h.service.configureCliAgents({ enabled: true })

    const noAuth = await fetch(h.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'status' }),
    })
    expect(noAuth.status).toBe(401)

    const wrongAuth = await h.post(
      { action: 'status' },
      { headers: { Authorization: 'Bearer wrong' } },
    )
    expect(wrongAuth.status).toBe(401)

    const withOrigin = await h.post(
      { action: 'status' },
      { headers: { Origin: 'https://evil.example' } },
    )
    expect(withOrigin.status).toBe(403)

    const getRes = await fetch(h.baseUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${h.terminalKey}` },
    })
    expect(getRes.status).toBe(405)
  })

  it('enforces strict CLI session ownership and prevents accessing user or external MCP sessions', async () => {
    const h = await createCliHarness()
    h.service.configureCliAgents({ enabled: true })

    h.addSession('user-sess', { startedBy: null, title: 'User private session', reply: 'secret' })
    h.addSession('mcp-sess', {
      startedBy: EXTERNAL_MCP_STARTER,
      title: 'External MCP session',
      reply: 'mcp secret',
    })
    h.addSession('cli-sess', {
      startedBy: CLI_AGENTS_STARTER,
      title: 'CLI owned session',
      reply: 'cli answer',
      turns: [
        {
          number: 1,
          agentId: 'codex',
          user: 'hello',
          assistant: 'cli answer',
          reply: 'cli answer',
        },
      ],
    })

    // sessions only lists CLI-owned sessions
    const listed = await h.post({ action: 'sessions' })
    expect(listed.status).toBe(200)
    const sessions = (listed.json?.data as { sessions: Array<{ id: string }> }).sessions
    expect(sessions.map((s) => s.id)).toEqual(['cli-sess'])

    // Reject show, history, send, wait on user-owned and external-MCP-owned sessions
    for (const forbiddenId of ['user-sess', 'mcp-sess']) {
      for (const req of [
        { action: 'show', id: forbiddenId },
        { action: 'history', id: forbiddenId },
        { action: 'send', id: forbiddenId, prompt: 'hijack' },
        { action: 'wait', id: forbiddenId, timeoutSec: 1 },
      ]) {
        const res = await h.post(req)
        expect(res.status).toBe(403)
        expect(res.json).toMatchObject({ ok: false, code: 'not_allowed' })
      }
    }
    expect(h.sendCalls).toHaveLength(0)

    // CLI-owned session succeeds for show & history
    const shown = await h.post({ action: 'show', id: 'cli-sess' })
    expect(shown.status).toBe(200)
    expect(shown.json).toMatchObject({
      ok: true,
      data: { id: 'cli-sess', reply: 'cli answer', totalTurns: 1 },
    })
  })

  it('never escalates permission ceilings to Full access in list or run', async () => {
    const h = await createCliHarness()
    h.service.configureCliAgents({ enabled: true })

    const listed = await h.post({ action: 'list' })
    expect(listed.status).toBe(200)
    const agents = (
      listed.json?.data as { agents: Array<{ id: string; modes: Array<{ id: string }> }> }
    ).agents
    const codex = agents.find((a) => a.id === 'codex')
    const claude = agents.find((a) => a.id === 'claude-code')
    expect(codex?.modes.map((m) => m.id)).not.toContain('full-access')
    expect(claude?.modes.map((m) => m.id)).not.toContain('bypassPermissions')

    // Attempting to request Full access via run is explicitly rejected (fail-closed)
    for (const [agent, mode] of [
      ['codex', 'full-access'],
      ['codex', 'danger-full-access'],
      ['claude-code', 'bypassPermissions'],
    ] as const) {
      const denied = await h.post({
        action: 'run',
        project: '/repo/app',
        agent,
        mode,
        prompt: 'Review my patch',
      })
      expect(denied.status).toBe(403)
      expect(denied.json).toMatchObject({ ok: false, code: 'not_allowed' })
    }
    expect(h.startCalls).toHaveLength(0)

    // Allowed non-full-access mode starts cleanly under CLI_AGENTS_STARTER
    const started = await h.post({
      action: 'run',
      project: '/repo/app',
      agent: 'codex',
      mode: 'auto',
      prompt: 'Review my patch',
    })
    expect(started.status).toBe(200)
    expect(h.startCalls).toHaveLength(1)
    expect(h.startCalls[0]!.callerId).toBe(CLI_AGENTS_STARTER)
    expect(started.json).toMatchObject({
      ok: true,
      data: {
        turn: 1,
        modeLowered: false,
      },
    })
  })

  it('supports run, send (sent & queued), full untruncated replies, history pagination, and event-driven wait', async () => {
    const h = await createCliHarness()
    h.service.configureCliAgents({ enabled: true })

    // 1. Run creates turn 1
    const runRes = await h.post({
      action: 'run',
      project: '/repo/app',
      agent: 'codex',
      title: 'Code Review',
      prompt: 'Check diff',
    })
    expect(runRes.status).toBe(200)
    const sessionId = (runRes.json?.data as { id: string; turn: number }).id
    expect((runRes.json?.data as { turn: number }).turn).toBe(1)

    // 2. Event-driven wait blocks until turn 1 completes and returns full untruncated reply (>10KB)
    const longReply = 'R'.repeat(12_500)
    const waitPromise = h.post({ action: 'wait', id: sessionId, turn: 1, timeoutSec: 5 })
    await vi.waitFor(() => expect(h.listeners.size).toBe(1), { timeout: 10_000 })

    const live = h.store.get(sessionId)!
    live.reply = longReply
    live.turns[0]!.assistant = longReply
    live.turns[0]!.reply = longReply
    live.session.status = 'ready'
    h.emit({ hostId: null, sessionId, kind: 'turn_ended' })

    const waited = await waitPromise
    expect(waited.status).toBe(200)
    expect(waited.json).toMatchObject({
      ok: true,
      data: {
        id: sessionId,
        status: 'completed',
        turn: 1,
        reply: longReply,
      },
    })
    expect(h.listeners.size).toBe(0)

    // 3. Send follow-up starts turn 2, then send while busy returns queued turn 3
    const send2 = await h.post({ action: 'send', id: sessionId, prompt: 'Fix warning' })
    expect(send2.status).toBe(200)
    expect(send2.json).toMatchObject({
      ok: true,
      data: { id: sessionId, delivered: 'sent', turn: 2 },
    })
    const send3 = await h.post({ action: 'send', id: sessionId, prompt: 'Run tests' })
    expect(send3.status).toBe(200)
    expect(send3.json).toMatchObject({
      ok: true,
      data: { id: sessionId, delivered: 'queued', turn: 3 },
    })

    // 4. Waiting for already-completed turn 1 while turn 2 is running returns turn 1's reply immediately
    const waitTurn1 = await h.post({ action: 'wait', id: sessionId, turn: 1, timeoutSec: 2 })
    expect(waitTurn1.status).toBe(200)
    expect(waitTurn1.json).toMatchObject({
      ok: true,
      data: { status: 'completed', turn: 1, reply: longReply },
    })

    // 5. Waiting on turn 2 resolves on awaiting_permission event
    const waitPermPromise = h.post({ action: 'wait', id: sessionId, turn: 2, timeoutSec: 5 })
    await vi.waitFor(() => expect(h.listeners.size).toBe(1), { timeout: 10_000 })
    live.session.status = 'awaiting_permission'
    live.permissionCount = 2
    h.emit({ hostId: null, sessionId, kind: 'update' })
    const waitedPerm = await waitPermPromise
    expect(waitedPerm.status).toBe(200)
    expect(waitedPerm.json).toMatchObject({
      ok: true,
      data: { status: 'awaiting_permission', permissionCount: 2, turn: 2 },
    })

    // 6. History pagination with before & limit
    live.turns[1]!.assistant = 'Turn 2 reply'
    live.turns[1]!.reply = 'Turn 2 reply'
    const hist = await h.post({ action: 'history', id: sessionId, before: 2, limit: 1 })
    expect(hist.status).toBe(200)
    expect(hist.json).toMatchObject({
      ok: true,
      data: { totalTurns: 2, moreBefore: null },
    })
    expect(
      (hist.json?.data as { turns: Array<{ number: number }> }).turns.map((t) => t.number),
    ).toEqual([1])
  })

  it('handles held, error, timeout, and client abort cleanly in wait without leaking listeners', async () => {
    const h = await createCliHarness()
    h.service.configureCliAgents({ enabled: true })

    // Held session returns immediately with status: 'held'
    h.addSession('held-sess', { status: 'ready', held: true, turns: [] })
    const heldRes = await h.post({ action: 'wait', id: 'held-sess', timeoutSec: 5 })
    expect(heldRes.status).toBe(200)
    expect(heldRes.json).toMatchObject({ ok: true, data: { status: 'held', held: true, turn: 1 } })

    // Failed session returns immediately with status: 'error'
    h.addSession('err-sess', { status: 'failed', error: 'Agent exited unexpectedly' })
    const errRes = await h.post({ action: 'wait', id: 'err-sess', timeoutSec: 5 })
    expect(errRes.status).toBe(200)
    expect(errRes.json).toMatchObject({
      ok: true,
      data: { status: 'error', error: 'Agent exited unexpectedly' },
    })

    // Timeout returns status: 'timeout' and unsubscribes
    h.addSession('slow-sess', {
      status: 'running',
      turns: [{ number: 1, agentId: 'codex', user: 'go', assistant: '' }],
    })
    const timedOut = await h.post({ action: 'wait', id: 'slow-sess', timeoutSec: 0.05 })
    expect(timedOut.status).toBe(200)
    expect(timedOut.json).toMatchObject({ ok: true, data: { status: 'timeout' } })
    expect(h.listeners.size).toBe(0)

    // Client abort unsubscribes listener cleanly
    const abort = new AbortController()
    const abortedPromise = h.post(
      { action: 'wait', id: 'slow-sess', timeoutSec: 10 },
      { signal: abort.signal },
    )
    await vi.waitFor(() => expect(h.listeners.size).toBe(1), { timeout: 10_000 })
    abort.abort()
    await expect(abortedPromise).rejects.toThrow()
    // The service hears of the abort only once the closed connection reaches it.
    await vi.waitFor(() => expect(h.listeners.size).toBe(0), { timeout: 10_000 })
  })
})

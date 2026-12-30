import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, Project, SessionSummary } from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import { forbiddenToDevices } from '@shared/remote/allow-list'
import { LOCAL_API_FILE, LocalApiService, type LocalApiDeps } from './local-api'

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    agentId: 'claude-code',
    projectPath: '/tmp/proj',
    scratch: false,
    title: 'Test Session',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1000,
    updatedAt: 2000,
    parentId: null,
    origin: 'user',
    routine: null,
    task: null,
    bot: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    prs: [],
    cache: null,
    model: 'sonnet',
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: 'acp-1',
    plan: null,
    turnStartedAt: null,
    activity: null,
    phase: null,
    lastTurn: null,
    stillRunning: null,
    ...overrides,
  }
}

describe('LocalApiService', () => {
  const dirs: string[] = []
  const services: LocalApiService[] = []

  afterEach(async () => {
    while (services.length > 0) {
      await services.pop()!.stop()
    }
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true })
    }
  })

  async function setup(overrides: Partial<LocalApiDeps> = {}, startEnabled = true) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-local-api-'))
    dirs.push(dir)
    const summary = makeSummary()
    const onListeningChange = vi.fn()
    const deps: LocalApiDeps = {
      userDataPath: dir,
      appVersion: '0.2.1-test',
      defaultAgent: () => 'claude-code',
      agents: () =>
        [
          {
            id: 'claude-code',
            harnessId: 'claude-code',
            name: 'Claude Code',
            state: 'ready',
          },
          {
            id: 'pi',
            harnessId: 'pi',
            name: 'Pi',
            state: 'not-installed',
          },
        ] as unknown as AgentStatus[],
      projects: () =>
        [
          {
            path: '/tmp/proj',
            name: 'proj',
            addedAt: 1,
            lastOpenedAt: 2,
          },
        ] as unknown as Project[],
      addProject: vi.fn(
        async (folderPath: string) =>
          ({
            path: folderPath,
            name: path.basename(folderPath),
            addedAt: 1,
            lastOpenedAt: 2,
          }) as unknown as Project,
      ),
      listSessions: vi.fn(() => [summary]),
      readSession: vi.fn(async (id: string) =>
        id === 'sess-1'
          ? {
              session: summary,
              messages: [
                { role: 'user' as const, text: 'hello', runId: 'sess-1:ordinal:1', at: 1000 },
                {
                  role: 'assistant' as const,
                  text: 'hi there',
                  runId: 'sess-1:ordinal:1',
                  at: 1500,
                },
              ],
              itemCount: 2,
              turnCount: 1,
            }
          : null,
      ),
      startSession: vi.fn(async (params) => ({
        session: makeSummary({
          id: 'sess-new',
          title: params.title ?? 'New',
          agentId: params.agentId,
          status: 'running',
        }),
        runId: 'sess-new:ordinal:1',
      })),
      sendSession: vi.fn(async (sessionId: string) => ({
        sessionId,
        delivered: 'sent' as const,
        runId: `${sessionId}:ordinal:2`,
      })),
      sendBotMain: vi.fn(async (botId: string) => ({
        sessionId: `main-${botId}`,
        delivered: 'sent' as const,
        runId: `main-${botId}:ordinal:1`,
      })),
      cancelSession: vi.fn(async () => undefined),
      archiveSession: vi.fn(async () => undefined),
      listBots: () =>
        [
          {
            id: 'bot-1',
            handle: 'bear',
            name: 'Bear',
            mainSessionId: 'bot-main-1',
            chats: [{ id: 'chat-1', sessionId: 'bot-chat-1', title: 'Side chat' }],
          },
          {
            id: 'bot-2',
            handle: 'fox',
            name: 'Fox',
            mainSessionId: null,
            chats: [],
          },
        ] as unknown as BotView[],
      createBotChat: vi.fn(async ({ botId, title }) => ({
        botId,
        chatId: 'chat-new',
        sessionId: 'bot-chat-new',
        title: title ?? '',
      })),
      onListeningChange,
      log: () => undefined,
      ...overrides,
    }
    const service = new LocalApiService(deps)
    services.push(service)
    await service.init()
    if (startEnabled) {
      await service.save({ enabled: true })
    }
    return { dir, service, deps, onListeningChange }
  }

  it('stays disabled by default until explicitly enabled', async () => {
    const { dir, service } = await setup({}, false)
    expect(service.status().running).toBe(false)
    expect(service.status().config.enabled).toBe(false)
    expect(service.status().config.maxMode).toBe('auto')
    expect(service.status().config.allowSendToUserSessions).toBe(false)
    await expect(stat(path.join(dir, LOCAL_API_FILE))).rejects.toThrow()
  })

  it('forbids paired remote devices from calling localApi control methods', () => {
    expect(forbiddenToDevices('localApi.status', undefined)).toBe(true)
    expect(forbiddenToDevices('localApi.save', { enabled: true })).toBe(true)
    expect(forbiddenToDevices('localApi.rotateToken', undefined)).toBe(true)
  })

  it('binds loopback, writes 0600 local-api.json, notifies port changes, and enforces Bearer auth', async () => {
    const { dir, service, onListeningChange } = await setup()
    const status = service.status()
    expect(status.running).toBe(true)
    expect(status.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(onListeningChange).toHaveBeenCalledWith(status.port)

    const connPath = path.join(dir, LOCAL_API_FILE)
    const conn = JSON.parse(await readFile(connPath, 'utf8'))
    expect(conn.version).toBe(2)
    expect(conn.url).toBe(status.url)
    expect(conn.token).toBe(status.token)
    if (process.platform !== 'win32') {
      const info = await stat(connPath)
      expect(info.mode & 0o777).toBe(0o600)
    }

    const unauth = await fetch(`${status.url}/health`)
    expect(unauth.status).toBe(401)

    const badToken = await fetch(`${status.url}/health`, {
      headers: { Authorization: 'Bearer wrong-token' },
    })
    expect(badToken.status).toBe(401)

    const ok = await fetch(`${status.url}/health`, {
      headers: { Authorization: `Bearer ${status.token}` },
    })
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as {
      ok: boolean
      version: string
      capabilities: string[]
      maxMode: string
    }
    expect(body.ok).toBe(true)
    expect(body.version).toBe('0.2.1-test')
    expect(body.capabilities).toEqual(['images', 'bot-chats'])
    expect(body.maxMode).toBe('auto')

    await service.stop()
    expect(onListeningChange).toHaveBeenCalledWith(null)
    await expect(stat(connPath)).rejects.toThrow()
  })

  it('enforces maxMode ceiling and session ownership isolation', async () => {
    const { service, deps } = await setup()
    const { url, token } = service.status()
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }

    // Default ceiling is auto: requesting full-access must be rejected.
    const deniedStart = await fetch(`${url}/sessions/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'hi', mode: 'full-access' }),
    })
    expect(deniedStart.status).toBe(403)

    // Starting within ceiling succeeds and marks the new session as API-owned.
    const started = await fetch(`${url}/sessions/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'hi', mode: 'auto' }),
    })
    expect(started.status).toBe(200)

    // Sending to an unowned user session is blocked while allowSendToUserSessions is false.
    const blockedSend = await fetch(`${url}/sessions/sess-1/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'ping' }),
    })
    expect(blockedSend.status).toBe(403)

    // Sending to the API-owned session and Bot chats is allowed.
    const ownedSend = await fetch(`${url}/sessions/sess-new/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'follow up' }),
    })
    expect(ownedSend.status).toBe(200)

    const botChatSend = await fetch(`${url}/sessions/bot-chat-1/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'hello bot' }),
    })
    expect(botChatSend.status).toBe(200)

    // Opting in allows sending to user sessions too.
    await service.save({ allowSendToUserSessions: true })
    const allowedSend = await fetch(`${url}/sessions/sess-1/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'ping again' }),
    })
    expect(allowedSend.status).toBe(200)
    expect(deps.sendSession).toHaveBeenCalledWith('sess-1', 'ping again', false, undefined)
  })

  it('validates image inputs, supports Bot chat creation and Bot main fallback, and rotates tokens', async () => {
    const { service, deps } = await setup()
    const { url, token } = service.status()
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }

    // Invalid image MIME rejected with 400.
    const badImg = await fetch(`${url}/bots/bear/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: 'check',
        images: [{ mimeType: 'application/pdf', data: 'AAAA' }],
      }),
    })
    expect(badImg.status).toBe(400)

    // Valid image forwarded to Bot main session.
    const goodImg = await fetch(`${url}/bots/bear/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: 'check',
        images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      }),
    })
    expect(goodImg.status).toBe(200)
    expect(deps.sendSession).toHaveBeenCalledWith('bot-main-1', 'check', false, [
      { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ])

    // Bot without mainSessionId falls back to sendBotMain.
    const foxSend = await fetch(`${url}/bots/@fox/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'wake up' }),
    })
    expect(foxSend.status).toBe(200)
    expect(deps.sendBotMain).toHaveBeenCalledWith('bot-2', 'wake up', undefined)

    // Creating a Bot sibling chat works.
    const chatRes = await fetch(`${url}/bots/bear/chats`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Issue triage', prompt: 'start' }),
    })
    expect(chatRes.status).toBe(200)
    const chatBody = (await chatRes.json()) as { ok: boolean; sessionId: string }
    expect(chatBody.ok).toBe(true)
    expect(chatBody.sessionId).toBe('bot-chat-new')

    // Token rotation invalidates old token and activates the new token.
    const rotated = await service.rotateToken()
    expect(rotated.token).not.toBe(token)
    expect((await fetch(`${url}/health`, { headers })).status).toBe(401)
    expect(
      (await fetch(`${url}/health`, { headers: { Authorization: `Bearer ${rotated.token}` } }))
        .status,
    ).toBe(200)
  })

  it('streams SSE ready and session.summary events', async () => {
    const { service } = await setup()
    const { url, token } = service.status()
    const ac = new AbortController()
    const res = await fetch(`${url}/events`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ac.signal,
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()

    const first = decoder.decode((await reader.read()).value)
    expect(first).toContain('event: ready')

    service.emitSessionSummary(makeSummary({ status: 'running' }))
    const second = decoder.decode((await reader.read()).value)
    expect(second).toContain('event: session.summary')
    expect(second).toContain('"status":"running"')
    ac.abort()
  })
})

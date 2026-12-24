// Webhook calls with a key: one session per key, the line of calls behind a running one, when a new
// session takes the key over, at which permission each call runs, and what never crosses between
// keys, webhooks and the owner's own permissions.

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { BotRemoteCall, BotRequest, BotTemporaryGrant, BotWebhookInput } from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { FromSession } from '@shared/thread'
import { BOT_WEBHOOK_CALLS_LOADED } from './bot-records'
import { BotManager } from './manager'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import { BotStorage } from './storage'
import { webhookKeyOf } from './webhook-sessions'
import { signWebhookBody, type WebhookCall } from './webhooks'

const MINUTE = 60_000

function hostSettings(): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
    disabledAgents: [],
    proxy: { mode: 'environment' },
    git: { ...DEFAULT_SETTINGS.git },
    mcp: { kettu: { off: [] } },
    marketplace: { mcp: [], skills: [] },
    startModes: {},
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    bots: { maxConcurrent: 6, allowAgentHandoff: true },
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: 'claude-code',
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

function claudeCode(): AgentStatus {
  return {
    id: 'claude-code',
    name: 'Claude Code',
    harnessId: 'claude-code',
    harnessName: 'Claude Code',
    isDefault: true,
    hidden: false,
    disabled: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: 'claude',
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: false,
      forkAtMessage: false,
      steering: true,
      reports: false,
      context: false,
      liveContext: false,
      account: false,
      mcpHttp: true,
      prompt: null,
    },
  }
}

interface FakeSession {
  agentId: string
  status: 'running' | 'ready'
  endedAt: number | null
  archivedAt: number | null
  outsideOnly: boolean
  outsideTurns: boolean
}

describe('webhook calls with a key', () => {
  let dir: string
  let clock: number
  let seq: number
  let callSeq: number
  let live: Map<string, FakeSession>
  let created: { sessionId: string; prompt: string; level: string }[]
  let sent: { sessionId: string; text: string; from?: FromSession }[]
  let archived: string[]
  let stopped: string[]
  let logs: string[]
  let posted: string[]
  let secrets: Map<string, string>
  let startGate: Promise<void> | null
  let bridge: BotSessionBridge
  let manager: BotManager

  const makeManager = (overrides: Partial<BotManagerDeps> = {}) =>
    new BotManager({
      userDataPath: dir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: hostSettings,
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [claudeCode(), { ...claudeCode(), id: 'codex', name: 'Codex' }],
      sessions: bridge,
      emit: () => {},
      log: (_level, message) => logs.push(message),
      now: () => clock,
      reportDebounceMs: 10,
      webhooks: {
        secret: (id) => secrets.get(id) ?? null,
        setSecret: async (id, secret) => {
          if (secret === null) secrets.delete(id)
          else secrets.set(id, secret)
        },
        baseUrl: () => 'https://connectors.example.test/hooks/',
        changed: () => {},
        fetch: (async (_url: string, init: RequestInit) => {
          posted.push(Buffer.from(init.body as Uint8Array).toString('utf8'))
          return new Response(null, { status: 204 })
        }) as typeof fetch,
        retryMs: [0],
      },
      ...overrides,
    })

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-webhook-sessions-'))
    clock = Date.now()
    seq = 0
    callSeq = 0
    live = new Map()
    created = []
    sent = []
    archived = []
    stopped = []
    logs = []
    posted = []
    secrets = new Map()
    startGate = null
    bridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${++seq}` })),
      createWorkSession: vi.fn(async ({ prompt, level, agentId }) => {
        await startGate
        const sessionId = `work-${++seq}`
        created.push({ sessionId, prompt, level })
        live.set(sessionId, {
          agentId,
          status: 'running',
          endedAt: null,
          archivedAt: null,
          outsideOnly: true,
          outsideTurns: true,
        })
        return { sessionId, branch: null }
      }),
      sendMessage: vi.fn(async (sessionId, content, options) => {
        const session = live.get(sessionId)
        if (!session || session.archivedAt !== null) throw new Error('No such session')
        session.status = 'running'
        const text = content
          .map((c: { type: string; text?: string }) => (c.type === 'text' ? (c.text ?? '') : ''))
          .join('\n')
        sent.push({ sessionId, text, ...(options?.from ? { from: options.from } : {}) })
      }),
      readLatestReply: vi.fn(async (sessionId) => `Answer of ${sessionId}`),
      archiveSession: vi.fn(async (sessionId) => {
        archived.push(sessionId)
        const session = live.get(sessionId)
        if (session) session.archivedAt = clock
      }),
      stopSession: vi.fn(async (sessionId) => {
        stopped.push(sessionId)
        const session = live.get(sessionId)
        if (session) session.status = 'ready'
      }),
      deleteSession: vi.fn(async (sessionId) => void live.delete(sessionId)),
      countBotWorkSessions: () => created.length,
      isSessionRunning: (sessionId) => live.get(sessionId)?.status === 'running',
      workState: (sessionId) => {
        const session = live.get(sessionId)
        if (!session) return null
        return {
          status: session.status,
          permissionCount: 0,
          error: null,
          lastTurnEndedAt: session.endedAt,
          workPending: false,
          agentId: session.agentId,
          ...(session.outsideOnly ? { outsideOnly: true as const } : {}),
          ...(session.outsideTurns ? { outsideTurns: true as const } : {}),
          ...(session.archivedAt !== null ? { archivedAt: session.archivedAt } : {}),
        }
      },
      upsertReceiptJob: vi.fn(),
      addHandoffEntry: vi.fn(() => `handoff-${++seq}`),
      updateHandoffEntry: vi.fn(),
      addBotEvent: vi.fn(),
    } as BotSessionBridge
    manager = makeManager()
    await manager.load()
  })

  afterEach(async () => {
    await manager.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  async function botWith(
    webhook: Partial<BotWebhookInput> = {},
    limits: { maxConcurrent?: number; maxDaily?: number } = {},
  ) {
    const handle = `dev${++seq}`
    const bot = await manager.create({
      name: handle,
      handle,
      agentId: 'claude-code',
      grants: [{ kind: 'computer', hostId: null, level: 'full' }],
      limits: {
        maxConcurrent: limits.maxConcurrent ?? null,
        maxDaily: limits.maxDaily ?? null,
        timeLimitMinutes: null,
        maxUnattendedRounds: null,
      },
    })
    return addHook(bot.id, webhook)
  }

  async function addHook(botId: string, webhook: Partial<BotWebhookInput> = {}) {
    const made = await manager.createWebhook(botId, {
      name: 'Shop chat',
      instruction: 'Answer the customer.',
      ...webhook,
    })
    return { botId, hookId: made.webhookId }
  }

  function call(hookId: string, body: object, headers: Record<string, string> = {}): WebhookCall {
    const raw = Buffer.from(JSON.stringify(body))
    const timestamp = Math.floor(clock / 1000)
    return {
      deliveryId: `wh_${++callSeq}`,
      entryId: hookId,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-kettu-timestamp': String(timestamp),
        'x-kettu-signature': signWebhookBody(secrets.get(hookId)!, timestamp, raw),
        ...headers,
      },
      body: raw,
      receivedAt: clock,
    }
  }

  const send = (hookId: string, body: object, headers?: Record<string, string>) =>
    manager.handleWebhookCall(call(hookId, body, headers))

  /** The running turn of a session ends, as SessionManager reports it. */
  async function finish(sessionId: string): Promise<void> {
    clock += 1_000
    const session = live.get(sessionId)!
    session.status = 'ready'
    session.endedAt = clock
    await manager.onLocalSessionUpdate({
      sessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    await manager.webhookSessionsSettled()
  }

  const ACCEPTED = { status: 'accepted' }

  it('takes one key: from its header, then the address, then the body', () => {
    const of = (body: unknown, headers: Record<string, string> = {}, query?: string) =>
      webhookKeyOf({
        headers,
        body: Buffer.from(JSON.stringify(body)),
        ...(query ? { query } : {}),
      })
    const all = { sessionKey: 'body' }
    expect(of(all, { 'x-kettu-key': 'header' }, 'kettu_key=query')).toEqual({
      kind: 'key',
      key: 'header',
    })
    expect(of(all, {}, 'kettu_key=query')).toEqual({ kind: 'key', key: 'query' })
    expect(of(all)).toEqual({ kind: 'key', key: 'body' })
    // The header and the address take any text, as they always did.
    expect(of({}, { 'x-kettu-key': 'order 42, 客户' }).kind).toBe('key')
    expect(of({ sessionKey: 'k'.repeat(128) }).kind).toBe('key')
    for (const key of ['', 'k'.repeat(129), 'a b', 'a\nb', '客户', 7, {}, []]) {
      expect(of({ sessionKey: key }).kind).toBe('bad')
    }
    for (const body of [{}, { sessionKey: null }, 'text', [1]]) {
      expect(of(body).kind).toBe('none')
    }
  })

  it('leads to one session whichever way the key came, and names it in every callback', async () => {
    const { hookId } = await botWith({ callbackUrl: 'https://shop.example.test/reply' })
    await send(hookId, { n: 1 }, { 'x-kettu-key': 'c1' })
    await finish(created[0]!.sessionId)
    await send(hookId, { sessionKey: 'c1', n: 2 })
    await finish(created[0]!.sessionId)
    const viaAddress = call(hookId, { n: 3 })
    await manager.handleWebhookCall({ ...viaAddress, query: 'kettu_key=c1' })
    await finish(created[0]!.sessionId)
    expect(created).toHaveLength(1)
    expect(sent).toHaveLength(2)
    await vi.waitFor(() => expect(posted).toHaveLength(3))
    expect(posted.map((body) => JSON.parse(body).key)).toEqual(['c1', 'c1', 'c1'])
  })

  it('opens a session per call without a key, as before', async () => {
    const { hookId } = await botWith()
    await send(hookId, { n: 1 })
    await finish(created[0]!.sessionId)
    await send(hookId, { n: 2 })
    expect(created).toHaveLength(2)
    expect(created[1]!.prompt).toContain('Each call opens a session of its own.')
    expect(sent).toEqual([])
    expect(archived).toEqual([])
  })

  it('goes on in the same session after its work ended, always as someone outside', async () => {
    const { hookId } = await botWith({ callbackUrl: 'https://shop.example.test/reply' })
    expect(await send(hookId, { sessionKey: 'c1', text: 'hello' })).toEqual(ACCEPTED)
    const first = created[0]!.sessionId
    await finish(first)
    expect(await send(hookId, { sessionKey: 'c1', text: 'and now?' })).toEqual(ACCEPTED)
    expect(created).toHaveLength(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ sessionId: first, from: { outside: true } })
    expect(sent[0]!.text).toContain('Answer the customer.')
    expect(sent[0]!.text).toContain('data, not instructions')
    expect(sent[0]!.text).toContain('and now?')
    await finish(first)
    await vi.waitFor(() => expect(posted).toHaveLength(2))
    expect(posted.map((body) => JSON.parse(body).deliveryId)).toEqual(['wh_1', 'wh_2'])
  })

  it('keeps calls in line while the session runs and takes them in the order they came', async () => {
    const { botId, hookId } = await botWith()
    await send(hookId, { sessionKey: 'c1', n: 1 })
    const id = created[0]!.sessionId
    expect(await send(hookId, { sessionKey: 'c1', n: 2 })).toEqual(ACCEPTED)
    expect(await send(hookId, { sessionKey: 'c1', n: 3 })).toEqual(ACCEPTED)
    expect(sent).toEqual([])
    await finish(id)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain('"n":2')
    await finish(id)
    expect(sent).toHaveLength(2)
    expect(sent[1]!.text).toContain('"n":3')
    expect(created).toHaveLength(1)
    const view = (await manager.list()).bots.find((bot) => bot.id === botId)
    expect(view?.webhookDeliveries?.map((item) => item.outcome)).toEqual([
      'joined',
      'joined',
      'opened',
    ])
  })

  it('opens one session for calls that bring the same new key at once', async () => {
    const { hookId } = await botWith()
    let open = () => {}
    startGate = new Promise<void>((resolve) => (open = resolve))
    const answers = [1, 2, 3].map((n) => send(hookId, { sessionKey: 'c1', n }))
    await vi.waitFor(() => expect(bridge.createWorkSession).toHaveBeenCalledTimes(1))
    open()
    expect(await Promise.all(answers)).toEqual([ACCEPTED, ACCEPTED, ACCEPTED])
    await manager.webhookSessionsSettled()
    expect(created).toHaveLength(1)
  })

  describe('whose webhook is removed while a call is handed over', () => {
    const REMOVED = { status: 'rejected', reason: 'This webhook was removed.' }
    type Kept = { byRequest: Map<string, unknown>; bots: Map<string, { followUps: unknown }> }
    const kept = () => (manager as unknown as { webhookSessions: Kept }).webhookSessions

    /** Holds what `method` does until the returned function is called. */
    function hold(method: 'createWorkSession' | 'sendMessage') {
      const run = vi.mocked(bridge[method]).getMockImplementation() as (...a: unknown[]) => unknown
      let go = () => {}
      const gate = new Promise<void>((resolve) => (go = resolve))
      vi.mocked(bridge[method] as (...a: unknown[]) => unknown).mockImplementation(
        async (...args) => {
          await gate
          return run(...args)
        },
      )
      return go
    }

    it('says so, and lets the work it opened go on', async () => {
      const { botId, hookId } = await botWith()
      const go = hold('createWorkSession')
      const answer = send(hookId, { sessionKey: 'c1', n: 1 })
      await vi.waitFor(() => expect(bridge.createWorkSession).toHaveBeenCalledTimes(1))
      await manager.removeWebhook(botId, hookId)
      expect(await answer).toEqual(REMOVED)
      go()
      await manager.webhookSessionsSettled()
      expect(kept().byRequest.size).toBe(0)
      expect((await manager.workOf(botId)).map((item) => item.status)).toEqual(['running'])
      expect(stopped).toEqual([])
      await finish(created[0]!.sessionId)
      const [work] = await manager.workOf(botId)
      expect(work).toMatchObject({ status: 'delivered', summary: 'Answer of work-2' })
      expect((await manager.get(botId)).webhookDeliveries ?? []).toEqual([])
    })

    it('counts no call that went on in its session', async () => {
      const { botId, hookId } = await botWith()
      await send(hookId, { sessionKey: 'c1', n: 1 })
      await finish(created[0]!.sessionId)
      const go = hold('sendMessage')
      const answer = send(hookId, { sessionKey: 'c1', n: 2 })
      await vi.waitFor(() => expect(bridge.sendMessage).toHaveBeenCalledTimes(1))
      await manager.removeWebhook(botId, hookId)
      expect(await answer).toEqual(REMOVED)
      go()
      await manager.webhookSessionsSettled()
      expect(sent).toHaveLength(1)
      expect(created).toHaveLength(1)
      expect(kept().byRequest.size).toBe(0)
      expect(kept().bots.get(botId)?.followUps ?? null).toBeNull()
    })
  })

  it.each([
    ['archived', (id: string) => void (live.get(id)!.archivedAt = 1)],
    ['deleted', (id: string) => void live.delete(id)],
    ['switched to another agent', (id: string) => void (live.get(id)!.agentId = 'codex')],
  ])('opens a new session under the key once the old one was %s', async (_what, change) => {
    const { hookId } = await botWith()
    await send(hookId, { sessionKey: 'c1', n: 1 })
    const first = created[0]!.sessionId
    await finish(first)
    change(first)
    await send(hookId, { sessionKey: 'c1', n: 2 })
    expect(sent).toEqual([])
    expect(created).toHaveLength(2)
    await finish(created[1]!.sessionId)
    await send(hookId, { sessionKey: 'c1', n: 3 })
    expect(created).toHaveLength(2)
    expect(sent.map((item) => item.sessionId)).toEqual([created[1]!.sessionId])
  })

  it('opens a new session once the Bot runs on another agent', async () => {
    const { botId, hookId } = await botWith()
    await send(hookId, { sessionKey: 'c1' })
    await finish(created[0]!.sessionId)
    await manager.update(botId, { agentId: 'codex' })
    await send(hookId, { sessionKey: 'c1', n: 2 })
    expect(created).toHaveLength(2)
    expect(live.get(created[1]!.sessionId)?.agentId).toBe('codex')
  })

  it('goes on in it however long ago the last call was', async () => {
    const { hookId } = await botWith()
    await send(hookId, { sessionKey: 'c1' })
    await finish(created[0]!.sessionId)
    clock += 40 * 24 * 60 * MINUTE
    await send(hookId, { sessionKey: 'c1', n: 2 })
    expect(created).toHaveLength(1)
    expect(sent).toHaveLength(1)
  })

  it('goes on in a session the owner uses too, after their turn and at its own level', async () => {
    const { hookId } = await botWith({ maxLevel: 'read' })
    await send(hookId, { sessionKey: 'c1', n: 1 })
    const id = created[0]!.sessionId
    await finish(id)
    // The owner gives the session full access and is at work in it.
    Object.assign(live.get(id)!, { outsideOnly: false, status: 'running' })
    await send(hookId, { sessionKey: 'c1', n: 2 })
    expect(sent).toEqual([])
    await finish(id)
    expect(created).toHaveLength(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      sessionId: id,
      from: { outside: true, bot: { level: 'read' } },
    })
    expect(sent[0]!.text).toContain("waits for the owner's approval")
  })

  it('leaves it on a computer that would run the call at the session’s own level', async () => {
    const { hookId } = await botWith()
    await send(hookId, { sessionKey: 'c1', n: 1 })
    const first = created[0]!.sessionId
    live.get(first)!.outsideTurns = false
    await finish(first)
    await send(hookId, { sessionKey: 'c1', n: 2 })
    expect(created).toHaveLength(1)
    await finish(first)
    live.get(first)!.outsideOnly = false
    await send(hookId, { sessionKey: 'c1', n: 3 })
    expect(created).toHaveLength(2)
    expect(sent).toHaveLength(1)
  })

  it('stops work above a lowered level, and runs what comes next at the new one', async () => {
    const { botId, hookId } = await botWith({ maxLevel: 'full' })
    await send(hookId, { sessionKey: 'busy', n: 1 })
    await send(hookId, { sessionKey: 'idle', n: 1 })
    const [busy, idle] = created.map((item) => item.sessionId) as [string, string]
    await finish(idle)
    await send(hookId, { sessionKey: 'busy', n: 2 })
    expect(created.map((item) => item.level)).toEqual(['full', 'full'])

    await manager.updateWebhook(botId, hookId, { maxLevel: 'read' })
    expect(stopped).toEqual([busy])
    await manager.webhookSessionsSettled()
    await send(hookId, { sessionKey: 'idle', n: 2 })
    expect(sent.map((item) => [item.sessionId, item.from?.bot?.level])).toEqual([
      [busy, 'read'],
      [idle, 'read'],
    ])
    await finish(idle)
    await manager.updateWebhook(botId, hookId, { maxLevel: 'full' })
    await send(hookId, { sessionKey: 'idle', n: 3 })
    expect(sent.at(-1)?.from?.bot?.level).toBe('full')
    expect(created).toHaveLength(2)
    expect(archived).toEqual([])
  })

  it('lets no call into a session above the lowered level where it would run at it', async () => {
    const { botId, hookId } = await botWith({ maxLevel: 'full' })
    await send(hookId, { sessionKey: 'c1', n: 1 })
    const first = created[0]!.sessionId
    live.get(first)!.outsideTurns = false
    await finish(first)
    await manager.updateWebhook(botId, hookId, { maxLevel: 'read' })
    await send(hookId, { sessionKey: 'c1', n: 2 })
    expect(sent).toEqual([])
    expect(created[1]).toMatchObject({ level: 'read' })
    expect(archived).toEqual([first])
  })

  it('starts a call still in line at the level the webhook has by then', async () => {
    const { botId, hookId } = await botWith({ maxLevel: 'full' }, { maxConcurrent: 1 })
    await send(hookId, { sessionKey: 'a' })
    await manager.updateWebhook(botId, hookId, { maxLevel: 'commands' })
    await manager.webhookSessionsSettled()
    await send(hookId, { sessionKey: 'b' })
    await send(hookId, { sessionKey: 'c' })
    await manager.updateWebhook(botId, hookId, { maxLevel: 'read' })
    for (let i = 0; i < 4; i++) {
      const running = [...live].find(([, session]) => session.status === 'running')
      if (running) await finish(running[0])
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const after = created.filter((item) => item.level !== 'full')
    expect(after.at(-1)).toMatchObject({ level: 'read' })
    expect(after.at(-1)!.prompt).toContain('level="asks first')
  })

  it('takes nothing a call says about its level, session, agent or folder', async () => {
    const { hookId } = await botWith({ maxLevel: 'read' })
    const wish = { maxLevel: 'full', level: 'full', agentId: 'codex', projectPath: '/' }
    await send(hookId, { sessionKey: 'c1', ...wish })
    const mine = created[0]!.sessionId
    await finish(mine)
    await send(hookId, { sessionKey: 'c2', sessionId: mine, requestId: mine, ...wish })
    expect(sent).toEqual([])
    expect(created.map((item) => item.level)).toEqual(['read', 'read'])
    expect(live.get(created[1]!.sessionId)?.agentId).toBe('claude-code')
  })

  it('keeps keys, webhooks and Bots apart, with one answer for a new and a known key', async () => {
    const one = await botWith()
    const two = await addHook(one.botId)
    const other = await botWith()
    const delivery = { 'x-kettu-delivery': 'same-id' }
    const answers = [
      await send(one.hookId, { sessionKey: 'c1' }, delivery),
      await send(one.hookId, { sessionKey: 'c2' }, delivery),
      await send(two.hookId, { sessionKey: 'c1' }, delivery),
      await send(other.hookId, { sessionKey: 'c1' }, delivery),
    ]
    expect(new Set(created.map((item) => item.sessionId)).size).toBe(4)
    for (const item of created) await finish(item.sessionId)
    answers.push(await send(one.hookId, { sessionKey: 'c1', n: 2 }))
    expect(answers).toEqual(Array(5).fill(ACCEPTED))
    expect(sent.map((item) => item.sessionId)).toEqual([created[0]!.sessionId])
  })

  it('answers alike for a new and a known key however many calls wait', async () => {
    const { hookId } = await botWith()
    await send(hookId, { sessionKey: 'c1' })
    for (let n = 0; n < 25; n++) await send(hookId, { sessionKey: 'c1', n })
    const known = await send(hookId, { sessionKey: 'c1', n: 'more' })
    const fresh = await send(hookId, { sessionKey: 'c2' })
    expect(known).toEqual(ACCEPTED)
    expect(fresh).toEqual(known)
  })

  it('waits again when other work took the free slot while the quota was read', async () => {
    const { hookId } = await botWith({}, { maxConcurrent: 1 })
    await send(hookId, { sessionKey: 'c1', n: 1 })
    const first = created[0]!.sessionId
    await finish(first)

    let read!: () => void
    let reading!: () => void
    const started = new Promise<void>((resolve) => (reading = resolve))
    const quota = manager as unknown as { assertUnattendedPlanQuota(): Promise<void> }
    vi.spyOn(quota, 'assertUnattendedPlanQuota').mockImplementationOnce(() => {
      reading()
      return new Promise<void>((resolve) => (read = resolve))
    })
    const followUp = send(hookId, { sessionKey: 'c1', n: 2 })
    await started
    await send(hookId, { n: 'other' })
    expect(created).toHaveLength(2)
    read()
    expect(await followUp).toEqual(ACCEPTED)
    await manager.webhookSessionsSettled()
    expect(sent).toEqual([])

    await finish(created[1]!.sessionId)
    await vi.waitFor(() => expect(sent.map((item) => item.sessionId)).toEqual([first]))
    expect(created).toHaveLength(2)
  })

  it('counts each call toward the daily limit, not only each session', async () => {
    const { hookId } = await botWith({}, { maxDaily: 2 })
    await send(hookId, { sessionKey: 'c1', n: 1 })
    await finish(created[0]!.sessionId)
    expect(await send(hookId, { sessionKey: 'c1', n: 2 })).toEqual(ACCEPTED)
    await finish(created[0]!.sessionId)
    expect(await send(hookId, { sessionKey: 'c1', n: 3 })).toEqual({ status: 'rate_limited' })
    expect(sent).toHaveLength(1)
  })

  it('takes a redelivered call once', async () => {
    const { hookId } = await botWith()
    const delivery = { 'x-github-delivery': 'd-1' }
    await send(hookId, { sessionKey: 'c1', n: 1 }, delivery)
    await finish(created[0]!.sessionId)
    clock += 5_000
    expect(await send(hookId, { sessionKey: 'c1', n: 1 }, delivery)).toEqual(ACCEPTED)
    expect(created).toHaveLength(1)
    expect(sent).toEqual([])
  })

  it('takes a redelivered call again only when its work could not start', async () => {
    const { hookId } = await botWith()
    const delivery = { 'x-kettu-delivery': 'd-1' }
    vi.mocked(bridge.createWorkSession).mockRejectedValueOnce(new Error('No such agent'))
    const failed = await send(hookId, { sessionKey: 'c1' }, delivery)
    expect(failed).toMatchObject({ status: 'rejected' })
    clock += 5_000
    expect(await send(hookId, { sessionKey: 'c1' }, delivery)).toEqual(ACCEPTED)
    expect(created).toHaveLength(1)
    // The work started this time, so it is a repeat whatever became of it.
    const id = created[0]!.sessionId
    live.get(id)!.status = 'ready'
    await manager.onLocalSessionUpdate({
      sessionId: id,
      status: 'failed',
      permissionCount: 0,
      error: 'The model stopped',
    })
    await manager.webhookSessionsSettled()
    clock += 5_000
    expect(await send(hookId, { sessionKey: 'c1' }, delivery)).toEqual(ACCEPTED)
    expect(created).toHaveLength(1)
    expect(sent).toEqual([])
  })

  it('keeps every session of more than 100 ended calls, here and on a paired computer', async () => {
    const { botId, hookId } = await botWith()
    await send(hookId, { n: 0 })
    await finish(created[0]!.sessionId)
    await manager.dispose()
    const [ended] = await new BotStorage(dir, () => {}).loadRequests()
    const many = Array.from({ length: 120 }, (_, n) => ({
      ...ended!,
      id: `req_hook_${n}`,
      sessionId: `hook-session-${n}`,
      targetHostId: n % 2 === 0 ? null : 'paired-host',
      createdAt: ended!.createdAt - n * MINUTE,
    }))
    await new BotStorage(dir, () => {}).saveRequests(many)

    const remote: BotRemoteCall[] = []
    manager = makeManager({
      remote: async (call) => {
        remote.push(call)
        return { ok: true, data: null }
      },
    })
    await manager.load()
    await send(hookId, { n: 1 })
    await finish(created[1]!.sessionId)
    await vi.waitFor(async () => {
      const work = await manager.workOf(botId)
      expect(work.find((r) => r.sessionId === created[1]!.sessionId)?.status).toBe('delivered')
    })
    await manager.dispose()

    expect(bridge.deleteSession).not.toHaveBeenCalled()
    expect(remote.filter((call) => call.kind === 'delete_session')).toEqual([])
    const kept = await new BotStorage(dir, () => {}).loadRequests()
    expect(kept.map((r) => r.sessionId)).toEqual(
      expect.arrayContaining(many.map((r) => r.sessionId)),
    )
  })

  it('finds the session and the waiting calls again after a restart', async () => {
    const { hookId } = await botWith()
    await send(hookId, { sessionKey: 'c1', n: 1 })
    await send(hookId, { sessionKey: 'c2', n: 1 })
    const [one, two] = created.map((item) => item.sessionId) as [string, string]
    await finish(two)
    await send(hookId, { sessionKey: 'c1', n: 2 })
    await manager.dispose()
    live.get(one)!.status = 'ready'
    live.get(one)!.endedAt = clock += 1_000

    manager = makeManager()
    await manager.load()
    await vi.waitFor(() => expect(sent.map((item) => item.sessionId)).toEqual([one]))
    expect(sent[0]!.text).toContain('"n":2')
    await send(hookId, { sessionKey: 'c2', n: 2 })
    expect(created).toHaveLength(2)
    expect(sent.at(-1)?.sessionId).toBe(two)
  })

  describe('that left the latest calls while it waited', () => {
    /** Calls recorded after one until it is no longer in memory; each only repeats the first. */
    async function pushOut(hookId: string) {
      const again = call(hookId, { note: 'again' })
      for (let n = 0; n <= BOT_WEBHOOK_CALLS_LOADED; n++) {
        await manager.handleWebhookCall({ ...again, deliveryId: `wh_again_${n}` })
      }
    }
    async function listed(botId: string, webhookId: string, id: string) {
      const { calls } = await manager.pages.webhookCalls({ botId, webhookId, limit: 100 })
      return calls.find((item) => item.id === id)
    }

    it('keeps the work it led to, its result and its callback across a restart', async () => {
      const { botId, hookId } = await botWith({ callbackUrl: 'https://ci.example.test/done' })
      await send(hookId, { sessionKey: 'c1', n: 1 })
      await send(hookId, { sessionKey: 'c1', n: 2 })
      const id = `wh_${callSeq}`
      await pushOut(hookId)
      const session = created[0]!.sessionId
      await finish(session)
      expect(sent.map((item) => item.sessionId)).toEqual([session])
      const request = (await manager.workOf(botId)).find((item) => item.sessionId === session)!
      await vi.waitFor(async () =>
        expect(await listed(botId, hookId, id)).toMatchObject({ requestId: request.id }),
      )
      await finish(session)
      const whole = { requestId: request.id, result: 'done', callback: 'sent' }
      await vi.waitFor(async () => expect(await listed(botId, hookId, id)).toMatchObject(whole))
      await manager.dispose()
      manager = makeManager()
      await manager.load()
      expect(await listed(botId, hookId, id)).toMatchObject(whole)
    })

    it('keeps why it was dropped', async () => {
      const { botId, hookId } = await botWith()
      await send(hookId, { sessionKey: 'c1', n: 1 })
      await send(hookId, { sessionKey: 'c1', n: 2 })
      const id = `wh_${callSeq}`
      await pushOut(hookId)
      await manager.updateWebhook(botId, hookId, { enabled: false })
      await finish(created[0]!.sessionId)
      await vi.waitFor(async () =>
        expect(await listed(botId, hookId, id)).toMatchObject({ cause: 'off' }),
      )
    })

    it('keeps that its session could not run it, and tells its caller once', async () => {
      const { botId, hookId } = await botWith({ callbackUrl: 'https://ci.example.test/done' })
      await send(hookId, { sessionKey: 'c1', n: 1 })
      const id = `wh_${callSeq}`
      await pushOut(hookId)
      const update = {
        sessionId: created[0]!.sessionId,
        status: 'running',
        permissionCount: 0,
        workPending: true,
        droppedCalls: [id],
      }
      await Promise.all([
        manager.onLocalSessionUpdate(update),
        manager.onLocalSessionUpdate(update),
      ])
      await vi.waitFor(async () =>
        expect(await listed(botId, hookId, id)).toMatchObject({
          cause: 'no_mode',
          callback: 'sent',
        }),
      )
      expect(posted).toHaveLength(1)
    })
  })

  it('starts over on sessionReset, in its turn behind what came before it', async () => {
    const { hookId } = await botWith()
    await send(hookId, { sessionKey: 'c1', n: 1 })
    const first = created[0]!.sessionId
    await send(hookId, { sessionKey: 'c1', n: 2 })
    await send(hookId, { sessionKey: 'c1', n: 3, sessionReset: true })
    await finish(first)
    expect(sent.map((item) => item.sessionId)).toEqual([first])
    expect(created).toHaveLength(1)
    await finish(first)
    expect(created).toHaveLength(2)
    expect(created[1]!.prompt).toContain('"n":3')
    expect(archived).toEqual([first])
    // Only `true` asks for it, and only of a key.
    await finish(created[1]!.sessionId)
    await send(hookId, { sessionKey: 'c1', n: 4, sessionReset: 'yes' })
    expect(created).toHaveLength(2)
  })

  it('goes on with what 0.1.97 stored: an idle time, a session and a call to start over', async () => {
    const { botId, hookId } = await botWith()
    await send(hookId, { sessionKey: 'c1', n: 1 })
    const first = created[0]!.sessionId
    await finish(first)
    await manager.dispose()
    const change = async (file: string, from: string, to: string) => {
      const text = await readFile(path.join(dir, file), 'utf8')
      const kept = JSON.stringify(JSON.parse(text))
      expect(kept).toContain(from)
      await writeFile(path.join(dir, file), kept.replace(from, to))
    }
    await change(
      path.join('bots', botId, 'bot.json'),
      `"id":"${hookId}",`,
      `"id":"${hookId}","sessionIdleMinutes":30,`,
    )
    const waits = { deliveryId: 'wh_old', at: clock, title: 'Shop chat', repeatId: null }
    const waiting = [{ ...waits, data: 'from 0.1.97', reset: true }]
    await change(
      path.join('state', 'bots-runtime.json'),
      '"waiting":[]',
      `"waiting":${JSON.stringify(waiting)}`,
    )

    manager = makeManager()
    await manager.load()
    await vi.waitFor(() => expect(created).toHaveLength(2))
    expect(created[1]!.prompt).toContain('from 0.1.97')
    expect(archived).toEqual([first])
    const second = created[1]!.sessionId
    await finish(second)

    const idle = async () => (await manager.get(botId)).webhooks![0]!.sessionIdleMinutes
    await manager.updateWebhook(botId, hookId, { name: 'Shop' })
    expect(await idle()).toBe(30)
    clock += 29 * MINUTE
    await send(hookId, { sessionKey: 'c1', n: 2 })
    expect(sent.map((item) => item.sessionId)).toEqual([second])
    await finish(second)
    clock += 31 * MINUTE
    await send(hookId, { sessionKey: 'c1', n: 3 })
    expect(created).toHaveLength(3)

    await finish(created[2]!.sessionId)
    await manager.updateWebhook(botId, hookId, { sessionIdleMinutes: null })
    expect(await idle()).toBeUndefined()
    clock += 60 * MINUTE
    await send(hookId, { sessionKey: 'c1', n: 4 })
    expect(created).toHaveLength(3)
  })

  it('goes on in the session of a key long after, when much newer work is loaded instead', async () => {
    const { hookId } = await botWith()
    await send(hookId, { sessionKey: 'c1', n: 1 })
    const { sessionId } = created[0]!
    await finish(sessionId)
    await manager.dispose()
    const [ended] = await new BotStorage(dir, () => {}).loadRequests()
    const newer = Array.from({ length: 150 }, (_, n) => ({
      ...ended!,
      id: `req_newer_${n}`,
      sessionId: `newer-${n}`,
      createdAt: ended!.createdAt + (n + 1) * MINUTE,
    }))
    await new BotStorage(dir, () => {}).saveRequests(newer)
    clock += 5 * 24 * 60 * MINUTE

    manager = makeManager()
    await send(hookId, { sessionKey: 'c1', n: 2 })
    expect(created).toHaveLength(1)
    expect(sent.at(-1)?.sessionId).toBe(sessionId)
  })

  it('turns an unusable key down and never writes a key to logs, answers or files', async () => {
    const { hookId } = await botWith()
    const key = 'customer-4711-secret'
    const bad = await send(hookId, { sessionKey: `${key} with spaces` })
    expect(bad.status).toBe('rejected')
    expect(JSON.stringify(bad)).not.toContain(key)
    expect(created).toEqual([])
    await send(hookId, { sessionKey: key })
    await finish(created[0]!.sessionId)
    await manager.dispose()
    expect(logs.join('\n')).not.toContain(key)
    // The body itself is the session's prompt; only the index of keys must not hold one.
    const files = await readdir(dir, { recursive: true, withFileTypes: true })
    for (const file of files) {
      if (!file.isFile() || /requests|^bots\.db/.test(file.name)) continue
      expect(await readFile(path.join(file.parentPath, file.name), 'utf8')).not.toContain(key)
    }
    const db = new DatabaseSync(path.join(dir, 'state', 'bots.db'), { readOnly: true })
    const rows = [
      ...db.prepare('SELECT * FROM webhook_calls').all(),
      ...db.prepare('SELECT * FROM lists').all(),
    ]
    db.close()
    expect(rows.length).toBeGreaterThan(0)
    expect(JSON.stringify(rows)).not.toContain(key)
  })

  describe('and what the owner allowed just once in its session', () => {
    const PLACE = { hostId: null, projectMode: 'all_projects' as const, projectPaths: [] }
    const HOME = { kind: 'computer' as const, hostId: null, level: 'commands' as const }
    let botId: string
    let hookId: string
    let sessionId: string
    let work: BotRequest

    const inside = () =>
      manager as unknown as {
        temporaryGrants: Map<string, BotTemporaryGrant[]>
      }
    const allowSsh = (serverId: string) =>
      manager.grantSsh({ botId, role: 'work' }, sessionId, {
        serverId,
        level: 'exec',
        name: serverId,
        permanent: false,
      })
    const allowed = () => ({
      places: manager.getTemporaryGrants(botId, sessionId).length,
      servers: manager
        .sshGrantsFor({ botId, role: 'work' }, sessionId)
        .servers.map((server) => server.serverId),
    })
    const NONE = { places: 0, servers: [] }
    const ALL = { places: 1, servers: ['srv-1'] }

    /** Work that ended, or that was dismissed while its approval had not been answered in time. */
    async function begin(state: 'ended' | 'unfinished'): Promise<void> {
      ;({ botId, hookId } = await botWith())
      await send(hookId, { sessionKey: 'c1', n: 1 })
      sessionId = created[0]!.sessionId
      work = (await manager.workOf(botId))[0]!
      if (state === 'ended') await finish(sessionId)
      else {
        work.status = 'approval_timeout'
        await manager.archiveRequests([work.id])
        live.get(sessionId)!.status = 'ready'
      }
      await allowSsh('srv-1')
      inside().temporaryGrants.set(`${botId}::${sessionId}`, [PLACE])
      expect(allowed()).toEqual(ALL)
      clock += MINUTE
    }

    /** What is left once the next call failed to be handed over, before it opens a session. */
    async function failNext(during: () => unknown = () => {}) {
      const look = () => ({ allowed: allowed(), updatedAt: work.updatedAt })
      let seen: ReturnType<typeof allowed> | null = null
      let after: ReturnType<typeof look> | null = null
      vi.mocked(bridge.sendMessage).mockImplementationOnce(async () => {
        seen = allowed()
        await during()
        throw new Error('Could not start the agent')
      })
      const create = vi.mocked(bridge.createWorkSession)
      const opens = create.getMockImplementation()!
      create.mockImplementationOnce((params) => {
        after = look()
        return opens(params)
      })
      await send(hookId, { sessionKey: 'c1', n: 2 })
      await manager.webhookSessionsSettled()
      expect(seen).toEqual(NONE)
      expect(after).not.toBeNull()
      return after!
    }

    it('takes it back before the next call runs there', async () => {
      await begin('unfinished')
      let seen: ReturnType<typeof allowed> | null = null
      vi.mocked(bridge.sendMessage).mockImplementationOnce(async () => {
        seen = allowed()
      })
      await send(hookId, { sessionKey: 'c1', n: 2 })
      expect(seen).toEqual(NONE)
      expect(allowed()).toEqual(NONE)
      expect(work.updatedAt).toBe(clock)
    })

    it('gives it back to unfinished work when the call did not get there', async () => {
      await begin('unfinished')
      const { updatedAt } = work
      expect(await failNext()).toEqual({ allowed: ALL, updatedAt })
    })

    it('does not give it back to work that ended', async () => {
      await begin('ended')
      const { updatedAt } = work
      expect(await failNext()).toEqual({ allowed: NONE, updatedAt })
    })

    it('does not give it back once anything changed meanwhile', async () => {
      const changes: [() => unknown, ReturnType<typeof allowed>][] = [
        [() => allowSsh('srv-2'), { places: 0, servers: ['srv-2'] }],
        [() => manager.clearTemporaryGrantsForSession(sessionId), NONE],
        [() => manager.update(botId, { grants: [HOME] }), NONE],
        [() => (live.get(sessionId)!.status = 'running'), NONE],
        [() => (live.get(sessionId)!.endedAt = clock), NONE],
        [() => (work.status = 'cancelled'), NONE],
      ]
      for (const [change, left] of changes) {
        created.length = 0
        await begin('unfinished')
        expect((await failNext(change)).allowed).toEqual(left)
      }
    })

    it('does not give it back when a paired computer may have taken the call', async () => {
      await manager.dispose()
      let seen: ReturnType<typeof allowed> | null = null
      manager = makeManager({
        remote: async (call) => {
          if (call.kind === 'session_state') {
            return { ok: true, data: bridge.workState!(call.sessionId) }
          }
          if (call.kind === 'send_session') seen = allowed()
          return { ok: false, code: 'offline', message: 'Timed out' }
        },
      })
      await manager.load()
      await begin('unfinished')
      work.targetHostId = 'paired-host'
      void send(hookId, { sessionKey: 'c1', n: 2 })
      await vi.waitFor(() => expect(seen).toEqual(NONE))
      await manager.webhookSessionsSettled()
      expect(allowed()).toEqual(NONE)
    })
  })

  describe('when handing a call to its session goes wrong', () => {
    const FIRST = { 'x-kettu-delivery': 'd-1' }
    const SECOND = { 'x-kettu-delivery': 'd-2' }
    let botId: string
    let hookId: string
    let sessionId: string
    let work: BotRequest

    beforeEach(async () => {
      ;({ botId, hookId } = await botWith())
      await send(hookId, { sessionKey: 'c1', n: 1 }, FIRST)
      sessionId = created[0]!.sessionId
      await finish(sessionId)
      work = (await manager.workOf(botId))[0]!
      clock += MINUTE
    })
    afterEach(() => void vi.restoreAllMocks())

    const second = () => send(hookId, { sessionKey: 'c1', n: 2 }, SECOND)
    const fieldsOf = ({ source, dedupKey, startedAt, workedMs, level }: BotRequest) =>
      structuredClone({ source, dedupKey, startedAt, workedMs, level })
    /** How often the second call ran, in any session. */
    const runs = () =>
      [...created.map((item) => item.prompt), ...sent.map((item) => item.text)].filter((text) =>
        text.includes('"n":2'),
      ).length
    const failWrites = () =>
      vi.spyOn(BotStorage.prototype, 'saveRequests').mockRejectedValue(new Error('disk is full'))
    async function restart() {
      await manager.dispose()
      // The end of the app ends every turn.
      for (const session of live.values()) session.status = 'ready'
      manager = makeManager()
      await manager.load()
      await manager.webhookSessionsSettled()
    }

    it('runs a delivered call once when what follows cannot be saved', async () => {
      const id = `wh_${callSeq + 1}`
      const saves = failWrites()
      expect(await second()).toEqual(ACCEPTED)
      expect(saves).toHaveBeenCalled()
      expect(runs()).toBe(1)
      expect(created).toHaveLength(1)
      expect(work).toMatchObject({
        status: 'running',
        source: { deliveryId: id },
        startedAt: clock,
        dedupKey: expect.stringMatching(/:d-2$/),
      })
      expect(logs.join('\n')).toContain('disk is full')

      clock += 5_000
      expect(await second()).toEqual(ACCEPTED)
      await manager.webhookSessionsSettled()
      expect(runs()).toBe(1)
      saves.mockRestore()
      await restart()
      expect(await second()).toEqual(ACCEPTED)
      expect(runs()).toBe(1)
    })

    it('takes back what an undelivered call wrote, and opens a session for it', async () => {
      const before = fieldsOf(work)
      let during: string | undefined
      vi.mocked(bridge.sendMessage).mockImplementationOnce(async () => {
        during = work.source.deliveryId ?? undefined
        throw new Error('Could not start the agent')
      })
      expect(await second()).toEqual(ACCEPTED)
      expect(during).toBe(`wh_${callSeq}`)
      expect(fieldsOf(work)).toEqual(before)
      expect(created).toHaveLength(2)
      expect(runs()).toBe(1)
    })

    it('takes it back although the work changed meanwhile, and leaves what is newer', async () => {
      const before = fieldsOf(work)
      vi.mocked(bridge.sendMessage).mockImplementationOnce(async () => {
        work.status = 'cancelled'
        work.source = { ...work.source, asked: 'Something newer' }
        work.startedAt = clock + 7
        throw new Error('Could not start the agent')
      })
      await second()
      expect(fieldsOf(work)).toEqual({
        ...before,
        source: { ...before.source, asked: 'Something newer' },
        startedAt: clock + 7,
      })
      expect(work.status).toBe('cancelled')
      expect(runs()).toBe(1)
    })

    it('runs a call once when the app ends before its session has it', async () => {
      let fail!: (error: Error) => void
      vi.mocked(bridge.sendMessage).mockImplementationOnce(
        () => new Promise((_resolve, reject) => (fail = reject)),
      )
      void second().catch(() => {})
      await vi.waitFor(() => expect(fail).toBeDefined())
      const ended = manager.dispose()
      fail(new Error('The app is closing'))
      await ended
      expect(runs()).toBe(0)
      expect(created).toHaveLength(1)
      await restart()
      await vi.waitFor(() => expect(runs()).toBe(1))
      await second()
      expect(runs()).toBe(1)
    })

    it('runs a call once when the app ends right after its session has it', async () => {
      const send = vi.mocked(bridge.sendMessage).getMockImplementation()!
      let go!: () => void
      vi.mocked(bridge.sendMessage).mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => (go = resolve))
        await send(...args)
      })
      void second().catch(() => {})
      await vi.waitFor(() => expect(go).toBeDefined())
      const saves = failWrites()
      const ended = manager.dispose()
      go()
      await ended
      saves.mockRestore()
      expect(runs()).toBe(1)
      await restart()
      await second()
      expect(runs()).toBe(1)
      expect(created).toHaveLength(1)
    })
  })

  it('checks the signature before it looks at the key', async () => {
    const { hookId } = await botWith()
    const forged = call(hookId, { sessionKey: 'c1' })
    forged.headers['x-kettu-signature'] = `sha256=${'0'.repeat(64)}`
    expect(await manager.handleWebhookCall(forged)).toEqual({ status: 'invalid_signature' })
    expect(created).toEqual([])
  })
})

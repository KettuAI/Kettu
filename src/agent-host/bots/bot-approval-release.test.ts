// Bot work waiting on the user: the slot it gives up after a while, the answers it takes while
// released, its expiry a day after it asked; and what the Bot's panel lists beside it: the outside
// memory proposals and the files sent in its chats.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ALREADY_ANSWERED, type AgentStatus, type HostEvent } from '@shared/agent-host'
import type { BotRequest, BotSessionRef, BotWorkPermissionAnswer } from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { PermissionOption } from '@shared/thread'
import { HostError, notFound } from '../errors'
import type { BotWorkPermissionSnapshot } from '../sessions'
import { BotManager, type BotSessionBridge } from './manager'

const RELEASE_MS = 30
const EXPIRE_MS = 300

const ALLOW_AND_DENY: PermissionOption[] = [
  { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
]

function makeSettings(): HostSettings {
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

function fakeAgent(): AgentStatus {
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

function snapshot(
  workSessionId: string,
  botId: string,
  requestId: string,
): BotWorkPermissionSnapshot {
  return {
    workSessionId,
    botId,
    requestId,
    toolEntryId: `tool-${requestId}`,
    toolTitle: 'git push --force',
    toolKind: 'execute',
    agentId: 'claude-code',
    hostId: null,
    hostName: null,
    projectPath: '/Users/dev/app',
    locations: [],
    rawInput: 'git push --force',
    permission: { requestId, options: ALLOW_AND_DENY, risky: true, risk: 'risky' },
    reason: 'risky',
    requiresUser: true,
  }
}

describe('BotManager work waiting on the user', () => {
  let tmpDir: string
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-approval-'))
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  function harness() {
    let seq = 1
    const clock = { now: 1_765_000_000_000 }
    const forwarded: Array<{ sessionId: string; requestId: string }> = []
    const settled: Array<{ requestId: string; result: unknown }> = []
    const stopped: string[] = []
    const created: string[] = []
    const refs = new Map<string, BotSessionRef>()
    const events: HostEvent[] = []

    const bridge: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${seq++}` })),
      createWorkSession: vi.fn(async () => {
        const sessionId = `work-${seq++}`
        created.push(sessionId)
        return { sessionId, branch: null }
      }),
      sendMessage: vi.fn(async () => {}),
      readLatestReply: vi.fn(async () => 'Done'),
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      stopSession: vi.fn(async (sessionId: string) => {
        stopped.push(sessionId)
      }),
      countBotWorkSessions: () => 0,
      countBotMainSessions: () => 1,
      isBotMainNonEmpty: () => true,
      isSessionRunning: () => false,
      isSessionInFront: () => false,
      markRead: vi.fn(),
      upsertReceiptJob: vi.fn(),
      addHandoffEntry: vi.fn(() => `handoff-${seq++}`),
      updateHandoffEntry: vi.fn(),
      botRefOf: (sessionId: string) => refs.get(sessionId) ?? null,
      addBotWorkRequestEntry: vi.fn(async () => `card-${seq++}`),
      settleBotWorkRequestEntry: vi.fn((_main: string, requestId: string, result) => {
        settled.push({ requestId, result })
        return true
      }),
      respondWorkPermission: vi.fn(
        async (sessionId: string, requestId: string, answer: BotWorkPermissionAnswer) => {
          forwarded.push({ sessionId, requestId })
          const optionId = 'optionId' in answer ? answer.optionId : 'answer'
          return {
            optionId,
            kind: optionId.includes('reject') ? ('reject_once' as const) : ('allow_once' as const),
          }
        },
      ),
    }

    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent()],
      sessions: bridge,
      emit: (event) => events.push(event),
      now: () => clock.now,
      reportDebounceMs: 10,
      approvalReleaseMs: RELEASE_MS,
      approvalExpireMs: EXPIRE_MS,
      log: () => {},
    })
    managers.push(manager)

    async function setup(maxConcurrent = 1) {
      await manager.load()
      const bot = await manager.create({
        name: 'Dev',
        handle: 'dev',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
        limits: { maxConcurrent },
      })
      const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Start' })
      return { bot, mainId }
    }

    async function dispatch(botId: string, title: string): Promise<BotRequest> {
      return manager.dispatch({
        botId,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title,
        prompt: title,
      })
    }

    /** Raises a card in the main chat for work, as a Bot escalating it does. */
    async function ask(botId: string, workSessionId: string, requestId: string): Promise<void> {
      await manager.onWorkPermissionRequested(snapshot(workSessionId, botId, requestId))
      await manager.escalateWorkRequestFromBot({ botId, workSessionId, requestId })
    }

    async function statusOf(botId: string, requestId: string) {
      return (await manager.workOf(botId)).find((r) => r.id === requestId)
    }

    return {
      manager,
      clock,
      forwarded,
      settled,
      stopped,
      created,
      refs,
      events,
      setup,
      dispatch,
      ask,
      statusOf,
    }
  }

  it('gives the slot up after waiting on the user and starts the next queued work', async () => {
    const h = harness()
    const { bot } = await h.setup()
    const first = await h.dispatch(bot.id, 'Release prep')
    const second = await h.dispatch(bot.id, 'Write notes')
    expect(second.status).toBe('queued')

    await h.ask(bot.id, first.sessionId!, 'req-1')
    const waiting = await h.statusOf(bot.id, first.id)
    expect(waiting?.status).toBe('waiting_user')
    expect(waiting?.waitingUserSince).toBe(h.clock.now)
    expect(waiting?.askedAt).toBe(h.clock.now)

    // Before the wait is over the timer fires and changes nothing.
    await new Promise((resolve) => setTimeout(resolve, RELEASE_MS * 2))
    expect((await h.statusOf(bot.id, first.id))?.status).toBe('waiting_user')

    h.clock.now += RELEASE_MS
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, first.id))?.status).toBe('approval_timeout')
    })
    const released = (await h.statusOf(bot.id, first.id))!
    expect(released.releasedAt).toBe(h.clock.now)
    expect(released.waitingUserSince).toBeUndefined()
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, second.id))?.status).toBe('running')
    })
    // The card stays open and the session is not stopped.
    expect(h.settled).toHaveLength(0)
    expect(h.stopped).not.toContain(first.sessionId)
    expect((await h.manager.get(bot.id)).needsYouCount).toBe(1)
  })

  it('holds an approval given while released until a slot is free, then carries on', async () => {
    const h = harness()
    const { bot, mainId } = await h.setup()
    const first = await h.dispatch(bot.id, 'Release prep')
    const second = await h.dispatch(bot.id, 'Write notes')
    await h.ask(bot.id, first.sessionId!, 'req-1')
    h.clock.now += RELEASE_MS
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, second.id))?.status).toBe('running')
    })

    const result = await h.manager.answerEscalatedWorkRequest(mainId, 'req-1', {
      optionId: 'allow-once',
    })
    expect(result).toMatchObject({ optionId: 'allow-once', kind: 'allow_once' })
    expect(h.settled.map((s) => s.requestId)).toEqual(['req-1'])
    expect(h.forwarded).toHaveLength(0)
    const queued = (await h.statusOf(bot.id, first.id))!
    expect(queued.status).toBe('queued')
    expect(queued.releasedAt).toBeDefined()
    await expect(
      h.manager.answerEscalatedWorkRequest(mainId, 'req-1', { optionId: 'allow-once' }),
    ).rejects.toMatchObject({ code: 'not_found' })

    // A held answer keeps the work from expiring while it waits for its slot.
    h.clock.now += EXPIRE_MS * 2
    await new Promise((resolve) => setTimeout(resolve, RELEASE_MS * 2))
    expect((await h.statusOf(bot.id, first.id))?.status).toBe('queued')

    await h.manager.cancelRequest(second.id)
    await vi.waitFor(() => {
      expect(h.forwarded).toEqual([{ sessionId: first.sessionId, requestId: 'req-1' }])
    })
    const resumed = (await h.statusOf(bot.id, first.id))!
    expect(resumed.status).toBe('running')
    expect(resumed.releasedAt).toBeUndefined()
    expect(resumed.askedAt).toBeUndefined()
  })

  it('forwards an answer at once when a slot is free and starts the wait over', async () => {
    const h = harness()
    const { bot, mainId } = await h.setup(2)
    const first = await h.dispatch(bot.id, 'Release prep')
    await h.ask(bot.id, first.sessionId!, 'req-1')
    h.clock.now += RELEASE_MS
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, first.id))?.status).toBe('approval_timeout')
    })

    await h.manager.answerEscalatedWorkRequest(mainId, 'req-1', { optionId: 'allow-once' })
    expect(h.forwarded).toEqual([{ sessionId: first.sessionId, requestId: 'req-1' }])
    const running = (await h.statusOf(bot.id, first.id))!
    expect(running.status).toBe('running')
    expect(running.releasedAt).toBeUndefined()
    expect(running.waitingUserSince).toBeUndefined()
  })

  it('supports inline approval from bot_work during approval_timeout with held-answer idempotency (#4603)', async () => {
    const h = harness()
    const { bot, mainId } = await h.setup(1)
    const first = await h.dispatch(bot.id, 'Release prep')
    const second = await h.dispatch(bot.id, 'Write notes')
    await h.ask(bot.id, first.sessionId!, 'req-1')
    h.clock.now += RELEASE_MS
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, second.id))?.status).toBe('running')
    })

    // 槽位被占用时从 bot_work 内就地审批：暂存入 heldAnswers、结算主对话卡片并转入排队。
    const desktop = { id: 'dev-desktop', name: 'MacBook Pro' }
    const result = await h.manager.answerWorkPermissionFromUser(
      first.sessionId!,
      'req-1',
      { optionId: 'allow-once' },
      desktop,
    )
    expect(result).toMatchObject({ optionId: 'allow-once', kind: 'allow_once', device: desktop })
    expect(h.settled.map((s) => s.requestId)).toEqual(['req-1'])
    expect(h.forwarded).toHaveLength(0)
    expect((await h.statusOf(bot.id, first.id))?.status).toBe('queued')

    // 无论从 bot_work 还是 bot_main 再次点击，均以 ALREADY_ANSWERED 幂等拦截并携带抢先设备名。
    await expect(
      h.manager.answerWorkPermissionFromUser(first.sessionId!, 'req-1', { optionId: 'allow-once' }),
    ).rejects.toMatchObject({
      code: 'not_found',
      data: { reason: ALREADY_ANSWERED, device: desktop },
    })
    await expect(
      h.manager.answerEscalatedWorkRequest(mainId, 'req-1', { optionId: 'allow-once' }),
    ).rejects.toMatchObject({
      code: 'not_found',
      data: { reason: ALREADY_ANSWERED, device: desktop },
    })

    // 第二个任务结束后释放槽位，暂存审批自动转发并恢复运行。
    await h.manager.cancelRequest(second.id)
    await vi.waitFor(() => {
      expect(h.forwarded).toEqual([{ sessionId: first.sessionId, requestId: 'req-1' }])
    })
    expect((await h.statusOf(bot.id, first.id))?.status).toBe('running')
  })

  it('starts released work again, back on its card, when the user asks', async () => {
    const h = harness()
    const { bot } = await h.setup()
    const first = await h.dispatch(bot.id, 'Release prep')
    await h.ask(bot.id, first.sessionId!, 'req-1')
    const askedAt = h.clock.now
    h.clock.now += RELEASE_MS
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, first.id))?.status).toBe('approval_timeout')
    })

    h.clock.now += 5
    const again = await h.manager.retryPending(first.id)
    expect(again.status).toBe('waiting_user')
    expect(again.waitingUserSince).toBe(h.clock.now)
    // The day it may wait still counts from when it first asked.
    expect(again.askedAt).toBe(askedAt)
    expect(again.releasedAt).toBeUndefined()
  })

  it('expires work whose card nobody answered for a day and stops its session', async () => {
    const h = harness()
    const { bot } = await h.setup()
    const first = await h.dispatch(bot.id, 'Release prep')
    await h.ask(bot.id, first.sessionId!, 'req-1')
    h.clock.now += RELEASE_MS
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, first.id))?.status).toBe('approval_timeout')
    })

    h.clock.now += EXPIRE_MS
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, first.id))?.status).toBe('expired')
    })
    const expired = (await h.statusOf(bot.id, first.id))!
    expect(expired.endedAt).toBe(h.clock.now)
    expect(expired.escalatedEntryId).toBeNull()
    expect(h.stopped).toContain(first.sessionId)
    expect(h.settled).toEqual([{ requestId: 'req-1', result: 'cancelled' }])
    expect((await h.manager.get(bot.id)).needsYouCount).toBe(0)
  })

  it('keeps released work across a restart', async () => {
    const h = harness()
    const { bot } = await h.setup()
    const first = await h.dispatch(bot.id, 'Release prep')
    await h.ask(bot.id, first.sessionId!, 'req-1')
    h.clock.now += RELEASE_MS
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, first.id))?.status).toBe('approval_timeout')
    })
    const before = (await h.statusOf(bot.id, first.id))!
    await h.manager.dispose()

    const again = harness()
    again.clock.now = h.clock.now
    await again.manager.load()
    const after = (await again.statusOf(bot.id, first.id))!
    expect(after.status).toBe('approval_timeout')
    expect(after.releasedAt).toBe(before.releasedAt)
    expect(after.askedAt).toBe(before.askedAt)
  })

  it("keeps files sent in the Bot's chats in its inbox", async () => {
    const h = harness()
    const { bot, mainId } = await h.setup()
    await h.manager.keepSentFile(mainId, 'brief.pdf', new Uint8Array([1, 2, 3]))
    await h.manager.keepSentFile(mainId, '图片 1', new Uint8Array([1, 2, 3]), 'image/png')
    await h.manager.keepSentFile('someone-else', 'other.pdf', new Uint8Array([1]))
    const space = await h.manager.listSpace(bot.id)
    expect(space.inbox.map((entry) => entry.name).sort()).toEqual(['brief.pdf', '图片 1.png'])
  })

  it('lists outside memory proposals for the Bot until they are answered', async () => {
    const h = harness()
    const { bot } = await h.setup()
    h.refs.set('outside-1', {
      botId: bot.id,
      role: 'work',
      requestId: 'r-1',
      homeHostId: null,
      botName: bot.name,
    })

    h.manager.noteMemoryProposal('outside-1', 'mem-1', {
      title: 'Deploys go out on Fridays',
      description: 'Release cadence',
    })
    h.manager.noteMemoryProposal('outside-1', 'mem-1', { title: 'dup', description: '' })
    h.manager.noteMemoryProposal('unknown-session', 'mem-2', { title: 'Lost', description: '' })
    const listed = await h.manager.listMemoryProposals(bot.id)
    expect(listed).toEqual([
      {
        sessionId: 'outside-1',
        entryId: 'mem-1',
        title: 'Deploys go out on Fridays',
        description: 'Release cadence',
        createdAt: h.clock.now,
      },
    ])
    expect(h.events.some((e) => e.type === 'bot.memoryProposals' && e.botId === bot.id)).toBe(true)

    h.manager.dropMemoryProposal('outside-1', 'mem-1')
    expect(await h.manager.listMemoryProposals(bot.id)).toEqual([])
  })

  it('answers a listed memory proposal either way and then forgets it', async () => {
    const h = harness()
    const { bot } = await h.setup()
    h.refs.set('outside-1', {
      botId: bot.id,
      role: 'work',
      requestId: 'r-1',
      homeHostId: null,
      botName: bot.name,
    })
    for (const entryId of ['mem-1', 'mem-2', 'mem-3', 'mem-4']) {
      h.manager.noteMemoryProposal('outside-1', entryId, { title: entryId, description: '' })
    }
    const answered: string[] = []
    const answer = (decision: string) => async () => {
      answered.push(decision)
    }

    await h.manager.answerMemoryProposal(bot.id, 'outside-1', 'mem-1', answer('remember'))
    await h.manager.answerMemoryProposal(bot.id, 'outside-1', 'mem-2', answer('skip'))
    expect(answered).toEqual(['remember', 'skip'])
    expect((await h.manager.listMemoryProposals(bot.id)).map((p) => p.entryId)).toEqual([
      'mem-3',
      'mem-4',
    ])

    // Answered already, or not this Bot's: nothing is written.
    await expect(
      h.manager.answerMemoryProposal(bot.id, 'outside-1', 'mem-1', answer('remember')),
    ).rejects.toMatchObject({ code: 'not_found' })
    await expect(
      h.manager.answerMemoryProposal('bot-other', 'outside-1', 'mem-3', answer('remember')),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect(answered).toEqual(['remember', 'skip'])

    // Its session no longer holds it: it is forgotten. Any other failure keeps it for a retry.
    await expect(
      h.manager.answerMemoryProposal(bot.id, 'outside-1', 'mem-3', async () => {
        throw notFound('gone')
      }),
    ).rejects.toBeInstanceOf(HostError)
    await expect(
      h.manager.answerMemoryProposal(bot.id, 'outside-1', 'mem-4', async () => {
        throw new Error('disk full')
      }),
    ).rejects.toThrow('disk full')
    expect((await h.manager.listMemoryProposals(bot.id)).map((p) => p.entryId)).toEqual(['mem-4'])
  })

  it('keeps unanswered memory proposals across a restart', async () => {
    const h = harness()
    const { bot } = await h.setup()
    h.refs.set('outside-1', {
      botId: bot.id,
      role: 'work',
      requestId: 'r-1',
      homeHostId: null,
      botName: bot.name,
    })
    h.manager.noteMemoryProposal('outside-1', 'mem-1', { title: 'Keep', description: '' })
    await vi.waitFor(async () => {
      const again = harness()
      await again.manager.load()
      expect((await again.manager.listMemoryProposals(bot.id)).map((p) => p.entryId)).toEqual([
        'mem-1',
      ])
      await again.manager.dispose()
    })
  })
})

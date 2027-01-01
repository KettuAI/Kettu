import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '@shared/bots'
import type { AgentId, ToolEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import { CodexConnection } from '../codex/connection'
import type { ConnectionHooks } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import type { SessionEvents } from './deps'
import {
  isDirectKettuUserPrompt,
  isOwnerWorkReportPrompt,
  unattendedQuestionReason,
} from './unattended-questions'

const CODEX_SPEC = {
  command: '/opt/codex/bin/codex',
  args: ['app-server'],
  env: { CODEX_MANAGED_BY_NPM: '1' },
  shell: false,
  display: { command: '/opt/codex/bin/codex', args: ['app-server'], env: {} },
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-codex-12283',
    name: 'Coordinator',
    handle: 'coord',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'codex',
    model: null,
    effort: null,
    grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
    limits: {
      maxConcurrent: 3,
      maxDaily: 50,
      timeLimitMinutes: 60,
      maxUnattendedRounds: 10,
    },
    paused: false,
    mainSessionId: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

function steerTexts(params: Record<string, unknown>): string {
  const input = Array.isArray(params.input) ? (params.input as Array<{ text?: string }>) : []
  return input
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('\n')
    .trim()
}

const tempDirs: string[] = []
const managers: SessionManager[] = []
const connections: CodexConnection[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  for (const conn of connections.splice(0)) {
    conn.close()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createCodexBotHarness(
  options: {
    servingHandoff?: () => boolean
    botChannelChat?: (sessionId: string) => boolean
  } = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-unattended-q-'))
  tempDirs.push(dir)
  const workspaceDir = path.join(dir, 'bots', 'bot-codex-12283', 'workspace')
  const projectDir = path.join(dir, 'project')
  await mkdir(workspaceDir, { recursive: true })
  await mkdir(projectDir, { recursive: true })

  const server = new FakeAppServer()
  const startedTurns: Array<{ threadId: string; turnId: string; text: string }> = []
  const steered: Array<{ threadId: string; turnId: string; text: string }> = []

  server.on('turn/start', (params, self) => {
    const threadId = String(params.threadId)
    const turnId = self.nextTurnId()
    startedTurns.push({ threadId, turnId, text: steerTexts(params) })
    queueMicrotask(() => {
      self.notify('turn/started', { threadId, turn: turn(turnId) })
    })
    return { turn: turn(turnId) }
  })
  server.on('turn/steer', (params) => {
    steered.push({
      threadId: String(params.threadId),
      turnId: String(params.expectedTurnId),
      text: steerTexts(params),
    })
    return { turnId: params.expectedTurnId }
  })

  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: () => {},
    balances: () => {},
    codexCredits: () => {},
    ignored: () => {},
    log: () => {},
  }
  const connection = new CodexConnection(server.transport, hooks, {
    spec: CODEX_SPEC,
    env: { HOME: dir },
    platform: 'darwin',
  })
  connections.push(connection)
  const init = await connection.initialize('1.0.0')
  const runtime = { init, connection }
  const diagnostics = new Diagnostics()

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => id === 'codex',
      name: () => 'Codex',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: init.capabilities, signIn: 'signed-in' }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false, create: async () => dir } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics,
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {}, startedSessions: { reports: null } }) as never,
    ...(options.servingHandoff ? { botMainServingHandoff: options.servingHandoff } : {}),
    ...(options.botChannelChat ? { botMainChannelChat: options.botChannelChat } : {}),
  })
  managers.push(sessions)
  await sessions.load()

  const emitAsyncQuestion = (
    threadId: string,
    turnId: string,
    itemId: string,
    title: string,
    choices: string[] = ['Option A', 'Option B'],
  ) => {
    server.notify('item/completed', {
      threadId,
      turnId,
      item: {
        type: 'agentMessage',
        id: itemId,
        text: title,
        phase: 'final_answer',
        delivery: 'async',
        questions: [{ title, options: choices }],
      },
    })
  }

  const findTool = async (sessionId: string, itemId: string): Promise<ToolEntry | undefined> => {
    const snap = await sessions.snapshot(sessionId)
    return snap.entries.find(
      (entry): entry is ToolEntry => entry.kind === 'tool' && entry.id === `t:${itemId}`,
    )
  }

  const completeTurn = (threadId: string, turnId: string) => {
    server.notify('turn/completed', { threadId, turn: turn(turnId, 'completed') })
  }

  return {
    server,
    sessions,
    diagnostics,
    workspaceDir,
    projectDir,
    startedTurns,
    steered,
    emitAsyncQuestion,
    findTool,
    completeTurn,
  }
}

describe('Interactive question cards after mid-turn user steer (#12283)', () => {
  it('allows the next card after report -> answer card in a user turn, and keeps cards working after mid-turn user steer', async () => {
    const h = await createCodexBotHarness()
    const bot = makeBot()
    const { sessionId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir: h.workspaceDir,
      workspaceScoped: true,
      title: bot.name,
    })

    // 1. User opens a turn in Codex bot_main.
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'Coordinate the work sessions' }])
    await vi.waitFor(() => expect(h.startedTurns).toHaveLength(1))
    const { threadId, turnId } = h.startedTurns[0]!

    // Bot asks card #1 (request_user_input_async): accepted while the user turn is active.
    h.emitAsyncQuestion(threadId, turnId, 'q-1', 'Which branch should we target?', [
      'dev',
      'release',
    ])
    await vi.waitFor(async () => {
      const card = await h.findTool(sessionId, 'q-1')
      expect(card?.permission?.requestId).toBeTruthy()
    })

    // 2. Work session completion report is steered into the running turn.
    const delivered = await h.sessions.deliverBotReport(
      sessionId,
      '[Bot work report — 1 item finished]\n- Work 1 done',
      {
        sessionId: 'work-1',
        title: 'Work 1',
        ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: Date.now() },
      },
    )
    expect(delivered).toBe(true)
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('[Bot work report'))).toBe(true),
    )

    // 3. User answers card #1 -> Codex sends `<send_user_message_question_reply>` via
    //    `target.send(reply, { approval: true, now: true })`. Even though `approval: true` still
    //    clears `live.userTurn`, the turn was attended before the approval steer so `userAttended`
    //    stays true.
    const card1 = await h.findTool(sessionId, 'q-1')
    await h.sessions.respond(sessionId, card1!.permission!.requestId, {
      answers: [{ question: 0, choices: [0] }],
    })
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('<send_user_message_question_reply>'))).toBe(
        true,
      ),
    )

    // 4. Bot asks card #2 right after the user answered card #1 (without waiting for another user
    //    message): MUST appear normally, not withdrawn.
    h.emitAsyncQuestion(threadId, turnId, 'q-2', 'Should I proceed with step 2?')
    await vi.waitFor(async () => {
      const card2 = await h.findTool(sessionId, 'q-2')
      expect(card2?.permission?.requestId).toBeTruthy()
      expect(card2?.permissionResult).toBeNull()
    })

    // 5. User directly sends a plain-text message mid-turn (desktop composer & #12188 path:
    //    `sessions.queue` + `sessions.steer`).
    const queued = await h.sessions.queue(sessionId, [
      { type: 'text', text: 'Change plan: ask me about scope first' },
    ])
    expect(queued.itemId).toBeTruthy()
    await h.sessions.steer(sessionId, queued.itemId!)
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('Change plan: ask me about scope first'))).toBe(
        true,
      ),
    )

    // 6. Bot asks card #3 for the user's new request: accepted (not withdrawn).
    h.emitAsyncQuestion(threadId, turnId, 'q-3', 'Which scope do you want?', ['Narrow', 'Full'])
    await vi.waitFor(async () => {
      const card3 = await h.findTool(sessionId, 'q-3')
      expect(card3).toBeDefined()
      expect(card3?.permission?.requestId).toBeTruthy()
      expect(card3?.permissionResult).toBeNull()
    })

    // 7. User answers card #3, and a subsequent card #4 in the same attended turn also works.
    const card3 = await h.findTool(sessionId, 'q-3')
    await h.sessions.respond(sessionId, card3!.permission!.requestId, {
      answers: [{ question: 0, choices: [1] }],
    })
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('"question":"Which scope do you want?"'))).toBe(
        true,
      ),
    )

    h.emitAsyncQuestion(threadId, turnId, 'q-4', 'Ready to start?', ['Yes', 'Wait'])
    await vi.waitFor(async () => {
      const card4 = await h.findTool(sessionId, 'q-4')
      expect(card4?.permission?.requestId).toBeTruthy()
      expect(card4?.permissionResult).toBeNull()
    })

    h.completeTurn(threadId, turnId)
  })

  it('keeps unattended Bot turns rejected when peer, report, Kettu, approval, or channel steers in, and notifies Codex of undelivered cards', async () => {
    const h = await createCodexBotHarness()
    const bot = makeBot()
    const { sessionId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir: h.workspaceDir,
      workspaceScoped: true,
      title: bot.name,
    })

    // First open a user turn that leaves an unanswered non-blocking async card open when it ends,
    // so we can steer a real `approval: true` reply into a subsequent unattended turn.
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'Initial interactive turn' }])
    await vi.waitFor(() => expect(h.startedTurns).toHaveLength(1))
    const initialTurn = h.startedTurns[0]!
    h.emitAsyncQuestion(initialTurn.threadId, initialTurn.turnId, 'q-leftover', 'Old card?')
    await vi.waitFor(async () => {
      const card = await h.findTool(sessionId, 'q-leftover')
      expect(card?.permission?.requestId).toBeTruthy()
    })
    const leftoverRequestId = (await h.findTool(sessionId, 'q-leftover'))!.permission!.requestId
    h.completeTurn(initialTurn.threadId, initialTurn.turnId)
    await vi.waitFor(async () =>
      expect((await h.sessions.snapshot(sessionId)).session.status).toBe('ready'),
    )

    // Start a fresh unattended turn via a work-permission wakeup (`from.event`, no `ended`).
    await h.sessions.queue(
      sessionId,
      [{ type: 'text', text: '[Work session needs approval]' }],
      undefined,
      undefined,
      undefined,
      {
        kettu: true,
        from: {
          sessionId: 'work-unattended',
          title: 'Work Unattended',
          report: false,
          event: { kind: 'work_asks', ask: 'permission', label: 'Run command' },
        },
      },
    )
    await vi.waitFor(() => expect(h.startedTurns).toHaveLength(2))
    const { threadId, turnId } = h.startedTurns[1]!

    // a. Another session sends a steered message (`from`). Card is rejected AND Codex receives an
    //    undelivered notice steered into the running turn.
    const peerResult = await h.sessions.sendFromTool(
      sessionId,
      'Peer session follow-up',
      { sessionId: 'peer-1', title: 'Peer Session' },
      false,
    )
    expect(peerResult.delivered).toBe('steered')
    const steersBeforePeerReject = h.steered.length
    h.emitAsyncQuestion(threadId, turnId, 'q-peer', 'Ask after peer message?')
    await vi.waitFor(async () => {
      const card = await h.findTool(sessionId, 'q-peer')
      expect(card?.permission).toBeNull()
      expect(card?.permissionResult).toBe('withdrawn')
      expect(card?.questionEnd).toBe('unavailable')
    })
    await vi.waitFor(() => expect(h.steered.length).toBeGreaterThan(steersBeforePeerReject))
    const rejectionSteer = h.steered.slice(steersBeforePeerReject).at(-1)!
    expect(rejectionSteer.text).toContain('<kettu_question_card_undelivered>')
    expect(rejectionSteer.text).toContain('"delivered":false')
    expect(rejectionSteer.text).toContain('not delivered')

    // b. Another automatic work report is steered in.
    await h.sessions.deliverBotReport(sessionId, '[Bot work report — 2nd item finished]', {
      sessionId: 'work-2',
      title: 'Work 2',
      ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: Date.now() },
    })
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('2nd item finished'))).toBe(true),
    )
    h.emitAsyncQuestion(threadId, turnId, 'q-report', 'Ask after auto report?')
    await vi.waitFor(async () => {
      const card = await h.findTool(sessionId, 'q-report')
      expect(card?.permission).toBeNull()
      expect(card?.permissionResult).toBe('withdrawn')
      expect(card?.questionEnd).toBe('unavailable')
    })

    // c. A Kettu-originated internal prompt (`kettu: true`) is steered in.
    const kettuQueued = await h.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'Scheduled reminder check' }],
      undefined,
      undefined,
      undefined,
      { kettu: true },
    )
    expect(kettuQueued.itemId).toBeTruthy()
    await h.sessions.steer(sessionId, kettuQueued.itemId!)
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('Scheduled reminder check'))).toBe(true),
    )
    h.emitAsyncQuestion(threadId, turnId, 'q-kettu', 'Ask after kettu prompt?')
    await vi.waitFor(async () => {
      const card = await h.findTool(sessionId, 'q-kettu')
      expect(card?.permission).toBeNull()
      expect(card?.permissionResult).toBe('withdrawn')
      expect(card?.questionEnd).toBe('unavailable')
    })

    // d. Steering an `approval: true` reply into an already-unattended turn must NOT turn it into
    //    an attended turn.
    await h.sessions.respond(sessionId, leftoverRequestId, {
      answers: [{ question: 0, choices: [0] }],
    })
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('"question":"Old card?"'))).toBe(true),
    )
    h.emitAsyncQuestion(threadId, turnId, 'q-approval-unattended', 'Ask after approval steer?')
    await vi.waitFor(async () => {
      const card = await h.findTool(sessionId, 'q-approval-unattended')
      expect(card?.permission).toBeNull()
      expect(card?.permissionResult).toBe('withdrawn')
      expect(card?.questionEnd).toBe('unavailable')
    })

    // e. An external channel message (direct DM or group) is steered in.
    const chanQueued = await h.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'Message from Telegram' }],
      undefined,
      undefined,
      undefined,
      {
        channel: {
          channelKey: 'plugin:telegram:bot1',
          title: 'Telegram',
          chatTitle: 'Owner DM',
          senderLabel: 'Owner',
          direct: true,
        },
      },
    )
    expect(chanQueued.itemId).toBeTruthy()
    await h.sessions.steer(sessionId, chanQueued.itemId!)
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('Message from Telegram'))).toBe(true),
    )
    h.emitAsyncQuestion(threadId, turnId, 'q-channel', 'Ask after channel message?')
    await vi.waitFor(async () => {
      const card = await h.findTool(sessionId, 'q-channel')
      expect(card?.permission).toBeNull()
      expect(card?.permissionResult).toBe('withdrawn')
      expect(card?.questionEnd).toBe('unavailable')
    })

    // e. Only when the human user directly steers in Kettu (no channel/from/kettu/approval)
    //    does the running turn become attended for interactive question cards.
    const ownerQueued = await h.sessions.queue(sessionId, [
      { type: 'text', text: 'I am here in Kettu now' },
    ])
    await h.sessions.steer(sessionId, ownerQueued.itemId!)
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('I am here in Kettu now'))).toBe(true),
    )
    h.emitAsyncQuestion(threadId, turnId, 'q-owner', 'Ask after direct Kettu message?')
    await vi.waitFor(async () => {
      const card = await h.findTool(sessionId, 'q-owner')
      expect(card?.permission?.requestId).toBeTruthy()
      expect(card?.permissionResult).toBeNull()
    })

    // f. If another external channel message steers into the turn afterwards, cards are rejected again.
    const chanLater = await h.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'Later Telegram message' }],
      undefined,
      undefined,
      undefined,
      {
        channel: {
          channelKey: 'plugin:telegram:bot1',
          title: 'Telegram',
          chatTitle: 'Owner DM',
          senderLabel: 'Owner',
          direct: true,
        },
      },
    )
    await h.sessions.steer(sessionId, chanLater.itemId!)
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('Later Telegram message'))).toBe(true),
    )
    h.emitAsyncQuestion(threadId, turnId, 'q-channel-after', 'Ask after later channel message?')
    await vi.waitFor(async () => {
      const card = await h.findTool(sessionId, 'q-channel-after')
      expect(card?.permission).toBeNull()
      expect(card?.permissionResult).toBe('withdrawn')
      expect(card?.questionEnd).toBe('unavailable')
    })

    h.completeTurn(threadId, turnId)
  })

  it('rejects question cards on scheduled Bot routine runs until the human user steers directly in Kettu, and keeps handoff rejected', async () => {
    let servingHandoff = false
    const h = await createCodexBotHarness({ servingHandoff: () => servingHandoff })
    const bot = makeBot()

    // 1. Scheduled Bot routine run rejects interactive question cards while unattended.
    const routine = await h.sessions.createRun({
      agentId: 'codex',
      projectPath: h.projectDir,
      prompt: 'Scheduled nightly audit',
      mode: 'read-only',
      scope: { level: 'read', web: false },
      options: {},
      bot: {
        botId: bot.id,
        role: 'work',
        homeHostId: null,
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'routine',
      },
      routine: {
        routineId: 'routine-1',
        runId: 'run-1',
        trigger: 'schedule',
        scheduledFor: null,
      },
    })
    await vi.waitFor(() => expect(h.startedTurns).toHaveLength(1))
    const routineTurn = h.startedTurns[0]!

    h.emitAsyncQuestion(routineTurn.threadId, routineTurn.turnId, 'q-routine-1', 'Run check?')
    await vi.waitFor(async () => {
      const card = await h.findTool(routine.id, 'q-routine-1')
      expect(card?.permission).toBeNull()
      expect(card?.permissionResult).toBe('withdrawn')
      expect(card?.questionEnd).toBe('unavailable')
    })

    // Human user steers directly in Kettu during the running routine -> card is now allowed.
    const userSteer = await h.sessions.queue(routine.id, [
      { type: 'text', text: 'Focus on the auth module' },
    ])
    await h.sessions.steer(routine.id, userSteer.itemId!)
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('Focus on the auth module'))).toBe(true),
    )

    h.emitAsyncQuestion(
      routineTurn.threadId,
      routineTurn.turnId,
      'q-routine-2',
      'Include OAuth checks?',
    )
    await vi.waitFor(async () => {
      const card = await h.findTool(routine.id, 'q-routine-2')
      expect(card?.permission?.requestId).toBeTruthy()
      expect(card?.permissionResult).toBeNull()
    })
    h.completeTurn(routineTurn.threadId, routineTurn.turnId)

    // 2. Cross-Bot handoff turns stay rejected even after a user message.
    const { sessionId: handoffSessionId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir: h.workspaceDir,
      workspaceScoped: true,
      title: 'Handoff',
    })
    servingHandoff = true
    await h.sessions.queue(handoffSessionId, [{ type: 'text', text: '@coord handle handoff' }])
    await vi.waitFor(() => expect(h.startedTurns).toHaveLength(2))
    const handoffTurn = h.startedTurns[1]!
    const handoffSteer = await h.sessions.queue(handoffSessionId, [
      { type: 'text', text: 'Add extra detail' },
    ])
    await h.sessions.steer(handoffSessionId, handoffSteer.itemId!)
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('Add extra detail'))).toBe(true),
    )
    h.emitAsyncQuestion(handoffTurn.threadId, handoffTurn.turnId, 'q-handoff', 'Ask in handoff?')
    await vi.waitFor(async () => {
      const card = await h.findTool(handoffSessionId, 'q-handoff')
      expect(card?.permission).toBeNull()
      expect(card?.permissionResult).toBe('withdrawn')
      expect(card?.questionEnd).toBe('unavailable')
    })
    h.completeTurn(handoffTurn.threadId, handoffTurn.turnId)
    servingHandoff = false

    // 3. External channel group chat: channel message rejects cards, direct Kettu steer allows
    //    cards without widening strict user-turn security predicates, and a later channel message
    //    rejects cards again.
    const { sessionId: groupId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir: h.workspaceDir,
      workspaceScoped: true,
      title: 'Telegram Group',
      outside: true,
    })
    await h.sessions.queue(
      groupId,
      [{ type: 'text', text: 'Group member asks a question' }],
      undefined,
      undefined,
      undefined,
      {
        channel: {
          channelKey: 'plugin:telegram:bot1',
          title: 'Telegram',
          chatTitle: 'Telegram Group',
          senderLabel: 'Alice',
        },
      },
    )
    await vi.waitFor(() => expect(h.startedTurns).toHaveLength(3))
    const groupTurn = h.startedTurns[2]!

    h.emitAsyncQuestion(groupTurn.threadId, groupTurn.turnId, 'q-group-1', 'Ask in group?')
    await vi.waitFor(async () => {
      const card = await h.findTool(groupId, 'q-group-1')
      expect(card?.permission).toBeNull()
      expect(card?.permissionResult).toBe('withdrawn')
      expect(card?.questionEnd).toBe('unavailable')
    })

    const ownerInGroup = await h.sessions.queue(groupId, [
      { type: 'text', text: 'Owner chiming in from Kettu' },
    ])
    await h.sessions.steer(groupId, ownerInGroup.itemId!)
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('Owner chiming in from Kettu'))).toBe(true),
    )
    // Strict security gates stay closed on a mixed external-channel turn.
    expect(h.sessions.isUserMessageTurn(groupId)).toBe(false)
    expect(h.sessions.isUserBotMainTurn(groupId)).toBe(false)
    expect(h.sessions.isOwnerDirectBotMain(groupId)).toBe(false)

    h.emitAsyncQuestion(groupTurn.threadId, groupTurn.turnId, 'q-group-2', 'Ask owner in Kettu?')
    await vi.waitFor(async () => {
      const card = await h.findTool(groupId, 'q-group-2')
      expect(card?.permission?.requestId).toBeTruthy()
      expect(card?.permissionResult).toBeNull()
    })
    h.completeTurn(groupTurn.threadId, groupTurn.turnId)
  })

  it('allows interactive question cards on owner-direct bot_main work-report wakeups and keeps channel chats rejected (#11249)', async () => {
    const channelChatIds = new Set<string>()
    const h = await createCodexBotHarness({
      botChannelChat: (sid) => channelChatIds.has(sid),
    })
    const bot = makeBot()
    const { sessionId: mainId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir: h.workspaceDir,
      workspaceScoped: true,
      title: bot.name,
    })

    // 1. Personal bot_main woken via deliverBotReport (inter-session completion report) allows
    //    interactive question cards, and answering card #1 keeps card #2 interactive.
    const delivered = await h.sessions.deliverBotReport(
      mainId,
      '[Bot work report — 1 item finished]\n- Build passed',
      {
        sessionId: 'work-11249',
        title: 'Build',
        ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: Date.now() },
      },
    )
    expect(delivered).toBe(true)
    await vi.waitFor(() => expect(h.startedTurns).toHaveLength(1))
    const reportTurn = h.startedTurns[0]!

    h.emitAsyncQuestion(reportTurn.threadId, reportTurn.turnId, 'q-rep-1', 'Ship v1.4.2 now?')
    await vi.waitFor(async () => {
      const card = await h.findTool(mainId, 'q-rep-1')
      expect(card?.permission?.requestId).toBeTruthy()
      expect(card?.permissionResult).toBeNull()
    })
    const card1 = await h.findTool(mainId, 'q-rep-1')
    await h.sessions.respond(mainId, card1!.permission!.requestId, {
      answers: [{ question: 0, choices: [0] }],
    })
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('"question":"Ship v1.4.2 now?"'))).toBe(true),
    )

    h.emitAsyncQuestion(reportTurn.threadId, reportTurn.turnId, 'q-rep-2', 'Also update README?')
    await vi.waitFor(async () => {
      const card = await h.findTool(mainId, 'q-rep-2')
      expect(card?.permission?.requestId).toBeTruthy()
      expect(card?.permissionResult).toBeNull()
    })

    // 2. If a non-report Kettu internal prompt steers into that turn, cards are rejected again.
    const kettuSteer = await h.sessions.queue(
      mainId,
      [{ type: 'text', text: 'Internal housekeeping' }],
      undefined,
      undefined,
      undefined,
      { kettu: true },
    )
    await h.sessions.steer(mainId, kettuSteer.itemId!)
    await vi.waitFor(() =>
      expect(h.steered.some((s) => s.text.includes('Internal housekeeping'))).toBe(true),
    )
    h.emitAsyncQuestion(reportTurn.threadId, reportTurn.turnId, 'q-rep-after-kettu', 'Ask again?')
    await vi.waitFor(async () => {
      const card = await h.findTool(mainId, 'q-rep-after-kettu')
      expect(card?.permission).toBeNull()
      expect(card?.permissionResult).toBe('withdrawn')
      expect(card?.questionEnd).toBe('unavailable')
    })
    h.completeTurn(reportTurn.threadId, reportTurn.turnId)

    // 3. Bound external channel owner DM (`botChannelChat === true`, no `outside` flag) woken by
    //    a completion report stays rejected so channel replies never stall on a Kettu-only card.
    const { sessionId: dmId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir: h.workspaceDir,
      workspaceScoped: true,
      title: 'Feishu DM',
    })
    channelChatIds.add(dmId)
    await h.sessions.deliverBotReport(dmId, '[Bot work report — 1 item finished]', {
      sessionId: 'work-dm',
      title: 'DM Build',
      ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: Date.now() },
    })
    await vi.waitFor(() => expect(h.startedTurns).toHaveLength(2))
    const dmTurn = h.startedTurns[1]!
    h.emitAsyncQuestion(dmTurn.threadId, dmTurn.turnId, 'q-dm-report', 'Ask in DM report?')
    await vi.waitFor(async () => {
      const card = await h.findTool(dmId, 'q-dm-report')
      expect(card?.permission).toBeNull()
      expect(card?.permissionResult).toBe('withdrawn')
      expect(card?.questionEnd).toBe('unavailable')
    })
    h.completeTurn(dmTurn.threadId, dmTurn.turnId)
  })

  it('classifies direct Kettu prompts, owner work reports, and keeps headless AutoFix sessions rejected', () => {
    expect(isDirectKettuUserPrompt({})).toBe(true)
    expect(isDirectKettuUserPrompt({ approval: true })).toBe(false)
    expect(isDirectKettuUserPrompt({ kettu: true })).toBe(false)
    expect(isDirectKettuUserPrompt({ from: { sessionId: 'other', title: 'Other' } })).toBe(false)
    expect(
      isDirectKettuUserPrompt({
        channel: {
          channelKey: 'plugin:telegram:bot1',
          title: 'Telegram',
          chatTitle: 'DM',
          senderLabel: 'Owner',
          direct: true,
        },
      }),
    ).toBe(false)

    const ended = { agent: 'Codex', stopReason: 'end_turn' as const, completedAt: 1000 }
    expect(isOwnerWorkReportPrompt({ from: { sessionId: 'w-1', title: 'W', ended } })).toBe(true)
    expect(
      isOwnerWorkReportPrompt({ from: { sessionId: 'w-1', title: 'W', ended, outside: true } }),
    ).toBe(false)
    expect(
      isOwnerWorkReportPrompt({ from: { sessionId: 'w-1', title: 'W', ended, role: 'member' } }),
    ).toBe(false)
    expect(
      isOwnerWorkReportPrompt({
        from: {
          sessionId: 'w-1',
          title: 'W',
          report: false,
          event: { kind: 'work_asks', ask: 'permission', label: 'Edit' },
        },
      }),
    ).toBe(false)
    expect(isOwnerWorkReportPrompt({ from: { sessionId: 'w-1', title: 'W' } })).toBe(false)

    expect(
      unattendedQuestionReason(
        {
          record: { origin: 'bot_main', turnOrigin: 'unattended' } as never,
          turn: { ended: false, ownerReportTurn: true } as never,
          userTurn: false,
          channelTurn: false,
        },
        { autoFix: false, routineRunActive: false, servingHandoff: false, botChannelChat: false },
      ),
    ).toBeNull()
    expect(
      unattendedQuestionReason(
        {
          record: { origin: 'bot_main', turnOrigin: 'unattended' } as never,
          turn: { ended: false, ownerReportTurn: true } as never,
          userTurn: false,
          channelTurn: false,
        },
        { autoFix: false, routineRunActive: false, servingHandoff: false, botChannelChat: true },
      ),
    ).toContain('unattended Bot turns')
    expect(
      unattendedQuestionReason(
        {
          record: { origin: 'bot_main', turnOrigin: 'outside' } as never,
          turn: { ended: false, ownerReportTurn: true } as never,
          userTurn: false,
          channelTurn: false,
        },
        { autoFix: false, routineRunActive: false, servingHandoff: false, botChannelChat: false },
      ),
    ).toContain('unattended Bot turns')

    expect(
      unattendedQuestionReason(
        {
          record: { origin: 'user' } as never,
          turn: { ended: false, userAttended: true } as never,
          userTurn: true,
          channelTurn: false,
        },
        { autoFix: true, routineRunActive: false, servingHandoff: false },
      ),
    ).toContain('AutoFix')
  })
})

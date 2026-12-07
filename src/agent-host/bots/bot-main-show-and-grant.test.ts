// End-to-end host tests for Bot main conversation visibility (`bots.show` -> `sessions.showing` ->
// `open_settings`) and post-turn persistence of `request_bot_target_access` confirmation cards.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { startTestHost, type TestHost } from '../testing/harness'
import { ThreadDb } from '../threads/db'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const PROMPT = 'Request access and inspect settings'

async function startBotMainHost() {
  const server = new FakeAppServer()
  const turns = new Map<string, { threadId: string; turnId: string }>()
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const input = params.input as { text?: string }[]
    const text = input.map((item) => item.text ?? '').join('\n')
    turns.set(text, { threadId: params.threadId as string, turnId })
    return { turn: turn(turnId) }
  })
  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()
  await window.request('projects.add', { path: host.project })
  const bot = await window.request('bots.create', {
    name: 'Rules Steward',
    handle: 'rules',
    agentId: 'codex',
    grants: [],
  })
  const { sessionId } = await window.request('bots.sendMain', {
    botId: bot.id,
    text: PROMPT,
  })
  await window.request('sessions.watch', { sessionId })
  const snapshot = await window.request('sessions.open', { sessionId })
  window.track(snapshot)

  await vi.waitFor(() => {
    expect([...turns.keys()].some((text) => text.includes(PROMPT))).toBe(true)
  })
  const endMatchingTurn = (needle: string) => {
    const match = [...turns.entries()].find(([text]) => text.includes(needle))
    if (!match) throw new Error(`No started turn matched "${needle}"`)
    const { threadId, turnId } = match[1]
    server.notify('turn/completed', { threadId, turn: turn(turnId, 'completed') })
  }
  return { host, window, bot, sessionId, turns, endMatchingTurn }
}

describe('Bot main chat display registration and target access card lifecycle (#3825)', () => {
  it('recognizes a Bot main session in sessions.showing and open_settings when shown via bots.show alone (local and remote desktop)', async () => {
    const { host, window, bot, sessionId } = await startBotMainHost()
    const settingsTools = (
      host.host as unknown as {
        settingsTools: {
          call(
            caller: { sessionId: string; project: string },
            name: string,
            input: unknown,
          ): Promise<{ structuredContent?: Record<string, unknown> }>
        }
      }
    ).settingsTools

    // Neither sessions.show nor bots.show has registered this Bot yet.
    expect(host.host.sessions.showing(sessionId)).toEqual([])
    const before = await settingsTools.call({ sessionId, project: host.project }, 'open_settings', {
      id: 'agents.bots-manage',
    })
    expect(before.structuredContent?.opened).toBe(false)

    // Showing the Bot workbench via bots.show alone (without sessions.show) registers the window.
    await window.request('bots.show', { botId: bot.id })
    expect(host.host.sessions.showing(sessionId)).toHaveLength(1)

    const openedLocal = await settingsTools.call(
      { sessionId, project: host.project },
      'open_settings',
      { id: 'agents.bots-manage' },
    )
    expect(openedLocal.structuredContent?.opened).toBe(true)
    expect(
      window.events.some(
        (event) =>
          event.type === 'settings.open' &&
          event.section === 'agents' &&
          event.row === 'bots-manage',
      ),
    ).toBe(true)

    // Leaving the Bot workbench clears sessions.showing and open_settings stops targeting it.
    await window.request('bots.show', { botId: null })
    expect(host.host.sessions.showing(sessionId)).toEqual([])

    // A paired remote desktop app (browser: true) viewing the Bot via bots.show also receives
    // host-scoped settings.open events.
    const remoteDesktop = host.connect({
      id: 'desktop-remote-1',
      name: 'Workstation',
      browser: true,
    })
    await remoteDesktop.request('bots.show', { botId: bot.id })
    expect(host.host.sessions.showing(sessionId)).toHaveLength(1)

    const openedRemote = await settingsTools.call(
      { sessionId, project: host.project },
      'open_settings',
      { id: 'agents.bots-manage' },
    )
    expect(openedRemote.structuredContent?.opened).toBe(true)
    expect(
      remoteDesktop.events.some(
        (event) =>
          event.type === 'settings.open' &&
          event.section === 'agents' &&
          event.row === 'bots-manage',
      ),
    ).toBe(true)

    // Disconnecting that port drops it from sessions.showing immediately.
    remoteDesktop.disconnect()
    expect(host.host.sessions.showing(sessionId)).toEqual([])
  })

  it('keeps a pending bot_target_access card interactive past turn end in a Bot main chat and settles on close', async () => {
    const { host, window, bot, sessionId, endMatchingTurn } = await startBotMainHost()
    await window.request('bots.show', { botId: bot.id })

    const asked = host.host.sessions.botTargetAccessAsked(
      sessionId,
      {
        botId: bot.id,
        botName: bot.name,
        botHandle: bot.handle,
        hostId: null,
        hostName: 'win11',
        platform:
          process.platform === 'win32'
            ? 'win32'
            : process.platform === 'linux'
              ? 'linux'
              : 'darwin',
        online: true,
        alreadyAuthorizedHost: false,
        requestedProjectPath: host.project,
        requestedProjectName: 'project',
        availableProjects: [{ path: host.project, name: 'project' }],
        existingProjects: [],
        reason: 'Run repository inspection',
        level: 'write',
      },
      10 * 60_000,
    )!
    expect(asked).not.toBeNull()

    let resolved: unknown = null
    void asked.answer.then((answer) => {
      resolved = answer
    })
    await window.untilStatus(sessionId, 'awaiting_permission')

    // Ending the turn while the card waits must NOT collapse it to `ended`.
    endMatchingTurn(PROMPT)
    await window.untilStatus(sessionId, 'ready')

    expect(resolved).toBeNull()
    expect(window.thread(sessionId).byId[asked.entryId]).toMatchObject({
      kind: 'bot_target_access',
      outcome: null,
    })
    expect(host.host.sessions.isSessionWaiting(sessionId)).toBe(true)
    const pendingRequests = await window.request('sessions.requests', { sessionId })
    expect(pendingRequests.entries.some((entry) => entry.id === asked.entryId)).toBe(true)

    // The user can still answer the card after the turn ended.
    await window.request('sessions.answerBotTargetAccess', {
      sessionId,
      entryId: asked.entryId,
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: [host.project],
      level: 'write',
    })
    await vi.waitFor(() =>
      expect(resolved).toEqual({
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: [host.project],
        level: 'write',
      }),
    )
    await vi.waitFor(() =>
      expect(window.thread(sessionId).byId[asked.entryId]).toMatchObject({
        kind: 'bot_target_access',
        outcome: {
          decision: 'allow_permanent',
          projectMode: 'selected_projects',
          projectPaths: [host.project],
          level: 'write',
        },
      }),
    )
    expect(host.host.sessions.isSessionWaiting(sessionId)).toBe(false)

    // A second unanswered card settles as `ended` when the session is explicitly closed.
    const second = host.host.sessions.botTargetAccessAsked(
      sessionId,
      {
        botId: bot.id,
        botName: bot.name,
        botHandle: bot.handle,
        hostId: null,
        hostName: 'win11',
        platform:
          process.platform === 'win32'
            ? 'win32'
            : process.platform === 'linux'
              ? 'linux'
              : 'darwin',
        online: true,
        alreadyAuthorizedHost: false,
        requestedProjectPath: null,
        requestedProjectName: null,
        availableProjects: [{ path: host.project, name: 'project' }],
        existingProjects: [],
        reason: 'Follow-up check',
        level: 'read',
      },
      10 * 60_000,
    )!
    await window.request('sessions.close', { sessionId })
    await expect(second.answer).resolves.toEqual({ decision: 'ended' })
  })

  it('persists the grant and wakes the Bot main chat when a request_bot_target_access card is answered after its turn ended (#3825)', async () => {
    const { host, window, bot, sessionId, turns, endMatchingTurn } = await startBotMainHost()
    await window.request('bots.show', { botId: bot.id })

    const botTools = (
      host.host as unknown as {
        botTools: {
          call(
            caller: { sessionId: string; project: string },
            name: string,
            input: unknown,
          ): Promise<{ structuredContent?: Record<string, unknown> }>
        }
      }
    ).botTools

    const askPromise = botTools.call(
      { sessionId, project: host.project },
      'request_bot_target_access',
      {
        hostId: null,
        projectPath: host.project,
        level: 'write',
        reason: 'Need write access to project',
      },
    )

    // Wait for the bot_target_access entry to land in the Bot main chat replica.
    let cardId = ''
    await vi.waitFor(() => {
      const entry = window
        .entries(sessionId)
        .find((item) => item.kind === 'bot_target_access' && item.outcome === null)
      expect(entry).toBeDefined()
      cardId = entry!.id
    })
    await window.untilStatus(sessionId, 'awaiting_permission')

    // Turn ends before the user answers -> card stays open and interactive.
    endMatchingTurn(PROMPT)
    await window.untilStatus(sessionId, 'ready')
    expect(window.thread(sessionId).byId[cardId]).toMatchObject({
      kind: 'bot_target_access',
      outcome: null,
    })

    // User approves the card after the turn ended -> grant is persisted and Bot main chat wakes up.
    await window.request('sessions.answerBotTargetAccess', {
      sessionId,
      entryId: cardId,
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: [host.project],
      level: 'write',
    })
    await askPromise

    await vi.waitFor(async () => {
      const updated = await window.request('bots.get', { botId: bot.id })
      expect(updated.grants).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'project',
            hostId: null,
            path: host.project,
            level: 'write',
          }),
        ]),
      )
    })

    await vi.waitFor(() => {
      expect(
        [...turns.keys()].some((text) => text.includes('What became of the target access request')),
      ).toBe(true)
    })
  })

  it('超时过期与关闭 Bot 主会话时自动结算 bot_target_access 卡片并将 BotView.needsYouCount 归 0 (#4275)', async () => {
    const { host, window, bot, sessionId, endMatchingTurn } = await startBotMainHost()
    await window.request('bots.show', { botId: bot.id })

    const platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin'

    // 1. 回合结束后卡片超时过期 -> 自动结算为 expired，且 BotView.needsYouCount 归 0。
    const expiring = host.host.sessions.botTargetAccessAsked(
      sessionId,
      {
        botId: bot.id,
        botName: bot.name,
        botHandle: bot.handle,
        hostId: null,
        hostName: 'mac-dev',
        platform,
        online: true,
        alreadyAuthorizedHost: false,
        requestedProjectPath: host.project,
        requestedProjectName: 'project',
        availableProjects: [{ path: host.project, name: 'project' }],
        existingProjects: [],
        reason: 'Short timeout check',
        level: 'read',
      },
      120,
    )!
    await window.untilStatus(sessionId, 'awaiting_permission')
    endMatchingTurn(PROMPT)
    await window.untilStatus(sessionId, 'ready')

    await vi.waitFor(async () => {
      const view = await window.request('bots.get', { botId: bot.id })
      expect(view.needsYouCount).toBe(1)
    })

    await expect(expiring.answer).resolves.toEqual({ decision: 'expired' })
    await vi.waitFor(() => {
      expect(window.thread(sessionId).byId[expiring.entryId]).toMatchObject({
        kind: 'bot_target_access',
        outcome: { decision: 'expired' },
      })
    })
    await vi.waitFor(async () => {
      const view = await window.request('bots.get', { botId: bot.id })
      expect(view.needsYouCount).toBe(0)
      expect(view.grantAsks).toEqual([])
    })

    // 2. 新建未决卡片后直接关闭主会话 -> 结算为 ended，BotView.needsYouCount 归 0 且已持久化。
    const closing = host.host.sessions.botTargetAccessAsked(
      sessionId,
      {
        botId: bot.id,
        botName: bot.name,
        botHandle: bot.handle,
        hostId: null,
        hostName: 'mac-dev',
        platform,
        online: true,
        alreadyAuthorizedHost: false,
        requestedProjectPath: host.project,
        requestedProjectName: 'project',
        availableProjects: [{ path: host.project, name: 'project' }],
        existingProjects: [],
        reason: 'Close before answer',
        level: 'write',
      },
      10 * 60_000,
    )!
    await vi.waitFor(async () => {
      const view = await window.request('bots.get', { botId: bot.id })
      expect(view.needsYouCount).toBe(1)
    })

    await window.request('sessions.close', { sessionId })
    await expect(closing.answer).resolves.toEqual({ decision: 'ended' })
    await vi.waitFor(async () => {
      const view = await window.request('bots.get', { botId: bot.id })
      expect(view.needsYouCount).toBe(0)
      expect(view.grantAsks).toEqual([])
    })
    const reopened = await window.request('sessions.open', { sessionId })
    expect(reopened.entries.find((item) => item.id === closing.entryId)).toMatchObject({
      kind: 'bot_target_access',
      outcome: { decision: 'ended' },
    })
  })

  it('模拟崩溃重启后从 SQLite 加载遗留的 outcome=null 卡片：自动结算并写回磁盘且 needsYouCount 归 0 (#4275)', async () => {
    const sharedDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-target-restart-'))
    const platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin'
    try {
      const server1 = new FakeAppServer()
      server1.on('turn/start', (params, self) => {
        const turnId = self.nextTurnId()
        queueMicrotask(() => {
          server1.notify('turn/completed', {
            threadId: params.threadId as string,
            turn: turn(turnId, 'completed'),
          })
        })
        return { turn: turn(turnId) }
      })
      const host1 = await startTestHost({ userDataPath: sharedDir, fakeAppServer: server1 })
      hosts.push(host1)
      const win1 = host1.connect()
      await win1.request('projects.add', { path: host1.project })
      const bot = await win1.request('bots.create', {
        name: 'Crash Recovery Bot',
        handle: 'recovery',
        agentId: 'codex',
        grants: [],
      })
      const { sessionId } = await win1.request('bots.sendMain', {
        botId: bot.id,
        text: 'Prepare persisted thread',
      })
      await win1.request('sessions.watch', { sessionId })
      win1.track(await win1.request('sessions.open', { sessionId }))
      await win1.untilStatus(sessionId, 'ready')
      await host1.stop()

      // 模拟应用被强杀前 SQLite 已落盘一条未决且已超时的 bot_target_access 卡片。
      const dbPath = path.join(sharedDir, 'state', 'threads.db')
      const crashDb = ThreadDb.open(
        dbPath,
        () => {},
        () => Date.now(),
      )
      const existing = crashDb.load(sessionId)
      expect(existing).not.toBeNull()
      const staleCardId = 'e:999'
      const nextPos = existing!.entries.reduce((max, item) => Math.max(max, item.pos + 1), 0) || 0
      crashDb.write(sessionId, {
        head: existing!.head,
        entries: [
          {
            pos: nextPos,
            entry: {
              kind: 'bot_target_access',
              id: staleCardId,
              botId: bot.id,
              botName: bot.name,
              botHandle: bot.handle,
              hostId: null,
              hostName: 'mac-dev',
              platform,
              online: true,
              alreadyAuthorizedHost: false,
              requestedProjectPath: host1.project,
              requestedProjectName: 'project',
              availableProjects: [{ path: host1.project, name: 'project' }],
              existingProjects: [],
              reason: 'Stale persisted card before crash',
              level: 'write',
              expiresAt: Date.now() - 60_000,
              outcome: null,
              after: existing!.entries.at(-1)?.entry.id ?? null,
            },
          },
        ],
      })
      crashDb.close()

      // 启动第二个 Host 模拟重启：内存中无活跃 botTargetWaits 等待者。
      const server2 = new FakeAppServer()
      const host2 = await startTestHost({ userDataPath: sharedDir, fakeAppServer: server2 })
      hosts.push(host2)
      const win2 = host2.connect()

      const botView = await win2.request('bots.get', { botId: bot.id })
      expect(botView.needsYouCount).toBe(0)
      expect(botView.grantAsks).toEqual([])

      const reopened = await win2.request('sessions.open', { sessionId })
      expect(reopened.entries.find((item) => item.id === staleCardId)).toMatchObject({
        kind: 'bot_target_access',
        outcome: { decision: 'expired' },
      })
      expect(host2.host.sessions.summary(sessionId).permissionCount).toBe(0)
      expect(host2.host.sessions.isSessionWaiting(sessionId)).toBe(false)

      await host2.stop()
      const verifyDb = ThreadDb.open(
        dbPath,
        () => {},
        () => Date.now(),
      )
      try {
        const persisted = verifyDb.load(sessionId)
        expect(
          persisted?.entries.find((item) => item.entry.id === staleCardId)?.entry,
        ).toMatchObject({
          kind: 'bot_target_access',
          outcome: { decision: 'expired' },
        })
      } finally {
        verifyDb.close()
      }
    } finally {
      await rm(sharedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
})

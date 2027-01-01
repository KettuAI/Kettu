// End-to-end host integration tests for Bot blank-chat prepare warm-up, ready and in-flight
// adoption, cross-Bot / regular-session isolation, and cleanup on delete/pause/disconnect (#7744).

import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeAppServer, threadResponse, turn } from '../testing/fake-app-server'
import { SessionManager } from '../sessions'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

describe('Bot blank chat prepare warm-up and adoption (#7744)', () => {
  it('adopts ready and in-flight prepared Bot sessions on sendMain and sendChat without duplicate thread/start', async () => {
    let threadStarts = 0
    let turnStarts = 0
    let holdNextThreadStart = false
    let releaseThreadStart: (() => void) | null = null
    let threadStartReached: (() => void) | null = null
    const unsubscribed: string[] = []

    const server = new FakeAppServer()
    server.on('thread/start', async (params) => {
      threadStarts++
      const threadId = `thread-${threadStarts}`
      if (holdNextThreadStart) {
        holdNextThreadStart = false
        threadStartReached?.()
        await new Promise<void>((resolve) => {
          releaseThreadStart = resolve
        })
      }
      const cwd = (params.cwd as string | undefined) ?? '/project'
      return threadResponse(threadId, {
        cwd,
        ...(typeof params.model === 'string' ? { model: params.model } : {}),
      })
    })
    server.on('thread/unsubscribe', (params) => {
      unsubscribed.push(String(params.threadId ?? ''))
      return { status: 'unsubscribed' }
    })
    server.on('turn/start', (_params, self) => {
      turnStarts++
      const turnId = self.nextTurnId()
      return { turn: turn(turnId) }
    })

    const host = await startTestHost({ fakeAppServer: server })
    hosts.push(host)
    const window = host.connect()
    await window.request('projects.add', { path: host.project })

    const botA = await window.request('bots.create', {
      name: 'Alpha Bot',
      handle: 'alpha-bot',
      agentId: 'codex',
      grants: [],
    })
    const botB = await window.request('bots.create', {
      name: 'Beta Bot',
      handle: 'beta-bot',
      agentId: 'codex',
      grants: [],
    })

    // 1. Pre-warm blank main chat -> sendMain adopts the ready prepared session with 0 extra thread/start.
    const mainPrep = await window.request('bots.prepareChat', { botId: botA.id })
    expect(mainPrep.preparedId).toBeTruthy()
    expect(threadStarts).toBe(1)
    // Prepared session must stay hidden from regular session lists until adopted.
    const listedBeforeSend = await window.request('sessions.list', {})
    expect(listedBeforeSend.some((s) => s.id === mainPrep.preparedId)).toBe(false)

    const mainSent = await window.request('bots.sendMain', {
      botId: botA.id,
      text: 'Hello warm main chat',
      preparedId: mainPrep.preparedId!,
    })
    expect(mainSent.sessionId).toBe(mainPrep.preparedId)
    expect(threadStarts).toBe(1)
    await vi.waitFor(() => expect(turnStarts).toBe(1))

    // 2. Open `+ New chat` sibling chat, pre-warm it, and verify sendChat adopts it cleanly.
    const { chatId: siblingChatId } = await window.request('bots.newChat', { botId: botA.id })
    const siblingPrep = await window.request('bots.prepareChat', {
      botId: botA.id,
      chatId: siblingChatId,
    })
    expect(siblingPrep.preparedId).toBeTruthy()
    expect(threadStarts).toBe(2)

    const queue = vi.spyOn(SessionManager.prototype, 'queue')
    const siblingSent = await window.request('bots.sendChat', {
      botId: botA.id,
      chatId: siblingChatId,
      text: 'Hello warm sibling chat',
      language: 'zh-CN',
      preparedId: siblingPrep.preparedId!,
    })
    const sent = queue.mock.calls.find(([id]) => id === siblingSent.sessionId)
    queue.mockRestore()
    expect(sent?.[5]?.language).toBe('zh-CN')
    expect(siblingSent.sessionId).toBe(siblingPrep.preparedId)
    expect(threadStarts).toBe(2)
    await vi.waitFor(() => expect(turnStarts).toBe(2))

    // 3. In-flight adoption: bots.sendMain arrives while bots.prepareChat is still awaiting thread/start.
    holdNextThreadStart = true
    const enteredThreadStart = new Promise<void>((resolve) => {
      threadStartReached = resolve
    })
    const inFlightPrepare = window.request('bots.prepareChat', { botId: botB.id })
    await enteredThreadStart
    expect(threadStarts).toBe(3)

    const adopt = vi.spyOn(
      SessionManager.prototype as unknown as { adoptBotPrepared(): Promise<unknown> },
      'adoptBotPrepared',
    )
    // Send on Bot B without preparedId while prepare is still in-flight on the same window port.
    const inFlightSend = window.request('bots.sendMain', {
      botId: botB.id,
      text: 'Sent while still warming',
    })
    // Wait for bots.sendMain to reach adoptBotPrepared (past ensureWorkspace/mkdir) before releasing thread/start.
    await vi.waitFor(() => expect(adopt).toHaveBeenCalledTimes(1))
    adopt.mockRestore()
    releaseThreadStart!()
    const [prepAnswer, sendAnswer] = await Promise.all([inFlightPrepare, inFlightSend])
    expect(prepAnswer.preparedId).toBeNull()
    expect(sendAnswer.sessionId).toBeTruthy()
    // Reused the single in-flight thread/start instead of spawning a second cold start.
    expect(threadStarts).toBe(3)
    await vi.waitFor(() => expect(turnStarts).toBe(3))

    // 4. Isolation: prepared session for Bot A is NEVER adopted by Bot B or regular sessions.create.
    const botC = await window.request('bots.create', {
      name: 'Gamma Bot',
      handle: 'gamma-bot',
      agentId: 'codex',
      grants: [],
    })
    const botD = await window.request('bots.create', {
      name: 'Delta Bot',
      handle: 'delta-bot',
      agentId: 'codex',
      grants: [],
    })
    const prepC = await window.request('bots.prepareChat', { botId: botC.id })
    expect(prepC.preparedId).toBeTruthy()
    expect(threadStarts).toBe(4)

    // Passing Bot C's preparedId into a regular sessions.create must NOT adopt Bot C's session.
    const regular = await window.request('sessions.create', {
      agentId: 'codex',
      projectPath: host.project,
      preparedId: prepC.preparedId!,
    })
    expect(regular.id).not.toBe(prepC.preparedId)
    expect(threadStarts).toBe(5)

    // Passing Bot C's preparedId into Bot D's sendMain must NOT adopt Bot C's session.
    const sentD = await window.request('bots.sendMain', {
      botId: botD.id,
      text: 'Isolated send for Bot D',
      preparedId: prepC.preparedId!,
    })
    expect(sentD.sessionId).not.toBe(prepC.preparedId)
    expect(threadStarts).toBe(6)

    // 5. Deleting Bot C cleanly drops and unsubscribes its unused prepared session.
    const unsubBeforeDelete = unsubscribed.length
    await window.request('bots.delete', { botId: botC.id, keepSessions: false })
    await vi.waitFor(() => {
      expect(unsubscribed.length).toBeGreaterThan(unsubBeforeDelete)
    })

    // 6. Disconnecting a window port drops its un-adopted Bot prepared session cleanly.
    const botE = await window.request('bots.create', {
      name: 'Epsilon Bot',
      handle: 'epsilon-bot',
      agentId: 'codex',
      grants: [],
    })
    const window2 = host.connect()
    const prepE = await window2.request('bots.prepareChat', { botId: botE.id })
    expect(prepE.preparedId).toBeTruthy()
    const unsubBeforeClose = unsubscribed.length
    window2.disconnect()
    await vi.waitFor(() => {
      expect(unsubscribed.length).toBeGreaterThan(unsubBeforeClose)
    })
  })
})

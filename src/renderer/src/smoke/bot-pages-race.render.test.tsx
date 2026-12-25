import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotChat, BotRequest, BotView } from '@shared/bots'
import { ensureBotChat, ensureBotRequest, loadOlderBotChats } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeChat(id: string, updatedAt = 100): BotChat {
  return {
    id,
    kind: 'user',
    sessionId: `sess-${id}`,
    title: `Chat ${id}`,
    archived: false,
    createdAt: updatedAt,
    updatedAt,
  }
}

function makeRequest(id: string, botId: string, updatedAt = 100): BotRequest {
  return {
    id,
    botId,
    chatId: 'default',
    sessionId: `work-${id}`,
    state: 'done',
    title: `Request ${id}`,
    createdAt: updatedAt,
    updatedAt,
  } as unknown as BotRequest
}

function makeBot(id: string, chats: BotChat[], removed: string[] = []): BotView {
  return {
    id,
    name: 'Test Bot',
    handle: 'test-bot',
    mainSessionId: 'main-1',
    defaultChatId: 'default',
    createdAt: 1,
    chats,
    chatPage: {
      open: { total: 100, before: { at: 50, id: 'c050' } },
      archived: { total: 0, before: null },
      removed,
    },
  } as unknown as BotView
}

describe('bot-pages list generation guards (#11950)', () => {
  const originalAgents = window.kettu.agents
  const requestSpy = vi.fn<(method: string, params: unknown) => Promise<unknown>>()

  beforeEach(() => {
    requestSpy.mockReset()
    Object.assign(window.kettu, {
      agents: {
        request: (method: string, params: unknown) => requestSpy(method, params),
      },
    })
    useBotsStore.setState({
      byId: { 'bot-1': makeBot('bot-1', [makeChat('default', 200)]) },
      homes: { 'bot-1': null },
      listSeq: { '': 1 },
      requestsById: {},
      olderRequests: { 'bot-1': { at: 50, id: 'req-050' } },
    })
  })

  afterEach(() => {
    Object.assign(window.kettu, { agents: originalAgents })
  })

  it('re-fetches ensureBotChat across list sync and discards stale in-flight results', async () => {
    const first = deferred<{ chats: BotChat[]; before: null }>()
    const second = deferred<{ chats: BotChat[]; before: null }>()
    requestSpy
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)

    // Generation 1: start fetching chat c1.
    const p1 = ensureBotChat('bot-1', { chatId: 'c1' })
    // Concurrent call in same generation reuses the in-flight request.
    const p1Dup = ensureBotChat('bot-1', { chatId: 'c1' })
    expect(requestSpy).toHaveBeenCalledTimes(1)

    // List sync arrives (seq 1 -> 2): c1 was deleted on the host.
    useBotsStore.setState((s) => ({
      listSeq: { ...s.listSeq, '': 2 },
      byId: { 'bot-1': makeBot('bot-1', [makeChat('default', 200)], ['c1']) },
    }))

    // Generation 2 must issue a fresh request instead of reusing generation 1's in-flight promise.
    const p2 = ensureBotChat('bot-1', { chatId: 'c1' })
    expect(requestSpy).toHaveBeenCalledTimes(2)

    // Stale generation 1 resolves with deleted c1: must NOT resurrect c1 into generation 2.
    first.resolve({ chats: [makeChat('c1', 10)], before: null })
    await Promise.all([p1, p1Dup])
    expect(useBotsStore.getState().byId['bot-1']?.chats?.some((c) => c.id === 'c1')).toBe(false)

    // Generation 2 resolves with empty chats: c1 stays absent and generation 2 is now marked asked.
    second.resolve({ chats: [], before: null })
    await p2
    expect(useBotsStore.getState().byId['bot-1']?.chats?.some((c) => c.id === 'c1')).toBe(false)

    // Asking again in generation 2 short-circuits without another RPC.
    await ensureBotChat('bot-1', { chatId: 'c1' })
    expect(requestSpy).toHaveBeenCalledTimes(2)
  })

  it('does not mark a newer generation as asked when only an older ensureBotChat finishes late', async () => {
    const first = deferred<{ chats: BotChat[]; before: null }>()
    const second = deferred<{ chats: BotChat[]; before: null }>()
    requestSpy
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)

    const p1 = ensureBotChat('bot-1', { chatId: 'c2' })
    expect(requestSpy).toHaveBeenCalledTimes(1)

    // List sync bumps seq before p1 settles.
    useBotsStore.setState((s) => ({ listSeq: { ...s.listSeq, '': 2 } }))

    // p1 finishes late: must not write into view AND must not mark seq=2 as asked.
    first.resolve({ chats: [makeChat('c2', 10)], before: null })
    await p1
    expect(useBotsStore.getState().byId['bot-1']?.chats?.some((c) => c.id === 'c2')).toBe(false)

    // Asking in seq=2 must still fire a fresh request.
    const p2 = ensureBotChat('bot-1', { chatId: 'c2' })
    expect(requestSpy).toHaveBeenCalledTimes(2)
    second.resolve({ chats: [makeChat('c2', 20)], before: null })
    await p2
    expect(
      useBotsStore.getState().byId['bot-1']?.chats?.find((c) => c.id === 'c2')?.updatedAt,
    ).toBe(20)
  })

  it('applies the same generation guard to ensureBotRequest and retries after errors', async () => {
    const first = deferred<{ requests: BotRequest[]; before: null }>()
    const second = deferred<{ requests: BotRequest[]; before: null }>()
    const third = deferred<{ requests: BotRequest[]; before: null }>()
    requestSpy
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockImplementationOnce(() => third.promise)

    const p1 = ensureBotRequest('bot-1', { requestId: 'r1' })
    expect(requestSpy).toHaveBeenCalledTimes(1)

    // Sync advances list generation while r1 is in flight.
    useBotsStore.setState((s) => ({ listSeq: { ...s.listSeq, '': 2 } }))

    const p2 = ensureBotRequest('bot-1', { requestId: 'r1' })
    expect(requestSpy).toHaveBeenCalledTimes(2)

    // Stale generation 1 resolves: dropped, must not write into requestsById.
    first.resolve({ requests: [makeRequest('r1', 'bot-1', 10)], before: null })
    await p1
    expect(useBotsStore.getState().requestsById['r1']).toBeUndefined()

    // Generation 2 fails: must be retryable in generation 2.
    second.reject(new Error('network blip'))
    await expect(p2).rejects.toThrow('network blip')

    const p3 = ensureBotRequest('bot-1', { requestId: 'r1' })
    expect(requestSpy).toHaveBeenCalledTimes(3)
    third.resolve({ requests: [makeRequest('r1', 'bot-1', 30)], before: null })
    await p3
    expect(useBotsStore.getState().requestsById['r1']?.updatedAt).toBe(30)
  })

  it('clears asked state when a bot is removed so re-adding at the same listSeq fetches again', async () => {
    requestSpy.mockResolvedValue({ chats: [makeChat('c3', 10)], before: null })

    await ensureBotChat('bot-1', { chatId: 'c3' })
    expect(requestSpy).toHaveBeenCalledTimes(1)

    // Remove the bot, then recreate it with the same listSeq.
    useBotsStore.setState({ byId: {}, homes: {} })
    useBotsStore.setState({
      byId: { 'bot-1': makeBot('bot-1', [makeChat('default', 200)]) },
      homes: { 'bot-1': null },
    })

    await ensureBotChat('bot-1', { chatId: 'c3' })
    expect(requestSpy).toHaveBeenCalledTimes(2)
  })

  it('keeps cursor-based loadOlderBotChats across a list sync while filtering removed chats', async () => {
    const page = deferred<{ chats: BotChat[]; before: { at: 20; id: 'c020' } }>()
    requestSpy.mockImplementationOnce(() => page.promise)

    const loading = loadOlderBotChats('bot-1', 'open')
    expect(requestSpy).toHaveBeenCalledTimes(1)

    // Routine list sync bumps seq and records c040 as removed, while cursor before stays at c050.
    useBotsStore.setState((s) => ({
      listSeq: { ...s.listSeq, '': 2 },
      byId: { 'bot-1': makeBot('bot-1', [makeChat('default', 200)], ['c040']) },
    }))

    page.resolve({
      chats: [makeChat('c041', 41), makeChat('c040', 40)],
      before: { at: 20, id: 'c020' },
    })
    await loading

    const bot = useBotsStore.getState().byId['bot-1']!
    expect(bot.chats?.some((c) => c.id === 'c041')).toBe(true)
    expect(bot.chats?.some((c) => c.id === 'c040')).toBe(false)
    expect(bot.chatPage?.open.before).toEqual({ at: 20, id: 'c020' })
  })
})

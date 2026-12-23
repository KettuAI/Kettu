import { describe, expect, it } from 'vitest'
import { BOT_LIST_REQUESTS } from '@shared/bot-paging'
import type { BotRequest } from '@shared/bots'
import { requestStart } from './bot-records'
import { RequestLedger, type RequestSource } from './request-ledger'

const DAY = 24 * 60 * 60_000

const request = (n: number, over: Partial<BotRequest> = {}): BotRequest =>
  ({
    id: `req-${String(n).padStart(5, '0')}`,
    botId: 'bot-1',
    status: 'delivered',
    targetHostId: null,
    source: { kind: 'main' },
    sessionId: `w-${n}`,
    createdAt: n,
    updatedAt: n,
    archivedAt: null,
    ...over,
  }) as BotRequest

/** A ledger over a database that holds `stored`. */
function ledgerOf(stored: readonly BotRequest[]) {
  const saved = new Map(stored.map((item) => [item.id, item]))
  const asked: string[] = []
  const pick = (ids: readonly string[]) => {
    asked.push(...ids)
    return Promise.resolve(ids.flatMap((id) => saved.get(id) ?? []))
  }
  const source: RequestSource = {
    readRequests: pick,
    requestsToShow: pick,
    readRequestsOfSession: async (id) => stored.filter((item) => item.sessionId === id),
    readRelated: async (ids) =>
      stored.filter((item) => ids.includes(item.id) || ids.includes(item.parentRequestId ?? '')),
    readRequestsOfThread: async (_botId, threadId) =>
      stored.filter((item) => item.source.threadId === threadId && item.archivedAt === null),
    readUnarchived: async () => stored.filter((item) => item.archivedAt === null),
    requestPage: async () => null,
    forgetRequest: () => {},
  }
  return { ledger: new RequestLedger(() => source), asked }
}

describe('the requests in memory', () => {
  it('are listed in the order they were made, also within one millisecond', () => {
    const { ledger } = ledgerOf([])
    // Ids that sort against the order they are made in.
    for (const n of [3, 2, 1]) {
      const at = ledger.madeAt(5 * DAY)
      ledger.set(`req-${n}`, request(n, { id: `req-${n}`, createdAt: at, updatedAt: at }))
    }
    const newest = ledger.listed(5 * DAY).requests.map((item) => item.id)
    expect(newest).toEqual(['req-1', 'req-2', 'req-3'])
    expect(ledger.madeAt(5 * DAY + 100)).toBe(5 * DAY + 100)
    expect(ledger.madeAt(DAY)).toBe(DAY)
  })

  it('come back with the ones they belong to, and are asked for once when there are none', async () => {
    const first = request(1)
    const retry = request(2, { parentRequestId: first.id })
    const { ledger, asked } = ledgerOf([first, retry])
    await ledger.recall([retry.id, 'nowhere'])
    expect([...ledger.keys()].sort()).toEqual([first.id, retry.id])
    await ledger.recall(['nowhere'])
    expect(asked.filter((id) => id === 'nowhere')).toHaveLength(1)
  })

  it('never bring back one deleted before that is saved', async () => {
    const gone = request(1)
    const { ledger } = ledgerOf([gone])
    await ledger.recall([gone.id])
    ledger.delete(gone.id)
    await ledger.recallSession(gone.sessionId!)
    expect(ledger.size).toBe(0)
    expect(ledger.removed).toEqual([gone.id])
  })

  it('are read again after one was deleted, added back and let go of', async () => {
    const back = request(1)
    const crossed = request(2)
    const { ledger } = ledgerOf([back, crossed])
    ledger.restore([back, crossed], {}, [])
    for (const item of [back, crossed]) ledger.delete(item.id)
    ledger.removalsSaved([back.id])
    ledger.set(back.id, back)
    // Added back while its removal was being saved.
    const { removed } = ledger
    ledger.set(crossed.id, crossed)
    ledger.removalsSaved(removed)
    expect(ledger.removed).toEqual([])
    for (let n = 10; n <= 1_000; n++) ledger.set(request(n).id, request(n))
    ledger.evict(10 * DAY, new Set(), () => true)
    for (const { id } of [back, crossed]) {
      expect(ledger.has(id)).toBe(false)
      expect(await ledger.read([id])).toHaveLength(1)
    }
    await ledger.recall([back.id, crossed.id])
    expect(ledger.get(back.id)).toEqual(back)
  })

  it('let go of old settled ones, never of open, unsaved or used ones', () => {
    const { ledger } = ledgerOf([])
    ledger.restore([], {}, [])
    for (let n = 1; n <= 1_000; n++) ledger.set(request(n).id, request(n))
    const open = request(3, { status: 'running' })
    const waits = request(4, { status: 'queued', waitsFor: request(5).id })
    for (const item of [open, waits]) ledger.set(item.id, item)
    const used = request(6).id
    const unsaved = request(7).id
    ledger.evict(10 * DAY, new Set([used]), (item) => item.id !== unsaved)
    expect(ledger.size).toBeLessThan(200)
    for (const id of [open.id, waits.id, request(5).id, used, unsaved, request(1_000).id]) {
      expect(ledger.has(id)).toBe(true)
    }
    expect(ledger.isAway(request(8).id)).toBe(true)
  })

  it('are still known by where they came from once they are out of memory', async () => {
    const hook = request(1, { source: { kind: 'webhook', webhookId: 'hook-1' } })
    const sub = request(2, { source: { kind: 'main', sessionId: 'w-1' }, parentRequestId: hook.id })
    const own = request(3, { source: { kind: 'main', sessionId: 'chat' } })
    const handedOn = request(4, { source: { kind: 'handoff' }, handoffOrigin: 'outside' })
    expect(requestStart(handedOn).outside).toBe(true)
    const { ledger } = ledgerOf([hook, sub, own])
    ledger.restore([], {}, [requestStart(own)])
    for (const item of [hook, sub]) ledger.set(item.id, item)
    for (let n = 10; n <= 1_000; n++) ledger.set(request(n).id, request(n))
    ledger.evict(10 * DAY, new Set(), () => true)
    expect(ledger.has(sub.id)).toBe(false)
    expect(ledger.awayOfSession('w-2')).toBe(sub.id)
    expect(ledger.lineOf(sub.id).map((start) => start.outside)).toEqual([false, true])
    expect(ledger.lineOf(own.id)).toMatchObject([{ outside: false, sourceSessionId: 'chat' }])
    await ledger.recall([sub.id])
    expect(ledger.awayOfSession('w-2')).toBeNull()
    ledger.delete(sub.id)
    ledger.removalsSaved([sub.id])
    expect(ledger.lineOf(sub.id)).toEqual([])
  })

  it('of a thread come back while they are on the task list', async () => {
    const inThread = (n: number, over: Partial<BotRequest> = {}) =>
      request(n, { source: { kind: 'channel', threadId: 'thread-1' }, ...over })
    const { ledger } = ledgerOf([inThread(1), inThread(2, { archivedAt: 5 }), request(3)])
    await ledger.recallThread('bot-1', 'thread-1')
    expect([...ledger.keys()]).toEqual([request(1).id])
  })

  it('are listed newest first with every open one, and where the older ones go on', () => {
    const { ledger } = ledgerOf([])
    ledger.restore([], {}, [])
    const now = 100 * DAY
    for (let n = 1; n <= 300; n++) ledger.set(request(n).id, request(n))
    ledger.set(request(2).id, request(2, { status: 'running' }))
    const { requests, older } = ledger.listed(now)
    expect(requests).toHaveLength(BOT_LIST_REQUESTS + 1)
    expect(requests.at(-1)!.id).toBe(request(2).id)
    expect(older['bot-1']).toEqual({ at: 241, id: request(241).id })
  })

  it('are listed whole for a busy day', () => {
    const { ledger } = ledgerOf([])
    ledger.restore([], {}, [])
    const now = 100 * DAY
    for (let n = 1; n <= 300; n++) {
      ledger.set(request(n).id, request(n, { createdAt: now - n, updatedAt: now - n }))
    }
    expect(ledger.listed(now).requests).toHaveLength(300)
  })
})

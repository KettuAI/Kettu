import { describe, expect, it, vi } from 'vitest'
import type { BotWebhookDelivery } from '@shared/bots'
import { BOT_VIEW_WEBHOOK_CALLS } from '@shared/bot-paging'
import { WebhookCallLog, type WebhookCallStore } from './webhook-calls'

const call = (n: number, over: Partial<BotWebhookDelivery> = {}): BotWebhookDelivery => ({
  id: `call-${n}`,
  webhookId: 'hook-1',
  at: n,
  status: 'accepted',
  ...over,
})

function logOf(down = false) {
  const saved = new Map<string, BotWebhookDelivery>()
  const state = { down }
  const store: WebhookCallStore = {
    saveWebhookCalls: async (calls) => {
      if (state.down) return false
      for (const { call: item } of calls) saved.set(item.id, item)
      return true
    },
    webhookCall: async (_hook, id) => saved.get(id) ?? null,
    webhookCallPage: async () => null,
    removeWebhookCalls: async () => saved.clear(),
  }
  const unsavedChanged = vi.fn()
  return { log: new WebhookCallLog(store, unsavedChanged), store, saved, state, unsavedChanged }
}

describe('the calls of a webhook', () => {
  it('are all saved while a view carries the latest', async () => {
    const { log, saved } = logOf()
    for (let n = 1; n <= 80; n++) log.record('bot-1', call(n))
    await log.settled()
    expect(saved.size).toBe(80)
    const latest = log.latest('bot-1')
    expect(latest).toHaveLength(BOT_VIEW_WEBHOOK_CALLS)
    expect(latest[0]!.id).toBe('call-80')
  })

  it('change where they are saved once they left memory', async () => {
    const { log, saved } = logOf()
    for (let n = 1; n <= 80; n++) log.record('bot-1', call(n))
    await log.settled()
    expect(log.find('bot-1', 'hook-1', 'call-1')).toBeUndefined()
    await log.changeStored('bot-1', 'hook-1', 'call-1', (item) => ({ ...item, callback: 'sent' }))
    await log.settled()
    expect(saved.get('call-1')?.callback).toBe('sent')
  })

  it('wait in the file while the database takes none, and leave it after', async () => {
    const { log, saved, state, unsavedChanged } = logOf(true)
    log.record('bot-1', call(1))
    await log.settled()
    expect(unsavedChanged).toHaveBeenCalled()
    expect(log.waiting()).toEqual({ 'bot-1': [call(1)] })
    state.down = false
    log.record('bot-1', call(2))
    await log.settled()
    expect(saved.size).toBe(2)
    expect(log.waiting()).toEqual({})
  })

  const noteDone = (log: WebhookCallLog) =>
    void log.changeStored('bot-1', 'hook-1', 'call-1', (item) => ({ ...item, result: 'done' }))

  /** A log whose first call left memory, with its reads and saves held until they are let go. */
  async function rolledOut() {
    const { log, saved, state, store } = logOf()
    for (let n = 1; n <= 80; n++) log.record('bot-1', call(n))
    await log.settled()
    const waiting: (() => void)[] = []
    const { webhookCall, saveWebhookCalls } = store
    const turn = () => new Promise<void>((resolve) => waiting.push(resolve))
    store.webhookCall = async (hook, id) => {
      const row = await webhookCall(hook, id)
      await turn()
      return row
    }
    const letGo = async () => {
      await new Promise((resolve) => setImmediate(resolve))
      while (waiting.length > 0) {
        for (const next of waiting.splice(0)) next()
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
    const holdSaves = () => {
      store.saveWebhookCalls = async (calls) => {
        await turn()
        return saveWebhookCalls(calls)
      }
    }
    return { log, saved, state, letGo, holdSaves }
  }

  it('keep a result and a callback noted at once on a call that left memory', async () => {
    const { log, saved, letGo } = await rolledOut()
    noteDone(log)
    expect(
      log.markCallback('bot-1', 'hook-1', { requestId: null, deliveryId: 'call-1' }, true),
    ).toBe(false)
    const settled = log.settled()
    await letGo()
    await settled
    expect(saved.get('call-1')).toEqual(call(1, { result: 'done', callback: 'sent' }))
  })

  it('change what waits to be saved rather than what was saved before', async () => {
    const { log, saved, letGo, holdSaves } = await rolledOut()
    holdSaves()
    noteDone(log)
    await letGo()
    expect(saved.get('call-1')?.result).toBe('done')

    const { log: down, saved: rows, state, letGo: next } = await rolledOut()
    state.down = true
    noteDone(down)
    await next()
    down.markCallback('bot-1', 'hook-1', { requestId: null, deliveryId: 'call-1' }, true)
    const both = call(1, { result: 'done', callback: 'sent' })
    expect(rows.get('call-1')).toEqual(call(1))
    expect(down.waiting()).toEqual({ 'bot-1': [both] })
    state.down = false
    down.record('bot-1', call(81))
    await down.settled()
    expect(rows.get('call-1')).toEqual(both)
  })

  it('are not saved again once their webhook or Bot is gone', async () => {
    for (const remove of ['hook', 'bot'] as const) {
      const { log, saved, letGo } = await rolledOut()
      noteDone(log)
      await new Promise((resolve) => setImmediate(resolve))
      if (remove === 'hook') log.removeEntry('bot-1', 'hook-1')
      else log.removeBot('bot-1')
      await letGo()
      await log.settled()
      expect(saved.get('call-1')?.result).toBeUndefined()
      expect(log.waiting()).toEqual({})
    }
  })
})

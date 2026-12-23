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
  return { log: new WebhookCallLog(store, unsavedChanged), saved, state, unsavedChanged }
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
})

import { describe, expect, it, vi } from 'vitest'
import type { UserContent } from '@shared/thread'
import type { Live } from './live'
import { PluginMessages, type OfferedMessage, type PluginMessagesHost } from './plugin-messages'

const content: UserContent[] = [{ type: 'text', text: 'Ship it' }]

function setup(origin = 'user') {
  const rewrite = vi.fn()
  const messages = new PluginMessages({
    deps: { plugins: { wants: () => true, rewrite } },
  } as unknown as PluginMessagesHost)
  const live = {
    id: 's1',
    record: { origin },
    thread: { session: { commands: [{ name: 'compact', description: '' }] } },
  } as unknown as Live
  return { live, messages, rewrite }
}

describe('PluginMessages', () => {
  it('shows plugins only what the user wrote in a session of theirs', async () => {
    const { live, messages, rewrite } = setup()
    expect(messages.offers(live, { content })).toBe(true)
    const others: Partial<OfferedMessage>[] = [
      { from: { sessionId: 's2', title: 'Other' } as OfferedMessage['from'] },
      { channel: { platform: 'telegram' } as unknown as OfferedMessage['channel'] },
      { kettu: 'continue' as unknown as OfferedMessage['kettu'] },
      { rewritten: { original: 'Ship', by: [] } },
      { content: [{ type: 'text', text: 'Ship it', asWritten: true }] },
      { content: [{ type: 'text', text: '/compact' }] },
    ]
    for (const other of others) {
      expect(messages.offers(live, { content, ...other }), JSON.stringify(other)).toBe(false)
      expect(await messages.offer(live, { content, ...other })).toBeNull()
    }
    expect(rewrite).not.toHaveBeenCalled()
    expect(setup('bot_main').messages.offers(setup('bot_main').live, { content })).toBe(false)
  })
})

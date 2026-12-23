import { describe, expect, it } from 'vitest'
import { parseChannelWaiting } from './channel-waiting'

const message = {
  botId: 'bot-1',
  channelKey: 'plugin:chat:main',
  connectionId: null,
  channelTitle: 'Chat',
  channelShortLabel: 'CH',
  capabilities: {},
  dedupId: 'd1',
  chatId: 'room-1',
  threadId: 'topic-1',
  messageId: 'm1',
  deliveryId: 'd1',
  senderId: 'someone',
  senderLabel: 'Someone',
  role: 'member',
  access: 'act',
  isDirect: false,
  text: `${'a'.repeat(17_000)} /space/inbox/crash.log`,
}
const stored = { requestId: 'req-1', at: 5, level: 'full', message }

describe('a stored message that waits for its work', () => {
  it('is read whole', () => {
    expect(parseChannelWaiting(JSON.parse(JSON.stringify(stored)))).toMatchObject(stored)
  })

  it('only asks when what its sender may do cannot be read', () => {
    const kept = parseChannelWaiting({ ...stored, message: { ...message, access: 'everything' } })
    expect(kept?.message.access).toBe('ask')
  })

  it.each([
    ['its role', { ...stored, message: { ...message, role: undefined } }],
    ['its Bot', { ...stored, message: { ...message, botId: '' } }],
    ['its sender', { ...stored, message: { ...message, senderId: null } }],
    ['its work', { ...stored, requestId: undefined }],
    ['its level', { ...stored, level: 'root' }],
    ['a usable key', { ...stored, message: { ...message, key: 'k'.repeat(5_000) } }],
  ])('is dropped without %s', (_what, raw) => {
    expect(parseChannelWaiting(raw)).toBeNull()
  })
})

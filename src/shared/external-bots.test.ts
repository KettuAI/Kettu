import { describe, expect, it } from 'vitest'
import type { BotChat } from './bots'
import {
  conversationOfChat,
  externalBotName,
  isExternalSubtask,
  parseExternalAccount,
  parseExternalChatRef,
  parseFromExternalJob,
} from './external-bots'

const chat = (id: string, external?: BotChat['external']): BotChat =>
  ({ id, kind: 'user', archived: false, ...(external ? { external } : {}) }) as BotChat

describe('parseExternalAccount', () => {
  it('refuses a service it does not know', () => {
    expect(parseExternalAccount({ provider: 'other' })).toBeNull()
    expect(parseExternalAccount(null)).toBeNull()
  })

  it('keeps only what it knows, and no Bot twice', () => {
    const saved = {
      provider: 'muse',
      color: 'pink',
      receiveOff: 'yes',
      token: 'secret',
      handoffAllowed: [{ botId: 'a', at: 1 }, { botId: 'a', at: 2 }, { botId: '' }, null, 'b'],
    }
    expect(parseExternalAccount(saved)).toEqual({
      provider: 'muse',
      handoffAllowed: [{ botId: 'a', at: 2 }],
    })
  })
})

describe('parseExternalChatRef', () => {
  it('reads a conversation, a new one and the job last done there', () => {
    const job = { id: 'ho-1', title: 'Hotel', sessionId: 's', at: 5, outside: true, extra: 1 }
    expect(parseExternalChatRef({ id: 'main' })).toEqual({ id: 'main' })
    expect(parseExternalChatRef({ id: null, job })).toEqual({ id: null })
    expect(parseExternalChatRef({ id: 'x', job })).toEqual({
      id: 'x',
      job: { id: 'ho-1', title: 'Hotel', sessionId: 's', at: 5, outside: true },
    })
    expect(parseExternalChatRef({ id: 'x', job: { id: 'ho-1' } })).toEqual({ id: 'x' })
  })

  it('refuses an id no service gives', () => {
    for (const id of ['', 7, undefined, 'x'.repeat(257)]) {
      expect(parseExternalChatRef({ id })).toBeNull()
    }
  })
})

describe('parseFromExternalJob', () => {
  it('needs an id and a name, and drops a sender that is not whole', () => {
    expect(parseFromExternalJob({ name: 'Researcher' })).toBeUndefined()
    expect(parseFromExternalJob({ id: 'ho-1' })).toBeUndefined()
    expect(parseFromExternalJob({ id: 'ho-1', name: 'A', botId: '', own: 'yes' })).toEqual({
      id: 'ho-1',
      botId: null,
      name: 'A',
    })
  })
})

describe('isExternalSubtask', () => {
  it('takes whole steps only', () => {
    const subtask = { title: 'Offers', at: null, steps: [{ at: 1, text: 'Five are in' }] }
    expect(isExternalSubtask(subtask)).toBe(true)
    expect(isExternalSubtask({ ...subtask, steps: [{ at: 1 }] })).toBe(false)
    expect(isExternalSubtask({ ...subtask, steps: undefined })).toBe(false)
    expect(isExternalSubtask({ ...subtask, at: '1' })).toBe(false)
  })
})

describe('conversationOfChat', () => {
  const muse = { external: { provider: 'muse' as const } }
  const cue = { external: { provider: 'cue' as const } }

  it('goes by what the chat names', () => {
    const one = chat('c', { id: 'k-1' })
    expect(conversationOfChat({ ...muse, chats: [one] }, one)).toBe('k-1')
    const fresh = chat('n', { id: null })
    expect(conversationOfChat({ ...muse, chats: [fresh] }, fresh)).toBeNull()
  })

  it('takes a chat that names none for the main one, unless that is open already', () => {
    const plain = chat('p')
    const main = chat('m', { id: 'main' })
    expect(conversationOfChat({ ...muse, chats: [plain] }, plain)).toBe('main')
    expect(conversationOfChat({ ...muse, chats: [plain, main] }, plain)).toBeNull()
    expect(conversationOfChat({ ...cue, chats: [plain, main] }, plain)).toBe('main')
  })
})

describe('externalBotName', () => {
  it('numbers from the second account on', () => {
    expect(externalBotName('muse', [])).toBe('Muse')
    expect(externalBotName('muse', ['muse', 'Muse 2'])).toBe('Muse 3')
  })
})

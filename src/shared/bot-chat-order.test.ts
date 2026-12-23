import { describe, expect, it } from 'vitest'
import {
  moveBotChat,
  orderBotChats,
  parseBotChatLists,
  pruneBotChatLists,
  type BotChatOrder,
} from './bot-chat-order'

interface Item {
  id: string
  createdAt: number
  at: number
}

const item = (id: string, createdAt: number, at = createdAt): Item => ({ id, createdAt, at })
const main = item('main', 1)
const a = item('a', 2, 50)
const b = item('b', 3, 90)
const c = item('c', 4, 70)
const all = [main, a, b, c]
const show = (chats: readonly Item[], order?: BotChatOrder, lead: string | null = 'main') =>
  orderBotChats(chats, lead, order, (chat) => chat.at).map((chat) => chat.id)

describe('the order of a Bot’s chats', () => {
  it('goes by activity after the main chat until one is moved', () => {
    expect(show(all)).toEqual(['main', 'b', 'c', 'a'])
  })

  it('stays as it was moved, whatever happens in the chats', () => {
    const order = moveBotChat([main, b, c, a], 'a', 'b', undefined)
    expect(show(all, order)).toEqual(['main', 'a', 'b', 'c'])
    expect(show([main, a, item('b', 3, 999), item('c', 4, 5000)], order)).toEqual([
      'main',
      'a',
      'b',
      'c',
    ])
  })

  it('moves a chat down past the one it is dropped on', () => {
    const order = moveBotChat([main, b, c, a], 'b', 'a', undefined)
    expect(show(all, order)).toEqual(['main', 'c', 'a', 'b'])
  })

  it('puts chats started since right after the main chat, the newest first', () => {
    const order = moveBotChat([main, b, c, a], 'a', 'b', undefined)
    const later = [...all, item('new', 10), item('newer', 11)]
    expect(show(later, order)).toEqual(['main', 'newer', 'new', 'a', 'b', 'c'])
    // One further message moves neither.
    const busy = [...all, item('new', 10, 99999), item('newer', 11)]
    expect(show(busy, order)).toEqual(['main', 'newer', 'new', 'a', 'b', 'c'])
  })

  it('puts older chats loaded only later last, by activity', () => {
    const order = moveBotChat([main, b, c, a], 'a', 'b', undefined)
    const more = [...all, item('old', 1, 5), item('older', 1, 9)]
    expect(show(more, order)).toEqual(['main', 'a', 'b', 'c', 'older', 'old'])
  })

  it('leaves no gap for a chat that is gone, which comes back to its place', () => {
    const order = moveBotChat([main, b, c, a], 'a', 'b', undefined)
    expect(show([main, a, c], order)).toEqual(['main', 'a', 'c'])
    const moved = moveBotChat([main, a, c], 'c', 'a', order)
    expect(show([main, a, c], moved)).toEqual(['main', 'c', 'a'])
    expect(show(all, moved)).toHaveLength(4)
  })

  it('keeps the main chat first when another becomes it, and in no case moves it', () => {
    const order = moveBotChat([main, b, c, a], 'a', 'b', undefined)
    expect(show(all, order, 'c')).toEqual(['c', 'main', 'a', 'b'])
    expect(moveBotChat([main, b], 'b', 'gone', order)).toBe(order)
  })
})

describe('what is kept of the lists', () => {
  it('drops what it cannot read', () => {
    expect(parseBotChatLists(null)).toEqual({ all: {}, order: {} })
    expect(
      parseBotChatLists({
        all: { x: true, y: 'yes' },
        order: { x: { ids: ['a', 3], newest: 4 }, y: { ids: 'a' }, z: null },
      }),
    ).toEqual({ all: { x: true }, order: { x: { ids: ['a'], newest: 4 } } })
  })

  it('forgets the Bots a host has no more, and no other host’s', () => {
    const order = { ids: ['a'], newest: 1 }
    const lists = { all: { x: true, 'far/x': true }, order: { y: order, 'far/y': order } }
    const near = (id: string) => !id.startsWith('far/')
    expect(pruneBotChatLists(lists, (id) => near(id) && id !== 'y')).toEqual({
      all: { 'far/x': true },
      order: { y: order, 'far/y': order },
    })
    expect(pruneBotChatLists(lists, () => false)).toBe(lists)
  })
})

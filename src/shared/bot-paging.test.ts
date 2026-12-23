import { describe, expect, it } from 'vitest'
import {
  addBotChats,
  botChatCount,
  botChatCursor,
  botChatWindow,
  botHasMoreChats,
  botPageOf,
  BOT_VIEW_OPEN_CHATS,
  mergeBotChatPages,
  type BotPageCursor,
} from './bot-paging'
import type { BotChat, BotView } from './bots'

const chat = (n: number, over: Partial<BotChat> = {}): BotChat => ({
  id: `c${String(n).padStart(4, '0')}`,
  kind: 'user',
  sessionId: `s${n}`,
  title: '',
  archived: false,
  createdAt: n,
  updatedAt: n,
  ...over,
})

const chatsUpTo = (count: number) => Array.from({ length: count }, (_, n) => chat(n + 1))

function viewOf(all: readonly BotChat[], removed: string[] = []): BotView {
  const { chats, page } = botChatWindow(all, () => false, removed)
  return { id: 'bot-1', mainSessionId: null, createdAt: 0, chats, chatPage: page } as BotView
}

const nextPage = (all: readonly BotChat[], view: BotView, limit = 50) => {
  const from = view.chatPage!.open.before!
  const open = all.filter((item) => !item.archived)
  const { items, before } = botPageOf(open, botChatCursor, from, limit)
  return { result: { chats: items, before }, end: { list: 'open' as const, from } }
}

const ids = (view: BotView) => new Set(view.chats!.map((item) => item.id))

describe('pages of a list', () => {
  it('hold every entry once, also those of one time', () => {
    const items = Array.from({ length: 23 }, (_, n) => ({ at: n % 3, id: `i${n}` }))
    const seen: string[] = []
    let before: BotPageCursor | null = null
    do {
      const page: { items: BotPageCursor[]; before: BotPageCursor | null } = botPageOf(
        items,
        (item) => item,
        before,
        5,
      )
      seen.push(...page.items.map((item) => item.id))
      before = page.before
    } while (before)
    expect(seen).toHaveLength(23)
    expect(new Set(seen).size).toBe(23)
  })
})

describe('the chats of a view', () => {
  it('are the newest, with those it is told to keep, and the whole count', () => {
    const all = chatsUpTo(300)
    const { chats, page } = botChatWindow(all, (item) => item.id === chat(3).id)
    expect(chats).toHaveLength(BOT_VIEW_OPEN_CHATS + 1)
    expect(chats[0]!.id).toBe(chat(3).id)
    expect(page.open.total).toBe(300)
  })

  it('keep the older ones a client loaded as newer views come', () => {
    const all = chatsUpTo(200)
    let view = viewOf(all)
    const { result, end } = nextPage(all, view)
    view = addBotChats(view, result, end)
    expect(view.chats).toHaveLength(100)

    // One of the loaded chats gets a message, so it comes with the view now.
    const moved = all.map((item) => (item.id === chat(120).id ? { ...item, updatedAt: 900 } : item))
    view = mergeBotChatPages(view, viewOf(moved))
    expect(view.chats).toHaveLength(100)
    expect(view.chats!.find((item) => item.id === chat(120).id)!.updatedAt).toBe(900)

    const more = nextPage(moved, view)
    view = addBotChats(view, more.result, more.end)
    expect(view.chats).toHaveLength(150)
    expect(ids(view).size).toBe(150)
    expect(botChatCount(view, 'open')).toBe(200)
  })

  it('drop a loaded chat the host names as removed', () => {
    const all = chatsUpTo(200)
    let view = viewOf(all)
    const { result, end } = nextPage(all, view)
    view = addBotChats(view, result, end)
    const gone = chat(110).id
    const left = all.filter((item) => item.id !== gone)
    view = mergeBotChatPages(view, viewOf(left, [gone]))
    expect(ids(view).has(gone)).toBe(false)
    expect(ids(view).has(chat(111).id)).toBe(true)
  })

  it('go on from the view when more chats came than it carries', () => {
    const all = chatsUpTo(60)
    const view = viewOf(all)
    const later = [...all, ...Array.from({ length: 200 }, (_, n) => chat(n + 1_000))]
    let merged = mergeBotChatPages(view, viewOf(later))
    while (botHasMoreChats(merged, 'open')) {
      const { result, end } = nextPage(later, merged)
      merged = addBotChats(merged, result, end)
    }
    expect(ids(merged).size).toBe(260)
  })

  it('take a page asked for before the list started over without moving its end', () => {
    const all = chatsUpTo(300)
    const first = viewOf(all)
    const { result, end } = nextPage(all, first)
    const second = nextPage(all, addBotChats(first, result, end))
    const late = addBotChats(first, second.result, second.end)
    expect(late.chatPage!.open.before).toEqual(first.chatPage!.open.before)
  })

  it('are all of a host that sends no pages', () => {
    const older = { ...viewOf(chatsUpTo(5)), chatPage: undefined } as BotView
    expect(mergeBotChatPages(viewOf(chatsUpTo(200)), older)).toBe(older)
    expect(botHasMoreChats(older)).toBe(false)
    expect(botChatCount(older, 'open')).toBe(5)
  })
})

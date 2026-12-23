// What a Bot's chats hold when another one becomes the default: each keeps its own messages and the
// work handed out from it, also while the old default still runs and after a restart.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { botChats, botDefaultChat } from '@shared/bots'
import type { ThreadEntry } from '@shared/thread'
import {
  bundleRestartChild,
  endLeftHosts,
  startRestartHost,
  type RestartBundle,
  type RunningHost,
} from '../testing/restart-host'
import { tempFolder } from '../testing/temp'

let bundle: RestartBundle

beforeAll(async () => {
  bundle = await bundleRestartChild()
}, 60_000)
afterEach(() => endLeftHosts())
afterAll(() => bundle?.remove())

const start = async (dir?: string): Promise<[RunningHost, string]> => {
  const folder = dir ?? (await tempFolder('kettu-default-chat-'))
  return [await startRestartHost(bundle, folder), folder]
}

const makeBot = async (h: RunningHost): Promise<string> =>
  (await h.request('bots.create', { name: 'Ops', handle: 'ops', agentId: 'claude-code' })).id

const entriesOf = async (h: RunningHost, sessionId: string): Promise<ThreadEntry[]> =>
  (await h.request('sessions.open', { sessionId })).entries

/** The titles of the work a chat says it handed out. */
const handedOut = async (h: RunningHost, sessionId: string): Promise<string[]> =>
  (await entriesOf(h, sessionId)).flatMap((entry) =>
    entry.kind === 'bot_receipt' ? entry.jobs.map((job) => job.title) : [],
  )

const said = async (h: RunningHost, sessionId: string): Promise<string> =>
  JSON.stringify(await entriesOf(h, sessionId))

/** Resolves once `check` holds, which a host writes to a moment after the agent answered. */
async function soon(check: () => Promise<void>): Promise<void> {
  await expect.poll(async () => check().then(() => 'ok', String), { timeout: 15_000 }).toBe('ok')
}

/** Says `text` in a chat and lets the agent answer. */
async function say(h: RunningHost, botId: string, chatId: string, text: string): Promise<string> {
  const { sessionId } = await h.request('bots.sendChat', { botId, chatId, text })
  await h.prompted(text)
  await h.finish(text)
  await soon(async () => {
    expect((await entriesOf(h, sessionId)).some((entry) => entry.kind === 'turn_end')).toBe(true)
  })
  return sessionId
}

const chatSource = (sessionId: string) => ({ kind: 'main', sessionId, hostId: null }) as const

async function twoChats(h: RunningHost) {
  const botId = await makeBot(h)
  const first = botDefaultChat(await h.request('bots.get', { botId }))!
  const oldSession = await say(h, botId, first.id, 'old question')
  const oldChat = botDefaultChat(await h.request('bots.get', { botId }))!
  const { chatId } = await h.request('bots.newChat', { botId })
  return { botId, oldChat: oldChat.id, oldSession, chatId }
}

describe('a chat made the default', { timeout: 60_000 }, () => {
  it('lists only the work handed out from it, also after a restart', async () => {
    const [first, dir] = await start()
    let h = first
    const { botId, oldChat, oldSession, chatId } = await twoChats(h)
    // Work of the old chat, and work started from another session with an @mention.
    const own = await h.dispatch(botId, chatSource(oldSession), 'work of the old chat')
    await h.prompted('work of the old chat')
    const source = { kind: 'mention', sessionId: 'some-session', hostId: null } as const
    const mentioned = await h.dispatch(botId, source, 'work from elsewhere')
    await h.prompted('work from elsewhere')

    await h.request('bots.setDefaultChat', { botId, chatId })
    const newSession = await say(h, botId, chatId, 'new question')
    expect(newSession).not.toBe(oldSession)
    await h.request('bots.archiveChat', { botId, chatId: oldChat })
    await h.request('bots.cancelRequest', { requestId: own.id })
    await h.request('bots.cancelRequest', { requestId: mentioned.id })
    expect(await handedOut(h, newSession)).toEqual([])
    await h.quit()
    ;[h] = await start(dir)
    expect(await handedOut(h, newSession)).toEqual([])
    expect(await said(h, newSession)).not.toContain('old question')
    expect(await handedOut(h, oldSession)).toEqual(['work of the old chat'])
    const bot = await h.request('bots.get', { botId })
    expect(botChats(bot).map((chat) => chat.sessionId)).toEqual([newSession, oldSession])
    await h.quit()
  })

  it('stays apart from the old one, which works on and gets its own report', async () => {
    const [h] = await start()
    const { botId, oldChat, oldSession, chatId } = await twoChats(h)
    const work = await h.dispatch(botId, chatSource(oldSession), 'work of the old chat')
    await h.prompted('work of the old chat')
    // The old chat still answers when the new one takes over.
    await h.request('bots.sendChat', { botId, chatId: oldChat, text: 'long question' })
    await h.prompted('long question')
    await h.speak('long question')
    await h.request('bots.setDefaultChat', { botId, chatId })
    const newSession = await say(h, botId, chatId, 'new question')
    await h.finish('long question')

    // Its work ends after the switch, and its own chat is told.
    await h.finish('work of the old chat')
    const report = await h.prompted('[Bot work report')
    await h.finish('[Bot work report')
    expect(report.text).toContain(work.id)
    await soon(async () => {
      const ends = (await entriesOf(h, oldSession)).filter((entry) => entry.kind === 'turn_end')
      expect(ends).toHaveLength(3)
    })
    expect(await said(h, oldSession)).toContain(work.id)
    expect(await handedOut(h, oldSession)).toEqual(['work of the old chat'])
    const fresh = await said(h, newSession)
    for (const text of ['old question', 'long question', 'work of the old chat', work.id]) {
      expect(fresh).not.toContain(text)
    }

    // Back and forth, each chat keeps its session and what it holds, for every client that reads.
    const [oldTexts, newTexts] = [await said(h, oldSession), await said(h, newSession)]
    for (const next of [oldChat, chatId, oldChat, chatId]) {
      const bot = await h.request('bots.setDefaultChat', { botId, chatId: next })
      expect(bot.mainSessionId).toBe(next === chatId ? newSession : oldSession)
      expect(await said(h, oldSession)).toBe(oldTexts)
      expect(await said(h, newSession)).toBe(newTexts)
    }
    await h.quit()
  })
})

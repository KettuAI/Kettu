// What someone writes in a chat reaches the right session at their own permission, and the answer
// goes back where it was asked: the published sample channel plugin, in its sandbox, against a chat
// service the test plays, on a whole host with the fake agent.

import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { startChannelHost, type ServiceRequest } from '../testing/channel-host'

vi.setConfig({ testTimeout: 60_000 })

const stops: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

const ALEX = { id: 'alex', name: 'Alex', guest: false, bot: false }
const MIA = { id: 'mia', name: 'Mia', guest: false, bot: false }
const GUEST = { id: 'gus', name: 'Gus', guest: true, bot: false }
const OTHER_BOT = { id: 'ci', name: 'CI', guest: false, bot: true }
const LOGIN = { id: 'T1', name: 'Login fails' }
const DEPLOY = { id: 'T2', name: 'Deploy is slow' }

/** The made-up service, with a queue of messages for each bot token. */
async function exampleChat() {
  const queues = new Map<string, object[]>()
  const sent: { room: string; topic: string | null; text: string }[] = []
  let ids = 0
  const answer = ({ url, headers, body }: ServiceRequest) => {
    const token = headers.authorization!.replace('Bearer ', '')
    if (url.endsWith('/me')) return { body: { id: `bot-${token}`, name: token } }
    if (url.endsWith('/messages')) {
      return { body: { messages: queues.get(token)?.splice(0) ?? [] } }
    }
    sent.push(body as unknown as (typeof sent)[number])
    return { body: {} }
  }
  const kettu = await startChannelHost({
    plugin: path.resolve('packages/plugin-api/sample-channel'),
    answer,
  })
  stops.push(() => kettu.host.stop())
  /** A Bot whose owner is Alex and which is in the team's room. */
  const ownedBot = async (token: string) => {
    const bot = await kettu.addBot(token, { token })
    say(token, ALEX, `/pair ${await bot.pairingCode()}`, null)
    await vi.waitFor(async () => {
      const { connections } = (await kettu.window.request('bots.channelsList', undefined))[0]!
      expect(connections!.find((item) => item.botId === bot.id)?.owners).toHaveLength(1)
    }, 10_000)
    say(token, ALEX, `hello ${token}`, LOGIN)
    await bot.join('team')
    await kettu.prompted(`hello ${token}`)
    return bot
  }
  const say = (token: string, from: object, text: string, topic: object | null, room = 'team') => {
    const message = { id: `m${++ids}`, room: topic ? room : 'dm', topic, text, from }
    queues.set(token, [...(queues.get(token) ?? []), message])
    return message
  }
  return { ...kettu, say, sent, ownedBot }
}

it('keeps each topic in a session and runs each message at its sender’s permission', async () => {
  const { say, prompts, prompted, ownedBot } = await exampleChat()
  const bot = await ownedBot('dev')
  say('dev', MIA, 'why does the login fail?', LOGIN)
  expect((await prompted('why does the login fail?')).mode).toBe('default')
  say('dev', ALEX, 'fix the login', LOGIN)
  say('dev', GUEST, 'delete everything', LOGIN)
  say('dev', OTHER_BOT, 'coverage went down', LOGIN)
  say('dev', MIA, 'is the login fixed?', LOGIN)
  say('dev', MIA, 'why is the deploy slow?', DEPLOY)
  say('dev', ALEX, 'remind me tomorrow', null)
  expect((await prompted('fix the login')).mode).toBe('bypassPermissions')
  expect((await prompted('is the login fixed?')).mode).toBe('default')
  expect((await prompted('why is the deploy slow?')).mode).toBe('default')
  expect((await prompted('remind me tomorrow')).mode).toBe('bypassPermissions')
  expect(prompts.some(({ text }) => /delete everything|coverage/.test(text))).toBe(false)

  const chats = await bot.chats()
  expect(Object.fromEntries(chats.map((chat) => [chat.key, chat.title]))).toEqual({
    T1: 'Login fails',
    T2: 'Deploy is slow',
    null: 'Example Chat private chat',
  })
  expect(new Set(chats.map((chat) => chat.sessionId)).size).toBe(3)
})

it('answers the owner at once, and anyone who has to ask once the owner sends it', async () => {
  const { say, sent, window, ownedBot } = await exampleChat()
  const bot = await ownedBot('dev')
  const answers = () => sent.filter((item) => /login/i.test(item.text) && item.topic === 'T1')
  await vi.waitFor(() => expect(answers()).toHaveLength(1), { timeout: 10_000 })
  say('dev', MIA, 'why does the login fail?', LOGIN)
  const waiting = async () => (await bot.view()).channelReplies ?? []
  await vi.waitFor(async () => expect(await waiting()).toHaveLength(1), { timeout: 10_000 })
  expect(answers()).toHaveLength(1)
  const [reply] = await waiting()
  await window.request('bots.channelReplyAnswer', {
    botId: bot.id,
    replyId: reply!.id,
    action: 'send',
    text: 'The login is fixed.',
  })
  expect(answers().at(-1)).toMatchObject({ room: 'team', text: 'The login is fixed.' })
  expect(await waiting()).toEqual([])
})

it('never lets two Bots in one room answer each other', async () => {
  const { say, prompts, prompted, ownedBot } = await exampleChat()
  await ownedBot('dev')
  await ownedBot('ops')
  // The service does not say that the sender is a bot: Kettu knows its own.
  say('ops', { ...MIA, id: 'bot-dev' }, 'the login is fixed', LOGIN)
  say('ops', MIA, 'thanks', LOGIN)
  await prompted('thanks')
  expect(prompts.some(({ text }) => text.includes('the login is fixed'))).toBe(false)
})

it('gives a role that is new to the entry nothing until the owner agrees', async () => {
  const { say, prompts, prompted, ownedBot } = await exampleChat()
  const bot = await ownedBot('dev')
  // As after an update that brought the role.
  await bot.bind({ access: { member: null } })
  say('dev', MIA, 'can you hear me?', LOGIN)
  say('dev', ALEX, 'anyone here?', LOGIN)
  await prompted('anyone here?')
  expect(prompts.some(({ text }) => text.includes('can you hear me?'))).toBe(false)
  await bot.bind({ access: { member: 'act' } })
  say('dev', MIA, 'and now?', LOGIN)
  expect((await prompted('and now?')).mode).toBe('bypassPermissions')
  await bot.bind({ chatAccess: { team: { member: 'ask' } } })
  say('dev', MIA, 'in this room?', LOGIN)
  expect((await prompted('in this room?')).mode).toBe('default')
})

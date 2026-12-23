// What a session's agent and a shared app's thread get when the host ends at the worst moments. The
// host is a process of its own, ended by its PID while it stands still at the moment named.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { UserContent } from '@shared/thread'
import {
  bundleRestartChild,
  endLeftHosts,
  startRestartHost,
  type HoldPoint,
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

const start = (dir: string, ...holds: HoldPoint[]) => startRestartHost(bundle, dir, holds)
const GO_ON = 'from where you left off'
const words = (text: string): UserContent => ({ type: 'text', text })

const create = (h: RunningHost, text: string) =>
  h.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: h.project,
    prompt: [words(text)],
  })
const send = (h: RunningHost, sessionId: string, ...content: UserContent[]) =>
  h.request('sessions.queue', { sessionId, content })
const goOn = (h: RunningHost, sessionId: string) =>
  h.request('sessions.resumeInterrupted', { sessionId })

/** The prompts that hold `text`. */
const promptsWith = (h: RunningHost, text: string) => h.prompts.filter((p) => p.text.includes(text))

/** A session whose first turn is over, in a host that has ended since. */
async function settled(dir: string): Promise<string> {
  const h = await start(dir)
  const { id: sessionId } = await create(h, 'first words')
  await h.prompted('first words')
  await h.finish('first words')
  await h.quit()
  return sessionId
}

describe('a message in a session', { timeout: 60_000 }, () => {
  it.each(['kill', 'quit'] as const)(
    'goes to the agent as it is after a %s while the agent started',
    async (end) => {
      const dir = await tempFolder('kettu-restart-')
      const sessionId = await settled(dir)
      let h = await start(dir, 'session resumes')
      const file = await h.request('attachments.add', {
        source: {
          bytes: new TextEncoder().encode('kept notes').buffer,
          mimeType: 'text/plain',
          name: 'n.txt',
        },
        thumb: null,
      })
      await send(h, sessionId, words('second words'), {
        type: 'ref',
        ref: { kind: 'attachment', attachment: file },
      })
      await h.held('session resumes')
      await h[end]()

      h = await start(dir)
      expect(h.prompts).toEqual([])
      await goOn(h, sessionId)
      const prompt = await h.prompted('second words')
      expect(prompt.text).not.toContain(GO_ON)
      expect(prompt.kinds.length).toBeGreaterThan(1)
      await h.finish('second words')
      await h.quit()

      h = await start(dir)
      const { entries } = await h.request('sessions.open', { sessionId })
      const said = entries.filter((entry) => entry.kind === 'user')
      expect(said.map((entry) => [entry.id, entry.content])).toHaveLength(2)
    },
  )

  it('starts a new session that had not started', async () => {
    const dir = await tempFolder('kettu-restart-')
    let h = await start(dir, 'session opens')
    void create(h, 'first words').catch(() => {})
    await h.held('session opens')
    await h.kill()

    h = await start(dir)
    const [session] = (await h.request('sessions.list', {} as never)) as never as { id: string }[]
    await goOn(h, session!.id)
    expect((await h.prompted('first words')).text).not.toContain(GO_ON)
  })

  it('goes with the words to go on when nothing tells whether it got there', async () => {
    const dir = await tempFolder('kettu-restart-')
    const sessionId = await settled(dir)
    let h = await start(dir)
    await send(h, sessionId, words('second words'))
    await h.prompted('second words')
    await h.kill()

    h = await start(dir)
    await goOn(h, sessionId)
    const prompt = await h.prompted('second words')
    expect(prompt.text).toContain(GO_ON)
    expect(prompt.text).toContain('ignore this copy')
    expect(promptsWith(h, 'second words')).toHaveLength(1)
  })
})

describe("a shared app's message", { timeout: 60_000 }, () => {
  const CHAT = 'plugin:chat:main'

  /** A Bot at work on its first message, with the second in line. */
  async function busyBot(h: RunningHost): Promise<string> {
    await h.request('bots.channelConfigure', { channelKey: CHAT, config: { enabled: true } })
    const { id } = await h.request('bots.create', {
      name: 'Ops',
      handle: 'ops',
      agentId: 'claude-code',
    })
    await h.request('bots.channelBind', {
      botId: id,
      channelKey: CHAT,
      binding: { enabled: true, access: { member: 'act' } },
    })
    await h.say(id, 'm1', 'question one')
    await h.prompted('question one')
    await h.say(id, 'm2', 'question two')
    return id
  }

  it.each(['turn is saved', 'message leaves the line'] as const)(
    'is worked on once when the host ends as the %s',
    async (moment) => {
      const dir = await tempFolder('kettu-restart-')
      let h = await start(dir)
      const botId = await busyBot(h)
      await h.hold(moment)
      await h.finish('question one')
      await h.held(moment)
      await h.kill()

      h = await start(dir)
      await h.prompted('question two')
      // The app sends again what it saw no answer for.
      await h.say(botId, 'm2', 'question two')
      await h.finish('question two')
      const answer = await h.answered('m2')
      expect(answer.messageId).toBe('m2')
      await h.say(botId, 'm3', 'question three')
      await h.prompted('question three')
      expect(promptsWith(h, 'question two')).toHaveLength(1)
      expect(h.answers.filter((item) => item.messageId === 'm2')).toHaveLength(1)
    },
  )
})

// How work goes on when the host ends suddenly while it runs: with the mode, model and effort it
// had, and again after each restart, until it stops getting any further and says so.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { BotDraft } from '@shared/bots'
import type { SessionsFile } from '../storage'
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

const CHAT = 'plugin:chat:main'
const GO_ON = 'from where you left off'

async function makeBot(h: RunningHost, draft: Partial<BotDraft> = {}): Promise<string> {
  await h.request('bots.channelConfigure', { channelKey: CHAT, config: { enabled: true } })
  const { id } = await h.request('bots.create', {
    name: 'Ops',
    handle: 'ops',
    agentId: 'claude-code',
    ...draft,
  })
  await allow(h, id, 'act')
  return id
}

const allow = (h: RunningHost, botId: string, member: 'act' | 'ask') =>
  h.request('bots.channelBind', {
    botId,
    channelKey: CHAT,
    binding: { enabled: true, access: { member } },
  })

const CHOSEN = { model: 'deep', thought_level: 'high', mode: 'bypassPermissions' }

describe('the settings of work cut off', { timeout: 60_000 }, () => {
  it('stay as it was started with', async () => {
    const dir = await tempFolder('kettu-restart-')
    let h = await startRestartHost(bundle, dir)
    const botId = await makeBot(h, { model: 'deep', effort: 'high' })
    await h.say(botId, 'm1', 'question one')
    expect((await h.prompted('question one')).settings).toMatchObject(CHOSEN)
    await h.kill()

    h = await startRestartHost(bundle, dir)
    expect((await h.prompted('question one')).settings).toMatchObject(CHOSEN)
  })

  it('go no further than its Bot may by now', async () => {
    const dir = await tempFolder('kettu-restart-')
    let h = await startRestartHost(bundle, dir)
    const botId = await makeBot(h, { model: 'deep', effort: 'high' })
    await h.say(botId, 'm1', 'question one')
    await h.prompted('question one')
    await allow(h, botId, 'ask')
    await h.kill()

    h = await startRestartHost(bundle, dir)
    const { settings } = await h.prompted('question one')
    expect(settings).toMatchObject({ model: 'deep', thought_level: 'high' })
    expect(settings.mode).not.toBe('bypassPermissions')
    expect(settings.mode).not.toBe('acceptEdits')
  })

  it('are those a new session was about to get', async () => {
    const dir = await tempFolder('kettu-restart-')
    let h = await startRestartHost(bundle, dir, ['options are set'])
    void h
      .request('sessions.create', {
        agentId: 'claude-code',
        projectPath: h.project,
        prompt: [{ type: 'text', text: 'first words' }],
        options: CHOSEN,
      })
      .catch(() => {})
    await h.held('options are set')
    await h.kill()

    h = await startRestartHost(bundle, dir)
    const [session] = (await h.request('sessions.list', {} as never)) as never as { id: string }[]
    await h.request('sessions.resumeInterrupted', { sessionId: session!.id })
    expect((await h.prompted('first words')).settings).toMatchObject(CHOSEN)
  })

  it('hold new work that may only read, too', async () => {
    const dir = await tempFolder('kettu-restart-')
    const h = await startRestartHost(bundle, dir)
    const botId = await makeBot(h, { model: 'deep', effort: 'high' })
    await allow(h, botId, 'ask')
    await h.hold('options are set')
    void h.say(botId, 'm1', 'question one', 'ask').catch(() => {})
    await h.held('options are set')
    await h.kill()

    const index = await readFile(path.join(dir, 'state', 'sessions.json'), 'utf8')
    const [stored] = (JSON.parse(index) as SessionsFile).sessions
    expect(stored?.config).toMatchObject({ model: 'deep', thought_level: 'high' })
    expect(['default', 'plan']).toContain(stored?.config?.mode)
  })

  it('are those the user set last', async () => {
    const dir = await tempFolder('kettu-restart-')
    let h = await startRestartHost(bundle, dir)
    const { id: sessionId } = await h.request('sessions.create', {
      agentId: 'claude-code',
      projectPath: h.project,
      prompt: [{ type: 'text', text: 'first words' }],
    })
    await h.prompted('first words')
    await h.finish('first words')
    for (const [optionId, value] of Object.entries(CHOSEN)) {
      await h.request('sessions.setConfigOption', { sessionId, optionId, value })
    }
    await h.request('sessions.queue', {
      sessionId,
      content: [{ type: 'text', text: 'second words' }],
    })
    await h.prompted('second words')
    await h.kill()

    h = await startRestartHost(bundle, dir)
    await h.request('sessions.resumeInterrupted', { sessionId })
    expect((await h.prompted('second words')).settings).toMatchObject(CHOSEN)
  })
})

describe("a shared app's work", { timeout: 90_000 }, () => {
  /** Ends the host while the work runs and starts it again, `times` in a row. */
  async function restarted(dir: string, h: RunningHost, times: number, speaks = false) {
    let now = h
    for (let i = 0; i < times; i++) {
      const prompt = await now.prompted(speaks && i > 0 ? GO_ON : 'question one')
      if (speaks) await now.speak(prompt.text)
      await now.kill()
      now = await startRestartHost(bundle, dir)
    }
    return now
  }

  it.each([1, 2])('is done after %i restarts', async (times) => {
    const dir = await tempFolder('kettu-restart-')
    let h = await startRestartHost(bundle, dir)
    await h.say(await makeBot(h), 'm1', 'question one')
    h = await restarted(dir, h, times)
    await h.prompted('question one')
    await h.finish('question one')
    expect((await h.answered('m1')).body).not.toContain('not finished')
    expect(h.answers).toHaveLength(1)
  })

  it('stops after three restarts without getting further, until a new message', async () => {
    const dir = await tempFolder('kettu-restart-')
    let h = await startRestartHost(bundle, dir)
    const botId = await makeBot(h)
    await h.say(botId, 'm1', 'question one')
    h = await restarted(dir, h, 4)
    const { body } = await h.answered('m1')
    expect(body).toContain('not finished')
    expect(body).toContain('new message')
    expect(h.prompts.filter((p) => p.text.includes('question one'))).toEqual([])

    await h.say(botId, 'm2', 'question two')
    expect((await h.prompted('question two')).text).toContain('question one')
    await h.kill()
    h = await startRestartHost(bundle, dir)
    await h.prompted('question two')
    await h.finish('question two')
    expect((await h.answered('m2')).body).not.toContain('not finished')
    expect(h.answers).toHaveLength(1)
  })

  it('goes on after every restart while it gets further', async () => {
    const dir = await tempFolder('kettu-restart-')
    let h = await startRestartHost(bundle, dir)
    await h.say(await makeBot(h), 'm1', 'question one')
    h = await restarted(dir, h, 5, true)
    await h.prompted(GO_ON)
    await h.finish(GO_ON)
    expect((await h.answered('m1')).body).not.toContain('not finished')
  })
})

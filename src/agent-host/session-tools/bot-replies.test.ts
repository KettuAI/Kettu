// What a Bot's `report: false` reaches, and that a refusal names only tools the session has.

import { describe, expect, it, vi } from 'vitest'
import { SessionTools } from '../session-tools'
import { botToolRefusal } from './bot-replies'
import type { SessionToolsDeps, ToolSession } from './types'

function session(id: string, over: Partial<ToolSession> = {}): ToolSession {
  return {
    id,
    title: id,
    agentId: 'claude-code',
    status: 'ready',
    updatedAt: 1,
    createdAt: 1,
    parentId: null,
    startedBy: null,
    archived: false,
    projectPath: '/repo',
    origin: 'user',
    ...over,
  }
}

const HOST = {
  hostId: null,
  name: 'Mac',
  platform: 'darwin',
  online: true,
  self: true,
  projects: [{ path: '/repo', name: 'repo' }],
  agents: [],
  load: null,
}

function tools(over: Partial<SessionToolsDeps> = {}) {
  const sessions = [
    session('chat', { origin: 'bot_main', botId: 'bot-1' }),
    session('work', { origin: 'bot_work', botId: 'bot-1', status: 'running' }),
    session('routine', { origin: 'routine' }),
    session('other-chat', { origin: 'bot_main', botId: 'bot-2' }),
  ]
  const botDispatch = vi.fn<NonNullable<SessionToolsDeps['botDispatch']>>(async () => ({
    requestId: 'req-1',
    sessionId: 'work-1',
    status: 'running',
    targetHostName: 'Mac',
    projectName: 'repo',
    branch: null,
    error: null,
  }))
  const botFollowUpReport = vi.fn()
  const send = vi.fn<SessionToolsDeps['send']>(async () => ({ delivered: 'sent' }))
  const kit = new SessionTools({
    info: (id: string) => sessions.find((item) => item.id === id) ?? null,
    name: (id: string) => id,
    starterRank: () => null,
    botIdOfSession: (id: string) => sessions.find((item) => item.id === id)?.botId ?? null,
    botDispatch,
    botFollowUpReport,
    botReportsWorkTo: () => true,
    rearmBotWork: async () => null,
    send,
    dispatcher: {
      listTargets: async () => [HOST],
      localTarget: async () => HOST,
      resolveHost: async () => null,
      resolveProject: () => HOST.projects[0],
    },
    ...over,
  } as unknown as SessionToolsDeps)
  const call = async (caller: string, name: string, args: object) => {
    const out = await kit.call({ sessionId: caller, project: '/repo' }, name, { ...args })
    const [first] = out.content
    return { error: out.isError === true, text: first?.type === 'text' ? first.text : '' }
  }
  return { call, botDispatch, botFollowUpReport, send }
}

describe("a Bot's report: false (#10189)", () => {
  it('goes on with the work start_session hands out, and the answer says so', async () => {
    const h = tools()
    const quiet = await h.call('chat', 'start_session', {
      prompt: 'Tidy up',
      project: '/repo',
      report: false,
    })
    expect(quiet).toMatchObject({ error: false })
    expect(quiet.text).toContain('reports back only if it fails')
    expect(h.botDispatch.mock.calls[0]![0].report).toBe(false)

    for (const args of [{}, { report: true }, { report: null }]) {
      const out = await h.call('chat', 'start_session', {
        prompt: 'Tidy up',
        project: '/repo',
        ...args,
      })
      expect(out.text).toContain('Kettu will report back when it finishes.')
      expect(h.botDispatch.mock.lastCall![0]).not.toHaveProperty('report')
    }
  })

  it('goes on with a follow-up, whose session never reports a second time', async () => {
    const h = tools()
    await h.call('chat', 'send_message', { id: 'work', text: 'More', report: false })
    expect(h.botFollowUpReport).toHaveBeenLastCalledWith(null, 'work', {
      report: false,
      rearmed: false,
    })
    await h.call('chat', 'send_message', { id: 'work', text: 'More' })
    expect(h.botFollowUpReport).toHaveBeenLastCalledWith(null, 'work', {
      report: true,
      rearmed: false,
    })
    for (const [, , from] of h.send.mock.calls) expect(from?.report).toBe(false)
  })
})

describe('what a session without handoff_to_bot is told (#10232)', () => {
  it("names it for a Bot's chat only while the session has it", async () => {
    const has = tools({ canHandOff: () => true })
    const out = await has.call('routine', 'send_message', { id: 'other-chat', text: 'Hi' })
    expect(out).toMatchObject({ error: true })
    expect(out.text).toContain('Use handoff_to_bot')

    for (const over of [{ canHandOff: () => false }, {}]) {
      const none = tools(over)
      const told = await none.call('routine', 'send_message', { id: 'other-chat', text: 'Hi' })
      expect(told).toMatchObject({ error: true })
      expect(told.text).not.toContain('handoff_to_bot')
      expect(told.text).toContain('Tell the user')
      expect(none.send).not.toHaveBeenCalled()
    }
  })

  it('lists only the tools it has when a Bot tool is refused', () => {
    const some = botToolRefusal('list_bots', (tool) => tool === 'send_message')
    expect(some).toContain('(send_message)')
    expect(some).not.toContain('handoff_to_bot')
    const own = botToolRefusal('handoff_to_bot', () => true)
    expect(own).not.toMatch(/instead.*handoff_to_bot/)
    expect(botToolRefusal('list_bots', () => false)).toContain('Tell the user')
  })
})

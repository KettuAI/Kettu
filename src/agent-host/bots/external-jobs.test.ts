// Jobs handed to an external Bot: who has to ask first, what leaves this computer, and which words
// go back to whom.

import { describe, expect, it } from 'vitest'
import type { Bot, BotChat } from '@shared/bots'
import type { ExternalChatJob, ExternalState } from '@shared/external-bots'
import {
  applyPatches,
  threadFromSnapshot,
  type FromSession,
  type ThreadEntry,
  type ThreadState,
  type UserContent,
} from '@shared/thread'
import {
  ExternalJobs,
  jobTurnOf,
  type ExternalJobsHost,
  type ExternalJobSource,
} from './external-jobs'
import type { BotHandoffParams } from './manager-deps'
import type { BotHandoffRecord } from './storage'

const CHAT = 'muse-session'
const SOURCE = 'researcher-session'

const source = (more: Partial<ExternalJobSource> = {}): ExternalJobSource => ({
  fromBotId: 'researcher',
  fromChat: true,
  chain: [],
  origin: 'owner',
  outside: false,
  ...more,
})

function threadWith(status: ThreadState['session']['status'], entries: ThreadEntry[]): ThreadState {
  const session = { status, queue: [] } as unknown as ThreadState['session']
  return threadFromSnapshot({ session, entries, seq: 0 })
}

const job = (id: string, own = false): ThreadEntry => ({
  kind: 'user',
  id: `u:${id}`,
  content: [{ type: 'text', text: 'Find a hotel' }],
  at: 1,
  from: {
    sessionId: SOURCE,
    title: 'Researcher',
    report: false,
    job: { id, botId: 'researcher', name: 'Researcher', ...(own ? { own: true as const } : {}) },
  } as FromSession,
})
const said = (id: string, markdown: string, streaming = false): ThreadEntry => ({
  kind: 'agent',
  id,
  markdown,
  attachments: [],
  streaming,
})
const inApp = (id: string): ThreadEntry => ({
  kind: 'user',
  id,
  content: [{ type: 'text', text: 'Never mind' }],
  at: 2,
  external: { provider: 'muse' },
})
const ended = (id: string): ThreadEntry => ({
  kind: 'turn_end',
  id,
  stopReason: 'end_turn',
  durationMs: 1,
})

function setup(provider: 'muse' | 'cue' = 'muse') {
  const chat = { id: 'chat-1', sessionId: CHAT, kind: 'user', archived: false } as BotChat
  const bots = new Map<string, Bot>([
    [
      'muse',
      {
        id: 'muse',
        name: 'Muse',
        handle: 'muse',
        paused: false,
        roleMarkdown: 'Private role',
        chats: [{ ...chat, external: { id: 'talk-1' } }],
        external: { provider },
      } as unknown as Bot,
    ],
    ['researcher', { id: 'researcher', name: 'Researcher', handle: 'researcher' } as Bot],
  ])
  const handoffs = new Map<string, BotHandoffRecord>()
  const seen = {
    state: 'ready' as ExternalState,
    thread: threadWith('ready', []),
    sent: [] as { sessionId: string; content: readonly UserContent[]; from: FromSession }[],
    settled: [] as { status: string; summary: string | null; report: boolean }[],
    later: [] as { sessionId: string; text: string }[],
    jobs: [] as (ExternalChatJob | null)[],
    opened: [] as (string | null)[],
  }
  const host = {
    bots,
    handoffs,
    deps: {
      log: () => {},
      sessions: {
        addHandoffEntry: () => 'entry',
        sendMessage: async (
          sessionId: string,
          content: readonly UserContent[],
          options: { from: FromSession },
        ) => {
          seen.sent.push({ sessionId, content, from: options.from })
        },
        openThread: () => seen.thread,
        sessionTitle: () => 'A private title',
        sessionAgent: () => 'claude-code',
        deliverReport: async (sessionId: string, text: string) => {
          seen.later.push({ sessionId, text })
          return true
        },
      },
    },
    mainTurns: { enqueue: () => {}, arm: () => {}, takeBackOther: () => {} },
    now: () => 1_000,
    saveHandoffs: async () => {},
    handoffChanged: async () => {},
    settle: async (
      record: BotHandoffRecord,
      status: string,
      summary: string | null,
      report: boolean,
    ) => {
      handoffs.delete(record.id)
      seen.settled.push({ status, summary, report })
    },
    isMainChat: () => true,
    workEnded: () => false,
  } as unknown as ExternalJobsHost
  const make = (): ExternalJobs =>
    new ExternalJobs(host, {
      state: () => seen.state,
      openFor: async (_bot, title) => {
        seen.opened.push(title)
        return CHAT
      },
      setJob: async (botId, chatId, next) => {
        seen.jobs.push(next)
        const bot = bots.get(botId)!
        const chats = (bot.chats ?? []).map((one) =>
          one.id === chatId
            ? { ...one, external: { id: 'talk-1', ...(next ? { job: next } : {}) } }
            : one,
        )
        bots.set(botId, { ...bot, chats })
      },
      change: async (botId, change) => {
        bots.set(botId, change(bots.get(botId)!))
        return bots.get(botId) as never
      },
      attach: () => {},
    })
  const jobs = make()
  const muse = (): Bot => bots.get('muse')!
  const hand = (more: Partial<BotHandoffParams> = {}, from = source()) =>
    jobs.start(
      muse(),
      { botId: 'muse', sessionId: SOURCE, text: 'Find a hotel', ...more } as BotHandoffParams,
      from,
    )
  const id = (): string => [...handoffs.keys()][0]!
  return { jobs, make, seen, bots, handoffs, muse, hand, id }
}

describe('who has to ask', () => {
  it('sends nothing the user was not asked about', async () => {
    const { hand, seen, handoffs } = setup()
    await expect(hand()).rejects.toThrow('has to allow')
    expect(seen.sent).toEqual([])
    expect(handoffs.size).toBe(0)
  })

  it('stops asking for the Bot the user allowed for good, and for no other', async () => {
    const { hand, jobs, muse } = setup()
    expect(jobs.asks(muse(), source())).toEqual({ provider: 'muse', always: true })
    await hand({ allowedByOwner: true, allowedAlways: true })
    expect(jobs.asks(muse(), source())).toBeNull()
    expect(jobs.asks(muse(), source({ fromBotId: 'other' }))).not.toBeNull()
    expect(jobs.asks(muse(), source({ fromBotId: null }))).toEqual({
      provider: 'muse',
      always: false,
    })
    await jobs.forget('researcher')
    expect(jobs.asks(muse(), source())).not.toBeNull()
  })

  it('asks each time for what began with someone else, and never keeps that', async () => {
    const { hand, jobs, muse } = setup()
    await hand({ allowedByOwner: true, allowedAlways: true }, source({ outside: true }))
    expect(muse().external?.handoffAllowed).toBeUndefined()
    await hand({ allowedByOwner: true, allowedAlways: true })
    expect(jobs.asks(muse(), source({ outside: true }))).toEqual({
      provider: 'muse',
      always: false,
    })
  })

  it('takes no job while the account cannot answer', async () => {
    const { hand, seen, bots, muse } = setup()
    for (const state of ['signed_out', 'unreachable'] as const) {
      seen.state = state
      await expect(hand({ allowedByOwner: true })).rejects.toMatchObject({ code: 'conflict' })
    }
    seen.state = 'ready'
    bots.set('muse', { ...muse(), paused: true })
    await expect(hand({ allowedByOwner: true })).rejects.toMatchObject({ code: 'conflict' })
    expect(seen.sent).toEqual([])
  })
})

describe('what leaves', () => {
  it('is what the card showed, and nothing about this computer', async () => {
    const { hand, seen } = setup()
    await hand({ allowedByOwner: true, title: 'Hotel', contextSummary: 'By the lake' })
    expect(seen.sent.map((one) => one.content)).toEqual([
      [{ type: 'text', text: 'Find a hotel\n\nBy the lake' }],
    ])
  })

  it('is words alone', async () => {
    const { hand, seen } = setup()
    const content = [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: '' } }]
    await expect(hand({ allowedByOwner: true, content } as never)).rejects.toThrow()
    expect(seen.sent).toEqual([])
  })

  it('starts a conversation of its own only where there is such a thing', async () => {
    const muse = setup()
    await muse.hand({ allowedByOwner: true, title: 'Hotel' })
    expect(muse.seen.opened).toEqual(['Hotel'])
    const cue = setup('cue')
    await cue.hand({ allowedByOwner: true, title: 'Hotel' })
    expect(cue.seen.opened).toEqual([null])
  })
})

describe('jobTurnOf', () => {
  it('tells a turn under way from an answer that is whole', () => {
    const one = job('ho')
    expect(jobTurnOf(threadWith('running', [one]), 'ho', true)?.state).toBe('running')
    expect(jobTurnOf(threadWith('ready', [one]), 'ho', true)?.state).toBe('waiting')
    const growing = threadWith('ready', [one, said('a', 'So', true)])
    expect(jobTurnOf(growing, 'ho', true)?.state).toBe('writing')
    const whole = threadWith('ready', [one, said('a', 'Booked'), ended('t')])
    expect(jobTurnOf(whole, 'ho', true)).toMatchObject({ state: 'over', reply: 'Booked' })
    expect(jobTurnOf(whole, 'other', true)).toBeNull()
  })

  it('leaves out what was said once someone else went on', () => {
    const entries = [job('ho'), said('a', 'Booked'), inApp('x'), said('b', 'Private words')]
    expect(jobTurnOf(threadWith('ready', entries), 'ho', true)).toMatchObject({
      reply: 'Booked',
      followed: true,
    })
    expect(jobTurnOf(threadWith('running', entries), 'ho', false)?.reply).toBe('Booked')
  })
})

describe('what goes back', () => {
  it('is the answer once, then what the assistant adds until the user goes on', async () => {
    const { hand, jobs, seen, id } = setup()
    await hand({ allowedByOwner: true, title: 'Hotel' })
    seen.thread = threadWith('running', [job(id())])
    await jobs.check(CHAT)
    expect(seen.settled).toEqual([])
    seen.thread = threadWith('ready', [job(id()), said('a', 'Booked'), ended('t')])
    await jobs.check(CHAT, 'end_turn')
    await jobs.check(CHAT, 'end_turn')
    expect(seen.settled).toEqual([{ status: 'completed', summary: 'Booked', report: true }])

    await jobs.heard(CHAT, { words: ['The code is KX41'], user: true, working: false })
    await jobs.heard(CHAT, { words: ['Private words'], user: false, working: false })
    expect(seen.later).toHaveLength(1)
    expect(seen.later[0]).toMatchObject({ sessionId: SOURCE })
    expect(seen.later[0]!.text).toContain('<bot-result>\nThe code is KX41\n</bot-result>')
  })

  it('waits for the answer that a restart cut off', async () => {
    const { hand, make, seen, handoffs, id } = setup()
    await hand({ allowedByOwner: true })
    const again = make()
    for (const record of handoffs.values()) await again.loaded(record)
    seen.thread = threadWith('ready', [job(id())])
    await again.check(CHAT)
    await again.heard(CHAT, { words: ['Still at it'], user: false, working: true })
    expect(seen.settled).toEqual([])
    expect(again.onceOnly(CHAT)).toBe(true)
    seen.thread = applyPatches(seen.thread, [{ op: 'entry.add', entry: said('a', 'Booked') }])
    await again.heard(CHAT, { words: ['Booked'], user: false, working: false })
    expect(seen.settled).toEqual([{ status: 'completed', summary: 'Booked', report: true }])
    expect(seen.sent).toHaveLength(1)
  })

  it('fails a job the user took back or stopped', async () => {
    const back = setup()
    await back.hand({ allowedByOwner: true })
    await back.jobs.check(CHAT)
    expect(back.seen.settled).toMatchObject([{ status: 'failed', report: true }])
    const stopped = setup()
    await stopped.hand({ allowedByOwner: true })
    stopped.seen.thread = threadWith('ready', [job(stopped.id()), ended('t')])
    await stopped.jobs.check(CHAT, 'cancelled')
    expect(stopped.seen.settled).toMatchObject([{ status: 'failed', report: true }])
  })
})

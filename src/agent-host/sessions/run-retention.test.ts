import { describe, expect, it } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import type { SessionRecord } from '../storage'
import { RunRetention, type RunRetentionHost, type RunSessionHold } from './run-retention'

type UserEntry = Extract<ThreadEntry, { kind: 'user' }>

const NOW = 1_750_000_000_000

function record(id: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    agentId: 'claude-code',
    acpSessionId: `acp-${id}`,
    projectPath: '/repo',
    title: id,
    createdAt: NOW,
    updatedAt: NOW,
    lastViewedAt: NOW,
    parentId: null,
    origin: 'routine',
    description: null,
    branch: null,
    hasMessages: true,
    ...overrides,
  }
}

const message = (id: string, extra: Partial<UserEntry> = {}): ThreadEntry => ({
  kind: 'user',
  id,
  content: [{ type: 'text', text: id }],
  ...extra,
})

const PROMPT = message('the prompt of the routine')

/** The user messages of each session, oldest first; null cannot be read. */
type Messages = Record<string, ThreadEntry[] | null>

function retention(
  records: SessionRecord[],
  messages: Messages = {},
  overrides: Partial<RunRetentionHost> = {},
): RunRetention {
  return new RunRetention({
    record: (id) => records.find((item) => item.id === id),
    descendants: (id) => {
      const under = (parent: string): SessionRecord[] =>
        records
          .filter((item) => item.parentId === parent)
          .flatMap((item) => [item, ...under(item.id)])
      return under(id)
    },
    inUse: () => false,
    waitsForUser: () => false,
    userEntries: async ({ id }) => {
      const entries = messages[id] === undefined ? [PROMPT] : messages[id]
      return entries && entries.map((entry, pos) => ({ pos, entry })).reverse()
    },
    workHold: async () => null,
    ...overrides,
  })
}

const held = (
  overrides: Partial<SessionRecord>,
  messages: Messages = {},
  host: Partial<RunRetentionHost> = {},
): Promise<RunSessionHold | null> =>
  retention([record('run', overrides)], messages, host).settledHold('run')

describe('which sessions of old runs stay (#9640)', () => {
  it('lets one go that nobody used since', async () => {
    expect(await held({})).toBeNull()
    expect(await held({ archivedAt: NOW })).toBeNull()
    expect(await held({ acpSessionId: '', hasMessages: undefined }, { run: null })).toBeNull()
  })

  it.each<[string, RunSessionHold, Partial<SessionRecord>]>([
    ['a pinned one', 'pinned', { pinnedAt: NOW }],
    ['one written in since', 'continued', { continued: true }],
    ['one with a draft', 'draft', { draftedOn: ['phone-1'] }],
    ['one waiting for a decision', 'pending', { waitingDecisions: ['d'] }],
    [
      'one with queued messages',
      'pending',
      { queue: [{ id: 'q', at: NOW, content: [{ type: 'text', text: 'next' }] }] },
    ],
  ])('keeps %s', async (_name, hold, overrides) => {
    expect(await held(overrides)).toBe(hold)
    // The same under it, since all of that is deleted with it.
    const family = [record('run'), record('child', { parentId: 'run', ...overrides })]
    expect(await retention(family).settledHold('run')).toBe(hold)
  })

  it('keeps one that runs or waits for the user', async () => {
    expect(await held({}, {}, { inUse: () => true })).toBe('in-use')
    expect(await held({}, {}, { waitsForUser: () => true })).toBe('attention')
  })

  it('keeps one with work in its worktree, or whose worktree cannot be told', async () => {
    expect(await held({}, {}, { workHold: async () => 'worktree' })).toBe('worktree')
  })

  it('keeps one from before 0.1.97 that the user or another session wrote in', async () => {
    const from = { sessionId: 'other', title: 'Other' } as UserEntry['from']
    expect(await held({}, { run: [PROMPT, message('and this?')] })).toBe('continued')
    expect(await held({}, { run: [PROMPT, message('look', { from })] })).toBe('continued')
  })

  it("does not take the run's own messages for somebody's", async () => {
    const own = { sessionId: 'child', title: 'Child' } as UserEntry['from']
    const family = [record('run'), record('child', { parentId: 'run' })]
    const messages = { run: [PROMPT, message('done', { from: own })] }
    expect(await retention(family, messages).settledHold('run')).toBeNull()
    expect(await held({}, { run: [PROMPT, message('go on', { kettu: true } as never)] })).toBeNull()
  })

  it('keeps one whose messages cannot be read', async () => {
    expect(await held({}, { run: null })).toBe('unknown')
  })

  it("keeps one that started a Bot's work", async () => {
    const family = [record('run'), record('work', { parentId: 'run', origin: 'bot_work' })]
    expect(await retention(family).settledHold('run')).toBe('bot')
  })

  it('keeps one pinned while its worktree was looked at', async () => {
    const run = record('run')
    const looked = retention(
      [run],
      {},
      {
        workHold: async () => {
          run.pinnedAt = NOW
          return null
        },
      },
    )
    expect(await looked.settledHold('run')).toBe('pinned')
  })
})

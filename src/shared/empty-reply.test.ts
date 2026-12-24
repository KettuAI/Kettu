import { describe, expect, it } from 'vitest'
import { emptyReplyPrompt, emptyReplyRetry, endedEmpty } from './empty-reply'
import type { SessionView, StopReason, ThreadEntry, ThreadState, UserContent } from './thread'

type Of<K extends ThreadEntry['kind']> = Extract<ThreadEntry, { kind: K }>

const text = (value: string): UserContent[] => [{ type: 'text', text: value }]
const user = (id: string, more: Partial<Of<'user'>> = {}): ThreadEntry => ({
  kind: 'user',
  id,
  content: text('Why is the build slow?'),
  ...more,
})
const agent = (markdown: string, more: Partial<Of<'agent'>> = {}): ThreadEntry => ({
  kind: 'agent',
  id: 'agent',
  markdown,
  attachments: [],
  streaming: false,
  ...more,
})
const thought: ThreadEntry = {
  kind: 'thought',
  id: 'thought',
  markdown: 'Let me think about this for a while.',
  streaming: false,
}
const notice = (more: Partial<Of<'notice'>> = {}): ThreadEntry => ({
  kind: 'notice',
  id: 'notice',
  severity: 'info',
  title: 'Something happened',
  ...more,
})
const end = (id = 'end', stopReason: StopReason = 'end_turn'): ThreadEntry => ({
  kind: 'turn_end',
  id,
  stopReason,
  durationMs: 90_000,
})
const other = (kind: ThreadEntry['kind'], more: object = {}): ThreadEntry =>
  ({ kind, id: kind, ...more }) as unknown as ThreadEntry

function thread(entries: ThreadEntry[], session: Partial<SessionView> = {}): ThreadState {
  return {
    session: { origin: 'user', status: 'ready', ...session } as SessionView,
    order: entries.map((entry) => entry.id),
    byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
  } as ThreadState
}

const empty = (...entries: ThreadEntry[]): boolean =>
  emptyReplyPrompt(thread(entries), 'end') !== null

describe('emptyReplyPrompt', () => {
  it.each([
    ['a lone newline after a thought', [thought, agent('\n')]],
    ['other white space', [agent(' \t\n\u00a0')]],
    ['a thought alone', [thought]],
    ['nothing at all', []],
    ['a warning about the setup', [notice({ configWarning: {} as never }), agent('\n')]],
  ])('finds a turn that ended on %s', (_, entries) => {
    expect(empty(user('ask'), ...entries, end())).toBe(true)
  })

  it.each<[string, ThreadEntry[]]>([
    ['words', [thought, agent('Because of the cache.')]],
    ['words before the white space', [agent('Done.', { id: 'first' }), agent('\n')]],
    ['an image', [agent('', { attachments: [{ kind: 'link', uri: 'file:///a', name: 'a' }] })]],
    ['a tool call, a question or a permission card', [other('tool'), agent('\n')]],
    ['an artifact', [other('artifact')]],
    ['a subagent', [other('subagent')]],
    ['a plan', [other('plan', { items: [] })]],
    ['a card of its own', [other('genui')]],
    ['a compaction', [other('compaction')]],
    ['a notice that may be the answer', [notice()]],
    ['an error', [notice({ severity: 'error' })]],
    ['a message steered into it', [user('steer', { steered: true }), agent('\n')]],
  ])('leaves out a turn with %s', (_, entries) => {
    expect(empty(user('ask'), ...entries, end())).toBe(false)
  })

  it.each<StopReason>(['cancelled', 'max_tokens', 'max_turn_requests', 'refusal'])(
    'leaves out a turn that ended as %s',
    (reason) => {
      expect(empty(user('ask'), thought, agent('\n'), end('end', reason))).toBe(false)
    },
  )

  it('leaves out a turn that has not ended, and one that failed', () => {
    expect(emptyReplyPrompt(thread([user('ask'), agent('\n')]), 'agent')).toBeNull()
    expect(emptyReplyPrompt(thread([user('ask'), agent('\n')]), 'end')).toBeNull()
  })

  it.each([
    ['/compact', false],
    ['  /review the diff', false],
    ['/tmp/build.log is long, why?', true],
    ['What does /compact do?', true],
  ])('tells a command from a message: %s', (value, found) => {
    expect(empty(user('ask', { content: text(value) }), end())).toBe(found)
  })

  it('leaves out a command Kettu expanded, and messages that ask for no answer', () => {
    const command = { name: 'x', sent: 'y', origin: { kind: 'user' } } as const
    const content: UserContent[] = [{ type: 'text', text: 'x', command }]
    expect(empty(user('ask', { content }), end())).toBe(false)
    expect(empty(user('ask', { approval: true }), end())).toBe(false)
    expect(empty(user('ask', { shown: true }), end())).toBe(false)
  })

  it('leaves out the rounds background work sets off', () => {
    const before = [user('ask'), agent('Started.', { id: 'first' }), end('before')]
    const ended = notice({ backgroundEnded: true })
    expect(empty(...before, ended, thought, agent('\n'), end())).toBe(false)
    expect(empty(...before, agent('\n'), end())).toBe(false)
    // The empty end itself, once the agent went on after it.
    expect(empty(user('ask'), end(), ended, agent('All done.'), end('after'))).toBe(false)
    expect(empty(user('ask'), end(), agent('All done.'), end('after'))).toBe(false)
  })

  it('says nothing of a turn whose message is not loaded', () => {
    expect(empty(thought, agent('\n'), end())).toBe(false)
    expect(empty(other('takeover'), thought, end())).toBe(false)
  })

  it('still finds an earlier turn, and looks at no other turn', () => {
    const later = [user('next'), agent('Here it is.', { id: 'reply' }), end('after')]
    expect(empty(user('ask'), agent('\n'), end(), ...later)).toBe(true)
    expect(
      emptyReplyPrompt(thread([user('ask'), agent('\n'), end(), ...later]), 'after'),
    ).toBeNull()
  })
})

describe('a line about where a reply went', () => {
  const line = other('bot_channel_reply')

  it('hides no empty reply, before its end or after it', () => {
    expect(empty(user('ask'), line, thought, end())).toBe(true)
    expect(empty(user('ask'), thought, end(), line)).toBe(true)
  })
})

describe('endedEmpty', () => {
  it('looks at the latest turn that ended', () => {
    const answered = [user('first'), agent('Because.', { id: 'a1' }), end('one')]
    const nothing = [user('second'), agent('\n'), end('two')]
    expect(endedEmpty([])).toBe(false)
    expect(endedEmpty([user('first'), thought])).toBe(false)
    expect(endedEmpty(answered)).toBe(false)
    expect(endedEmpty([...answered, ...nothing])).toBe(true)
    expect(endedEmpty([...answered, ...nothing, user('third')])).toBe(true)
    expect(endedEmpty([...answered, user('second'), other('tool'), end('two')])).toBe(false)
  })
})

describe('emptyReplyRetry', () => {
  const turn = (more: Partial<Of<'user'>> = {}) => [user('ask', more), agent('\n'), end()]
  const retry = (entries: ThreadEntry[], session: Partial<SessionView> = {}) =>
    emptyReplyRetry(thread(entries, session), 'end')?.id ?? null

  it('gives the message of the latest turn', () => {
    expect(retry(turn())).toBe('ask')
    expect(retry([...turn(), notice({ severity: 'warning' })])).toBe('ask')
  })

  it('gives none once another message went, or a failure followed', () => {
    expect(retry([...turn(), user('next')])).toBeNull()
    expect(retry([...turn(), notice({ severity: 'error' })])).toBeNull()
  })

  it('gives none for a message the user did not send here', () => {
    expect(retry(turn({ kettu: true }))).toBeNull()
    expect(retry(turn({ from: {} as never }))).toBeNull()
    expect(retry(turn({ channel: {} as never }))).toBeNull()
    expect(retry(turn(), { origin: 'bot_work' })).toBeNull()
    expect(retry(turn(), { origin: 'subagent' })).toBeNull()
  })
})

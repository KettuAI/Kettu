import { describe, expect, it } from 'vitest'
import { parseReplyCard, replyCardFences, replyCardName } from '@shared/reply-cards'
import { approvalDecision, pendingApprovals } from './approvals'
import { readEvents } from './events'

const user = (seq: number, id: string, content: string, more = {}) => ({
  seq,
  event_name: 'message.user',
  created_at: 1_790_000_000 + seq,
  payload: { message_id: id, content, ...more },
})
const agent = (seq: number, id: string, content: string, more = {}) => ({
  seq,
  event_name: 'message.assistant',
  created_at: 1_790_000_000 + seq,
  payload: { message_id: id, content, ...more },
})

describe('readEvents', () => {
  it('orders by sequence, and is working until the answer is whole', () => {
    const asked = [user(1, 'u1', 'Hello', { request_id: 'r1' })]
    expect(readEvents(asked).working).toBe(true)
    const part = agent(2, 'a1', ' Hi', { metadata: '{"streaming":true}' })
    expect(readEvents([part, ...asked])).toMatchObject({
      working: true,
      messages: [
        { kind: 'user', id: 'u1', ref: 'r1' },
        { kind: 'agent', id: 'a1', streaming: true },
      ],
    })
    const whole = agent(2, 'a1', 'Hi there', { status: 'completed' })
    expect(readEvents([...asked, whole])).toMatchObject({
      working: false,
      messages: [{}, { text: 'Hi there', streaming: false, proactive: false }],
    })
  })

  it('does not know whether it works when the question is not in sight', () => {
    expect(readEvents([]).working).toBeNull()
    const own = agent(5, 'a2', 'Your parcel is here', { metadata: { proactive: true } })
    const read = readEvents([own])
    expect(read.working).toBeNull()
    expect(read.messages[0]).toMatchObject({ kind: 'agent', proactive: true })
  })

  it('takes notes on the way for thoughts, and leaves helpers and remarks out', () => {
    const { messages } = readEvents([
      user(1, 'u1', 'Hello'),
      agent(2, 'n1', 'Looking', { message_kind: 'commentary' }),
      agent(3, 'h1', 'From a helper', { stream_lane: 'subagent' }),
      agent(4, 'h2', 'A remark', { reply_to_message_id: 'a0' }),
      agent(5, 'a1', 'Done'),
    ])
    expect(messages.map(({ kind, id }) => [kind, id])).toEqual([
      ['user', 'u1'],
      ['thought', 'n1'],
      ['agent', 'a1'],
    ])
  })

  it('keeps what the assistant wrote by itself, dated as Muse dates it', () => {
    const run = (id: string) => ({ metadata: { root_message_execution_id: id } })
    const at = 1_790_000_000_000
    const { messages, working } = readEvents([
      { ...user(1, 'u1', 'Hello', run('run-1')), created_at: undefined, occurred_at_ms: at },
      // A reply to the run that wrote it, as a scheduled task's is, answers no message.
      {
        ...agent(2, 'p1', 'Your parcel is here', { ...run('run-2'), reply_to_message_id: 'run-2' }),
        created_at: undefined,
        occurred_at_ms: at + 5,
      },
    ])
    expect(working).toBe(true)
    expect(messages).toMatchObject([
      { id: 'u1', at },
      { id: 'p1', at: at + 5, kind: 'agent', proactive: true },
    ])
  })

  it('keeps the files that come after the answer, a video among them', () => {
    const shown = (seq: number, kind: string, data: object) => ({
      seq,
      event_name: 'delta.presentation',
      message_id: `f${seq}`,
      payload: { message_id: `f${seq}`, kind, data },
    })
    const { messages, working } = readEvents([
      user(1, 'u1', 'Make them'),
      agent(2, 'a1', 'Here they are', { status: 'completed' }),
      shown(3, 'file', { file: { path: 'sandbox://workspace/a.txt', mime: 'text/plain' } }),
      shown(4, 'video', { videos: [{ path: 'sandbox://workspace/b.mp4', mime: 'video/mp4' }] }),
      shown(5, 'browser_task', { current_site: 'example.com' }),
      shown(6, 'file', { file: { path: 'sandbox://workspace/../../etc/passwd' } }),
    ])
    expect(working).toBe(false)
    const files = messages.slice(2).map((one) => (one.kind === 'agent' ? [one.id, one.files] : []))
    expect(files).toEqual([
      ['f3', [{ name: 'a.txt', mimeType: 'text/plain', source: 'workspace/a.txt' }]],
      ['f4', [{ name: 'b.mp4', mimeType: 'video/mp4', source: 'workspace/b.mp4' }]],
      ['f6', [{ name: 'file', mimeType: 'application/octet-stream', source: null }]],
    ])
  })

  it('never names a file outside the folder of the assistant', () => {
    const resources = [
      '../../etc/passwd',
      '/etc/passwd',
      'https://other.example/a.png',
      'out/a.png',
    ]
    const { messages } = readEvents([
      agent(1, 'a1', 'Files', { resources: resources.map((path) => ({ path, name: 'n' })) }),
    ])
    const [message] = messages
    const files = message?.kind === 'agent' ? message.files : []
    expect(files.map((file) => file.source)).toEqual([null, 'out/a.png'])
  })

  it('filters subagent and remark delta.presentation events while keeping proactive and thread ones', () => {
    const shown = (seq: number, id: string, file: string, more = {}) => ({
      seq,
      event_name: 'delta.presentation',
      message_id: id,
      payload: {
        message_id: id,
        kind: 'file',
        data: { file: { path: `sandbox://workspace/${file}`, mime: 'text/plain' } },
        ...more,
      },
    })
    const { messages, working } = readEvents([
      user(1, 'u1', 'Work on it'),
      shown(2, 'f-sub1', 'sub1.txt', { stream_lane: 'subagent' }),
      shown(3, 'f-sub2', 'sub2.txt', { transcript_surface: 'subagent' }),
      shown(4, 'f-remark', 'remark.txt', { reply_to_message_id: 'a0' }),
      shown(5, 'f-thread', 'thread.txt', { reply_to_message_id: 'a0', is_thread: true }),
      shown(6, 'f-pro1', 'pro1.txt', {
        reply_to_message_id: 'run-2',
        metadata: { root_message_execution_id: 'run-2' },
      }),
      shown(7, 'f-pro2', 'pro2.txt', {
        reply_to_message_id: 'x',
        metadata: { proactive: true },
      }),
    ])
    // A presentation alone does not settle working in readEvents.
    expect(working).toBe(true)
    expect(
      messages.map((m) =>
        m.kind === 'agent'
          ? { id: m.id, proactive: m.proactive, sources: m.files.map((f) => f.source) }
          : { id: m.id, kind: m.kind },
      ),
    ).toEqual([
      { id: 'u1', kind: 'user' },
      { id: 'f-thread', proactive: false, sources: ['workspace/thread.txt'] },
      { id: 'f-pro1', proactive: true, sources: ['workspace/pro1.txt'] },
      { id: 'f-pro2', proactive: true, sources: ['workspace/pro2.txt'] },
    ])
  })

  it('deduplicates same-source files within a turn while keeping first occurrence, null sources, and later turns', () => {
    const shown = (seq: number, id: string, paths: string[]) => ({
      seq,
      event_name: 'delta.presentation',
      message_id: id,
      payload: {
        message_id: id,
        kind: 'file',
        data: { files: paths.map((p) => ({ path: p, mime: 'text/plain' })) },
      },
    })

    // Turn 1: presentation before assistant with duplicate source + unique source + null sources.
    const { messages, working } = readEvents([
      user(1, 'u1', 'First turn'),
      shown(2, 'p1', ['sandbox://workspace/a.txt', 'sandbox://workspace/../../outside.txt']),
      agent(3, 'a1', 'Here is the file', {
        status: 'completed',
        data: {
          files: [
            { path: 'sandbox://workspace/a.txt', mime: 'text/plain' },
            { path: 'sandbox://workspace/b.txt', mime: 'text/plain' },
            { path: 'sandbox://workspace/../../outside2.txt', mime: 'text/plain' },
          ],
        },
      }),
      // Duplicate presentation after assistant becomes empty and is dropped.
      shown(4, 'p2', ['sandbox://workspace/b.txt']),
      // Turn 2: same source is kept again in a new turn; textless duplicate assistant is dropped
      // but still settles working when completed.
      user(5, 'u2', 'Second turn'),
      shown(6, 'p3', ['sandbox://workspace/a.txt']),
      agent(7, 'a2', '', {
        status: 'completed',
        data: { files: [{ path: 'sandbox://workspace/a.txt', mime: 'text/plain' }] },
      }),
    ])

    expect(working).toBe(false)
    expect(
      messages.map((m) =>
        m.kind === 'agent'
          ? { id: m.id, text: m.text, sources: m.files.map((f) => f.source) }
          : { id: m.id, kind: m.kind },
      ),
    ).toEqual([
      { id: 'u1', kind: 'user' },
      { id: 'p1', text: '', sources: ['workspace/a.txt', null] },
      { id: 'a1', text: 'Here is the file', sources: ['workspace/b.txt', null] },
      { id: 'u2', kind: 'user' },
      { id: 'p3', text: '', sources: ['workspace/a.txt'] },
    ])
  })

  it('does not let filtered subagent presentations consume file sources for main answers', () => {
    const { messages } = readEvents([
      user(1, 'u1', 'Generate report'),
      {
        seq: 2,
        event_name: 'delta.presentation',
        message_id: 'sub-p',
        payload: {
          message_id: 'sub-p',
          stream_lane: 'subagent',
          kind: 'file',
          data: { file: { path: 'sandbox://workspace/report.txt', mime: 'text/plain' } },
        },
      },
      agent(3, 'a1', 'Report ready', {
        status: 'completed',
        data: { files: [{ path: 'sandbox://workspace/report.txt', mime: 'text/plain' }] },
      }),
    ])
    expect(messages).toMatchObject([
      { id: 'u1', kind: 'user' },
      {
        id: 'a1',
        kind: 'agent',
        text: 'Report ready',
        files: [{ source: 'workspace/report.txt' }],
      },
    ])
  })

  it('renders option widgets as literal choice cards and falls back or strips others', () => {
    const content = [
      'Pick (`[[hatch_widget:inline]]`)',
      '',
      '[[hatch_widget:widget-a1b2c3d4e5f6]]',
      '',
      '[[hatch_widget:w-missing]]',
      '',
      '[[hatch_widget:w-card]]',
      '',
      '```text',
      '[[hatch_widget:widget-a1b2c3d4e5f6]]',
      '```',
      '[[hatch_widget:unclosed',
      'arr[i[0]]',
    ].join('\n')
    const widgets = [
      {
        widget_id: 'widget-a1b2c3d4e5f6',
        kind: 'option',
        data: {
          options: [
            'https://one.example',
            'https://two.example',
            '10:00',
            'Plan A: keep',
            '1. First (recommended)',
            '---',
            'A | 1',
            'Use ```code```',
            'Safe\rpick: many\r| Fake |',
          ],
        },
      },
      {
        widget_id: 'w-card',
        kind: 'card',
        data: { options: ['Ignored option'] },
        fallback_text: 'Fallback text',
      },
    ]
    const event = {
      ...agent(1, 'a1', content, { widgets }),
      widgets: [{ widget_id: 'widget-a1b2c3d4e5f6', kind: 'option', data: { options: ['Stale'] } }],
    }
    const { messages } = readEvents([event])
    const md = messages[0]?.kind === 'agent' ? messages[0].text : ''

    expect(md).toContain('Pick (`[[hatch_widget:inline]]`)')
    expect(md).toContain('Fallback text')
    expect(md).not.toContain('Ignored option')
    expect(md).not.toContain('Stale')
    expect(md).not.toContain('[[hatch_widget:w-missing]]')
    expect(md).not.toContain('\n\n\n')
    expect(md).toContain('```text\n[[hatch_widget:widget-a1b2c3d4e5f6]]\n```')
    expect(md).toContain('[[hatch_widget:unclosed\narr[i[0]]')

    const fences = replyCardFences(md.split('\n'))
    expect(fences).toHaveLength(1)
    const card = parseReplyCard(replyCardName(fences[0]!.meta), fences[0]!.source, true)
    expect(card.type).toBe('choice')
    expect(card.set.literal).toBe('true')
    expect(card.rows).toEqual([
      ['https://one.example'],
      ['https://two.example'],
      ['10:00'],
      ['Plan A: keep'],
      ['1. First (recommended)'],
      ['---'],
      ['A | 1'],
      ['Use ```code```'],
      ['Safe pick: many | Fake |'],
    ])
  })

  it('settles working when a completed assistant message contains only a stripped widget token', () => {
    const done = readEvents([
      user(1, 'u1', 'Hello'),
      agent(2, 'a1', '[[hatch_widget:w-missing]]', { status: 'completed' }),
    ])
    expect(done.working).toBe(false)
    expect(done.messages.map((m) => m.id)).toEqual(['u1'])

    const live = readEvents([
      user(1, 'u1', 'Hello'),
      agent(2, 'a1', '[[hatch_widget:w-missing]]', { metadata: { streaming: true } }),
    ])
    expect(live.working).toBe(true)
    expect(live.unshown).toHaveLength(1)
  })

  it('leaves the state of a turn alone when a stripped message came by itself', () => {
    const stream = { metadata: { streaming: true, proactive: true } }
    const own = agent(3, 'p1', '[[hatch_widget:w-missing]]', stream)
    expect(readEvents([own])).toMatchObject({ working: null, unshown: [] })
    const answered = [user(1, 'u1', 'Hello'), agent(2, 'a1', 'Hi', { status: 'completed' })]
    expect(readEvents([...answered, own])).toMatchObject({ working: false, unshown: [] })
  })

  it.each([
    ['a list item', ['- ```text', '  [[hatch_widget:w]]', '  ```']],
    ['further down in a list item', ['1. Run', '', '   ```', '   [[hatch_widget:w]]', '   ```']],
    ['a nested list', ['- a', '  - b', '    ~~~', '    [[hatch_widget:w]]', '    ~~~']],
    ['a quote', ['> ```', '> [[hatch_widget:w]]', '> ```']],
    ['a list item that ends without closing it', ['- ```', '  [[hatch_widget:w]]', '']],
    ['tabs in a list item', ['1. Step', '', '\t\t```', '\t\t[[hatch_widget:w]]', '\t\t```', '']],
    ['a list item behind a tab', ['- a', '\t- ```', '\t  [[hatch_widget:w]]', '\t  ```']],
    [
      'a fence with a deeper one in it',
      ['See', ' ```text', '    ```', '[[hatch_widget:w]]', ' ```'],
    ],
    ['a fence with another space after one', ['```', '```\u00a0', '[[hatch_widget:w]]', '```']],
    ['a fence with a quote in it', ['```', '> a', '[[hatch_widget:w]]', '```']],
    ['a fence that shows a shorter one', ['````', '```', '[[hatch_widget:w]]', '````']],
  ])('keeps a widget shown as code in %s, and draws the one after it', (_, code) => {
    const widgets = [{ widget_id: 'w', kind: 'card', fallback_text: 'Drawn' }]
    const content = [...code, '[[hatch_widget:w]]'].join('\n')
    const { messages } = readEvents([agent(1, 'a1', content, { widgets })])
    expect(messages).toMatchObject([{ text: [...code, 'Drawn'].join('\n') }])
  })

  it('reads options given as objects, past a list that is empty', () => {
    const options = [{ label: 'Keep', value: 'k' }, { value: 'Drop' }]
    const widgets = [{ widget_id: 'w', kind: 'option', data: { options: [] }, options }]
    const { messages } = readEvents([agent(1, 'a1', '[[hatch_widget:w]]', { widgets })])
    expect(messages).toMatchObject([{ text: expect.stringContaining('| Keep |\n| Drop |\n') }])
  })

  it('does not take an indented line of backticks for a fence', () => {
    const widgets = [{ widget_id: 'w', kind: 'card', fallback_text: 'Drawn' }]
    const content = 'Type\n\n    ```\n\n[[hatch_widget:w]]'
    const { messages } = readEvents([agent(1, 'a1', content, { widgets })])
    expect(messages).toMatchObject([{ text: 'Type\n\n    ```\n\nDrawn' }])
  })
})

describe('approvals', () => {
  const mine = (session: string | null): boolean => session === 's1'

  it('lists only what is open in this conversation', () => {
    const answer = {
      approvals: [
        { approval_id: 1, session_id: 's1', method: 'post', url: 'https://a.example/pay' },
        { approval_id: 2, session_id: 's2', url: 'https://b.example' },
        { approval_id: 3, session_id: 's1', status: 'approved' },
        { session_id: 's1' },
      ],
    }
    expect(pendingApprovals(answer, mine)).toMatchObject([
      { id: '1', title: 'POST https://a.example/pay' },
    ])
    expect(pendingApprovals(null, mine)).toEqual([])
  })

  it('sends a refusal for an answer that was never offered', () => {
    expect(approvalDecision('allow_once')).toEqual({ decision: 'allow_once' })
    expect(approvalDecision('allow_everything')).toEqual({ decision: 'reject_once' })
  })
})

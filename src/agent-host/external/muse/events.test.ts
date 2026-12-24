import { describe, expect, it } from 'vitest'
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

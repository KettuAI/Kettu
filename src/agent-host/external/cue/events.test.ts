import { describe, expect, it } from 'vitest'
import { cueAnswer, readCueEvents } from './events'

let at = 1_790_000_000
const event = (type: string, id: string, body: object) => ({
  id,
  type,
  timestamp: at++,
  [type]: body,
})
const status = (agent_status: string, status_detail?: object) =>
  event('status_update', `s${at}`, { agent_status, status_detail })
const waiting = (type: string, more = {}) =>
  status('waiting', {
    waiting_for_event_id: 'w1',
    waiting_for_event_type: type,
    waiting_description: 'Send it',
    ...more,
  })
const read = (...events: ReturnType<typeof event>[]) => readCueEvents(events, new Map())

describe('readCueEvents', () => {
  it('works from the question until it says it stopped', () => {
    const asked = event('user_message', 'u1', { content: 'Hello' })
    const answer = event('assistant_message', 'a1', { content: 'Hi' })
    expect(read(asked, answer).working).toBe(true)
    expect(read(answer, asked, status('stopped'))).toMatchObject({
      working: false,
      messages: [
        { kind: 'user', text: 'Hello' },
        { kind: 'agent', text: 'Hi', proactive: false },
      ],
    })
  })

  it('marks what is said after an answer was over', () => {
    const { messages } = read(
      event('user_message', 'u1', { content: 'Hello' }),
      event('assistant_message', 'a1', { content: 'Hi' }),
      status('stopped'),
      event('assistant_message', 'a2', { content: 'One more thing' }),
    )
    expect(messages.at(-1)).toMatchObject({ id: 'a2', proactive: true })
  })

  it('asks for a yes or a no where that is all the answer takes', () => {
    const types = new Map<string, string>()
    const { asks, working } = readCueEvents([waiting('gmailSendAction')], types)
    expect(working).toBe(true)
    expect(asks[0]?.options.map((one) => one.kind)).toEqual(['allow_once', 'reject_once'])
    expect(types.get('w1')).toBe('gmailSendAction')
    const confirm_input_schema = {
      required: ['accept'],
      properties: { accept: { type: 'boolean' } },
    }
    expect(read(waiting('newAction', { confirm_input_schema })).asks[0]?.options).toHaveLength(2)
  })

  it('offers no answer for what takes more than that', () => {
    const accept = { type: 'boolean' }
    const more = { required: ['accept', 'key'], properties: { accept, key: { type: 'string' } } }
    for (const one of [
      waiting('webdevRequestSecrets'),
      waiting('newAction'),
      waiting('newAction', { confirm_input_schema: more }),
    ]) {
      expect(read(one).asks).toMatchObject([{ id: 'w1', options: [] }])
    }
    expect(read(waiting('messageAskUser')).asks).toEqual([])
  })

  it('no longer asks what was answered in the app', () => {
    expect(read(waiting('gmailSendAction'), status('running')).asks).toEqual([])
  })
})

describe('cueAnswer', () => {
  it('agrees only to the option that says so', () => {
    expect(cueAnswer('gmailSendAction', 'allow_once')).toEqual({ accept: true })
    expect(cueAnswer('gmailSendAction', 'anything')).toEqual({ accept: false })
    expect(cueAnswer('apiHighCreditNotice', 'reject_once')).toEqual({ action: 'reject' })
  })
})

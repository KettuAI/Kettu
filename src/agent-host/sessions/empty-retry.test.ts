import { describe, expect, it, vi } from 'vitest'
import type { SessionStatus, ThreadEntry, UserContent } from '@shared/thread'
import { Sends } from '../sends'
import { EmptyRetry, type EmptyRetryHost } from './empty-retry'
import type { Live } from './live'

const CONTENT: UserContent[] = [
  { type: 'text', text: 'What is in this picture?' },
  {
    type: 'ref',
    ref: {
      kind: 'attachment',
      attachment: {
        id: 'file-1',
        type: 'image',
        name: 'Image 1',
        uri: null,
        mimeType: 'image/png',
        size: 12,
        sent: 'image',
        thumb: null,
        blob: 'a'.repeat(64),
      },
    },
  },
]

function harness(prompt: object = {}, reply = '\n') {
  const entries = [
    { kind: 'user', id: 'ask', content: CONTENT, ...prompt },
    { kind: 'agent', id: 'reply', markdown: reply, attachments: [], streaming: false },
    { kind: 'turn_end', id: 'end', stopReason: 'end_turn', durationMs: 1 },
  ] as ThreadEntry[]
  const session = { origin: 'user', status: 'ready' as SessionStatus }
  const thread = {
    session,
    order: entries.map((entry) => entry.id),
    byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
  }
  const queue = vi.fn<EmptyRetryHost['queue']>(() => Promise.resolve())
  const retry = new EmptyRetry({
    sends: new Sends(null),
    revive: async () => ({ thread }) as unknown as Live,
    queue,
  })
  const run = (requestId?: string) =>
    retry.retry({ sessionId: 's', entryId: 'end', ...(requestId ? { requestId } : {}) })
  return { run, queue, session }
}

describe('EmptyRetry', () => {
  it('sends the message again as it was, with its attachments', async () => {
    const h = harness()
    await h.run()
    expect(h.queue).toHaveBeenCalledTimes(1)
    expect(h.queue.mock.calls[0]!.slice(0, 2)).toEqual(['s', CONTENT])
  })

  it('sends it once for the same request, during it and after it', async () => {
    const h = harness()
    await Promise.all([h.run('op-1'), h.run('op-1')])
    await h.run('op-1')
    expect(h.queue).toHaveBeenCalledTimes(1)
  })

  it('refuses a second one from elsewhere while the first is on its way', async () => {
    const h = harness()
    const sent = await Promise.allSettled([h.run('op-1'), h.run('op-2')])
    expect(sent.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    expect(h.queue).toHaveBeenCalledTimes(1)
  })

  it('sends nothing while the session runs, and can after it', async () => {
    const h = harness()
    h.session.status = 'running'
    await expect(h.run('op-1')).rejects.toMatchObject({ code: 'busy' })
    expect(h.queue).not.toHaveBeenCalled()
    h.session.status = 'closed'
    await h.run('op-1')
    expect(h.queue).toHaveBeenCalledTimes(1)
  })

  it('refuses a turn that got a reply', async () => {
    const h = harness({}, 'A cat.')
    await expect(h.run()).rejects.toMatchObject({ code: 'not_found' })
    expect(h.queue).not.toHaveBeenCalled()
  })

  it('sends what the user wrote where a plugin changed it', async () => {
    const h = harness({ rewritten: { original: 'My own words', by: [] } })
    await h.run()
    expect(h.queue.mock.calls[0]![1]).toEqual([{ type: 'text', text: 'My own words' }, CONTENT[1]])
  })
})

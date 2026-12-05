import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent, SessionSummary } from './agent-host'
import { PatchPacer } from './patch-pacer'

function textBatch(sessionId: string, seq: number, text: string, from?: number): HostEvent {
  return {
    type: 'session.patches',
    batch: {
      sessionId,
      seq,
      ...(from !== undefined ? { from } : {}),
      patches: [{ op: 'entry.appendText', id: 'e:1', text }],
    },
  }
}

describe('PatchPacer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('forwards patches immediately when pace is 0', () => {
    const sent: HostEvent[] = []
    const pacer = new PatchPacer((event) => sent.push(event), { now: () => Date.now() })
    const batch = textBatch('s1', 1, 'hello')
    pacer.enqueue(batch)
    expect(sent).toEqual([batch])
    expect(pacer.hasPending).toBe(false)
  })

  it('coalesces consecutive session patches while paced and passes summary through at once', () => {
    const sent: HostEvent[] = []
    const pacer = new PatchPacer((event) => sent.push(event), { now: () => Date.now() })
    pacer.setPace(1000)

    pacer.enqueue(textBatch('s1', 1, 'Hel'))
    pacer.enqueue(textBatch('s1', 2, 'lo '))
    pacer.enqueue(textBatch('s1', 3, 'world'))

    // session.summary 必须穿透，不被隐藏窗口节拍阻塞。
    const summaryEvent: HostEvent = {
      type: 'session.summary',
      summary: { id: 's1' } as SessionSummary,
    }
    pacer.enqueue(summaryEvent)

    expect(sent).toEqual([summaryEvent])
    expect(pacer.hasPending).toBe(true)

    vi.advanceTimersByTime(1000)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({
      type: 'session.patches',
      batch: {
        sessionId: 's1',
        from: 1,
        seq: 3,
        patches: [{ op: 'entry.appendText', id: 'e:1', text: 'Hello world' }],
      },
    })
    expect(pacer.hasPending).toBe(false)
  })

  it('flushes immediately when pace returns to 0', () => {
    const sent: HostEvent[] = []
    const pacer = new PatchPacer((event) => sent.push(event), { now: () => Date.now() })
    pacer.setPace(2000)

    pacer.enqueue(textBatch('s1', 5, 'a'))
    pacer.enqueue(textBatch('s1', 6, 'b'))
    expect(sent).toHaveLength(0)

    pacer.setPace(0)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toEqual({
      type: 'session.patches',
      batch: {
        sessionId: 's1',
        from: 5,
        seq: 6,
        patches: [{ op: 'entry.appendText', id: 'e:1', text: 'ab' }],
      },
    })
  })

  it('flushes a single session before an RPC reply without flushing unrelated sessions', () => {
    const sent: HostEvent[] = []
    const pacer = new PatchPacer((event) => sent.push(event), { now: () => Date.now() })
    pacer.setPace(2000)

    pacer.enqueue(textBatch('s1', 1, 'one'))
    pacer.enqueue(textBatch('s2', 1, 'two'))
    pacer.flushSession('s1')

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ type: 'session.patches', batch: { sessionId: 's1', seq: 1 } })
    expect(pacer.hasPending).toBe(true)

    vi.advanceTimersByTime(2000)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ type: 'session.patches', batch: { sessionId: 's2', seq: 1 } })
  })

  it('drops buffered patches when session.removed arrives', () => {
    const sent: HostEvent[] = []
    const pacer = new PatchPacer((event) => sent.push(event), { now: () => Date.now() })
    pacer.setPace(2000)

    pacer.enqueue(textBatch('s1', 1, 'gone'))
    pacer.enqueue({ type: 'session.removed', sessionId: 's1' })
    expect(sent).toEqual([{ type: 'session.removed', sessionId: 's1' }])
    expect(pacer.hasPending).toBe(false)

    vi.advanceTimersByTime(5000)
    expect(sent).toHaveLength(1)
  })

  it('flushes early when buffered bytes exceed the guard limit', () => {
    const sent: HostEvent[] = []
    const pacer = new PatchPacer((event) => sent.push(event), {
      maxBufferedBytes: 120,
      now: () => Date.now(),
    })
    pacer.setPace(2000)

    pacer.enqueue(textBatch('s1', 1, 'x'.repeat(100)))
    expect(sent).toHaveLength(1)
    expect(pacer.hasPending).toBe(false)
  })
})

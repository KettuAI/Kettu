import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import {
  cancelPendingSummary,
  enqueueSessionSummary,
  flushFrame,
  registerSummaryFrameHandlers,
  registerThreadFrameFlush,
  scheduleFrameFlush,
} from './frame-batch'

function makeSummary(id: string, status: SessionSummary['status']): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath: '/work/a',
    scratch: false,
    title: id,
    status,
    permissionCount: 0,
    attention: 'none',
    createdAt: 1,
    updatedAt: 1,
    pinnedAt: null,
    archivedAt: null,
    parentId: null,
    origin: 'user',
    branch: null,
    lastTurn: null,
  } as SessionSummary
}

describe('frame-batch', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('commits thread patches strictly before session summaries and turn-ended callbacks in one frame', () => {
    const callbacks: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      callbacks.push(cb)
      return callbacks.length
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    const order: string[] = []
    const byId: Record<string, SessionSummary> = {
      s1: makeSummary('s1', 'running'),
    }

    registerThreadFrameFlush(() => order.push('patches'))
    registerSummaryFrameHandlers(
      (list) => {
        order.push(`summaries:${list.map((s) => `${s.id}:${s.status}`).join(',')}`)
        for (const s of list) byId[s.id] = s
      },
      (id) => byId[id],
    )

    // 先到 summary 再到 patches 也必须在同一帧里严格按「先 patches 后 summary」执行。
    enqueueSessionSummary(makeSummary('s1', 'ready'), (s) => order.push(`ended:${s.id}`))
    scheduleFrameFlush()
    expect(callbacks).toHaveLength(1)
    expect(order).toEqual([])

    callbacks[0]!(16)
    expect(order).toEqual(['patches', 'summaries:s1:ready', 'ended:s1'])
  })

  it('preserves turn-ended detection when running -> ready -> running occurs in the same frame', () => {
    const callbacks: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      callbacks.push(cb)
      return callbacks.length
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    const ended: string[] = []
    const committed: SessionSummary[] = []
    const byId: Record<string, SessionSummary> = {
      s1: makeSummary('s1', 'running'),
    }
    registerThreadFrameFlush(() => {})
    registerSummaryFrameHandlers(
      (list) => committed.push(...list),
      (id) => byId[id],
    )

    enqueueSessionSummary(makeSummary('s1', 'ready'), (s) => ended.push(s.id))
    enqueueSessionSummary(makeSummary('s1', 'running'), (s) => ended.push(s.id))
    flushFrame()

    expect(committed).toHaveLength(1)
    expect(committed[0]!.status).toBe('running')
    expect(ended).toEqual(['s1'])
  })

  it('drops cancelled pending summaries so removed sessions are never resurrected', () => {
    const callbacks: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      callbacks.push(cb)
      return callbacks.length
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    const committed: SessionSummary[] = []
    registerThreadFrameFlush(() => {})
    registerSummaryFrameHandlers(
      (list) => committed.push(...list),
      () => undefined,
    )

    enqueueSessionSummary(makeSummary('s1', 'ready'))
    cancelPendingSummary('s1')
    flushFrame()

    expect(committed).toEqual([])
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { useSessionsStore } from '@renderer/stores/sessions'

const prefersReducedMotionMock = vi.fn(() => false)

vi.mock('@renderer/stores/settings', () => ({
  prefersReducedMotion: () => prefersReducedMotionMock(),
}))

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'codex',
    projectPath: '/tmp/scratch',
    acpSessionId: null,
    status: 'ready',
    title: id,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'user',
    description: null,
    routine: null,
    scratch: true,
    pinnedAt: null,
    archivedAt: null,
    attention: 'none',
    permissionCount: 0,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    ...overrides,
  }
}

describe('rowVariants and dust exit timing', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useSessionsStore.setState({ byId: {}, loaded: true, error: null })
    prefersReducedMotionMock.mockReturnValue(false)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('collapses a dust-marked row with overflow hidden right after its remaining sweep time', async () => {
    const { markDust, rowVariants, unmarkDust } = await import('./row-exit')
    markDust(['s1'], 300)
    vi.advanceTimersByTime(100)

    const variants = rowVariants('s1')
    const exitResolver = variants.exit as () => Record<string, unknown>
    const exit = exitResolver()

    expect(exit.height).toBe(0)
    expect(exit.overflow).toBe('hidden')
    expect(exit.pointerEvents).toBe('none')
    const heightTransition = (exit.transition as { height: { duration: number; delay: number } })
      .height
    expect(heightTransition.duration).toBe(0.2)
    expect(heightTransition.delay).toBeCloseTo(0.2, 2)

    // Restoring on delete failure clears the dust mark and shown restores layout/interactivity.
    unmarkDust(['s1'])
    expect(variants.shown).toMatchObject({
      opacity: 1,
      x: 0,
      y: 0,
      height: 'auto',
      overflow: 'visible',
      pointerEvents: 'auto',
    })
  })

  it('uses quiet collapse with overflow hidden once deleted from the store without dust, and AT_ONCE when still listed', async () => {
    const { rowVariants } = await import('./row-exit')
    const s1 = makeSummary('s-listed')
    useSessionsStore.getState().setAll([s1])

    const listedExit = (rowVariants('s-listed').exit as () => Record<string, unknown>)()
    expect(listedExit).toEqual({ transition: { duration: 0 } })

    const settle = useSessionsStore.getState().deleteNow('s-listed')
    const deletedExit = (rowVariants('s-listed').exit as () => Record<string, unknown>)()
    expect(deletedExit).toMatchObject({
      opacity: 0,
      x: -12,
      height: 0,
      overflow: 'hidden',
      pointerEvents: 'none',
    })
    settle(true)
  })
})

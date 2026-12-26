import { describe, expect, it, vi } from 'vitest'
import { createPluginInstallCoordinator } from './plugin-install-queue'

interface TestPlan {
  token: string
  name: string
}

interface TestContext {
  hostId: string | null
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createHarness(options: { inMarketplace?: boolean } = {}) {
  let inMarketplace = options.inMarketplace ?? true
  const discarded: { hostId: string | null; token: string }[] = []
  const errors: unknown[] = []
  const awayNotices: { tokens: string[]; reason: 'adopted' | 'updated' }[] = []
  let dismissCount = 0

  const coordinator = createPluginInstallCoordinator<TestPlan, TestContext>({
    isInMarketplace: () => inMarketplace,
    discard: (context, token) => {
      discarded.push({ hostId: context.hostId, token })
    },
    onError: (error) => {
      errors.push(error)
    },
    onWaitingAway: (entries, reason) => {
      awayNotices.push({ tokens: entries.map((entry) => entry.plan.token), reason })
    },
    dismissWaitingToast: () => {
      dismissCount += 1
    },
  })

  coordinator.mount()

  return {
    coordinator,
    discarded,
    errors,
    awayNotices,
    dismissCount: () => dismissCount,
    setInMarketplace(next: boolean) {
      inMarketplace = next
    },
  }
}

describe('createPluginInstallCoordinator (#12176)', () => {
  it('opens immediately when in Marketplace and deduplicates concurrent or already-queued reads', async () => {
    const h = createHarness({ inMarketplace: true })
    const busyStates: boolean[] = []
    const inspect = deferred<TestPlan>()
    let inspectCalls = 0

    const first = h.coordinator.start(
      '|kettu:widgets',
      null,
      { hostId: null },
      {
        beginBusy: () => busyStates.push(true),
        endBusy: () => busyStates.push(false),
        inspect: () => {
          inspectCalls += 1
          return inspect.promise
        },
      },
    )

    // A second tap for the same (host, source) while inspecting must not trigger a second read.
    const duplicateWhileReading = await h.coordinator.start(
      '|kettu:widgets',
      null,
      { hostId: null },
      {
        beginBusy: () => busyStates.push(true),
        endBusy: () => busyStates.push(false),
        inspect: async () => {
          inspectCalls += 1
          return { token: 'tok-dup', name: 'Widgets' }
        },
      },
    )
    expect(duplicateWhileReading).toBe(false)
    expect(inspectCalls).toBe(1)

    inspect.resolve({ token: 'tok-1', name: 'Widgets' })
    expect(await first).toBe(true)
    expect(busyStates).toEqual([true, false])
    expect(h.discarded).toEqual([])
    expect(h.awayNotices).toEqual([])
    expect(h.coordinator.getSnapshot().presenting).toBe(true)
    expect(h.coordinator.getSnapshot().queue.entries.map((e) => e.plan.token)).toEqual(['tok-1'])

    // A tap while already queued must not inspect again either.
    const duplicateWhileQueued = await h.coordinator.start(
      '|kettu:widgets',
      null,
      { hostId: null },
      {
        beginBusy: () => busyStates.push(true),
        endBusy: () => busyStates.push(false),
        inspect: async () => {
          inspectCalls += 1
          return { token: 'tok-dup-2', name: 'Widgets' }
        },
      },
    )
    expect(duplicateWhileQueued).toBe(false)
    expect(inspectCalls).toBe(1)
  })

  it('queues without popping over other pages, notifies via away callback, and opens on present() or returning to Marketplace', async () => {
    const h = createHarness({ inMarketplace: false })
    const inspect = deferred<TestPlan>()

    const run = h.coordinator.start(
      '|kettu:widgets',
      null,
      { hostId: null },
      {
        beginBusy: () => {},
        endBusy: () => {},
        inspect: () => inspect.promise,
      },
    )

    inspect.resolve({ token: 'tok-away', name: 'Widgets' })
    expect(await run).toBe(true)
    expect(h.coordinator.getSnapshot().presenting).toBe(false)
    expect(h.awayNotices).toEqual([{ tokens: ['tok-away'], reason: 'adopted' }])
    expect(h.discarded).toEqual([])

    // Clicking "Review" opens the consent card and dismisses the reminder toast.
    const beforeDismiss = h.dismissCount()
    h.coordinator.present()
    expect(h.coordinator.getSnapshot().presenting).toBe(true)
    expect(h.dismissCount()).toBe(beforeDismiss + 1)

    // Canceling closes and discards the staged token.
    h.coordinator.close(h.coordinator.getSnapshot().queue.entries[0]!)
    expect(h.discarded).toEqual([{ hostId: null, token: 'tok-away' }])
    expect(h.coordinator.getSnapshot().queue.entries).toHaveLength(0)
    expect(h.coordinator.getSnapshot().presenting).toBe(false)

    // Returning to Marketplace while another plan waits opens it automatically.
    const second = h.coordinator.start(
      '|kettu:notes',
      null,
      { hostId: null },
      {
        beginBusy: () => {},
        endBusy: () => {},
        inspect: async () => ({ token: 'tok-return', name: 'Notes' }),
      },
    )
    expect(await second).toBe(true)
    expect(h.coordinator.getSnapshot().presenting).toBe(false)

    h.setInMarketplace(true)
    h.coordinator.onViewChange()
    expect(h.coordinator.getSnapshot().presenting).toBe(true)
  })

  it('reports inspection errors regardless of active page and clears busy state', async () => {
    const h = createHarness({ inMarketplace: false })
    const busyStates: boolean[] = []
    const failure = new Error('network timeout')

    const ok = await h.coordinator.start(
      '|kettu:broken',
      null,
      { hostId: null },
      {
        beginBusy: () => busyStates.push(true),
        endBusy: () => busyStates.push(false),
        inspect: async () => {
          throw failure
        },
      },
    )

    expect(ok).toBe(false)
    expect(busyStates).toEqual([true, false])
    expect(h.errors).toEqual([failure])
    expect(h.coordinator.getSnapshot().queue.entries).toHaveLength(0)
  })

  it('keeps multi-computer and multi-plugin queues in order and releases staged tokens on cancel, disconnect, host switch, and unmount', async () => {
    const h = createHarness({ inMarketplace: true })
    const closed: string[] = []

    // Queue plugins across two computers at once.
    expect(
      await h.coordinator.start(
        'mini|kettu:one',
        'mini',
        { hostId: 'mini' },
        {
          beginBusy: () => {},
          endBusy: () => {},
          inspect: async () => ({ token: 'tok-mini-1', name: 'One' }),
          onClose: () => closed.push('tok-mini-1'),
        },
      ),
    ).toBe(true)
    expect(
      await h.coordinator.start(
        'box|kettu:one',
        'box',
        { hostId: 'box' },
        {
          beginBusy: () => {},
          endBusy: () => {},
          inspect: async () => ({ token: 'tok-box-1', name: 'One' }),
          onClose: () => closed.push('tok-box-1'),
        },
      ),
    ).toBe(true)
    expect(
      await h.coordinator.start(
        '|kettu:two',
        null,
        { hostId: null },
        {
          beginBusy: () => {},
          endBusy: () => {},
          inspect: async () => ({ token: 'tok-local-2', name: 'Two' }),
          onClose: () => closed.push('tok-local-2'),
        },
      ),
    ).toBe(true)

    expect(h.coordinator.getSnapshot().queue.entries.map((e) => e.plan.token)).toEqual([
      'tok-mini-1',
      'tok-box-1',
      'tok-local-2',
    ])

    // Disconnecting 'mini' releases only 'mini' and calls its onClose callback.
    h.coordinator.releaseHost('mini')
    expect(h.discarded).toEqual([{ hostId: 'mini', token: 'tok-mini-1' }])
    expect(closed).toEqual(['tok-mini-1'])
    expect(h.coordinator.getSnapshot().queue.entries.map((e) => e.plan.token)).toEqual([
      'tok-box-1',
      'tok-local-2',
    ])

    // Switching to local computer releases 'box' while keeping local.
    h.coordinator.releaseHostsExcept(new Set([null]))
    expect(h.discarded).toEqual([
      { hostId: 'mini', token: 'tok-mini-1' },
      { hostId: 'box', token: 'tok-box-1' },
    ])
    expect(closed).toEqual(['tok-mini-1', 'tok-box-1'])
    expect(h.coordinator.getSnapshot().queue.entries.map((e) => e.plan.token)).toEqual([
      'tok-local-2',
    ])

    // Closing the window (unmount) releases remaining staged token.
    h.coordinator.unmount()
    expect(h.discarded).toEqual([
      { hostId: 'mini', token: 'tok-mini-1' },
      { hostId: 'box', token: 'tok-box-1' },
      { hostId: null, token: 'tok-local-2' },
    ])
    expect(closed).toEqual(['tok-mini-1', 'tok-box-1', 'tok-local-2'])
    expect(h.coordinator.getSnapshot().queue.entries).toHaveLength(0)
  })

  it('discards an in-flight inspection token if the host disconnects, switches away, or window closes before inspect resolves', async () => {
    const h = createHarness({ inMarketplace: true })
    const miniInspect = deferred<TestPlan>()
    const localInspect = deferred<TestPlan>()

    const miniRun = h.coordinator.start(
      'mini|kettu:slow',
      'mini',
      { hostId: 'mini' },
      {
        beginBusy: () => {},
        endBusy: () => {},
        inspect: () => miniInspect.promise,
      },
    )
    const localRun = h.coordinator.start(
      '|kettu:slow-local',
      null,
      { hostId: null },
      {
        beginBusy: () => {},
        endBusy: () => {},
        inspect: () => localInspect.promise,
      },
    )

    // Switching to local invalidates in-flight 'mini' read before it finishes.
    h.coordinator.releaseHostsExcept(new Set([null]))
    miniInspect.resolve({ token: 'tok-mini-late', name: 'Slow' })
    expect(await miniRun).toBe(false)
    expect(h.discarded).toEqual([{ hostId: 'mini', token: 'tok-mini-late' }])

    // Unmounting (window close) invalidates in-flight local read before it finishes.
    h.coordinator.unmount()
    localInspect.resolve({ token: 'tok-local-late', name: 'Slow local' })
    expect(await localRun).toBe(false)
    expect(h.discarded).toEqual([
      { hostId: 'mini', token: 'tok-mini-late' },
      { hostId: null, token: 'tok-local-late' },
    ])
    expect(h.coordinator.getSnapshot().queue.entries).toHaveLength(0)
  })

  it('does not discard an entry whose install RPC is currently in flight', async () => {
    const h = createHarness({ inMarketplace: true })
    const onClose = vi.fn()
    await h.coordinator.start(
      '|kettu:active',
      null,
      { hostId: null },
      {
        beginBusy: () => {},
        endBusy: () => {},
        inspect: async () => ({ token: 'tok-active', name: 'Active' }),
        onClose,
      },
    )
    const head = h.coordinator.getSnapshot().queue.entries[0]!
    h.coordinator.setInFlight(head, true)

    h.coordinator.releaseHostsExcept(new Set(['mini']))
    expect(h.discarded).toEqual([])
    expect(onClose).not.toHaveBeenCalled()

    // Once settled and closed, still never discarded.
    h.coordinator.markSettled(head)
    h.coordinator.setInFlight(head, false)
    h.coordinator.close(head)
    expect(h.discarded).toEqual([])
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

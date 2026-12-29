import { describe, expect, it, vi } from 'vitest'
import { prepareSlotForRemoval, releaseSlotRemoval, trackAccountRefresh } from './prepare-remove'
import type { Slot } from './slot'

function fakeSlot(): Slot {
  return {
    id: 'codebuddy~agent',
    removing: false,
    accountRefreshRuns: new Set(),
    limitsRun: null,
    optionsRun: null,
    firstOptionsRun: null,
    providersRun: null,
    balanceRun: null,
    claudeAuthStatusRun: null,
    grokIdentityRun: null,
    resetsRun: null,
    resetsRetry: null,
    launched: null,
    starting: null,
    stopping: null,
  } as unknown as Slot
}

describe('prepareSlotForRemoval (#12892)', () => {
  it('marks slot removing, stops process, cancels refreshes, awaits in-flight account/limits reads, and releases on failure', async () => {
    const slot = fakeSlot()
    const order: string[] = []

    let finishAccount!: () => void
    const accountRun = new Promise<void>((resolve) => {
      finishAccount = resolve
    })
    const tracked = trackAccountRefresh(slot, accountRun)

    let finishLimits!: () => void
    slot.limitsRun = new Promise<void>((resolve) => {
      finishLimits = resolve
    })

    const stopProcess = vi.fn(async () => {
      order.push('stopProcess')
      expect(slot.removing).toBe(true)
      // Stopping the process aborts in-flight RPCs so account/limits reads settle.
      finishAccount()
      finishLimits()
    })
    const cancelAgyLogin = vi.fn(() => {
      order.push('cancelAgyLogin')
    })
    const cancelAntigravityUsage = vi.fn(async () => {
      order.push('cancelAntigravityUsage')
    })

    await prepareSlotForRemoval({ cancelAgyLogin, stopProcess, cancelAntigravityUsage }, slot)
    await tracked

    expect(slot.removing).toBe(true)
    expect(slot.accountRefreshRuns.size).toBe(0)
    expect(cancelAgyLogin).toHaveBeenCalledWith('codebuddy~agent')
    expect(stopProcess).toHaveBeenCalledTimes(1)
    expect(cancelAntigravityUsage).toHaveBeenCalledWith(slot)
    expect(order[0]).toBe('cancelAgyLogin')

    releaseSlotRemoval(slot)
    expect(slot.removing).toBe(false)
    // Releasing mid-flight skips the post-settle stop; release=true clears removing on finish.
    const { promise, resolve } = Promise.withResolvers<void>()
    slot.limitsRun = promise
    const deps = { cancelAgyLogin, stopProcess, cancelAntigravityUsage }
    const pending = prepareSlotForRemoval(deps, slot)
    await new Promise((r) => setTimeout(r, 0))
    releaseSlotRemoval(slot)
    slot.starting = {} as never
    resolve()
    await pending
    expect(stopProcess).toHaveBeenCalledTimes(2)
    await prepareSlotForRemoval({ ...deps, release: true }, slot)
    expect(slot.removing).toBe(false)
  })
})

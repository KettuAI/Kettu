import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  powerSaveBlocker: {
    start: vi.fn(),
    stop: vi.fn(),
    isStarted: vi.fn(() => true),
  },
}))

import { IdleSleepBlocker, type PowerSaveBackend } from './power-save'

function fakeBackend() {
  let nextId = 1
  const active = new Set<number>()
  const start = vi.fn<PowerSaveBackend['start']>(() => {
    const id = nextId++
    active.add(id)
    return id
  })
  const stop = vi.fn((id: number) => {
    active.delete(id)
  })
  const isStarted = vi.fn((id: number) => active.has(id))
  const backend: PowerSaveBackend = { start, stop, isStarted }
  return { backend, start, stop, isStarted, active }
}

describe('IdleSleepBlocker (#3040)', () => {
  it('stays inactive by default and while remote access is disabled', () => {
    const fake = fakeBackend()
    const blocker = new IdleSleepBlocker({
      backend: fake.backend,
      remoteEnabled: false,
      remotePreventSleep: 'always',
      onBattery: false,
    })

    expect(blocker.isBlocking()).toBe(false)
    expect(fake.start).not.toHaveBeenCalled()

    blocker.setRemote(false, 'ac')
    blocker.setOnBattery(true)
    blocker.setOnBattery(false)
    expect(blocker.isBlocking()).toBe(false)
    expect(fake.start).not.toHaveBeenCalled()
  })

  it('blocks idle sleep only on AC power in "ac" mode and responds to on-battery / on-ac changes', () => {
    const fake = fakeBackend()
    const blocker = new IdleSleepBlocker({
      backend: fake.backend,
      remoteEnabled: true,
      remotePreventSleep: 'ac',
      onBattery: false,
    })

    expect(blocker.isBlocking()).toBe(true)
    expect(fake.start).toHaveBeenCalledTimes(1)
    expect(fake.start).toHaveBeenCalledWith('prevent-app-suspension')

    // Unplugging power releases the blocker immediately.
    blocker.setOnBattery(true)
    expect(blocker.isBlocking()).toBe(false)
    expect(fake.stop).toHaveBeenCalledTimes(1)
    expect(fake.stop).toHaveBeenCalledWith(1)

    // Plugging back in reacquires the blocker.
    blocker.setOnBattery(false)
    expect(blocker.isBlocking()).toBe(true)
    expect(fake.start).toHaveBeenCalledTimes(2)

    // Turning off remote access releases the blocker.
    blocker.setRemote(false, 'ac')
    expect(blocker.isBlocking()).toBe(false)
    expect(fake.stop).toHaveBeenCalledTimes(2)
    expect(fake.stop).toHaveBeenCalledWith(2)
  })

  it('blocks idle sleep on both AC and battery in "always" mode while remote access is enabled', () => {
    const fake = fakeBackend()
    const blocker = new IdleSleepBlocker({
      backend: fake.backend,
      remoteEnabled: true,
      remotePreventSleep: 'always',
      onBattery: true,
    })

    expect(blocker.isBlocking()).toBe(true)
    expect(fake.start).toHaveBeenCalledTimes(1)

    blocker.setOnBattery(false)
    blocker.setOnBattery(true)
    expect(blocker.isBlocking()).toBe(true)
    expect(fake.start).toHaveBeenCalledTimes(1)
    expect(fake.stop).not.toHaveBeenCalled()

    // Switching mode to off releases it.
    blocker.setRemote(true, 'off')
    expect(blocker.isBlocking()).toBe(false)
    expect(fake.stop).toHaveBeenCalledTimes(1)
  })

  it('coordinates routines and remote access under one assertion without releasing each other', () => {
    const fake = fakeBackend()
    const blocker = new IdleSleepBlocker({
      backend: fake.backend,
      remoteEnabled: true,
      remotePreventSleep: 'ac',
      onBattery: false,
    })

    expect(fake.start).toHaveBeenCalledTimes(1)

    // Routine starts while remote already holds the blocker: no duplicate start.
    blocker.setRoutinesWorking(true)
    expect(fake.start).toHaveBeenCalledTimes(1)
    expect(blocker.isBlocking()).toBe(true)

    // Routine ends while remote still needs awake: must stay held.
    blocker.setRoutinesWorking(false)
    expect(fake.stop).not.toHaveBeenCalled()
    expect(blocker.isBlocking()).toBe(true)

    // Routine starts again, then laptop switches to battery and remote turns off:
    // blocker stays held until the routine also finishes.
    blocker.setRoutinesWorking(true)
    blocker.setOnBattery(true)
    blocker.setRemote(false, 'ac')
    expect(fake.stop).not.toHaveBeenCalled()
    expect(blocker.isBlocking()).toBe(true)

    blocker.setRoutinesWorking(false)
    expect(fake.stop).toHaveBeenCalledTimes(1)
    expect(blocker.isBlocking()).toBe(false)
  })

  it('releases the assertion on dispose and ignores subsequent updates', () => {
    const fake = fakeBackend()
    const blocker = new IdleSleepBlocker({
      backend: fake.backend,
      remoteEnabled: true,
      remotePreventSleep: 'always',
      onBattery: false,
    })

    expect(blocker.isBlocking()).toBe(true)
    blocker.dispose()
    expect(blocker.isBlocking()).toBe(false)
    expect(fake.stop).toHaveBeenCalledTimes(1)

    // Subsequent events during shutdown must not start a new blocker.
    blocker.setRoutinesWorking(true)
    blocker.setRemote(true, 'always')
    blocker.setOnBattery(false)
    blocker.dispose()
    expect(fake.start).toHaveBeenCalledTimes(1)
    expect(fake.stop).toHaveBeenCalledTimes(1)
  })
})

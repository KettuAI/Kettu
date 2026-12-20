import { describe, expect, it, vi } from 'vitest'
import type { DeviceInfo } from './device-host'
import {
  beginSessionDeviceMove,
  beginSessionDeviceOpen,
  canRecordDeviceVideo,
  canTakeDeviceScreenshot,
  completeSessionDeviceOpen,
  DeviceAppearanceController,
  finishSessionDeviceOpen,
  selectSessionDevice,
  STILL_ERROR_THRESHOLD,
  StillScreenController,
  upsertDeviceInfo,
  type DeviceSelectionState,
} from './device-pane-state'

function makeDevice(overrides: Partial<DeviceInfo> & Pick<DeviceInfo, 'id' | 'name'>): DeviceInfo {
  return {
    platform: 'ios',
    kind: 'simulator',
    osVersion: '18.2',
    model: 'iPhone 16',
    state: 'booted',
    connection: null,
    sessionId: 's1',
    operator: null,
    problems: [],
    input: true,
    bootedByHost: false,
    ...overrides,
  }
}

function makeSelectionState(overrides: Partial<DeviceSelectionState> = {}): DeviceSelectionState {
  return {
    devices: [],
    selected: {},
    selectionVersion: {},
    opening: {},
    openingToken: {},
    ...overrides,
  }
}

describe('Device selection and boot focus guard (#7186)', () => {
  it('updates A to booted without stealing focus back from manually selected B', () => {
    const devA = makeDevice({ id: 'ios-sim:A', name: 'iPhone A', state: 'shutdown' })
    const devB = makeDevice({ id: 'ios-sim:B', name: 'iPhone B', state: 'booted' })
    let state = makeSelectionState({
      devices: [devA, devB],
      selected: { s1: devA.id },
    })

    // 1. User clicks Start on A.
    const started = beginSessionDeviceOpen(state, 's1', devA.id)
    state = { ...state, ...started.patch }
    expect(state.opening.s1).toBe(devA.id)

    // 2. While A is booting, user manually clicks already-running B.
    state = { ...state, ...selectSessionDevice(state, 's1', devB.id) }
    expect(state.selected.s1).toBe(devB.id)

    // 3. A finishes booting.
    const bootedA = { ...devA, state: 'booted' as const, bootedByHost: true }
    state = {
      ...state,
      ...completeSessionDeviceOpen(state, 's1', devA.id, bootedA, started.startVersion),
    }
    const finished = finishSessionDeviceOpen(state, 's1', started.token)
    if (finished) state = { ...state, ...finished }

    // A's status updates to booted, opening clears, and focus remains on B.
    expect(state.selected.s1).toBe(devB.id)
    expect(state.opening.s1).toBeUndefined()
    expect(state.devices.find((d) => d.id === devA.id)?.state).toBe('booted')
    expect(state.devices.find((d) => d.id === devA.id)?.bootedByHost).toBe(true)
  })

  it('selects A on boot completion when the user did not switch away', () => {
    const devA = makeDevice({ id: 'ios-sim:A', name: 'iPhone A', state: 'shutdown' })
    const devB = makeDevice({ id: 'ios-sim:B', name: 'iPhone B', state: 'booted' })
    let state = makeSelectionState({
      devices: [devA, devB],
      selected: { s1: devB.id },
    })

    // User chooses to open/boot A from the add menu and waits without clicking another tab.
    const started = beginSessionDeviceOpen(state, 's1', devA.id)
    state = { ...state, ...started.patch }

    const bootedA = { ...devA, state: 'booted' as const }
    state = {
      ...state,
      ...completeSessionDeviceOpen(state, 's1', devA.id, bootedA, started.startVersion),
    }
    expect(state.selected.s1).toBe(devA.id)
    expect(state.devices.find((d) => d.id === devA.id)?.state).toBe('booted')

    // Switching to B afterward keeps B selected.
    state = { ...state, ...selectSessionDevice(state, 's1', devB.id) }
    expect(state.selected.s1).toBe(devB.id)
  })

  it('keeps focus on B if the user re-clicks B while adding shutdown A', () => {
    const devA = makeDevice({
      id: 'ios-sim:A',
      name: 'iPhone A',
      state: 'shutdown',
      sessionId: null,
    })
    const devB = makeDevice({ id: 'ios-sim:B', name: 'iPhone B', state: 'booted' })
    let state = makeSelectionState({
      devices: [devA, devB],
      selected: { s1: devB.id },
    })

    const started = beginSessionDeviceOpen(state, 's1', devA.id)
    state = { ...state, ...started.patch }

    // User clicks B's tab again to stay on B while A boots in the background.
    state = { ...state, ...selectSessionDevice(state, 's1', devB.id) }

    const bootedA = { ...devA, state: 'booted' as const, sessionId: 's1' }
    state = {
      ...state,
      ...completeSessionDeviceOpen(state, 's1', devA.id, bootedA, started.startVersion),
    }

    expect(state.selected.s1).toBe(devB.id)
    expect(state.devices.find((d) => d.id === devA.id)?.sessionId).toBe('s1')
    expect(state.devices.find((d) => d.id === devA.id)?.state).toBe('booted')
  })

  it('remaps an AVD id to its booted emulator serial only when appropriate', () => {
    const avd = makeDevice({
      id: 'avd:Pixel_8',
      name: 'Pixel 8',
      platform: 'android',
      kind: 'emulator',
      state: 'shutdown',
    })
    const devB = makeDevice({ id: 'ios-sim:B', name: 'iPhone B', state: 'booted' })
    const bootedAvd = makeDevice({
      id: 'android:emulator-5554',
      name: 'Pixel 8',
      platform: 'android',
      kind: 'emulator',
      state: 'booted',
    })

    // Case 1: User stays on B -> focus stays on B, AVD entry updates to booted serial.
    let state1 = makeSelectionState({ devices: [avd, devB], selected: { s1: avd.id } })
    const s1Open = beginSessionDeviceOpen(state1, 's1', avd.id)
    state1 = { ...state1, ...s1Open.patch }
    state1 = { ...state1, ...selectSessionDevice(state1, 's1', devB.id) }
    state1 = {
      ...state1,
      ...completeSessionDeviceOpen(state1, 's1', avd.id, bootedAvd, s1Open.startVersion),
    }
    expect(state1.selected.s1).toBe(devB.id)
    expect(state1.devices.map((d) => d.id)).toEqual(['android:emulator-5554', devB.id])

    // Case 2: User switches to B then switches back to the booting AVD -> remaps to booted serial.
    let state2 = makeSelectionState({ devices: [avd, devB], selected: { s1: avd.id } })
    const s2Open = beginSessionDeviceOpen(state2, 's1', avd.id)
    state2 = { ...state2, ...s2Open.patch }
    state2 = { ...state2, ...selectSessionDevice(state2, 's1', devB.id) }
    state2 = { ...state2, ...selectSessionDevice(state2, 's1', avd.id) }
    state2 = {
      ...state2,
      ...completeSessionDeviceOpen(state2, 's1', avd.id, bootedAvd, s2Open.startVersion),
    }
    expect(state2.selected.s1).toBe('android:emulator-5554')
  })

  it('prevents an older boot from clearing a newer concurrent boot opening token or stealing focus', () => {
    const devA = makeDevice({ id: 'ios-sim:A', name: 'iPhone A', state: 'shutdown' })
    const devC = makeDevice({ id: 'ios-sim:C', name: 'iPhone C', state: 'shutdown' })
    let state = makeSelectionState({
      devices: [devA, devC],
      selected: { s1: devA.id },
    })

    const openA = beginSessionDeviceOpen(state, 's1', devA.id)
    state = { ...state, ...openA.patch }

    state = { ...state, ...selectSessionDevice(state, 's1', devC.id) }
    const openC = beginSessionDeviceOpen(state, 's1', devC.id)
    state = { ...state, ...openC.patch }
    expect(state.opening.s1).toBe(devC.id)

    // A completes first: must not steal focus from C or clear C's opening state.
    state = {
      ...state,
      ...completeSessionDeviceOpen(
        state,
        's1',
        devA.id,
        { ...devA, state: 'booted' },
        openA.startVersion,
      ),
    }
    expect(finishSessionDeviceOpen(state, 's1', openA.token)).toBeNull()
    expect(state.selected.s1).toBe(devC.id)
    expect(state.opening.s1).toBe(devC.id)

    // C completes second: selects C and clears opening cleanly.
    state = {
      ...state,
      ...completeSessionDeviceOpen(
        state,
        's1',
        devC.id,
        { ...devC, state: 'booted' },
        openC.startVersion,
      ),
    }
    const finishC = finishSessionDeviceOpen(state, 's1', openC.token)
    expect(finishC).not.toBeNull()
    if (finishC) state = { ...state, ...finishC }
    expect(state.selected.s1).toBe(devC.id)
    expect(state.opening.s1).toBeUndefined()
  })

  it('isolates selection versions across independent sessions and guards moveDevice', () => {
    const devA = makeDevice({ id: 'ios-sim:A', name: 'iPhone A', state: 'shutdown' })
    const devB = makeDevice({ id: 'ios-sim:B', name: 'iPhone B', state: 'booted' })
    const devS2 = makeDevice({
      id: 'ios-sim:S2',
      name: 'iPhone S2',
      state: 'booted',
      sessionId: 's2',
    })
    let state = makeSelectionState({
      devices: [devA, devB, devS2],
      selected: { s1: devB.id, s2: devS2.id },
    })

    // Booting in s1 is unaffected by manual switches in s2.
    const openA = beginSessionDeviceOpen(state, 's1', devA.id)
    state = { ...state, ...openA.patch }
    state = { ...state, ...selectSessionDevice(state, 's2', devS2.id) }
    state = {
      ...state,
      ...completeSessionDeviceOpen(
        state,
        's1',
        devA.id,
        { ...devA, state: 'booted' },
        openA.startVersion,
      ),
    }
    expect(state.selected.s1).toBe(devA.id)

    // Moving devS2 into s1 does not steal focus if the user switched back to B first.
    const move = beginSessionDeviceMove(state, 's1')
    state = { ...state, ...move.patch }
    state = { ...state, ...selectSessionDevice(state, 's1', devB.id) }
    const movedS2 = { ...devS2, sessionId: 's1' }
    state = {
      ...state,
      ...completeSessionDeviceOpen(state, 's1', devS2.id, movedS2, move.startVersion),
    }
    expect(state.selected.s1).toBe(devB.id)
    expect(state.devices.find((d) => d.id === devS2.id)?.sessionId).toBe('s1')
  })

  it('upsertDeviceInfo deduplicates AVD placeholders and appends unseen devices', () => {
    const avd = makeDevice({ id: 'avd:Pixel', name: 'Pixel', state: 'shutdown' })
    const existingBooted = makeDevice({
      id: 'android:emulator-5554',
      name: 'Pixel',
      state: 'booting',
    })
    const updatedBooted = { ...existingBooted, state: 'booted' as const }

    const deduped = upsertDeviceInfo([avd, existingBooted], avd.id, updatedBooted)
    expect(deduped).toEqual([updatedBooted])

    const newcomer = makeDevice({ id: 'ios-sim:NEW', name: 'New' })
    expect(upsertDeviceInfo([updatedBooted], newcomer.id, newcomer)).toEqual([
      updatedBooted,
      newcomer,
    ])
  })
})

describe('Device appearance menu controller (#7187)', () => {
  it('ignores a late appearance query from device A after switching to device B', () => {
    const ctrl = new DeviceAppearanceController({ deviceId: 'A', sessionId: 's1', running: true })
    ctrl.activate()

    // Open A's menu and leave query A pending.
    const queryA = ctrl.onMenuOpenChange(true).token
    expect(queryA).not.toBeNull()

    // Close A's menu, switch to B, and open B's menu.
    ctrl.onMenuOpenChange(false)
    expect(ctrl.syncTarget({ deviceId: 'B', sessionId: 's1', running: true })).toBe(true)
    const queryB = ctrl.onMenuOpenChange(true).token
    expect(queryB).not.toBeNull()

    // B's dark appearance arrives first.
    expect(ctrl.resolveQuery(queryB!, 'dark')).toBe(true)
    expect(ctrl.current()).toBe('dark')

    // A's delayed light appearance arrives later -> must be ignored.
    expect(ctrl.resolveQuery(queryA!, 'light')).toBe(false)
    expect(ctrl.current()).toBe('dark')
  })

  it('ignores stale queries when switching devices directly without closing the menu first', () => {
    const ctrl = new DeviceAppearanceController({ deviceId: 'A', sessionId: 's1', running: true })
    ctrl.activate()

    const queryA = ctrl.onMenuOpenChange(true).token!
    ctrl.syncTarget({ deviceId: 'B', sessionId: 's1', running: true })
    const queryB = ctrl.onMenuOpenChange(true).token!

    expect(ctrl.resolveQuery(queryB, 'dark')).toBe(true)
    expect(ctrl.rejectQuery(queryA)).toBe(false)
    expect(ctrl.resolveQuery(queryA, 'light')).toBe(false)
    expect(ctrl.current()).toBe('dark')
  })

  it('ignores older query resolutions and rejections after reopening the same device menu', () => {
    const ctrl = new DeviceAppearanceController({ deviceId: 'A', sessionId: 's1', running: true })
    ctrl.activate()

    const firstQuery = ctrl.onMenuOpenChange(true).token!
    ctrl.onMenuOpenChange(false)
    const secondQuery = ctrl.onMenuOpenChange(true).token!

    expect(ctrl.resolveQuery(secondQuery, 'dark')).toBe(true)
    expect(ctrl.current()).toBe('dark')

    // Late resolution or failure from the first menu open is discarded.
    expect(ctrl.resolveQuery(firstQuery, 'light')).toBe(false)
    expect(ctrl.rejectQuery(firstQuery)).toBe(false)
    expect(ctrl.current()).toBe('dark')
  })

  it('guards setAppearance failure rollbacks by device and operation epoch', () => {
    const ctrl = new DeviceAppearanceController({ deviceId: 'A', sessionId: 's1', running: true })
    ctrl.activate()

    const queryA = ctrl.onMenuOpenChange(true).token!
    ctrl.resolveQuery(queryA, 'light')

    // Start optimistic dark update on A.
    const setOnA = ctrl.beginSet('dark')
    expect(setOnA).not.toBeNull()
    expect(ctrl.current()).toBe('dark')

    // Switch to B and load B's dark appearance before A's setAppearance rejects.
    ctrl.syncTarget({ deviceId: 'B', sessionId: 's1', running: true })
    const queryB = ctrl.onMenuOpenChange(true).token!
    ctrl.resolveQuery(queryB, 'dark')

    // A's rollback must NOT overwrite B's dark checkmark with A's previous 'light'.
    expect(ctrl.rollbackSet(setOnA!)).toBe(false)
    expect(ctrl.current()).toBe('dark')
  })

  it('prevents an older failed toggle from rolling back a newer toggle on the same device', () => {
    const ctrl = new DeviceAppearanceController({ deviceId: 'A', sessionId: 's1', running: true })
    ctrl.activate()

    const queryA = ctrl.onMenuOpenChange(true).token!
    ctrl.resolveQuery(queryA, 'light')

    const toggle1 = ctrl.beginSet('dark')!
    const toggle2 = ctrl.beginSet('light')!
    expect(ctrl.current()).toBe('light')

    // First toggle fails late -> ignored because toggle2 superseded it.
    expect(ctrl.rollbackSet(toggle1)).toBe(false)
    expect(ctrl.current()).toBe('light')

    // Second toggle fails -> rolls back cleanly to its previous value ('dark').
    expect(ctrl.rollbackSet(toggle2)).toBe(true)
    expect(ctrl.current()).toBe('dark')
  })

  it('handles non-running targets, menu close invalidation, and StrictMode activate/dispose', () => {
    const ctrl = new DeviceAppearanceController({ deviceId: 'A', sessionId: 's1', running: false })
    ctrl.activate()
    expect(ctrl.current()).toBeNull()
    expect(ctrl.onMenuOpenChange(true).token).toBeNull()
    expect(ctrl.beginSet('dark')).toBeNull()

    // Device starts running -> queryable again.
    expect(ctrl.syncTarget({ deviceId: 'A', sessionId: 's1', running: true })).toBe(true)
    const q1 = ctrl.onMenuOpenChange(true).token!
    // Device shuts down while query is in flight -> resets to null and discards q1.
    expect(ctrl.syncTarget({ deviceId: 'A', sessionId: 's1', running: false })).toBe(true)
    expect(ctrl.current()).toBeNull()
    expect(ctrl.resolveQuery(q1, 'light')).toBe(false)

    // StrictMode dispose -> activate invalidates pre-dispose token but allows new queries.
    ctrl.syncTarget({ deviceId: 'A', sessionId: 's1', running: true })
    const beforeDispose = ctrl.onMenuOpenChange(true).token!
    ctrl.dispose()
    expect(ctrl.resolveQuery(beforeDispose, 'light')).toBe(false)
    expect(ctrl.onMenuOpenChange(true).token).toBeNull()

    ctrl.activate()
    expect(ctrl.resolveQuery(beforeDispose, 'light')).toBe(false)
    const afterActivate = ctrl.onMenuOpenChange(true).token!
    expect(ctrl.resolveQuery(afterActivate, 'dark')).toBe(true)
    expect(ctrl.current()).toBe('dark')
  })
})

describe('Web 1fps screenshot fallback frame ordering (#7188)', () => {
  it('discards an older slow screenshot that resolves after a newer frame has drawn', () => {
    const ctrl = new StillScreenController({ deviceId: 'ios-sim:A', sessionId: 's1' })
    let canvasWidth = 0

    // Frame #1 (11px) starts first, frame #2 (22px) starts second.
    expect(canvasWidth).toBe(0)
    const req1 = ctrl.beginRequest()!
    const req2 = ctrl.beginRequest()!

    // Frame #2 arrives and draws first -> canvas width becomes 22.
    expect(ctrl.canApplyFrame(req2)).toBe(true)
    canvasWidth = 22
    const drawn2 = ctrl.commitDrawn(req2)
    expect(drawn2.accepted).toBe(true)
    expect(drawn2.snapshot).toEqual({
      state: 'ready',
      error: null,
      drawn: true,
      mode: 'screenshot',
    })

    // Frame #1 arrives late -> rejected before decode and before draw; canvas stays 22px.
    expect(ctrl.canApplyFrame(req1)).toBe(false)
    expect(ctrl.commitDrawn(req1).accepted).toBe(false)
    expect(canvasWidth).toBe(22)
  })

  it('closes stale decoded bitmaps without drawing when decode finishes out of order', async () => {
    const ctrl = new StillScreenController({ deviceId: 'ios-sim:A', sessionId: 's1' })
    const drawnWidths: number[] = []
    const closedBitmaps: string[] = []

    const decodeResolvers: Record<string, (bitmap: { width: number; close: () => void }) => void> =
      {}
    const decode = (label: string) =>
      new Promise<{ width: number; close: () => void }>((resolve) => {
        decodeResolvers[label] = resolve
      })

    const runStill = async (label: string): Promise<void> => {
      const token = ctrl.beginRequest()!
      if (!ctrl.canApplyFrame(token)) return
      const bitmap = await decode(label)
      try {
        if (!ctrl.canApplyFrame(token)) return
        drawnWidths.push(bitmap.width)
        ctrl.commitDrawn(token)
      } finally {
        bitmap.close()
      }
    }

    // Both requests enter async decode before either finishes.
    const p1 = runStill('old-11')
    const p2 = runStill('new-22')

    // Newer bitmap decodes first.
    decodeResolvers['new-22']({
      width: 22,
      close: () => closedBitmaps.push('new-22'),
    })
    await p2
    expect(drawnWidths).toEqual([22])

    // Older bitmap finishes decoding afterward -> closed cleanly without drawing.
    decodeResolvers['old-11']({
      width: 11,
      close: () => closedBitmaps.push('old-11'),
    })
    await p1

    expect(drawnWidths).toEqual([22])
    expect(closedBitmaps).toEqual(['new-22', 'old-11'])
  })

  it('discards in-flight screenshots after device switch, retry, or dispose', () => {
    const ctrl = new StillScreenController({ deviceId: 'ios-sim:A', sessionId: 's1' })
    const fromA = ctrl.beginRequest()!

    ctrl.resetTarget('ios-sim:B', 's1')
    expect(ctrl.canApplyFrame(fromA)).toBe(false)
    expect(ctrl.commitDrawn(fromA).accepted).toBe(false)

    const fromB = ctrl.beginRequest()!
    ctrl.retry({ keepDrawn: false })
    expect(ctrl.canApplyFrame(fromB)).toBe(false)

    const afterRetry = ctrl.beginRequest()!
    ctrl.dispose()
    expect(ctrl.canApplyFrame(afterRetry)).toBe(false)
    expect(ctrl.beginRequest()).toBeNull()
  })
})

describe('Web screenshot fallback error state and capture capabilities (#7189)', () => {
  it('enters error state with retry after 3 consecutive generic errors and recovers to ready on next draw', () => {
    const ctrl = new StillScreenController({ deviceId: 'ios-sim:A', sessionId: 's1' })
    expect(STILL_ERROR_THRESHOLD).toBe(3)

    // Initial waiting state: neither screenshot nor recording is enabled.
    expect(ctrl.snapshot()).toEqual({
      state: 'starting',
      error: null,
      drawn: false,
      mode: 'screenshot',
    })
    expect(canTakeDeviceScreenshot(true, ctrl.snapshot())).toBe(false)
    expect(canRecordDeviceVideo(true, ctrl.snapshot(), true)).toBe(false)

    // First two generic failures remain waiting.
    const f1 = ctrl.recordFailure(ctrl.beginRequest()!, 'Read error 1')
    expect(f1.stopPolling).toBe(false)
    expect(f1.snapshot).toEqual({
      state: 'starting',
      error: null,
      drawn: false,
      mode: 'screenshot',
    })

    const f2 = ctrl.recordFailure(ctrl.beginRequest()!, 'Read error 2')
    expect(f2.stopPolling).toBe(false)
    expect(f2.snapshot.state).toBe('starting')
    expect(f2.snapshot.error).toBeNull()

    // Third consecutive generic failure surfaces error message and stops polling.
    const f3 = ctrl.recordFailure(ctrl.beginRequest()!, 'Read error 3')
    expect(f3.accepted).toBe(true)
    expect(f3.stopPolling).toBe(true)
    expect(f3.snapshot).toEqual({
      state: 'error',
      error: 'Read error 3',
      drawn: false,
      mode: 'screenshot',
    })
    expect(canTakeDeviceScreenshot(true, f3.snapshot)).toBe(false)

    // User clicks Retry -> resets to starting, next valid PNG draws and enables Screenshot only.
    const retried = ctrl.retry({ keepDrawn: false })
    expect(retried).toEqual({
      state: 'starting',
      error: null,
      drawn: false,
      mode: 'screenshot',
    })

    const ok = ctrl.commitDrawn(ctrl.beginRequest()!)
    expect(ok.accepted).toBe(true)
    expect(ok.snapshot).toEqual({
      state: 'ready',
      error: null,
      drawn: true,
      mode: 'screenshot',
    })
    expect(canTakeDeviceScreenshot(true, ok.snapshot)).toBe(true)
    expect(canRecordDeviceVideo(true, ok.snapshot, true)).toBe(false)
  })

  it('resets consecutive error count on success and preserves drawn frame on later errors', () => {
    const ctrl = new StillScreenController({ deviceId: 'ios-sim:A', sessionId: 's1' })

    // 2 failures then 1 success -> counter resets to 0.
    ctrl.recordFailure(ctrl.beginRequest()!, 'transient 1')
    ctrl.recordFailure(ctrl.beginRequest()!, 'transient 2')
    const drawn = ctrl.commitDrawn(ctrl.beginRequest()!)
    expect(drawn.snapshot).toEqual({
      state: 'ready',
      error: null,
      drawn: true,
      mode: 'screenshot',
    })

    // 2 more transient failures keep the drawn picture in ready state.
    expect(ctrl.recordFailure(ctrl.beginRequest()!, 'later 1').snapshot.state).toBe('ready')
    expect(ctrl.recordFailure(ctrl.beginRequest()!, 'later 2').snapshot.state).toBe('ready')
    expect(canTakeDeviceScreenshot(true, ctrl.snapshot())).toBe(true)

    // 3rd consecutive failure transitions to error while keeping drawn: true.
    const errored = ctrl.recordFailure(ctrl.beginRequest()!, 'later 3')
    expect(errored.stopPolling).toBe(true)
    expect(errored.snapshot).toEqual({
      state: 'error',
      error: 'later 3',
      drawn: true,
      mode: 'screenshot',
    })
    expect(canTakeDeviceScreenshot(true, errored.snapshot)).toBe(false)

    // Retry over existing picture keeps drawn: true, clears error, and returns to ready on draw.
    const retrying = ctrl.retry({ keepDrawn: true })
    expect(retrying).toEqual({
      state: 'starting',
      error: null,
      drawn: true,
      mode: 'screenshot',
    })
    expect(canTakeDeviceScreenshot(true, retrying)).toBe(false)

    const recovered = ctrl.commitDrawn(ctrl.beginRequest()!)
    expect(recovered.snapshot).toEqual({
      state: 'ready',
      error: null,
      drawn: true,
      mode: 'screenshot',
    })
    expect(canTakeDeviceScreenshot(true, recovered.snapshot)).toBe(true)
  })

  it('ignores stale failures older than the last drawn frame and fails immediately on forbidden', () => {
    const ctrl = new StillScreenController({ deviceId: 'ios-sim:A', sessionId: 's1' })
    const oldReq = ctrl.beginRequest()!
    const newReq = ctrl.beginRequest()!

    ctrl.commitDrawn(newReq)
    expect(ctrl.snapshot().state).toBe('ready')

    // Late generic or terminal failure from oldReq must not disturb ready state.
    expect(ctrl.recordFailure(oldReq, 'late error').accepted).toBe(false)
    expect(ctrl.recordFailure(oldReq, 'forbidden', { terminal: true }).accepted).toBe(false)
    expect(ctrl.snapshot()).toEqual({
      state: 'ready',
      error: null,
      drawn: true,
      mode: 'screenshot',
    })

    // Fresh forbidden error fails immediately without waiting for 3 failures.
    const forbiddenReq = ctrl.beginRequest()!
    const anotherReq = ctrl.beginRequest()!
    const denied = ctrl.recordFailure(forbiddenReq, 'Device in another session', { terminal: true })
    expect(denied.accepted).toBe(true)
    expect(denied.stopPolling).toBe(true)
    expect(denied.snapshot.state).toBe('error')
    expect(denied.snapshot.error).toBe('Device in another session')

    // Non-terminal error cannot overwrite the terminal forbidden message.
    expect(ctrl.recordFailure(anotherReq, 'generic timeout').accepted).toBe(false)
    expect(ctrl.snapshot().error).toBe('Device in another session')
  })

  it('resumes polling and clears error if a newer in-flight frame succeeds after error pause', () => {
    const ctrl = new StillScreenController({ deviceId: 'ios-sim:A', sessionId: 's1' })
    const r1 = ctrl.beginRequest()!
    const r2 = ctrl.beginRequest()!
    const r3 = ctrl.beginRequest()!
    const r4 = ctrl.beginRequest()!

    ctrl.recordFailure(r1, 'err 1')
    ctrl.recordFailure(r2, 'err 2')
    const paused = ctrl.recordFailure(r3, 'err 3')
    expect(paused.stopPolling).toBe(true)
    expect(paused.snapshot.state).toBe('error')

    // Already-in-flight newer request r4 succeeds and recovers automatically.
    const recovered = ctrl.commitDrawn(r4)
    expect(recovered.accepted).toBe(true)
    expect(recovered.resumePolling).toBe(true)
    expect(recovered.snapshot).toEqual({
      state: 'ready',
      error: null,
      drawn: true,
      mode: 'screenshot',
    })
  })

  it('keeps latest error message when failures settle out of order and enforces live video gating', () => {
    const ctrl = new StillScreenController({ deviceId: 'ios-sim:A', sessionId: 's1' })
    const r1 = ctrl.beginRequest()!
    const r2 = ctrl.beginRequest()!
    const r3 = ctrl.beginRequest()!

    ctrl.recordFailure(r3, 'newest error 3')
    ctrl.recordFailure(r2, 'older error 2')
    const result = ctrl.recordFailure(r1, 'oldest error 1')
    expect(result.stopPolling).toBe(true)
    expect(result.snapshot.error).toBe('newest error 3')

    // Capability matrix checks for live video vs screenshot mode vs not running.
    const liveVideo = { state: 'live' as const, drawn: true, mode: 'video' as const }
    const readyStill = { state: 'ready' as const, drawn: true, mode: 'screenshot' as const }
    const unDrawnStill = { state: 'ready' as const, drawn: false, mode: 'screenshot' as const }

    expect(canTakeDeviceScreenshot(true, liveVideo)).toBe(true)
    expect(canRecordDeviceVideo(true, liveVideo, true)).toBe(true)
    expect(canRecordDeviceVideo(true, liveVideo, false)).toBe(false)

    expect(canTakeDeviceScreenshot(true, readyStill)).toBe(true)
    expect(canRecordDeviceVideo(true, readyStill, true)).toBe(false)

    expect(canTakeDeviceScreenshot(true, unDrawnStill)).toBe(false)
    expect(canTakeDeviceScreenshot(false, liveVideo)).toBe(false)
    expect(canTakeDeviceScreenshot(false, readyStill)).toBe(false)
    expect(canRecordDeviceVideo(false, liveVideo, true)).toBe(false)
    expect(canTakeDeviceScreenshot(true, undefined)).toBe(false)

    // Dummy spy check so vi import stays exercised if needed; verify callback guard cleanly.
    const onSave = vi.fn()
    if (canTakeDeviceScreenshot(true, readyStill)) onSave('png')
    expect(onSave).toHaveBeenCalledWith('png')
  })
})

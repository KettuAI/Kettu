import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PointerEvent as ReactPointerEvent } from 'react'

interface EffectSlot {
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
  cleanup?: (() => void) | void
}

interface StagedEffect {
  idx: number
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
}

interface HookInstance {
  cursor: number
  states: { value: unknown; history: unknown[] }[]
  refs: { current: unknown }[]
  callbacks: { deps: readonly unknown[] | undefined; fn: unknown }[]
  effects: (EffectSlot | undefined)[]
  stagedEffects: StagedEffect[]
  pendingEffects: number[]
  rendering: boolean
  renderDirty: boolean
  mounted: boolean
  unmountedSetStateCalls: number
  renderFn: () => unknown
  lastResult: unknown
}

let activeInstance: HookInstance | null = null

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
  return false
}

function flushInstance(inst: HookInstance): void {
  const queue = inst.pendingEffects.splice(0)
  for (const idx of queue) {
    const slot = inst.effects[idx]
    if (!slot) continue
    if (typeof slot.cleanup === 'function') slot.cleanup()
    slot.cleanup = slot.create()
  }
}

function runRender<T>(inst: HookInstance, flushEffects = true): T {
  const prev = activeInstance
  activeInstance = inst
  inst.rendering = true
  try {
    let passes = 0
    do {
      inst.renderDirty = false
      inst.cursor = 0
      inst.stagedEffects.length = 0
      inst.lastResult = inst.renderFn()
      passes += 1
      if (passes > 25) throw new Error('Too many render-phase state updates')
    } while (inst.renderDirty)
  } finally {
    inst.rendering = false
    activeInstance = prev
  }

  for (const staged of inst.stagedEffects) {
    const existing = inst.effects[staged.idx]
    if (!existing || depsChanged(existing.deps, staged.deps)) {
      inst.effects[staged.idx] = {
        deps: staged.deps,
        create: staged.create,
        cleanup: existing?.cleanup,
      }
      inst.pendingEffects.push(staged.idx)
    }
  }
  inst.stagedEffects.length = 0

  if (flushEffects) flushInstance(inst)
  return inst.lastResult as T
}

function mountHook<T>(renderFn: () => T) {
  const inst: HookInstance = {
    cursor: 0,
    states: [],
    refs: [],
    callbacks: [],
    effects: [],
    stagedEffects: [],
    pendingEffects: [],
    rendering: false,
    renderDirty: false,
    mounted: true,
    unmountedSetStateCalls: 0,
    renderFn,
    lastResult: undefined,
  }
  runRender<T>(inst)
  return {
    get current(): T {
      return inst.lastResult as T
    },
    get unmountedSetStateCalls(): number {
      return inst.unmountedSetStateCalls
    },
    get stateHistory(): readonly unknown[] {
      return inst.states[0]?.history ?? []
    },
    rerender(nextRender?: () => T): T {
      if (nextRender) inst.renderFn = nextRender
      return runRender<T>(inst, true)
    },
    simulateStrictRemount(): void {
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
        if (slot) slot.cleanup = undefined
      }
      for (const slot of inst.effects) {
        if (slot) slot.cleanup = slot.create()
      }
    },
    unmount(): void {
      inst.mounted = false
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      inst.effects.length = 0
      inst.pendingEffects.length = 0
    },
  }
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  const api = {
    useState: <T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
      const inst = activeInstance!
      const idx = inst.cursor++
      let slot = inst.states[idx]
      if (!slot) {
        const value = typeof initial === 'function' ? (initial as () => T)() : initial
        slot = { value, history: [value] }
        inst.states[idx] = slot
      }
      const setState = (next: T | ((prev: T) => T)) => {
        if (!inst.mounted) {
          inst.unmountedSetStateCalls += 1
          return
        }
        const nextVal =
          typeof next === 'function' ? (next as (prev: T) => T)(slot.value as T) : next
        if (Object.is(slot.value, nextVal)) return
        slot.value = nextVal
        slot.history.push(nextVal)
        if (inst.rendering) {
          inst.renderDirty = true
        } else {
          runRender(inst)
        }
      }
      return [slot.value as T, setState]
    },
    useRef: <T>(initial: T): { current: T } => {
      const inst = activeInstance!
      const idx = inst.cursor++
      let slot = inst.refs[idx]
      if (!slot) {
        slot = { current: initial }
        inst.refs[idx] = slot
      }
      return slot as { current: T }
    },
    useCallback: <T>(fn: T, deps?: readonly unknown[]): T => {
      const inst = activeInstance!
      const idx = inst.cursor++
      const prev = inst.callbacks[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.callbacks[idx] = { deps, fn }
        return fn
      }
      return prev.fn as T
    },
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]): void => {
      const inst = activeInstance!
      const idx = inst.cursor++
      inst.stagedEffects.push({ idx, deps, create })
    },
  }
  return { ...actual, ...api, default: { ...actual, ...api } }
})

const { usePreviewChatResize } = await import('./use-preview-chat-resize')

interface MockWindow {
  innerHeight: number
  addEventListener: ReturnType<typeof vi.fn>
  removeEventListener: ReturnType<typeof vi.fn>
  dispatch: (type: string, event?: Record<string, unknown>) => void
  listenerCount: (type?: string) => number
}

function createMockWindow(innerHeight = 900): MockWindow {
  const map = new Map<string, Set<(event: unknown) => void>>()

  const addEventListener = vi.fn((type: string, listener: (event: unknown) => void) => {
    let set = map.get(type)
    if (!set) {
      set = new Set()
      map.set(type, set)
    }
    set.add(listener)
  })

  const removeEventListener = vi.fn((type: string, listener: (event: unknown) => void) => {
    map.get(type)?.delete(listener)
  })

  const dispatch = (type: string, event: Record<string, unknown> = {}) => {
    const set = map.get(type)
    if (!set) return
    for (const listener of [...set]) {
      listener(event)
    }
  }

  const listenerCount = (type?: string): number => {
    if (type) return map.get(type)?.size ?? 0
    let total = 0
    for (const set of map.values()) total += set.size
    return total
  }

  return { innerHeight, addEventListener, removeEventListener, dispatch, listenerCount }
}

function pointerDownEvent(overrides: Partial<ReactPointerEvent<HTMLDivElement>> = {}) {
  const preventDefault = vi.fn()
  return {
    event: {
      button: 0,
      clientY: 500,
      pointerId: 1,
      preventDefault,
      ...overrides,
    } as unknown as ReactPointerEvent<HTMLDivElement>,
    preventDefault,
  }
}

describe('usePreviewChatResize', () => {
  let mockWin: MockWindow

  beforeEach(() => {
    mockWin = createMockWindow(900)
    vi.stubGlobal('window', mockWin)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('tracks pointer drag and removes window listeners on pointerup', () => {
    const onResize = vi.fn()
    const paneRef = { current: { clientHeight: 800 } as HTMLElement }

    const hook = mountHook(() =>
      usePreviewChatResize({
        active: true,
        panel: 'panel-1',
        panelHeight: 360,
        paneRef,
        onResize,
      }),
    )

    expect(hook.current.draggingResize).toBe(false)
    const { event, preventDefault } = pointerDownEvent({ clientY: 500, pointerId: 1 })
    hook.current.startResize(event)

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(hook.current.draggingResize).toBe(true)
    expect(mockWin.listenerCount('pointermove')).toBe(1)
    expect(mockWin.listenerCount('pointerup')).toBe(1)
    expect(mockWin.listenerCount('pointercancel')).toBe(1)
    expect(mockWin.listenerCount('blur')).toBe(1)

    mockWin.dispatch('pointermove', { clientY: 440, pointerId: 1 })
    expect(onResize).toHaveBeenCalledWith('panel-1', 420)

    mockWin.dispatch('pointerup', { pointerId: 1 })
    expect(hook.current.draggingResize).toBe(false)
    expect(mockWin.listenerCount()).toBe(0)

    onResize.mockClear()
    mockWin.dispatch('pointermove', { clientY: 300, pointerId: 1 })
    expect(onResize).not.toHaveBeenCalled()

    hook.unmount()
  })

  it('cleans up active window listeners on unmount mid-resize without calling setState', () => {
    const onResize = vi.fn()
    const paneRef = { current: { clientHeight: 800 } as HTMLElement }

    const hook = mountHook(() =>
      usePreviewChatResize({
        active: true,
        panel: 'panel-1',
        panelHeight: 360,
        paneRef,
        onResize,
      }),
    )

    const staleStartResize = hook.current.startResize
    const { event } = pointerDownEvent({ clientY: 500, pointerId: 1 })
    staleStartResize(event)

    expect(hook.current.draggingResize).toBe(true)
    expect(mockWin.listenerCount()).toBe(4)

    // Unmount while dragging before pointerup/pointercancel fires.
    hook.unmount()

    expect(mockWin.listenerCount()).toBe(0)
    expect(hook.unmountedSetStateCalls).toBe(0)

    mockWin.dispatch('pointermove', { clientY: 420, pointerId: 1 })
    mockWin.dispatch('pointerup', { pointerId: 1 })
    mockWin.dispatch('pointercancel', { pointerId: 1 })
    mockWin.dispatch('blur')

    expect(onResize).not.toHaveBeenCalled()
    expect(hook.unmountedSetStateCalls).toBe(0)

    // Calling a stale startResize callback after unmount must not attach listeners or setState.
    staleStartResize(pointerDownEvent({ clientY: 400, pointerId: 2 }).event)
    expect(mockWin.listenerCount()).toBe(0)
    expect(hook.unmountedSetStateCalls).toBe(0)
  })

  it('removes prior listeners before attaching new ones across repeated startResize calls', () => {
    const onResize = vi.fn()
    const paneRef = { current: { clientHeight: 800 } as HTMLElement }
    let panelHeight = 360

    const hook = mountHook(() =>
      usePreviewChatResize({
        active: true,
        panel: 'panel-1',
        panelHeight,
        paneRef,
        onResize,
      }),
    )

    hook.current.startResize(pointerDownEvent({ clientY: 500, pointerId: 1 }).event)
    expect(mockWin.listenerCount('pointermove')).toBe(1)
    expect(mockWin.listenerCount('pointerup')).toBe(1)
    expect(mockWin.listenerCount('pointercancel')).toBe(1)
    expect(mockWin.listenerCount('blur')).toBe(1)

    panelHeight = 400
    hook.rerender()
    hook.current.startResize(pointerDownEvent({ clientY: 600, pointerId: 2 }).event)

    // Prior drag listeners must be removed before new listeners are registered.
    expect(mockWin.listenerCount('pointermove')).toBe(1)
    expect(mockWin.listenerCount('pointerup')).toBe(1)
    expect(mockWin.listenerCount('pointercancel')).toBe(1)
    expect(mockWin.listenerCount('blur')).toBe(1)
    // Repeated startResize should not spuriously flip draggingResize back to false.
    expect(hook.stateHistory).toEqual([false, true])

    // Moving the old pointer must have no effect.
    mockWin.dispatch('pointermove', { clientY: 350, pointerId: 1 })
    expect(onResize).not.toHaveBeenCalled()

    // Moving the new pointer calculates height from the second drag start.
    mockWin.dispatch('pointermove', { clientY: 550, pointerId: 2 })
    expect(onResize).toHaveBeenCalledTimes(1)
    expect(onResize).toHaveBeenCalledWith('panel-1', 450)

    mockWin.dispatch('pointerup', { pointerId: 2 })
    expect(mockWin.listenerCount()).toBe(0)
    expect(hook.current.draggingResize).toBe(false)

    hook.unmount()
  })

  it('cleans up active resize when panel collapses, hides, or switches while mounted', () => {
    const onResize = vi.fn()
    const paneRef = { current: { clientHeight: 800 } as HTMLElement }
    let active = true
    let panel = 'panel-a'

    const hook = mountHook(() =>
      usePreviewChatResize({
        active,
        panel,
        panelHeight: 360,
        paneRef,
        onResize,
      }),
    )

    hook.current.startResize(pointerDownEvent({ clientY: 500, pointerId: 1 }).event)
    expect(hook.current.draggingResize).toBe(true)
    expect(mockWin.listenerCount()).toBe(4)

    // Collapsing/hiding mid-drag detaches listeners and resets draggingResize.
    active = false
    hook.rerender()
    expect(mockWin.listenerCount()).toBe(0)
    expect(hook.current.draggingResize).toBe(false)

    mockWin.dispatch('pointermove', { clientY: 400, pointerId: 1 })
    expect(onResize).not.toHaveBeenCalled()

    // Re-expand, start dragging panel-a, then switch to panel-b mid-drag.
    active = true
    hook.rerender()
    hook.current.startResize(pointerDownEvent({ clientY: 500, pointerId: 2 }).event)
    expect(hook.current.draggingResize).toBe(true)
    expect(mockWin.listenerCount()).toBe(4)

    panel = 'panel-b'
    hook.rerender()
    expect(mockWin.listenerCount()).toBe(0)
    expect(hook.current.draggingResize).toBe(false)

    mockWin.dispatch('pointermove', { clientY: 400, pointerId: 2 })
    expect(onResize).not.toHaveBeenCalled()

    hook.unmount()
  })

  it('cleans up on pointercancel, window blur, and trusted zero-buttons pointermove', () => {
    const onResize = vi.fn()
    const paneRef = { current: null }

    const hook = mountHook(() =>
      usePreviewChatResize({
        active: true,
        panel: 'panel-1',
        panelHeight: 360,
        paneRef,
        onResize,
      }),
    )

    // Falls back to window.innerHeight when paneRef is null and finishes on pointercancel.
    hook.current.startResize(pointerDownEvent({ clientY: 500, pointerId: 1 }).event)
    mockWin.dispatch('pointermove', { clientY: 100, pointerId: 1 })
    expect(onResize).toHaveBeenCalledWith('panel-1', 640)
    mockWin.dispatch('pointercancel', { pointerId: 1 })
    expect(mockWin.listenerCount()).toBe(0)
    expect(hook.current.draggingResize).toBe(false)

    // Finishes cleanly on window blur.
    hook.current.startResize(pointerDownEvent({ clientY: 500, pointerId: 2 }).event)
    expect(mockWin.listenerCount()).toBe(4)
    mockWin.dispatch('blur')
    expect(mockWin.listenerCount()).toBe(0)
    expect(hook.current.draggingResize).toBe(false)

    // Finishes cleanly when a trusted pointermove reports no pressed buttons.
    onResize.mockClear()
    hook.current.startResize(pointerDownEvent({ clientY: 500, pointerId: 3 }).event)
    mockWin.dispatch('pointermove', { clientY: 420, pointerId: 3, isTrusted: true, buttons: 0 })
    expect(onResize).not.toHaveBeenCalled()
    expect(mockWin.listenerCount()).toBe(0)
    expect(hook.current.draggingResize).toBe(false)

    hook.unmount()
  })

  it('ignores non-primary pointer buttons, foreign pointers, and survives StrictMode remount', () => {
    const onResize = vi.fn()
    const paneRef = { current: { clientHeight: 800 } as HTMLElement }

    const hook = mountHook(() =>
      usePreviewChatResize({
        active: true,
        panel: 'panel-1',
        panelHeight: 360,
        paneRef,
        onResize,
      }),
    )

    hook.simulateStrictRemount()

    // Non-primary button should not start a resize or call preventDefault.
    const secondary = pointerDownEvent({ button: 2, clientY: 500, pointerId: 1 })
    hook.current.startResize(secondary.event)
    expect(secondary.preventDefault).not.toHaveBeenCalled()
    expect(mockWin.listenerCount()).toBe(0)
    expect(hook.current.draggingResize).toBe(false)

    // Active primary drag ignores secondary button and foreign pointerId events.
    hook.current.startResize(pointerDownEvent({ button: 0, clientY: 500, pointerId: 5 }).event)
    hook.current.startResize(pointerDownEvent({ button: 2, clientY: 500, pointerId: 6 }).event)
    expect(mockWin.listenerCount()).toBe(4)

    mockWin.dispatch('pointermove', { clientY: 400, pointerId: 6 })
    mockWin.dispatch('pointerup', { pointerId: 6 })
    expect(onResize).not.toHaveBeenCalled()
    expect(hook.current.draggingResize).toBe(true)
    expect(mockWin.listenerCount()).toBe(4)

    mockWin.dispatch('pointermove', { clientY: 450, pointerId: 5 })
    expect(onResize).toHaveBeenCalledWith('panel-1', 410)

    // Unmount after StrictMode remount still detaches all listeners without setState.
    hook.unmount()
    expect(mockWin.listenerCount()).toBe(0)
    expect(hook.unmountedSetStateCalls).toBe(0)
  })
})

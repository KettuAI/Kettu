import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigOption } from '@shared/thread'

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
  states: { value: unknown }[]
  refs: { current: unknown }[]
  effects: (EffectSlot | undefined)[]
  stagedEffects: StagedEffect[]
  pendingEffects: number[]
  rendering: boolean
  renderDirty: boolean
  mounted: boolean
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
    effects: [],
    stagedEffects: [],
    pendingEffects: [],
    rendering: false,
    renderDirty: false,
    mounted: true,
    renderFn,
    lastResult: undefined,
  }
  runRender<T>(inst)
  return {
    get current(): T {
      return inst.lastResult as T
    },
    rerender(nextRender?: () => T, options?: { flushEffects?: boolean }): T {
      if (nextRender) inst.renderFn = nextRender
      return runRender<T>(inst, options?.flushEffects ?? true)
    },
    flushEffects(): void {
      flushInstance(inst)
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

vi.mock('react', () => {
  const api = {
    useState: <T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
      const inst = activeInstance!
      const idx = inst.cursor++
      let slot = inst.states[idx]
      if (!slot) {
        slot = {
          value: typeof initial === 'function' ? (initial as () => T)() : initial,
        }
        inst.states[idx] = slot
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const nextVal =
          typeof next === 'function' ? (next as (prev: T) => T)(slot.value as T) : next
        if (Object.is(slot.value, nextVal)) return
        slot.value = nextVal
        if (inst.rendering) {
          inst.renderDirty = true
        } else if (inst.mounted) {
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
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      const inst = activeInstance!
      const idx = inst.cursor++
      inst.stagedEffects.push({ idx, deps, create })
    },
  }
  return { ...api, default: api }
})

import {
  pickScopeKey,
  useSelectPick,
  useSelectPicks,
  useSwitchPicks,
  type Select,
} from './use-pick'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function boolOption(id: string, value: boolean): ConfigOption {
  return {
    id,
    name: id,
    category: 'model_config',
    type: 'boolean',
    value,
  }
}

function selectOption(
  id: string,
  value: string,
  choices: readonly string[],
  pending?: ConfigOption['pending'],
): ConfigOption {
  return {
    id,
    name: id,
    category: 'model_config',
    type: 'select',
    value,
    choices: choices.map((c) => ({ value: c, name: c })),
    ...(pending ? { pending } : {}),
  }
}

describe('pickScopeKey', () => {
  it('separates host, session, agent, and provider scopes without delimiter collisions', () => {
    const localA = pickScopeKey(['newSession', null, null, 'agent-a', false, null])
    const localB = pickScopeKey(['newSession', null, null, 'agent-b', false, null])
    const remoteA = pickScopeKey(['newSession', 'host-1', null, 'agent-a', false, null])
    const session1 = pickScopeKey(['session', null, 's-1', 'agent-a', false, null])
    const session2 = pickScopeKey(['session', null, 's-2', 'agent-a', false, null])
    const collision1 = pickScopeKey(['a:b', 'c'])
    const collision2 = pickScopeKey(['a', 'b:c'])

    expect(localA).not.toBe(localB)
    expect(localA).not.toBe(remoteA)
    expect(session1).not.toBe(session2)
    expect(collision1).not.toBe(collision2)
    expect(pickScopeKey([undefined, 'x'])).toBe(pickScopeKey([null, 'x']))
  })
})

describe('useSwitchPicks', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('clears optimistic toggle state immediately when switching agents within 1500ms and submits the right inverted value', async () => {
    const scopeA = pickScopeKey(['newSession', null, null, 'agent-a', false, null])
    const scopeB = pickScopeKey(['newSession', null, null, 'agent-b', false, null])
    const optA = boolOption('thinking', false)
    const optB = boolOption('thinking', false)

    const savedA = vi.fn<Select>(() => Promise.resolve(true))
    const savedB = vi.fn<Select>(() => Promise.resolve(true))

    let scope = scopeA
    let onSelect: Select = savedA

    const hook = mountHook(() => useSwitchPicks(onSelect, scope))

    expect(hook.current.valueOf(optA)).toBe(false)

    // Toggle Agent A on and wait for its save callback to resolve, starting the 1500ms settle timer.
    hook.current.pick(optA, true)
    expect(hook.current.valueOf(optA)).toBe(true)
    await Promise.resolve()
    expect(savedA).toHaveBeenCalledWith('thinking', true)
    expect(vi.getTimerCount()).toBe(1)

    // Switch to Agent B within the 1500ms settle window (at 200ms).
    vi.advanceTimersByTime(200)
    scope = scopeB
    onSelect = savedB

    // Even before passive effects flush, render-phase valueOf must already show Agent B's real value.
    hook.rerender(undefined, { flushEffects: false })
    expect(hook.current.valueOf(optB)).toBe(false)

    // Flushing effects cancels Agent A's pending settle timer.
    hook.flushEffects()
    expect(vi.getTimerCount()).toBe(0)
    expect(hook.current.valueOf(optB)).toBe(false)

    // Clicking the switch on Agent B inverts its real value (`!false === true`) and submits `true`.
    const nextForB = !hook.current.valueOf(optB)
    expect(nextForB).toBe(true)
    hook.current.pick(optB, nextForB)
    expect(hook.current.valueOf(optB)).toBe(true)
    await Promise.resolve()
    expect(savedB).toHaveBeenCalledWith('thinking', true)

    // Agent B keeps its own optimistic value until its 1500ms settle timer expires.
    vi.advanceTimersByTime(1499)
    expect(hook.current.valueOf(optB)).toBe(true)
    vi.advanceTimersByTime(1)
    expect(hook.current.valueOf(optB)).toBe(false)

    hook.unmount()
  })

  it('does not resurrect stale pending state or timers when switching A -> B -> A within 1500ms', async () => {
    const scopeA = pickScopeKey(['newSession', null, null, 'agent-a'])
    const scopeB = pickScopeKey(['newSession', null, null, 'agent-b'])
    const optA = boolOption('fast', false)
    const optB = boolOption('fast', false)
    const onSelect = vi.fn<Select>(() => Promise.resolve(true))

    let scope = scopeA
    const hook = mountHook(() => useSwitchPicks(onSelect, scope))

    hook.current.pick(optA, true)
    await Promise.resolve()
    expect(hook.current.valueOf(optA)).toBe(true)
    expect(vi.getTimerCount()).toBe(1)

    // Switch A -> B at 200ms.
    vi.advanceTimersByTime(200)
    scope = scopeB
    hook.rerender()
    expect(hook.current.valueOf(optB)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    // Switch B -> A at 400ms: Agent A must show its real value, not the invalidated optimistic state.
    vi.advanceTimersByTime(200)
    scope = scopeA
    hook.rerender()
    expect(hook.current.valueOf(optA)).toBe(false)

    // A fresh pick on Agent A after returning keeps its own full 1500ms settle window.
    hook.current.pick(optA, true)
    await Promise.resolve()
    vi.advanceTimersByTime(1300)
    expect(hook.current.valueOf(optA)).toBe(true)
    vi.advanceTimersByTime(200)
    expect(hook.current.valueOf(optA)).toBe(false)

    hook.unmount()
  })

  it('ignores late in-flight save success, failure, and rejection from Agent A after switching to Agent B', async () => {
    const scopeA = pickScopeKey(['session', null, 's-1', 'agent-a'])
    const scopeB = pickScopeKey(['session', null, 's-1', 'agent-b'])
    const optA = boolOption('thinking', false)
    const optB = boolOption('thinking', false)

    // Case 1: Agent A in-flight save fails late while Agent B has a pending save of its own.
    const reqAFail = deferred<boolean>()
    const reqB1 = deferred<boolean>()
    let scope = scopeA
    let onSelect: Select = () => reqAFail.promise

    const hook = mountHook(() => useSwitchPicks(onSelect, scope))
    hook.current.pick(optA, true)
    expect(hook.current.valueOf(optA)).toBe(true)

    scope = scopeB
    onSelect = () => reqB1.promise
    hook.rerender()
    expect(hook.current.valueOf(optB)).toBe(false)

    // User enables thinking on Agent B while Agent A's request is still in-flight.
    hook.current.pick(optB, true)
    expect(hook.current.valueOf(optB)).toBe(true)

    // Agent A's stale request fails: must NOT clear Agent B's pending `true`.
    reqAFail.resolve(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(hook.current.valueOf(optB)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    // Agent B's own save succeeds later and settles normally after 1500ms.
    reqB1.resolve(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(1499)
    expect(hook.current.valueOf(optB)).toBe(true)
    vi.advanceTimersByTime(1)
    expect(hook.current.valueOf(optB)).toBe(false)

    // Case 2: Agent A in-flight save succeeds late after switching to Agent B.
    const reqASucceed = deferred<boolean>()
    const reqB2 = deferred<boolean>()
    scope = scopeA
    onSelect = () => reqASucceed.promise
    hook.rerender()
    hook.current.pick(optA, true)

    scope = scopeB
    onSelect = () => reqB2.promise
    hook.rerender()
    hook.current.pick(optB, true)

    // Agent A resolves true: must NOT schedule a settle timer against Agent B's still-in-flight pick.
    reqASucceed.resolve(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(2000)
    expect(hook.current.valueOf(optB)).toBe(true)

    // Case 3: Agent A in-flight save rejects late after switching to Agent B.
    const reqAReject = deferred<boolean>()
    scope = scopeA
    onSelect = () => reqAReject.promise
    hook.rerender()
    hook.current.pick(optA, true)

    scope = scopeB
    onSelect = () => Promise.resolve(true)
    hook.rerender()
    hook.current.pick(optB, true)

    reqAReject.reject(new Error('stale host disconnected'))
    await Promise.resolve()
    await Promise.resolve()
    expect(hook.current.valueOf(optB)).toBe(true)

    hook.unmount()
  })

  it('isolates the same agentId across different hosts and sessions', async () => {
    const localScope = pickScopeKey(['newSession', null, null, 'claude-code'])
    const remoteScope = pickScopeKey(['newSession', 'remote-host-1', null, 'claude-code'])
    const opt = boolOption('fast', false)
    const onSelect = vi.fn<Select>(() => Promise.resolve(true))

    let scope = localScope
    const hook = mountHook(() => useSwitchPicks(onSelect, scope))

    hook.current.pick(opt, true)
    await Promise.resolve()
    expect(hook.current.valueOf(opt)).toBe(true)

    scope = remoteScope
    hook.rerender()
    expect(hook.current.valueOf(opt)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    hook.unmount()
  })

  it('ignores superseded out-of-order saves within the same scope and clears timers on unmount', async () => {
    const scope = pickScopeKey(['newSession', null, null, 'agent-a'])
    const opt = boolOption('thinking', false)
    const req1 = deferred<boolean>()
    const req2 = deferred<boolean>()
    const queue = [req1.promise, req2.promise]
    const onSelect = vi.fn<Select>(() => queue.shift()!)

    const hook = mountHook(() => useSwitchPicks(onSelect, scope))

    hook.current.pick(opt, true)
    expect(hook.current.valueOf(opt)).toBe(true)

    hook.current.pick(opt, false)
    expect(hook.current.valueOf(opt)).toBe(false)

    // Second request resolves first and starts the 1500ms settle timer.
    req2.resolve(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(vi.getTimerCount()).toBe(1)

    // First (older) request resolves late with failure; must NOT cancel req2's timer or clear req2.
    vi.advanceTimersByTime(300)
    req1.resolve(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(vi.getTimerCount()).toBe(1)
    expect(hook.current.valueOf(opt)).toBe(false)

    // Unmount cancels remaining settle timers cleanly.
    hook.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores stale pick callbacks from an old scope and reverts immediately on same-scope failure or sync throw', async () => {
    const scopeA = pickScopeKey(['newSession', null, null, 'agent-a'])
    const scopeB = pickScopeKey(['newSession', null, null, 'agent-b'])
    const opt = boolOption('thinking', false)

    const savedA = vi.fn<Select>(() => Promise.resolve(true))
    const savedB = vi.fn<Select>(() => Promise.resolve(false))
    let scope = scopeA
    let onSelect: Select = savedA

    const hook = mountHook(() => useSwitchPicks(onSelect, scope))
    const stalePickA = hook.current.pick

    // Switch to Agent B; invoking the stale callback from Agent A must be a complete no-op.
    scope = scopeB
    onSelect = savedB
    hook.rerender()
    stalePickA(opt, true)
    expect(savedA).not.toHaveBeenCalled()
    expect(hook.current.valueOf(opt)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    // Same-scope save returning false reverts immediately without scheduling a settle timer.
    hook.current.pick(opt, true)
    expect(hook.current.valueOf(opt)).toBe(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(savedB).toHaveBeenCalledWith('thinking', true)
    expect(hook.current.valueOf(opt)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    // Synchronous throw from onSelect also reverts immediately without leaving stale state.
    onSelect = () => {
      throw new Error('sync boom')
    }
    hook.rerender()
    hook.current.pick(opt, true)
    expect(hook.current.valueOf(opt)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    hook.unmount()
  })
})

describe('useSelectPicks', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('clears optimistic select state when switching agents within 1500ms so choosing the same value on Agent B is submitted', async () => {
    const scopeA = pickScopeKey(['newSession', null, null, 'agent-a'])
    const scopeB = pickScopeKey(['newSession', null, null, 'agent-b'])
    const optA = selectOption('service_tier', 'standard', ['standard', 'fast'])
    const optB = selectOption('service_tier', 'standard', ['standard', 'fast'])
    const savedA = vi.fn<Select>(() => Promise.resolve(true))
    const savedB = vi.fn<Select>(() => Promise.resolve(true))

    let scope = scopeA
    let onSelect: Select = savedA
    const hook = mountHook(() => useSelectPicks(onSelect, scope))

    hook.current.pick(optA, 'fast')
    expect(hook.current.valueOf(optA)).toBe('fast')
    await Promise.resolve()
    expect(savedA).toHaveBeenCalledWith('service_tier', 'fast')
    expect(vi.getTimerCount()).toBe(1)

    // Switch to Agent B within 1500ms: must show Agent B's real value ('standard'), not 'fast'.
    vi.advanceTimersByTime(250)
    scope = scopeB
    onSelect = savedB
    hook.rerender()
    expect(hook.current.valueOf(optB)).toBe('standard')
    expect(vi.getTimerCount()).toBe(0)

    // Picking 'fast' on Agent B must NOT be dropped as a no-op.
    hook.current.pick(optB, 'fast')
    expect(hook.current.valueOf(optB)).toBe('fast')
    await Promise.resolve()
    expect(savedB).toHaveBeenCalledWith('service_tier', 'fast')

    // Incompatible choices still fall back to actual within the same scope.
    const incompatible = selectOption('service_tier', 'default', ['default', 'flex'])
    expect(hook.current.valueOf(incompatible)).toBe('default')

    hook.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores late in-flight select save completions from Agent A after switching to Agent B', async () => {
    const scopeA = pickScopeKey(['session', null, 's-1', 'agent-a'])
    const scopeB = pickScopeKey(['session', null, 's-1', 'agent-b'])
    const optA = selectOption('service_tier', 'standard', ['standard', 'fast'])
    const optB = selectOption('service_tier', 'standard', ['standard', 'fast'])

    const reqA = deferred<boolean>()
    const reqB = deferred<boolean>()
    let scope = scopeA
    let onSelect: Select = () => reqA.promise

    const hook = mountHook(() => useSelectPicks(onSelect, scope))
    hook.current.pick(optA, 'fast')
    expect(hook.current.valueOf(optA)).toBe('fast')

    scope = scopeB
    onSelect = () => reqB.promise
    hook.rerender()
    expect(hook.current.valueOf(optB)).toBe('standard')

    hook.current.pick(optB, 'fast')
    expect(hook.current.valueOf(optB)).toBe('fast')

    // Late failure from Agent A must not revert Agent B's optimistic pick.
    reqA.resolve(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(hook.current.valueOf(optB)).toBe('fast')

    reqB.resolve(true)
    await Promise.resolve()
    await Promise.resolve()
    vi.advanceTimersByTime(1500)
    expect(hook.current.valueOf(optB)).toBe('standard')

    hook.unmount()
  })
})

describe('useSelectPick', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('isolates single-option optimistic picks across scope switches and ignores late saves', async () => {
    const scopeA = pickScopeKey(['newSession', null, null, 'agent-a'])
    const scopeB = pickScopeKey(['newSession', null, null, 'agent-b'])
    const optA = selectOption('thought_level', 'medium', ['low', 'medium', 'high'])
    const optB = selectOption('thought_level', 'low', ['low', 'medium', 'high'])

    const reqA = deferred<boolean>()
    const savedB = vi.fn<Select>(() => Promise.resolve(true))
    let scope = scopeA
    let option: ConfigOption = optA
    let onSelect: Select = () => reqA.promise

    const hook = mountHook(() => useSelectPick(option, onSelect, { scopeKey: scope }))
    expect(hook.current[0]).toBe('medium')

    hook.current[1]('high')
    expect(hook.current[0]).toBe('high')

    // Switch to Agent B while Agent A's pick is still pending.
    scope = scopeB
    option = optB
    onSelect = savedB
    hook.rerender()
    expect(hook.current[0]).toBe('low')

    // Choosing 'high' on Agent B submits to Agent B and is not blocked by Agent A's stale pending state.
    hook.current[1]('high')
    expect(hook.current[0]).toBe('high')

    // Late failure from Agent A must not revert Agent B.
    reqA.resolve(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(hook.current[0]).toBe('high')
    expect(savedB).toHaveBeenCalledWith('thought_level', 'high')

    vi.advanceTimersByTime(1500)
    expect(hook.current[0]).toBe('low')

    hook.unmount()
  })

  it('preserves serverPending display when showPending is true', () => {
    const scope = pickScopeKey(['session', null, 's-1', 'agent-a'])
    const onSelect = vi.fn<Select>(() => Promise.resolve(true))
    let option = selectOption('model', 'model-1', ['model-1', 'model-2'])

    const hook = mountHook(() =>
      useSelectPick(option, onSelect, { showPending: true, scopeKey: scope }),
    )
    expect(hook.current[0]).toBe('model-1')

    hook.current[1]('model-2')
    expect(hook.current[0]).toBe('model-2')

    // Server confirms queued switch to model-2 while actual remains model-1.
    option = selectOption('model', 'model-1', ['model-1', 'model-2'], {
      value: 'model-2',
      wait: 'turn',
    })
    hook.rerender()
    expect(hook.current[0]).toBe('model-2')

    // Re-clicking actual value cancels the server-side pending switch.
    hook.current[1]('model-1')
    expect(onSelect).toHaveBeenLastCalledWith('model', 'model-1')
    expect(hook.current[0]).toBe('model-1')

    hook.unmount()
  })
})

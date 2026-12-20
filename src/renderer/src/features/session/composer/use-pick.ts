import { useEffect, useRef, useState } from 'react'
import { booleanConfigValue, type ConfigOption } from '@shared/thread'

/** Asks the agent to change an option; resolves to whether it did. */
export type Select = (optionId: string, value: string | boolean) => Promise<boolean>

// How long a pick may stand in for the agent's value when no new value arrives.
const SETTLE_MS = 1500

/** Builds a collision-free owner scope key for optimistic pick hooks. */
export function pickScopeKey(parts: readonly (string | boolean | null | undefined)[]): string {
  return JSON.stringify(parts.map((part) => (part === undefined ? null : part)))
}

interface SinglePending {
  optionId: string
  value: string
  token: number
}

interface ScopedSingleState {
  scopeKey: string
  epoch: number
  pending: SinglePending | null
  seenPending: string | null
}

/**
 * Current display value for a single select option: shows the chosen value optimistically until the
 * authoritative value lands, a server-side pending switch is confirmed, the request fails, or
 * `SETTLE_MS` passes. When `showPending` is true (e.g. model pickers), `option.pending.value`
 * remains displayed so queued switches do not revert visually while a turn is running.
 */
export function useSelectPick(
  option: ConfigOption | undefined,
  onSelect: Select,
  options?: { showPending?: boolean; scopeKey?: string },
): [string | undefined, (value: string) => void] {
  const actual = option === undefined ? undefined : String(option.value)
  const serverPending = option?.pending?.value ?? null
  const showPending = options?.showPending === true
  const scopeKey = options?.scopeKey ?? ''

  const [state, setState] = useState<ScopedSingleState>(() => ({
    scopeKey,
    epoch: 0,
    pending: null,
    seenPending: serverPending,
  }))

  let nextState = state
  if (nextState.scopeKey !== scopeKey) {
    nextState = {
      scopeKey,
      epoch: nextState.epoch + 1,
      pending: null,
      seenPending: serverPending,
    }
  } else {
    let nextPending = nextState.pending
    let nextSeenPending = nextState.seenPending

    if (
      nextPending !== null &&
      option !== undefined &&
      nextPending.optionId === option.id &&
      nextPending.value === actual &&
      serverPending === null
    ) {
      nextPending = null
    }
    if (nextSeenPending !== serverPending) {
      nextSeenPending = serverPending
      // Once the server confirms a pending/restarting value or clears it back to actual,
      // drop local optimistic state and let the authoritative server value drive the UI.
      if (
        nextPending !== null &&
        option !== undefined &&
        nextPending.optionId === option.id &&
        (nextPending.value === serverPending ||
          (serverPending === null && nextPending.value === actual))
      ) {
        nextPending = null
      }
    }
    if (nextPending !== nextState.pending || nextSeenPending !== nextState.seenPending) {
      nextState = { ...nextState, pending: nextPending, seenPending: nextSeenPending }
    }
  }

  if (nextState !== state) {
    setState(nextState)
  }

  const activeEpoch = nextState.epoch
  const activeEpochRef = useRef<number | null>(activeEpoch)
  const tokenRef = useRef(0)
  const latestTokenRef = useRef<number | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    activeEpochRef.current = activeEpoch
    return () => {
      activeEpochRef.current = null
      latestTokenRef.current = null
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [activeEpoch])

  const activePending =
    nextState.pending !== null && option !== undefined && nextState.pending.optionId === option.id
      ? nextState.pending.value
      : null
  const serverShown = showPending ? (serverPending ?? actual) : actual
  const shown = activePending ?? serverShown

  const pick = (value: string) => {
    // Allow re-clicking the active value while a server-side pending switch exists to cancel it.
    if (!option || (value === shown && serverPending === null)) return
    const pickEpoch = activeEpoch
    if (activeEpochRef.current !== pickEpoch) return

    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }

    const startOptimistic = () => {
      const token = ++tokenRef.current
      latestTokenRef.current = token
      clearTimer()
      setState((prev) =>
        prev.epoch !== pickEpoch
          ? prev
          : { ...prev, pending: { optionId: option.id, value, token } },
      )
      const clear = () => {
        if (latestTokenRef.current === token) latestTokenRef.current = null
        setState((prev) =>
          prev.epoch !== pickEpoch || prev.pending?.token !== token
            ? prev
            : { ...prev, pending: null },
        )
      }
      return { token, clear }
    }

    // Re-clicking the already-pending target resets the underlying control without re-sending.
    if (serverPending === value) {
      const { token, clear } = startOptimistic()
      const timer = setTimeout(() => {
        if (timerRef.current === timer) timerRef.current = null
        if (activeEpochRef.current !== pickEpoch || latestTokenRef.current !== token) return
        clear()
      }, 0)
      timerRef.current = timer
      return
    }

    const optimistic = value !== serverShown
    const tracked = optimistic ? startOptimistic() : null

    let request: Promise<boolean>
    try {
      request = Promise.resolve(onSelect(option.id, value))
    } catch {
      if (
        tracked &&
        activeEpochRef.current === pickEpoch &&
        latestTokenRef.current === tracked.token
      ) {
        clearTimer()
        tracked.clear()
      }
      return
    }

    void request.then(
      (ok) => {
        if (!tracked) return
        if (activeEpochRef.current !== pickEpoch || latestTokenRef.current !== tracked.token) return
        if (ok) {
          clearTimer()
          const timer = setTimeout(() => {
            if (timerRef.current === timer) timerRef.current = null
            if (activeEpochRef.current !== pickEpoch || latestTokenRef.current !== tracked.token) {
              return
            }
            tracked.clear()
          }, SETTLE_MS)
          timerRef.current = timer
        } else {
          clearTimer()
          tracked.clear()
        }
      },
      () => {
        if (!tracked) return
        if (activeEpochRef.current !== pickEpoch || latestTokenRef.current !== tracked.token) return
        clearTimer()
        tracked.clear()
      },
    )
  }

  return [shown, pick]
}

interface PendingEntry<T> {
  value: T
  token: number
}

interface ScopedPendingState<T> {
  scopeKey: string
  epoch: number
  entries: Record<string, PendingEntry<T>>
}

function useScopedPicks<T extends string | boolean>(onSelect: Select, scopeKey: string) {
  const [state, setState] = useState<ScopedPendingState<T>>(() => ({
    scopeKey,
    epoch: 0,
    entries: {},
  }))

  const activeState: ScopedPendingState<T> =
    state.scopeKey === scopeKey ? state : { scopeKey, epoch: state.epoch + 1, entries: {} }

  if (state.scopeKey !== scopeKey) {
    setState(activeState)
  }

  const activeEpoch = activeState.epoch
  const activeEpochRef = useRef<number | null>(activeEpoch)
  const tokenRef = useRef(0)
  const latestTokensRef = useRef<Map<string, number>>(new Map())
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())

  useEffect(() => {
    activeEpochRef.current = activeEpoch
    const timers = timersRef.current
    const latestTokens = latestTokensRef.current
    return () => {
      activeEpochRef.current = null
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      latestTokens.clear()
    }
  }, [activeEpoch])

  const getPending = (id: string): T | undefined =>
    Object.hasOwn(activeState.entries, id) ? activeState.entries[id]?.value : undefined

  const commit = (optionId: string, value: T) => {
    const pickEpoch = activeEpoch
    if (activeEpochRef.current !== pickEpoch) return

    const token = ++tokenRef.current
    const timers = timersRef.current
    const latestTokens = latestTokensRef.current

    const clearTimer = () => {
      const existing = timers.get(optionId)
      if (existing !== undefined) {
        clearTimeout(existing)
        timers.delete(optionId)
      }
    }

    const settle = () => {
      if (latestTokens.get(optionId) === token) {
        latestTokens.delete(optionId)
      }
      setState((prev) => {
        if (prev.epoch !== pickEpoch) return prev
        if (prev.entries[optionId]?.token !== token) return prev
        const rest = { ...prev.entries }
        delete rest[optionId]
        return { ...prev, entries: rest }
      })
    }

    latestTokens.set(optionId, token)
    clearTimer()
    setState((prev) => {
      if (prev.epoch !== pickEpoch) return prev
      return {
        ...prev,
        entries: {
          ...prev.entries,
          [optionId]: { value, token },
        },
      }
    })

    let request: Promise<boolean>
    try {
      request = Promise.resolve(onSelect(optionId, value))
    } catch {
      if (activeEpochRef.current === pickEpoch && latestTokens.get(optionId) === token) {
        clearTimer()
        settle()
      }
      return
    }

    void request.then(
      (ok) => {
        if (activeEpochRef.current !== pickEpoch) return
        if (latestTokens.get(optionId) !== token) return
        if (ok) {
          clearTimer()
          const timer = setTimeout(() => {
            if (timers.get(optionId) === timer) timers.delete(optionId)
            if (activeEpochRef.current !== pickEpoch) return
            if (latestTokens.get(optionId) !== token) return
            settle()
          }, SETTLE_MS)
          timers.set(optionId, timer)
        } else {
          clearTimer()
          settle()
        }
      },
      () => {
        if (activeEpochRef.current !== pickEpoch) return
        if (latestTokens.get(optionId) !== token) return
        clearTimer()
        settle()
      },
    )
  }

  return { getPending, commit }
}

/**
 * The switches' values in effect for `scopeKey`, each flip shown at once until the agent's own
 * value lands, `SETTLE_MS` passes, or the owner scope changes.
 */
export function useSwitchPicks(onSelect: Select, scopeKey: string) {
  const { getPending, commit } = useScopedPicks<boolean>(onSelect, scopeKey)
  const valueOf = (option: ConfigOption): boolean => {
    const picked = getPending(option.id)
    if (picked !== undefined) return picked
    return booleanConfigValue(option) === true
  }
  const pick = (option: ConfigOption, value: boolean) => {
    commit(option.id, value)
  }
  return { valueOf, pick }
}

/**
 * Optimistic picks for select options shown inside the model menu for `scopeKey`, each choice shown
 * at once until the agent's value lands, `SETTLE_MS` passes, or the owner scope changes.
 */
export function useSelectPicks(onSelect: Select, scopeKey: string) {
  const { getPending, commit } = useScopedPicks<string>(onSelect, scopeKey)
  const valueOf = (option: ConfigOption): string => {
    const actual = String(option.value)
    const picked = getPending(option.id)
    if (picked === undefined) return actual
    // Ignore an optimistic value if switching models replaced the option with incompatible choices.
    if (option.choices && !option.choices.some((c) => c.value === picked)) return actual
    return picked
  }
  const pick = (option: ConfigOption, value: string) => {
    if (value === valueOf(option)) return
    commit(option.id, value)
  }
  return { valueOf, pick }
}

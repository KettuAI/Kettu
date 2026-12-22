// State for Add host's WSL tab (Windows only): discovers local WSL distributions via `wsl.exe`,
// tracks selected distributions + chosen startup policy, and adds up to three at a time.

import { useEffect, useRef, useState, type RefObject } from 'react'
import type {
  HostPairingFailure,
  HostPairingState,
  HostStatus,
  WslDistro,
  WslDistros,
  WslStartupMode,
  WslStep,
} from '@shared/remote/hosts'
import { errorMessage } from '@renderer/lib/host'
import type { AddHostFailure } from './ssh-adding'

export type WslRun =
  | { kind: 'waiting' }
  | { kind: 'working'; steps: WslStep[] }
  | { kind: 'failed'; steps: WslStep[]; reason: AddHostFailure; detail: string | null }
  | { kind: 'added'; host: HostStatus; linked: boolean }

const AT_ONCE = 3

export const wslStepsOf = (run: WslRun | undefined): WslStep[] =>
  run?.kind === 'working' || run?.kind === 'failed' ? run.steps : []

function wslStep(state: Extract<HostPairingState, { state: 'wsl' }>): WslStep {
  switch (state.step) {
    case 'installing':
      return { step: state.step, version: state.version }
    case 'updating':
      return { step: state.step, from: state.from, to: state.to }
    default:
      return { step: state.step }
  }
}

export function matchDistros(distros: WslDistro[], query: string): WslDistro[] {
  const words = query.trim().toLowerCase()
  if (!words) return distros
  return distros.filter((distro) => distro.name.toLowerCase().includes(words))
}

export interface WslAdding {
  distros: WslDistros | null
  read: () => Promise<void>
  checked: ReadonlySet<string>
  setChecked: (name: string, on: boolean) => void
  startup: WslStartupMode
  setStartup: (startup: WslStartupMode) => void
  runs: Readonly<Record<string, WslRun>>
  addChecked: () => void
  retry: (name: string) => void
  busy: boolean
  take: (pairId: number, state: HostPairingState) => boolean
  abandon: () => void
}

export function useWslAdding({
  active,
  early,
}: {
  active: boolean
  early: RefObject<Map<number, HostPairingState[]>>
}): WslAdding {
  const [distros, setDistros] = useState<WslDistros | null>(null)
  const [checked, setCheckedSet] = useState<ReadonlySet<string>>(new Set())
  const [startup, setStartupState] = useState<WslStartupMode>('on_launch')
  const [runs, setRuns] = useState<Readonly<Record<string, WslRun>>>({})
  const startupRef = useRef<WslStartupMode>('on_launch')
  const setStartup = (next: WslStartupMode): void => {
    startupRef.current = next
    setStartupState(next)
  }
  const readRound = useRef(0)
  const asked = useRef(false)

  const [engine] = useState(() => {
    const rows = new Map<number, string>()
    const queue: string[] = []
    let running = 0
    let generation = 0

    const setRun = (name: string, next: (now: WslRun | undefined) => WslRun): void =>
      setRuns((now) => ({ ...now, [name]: next(now[name]) }))

    const caughtUp = (pairId: number, take: (state: HostPairingState) => void): void => {
      const waiting = early.current.get(pairId) ?? []
      early.current.delete(pairId)
      for (const state of waiting) take(state)
    }

    const ended = (): void => {
      running--
      pump()
    }

    const takeRow = (pairId: number, name: string, state: HostPairingState): void => {
      if (state.state === 'added') {
        rows.delete(pairId)
        setRun(name, () => ({ kind: 'added', host: state.host, linked: state.updated === true }))
        ended()
      } else if (state.state === 'failed') {
        rows.delete(pairId)
        setRun(name, (now) => ({
          kind: 'failed',
          steps: wslStepsOf(now),
          reason: state.reason as HostPairingFailure,
          detail: state.detail ?? null,
        }))
        ended()
      } else if (state.state === 'wsl') {
        const step = wslStep(state)
        setRun(name, (now) => ({ kind: 'working', steps: [...wslStepsOf(now), step] }))
      }
    }

    const startRow = (name: string): void => {
      const gen = generation
      running++
      setRun(name, () => ({ kind: 'working', steps: [{ step: 'waking' }] }))
      window.kettu.hosts.addWsl(name, startupRef.current).then(
        (started) => {
          if (gen !== generation) {
            if (started.kind === 'pairing') void window.kettu.hosts.closePairing(started.pairId)
            return
          }
          if (started.kind !== 'pairing') {
            setRun(name, (now) => ({
              kind: 'failed',
              steps: wslStepsOf(now),
              reason: started.kind === 'invalid' ? 'wsl_failed' : started.kind,
              detail: null,
            }))
            ended()
            return
          }
          rows.set(started.pairId, name)
          caughtUp(started.pairId, (state) => takeRow(started.pairId, name, state))
        },
        () => {
          if (gen !== generation) return
          setRun(name, (now) => ({
            kind: 'failed',
            steps: wslStepsOf(now),
            reason: 'wsl_failed',
            detail: null,
          }))
          ended()
        },
      )
    }

    const pump = (): void => {
      while (running < AT_ONCE && queue.length > 0) startRow(queue.shift()!)
    }

    const enqueue = (names: string[]): void => {
      for (const name of names) {
        queue.push(name)
        setRun(name, () => ({ kind: 'waiting' }))
      }
      pump()
    }

    const take = (pairId: number, state: HostPairingState): boolean => {
      const name = rows.get(pairId)
      if (name !== undefined) {
        takeRow(pairId, name, state)
        return true
      }
      return false
    }

    const abandon = (): void => {
      generation++
      queue.length = 0
      running = 0
      for (const pairId of rows.keys()) void window.kettu.hosts.closePairing(pairId)
      rows.clear()
    }

    return { enqueue, take, abandon }
  })

  const read = async (): Promise<void> => {
    const round = ++readRound.current
    try {
      const next = await window.kettu.hosts.wslDistros()
      if (round !== readRound.current) return
      setDistros(next)
      if (next.state === 'ok') {
        const eligible = new Set(
          next.distros.filter((d) => d.version === 2 && !d.hostId).map((d) => d.name),
        )
        setCheckedSet((now) => new Set([...now].filter((name) => eligible.has(name))))
      }
    } catch (error) {
      if (round !== readRound.current) return
      setDistros({
        state: 'failed',
        reason: 'failed',
        detail: errorMessage(error),
      })
    }
  }

  useEffect(() => {
    if (!active || asked.current) return
    asked.current = true
    void read()
  }, [active])

  const setChecked = (name: string, on: boolean): void =>
    setCheckedSet((now) => {
      const next = new Set(now)
      if (on) next.add(name)
      else next.delete(name)
      return next
    })

  const addChecked = (): void => {
    if (distros?.state !== 'ok') return
    const selected = distros.distros
      .filter((d) => d.version === 2 && !d.hostId && checked.has(d.name) && !runs[d.name])
      .map((d) => d.name)
    if (selected.length === 0) return
    setCheckedSet((now) => {
      const next = new Set(now)
      for (const name of selected) next.delete(name)
      return next
    })
    engine.enqueue(selected)
  }

  const retry = (name: string): void => engine.enqueue([name])

  const busy = Object.values(runs).some((r) => r.kind === 'waiting' || r.kind === 'working')

  return {
    distros,
    read,
    checked,
    setChecked,
    startup,
    setStartup,
    runs,
    addChecked,
    retry,
    busy,
    take: engine.take,
    abandon: engine.abandon,
  }
}

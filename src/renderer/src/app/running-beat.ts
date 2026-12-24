import { holdBeat } from '@renderer/lib/beat'
import { followCaret } from '@renderer/lib/caret-beat'
import { followLoops } from '@renderer/lib/loop-beat'
import { useSessionsStore } from '@renderer/stores/sessions'

/** Keeps all that moves without end to one beat (lib/beat.ts) for as long as a session runs. */
export function followRunningBeat(): void {
  followLoops()
  followCaret()
  let release: (() => void) | null = null
  let seen: unknown = null
  const sync = (): void => {
    const { byId } = useSessionsStore.getState()
    if (byId === seen) return
    seen = byId
    let running = false
    for (const id in byId) {
      if (byId[id]?.status !== 'running') continue
      running = true
      break
    }
    if (running) release ??= holdBeat()
    else {
      release?.()
      release = null
    }
  }
  sync()
  useSessionsStore.subscribe(sync)
}

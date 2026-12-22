import { create } from 'zustand'
import { stoppedTurn, type StoppedTurn } from '@shared/continue-turn'
import { useSessionsStore } from './sessions'
import { useThreadsStore } from './threads'

interface ContinueTurnStore {
  /** By session id: the `key` of the stopped turn being carried on. */
  asked: Record<string, string>
}

const useContinueTurnStore = create<ContinueTurnStore>(() => ({ asked: {} }))

/** Marks `turn` as being carried on; false when it already is, so a second click sends nothing. */
export function beginContinue(sessionId: string, turn: StoppedTurn): boolean {
  if (useContinueTurnStore.getState().asked[sessionId] === turn.key) return false
  useContinueTurnStore.setState((s) => ({ asked: { ...s.asked, [sessionId]: turn.key } }))
  return true
}

/** Lets the turn be carried on again, as after a request that failed or once a turn started. */
export function endContinue(sessionId: string): void {
  if (!(sessionId in useContinueTurnStore.getState().asked)) return
  useContinueTurnStore.setState((s) => {
    const asked = { ...s.asked }
    delete asked[sessionId]
    return { asked }
  })
}

/** The session's turn that stopped early and can be carried on, and whether that is under way. */
export function useStoppedTurn(
  sessionId: string,
  options: { mustSwitch: boolean; hasPendingSwitch: boolean },
): { turn: StoppedTurn | null; continuing: boolean } {
  const status = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.status)
  const heldOutside = useThreadsStore(
    (s) => s.replicas[sessionId]?.state?.session.heldOutside === true,
  )
  const origin = useSessionsStore((s) => s.byId[sessionId]?.origin)
  const lastTurn = useSessionsStore((s) => s.byId[sessionId]?.lastTurn)
  const interrupted = useSessionsStore((s) => s.byId[sessionId]?.interrupted)
  const asked = useContinueTurnStore((s) => s.asked[sessionId])
  const turn =
    status && origin
      ? stoppedTurn({ status, origin, lastTurn, interrupted, heldOutside, ...options })
      : null
  return { turn, continuing: turn !== null && asked === turn.key }
}

import { create } from 'zustand'

/** Non-persisted Swarm panel UI state (shared member focus, board disclosure, one-shot approval open, auto-reveal guards). */
interface SwarmUiState {
  /** Shared "who am I looking at" member id per Swarm (lanes highlight + board focusAgent). */
  focusBySwarm: Record<string, string | null>
  /** Whether the shared message board below the lanes timeline is expanded per Swarm (collapsed by default). */
  boardOpenBySwarm: Record<string, boolean>
  /** One-shot request from the thread's approval row to pop open a specific waiting approval block. */
  approvalOpenRequest: {
    swarmId: string
    sessionId: string
    entryId?: string
    nonce: number
  } | null
  /** Sessions where the Swarm side tab was already auto-revealed once. */
  autoRevealed: Record<string, true>
  /** Sessions where the user explicitly closed the Swarm panel, suppressing re-open. */
  dismissedAutoOpen: Record<string, true>
}

let openNonce = 0

export const useSwarmUiStore = create<SwarmUiState>()(() => ({
  focusBySwarm: {},
  boardOpenBySwarm: {},
  approvalOpenRequest: null,
  autoRevealed: {},
  dismissedAutoOpen: {},
}))

/** Sets the shared focused member for a Swarm (null restores Everyone). */
export function setSwarmFocus(swarmId: string, memberId: string | null): void {
  useSwarmUiStore.setState((s) =>
    (s.focusBySwarm[swarmId] ?? null) === memberId
      ? s
      : { focusBySwarm: { ...s.focusBySwarm, [swarmId]: memberId } },
  )
}

/** Sets whether the shared message board is expanded for a Swarm. */
export function setSwarmBoardOpen(swarmId: string, open: boolean): void {
  useSwarmUiStore.setState((s) =>
    (s.boardOpenBySwarm[swarmId] ?? false) === open
      ? s
      : { boardOpenBySwarm: { ...s.boardOpenBySwarm, [swarmId]: open } },
  )
}

/** Toggles whether the shared message board is expanded for a Swarm. */
export function toggleSwarmBoard(swarmId: string): void {
  useSwarmUiStore.setState((s) => {
    const next = !(s.boardOpenBySwarm[swarmId] ?? false)
    return { boardOpenBySwarm: { ...s.boardOpenBySwarm, [swarmId]: next } }
  })
}

/** Requests opening the inline Approve/Reject popover for a pending member approval in the Swarm pane. */
export function requestSwarmApprovalOpen(
  swarmId: string,
  sessionId: string,
  entryId?: string,
): void {
  useSwarmUiStore.setState({
    approvalOpenRequest: { swarmId, sessionId, entryId, nonce: ++openNonce },
  })
}

/** Clears a consumed approval open request if its nonce still matches. */
export function clearSwarmApprovalOpen(nonce: number): void {
  useSwarmUiStore.setState((s) =>
    s.approvalOpenRequest?.nonce === nonce ? { approvalOpenRequest: null } : s,
  )
}

/** Marks a session as having auto-revealed the Swarm tab once. */
export function markSwarmAutoRevealed(sessionId: string): void {
  useSwarmUiStore.setState((s) =>
    s.autoRevealed[sessionId] ? s : { autoRevealed: { ...s.autoRevealed, [sessionId]: true } },
  )
}

/** Marks a session's Swarm panel as dismissed by the user so it will not auto-open again. */
export function markSwarmAutoOpenDismissed(sessionId: string): void {
  useSwarmUiStore.setState((s) =>
    s.dismissedAutoOpen[sessionId]
      ? s
      : { dismissedAutoOpen: { ...s.dismissedAutoOpen, [sessionId]: true } },
  )
}

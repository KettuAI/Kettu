import type { ThreadEntry } from '@shared/thread'
import type { AnswerPause } from '@renderer/lib/answer-pause'
import { isOutOfReach } from '@renderer/lib/covered'
import { queryProtectedEntryControl } from '@renderer/lib/protected-surface'
import { useThreadsStore } from '@renderer/stores/threads'
import { openSuggestion } from './entries/workflow-tools'

/** The entries that wait for the user's answer, in the order the keys take them. */
function* waiting(sessionId: string): Generator<ThreadEntry> {
  const state = useThreadsStore.getState().replicas[sessionId]?.state
  if (!state) return
  for (const id of state.order) {
    const entry = state.byId[id]
    const waits =
      (entry?.kind === 'tool' && !!entry.permission) ||
      (entry?.kind === 'bot_work_request' && !!entry.permission) ||
      (entry?.kind === 'browser_origin' && entry.decision === null) ||
      (entry?.kind === 'device_access' && entry.decision === null) ||
      (entry?.kind === 'surface_access' && entry.decision === null) ||
      (entry?.kind === 'computer_app' && entry.decision === null) ||
      (entry?.kind === 'computer_setup' && entry.outcome === null) ||
      (entry?.kind === 'file_access' && entry.source === 'tool' && entry.outcome === null) ||
      (entry?.kind === 'control_ask' && entry.outcome === null) ||
      (entry?.kind === 'market_publish' && entry.outcome === null) ||
      (entry?.kind === 'settings_change' && entry.outcome === null) ||
      (entry?.kind === 'routine_change' && entry.outcome === null) ||
      (entry?.kind === 'mcp_change' && entry.outcome === null) ||
      (entry?.kind === 'extension_change' && entry.outcome === null) ||
      (entry?.kind === 'bot_change' && entry.outcome === null) ||
      (entry?.kind === 'bot_target_access' && entry.outcome === null) ||
      (entry?.kind === 'bot_ssh_access' && entry.outcome === null) ||
      (entry?.kind === 'ssh_access' && entry.outcome === null) ||
      (entry?.kind === 'ssh_exec' &&
        (entry.phase === 'pending_exec' || entry.phase === 'pending_rollout')) ||
      (entry?.kind === 'genui' && entry.status === 'waiting') ||
      (entry?.kind === 'decision' && entry.status === 'waiting') ||
      (entry?.kind === 'bot_channel_reply' && entry.state === 'waiting')
    if (entry && waits) yield entry
  }
  // A suggestion to start a task waits below the work, so the requests above go first.
  const suggestion = openSuggestion(state)
  if (suggestion) yield state.byId[suggestion]!
}

export const waitingEntries = (sessionId: string): ThreadEntry[] => [...waiting(sessionId)]

/** The first card in the thread that waits for the user's answer. */
export function firstWaiting(sessionId: string): string | null {
  for (const entry of waiting(sessionId)) return entry.id
  return null
}

const keyPauses = new Map<string, Set<AnswerPause>>()

/** Has the session's card keys follow `pause` until the returned function is called. */
export function pauseCardKeys(sessionId: string, pause: AnswerPause): () => void {
  const pauses = keyPauses.get(sessionId) ?? new Set()
  keyPauses.set(sessionId, pauses.add(pause))
  return () => {
    pauses.delete(pause)
    if (pauses.size === 0) keyPauses.delete(sessionId)
  }
}

/** Esc, Enter, Mod+Enter, or a number key 1 to 9. */
export type CardKey = 'escape' | 'enter' | 'confirm' | number

/**
 * Answers the first waiting card with a key, through the card's own control so a failure shows
 * where the answer was given: Esc denies, Enter allows a request or takes the highlighted option,
 * Mod+Enter confirms any card, and a number picks that row. False when no card shows the key. Right
 * after another card became the first by itself, the key is taken and answers nothing.
 */
export function pressWaitingCard(sessionId: string, key: CardKey, repeat: boolean): boolean {
  const id = firstWaiting(sessionId)
  if (!id) return false
  const dropped = [...(keyPauses.get(sessionId) ?? [])].filter((pause) =>
    pause.dropsKey(String(key), repeat),
  )
  if (dropped.length > 0) return true
  const scope = `[data-entry-id="${CSS.escape(id)}"]`
  const controlSelector =
    key === 'escape'
      ? ':is(.ui-apc__deny, .ui-prc__btn--deny)'
      : key === 'confirm'
        ? ':is(.ui-prc__btn--primary, .ui-xcc__action, .ui-apc__approve, [data-answer-enter])'
        : key === 'enter'
          ? ':is(.ui-prc__btn--primary, .ui-xcc__action, [data-answer-enter], [data-answer-option][data-highlighted])'
          : `:is([data-answer-option="${key}"], [data-review-row="${key - 1}"], .ui-xcc__rows > .ui-xcc__row:nth-child(${key}))`
  const selector = `${scope} ${controlSelector}`
  const target =
    [...document.querySelectorAll<HTMLElement>(selector)].find(
      (el) => !isOutOfReach(el) && el.checkVisibility(),
    ) ?? queryProtectedEntryControl(id, controlSelector)
  if (!target) return false
  // A card busy with an answer takes the key and does nothing more.
  if (
    (target instanceof HTMLButtonElement && target.disabled) ||
    target.getAttribute('aria-disabled') === 'true'
  ) {
    return true
  }
  // The row of the user's own answer is a field to type in.
  const field = target.matches('input, textarea')
    ? target
    : target.querySelector<HTMLElement>('input, textarea')
  if (field) field.focus()
  else target.click()
  return true
}

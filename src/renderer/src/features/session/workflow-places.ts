// Where a started workflow's result shows in its conversation: in its own card while the user has
// said nothing since, else at the end, where the conversation has gone on to.

import { createContext } from 'react'
import type { ThreadEntry } from '@shared/thread'
import { cardIdOf } from './entries/workflow-tools'

export interface WorkflowPlace {
  /** The entry that tells how it ended; null while there is none. */
  end: string | null
  /** The user wrote between its card and its end, so its result shows where that entry is. */
  below: boolean
  /** The user wrote after it ended, and may have changed files since. */
  past: boolean
}

export type WorkflowPlaces = Readonly<Record<string, WorkflowPlace>>

/** By the workflow's requirement, for the cards of the conversation around. */
export const WorkflowPlacesContext = createContext<WorkflowPlaces>({})

const isOwnMessage = (entry: ThreadEntry | undefined): boolean =>
  entry?.kind === 'user' && !entry.approval && !entry.from && !entry.kettu

/** What a card is known to have started: a requirement, nothing, or not read yet. */
type Started = (cardId: string | null) => string | null | undefined

/**
 * The place of each workflow, and the signature with every end (`q`) either hidden, since its card
 * shows the result, or an entry of its own.
 */
export function placeWorkflows(
  order: readonly string[],
  signature: string,
  byId: Readonly<Record<string, ThreadEntry>>,
  started: Started,
): { places: WorkflowPlaces; signature: string } {
  const places: Record<string, WorkflowPlace> = {}
  // An end waits unseen for the card above it to be read, rather than showing for a moment.
  let unread = false
  let shown = ''
  for (let i = 0; i < order.length; i++) {
    const char = signature[i]!
    const entry = byId[order[i]!]
    if (char === 'f' && entry?.kind === 'tool') {
      const taskId = started(cardIdOf(entry))
      if (taskId) places[taskId] = { end: null, below: false, past: false }
      else if (taskId === undefined) unread = true
    } else if ((char === 'u' || char === 's') && isOwnMessage(entry)) {
      unread = false
      for (const place of Object.values(places)) {
        if (place.end) place.past = true
        else place.below = true
      }
    } else if (char === 'q' && entry?.kind === 'task_delivery') {
      const place = places[entry.taskId]
      if (place) place.end = entry.id
      else if (!unread) places[entry.taskId] = { end: entry.id, below: true, past: false }
      shown += places[entry.taskId]?.below ? 'o' : 'x'
      continue
    }
    shown += char
  }
  return { places, signature: shown }
}

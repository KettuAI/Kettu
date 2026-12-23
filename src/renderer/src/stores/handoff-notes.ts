// The handoff note of each step round you complete yourself, with its request's state. Parallel
// steps share one panel, so a note kept in the panel would go out with whichever step is completed.
import { create } from 'zustand'

export interface HandoffNote {
  note: string
  busy: boolean
  error: string | null
}

const EMPTY: HandoffNote = { note: '', busy: false, error: null }

const keyOf = (taskId: string, roundId: string) => JSON.stringify([taskId, roundId])

const useHandoffNotesStore = create<{ notes: Record<string, HandoffNote> }>(() => ({ notes: {} }))

export function useHandoffNote(taskId: string, roundId: string): HandoffNote {
  return useHandoffNotesStore((s) => s.notes[keyOf(taskId, roundId)] ?? EMPTY)
}

export function readHandoffNote(taskId: string, roundId: string): HandoffNote {
  return useHandoffNotesStore.getState().notes[keyOf(taskId, roundId)] ?? EMPTY
}

export function setHandoffNote(taskId: string, roundId: string, patch: Partial<HandoffNote>): void {
  const key = keyOf(taskId, roundId)
  useHandoffNotesStore.setState((s) => ({
    notes: { ...s.notes, [key]: { ...(s.notes[key] ?? EMPTY), ...patch } },
  }))
}

/** Forgets the round's note, once its step is completed. */
export function clearHandoffNote(taskId: string, roundId: string): void {
  useHandoffNotesStore.setState((s) => {
    const notes = { ...s.notes }
    delete notes[keyOf(taskId, roundId)]
    return { notes }
  })
}

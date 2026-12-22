// Imported first by the window's entries: a project that got another folder takes along what this
// device keeps by the old one, before any store has read it.

import { moveClientStorage, type ClientMove } from '@shared/client-moves'
import { readJson, writeJson } from './storage'

export const PROJECT_MOVES_KEY = 'project-moves'

export interface KeptProjectMoves {
  /** The moves this device has dealt with, so each is made once. */
  seen: string[]
  /** Those to make at the next start. */
  pending: ClientMove[]
}

export function keptProjectMoves(): KeptProjectMoves {
  const kept = readJson<Partial<KeptProjectMoves> | null>(PROJECT_MOVES_KEY, null)
  return {
    seen: Array.isArray(kept?.seen) ? kept.seen : [],
    pending: Array.isArray(kept?.pending) ? kept.pending : [],
  }
}

const kept = keptProjectMoves()
if (kept.pending.length > 0) {
  try {
    moveClientStorage(localStorage, kept.pending, (key) => key === PROJECT_MOVES_KEY)
    writeJson(PROJECT_MOVES_KEY, { ...kept, pending: [] })
  } catch (error) {
    console.warn("Could not move what is kept by a project's folder", error)
  }
}

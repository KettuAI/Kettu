// Imported first by the window's entries: a project that got another folder takes along what this
// device keeps by the old one, before any store has read it.

import { moveClientStorage, type KeptMoves } from '@shared/client-moves'
import { readJson, writeJson } from './storage'

export const PROJECT_MOVES_KEY = 'project-moves'

export function keptProjectMoves(): KeptMoves {
  const kept = readJson<Partial<KeptMoves> | null>(PROJECT_MOVES_KEY, null)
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

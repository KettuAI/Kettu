import type { NoProject } from '@shared/agent-host'
import { takeMoves, type KeptMoves } from '@shared/client-moves'
import { newMoves, type ProjectFolderMove } from '@shared/project-move'
import { noProjectKey, useProjectsStore } from '@renderer/stores/projects'
import {
  getUnsavedGuardSnapshot,
  hasDirtyUnsavedGuard,
  subscribeUnsavedGuard,
} from '@renderer/stores/unsaved-guard'
import { flushPersistedView } from '@renderer/stores/view'
import { hostAt, reloadAppWindow } from './host'
import { onHost } from './host-paths'
import { keptProjectMoves, PROJECT_MOVES_KEY } from './project-moves-start'
import { writeJson } from './storage'

let reloading = false

/** Reloads once no editor holds changes that were not saved. */
function reloadWhenSaved(): void {
  if (reloading) return
  reloading = true
  if (!hasDirtyUnsavedGuard()) {
    reloadAppWindow()
    return
  }
  const off = subscribeUnsavedGuard(() => {
    if (getUnsavedGuardSnapshot().hasDirty) return
    off()
    reloadAppWindow()
  })
}

function follow(hostId: string | null, made: readonly ProjectFolderMove[]): void {
  const moves = made.map((move) => ({
    ...move,
    from: onHost(hostId, move.from),
    to: onHost(hostId, move.to),
  }))
  const kept = keptProjectMoves()
  if (newMoves(moves, kept.seen).length === 0) return
  // This computer's order of pinned projects names those of other hosts by their folder too.
  if (hostId !== null) void hostAt(null, 'projects.followMoves', { moves }).catch(() => {})
  flushPersistedView()
  let next: KeptMoves | null
  try {
    next = takeMoves(localStorage, kept, moves, (key) => key === PROJECT_MOVES_KEY)
  } catch {
    return
  }
  // Marked before the window reloads, so a device that cannot store it never reloads in a loop.
  if (!next || !writeJson(PROJECT_MOVES_KEY, next)) return
  if (next.pending.length > 0) reloadWhenSaved()
}

/**
 * Brings what this device keeps by a project's folder along when its host gave it another one. The
 * stores hold the old folder in memory, so the window starts again with everything moved; when
 * nothing here names the old folder, it stays as it is.
 */
export function followProjectMoves(): void {
  const followAll = (noProjects: Readonly<Record<string, NoProject>>): void => {
    for (const [key, { folderMoves }] of Object.entries(noProjects)) {
      if (folderMoves) follow(key === noProjectKey(null) ? null : key, folderMoves)
    }
  }
  followAll(useProjectsStore.getState().noProjects)
  useProjectsStore.subscribe((state, previous) => {
    if (state.noProjects !== previous.noProjects) followAll(state.noProjects)
  })
}

import type { Project } from '@shared/agent-host'
import { moveClientStorage, type ClientMove } from '@shared/client-moves'
import { pinnedProjectOrder, useProjectsStore } from '@renderer/stores/projects'
import {
  getUnsavedGuardSnapshot,
  hasDirtyUnsavedGuard,
  subscribeUnsavedGuard,
} from '@renderer/stores/unsaved-guard'
import { flushPersistedView } from '@renderer/stores/view'
import { reloadAppWindow } from './host'
import { hostOfPath } from './host-paths'
import { keptProjectMoves, PROJECT_MOVES_KEY } from './project-moves-start'
import { writeJson } from './storage'

const MAX_SEEN = 500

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

/** This computer's order of pinned projects names those of other hosts by their folder too. */
function movePinnedOrder(moves: readonly ClientMove[]): void {
  const order = pinnedProjectOrder(useProjectsStore.getState().noProjects)
  if (!order) return
  const next = order.map((path) => moves.find((move) => move.from === path)?.to ?? path)
  if (next.every((path, index) => path === order[index])) return
  void useProjectsStore
    .getState()
    .setPinnedProjectOrder([...new Set(next)])
    .catch(() => {})
}

function follow(projects: readonly Project[]): void {
  const moved = projects.filter((project) => project.movedFrom?.length)
  if (moved.length === 0) return
  const moves: (ClientMove & { key: string })[] = moved.flatMap((project) =>
    (project.movedFrom ?? []).map(({ path, at }) => ({
      from: path,
      to: project.path,
      key: `${at}|${path}`,
    })),
  )
  movePinnedOrder(moves.filter((move) => hostOfPath(move.from) !== null))
  const kept = keptProjectMoves()
  const seen = new Set(kept.seen)
  const fresh = moves.filter((move) => !seen.has(move.key))
  if (fresh.length === 0) return
  flushPersistedView()
  const own = fresh.map(({ from, to }) => ({ from, to }))
  let found: number
  try {
    found = moveClientStorage(localStorage, own, (key) => key === PROJECT_MOVES_KEY, true)
  } catch {
    return
  }
  // Marked before the window reloads, so a device that cannot store it never reloads in a loop.
  const saved = writeJson(PROJECT_MOVES_KEY, {
    seen: [...kept.seen, ...fresh.map((move) => move.key)].slice(-MAX_SEEN),
    pending: found > 0 ? [...kept.pending, ...own] : kept.pending,
  })
  if (found > 0 && saved) reloadWhenSaved()
}

/**
 * Brings what this device keeps by a project's folder along when its host gave it another one. The
 * stores hold the old folder in memory, so the window starts again with everything moved; when
 * nothing here names the old folder, it stays as it is.
 */
export function followProjectMoves(): void {
  follow(useProjectsStore.getState().projects)
  useProjectsStore.subscribe((state, previous) => {
    if (state.projects !== previous.projects || state.noProjects !== previous.noProjects) {
      follow(state.projects)
    }
  })
}

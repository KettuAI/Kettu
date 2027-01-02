// How the user keeps the artifacts of this computer and of every host: the folders, the pinned ones
// and their own order, each kept where its artifacts are. A change shows at once.

import { create } from 'zustand'
import {
  applyShelfPatch,
  EMPTY_SHELF,
  invertShelfPatch,
  parseArtifactShelf,
  type ArtifactShelf,
  type ArtifactShelfPatch,
} from '@shared/artifact-shelf'
import { errorCode, hostAt } from '@renderer/lib/host'

interface ArtifactShelfStore {
  /** By host id, '' being this computer. */
  byHost: Readonly<Record<string, ArtifactShelf>>
  /** The hosts from before artifacts could be kept in folders, as the keys of `byHost`. */
  older: readonly string[]
}

/** A change of several hosts' shelves, by host, null being this computer. */
export type ShelfPatches = ReadonlyMap<string | null, ArtifactShelfPatch>

export const useArtifactShelfStore = create<ArtifactShelfStore>(() => ({ byHost: {}, older: [] }))

/** What each host last told, which the changes it has not answered yet show over. */
const hostStates = new Map<string, ArtifactShelf>()
const pending = new Map<string, ArtifactShelfPatch[]>()
/** The read each host is in, with what changed there meanwhile. */
const loads = new Map<string, ArtifactShelfPatch[]>()

function show(key: string): void {
  const state = hostStates.get(key)
  const changes = pending.get(key) ?? []
  useArtifactShelfStore.setState(({ byHost }) => {
    const next = { ...byHost }
    if (state || changes.length > 0)
      next[key] = changes.reduce(applyShelfPatch, state ?? EMPTY_SHELF)
    else delete next[key]
    return { byHost: next }
  })
}

function setOlder(key: string, on: boolean): void {
  useArtifactShelfStore.setState((s) =>
    s.older.includes(key) === on
      ? s
      : { older: on ? [...s.older, key] : s.older.filter((other) => other !== key) },
  )
}

/** Takes a change a host tells of, whoever made it. */
export function receiveShelfPatch(hostId: string | null, patch: ArtifactShelfPatch): void {
  const key = hostId ?? ''
  loads.get(key)?.push(patch)
  hostStates.set(key, applyShelfPatch(hostStates.get(key) ?? EMPTY_SHELF, patch))
  show(key)
}

/** Reads a host's shelf. One from before shelves has no such call, and offers none. */
export async function loadArtifactShelf(hostId: string | null): Promise<void> {
  const key = hostId ?? ''
  const meanwhile: ArtifactShelfPatch[] = []
  loads.set(key, meanwhile)
  try {
    const read = parseArtifactShelf(await hostAt(hostId, 'artifacts.shelf', undefined))
    if (loads.get(key) !== meanwhile) return
    const state = meanwhile.reduce(applyShelfPatch, read)
    setOlder(key, false)
    // The lists are read again with every change of an artifact, which seldom changes this.
    if (JSON.stringify(state) === JSON.stringify(hostStates.get(key))) return
    hostStates.set(key, state)
    show(key)
  } catch (error) {
    // After any other failure the next read of the host's artifacts reads it again.
    if (errorCode(error) !== 'unknown_method' || loads.get(key) !== meanwhile) return
    hostStates.delete(key)
    setOlder(key, true)
    show(key)
  } finally {
    if (loads.get(key) === meanwhile) loads.delete(key)
  }
}

async function changeShelf(hostId: string | null, patch: ArtifactShelfPatch): Promise<void> {
  const key = hostId ?? ''
  pending.set(key, [...(pending.get(key) ?? []), patch])
  show(key)
  const settle = (): void => {
    pending.set(
      key,
      (pending.get(key) ?? []).filter((item) => item !== patch),
    )
  }
  try {
    await hostAt(hostId, 'artifacts.changeShelf', { patch })
    settle()
    receiveShelfPatch(hostId, patch)
  } catch (error) {
    settle()
    show(key)
    void loadArtifactShelf(hostId)
    throw error
  }
}

/**
 * Shows a change at once and has its hosts make it; only the part of a host that refuses it is
 * taken back. `back` is the change that undoes it.
 */
export function changeShelves(patches: ShelfPatches): { back: ShelfPatches; done: Promise<void> } {
  const { byHost } = useArtifactShelfStore.getState()
  const back = new Map(
    [...patches].map(([hostId, patch]) => [
      hostId,
      invertShelfPatch(byHost[hostId ?? ''] ?? EMPTY_SHELF, patch),
    ]),
  )
  const done = Promise.all([...patches].map(([hostId, patch]) => changeShelf(hostId, patch)))
  return { back, done: done.then(() => {}) }
}

/** The name of the folder with that id, on whichever host; null once it is gone everywhere. */
export function shelfFolderName(id: string): string | null {
  for (const shelf of Object.values(useArtifactShelfStore.getState().byHost)) {
    const folder = shelf.folders.find((item) => item.id === id)
    if (folder) return folder.name
  }
  return null
}

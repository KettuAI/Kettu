// Pure coordinator connecting artifact editors and stored failed edits to the shared unsaved guard.

import type { UnsavedGuardController, UnsavedGuardScope } from './unsaved-guard'

export interface ArtifactUnsavedSource {
  /** Artifact ID this mounted editor belongs to. */
  artifactId: string
  /** Optional stored unsaved slot owned by this editor (e.g. 'document', 'slides', 'sheet'). */
  slot?: string
  /** Live dirty check reflecting save completion synchronously before `save()` resolves. */
  isDirty: () => boolean
  /** Persists the editor's unsaved changes; resolves true iff saved cleanly. */
  save: () => Promise<boolean> | boolean
  /** Discards the editor's unsaved changes when the user chooses "Don't save". */
  discard?: () => void
}

export interface ArtifactUnsavedCoordinatorOptions {
  guard: UnsavedGuardController
  /** Returns stored failed unsaved slot keys for `artifactId` (e.g. from the unsaved store). */
  getStoredSlots: (artifactId: string) => readonly string[]
  /** Clears all stored unsaved entries for `artifactId`. */
  dropStored: (artifactId: string) => void
  /** Resolves a fallback display name when no mounted viewer registered a title. */
  resolveTitle: (artifactId: string) => string
}

export interface ArtifactUnsavedCoordinator {
  /** Registers a mounted editor source for an artifact; returns an unregister callback. */
  registerSource(source: ArtifactUnsavedSource): () => void
  /** Records a mounted viewer's display title for `artifactId`; returns a cleanup callback. */
  registerTitle(artifactId: string, title: string): () => void
  /** Returns true when `artifactId` has live failed edits or stored unsaved changes. */
  isDirty(artifactId: string): boolean
  /** Returns true when all unsaved changes on `artifactId` can be saved by mounted editors. */
  canSave(artifactId: string): boolean
  /** Resolves the display name shown in the shared unsaved prompt for `artifactId`. */
  getName(artifactId: string): string
  /** Notifies the shared guard controller that artifact unsaved state changed. */
  notifyDirtyChange(): void
  /**
   * Guards leaving or closing one or more artifacts through the shared `UnsavedPrompt`.
   * Returns true synchronously when none of the target artifacts are dirty (after running
   * `proceed`), or false when prompting or when another prompt is already active.
   */
  guardLeave(
    artifactIds: string | readonly string[],
    proceed: () => void,
    options?: { onAbort?: () => void },
  ): boolean
  /** Async wrapper around `guardLeave` resolving true iff leaving proceeds. */
  confirmLeave(artifactIds: string | readonly string[]): Promise<boolean>
}

function normalizeIds(ids: string | readonly string[]): string[] {
  const list = typeof ids === 'string' ? [ids] : ids
  const unique: string[] = []
  const seen = new Set<string>()
  for (const id of list) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    unique.push(id)
  }
  return unique
}

export function createArtifactUnsavedCoordinator(
  options: ArtifactUnsavedCoordinatorOptions,
): ArtifactUnsavedCoordinator {
  const { guard, getStoredSlots, dropStored, resolveTitle } = options
  const sourcesByArtifact = new Map<string, Set<ArtifactUnsavedSource>>()
  const titlesByArtifact = new Map<string, Map<number, string>>()
  let nextTitleToken = 1
  let nextLeaveToken = 1

  const sourcesOf = (artifactId: string): ArtifactUnsavedSource[] => {
    const set = sourcesByArtifact.get(artifactId)
    return set ? [...set] : []
  }

  const isDirty = (artifactId: string): boolean => {
    for (const source of sourcesOf(artifactId)) {
      if (source.isDirty()) return true
    }
    return getStoredSlots(artifactId).length > 0
  }

  const canSave = (artifactId: string): boolean => {
    const dirtySources = sourcesOf(artifactId).filter((source) => source.isDirty())
    if (dirtySources.length === 0) return false
    const storedSlots = getStoredSlots(artifactId)
    if (storedSlots.length === 0) return true
    const coveredSlots = new Set<string>()
    for (const source of dirtySources) {
      if (source.slot) coveredSlots.add(source.slot)
    }
    return storedSlots.every((slot) => coveredSlots.has(slot))
  }

  const getName = (artifactId: string): string => {
    const entries = titlesByArtifact.get(artifactId)
    if (entries) {
      let latest = ''
      for (const title of entries.values()) {
        const trimmed = title.trim()
        if (trimmed) latest = trimmed
      }
      if (latest) return latest
    }
    return resolveTitle(artifactId)
  }

  const saveArtifact = async (artifactId: string): Promise<boolean> => {
    const dirtySources = sourcesOf(artifactId).filter((source) => source.isDirty())
    if (dirtySources.length === 0) return !isDirty(artifactId)
    for (const source of dirtySources) {
      let ok: boolean
      try {
        ok = Boolean(await source.save())
      } catch {
        ok = false
      }
      if (!ok) {
        guard.notifyDirtyChange()
        return false
      }
    }
    guard.notifyDirtyChange()
    return !isDirty(artifactId)
  }

  const discardArtifact = (artifactId: string): void => {
    for (const source of sourcesOf(artifactId)) {
      source.discard?.()
    }
    dropStored(artifactId)
  }

  const guardLeave = (
    artifactIds: string | readonly string[],
    proceed: () => void,
    leaveOptions?: { onAbort?: () => void },
  ): boolean => {
    const dirtyIds = normalizeIds(artifactIds).filter(isDirty)
    if (dirtyIds.length === 0) {
      proceed()
      return true
    }
    if (guard.getSnapshot().pending !== null) {
      leaveOptions?.onAbort?.()
      return false
    }

    const token = nextLeaveToken++
    const unregisters: Array<() => void> = []
    let cleaned = false
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      for (const unregister of unregisters) unregister()
    }

    const scopes: UnsavedGuardScope[] = []
    for (const artifactId of dirtyIds) {
      const scope: UnsavedGuardScope = `artifact:${artifactId}`
      scopes.push(scope)
      unregisters.push(
        guard.register({
          id: `artifact-leave:${token}:${artifactId}`,
          scope,
          isDirty: () => isDirty(artifactId),
          getName: () => getName(artifactId),
          saveDisabled: () => !canSave(artifactId),
          save: () => saveArtifact(artifactId),
          onDiscard: () => discardArtifact(artifactId),
        }),
      )
    }

    return guard.guard(
      scopes,
      () => {
        cleanup()
        proceed()
      },
      {
        ignoreIfPending: true,
        onAbort: () => {
          cleanup()
          leaveOptions?.onAbort?.()
        },
      },
    )
  }

  return {
    registerSource(source) {
      let set = sourcesByArtifact.get(source.artifactId)
      if (!set) {
        set = new Set()
        sourcesByArtifact.set(source.artifactId, set)
      }
      set.add(source)
      guard.notifyDirtyChange()
      return () => {
        const current = sourcesByArtifact.get(source.artifactId)
        if (!current) return
        current.delete(source)
        if (current.size === 0) sourcesByArtifact.delete(source.artifactId)
        guard.notifyDirtyChange()
      }
    },

    registerTitle(artifactId, title) {
      const token = nextTitleToken++
      let map = titlesByArtifact.get(artifactId)
      if (!map) {
        map = new Map()
        titlesByArtifact.set(artifactId, map)
      }
      map.set(token, title)
      guard.notifyDirtyChange()
      return () => {
        const current = titlesByArtifact.get(artifactId)
        if (!current) return
        current.delete(token)
        if (current.size === 0) titlesByArtifact.delete(artifactId)
        guard.notifyDirtyChange()
      }
    },

    isDirty,
    canSave,
    getName,
    notifyDirtyChange() {
      guard.notifyDirtyChange()
    },
    guardLeave,

    confirmLeave(artifactIds) {
      return new Promise<boolean>((resolve) => {
        guardLeave(artifactIds, () => resolve(true), {
          onAbort: () => resolve(false),
        })
      })
    },
  }
}

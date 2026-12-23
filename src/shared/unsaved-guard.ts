// Pure navigation guard controller for editors with unsaved changes.

/** `window`: what only closing the window or quitting loses, whichever page is open. */
export type UnsavedGuardScope = 'settings' | 'main' | 'window' | `artifact:${string}`

export type UnsavedPromptAnswer = 'save' | 'discard' | 'cancel'

export interface UnsavedGuardRegistration {
  id: string
  scope: UnsavedGuardScope
  isDirty: () => boolean
  getName: () => string
  getValidationError?: () => string | null
  /** Optional check that disables the Save action when changes cannot currently be saved. */
  saveDisabled?: () => boolean
  save: () => Promise<boolean> | boolean
  /** Optional cleanup invoked when the user discards this guard and navigation proceeds. */
  onDiscard?: () => void
}

export interface UnsavedGuardPending {
  guardId: string
  scope: UnsavedGuardScope
  name: string
  validationError: string | null
  saveDisabled: boolean
  saving: boolean
}

export interface UnsavedGuardSnapshot {
  pending: UnsavedGuardPending | null
  hasDirty: boolean
  dirtyNames: readonly string[]
}

export interface UnsavedGuardOptions {
  force?: boolean
  /** When true, ignore concurrent triggers while another prompt is already open. */
  ignoreIfPending?: boolean
  onAbort?: () => void
}

export interface UnsavedGuardPendingHandle {
  /** Dismisses this pending prompt if it is still active, invoking `onAbort`. */
  dismiss(): void
}

interface InternalPending extends UnsavedGuardPending {
  token: number
  scopes: readonly UnsavedGuardScope[]
  clearedGuardIds: ReadonlySet<string>
  proceed: () => void
  onAbort?: () => void
}

export interface UnsavedGuardController {
  register(entry: UnsavedGuardRegistration): () => void
  notifyDirtyChange(): void
  hasDirty(scopes?: UnsavedGuardScope | readonly UnsavedGuardScope[]): boolean
  getSnapshot(): UnsavedGuardSnapshot
  subscribe(listener: () => void): () => void
  runWithoutGuard<T>(fn: () => T): T
  guard(
    scopes: UnsavedGuardScope | readonly UnsavedGuardScope[],
    proceed: () => void,
    options?: UnsavedGuardOptions,
  ): boolean
  confirm(
    scopes: UnsavedGuardScope | readonly UnsavedGuardScope[],
    callbacks: { onProceed: () => void; onAbort: () => void },
  ): UnsavedGuardPendingHandle
  answer(choice: UnsavedPromptAnswer): Promise<void>
}

const ALL_SCOPES: readonly UnsavedGuardScope[] = ['settings', 'main', 'window']

function normalizeScopes(
  scopes?: UnsavedGuardScope | readonly UnsavedGuardScope[],
): readonly UnsavedGuardScope[] {
  if (!scopes) return ALL_SCOPES
  return typeof scopes === 'string' ? [scopes] : scopes
}

function toPublicPending(pending: InternalPending | null): UnsavedGuardPending | null {
  if (!pending) return null
  return {
    guardId: pending.guardId,
    scope: pending.scope,
    name: pending.name,
    validationError: pending.validationError,
    saveDisabled: pending.saveDisabled,
    saving: pending.saving,
  }
}

function sameNames(prev: readonly string[], next: readonly string[]): boolean {
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return false
  }
  return true
}

const NOOP_HANDLE: UnsavedGuardPendingHandle = { dismiss() {} }

/**
 * Coordinates unsaved-changes checks across navigation boundaries.
 * When a guarded navigation targets a scope with a dirty editor, the controller pauses
 * navigation and exposes a pending prompt snapshot until the user chooses save, discard, or cancel.
 */
export function createUnsavedGuardController(): UnsavedGuardController {
  const entries = new Map<string, UnsavedGuardRegistration>()
  const listeners = new Set<() => void>()
  const bypassedGuardIds = new Set<string>()
  let pending: InternalPending | null = null
  let nextToken = 1
  let bypassDepth = 0
  let snapshot: UnsavedGuardSnapshot = { pending: null, hasDirty: false, dirtyNames: [] }

  const computeDirtyNames = (scopes: readonly UnsavedGuardScope[]): string[] => {
    const names: string[] = []
    for (const scope of scopes) {
      for (const entry of entries.values()) {
        if (entry.scope === scope && entry.isDirty()) names.push(entry.getName())
      }
    }
    return names
  }

  const computeHasDirty = (scopes: readonly UnsavedGuardScope[]): boolean => {
    for (const scope of scopes) {
      for (const entry of entries.values()) {
        if (entry.scope === scope && entry.isDirty()) return true
      }
    }
    return false
  }

  const findDirtyEntry = (
    scopes: readonly UnsavedGuardScope[],
    excludedGuardIds?: ReadonlySet<string>,
  ): UnsavedGuardRegistration | null => {
    for (const scope of scopes) {
      for (const entry of entries.values()) {
        if (
          entry.scope === scope &&
          !bypassedGuardIds.has(entry.id) &&
          !excludedGuardIds?.has(entry.id) &&
          entry.isDirty()
        ) {
          return entry
        }
      }
    }
    return null
  }

  const runBypassingGuards = (guardIds: Iterable<string>, fn: () => void): void => {
    const added: string[] = []
    for (const guardId of guardIds) {
      if (!bypassedGuardIds.has(guardId)) {
        bypassedGuardIds.add(guardId)
        added.push(guardId)
      }
    }
    try {
      fn()
    } finally {
      for (const guardId of added) bypassedGuardIds.delete(guardId)
    }
  }

  const emit = (): void => {
    const nextPending = toPublicPending(pending)
    const nextDirtyNames = computeDirtyNames(ALL_SCOPES)
    const nextHasDirty = nextDirtyNames.length > 0
    const prev = snapshot
    const samePending =
      prev.pending === nextPending ||
      (prev.pending !== null &&
        nextPending !== null &&
        prev.pending.guardId === nextPending.guardId &&
        prev.pending.scope === nextPending.scope &&
        prev.pending.name === nextPending.name &&
        prev.pending.validationError === nextPending.validationError &&
        prev.pending.saveDisabled === nextPending.saveDisabled &&
        prev.pending.saving === nextPending.saving)
    if (
      samePending &&
      prev.hasDirty === nextHasDirty &&
      sameNames(prev.dirtyNames, nextDirtyNames)
    ) {
      return
    }
    snapshot = { pending: nextPending, hasDirty: nextHasDirty, dirtyNames: nextDirtyNames }
    for (const listener of listeners) listener()
  }

  const advanceOrProceed = (
    current: InternalPending,
    clearedGuardIds: ReadonlySet<string>,
  ): void => {
    const nextDirty = findDirtyEntry(current.scopes, clearedGuardIds)
    if (nextDirty) {
      pending = {
        token: current.token,
        guardId: nextDirty.id,
        scope: nextDirty.scope,
        name: nextDirty.getName(),
        validationError: nextDirty.getValidationError?.() ?? null,
        saveDisabled: nextDirty.saveDisabled?.() === true,
        saving: false,
        scopes: current.scopes,
        clearedGuardIds,
        proceed: current.proceed,
        onAbort: current.onAbort,
      }
      emit()
      return
    }
    pending = null
    for (const guardId of clearedGuardIds) {
      entries.get(guardId)?.onDiscard?.()
    }
    emit()
    runBypassingGuards(clearedGuardIds, current.proceed)
  }

  const runWithoutGuard = <T>(fn: () => T): T => {
    bypassDepth += 1
    try {
      return fn()
    } finally {
      bypassDepth -= 1
    }
  }

  const startGuard = (
    scopes: UnsavedGuardScope | readonly UnsavedGuardScope[],
    proceed: () => void,
    options?: UnsavedGuardOptions,
  ): { proceeded: boolean; handle: UnsavedGuardPendingHandle } => {
    if (options?.force || bypassDepth > 0) {
      runWithoutGuard(proceed)
      return { proceeded: true, handle: NOOP_HANDLE }
    }
    if (pending?.saving || (options?.ignoreIfPending && pending !== null)) {
      options?.onAbort?.()
      return { proceeded: false, handle: NOOP_HANDLE }
    }
    const targetScopes = [...normalizeScopes(scopes)]
    const dirtyEntry = findDirtyEntry(targetScopes)
    if (!dirtyEntry) {
      proceed()
      return { proceeded: true, handle: NOOP_HANDLE }
    }
    const replaced = pending
    const token = nextToken++
    pending = {
      token,
      guardId: dirtyEntry.id,
      scope: dirtyEntry.scope,
      name: dirtyEntry.getName(),
      validationError: dirtyEntry.getValidationError?.() ?? null,
      saveDisabled: dirtyEntry.saveDisabled?.() === true,
      saving: false,
      scopes: targetScopes,
      clearedGuardIds: new Set<string>(),
      proceed,
      onAbort: options?.onAbort,
    }
    emit()
    replaced?.onAbort?.()
    return {
      proceeded: false,
      handle: {
        dismiss() {
          if (pending?.token !== token) return
          const aborted = pending
          pending = null
          emit()
          aborted.onAbort?.()
        },
      },
    }
  }

  return {
    register(entry) {
      entries.set(entry.id, entry)
      emit()
      return () => {
        if (entries.get(entry.id) === entry) {
          entries.delete(entry.id)
        }
        let aborted: InternalPending | null = null
        if (pending?.guardId === entry.id && !pending.saving) {
          aborted = pending
          pending = null
        }
        emit()
        aborted?.onAbort?.()
      }
    },

    notifyDirtyChange() {
      let aborted: InternalPending | null = null
      if (pending && !pending.saving) {
        const entry = entries.get(pending.guardId)
        if (!entry || !entry.isDirty()) {
          aborted = pending
          pending = null
        } else {
          pending = {
            ...pending,
            name: entry.getName(),
            validationError: entry.getValidationError?.() ?? null,
            saveDisabled: entry.saveDisabled?.() === true,
          }
        }
      }
      emit()
      aborted?.onAbort?.()
    },

    hasDirty(scopes) {
      return computeHasDirty(normalizeScopes(scopes))
    },

    getSnapshot() {
      return snapshot
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    runWithoutGuard,

    guard(scopes, proceed, options) {
      return startGuard(scopes, proceed, options).proceeded
    },

    confirm(scopes, callbacks) {
      let settled = false
      const settleProceed = (): void => {
        if (settled) return
        settled = true
        callbacks.onProceed()
      }
      const settleAbort = (): void => {
        if (settled) return
        settled = true
        callbacks.onAbort()
      }
      return startGuard(scopes, settleProceed, { onAbort: settleAbort }).handle
    },

    async answer(choice) {
      if (!pending || pending.saving) return
      const current = pending
      if (choice === 'cancel') {
        pending = null
        emit()
        current.onAbort?.()
        return
      }
      if (choice === 'discard') {
        const nextCleared = new Set(current.clearedGuardIds)
        nextCleared.add(current.guardId)
        advanceOrProceed(current, nextCleared)
        return
      }
      const entry = entries.get(current.guardId)
      if (!entry) {
        advanceOrProceed(current, current.clearedGuardIds)
        return
      }
      const validationError = entry.getValidationError?.() ?? null
      const saveDisabled = entry.saveDisabled?.() === true
      if (validationError || saveDisabled) {
        pending = { ...current, name: entry.getName(), validationError, saveDisabled }
        emit()
        return
      }
      const savingPending: InternalPending = { ...current, saving: true }
      pending = savingPending
      emit()
      let saved: boolean
      try {
        saved = await entry.save()
      } catch {
        saved = false
      }
      // Stay on the editor if saving failed or if the user kept typing while the save was in flight.
      const liveEntry = entries.get(current.guardId)
      const stillDirty = liveEntry !== undefined && liveEntry.isDirty()
      if (!saved || stillDirty) {
        if (pending === savingPending) {
          pending = null
          emit()
          current.onAbort?.()
          return
        }
        emit()
        return
      }
      if (pending !== savingPending) {
        emit()
        return
      }
      advanceOrProceed(current, current.clearedGuardIds)
    },
  }
}

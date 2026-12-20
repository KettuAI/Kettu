import { useEffect, useId, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import {
  createUnsavedGuardController,
  type UnsavedGuardOptions,
  type UnsavedGuardPendingHandle,
  type UnsavedGuardScope,
  type UnsavedGuardSnapshot,
  type UnsavedPromptAnswer,
} from '@shared/unsaved-guard'

const controller = createUnsavedGuardController()

/** Shared unsaved-guard controller driving `UnsavedGuardHost`. */
export const unsavedGuardController = controller

export function subscribeUnsavedGuard(listener: () => void): () => void {
  return controller.subscribe(listener)
}

export function getUnsavedGuardSnapshot(): UnsavedGuardSnapshot {
  return controller.getSnapshot()
}

export function useUnsavedGuardSnapshot(): UnsavedGuardSnapshot {
  return useSyncExternalStore(
    subscribeUnsavedGuard,
    getUnsavedGuardSnapshot,
    getUnsavedGuardSnapshot,
  )
}

export function hasDirtyUnsavedGuard(
  scopes?: UnsavedGuardScope | readonly UnsavedGuardScope[],
): boolean {
  return controller.hasDirty(scopes)
}

export function runWithoutUnsavedGuard<T>(fn: () => T): T {
  return controller.runWithoutGuard(fn)
}

export function guardNavigation(
  scopes: UnsavedGuardScope | readonly UnsavedGuardScope[],
  proceed: () => void,
  options?: UnsavedGuardOptions,
): boolean {
  return controller.guard(scopes, proceed, options)
}

export function confirmUnsavedGuards(
  scopes: UnsavedGuardScope | readonly UnsavedGuardScope[],
  callbacks: { onProceed: () => void; onAbort: () => void },
): UnsavedGuardPendingHandle {
  return controller.confirm(scopes, callbacks)
}

export function guardSettingsNavigation(
  proceed: () => void,
  options?: { force?: boolean },
): boolean {
  return controller.guard('settings', proceed, options)
}

export function guardMainNavigation(proceed: () => void, options?: { force?: boolean }): boolean {
  return controller.guard('main', proceed, options)
}

export function answerUnsavedGuard(choice: UnsavedPromptAnswer): Promise<void> {
  return controller.answer(choice)
}

/**
 * Registers an editor with the shared unsaved-changes guard for `scope`.
 * Keeps live refs to `dirty`, `name`, `validationError`, and `onSave` so synchronous navigation
 * triggers always read fresh state and Web `beforeunload` reflects dirtiness immediately.
 */
export function useUnsavedGuard({
  scope,
  dirty,
  isDirty,
  name,
  validationError = null,
  onSave,
}: {
  scope: UnsavedGuardScope
  dirty: boolean
  /** Optional live dirty check for synchronous post-save verification before React re-renders. */
  isDirty?: () => boolean
  name: string
  validationError?: string | null
  onSave: () => Promise<boolean> | boolean
}): void {
  const id = useId()
  const stateRef = useRef({ dirty, isDirty, name, validationError, onSave })

  useLayoutEffect(() => {
    stateRef.current = { dirty, isDirty, name, validationError, onSave }
    controller.notifyDirtyChange()
  }, [dirty, isDirty, name, validationError, onSave])

  useEffect(() => {
    return controller.register({
      id,
      scope,
      isDirty: () =>
        stateRef.current.isDirty ? stateRef.current.isDirty() : stateRef.current.dirty,
      getName: () => stateRef.current.name,
      getValidationError: () => stateRef.current.validationError,
      save: () => stateRef.current.onSave(),
    })
  }, [id, scope])
}

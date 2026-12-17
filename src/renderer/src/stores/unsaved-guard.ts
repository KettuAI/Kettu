import { useEffect, useId, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import {
  createUnsavedGuardController,
  type UnsavedGuardScope,
  type UnsavedGuardSnapshot,
  type UnsavedPromptAnswer,
} from '@shared/unsaved-guard'

const controller = createUnsavedGuardController()

function subscribe(listener: () => void): () => void {
  return controller.subscribe(listener)
}

function getSnapshot(): UnsavedGuardSnapshot {
  return controller.getSnapshot()
}

export function useUnsavedGuardSnapshot(): UnsavedGuardSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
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
  options?: { force?: boolean },
): boolean {
  return controller.guard(scopes, proceed, options)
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
  name,
  validationError = null,
  onSave,
}: {
  scope: UnsavedGuardScope
  dirty: boolean
  name: string
  validationError?: string | null
  onSave: () => Promise<boolean> | boolean
}): void {
  const id = useId()
  const stateRef = useRef({ dirty, name, validationError, onSave })

  useLayoutEffect(() => {
    stateRef.current = { dirty, name, validationError, onSave }
    controller.notifyDirtyChange()
  }, [dirty, name, validationError, onSave])

  useEffect(() => {
    return controller.register({
      id,
      scope,
      isDirty: () => stateRef.current.dirty,
      getName: () => stateRef.current.name,
      getValidationError: () => stateRef.current.validationError,
      save: () => stateRef.current.onSave(),
    })
  }, [id, scope])
}

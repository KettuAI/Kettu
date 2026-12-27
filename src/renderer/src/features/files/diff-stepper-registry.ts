// Shared registry of mounted diff previews so the Git menu and command palette can step changes
// without pulling the diff viewer implementation into the startup bundle.

import { useEffect, useRef, type RefObject } from 'react'
import { dialogOpen } from '@renderer/lib/overlay-layers'

export type StepDirection = 1 | -1

export interface ActiveDiffStepper {
  canPrevious: boolean
  canNext: boolean
  step: (direction: StepDirection) => void
}

interface RegisteredDiffStepper extends ActiveDiffStepper {
  view: RefObject<HTMLElement | null>
}

const registeredSteppers = new Set<RegisteredDiffStepper>()
const stepperListeners = new Set<() => void>()

function notifyDiffSteppers(): void {
  for (const listener of stepperListeners) listener()
}

/** Subscribes to changes in mounted diff tabs and their next/previous change availability. */
export function subscribeDiffStepper(listener: () => void): () => void {
  stepperListeners.add(listener)
  return () => {
    stepperListeners.delete(listener)
  }
}

function hasBlockingDialog(ignoreSearch: boolean): boolean {
  if (!ignoreSearch) return dialogOpen()
  if (typeof document === 'undefined') return false
  for (const el of document.querySelectorAll<HTMLElement>(
    '[role="dialog"], [role="alertdialog"]',
  )) {
    if (el.closest('[data-kettu-region="search"]')) continue
    if (el.checkVisibility({ visibilityProperty: true })) return true
  }
  return false
}

/**
 * Returns the currently visible diff tab's stepper using the same focus and dialog rules as
 * `useStepKeys`, or null when no diff tab can be stepped right now.
 */
export function activeDiffStepper(options?: { ignoreSearch?: boolean }): ActiveDiffStepper | null {
  if (typeof document === 'undefined' || registeredSteppers.size === 0) return null
  const ignoreSearch = options?.ignoreSearch === true
  const blocking = hasBlockingDialog(ignoreSearch)
  const candidates: { entry: RegisteredDiffStepper; el: HTMLElement }[] = []
  for (const entry of registeredSteppers) {
    const el = entry.view.current
    if (!el || !el.isConnected || !el.checkVisibility()) continue
    const inDialog = el.closest('[role=dialog]') !== null
    if (blocking ? !inDialog : inDialog) continue
    candidates.push({ entry, el })
  }
  if (candidates.length === 0) return null
  const active = document.activeElement
  const chosen =
    (active ? candidates.find(({ el }) => el.contains(active)) : undefined) ?? candidates[0]!
  return {
    canPrevious: chosen.entry.canPrevious,
    canNext: chosen.entry.canNext,
    step: chosen.entry.step,
  }
}

/** Registers a mounted diff preview so the Git menu and command palette can step its changes. */
export function useRegisterDiffStepper(
  view: RefObject<HTMLElement | null>,
  canPrevious: boolean,
  canNext: boolean,
  step: (direction: StepDirection) => void,
): void {
  const entryRef = useRef<RegisteredDiffStepper | null>(null)
  useEffect(() => {
    const entry: RegisteredDiffStepper = { view, canPrevious, canNext, step }
    entryRef.current = entry
    registeredSteppers.add(entry)
    notifyDiffSteppers()
    return () => {
      registeredSteppers.delete(entry)
      if (entryRef.current === entry) entryRef.current = null
      notifyDiffSteppers()
    }
    // Register once per mounted view ref; capability and callback updates run below.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- view ref is stable across renders
  }, [view])

  useEffect(() => {
    const entry = entryRef.current
    if (!entry) return
    const changed = entry.canPrevious !== canPrevious || entry.canNext !== canNext
    entry.canPrevious = canPrevious
    entry.canNext = canNext
    entry.step = step
    if (changed) notifyDiffSteppers()
  }, [canPrevious, canNext, step])
}

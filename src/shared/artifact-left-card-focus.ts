// Pure keyboard focus and arrow-navigation policy for the Artifact viewer's left navigator card.

import type { ArtifactViewerPlace } from './artifact-switcher'

export type LeftCardCloseReason = 'escape' | 'outside' | 'pick' | 'toggle' | 'blur'

/**
 * Whether keyboard focus currently belongs to this artifact viewer rather than another pane
 * (such as the chat composer or thread beside a side-panel viewer).
 */
export function isFocusWithinArtifactViewer({
  where,
  hasActive,
  activeIsBody,
  activeInsideViewer,
}: {
  where: ArtifactViewerPlace
  hasActive: boolean
  activeIsBody: boolean
  activeInsideViewer: boolean
}): boolean {
  if (activeInsideViewer) return true
  return where === 'main' && (!hasActive || activeIsBody)
}

/**
 * Whether opening or showing the left navigator card should move keyboard focus into it.
 * Explicit user opens always hand off focus; passive transitions into popped mode only do so
 * when focus is already inside the viewer, never stealing focus from an adjacent chat composer.
 */
export function shouldFocusLeftCardOnOpen({
  requestedByUser,
  justPoppedOpen,
  activeInsideCard,
  activeWithinViewer,
}: {
  requestedByUser: boolean
  justPoppedOpen: boolean
  activeInsideCard: boolean
  activeWithinViewer: boolean
}): boolean {
  if (activeInsideCard) return false
  if (requestedByUser) return true
  return justPoppedOpen && activeWithinViewer
}

/**
 * Whether an ArrowUp/ArrowDown key press while the left card is popped over the content should
 * step directly into the card's navigable list items.
 */
export function shouldRoutePoppedLeftCardArrowKey({
  key,
  defaultPrevented,
  metaKey,
  ctrlKey,
  altKey,
  shiftKey,
  editable,
  insideExcludedControl,
  activeWithinViewer,
}: {
  key: string
  defaultPrevented: boolean
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  editable: boolean
  insideExcludedControl: boolean
  activeWithinViewer: boolean
}): boolean {
  if (key !== 'ArrowDown' && key !== 'ArrowUp') return false
  if (defaultPrevented || metaKey || ctrlKey || altKey || shiftKey) return false
  if (editable || insideExcludedControl) return false
  return activeWithinViewer
}

/**
 * Computes the next item index for ArrowDown/ArrowUp fallback routing into a popped left card,
 * clamping at the ends of the list and returning -1 when the list is empty.
 */
export function resolvePoppedLeftCardArrowTargetIndex({
  count,
  activeIndex,
  key,
}: {
  count: number
  activeIndex: number
  key: 'ArrowDown' | 'ArrowUp'
}): number {
  if (count <= 0) return -1
  if (activeIndex < 0 || activeIndex >= count) {
    return key === 'ArrowDown' ? 0 : count - 1
  }
  const next = key === 'ArrowDown' ? activeIndex + 1 : activeIndex - 1
  return Math.max(0, Math.min(count - 1, next))
}

/**
 * Whether closing a popped left card should restore focus back to the trigger button that opened
 * it. Only Escape restores focus; picking a destination or clicking outside leaves focus where the
 * action moved it.
 */
export function shouldRestoreLeftCardOpenerFocus({
  reason,
  openerConnected,
  openerWithinViewer,
  openerDisabled,
}: {
  reason: LeftCardCloseReason
  openerConnected: boolean
  openerWithinViewer: boolean
  openerDisabled: boolean
}): boolean {
  return reason === 'escape' && openerConnected && openerWithinViewer && !openerDisabled
}

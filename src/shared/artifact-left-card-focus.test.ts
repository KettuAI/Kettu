import { describe, expect, it } from 'vitest'
import {
  isFocusWithinArtifactViewer,
  resolvePoppedLeftCardArrowTargetIndex,
  shouldFocusLeftCardOnOpen,
  shouldRestoreLeftCardOpenerFocus,
  shouldRoutePoppedLeftCardArrowKey,
} from './artifact-left-card-focus'

describe('isFocusWithinArtifactViewer', () => {
  it('accepts focus inside the viewer in both main and side panel placements', () => {
    expect(
      isFocusWithinArtifactViewer({
        where: 'panel',
        hasActive: true,
        activeIsBody: false,
        activeInsideViewer: true,
      }),
    ).toBe(true)
    expect(
      isFocusWithinArtifactViewer({
        where: 'main',
        hasActive: true,
        activeIsBody: false,
        activeInsideViewer: true,
      }),
    ).toBe(true)
  })

  it('rejects document.body or external pane focus in the side panel so chat is never hijacked', () => {
    expect(
      isFocusWithinArtifactViewer({
        where: 'panel',
        hasActive: true,
        activeIsBody: true,
        activeInsideViewer: false,
      }),
    ).toBe(false)
    expect(
      isFocusWithinArtifactViewer({
        where: 'panel',
        hasActive: true,
        activeIsBody: false,
        activeInsideViewer: false,
      }),
    ).toBe(false)
  })

  it('allows body or empty focus when the artifact occupies the main area', () => {
    expect(
      isFocusWithinArtifactViewer({
        where: 'main',
        hasActive: true,
        activeIsBody: true,
        activeInsideViewer: false,
      }),
    ).toBe(true)
    expect(
      isFocusWithinArtifactViewer({
        where: 'main',
        hasActive: false,
        activeIsBody: false,
        activeInsideViewer: false,
      }),
    ).toBe(true)
  })
})

describe('shouldFocusLeftCardOnOpen', () => {
  it('moves focus into the left card when the user explicitly opens it from the page chip', () => {
    expect(
      shouldFocusLeftCardOnOpen({
        requestedByUser: true,
        justPoppedOpen: true,
        activeInsideCard: false,
        activeWithinViewer: true,
      }),
    ).toBe(true)
    expect(
      shouldFocusLeftCardOnOpen({
        requestedByUser: true,
        justPoppedOpen: false,
        activeInsideCard: false,
        activeWithinViewer: true,
      }),
    ).toBe(true)
  })

  it('moves focus when a popped left card opens while focus is inside the viewer', () => {
    expect(
      shouldFocusLeftCardOnOpen({
        requestedByUser: false,
        justPoppedOpen: true,
        activeInsideCard: false,
        activeWithinViewer: true,
      }),
    ).toBe(true)
  })

  it('does not steal focus when the card is already focused, docked on mount, or chat holds focus', () => {
    expect(
      shouldFocusLeftCardOnOpen({
        requestedByUser: true,
        justPoppedOpen: true,
        activeInsideCard: true,
        activeWithinViewer: true,
      }),
    ).toBe(false)
    expect(
      shouldFocusLeftCardOnOpen({
        requestedByUser: false,
        justPoppedOpen: false,
        activeInsideCard: false,
        activeWithinViewer: true,
      }),
    ).toBe(false)
    expect(
      shouldFocusLeftCardOnOpen({
        requestedByUser: false,
        justPoppedOpen: true,
        activeInsideCard: false,
        activeWithinViewer: false,
      }),
    ).toBe(false)
  })
})

describe('shouldRoutePoppedLeftCardArrowKey', () => {
  const base = {
    key: 'ArrowDown',
    defaultPrevented: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    editable: false,
    insideExcludedControl: false,
    activeWithinViewer: true,
  }

  it('routes unmodified ArrowDown and ArrowUp while focus is on the viewer chip or stage', () => {
    expect(shouldRoutePoppedLeftCardArrowKey(base)).toBe(true)
    expect(shouldRoutePoppedLeftCardArrowKey({ ...base, key: 'ArrowUp' })).toBe(true)
  })

  it('ignores non-vertical keys, modified keys, already handled events, and excluded controls', () => {
    expect(shouldRoutePoppedLeftCardArrowKey({ ...base, key: 'ArrowLeft' })).toBe(false)
    expect(shouldRoutePoppedLeftCardArrowKey({ ...base, defaultPrevented: true })).toBe(false)
    expect(shouldRoutePoppedLeftCardArrowKey({ ...base, metaKey: true })).toBe(false)
    expect(shouldRoutePoppedLeftCardArrowKey({ ...base, ctrlKey: true })).toBe(false)
    expect(shouldRoutePoppedLeftCardArrowKey({ ...base, altKey: true })).toBe(false)
    expect(shouldRoutePoppedLeftCardArrowKey({ ...base, shiftKey: true })).toBe(false)
    expect(shouldRoutePoppedLeftCardArrowKey({ ...base, editable: true })).toBe(false)
    expect(shouldRoutePoppedLeftCardArrowKey({ ...base, insideExcludedControl: true })).toBe(false)
    expect(shouldRoutePoppedLeftCardArrowKey({ ...base, activeWithinViewer: false })).toBe(false)
  })
})

describe('resolvePoppedLeftCardArrowTargetIndex', () => {
  it('steps from the active item and clamps at list boundaries', () => {
    expect(
      resolvePoppedLeftCardArrowTargetIndex({ count: 4, activeIndex: 1, key: 'ArrowDown' }),
    ).toBe(2)
    expect(
      resolvePoppedLeftCardArrowTargetIndex({ count: 4, activeIndex: 1, key: 'ArrowUp' }),
    ).toBe(0)
    expect(
      resolvePoppedLeftCardArrowTargetIndex({ count: 4, activeIndex: 3, key: 'ArrowDown' }),
    ).toBe(3)
    expect(
      resolvePoppedLeftCardArrowTargetIndex({ count: 4, activeIndex: 0, key: 'ArrowUp' }),
    ).toBe(0)
  })

  it('lands at the start or end when no item is active and returns -1 for empty lists', () => {
    expect(
      resolvePoppedLeftCardArrowTargetIndex({ count: 3, activeIndex: -1, key: 'ArrowDown' }),
    ).toBe(0)
    expect(
      resolvePoppedLeftCardArrowTargetIndex({ count: 3, activeIndex: -1, key: 'ArrowUp' }),
    ).toBe(2)
    expect(
      resolvePoppedLeftCardArrowTargetIndex({ count: 0, activeIndex: -1, key: 'ArrowDown' }),
    ).toBe(-1)
  })
})

describe('shouldRestoreLeftCardOpenerFocus', () => {
  const base = {
    reason: 'escape' as const,
    openerConnected: true,
    openerWithinViewer: true,
    openerDisabled: false,
  }

  it('restores opener focus only on Escape when the opener is active inside the viewer', () => {
    expect(shouldRestoreLeftCardOpenerFocus(base)).toBe(true)
    expect(shouldRestoreLeftCardOpenerFocus({ ...base, reason: 'pick' })).toBe(false)
    expect(shouldRestoreLeftCardOpenerFocus({ ...base, reason: 'outside' })).toBe(false)
    expect(shouldRestoreLeftCardOpenerFocus({ ...base, reason: 'toggle' })).toBe(false)
    expect(shouldRestoreLeftCardOpenerFocus({ ...base, reason: 'blur' })).toBe(false)
    expect(shouldRestoreLeftCardOpenerFocus({ ...base, openerConnected: false })).toBe(false)
    expect(shouldRestoreLeftCardOpenerFocus({ ...base, openerWithinViewer: false })).toBe(false)
    expect(shouldRestoreLeftCardOpenerFocus({ ...base, openerDisabled: true })).toBe(false)
  })
})

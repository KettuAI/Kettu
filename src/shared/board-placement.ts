// Pure board placement eligibility, new-session default policy, and draft-to-session handoff logic.

import {
  applyNewSessionFloatingBoardDefault,
  clearPanelFloatingBoardAutoHidden,
  handoffFloatingBoardAutoHidden,
} from './floating-board-auto-hide'

/** Where the session board sits relative to the thread: floating cards or side panel tab. */
export type BoardPlacement = 'floating' | 'side'

/** Validates a persisted board placement, defaulting existing and invalid values to `'floating'`. */
export function readBoardPlacement(value: unknown): BoardPlacement {
  return value === 'side' ? 'side' : 'floating'
}

/** Whether newly created sessions automatically open the right-hand session board. */
export type NewSessionBoardMode = 'off' | 'wide' | 'last'

/** Validates a persisted new-session board mode, defaulting existing and invalid values to `'off'`. */
export function readNewSessionBoardMode(value: unknown): NewSessionBoardMode {
  return value === 'wide' || value === 'last' ? value : 'off'
}

export interface FloatingBoardEligibility {
  readonly boardPlacement: BoardPlacement
  readonly phone: boolean
  readonly isBot: boolean
  readonly isTask: boolean
  readonly isNoProjectDraft: boolean
}

/**
 * Whether a panel currently uses floating board layout: requires `'floating'` placement, a
 * non-phone viewport, and a host view that mounts a floating board stage (regular sessions and
 * New session drafts with a selected project). Narrow desktop stages (`< 720px`) remain floating
 * as a top-right overlay instead of falling back to the side panel.
 */
export function canPanelFloatBoard(input: FloatingBoardEligibility): boolean {
  return (
    input.boardPlacement === 'floating' &&
    !input.phone &&
    !input.isBot &&
    !input.isTask &&
    !input.isNoProjectDraft
  )
}

export interface NewSessionBoardDefaultPolicy {
  readonly newSessionBoardMode: NewSessionBoardMode
  readonly boardLastOpen: boolean
  readonly wide: boolean
  readonly phone: boolean
  readonly explicitDraftChoice?: boolean
}

/**
 * Resolves whether a freshly created session should auto-open the right-hand board under the
 * configured `newSessionBoardMode`. Any explicit manual open/close recorded on the New session
 * draft overrides the default policy so opening and closing the board before sending stays closed.
 */
export function shouldAutoOpenNewSessionBoardPolicy(input: NewSessionBoardDefaultPolicy): boolean {
  if (input.explicitDraftChoice !== undefined) return false
  if (input.newSessionBoardMode === 'off') return false
  if (input.phone || !input.wide) return false
  if (input.newSessionBoardMode === 'wide') return true
  return input.boardLastOpen === true
}

export interface DraftBoardHandoffInput {
  readonly from: string
  readonly to: string
  readonly floatingBoardOpen: Record<string, true>
  readonly floatingBoardAutoHidden: Record<string, true>
  readonly narrowBoardPanels: Record<string, true>
  readonly boardDraftChoice: Record<string, boolean>
  /** Whether the created session (`to`) currently uses floating board layout. */
  readonly isTargetFloating: boolean
  /** Whether the handed side panel was showing a docked `'board'` tab (e.g. phone -> desktop resize). */
  readonly wasDockedBoardShown: boolean
  /** Whether `to` has a visible non-board side panel open after handoff. */
  readonly hasVisibleSidePanel: boolean
  readonly autoHideFloatingBoard: boolean
  readonly newSessionBoardMode: NewSessionBoardMode
  readonly boardLastOpen: boolean
  readonly wide: boolean
  readonly phone: boolean
}

export interface DraftBoardHandoffResult {
  readonly floatingBoardOpen: Record<string, true>
  readonly floatingBoardAutoHidden: Record<string, true>
  readonly narrowBoardPanels: Record<string, true>
  readonly boardDraftChoice: Record<string, boolean>
  readonly explicitDraftChoice: boolean | undefined
  /** True when `to` floats and any stale docked `'board'` tab/order must be stripped. */
  readonly shouldUndockSideBoard: boolean
  /** True when `to` docks in the side panel and the default policy opens its `'board'` tab. */
  readonly shouldOpenDockedBoard: boolean
}

function movePanelEntry<T>(record: Record<string, T>, from: string, to: string): Record<string, T> {
  const hadFrom = from in record
  const hadTo = to in record
  if (from === to || (!hadFrom && !hadTo)) return record
  const next = { ...record }
  const value = next[from]
  delete next[from]
  delete next[to]
  if (hadFrom && value !== undefined) next[to] = value
  return next
}

/**
 * Hands off a New session draft panel's board state (floating open/auto-hidden flags, narrow-stage
 * overlay measurement, and explicit manual draft override) to the newly created session `to`, then
 * applies the new-session board default policy when no explicit draft override was recorded.
 */
export function handoffDraftBoardState(input: DraftBoardHandoffInput): DraftBoardHandoffResult {
  const explicitDraftChoice = input.boardDraftChoice[input.from]
  let boardDraftChoice = input.boardDraftChoice
  if (input.from in input.boardDraftChoice) {
    const next = { ...input.boardDraftChoice }
    delete next[input.from]
    boardDraftChoice = next
  }

  let floatingBoardOpen = movePanelEntry(input.floatingBoardOpen, input.from, input.to)
  let floatingBoardAutoHidden = handoffFloatingBoardAutoHidden(
    input.floatingBoardAutoHidden,
    input.from,
    input.to,
  )
  const narrowBoardPanels = movePanelEntry(input.narrowBoardPanels, input.from, input.to)

  if (input.isTargetFloating && input.wasDockedBoardShown) {
    if (floatingBoardOpen[input.to] !== true) {
      floatingBoardOpen = { ...floatingBoardOpen }
      delete floatingBoardOpen[input.to]
      floatingBoardOpen[input.to] = true
    }
    floatingBoardAutoHidden = clearPanelFloatingBoardAutoHidden(floatingBoardAutoHidden, input.to)
  }

  const shouldAutoOpen = shouldAutoOpenNewSessionBoardPolicy({
    newSessionBoardMode: input.newSessionBoardMode,
    boardLastOpen: input.boardLastOpen,
    wide: input.wide,
    phone: input.phone,
    explicitDraftChoice,
  })

  let shouldOpenDockedBoard = false
  if (shouldAutoOpen) {
    if (input.isTargetFloating) {
      const applied = applyNewSessionFloatingBoardDefault(
        { open: floatingBoardOpen, autoHidden: floatingBoardAutoHidden },
        input.to,
        {
          sidePanelOpen: input.hasVisibleSidePanel,
          enabled: input.autoHideFloatingBoard,
        },
      )
      floatingBoardOpen = applied.open
      floatingBoardAutoHidden = applied.autoHidden
    } else if (!input.wasDockedBoardShown && !input.hasVisibleSidePanel) {
      shouldOpenDockedBoard = true
    }
  }

  return {
    floatingBoardOpen,
    floatingBoardAutoHidden,
    narrowBoardPanels,
    boardDraftChoice,
    explicitDraftChoice,
    shouldUndockSideBoard: input.isTargetFloating,
    shouldOpenDockedBoard,
  }
}

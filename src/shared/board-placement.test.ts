import { describe, expect, it } from 'vitest'
import {
  canPanelFloatBoard,
  handoffDraftBoardState,
  readBoardPlacement,
  readNewSessionBoardMode,
  shouldAutoOpenNewSessionBoardPolicy,
} from './board-placement'
import {
  applyManualFloatingBoardChange,
  reconcileFloatingBoardSidePanelTransition,
  type FloatingBoardAutoHideMaps,
} from './floating-board-auto-hide'

describe('board-placement and New session draft handoff', () => {
  describe('validators', () => {
    it('normalizes persisted board placement values', () => {
      expect(readBoardPlacement('floating')).toBe('floating')
      expect(readBoardPlacement('side')).toBe('side')
      expect(readBoardPlacement(undefined)).toBe('floating')
      expect(readBoardPlacement('invalid')).toBe('floating')
    })

    it('normalizes persisted new-session board mode values', () => {
      expect(readNewSessionBoardMode('off')).toBe('off')
      expect(readNewSessionBoardMode('wide')).toBe('wide')
      expect(readNewSessionBoardMode('last')).toBe('last')
      expect(readNewSessionBoardMode(undefined)).toBe('off')
      expect(readNewSessionBoardMode('auto')).toBe('off')
    })
  })

  describe('canPanelFloatBoard', () => {
    it('allows floating boards on regular sessions and New session drafts with a project', () => {
      expect(
        canPanelFloatBoard({
          boardPlacement: 'floating',
          phone: false,
          isBot: false,
          isTask: false,
          isNoProjectDraft: false,
        }),
      ).toBe(true)
    })

    it('docks boards in side mode, on phone viewports, and for bots, tasks, and no-project drafts', () => {
      expect(
        canPanelFloatBoard({
          boardPlacement: 'side',
          phone: false,
          isBot: false,
          isTask: false,
          isNoProjectDraft: false,
        }),
      ).toBe(false)

      expect(
        canPanelFloatBoard({
          boardPlacement: 'floating',
          phone: true,
          isBot: false,
          isTask: false,
          isNoProjectDraft: false,
        }),
      ).toBe(false)

      expect(
        canPanelFloatBoard({
          boardPlacement: 'floating',
          phone: false,
          isBot: true,
          isTask: false,
          isNoProjectDraft: false,
        }),
      ).toBe(false)

      expect(
        canPanelFloatBoard({
          boardPlacement: 'floating',
          phone: false,
          isBot: false,
          isTask: true,
          isNoProjectDraft: false,
        }),
      ).toBe(false)

      expect(
        canPanelFloatBoard({
          boardPlacement: 'floating',
          phone: false,
          isBot: false,
          isTask: false,
          isNoProjectDraft: true,
        }),
      ).toBe(false)
    })
  })

  describe('shouldAutoOpenNewSessionBoardPolicy', () => {
    it('respects mode, viewport width, phone guard, and explicit draft override', () => {
      expect(
        shouldAutoOpenNewSessionBoardPolicy({
          newSessionBoardMode: 'off',
          boardLastOpen: true,
          wide: true,
          phone: false,
        }),
      ).toBe(false)

      expect(
        shouldAutoOpenNewSessionBoardPolicy({
          newSessionBoardMode: 'wide',
          boardLastOpen: false,
          wide: true,
          phone: false,
        }),
      ).toBe(true)

      expect(
        shouldAutoOpenNewSessionBoardPolicy({
          newSessionBoardMode: 'wide',
          boardLastOpen: true,
          wide: false,
          phone: false,
        }),
      ).toBe(false)

      expect(
        shouldAutoOpenNewSessionBoardPolicy({
          newSessionBoardMode: 'wide',
          boardLastOpen: true,
          wide: true,
          phone: true,
        }),
      ).toBe(false)

      expect(
        shouldAutoOpenNewSessionBoardPolicy({
          newSessionBoardMode: 'last',
          boardLastOpen: true,
          wide: true,
          phone: false,
        }),
      ).toBe(true)

      expect(
        shouldAutoOpenNewSessionBoardPolicy({
          newSessionBoardMode: 'last',
          boardLastOpen: false,
          wide: true,
          phone: false,
        }),
      ).toBe(false)

      // Explicit manual choice on New session draft always overrides default auto-open.
      expect(
        shouldAutoOpenNewSessionBoardPolicy({
          newSessionBoardMode: 'wide',
          boardLastOpen: true,
          wide: true,
          phone: false,
          explicitDraftChoice: false,
        }),
      ).toBe(false)
    })
  })

  describe('floating mode New session -> Pending -> Session handoff (#5718 AC1)', () => {
    const draftPanel = 'new-session:/repo'
    const sessionId = 'sess-1'

    it('opens floating board directly on New session and hands it off seamlessly without side-panel jump', () => {
      const draftFloating = canPanelFloatBoard({
        boardPlacement: 'floating',
        phone: false,
        isBot: false,
        isTask: false,
        isNoProjectDraft: false,
      })
      expect(draftFloating).toBe(true)

      // User clicks top-right Board on New session -> opens floating board directly (no side panel).
      const toggled = applyManualFloatingBoardChange({ open: {}, autoHidden: {} }, draftPanel)
      expect(toggled.nextOpen).toBe(true)
      expect(toggled.open).toEqual({ [draftPanel]: true })

      // PendingSessionView reuses the exact same draftPanel key; then showCreatedSession hands off.
      const handed = handoffDraftBoardState({
        from: draftPanel,
        to: sessionId,
        floatingBoardOpen: toggled.open,
        floatingBoardAutoHidden: toggled.autoHidden,
        narrowBoardPanels: {},
        boardDraftChoice: { [draftPanel]: true },
        isTargetFloating: true,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: false,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'off',
        boardLastOpen: true,
        wide: true,
        phone: false,
      })

      expect(handed.floatingBoardOpen).toEqual({ [sessionId]: true })
      expect(handed.floatingBoardOpen[draftPanel]).toBeUndefined()
      expect(handed.floatingBoardAutoHidden).toEqual({})
      expect(handed.boardDraftChoice).toEqual({})
      expect(handed.shouldUndockSideBoard).toBe(true)
      expect(handed.shouldOpenDockedBoard).toBe(false)
    })

    it('preserves auto-hide mutual exclusion across New session and created session handoff', () => {
      // 1. Open floating board on New session.
      const opened = applyManualFloatingBoardChange({ open: {}, autoHidden: {} }, draftPanel)
      expect(opened.open).toEqual({ [draftPanel]: true })

      // 2. Opening Files side panel on New session auto-hides the floating board.
      const hidden = reconcileFloatingBoardSidePanelTransition(opened, draftPanel, {
        wasSidePanelOpen: false,
        isSidePanelOpen: true,
        enabled: true,
        floating: true,
      })
      expect(hidden.open).toEqual({})
      expect(hidden.autoHidden).toEqual({ [draftPanel]: true })

      // 3. Sending first message transfers autoHidden to the created session without double-opening.
      const handed = handoffDraftBoardState({
        from: draftPanel,
        to: sessionId,
        floatingBoardOpen: hidden.open,
        floatingBoardAutoHidden: hidden.autoHidden,
        narrowBoardPanels: {},
        boardDraftChoice: { [draftPanel]: true },
        isTargetFloating: true,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: true,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'wide',
        boardLastOpen: true,
        wide: true,
        phone: false,
      })
      expect(handed.floatingBoardOpen).toEqual({})
      expect(handed.floatingBoardAutoHidden).toEqual({ [sessionId]: true })

      // 4. Closing Files side panel on the created session restores the floating board.
      const restored = reconcileFloatingBoardSidePanelTransition(
        { open: handed.floatingBoardOpen, autoHidden: handed.floatingBoardAutoHidden },
        sessionId,
        {
          wasSidePanelOpen: true,
          isSidePanelOpen: false,
          enabled: true,
          floating: true,
        },
      )
      expect(restored.open).toEqual({ [sessionId]: true })
      expect(restored.autoHidden).toEqual({})
    })

    it('collapses an open side panel when manually opening floating board on New session with auto-hide enabled', () => {
      const opened = applyManualFloatingBoardChange(
        { open: {}, autoHidden: {} },
        draftPanel,
        undefined,
        { enabled: true, sidePanelOpen: true },
      )
      expect(opened.nextOpen).toBe(true)
      expect(opened.shouldCollapseSidePanel).toBe(true)
      expect(opened.open).toEqual({ [draftPanel]: true })
      expect(opened.autoHidden).toEqual({})
    })

    it('defers default-open floating board into autoHidden when draft already had Files open', () => {
      const handed = handoffDraftBoardState({
        from: draftPanel,
        to: sessionId,
        floatingBoardOpen: {},
        floatingBoardAutoHidden: {},
        narrowBoardPanels: {},
        boardDraftChoice: {},
        isTargetFloating: true,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: true,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'wide',
        boardLastOpen: false,
        wide: true,
        phone: false,
      })
      expect(handed.floatingBoardOpen).toEqual({})
      expect(handed.floatingBoardAutoHidden).toEqual({ [sessionId]: true })
    })
  })

  describe('docked mode before and after handoff (#5718 AC2)', () => {
    const draftPanel = 'new-session:/repo'
    const sessionId = 'sess-2'

    it('keeps manually opened board docked in the right side panel before and after sending', () => {
      const targetFloating = canPanelFloatBoard({
        boardPlacement: 'side',
        phone: false,
        isBot: false,
        isTask: false,
        isNoProjectDraft: false,
      })
      expect(targetFloating).toBe(false)

      const handed = handoffDraftBoardState({
        from: draftPanel,
        to: sessionId,
        floatingBoardOpen: {},
        floatingBoardAutoHidden: {},
        narrowBoardPanels: {},
        boardDraftChoice: { [draftPanel]: true },
        isTargetFloating: targetFloating,
        wasDockedBoardShown: true,
        hasVisibleSidePanel: true,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'wide',
        boardLastOpen: true,
        wide: true,
        phone: false,
      })

      expect(handed.floatingBoardOpen).toEqual({})
      expect(handed.floatingBoardAutoHidden).toEqual({})
      expect(handed.shouldUndockSideBoard).toBe(false)
      expect(handed.shouldOpenDockedBoard).toBe(false)
      expect(handed.boardDraftChoice).toEqual({})
    })

    it('auto-opens docked board on created session when untouched on draft with wide default enabled', () => {
      const handed = handoffDraftBoardState({
        from: draftPanel,
        to: sessionId,
        floatingBoardOpen: {},
        floatingBoardAutoHidden: {},
        narrowBoardPanels: {},
        boardDraftChoice: {},
        isTargetFloating: false,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: false,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'wide',
        boardLastOpen: false,
        wide: true,
        phone: false,
      })

      expect(handed.floatingBoardOpen).toEqual({})
      expect(handed.shouldUndockSideBoard).toBe(false)
      expect(handed.shouldOpenDockedBoard).toBe(true)
    })

    it('does not override another open side tab when auto-opening docked board', () => {
      const handed = handoffDraftBoardState({
        from: draftPanel,
        to: sessionId,
        floatingBoardOpen: {},
        floatingBoardAutoHidden: {},
        narrowBoardPanels: {},
        boardDraftChoice: {},
        isTargetFloating: false,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: true,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'wide',
        boardLastOpen: false,
        wide: true,
        phone: false,
      })

      expect(handed.shouldOpenDockedBoard).toBe(false)
    })
  })

  describe('manual open-then-close before sending with default-open enabled (#5718 AC3)', () => {
    const draftPanel = 'new-session:/repo'

    it('keeps floating board closed after sending when opened then closed on New session (wide mode)', () => {
      let state: FloatingBoardAutoHideMaps = { open: {}, autoHidden: {} }
      // Open then close on New session before sending.
      const opened = applyManualFloatingBoardChange(state, draftPanel)
      state = { open: opened.open, autoHidden: opened.autoHidden }
      const closed = applyManualFloatingBoardChange(state, draftPanel)
      expect(closed.nextOpen).toBe(false)
      expect(closed.open).toEqual({})

      const firstSend = handoffDraftBoardState({
        from: draftPanel,
        to: 'sess-closed',
        floatingBoardOpen: closed.open,
        floatingBoardAutoHidden: closed.autoHidden,
        narrowBoardPanels: {},
        boardDraftChoice: { [draftPanel]: false },
        isTargetFloating: true,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: false,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'wide',
        boardLastOpen: false,
        wide: true,
        phone: false,
      })

      expect(firstSend.explicitDraftChoice).toBe(false)
      expect(firstSend.floatingBoardOpen).toEqual({})
      expect(firstSend.floatingBoardAutoHidden).toEqual({})
      expect(firstSend.shouldOpenDockedBoard).toBe(false)
      expect(firstSend.boardDraftChoice).toEqual({})

      // A subsequent fresh New session in the same project without manual override still auto-opens.
      const secondSend = handoffDraftBoardState({
        from: draftPanel,
        to: 'sess-next',
        floatingBoardOpen: firstSend.floatingBoardOpen,
        floatingBoardAutoHidden: firstSend.floatingBoardAutoHidden,
        narrowBoardPanels: firstSend.narrowBoardPanels,
        boardDraftChoice: firstSend.boardDraftChoice,
        isTargetFloating: true,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: false,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'wide',
        boardLastOpen: false,
        wide: true,
        phone: false,
      })
      expect(secondSend.floatingBoardOpen).toEqual({ 'sess-next': true })
    })

    it('keeps floating board closed when opened, auto-hidden by Files, then explicitly closed before sending', () => {
      const opened = applyManualFloatingBoardChange({ open: {}, autoHidden: {} }, draftPanel)
      const hidden = reconcileFloatingBoardSidePanelTransition(opened, draftPanel, {
        wasSidePanelOpen: false,
        isSidePanelOpen: true,
        enabled: true,
        floating: true,
      })
      const explicitlyClosed = applyManualFloatingBoardChange(hidden, draftPanel, false)
      expect(explicitlyClosed.open).toEqual({})
      expect(explicitlyClosed.autoHidden).toEqual({})

      const handed = handoffDraftBoardState({
        from: draftPanel,
        to: 'sess-explicit-close',
        floatingBoardOpen: explicitlyClosed.open,
        floatingBoardAutoHidden: explicitlyClosed.autoHidden,
        narrowBoardPanels: {},
        boardDraftChoice: { [draftPanel]: false },
        isTargetFloating: true,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: true,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'wide',
        boardLastOpen: true,
        wide: true,
        phone: false,
      })
      expect(handed.floatingBoardOpen).toEqual({})
      expect(handed.floatingBoardAutoHidden).toEqual({})
    })

    it('keeps docked board closed after sending when opened then closed on New session (wide mode)', () => {
      const handed = handoffDraftBoardState({
        from: draftPanel,
        to: 'sess-docked-closed',
        floatingBoardOpen: {},
        floatingBoardAutoHidden: {},
        narrowBoardPanels: {},
        boardDraftChoice: { [draftPanel]: false },
        isTargetFloating: false,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: false,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'wide',
        boardLastOpen: false,
        wide: true,
        phone: false,
      })

      expect(handed.floatingBoardOpen).toEqual({})
      expect(handed.shouldOpenDockedBoard).toBe(false)
      expect(handed.boardDraftChoice).toEqual({})
    })
  })

  describe('narrow desktop stage overlay and phone responsive fallback (#5718 AC4)', () => {
    const draftPanel = 'new-session:/repo'
    const sessionId = 'sess-narrow'

    it('transfers narrow-stage overlay state from draft to created session without side-panel fallback', () => {
      expect(
        canPanelFloatBoard({
          boardPlacement: 'floating',
          phone: false,
          isBot: false,
          isTask: false,
          isNoProjectDraft: false,
        }),
      ).toBe(true)

      const handed = handoffDraftBoardState({
        from: draftPanel,
        to: sessionId,
        floatingBoardOpen: { [draftPanel]: true },
        floatingBoardAutoHidden: {},
        narrowBoardPanels: { [draftPanel]: true, 'other-sess': true },
        boardDraftChoice: { [draftPanel]: true },
        isTargetFloating: true,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: false,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'wide',
        boardLastOpen: true,
        wide: false,
        phone: false,
      })

      expect(handed.floatingBoardOpen).toEqual({ [sessionId]: true })
      expect(handed.narrowBoardPanels).toEqual({ 'other-sess': true, [sessionId]: true })
      expect(handed.narrowBoardPanels[draftPanel]).toBeUndefined()
      expect(handed.shouldOpenDockedBoard).toBe(false)
    })

    it('falls back cleanly to side panel on phone viewports without duplicate boards', () => {
      const phoneFloating = canPanelFloatBoard({
        boardPlacement: 'floating',
        phone: true,
        isBot: false,
        isTask: false,
        isNoProjectDraft: false,
      })
      expect(phoneFloating).toBe(false)

      const handed = handoffDraftBoardState({
        from: draftPanel,
        to: sessionId,
        floatingBoardOpen: {},
        floatingBoardAutoHidden: {},
        narrowBoardPanels: {},
        boardDraftChoice: { [draftPanel]: true },
        isTargetFloating: phoneFloating,
        wasDockedBoardShown: true,
        hasVisibleSidePanel: true,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'wide',
        boardLastOpen: true,
        wide: false,
        phone: true,
      })

      expect(handed.floatingBoardOpen).toEqual({})
      expect(handed.shouldUndockSideBoard).toBe(false)
      expect(handed.shouldOpenDockedBoard).toBe(false)
    })

    it('migrates a docked draft board cleanly to floating without duplicates after resizing from phone to desktop', () => {
      const handed = handoffDraftBoardState({
        from: draftPanel,
        to: sessionId,
        floatingBoardOpen: {},
        floatingBoardAutoHidden: { [draftPanel]: true },
        narrowBoardPanels: {},
        boardDraftChoice: { [draftPanel]: true },
        isTargetFloating: true,
        wasDockedBoardShown: true,
        hasVisibleSidePanel: false,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'off',
        boardLastOpen: true,
        wide: true,
        phone: false,
      })

      expect(handed.floatingBoardOpen).toEqual({ [sessionId]: true })
      expect(handed.floatingBoardAutoHidden).toEqual({})
      expect(handed.shouldUndockSideBoard).toBe(true)
      expect(handed.shouldOpenDockedBoard).toBe(false)
    })

    it('auto-opens floating board on created scratch session when transitioning from a no-project draft', () => {
      const noProjectPanel = 'new-session:no-project:local'
      expect(
        canPanelFloatBoard({
          boardPlacement: 'floating',
          phone: false,
          isBot: false,
          isTask: false,
          isNoProjectDraft: true,
        }),
      ).toBe(false)

      const handed = handoffDraftBoardState({
        from: noProjectPanel,
        to: 'sess-scratch',
        floatingBoardOpen: {},
        floatingBoardAutoHidden: {},
        narrowBoardPanels: {},
        boardDraftChoice: {},
        isTargetFloating: true,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: false,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'wide',
        boardLastOpen: false,
        wide: true,
        phone: false,
      })

      expect(handed.floatingBoardOpen).toEqual({ 'sess-scratch': true })
      expect(handed.floatingBoardAutoHidden).toEqual({})
      expect(handed.shouldOpenDockedBoard).toBe(false)
    })

    it('preserves map references on no-op handoff and clears stale target entries', () => {
      const open: Record<string, true> = { other: true }
      const autoHidden: Record<string, true> = { other: true }
      const narrow: Record<string, true> = { other: true }
      const choices: Record<string, boolean> = {}

      const noop = handoffDraftBoardState({
        from: draftPanel,
        to: sessionId,
        floatingBoardOpen: open,
        floatingBoardAutoHidden: autoHidden,
        narrowBoardPanels: narrow,
        boardDraftChoice: choices,
        isTargetFloating: true,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: false,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'off',
        boardLastOpen: false,
        wide: true,
        phone: false,
      })

      expect(noop.floatingBoardOpen).toBe(open)
      expect(noop.floatingBoardAutoHidden).toBe(autoHidden)
      expect(noop.narrowBoardPanels).toBe(narrow)
      expect(noop.boardDraftChoice).toBe(choices)

      // Stale entries under `to` are cleared if the draft had none.
      const cleaned = handoffDraftBoardState({
        from: draftPanel,
        to: sessionId,
        floatingBoardOpen: { [sessionId]: true },
        floatingBoardAutoHidden: { [sessionId]: true },
        narrowBoardPanels: { [sessionId]: true },
        boardDraftChoice: {},
        isTargetFloating: true,
        wasDockedBoardShown: false,
        hasVisibleSidePanel: false,
        autoHideFloatingBoard: true,
        newSessionBoardMode: 'off',
        boardLastOpen: false,
        wide: true,
        phone: false,
      })
      expect(cleaned.floatingBoardOpen).toEqual({})
      expect(cleaned.floatingBoardAutoHidden).toEqual({})
      expect(cleaned.narrowBoardPanels).toEqual({})
    })
  })
})

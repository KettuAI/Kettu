import { describe, expect, it } from 'vitest'
import {
  applyManualFloatingBoardChange,
  applyNewSessionFloatingBoardDefault,
  clearAllFloatingBoardAutoHidden,
  clearPanelFloatingBoardAutoHidden,
  handoffFloatingBoardAutoHidden,
  reconcileFloatingBoardSidePanelMapTransition,
  reconcileFloatingBoardSidePanelTransition,
  type FloatingBoardAutoHideMaps,
} from './floating-board-auto-hide'

describe('floating-board-auto-hide state machine', () => {
  describe('reconcileFloatingBoardSidePanelTransition', () => {
    it('auto-hides an expanded floating board when the right side panel opens and restores it when closed', () => {
      const initial: FloatingBoardAutoHideMaps = {
        open: { s1: true },
        autoHidden: {},
      }

      const hidden = reconcileFloatingBoardSidePanelTransition(initial, 's1', {
        wasSidePanelOpen: false,
        isSidePanelOpen: true,
        enabled: true,
        floating: true,
      })
      expect(hidden.changed).toBe(true)
      expect(hidden.openChanged).toBe(true)
      expect(hidden.autoHiddenChanged).toBe(true)
      expect(hidden.open).toEqual({})
      expect(hidden.autoHidden).toEqual({ s1: true })

      // Switching tabs while side panel remains open preserves the auto-hidden state.
      const switched = reconcileFloatingBoardSidePanelTransition(hidden, 's1', {
        wasSidePanelOpen: true,
        isSidePanelOpen: true,
        enabled: true,
        floating: true,
      })
      expect(switched.changed).toBe(false)
      expect(switched.open).toBe(hidden.open)
      expect(switched.autoHidden).toBe(hidden.autoHidden)

      // Collapsing the side panel restores the floating board and clears the temporary marker.
      const restored = reconcileFloatingBoardSidePanelTransition(switched, 's1', {
        wasSidePanelOpen: true,
        isSidePanelOpen: false,
        enabled: true,
        floating: true,
      })
      expect(restored.changed).toBe(true)
      expect(restored.openChanged).toBe(true)
      expect(restored.autoHiddenChanged).toBe(true)
      expect(restored.open).toEqual({ s1: true })
      expect(restored.autoHidden).toEqual({})
    })

    it('supports repeated open/close cycles cleanly', () => {
      let state: FloatingBoardAutoHideMaps = { open: { s1: true }, autoHidden: {} }
      for (let i = 0; i < 3; i += 1) {
        state = reconcileFloatingBoardSidePanelTransition(state, 's1', {
          wasSidePanelOpen: false,
          isSidePanelOpen: true,
          enabled: true,
          floating: true,
        })
        expect(state.open).toEqual({})
        expect(state.autoHidden).toEqual({ s1: true })

        state = reconcileFloatingBoardSidePanelTransition(state, 's1', {
          wasSidePanelOpen: true,
          isSidePanelOpen: false,
          enabled: true,
          floating: true,
        })
        expect(state.open).toEqual({ s1: true })
        expect(state.autoHidden).toEqual({})
      }
    })

    it('keeps a closed floating board closed across side panel open and close', () => {
      const initial: FloatingBoardAutoHideMaps = { open: {}, autoHidden: {} }

      const opened = reconcileFloatingBoardSidePanelTransition(initial, 's1', {
        wasSidePanelOpen: false,
        isSidePanelOpen: true,
        enabled: true,
        floating: true,
      })
      expect(opened.changed).toBe(false)
      expect(opened.open).toBe(initial.open)
      expect(opened.autoHidden).toBe(initial.autoHidden)

      const closed = reconcileFloatingBoardSidePanelTransition(opened, 's1', {
        wasSidePanelOpen: true,
        isSidePanelOpen: false,
        enabled: true,
        floating: true,
      })
      expect(closed.changed).toBe(false)
      expect(closed.open).toEqual({})
      expect(closed.autoHidden).toEqual({})
    })

    it('leaves the floating board visible when the setting is disabled (ultrawide coexistence)', () => {
      const initial: FloatingBoardAutoHideMaps = { open: { s1: true }, autoHidden: {} }

      const opened = reconcileFloatingBoardSidePanelTransition(initial, 's1', {
        wasSidePanelOpen: false,
        isSidePanelOpen: true,
        enabled: false,
        floating: true,
      })
      expect(opened.changed).toBe(false)
      expect(opened.open).toEqual({ s1: true })
      expect(opened.autoHidden).toEqual({})
    })

    it('clears a stale auto-hidden marker without restoring when disabled or non-floating', () => {
      const stale: FloatingBoardAutoHideMaps = { open: {}, autoHidden: { s1: true } }

      const disabledClose = reconcileFloatingBoardSidePanelTransition(stale, 's1', {
        wasSidePanelOpen: true,
        isSidePanelOpen: false,
        enabled: false,
        floating: true,
      })
      expect(disabledClose.changed).toBe(true)
      expect(disabledClose.openChanged).toBe(false)
      expect(disabledClose.autoHiddenChanged).toBe(true)
      expect(disabledClose.open).toEqual({})
      expect(disabledClose.autoHidden).toEqual({})

      const nonFloatingClose = reconcileFloatingBoardSidePanelTransition(stale, 's1', {
        wasSidePanelOpen: true,
        isSidePanelOpen: false,
        enabled: true,
        floating: false,
      })
      expect(nonFloatingClose.changed).toBe(true)
      expect(nonFloatingClose.open).toEqual({})
      expect(nonFloatingClose.autoHidden).toEqual({})
    })

    it('does not auto-hide when not in floating mode (side placement, phone, or bot main)', () => {
      const initial: FloatingBoardAutoHideMaps = { open: { s1: true }, autoHidden: {} }
      const opened = reconcileFloatingBoardSidePanelTransition(initial, 's1', {
        wasSidePanelOpen: false,
        isSidePanelOpen: true,
        enabled: true,
        floating: false,
      })
      expect(opened.changed).toBe(false)
      expect(opened.open).toEqual({ s1: true })
      expect(opened.autoHidden).toEqual({})
    })

    it('cleans up defensive invariant violations (orphan autoHidden while closed or simultaneous flags)', () => {
      const orphanClosed = reconcileFloatingBoardSidePanelTransition(
        { open: {}, autoHidden: { s1: true } },
        's1',
        {
          wasSidePanelOpen: false,
          isSidePanelOpen: false,
          enabled: true,
          floating: true,
        },
      )
      expect(orphanClosed.changed).toBe(true)
      expect(orphanClosed.open).toEqual({})
      expect(orphanClosed.autoHidden).toEqual({})

      const simultaneousWhileOpen = reconcileFloatingBoardSidePanelTransition(
        { open: { s1: true }, autoHidden: { s1: true } },
        's1',
        {
          wasSidePanelOpen: true,
          isSidePanelOpen: true,
          enabled: true,
          floating: true,
        },
      )
      expect(simultaneousWhileOpen.changed).toBe(true)
      expect(simultaneousWhileOpen.open).toEqual({ s1: true })
      expect(simultaneousWhileOpen.autoHidden).toEqual({})
    })

    it('preserves LRU ordering on open map when restoring a floating board', () => {
      const state: FloatingBoardAutoHideMaps = {
        open: { s2: true, s3: true },
        autoHidden: { s1: true },
      }
      const restored = reconcileFloatingBoardSidePanelTransition(state, 's1', {
        wasSidePanelOpen: true,
        isSidePanelOpen: false,
        enabled: true,
        floating: true,
      })
      expect(Object.keys(restored.open)).toEqual(['s2', 's3', 's1'])
    })
  })

  describe('applyManualFloatingBoardChange (manual user override)', () => {
    it('re-expanding manually while auto-hidden clears autoHidden and survives side-panel tab switches', () => {
      const hidden = reconcileFloatingBoardSidePanelTransition(
        { open: { s1: true }, autoHidden: {} },
        's1',
        { wasSidePanelOpen: false, isSidePanelOpen: true, enabled: true, floating: true },
      )
      expect(hidden.open).toEqual({})
      expect(hidden.autoHidden).toEqual({ s1: true })

      // User clicks top-bar Board button to re-expand while side panel is open.
      const manualOpen = applyManualFloatingBoardChange(hidden, 's1')
      expect(manualOpen.changed).toBe(true)
      expect(manualOpen.nextOpen).toBe(true)
      expect(manualOpen.openChanged).toBe(true)
      expect(manualOpen.autoHiddenChanged).toBe(true)
      expect(manualOpen.open).toEqual({ s1: true })
      expect(manualOpen.autoHidden).toEqual({})

      // Switching tabs inside the open side panel must not override the user's manual re-expand.
      const afterTabSwitch = reconcileFloatingBoardSidePanelTransition(manualOpen, 's1', {
        wasSidePanelOpen: true,
        isSidePanelOpen: true,
        enabled: true,
        floating: true,
      })
      expect(afterTabSwitch.changed).toBe(false)
      expect(afterTabSwitch.open).toEqual({ s1: true })
      expect(afterTabSwitch.autoHidden).toEqual({})

      // Closing the side panel keeps the board open.
      const afterClose = reconcileFloatingBoardSidePanelTransition(afterTabSwitch, 's1', {
        wasSidePanelOpen: true,
        isSidePanelOpen: false,
        enabled: true,
        floating: true,
      })
      expect(afterClose.changed).toBe(false)
      expect(afterClose.open).toEqual({ s1: true })

      // Re-opening the side panel later triggers a fresh auto-hide.
      const afterReopen = reconcileFloatingBoardSidePanelTransition(afterClose, 's1', {
        wasSidePanelOpen: false,
        isSidePanelOpen: true,
        enabled: true,
        floating: true,
      })
      expect(afterReopen.open).toEqual({})
      expect(afterReopen.autoHidden).toEqual({ s1: true })
    })

    it('explicitly closing while auto-hidden clears autoHidden so collapsing side panel does not restore it', () => {
      const hidden: FloatingBoardAutoHideMaps = { open: {}, autoHidden: { s1: true } }

      const manualClose = applyManualFloatingBoardChange(hidden, 's1', false)
      expect(manualClose.changed).toBe(true)
      expect(manualClose.nextOpen).toBe(false)
      expect(manualClose.openChanged).toBe(false)
      expect(manualClose.autoHiddenChanged).toBe(true)
      expect(manualClose.open).toEqual({})
      expect(manualClose.autoHidden).toEqual({})

      const afterSideClose = reconcileFloatingBoardSidePanelTransition(manualClose, 's1', {
        wasSidePanelOpen: true,
        isSidePanelOpen: false,
        enabled: true,
        floating: true,
      })
      expect(afterSideClose.changed).toBe(false)
      expect(afterSideClose.open).toEqual({})
    })

    it('re-expanding then manually closing while side panel stays open prevents auto-restore on close', () => {
      const hidden: FloatingBoardAutoHideMaps = { open: {}, autoHidden: { s1: true } }
      const reopened = applyManualFloatingBoardChange(hidden, 's1')
      const closedManually = applyManualFloatingBoardChange(reopened, 's1')
      expect(closedManually.open).toEqual({})
      expect(closedManually.autoHidden).toEqual({})

      const afterSideClose = reconcileFloatingBoardSidePanelTransition(closedManually, 's1', {
        wasSidePanelOpen: true,
        isSidePanelOpen: false,
        enabled: true,
        floating: true,
      })
      expect(afterSideClose.open).toEqual({})
      expect(afterSideClose.autoHidden).toEqual({})
    })

    it('returns original references on no-op explicit open or close', () => {
      const openState: FloatingBoardAutoHideMaps = { open: { s1: true }, autoHidden: {} }
      const noopOpen = applyManualFloatingBoardChange(openState, 's1', true)
      expect(noopOpen.changed).toBe(false)
      expect(noopOpen.open).toBe(openState.open)
      expect(noopOpen.autoHidden).toBe(openState.autoHidden)

      const closedState: FloatingBoardAutoHideMaps = { open: {}, autoHidden: {} }
      const noopClose = applyManualFloatingBoardChange(closedState, 's1', false)
      expect(noopClose.changed).toBe(false)
      expect(noopClose.shouldCollapseSidePanel).toBe(false)
      expect(noopClose.open).toBe(closedState.open)
      expect(noopClose.autoHidden).toBe(closedState.autoHidden)
    })

    it('collapses an open right side panel when manually opening the floating board with auto-hide enabled', () => {
      // Auto-hidden floating board (e.g. Swarm auto-opened right side panel): toggling board open
      // clears autoHidden and requests collapsing the side panel for clean 3-column mutual exclusion.
      const hidden: FloatingBoardAutoHideMaps = { open: {}, autoHidden: { s1: true } }
      const openedFromHidden = applyManualFloatingBoardChange(hidden, 's1', undefined, {
        enabled: true,
        sidePanelOpen: true,
      })
      expect(openedFromHidden.changed).toBe(true)
      expect(openedFromHidden.nextOpen).toBe(true)
      expect(openedFromHidden.shouldCollapseSidePanel).toBe(true)
      expect(openedFromHidden.open).toEqual({ s1: true })
      expect(openedFromHidden.autoHidden).toEqual({})

      // Opening from a closed floating board while a side panel is open also collapses the side panel.
      const closed: FloatingBoardAutoHideMaps = { open: {}, autoHidden: {} }
      const openedFromClosed = applyManualFloatingBoardChange(closed, 's1', true, {
        enabled: true,
        sidePanelOpen: true,
      })
      expect(openedFromClosed.changed).toBe(true)
      expect(openedFromClosed.nextOpen).toBe(true)
      expect(openedFromClosed.shouldCollapseSidePanel).toBe(true)

      // Explicit open when already open alongside a side panel still collapses the side panel.
      const bothOpen: FloatingBoardAutoHideMaps = { open: { s1: true }, autoHidden: {} }
      const enforcedOpen = applyManualFloatingBoardChange(bothOpen, 's1', true, {
        enabled: true,
        sidePanelOpen: true,
      })
      expect(enforcedOpen.changed).toBe(false)
      expect(enforcedOpen.nextOpen).toBe(true)
      expect(enforcedOpen.shouldCollapseSidePanel).toBe(true)

      // Subsequent side-panel re-open auto-hides the floating board again, and closing restores it.
      const rehidden = reconcileFloatingBoardSidePanelTransition(openedFromHidden, 's1', {
        wasSidePanelOpen: false,
        isSidePanelOpen: true,
        enabled: true,
        floating: true,
      })
      expect(rehidden.open).toEqual({})
      expect(rehidden.autoHidden).toEqual({ s1: true })

      const restored = reconcileFloatingBoardSidePanelTransition(rehidden, 's1', {
        wasSidePanelOpen: true,
        isSidePanelOpen: false,
        enabled: true,
        floating: true,
      })
      expect(restored.open).toEqual({ s1: true })
      expect(restored.autoHidden).toEqual({})
    })

    it('preserves side-by-side coexistence when auto-hide is disabled or when closing the floating board', () => {
      const closed: FloatingBoardAutoHideMaps = { open: {}, autoHidden: {} }
      const coexistOpen = applyManualFloatingBoardChange(closed, 's1', undefined, {
        enabled: false,
        sidePanelOpen: true,
      })
      expect(coexistOpen.nextOpen).toBe(true)
      expect(coexistOpen.shouldCollapseSidePanel).toBe(false)

      const noSidePanel = applyManualFloatingBoardChange(closed, 's1', undefined, {
        enabled: true,
        sidePanelOpen: false,
      })
      expect(noSidePanel.nextOpen).toBe(true)
      expect(noSidePanel.shouldCollapseSidePanel).toBe(false)

      // Closing the floating board never collapses the open side panel.
      const openState: FloatingBoardAutoHideMaps = { open: { s1: true }, autoHidden: {} }
      const toggledClosed = applyManualFloatingBoardChange(openState, 's1', undefined, {
        enabled: true,
        sidePanelOpen: true,
      })
      expect(toggledClosed.nextOpen).toBe(false)
      expect(toggledClosed.shouldCollapseSidePanel).toBe(false)

      const explicitClosed = applyManualFloatingBoardChange(
        { open: {}, autoHidden: { s1: true } },
        's1',
        false,
        { enabled: true, sidePanelOpen: true },
      )
      expect(explicitClosed.nextOpen).toBe(false)
      expect(explicitClosed.shouldCollapseSidePanel).toBe(false)
    })
  })

  describe('multi-session isolation and batch reconciliation', () => {
    it('isolates auto-hidden state per session when switching between sessions', () => {
      // Session A auto-hides its floating board when its side panel opens; session B has no open board.
      const afterOpenA = reconcileFloatingBoardSidePanelTransition(
        { open: { sessionA: true }, autoHidden: {} },
        'sessionA',
        { wasSidePanelOpen: false, isSidePanelOpen: true, enabled: true, floating: true },
      )
      expect(afterOpenA.open).toEqual({})
      expect(afterOpenA.autoHidden).toEqual({ sessionA: true })

      // Switching to session B and closing session B's side panel must not open session B's board
      // or disturb session A's pending auto-restore.
      const afterCloseB = reconcileFloatingBoardSidePanelTransition(afterOpenA, 'sessionB', {
        wasSidePanelOpen: true,
        isSidePanelOpen: false,
        enabled: true,
        floating: true,
      })
      expect(afterCloseB.changed).toBe(false)
      expect(afterCloseB.open).toEqual({})
      expect(afterCloseB.autoHidden).toEqual({ sessionA: true })

      // Returning to session A and closing session A's side panel restores session A's board.
      const afterCloseA = reconcileFloatingBoardSidePanelTransition(afterCloseB, 'sessionA', {
        wasSidePanelOpen: true,
        isSidePanelOpen: false,
        enabled: true,
        floating: true,
      })
      expect(afterCloseA.open).toEqual({ sessionA: true })
      expect(afterCloseA.autoHidden).toEqual({})
    })

    it('reconciles bulk terminal dock/undock transitions across multiple panels atomically', () => {
      const initial: FloatingBoardAutoHideMaps = {
        open: { s1: true, s2: true, s3: true },
        autoHidden: {},
      }
      // Moving terminal from bottom to side opens side panel on s1 and s2, while s3 already had files open.
      const docked = reconcileFloatingBoardSidePanelMapTransition(
        initial,
        ['s1', 's2', 's3'],
        (panel) => ({
          wasSidePanelOpen: panel === 's3',
          isSidePanelOpen: true,
          enabled: true,
          floating: true,
        }),
      )
      expect(docked.changed).toBe(true)
      expect(docked.open).toEqual({ s3: true })
      expect(docked.autoHidden).toEqual({ s1: true, s2: true })

      // Moving terminal back to bottom closes s1 (no fallback), keeps s2 open (fallback tab), leaves s3 open.
      const undocked = reconcileFloatingBoardSidePanelMapTransition(
        docked,
        ['s1', 's2', 's3'],
        (panel) => ({
          wasSidePanelOpen: true,
          isSidePanelOpen: panel !== 's1',
          enabled: true,
          floating: true,
        }),
      )
      expect(undocked.changed).toBe(true)
      expect(undocked.open).toEqual({ s3: true, s1: true })
      expect(undocked.autoHidden).toEqual({ s2: true })

      // No-op batch returns exact map references.
      const noop = reconcileFloatingBoardSidePanelMapTransition(undocked, ['s1', 's2'], () => ({
        wasSidePanelOpen: false,
        isSidePanelOpen: false,
        enabled: false,
        floating: true,
      }))
      expect(noop.changed).toBe(true) // clears s2's stale autoHidden when disabled
      expect(noop.autoHidden).toEqual({})

      const stable = reconcileFloatingBoardSidePanelMapTransition(noop, ['s1', 's2'], () => ({
        wasSidePanelOpen: false,
        isSidePanelOpen: false,
        enabled: true,
        floating: true,
      }))
      expect(stable.changed).toBe(false)
      expect(stable.open).toBe(noop.open)
      expect(stable.autoHidden).toBe(noop.autoHidden)
    })
  })

  describe('boundary cleanups, draft handoff, and new-session defaults', () => {
    it('clearAllFloatingBoardAutoHidden clears all markers and preserves empty reference', () => {
      const empty: Record<string, true> = {}
      expect(clearAllFloatingBoardAutoHidden(empty)).toBe(empty)
      expect(clearAllFloatingBoardAutoHidden({ s1: true, s2: true })).toEqual({})
    })

    it('clearPanelFloatingBoardAutoHidden removes only the target panel', () => {
      const map: Record<string, true> = { s1: true, s2: true }
      expect(clearPanelFloatingBoardAutoHidden(map, 's3')).toBe(map)
      expect(clearPanelFloatingBoardAutoHidden(map, 's1')).toEqual({ s2: true })
    })

    it('handoffFloatingBoardAutoHidden transfers draft marker to created session and clears stale target', () => {
      const withDraft: Record<string, true> = { 'new-session:/repo': true, other: true }
      expect(handoffFloatingBoardAutoHidden(withDraft, 'new-session:/repo', 'sess-1')).toEqual({
        other: true,
        'sess-1': true,
      })

      // Draft without marker clears any stale target entry instead of keeping it.
      const staleTarget: Record<string, true> = { 'sess-1': true }
      expect(handoffFloatingBoardAutoHidden(staleTarget, 'new-session:/repo', 'sess-1')).toEqual({})

      // No-op when neither source nor target is present, or when from === to.
      const unrelated: Record<string, true> = { other: true }
      expect(handoffFloatingBoardAutoHidden(unrelated, 'new-session:/repo', 'sess-1')).toBe(
        unrelated,
      )
      expect(handoffFloatingBoardAutoHidden(withDraft, 'other', 'other')).toBe(withDraft)
    })

    it('applyNewSessionFloatingBoardDefault records autoHidden when side panel is already open and enabled', () => {
      const empty: FloatingBoardAutoHideMaps = { open: {}, autoHidden: {} }

      // Side panel already open + auto-hide enabled -> defer into autoHidden rather than overlapping.
      const deferred = applyNewSessionFloatingBoardDefault(empty, 's1', {
        sidePanelOpen: true,
        enabled: true,
      })
      expect(deferred.changed).toBe(true)
      expect(deferred.open).toEqual({})
      expect(deferred.autoHidden).toEqual({ s1: true })

      // Closing that inherited side panel then reveals the board.
      const revealed = reconcileFloatingBoardSidePanelTransition(deferred, 's1', {
        wasSidePanelOpen: true,
        isSidePanelOpen: false,
        enabled: true,
        floating: true,
      })
      expect(revealed.open).toEqual({ s1: true })
      expect(revealed.autoHidden).toEqual({})

      // Side panel open + auto-hide disabled -> opens floating board immediately.
      const coexist = applyNewSessionFloatingBoardDefault(empty, 's1', {
        sidePanelOpen: true,
        enabled: false,
      })
      expect(coexist.open).toEqual({ s1: true })
      expect(coexist.autoHidden).toEqual({})

      // Side panel closed -> opens floating board immediately.
      const direct = applyNewSessionFloatingBoardDefault(empty, 's1', {
        sidePanelOpen: false,
        enabled: true,
      })
      expect(direct.open).toEqual({ s1: true })
      expect(direct.autoHidden).toEqual({})

      // Already open or already auto-hidden -> no-op.
      expect(
        applyNewSessionFloatingBoardDefault(direct, 's1', { sidePanelOpen: false, enabled: true })
          .changed,
      ).toBe(false)
      expect(
        applyNewSessionFloatingBoardDefault(deferred, 's1', { sidePanelOpen: true, enabled: true })
          .changed,
      ).toBe(false)
    })
  })
})

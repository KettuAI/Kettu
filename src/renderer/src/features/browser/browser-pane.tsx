import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CodeSquareIcon,
  ComputerIcon,
  CursorRectangleSelection01Icon,
  Globe02Icon,
  LinkSquare02Icon,
  MaximizeScreenIcon,
  ReloadIcon,
  Search01Icon,
  SmartPhone01Icon,
  Tablet01Icon,
} from '@hugeicons/core-free-icons'
import { useDefaultLayout } from 'react-resizable-panels'
import { useTranslation } from 'react-i18next'
import { useSessionBotWorkReadOnly } from '@renderer/stores/bots'
import {
  browserSplitMinHeight,
  fitPageViewport,
  isAgentOwnedBrowserTab,
  isAnnotatableBrowserUrl,
  isFixedFrameViewport,
  isUsableBrowserFrame,
  isUsableDevToolsFrame,
  maxAdaptiveViewportHeight,
  MIN_BROWSER_FRAME_SIDE,
  MIN_DEVTOOLS_FRAME_SIDE,
  MIN_DEVTOOLS_PANEL_HEIGHT,
  originLabel,
  PANE_PAGE_SIZE_MODES,
  PAGE_SIZES,
  SIZE_LINE_ROOM,
  type BrowserDevToolsMode,
  type BrowserNotice,
  type BrowserViewport,
  type PageSize,
  type PanePageSizeMode,
  type SessionBrowserEngine,
} from '@shared/browser'
import { onAppEvent } from '@renderer/app/events'
import { useControlAgent } from '@renderer/components/control/use-control-agent'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Kbd } from '@renderer/components/ui/kbd'
import { toast } from '@renderer/components/ui/toast'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@renderer/components/ui/resizable'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PaneBody, PaneEmpty, PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { siteOf, useSlotActions } from '@renderer/features/slots/slot-actions'
import { SlotButtons } from '@renderer/features/slots/slot-buttons'
import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'
import { isInGlidingSidePanel } from '@renderer/features/shell/side-panel-glide'
import { known } from '@renderer/features/theme-components/data'
import { ThemePart } from '@renderer/features/theme-components/theme-part'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isMac } from '@renderer/lib/platform'
import { layoutStorage } from '@renderer/lib/storage'
import { agentName } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  dismissBrowserNote,
  focusBrowserComposer,
  useBrowserNoteTarget,
  useBrowserStore,
} from '@renderer/stores/browser'
import { useOpenOverlays, useOverlayStore } from '@renderer/stores/overlays'
import { useSettingsStore } from '@renderer/stores/settings'
import { newSessionPanelHost, panelBrowserSession, panelSession } from '@renderer/stores/view'
import { addressText } from './address'
import { AddressField } from './address-field'
import { BrowserAnnotationNote } from './browser-annotation-note'
import { BrowserDevToolsDock } from './browser-devtools-dock'
import { BrowserFindBar } from './browser-find-bar'
import { attachBrowserGlideController } from './browser-glide'
import { CertErrorBar, CertExceptionBadge } from './cert-error-bar'
import { JavaScriptDialogBar } from './dialog-bar'
import { BrowserEngineSwitcher, ExternalBrowserPanel } from './external-browser-panel'
import { OriginBar } from './origin-bar'
import { covers, observeOverlayGeometry } from './overlay-cover'
import { observePageResizeDrag } from './resize-drag'
import { BringSignInsOffer, SignInChip } from './sign-in-offer'

// Vertical split slots for the page view and docked DevTools panel.
const PAGE_PANEL = 'browser-page'
const DEVTOOLS_PANEL = 'browser-devtools'

interface ReportedBounds {
  sessionId: string
  x: number
  y: number
  width: number
  height: number
  radius: number
}

type ReportedBoundsState = ReportedBounds | 'hidden' | null

function sameReportedBounds(a: ReportedBoundsState, b: ReportedBounds): boolean {
  return (
    a !== null &&
    a !== 'hidden' &&
    a.sessionId === b.sessionId &&
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height &&
    a.radius === b.radius
  )
}

/**
 * What a page's tab shows in the side panel: the context bar with its navigation and address,
 * and the selected tab's page, drawn by main over the page area.
 */
export function BrowserPane({ panel, maximized }: { panel: string; maximized: boolean }) {
  const { t } = useTranslation(['browser', 'common'])
  const persistedSessionId = panelSession(panel)
  const sessionId = panelBrowserSession(panel)
  const draftHostId = persistedSessionId === null ? newSessionPanelHost(panel) : null
  const state = useBrowserStore((s) => (sessionId ? s.bySession[sessionId] : undefined))
  const noteTarget = useBrowserNoteTarget((s) => (sessionId ? s.bySession[sessionId] : undefined))
  const annotateBar = useRef<HTMLDivElement>(null)
  const [noteBar, setNoteBar] = useState<HTMLFormElement | null>(null)
  const externalState = useBrowserStore((s) =>
    sessionId ? s.externalBySession[sessionId] : undefined,
  )
  const still = useBrowserStore((s) => (sessionId ? s.stills[sessionId] : undefined))
  const devtoolsStill = useBrowserStore((s) =>
    sessionId ? s.devtoolsStills[sessionId] : undefined,
  )
  const hidden = useBrowserStore((s) => (sessionId ? !!s.unseen[sessionId] : false))
  const agentId =
    useSessionsStore((s) => (persistedSessionId ? s.byId[persistedSessionId]?.agentId : null)) ??
    null
  const readOnly = useSessionBotWorkReadOnly(persistedSessionId)
  const hostId = useSessionsStore((s) =>
    persistedSessionId ? hostOfPath(s.byId[persistedSessionId]?.projectPath ?? '') : draftHostId,
  )
  const agent = useControlAgent(agentId, hostId)
  const overlays = useOpenOverlays()
  const hasOpenOverlays = Object.keys(overlays).length > 0
  const externalMode =
    !readOnly && externalState !== undefined && externalState.engine !== 'builtin'
  const showsPage = !externalMode && !!state && !!(state.url || state.page)
  const zoom = useSettingsStore((s) => s.settings.appearance.zoom)
  // Root wrapper kept mounted across empty and active states so glide detection stays attached.
  const body = useRef<HTMLDivElement>(null)
  // The frame the page fills.
  const page = useRef<HTMLDivElement>(null)
  // The native Chromium DevTools body slot below the page while docked.
  const devtoolsBody = useRef<HTMLDivElement>(null)
  const address = useRef<HTMLInputElement>(null)
  // Tracks explicit user new-tab actions so the blank address bar focuses even from the composer.
  const focusEmptyAddress = useRef(false)
  const [frameSize, setFrameSize] = useState<{ width: number; height: number } | null>(null)
  const [findBarHeight, setFindBarHeight] = useState(0)
  const [devtoolsChromeHeight, setDevToolsChromeHeight] = useState(0)
  const [findTarget, setFindTarget] = useState<{ sessionId: string; tabId: string | null } | null>(
    null,
  )
  const [findOpenSeq, setFindOpenSeq] = useState(0)
  const currentTabId = state?.selected ?? null
  const findOpen =
    showsPage &&
    sessionId !== null &&
    findTarget !== null &&
    findTarget.sessionId === sessionId &&
    findTarget.tabId === currentTabId
  const devtoolsMode = state?.devtoolsMode ?? 'closed'
  const devtoolsDocked = showsPage && devtoolsMode === 'docked'
  const devtoolsActive = devtoolsMode !== 'closed'
  const consoleErrorCount = state?.consoleErrorCount ?? 0
  const activeFindBarHeight = findOpen ? findBarHeight : 0
  const activeDevToolsChromeHeight = devtoolsDocked ? devtoolsChromeHeight : 0
  const pageMinHeight = browserSplitMinHeight(MIN_BROWSER_FRAME_SIDE, activeFindBarHeight, zoom)
  const devtoolsMinHeight = browserSplitMinHeight(
    MIN_DEVTOOLS_FRAME_SIDE,
    activeDevToolsChromeHeight,
    zoom,
    MIN_DEVTOOLS_PANEL_HEIGHT,
  )
  const splitLayout = useDefaultLayout({
    id: 'browser-devtools-split',
    panelIds: devtoolsDocked ? [PAGE_PANEL, DEVTOOLS_PANEL] : [PAGE_PANEL],
    storage: layoutStorage,
    onlySaveAfterUserInteractions: true,
  })
  // The session the pane shows, so a capture that lands after the pane left it is dropped.
  const live = useRef<string | null>(null)
  // Tracks which session has an active or completed freeze in the current show cycle so continuous
  // geometry updates (typing in a popover, dragging a card) do not spam capturePage IPCs.
  const freezingSession = useRef<string | null>(null)
  const frozenSession = useRef<string | null>(null)
  // 单调递增的冻结/解冻序号，防止异步 thaw 完成后误清已被后续 freeze 替换的新截图，或跳过在途 freeze 的解冻。
  const freezeOp = useRef(0)
  // Separate freeze tracking for the docked DevTools view so overlays covering only the page do
  // not hide or capture DevTools, and overlays covering DevTools render its own still without flashing.
  const devtoolsFreezingSession = useRef<string | null>(null)
  const devtoolsFrozenSession = useRef<string | null>(null)
  const devtoolsFreezeOp = useRef(0)
  const name = agentId ? agentName(agentId, hostId) : t('empty.agent')

  // The pane shows the page, so the toggle's dot has done its work.
  useEffect(() => {
    if (sessionId) useBrowserStore.getState().seen(sessionId)
  }, [sessionId, hidden])

  // Sync the session's external browser snapshot on mount or session switch.
  useEffect(() => {
    if (!sessionId || readOnly) return
    let active = true
    void window.kettu.browser
      .externalSessionState(sessionId)
      .then((next) => {
        if (active) useBrowserStore.getState().receiveExternal(next)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [sessionId, readOnly])

  const switchEngine = useCallback(
    (next: SessionBrowserEngine) => {
      if (!sessionId || readOnly) return
      void window.kettu.browser
        .setSessionEngine(sessionId, next)
        .then((updated) => {
          const store = useBrowserStore.getState()
          store.receiveExternal(updated)
          store.setExternalTabOpen(sessionId, updated.engine !== 'builtin')
          if (next !== 'builtin') void window.kettu.browser.hide(sessionId)
          else void window.kettu.browser.show(sessionId, agent, readOnly)
        })
        .catch(() => {})
    },
    [sessionId, readOnly, agent],
  )

  const selectExtensionProfile = useCallback(
    (instanceId: string) => {
      if (!sessionId || readOnly) return
      void window.kettu.browser
        .setSessionExtensionInstance(sessionId, instanceId)
        .then((updated) => {
          const store = useBrowserStore.getState()
          store.receiveExternal(updated)
          store.setExternalTabOpen(sessionId, true)
          void window.kettu.browser.hide(sessionId)
        })
        .catch(() => {
          toast(t('external.profileOffline'), undefined, { tone: 'warning' })
        })
    },
    [sessionId, readOnly, t],
  )

  const newTab = useCallback(() => {
    if (!sessionId || readOnly) return
    focusEmptyAddress.current = true
    void window.kettu.browser
      .newTab(sessionId)
      .catch((error: unknown) => console.error('Could not open a tab', error))
  }, [sessionId, readOnly])

  const openFind = useCallback(() => {
    if (!sessionId || !showsPage) return
    setFindTarget({ sessionId, tabId: currentTabId })
    setFindOpenSeq((n) => n + 1)
  }, [sessionId, showsPage, currentTabId])

  const closeFind = useCallback(() => {
    setFindTarget(null)
  }, [])

  const toggleFind = useCallback(() => {
    if (!sessionId || !showsPage) return
    if (findOpen) {
      setFindTarget(null)
      void window.kettu.browser.stopFind(sessionId).catch(() => {})
      requestAnimationFrame(() => {
        void window.kettu.browser.focusPage(sessionId).catch(() => {})
      })
    } else {
      setFindTarget({ sessionId, tabId: currentTabId })
      setFindOpenSeq((n) => n + 1)
    }
  }, [sessionId, showsPage, currentTabId, findOpen])

  const setDevToolsMode = useCallback(
    (mode: BrowserDevToolsMode) => {
      if (!sessionId || !showsPage) return
      void window.kettu.browser
        .setDevTools(sessionId, mode)
        .catch((error: unknown) => console.error('Could not update browser DevTools', error))
    },
    [sessionId, showsPage],
  )

  const toggleDevTools = useCallback(() => {
    if (!sessionId || !showsPage) return
    setDevToolsMode(devtoolsMode === 'closed' ? 'docked' : 'closed')
  }, [sessionId, showsPage, devtoolsMode, setDevToolsMode])

  // Mod+T opens a tab; Mod+L goes to the address; Mod+F opens find; Alt+Cmd+I / Ctrl+Shift+I toggles DevTools.
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind === 'focus-browser-address') {
          if (event.sessionId === sessionId) address.current?.focus()
        } else if (event.kind === 'new-browser-tab') {
          newTab()
        } else if (event.kind === 'find-in-browser') {
          if (!event.sessionId || event.sessionId === sessionId) openFind()
        } else if (event.kind === 'toggle-browser-devtools') {
          if (!event.sessionId || event.sessionId === sessionId) toggleDevTools()
        }
      }),
    [newTab, openFind, toggleDevTools, sessionId],
  )

  const navigate = (url: string) => {
    if (sessionId && !readOnly) void window.kettu.browser.navigate(sessionId, url)
  }

  // Cache the last integer bounds sent to main so identical rounded frames skip IPC.
  const lastReportedBounds = useRef<ReportedBoundsState>(null)
  const lastReportedDevToolsBounds = useRef<ReportedBoundsState>(null)
  const hasViewport = Boolean(state?.viewport)

  // The page's frame, in the window's own pixels: the renderer's zoom scales CSS pixels. Main
  // rounds the page's corners as the frame's are, since nothing in the renderer can clip a view.
  const report = useCallback(() => {
    const element = page.current
    if (!element || !sessionId || isInGlidingSidePanel(element)) return
    const rect = element.getBoundingClientRect()
    const width = Math.round(rect.width * zoom)
    const height = Math.round(rect.height * zoom)
    if (!isUsableBrowserFrame({ width, height })) {
      if (
        lastReportedBounds.current !== 'hidden' &&
        (showsPage || lastReportedBounds.current !== null)
      ) {
        lastReportedBounds.current = 'hidden'
        if (frozenSession.current === sessionId || freezingSession.current === sessionId) {
          freezeOp.current += 1
          frozenSession.current = null
          freezingSession.current = null
          useBrowserStore.getState().setStill(sessionId, null)
        }
        void window.kettu.browser.setBounds(sessionId, null)
      }
      return
    }
    const radius = parseFloat(getComputedStyle(element).borderBottomLeftRadius) || 0
    // Defer frameSize state updates during divider drags in fit mode to avoid per-frame React
    // re-renders, while still updating letterboxed viewports and settling on drag end.
    if (!isShellResizing(element) || hasViewport) {
      setFrameSize((last) =>
        last && last.width === width && last.height === height ? last : { width, height },
      )
    }
    const bounds = {
      x: Math.round(rect.left * zoom),
      y: Math.round(rect.top * zoom),
      width,
      height,
      radius: Math.round(radius * zoom),
    }
    const next: ReportedBounds = { sessionId, ...bounds }
    if (sameReportedBounds(lastReportedBounds.current, next)) {
      return
    }
    lastReportedBounds.current = next
    void window.kettu.browser.setBounds(sessionId, bounds)
  }, [sessionId, zoom, hasViewport, showsPage])

  // An overlay that covers the page takes a still in its place: a web view is a native layer the
  // renderer cannot draw over. Whether one covers it depends on where the overlays and the page's
  // frame are, so the check runs whenever an overlay opens or closes, whenever an open overlay
  // moves or resizes, and whenever the frame moves or resizes, since any of those can bring the
  // page under an overlay that stays up.
  const coverCheck = useRef(0)
  const checkCover = useCallback(() => {
    cancelAnimationFrame(coverCheck.current)
    const target = body.current ?? page.current
    if (!sessionId || isInGlidingSidePanel(target) || isShellResizing(target)) return
    const thawPage = () => {
      const needsThaw =
        Boolean(useBrowserStore.getState().stills[sessionId]) ||
        frozenSession.current === sessionId ||
        freezingSession.current === sessionId
      if (frozenSession.current === sessionId) frozenSession.current = null
      if (freezingSession.current === sessionId) freezingSession.current = null
      if (!needsThaw) return
      const op = ++freezeOp.current
      void window.kettu.browser.thaw(sessionId).finally(() => {
        if (freezeOp.current === op) {
          useBrowserStore.getState().setStill(sessionId, null)
        }
      })
    }
    const thawDevTools = () => {
      const needsThaw =
        Boolean(useBrowserStore.getState().devtoolsStills[sessionId]) ||
        devtoolsFrozenSession.current === sessionId ||
        devtoolsFreezingSession.current === sessionId
      if (devtoolsFrozenSession.current === sessionId) devtoolsFrozenSession.current = null
      if (devtoolsFreezingSession.current === sessionId) devtoolsFreezingSession.current = null
      if (!needsThaw) return
      const op = ++devtoolsFreezeOp.current
      void window.kettu.browser.thawDevTools(sessionId).finally(() => {
        if (devtoolsFreezeOp.current === op) {
          useBrowserStore.getState().setDevToolsStill(sessionId, null)
        }
      })
    }
    if (Object.keys(useOverlayStore.getState().open).length === 0) {
      thawPage()
      thawDevTools()
      return
    }
    coverCheck.current = requestAnimationFrame(() => {
      const area = page.current
      const dtArea = devtoolsBody.current
      const pageCovered = Boolean(area && covers(area))
      const dtCovered = Boolean(dtArea && covers(dtArea))

      if (!pageCovered) {
        thawPage()
      } else if (frozenSession.current !== sessionId && freezingSession.current !== sessionId) {
        const op = ++freezeOp.current
        freezingSession.current = sessionId
        void window.kettu.browser
          .freeze(sessionId)
          .then((result) => {
            if (!result || freezeOp.current !== op) return
            // Overlays may open and close while the page is captured, and a later check finds the
            // page already frozen, so whether to keep the still is decided by what covers it now.
            const now = page.current
            if (live.current === sessionId && now && covers(now)) {
              frozenSession.current = sessionId
              useBrowserStore.getState().setStill(sessionId, result.still)
            } else {
              if (frozenSession.current === sessionId) frozenSession.current = null
              const thawOp = ++freezeOp.current
              void window.kettu.browser.thaw(sessionId).finally(() => {
                if (freezeOp.current === thawOp) {
                  useBrowserStore.getState().setStill(sessionId, null)
                }
              })
            }
          })
          .catch(() => {})
          .finally(() => {
            if (freezingSession.current === sessionId && freezeOp.current === op) {
              freezingSession.current = null
            }
          })
      }

      if (!dtCovered) {
        thawDevTools()
      } else if (
        devtoolsFrozenSession.current !== sessionId &&
        devtoolsFreezingSession.current !== sessionId
      ) {
        const op = ++devtoolsFreezeOp.current
        devtoolsFreezingSession.current = sessionId
        void window.kettu.browser
          .freezeDevTools(sessionId)
          .then((result) => {
            if (!result || devtoolsFreezeOp.current !== op) return
            const nowDt = devtoolsBody.current
            if (live.current === sessionId && nowDt && covers(nowDt)) {
              devtoolsFrozenSession.current = sessionId
              useBrowserStore.getState().setDevToolsStill(sessionId, result.still)
            } else {
              if (devtoolsFrozenSession.current === sessionId) {
                devtoolsFrozenSession.current = null
              }
              const thawOp = ++devtoolsFreezeOp.current
              void window.kettu.browser.thawDevTools(sessionId).finally(() => {
                if (devtoolsFreezeOp.current === thawOp) {
                  useBrowserStore.getState().setDevToolsStill(sessionId, null)
                }
              })
            }
          })
          .catch(() => {})
          .finally(() => {
            if (devtoolsFreezingSession.current === sessionId && devtoolsFreezeOp.current === op) {
              devtoolsFreezingSession.current = null
            }
          })
      }
    })
  }, [sessionId])

  const reportDevToolsBounds = useCallback(() => {
    const element = devtoolsBody.current
    if (!element || !sessionId || isInGlidingSidePanel(element)) return
    const rect = element.getBoundingClientRect()
    const width = Math.round(rect.width * zoom)
    const height = Math.round(rect.height * zoom)
    if (!isUsableDevToolsFrame({ width, height })) {
      if (lastReportedDevToolsBounds.current !== 'hidden') {
        lastReportedDevToolsBounds.current = 'hidden'
        if (
          devtoolsFrozenSession.current === sessionId ||
          devtoolsFreezingSession.current === sessionId
        ) {
          devtoolsFreezeOp.current += 1
          devtoolsFrozenSession.current = null
          devtoolsFreezingSession.current = null
          useBrowserStore.getState().setDevToolsStill(sessionId, null)
        }
        void window.kettu.browser.setDevToolsBounds(sessionId, null).catch(() => {})
      }
      return
    }
    const radius = parseFloat(getComputedStyle(element).borderBottomLeftRadius) || 0
    const bounds = {
      x: Math.max(0, Math.round(rect.left * zoom)),
      y: Math.max(0, Math.round(rect.top * zoom)),
      width,
      height,
      radius: Math.max(0, Math.round(radius * zoom)),
    }
    const next: ReportedBounds = { sessionId, ...bounds }
    if (sameReportedBounds(lastReportedDevToolsBounds.current, next)) {
      return
    }
    lastReportedDevToolsBounds.current = next
    void window.kettu.browser.setDevToolsBounds(sessionId, bounds).catch(() => {})
  }, [sessionId, zoom])

  useEffect(() => {
    if (devtoolsDocked) return
    lastReportedDevToolsBounds.current = null
    if (!sessionId) return
    devtoolsFreezeOp.current += 1
    const hadFreeze =
      Boolean(useBrowserStore.getState().devtoolsStills[sessionId]) ||
      devtoolsFrozenSession.current === sessionId ||
      devtoolsFreezingSession.current === sessionId
    devtoolsFrozenSession.current = null
    devtoolsFreezingSession.current = null
    if (!hadFreeze) return
    void window.kettu.browser.thawDevTools(sessionId).catch(() => {})
    useBrowserStore.getState().setDevToolsStill(sessionId, null)
  }, [devtoolsDocked, sessionId])

  const syncBounds = useCallback(() => {
    report()
    if (devtoolsDocked) reportDevToolsBounds()
  }, [report, reportDevToolsBounds, devtoolsDocked])

  const onReportBounds = useEffectEvent(() => {
    syncBounds()
  })
  const onCheckCover = useEffectEvent(() => checkCover())

  // Main shows the session's page while the pane is open and settled outside a side-panel glide,
  // and keeps it hidden while gliding so the native view never floats over the compositor slide.
  useEffect(() => {
    if (!sessionId) return
    if (externalMode) {
      lastReportedBounds.current = null
      lastReportedDevToolsBounds.current = null
      void window.kettu.browser.hide(sessionId)
      return
    }
    lastReportedBounds.current = null
    lastReportedDevToolsBounds.current = null
    const controller = attachBrowserGlideController({
      element: body.current,
      reportBounds: onReportBounds,
      show: () => {
        lastReportedBounds.current = null
        lastReportedDevToolsBounds.current = null
        freezeOp.current += 1
        frozenSession.current = null
        freezingSession.current = null
        devtoolsFreezeOp.current += 1
        devtoolsFrozenSession.current = null
        devtoolsFreezingSession.current = null
        void window.kettu.browser.show(sessionId, agent, readOnly)
      },
      hide: () => {
        cancelAnimationFrame(coverCheck.current)
        freezeOp.current += 1
        frozenSession.current = null
        freezingSession.current = null
        devtoolsFreezeOp.current += 1
        devtoolsFrozenSession.current = null
        devtoolsFreezingSession.current = null
        useBrowserStore.getState().setStill(sessionId, null)
        useBrowserStore.getState().setDevToolsStill(sessionId, null)
        void window.kettu.browser.hide(sessionId)
      },
      checkCover: onCheckCover,
    })
    return () => {
      controller.dispose()
    }
  }, [sessionId, agent, readOnly, externalMode])

  // Keep an active native WebContentsView pixel-aligned with its DOM slot on every animation frame
  // while any shell divider is dragged, then perform a final settled sync and cover check on end.
  useEffect(() => {
    if (!sessionId || externalMode || !showsPage) return
    let dragRaf = 0
    let settleRaf = 0
    const stopDragSync = () => {
      if (dragRaf !== 0) {
        cancelAnimationFrame(dragRaf)
        dragRaf = 0
      }
    }
    const stopSettleSync = () => {
      if (settleRaf !== 0) {
        cancelAnimationFrame(settleRaf)
        settleRaf = 0
      }
    }
    const startDragSync = () => {
      stopSettleSync()
      if (dragRaf !== 0) return
      const tick = () => {
        dragRaf = 0
        if (!isShellResizing(body.current)) return
        onReportBounds()
        dragRaf = requestAnimationFrame(tick)
      }
      dragRaf = requestAnimationFrame(tick)
    }
    const handleShellResize = (resizing: boolean) => {
      if (resizing) {
        startDragSync()
        return
      }
      stopDragSync()
      onReportBounds()
      onCheckCover()
      stopSettleSync()
      settleRaf = requestAnimationFrame(() => {
        settleRaf = 0
        onReportBounds()
        onCheckCover()
      })
    }
    if (isShellResizing(body.current)) {
      startDragSync()
    }
    const stopShellResize = observeShellResize(body.current, handleShellResize)
    return () => {
      stopDragSync()
      stopSettleSync()
      stopShellResize()
    }
  }, [sessionId, externalMode, showsPage])

  // The light over the page is simple while a divider resizes it. Closing the page or its DevTools
  // unmounts what a drag marked, so the watch starts over then.
  useEffect(() => {
    if (!body.current || !showsPage) return
    return observePageResizeDrag(body.current, (resizing) => {
      void window.kettu.browser.setResizing(resizing).catch(() => {})
    })
  }, [showsPage, devtoolsDocked])

  const frameChanged = useCallback(() => {
    syncBounds()
    checkCover()
  }, [syncBounds, checkCover])

  // Sync bounds when layout-affecting pane state changes without re-running on frameSize updates.
  useLayoutEffect(frameChanged, [
    frameChanged,
    showsPage,
    externalMode,
    devtoolsDocked,
    findOpen,
    pageMinHeight,
    devtoolsMinHeight,
    state?.annotating,
    state?.annotatingRegion,
    noteTarget,
    noteBar,
    readOnly,
    maximized,
    state?.notice,
    state?.certException,
    state?.originRequest,
    state?.dialog,
    state?.selected,
    state?.viewport,
  ])

  // The frame is another element once the pane has a page. Also observe the enclosing main column
  // so left-sidebar resizes that shift the browser slot's x-coordinate without changing its width
  // still report updated bounds on the same frame.
  useLayoutEffect(() => {
    const element = page.current
    if (!element) return
    const observer = new ResizeObserver(frameChanged)
    observer.observe(element)
    if (annotateBar.current) observer.observe(annotateBar.current)
    if (noteBar) observer.observe(noteBar)
    const main = element.closest('.ui-as-main')
    if (main && main !== element) observer.observe(main)
    window.addEventListener('resize', frameChanged)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', frameChanged)
    }
  }, [frameChanged, showsPage, state?.annotating, noteBar])

  useEffect(() => {
    checkCover()
    return () => cancelAnimationFrame(coverCheck.current)
  }, [checkCover, overlays, maximized])

  // Re-check coverage while overlays remain open and move, resize, or mount nested layers
  // (such as typing in the composer popover, moving between hovered chips, or dragging a card).
  useEffect(() => {
    if (!sessionId || !hasOpenOverlays) return
    return observeOverlayGeometry(checkCover)
  }, [sessionId, hasOpenOverlays, checkCover])

  // Leaving the pane or its session drops a still that is no longer in front of anything.
  useEffect(() => {
    if (!sessionId) return
    live.current = sessionId
    return () => {
      live.current = null
      freezeOp.current += 1
      const hadPageFreeze =
        Boolean(useBrowserStore.getState().stills[sessionId]) ||
        frozenSession.current === sessionId ||
        freezingSession.current === sessionId
      frozenSession.current = null
      freezingSession.current = null
      if (hadPageFreeze) {
        void window.kettu.browser.thaw(sessionId)
        useBrowserStore.getState().setStill(sessionId, null)
      }
      devtoolsFreezeOp.current += 1
      const hadDevToolsFreeze =
        Boolean(useBrowserStore.getState().devtoolsStills[sessionId]) ||
        devtoolsFrozenSession.current === sessionId ||
        devtoolsFreezingSession.current === sessionId
      devtoolsFrozenSession.current = null
      devtoolsFreezingSession.current = null
      if (hadDevToolsFreeze) {
        void window.kettu.browser.thawDevTools(sessionId)
        useBrowserStore.getState().setDevToolsStill(sessionId, null)
      }
    }
  }, [sessionId])

  const selectedTab = state?.tabs.find((tab) => tab.id === state.selected) ?? null

  // Focus the empty-state address bar when the user opens a blank browser tab, without stealing
  // focus from the composer when an agent opens the browser panel in the background.
  useEffect(() => {
    if (!sessionId || showsPage || readOnly) return
    const requested = focusEmptyAddress.current
    focusEmptyAddress.current = false
    if (!requested) {
      if (state?.control.kind === 'agent' || selectedTab?.by === 'agent') return
      const active = document.activeElement
      if (active instanceof HTMLElement && active.closest('[data-composer]')) return
    }
    address.current?.focus()
  }, [sessionId, showsPage, readOnly, state?.selected, state?.control.kind, selectedTab?.by])

  const url = state?.url ?? null
  const site = url === null ? null : siteOf(url)
  const pageActions = useSlotActions('browser.action', {
    hostId,
    facts: site === null ? null : { hosts: site },
    subject: () => (url ? { kind: 'page', url, title: selectedTab?.title ?? '' } : null),
    ...(persistedSessionId ? { sessionId: persistedSessionId } : {}),
  })
  const annotating = state?.annotating === true
  const agentOwnsSelected = isAgentOwnedBrowserTab(state)
  const noticeBlocksAnnotate =
    state?.notice?.kind === 'load-failed' ||
    state?.notice?.kind === 'media-range-unsupported' ||
    state?.notice?.kind === 'cert-error' ||
    state?.notice?.kind === 'crashed' ||
    state?.notice?.kind === 'unresponsive'
  const certWarning = Boolean(state?.certException || state?.notice?.kind === 'cert-error')
  const pageLoading = state?.loading === true
  const pageReady = state?.pageReady !== false
  const canAnnotate =
    !!sessionId &&
    !readOnly &&
    !agentOwnsSelected &&
    !noticeBlocksAnnotate &&
    !pageLoading &&
    pageReady &&
    isAnnotatableBrowserUrl(url)
  const setAnnotate = useCallback(
    (next: boolean | 'region') => {
      if (!sessionId || readOnly) return
      if (next && !canAnnotate) return
      dismissBrowserNote(sessionId)
      void window.kettu.browser
        .setAnnotate(sessionId, next)
        .then((active) => {
          if (active) return window.kettu.browser.focusPage(sessionId)
          if (!next) focusBrowserComposer(sessionId)
        })
        .catch((error: unknown) => console.error('Could not toggle page annotation', error))
    },
    [sessionId, readOnly, canAnnotate],
  )
  const toggleAnnotate = useCallback(() => setAnnotate(!annotating), [annotating, setAnnotate])
  const onPaneKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (annotating && event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault()
        event.stopPropagation()
        setAnnotate(false)
      }
    },
    [annotating, setAnnotate],
  )
  const closeNote = () => {
    if (!sessionId) return
    dismissBrowserNote(sessionId)
    void window.kettu.browser
      .focusPage(sessionId)
      .catch((error: unknown) => console.error('Could not focus annotated page', error))
  }
  const annotateLabel = annotating ? t('annotate.exit') : t('annotate.start')
  const annotateHint = annotating
    ? t('annotate.exit')
    : agentOwnsSelected
      ? t('annotate.disabledAgent', { agent: name })
      : pageLoading
        ? t('annotate.disabledLoading')
        : state?.notice?.kind === 'unresponsive'
          ? t('annotate.disabledUnresponsive')
          : !canAnnotate
            ? t('annotate.disabledNoPage')
            : t('annotate.startHint')
  const fitted =
    frameSize && state?.viewport
      ? fitPageViewport(
          { x: 0, y: 0, width: frameSize.width, height: frameSize.height, radius: 0 },
          state.viewport,
          Math.round(SIZE_LINE_ROOM * zoom),
        )
      : null
  const fittedPercent = fitted ? Math.round(fitted.scale * 100) : null
  const isFixedViewport = isFixedFrameViewport(state?.viewport ?? null)
  const isClampedAdaptive =
    !!state?.viewport &&
    !isFixedViewport &&
    state.viewport.height >= maxAdaptiveViewportHeight(state.viewport.width)
  // Adaptive-height viewports (desktop and non-mobile custom widths) expand vertically in main to
  // fill the pane, so only treat vertical slack as letterboxed for fixed mobile presets or clamped
  // extreme strips; this also avoids a 1-frame hatched flash while IPC viewport updates settle.
  const hasLetterbox =
    !!fitted &&
    !!frameSize &&
    (fitted.showSizeLine ||
      fitted.bounds.width < frameSize.width ||
      ((isFixedViewport || isClampedAdaptive) && fitted.bounds.height < frameSize.height))

  // The bar's own pieces, placed by Kettu's bar or by the theme's.
  const engineSwitcher = !readOnly && sessionId && (
    <BrowserEngineSwitcher
      engine="builtin"
      connected={externalState?.connected ?? false}
      browserName={externalState?.browserName ?? null}
      instanceId={externalState?.instanceId ?? null}
      onSwitch={switchEngine}
      onSelectProfile={selectExtensionProfile}
    />
  )
  const addressField = state && (
    <AddressField
      key={state.selected}
      ref={address}
      url={url}
      readOnly={readOnly}
      certWarning={certWarning}
      onNavigate={navigate}
      trailing={
        <>
          {state.certException && (
            <CertExceptionBadge
              exception={state.certException}
              readOnly={readOnly}
              onRevoke={() => {
                if (!sessionId || readOnly) return
                void window.kettu.browser
                  .revokeCertException(sessionId, state.certException!.origin)
                  .catch((error: unknown) =>
                    console.error('Could not revoke certificate exception', error),
                  )
              }}
            />
          )}
          {!readOnly && <SignInChip url={url} sessionId={sessionId} hidden={agentOwnsSelected} />}
        </>
      }
    />
  )
  const pageSize = !readOnly && sessionId && state && (
    <PageSizeMenu
      sessionId={sessionId}
      viewport={state.viewport}
      percent={fittedPercent}
      disabled={agentOwnsSelected}
      disabledTooltip={agentOwnsSelected ? t('viewport.disabledAgent', { agent: name }) : undefined}
    />
  )
  const send = (act: 'back' | 'forward' | 'reload' | 'stop' | 'openExternal') => () => {
    if (sessionId) void window.kettu.browser[act](sessionId)
  }
  const drawBar = () => ({
    data: {
      ...known({ url, site: url && addressText(url) }),
      loading: state?.loading === true,
      warning: certWarning,
      finding: findOpen,
      tools: devtoolsActive,
      pointing: annotating,
      errors: consoleErrorCount,
      readOnly,
      can: {
        back: !readOnly && state?.canGoBack === true,
        forward: !readOnly && state?.canGoForward === true,
        point: !readOnly && (annotating || canAnnotate),
        open: Boolean(url),
      },
      labels: {
        back: t('actions.back'),
        forward: t('actions.forward'),
        reload: t('actions.reload'),
        stop: t('actions.stop'),
        find: t('find.toggle'),
        tools: t('devtools.toggle'),
        point: annotateLabel,
        open: t('actions.openExternal'),
      },
    },
    actions: {
      back: !readOnly && state?.canGoBack ? send('back') : undefined,
      forward: !readOnly && state?.canGoForward ? send('forward') : undefined,
      reload: readOnly ? undefined : send('reload'),
      stop: readOnly ? undefined : send('stop'),
      find: toggleFind,
      tools: toggleDevTools,
      point: !readOnly && (annotating || canAnnotate) ? toggleAnnotate : undefined,
      open: url ? send('openExternal') : undefined,
    },
    parts: {
      address: addressField,
      engine: engineSwitcher || null,
      size: pageSize || null,
      plugins: <SlotButtons bar="browser" actions={pageActions} />,
    },
    root: { render: <div /> },
  })

  return (
    <PaneBody data-browser-panel="" onKeyDown={onPaneKeyDown}>
      <div ref={body} className="kp-body">
        {externalMode && sessionId && externalState ? (
          <ExternalBrowserPanel
            sessionId={sessionId}
            agentName={name}
            state={externalState}
            onSwitchEngine={switchEngine}
            onSelectProfile={selectExtensionProfile}
          />
        ) : state && (url || state.page) ? (
          <>
            <ThemePart id="browser.bar" draw={drawBar}>
              <div className="kp-ctx kp-addr-row">
                {engineSwitcher}
                {!readOnly && (
                  <>
                    <PanelButton
                      label={t('actions.back')}
                      shortcut={isMac ? '⌘[' : 'Ctrl+['}
                      disabled={!state.canGoBack}
                      onClick={() => sessionId && void window.kettu.browser.back(sessionId)}
                    >
                      <PaneIcon icon={ArrowLeft01Icon} />
                    </PanelButton>
                    <PanelButton
                      label={t('actions.forward')}
                      shortcut={isMac ? '⌘]' : 'Ctrl+]'}
                      disabled={!state.canGoForward}
                      onClick={() => sessionId && void window.kettu.browser.forward(sessionId)}
                    >
                      <PaneIcon icon={ArrowRight01Icon} />
                    </PanelButton>
                    {state.loading ? (
                      <PanelButton
                        label={t('actions.stop')}
                        onClick={() => sessionId && void window.kettu.browser.stop(sessionId)}
                      >
                        <PaneIcon icon={Cancel01Icon} />
                      </PanelButton>
                    ) : (
                      <PanelButton
                        label={t('actions.reload')}
                        shortcut={isMac ? '⌘R' : 'Ctrl+R'}
                        onClick={() => sessionId && void window.kettu.browser.reload(sessionId)}
                      >
                        <PaneIcon icon={ReloadIcon} />
                      </PanelButton>
                    )}
                  </>
                )}
                {addressField}
                {!readOnly && (
                  <>
                    <AnnotateToggleButton
                      label={annotateLabel}
                      tooltip={annotateHint}
                      active={annotating}
                      disabled={!annotating && !canAnnotate}
                      onToggle={toggleAnnotate}
                    />
                    {pageSize}
                  </>
                )}
                <BrowserToggleButton
                  label={t('find.toggle')}
                  tooltip={t('find.toggle')}
                  shortcut={isMac ? '⌘F' : 'Ctrl+F'}
                  active={findOpen}
                  onToggle={toggleFind}
                  dataAttr="data-browser-find-toggle"
                >
                  <PaneIcon icon={Search01Icon} />
                </BrowserToggleButton>
                <BrowserToggleButton
                  label={t('devtools.toggle')}
                  tooltip={
                    devtoolsMode === 'detached'
                      ? t('devtools.detachedTooltip')
                      : devtoolsMode === 'docked'
                        ? t('devtools.close')
                        : t('devtools.open')
                  }
                  shortcut={isMac ? '⌥⌘I' : 'Ctrl+Shift+I'}
                  active={devtoolsActive}
                  badge={consoleErrorCount > 0}
                  onToggle={toggleDevTools}
                  dataAttr="data-browser-devtools-toggle"
                >
                  <PaneIcon icon={CodeSquareIcon} />
                </BrowserToggleButton>
                <SlotButtons bar="browser" actions={pageActions} />
                <PanelButton
                  label={t('actions.openExternal')}
                  disabled={!url}
                  onClick={() => sessionId && void window.kettu.browser.openExternal(sessionId)}
                >
                  <PaneIcon icon={LinkSquare02Icon} />
                </PanelButton>
                {state.loading && (
                  // A line that runs along the address bar: it never says how far the page is.
                  // eslint-disable-next-line kettu/shared-parts
                  <span role="progressbar" aria-label={t('loading')} className="kp-load" />
                )}
              </div>
            </ThemePart>
            {!readOnly && annotating && sessionId && (
              <>
                <div ref={annotateBar} className="kp-annotate-bar" data-browser-annotate-bar="">
                  <span role="status" className="kp-annotate-bar__text">
                    <PaneIcon
                      icon={CursorRectangleSelection01Icon}
                      size={14}
                      className="kp-annotate-bar__icon"
                    />
                    <span>
                      {t(state.annotatingRegion ? 'annotate.regionHint' : 'annotate.activeHint')}
                    </span>
                  </span>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setAnnotate(state.annotatingRegion ? true : 'region')}
                      className="kp-link"
                    >
                      {t(state.annotatingRegion ? 'annotate.pickElements' : 'annotate.pickRegion')}
                    </button>
                    <button type="button" onClick={() => setAnnotate(false)} className="kp-link">
                      {t('annotate.done')}
                    </button>
                  </div>
                </div>
                {noteTarget?.tabId === state.selected && (
                  <BrowserAnnotationNote
                    formRef={setNoteBar}
                    target={noteTarget}
                    onDone={closeNote}
                  />
                )}
              </>
            )}
            {!readOnly && sessionId && state.originRequest && (
              <OriginBar
                key={`${sessionId}:${state.originRequest.id}`}
                request={state.originRequest}
                agent={agentId}
                hostId={hostId}
                agentName={agentId ? agentName(agentId, hostId) : ''}
                onAnswer={(decision) =>
                  window.kettu.browser.answerOrigin(sessionId, state.originRequest!.id, decision)
                }
              />
            )}
            {!readOnly && sessionId && state.dialog && (
              <JavaScriptDialogBar
                key={state.dialog.id}
                dialog={state.dialog}
                onAnswer={(accept, promptText) => {
                  const dialogId = state.dialog!.id
                  void window.kettu.browser
                    .answerDialog(sessionId, dialogId, accept, promptText ?? null)
                    .catch((error: unknown) =>
                      console.error('Could not answer browser dialog', error),
                    )
                  requestAnimationFrame(() => {
                    void window.kettu.browser.focusPage(sessionId).catch(() => {})
                  })
                }}
              />
            )}
            {state.notice?.kind === 'cert-error' && (
              <CertErrorBar
                key={state.notice.error.id}
                certError={state.notice.error}
                readOnly={readOnly}
                disabled={agentOwnsSelected || !sessionId}
                onRetry={() => sessionId && void window.kettu.browser.reload(sessionId)}
                onProceed={async () => {
                  if (!sessionId || readOnly || state.notice?.kind !== 'cert-error') return
                  await window.kettu.browser
                    .acceptCertError(sessionId, state.notice.error.id)
                    .catch((error: unknown) =>
                      console.error('Could not accept certificate exception', error),
                    )
                }}
                onLayoutChange={frameChanged}
              />
            )}
            {state.notice && state.notice.kind !== 'cert-error' && (
              <Notice
                notice={state.notice}
                sessionId={sessionId}
                readOnly={readOnly}
                agentOwnsSelected={agentOwnsSelected}
                onNavigate={navigate}
              />
            )}
            <ResizablePanelGroup
              orientation="vertical"
              defaultLayout={splitLayout.defaultLayout}
              onLayoutChanged={splitLayout.onLayoutChanged}
              className="kp-browser-split"
            >
              <ResizablePanel
                id={PAGE_PANEL}
                minSize={`${pageMinHeight}px`}
                className="kp-browser-split__pane"
                style={{ overflow: 'hidden' }}
              >
                {findOpen && sessionId && (
                  <BrowserFindBar
                    sessionId={sessionId}
                    tabId={state.selected}
                    openSeq={findOpenSeq}
                    onHeightChange={setFindBarHeight}
                    onClose={closeFind}
                  />
                )}
                <div
                  ref={page}
                  className="kp-view"
                  data-fitted={hasLetterbox ? '' : undefined}
                  data-devtools-docked={devtoolsDocked ? '' : undefined}
                >
                  {hasLetterbox && fitted && state.viewport ? (
                    <FittedPage
                      bounds={fitted.bounds}
                      viewport={state.viewport}
                      percent={fittedPercent ?? 100}
                      showSizeLine={fitted.showSizeLine}
                      zoom={zoom}
                      still={still}
                    />
                  ) : (
                    still && <img src={still} alt="" aria-hidden className="kp-view__still" />
                  )}
                </div>
              </ResizablePanel>
              {devtoolsDocked && sessionId && (
                <>
                  <ResizableHandle className="kp-devtools-handle app-region-no-drag" />
                  <ResizablePanel
                    id={DEVTOOLS_PANEL}
                    defaultSize="42%"
                    minSize={`${devtoolsMinHeight}px`}
                    className="kp-browser-split__pane"
                    style={{ overflow: 'hidden' }}
                  >
                    <BrowserDevToolsDock
                      sessionId={sessionId}
                      tabId={state.selected}
                      pageUrl={url}
                      pageTitle={selectedTab?.title ?? null}
                      still={devtoolsStill}
                      bodyRef={devtoolsBody}
                      reportBounds={reportDevToolsBounds}
                      onLayoutChange={frameChanged}
                      onChromeHeightChange={setDevToolsChromeHeight}
                      onPopOut={() => setDevToolsMode('detached')}
                      onClose={() => setDevToolsMode('closed')}
                    />
                  </ResizablePanel>
                </>
              )}
            </ResizablePanelGroup>
          </>
        ) : (
          <>
            <PaneEmpty
              icon={<PaneIcon icon={Globe02Icon} size={20} />}
              title={sessionId ? t('empty.title') : t('empty.noSession')}
              text={sessionId ? t('empty.hint', { agent: name }) : t('empty.noSessionHint')}
            >
              {sessionId && !readOnly && (
                <div className="kp-addr-row kp-addr-row--empty">
                  <AddressField
                    key={state?.selected ?? ''}
                    ref={address}
                    url={null}
                    onNavigate={navigate}
                  />
                </div>
              )}
              {sessionId && !readOnly && <BringSignInsOffer />}
              {sessionId && !readOnly && (
                <div className="mt-3 flex justify-center">
                  <BrowserEngineSwitcher
                    engine="builtin"
                    connected={externalState?.connected ?? false}
                    browserName={externalState?.browserName ?? null}
                    instanceId={externalState?.instanceId ?? null}
                    onSwitch={switchEngine}
                    onSelectProfile={selectExtensionProfile}
                  />
                </div>
              )}
            </PaneEmpty>
            {/* Main keeps a closed page's view hidden, but still needs a place for the next one. */}
            <div ref={page} hidden />
          </>
        )}
      </div>
    </PaneBody>
  )
}

const SIZE_ICONS: Record<PanePageSizeMode, typeof ComputerIcon> = {
  fit: MaximizeScreenIcon,
  desktop: ComputerIcon,
  tablet: Tablet01Icon,
  phone: SmartPhone01Icon,
}

/**
 * Toolbar toggle for built-in browser tools (in-page find and DevTools) with active highlight,
 * keyboard shortcut hint, and optional danger indicator dot.
 */
function BrowserToggleButton({
  label,
  tooltip,
  shortcut,
  active,
  badge = false,
  onToggle,
  dataAttr,
  children,
}: {
  label: string
  tooltip: string
  shortcut: string
  active: boolean
  badge?: boolean
  onToggle: () => void
  dataAttr: 'data-browser-find-toggle' | 'data-browser-devtools-toggle'
  children: ReactNode
}) {
  const attrs = { [dataAttr]: '' }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            aria-pressed={active}
            onClick={onToggle}
            {...attrs}
            className="kp-tool kp-tool--browser-toggle app-region-no-drag"
          />
        }
      >
        {children}
        {badge && <span className="kp-tool__dot" aria-hidden />}
      </TooltipTrigger>
      <TooltipContent>
        {tooltip}
        <Kbd>{shortcut}</Kbd>
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * Toolbar toggle for element annotation mode. Wraps the disabled button in a span trigger so
 * hovering still explains why annotation is unavailable (e.g. blank page or agent control).
 */
function AnnotateToggleButton({
  label,
  tooltip,
  active,
  disabled,
  onToggle,
}: {
  label: string
  tooltip: string
  active: boolean
  disabled: boolean
  onToggle: () => void
}) {
  const button = (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onToggle}
      data-browser-annotate-toggle=""
      className="kp-tool kp-tool--annotate app-region-no-drag"
    >
      <PaneIcon icon={CursorRectangleSelection01Icon} />
    </button>
  )
  return (
    <Tooltip>
      {disabled ? (
        <TooltipTrigger render={<span className="inline-flex" />}>{button}</TooltipTrigger>
      ) : (
        <TooltipTrigger render={button} />
      )}
      <TooltipContent>
        {tooltip}
        {active && <Kbd>Esc</Kbd>}
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * 选中标签页的页面尺寸模式菜单：适应窗口（100%）、响应式桌面宽度（1280px 宽，撑满面板高度）
 * 或固定设备预设（平板、手机、自定义）。当 Agent 正在控制该标签页时禁用触发按钮，并用外层
 * span 承载 TooltipTrigger，避免 disabled button 吞掉 pointer 与键盘 focus 事件。
 */
function PageSizeMenu({
  sessionId,
  viewport,
  percent,
  disabled,
  disabledTooltip,
}: {
  sessionId: string
  viewport: PageSize | null
  /** 当前视口在面板框内的渲染缩放百分比。 */
  percent: number | null
  /** Agent 独占控制当前标签页时禁用尺寸切换。 */
  disabled: boolean
  /** 禁用态下的提示文案。 */
  disabledTooltip?: string
}) {
  const { t } = useTranslation('browser')
  const chosen = viewport?.name ?? 'fit'
  const label = t('viewport.menu')
  const choose = (value: unknown) => {
    if (disabled) return
    if (!(PANE_PAGE_SIZE_MODES as readonly unknown[]).includes(value) || value === chosen) return
    void window.kettu.browser
      .setPageSize(sessionId, value as PanePageSizeMode)
      .catch((error: unknown) => console.error('Could not resize the page', error))
  }
  const sizeOf = (size: BrowserViewport) =>
    t('viewport.size', { width: size.width, height: size.height })
  const scaledOf = (size: BrowserViewport, pct: number | null) =>
    pct !== null && pct < 100
      ? t('viewport.scaled', { width: size.width, height: size.height, percent: pct })
      : sizeOf(size)
  const showInlineScale = viewport !== null && !viewport.mobile && percent !== null && percent < 100
  const tooltipDetail = viewport ? scaledOf(viewport, percent) : t('viewport.fit')
  const tooltipText = t('viewport.menuDetail', { label, detail: tooltipDetail })
  const buttonClassName = showInlineScale
    ? 'kp-tool kp-size-btn app-region-no-drag'
    : 'kp-tool app-region-no-drag'
  const buttonContent = (
    <>
      <PaneIcon icon={chosen === 'custom' ? ComputerIcon : SIZE_ICONS[chosen]} />
      {showInlineScale && <span>{percent}%</span>}
    </>
  )
  const noteOf = (mode: PanePageSizeMode): string => {
    if (mode === 'fit') return t('viewport.fitScale')
    if (mode === 'desktop') {
      return viewport?.name === 'desktop' ? scaledOf(viewport, percent) : t('viewport.desktopNote')
    }
    return sizeOf(PAGE_SIZES[mode])
  }
  if (disabled) {
    return (
      <Tooltip>
        {/* 禁用按钮不接收 pointer 与 focus 事件，外层 span 承接悬停与键盘聚焦以展示占用说明。 */}
        <TooltipTrigger
          render={
            <span
              tabIndex={0}
              className="inline-flex shrink-0 rounded-[6px] outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus app-region-no-drag"
            />
          }
        >
          <button
            type="button"
            aria-label={label}
            disabled
            data-browser-page-size-toggle=""
            className={buttonClassName}
          >
            {buttonContent}
          </button>
        </TooltipTrigger>
        <TooltipContent>{disabledTooltip ?? tooltipText}</TooltipContent>
      </Tooltip>
    )
  }
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  aria-label={label}
                  data-browser-page-size-toggle=""
                  className={buttonClassName}
                />
              }
            />
          }
        >
          {buttonContent}
        </TooltipTrigger>
        <TooltipContent>{tooltipText}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="min-w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{label}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={chosen} onValueChange={choose}>
            {PANE_PAGE_SIZE_MODES.map((mode) => (
              <DropdownMenuRadioItem key={mode} value={mode}>
                <PaneIcon icon={SIZE_ICONS[mode]} size={16} />
                <span className="min-w-0 flex-1 truncate">{t(`viewport.${mode}`)}</span>
                <span className="shrink-0 text-small text-tertiary tabular-nums">
                  {noteOf(mode)}
                </span>
              </DropdownMenuRadioItem>
            ))}
            {viewport?.name === 'custom' && (
              <DropdownMenuRadioItem value="custom" disabled>
                <PaneIcon icon={ComputerIcon} size={16} />
                <span className="min-w-0 flex-1 truncate">{t('viewport.custom')}</span>
                <span className="shrink-0 text-small text-tertiary tabular-nums">
                  {scaledOf(viewport, percent)}
                </span>
              </DropdownMenuRadioItem>
            )}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * The box of a letterboxed page (a fixed device preset, or a frozen desktop page whose panel was
 * resized mid-turn), where main draws it scaled inside the frame, with its size caption underneath
 * for fixed-aspect presets.
 */
function FittedPage({
  bounds,
  viewport,
  percent,
  showSizeLine,
  zoom,
  still,
}: {
  bounds: { x: number; width: number; height: number }
  viewport: BrowserViewport
  percent: number
  showSizeLine: boolean
  zoom: number
  still: string | undefined
}) {
  const { t } = useTranslation('browser')
  const left = bounds.x / zoom
  const width = bounds.width / zoom
  const height = bounds.height / zoom
  const size = { width: viewport.width, height: viewport.height, percent }
  return (
    <>
      <div
        className="kp-view__page"
        style={{ left, width, height, maxWidth: '100%', maxHeight: '100%' }}
      >
        {still && <img src={still} alt="" aria-hidden className="kp-view__still" />}
      </div>
      {showSizeLine && (
        <Tooltip>
          <TooltipTrigger render={<span className="kp-view__size" style={{ top: height }} />}>
            {percent < 100 ? t('viewport.scaled', size) : t('viewport.size', size)}
          </TooltipTrigger>
          <TooltipContent>{t('viewport.hint')}</TooltipContent>
        </Tooltip>
      )}
    </>
  )
}

/** A blocked download, a page lost to make room, or a page that did not load, crashed or hangs. */
function Notice({
  notice,
  sessionId,
  readOnly,
  agentOwnsSelected,
  onNavigate,
}: {
  notice: Exclude<BrowserNotice, { kind: 'cert-error' }>
  sessionId: string | null
  readOnly: boolean
  agentOwnsSelected: boolean
  onNavigate: (url: string) => void
}) {
  const { t } = useTranslation('browser')
  const open = () => {
    if (sessionId) void window.kettu.browser.openExternal(sessionId)
  }
  const httpFallbackUrl =
    notice.kind === 'load-failed' && !readOnly && !agentOwnsSelected && sessionId
      ? notice.httpFallbackUrl
      : undefined
  const message =
    notice.kind === 'download-blocked'
      ? t('notice.downloadBlocked')
      : notice.kind === 'form-resubmit'
        ? t('notice.formResubmit', { origin: originLabel(notice.origin) })
        : notice.kind === 'load-failed'
          ? t('notice.loadFailed', { error: notice.description })
          : notice.kind === 'media-range-unsupported'
            ? t('notice.mediaRangeUnsupported')
            : notice.kind === 'crashed'
              ? t('notice.crashed')
              : t('notice.unresponsive')
  return (
    <div
      role="status"
      className="kp-origin"
      data-answered=""
      data-denied={notice.kind === 'form-resubmit' ? undefined : ''}
    >
      <span className="kp-origin__text">
        <span className="truncate" title={message}>
          {message}
        </span>
      </span>
      {notice.kind === 'download-blocked' && (
        <button type="button" onClick={open} className="kp-link">
          {t('actions.openExternal')}
        </button>
      )}
      {notice.kind === 'media-range-unsupported' && sessionId && (
        <button type="button" onClick={open} data-browser-open-external="" className="kp-link">
          {t('actions.openExternalBrowser')}
        </button>
      )}
      {!readOnly &&
        notice.kind !== 'download-blocked' &&
        notice.kind !== 'media-range-unsupported' &&
        notice.kind !== 'form-resubmit' &&
        sessionId && (
          <span className="kp-notice__acts">
            {httpFallbackUrl && (
              <button
                type="button"
                onClick={() => onNavigate(httpFallbackUrl)}
                data-browser-http-fallback=""
                className="kp-link"
              >
                {t('notice.openWithHttp')}
              </button>
            )}
            <button
              type="button"
              onClick={() => void window.kettu.browser.reload(sessionId)}
              className="kp-link"
            >
              {notice.kind === 'load-failed' ? t('actions.tryAgain') : t('actions.reload')}
            </button>
          </span>
        )}
    </div>
  )
}

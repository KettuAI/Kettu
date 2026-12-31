import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import {
  Add01Icon,
  ArrowExpand01Icon,
  ArrowShrink01Icon,
  Cancel01Icon,
  Globe02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { activeBrowserControl } from '@shared/browser'
import { onAppEvent } from '@renderer/app/events'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { addressText } from '@renderer/features/browser/address'
import { SiteMark } from '@renderer/features/browser/site-mark'
import { Glyph } from '@renderer/features/shell/glyph'
import { beginShellResize, createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { BarRoom } from '@renderer/features/shell/top-bar'
import { cn } from '@renderer/lib/utils'
import { useBackLayersStore } from '@renderer/stores/back-layers'
import {
  botDrawerWidth,
  MAX_BOT_BROWSER_WIDTH,
  MIN_BOT_BROWSER_CHAT_WIDTH,
  MIN_BOT_BROWSER_WIDTH,
  resolveBotBrowserLayout,
  setBotDrawerWidth,
  useBotPanelStore,
} from '@renderer/stores/bot-panel'
import {
  markTakenOverBrowserTabClosing,
  restorePages,
  useBrowserStore,
} from '@renderer/stores/browser'
import { useOverlayStore } from '@renderer/stores/overlays'

const BrowserPane = lazyPart(() =>
  import('@renderer/features/browser/browser-pane').then((module) => ({
    default: module.BrowserPane,
  })),
)

/**
 * Dismissible right-side built-in browser drawer mounted inside `BotWorkbench` so users can watch
 * the Bot's live tabs, switch tabs, take over manual sign-in (#4751), and hide the drawer back to
 * the Bot profile column while keeping tabs alive in the background.
 */
export function BotBrowserDrawer({
  sessionId,
  containerRef,
  onClose,
}: {
  sessionId: string
  containerRef: React.RefObject<HTMLDivElement | null>
  onClose: () => void
}) {
  const { t } = useTranslation(['bots', 'browser'])
  const state = useBrowserStore((s) => s.bySession[sessionId])
  const externalState = useBrowserStore((s) => s.externalBySession[sessionId])
  const preferredWidth = useBotPanelStore((s) => botDrawerWidth(s, 'browser'))
  const [sheetWidth, setSheetWidth] = useState(0)
  const [maximized, setMaximized] = useState(false)
  const [resizing, setResizing] = useState(false)
  const drawerRef = useRef<HTMLElement>(null)
  const liveDragWidthRef = useRef<number | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)

  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const sync = (width: number) => {
      const next = Math.round(width)
      if (next > 0) setSheetWidth((prev) => (prev === next ? prev : next))
    }
    sync(el.clientWidth)
    if (typeof ResizeObserver === 'undefined') return
    const resizeDefer = createShellResizeDeferrer(el, () => sync(el.clientWidth))
    const observer = new ResizeObserver(([entry]) => {
      if (resizeDefer.defer()) return
      if (entry) sync(entry.contentRect.width)
    })
    observer.observe(el)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [containerRef])

  const layout = resolveBotBrowserLayout(sheetWidth, preferredWidth)
  const overlay = layout.overlay && !maximized
  const tabs = state?.tabs ?? []

  useEffect(() => () => dragCleanupRef.current?.(), [])
  useEffect(() => {
    if (maximized || overlay) dragCleanupRef.current?.()
  }, [maximized, overlay])
  useLayoutEffect(() => {
    const live = liveDragWidthRef.current
    if (live === null || !drawerRef.current) return
    drawerRef.current.style.setProperty('--kbp-browser-w', `${live}px`)
  })
  const selectedId = state?.selected ?? null
  const externalMode = externalState !== undefined && externalState.engine !== 'builtin'
  const activeControl = activeBrowserControl(state)
  const agentTabId = state?.agentTab ?? null

  // Reopen any saved pages for this Bot chat when the drawer mounts without live tabs.
  useEffect(() => {
    void restorePages(sessionId)
  }, [sessionId])

  const closeTab = useCallback(
    (tabId: string) => {
      const current = useBrowserStore.getState().bySession[sessionId]
      const closingLastTakenOver =
        current !== undefined &&
        current.tabs.length <= 1 &&
        activeBrowserControl(current)?.kind === 'you'
      if (closingLastTakenOver) markTakenOverBrowserTabClosing(sessionId)
      void window.kettu.browser
        .closeTab(sessionId, tabId)
        .catch((error: unknown) => console.error('Could not close browser tab', error))
    },
    [sessionId],
  )

  const openNewTab = useCallback(() => {
    void window.kettu.browser
      .newTab(sessionId)
      .catch((error: unknown) => console.error('Could not open browser tab', error))
  }, [sessionId])

  // Mod+W closes the selected browser tab (or hides the drawer if no tabs exist).
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'close-side-tab') return
        const current = useBrowserStore.getState().bySession[sessionId]
        const target = current?.selected ?? current?.tabs.at(-1)?.id ?? null
        if (target) closeTab(target)
        else onClose()
      }),
    [closeTab, onClose, sessionId],
  )

  // Escape restores a maximized browser drawer, or closes an overlay drawer when no popup is open.
  useEffect(() => {
    if (!maximized && !overlay) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      if (useBrowserStore.getState().bySession[sessionId]?.annotating) return
      if (Object.keys(useOverlayStore.getState().dismissible).length > 0) return
      if (Object.keys(useBackLayersStore.getState().layers).length > 0) return
      event.preventDefault()
      if (maximized) setMaximized(false)
      else onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [maximized, onClose, overlay, sessionId])

  const handleResizePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || maximized || overlay) return
    dragCleanupRef.current?.()
    const drawerEl = drawerRef.current
    const container = containerRef.current
    const handle = event.currentTarget
    if (!drawerEl) return

    const containerRect = container?.getBoundingClientRect()
    const scale =
      container && container.offsetWidth > 0 && containerRect && containerRect.width > 0
        ? containerRect.width / container.offsetWidth
        : 1
    const available = container?.clientWidth || sheetWidth
    const maxRoom =
      available > 0
        ? Math.min(
            MAX_BOT_BROWSER_WIDTH,
            Math.max(MIN_BOT_BROWSER_WIDTH, available - MIN_BOT_BROWSER_CHAT_WIDTH),
          )
        : MAX_BOT_BROWSER_WIDTH

    event.preventDefault()
    event.stopPropagation()
    const pointerId = event.pointerId
    handle.setPointerCapture?.(pointerId)

    const startX = event.clientX
    const startWidth = layout.width
    const releaseShellResize = beginShellResize(container ?? drawerEl)
    container?.setAttribute('data-resizing', '')
    setResizing(true)

    let rafId = 0
    let pendingWidth: number | null = null
    let lastAppliedWidth = startWidth
    let moved = false
    let finished = false

    const applyPreview = (width: number): void => {
      if (width === lastAppliedWidth) return
      moved = true
      lastAppliedWidth = width
      liveDragWidthRef.current = width
      drawerEl.style.setProperty('--kbp-browser-w', `${width}px`)
      handle.setAttribute('aria-valuenow', String(width))
    }

    const finish = (commit: boolean): void => {
      if (finished) return
      finished = true
      if (rafId !== 0) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      const queued = pendingWidth
      pendingWidth = null

      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onCancel)
      handle.removeEventListener('lostpointercapture', onUp)
      window.removeEventListener('blur', onUp)
      window.removeEventListener('keydown', onEscape, true)
      dragCleanupRef.current = null

      if (handle.hasPointerCapture?.(pointerId)) {
        handle.releasePointerCapture?.(pointerId)
      }

      if (commit && queued !== null) {
        applyPreview(queued)
      }

      liveDragWidthRef.current = null

      if (commit && moved) {
        drawerEl.style.setProperty('--kbp-browser-w', `${lastAppliedWidth}px`)
        setBotDrawerWidth('browser', lastAppliedWidth)
      } else if (!commit && moved) {
        drawerEl.style.setProperty('--kbp-browser-w', `${startWidth}px`)
        handle.setAttribute('aria-valuenow', String(startWidth))
      }

      container?.removeAttribute('data-resizing')
      setResizing(false)
      releaseShellResize()
    }

    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return
      if (moveEvent.buttons === 0) {
        finish(true)
        return
      }
      const next = Math.round(
        Math.min(
          maxRoom,
          Math.max(MIN_BOT_BROWSER_WIDTH, startWidth - (moveEvent.clientX - startX) / scale),
        ),
      )
      if (next === pendingWidth || (pendingWidth === null && next === lastAppliedWidth)) {
        return
      }
      pendingWidth = next
      if (rafId === 0) {
        rafId = requestAnimationFrame(() => {
          rafId = 0
          const queued = pendingWidth
          pendingWidth = null
          if (queued !== null) applyPreview(queued)
        })
      }
    }

    const onUp = () => finish(true)
    const onCancel = () => finish(false)
    const onEscape = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== 'Escape') return
      keyEvent.preventDefault()
      finish(false)
    }

    dragCleanupRef.current = () => finish(false)
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onCancel)
    handle.addEventListener('lostpointercapture', onUp)
    window.addEventListener('blur', onUp)
    window.addEventListener('keydown', onEscape, true)
  }

  const drawerStyle = maximized
    ? undefined
    : ({ '--kbp-browser-w': `${layout.width}px` } as CSSProperties)

  return (
    <>
      {overlay && (
        <div
          className="kbp-browser-backdrop app-region-no-drag"
          aria-hidden="true"
          onClick={onClose}
        />
      )}
      <section
        ref={drawerRef}
        aria-label={t('bots:browser.title')}
        data-kettu-region="side-panel"
        data-kettu-pane="browser"
        data-bot-browser-drawer=""
        data-side-panel={sessionId}
        data-pane="browser"
        data-maximized={maximized ? '' : undefined}
        className={cn(
          'kbp-browser',
          overlay && 'kbp-browser--overlay',
          maximized && 'kbp-browser--maximized',
          resizing && 'kbp-browser--resizing',
        )}
        style={drawerStyle}
      >
        <header
          data-kettu-region={!overlay ? 'topbar' : undefined}
          className={cn('kbp-browser__head', overlay ? 'app-region-no-drag' : 'app-region-drag')}
        >
          {!externalMode && tabs.length > 0 ? (
            <>
              <div
                className="kbp-browser__tabs"
                role="tablist"
                aria-label={t('bots:browser.title')}
              >
                {tabs.map((tab) => {
                  const selected = tab.id === selectedId
                  const label =
                    tab.title || (tab.url ? addressText(tab.url) : null) || t('browser:tabs.blank')
                  const tabControl =
                    agentTabId === tab.id && activeControl ? activeControl.kind : null
                  return (
                    <div
                      key={tab.id}
                      className="kbp-browser__tab app-region-no-drag"
                      data-selected={selected ? '' : undefined}
                      data-control={tabControl ?? undefined}
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        className="kbp-browser__tab-btn"
                        title={tab.url ? `${label}\n${tab.url}` : label}
                        onClick={() => void window.kettu.browser.selectTab(sessionId, tab.id)}
                      >
                        <SiteMark url={tab.url} />
                        <span className="kbp-browser__tab-label">{label}</span>
                        {tabControl === 'asks' && <span className="kbp-fdot" aria-hidden />}
                      </button>
                      <button
                        type="button"
                        className="kbp-browser__tab-close"
                        aria-label={t('bots:browser.closeTab')}
                        onClick={(event) => {
                          event.stopPropagation()
                          closeTab(tab.id)
                        }}
                      >
                        <Glyph icon={Cancel01Icon} size={11} />
                      </button>
                    </div>
                  )
                })}
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t('bots:browser.newTab')}
                        onClick={openNewTab}
                      />
                    }
                  >
                    <Glyph icon={Add01Icon} size={13} />
                  </TooltipTrigger>
                  <TooltipContent>{t('bots:browser.newTab')}</TooltipContent>
                </Tooltip>
              </div>
              {!overlay && <BarRoom fixed />}
            </>
          ) : (
            <div className="kbp-browser__title">
              <Glyph icon={Globe02Icon} size={14} />
              <span className="truncate">{t('bots:browser.title')}</span>
            </div>
          )}

          <div className="kbp-browser__tools">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={maximized ? t('bots:browser.restore') : t('bots:browser.expand')}
                    aria-pressed={maximized}
                    className={maximized ? 'bg-selected text-foreground' : undefined}
                    onClick={() => setMaximized((prev) => !prev)}
                  />
                }
              >
                <Glyph icon={maximized ? ArrowShrink01Icon : ArrowExpand01Icon} size={15} />
              </TooltipTrigger>
              <TooltipContent>
                {maximized ? t('bots:browser.restore') : t('bots:browser.expand')}
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('bots:browser.close')}
                    onClick={onClose}
                  />
                }
              >
                <Glyph icon={Cancel01Icon} size={15} />
              </TooltipTrigger>
              <TooltipContent>{t('bots:browser.close')}</TooltipContent>
            </Tooltip>
          </div>
        </header>

        <div className="kp-pane kbp-browser__pane" data-pane="browser">
          <PartBoundary fallback={<div className="min-h-0 flex-1" />}>
            <BrowserPane key={sessionId} panel={sessionId} maximized={maximized} />
          </PartBoundary>
        </div>
        {!overlay && !maximized && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('bots:browser.resize')}
            aria-valuemin={MIN_BOT_BROWSER_WIDTH}
            aria-valuemax={MAX_BOT_BROWSER_WIDTH}
            aria-valuenow={layout.width}
            tabIndex={0}
            className="kbp-divider-handle app-region-no-drag"
            data-separator={resizing ? 'active' : undefined}
            onPointerDown={handleResizePointerDown}
            onDoubleClick={() => setBotDrawerWidth('browser', null)}
          />
        )}
      </section>
    </>
  )
}

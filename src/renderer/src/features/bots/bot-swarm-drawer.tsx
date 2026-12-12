import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { ArrowExpand01Icon, ArrowShrink01Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { onAppEvent } from '@renderer/app/events'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { SWARM_ICON } from '@renderer/features/swarm/swarm-icon'
import { cn } from '@renderer/lib/utils'
import { useBackLayersStore } from '@renderer/stores/back-layers'
import {
  DEFAULT_BOT_BROWSER_WIDTH,
  MAX_BOT_BROWSER_WIDTH,
  MIN_BOT_BROWSER_CHAT_WIDTH,
  MIN_BOT_BROWSER_WIDTH,
  resolveBotBrowserLayout,
} from '@renderer/stores/bot-panel'
import { useOverlayStore } from '@renderer/stores/overlays'

const SwarmPane = lazy(() =>
  import('@renderer/features/swarm/swarm-pane').then((module) => ({
    default: module.SwarmPane,
  })),
)

/**
 * Collapsible, resizable right-side Swarm drawer mounted inside `BotWorkbench`, mirroring
 * `BotBrowserDrawer` so Bot chats with an active or recorded Swarm can open and interact with
 * `SwarmPane` (board / members / graph) and hide back to the Bot profile column.
 */
export function BotSwarmDrawer({
  sessionId,
  containerRef,
  onClose,
}: {
  sessionId: string
  containerRef: React.RefObject<HTMLDivElement | null>
  onClose: () => void
}) {
  const { t } = useTranslation('bots')
  const [preferredWidth, setPreferredWidth] = useState(DEFAULT_BOT_BROWSER_WIDTH)
  const [sheetWidth, setSheetWidth] = useState(0)
  const [maximized, setMaximized] = useState(false)
  const [resizing, setResizing] = useState(false)
  const dragStartRef = useRef<{ x: number; width: number } | null>(null)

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

  // Mod+W closes the Swarm drawer when focus is inside it.
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'close-side-tab') return
        onClose()
      }),
    [onClose],
  )

  // Escape restores a maximized drawer, or closes an overlay drawer when no popup is open.
  useEffect(() => {
    if (!maximized && !overlay) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      if (Object.keys(useOverlayStore.getState().dismissible).length > 0) return
      if (Object.keys(useBackLayersStore.getState().layers).length > 0) return
      event.preventDefault()
      if (maximized) setMaximized(false)
      else onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [maximized, onClose, overlay])

  const handleResizePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || maximized || overlay) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragStartRef.current = { x: event.clientX, width: layout.width }
    setResizing(true)
    containerRef.current?.setAttribute('data-resizing', '')
  }

  const handleResizePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current
    if (!start) return
    const available = containerRef.current?.clientWidth || sheetWidth
    const maxRoom =
      available > 0
        ? Math.min(
            MAX_BOT_BROWSER_WIDTH,
            Math.max(MIN_BOT_BROWSER_WIDTH, available - MIN_BOT_BROWSER_CHAT_WIDTH),
          )
        : MAX_BOT_BROWSER_WIDTH
    const next = Math.round(
      Math.min(maxRoom, Math.max(MIN_BOT_BROWSER_WIDTH, start.width - (event.clientX - start.x))),
    )
    setPreferredWidth(next)
  }

  const finishResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStartRef.current) return
    dragStartRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    setResizing(false)
    containerRef.current?.removeAttribute('data-resizing')
  }

  const drawerStyle = maximized
    ? undefined
    : ({ '--kbp-browser-w': `${layout.width}px` } as CSSProperties)

  return (
    <>
      {overlay && <div className="kbp-browser-backdrop" aria-hidden="true" onClick={onClose} />}
      <section
        aria-label={t('swarm.title')}
        data-bot-swarm-drawer=""
        data-side-panel={sessionId}
        data-pane="swarm"
        data-maximized={maximized ? '' : undefined}
        className={cn(
          'kbp-browser',
          overlay && 'kbp-browser--overlay',
          maximized && 'kbp-browser--maximized',
          resizing && 'kbp-browser--resizing',
        )}
        style={drawerStyle}
      >
        {!overlay && !maximized && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('swarm.resize')}
            tabIndex={0}
            className="kbp-divider-handle"
            data-separator={resizing ? 'active' : undefined}
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={finishResize}
            onPointerCancel={finishResize}
            onDoubleClick={() => setPreferredWidth(DEFAULT_BOT_BROWSER_WIDTH)}
          />
        )}
        <header className="kbp-browser__head app-region-no-drag">
          <div className="kbp-browser__title">
            <Glyph icon={SWARM_ICON} size={14} className="shrink-0 text-control-on" />
            <span className="truncate">{t('swarm.title')}</span>
          </div>

          <div className="kbp-browser__tools">
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={maximized ? t('swarm.restore') : t('swarm.expand')}
                    aria-pressed={maximized}
                    className="kbw-bar-icon"
                    onClick={() => setMaximized((prev) => !prev)}
                  />
                }
              >
                <Glyph icon={maximized ? ArrowShrink01Icon : ArrowExpand01Icon} size={14} />
              </TooltipTrigger>
              <TooltipContent>{maximized ? t('swarm.restore') : t('swarm.expand')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={t('swarm.close')}
                    className="kbw-bar-icon"
                    onClick={onClose}
                  />
                }
              >
                <Glyph icon={Cancel01Icon} size={14} />
              </TooltipTrigger>
              <TooltipContent>{t('swarm.close')}</TooltipContent>
            </Tooltip>
          </div>
        </header>

        <div className="kp-pane kbp-browser__pane" data-pane="swarm">
          <Suspense fallback={<div className="min-h-0 flex-1" />}>
            <SwarmPane key={sessionId} panel={sessionId} maximized={maximized} />
          </Suspense>
        </div>
      </section>
    </>
  )
}

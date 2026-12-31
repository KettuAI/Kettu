import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { ArrowExpand01Icon, ArrowShrink01Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { onAppEvent } from '@renderer/app/events'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { SWARM_ICON } from '@renderer/features/swarm/swarm-icon'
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

import { useOverlayStore } from '@renderer/stores/overlays'

const SwarmPane = lazyPart(() =>
  import('@renderer/features/swarm/swarm-pane').then((module) => ({
    default: module.SwarmPane,
  })),
)

/**
 * Collapsible, resizable right-side Swarm drawer mounted inside `BotWorkbench`, mirroring
 * `BotBrowserDrawer` so Bot chats with an active or recorded Swarm can open and interact with
 * `SwarmPane` (lanes + board) and hide back to the Bot profile column.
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
  const preferredWidth = useBotPanelStore((s) => botDrawerWidth(s, 'swarm'))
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

  useEffect(() => () => dragCleanupRef.current?.(), [])
  useEffect(() => {
    if (maximized || overlay) dragCleanupRef.current?.()
  }, [maximized, overlay])
  useLayoutEffect(() => {
    const live = liveDragWidthRef.current
    if (live === null || !drawerRef.current) return
    drawerRef.current.style.setProperty('--kbp-browser-w', `${live}px`)
  })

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
    const pointerId = event.pointerId
    handle.setPointerCapture?.(pointerId)

    const startX = event.clientX
    const startWidth = layout.width
    container?.setAttribute('data-resizing', '')
    setResizing(true)

    let lastAppliedWidth = startWidth
    let moved = false
    let finished = false

    const finish = (commit: boolean): void => {
      if (finished) return
      finished = true
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onCancel)
      handle.removeEventListener('lostpointercapture', onUp)
      dragCleanupRef.current = null

      if (handle.hasPointerCapture?.(pointerId)) {
        handle.releasePointerCapture?.(pointerId)
      }

      liveDragWidthRef.current = null

      if (commit && moved) {
        drawerEl.style.setProperty('--kbp-browser-w', `${lastAppliedWidth}px`)
        setBotDrawerWidth('swarm', lastAppliedWidth)
      } else if (!commit && moved) {
        drawerEl.style.setProperty('--kbp-browser-w', `${startWidth}px`)
      }

      container?.removeAttribute('data-resizing')
      setResizing(false)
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
      if (next === lastAppliedWidth) return
      moved = true
      lastAppliedWidth = next
      liveDragWidthRef.current = next
      drawerEl.style.setProperty('--kbp-browser-w', `${next}px`)
    }

    const onUp = () => finish(true)
    const onCancel = () => finish(false)

    dragCleanupRef.current = () => finish(false)
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onCancel)
    handle.addEventListener('lostpointercapture', onUp)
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
        aria-label={t('swarm.title')}
        data-kettu-region="side-panel"
        data-kettu-pane="swarm"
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
        <header
          data-kettu-region={!overlay ? 'topbar' : undefined}
          className={cn('kbp-browser__head', overlay ? 'app-region-no-drag' : 'app-region-drag')}
        >
          <div className="kbp-browser__title">
            <Glyph icon={SWARM_ICON} size={14} className="shrink-0 text-control-on" />
            <span className="truncate">{t('swarm.title')}</span>
          </div>

          <div className="kbp-browser__tools">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={maximized ? t('swarm.restore') : t('swarm.expand')}
                    aria-pressed={maximized}
                    className={maximized ? 'bg-selected text-foreground' : undefined}
                    onClick={() => setMaximized((prev) => !prev)}
                  />
                }
              >
                <Glyph icon={maximized ? ArrowShrink01Icon : ArrowExpand01Icon} size={15} />
              </TooltipTrigger>
              <TooltipContent>{maximized ? t('swarm.restore') : t('swarm.expand')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('swarm.close')}
                    onClick={onClose}
                  />
                }
              >
                <Glyph icon={Cancel01Icon} size={15} />
              </TooltipTrigger>
              <TooltipContent>{t('swarm.close')}</TooltipContent>
            </Tooltip>
          </div>
        </header>

        <div className="kp-pane kbp-browser__pane" data-pane="swarm">
          <PartBoundary fallback={<div className="min-h-0 flex-1" />}>
            <SwarmPane key={sessionId} panel={sessionId} maximized={maximized} />
          </PartBoundary>
        </div>
        {!overlay && !maximized && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('swarm.resize')}
            tabIndex={0}
            className="kbp-divider-handle app-region-no-drag"
            data-separator={resizing ? 'active' : undefined}
            onPointerDown={handleResizePointerDown}
            onDoubleClick={() => setBotDrawerWidth('swarm', null)}
          />
        )}
      </section>
    </>
  )
}

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
  botPanelWidth,
  botPanelWidthBounds,
  clampBotPanelWidth,
  dragBotPanelWidth,
  ICONS_ONLY_BOT_PANEL_WIDTH,
  MIN_BOT_PANEL_WIDTH,
  resetBotPanelWidth,
  setBotPanelWidth,
  stepBotPanelWidth,
  useBotPanelStore,
} from '@renderer/stores/bot-panel'

interface LayoutMetrics {
  available: number
  currentWidth: number
  scale: number
}

function measureLayout(
  container: HTMLDivElement | null,
  col: HTMLElement | null,
  fallbackWidth: number,
): LayoutMetrics | null {
  if (!container || !col) return null
  const containerRect = container.getBoundingClientRect?.()
  const colRect = col.getBoundingClientRect?.()
  const scale =
    container.offsetWidth > 0 && containerRect && containerRect.width > 0
      ? containerRect.width / container.offsetWidth
      : 1
  const available = container.clientWidth
  if (available <= 0) return null
  const renderedWidth =
    colRect && colRect.width > 0
      ? Math.round(colRect.width / (scale || 1))
      : clampBotPanelWidth(fallbackWidth, available)
  return { available, currentWidth: renderedWidth, scale: scale || 1 }
}

function syncSeparatorAria(handle: HTMLDivElement, available: number, currentWidth: number): void {
  const { min, max } = botPanelWidthBounds(available)
  handle.setAttribute('aria-valuemin', String(min))
  handle.setAttribute('aria-valuemax', String(max))
  handle.setAttribute('aria-valuenow', String(currentWidth))
}

/**
 * Drag and keyboard resize handle overlaid on the 1px divider of the Bot column.
 * Updates `--kbp-w` directly during pointer moves and reports only crossings of the
 * icon-only tab threshold so the workbench does not re-render on every move.
 */
export function BotColumnResizer({
  botId,
  containerRef,
  slotRef,
  onResizeStart,
  onLiveIconsOnly,
  onResizeEnd,
}: {
  botId: string
  containerRef: RefObject<HTMLDivElement | null>
  slotRef: RefObject<HTMLDivElement | null>
  onResizeStart?: () => void
  onLiveIconsOnly?: (iconsOnly: boolean | null) => void
  onResizeEnd?: () => void
}) {
  const { t } = useTranslation('bots')
  const preferredWidth = useBotPanelStore((s) => botPanelWidth(s, botId))
  const [dragging, setDragging] = useState(false)
  const handleRef = useRef<HTMLDivElement>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  const onFocus = () => {
    const handle = handleRef.current
    if (!handle) return
    const metrics = measureLayout(containerRef.current, slotRef.current, preferredWidth)
    if (metrics) syncSeparatorAria(handle, metrics.available, metrics.currentWidth)
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    onResizeStart?.()
    dragCleanupRef.current?.()
    const container = containerRef.current
    const slot = slotRef.current
    const handle = handleRef.current
    const metrics = measureLayout(container, slot, preferredWidth)
    if (!container || !slot || !handle || !metrics) return

    event.preventDefault()
    if (typeof handle.setPointerCapture === 'function') {
      handle.setPointerCapture(event.pointerId)
    }

    const startX = event.clientX
    const startWidth = metrics.currentWidth
    let latest = startWidth
    let lastIconsOnly = startWidth < ICONS_ONLY_BOT_PANEL_WIDTH
    let reportedIconsOnly = false
    let moved = false
    let finished = false

    syncSeparatorAria(handle, metrics.available, startWidth)
    container.dataset.resizing = ''
    setDragging(true)

    const onMove = (moveEvent: PointerEvent) => {
      const deltaX = (moveEvent.clientX - startX) / metrics.scale
      const next = dragBotPanelWidth(startWidth, metrics.available, deltaX)
      if (next === latest) return
      moved = true
      latest = next
      slot.style.setProperty('--kbp-w', `${next}px`)
      handle.setAttribute('aria-valuenow', String(next))
      const nextIconsOnly = next < ICONS_ONLY_BOT_PANEL_WIDTH
      if (nextIconsOnly !== lastIconsOnly) {
        lastIconsOnly = nextIconsOnly
        reportedIconsOnly = true
        onLiveIconsOnly?.(nextIconsOnly)
      }
    }

    const finish = (commit: boolean) => {
      if (finished) return
      finished = true
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onCancel)
      handle.removeEventListener('lostpointercapture', onUp)
      dragCleanupRef.current = null
      if (
        typeof handle.hasPointerCapture === 'function' &&
        handle.hasPointerCapture(event.pointerId)
      ) {
        handle.releasePointerCapture?.(event.pointerId)
      }
      delete container.dataset.resizing
      setDragging(false)
      if (commit && moved) {
        setBotPanelWidth(botId, latest)
        handle.setAttribute('aria-valuenow', String(latest))
      } else {
        const stored = botPanelWidth(useBotPanelStore.getState(), botId)
        const restored = clampBotPanelWidth(stored, metrics.available)
        slot.style.setProperty('--kbp-w', `${restored}px`)
        handle.setAttribute('aria-valuenow', String(restored))
      }
      if (reportedIconsOnly) {
        reportedIconsOnly = false
        onLiveIconsOnly?.(null)
      }
      onResizeEnd?.()
    }

    const onUp = () => finish(true)
    const onCancel = () => finish(false)

    dragCleanupRef.current = () => finish(false)
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onCancel)
    handle.addEventListener('lostpointercapture', onUp)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const handle = handleRef.current
    const metrics = measureLayout(containerRef.current, slotRef.current, preferredWidth)
    if (!handle || !metrics) return
    const next = stepBotPanelWidth(
      metrics.currentWidth,
      metrics.available,
      event.key,
      event.shiftKey,
    )
    if (next === undefined) return
    event.preventDefault()
    setBotPanelWidth(botId, next)
    syncSeparatorAria(handle, metrics.available, next)
  }

  const onDoubleClick = () => {
    resetBotPanelWidth(botId)
    const handle = handleRef.current
    if (!handle) return
    const stored = botPanelWidth(useBotPanelStore.getState(), botId)
    const metrics = measureLayout(containerRef.current, slotRef.current, stored)
    if (metrics) {
      syncSeparatorAria(handle, metrics.available, clampBotPanelWidth(stored, metrics.available))
    }
  }

  return (
    <div
      ref={handleRef}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t('panel.resize')}
      aria-valuemin={MIN_BOT_PANEL_WIDTH}
      aria-valuenow={preferredWidth}
      title={t('panel.resizeHint')}
      data-separator={dragging ? 'active' : undefined}
      className="kbp-divider-handle app-region-no-drag"
      onFocus={onFocus}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
    />
  )
}

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
  botPanelWidthBounds,
  clampBotPanelWidth,
  dragBotPanelWidth,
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
  col: HTMLDivElement | null,
  handle: HTMLDivElement | null,
  fallbackWidth: number,
): LayoutMetrics | null {
  if (!container || !col || !handle) return null
  const containerRect = container.getBoundingClientRect?.()
  const colRect = col.getBoundingClientRect?.()
  const scale =
    container.offsetWidth > 0 && containerRect && containerRect.width > 0
      ? containerRect.width / container.offsetWidth
      : 1
  const gap = handle.offsetWidth || 0
  const available = Math.max(0, container.clientWidth - gap)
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
 * Wraps the right-hand Bot panel with a drag/keyboard separator beside the chat sheet.
 * Dragging updates `--kbp-w` on the panel column directly so the chat thread never re-renders
 * during pointer moves, committing the new width to the store once the drag ends.
 */
export function ResizableBotPanel({
  containerRef,
  panelRef,
  onResizeStart,
  children,
}: {
  containerRef: RefObject<HTMLDivElement | null>
  /** 可选同步面板列 DOM 节点，供滑移动效读取宽度与实时位移。 */
  panelRef?: RefObject<HTMLDivElement | null>
  /** 用户按下分隔条准备拖拽时触发，用于立即取消进行中的滑移动效。 */
  onResizeStart?: () => void
  children: ReactNode
}) {
  const { t } = useTranslation('bots')
  const preferredWidth = useBotPanelStore((s) => s.width)
  const [dragging, setDragging] = useState(false)
  const handleRef = useRef<HTMLDivElement>(null)
  const colRef = useRef<HTMLDivElement>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const setColElement = useCallback(
    (node: HTMLDivElement | null) => {
      colRef.current = node
      if (panelRef) panelRef.current = node
    },
    [panelRef],
  )

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  const onFocus = () => {
    const handle = handleRef.current
    if (!handle) return
    const metrics = measureLayout(containerRef.current, colRef.current, handle, preferredWidth)
    if (metrics) syncSeparatorAria(handle, metrics.available, metrics.currentWidth)
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    onResizeStart?.()
    dragCleanupRef.current?.()
    const container = containerRef.current
    const col = colRef.current
    const handle = handleRef.current
    const metrics = measureLayout(container, col, handle, preferredWidth)
    if (!container || !col || !handle || !metrics) return

    event.preventDefault()
    if (typeof handle.setPointerCapture === 'function') {
      handle.setPointerCapture(event.pointerId)
    }

    const startX = event.clientX
    const startWidth = metrics.currentWidth
    let latest = startWidth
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
      col.style.setProperty('--kbp-w', `${next}px`)
      handle.setAttribute('aria-valuenow', String(next))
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
        setBotPanelWidth(latest)
      } else {
        const stored = useBotPanelStore.getState().width
        col.style.setProperty('--kbp-w', `${stored}px`)
        handle.setAttribute('aria-valuenow', String(stored))
      }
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
    const metrics = measureLayout(containerRef.current, colRef.current, handle, preferredWidth)
    if (!handle || !metrics) return
    const next = stepBotPanelWidth(
      metrics.currentWidth,
      metrics.available,
      event.key,
      event.shiftKey,
    )
    if (next === undefined) return
    event.preventDefault()
    setBotPanelWidth(next)
    syncSeparatorAria(handle, metrics.available, next)
  }

  const onDoubleClick = () => {
    resetBotPanelWidth()
    const handle = handleRef.current
    if (!handle) return
    const stored = useBotPanelStore.getState().width
    const metrics = measureLayout(containerRef.current, colRef.current, handle, stored)
    if (metrics) {
      syncSeparatorAria(handle, metrics.available, clampBotPanelWidth(stored, metrics.available))
    }
  }

  return (
    <>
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
        className="kp-resizer kbp-resizer app-region-no-drag"
        onFocus={onFocus}
        onPointerDown={onPointerDown}
        onDoubleClick={onDoubleClick}
        onKeyDown={onKeyDown}
      />
      <div
        ref={setColElement}
        className="kbp-col"
        style={{ '--kbp-w': `${preferredWidth}px` } as CSSProperties}
      >
        {children}
      </div>
    </>
  )
}

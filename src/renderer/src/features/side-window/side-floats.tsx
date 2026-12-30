// Container for all floating side chat windows belonging to one session pane.

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SIDE_MAX_FLOATS, topFloatId, useSideNarrow, useSideWindow } from '@renderer/stores/sides'
import { dockSideToPanel } from './side-window-actions'
import { computeFloatLayout } from './side-layout'
import { CannotAskFloat, SideFloatWindow } from './side-window'

/**
 * Lays out up to four floating side chat windows inside a session's `.ks-side-area`,
 * observing this pane's own width and height so split panes each arrange their own floats.
 */
export default function SideFloats({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('session')
  const areaRef = useRef<HTMLDivElement>(null)
  const floats = useSideWindow(sessionId, (window) => window.floats)
  const pending = useSideWindow(sessionId, (window) => window.pending)
  const free = useSideWindow(sessionId, (window) => window.free)
  const front = useSideWindow(sessionId, (window) => window.front)
  const zOrder = useSideWindow(sessionId, (window) => window.zOrder)
  const cannotAskOpen = useSideWindow(sessionId, (window) => window.cannotAskHome === 'float')
  const win = useSideWindow(sessionId, (window) => window)
  const isNarrow = useSideNarrow()

  const [areaSize, setAreaSize] = useState({ width: 0, height: 0 })
  const [heights, setHeights] = useState<Record<string, number>>({})
  const [edgeDropActive, setEdgeDropActive] = useState(false)

  useLayoutEffect(() => {
    const el = areaRef.current
    if (!el) return
    const update = () => {
      const width = el.clientWidth
      const height = el.clientHeight
      setAreaSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height },
      )
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const onHeightChange = useCallback((key: string, height: number) => {
    const rounded = Math.round(height)
    setHeights((prev) => (prev[key] === rounded ? prev : { ...prev, [key]: rounded }))
  }, [])

  const onEdgeDrop = useCallback(
    (sideId: string) => {
      setEdgeDropActive(false)
      dockSideToPanel(sessionId, sideId)
    },
    [sessionId],
  )

  const allKeys = useMemo(() => [...floats, ...pending.map((p) => p.token)], [floats, pending])

  const placements = useMemo(
    () =>
      computeFloatLayout({
        keys: allKeys,
        freeMap: free,
        frontMap: front,
        zOrder,
        measuredHeights: heights,
        areaWidth: areaSize.width,
        areaHeight: areaSize.height,
      }),
    [allKeys, free, front, zOrder, heights, areaSize.width, areaSize.height],
  )

  const pendingByToken = useMemo(
    () => new Map(pending.map((item) => [item.token, item])),
    [pending],
  )

  const visibleKeys = useMemo(() => {
    if (!isNarrow) return allKeys
    if (pending.length > 0) return [pending[pending.length - 1]!.token]
    const top = topFloatId(win)
    return top ? [top] : []
  }, [isNarrow, allKeys, pending, win])

  const atMaxFloats = allKeys.length >= SIDE_MAX_FLOATS
  const cannotAskPlacement = useMemo(() => {
    if (!cannotAskOpen) return null
    return (
      computeFloatLayout({
        keys: [sessionId],
        freeMap: {},
        frontMap: {},
        zOrder: [sessionId],
        measuredHeights: {},
        areaWidth: areaSize.width,
        areaHeight: areaSize.height,
      }).get(sessionId) ?? null
    )
  }, [cannotAskOpen, sessionId, areaSize.width, areaSize.height])

  return (
    <div ref={areaRef} className="ks-side-area" data-narrow={isNarrow ? '' : undefined}>
      {edgeDropActive && !isNarrow && (
        <div className="ks-side-drop" aria-hidden>
          <span>{t('side.dropToDock')}</span>
        </div>
      )}
      {visibleKeys.map((key) => (
        <SideFloatWindow
          key={key}
          sessionId={sessionId}
          itemKey={key}
          pending={pendingByToken.get(key)}
          placement={placements.get(key) ?? null}
          freePlace={free[key] ?? null}
          isNarrow={isNarrow}
          atMaxFloats={atMaxFloats}
          onHeightChange={onHeightChange}
          onEdgeDragChange={setEdgeDropActive}
          onEdgeDrop={onEdgeDrop}
        />
      ))}
      {cannotAskOpen && visibleKeys.length === 0 && (
        <CannotAskFloat sessionId={sessionId} placement={cannotAskPlacement} isNarrow={isNarrow} />
      )}
    </div>
  )
}

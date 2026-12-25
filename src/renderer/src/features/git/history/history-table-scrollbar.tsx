// Lightweight overlay vertical scrollbar for virtualized full-bleed Git tables whose native
// scrollbar gutter is suppressed so column headers align to 0 px and zebra stripes / selection
// bands reach the right edge. Uses Kettu's shared `--scrollbar-*` theme tokens and updates the
// thumb purely via DOM transforms (zero React re-renders during scroll).

import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'

const LINGER_MS = 800
const MIN_THUMB_PX = 32
const TRACK_INSET_PX = 2

export function HistoryTableScrollbar({ scrollEl }: { scrollEl: HTMLDivElement | null }) {
  const trackRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLDivElement>(null)
  const stateRef = useRef<{
    scrolling: boolean
    near: boolean
    drag: boolean
    timer: ReturnType<typeof setTimeout> | undefined
  }>({ scrolling: false, near: false, drag: false, timer: undefined })

  const syncState = (): void => {
    const track = trackRef.current
    if (!track) return
    const s = stateRef.current
    track.dataset.state = s.drag ? 'drag' : s.near ? 'near' : s.scrolling ? 'scrolling' : 'idle'
  }

  const syncGeometry = (): void => {
    const track = trackRef.current
    const thumb = thumbRef.current
    if (!track || !thumb || !scrollEl) return
    const { scrollHeight, clientHeight, scrollTop } = scrollEl
    const maxScroll = scrollHeight - clientHeight
    if (maxScroll <= 1 || clientHeight <= 0) {
      track.hidden = true
      return
    }
    track.hidden = false
    const usable = Math.max(MIN_THUMB_PX, clientHeight - TRACK_INSET_PX * 2)
    const thumbH = Math.max(MIN_THUMB_PX, Math.round((clientHeight / scrollHeight) * usable))
    const maxOffset = Math.max(0, usable - thumbH)
    const thumbY = TRACK_INSET_PX + Math.round((scrollTop / maxScroll) * maxOffset)
    thumb.style.height = `${thumbH}px`
    thumb.style.transform = `translate3d(0, ${thumbY}px, 0)`
  }

  useEffect(() => {
    if (!scrollEl) return
    const state = stateRef.current
    const onScroll = (): void => {
      syncGeometry()
      state.scrolling = true
      clearTimeout(state.timer)
      state.timer = setTimeout(() => {
        state.scrolling = false
        syncState()
      }, LINGER_MS)
      syncState()
    }

    syncGeometry()
    scrollEl.addEventListener('scroll', onScroll, { passive: true })

    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(syncGeometry)
      observer.observe(scrollEl)
      if (scrollEl.firstElementChild) observer.observe(scrollEl.firstElementChild)
    }

    return () => {
      scrollEl.removeEventListener('scroll', onScroll)
      observer?.disconnect()
      clearTimeout(state.timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollEl])

  const handlePointerEnter = (): void => {
    stateRef.current.near = true
    syncState()
  }

  const handlePointerLeave = (): void => {
    stateRef.current.near = false
    syncState()
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || !scrollEl || !trackRef.current || !thumbRef.current) return
    event.preventDefault()
    event.stopPropagation()

    const track = trackRef.current
    const thumb = thumbRef.current
    const trackRect = track.getBoundingClientRect()
    const thumbRect = thumb.getBoundingClientRect()
    const usable = Math.max(MIN_THUMB_PX, trackRect.height - TRACK_INSET_PX * 2)
    const maxOffset = Math.max(1, usable - thumbRect.height)
    const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight)
    if (maxScroll <= 0) return

    const onThumb = event.clientY >= thumbRect.top && event.clientY <= thumbRect.bottom
    let grabOffsetY = onThumb ? event.clientY - thumbRect.top : thumbRect.height / 2
    const applyClientY = (clientY: number): void => {
      const top = clientY - trackRect.top - TRACK_INSET_PX - grabOffsetY
      const ratio = Math.max(0, Math.min(1, top / maxOffset))
      scrollEl.scrollTo({ top: ratio * maxScroll })
    }
    if (!onThumb) {
      applyClientY(event.clientY)
      grabOffsetY = thumbRect.height / 2
    }

    track.setPointerCapture(event.pointerId)
    stateRef.current.drag = true
    syncState()

    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.buttons === 0) {
        onEnd()
        return
      }
      applyClientY(moveEvent.clientY)
    }
    const onEnd = (): void => {
      track.removeEventListener('pointermove', onMove)
      track.removeEventListener('pointerup', onEnd)
      track.removeEventListener('pointercancel', onEnd)
      stateRef.current.drag = false
      syncState()
    }
    track.addEventListener('pointermove', onMove)
    track.addEventListener('pointerup', onEnd)
    track.addEventListener('pointercancel', onEnd)
  }

  return (
    <div
      ref={trackRef}
      aria-hidden="true"
      hidden
      data-state="idle"
      className="kg-table__vbar"
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onPointerDown={handlePointerDown}
    >
      <div ref={thumbRef} className="kg-table__vthumb" />
    </div>
  )
}

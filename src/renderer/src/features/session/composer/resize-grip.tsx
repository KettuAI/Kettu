import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
  MAX_HEIGHT_SHARE,
  previewComposerHeight,
  setComposerHeight,
  useComposerHeight,
} from '@renderer/stores/composer-height'
import { draggedHeight, fixedHeight } from './box-height'
import type { ComposerEditorHandle } from './editor'

// A key press moves the box this far, a Shift press four times as far.
const STEP = 24

interface Measure {
  height: number
  least: number
  most: number
}

/**
 * The handle on the box's top edge: drag it up or down to set the text's height, press Home or
 * double-click to let the box size itself again.
 */
export function ResizeGrip({ editor }: { editor: RefObject<ComposerEditorHandle | null> }) {
  const { t } = useTranslation('composer')
  // Where a drag started: pointer y, starting bounds, and latest height.
  const drag = useRef<{
    y: number
    start: Measure
    moved: boolean
    latest: number | null
  } | null>(null)
  const [dragging, setDragging] = useState(false)
  const fixed = useComposerHeight((s) => s.height)

  const measure = (): Measure | null => {
    const measured = editor.current?.measure()
    if (!measured) return null
    const most = Math.max(measured.least, Math.floor(window.innerHeight * MAX_HEIGHT_SHARE))
    return { height: measured.height, least: measured.least, most }
  }
  // A height saved at the resting height, or under it after the text size grew, is automatic.
  // Skip probing while the grip is held and run it once on release.
  useEffect(() => {
    if (fixed === null || dragging) return
    const measured = editor.current?.measure()
    if (measured && fixed <= measured.least) setComposerHeight(null)
  }, [editor, fixed, dragging])

  useEffect(
    () => () => {
      const current = drag.current
      if (!current) return
      drag.current = null
      if (current.moved) {
        setComposerHeight(current.latest)
      }
    },
    [],
  )

  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const start = measure()
    if (!start) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = {
      y: event.clientY,
      start,
      moved: false,
      latest: useComposerHeight.getState().height,
    }
    setDragging(true)
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (!current) return
    event.nativeEvent.stopPropagation()
    const up = current.y - event.clientY
    const height = current.moved
      ? fixedHeight(current.start.height + up, current.start)
      : draggedHeight(current.start, up)
    if (height === undefined) return
    if (current.moved && height === current.latest) return
    current.moved = true
    current.latest = height
    const hosts = Array.from(document.querySelectorAll<HTMLElement>('[data-composer-host]'))
    previewComposerHeight(hosts, height)
    if (height === null) event.currentTarget.removeAttribute('aria-valuenow')
    else event.currentTarget.setAttribute('aria-valuenow', String(height))
  }
  const up = () => {
    const current = drag.current
    if (!current) return
    drag.current = null
    if (current.moved) {
      setComposerHeight(current.latest)
    }
    setDragging(false)
  }
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Home') {
      setComposerHeight(null)
      return
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    const from = measure()
    if (!from) return
    const step = (event.shiftKey ? 4 : 1) * STEP
    setComposerHeight(fixedHeight(from.height + (event.key === 'ArrowUp' ? step : -step), from))
  }

  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={t('resize.label')}
      // Only a height the user set has a value; an automatic one follows the text.
      aria-valuenow={fixed ?? undefined}
      tabIndex={0}
      className="kettu-prompt-grip"
      data-dragging={dragging || undefined}
      // Not a press on the writing area, which would put the caret in the text.
      data-composer-own=""
      onMouseDown={(event) => {
        if (event.button === 0) event.preventDefault()
      }}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onLostPointerCapture={up}
      onDoubleClick={() => setComposerHeight(null)}
      onKeyDown={keyDown}
    />
  )
}

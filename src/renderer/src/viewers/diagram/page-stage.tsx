// A diagram's page under a camera: what pans when it is dragged, and the nodes the keyboard goes
// between. What lies over it, such as pins and popovers, is its `children`, in the view's pixels.

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import type { PageDrawing } from '@shared/diagram/drawing'
import type { Camera } from '@renderer/features/artifacts/camera'
import { PageShapes, type NodeHandlers, type Stream } from './page-drawing'
import { nodeTowards } from './towards'
import type { DiagramCamera } from './use-camera'

/** A press that moved this far is a drag. */
const DRAG_PX = 4

interface Press {
  id: number
  /** Where it began, and where it was last. */
  x: number
  y: number
  px: number
  py: number
  /** Marks an area rather than moving the page; the middle button always moves it. */
  marks: boolean
}

export interface AreaDrag {
  /** In the view's pixels, from where the press began to where it is. */
  x: number
  y: number
  width: number
  height: number
}

/** The ground's dots, which move and grow with the page and never crowd. */
function dots({ x, y, z }: Camera): CSSProperties {
  let gap = 20 * z
  while (gap < 14) gap *= 2
  while (gap > 40) gap /= 2
  return { backgroundSize: `${gap}px ${gap}px`, backgroundPosition: `${x}px ${y}px` }
}

export function PageStage({
  stageRef,
  drawing,
  view,
  label,
  stream,
  selected,
  pageKey,
  onNode,
  onGround,
  area,
  children,
}: {
  stageRef: (el: HTMLDivElement | null) => void
  drawing: PageDrawing
  view: DiagramCamera
  label: string
  stream?: Stream | null
  selected?: ReadonlySet<string>
  /** Names the page, so another one starts the keyboard at its first node. */
  pageKey: string
  onNode: (id: string) => void
  onGround?: () => void
  /** With it a drag marks an area instead of moving the page. */
  area?: { onMove: (area: AreaDrag | null) => void; onEnd: (area: AreaDrag) => void } | null
  children?: ReactNode
}) {
  const { camera, pan, show, zoomStep, zoomBy, fit } = view
  const root = useRef<HTMLDivElement | null>(null)
  const [focus, setFocus] = useState<{ page: string; id: string } | null>(null)
  const first = drawing.nodes[0]?.node.id ?? drawing.lanes[0]?.node.id ?? null
  const known = focus?.page === pageKey && drawing.nodes.some((n) => n.node.id === focus.id)
  const tabbable = known ? focus.id : first

  // A drag ends in a click on whatever it let go over, which is then no press of it.
  const dragged = useRef(false)
  const press = useRef<Press | null>(null)
  // The fingers down on a touch screen: with two of them the page zooms between them.
  const fingers = useRef(new Map<number, { x: number; y: number }>())
  const areaAt = (event: React.PointerEvent): AreaDrag => {
    const box = root.current!.getBoundingClientRect()
    const from = press.current!
    return {
      x: Math.min(from.x, event.clientX) - box.left,
      y: Math.min(from.y, event.clientY) - box.top,
      width: Math.abs(event.clientX - from.x),
      height: Math.abs(event.clientY - from.y),
    }
  }

  const latest = useRef({ onNode, drawing, show, pageKey })
  useLayoutEffect(() => {
    latest.current = { onNode, drawing, show, pageKey }
  })
  const [handlers] = useState<NodeHandlers>(() => ({
    onPress: (id) => {
      if (!dragged.current) latest.current.onNode(id)
    },
    onFocus: (id) => setFocus({ page: latest.current.pageKey, id }),
    onMove: (id, key) => {
      const now = latest.current
      const next = nodeTowards(
        now.drawing.nodes.map((n) => n.node),
        id,
        key,
      )
      if (!next) return
      root.current
        ?.querySelector<SVGGElement>(`.kdg-node[data-node="${CSS.escape(next.id)}"]`)
        ?.focus({ preventScroll: true })
      now.show(next)
    },
  }))

  const attach = useCallback(
    (el: HTMLDivElement | null) => {
      root.current = el
      stageRef(el)
    },
    [stageRef],
  )
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target !== root.current || event.metaKey || event.ctrlKey || event.altKey) return
    const step = {
      ArrowLeft: [60, 0],
      ArrowRight: [-60, 0],
      ArrowUp: [0, 60],
      ArrowDown: [0, -60],
    }[event.key]
    if (step) pan(step[0]!, step[1]!)
    else if (event.key === '+' || event.key === '=') zoomStep(1)
    else if (event.key === '-') zoomStep(-1)
    else if (event.key === '0') fit()
    else return
    event.preventDefault()
  }

  return (
    <div
      ref={attach}
      className="kdg-stage"
      role="group"
      aria-label={label}
      tabIndex={0}
      data-area={area ? '' : undefined}
      style={camera ? dots(camera) : undefined}
      onKeyDown={onKeyDown}
      onPointerDown={(event) => {
        dragged.current = false
        if ((event.target as Element).closest('[data-over]')) return
        if (event.button !== 0 && event.button !== 1) return
        const { clientX: x, clientY: y } = event
        if (event.pointerType === 'touch') fingers.current.set(event.pointerId, { x, y })
        press.current = {
          id: event.pointerId,
          x,
          y,
          px: x,
          py: y,
          marks: !!area && event.button === 0,
        }
      }}
      onPointerMove={(event) => {
        const finger = fingers.current.get(event.pointerId)
        if (finger && fingers.current.size === 2) {
          dragged.current = true
          press.current = null
          area?.onMove(null)
          const other = [...fingers.current].find(([id]) => id !== event.pointerId)![1]
          const box = root.current!.getBoundingClientRect()
          const was = Math.hypot(finger.x - other.x, finger.y - other.y)
          const now = Math.hypot(event.clientX - other.x, event.clientY - other.y)
          pan((event.clientX - finger.x) / 2, (event.clientY - finger.y) / 2)
          if (was > 0) {
            zoomBy(
              now / was,
              (event.clientX + other.x) / 2 - box.left,
              (event.clientY + other.y) / 2 - box.top,
            )
          }
          finger.x = event.clientX
          finger.y = event.clientY
          return
        }
        const from = press.current
        if (!from || from.id !== event.pointerId) return
        if (!dragged.current) {
          if (Math.hypot(event.clientX - from.x, event.clientY - from.y) < DRAG_PX) return
          dragged.current = true
          root.current?.setPointerCapture(event.pointerId)
        }
        if (from.marks) return area?.onMove(areaAt(event))
        root.current!.dataset.panning = ''
        pan(event.clientX - from.px, event.clientY - from.py)
        from.px = event.clientX
        from.py = event.clientY
      }}
      onPointerUp={(event) => {
        fingers.current.delete(event.pointerId)
        if (press.current?.marks && dragged.current) area?.onEnd(areaAt(event))
        press.current = null
        delete root.current?.dataset.panning
      }}
      onPointerCancel={(event) => {
        fingers.current.delete(event.pointerId)
        press.current = null
        delete root.current?.dataset.panning
        area?.onMove(null)
      }}
      onClick={(event) => {
        if (dragged.current) return
        if (!(event.target as Element).closest('.kdg-node, .kdg-lane__head, [data-over]')) {
          onGround?.()
        }
      }}
    >
      {camera && (
        <svg className="kdg-stage__svg">
          <g transform={`translate(${camera.x} ${camera.y}) scale(${camera.z})`}>
            <PageShapes
              drawing={drawing}
              stream={stream}
              selected={selected}
              tabbable={tabbable}
              handlers={handlers}
            />
          </g>
        </svg>
      )}
      {children}
    </div>
  )
}

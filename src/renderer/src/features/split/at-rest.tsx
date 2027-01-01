import {
  Activity,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react'
import { scheduleAfterPaintIdle } from '@renderer/lib/idle-defer'
import { restingBox } from './resting-box'

/**
 * A view that waits behind the one shown, to be there at once when it shows again. It is at rest:
 * `Activity` takes its effects down as closing it would, so it hears no keys, takes no focus and
 * follows no store, and puts them back up when it shows.
 *
 * It keeps its styles and layout meanwhile, since the browser skips the box around it as a whole.
 * Working them out again took as long as all the rest of showing a session again.
 */
export function AtRest({
  resting,
  boxRef,
  children,
  ...data
}: {
  resting: boolean
  /** The element around the view, which stays known while the view goes to rest. */
  boxRef?: RefObject<HTMLElement | null>
  children: ReactNode
} & { [name: `data-${string}`]: string | undefined }) {
  const outer = useRef<HTMLDivElement>(null)
  const attach = useCallback(
    (element: HTMLElement | null) => {
      if (!element) return
      stayLaidOut(element)
      if (boxRef) boxRef.current = element
    },
    [boxRef],
  )
  useLayoutEffect(() => {
    const box = outer.current
    if (!resting || !box) return
    const focused = document.activeElement
    // The browser takes the focus out of a skipped view only with the next frame.
    if (focused instanceof HTMLElement && box.contains(focused)) focused.blur()
    // For a caret left in the view, the browser searches all of it for a place to draw the caret,
    // again with every change of style anywhere in the window.
    const selection = getSelection()
    if (selection?.anchorNode && box.contains(selection.anchorNode)) selection.removeAllRanges()
  }, [resting])
  useEffect(() => (resting ? holdStill(outer) : undefined), [resting])
  return (
    <div ref={outer} {...data} {...restingBox(resting)}>
      <Activity mode={resting ? 'hidden' : 'visible'}>
        <div ref={attach} className="h-full min-h-0">
          {children}
        </div>
      </Activity>
    </div>
  )
}

/**
 * Stops what moves without end in the view, such as the mark of a running session, which has the
 * window draw every frame although nobody sees it. It goes on once the returned function is called.
 */
function holdStill(box: RefObject<HTMLElement | null>): () => void {
  const held = new Map<Animation, number>()
  const cancel = scheduleAfterPaintIdle(() => {
    for (const animation of box.current?.getAnimations({ subtree: true }) ?? []) {
      if (animation.effect?.getComputedTiming().endTime !== Infinity) continue
      held.set(animation, animation.playbackRate)
      animation.playbackRate = 0
    }
  })
  return () => {
    cancel()
    for (const [animation, rate] of held) animation.playbackRate = rate
  }
}

/**
 * `Activity` hides the elements right inside it by a `display: none` it sets on their `style`, and
 * the next look a script takes at the page then costs the view its layout. This one ignores it.
 */
function stayLaidOut(element: HTMLElement): void {
  if (!CSS.supports('content-visibility', 'hidden')) return
  Object.defineProperty(element, 'style', { value: { setProperty: () => {} }, configurable: true })
}

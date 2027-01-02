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

const RESTING_INPUT_EVENTS = [
  'keydown',
  'keypress',
  'beforeinput',
  'input',
  'paste',
  'drop',
  'compositionstart',
] as const

function blockRestingInput(event: Event): void {
  event.preventDefault()
  event.stopImmediatePropagation()
}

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
    // Clear selection before paint so Blink skips caret searches, and block input until passive blur.
    const selection = getSelection()
    if (selection && (box.contains(selection.anchorNode) || box.contains(selection.focusNode))) {
      selection.removeAllRanges()
    }
    for (const type of RESTING_INPUT_EVENTS) box.addEventListener(type, blockRestingInput, true)
    return () => {
      for (const type of RESTING_INPUT_EVENTS)
        box.removeEventListener(type, blockRestingInput, true)
    }
  }, [resting])
  useEffect(() => {
    if (!resting) return
    // Blur in passive effects (outside mutation/layout commit) to avoid forcing Blink layout.
    const focused = document.activeElement
    if (focused instanceof HTMLElement && outer.current?.contains(focused)) focused.blur()
    return holdStill(outer)
  }, [resting])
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

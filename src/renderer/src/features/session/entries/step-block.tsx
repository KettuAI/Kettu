import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { findScrollContainer } from '@renderer/lib/collapsible-sticky'
import { drewContents } from '../scroll-steady'
import { canWatch, isNear, staysDrawn, watchNear, watchReader } from './step-window'

/**
 * Some steps of a long opened run, drawn while they are near the view. Away from it they leave a
 * space of their height, a row each, so a turn of a thousand steps costs a frame no more than the
 * window it shows and nothing moves as they come and go. Steps the reader uses stay drawn.
 */
export function StepBlock({
  steps,
  open,
  pinned,
  children,
}: {
  /** How many steps it holds. */
  steps: number
  /** The run is open. */
  open: boolean
  /** Drawn wherever it is: a run's ends, which Tab enters it by, and steps a search found. */
  pinned: boolean
  children: () => ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(() => !canWatch())
  useLayoutEffect(() => {
    const block = ref.current
    if (!block || !open || pinned || !canWatch()) return
    const root = findScrollContainer(block)
    // Before the first paint, so a run never opens blank. Skip while MessageScroller still holds
    // `data-pending-scroll` (scrollTop is transiently 0 before scrollToEnd).
    if (!root?.hasAttribute('data-pending-scroll') && isNear(block, root)) setNear(true)
    return watchNear(block, root, (next) =>
      setNear(next || (block.childElementCount > 0 && staysDrawn(block))),
    )
  }, [open, pinned])
  const drawn = near || pinned
  useLayoutEffect(() => {
    const block = ref.current
    const root = drawn ? findScrollContainer(block) : null
    if (block && root) drewContents(root, block)
  }, [drawn])
  useEffect(() => {
    const block = ref.current
    if (!block || !open || drawn) return
    return watchReader(block, () => setNear(true))
  }, [open, drawn])
  return (
    <div
      ref={ref}
      className="ui-tcc-group__list ks-step-block ks-step-late"
      data-away={drawn ? undefined : ''}
      style={drawn ? undefined : ({ '--ks-away-steps': steps } as CSSProperties)}
    >
      {drawn && children()}
    </div>
  )
}

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { foldMidway, glideFold, releaseFold } from './fold-glide'

/**
 * What a heading or a row of the sidebar folds away: it glides open and closed in place, turns
 * around when it is pressed halfway, and is gone once closed.
 */
export function SidebarFold({ open, children }: { open: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [kept, setKept] = useState(open)
  if (open && !kept) setKept(true)
  const last = useRef(open)
  const turn = useRef(0)

  useLayoutEffect(() => {
    if (last.current === open) return
    last.current = open
    const mine = ++turn.current
    const frame = ref.current
    if (!frame) return
    const part = { frame, list: frame }
    const midway = foldMidway(part)
    const settle = () => {
      if (turn.current !== mine) return
      // Closed, it stays at no height until it is gone.
      frame.parentElement?.removeAttribute('data-folding')
      if (open) releaseFold(part)
      setKept(open)
    }
    if (prefersReducedMotion()) {
      settle()
      return
    }
    releaseFold(part)
    // Set before anything is measured, so what follows the fold's state in the styles glides too.
    frame.dataset['folding'] = 'at'
    frame.parentElement?.setAttribute('data-folding', 'at')
    const full = { height: frame.getBoundingClientRect().height, opacity: 1 }
    const none = { height: 0, opacity: 0 }
    glideFold([{ part, from: midway ?? (open ? none : full), to: open ? full : none }], settle)
    return () => {
      frame.parentElement?.removeAttribute('data-folding')
    }
  }, [open])

  if (!open && !kept) return null
  return (
    <div ref={ref} inert={!open} className="kettu-side-fold">
      {children}
    </div>
  )
}

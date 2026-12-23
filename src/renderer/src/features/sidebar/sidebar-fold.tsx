import { useRef, type ReactNode } from 'react'
import { AnimatePresence, motion, type TargetAndTransition } from 'motion/react'

// --duration-open, as the Activity bar's views fold (activity-bar.css).
const GLIDE = { duration: 0.32, ease: [0.32, 0.72, 0, 1] } as const

const CLOSED: TargetAndTransition = {
  height: 0,
  opacity: 0,
  transition: { height: GLIDE, opacity: { duration: 0.15 } },
}

const OPEN: TargetAndTransition = {
  height: 'auto',
  opacity: 1,
  transition: { height: GLIDE, opacity: { duration: 0.18, delay: 0.04 } },
}

function FoldedPart({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  return (
    <motion.div
      ref={ref}
      initial={CLOSED}
      animate={OPEN}
      exit={CLOSED}
      // Cut off only while it moves, since a row's focus ring and shadow reach past its edges.
      onAnimationStart={() => ref.current?.setAttribute('data-gliding', '')}
      onAnimationComplete={() => ref.current?.removeAttribute('data-gliding')}
      className="flow-root data-gliding:overflow-clip"
    >
      {children}
    </motion.div>
  )
}

/** What a sidebar heading folds away: it glides open and closed in place, and is gone once closed. */
export function SidebarFold({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <AnimatePresence initial={false}>
      {open && <FoldedPart key="part">{children}</FoldedPart>}
    </AnimatePresence>
  )
}

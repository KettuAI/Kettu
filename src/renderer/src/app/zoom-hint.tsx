import { AnimatePresence, motion } from 'motion/react'
import { fadeExit } from '@renderer/lib/motion'
import { useZoomHintStore } from '@renderer/stores/zoom-hint'

/**
 * The zoom a key or the View menu just chose. It stays within the title bar's height, above where
 * the browser pane's native view starts: covering that would hide the page and take its focus.
 */
export function ZoomHint() {
  const percent = useZoomHintStore((s) => s.percent)
  const spoken = useZoomHintStore((s) => s.spoken)
  return (
    <div className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top,0px)+9px)] z-[70] flex justify-center">
      <span role="status" aria-live="polite" className="sr-only">
        {spoken !== null && `${spoken}%`}
      </span>
      <AnimatePresence>
        {percent !== null && (
          <motion.div
            key="zoom"
            aria-hidden
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0, transition: { duration: 0.12 } }}
            exit={fadeExit}
            className="rounded-full bg-hud px-3 py-1 text-label font-medium text-hud-ink tabular-nums shadow-hud backdrop-blur-[calc(var(--blur-strong)*4/3)] backdrop-saturate-150"
          >
            {percent}%
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

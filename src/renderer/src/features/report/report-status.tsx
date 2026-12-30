import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'
import { fadeExit } from '@renderer/lib/motion'
import { useReportStore } from '@renderer/stores/report'

function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/**
 * Floating top-bar status pill while either reproduction steps or local performance metrics are
 * being recorded: shows elapsed time and a Stop and report button. Never shows two pills at once.
 */
export function RecordingPill() {
  const { t } = useTranslation('report')
  const recording = useReportStore((s) => s.recording)
  const perfRecording = useReportStore((s) => s.perfRecording)
  const active = recording ?? perfRecording
  const isSteps = recording !== null
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = setBeatInterval(() => setNow(Date.now()), 1000)
    return () => clearBeat(timer)
  }, [active])
  return (
    <AnimatePresence initial={false}>
      {active && (
        <motion.div
          key="recording"
          role="status"
          data-recording-pill={isSteps ? 'steps' : 'perf'}
          initial={{ opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0, transition: { duration: 0.2 } }}
          exit={fadeExit}
          className="app-region-no-drag pointer-events-auto flex h-[calc(26px*var(--ui-scale))] items-center gap-1.5 rounded-full bg-popover pr-1 pl-3 text-xs text-secondary shadow-menu"
        >
          <span
            aria-hidden
            className={
              isSteps ? 'size-2 rounded-full bg-danger' : 'size-2 rounded-full bg-(--control-on)'
            }
          />
          <span>{t(isSteps ? 'recording.label' : 'perfRecording.label')}</span>
          <span className="tabular text-tertiary">{elapsed(now - active.startedAt)}</span>
          <Button
            variant="quiet"
            size="xs"
            className="rounded-full"
            onClick={() =>
              void (isSteps
                ? window.kettu.report.record(false)
                : window.kettu.diagnostics.recordPerfSession(false))
            }
          >
            {t(isSteps ? 'recording.stop' : 'perfRecording.stop')}
          </Button>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
